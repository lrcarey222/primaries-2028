/* ============================================================================
   DIVIDENDS — primary and caucus results, paid to the stakes held over them.
   ----------------------------------------------------------------------------
   Delegate dividends (decided by the Chair). After each contest, every stake on
   candidate c held over the contest's date pays

       lot_contracts x results.delegate_payout x delegates_c(e) / pledged(party)

   where delegates_c(e) is the pledged delegates c won at contest e (recorded in
   league/results.yml `contests`) and pledged(party) is that party's total in
   config/league.yml `delegates`. A sweep of every pledged delegate pays
   lot_contracts x delegate_payout per stake across the season.

   EARLY-STATE BONUS (decided by the Chair). A small early state pays pennies by
   that formula, so a contest linked (its `event`) to a calendar event marked
   `early: true` also pays, per stake,

       lot_contracts x results.early_state_bonus x delegates_c(e) / contest_delegates(e)

   where contest_delegates(e) is the total pledged delegates the contest awards
   (each revision records it; required on every revision of an early contest).
   Sweeping one early contest pays lot_contracts x early_state_bonus per stake,
   whatever the state's size. The bonus is folded into the same dividend value
   for that lot and contest (one row, two components in its inputs), so it is
   held, credited, revised, adjusted, snapshotted and guarded exactly like the
   delegate dividend. contestLink() decides which contests are early.

   WHO IS PAID. Lots bought at ballot k are held over the civil-date window
   (lock_date(k), lock_date(k+1)]: a contest ON a lock day belongs to the window
   that ends that day (locks are 23:59:59 ET, after the polls close). A party's
   FINAL ballot's lots are held to settlement (design section 7), so they hold
   every contest after that lock. A contest on or before the First Ballot's lock
   pays nobody; neither does a candidate nobody holds. Each lot is paid
   separately, so two lots on one candidate are paid twice.

   WHEN IT IS CREDITED. A revision is credited in the ledger of the first ballot
   lock whose lock moment (price_lock, 23:59 on a date-only lock) is at or after
   its recorded_at AND whose sealed price-lock record saw it. scripts/10 writes
   `meta.contest_revisions` into each lock: every revision in league/results.yml
   at the moment of the lock (contestSnapshot). So a revision committed after a
   lock is credited at the next one even if its recorded_at says otherwise, and
   a ledger can change only through inputs sealed at its own lock. A lock record
   without the field (written before it existed) is judged by recorded_at alone.
   A revision a lock has seen is never edited or deleted: prepareContests() is an
   error when one differs from, or is missing against, a lock's snapshot.
   A credit after the season's final scored lock (the last party's final
   ballot) lands at the Roll Call. The first credit for a lot and a
   contest is a `dividend` row; each later revision writes a
   `dividend_adjustment` row worth (new value - what was already credited), so an
   earlier ballot is never rewritten. Everything here is a pure function of the
   recorded inputs, so recomputing the season from scratch lands every credit on
   the same step with the same value.

   This module is the calendar and arithmetic; the ledger rows themselves, the
   wealth floor on a negative adjustment and the sealed-ballot guard live in
   lib/economy.js scoreSeason(), next to every other row kind.

   Pure. No IO, no clock, no config imports.
   ============================================================================ */
import { parseCivil, compareCivil, formatCivil } from "./calendar.js";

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
 * The ballot whose lots are held on contest day `date` for `party`, or null when
 * the contest is on or before the First Ballot's lock (nobody held anything).
 *
 *   lock_date(k) < date <= lock_date(k+1)   -> k
 *   date after the party's final ballot     -> that final ballot (held to settlement)
 *
 * @param {object} args { date, party, calendar: buildBallots(), closes: partyCloses() }
 */
export function holdingBallot({ date, party, calendar, closes }) {
  const d = parseCivil(civilDay(date));
  let k = null;
  for (const b of calendar) {
    if (compareCivil(d, parseCivil(b.lock_date)) > 0) k = b.ballot;
    else break;
  }
  if (k === null) return null;
  const final = closes?.[party]?.ballot;
  return final === undefined || final === null ? k : Math.min(k, final);
}

/**
 * The step at which a revision recorded at `recordedAt` is credited: the first
 * ballot lock at or after it, among the season's scored locks (1..finalBallot),
 * that also saw it; after the final ballot's lock, the Roll Call
 * (finalBallot + 1).
 *
 * @param {object} args
 *   recordedAt   civil "YYYY-MM-DDTHH:MM"
 *   calendar     buildBallots()
 *   finalBallot  the season's final ballot
 *   from         the first ballot that may credit it (default 1)
 *   seenAt       (ballot) => true | false | null: did lock `ballot`'s sealed
 *                record list this revision? null when the lock has no snapshot
 *                (not written yet, or written before snapshots existed): then
 *                recorded_at alone decides.
 */
export function creditBallot({ recordedAt, calendar, finalBallot, from = 1, seenAt = () => null }) {
  const t = parseCivil(recordedAt);
  for (const b of calendar) {
    if (b.ballot > finalBallot) break;
    if (b.ballot < from) continue;
    if (compareCivil(t, parseCivil(b.price_lock)) > 0) continue;
    if (seenAt(b.ballot) === false) continue;
    return b.ballot;
  }
  return finalBallot + 1;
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

/**
 * True when a contest on `date` is decided after ballot `ballot`'s price lock
 * but on or before its commit deadline: its result is public while the ballot
 * is still being bid, at a reserve that ignores it. (It still pays ballot k's
 * stakes when it falls in their window; this only flags it.) A contest on the
 * commit day itself counts: its polls may close before the deadline.
 */
export function decidedBeforeSealing({ date, ballot }) {
  if (!date || !ballot?.lock_date || !ballot?.commit_deadline) return false;
  const day = parseCivil(civilDay(date));
  return compareCivil(day, parseCivil(ballot.lock_date)) > 0 &&
    compareCivil(day, parseCivil(civilDay(ballot.commit_deadline))) <= 0;
}

/** One lot's delegate dividend for one contest, before rounding (the delegate component). */
export function dividendValue({ lotContracts, payout, won, pledged }) {
  return (lotContracts * payout * won) / pledged;
}

/**
 * One lot's early-state bonus for one early contest, before rounding (the early
 * component): lot_contracts x early_state_bonus x won / contest_delegates.
 */
export function earlyBonusValue({ lotContracts, bonus, won, contestDelegates }) {
  return (lotContracts * bonus * won) / contestDelegates;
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
 * bonus at the steps it was in force (its delegate component still pays), and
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
        warnings.push(`${text}; superseded by revision ${last}, so it pays no early-state bonus at the steps it was in force ` +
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
 * @param {object} args { contests: league/results.yml contests, snapshots: { [ballot]: list | null } }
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
 *   calendar     buildBallots(league.calendar)
 *   closes       partyCloses() output (each party's final ballot)
 *   finalBallot  the season's final ballot (max over parties)
 *   delegates    config/league.yml `delegates` ({D: {pledged}})
 *   snapshots    { [ballot]: that lock's meta.contest_revisions, or null }:
 *                what each sealed lock saw of league/results.yml
 *   events       config/league.yml calendar.events (raw or buildEvents()), for
 *                the early-state bonus (contestLink); null skips the event
 *                rules and pays no bonus
 * @returns {{contests: object[], issues: {level, message}[]}}
 *   contests [{id, party, label, date, source, pledged, event, early, holding_ballot,
 *              revisions: [{index, recorded_at, recorded_by, source, note, delegates,
 *                           contest_delegates, early_withheld, credit}]}]
 *   `credit` is the step (ballot number, or finalBallot + 1 for the Roll Call)
 *   whose ledger carries the revision. `early` is true when the linked event is
 *   marked early (the bonus applies); contest_delegates is null when unrecorded.
 *   early_withheld is null, or why that (superseded) revision of an early
 *   contest pays no early-state bonus (contestLink; a warning issue).
 *   A contest whose link, or whose LATEST revision's contest_delegates, breaks
 *   a rule is an error and is left out (it pays nothing until fixed: append a
 *   corrected revision).
 */
export function prepareContests({ contests = [], calendar, closes, finalBallot, delegates = {}, snapshots = {}, events = null }) {
  const issues = [];
  const error = (message) => issues.push({ level: "error", message });
  const seen = new Set();
  // Each lock's snapshot as a Map<revisionKey, entry>; null = the lock has none.
  const snap = {};
  for (const [n, list] of Object.entries(snapshots ?? {})) {
    snap[n] = Array.isArray(list) ? new Map(list.map((e) => [revisionKey(e.contest, e.revision), e])) : null;
  }
  const seenAt = (key) => (n) => (snap[n] ? snap[n].has(key) : null);
  for (const message of snapshotIssues({ contests, snapshots })) error(message);
  const out = [];
  for (const c of contests) {
    if (seen.has(c.id)) { error(`contest ${c.id} is recorded more than once; contest ids are unique`); continue; }
    seen.add(c.id);
    const date = civilDay(c.date);
    const pledged = delegates?.[c.party]?.pledged;
    if (!(pledged > 0)) { error(`contest ${c.id}: no pledged-delegate total for party ${c.party} (config/league.yml delegates)`); continue; }
    const link = contestLink({ contest: c, events });
    if (link.errors.length) { link.errors.forEach(error); continue; }
    // An earlier revision that broke a contest_delegates rule pays no early-state
    // bonus while it is in force (contestLink); the scorer says so.
    for (const [i, why] of Object.entries(link.withheld))
      issues.push({ level: "warning", message: `contest ${c.id} revision ${i} pays no early-state bonus (${why}); a later revision supersedes it` });
    const holding = holdingBallot({ date, party: c.party, calendar, closes });
    const revisions = [];
    let ordered = true;
    (c.revisions ?? []).forEach((r, index) => {
      const recordedAt = civilMoment(r.recorded_at);
      const prev = revisions[revisions.length - 1];
      if (prev && compareCivil(parseCivil(recordedAt), parseCivil(prev.recorded_at)) <= 0) ordered = false;
      if (compareCivil(parseCivil(recordedAt), parseCivil(date)) < 0)
        error(`contest ${c.id} revision ${index} is recorded at ${recordedAt}, before the contest's date (${date})`);
      // A lot is only ever paid after its window opened: never before lock k+1.
      const credit = creditBallot({
        recordedAt, calendar, finalBallot, from: holding === null ? 1 : holding + 1, seenAt: seenAt(revisionKey(c.id, index)),
      });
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
      event: link.event, early: link.early, holding_ballot: holding, revisions,
    });
  }
  return { contests: out, issues };
}

/**
 * The revision in force at step `ballot`: the latest one credited at or before
 * it. null when none has been credited yet.
 */
export function inForce(contest, ballot) {
  let found = null;
  for (const r of contest.revisions) if (r.credit <= ballot) found = r;
  return found;
}

/** The ledger key that ties every row of one lot's dividend for one contest together. */
export function creditKey({ contest, lotBallot, lotId, candidate, manager }) {
  return `${contest}|${lotBallot}|${lotId ?? candidate}|${manager}`;
}
