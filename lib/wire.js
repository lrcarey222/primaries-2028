/* ============================================================================
   THE WIRE — per-candidate news feeds, badges, attention, "why did it move?"
   ----------------------------------------------------------------------------
   Pure. Takes accumulated articles, cached tags, FEC records, pageviews and
   display marks; returns what the site shows. No IO, no clock: "today" is an
   argument.

   NEWS NEVER SCORES (docs/design.md section 9). The market already prices the
   news; scoring it would count it twice. Nothing in this file feeds a ledger
   row. Outlet counts order a feed, tags label it, badges and sparklines decorate
   it, and "why did it move?" is labelled as context, not cause.

   GUARDRAIL 1. No candidate, year-of-race or name is written here. Candidates
   arrive from the sealed price lock and league/aliases.yml; the season year
   from config/league.yml.
   ============================================================================ */
import { dedupe, rankClusters } from "./cluster.js";
import { NA, isMissing, encode } from "./na.js";
import { parseCivil, addDays, formatCivil } from "./calendar.js";

/* GDELT's single condition of use: cite it and link to it wherever its data is
   shown (config/sources.yml gdelt.tos_note). Every Wire payload carries this. */
export const GDELT_ATTRIBUTION = Object.freeze({
  text: "News via the GDELT Project",
  url: "https://www.gdeltproject.org/",
});

export const WHY_MOVED_LABEL = "Context, not cause: stories from the same week, not an explanation of the price.";

const DATE_LENGTH = 10; // literal-ok: "YYYY-MM-DD"
const MONTH_LENGTH = 7; // literal-ok: "YYYY-MM"
const EPSILON = 1e-9; // literal-ok: float tolerance on a threshold comparison

const dateOf = (iso) => String(iso ?? "").slice(0, DATE_LENGTH);
const civilDate = (d) => formatCivil(parseCivil(dateOf(d)), { withTime: false });
const shiftDate = (d, days) => formatCivil(addDays(parseCivil(dateOf(d)), days), { withTime: false });

/** "2026-12-03T14:00:00Z" -> "2026-12". The league/news/YYYY-MM.yml key. */
export function monthKey(isoDate) {
  const m = String(isoDate ?? "").slice(0, MONTH_LENGTH);
  if (!/^\d{4}-\d{2}$/.test(m)) throw new TypeError(`not a dated item: ${isoDate}`);
  return m;
}

/* --------------------------------------------------------------------------
   Candidates: the pool, holdings and aliases
   --------------------------------------------------------------------------
   These read files other modules own (league/prices, league/rosters,
   league/aliases.yml). They read only the fields this layer needs and tolerate
   the reasonable shapes, so the news layer does not break when those files gain
   a field.
   -------------------------------------------------------------------------- */

function rowsOf(block) {
  if (!block) return [];
  if (Array.isArray(block)) return block;
  if (typeof block === "object") return Object.entries(block).map(([id, v]) => ({ id, ...(v ?? {}) }));
  return [];
}

/**
 * The pooled candidates from a sealed league/prices/week-NN.yml.
 * Reads `candidates` (a record keyed by id, as lib/market.js writes it, or a
 * list); a row is pooled unless it says `eligible: false`. The display name is
 * `label`. Returns [{id, name, party}] sorted by id.
 */
export function poolFromPriceLock(doc) {
  const rows = rowsOf(doc?.candidates ?? doc?.pool);
  const out = [];
  for (const r of rows) {
    const id = r.id ?? r.candidate;
    if (!id) continue;
    const pooled = r.eligible ?? r.in_pool ?? r.pooled ?? true;
    if (pooled === false) continue;
    out.push({ id, name: r.label ?? r.name ?? r.display_name ?? null, party: r.party ?? String(id).split("-")[0] });
  }
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

/** Candidates on any team's roster in a league/rosters/week-NN.yml. */
export function rosteredCandidates(rostersDoc) {
  const out = new Set();
  for (const t of rostersDoc?.teams ?? []) {
    for (const c of t?.candidates ?? []) if (c?.candidate) out.add(c.candidate);
  }
  return [...out].sort();
}

/**
 * The news-relevant part of one league/aliases.yml entry (schema: lib/aliases.js
 * aliasEntry): `candidates: {id: {label, confirmed, fec: {candidate_id,
 * confirmed}, news_query}}`. Lists and a few older field spellings (name,
 * fec_ids) are tolerated.
 *
 * Only a Chair-confirmed entry supplies an FEC mapping, a Wikipedia article or a
 * query override: an automatic name match is a proposal, and a wrong FEC id
 * would put a false badge on a real person. The FEC id additionally needs its
 * own `fec.confirmed: true`.
 *
 * The Wikipedia article is an explicit `wikipedia` field when the aliases
 * schema has one, else the confirmed label with spaces as underscores.
 */
export function aliasFor(aliases, id) {
  const block = aliases && typeof aliases === "object" && "candidates" in aliases ? (aliases.candidates ?? {}) : (aliases ?? {});
  const entry = rowsOf(block).find((r) => (r.id ?? r.candidate) === id);
  if (!entry) return { id, name: null, confirmed: false, news_query: null, fec_ids: [], wikipedia: null };
  const confirmed = entry.confirmed === true;
  const name = entry.label ?? entry.name ?? entry.display_name ?? null;
  const fecObj = entry.fec && typeof entry.fec === "object" ? entry.fec : null;
  const fecConfirmed = fecObj && "confirmed" in fecObj ? fecObj.confirmed === true : true;
  const fec = fecObj?.candidate_ids ?? fecObj?.candidate_id ?? entry.fec_ids ?? entry.fec_candidate_ids ?? entry.fec_id ?? [];
  const article = entry.wikipedia ?? entry.wikipedia_article ?? (name ? String(name).trim().replace(/\s+/g, "_") : null);
  return {
    id,
    name,
    confirmed,
    news_query: confirmed ? (entry.news_query ?? entry.news?.query ?? null) : null,
    fec_ids: confirmed && fecConfirmed ? (Array.isArray(fec) ? fec : [fec]).filter(Boolean).map(String) : [],
    wikipedia: confirmed ? article : null,
  };
}

/* --------------------------------------------------------------------------
   GDELT queries
   -------------------------------------------------------------------------- */

/**
 * The GDELT DOC 2.0 query for one candidate:
 *   "<name>" AND (<season> OR president OR presidential OR primary)
 * A Chair-confirmed `news_query` in league/aliases.yml replaces it whole (for a
 * common surname, a nickname, or a name GDELT tokenises badly).
 * Returns null when there is no name to search for: a gap, not a guess.
 */
export function queryForCandidate({ name, season, override }) {
  if (override && String(override).trim()) return String(override).trim();
  const clean = String(name ?? "").replace(/["()]/g, "").trim();
  if (!clean) return null;
  const phrase = /\s/.test(clean) ? `"${clean}"` : clean;
  return `${phrase} AND (${season} OR president OR presidential OR primary)`;
}

/**
 * Daily accumulation: merge freshly fetched items into what is already stored.
 * The key is subject + url (or id); the stored copy wins, so an item keeps the
 * date it was first recorded with. Returns {items, added} sorted by date then id.
 */
export function mergeItems(existing, incoming) {
  const key = (i) => `${i.subject}::${i.url ?? i.id}`;
  const byKey = new Map();
  for (const i of existing ?? []) byKey.set(key(i), i);
  let added = 0;
  for (const i of incoming ?? []) {
    if (byKey.has(key(i))) continue;
    byKey.set(key(i), i);
    added++;
  }
  const items = [...byKey.values()].sort(
    (a, b) => String(a.date).localeCompare(String(b.date)) || key(a).localeCompare(key(b)),
  );
  return { items, added };
}

/* --------------------------------------------------------------------------
   Clusters and tags
   -------------------------------------------------------------------------- */

/** Collapse republications with the configured window and similarity. */
export function clusterItems(items, newsCfg) {
  return dedupe(items, { windowHours: newsCfg.cluster_window_hours, threshold: newsCfg.cluster_similarity });
}

/**
 * Attach cached tags (keyed by cluster id) to clusters. A cluster with no
 * cached tag, or an untagged record, gets tag null; nothing is guessed here.
 */
export function attachTags(clusters, tagsById) {
  const lookup = tagsById instanceof Map ? tagsById : new Map(Object.entries(tagsById ?? {}));
  return clusters.map((c) => {
    const t = lookup.get(c.id);
    return {
      ...c,
      tag: t?.tag ?? null,
      is_2028_race: typeof t?.is_2028_race === "boolean" ? t.is_2028_race : null,
      tag_mode: t?.mode ?? null,
    };
  });
}

/** The site's view of one cluster: no model reasoning, nothing editorial. */
export function clusterView(c) {
  return {
    id: c.id,
    subject: c.subject,
    title: c.representative.title,
    url: c.representative.url ?? null,
    domain: c.representative.domain ?? null,
    first_seen: c.first_seen,
    last_seen: c.last_seen,
    outlet_count: c.outlet_count,
    outlets: c.outlets ?? [],
    tag: c.tag ?? null,
    is_2028_race: c.is_2028_race ?? null,
    articles: c.items.map((i) => ({ title: i.title, url: i.url ?? null, domain: i.domain ?? null, date: i.date })),
  };
}

/**
 * One candidate's feed: clusters last seen inside the window ending `asOf`,
 * ranked by outlet count, at most `size`. Stories the tagger marked as not
 * about the race are left out and counted, so a namesake does not fill the
 * feed but the omission is visible.
 */
export function feedFor(candidate, clusters, { asOf, windowDays, size }) {
  const from = shiftDate(asOf, -windowDays);
  const to = civilDate(asOf);
  const inWindow = clusters.filter(
    (c) => c.subject === candidate && dateOf(c.last_seen) > from && dateOf(c.first_seen) <= to,
  );
  const offTopic = inWindow.filter((c) => c.is_2028_race === false);
  const shown = rankClusters(inWindow.filter((c) => c.is_2028_race !== false)).slice(0, size);
  return { candidate, clusters: shown.map(clusterView), off_topic_hidden: offTopic.length, window: { from, to } };
}

/* --------------------------------------------------------------------------
   "Why did it move?"
   -------------------------------------------------------------------------- */

/** The latest mark on or before `date`, or null. Marks: [{date, value}]. */
export function markOnOrBefore(marks, date) {
  const target = civilDate(date);
  let best = null;
  for (const m of marks ?? []) {
    const d = dateOf(m.date);
    if (d <= target && (!best || d > dateOf(best.date))) best = m;
  }
  return best;
}

/**
 * For a HELD candidate: if the display mark moved by at least
 * why_moved_threshold over why_moved_window_days ending `asOf`, return the top
 * why_moved_top_clusters clusters first seen in that window, labelled as
 * context, not cause.
 *
 * Returns {status: "moved"|"steady"|"na", ...}. A missing mark at either end is
 * "na" (GUARDRAIL 2): no change is computed from a hole.
 */
export function whyMoved({ candidate, marks, clusters, asOf, newsCfg }) {
  const end = civilDate(asOf);
  const start = shiftDate(asOf, -newsCfg.why_moved_window_days);
  const to = markOnOrBefore(marks, end);
  const from = markOnOrBefore(marks, start);
  if (!to || !from || isMissing(to.value) || isMissing(from.value)) {
    return { candidate, status: "na", reason: "no display mark at one end of the window", window: { from: start, to: end } };
  }
  const change = to.value - from.value;
  const base = { candidate, from: { date: dateOf(from.date), value: from.value }, to: { date: dateOf(to.date), value: to.value }, change, window: { from: start, to: end } };
  if (Math.abs(change) + EPSILON < newsCfg.why_moved_threshold) return { ...base, status: "steady" };

  const week = clusters.filter(
    (c) => c.subject === candidate && c.is_2028_race !== false && dateOf(c.first_seen) > start && dateOf(c.first_seen) <= end,
  );
  return {
    ...base,
    status: "moved",
    label: WHY_MOVED_LABEL,
    clusters: rankClusters(week).slice(0, newsCfg.why_moved_top_clusters).map(clusterView),
  };
}

/* --------------------------------------------------------------------------
   FEC badges: Declared and Out
   -------------------------------------------------------------------------- */

const FEC_CYCLE_YEARS = 2; // literal-ok: an FEC election cycle spans two calendar years
const TERMINATED = new Set(["T", "A"]); // FEC filing_frequency: terminated, administratively terminated

/**
 * Badges for one candidate from normalised FEC records (scripts/ingesters/fec.mjs):
 *   records: [{fec_id, filings: [{form_type, receipt_date, election_year}],
 *              committees: [{committee_id, designation, filing_frequency, cycles, last_file_date}]}]
 * - Declared: the earliest Form 2 (statement of candidacy) for `electionYear`.
 * - Out: a principal campaign committee active in the current cycle that is
 *   terminated. An old campaign's terminated committee does not count.
 * Each badge cites the FEC id it came from. No record -> both null (no badge),
 * which the site shows as "no filing found", never as "not running".
 */
export function fecBadges(records, { electionYear }) {
  let declared = null;
  let out = null;
  for (const r of records ?? []) {
    for (const f of r.filings ?? []) {
      if (f.form_type !== "F2" || Number(f.election_year) !== Number(electionYear) || !f.receipt_date) continue;
      const date = dateOf(f.receipt_date);
      if (!declared || date < declared.date) declared = { date, fec_id: r.fec_id, form_type: "F2" };
    }
    for (const c of r.committees ?? []) {
      if (c.designation !== "P" || !TERMINATED.has(c.filing_frequency)) continue;
      const cycles = (c.cycles ?? []).map(Number);
      const current = cycles.some((y) => y >= Number(electionYear) - FEC_CYCLE_YEARS);
      if (!current) continue;
      out = { date: c.last_file_date ? dateOf(c.last_file_date) : null, fec_id: r.fec_id, committee_id: c.committee_id };
    }
  }
  return { declared, out };
}

/* --------------------------------------------------------------------------
   Attention: Wikimedia pageviews sparkline (flavour only)
   -------------------------------------------------------------------------- */

/**
 * A daily series of `days` days ending `endDate` (inclusive). A day with no
 * point is NA, never 0: zero views is a claim, a missing day is a gap.
 */
export function attentionSeries(points, { endDate, days }) {
  const byDate = new Map((points ?? []).map((p) => [dateOf(p.date), p.views]));
  const series = [];
  for (let k = days - 1; k >= 0; k--) {
    const date = shiftDate(endDate, -k);
    const v = byDate.get(date);
    series.push({ date, views: typeof v === "number" && Number.isFinite(v) ? v : NA });
  }
  return series;
}

/* --------------------------------------------------------------------------
   The bundle the site loads (generated/wire.js)
   -------------------------------------------------------------------------- */

/**
 * Assemble everything the site shows for The Wire. All inputs are plain data;
 * NA values are encoded with lib/na.js encode() so the payload serialises.
 *
 * @param {object} a
 *   candidates  [{id, name}] the pool (feeds are built for these)
 *   held        [id] candidates someone holds (why-moved is computed for these)
 *   clusters    tagged clusters (attachTags output)
 *   badges      {id: fecBadges output}
 *   attention   {id: [{date, views}]}
 *   marks       {id: [{date, value}]} display marks from daily snapshots
 *   asOf        "YYYY-MM-DD"
 *   newsCfg     config/scoring.yml news
 *   generatedAt civil datetime string, stamped by the caller
 */
export function buildWireBundle({ candidates, held = [], clusters, badges = {}, attention = {}, marks = {}, asOf, newsCfg, generatedAt }) {
  const heldSet = new Set(held);
  const out = {};
  for (const c of candidates) {
    const feed = feedFor(c.id, clusters, { asOf, windowDays: newsCfg.wire_window_days, size: newsCfg.wire_feed_size });
    const series = attention[c.id] ? attentionSeries(attention[c.id], { endDate: shiftDate(asOf, -1), days: newsCfg.attention_days }) : null;
    out[c.id] = {
      id: c.id,
      name: c.name ?? null,
      feed: feed.clusters,
      off_topic_hidden: feed.off_topic_hidden,
      badges: badges[c.id] ?? { declared: null, out: null },
      attention: series ? series.map((p) => ({ date: p.date, views: encode(p.views) })) : null,
      why_moved: heldSet.has(c.id)
        ? whyMoved({ candidate: c.id, marks: marks[c.id] ?? [], clusters, asOf, newsCfg })
        : null,
    };
  }
  return {
    meta: {
      as_of: civilDate(asOf),
      generated_at: generatedAt ?? null,
      attribution: { ...GDELT_ATTRIBUTION },
      window_days: newsCfg.wire_window_days,
      scored: false,
    },
    candidates: out,
  };
}
