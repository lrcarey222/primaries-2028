#!/usr/bin/env node
/* ============================================================================
   INGESTER — Wikimedia pageviews, the attention sparkline on The Wire.
   ----------------------------------------------------------------------------
   Flavour only, never scored. config/sources.yml lists this source as
   `needs_verification`: nobody has yet read the Wikimedia API usage policy for
   this use, so scripts/lib/ingest.js REFUSES the live fetch and the sparkline
   runs on fixtures until a human verifies it. The live path below is written
   against the documented REST shape so that flipping the status is the only
   change needed:
     GET .../per-article/en.wikipedia/all-access/user/{article}/daily/{YYYYMMDD00}/{YYYYMMDD00}
     -> {items: [{project, article, granularity, timestamp: "YYYYMMDD00", access, agent, views}]}
   One call per pooled candidate with a Chair-confirmed article in
   league/aliases.yml, the generic User-Agent, and the source's request spacing.
   ============================================================================ */
import { defineIngester } from "../lib/ingest.js";

const MS_PER_SECOND = 1000; // literal-ok: milliseconds in a second
const FALLBACK_USER_AGENT = "superdelegates/0.1 (private non-commercial fantasy league)";

/** "2026-11-28" -> "2026112800", the API's daily timestamp. */
export function apiStamp(civilDate) {
  return `${String(civilDate).replace(/-/g, "")}00`;
}

/** "2026112800" -> "2026-11-28". */
export function parseStamp(stamp) {
  const m = /^(\d{4})(\d{2})(\d{2})/.exec(String(stamp ?? ""));
  return m ? `${m[1]}-${m[2]}-${m[3]}` : null;
}

export function articleUrl(base, { article, start, end }) {
  const title = encodeURIComponent(String(article).replace(/ /g, "_"));
  return new URL(`en.wikipedia/all-access/user/${title}/daily/${apiStamp(start)}/${apiStamp(end)}`, base);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * ctx:
 *   articles   [{subject, article}] (confirmed aliases only)
 *   start,end  civil dates "YYYY-MM-DD" (inclusive)
 *   userAgent  config/sources.yml defaults.user_agent
 */
export async function fetchPageviews(ctx) {
  const base = ctx.source?.endpoint ?? "https://wikimedia.org/api/rest_v1/metrics/pageviews/per-article/";
  const wait = (ctx.source?.min_seconds_between_requests ?? ctx.defaults?.min_seconds_between_requests ?? 0) * MS_PER_SECOND;
  const doFetch = ctx.fetchFn ?? fetch;
  const doSleep = ctx.sleepFn ?? sleep;
  const results = [];
  const failures = [];
  for (const [i, a] of (ctx.articles ?? []).entries()) {
    if (i > 0 && wait) await doSleep(wait);
    try {
      const res = await doFetch(articleUrl(base, { article: a.article, start: ctx.start, end: ctx.end }), {
        headers: { "user-agent": ctx.userAgent ?? FALLBACK_USER_AGENT, accept: "application/json" },
        signal: ctx.signal,
      });
      if (!res.ok) throw new Error(`pageviews HTTP ${res.status}`);
      const json = await res.json();
      results.push({ subject: a.subject, article: a.article, items: json.items ?? [] });
    } catch (e) {
      failures.push({ subject: a.subject, reason: e.message });
    }
  }
  return { results, failures };
}

/** -> {series: {candidate: [{date, views}]}, failures}. Missing days stay missing. */
export function normalisePageviews(raw) {
  const series = {};
  for (const r of raw?.results ?? []) {
    const points = [];
    for (const it of r.items ?? []) {
      const date = parseStamp(it.timestamp);
      if (!date || typeof it.views !== "number") continue;
      points.push({ date, views: it.views });
    }
    series[r.subject] = points.sort((a, b) => a.date.localeCompare(b.date));
  }
  return { series, failures: raw?.failures ?? [] };
}

export const pageviews = defineIngester({
  id: "wikipedia_pageviews",
  sourceId: "wikipedia_pageviews",
  kind: "attention",
  fixture: "pageviews/daily.yml",
  fetchLive: fetchPageviews,
  normalise: normalisePageviews,
});

export default pageviews;
