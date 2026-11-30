#!/usr/bin/env node
/* ============================================================================
   INGESTER — GDELT DOC 2.0 artlist, the news behind The Wire.
   ----------------------------------------------------------------------------
   GDELT states its datasets are free for unlimited and unrestricted use
   including programmatic access; the single obligation is citation and a link
   on every page that shows the data (lib/wire.js GDELT_ATTRIBUTION carries it
   into every Wire payload).

   RESPONSE SHAPE. The artlist JSON shape was confirmed against a live response
   during the Superdelegates rebuild (2026-11-29):
     {articles: [{url, url_mobile, title, seendate, socialimage, domain,
                  language, sourcecountry}]}
   `seendate` is `YYYYMMDDTHHMMSSZ`. GDELT answers a malformed query with an HTML
   error page and a 200, so a non-JSON body is treated as a failure.

   QUERY STRATEGY. One query per POOLED candidate (about 30, not the full ~140
   market slots), built by lib/wire.js queryForCandidate:
     "<name>" AND (<season> OR president OR presidential OR primary)
   with Chair-confirmed overrides from league/aliases.yml. Per-candidate queries
   give every candidate its own 75-record allowance; one broad sweep would return
   whoever is loudest that week. A quiet candidate returning nothing is a true
   signal, not a crowding-out artefact.

   COURTESY. At least config/scoring.yml news.gdelt_delay_ms between requests
   (and never less than sources.yml gdelt.min_seconds_between_requests), with the
   generic User-Agent from sources.yml defaults. Accumulated daily by
   scripts/12_news_wire.mjs, because a query is capped at 75 records.
   ============================================================================ */
import { defineIngester } from "../lib/ingest.js";

export const API = "https://api.gdeltproject.org/api/v2/doc/doc";
export const SHAPE_CONFIRMED = "2026-11-29";

const MS_PER_SECOND = 1000; // literal-ok: milliseconds in a second
const FALLBACK_USER_AGENT = "superdelegates/0.1 (private non-commercial fantasy league)";

/** GDELT stamps are `YYYYMMDDTHHMMSSZ`; everything downstream wants ISO-8601. */
export function parseGdeltDate(raw) {
  const m = /^(\d{4})(\d{2})(\d{2})T?(\d{2})(\d{2})(\d{2})Z?$/.exec(String(raw ?? "").trim());
  if (!m) {
    if (!raw) return null;
    const parsed = Date.parse(raw);
    return Number.isNaN(parsed) ? null : new Date(parsed).toISOString().replace(/\.\d{3}Z$/, "Z");
  }
  const [, y, mo, d, h, mi, s] = m;
  return `${y}-${mo}-${d}T${h}:${mi}:${s}Z`;
}

/**
 * One artlist article -> one Wire item.
 * A record with no date or no title is dropped (counted, not stamped "now": an
 * undated item would land in whatever window happened to be open).
 */
export function normaliseArticle(article, subject, { query = null, fetchedAt = null } = {}) {
  const date = parseGdeltDate(article?.seendate ?? article?.seenDate);
  if (!date) return null;
  const title = String(article?.title ?? "").trim();
  if (!title) return null;
  const url = article.url ?? null;
  return {
    id: `gdelt:${url ?? title}`,
    subject,
    title,
    url,
    domain: article.domain ? String(article.domain).toLowerCase() : null,
    language: article.language ?? null,
    sourcecountry: article.sourcecountry ?? null,
    date,
    source: "gdelt",
    query,
    fetched_at: fetchedAt,
  };
}

export function buildQueryUrl({ query, maxRecords, timespan }) {
  const url = new URL(API);
  url.searchParams.set("query", query);
  url.searchParams.set("mode", "artlist");
  url.searchParams.set("format", "json");
  url.searchParams.set("maxrecords", String(maxRecords));
  url.searchParams.set("timespan", timespan);
  url.searchParams.set("sort", "datedesc");
  return url;
}

/** The delay between requests: the larger of the league's and the source's. */
export function delayMs({ newsCfg, source }) {
  const fromConfig = newsCfg?.gdelt_delay_ms ?? 0;
  const fromSource = (source?.min_seconds_between_requests ?? 0) * MS_PER_SECOND;
  return Math.max(fromConfig, fromSource);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * ctx (from scripts/12_news_wire.mjs):
 *   queries    [{subject, query}] one per pooled candidate (null queries skipped)
 *   newsCfg    config/scoring.yml news
 *   userAgent  config/sources.yml defaults.user_agent
 *   fetchedAt  stamp recorded on each item
 *   sleepFn    injectable for tests
 *   fetchFn    injectable for tests
 */
export async function fetchGdelt(ctx) {
  const queries = (ctx.queries ?? []).filter((q) => q.query);
  const newsCfg = ctx.newsCfg ?? {};
  const timespan = `${newsCfg.gdelt_lookback_days ?? 1}d`;
  const maxRecords = newsCfg.gdelt_max_records;
  const wait = delayMs({ newsCfg, source: ctx.source });
  const doFetch = ctx.fetchFn ?? fetch;
  const doSleep = ctx.sleepFn ?? sleep;

  const results = [];
  const failures = [];
  for (const [i, q] of queries.entries()) {
    if (i > 0 && wait) await doSleep(wait);
    if (ctx.onProgress) ctx.onProgress(q, i, queries.length);
    try {
      const res = await doFetch(buildQueryUrl({ query: q.query, maxRecords, timespan }), {
        headers: { "user-agent": ctx.userAgent ?? FALLBACK_USER_AGENT, accept: "application/json" },
        signal: ctx.signal,
      });
      if (!res.ok) throw new Error(`GDELT HTTP ${res.status}`);
      const body = await res.text();
      let json;
      try {
        json = body.trim() ? JSON.parse(body) : { articles: [] };
      } catch {
        throw new Error(`GDELT returned non-JSON for this query (likely a query syntax error)`);
      }
      results.push({ subject: q.subject, query: q.query, articles: json.articles ?? [] });
    } catch (e) {
      // One candidate failing must not lose the others. Recorded per candidate so
      // the gap is attributable rather than a blanket "news unavailable".
      failures.push({ subject: q.subject, reason: e.message });
    }
  }
  return { results, failures, timespan, fetched_at: ctx.fetchedAt ?? null };
}

export function normaliseGdelt(raw) {
  const items = [];
  let dropped = 0;
  for (const r of raw?.results ?? []) {
    for (const a of r.articles ?? []) {
      const item = normaliseArticle(a, r.subject, { query: r.query ?? null, fetchedAt: raw.fetched_at ?? null });
      if (item) items.push(item);
      else dropped++;
    }
  }
  // One item per candidate per URL, even if a query returned it twice.
  const seen = new Set();
  const unique = items.filter((i) => {
    const key = `${i.subject}::${i.id}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return {
    items: unique,
    dropped_undated_or_untitled: dropped,
    failures: raw?.failures ?? [],
    timespan: raw?.timespan ?? null,
  };
}

export const news = defineIngester({
  id: "gdelt_news",
  sourceId: "gdelt",
  kind: "news",
  fixture: "news/gdelt_articles.yml",
  fetchLive: fetchGdelt,
  normalise: normaliseGdelt,
});

export default news;
