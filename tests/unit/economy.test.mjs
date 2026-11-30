/* ECONOMY — docs/design.md sections 6 and 7, on the season-basic fixture.

   The fixture (tests/fixtures/league/season-basic) is a fictional season: three
   delegates, four ballots, lot_contracts 100, starting wealth 60, stipend 5,
   cash carry 1.0 (the config defaults). Worked by hand:

   ballot 1 (start ƒ60 each)
     m1  D-ZZALPHA 23.5 (reserve 22.0) + R-ZZBRAVO 9.0      cash 27.5
     m2  D-ZZECHO 3.0 + R-ZZDELTA 40.0                       cash 17.0
     m3  D-ZZCHARLIE 31.0 (reserve 30.0) + R-ZZFOXTROT 5.0   cash 24.0
   lock 2: ALPHA .25 BRAVO .06 ECHO .08 DELTA .46 CHARLIE .28 FOXTROT NA
     m1  27.5 + 25 + 6 + 5            = 63.5   rows +3 -1.5 -3 +0 +0 +5
     m2  17 + 8 + 46 + 5              = 76
     m3  NA (FOXTROT has no lock price) — ruled -1.0 in overrides.yml -> 61
   lock 3: ALPHA .93 (>= 0.90: D closes; ballot 3 is D's final ballot)
     m1 140.5   m2 70   m3 54
   ballot 3: m1 buys D-ZZALPHA 95.0 (reserve 93.0); D lots are held to settlement
   lock 4 (R's last ballot in the 4-ballot calendar): D lots NOT marked
     m1 W 60.5 + escrow 93 = 153.5   m2 81 + 4 = 85   m3 55 + 1 = 56
   Roll Call: D-ZZALPHA and R-ZZDELTA nominated
     m1 39.5 cash + 100 = 139.5   m2 11 + 100 = 111   m3 53 + 0 = 53 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { paths } from "../../scripts/lib/io.js";
import { loadSeason } from "../../scripts/lib/league.js";
import { loadConfigs } from "../../scripts/lib/io.js";
import { buildBallots } from "../../lib/calendar.js";
import { NA, isNA } from "../../lib/na.js";
import {
  rowId, priceRowId, makeRow, roundFavors, closingRows, normaliseLock, partyCloses, scoreSeason,
  lotOutcomes, delegateMetrics, buildState, contribution, candidatePool, applyPriceRulings,
} from "../../lib/economy.js";
import { resolveNominees, adjudicationQueue, settlementTotals } from "../../lib/settlement.js";
import { validate } from "../../lib/schema.js";
import * as resultsSchema from "../../config/schema/results.schema.js";
import { readYaml } from "../../scripts/lib/io.js";

const CFG = loadConfigs();
/* The season-basic fixture was worked by hand at a starting wealth of ƒ60 (the
   value before the Chair raised economy.starting_wealth to 100 on 2026-11-30).
   The tests pin it, so the hand-worked numbers above stay checkable. */
const FIXTURE_STARTING_WEALTH = 60;
const SCORING = { ...CFG.scoring, economy: { ...CFG.scoring.economy, starting_wealth: FIXTURE_STARTING_WEALTH } };
const DIR = paths.fixtures("league", "season-basic");
const LOADED = loadSeason({ dir: DIR });

/* A four-ballot calendar: the first four ballots of the real one, with both
   parties' last ballot at 4. */
const LEAGUE4 = {
  ...CFG.league,
  calendar: {
    ...CFG.league.calendar,
    ballots: CFG.league.calendar.ballots.slice(0, 4).map((b, i) => (i === 3 ? { ...b, parties: ["D", "R"] } : b)),
  },
};
const CAL4 = buildBallots(LEAGUE4.calendar);

function season({ overrides = LOADED.overrides, through = 4, rollCall = false, results = LOADED.results.nominees, locks = LOADED.locks, ballots = LOADED.ballots, scoring = SCORING } = {}) {
  return scoreSeason({
    scoring, league: LEAGUE4, calendar: CAL4, managers: LOADED.managers, ballots, locks, overrides, through, rollCall, results,
  });
}
const step = (s, n) => s.steps.find((x) => x.ballot === n);
const row = (s, id) => s.steps.flatMap((x) => x.rows).find((r) => r.id === id);
const wealth = (s, n, m) => step(s, n).delegates[m].wealth;

/* ------------------------------------------------------------ rows */

test("row ids are deterministic: bNN:<manager>:<candidate|_>:<kind>", () => {
  assert.equal(rowId({ ballot: 4, manager: "m3", candidate: "D-ZZALPHA", kind: "mark" }), "b04:m3:D-ZZALPHA:mark");
  assert.equal(rowId({ ballot: 12, manager: "m1", kind: "stipend" }), "b12:m1:_:stipend");
  assert.equal(priceRowId({ ballot: 4, candidate: "D-ZZALPHA" }), "b04:price:D-ZZALPHA");
});

test("makeRow stamps the scoring version; an NA value needs adjudication; -0 is 0", () => {
  const r = makeRow({ ballot: 2, manager: "m1", candidate: "D-ZZALPHA", kind: "mark", value: NA, scoringVersion: "0.1.0" });
  assert.equal(isNA(r.value), true);
  assert.equal(r.needs_adjudication, true);
  assert.equal(r.scoring_version, "0.1.0");
  const pending = makeRow({ ballot: 5, manager: "m1", candidate: "D-ZZALPHA", kind: "settlement", value: NA, awaitingResult: true });
  assert.equal(pending.needs_adjudication, false, "a result that has not happened yet is pending, not a gap");
  assert.equal(pending.awaiting_result, true);
  assert.ok(Object.is(roundFavors(-0.001), 0));
  assert.equal(roundFavors(0.1 + 0.2), 0.3);
});

test("a voided row contributes nothing; an NA row poisons the sum", () => {
  assert.equal(contribution({ value: NA, voided: true }), 0);
  assert.equal(isNA(contribution({ value: NA })), true);
  assert.equal(contribution({ value: 2.5 }), 2.5);
});

/* ------------------------------------------------------------ the identity */

const LOTS = [
  { lot_id: "a", candidate: "D-ZZALPHA", party: "D", reserve: 22, p_lock: 0.22, winner: "m1", price: 23.5 },
  { lot_id: "b", candidate: "R-ZZBRAVO", party: "R", reserve: 9, p_lock: 0.09, winner: "m1", price: 9 },
];
const NEXT = new Map([["D-ZZALPHA", { p: 0.25 }], ["R-ZZBRAVO", { p: 0.06 }]]);

for (const carry of [1, 1.1, 0.9]) {
  test(`W(k+1) = cash x carry + sum(lots x P) + stipend, and the rows sum to the change (carry ${carry})`, () => {
    const scoring = { ...SCORING, economy: { ...SCORING.economy, cash_carry_rate: carry } };
    const out = closingRows({ ballot: 2, lotBallot: 1, managers: ["m1"], lots: LOTS, opening: { m1: 60 }, prices: NEXT, scoring });
    const byKind = (k) => out.rows.filter((r) => r.kind === k).map((r) => r.value);
    assert.equal(out.cash.m1, 27.5);
    assert.deepEqual(byKind("mark"), [3, -3]);
    assert.deepEqual(byKind("premium"), [-1.5, 0]);
    assert.deepEqual(byKind("stipend"), [SCORING.economy.stipend]);
    assert.deepEqual(byKind("cash_carry"), [roundFavors(27.5 * (carry - 1))]);
    const formula = roundFavors(27.5 * carry + 100 * 0.25 + 100 * 0.06 + SCORING.economy.stipend);
    assert.equal(out.formula.m1, formula);
    const rowsSum = out.rows.reduce((a, r) => a + r.value, 0);
    assert.equal(roundFavors(60 + rowsSum), formula, "W(k) + rows = W(k+1)");
  });
}

test("every row carries the inputs that produced it", () => {
  const out = closingRows({ ballot: 2, lotBallot: 1, managers: ["m1"], lots: LOTS, opening: { m1: 60 }, prices: NEXT, scoring: SCORING });
  const mark = out.rows.find((r) => r.id === "b02:m1:D-ZZALPHA:mark");
  assert.deepEqual({ ...mark.inputs }, { lot_id: "a", price: 23.5, reserve: 22, p_lock: 0.22, p_next: 0.25, lot_contracts: 100, gap: null });
  assert.equal(mark.lot_ballot, 1);
});

/* ------------------------------------------------------------ the season */

test("the fixture season reproduces the hand-worked wealth, step by step", () => {
  const s = season({ rollCall: true });
  assert.deepEqual(s.issues, []);
  assert.deepEqual([2, 3, 4].map((n) => ["m1", "m2", "m3"].map((m) => wealth(s, n, m))),
    [[63.5, 76, 61], [140.5, 70, 54], [60.5, 81, 55]]);
  assert.deepEqual(["m1", "m2", "m3"].map((m) => step(s, 4).delegates[m].escrow), [93, 4, 1]);
  assert.equal(step(s, 2).delegates.m1.wealth_in, 60);
  assert.equal(step(s, 2).delegates.m1.cash, 27.5);
});

test("A MISSING LOCK PRICE MAKES THE MARK NA, needs_adjudication, AND THE WEALTH NA — NEVER ZERO", () => {
  const s = season({ overrides: [], through: 3 });
  const r = row(s, "b02:m3:R-ZZFOXTROT:mark");
  assert.equal(isNA(r.value), true);
  assert.equal(r.needs_adjudication, true);
  assert.match(r.inputs.gap, /no lock price for R-ZZFOXTROT at ballot 2/);
  assert.equal(isNA(wealth(s, 2, "m3")), true);
  assert.equal(isNA(wealth(s, 3, "m3")), true, "and it stays NA until the Chair rules");
  assert.equal(step(s, 2).delegates.m3.needs_adjudication, true);
  assert.equal(wealth(s, 2, "m1"), 63.5, "nobody else is affected");
  assert.equal(s.issues.filter((i) => i.level === "error").length, 0, "an NA is a gap, not a failure");
  assert.deepEqual(adjudicationQueue(step(s, 2).rows).map((q) => q.row), ["b02:m3:R-ZZFOXTROT:mark"]);
});

test("A RULING ON THE NA MARK SURVIVES RE-SCORING FROM SCRATCH, AND RE-FLOWS INTO LATER WEALTH", () => {
  const first = season({ through: 3 });
  const again = season({ through: 3 });
  assert.equal(row(first, "b02:m3:R-ZZFOXTROT:mark").value, -1);
  assert.equal(isNA(row(first, "b02:m3:R-ZZFOXTROT:mark").automated.value), true);
  assert.equal(wealth(first, 2, "m3"), 61);
  assert.equal(wealth(first, 3, "m3"), 54);
  assert.deepEqual(again.steps, first.steps, "recomputation is idempotent with the ruling applied");

  // Move the underlying data: a price now exists. The ruling still wins.
  const lock2 = { ...LOADED.locks[2], candidates: LOADED.locks[2].candidates.map((c) => (c.candidate === "R-ZZFOXTROT" ? { ...c, p: 0.07 } : c)) };
  const moved = season({ through: 3, locks: { ...LOADED.locks, 2: lock2 } });
  const r = row(moved, "b02:m3:R-ZZFOXTROT:mark");
  assert.equal(r.value, -1);
  assert.equal(r.automated.value, 2);
  assert.equal(wealth(moved, 2, "m3"), 61);
});

test("a price ruling replaces the lock price itself; the mark follows from it", () => {
  const priceRuling = {
    id: "ovr-b02-price-foxtrot", kind: "set_value", target: { ballot: 2, candidate: "R-ZZFOXTROT", kind: "price" },
    value: 0.04, source: "fixture", reason: "Live midpoint used in place of a stale history.", ruled_by: "the-chair", ruled_at: "2027-02-13T10:00",
  };
  const s = season({ overrides: [priceRuling], through: 2 });
  const r = row(s, "b02:m3:R-ZZFOXTROT:mark");
  assert.equal(r.value, -1);
  assert.equal(r.overridden_by, undefined, "the mark itself is automated");
  assert.equal(wealth(s, 2, "m3"), 61);
  assert.equal(s.prices[2].applied[0].row, "b02:price:R-ZZFOXTROT");
});

test("a voided mark does not count at all (not as zero, not as NA)", () => {
  const voidIt = {
    id: "ovr-void", kind: "void", target: { ballot: 2, manager: "m3", candidate: "R-ZZFOXTROT", kind: "mark" },
    value: null, reason: "Stake voided by the Chair after a listing error.", ruled_by: "the-chair", ruled_at: "2027-02-13T10:00",
  };
  const s = season({ overrides: [voidIt], through: 2 });
  // 60 - 2 (CHARLIE mark) - 1 (premium) + [voided FOXTROT mark] + 0 + 5 = 62
  assert.equal(wealth(s, 2, "m3"), 62);
  assert.equal(row(s, "b02:m3:R-ZZFOXTROT:mark").voided, true);
  assert.equal(step(s, 2).delegates.m3.needs_adjudication, false);
});

/* ------------------------------------------------------------ party close */

test("a party closes at the first lock at or above the presumptive threshold, else at its last ballot", () => {
  const s = season({ through: 4 });
  assert.equal(s.closes.D.ballot, 3);
  assert.equal(s.closes.D.reason, "presumptive");
  assert.equal(s.closes.D.candidate, "D-ZZALPHA");
  assert.equal(s.closes.R.ballot, 4);
  assert.equal(s.closes.R.reason, "last_ballot");
  assert.equal(s.final_ballot, 4);
  assert.equal(s.roll_call_ballot, 5);
});

test("a close resting on the calendar is provisional while earlier locks are still to come", () => {
  const prices = { 1: new Map([["D-ZZALPHA", { p: 0.5, party: "D" }]]) };
  const c = partyCloses({ calendar: CAL4, prices, parties: ["D", "R"], threshold: 0.9 });
  assert.deepEqual([c.D.ballot, c.D.reason, c.D.provisional], [4, "last_ballot", true]);
  const at2 = partyCloses({ calendar: CAL4, prices: { ...prices, 2: new Map([["D-ZZALPHA", { p: 0.9 }]]) }, parties: ["D", "R"], threshold: 0.9 });
  assert.deepEqual([at2.D.ballot, at2.D.reason, at2.D.provisional], [2, "presumptive", false], "at the threshold counts");
  const na = partyCloses({ calendar: CAL4, prices: { 1: new Map([["D-ZZALPHA", { p: NA }]]) }, parties: ["D"], threshold: 0.9 });
  assert.equal(na.D.reason, "last_ballot", "an NA price never closes a party");
});

test("THE FINAL BALLOT'S LOTS ARE HELD TO SETTLEMENT, NOT CASHED OUT AT THE NEXT LOCK", () => {
  const s = season({ through: 4 });
  const st4 = step(s, 4);
  assert.deepEqual(st4.held_parties, ["D"]);
  assert.equal(row(s, "b04:m1:D-ZZALPHA:mark"), undefined, "no mark on a lot held to settlement");
  assert.equal(row(s, "b04:m1:D-ZZALPHA:premium").value, -2, "its premium is still destroyed");
  assert.equal(row(s, "b04:m1:R-ZZBRAVO:mark").value, 10, "the open party is marked as usual");
  // Liquid wealth is exactly the design formula over the OPEN lots.
  assert.equal(wealth(s, 4, "m1"), roundFavors(35.5 * 1 + 100 * 0.2 + 5));
  assert.equal(st4.delegates.m1.escrow, 93);
  assert.equal(st4.delegates.m1.net_worth, 153.5);
  assert.deepEqual(s.held.m1.map((h) => [h.candidate, h.ballot, h.reserve]), [["D-ZZALPHA", 3, 93]]);
});

test("net worth changes by exactly the sum of each step's rows", () => {
  const s = season({ rollCall: true });
  let prev = { m1: 60, m2: 60, m3: 60 };
  for (const st of s.steps) {
    for (const m of ["m1", "m2", "m3"]) {
      const delta = st.rows.filter((r) => r.manager === m).reduce((a, r) => a + r.value, 0);
      assert.equal(st.delegates[m].net_worth, roundFavors(prev[m] + delta), `${m} at step ${st.ballot}`);
      prev[m] = st.delegates[m].net_worth;
    }
  }
});

test("scoring past the season's final ballot is an error, not a silent extra ballot", () => {
  const s = season({ through: 5 });
  assert.ok(s.issues.some((i) => i.level === "error" && /after the season's final ballot \(4\)/.test(i.message)));
});

test("missing records stop the run and say which file is missing", () => {
  const { 2: _gone, ...rest } = LOADED.ballots;
  const s = season({ ballots: rest, through: 4 });
  assert.ok(s.issues.some((i) => /ballot 2 has no resolved record \(league\/ballots\/ballot-02\.yml\)/.test(i.message)));
  const { 3: _l, ...locks } = LOADED.locks;
  const t = season({ locks, through: 3 });
  assert.ok(t.issues.some((i) => /lock 3 has no price record/.test(i.message)));
});

test("a lot won by an id that is not a First-Ballot delegate is an error (identities are never retyped)", () => {
  const b2 = { ...LOADED.ballots[2], lots: LOADED.ballots[2].lots.map((l, i) => (i === 0 ? { ...l, winner: "m9" } : l)) };
  const s = season({ ballots: { ...LOADED.ballots, 2: b2 }, through: 3 });
  assert.ok(s.issues.some((i) => i.level === "error" && /"m9", who is not a delegate/.test(i.message)));
});

test("a ballot record whose wealth_in disagrees with the ledger is reported", () => {
  const b2 = { ...LOADED.ballots[2], managers: LOADED.ballots[2].managers.map((m) => (m.id === "m1" ? { ...m, wealth_in: 70 } : m)) };
  const s = season({ ballots: { ...LOADED.ballots, 2: b2 }, through: 3 });
  assert.ok(s.issues.some((i) => i.level === "warning" && /m1 entered with wealth_in 70/.test(i.message)));
});

/* ------------------------------------------------------------ the Roll Call */

test("THE ROLL CALL: the nominee pays lot_contracts x 1.0, every sibling pays 0; final = cash + settled lots", () => {
  const s = season({ rollCall: true });
  const rc = step(s, 5);
  assert.equal(rc.kind, "roll_call");
  assert.equal(row(s, "b05:m1:D-ZZALPHA:settlement").value, 7, "100 - reserve 93");
  assert.equal(row(s, "b05:m1:D-ZZALPHA:settlement").inputs.payout, 100);
  assert.equal(row(s, "b05:m2:D-ZZCHARLIE:settlement").inputs.payout, 0, "a sibling of the nominee pays 0");
  assert.equal(row(s, "b05:m1:R-ZZBRAVO:settlement").value, -20);
  assert.equal(row(s, "b05:m1:R-ZZBRAVO:premium").value, -1, "the final ballot's premium is realised at the Roll Call");
  assert.equal(rc.rows.filter((r) => r.kind === "stipend" || r.kind === "cash_carry").length, 0, "no stipend after the final ballot");
  assert.equal(s.final.complete, true);
  assert.deepEqual(Object.fromEntries(Object.entries(s.final.scores).map(([m, x]) => [m, [x.cash, x.payouts, x.score]])),
    { m1: [39.5, 100, 139.5], m2: [11, 100, 111], m3: [53, 0, 53] });
});

test("a party with no recorded nominee leaves its stakes awaiting the result and the final score NA", () => {
  const s = season({ rollCall: true, results: LOADED.results.nominees.filter((n) => n.party === "D") });
  assert.equal(s.final.complete, false);
  assert.deepEqual(s.final.settled_parties, ["D"]);
  const pending = row(s, "b05:m2:R-ZZDELTA:settlement");
  assert.equal(isNA(pending.value), true);
  assert.equal(pending.awaiting_result, true);
  assert.equal(pending.needs_adjudication, false);
  assert.equal(isNA(s.final.scores.m2.score), true);
  assert.equal(row(s, "b05:m1:D-ZZALPHA:settlement").value, 7, "the recorded party settles anyway");
});

test("one winner implies siblings lost; the other party is unresolved, not lost", () => {
  const POOL = [{ id: "D-ZZALPHA", party: "D" }, { id: "D-ZZCHARLIE", party: "D" }, { id: "R-ZZBRAVO", party: "R" }];
  const { results, unmatched } = resolveNominees({ calls: [{ party: "D", winner: "D-ZZALPHA", source: "fixture" }], pool: POOL });
  assert.deepEqual(unmatched, []);
  assert.equal(results["D-ZZALPHA"].won, true);
  assert.equal(results["D-ZZCHARLIE"].won, false);
  assert.equal(results["R-ZZBRAVO"], undefined);
});

test("bad results are reported, never guessed", () => {
  const POOL = [{ id: "D-ZZALPHA", party: "D" }, { id: "R-ZZBRAVO", party: "R" }, { id: "R-ZZDELTA", party: "R" }];
  const { results, unmatched } = resolveNominees({
    calls: [{ party: "D", winner: "D-ZZNOBODY" }, { party: "R", winner: "D-ZZALPHA" }, { party: "R" },
      { party: "R", winner: "R-ZZBRAVO" }, { party: "R", winner: "R-ZZDELTA" }],
    pool: POOL,
  });
  assert.equal(unmatched.length, 4);
  assert.equal(results["R-ZZBRAVO"].won, true);
  assert.equal(results["R-ZZDELTA"].won, false);
});

test("a Roll Call result naming an unknown candidate is an error", () => {
  const s = season({ rollCall: true, results: [{ party: "D", winner: "D-ZZNOBODY", source: "x" }] });
  assert.ok(s.issues.some((i) => i.level === "error" && /D-ZZNOBODY is not a candidate/.test(i.message)));
});

test("settlement totals skip NA and voided rows rather than counting them as zero", () => {
  const rows = [
    { id: "a", manager: "m1", value: 7 }, { id: "b", manager: "m1", value: NA, needs_adjudication: true, inputs: { gap: "no result" } },
    { id: "c", manager: "m2", value: 0 }, { id: "d", manager: "m2", value: NA, voided: true, needs_adjudication: true },
  ];
  assert.deepEqual(settlementTotals(rows), { m1: 7, m2: 0 });
  assert.deepEqual(adjudicationQueue(rows).map((q) => q.row), ["b"]);
});

test("the candidate pool for the Roll Call spans every lock and ballot record", () => {
  const ids = candidatePool({ ballots: LOADED.ballots, locks: LOADED.locks }).map((c) => c.id).sort();
  assert.ok(ids.includes("R-ZZFOXTROT") && ids.includes("D-ZZECHO"));
});

/* ------------------------------------------------------------ lock files, views, state */

test("lock files are normalised whatever the list and price keys; a null price is NA", () => {
  const a = normaliseLock({ candidates: [{ id: "D-ZZALPHA", p: 0.2 }, { id: "R-ZZBRAVO", p: null }] }, 3);
  assert.equal(a.candidates[0].party, "D");
  assert.equal(isNA(a.candidates[1].p), true);
  const b = normaliseLock({ pool: [{ candidate: "D-ZZALPHA", p_lock: 0.3 }] }, 3);
  assert.deepEqual([b.candidates[0].p, b.candidates[0].eligible], [0.3, true]);
  const c = normaliseLock({ prices: { "R-ZZBRAVO": { reference_price: 0.1, party: "R" } } }, 3);
  assert.equal(c.candidates[0].p, 0.1);
  const d = normaliseLock({ candidates: [{ id: "D-ZZALPHA", p: { __na: true } }] }, 3);
  assert.equal(isNA(d.candidates[0].p), true);
  assert.deepEqual(normaliseLock(undefined, 2).candidates, []);
});

test("the price-lock record shape (candidates keyed by id, meta.parties) is read as written", () => {
  const doc = {
    meta: { ballot: 3, parties: { D: { status: "final" }, R: { status: "open" } } },
    candidates: {
      "D-ZZALPHA": { party: "D", label: "Zara Alpha", p: 0.42, eligible: true, lots: 1, reserve: 42, flags: ["needs_review"] },
      "R-ZZBRAVO": { party: "R", label: "Zeke Bravo", p: { __na: true }, eligible: false, lots: 0, reserve: { __na: true }, flags: [] },
    },
  };
  const lock = normaliseLock(doc, 3);
  assert.deepEqual(lock.candidates.map((c) => [c.candidate, c.name, c.eligible, c.needs_review]),
    [["D-ZZALPHA", "Zara Alpha", true, true], ["R-ZZBRAVO", "Zeke Bravo", false, false]]);
  assert.equal(isNA(lock.candidates[1].p), true);
  assert.equal(lock.candidates[1].reserve, null);
  // A party the lock records as "final" closes there, even below the threshold.
  const prices = { 3: new Map(lock.candidates.map((c) => [c.candidate, { p: c.p, party: c.party }])) };
  const c = partyCloses({ calendar: CAL4, prices, parties: ["D", "R"], threshold: 0.9, lockParties: { 3: lock.parties } });
  assert.deepEqual([c.D.ballot, c.D.reason], [3, "lock_record"]);
  assert.equal(c.R.reason, "last_ballot");
});

test("lot outcomes gather each lot's premium and gain across steps; metrics feed the leaderboard", () => {
  const s = season({ rollCall: true });
  const out = lotOutcomes(s);
  const alpha3 = out.find((o) => o.ballot === 3 && o.manager === "m1" && o.candidate === "D-ZZALPHA");
  assert.deepEqual([alpha3.premium, alpha3.gain, alpha3.net, alpha3.held], [2, 7, 5, true]);
  assert.deepEqual(alpha3.rows, ["b04:m1:D-ZZALPHA:premium", "b05:m1:D-ZZALPHA:settlement"]);
  const metrics = delegateMetrics(s, LOADED.managers);
  assert.deepEqual(metrics.map((m) => [m.id, m.score, m.premiums_paid, m.best_ballot_gain]),
    [["m1", 139.5, 4.5, 72], ["m2", 111, 1, 26], ["m3", 53, 1, -3]]);
});

test("generated state carries wealth, holdings, the pool and the parties for the browser", () => {
  const s = season({ through: 4 });
  const lock = LOADED.locks[4];
  const st = buildState({ ballot: 4, season: s, managers: LOADED.managers, lock, poolRef: "league/prices/ballot-04.yml", resolved: LOADED.ballots[4], asOf: CAL4[3].locks_at, scoring: SCORING });
  assert.equal(st.ballot, 4);
  const m1 = st.managers.find((m) => m.id === "m1");
  assert.equal(m1.wealth, 60.5);
  assert.equal(m1.cash, 39.5);
  assert.deepEqual(m1.holdings.map((h) => [h.candidate, h.price_paid, h.p_lock, h.status]),
    [["D-ZZALPHA", 95, 0.93, "held_to_settlement"], ["R-ZZBRAVO", 21, 0.2, "held_to_settlement"]]);
  assert.ok(st.pool.every((p) => p.party === "R"), "a closed party leaves the pool");
  assert.deepEqual(st.pool.find((p) => p.candidate === "R-ZZDELTA").reserve, 70);
  assert.deepEqual(st.parties.D, { open: false, final_ballot: 3, reason: "presumptive", provisional: false });
  assert.equal(st.parties.R.open, true);
  assert.equal(st.pool_ref, "league/prices/ballot-04.yml");
  assert.equal(st.as_of, CAL4[3].locks_at);
});

/* ------------------------------------------------------------ results schema */

test("league/results.yml (the committed template) is valid, and so is the fixture", () => {
  for (const file of [paths.league("results.yml"), paths.fixtures("league", "season-basic", "results.yml")]) {
    const doc = readYaml(file);
    const r = validate(resultsSchema.schema, doc);
    assert.equal(r.ok, true, JSON.stringify(r.errors));
    assert.deepEqual(resultsSchema.crossChecks(doc, { parties: ["D", "R"] }).errors, []);
  }
  assert.equal(resultsSchema.resultsComplete(readYaml(paths.league("results.yml"))), false);
});

test("results: one nominee per party, from that party, and settled means both recorded", () => {
  const n = (party, winner) => ({ party, winner, source: "fixture", recorded_by: "the-chair", recorded_at: "2028-08-10T09:00" });
  const doc = { meta: { version: "1.0.0" }, nominees: [n("D", "D-ZZALPHA"), n("D", "D-ZZCHARLIE"), n("R", "D-ZZECHO")] };
  const errs = resultsSchema.crossChecks(doc, { parties: ["D", "R"] }).errors.join("\n");
  assert.match(errs, /more than one recorded nominee/);
  assert.match(errs, /belongs to another party/);
  const one = { meta: { version: "1.0.0" }, nominees: [n("D", "D-ZZALPHA")] };
  assert.match(resultsSchema.crossChecks(one, { parties: ["D", "R"], status: "settled" }).errors.join("\n"), /R missing/);
  const { source, ...noSource } = n("D", "D-ZZALPHA");
  assert.equal(validate(resultsSchema.schema, { meta: { version: "1.0.0" }, nominees: [noSource] }).ok, false, "a result must cite a source");
});

test("AFTER THE ROLL CALL, generated state lists each final-ballot stake once, not twice", () => {
  const before = season({ through: 4 });
  const after = season({ rollCall: true });
  assert.ok(Object.values(after.held).flat().some((h) => h.ballot === 4), "precondition: the roll call moved ballot 4 lots into held");
  const args = { ballot: 4, managers: LOADED.managers, lock: LOADED.locks[4], resolved: LOADED.ballots[4], scoring: SCORING };
  const list = (s) => buildState({ ...args, season: s }).managers.map((m) => [m.id, m.holdings.map((h) => `${h.candidate}@b${h.ballot}`)]);
  assert.deepEqual(list(after), list(before), "the roll-call step must not repeat the final ballot's lots");
  for (const [id, hs] of list(after)) assert.equal(new Set(hs).size, hs.length, `${id}: ${hs.join(", ")}`);
});

test("THE CHAIR'S PRICE RULINGS BIND THE AUCTION ONLY WHEN RECORDED BEFORE THE COMMIT DEADLINE", () => {
  const doc = { meta: { ballot: 1 }, candidates: { "D-ZZALPHA": { party: "D", p: 0.2, reserve: 20, eligible: true, lots: 1 } } };
  const ruling = (id, at) => ({
    id, kind: "set_value", target: { ballot: 1, candidate: "D-ZZALPHA", kind: "price" }, value: 0.3,
    source: "fictional venue page", reason: "cross-check flag", ruled_by: "the-chair", ruled_at: at,
  });
  const deadline = "2026-12-13T21:00";
  const onTime = applyPriceRulings(doc, [ruling("ovr-zz-1", "2026-12-12T10:00")], 1, SCORING, { commitDeadline: deadline });
  assert.equal(onTime.doc.candidates["D-ZZALPHA"].reserve, 30);
  assert.deepEqual(onTime.late, []);
  const late = applyPriceRulings(doc, [ruling("ovr-zz-2", "2026-12-14T09:00")], 1, SCORING, { commitDeadline: deadline });
  assert.equal(late.doc.candidates["D-ZZALPHA"].reserve, 20, "cards were sealed against ƒ20");
  assert.deepEqual(late.late.map((l) => l.id), ["ovr-zz-2"]);
  assert.equal(applyPriceRulings(doc, [ruling("ovr-zz-3", deadline)], 1, SCORING, { commitDeadline: deadline }).applied.length, 0,
    "at the deadline is too late");
});
