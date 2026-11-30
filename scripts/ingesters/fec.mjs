#!/usr/bin/env node
/* ============================================================================
   INGESTER — openFEC, for the Declared and Out badges on The Wire.
   ----------------------------------------------------------------------------
   Context only, never scored (docs/design.md section 9). Verified source with an
   account key (FEC_API_KEY, read through scripts/lib/env.js); without the key the
   ingest gate refuses the live fetch and records a gap.

   Only candidates with a Chair-confirmed FEC id in league/aliases.yml are asked
   about: a badge on the wrong person is worse than no badge.

   Two requests per FEC candidate id (field names checked against live responses
   on 2026-11-29):
     /v1/filings/?candidate_id=ID&form_type=F2&sort=-receipt_date
        -> results[{form_type, receipt_date, election_year, amendment_indicator, ...}]
        Form 2 is the statement of candidacy: the Declared badge.
     /v1/candidate/ID/committees/?designation=P
        -> results[{committee_id, designation, filing_frequency, cycles, last_file_date, ...}]
        filing_frequency T / A is a terminated principal committee: the Out badge.
   lib/wire.js fecBadges() turns these records into badges.
   ============================================================================ */
import { defineIngester } from "../lib/ingest.js";
import { apiKeyFor } from "../lib/env.js";

const MS_PER_SECOND = 1000; // literal-ok: milliseconds in a second
const PER_PAGE = 20; // literal-ok: more Form 2 filings than any candidate files in a cycle
const FALLBACK_USER_AGENT = "superdelegates/0.1 (private non-commercial fantasy league)";

export function filingsUrl(base, fecId, key) {
  const url = new URL("filings/", base);
  url.searchParams.set("candidate_id", fecId);
  url.searchParams.set("form_type", "F2");
  url.searchParams.set("sort", "-receipt_date");
  url.searchParams.set("per_page", String(PER_PAGE));
  url.searchParams.set("api_key", key);
  return url;
}

export function committeesUrl(base, fecId, key) {
  const url = new URL(`candidate/${encodeURIComponent(fecId)}/committees/`, base);
  url.searchParams.set("designation", "P");
  url.searchParams.set("per_page", String(PER_PAGE));
  url.searchParams.set("api_key", key);
  return url;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * ctx:
 *   mapped     [{subject, fec_ids: [..]}] from lib/wire.js aliasFor (confirmed only)
 *   userAgent  config/sources.yml defaults.user_agent
 *   fetchFn, sleepFn  injectable for tests
 */
export async function fetchFec(ctx) {
  const key = apiKeyFor(ctx.source?.key_env ?? "FEC_API_KEY");
  if (!key) throw new Error("FEC_API_KEY is not set");
  const base = ctx.source?.endpoint ?? "https://api.open.fec.gov/v1/";
  const wait = (ctx.source?.min_seconds_between_requests ?? ctx.defaults?.min_seconds_between_requests ?? 0) * MS_PER_SECOND;
  const doFetch = ctx.fetchFn ?? fetch;
  const doSleep = ctx.sleepFn ?? sleep;
  const headers = { "user-agent": ctx.userAgent ?? FALLBACK_USER_AGENT, accept: "application/json" };

  const getJson = async (url) => {
    const res = await doFetch(url, { headers, signal: ctx.signal });
    if (!res.ok) throw new Error(`FEC HTTP ${res.status}`);
    return res.json();
  };

  const results = [];
  const failures = [];
  let first = true;
  for (const m of ctx.mapped ?? []) {
    for (const fecId of m.fec_ids ?? []) {
      try {
        if (!first && wait) await doSleep(wait);
        first = false;
        const filings = await getJson(filingsUrl(base, fecId, key));
        if (wait) await doSleep(wait);
        const committees = await getJson(committeesUrl(base, fecId, key));
        results.push({ subject: m.subject, fec_id: fecId, filings: filings.results ?? [], committees: committees.results ?? [] });
      } catch (e) {
        // Never echo the URL: it carries the key.
        failures.push({ subject: m.subject, fec_id: fecId, reason: e.message });
      }
    }
  }
  return { results, failures };
}

/** Keep only the fields the badges need. */
export function normaliseFec(raw) {
  const bySubject = {};
  for (const r of raw?.results ?? []) {
    (bySubject[r.subject] ??= []).push({
      fec_id: r.fec_id,
      filings: (r.filings ?? []).map((f) => ({
        form_type: f.form_type ?? null,
        receipt_date: f.receipt_date ? String(f.receipt_date).slice(0, 10) : null, // literal-ok: YYYY-MM-DD
        election_year: f.election_year ?? null,
        amendment_indicator: f.amendment_indicator ?? null,
      })),
      committees: (r.committees ?? []).map((c) => ({
        committee_id: c.committee_id ?? null,
        designation: c.designation ?? null,
        filing_frequency: c.filing_frequency ?? null,
        cycles: c.cycles ?? [],
        last_file_date: c.last_file_date ?? null,
      })),
    });
  }
  return { records: bySubject, failures: raw?.failures ?? [] };
}

export const fec = defineIngester({
  id: "fec_badges",
  sourceId: "fec",
  kind: "fundamentals",
  fixture: "fec/candidates.yml",
  fetchLive: fetchFec,
  normalise: normaliseFec,
});

export default fec;
