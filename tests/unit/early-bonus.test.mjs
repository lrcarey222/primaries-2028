/* EARLY-STATE BONUS — an early contest also pays, per stake,
     lot_contracts x results.early_state_bonus x won / contest_delegates
   folded into the same dividend value (lib/dividends.js contestLink,
   lib/economy.js dividendRows, config/schema/results.schema.js).

   On the season-basic fixture (see dividends.test.mjs): ballot 2's lots are
   held over (2027-02-12, 2027-04-23]; m1 holds D-ZZALPHA, m2 D-ZZCHARLIE, m3
   D-ZZECHO. Pledged totals pinned to D 1000, R 400, lot_contracts 100,
   delegate_payout 0.5 and early_state_bonus 0.05, so on a 20-delegate early
   contest a D stake earns won / 20 (delegate component) + won / 4 (early
   component).

   The calendar events are fictional (zz_*); fixture ids only. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { paths, loadConfigs } from "../../scripts/lib/io.js";
import { loadSeason, resultsContext } from "../../scripts/lib/league.js";
import { buildBallots, buildEvents } from "../../lib/calendar.js";
import { scoreSeason, buildState, dividendsIn } from "../../lib/economy.js";
import { contestLink, contestSnapshot, snapshotIssues, earlyBonusValue, prepareContests, DIVIDEND_KINDS } from "../../lib/dividends.js";
import { scheduledContests, earlySweepPayout, sweepPayout } from "../../lib/hold_window.js";
import { validate } from "../../lib/schema.js";
import * as resultsSchema from "../../config/schema/results.schema.js";
import * as leagueSchema from "../../config/schema/league.schema.js";
import * as scoringSchema from "../../config/schema/scoring.schema.js";

const CFG = loadConfigs();
const SCORING = { ...CFG.scoring, economy: { ...CFG.scoring.economy, starting_wealth: 60 } };
const DELEGATES = { D: { pledged: 1000, status: "proposed" }, R: { pledged: 400, status: "proposed" } };
const EVENTS = [
  { id: "zz_first_state", label: "Democratic primary, First State (fictional)", kind: "contest", party: "D", date: "2027-03-01", status: "confirmed", early: true },
  { id: "zz_second_state", label: "Democratic primary, Second State (fictional)", kind: "contest", party: "D", date: "2027-03-15", status: "confirmed" },
  { id: "zz_caucus", label: "Republican caucuses, Zed Plains (fictional)", kind: "contest", party: "R", date: null, status: "tbd", early: true },
  { id: "zz_joint_day", label: "Joint day (fictional)", kind: "contest", party: null, date: "2027-04-01", date_end: "2027-04-02", status: "confirmed" },
  { id: "zz_convention", label: "Convention (fictional)", kind: "convention", party: "D", date: "2027-08-01", status: "confirmed" },
];
const LEAGUE4 = {
  ...CFG.league,
  delegates: DELEGATES,
  calendar: {
    ...CFG.league.calendar,
    ballots: CFG.league.calendar.ballots.slice(0, 4).map((b, i) => (i === 3 ? { ...b, parties: ["D", "R"] } : b)),
    events: EVENTS,
  },
};
const CAL4 = buildBallots(LEAGUE4.calendar);
const LOADED = loadSeason({ dir: paths.fixtures("league", "season-basic") });

function season({ contests = [], ballots = LOADED.ballots, through = 4, rollCall = false, locks = LOADED.locks, scoring = SCORING } = {}) {
  return scoreSeason({
    scoring, league: LEAGUE4, calendar: CAL4, managers: LOADED.managers, ballots, locks, overrides: LOADED.overrides,
    through, rollCall, results: LOADED.results.nominees, contests,
  });
}

/** The fixture's ballot records with wealth_in and meta.dividends_in as the ledger had them (dividends.test.mjs). */
function sealedWith(contests, opts = {}) {
  const s = season({ contests, through: 4, ...opts });
  const ballots = {};
  for (const [n, doc] of Object.entries(LOADED.ballots)) {
    const st = s.steps.find((x) => x.ballot === Number(n));
    ballots[n] = !st ? doc : {
      ...doc,
      meta: { ...(doc.meta ?? {}), dividends_in: dividendsIn(st.rows) },
      managers: doc.managers.map((m) => ({ ...m, wealth_in: st.delegates[m.id].wealth })),
    };
  }
  return ballots;
}

const contest = (id, party, date, revisions, extra = {}) => ({ id, party, label: `fixture contest ${id}`, date, source: "fixture: state party release", revisions, ...extra });
const rev = (recorded_at, delegates, extra = {}) => ({ recorded_at, recorded_by: "the-chair", delegates, ...extra });
const rowsOf = (s) => s.steps.flatMap((x) => x.rows);
const divRows = (s) => rowsOf(s).filter((r) => DIVIDEND_KINDS.includes(r.kind));
const row = (s, id) => rowsOf(s).find((r) => r.id === id);
const errors = (s) => s.issues.filter((i) => i.level === "error").map((i) => i.message);
const DOC = (contests) => ({ meta: { version: "1.0.0" }, nominees: [], contests });
const CTX = { parties: ["D", "R"], delegates: DELEGATES, events: buildEvents({ events: EVENTS }) };

const FIRST = (revisions, extra = {}) => contest("dem-zz-first", "D", "2027-03-01", revisions, { event: "zz_first_state", ...extra });
const PARTIAL = rev("2027-03-02T10:00", { "D-ZZALPHA": 15, "D-ZZCHARLIE": 5 }, { contest_delegates: 20 });

/* ------------------------------------------------------------ the arithmetic */

test("config: early_state_bonus is 0.05, a proportion; a sweep of one early contest pays ƒ5 per stake", () => {
  assert.equal(CFG.scoring.results.early_state_bonus, 0.05);
  assert.equal(earlySweepPayout(CFG.scoring), 5);
  assert.equal(sweepPayout(CFG.scoring), 50, "the delegate dividend's season cap is unchanged");
  assert.equal(earlyBonusValue({ lotContracts: 100, bonus: 0.05, won: 7, contestDelegates: 7 }), 5, "the same for a tiny state");
  assert.equal(earlyBonusValue({ lotContracts: 100, bonus: 0.05, won: 117, contestDelegates: 117 }), 5, "and a large one");
  const bad = structuredClone(CFG.scoring);
  bad.results.early_state_bonus = 5;
  assert.equal(validate(scoringSchema.schema, bad).ok, false, "a percentage is rejected");
  delete bad.results.early_state_bonus;
  assert.equal(validate(scoringSchema.schema, bad).ok, false, "it is required");
  const high = structuredClone(CFG.scoring);
  high.results.early_state_bonus = 0.9;
  assert.match(scoringSchema.crossChecks(high).warnings.join("\n"), /early_state_bonus .* above results\.delegate_payout/);
});

test("EARLY CONTEST, PARTIAL: each stake gets the delegate component plus the early component, both on the row", () => {
  const contests = [FIRST([PARTIAL])];
  const s = season({ contests, ballots: sealedWith(contests) });
  assert.deepEqual(errors(s), []);
  const a = row(s, "b03:m1:D-ZZALPHA:dividend:dem-zz-first");
  // 100 x 0.5 x 15 / 1000 = 0.75; 100 x 0.05 x 15 / 20 = 3.75
  assert.equal(a.value, 4.5);
  assert.equal(a.lot_ballot, 2);
  assert.deepEqual(
    { ...a.inputs },
    {
      contest: "dem-zz-first", contest_date: "2027-03-01", party: "D", revision: 0, recorded_at: "2027-03-02T10:00",
      delegates_won: 15, pledged: 1000, delegate_payout: 0.5, lot_contracts: 100,
      event: "zz_first_state", early: true, contest_delegates: 20, early_state_bonus: 0.05,
      delegate_component: 0.75, early_component: 3.75,
      lot_id: a.inputs.lot_id, lot_ballot: 2, value: 4.5, credited_before: 0, source: "fixture: state party release",
    },
    "both components and what produced them are on the row",
  );
  const c = row(s, "b03:m2:D-ZZCHARLIE:dividend:dem-zz-first");
  assert.equal(c.value, 1.5, "0.25 + 1.25");
  assert.deepEqual([c.inputs.delegate_component, c.inputs.early_component], [0.25, 1.25]);
  assert.equal(divRows(s).length, 2, "D-ZZECHO won nothing: no row");
});

test("EARLY CONTEST, SWEEP: every delegate of the contest pays lot_contracts x early_state_bonus on top", () => {
  const contests = [FIRST([rev("2027-03-02T10:00", { "D-ZZALPHA": 20 }, { contest_delegates: 20 })])];
  const s = season({ contests, ballots: sealedWith(contests) });
  assert.deepEqual(errors(s), []);
  const a = row(s, "b03:m1:D-ZZALPHA:dividend:dem-zz-first");
  assert.deepEqual([a.inputs.delegate_component, a.inputs.early_component, a.value], [1, 5, 6]);
});

test("NON-EARLY CONTEST: a contest linked to an event without early: true pays no bonus", () => {
  const contests = [contest("dem-zz-second", "D", "2027-03-15", [rev("2027-03-16T10:00", { "D-ZZALPHA": 15 }, { contest_delegates: 20 })], { event: "zz_second_state" })];
  const s = season({ contests, ballots: sealedWith(contests) });
  assert.deepEqual(errors(s), []);
  const a = row(s, "b03:m1:D-ZZALPHA:dividend:dem-zz-second");
  assert.equal(a.value, 0.75);
  assert.deepEqual([a.inputs.early, a.inputs.early_component, a.inputs.early_state_bonus, a.inputs.contest_delegates], [false, 0, 0, 20],
    "contest_delegates is recorded (for display) but splits nothing");
  // contest_delegates is optional off an early contest.
  const bare = [contest("dem-zz-second", "D", "2027-03-15", [rev("2027-03-16T10:00", { "D-ZZALPHA": 15 })], { event: "zz_second_state" })];
  assert.deepEqual(resultsSchema.crossChecks(DOC(bare), CTX).errors, []);
});

test("NO EVENT: a record on an early contest's day with no event gets no bonus, and the validator says so", () => {
  const contests = [contest("dem-zz-first", "D", "2027-03-01", [rev("2027-03-02T10:00", { "D-ZZALPHA": 15 })])];
  const s = season({ contests, ballots: sealedWith(contests) });
  assert.deepEqual(errors(s), []);
  const a = row(s, "b03:m1:D-ZZALPHA:dividend:dem-zz-first");
  assert.deepEqual([a.value, a.inputs.event, a.inputs.early, a.inputs.early_component], [0.75, null, false, 0]);
  const c = resultsSchema.crossChecks(DOC(contests), CTX);
  assert.deepEqual(c.errors, [], "allowed");
  assert.match(c.warnings.join("\n"), /contest dem-zz-first is dated 2027-03-01, the day of early contest zz_first_state, but names no event, so it pays no early-state bonus/);
  // Another day, or the other party's early contest, is quiet.
  const elsewhere = [contest("dem-zz-x", "D", "2027-03-03", [rev("2027-03-04T10:00", { "D-ZZALPHA": 1 })])];
  assert.doesNotMatch(resultsSchema.crossChecks(DOC(elsewhere), CTX).warnings.join("\n"), /names no event/);
});

/* ------------------------------------------------------------ contest_delegates */

test("an early contest's revision without contest_delegates is rejected, by the validator and the scorer", () => {
  const contests = [FIRST([PARTIAL, rev("2027-04-25T10:00", { "D-ZZALPHA": 16, "D-ZZCHARLIE": 4 })])];
  assert.match(resultsSchema.crossChecks(DOC(contests), CTX).errors.join("\n"),
    /contest dem-zz-first revision 1: contest_delegates is required on every revision of an early contest \(event zz_first_state\)/);
  assert.match(errors(season({ contests })).join("\n"), /revision 1: contest_delegates is required/);
  assert.equal(validate(resultsSchema.schema, DOC([FIRST([{ ...PARTIAL, contest_delegates: 0 }])])).ok, false, "at least 1");
  assert.equal(validate(resultsSchema.schema, DOC([FIRST([{ ...PARTIAL, contest_delegates: 20.5 }])])).ok, false, "whole delegates");
  assert.equal(validate(resultsSchema.schema, DOC([FIRST([PARTIAL])])).ok, true);
});

test("a revision handing out more delegates than its contest_delegates is rejected", () => {
  const contests = [FIRST([rev("2027-03-02T10:00", { "D-ZZALPHA": 15, "D-ZZCHARLIE": 6 }, { contest_delegates: 20 })])];
  assert.match(resultsSchema.crossChecks(DOC(contests), CTX).errors.join("\n"),
    /contest dem-zz-first revision 0 hands out 21 delegates, more than its contest_delegates \(20\)/);
  assert.match(errors(season({ contests })).join("\n"), /hands out 21 delegates, more than its contest_delegates/);
  // Also off an early contest, and without the calendar.
  const plain = [contest("dem-zz-y", "D", "2027-03-03", [rev("2027-03-04T10:00", { "D-ZZALPHA": 9 }, { contest_delegates: 8 })])];
  assert.match(resultsSchema.crossChecks(DOC(plain), { parties: ["D", "R"] }).errors.join("\n"), /hands out 9 delegates, more than its contest_delegates \(8\)/);
});

test("A REVISION CHANGING contest_delegates is credited as an adjustment like any other change", () => {
  // Revision 1 (credited at lock 4) keeps the allocation but raises contest_delegates to 25.
  const contests = [FIRST([PARTIAL, rev("2027-04-25T10:00", { "D-ZZALPHA": 15, "D-ZZCHARLIE": 5 }, { contest_delegates: 25 })])];
  const s = season({ contests, ballots: sealedWith(contests) });
  assert.deepEqual(errors(s), []);
  const adj = row(s, "b04:m1:D-ZZALPHA:dividend_adjustment:dem-zz-first");
  // new value 0.75 + 100 x 0.05 x 15 / 25 = 0.75 + 3 = 3.75; credited 4.5 -> -0.75
  assert.equal(adj.value, -0.75);
  assert.deepEqual([adj.inputs.delegate_component, adj.inputs.early_component, adj.inputs.value, adj.inputs.credited_before, adj.inputs.contest_delegates],
    [0.75, 3, 3.75, 4.5, 25]);
  assert.equal(row(s, "b04:m2:D-ZZCHARLIE:dividend_adjustment:dem-zz-first").value, -0.25, "0.25 + 1 = 1.25 against 1.5");

  // The browser state shows the value in force and its split.
  const st = buildState({ ballot: 4, season: s, managers: LOADED.managers, lock: LOADED.locks[4], scoring: SCORING });
  const rec = st.dividends.contests.find((c) => c.id === "dem-zz-first");
  assert.deepEqual([rec.event, rec.early, rec.contest_delegates], ["zz_first_state", true, 25]);
  assert.deepEqual(rec.revisions.map((r) => r.contest_delegates), [20, 25]);
  const p = rec.payouts.find((x) => x.manager === "m1");
  assert.deepEqual([p.value, p.delegate_component, p.early_component], [3.75, 0.75, 3]);
  assert.deepEqual(p.rows, ["b03:m1:D-ZZALPHA:dividend:dem-zz-first", "b04:m1:D-ZZALPHA:dividend_adjustment:dem-zz-first"]);
});

/* ------------------------------------------------------------ the event link */

test("EVENT LINK: an unknown event, a non-contest, the other party's contest and a contradicting date are errors", () => {
  const one = (extra, date = "2027-03-01", party = "D") =>
    resultsSchema.crossChecks(DOC([contest(`${party === "D" ? "dem" : "rep"}-zz-link`, party, date,
      [rev("2027-04-05T10:00", { [`${party}-ZZALPHA`]: 3 }, { contest_delegates: 20 })], extra)]), CTX);
  assert.match(one({ event: "zz_nowhere" }).errors.join("\n"), /event zz_nowhere is not in config\/league\.yml calendar\.events/);
  assert.match(one({ event: "zz_convention" }).errors.join("\n"), /event zz_convention is a convention, not a contest/);
  assert.match(one({ event: "zz_first_state" }, "2027-03-01", "R").errors.join("\n"), /rep-zz-link is a R contest, but event zz_first_state is a D contest/);
  assert.match(one({ event: "zz_first_state" }, "2027-03-02").errors.join("\n"),
    /dem-zz-link is dated 2027-03-02, but event zz_first_state is on 2027-03-01 — the wrong event, or a typo in the date\?/);
  // A party-null event is either party's; a multi-day event matches any of its days.
  assert.deepEqual(one({ event: "zz_joint_day" }, "2027-04-02", "R").errors, []);
  assert.match(one({ event: "zz_joint_day" }, "2027-04-03").errors.join("\n"), /is on 2027-04-01 to 2027-04-02/);
  // An event with no date yet (tbd): a warning, nothing to check against; still early.
  const iowa = one({ event: "zz_caucus" }, "2027-01-20", "R");
  assert.deepEqual(iowa.errors, []);
  assert.match(iowa.warnings.join("\n"), /linked to EARLY event zz_caucus, whose date is not set yet: it is paid the early-state bonus on a date \(2027-01-20\) the calendar cannot check/,
    "an undated EARLY event says it pays its bonus unchecked, louder than routine noise");
  // An undated event that is not early keeps the plain warning.
  const plainUndated = buildEvents({ events: [...EVENTS, { id: "zz_later", label: "Later (fictional)", kind: "contest", party: "R", date: null, status: "tbd" }] });
  assert.match(resultsSchema.crossChecks(DOC([contest("rep-zz-l", "R", "2027-05-05", [rev("2027-05-06T10:00", { "R-ZZALPHA": 1 })], { event: "zz_later" })]),
    { ...CTX, events: plainUndated }).warnings.join("\n"), /linked to event zz_later, whose date is not set yet: its date \(2027-05-05\) cannot be checked/);
  assert.equal(contestLink({ contest: contest("rep-zz-c", "R", "2027-01-20", [], { event: "zz_caucus" }), events: EVENTS }).early, true);
  // The scorer refuses a broken link rather than paying without the bonus.
  const s = season({ contests: [contest("dem-zz-link", "D", "2027-03-02", [rev("2027-03-03T10:00", { "D-ZZALPHA": 3 }, { contest_delegates: 20 })], { event: "zz_first_state" })] });
  assert.match(errors(s).join("\n"), /dem-zz-link is dated 2027-03-02, but event zz_first_state is on 2027-03-01/);
  assert.equal(divRows(s).length, 0);
  // The schema: an event id is a calendar id.
  assert.equal(validate(resultsSchema.schema, DOC([FIRST([PARTIAL], { event: "Zz First" })])).ok, false);
});

test("prepareContests carries event, early and contest_delegates; without a calendar there is no bonus", () => {
  const closes = { D: { ballot: 3 }, R: { ballot: 4 } };
  const args = { contests: [FIRST([PARTIAL])], calendar: CAL4, closes, finalBallot: 4, delegates: DELEGATES };
  const p = prepareContests({ ...args, events: EVENTS });
  assert.deepEqual(p.issues, []);
  assert.deepEqual([p.contests[0].event, p.contests[0].early, p.contests[0].revisions[0].contest_delegates], ["zz_first_state", true, 20]);
  const none = prepareContests(args);
  assert.deepEqual([none.contests[0].event, none.contests[0].early], ["zz_first_state", false]);
});

/* ------------------------------------------------------------ the snapshot */

test("THE LOCK SNAPSHOT covers event and contest_delegates: editing either after a lock saw it is an error", () => {
  const sealed = [FIRST([PARTIAL])];
  const snap = contestSnapshot(sealed);
  assert.deepEqual(snap, [{
    contest: "dem-zz-first", revision: 0, recorded_at: "2027-03-02T10:00", delegates: { "D-ZZALPHA": 15, "D-ZZCHARLIE": 5 },
    event: "zz_first_state", contest_delegates: 20,
  }]);
  const snapshots = { 3: snap };
  assert.deepEqual(snapshotIssues({ contests: sealed, snapshots }), []);
  const resized = [FIRST([{ ...PARTIAL, contest_delegates: 24 }])];
  assert.match(snapshotIssues({ contests: resized, snapshots }).join("\n"),
    /contest dem-zz-first revision 0 has been edited since lock 3 sealed it \(then .*contest_delegates 20; now .*contest_delegates 24\)/);
  const relinked = [FIRST([PARTIAL], { event: "zz_second_state" })];
  const relinkedMsg = snapshotIssues({ contests: relinked, snapshots }).join("\n");
  assert.match(relinkedMsg, /then .*event zz_first_state, contest_delegates 20; now .*event zz_second_state, .*event link belongs to the whole contest/);
  // The remedy it names is one the overrides schema accepts: a manual_award, never a ruling on dividend rows.
  assert.match(relinkedMsg, /restore it as the lock saw it/);
  assert.match(relinkedMsg, /manual_award ruling in league\/overrides\.yml, since rulings cannot target dividend rows/);
  assert.doesNotMatch(relinkedMsg, /rules on the affected dividend rows/);
  const unlinked = [contest("dem-zz-first", "D", "2027-03-01", [PARTIAL])];
  assert.match(snapshotIssues({ contests: unlinked, snapshots }).join("\n"), /event zz_first_state.*now .*event none/);
  // Linking an event a lock saw as absent is an edit too (it would change a sealed credit).
  const late = contestSnapshot(unlinked);
  assert.equal(late[0].event, null);
  assert.match(snapshotIssues({ contests: sealed, snapshots: { 3: late } }).join("\n"), /then .*event none, contest_delegates 20; now .*event zz_first_state, /);
  // The validator and the scorer both apply it.
  assert.match(resultsSchema.crossChecks(DOC(resized), { ...CTX, snapshots }).errors.join("\n"), /has been edited since lock 3/);
  const locks = { ...LOADED.locks, 3: { ...LOADED.locks[3], contest_revisions: snap } };
  assert.match(errors(season({ contests: resized, locks })).join("\n"), /has been edited since lock 3 sealed it/);
});

test("an OLD snapshot (sealed before event and contest_delegates existed) still validates, and still guards the rest", () => {
  const old = [{ contest: "dem-zz-first", revision: 0, recorded_at: "2027-03-02T10:00", delegates: { "D-ZZALPHA": 15, "D-ZZCHARLIE": 5 } }];
  const snapshots = { 3: old };
  const now = [FIRST([PARTIAL])];
  assert.deepEqual(snapshotIssues({ contests: now, snapshots }), [], "the new fields are not compared against a lock that lacks them");
  assert.deepEqual(resultsSchema.crossChecks(DOC(now), { ...CTX, snapshots }).errors, []);
  const locks = { ...LOADED.locks, 3: { ...LOADED.locks[3], contest_revisions: old } };
  assert.deepEqual(errors(season({ contests: now, locks, ballots: sealedWith(now, { locks }) })), []);
  const edited = [FIRST([{ ...PARTIAL, delegates: { "D-ZZALPHA": 14, "D-ZZCHARLIE": 5 } }])];
  assert.match(snapshotIssues({ contests: edited, snapshots }).join("\n"), /has been edited since lock 3 sealed it \(then recorded_at 2027-03-02T10:00, delegates [^;]*; now/,
    "the old fields are still compared, in the old message's form");
});

/* ------------------------------------------------------------ the calendar */

test("config/league.yml: the six Democratic early-window events and gop_iowa are early; Super Tuesday is not", () => {
  const early = CFG.league.calendar.events.filter((e) => e.early === true).map((e) => e.id).sort();
  assert.deepEqual(early, ["dem_michigan", "dem_nevada", "dem_new_hampshire", "dem_new_mexico", "dem_south_carolina", "dem_virginia", "gop_iowa"]);
  assert.notEqual(CFG.league.calendar.events.find((e) => e.id === "super_tuesday").early, true);
  const events = buildEvents(CFG.league.calendar);
  assert.equal(events.find((e) => e.id === "dem_nevada").early, true, "buildEvents carries the flag");
  assert.equal(events.find((e) => e.id === "super_tuesday").early, false);
  assert.deepEqual(leagueSchema.crossChecks(CFG.league, {}).errors, []);
});

test("an early flag on a party-null event, or on a non-contest, is rejected", () => {
  const withEvents = (events) => ({ ...structuredClone(CFG.league), calendar: { ...structuredClone(CFG.league.calendar), events } });
  const joint = withEvents([{ ...EVENTS[3], early: true }]);
  assert.equal(validate(leagueSchema.schema, joint).ok, true, "the shape is fine");
  assert.match(leagueSchema.crossChecks(joint, {}).errors.join("\n"), /calendar\.events zz_joint_day is marked early but has no party/);
  const conv = withEvents([{ ...EVENTS[4], early: true }]);
  assert.match(leagueSchema.crossChecks(conv, {}).errors.join("\n"), /zz_convention is a convention; only a contest can be marked early/);
  const ok = withEvents([EVENTS[0], { ...EVENTS[3], early: false }]);
  assert.deepEqual(leagueSchema.crossChecks(ok, {}).errors.filter((e) => /early/.test(e)), []);
  assert.equal(validate(leagueSchema.schema, withEvents([{ ...EVENTS[0], early: "yes" }])).ok, false, "a boolean");
});

test("the Pledge Card's scheduled contests are tagged early", () => {
  const ballots = buildBallots(CFG.league.calendar);
  const events = buildEvents(CFG.league.calendar);
  const at = (n) => scheduledContests({ ballot: n, ballots, events, party: "D", finalBallot: 10 }).contests;
  const all = [6, 7, 8].flatMap(at);
  assert.ok(all.length > 0);
  for (const e of all) assert.equal(e.early, e.id.startsWith("dem_"), `${e.id}`);
  assert.equal(all.find((e) => e.id === "super_tuesday")?.early, false);
});

test("plausibility: a contest_delegates above max_contest_share of the party is flagged as a typo", () => {
  const ctx = { ...resultsContext(CFG) };
  const doc = DOC([contest("dem-zz-nh", "D", "2028-02-08", [rev("2028-02-09T10:00", { "D-ZZALPHA": 12 }, { contest_delegates: 2300 })], { event: "dem_new_hampshire" })]);
  const c = resultsSchema.crossChecks(doc, ctx);
  assert.deepEqual(c.errors, []);
  assert.match(c.warnings.join("\n"), /revision 0 says the contest awards 2300 of 3949 pledged D delegates \(contest_delegates\), more than results\.plausibility\.max_contest_share/);
  const fine = DOC([contest("dem-zz-nh", "D", "2028-02-08", [rev("2028-02-09T10:00", { "D-ZZALPHA": 12 }, { contest_delegates: 23 })], { event: "dem_new_hampshire" })]);
  assert.doesNotMatch(resultsSchema.crossChecks(fine, ctx).warnings.join("\n"), /contest_delegates/);
});

/* ------------------------------------------------------------ a sealed broken revision is recoverable */

const BARE0 = rev("2027-03-02T10:00", { "D-ZZALPHA": 15, "D-ZZCHARLIE": 5 });
const FIXED1 = rev("2027-04-25T10:00", { "D-ZZALPHA": 15, "D-ZZCHARLIE": 5 }, { contest_delegates: 20 });
/** The fixture's locks with lock 3 having sealed `contests` (meta.contest_revisions). */
const sealedAt3 = (contests) => ({ ...LOADED.locks, 3: { ...LOADED.locks[3], contest_revisions: contestSnapshot(contests) } });
const warningsOf = (s) => s.issues.filter((i) => i.level === "warning").map((i) => i.message);

test("A SEALED EARLY REVISION WITHOUT contest_delegates is recovered by appending a corrected revision: the bonus follows as an adjustment", () => {
  const locks = sealedAt3([FIRST([BARE0])]);
  // As sealed, the latest revision is broken: an error, and the contest pays nothing until fixed.
  const broken = [FIRST([BARE0])];
  assert.match(errors(season({ contests: broken, locks })).join("\n"), /revision 0: contest_delegates is required on every revision of an early contest/);
  assert.match(resultsSchema.crossChecks(DOC(broken), { ...CTX, snapshots: { 3: locks[3].contest_revisions } }).errors.join("\n"), /revision 0: contest_delegates is required/);

  // The fix the append-only rule allows: a new revision. Nothing sealed is edited.
  const contests = [FIRST([BARE0, FIXED1])];
  const snapshots = { 3: locks[3].contest_revisions };
  const v = resultsSchema.crossChecks(DOC(contests), { ...CTX, snapshots });
  assert.deepEqual(v.errors, [], "the validator accepts it");
  assert.match(v.warnings.join("\n"), /revision 0: contest_delegates is required .*; superseded by revision 1, so it pays no early-state bonus at the steps it was in force/);

  const s = season({ contests, locks, ballots: sealedWith(contests, { locks }) });
  assert.deepEqual(errors(s), [], "scoring goes on");
  assert.match(warningsOf(s).join("\n"), /contest dem-zz-first revision 0 pays no early-state bonus \(contest_delegates is required/);
  // Step 3: revision 0 in force: the delegate dividend only, and the row says why.
  const first = row(s, "b03:m1:D-ZZALPHA:dividend:dem-zz-first");
  assert.equal(first.value, 0.75);
  assert.deepEqual([first.inputs.delegate_component, first.inputs.early_component, first.inputs.contest_delegates, first.inputs.early], [0.75, 0, null, true]);
  assert.match(first.inputs.early_withheld, /^revision 0: contest_delegates is required .*superseded by a later revision$/);
  // Step 4: revision 1 in force: the early component arrives as an ordinary adjustment.
  const adj = row(s, "b04:m1:D-ZZALPHA:dividend_adjustment:dem-zz-first");
  assert.equal(adj.value, 3.75, "100 x 0.05 x 15 / 20");
  assert.deepEqual([adj.inputs.delegate_component, adj.inputs.early_component, adj.inputs.value, adj.inputs.credited_before], [0.75, 3.75, 4.5, 0.75]);
  assert.equal(Object.hasOwn(adj.inputs, "early_withheld"), false, "only a withheld revision's rows carry the reason");
  assert.equal(row(s, "b04:m2:D-ZZCHARLIE:dividend_adjustment:dem-zz-first").value, 1.25);
});

test("A SEALED EARLY REVISION OVER its contest_delegates is recovered the same way; off an early contest it is only a warning", () => {
  const over = rev("2027-03-02T10:00", { "D-ZZALPHA": 15, "D-ZZCHARLIE": 6 }, { contest_delegates: 20 });
  const locks = sealedAt3([FIRST([over])]);
  assert.match(errors(season({ contests: [FIRST([over])], locks })).join("\n"), /revision 0 hands out 21 delegates, more than its contest_delegates \(20\)/,
    "a bad LATEST revision is still an error");
  const contests = [FIRST([over, FIXED1])];
  assert.deepEqual(resultsSchema.crossChecks(DOC(contests), { ...CTX, snapshots: { 3: locks[3].contest_revisions } }).errors, []);
  const s = season({ contests, locks, ballots: sealedWith(contests, { locks }) });
  assert.deepEqual(errors(s), []);
  const c3 = row(s, "b03:m2:D-ZZCHARLIE:dividend:dem-zz-first");
  assert.deepEqual([c3.value, c3.inputs.early_component], [0.3, 0], "6 delegates' delegate dividend, no bonus");
  assert.match(c3.inputs.early_withheld, /hands out 21 delegates/);
  const c4 = row(s, "b04:m2:D-ZZCHARLIE:dividend_adjustment:dem-zz-first");
  assert.equal(c4.value, 1.2, "now 0.25 + 1.25 = 1.5, against 0.3 credited");
  assert.equal(row(s, "b04:m1:D-ZZALPHA:dividend_adjustment:dem-zz-first").value, 3.75);

  // Off an early contest contest_delegates only shows: a superseded overflow warns, withholds nothing.
  const plain = [contest("dem-zz-second", "D", "2027-03-15", [
    rev("2027-03-16T10:00", { "D-ZZALPHA": 9 }, { contest_delegates: 8 }),
    rev("2027-04-25T10:00", { "D-ZZALPHA": 8 }, { contest_delegates: 8 }),
  ], { event: "zz_second_state" })];
  const pv = resultsSchema.crossChecks(DOC(plain), CTX);
  assert.deepEqual(pv.errors, []);
  assert.match(pv.warnings.join("\n"), /revision 0 hands out 9 delegates, more than its contest_delegates \(8\); superseded by revision 1 \(contest_delegates only shows/);
  const ps = season({ contests: plain, ballots: sealedWith(plain) });
  assert.deepEqual(errors(ps), []);
  assert.deepEqual(warningsOf(ps).filter((w) => /pays no early-state bonus/.test(w)), []);
  assert.equal(row(ps, "b03:m1:D-ZZALPHA:dividend:dem-zz-second").inputs.early_withheld, undefined);
});

test("an OLD lock (no event / contest_delegates keys) that sealed a bare revision still verifies once a corrected one is appended", () => {
  const old = [{ contest: "dem-zz-first", revision: 0, recorded_at: "2027-03-02T10:00", delegates: { "D-ZZALPHA": 15, "D-ZZCHARLIE": 5 } }];
  const locks = { ...LOADED.locks, 3: { ...LOADED.locks[3], contest_revisions: old } };
  const contests = [FIRST([BARE0, FIXED1])];
  assert.deepEqual(snapshotIssues({ contests, snapshots: { 3: old } }), []);
  const s = season({ contests, locks, ballots: sealedWith(contests, { locks }) });
  assert.deepEqual(errors(s), []);
  assert.equal(row(s, "b04:m1:D-ZZALPHA:dividend_adjustment:dem-zz-first").value, 3.75);
});

/* ------------------------------------------------------------ one event, one contest */

test("ONE EVENT, ONE CONTEST: a second contest linking a party's event (dated or not) is an error; a party-null event is shared", () => {
  const two = (event, dates, party = "R") => DOC(dates.map((d, i) => contest(`${party === "R" ? "rep" : "dem"}-zz-${i}`, party, d,
    [rev(`${d}T23:00`, { [`${party}-ZZALPHA`]: 3 }, { contest_delegates: [10, 50][i] })], { event })));
  // The undated early event (the gop_iowa shape): the only thing that catches a copied `event:` line.
  const undated = resultsSchema.crossChecks(two("zz_caucus", ["2027-03-05", "2027-03-20"]), CTX);
  assert.match(undated.errors.join("\n"), /contest rep-zz-1 and contest rep-zz-0 both link event zz_caucus: one calendar event is one contest/);
  assert.equal(undated.errors.length, 1);
  // A dated early event.
  assert.match(resultsSchema.crossChecks(two("zz_first_state", ["2027-03-01", "2027-03-01"], "D"), CTX).errors.join("\n"), /both link event zz_first_state/);
  // A dated, party-specific event that is not early is still one contest.
  assert.match(resultsSchema.crossChecks(two("zz_second_state", ["2027-03-15", "2027-03-15"], "D"), CTX).errors.join("\n"), /both link event zz_second_state/);
  // A party-null joint day (the Super Tuesday shape) is linked by both parties' records, and by several.
  const joint = DOC([
    contest("dem-zz-j", "D", "2027-04-01", [rev("2027-04-02T10:00", { "D-ZZALPHA": 3 })], { event: "zz_joint_day" }),
    contest("rep-zz-j", "R", "2027-04-01", [rev("2027-04-02T10:00", { "R-ZZALPHA": 3 })], { event: "zz_joint_day" }),
    contest("rep-zz-k", "R", "2027-04-02", [rev("2027-04-03T10:00", { "R-ZZALPHA": 3 })], { event: "zz_joint_day" }),
  ]);
  assert.deepEqual(resultsSchema.crossChecks(joint, CTX).errors, []);
  // Without the calendar every linked event counts as one contest (every early event is party-specific).
  assert.match(resultsSchema.crossChecks(two("zz_caucus", ["2027-03-05", "2027-03-20"]), { parties: ["D", "R"] }).errors.join("\n"), /both link event zz_caucus/);
});

/* ------------------------------------------------------------ forgot to link an undated early event */

test("FORGOT TO LINK an undated early event: a record of its party on no dated contest day is prompted to link it", () => {
  const off = DOC([contest("rep-zz-x", "R", "2027-03-05", [rev("2027-03-06T10:00", { "R-ZZALPHA": 3 })])]);
  const w = resultsSchema.crossChecks(off, CTX).warnings.join("\n");
  assert.match(w, /contest rep-zz-x names no event, so it pays no early-state bonus, and early R contest zz_caucus has no date yet: if this is that contest, add `event: zz_caucus`/);
  assert.match(w, /matches no R contest in config\/league\.yml calendar\.events — a typo in the date \(or the year\), or the contest of an event whose date is not set yet\?/);
  // On a dated contest day of its party (here the party-null joint day) it is a routine contest: quiet.
  const on = DOC([contest("rep-zz-y", "R", "2027-04-01", [rev("2027-04-02T10:00", { "R-ZZALPHA": 3 })])]);
  assert.doesNotMatch(resultsSchema.crossChecks(on, CTX).warnings.join("\n"), /names no event/);
  // A party with no undated early event gets no such prompt.
  const dem = DOC([contest("dem-zz-x", "D", "2027-03-05", [rev("2027-03-06T10:00", { "D-ZZALPHA": 3 })])]);
  assert.doesNotMatch(resultsSchema.crossChecks(dem, CTX).warnings.join("\n"), /names no event/);
});
