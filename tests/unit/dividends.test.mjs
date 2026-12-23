/* DELEGATE DIVIDENDS — re-pointed at rosters (docs/design.md section 11).

   The team that rostered candidate c in the WEEK CONTAINING THE CONTEST DATE
   earns points.scale x delegate_payout x won / pledged, credited at the first
   lock at or after the revision's recorded_at that saw it (never before the
   lock ending the contest's week). Synthetic four-team season
   (tests/unit/season-helpers.mjs) with D pledged pinned to 1000, so a
   candidate earns 0.05 points per delegate won. Week k is
   (lock_date(k-1), lock_date(k)]: week 2 is (2027-01-15, 2027-01-22],
   week 3 is (2027-01-22, 2027-01-29]. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildWeeks } from "../../lib/calendar.js";
import { buildState } from "../../lib/season.js";
import { roundPoints } from "../../lib/points.js";
import {
  DIVIDEND_KINDS, rosterWeek, creditWeek, prepareContests, dividendValue, contestSnapshot, inForce, sweepLine,
} from "../../lib/dividends.js";
import { validate } from "../../lib/schema.js";
import * as resultsSchema from "../../config/schema/results.schema.js";
import * as leagueSchema from "../../config/schema/league.schema.js";
import * as scoringSchema from "../../config/schema/scoring.schema.js";
import {
  CFG, BASE, TEAMS, rosters, sameRosters, score, allRows, rowById, errorsOf, leagueWith, contest, rev, lockDoc,
} from "./season-helpers.mjs";

const DELEGATES = { D: { pledged: 1000, status: "proposed" }, R: { pledged: 400, status: "proposed" } };
const LEAGUE = leagueWith({ delegates: DELEGATES });
const WEEKS = buildWeeks(LEAGUE.calendar);
const N = 5;

const season = ({ contests = [], rosterDocs = sameRosters(N), n = N, lockOpts = {}, league = LEAGUE } = {}) =>
  score({ n, league, contests, rosterDocs, lockOpts });
const divRows = (s) => allRows(s).filter((r) => DIVIDEND_KINDS.includes(r.kind));
const warnings = (s) => s.issues.filter((i) => i.level === "warning").map((i) => i.message);

const JAN20 = (revisions) => contest("dem-zz-jan", "D", "2027-01-20", revisions);
const REV0 = rev("2027-01-21T10:00", { "D-ZZALPHA": 40, "D-ZZCHARLIE": 20 });
const REV1 = rev("2027-01-27T10:00", { "D-ZZALPHA": 44, "D-ZZCHARLIE": 16 });

/* ------------------------------------------------------------ the calendar */

test("WHO IS PAID: the week containing the contest date; a contest ON a lock day belongs to the week ending that day", () => {
  assert.equal(rosterWeek({ date: "2027-01-22", weeks: WEEKS }), 2, "lock 2's own day");
  assert.equal(rosterWeek({ date: "2027-01-23", weeks: WEEKS }), 3, "the day after starts week 3");
  assert.equal(rosterWeek({ date: "2027-01-16", weeks: WEEKS }), 2);
  assert.equal(rosterWeek({ date: "2027-01-08", weeks: WEEKS }), null, "on or before lock 0: nobody");
  assert.equal(rosterWeek({ date: "2026-12-30", weeks: WEEKS }), null);
  assert.equal(rosterWeek({ date: "2031-01-01", weeks: WEEKS }), null, "after the last lock: nobody");
  assert.equal(rosterWeek({ date: "2027-01-23", weeks: WEEKS, finalLock: 2 }), null, "after the season's final lock: nobody");
});

test("WHEN CREDITED: the first lock at or after recorded_at (23:59 on a lock day) that saw it, never before the contest's week ends", () => {
  assert.equal(creditWeek({ recordedAt: "2027-01-21T10:00", weeks: WEEKS, from: 2 }), 2);
  assert.equal(creditWeek({ recordedAt: "2027-01-22T23:59", weeks: WEEKS, from: 2 }), 2, "up to the lock minute");
  assert.equal(creditWeek({ recordedAt: "2027-01-23T00:00", weeks: WEEKS, from: 2 }), 3);
  assert.equal(creditWeek({ recordedAt: "2027-01-10T10:00", weeks: WEEKS, from: 2 }), 2, "never before the lock ending the contest's week");
  assert.equal(creditWeek({ recordedAt: "2027-01-21T10:00", weeks: WEEKS, from: 2, seenAt: (k) => k !== 2 }), 3, "a lock that did not see it passes it on");
  assert.equal(creditWeek({ recordedAt: "2027-01-30T10:00", weeks: WEEKS, from: 2, finalLock: 3 }), null, "after the final lock: never credited");
});

test("ROUNDING: points.scale x delegate_payout x won / pledged, rounded to whole points, at the configured totals", () => {
  assert.equal(dividendValue({ scale: 10000, payout: 0.5, won: 40, pledged: 1000 }), 200);
  const s = season({ contests: [JAN20([rev("2027-01-21T10:00", { "D-ZZALPHA": 15 })])] });
  assert.equal(rowById(s, "w02:m1:D-ZZALPHA:dividend:dem-zz-jan").value, 75, "15 of 1000 x 0.5 x 10,000 (0.75 on the old scale)");
  // Whole points: 1 of 3,949 is 1.266..., so 1; half away from zero.
  assert.equal(roundPoints(dividendValue({ scale: 10000, payout: 0.5, won: 1, pledged: 3949 }), CFG.scoring.points.precision), 1);
  assert.deepEqual([roundPoints(2.5, 1), roundPoints(-2.5, 1)], [3, -3]);
  // At the real party totals (3949 D): a sweep of the whole party is 5,000 points (50 before the x100 decision).
  assert.equal(CFG.scoring.points.scale * CFG.scoring.results.delegate_payout, 5000);
  assert.match(sweepLine({ league: CFG.league, scoring: CFG.scoring }), /sweeps every pledged delegate earns 5,000 points over the season; .*D 3,949, R 2,429/);
});

/* ------------------------------------------------------------ the payee */

test("dividends are paid to the CONTEST-WEEK roster and count in the crediting week's score (and so its matchup)", () => {
  const s = season({ contests: [JAN20([REV0])] });
  assert.deepEqual(errorsOf(s), []);
  const a = rowById(s, "w02:m1:D-ZZALPHA:dividend:dem-zz-jan");
  assert.equal(a.value, 200, "40 delegates of 1000 x 0.5 x 10,000");
  assert.equal(a.inputs.roster_week, 2);
  assert.equal(rowById(s, "w02:m2:D-ZZCHARLIE:dividend:dem-zz-jan").value, 100);
  assert.equal(s.weeks[1].scores.m1, 200, "a week score is moves plus the dividends credited that week");
  assert.equal(s.totals.m1.dividends, 200);
  assert.equal(divRows(s).length, 2, "only candidates who won delegates get a row");
});

test("A TRADE AFTER THE CONTEST does not move the dividend: it pays the team that rostered the candidate that week", () => {
  // D-ZZALPHA is traded to m2 at lock 2 (on m2 from week 3); the result is recorded during week 3.
  const traded = { ...BASE, m1: ["D-ZZCHARLIE", "D-ZZBRAVO", "R-ZZALPHA", "R-ZZBRAVO", "D-ZZINDIA"], m2: ["D-ZZALPHA", "D-ZZDELTA", "R-ZZCHARLIE", "R-ZZDELTA", "R-ZZINDIA"] };
  const since = { "D-ZZALPHA": [3, "trade"], "D-ZZCHARLIE": [3, "trade"] };
  const docs = { 1: rosters(1), 2: rosters(2), 3: rosters(3, traded, since), 4: rosters(4, traded, since), 5: rosters(5, traded, since) };
  const s = season({ contests: [JAN20([rev("2027-01-24T10:00", { "D-ZZALPHA": 40 }), rev("2027-01-31T10:00", { "D-ZZALPHA": 50 })])], rosterDocs: docs });
  assert.deepEqual(errorsOf(s), []);
  const div = rowById(s, "w03:m1:D-ZZALPHA:dividend:dem-zz-jan");
  assert.equal(div.value, 200, "credited at lock 3 to m1, who rostered D-ZZALPHA in week 2");
  assert.equal(rowById(s, "w03:m2:D-ZZALPHA:dividend:dem-zz-jan"), undefined, "the new owner gets nothing for a contest before its week");
  const adj = rowById(s, "w04:m1:D-ZZALPHA:dividend_adjustment:dem-zz-jan");
  assert.equal(adj.value, 50, "a later revision adjusts the SAME team's credit");
  assert.equal(s.weeks[2].scores.m1, 200, "it counts in m1's week-3 score although D-ZZALPHA is no longer on m1");
});

test("A WAIVER CLAIM AFTER A CONTEST GAINS NOTHING FROM IT: the contest week's roster (or nobody) is paid", () => {
  // D-ZZKILO is a free agent in week 2, wins delegates on 2027-01-20; m3 claims it at lock 2.
  const added = { ...BASE, m3: ["D-ZZECHO", "D-ZZFOXTROT", "R-ZZECHO", "R-ZZFOXTROT", "D-ZZKILO"] };
  const since = { "D-ZZKILO": [3, "waiver"] };
  const docs = { 1: rosters(1), 2: rosters(2), 3: rosters(3, added, since), 4: rosters(4, added, since), 5: rosters(5, added, since) };
  const s = season({ contests: [JAN20([rev("2027-01-21T10:00", { "D-ZZKILO": 30 }), rev("2027-01-27T10:00", { "D-ZZKILO": 32 })])], rosterDocs: docs });
  assert.deepEqual(divRows(s), [], "nobody rostered D-ZZKILO in week 2, so nobody is paid, before or after the claim");
  const st = buildState({ season: s, teams: TEAMS, scoring: CFG.scoring });
  assert.deepEqual(st.dividends.contests[0].unrostered, ["D-ZZKILO"]);
  // The invariant this rests on: every claim deadline is at or before its lock.
  for (const w of WEEKS.filter((x) => x.claim_deadline)) assert.ok(w.claim_deadline <= w.price_lock, `lock ${w.k}`);
});

test("A CONTEST ON OR BEFORE LOCK 0 PAYS NOBODY (and the validator warns)", () => {
  const contests = [contest("dem-zz-early", "D", "2027-01-05", [rev("2027-01-06T10:00", { "D-ZZALPHA": 10 })])];
  const s = season({ contests });
  assert.deepEqual(divRows(s), []);
  const st = buildState({ season: s, teams: TEAMS, scoring: CFG.scoring });
  assert.match(st.dividends.contests[0].pays_nobody, /on or before lock 0/);
  const ctx = { parties: ["D", "R"], delegates: DELEGATES, firstLockDate: WEEKS[0].lock_date };
  assert.match(resultsSchema.crossChecks({ meta: { version: "1.0.0" }, nominees: [], contests }, ctx).warnings.join("\n"), /on or before lock 0 \(2027-01-08\)/);
});

/* ------------------------------------------------------------ revisions */

test("A LATER REVISION IS A dividend_adjustment AT ITS OWN LOCK, positive or negative, applied in full", () => {
  const s = season({ contests: [JAN20([REV0, REV1])] });
  assert.deepEqual(errorsOf(s), []);
  const up = rowById(s, "w03:m1:D-ZZALPHA:dividend_adjustment:dem-zz-jan");
  assert.deepEqual([up.value, up.inputs.value, up.inputs.credited_before, up.inputs.revision], [20, 220, 200, 1]);
  const down = rowById(s, "w03:m2:D-ZZCHARLIE:dividend_adjustment:dem-zz-jan");
  assert.equal(down.value, -20, "points have no floor: a negative adjustment applies in full");
  assert.equal(rowById(s, "w02:m1:D-ZZALPHA:dividend:dem-zz-jan").value, 200, "the earlier week is untouched");
  const zero = season({ contests: [JAN20([REV0, rev("2027-01-27T10:00", { "D-ZZALPHA": 40, "D-ZZCHARLIE": 20 })])] });
  assert.equal(divRows(zero).filter((r) => r.kind === "dividend_adjustment").length, 0, "an unchanged revision writes no row");
});

test("two revisions credited at the same lock: only the latest is in force there", () => {
  const s = season({ contests: [JAN20([REV0, rev("2027-01-22T09:00", { "D-ZZALPHA": 10 })])] });
  assert.deepEqual(divRows(s).map((r) => [r.id, r.value]), [["w02:m1:D-ZZALPHA:dividend:dem-zz-jan", 50]]);
  const prepared = prepareContests({ contests: [JAN20([REV0, REV1])], weeks: WEEKS, delegates: DELEGATES });
  assert.equal(inForce(prepared.contests[0], 2).index, 0);
  assert.equal(inForce(prepared.contests[0], 3).index, 1);
  assert.equal(inForce(prepared.contests[0], 1), null);
});

test("THE LOCK SNAPSHOT: a revision a lock did not see is credited at the next lock, whatever its recorded_at", () => {
  // Lock 2 sealed before revision 0 reached league/results.yml.
  const s = season({ contests: [JAN20([REV0])], lockOpts: { 2: { contest_revisions: [] }, 3: { contest_revisions: contestSnapshot([JAN20([REV0])]) } } });
  assert.deepEqual(errorsOf(s), []);
  assert.equal(rowById(s, "w02:m1:D-ZZALPHA:dividend:dem-zz-jan"), undefined);
  assert.equal(rowById(s, "w03:m1:D-ZZALPHA:dividend:dem-zz-jan").value, 200, "credited at lock 3, still paid to the week-2 roster");
});

test("THE LOCK SNAPSHOT: editing or deleting a revision a lock saw is an error", () => {
  const snap = contestSnapshot([JAN20([REV0])]);
  const edited = season({ contests: [JAN20([rev("2027-01-21T10:00", { "D-ZZALPHA": 41, "D-ZZCHARLIE": 20 })])], lockOpts: { 2: { contest_revisions: snap } } });
  assert.match(errorsOf(edited).join("\n"), /contest dem-zz-jan revision 0 has been edited since lock 2 sealed it/);
  const deleted = season({ contests: [], lockOpts: { 2: { contest_revisions: snap } } });
  assert.match(errorsOf(deleted).join("\n"), /was in league\/results\.yml when lock 2 was sealed .* but it is gone now/);
});

test("a revision recorded after the season's final lock is never credited (a warning: the books are closed)", () => {
  const L = {
    0: lockDoc(0).lock, 1: lockDoc(1).lock,
    2: lockDoc(2, {}, { settle: { D: { nominee: "D-ZZALPHA" }, R: { nominee: "R-ZZALPHA" } } }).lock,
  };
  const s = score({ n: 2, league: LEAGUE, locksIn: L, rosterDocs: sameRosters(2), contests: [JAN20([REV0, rev("2027-02-10T10:00", { "D-ZZALPHA": 50 })])] });
  assert.equal(s.final_lock, 2);
  assert.equal(divRows(s).length, 2, "revision 0 pays at lock 2; revision 1 never");
  assert.match(warnings(s).join("\n"), /revision 1 \(recorded_at 2027-02-10T10:00\) is after the season's final lock: it is never credited/);
});

test("recomputing from scratch is deterministic: same rows, same ids, same values", () => {
  const a = season({ contests: [JAN20([REV0, REV1])] });
  const b = season({ contests: [JAN20([REV0, REV1])] });
  assert.deepEqual(divRows(a), divRows(b));
});

test("a revision recorded before its contest's date, or out of order, is an error in scoring too", () => {
  assert.match(errorsOf(season({ contests: [JAN20([rev("2027-01-19T10:00", { "D-ZZALPHA": 1 })])] })).join("\n"), /before the contest's date/);
  assert.match(errorsOf(season({ contests: [JAN20([REV1, REV0])] })).join("\n"), /not listed in the order they were recorded/);
  assert.match(errorsOf(season({ contests: [JAN20([REV0])], league: leagueWith({ delegates: {} }) })).join("\n"), /no pledged-delegate total for party D/);
});

test("the browser state carries each team's dividend total and per-contest payouts", () => {
  const s = season({ contests: [JAN20([REV0, REV1])] });
  const st = buildState({ season: s, teams: TEAMS, scoring: CFG.scoring });
  assert.deepEqual(st.dividends.totals, { m1: 220, m2: 80, m3: 0, m4: 0 });
  const c = st.dividends.contests[0];
  assert.deepEqual([c.roster_week, c.in_force, c.revisions.map((r) => r.credited_at)], [2, 1, [2, 3]]);
  assert.deepEqual(c.payouts.find((p) => p.team === "m1").rows, ["w02:m1:D-ZZALPHA:dividend:dem-zz-jan", "w03:m1:D-ZZALPHA:dividend_adjustment:dem-zz-jan"]);
  assert.equal(st.teams.find((t) => t.id === "m1").totals.dividends, 220);
});

/* ------------------------------------------------------------ validation */

const DOC = (contests) => ({ meta: { version: "1.0.0" }, nominees: [], contests });
const CTX = { parties: ["D", "R"], delegates: DELEGATES, firstLockDate: WEEKS[0].lock_date };

test("results.yml contests: the schema accepts the documented shape and rejects bad ones", () => {
  const good = DOC([JAN20([REV0, REV1])]);
  assert.equal(validate(resultsSchema.schema, good).ok, true, JSON.stringify(validate(resultsSchema.schema, good).errors));
  assert.deepEqual(resultsSchema.crossChecks(good, CTX), { errors: [], warnings: [] });
  const bad = (mutate) => { const d = structuredClone(good); mutate(d.contests[0]); return validate(resultsSchema.schema, d).ok; };
  assert.equal(bad((c) => { delete c.source; }), false, "a contest must cite a source");
  assert.equal(bad((c) => { c.revisions = []; }), false, "at least one revision");
  assert.equal(bad((c) => { c.revisions[0].delegates["D-ZZALPHA"] = 1.5; }), false, "whole delegates");
  assert.equal(bad((c) => { c.revisions[0].delegates.uncommitted = 3; }), false, "keys are candidate ids");
  assert.equal(bad((c) => { c.revisions[0].recorded_at = "2027-01-21"; }), false, "recorded_at is a datetime");
  assert.equal(bad((c) => { c.extra = true; }), false, "unknown keys are errors");
});

test("results.yml contests: unique ids, party-matched candidates, ordered revisions, party totals", () => {
  const check = (contests) => resultsSchema.crossChecks(DOC(contests), CTX).errors.join("\n");
  assert.match(check([JAN20([REV0]), JAN20([REV1])]), /dem-zz-jan: the id is used more than once/);
  assert.match(check([JAN20([rev("2027-01-21T10:00", { "R-ZZBRAVO": 3 })])]), /R-ZZBRAVO is not a D candidate/);
  assert.match(check([JAN20([REV1, REV0])]), /not after revision 0/);
  const over = [
    contest("dem-zz-a", "D", "2027-01-20", [rev("2027-01-21T10:00", { "D-ZZALPHA": 900 })]),
    contest("dem-zz-b", "D", "2027-01-27", [rev("2027-01-28T10:00", { "D-ZZCHARLIE": 101 })]),
  ];
  assert.match(check(over), /party D: the contests' latest revisions hand out 1001 pledged delegates, more than the 1000/);
});

test("results.yml nominees: append-only once a lock has seen them", () => {
  const nominee = { party: "D", winner: "D-ZZALPHA", source: "fixture: convention roll call", recorded_by: "the-chair", recorded_at: "2027-01-21T10:00" };
  const snap = { 2: [{ party: "D", winner: "D-ZZALPHA", recorded_at: "2027-01-21T10:00" }] };
  const doc = (n) => ({ meta: { version: "1.0.0" }, nominees: n, contests: [] });
  assert.deepEqual(resultsSchema.crossChecks(doc([nominee]), { ...CTX, nomineeSnapshots: snap }).errors, []);
  assert.match(resultsSchema.crossChecks(doc([{ ...nominee, winner: "D-ZZBRAVO" }]), { ...CTX, nomineeSnapshots: snap }).errors.join("\n"), /has been edited since lock 2 sealed it/);
  assert.match(resultsSchema.crossChecks(doc([]), { ...CTX, nomineeSnapshots: snap }).errors.join("\n"), /but it is gone now/);
});

test("config: league.yml delegates and scoring.yml results are validated", () => {
  const league = structuredClone(CFG.league);
  league.delegates.D.pledged = 0;
  assert.equal(validate(leagueSchema.schema, league).ok, false, "a pledged total is a positive integer");
  const missing = structuredClone(CFG.league);
  delete missing.delegates.R;
  assert.match(leagueSchema.crossChecks(missing, {}).errors.join("\n"), /delegates has no entry for party R/);
  const scoring = structuredClone(CFG.scoring);
  scoring.results.delegate_payout = 50;
  assert.equal(validate(scoringSchema.schema, scoring).ok, false, "a percentage where a proportion belongs is rejected");
  assert.equal(CFG.scoring.news.scored, false, "contest results score; the news layer still does not");
});
