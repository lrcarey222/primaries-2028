/* ============================================================================
   SCHEMA — league/results.yml (the nominees and the contests)
   ----------------------------------------------------------------------------
   docs/design.md section 12. The Chair records each party's nominee when the
   nominee is formally nominated and accepts, citing a source. One record per
   party; the party SETTLES at the next weekly lock that sees it: the nominee is
   priced at endgame.settlement_prices.nominee (1.0) and every other candidate
   of the party at .others (0.0), and that final move scores like any other
   week (lib/settlement.js). A record a lock has seen is append-only.

   DELEGATE DIVIDENDS. `contests` records each primary or caucus: the pledged
   delegates each candidate won, citing a source. A contest is a list of
   REVISIONS, ordered by recorded_at, because allocations are corrected as states
   certify; the latest revision recorded by a lock is the one in force at that
   lock (lib/dividends.js). Optional, so a results file written before dividends
   existed stays valid.

   EARLY-STATE BONUS. A contest may name its config/league.yml calendar event
   (`event`); when that event is marked `early: true` the contest also pays the
   early-state bonus, split by each revision's `contest_delegates` (the total
   pledged delegates the contest awards), which every revision of an early
   contest must record. lib/dividends.js contestLink() holds the rules, shared
   with the scorer.

   GUARDRAIL 1: this is a Chair-confirmed league/ file, which is exactly where a
   real result belongs. GUARDRAIL 2: a party with no record is unresolved, never
   a loss for everyone; a candidate a revision does not list won no delegates
   there (the revision is the whole allocation as the source reports it).

   Read by scripts/10_price_lock.mjs (settlement, snapshots) and
   scripts/11_score_week.mjs (dividends), and checked by npm run validate.
   ============================================================================ */
import { S } from "../../lib/schema.js";
import { parseCivil, compareCivil, formatCivil, daysBetween } from "../../lib/calendar.js";
import { snapshotIssues, contestLink } from "../../lib/dividends.js";
import { nomineeSnapshotIssues } from "../../lib/settlement.js";

const CANDIDATE = /^[DR]-[A-Z0-9-]+$/;
const CONTEST_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
// config/league.yml calendar.events ids (config/schema/league.schema.js).
const EVENT_ID = /^[a-z0-9_]+$/;

export const nomineeRecord = S.object(
  {
    party: S.enum(["D", "R"]),
    winner: S.string({ pattern: CANDIDATE }),
    // Where the result comes from: the convention roll call, the acceptance, a
    // party release. Required, and at least a few characters of it.
    source: S.string({ minLength: 3 }),
    recorded_by: S.string({ minLength: 1 }),
    recorded_at: S.date({ withTime: true }),
    nominated_on: S.date(),
    note: S.string(),
  },
  { optional: ["nominated_on", "note"] },
);

/* Pledged delegates won, by candidate id. Whole delegates, never negative. */
const allocation = S.all([
  S.record(S.number({ integer: true, min: 0 })),
  S.check((v) => v && typeof v === "object" && Object.keys(v).every((k) => CANDIDATE.test(k)),
    `every key must be a candidate id (${CANDIDATE})`),
]);

export const revisionRecord = S.object(
  {
    // When the Chair recorded this allocation, ET civil time. A revision is
    // credited at the first lock at or after this moment (lib/dividends.js).
    recorded_at: S.date({ withTime: true }),
    recorded_by: S.string({ minLength: 1 }),
    delegates: allocation,
    // The total pledged delegates the contest awards, as this revision's source
    // reports it. Required on every revision of an early contest (the early-state
    // bonus is split by it); optional, and shown, otherwise.
    contest_delegates: S.number({ integer: true, min: 1 }),
    // A revision may cite its own source (a state's certification); the
    // contest's source covers it otherwise.
    source: S.string({ minLength: 3 }),
    note: S.string(),
  },
  { optional: ["contest_delegates", "source", "note"] },
);

export const contestRecord = S.object(
  {
    id: S.string({ pattern: CONTEST_ID }),
    party: S.enum(["D", "R"]),
    label: S.string({ minLength: 1 }),
    // The civil day voting ended (ET). Decides whose roster is paid (the week containing it).
    date: S.date(),
    // The config/league.yml calendar.events id this contest is. An event marked
    // early: true makes it an early contest (the early-state bonus). Optional:
    // a contest with no event pays no bonus.
    event: S.string({ pattern: EVENT_ID }),
    source: S.string({ minLength: 3 }),
    revisions: S.array(revisionRecord, { min: 1 }),
    note: S.string(),
  },
  { optional: ["event", "note"] },
);

export const schema = S.object(
  {
    meta: S.object({ version: S.string({ pattern: /^\d+\.\d+\.\d+$/ }) }),
    nominees: S.array(nomineeRecord),
    contests: S.array(contestRecord),
  },
  { optional: ["contests"] },
);

/** "2028-02-08" from a js-yaml Date or a string. */
export const civilDate = (v) => formatCivil(parseCivil(v), { withTime: false });

/** The latest revision of a contest (the list is ordered by recorded_at). */
export const latestRevision = (contest) => contest.revisions[contest.revisions.length - 1];

/** Sum of a revision's delegates. */
export const revisionTotal = (rev) => Object.values(rev.delegates ?? {}).reduce((a, n) => a + n, 0);

/**
 * @param {object} doc      parsed league/results.yml
 * @param {object} context  {
 *   parties: ["D","R"], status: league.status,
 *   delegates: config/league.yml `delegates` ({D: {pledged}}), for the party totals,
 *   firstLockDate: lock 0's lock_date (YYYY-MM-DD), for the early-contest warning,
 *   lastLockDate: the calendar's last lock date, for the after-the-season warning,
 *   snapshots: { [k]: that price lock's meta.contest_revisions }, for the append-only rule,
 *   nomineeSnapshots: { [k]: that price lock's meta.nominees }, for the nominees' append-only rule,
 *   events: buildEvents(calendar) (with each event's `early`), for the contests' event links
 *     and the early-state bonus rules (errors) as well as the plausibility warnings,
 *   and the plausibility context (pool, events, plausibility; see plausibility())
 * }
 */
export function crossChecks(doc, context = {}) {
  const errors = [];
  const warnings = [];
  const parties = context.parties ?? ["D", "R"];
  const seen = new Set();
  for (const n of doc.nominees) {
    if (!parties.includes(n.party)) errors.push(`nominee ${n.winner}: party ${n.party} is not one of the league's parties`);
    if (seen.has(n.party)) errors.push(`party ${n.party} has more than one recorded nominee — a party has one`);
    seen.add(n.party);
    if (!n.winner.startsWith(`${n.party}-`))
      errors.push(`nominee ${n.winner} is recorded for party ${n.party}, but the id belongs to another party`);
  }
  if (context.status === "settled" && !resultsComplete(doc, parties))
    errors.push(`league.status is "settled" but league/results.yml does not record a nominee for every party ` +
      `(${parties.filter((p) => !seen.has(p)).join(", ")} missing)`);

  if (context.nomineeSnapshots) errors.push(...nomineeSnapshotIssues({ nominees: doc.nominees, snapshots: context.nomineeSnapshots }));
  const c = contestChecks(doc.contests ?? [], { ...context, parties });
  errors.push(...c.errors);
  warnings.push(...c.warnings);
  return { errors, warnings };
}

/** The contest rules on their own (also used by lib-level tests). */
export function contestChecks(contests, context = {}) {
  const errors = [];
  const warnings = [];
  const parties = context.parties ?? ["D", "R"];
  const ids = new Set();
  const totals = {};
  const sameDay = new Map();
  // ONE EVENT, ONE CONTEST: event id -> the first contest that links it.
  const linkedBy = new Map();
  for (const c of contests) {
    const where = `contest ${c.id}`;
    if (ids.has(c.id)) errors.push(`${where}: the id is used more than once — contest ids are unique`);
    ids.add(c.id);
    if (!parties.includes(c.party)) errors.push(`${where}: party ${c.party} is not one of the league's parties`);
    const date = parseCivil(c.date);
    if (context.firstLockDate && compareCivil(date, parseCivil(context.firstLockDate)) <= 0)
      warnings.push(`${where} is dated ${civilDate(c.date)}, on or before lock 0 (${context.firstLockDate}): ` +
        `no week contains it, so it pays nobody`);
    if (context.lastLockDate && compareCivil(date, parseCivil(context.lastLockDate)) > 0)
      warnings.push(`${where} is dated ${civilDate(c.date)}, after the season's final lock (${context.lastLockDate}): ` +
        `the books are closed, so it pays nobody`);
    c.revisions.forEach((r, i) => {
      const at = `${where} revision ${i}`;
      for (const id of Object.keys(r.delegates ?? {})) {
        if (!id.startsWith(`${c.party}-`))
          errors.push(`${at}: ${id} is not a ${c.party} candidate — a contest's delegates belong to its party`);
      }
      const rec = parseCivil(r.recorded_at);
      if (compareCivil(rec, date) < 0)
        errors.push(`${at} is recorded at ${r.recorded_at}, before the contest's date (${civilDate(c.date)})`);
      if (i > 0 && compareCivil(rec, parseCivil(c.revisions[i - 1].recorded_at)) <= 0)
        errors.push(`${at} is recorded at ${r.recorded_at}, not after revision ${i - 1} (${c.revisions[i - 1].recorded_at}) — ` +
          `revisions are listed in the order they were recorded`);
    });
    // The event link and contest_delegates (the early-state bonus). Without the
    // calendar (no context.events) only the contest_delegates sum is checked.
    const link = contestLink({ contest: c, events: Array.isArray(context.events) ? context.events : null });
    errors.push(...link.errors);
    warnings.push(...link.warnings);
    // A party's calendar event is one contest, and an early one pays its bonus
    // once: a second contest linking it (a copied `event:` line) is an error,
    // even while the event's date is not set (nothing else would catch it). A
    // party-null event (a joint primary day) is shared by both parties' records.
    if (link.event !== null) {
      const ev = Array.isArray(context.events) ? context.events.find((e) => e.id === link.event) : null;
      const single = !ev || ev.early === true || (ev.party !== null && ev.party !== undefined);
      if (single && linkedBy.has(link.event))
        errors.push(`${where} and contest ${linkedBy.get(link.event)} both link event ${link.event}: one calendar event is one contest ` +
          `(an early event pays its early-state bonus once) — a copied \`event:\` line?`);
      else if (!linkedBy.has(link.event)) linkedBy.set(link.event, c.id);
    }
    totals[c.party] = (totals[c.party] ?? 0) + revisionTotal(latestRevision(c));
    warnings.push(...plausibility(c, context, sameDay));
  }
  // APPEND-ONLY: a revision a sealed price lock saw is never edited or deleted.
  if (context.snapshots) errors.push(...snapshotIssues({ contests, snapshots: context.snapshots }));
  for (const [p, total] of Object.entries(totals)) {
    const pledged = context.delegates?.[p]?.pledged;
    if (pledged !== undefined && total > pledged)
      errors.push(`party ${p}: the contests' latest revisions hand out ${total} pledged delegates, more than the ` +
        `${pledged} in config/league.yml delegates.${p}.pledged`);
  }
  return { errors, warnings };
}

/**
 * PLAUSIBILITY: warnings, never errors (a contest may be missing from the
 * calendar, and an unusual allocation can be real), for the typos that would
 * otherwise pay, or fail to pay, silently once a lock seals them. Each check
 * runs only when its context is supplied.
 *   pool          candidate ids in any price lock: a delegate id outside it
 *                 pays nobody (a typo for a rostered candidate?)
 *   events        config/league.yml calendar.events: a contest dated on no
 *                 scheduled contest of its party (a year typo?)
 *   plausibility  config/scoring.yml results.plausibility: a revision recorded
 *                 more than max_record_lag_days after the contest (or the
 *                 previous revision), or handing out more than
 *                 max_contest_share of the party's pledged delegates, or whose
 *                 contest_delegates (the contest's own total, which splits the
 *                 early-state bonus) is itself more than that share of them
 * Two contests of one party on one day are flagged too: both pay.
 */
function plausibility(c, context, sameDay) {
  const out = [];
  const where = `contest ${c.id}`;
  const day = civilDate(c.date);
  const pool = context.pool ? new Set(context.pool) : null;
  if (pool && pool.size) {
    const named = new Set(c.revisions.flatMap((r) => Object.keys(r.delegates ?? {}).filter((id) => r.delegates[id] > 0)));
    for (const id of named) {
      if (!pool.has(id))
        out.push(`${where}: ${id} is not in the candidate pool (no price lock lists it), so its delegates pay nobody — a typo?`);
    }
  }
  if (Array.isArray(context.events)) {
    const d = parseCivil(day);
    const match = context.events.some((e) => e.kind === "contest" && (e.party === null || e.party === undefined || e.party === c.party) &&
      e.date !== null && e.date !== undefined && e.status !== "tbd" &&
      compareCivil(d, parseCivil(e.date)) >= 0 && compareCivil(d, parseCivil(e.date_end ?? e.date)) <= 0);
    if (!match) {
      const undated = context.events.some((e) => e.kind === "contest" && (e.party === null || e.party === undefined || e.party === c.party) &&
        (e.date === null || e.date === undefined || e.status === "tbd"));
      out.push(`${where} is dated ${day}, which matches no ${c.party} contest in config/league.yml calendar.events — a typo in the date (or the year)` +
        `${undated ? `, or the contest of an event whose date is not set yet` : ""}?`);
    }
  }
  const plaus = context.plausibility;
  if (plaus) {
    c.revisions.forEach((r, i) => {
      const from = i === 0 ? c.date : c.revisions[i - 1].recorded_at;
      const lag = daysBetween(parseCivil(from), parseCivil(r.recorded_at));
      if (plaus.max_record_lag_days !== undefined && lag > plaus.max_record_lag_days)
        out.push(`${where} revision ${i} is recorded ${lag} days after ${i === 0 ? "the contest" : `revision ${i - 1}`} ` +
          `(more than results.plausibility.max_record_lag_days, ${plaus.max_record_lag_days}) — a typo in recorded_at? It decides the lock that credits it.`);
      const pledged = context.delegates?.[c.party]?.pledged;
      if (plaus.max_contest_share !== undefined && pledged > 0 && revisionTotal(r) / pledged > plaus.max_contest_share)
        out.push(`${where} revision ${i} hands out ${revisionTotal(r)} of ${pledged} pledged ${c.party} delegates, more than ` +
          `results.plausibility.max_contest_share (${plaus.max_contest_share}) — a typo in a count?`);
      // The same bound on the contest's own total: no single contest awards
      // more than that share, so a larger contest_delegates is a typo too.
      const own = r.contest_delegates;
      if (plaus.max_contest_share !== undefined && pledged > 0 && own !== undefined && own !== null && own / pledged > plaus.max_contest_share)
        out.push(`${where} revision ${i} says the contest awards ${own} of ${pledged} pledged ${c.party} delegates (contest_delegates), more than ` +
          `results.plausibility.max_contest_share (${plaus.max_contest_share}) — a typo in contest_delegates?`);
    });
  }
  const key = `${c.party}|${day}`;
  if (sameDay.has(key))
    out.push(`${where} and contest ${sameDay.get(key)} are both ${c.party} contests on ${day} — possibly the same contest recorded twice? Both pay.`);
  else sameDay.set(key, c.id);
  return out;
}

/** True when every party has a recorded nominee. */
export function resultsComplete(doc, parties = ["D", "R"]) {
  const recorded = new Set((doc?.nominees ?? []).map((n) => n.party));
  return parties.every((p) => recorded.has(p));
}
