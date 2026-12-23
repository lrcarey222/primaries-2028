/* ============================================================================
   DIVIDENDS — primary and caucus results, paid to the roster that held them.
   ----------------------------------------------------------------------------
   docs/design.md section 11. Delegate dividends (decided by the Chair, kept in
   the season-long format as bonus points). For each contest e recorded in
   league/results.yml `contests`, the team whose roster held candidate c in the
   WEEK CONTAINING THE CONTEST DATE earns

       delegate_component = points.scale x results.delegate_payout x won_c(e) / pledged(party)

   where pledged(party) is that party's total in config/league.yml `delegates`.
   A candidate who swept every pledged delegate earns points.scale x
   delegate_payout (5,000 points) across the whole primary season.

   EARLY-STATE BONUS. A contest linked (its `event`) to a calendar event marked
   `early: true` also earns

       early_component = points.scale x results.early_state_bonus x won_c(e) / contest_delegates(e)

   split by the contest's OWN delegates, so sweeping one early contest earns
   points.scale x early_state_bonus (500 points) whatever the state's size. Each
   component is rounded to points.precision on its own; the row's value is
   their sum. contestLink() decides which contests are early.

   WHO IS PAID (rosterWeek). Week k is (lock_date(k-1), lock_date(k)] on civil
   dates: a contest ON a lock day belongs to the week ending that day (locks are
   23:59:59 ET, after the polls close). The team rostering c in that week
   (league/rosters/week-NN.yml) is paid; a contest on or before lock 0's day, or
   after the season's final lock, pays nobody; nor does a candidate on no
   roster that week. Past rosters never change, so the payee is fixed once the
   week has started.

   WHEN IT IS CREDITED (creditWeek). A revision is credited in the ledger of
   the first weekly lock L whose lock moment (23:59 on its day) is at or after
   its recorded_at AND whose sealed price lock saw it (meta.contest_revisions,
   written by scripts/10_price_lock.mjs), and never before the lock that ends
   the contest's week. A lock record without the field (a fixture) is judged
   by recorded_at alone. A revision recorded after the season's final lock is
   never credited (the books are closed). The first credit for a contest and
   candidate is a `dividend` row; each later revision a `dividend_adjustment`
   worth (new value - what was already credited), to the SAME team. A credit
   counts in the crediting week's score (and so its matchup). Points have no
   floor: a negative adjustment applies in full.

   CLAIMS AFTER A CONTEST GAIN NOTHING FROM IT (design section 8). A claim or
   trade processed at lock k first rosters the candidate for week k+1; every
   contest a manager can know before lock k's claim deadline is dated on or
   before lock_date(k), so it pays the old roster. lib/calendar.js checkWeeks
   enforces the one invariant this needs (claim deadline at or before the lock).

   This module is the calendar, the arithmetic and the snapshots; the ledger
   rows themselves are built by lib/season.js dividendRows().

   Pure. No IO, no clock, no config imports.
   ============================================================================ */
import { parseCivil, compareCivil, formatCivil, weekOfDate } from "./calendar.js";
import { formatPoints } from "./points.js";

export const DIVIDEND_KINDS = Object.freeze(["dividend", "dividend_adjustment"]);

/** "2028-02-08" from a js-yaml Date or a civil string. */
export function civilDay(v) {
  return formatCivil(parseCivil(v), { withTime: false });
}

/** "2028-02-09T10:00" from a js-yaml Date or a civil string. */
export function civilMoment(v) {
  return formatCivil(parseCivil(v));
}

/**
 * The week whose roster is paid for a contest on `date`: the k >= 1 with
 * lock_date(k-1) < date <= lock_date(k). null when the contest is on or before
 * lock 0's day (nobody rostered anything yet) or after the last lock.
 * @param {object} args { date, weeks: buildWeeks(), finalLock?: the season's final lock index }
 */
export function rosterWeek({ date, weeks, finalLock = null }) {
  const k = weekOfDate(civilDay(date), weeks);
  if (k === null || k === 0) return null;
  if (finalLock !== null && finalLock !== undefined && k > finalLock) return null;
  return k;
}

/**
 * The lock at which a revision recorded at `recordedAt` is credited: the first
 * lock k >= from, k <= finalLock, whose price_lock moment is at or after it and
 * whose sealed record saw it. null when no lock of the season does (recorded
 * after the final lock: never credited).
 *
 * @param {object} args
 *   recordedAt  civil "YYYY-MM-DDTHH:MM"
 *   weeks       buildWeeks()
 *   from        the first lock that may credit it (the lock ending the contest's week)
 *   finalLock   the season's final lock index (the last calendar lock while a party is open)
 *   seenAt      (k) => true | false | null: did lock k's sealed record list this
 *               revision? null when the lock has no snapshot (not written yet, or
 *               a fixture without one): then recorded_at alone decides.
 */
export function creditWeek({ recordedAt, weeks, from = 1, finalLock = null, seenAt = () => null }) {
  const t = parseCivil(recordedAt);
  for (const w of weeks) {
    if (w.k < from) continue;
    if (finalLock !== null && finalLock !== undefined && w.k > finalLock) break;
    if (compareCivil(t, parseCivil(w.price_lock)) > 0) continue;
    if (seenAt(w.k) === false) continue;
    return w.k;
  }
  return null;
}

/** A revision's key in a lock's snapshot. */
export const revisionKey = (contest, index) => `${contest}#${index}`;

/** A delegates map with zero entries dropped and keys sorted, for comparison. */
function canonicalDelegates(d) {
  return JSON.stringify(Object.keys(d ?? {}).filter((k) => Number(d[k]) !== 0).sort().map((k) => [k, Number(d[k])]));
}

/** A contest's linked calendar event, or null. */
const eventOf = (c) => (c?.event === undefined || c?.event === null ? null : c.event);
/** A revision's contest_delegates, or null. */
const contestDelegatesOf = (r) => (r?.contest_delegates === undefined || r?.contest_delegates === null ? null : Number(r.contest_delegates));

/**
 * What a price lock seals about league/results.yml: one entry per recorded
 * revision, {contest, revision, recorded_at, delegates, event, contest_delegates}
 * (event: the contest's linked calendar event; both null when absent).
 * scripts/10 writes it into the lock's meta.contest_revisions. Locks sealed
 * before the early-state bonus have no `event` / `contest_delegates` keys, and
 * snapshotIssues() then does not compare them.
 */
export function contestSnapshot(contests = []) {
  const out = [];
  for (const c of contests ?? []) {
    (c.revisions ?? []).forEach((r, index) => {
      out.push({
        contest: c.id, revision: index, recorded_at: civilMoment(r.recorded_at), delegates: { ...(r.delegates ?? {}) },
        event: eventOf(c), contest_delegates: contestDelegatesOf(r),
      });
    });
  }
  return out;
}


/** One candidate's delegate dividend for one contest, before rounding (the delegate component). */
export function dividendValue({ scale, payout, won, pledged }) {
  return (scale * payout * won) / pledged;
}

/**
 * One candidate's early-state bonus for one early contest, before rounding
 * (the early component): points.scale x early_state_bonus x won / contest_delegates.
 */
export function earlyBonusValue({ scale, bonus, won, contestDelegates }) {
  return (scale * bonus * won) / contestDelegates;
}

/** True when civil day `day` falls within [from, to], inclusive. */
function within(day, from, to) {
  const d = parseCivil(day);
  return compareCivil(d, parseCivil(from)) >= 0 && compareCivil(d, parseCivil(to)) <= 0;
}

/**
 * A contest record's link to config/league.yml calendar.events, and the rules
 * on its contest_delegates. Shared by the validator (config/schema/
 * results.schema.js) and the scorer (prepareContests), so both agree on which
 * contests are early.
 *
 *   event named      it must exist, be kind contest, be of the contest's party
 *                    (or party null), and its date..date_end must contain the
 *                    record's date (a warning, not an error, while the event's
 *                    date is null / tbd: nothing to check against; louder for
 *                    an early event, which then pays its bonus unchecked)
 *   no event         no bonus; a warning when the record's date falls on an early
 *                    event of its party (the Chair probably forgot to link it),
 *                    or when it falls on no dated contest of its party while an
 *                    early event of its party has no date yet (it may be that one)
 *   early contest    every revision records contest_delegates
 *   any revision     its delegates sum to no more than its contest_delegates
 *
 * The two revision rules are ERRORS ONLY ON THE LATEST REVISION. A revision a
 * price lock has sealed can never be edited (snapshotIssues), so a broken one
 * is fixed by appending a corrected revision; the broken earlier revision is
 * then a warning, and on an early contest it is WITHHELD: it pays no early-state
 * bonus at the locks it was in force (its delegate component still pays), and
 * the corrected revision credits the missing bonus as an ordinary
 * dividend_adjustment. Off an early contest contest_delegates only shows, so an
 * earlier overflow withholds nothing.
 *
 * @param {object} args { contest: a league/results.yml contest, events: calendar
 *   events (buildEvents() or the raw config list), or null when unknown: the
 *   event rules are then skipped and the contest is not early }
 * @returns {{event: string|null, early: boolean, errors: string[], warnings: string[],
 *   withheld: {[index: number]: string}}} withheld: the early contest's earlier
 *   revisions that pay no early-state bonus, with the reason
 */
export function contestLink({ contest: c, events = null }) {
  const errors = [];
  const warnings = [];
  const withheld = {};
  const where = `contest ${c.id}`;
  const id = eventOf(c);
  const day = civilDay(c.date);
  let early = false;
  if (Array.isArray(events)) {
    const dated = (e) => e.date !== null && e.date !== undefined && e.status !== "tbd";
    const span = (e) => [civilDay(e.date), e.date_end ? civilDay(e.date_end) : civilDay(e.date)];
    if (id !== null) {
      const e = events.find((x) => x.id === id);
      if (!e) errors.push(`${where}: event ${id} is not in config/league.yml calendar.events`);
      else if (e.kind !== "contest") errors.push(`${where}: event ${id} is a ${e.kind}, not a contest`);
      else if (e.party !== null && e.party !== undefined && e.party !== c.party)
        errors.push(`${where} is a ${c.party} contest, but event ${id} is a ${e.party} contest`);
      else {
        early = e.early === true;
        if (!dated(e)) {
          if (early)
            warnings.push(`${where} is linked to EARLY event ${id}, whose date is not set yet: it is paid the early-state bonus on a date ` +
              `(${day}) the calendar cannot check — make sure this record is that contest (no other contest may link ${id}), ` +
              `and set the event's date in config/league.yml once it is known`);
          else
            warnings.push(`${where} is linked to event ${id}, whose date is not set yet: its date (${day}) cannot be checked against the calendar`);
        } else {
          const [from, to] = span(e);
          if (!within(day, from, to))
            errors.push(`${where} is dated ${day}, but event ${id} is on ${from === to ? from : `${from} to ${to}`} — the wrong event, or a typo in the date?`);
        }
      }
    } else {
      const ofParty = (e) => e.party === null || e.party === undefined || e.party === c.party;
      const missed = events.find((e) => e.kind === "contest" && e.early === true && e.party === c.party && dated(e) && within(day, ...span(e)));
      if (missed)
        warnings.push(`${where} is dated ${day}, the day of early contest ${missed.id}, but names no event, so it pays no early-state bonus — ` +
          `add \`event: ${missed.id}\` (and contest_delegates on each revision) if it is that contest`);
      else {
        // An early event with no date yet cannot be matched by day. Prompt only
        // when the record falls on no dated contest of its party (the case the
        // generic calendar warning also flags), so a routine contest is quiet.
        const onCalendar = events.some((e) => e.kind === "contest" && ofParty(e) && dated(e) && within(day, ...span(e)));
        const undated = events.filter((e) => e.kind === "contest" && e.early === true && e.party === c.party && !dated(e)).map((e) => e.id);
        if (!onCalendar && undated.length)
          warnings.push(`${where} names no event, so it pays no early-state bonus, and early ${c.party} contest ${undated.join(", ")} has no date yet: ` +
            `if this is that contest, add \`event: ${undated[0]}\` (and contest_delegates on each revision) before a lock seals it, ` +
            `since a sealed contest's event link cannot change`);
      }
    }
  }
  const revisions = c.revisions ?? [];
  const last = revisions.length - 1;
  revisions.forEach((r, i) => {
    const at = `${where} revision ${i}`;
    const total = contestDelegatesOf(r);
    const problems = [];
    if (total === null) {
      if (early) problems.push(`contest_delegates is required on every revision of an early contest (event ${id}): the early-state bonus is split by it`);
    } else {
      const won = Object.values(r.delegates ?? {}).reduce((a, n) => a + Number(n), 0);
      if (won > total) problems.push(`hands out ${won} delegates, more than its contest_delegates (${total})`);
    }
    for (const p of problems) {
      const text = p.startsWith("hands out") ? `${at} ${p}` : `${at}: ${p}`;
      if (i === last) errors.push(text);
      else if (early) {
        withheld[i] = p;
        warnings.push(`${text}; superseded by revision ${last}, so it pays no early-state bonus at the locks it was in force ` +
          `(its delegate dividend still pays, and the later revision credits the bonus as an adjustment)`);
      } else warnings.push(`${text}; superseded by revision ${last} (contest_delegates only shows off an early contest, so nothing is withheld)`);
    }
  });
  return { event: id, early, errors, warnings, withheld };
}

/**
 * The fields of a revision (and its contest's event link) a snapshot entry
 * compares, as text. `event` and `contest_delegates` are compared only when the
 * entry has the key: a lock sealed before the early-state bonus has neither.
 */
function sealedFields(entry, contest, revision) {
  const then = [`recorded_at ${civilMoment(entry.recorded_at)}`, `delegates ${canonicalDelegates(entry.delegates)}`];
  const now = [`recorded_at ${civilMoment(revision.recorded_at)}`, `delegates ${canonicalDelegates(revision.delegates)}`];
  if (Object.hasOwn(entry, "event")) {
    then.push(`event ${entry.event ?? "none"}`);
    now.push(`event ${eventOf(contest) ?? "none"}`);
  }
  if (Object.hasOwn(entry, "contest_delegates")) {
    then.push(`contest_delegates ${contestDelegatesOf(entry) ?? "none"}`);
    now.push(`contest_delegates ${contestDelegatesOf(revision) ?? "none"}`);
  }
  return { then: then.join(", "), now: now.join(", ") };
}

/**
 * APPEND-ONLY. A revision a sealed lock saw (its meta.contest_revisions) must
 * still read as it did then: the same recorded_at and the same delegates (a
 * zero entry added or dropped is no change), and, for a lock that recorded
 * them, the same contest event link and contest_delegates. One error per
 * revision that has since been edited or deleted, naming the first lock that
 * saw it.
 * @param {object} args { contests: league/results.yml contests, snapshots: { [k]: list | null } }
 * @returns {string[]}
 */
export function snapshotIssues({ contests = [], snapshots = {} }) {
  const out = [];
  const recorded = new Map();
  for (const c of contests ?? []) (c.revisions ?? []).forEach((r, i) => recorded.set(revisionKey(c.id, i), { r, c }));
  const reported = new Set();
  const fix = "Revisions are append-only: restore it as the lock saw it and record the correction as a new revision (it is credited at the next lock).";
  for (const n of Object.keys(snapshots ?? {}).map(Number).sort((a, b) => a - b)) {
    for (const e of Array.isArray(snapshots[n]) ? snapshots[n] : []) {
      const key = revisionKey(e.contest, e.revision);
      if (reported.has(key)) continue;
      const now = recorded.get(key);
      const where = `contest ${e.contest} revision ${e.revision}`;
      if (!now) {
        reported.add(key);
        out.push(`${where} was in league/results.yml when lock ${n} was sealed (recorded_at ${civilMoment(e.recorded_at)}), but it is gone now. ${fix}`);
      } else {
        const f = sealedFields(e, now.c, now.r);
        if (f.then !== f.now) {
          reported.add(key);
          const linkFix = Object.hasOwn(e, "event") && (e.event ?? null) !== eventOf(now.c)
            ? " The event link belongs to the whole contest, so a new revision cannot change it: restore it as the lock saw it. " +
              "An early-state bonus missed or paid in error this way can be made good only by a manual_award ruling in league/overrides.yml, " +
              "since rulings cannot target dividend rows."
            : "";
          out.push(`${where} has been edited since lock ${n} sealed it (then ${f.then}; now ${f.now}). ${fix}${linkFix}`);
        }
      }
    }
  }
  return out;
}

/**
 * The recorded contests, normalised and placed on the season's calendar.
 *
 * @param {object} args
 *   contests     league/results.yml `contests`
 *   weeks        buildWeeks(league.calendar)
 *   finalLock    the season's final lock index (both parties settled), else the
 *                calendar's last lock
 *   delegates    config/league.yml `delegates` ({D: {pledged}})
 *   snapshots    { [k]: that lock's meta.contest_revisions, or null }: what each
 *                sealed lock saw of league/results.yml
 *   events       config/league.yml calendar.events (raw or buildEvents()), for
 *                the early-state bonus (contestLink); null skips the event rules
 *                and pays no bonus
 * @returns {{contests: object[], issues: {level, message}[]}}
 *   contests [{id, party, label, date, source, pledged, event, early, roster_week,
 *              revisions: [{index, recorded_at, recorded_by, source, note, delegates,
 *                           contest_delegates, early_withheld, credit}]}]
 *   roster_week is the week whose roster is paid (null: pays nobody); `credit`
 *   is the lock whose ledger carries the revision (null: never credited).
 *   A contest whose link, or whose LATEST revision's contest_delegates, breaks a
 *   rule is an error and is left out (it pays nothing until fixed: append a
 *   corrected revision).
 */
export function prepareContests({ contests = [], weeks, finalLock = null, delegates = {}, snapshots = {}, events = null }) {
  const issues = [];
  const error = (message) => issues.push({ level: "error", message });
  const warn = (message) => issues.push({ level: "warning", message });
  const seen = new Set();
  const snap = {};
  for (const [n, list] of Object.entries(snapshots ?? {})) {
    snap[n] = Array.isArray(list) ? new Map(list.map((e) => [revisionKey(e.contest, e.revision), e])) : null;
  }
  const seenAt = (key) => (n) => (snap[n] ? snap[n].has(key) : null);
  for (const message of snapshotIssues({ contests, snapshots })) error(message);
  const last = finalLock ?? (weeks.length ? weeks[weeks.length - 1].k : null);
  const out = [];
  for (const c of contests) {
    if (seen.has(c.id)) { error(`contest ${c.id} is recorded more than once; contest ids are unique`); continue; }
    seen.add(c.id);
    const date = civilDay(c.date);
    const pledged = delegates?.[c.party]?.pledged;
    if (!(pledged > 0)) { error(`contest ${c.id}: no pledged-delegate total for party ${c.party} (config/league.yml delegates)`); continue; }
    const link = contestLink({ contest: c, events });
    if (link.errors.length) { link.errors.forEach(error); continue; }
    for (const [i, why] of Object.entries(link.withheld))
      warn(`contest ${c.id} revision ${i} pays no early-state bonus (${why}); a later revision supersedes it`);
    const week = rosterWeek({ date, weeks, finalLock: last });
    const revisions = [];
    let ordered = true;
    (c.revisions ?? []).forEach((r, index) => {
      const recordedAt = civilMoment(r.recorded_at);
      const prev = revisions[revisions.length - 1];
      if (prev && compareCivil(parseCivil(recordedAt), parseCivil(prev.recorded_at)) <= 0) ordered = false;
      if (compareCivil(parseCivil(recordedAt), parseCivil(date)) < 0)
        error(`contest ${c.id} revision ${index} is recorded at ${recordedAt}, before the contest's date (${date})`);
      // Never before the lock that ends the contest's week.
      const credit = week === null ? null : creditWeek({
        recordedAt, weeks, from: week, finalLock: last, seenAt: seenAt(revisionKey(c.id, index)),
      });
      if (week !== null && credit === null)
        warn(`contest ${c.id} revision ${index} (recorded_at ${recordedAt}) is after the season's final lock: it is never credited (the books are closed)`);
      revisions.push({
        index, recorded_at: recordedAt, recorded_by: r.recorded_by ?? null, source: r.source ?? c.source ?? null,
        note: r.note ?? null, delegates: { ...(r.delegates ?? {}) }, contest_delegates: contestDelegatesOf(r),
        early_withheld: link.withheld[index] ?? null, credit,
      });
    });
    if (!ordered) { error(`contest ${c.id}: revisions are not listed in the order they were recorded (recorded_at)`); continue; }
    if (!revisions.length) { error(`contest ${c.id} has no revisions`); continue; }
    out.push({
      id: c.id, party: c.party, label: c.label ?? c.id, date, source: c.source ?? null, pledged,
      event: link.event, early: link.early, roster_week: week, revisions,
    });
  }
  return { contests: out, issues };
}

/**
 * The revision in force at lock k: the latest one credited at or before it.
 * null when none has been credited yet.
 */
export function inForce(contest, k) {
  let found = null;
  for (const r of contest.revisions) if (r.credit !== null && r.credit <= k) found = r;
  return found;
}

/** The key that ties every row of one candidate's dividend for one contest together. */
export function creditKey({ contest, week, candidate, team }) {
  return `${contest}|${week}|${candidate}|${team}`;
}

/* --------------------------------------------------------------------------
   The coming week's contests (My Team, The Floor) and the size of a sweep
   -------------------------------------------------------------------------- */

/** The day voting ended: a multi-day contest's last day, else its date. */
export const votingEnded = (e) => e?.date_end ?? e?.date ?? null;

/** 3949 -> "3,949", without a locale (the same text in every browser). */
export const groupThousands = (n) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ",");

/**
 * The scheduled contests of `party` that pay the week-k roster: dated
 * calendar events (kind contest; a party-null event is both parties') whose
 * voting ends in (lock_date(k-1), lock_date(k)]. The scheduled calendar is
 * context: what actually pays is the result the Chair records.
 * @param {object} args { k, weeks: buildWeeks(), events: buildEvents(), party }
 * @returns {{contests: object[], undated: object[]}} contests in date order, each
 *   with `early` (it also pays the early-state bonus)
 */
export function scheduledContests({ k, weeks, events = [], party }) {
  const mine = (events ?? []).filter((e) => e.kind === "contest" && (e.party === null || e.party === undefined || e.party === party));
  const contests = mine
    .filter((e) => votingEnded(e) && rosterWeek({ date: votingEnded(e), weeks }) === k)
    .map((e) => ({ ...e, early: e.early === true }))
    .sort((a, b) => (votingEnded(a) < votingEnded(b) ? -1 : votingEnded(a) > votingEnded(b) ? 1 : 0));
  return { contests, undated: mine.filter((e) => !votingEnded(e)) };
}

/** Points a candidate earns if it sweeps every pledged delegate: points.scale x delegate_payout. */
export function sweepPayout(scoring) {
  return scoring.points.scale * scoring.results.delegate_payout;
}

/**
 * Points of early-state bonus a candidate earns for sweeping one early
 * contest: points.scale x early_state_bonus (the same for every early state).
 * 0 when the bonus is not configured.
 */
export function earlySweepPayout(scoring) {
  return scoring.points.scale * (scoring.results.early_state_bonus ?? 0);
}

/**
 * The one line that sizes a dividend, from config (never hardcoded):
 * "A candidate who sweeps every pledged delegate earns 5,000 points over the
 *  season; each contest pays its share (delegates won ÷ pledged: D 3,949, R 2,429)."
 */
export function sweepLine({ league, scoring }) {
  const pledged = (league.parties ?? [])
    .filter((p) => league.delegates?.[p]?.pledged)
    .map((p) => `${p} ${groupThousands(league.delegates[p].pledged)}`)
    .join(", ");
  return `A candidate who sweeps every pledged delegate earns ${formatPoints(sweepPayout(scoring), scoring.points.precision, { sign: false })} ` +
    `points over the season; each contest pays its share (delegates won ÷ pledged${pledged ? `: ${pledged}` : ""}).`;
}
