/* DELEGATE DIVIDENDS — primary and caucus results score directly (lib/dividends.js,
   lib/economy.js scoreSeason, config/schema/results.schema.js).

   On the season-basic fixture (three delegates, four ballots; worked by hand in
   economy.test.mjs). Locks: 1 = 2026-12-11, 2 = 2027-02-12, 3 = 2027-04-23,
   4 = 2027-07-23 (both parties' last ballot), all date-only (23:59 ET). D closes
   on the presumptive threshold at ballot 3, so ballot 3's D lots are held to
   settlement; R's final ballot is 4. The Roll Call is step 5.

   Pledged totals are pinned to round numbers here (D 1000, R 400), so with
   lot_contracts 100 and delegate_payout 0.5 a D lot earns won / 20 and an R lot
   won / 8. The rounding test uses the configured totals instead.

   Holdings (lots bought at ballot k are held over (lock k, lock k+1]):
     ballot 1  m1 D-ZZALPHA R-ZZBRAVO | m2 D-ZZECHO R-ZZDELTA | m3 D-ZZCHARLIE R-ZZFOXTROT | R-ZZGOLF unsold
     ballot 2  m1 D-ZZALPHA R-ZZBRAVO | m2 D-ZZCHARLIE R-ZZDELTA | m3 D-ZZECHO R-ZZGOLF
     ballot 3  m1 D-ZZALPHA R-ZZBRAVO | m2 D-ZZCHARLIE R-ZZDELTA | m3 D-ZZECHO R-ZZGOLF   (D held to settlement)
     ballot 4  m1 R-ZZBRAVO | m2 R-ZZDELTA | m3 R-ZZGOLF                                 (R held to settlement)

   The fixture's ballot records were resolved before any contest existed, so
   their wealth_in does not include a dividend. Where a test wants a dividend
   credited at a resolved lock (as it would have been in a real season, scored
   before the auction), `sealedWith` writes each record's wealth_in as the
   ledger had it; the guard test uses the records as they are. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { paths, loadConfigs } from "../../scripts/lib/io.js";
import { loadSeason } from "../../scripts/lib/league.js";
import { buildBallots } from "../../lib/calendar.js";
import { scoreSeason, rowId, roundFavors, lotOutcomes, delegateMetrics, buildState, ROW_KINDS, dividendsIn } from "../../lib/economy.js";
import { holdingBallot, creditBallot, prepareContests, dividendValue, DIVIDEND_KINDS, contestSnapshot, decidedBeforeSealing } from "../../lib/dividends.js";
import { seasonAt } from "../../scripts/lib/league.js";
import { validate } from "../../lib/schema.js";
import * as resultsSchema from "../../config/schema/results.schema.js";
import * as leagueSchema from "../../config/schema/league.schema.js";
import * as scoringSchema from "../../config/schema/scoring.schema.js";

const CFG = loadConfigs();
const SCORING = { ...CFG.scoring, economy: { ...CFG.scoring.economy, starting_wealth: 60 } };
const DELEGATES = { D: { pledged: 1000, status: "proposed" }, R: { pledged: 400, status: "proposed" } };
const LEAGUE4 = {
  ...CFG.league,
  delegates: DELEGATES,
  calendar: {
    ...CFG.league.calendar,
    ballots: CFG.league.calendar.ballots.slice(0, 4).map((b, i) => (i === 3 ? { ...b, parties: ["D", "R"] } : b)),
  },
};
const CAL4 = buildBallots(LEAGUE4.calendar);
const LOADED = loadSeason({ dir: paths.fixtures("league", "season-basic") });

function season({ contests = [], ballots = LOADED.ballots, through = 4, rollCall = false, league = LEAGUE4, scoring = SCORING, managers = LOADED.managers, locks = LOADED.locks, overrides = LOADED.overrides, results = LOADED.results.nominees } = {}) {
  return scoreSeason({ scoring, league, calendar: CAL4, managers, ballots, locks, overrides, through, rollCall, results, contests });
}

/**
 * The fixture's ballot records with wealth_in as the ledger (dividends included)
 * had it before each auction, and meta.dividends_in as scripts/30 seals it
 * (`exact: false` leaves the field out, for the guard's fallback path).
 */
function sealedWith(contests, opts = {}) {
  const { exact = true, ...rest } = opts;
  const s = season({ contests, rollCall: false, through: 4, ...rest });
  const ballots = {};
  for (const [n, doc] of Object.entries(rest.ballots ?? LOADED.ballots)) {
    const st = s.steps.find((x) => x.ballot === Number(n));
    ballots[n] = !st ? doc : {
      ...doc,
      meta: exact ? { ...(doc.meta ?? {}), dividends_in: dividendsIn(st.rows) } : doc.meta,
      managers: doc.managers.map((m) => ({ ...m, wealth_in: st.delegates[m.id].wealth })),
    };
  }
  return ballots;
}

const contest = (id, party, date, revisions) => ({ id, party, label: `fixture contest ${id}`, date, source: "fixture: state party release", revisions });
const rev = (recorded_at, delegates, extra = {}) => ({ recorded_at, recorded_by: "the-chair", delegates, ...extra });
const rowsOf = (s) => s.steps.flatMap((x) => x.rows);
const divRows = (s) => rowsOf(s).filter((r) => DIVIDEND_KINDS.includes(r.kind));
const row = (s, id) => rowsOf(s).find((r) => r.id === id);
const step = (s, n) => s.steps.find((x) => x.ballot === n);
const errors = (s) => s.issues.filter((i) => i.level === "error").map((i) => i.message);

/* ------------------------------------------------------------ the calendar */

test("row kinds include dividend and dividend_adjustment; a dividend's id carries its contest", () => {
  assert.ok(ROW_KINDS.includes("dividend") && ROW_KINDS.includes("dividend_adjustment"));
  assert.equal(rowId({ ballot: 3, manager: "m1", candidate: "D-ZZALPHA", kind: "dividend", discriminator: "dem-zz-first" }),
    "b03:m1:D-ZZALPHA:dividend:dem-zz-first");
  assert.equal(rowId({ ballot: 3, manager: "m1", candidate: "D-ZZALPHA", kind: "mark" }), "b03:m1:D-ZZALPHA:mark", "other ids unchanged");
});

test("holding window: (lock k, lock k+1]; a contest ON a lock day belongs to the window ending that day", () => {
  const closes = { D: { ballot: 3 }, R: { ballot: 4 } };
  assert.equal(holdingBallot({ date: "2027-02-12", party: "R", calendar: CAL4, closes }), 1, "lock 2's own day: ballot 1's lots");
  assert.equal(holdingBallot({ date: "2027-02-13", party: "R", calendar: CAL4, closes }), 2, "the day after: ballot 2's lots");
  assert.equal(holdingBallot({ date: "2026-12-11", party: "D", calendar: CAL4, closes }), null, "on the First Ballot's lock: nobody");
  assert.equal(holdingBallot({ date: "2026-12-01", party: "D", calendar: CAL4, closes }), null, "before it: nobody");
  assert.equal(holdingBallot({ date: "2027-06-01", party: "D", calendar: CAL4, closes }), 3, "after D closes: its final ballot");
  assert.equal(holdingBallot({ date: "2027-09-01", party: "D", calendar: CAL4, closes }), 3, "and every later contest");
  assert.equal(holdingBallot({ date: "2027-09-01", party: "R", calendar: CAL4, closes }), 4);
  assert.equal(holdingBallot({ date: new Date(Date.UTC(2027, 1, 13)), party: "R", calendar: CAL4, closes }), 2, "a js-yaml Date works too");
});

test("credit step: the first lock at or after recorded_at (23:59 on a lock day); after the final lock, the Roll Call", () => {
  assert.equal(creditBallot({ recordedAt: "2027-02-12T23:59", calendar: CAL4, finalBallot: 4 }), 2);
  assert.equal(creditBallot({ recordedAt: "2027-02-13T00:00", calendar: CAL4, finalBallot: 4 }), 3);
  assert.equal(creditBallot({ recordedAt: "2027-07-24T09:00", calendar: CAL4, finalBallot: 4 }), 5, "the Roll Call");
  assert.equal(creditBallot({ recordedAt: "2027-05-01T09:00", calendar: CAL4, finalBallot: 3 }), 4,
    "a season that ends at ballot 3 sends a later credit to its Roll Call (step 4)");
});

test("ROUNDING: lot_contracts x delegate_payout x won / pledged, rounded to the cent, at the configured totals", () => {
  assert.equal(CFG.scoring.results.delegate_payout, 0.5);
  const lot = CFG.scoring.auction.lot_contracts;
  const sweep = dividendValue({ lotContracts: lot, payout: CFG.scoring.results.delegate_payout, won: CFG.league.delegates.D.pledged, pledged: CFG.league.delegates.D.pledged });
  assert.equal(sweep, 50, "a sweep pays half the Roll Call's 100 per stake over the season");
  const league = { ...LEAGUE4, delegates: CFG.league.delegates };
  const contests = [contest("rep-zz-round", "R", "2027-05-01", [rev("2027-05-02T10:00", { "R-ZZDELTA": 50, "R-ZZBRAVO": 7 })])];
  const ballots = sealedWith(contests, { league });
  const s = season({ contests, ballots, league });
  assert.deepEqual(errors(s), []);
  // 100 x 0.5 x 50 / 2429 = 1.02923... -> 1.03; x 7 -> 0.14409... -> 0.14
  assert.equal(row(s, "b04:m2:R-ZZDELTA:dividend:rep-zz-round").value, 1.03);
  assert.equal(row(s, "b04:m1:R-ZZBRAVO:dividend:rep-zz-round").value, 0.14);
  assert.equal(row(s, "b04:m2:R-ZZDELTA:dividend:rep-zz-round").inputs.pledged, CFG.league.delegates.R.pledged);
});

/* ------------------------------------------------------------ who is paid */

test("LOCK DAY VS THE DAY AFTER: the lock-day contest pays the outgoing lots, the next day's the incoming ones", () => {
  const contests = [
    contest("dem-zz-lockday", "D", "2027-02-12", [rev("2027-02-12T22:00", { "D-ZZCHARLIE": 100 })]),
    contest("dem-zz-dayafter", "D", "2027-02-13", [rev("2027-02-14T10:00", { "D-ZZCHARLIE": 100 })]),
  ];
  const s = season({ contests, ballots: sealedWith(contests) });
  assert.deepEqual(errors(s), []);
  const a = row(s, "b02:m3:D-ZZCHARLIE:dividend:dem-zz-lockday");
  assert.equal(a.value, 5, "100 x 0.5 x 100 / 1000");
  assert.equal(a.lot_ballot, 1, "m3 held D-ZZCHARLIE from ballot 1");
  assert.deepEqual(
    { ...a.inputs },
    {
      contest: "dem-zz-lockday", contest_date: "2027-02-12", party: "D", revision: 0, recorded_at: "2027-02-12T22:00",
      delegates_won: 100, pledged: 1000, delegate_payout: 0.5, lot_contracts: 100,
      event: null, early: false, contest_delegates: null, early_state_bonus: 0, delegate_component: 5, early_component: 0,
      lot_id: "b01-D-ZZCHARLIE-1", lot_ballot: 1, value: 5, credited_before: 0, source: "fixture: state party release",
    },
    "every input that produced the row is on it",
  );
  const b = row(s, "b03:m2:D-ZZCHARLIE:dividend:dem-zz-dayafter");
  assert.equal(b.value, 5);
  assert.equal(b.lot_ballot, 2, "m2 bought D-ZZCHARLIE at ballot 2");
  assert.equal(divRows(s).length, 2);
});

test("dividends count toward wealth at the lock exactly like a mark or a stipend", () => {
  const contests = [contest("dem-zz-lockday", "D", "2027-02-12", [rev("2027-02-12T22:00", { "D-ZZCHARLIE": 100 })])];
  const s = season({ contests, ballots: sealedWith(contests), through: 2 });
  const plain = season({ through: 2 });
  assert.equal(step(s, 2).delegates.m3.wealth, roundFavors(step(plain, 2).delegates.m3.wealth + 5));
  assert.equal(step(s, 2).delegates.m1.wealth, step(plain, 2).delegates.m1.wealth, "nobody else moves");
  // The identity still holds: net worth moves by exactly the step's rows.
  const delta = step(s, 2).rows.filter((r) => r.manager === "m3").reduce((x, r) => x + r.value, 0);
  assert.equal(step(s, 2).delegates.m3.net_worth, roundFavors(60 + delta));
});

test("A CONTEST ON OR BEFORE THE FIRST BALLOT'S LOCK PAYS NOBODY (and the validator warns)", () => {
  const contests = [
    contest("dem-zz-early", "D", "2026-12-10", [rev("2026-12-11T09:00", { "D-ZZALPHA": 100 })]),
    contest("dem-zz-firstlock", "D", "2026-12-11", [rev("2026-12-11T22:00", { "D-ZZALPHA": 100 })]),
  ];
  const s = season({ contests });
  assert.deepEqual(errors(s), []);
  assert.equal(divRows(s).length, 0);
  assert.deepEqual(s.dividends.contests.map((c) => [c.id, c.holding_ballot, c.pays_nobody]),
    [["dem-zz-early", null, "on or before the First Ballot's lock"], ["dem-zz-firstlock", null, "on or before the First Ballot's lock"]]);
  const doc = { meta: { version: "1.0.0" }, nominees: [], contests };
  const c = resultsSchema.crossChecks(doc, { parties: ["D", "R"], delegates: DELEGATES, firstLockDate: CAL4[0].lock_date });
  assert.deepEqual(c.errors, []);
  assert.equal(c.warnings.filter((w) => /pays nobody/.test(w)).length, 2);
});

test("AFTER A PARTY CLOSES, every later contest pays its final-ballot holders; credits after the last lock land at the Roll Call", () => {
  const contests = [
    // D closed at ballot 3 (lock 2027-04-23): ballot 3's D lots are held to settlement.
    contest("dem-zz-june", "D", "2027-06-01", [rev("2027-06-02T10:00", { "D-ZZALPHA": 200, "D-ZZCHARLIE": 100 })]),
    contest("dem-zz-sept", "D", "2027-09-01", [rev("2027-09-02T10:00", { "D-ZZALPHA": 300, "D-ZZECHO": 20 })]),
    // R's final ballot is 4: a contest after its lock pays ballot 4's R lots.
    contest("rep-zz-aug", "R", "2027-08-01", [rev("2027-08-02T10:00", { "R-ZZDELTA": 80, "R-ZZGOLF": 8 })]),
  ];
  const s = season({ contests, ballots: sealedWith(contests), rollCall: true });
  assert.deepEqual(errors(s), []);
  assert.equal(row(s, "b04:m1:D-ZZALPHA:dividend:dem-zz-june").value, 10, "held to settlement, still paid at lock 4");
  assert.equal(row(s, "b04:m1:D-ZZALPHA:dividend:dem-zz-june").lot_ballot, 3);
  assert.equal(row(s, "b04:m2:D-ZZCHARLIE:dividend:dem-zz-june").value, 5);
  // After the season's final lock (4): the Roll Call (step 5).
  assert.equal(row(s, "b05:m1:D-ZZALPHA:dividend:dem-zz-sept").value, 15);
  assert.equal(row(s, "b05:m3:D-ZZECHO:dividend:dem-zz-sept").value, 1);
  assert.equal(row(s, "b05:m3:D-ZZECHO:dividend:dem-zz-sept").lot_ballot, 3);
  assert.equal(row(s, "b05:m2:R-ZZDELTA:dividend:rep-zz-aug").value, 10, "100 x 0.5 x 80 / 400");
  assert.equal(row(s, "b05:m2:R-ZZDELTA:dividend:rep-zz-aug").lot_ballot, 4);
  assert.equal(row(s, "b05:m3:R-ZZGOLF:dividend:rep-zz-aug").value, 1);
  assert.equal(step(s, 5).kind, "roll_call");
  // FINAL SCORE = cash + settled lots + all dividends.
  const plain = season({ rollCall: true });
  assert.deepEqual(Object.fromEntries(Object.entries(s.final.scores).map(([m, x]) => [m, [x.dividends, x.score]])), {
    m1: [25, roundFavors(plain.final.scores.m1.score + 25)],
    m2: [15, roundFavors(plain.final.scores.m2.score + 15)],
    m3: [2, roundFavors(plain.final.scores.m3.score + 2)],
  });
  assert.deepEqual(s.dividends.totals, { m1: 25, m2: 15, m3: 2 });
});

test("an UNHELD candidate's dividend is paid to nobody; so are delegates to a candidate outside the pool", () => {
  const contests = [contest("rep-zz-jan", "R", "2027-01-15", [rev("2027-01-16T10:00", { "R-ZZGOLF": 40, "R-ZZDELTA": 16, "R-ZZNOBODY": 5 })])];
  const s = season({ contests, ballots: sealedWith(contests) });
  assert.deepEqual(errors(s), []);
  assert.deepEqual(divRows(s).map((r) => [r.id, r.value]), [["b02:m2:R-ZZDELTA:dividend:rep-zz-jan", 2]],
    "R-ZZGOLF went unsold at ballot 1 and R-ZZNOBODY was never in a pool");
  const rec = s.dividends.contests[0];
  assert.deepEqual(rec.unheld, ["R-ZZGOLF", "R-ZZNOBODY"]);
  assert.deepEqual(rec.payouts.map((p) => [p.manager, p.candidate, p.value]), [["m2", "R-ZZDELTA", 2]]);
});

test("TWO LOTS: each lot on a candidate is paid separately", () => {
  // A second D-ZZALPHA lot at ballot 2 (the field narrowed), won by m3.
  const b2 = { ...LOADED.ballots[2], lots: [...LOADED.ballots[2].lots, {
    lot_id: "b02-D-ZZALPHA-2", candidate: "D-ZZALPHA", party: "D", reserve: 25.0, p_lock: 0.25, winner: "m3", price: 25.0, second_bid: null, pass: 1,
  }] };
  const base = { ...LOADED.ballots, 2: b2 };
  const contests = [contest("dem-zz-mar", "D", "2027-03-01", [rev("2027-03-02T10:00", { "D-ZZALPHA": 60 })])];
  const s = season({ contests, ballots: sealedWith(contests, { ballots: base }), through: 3 });
  assert.deepEqual(errors(s), []);
  assert.deepEqual(divRows(s).map((r) => [r.id, r.value, r.inputs.lot_id]), [
    ["b03:m1:D-ZZALPHA:dividend:dem-zz-mar", 3, "b02-D-ZZALPHA-1"],
    ["b03:m3:D-ZZALPHA:dividend:dem-zz-mar", 3, "b02-D-ZZALPHA-2"],
  ]);
  assert.equal(s.dividends.contests[0].payouts.length, 2);
});

/* ------------------------------------------------------------ revisions */

const MARCH = (revisions) => [contest("dem-zz-mar", "D", "2027-03-01", revisions)];
const REV0 = rev("2027-03-02T10:00", { "D-ZZALPHA": 100, "D-ZZCHARLIE": 40 });
const REV1 = rev("2027-05-01T10:00", { "D-ZZALPHA": 120, "D-ZZCHARLIE": 20 }, { source: "fixture: certified results", note: "one district re-allocated" });

test("A LATER REVISION IS A dividend_adjustment AT ITS OWN LOCK (positive and negative); earlier ballots are untouched", () => {
  const before = MARCH([REV0]);
  const after = MARCH([REV0, REV1]);
  const ballots = sealedWith(after);
  const s = season({ contests: after, ballots });
  assert.deepEqual(errors(s), []);
  assert.equal(row(s, "b03:m1:D-ZZALPHA:dividend:dem-zz-mar").value, 5);
  assert.equal(row(s, "b03:m2:D-ZZCHARLIE:dividend:dem-zz-mar").value, 2);
  const up = row(s, "b04:m1:D-ZZALPHA:dividend_adjustment:dem-zz-mar");
  const down = row(s, "b04:m2:D-ZZCHARLIE:dividend_adjustment:dem-zz-mar");
  assert.deepEqual([up.value, up.inputs.value, up.inputs.credited_before, up.inputs.revision], [1, 6, 5, 1]);
  assert.deepEqual([down.value, down.inputs.value, down.inputs.credited_before], [-1, 1, 2]);
  assert.equal(up.inputs.source, "fixture: certified results", "a revision's own source is cited");
  // Step 3 is exactly what it was before revision 1 existed: forward-only.
  const old = season({ contests: before, ballots });
  assert.deepEqual(step(s, 3), step(old, 3), "the earlier ballot's ledger is never rewritten");
  assert.deepEqual(step(s, 2), step(old, 2));
  // In force at the last scored step: revision 1.
  const rec = s.dividends.contests[0];
  assert.equal(rec.in_force, 1);
  assert.deepEqual(rec.revisions.map((r) => r.credited_at), [3, 4]);
  assert.deepEqual(rec.payouts.map((p) => [p.manager, p.value]), [["m1", 6], ["m2", 1]]);
  // Scored only through lock 3, revision 1 is pending, not credited.
  const at3 = season({ contests: after, ballots, through: 3 });
  assert.deepEqual(at3.dividends.contests[0].revisions.map((r) => r.credited_at), [3, null]);
  assert.equal(at3.dividends.contests[0].in_force, 0);
});

test("two revisions credited at the same lock: only the latest is in force there", () => {
  const contests = MARCH([REV0, rev("2027-03-09T10:00", { "D-ZZALPHA": 80 })]);
  const s = season({ contests, ballots: sealedWith(contests), through: 3 });
  assert.deepEqual(divRows(s).map((r) => [r.id, r.value, r.inputs.revision]), [["b03:m1:D-ZZALPHA:dividend:dem-zz-mar", 4, 1]]);
});

test("recomputing from scratch is deterministic: same rows, same ids, same values", () => {
  const contests = MARCH([REV0, REV1]);
  const ballots = sealedWith(contests);
  const a = season({ contests, ballots, rollCall: true });
  const b = season({ contests, ballots, rollCall: true });
  assert.deepEqual(a.steps, b.steps);
  const ids = rowsOf(a).map((r) => r.id);
  assert.equal(new Set(ids).size, ids.length, "row ids are unique");
});

test("lot outcomes and metrics carry dividends; the browser state shows totals and per-contest records", () => {
  const contests = MARCH([REV0, REV1]);
  const s = season({ contests, ballots: sealedWith(contests), rollCall: true });
  const alpha2 = lotOutcomes(s).find((o) => o.ballot === 2 && o.manager === "m1" && o.candidate === "D-ZZALPHA");
  assert.equal(alpha2.dividends, 6);
  assert.equal(alpha2.net, roundFavors(alpha2.gain + 6 - alpha2.premium));
  const metrics = delegateMetrics(s, LOADED.managers);
  assert.deepEqual(metrics.map((m) => [m.id, m.dividends]), [["m1", 6], ["m2", 1], ["m3", 0]]);
  const st = buildState({ ballot: 4, season: season({ contests, ballots: sealedWith(contests) }), managers: LOADED.managers, lock: LOADED.locks[4], scoring: SCORING });
  assert.deepEqual(st.managers.map((m) => [m.id, m.dividends]), [["m1", 6], ["m2", 1], ["m3", 0]]);
  assert.deepEqual(st.dividends.totals, { m1: 6, m2: 1, m3: 0 });
  const rec = st.dividends.contests[0];
  assert.deepEqual(Object.keys(rec), ["id", "party", "label", "date", "source", "pledged", "event", "early", "contest_delegates",
    "holding_ballot", "pays_nobody", "revisions", "in_force", "delegates", "payouts", "unheld"]);
  assert.deepEqual([rec.event, rec.early, rec.contest_delegates], [null, false, null], "no event: no early-state bonus");
  assert.deepEqual(Object.keys(rec.payouts[0]), ["manager", "candidate", "lot_id", "lot_ballot", "value", "delegate_component", "early_component", "rows"]);
  assert.deepEqual([rec.payouts[0].value, rec.payouts[0].delegate_component, rec.payouts[0].early_component], [6, 6, 0]);
  assert.deepEqual(rec.payouts[0].rows, ["b03:m1:D-ZZALPHA:dividend:dem-zz-mar", "b04:m1:D-ZZALPHA:dividend_adjustment:dem-zz-mar"]);
});

/* ------------------------------------------------------------ the wealth floor */

test("THE WEALTH FLOOR: a negative adjustment never takes wealth below the stipend; the shortfall is forgiven on the row", () => {
  // A one-delegate season built in memory: m1 spends everything, collects a
  // ƒ50 dividend at lock 2, spends that too, and the result is revised to 0
  // delegates at lock 3, when its stakes have collapsed.
  const lotsB1 = [
    { lot_id: "a1", candidate: "D-ZZALPHA", party: "D", reserve: 50, p_lock: 0.5, winner: "m1", price: 50 },
    { lot_id: "b1", candidate: "R-ZZBRAVO", party: "R", reserve: 45, p_lock: 0.45, winner: "m1", price: 45 },
  ];
  const lotsB2 = [
    { lot_id: "a2", candidate: "D-ZZALPHA", party: "D", reserve: 50, p_lock: 0.5, winner: "m1", price: 105 },
    { lot_id: "b2", candidate: "R-ZZBRAVO", party: "R", reserve: 45, p_lock: 0.45, winner: "m1", price: 45 },
  ];
  const lock = (n, a, b) => ({ ballot: n, parties: null, candidates: [
    { candidate: "D-ZZALPHA", party: "D", p: a, eligible: true }, { candidate: "R-ZZBRAVO", party: "R", p: b, eligible: true },
  ] });
  const scoring = { ...SCORING, economy: { ...SCORING.economy, starting_wealth: 100 } };
  const league = { ...LEAGUE4, delegates: { D: { pledged: 100, status: "proposed" }, R: { pledged: 100, status: "proposed" } } };
  const contests = [contest("dem-zz-floor", "D", "2027-01-15", [
    rev("2027-01-16T10:00", { "D-ZZALPHA": 100 }),
    rev("2027-03-01T10:00", { "D-ZZALPHA": 0 }),
  ])];
  // Dated in ballot 1's window; revision 0 lands at lock 2, revision 1 at lock 3.
  const s = scoreSeason({
    scoring, league, calendar: CAL4, managers: [{ id: "m1" }], through: 3,
    ballots: { 1: { lots: lotsB1 }, 2: { lots: lotsB2 } },
    locks: { 1: lock(1, 0.5, 0.45), 2: lock(2, 0.5, 0.45), 3: lock(3, 0.01, 0.01) },
    contests,
  });
  assert.deepEqual(errors(s), []);
  assert.equal(row(s, "b02:m1:D-ZZALPHA:dividend:dem-zz-floor").value, 50);
  assert.equal(step(s, 2).delegates.m1.wealth, 155, "5 cash + 50 + 45 + 5 stipend + 50 dividend");
  const adj = row(s, "b03:m1:D-ZZALPHA:dividend_adjustment:dem-zz-floor");
  // Without the floor: 5 cash + 1 + 1 + 5 stipend - 50 = -38. With it: wealth = the stipend.
  assert.equal(step(s, 3).delegates.m1.wealth, scoring.economy.stipend);
  assert.deepEqual([adj.value, adj.inputs.uncapped, adj.inputs.forgiven, adj.inputs.wealth_floor], [-7, -50, 43, 5]);
  assert.equal(s.dividends.totals.m1, 43, "what was actually credited: 50 - 7");
});

/* ------------------------------------------------------------ the sealed-ballot guard */

test("THE GUARD: a revision credited at a lock whose ballot is already resolved without it is an error", () => {
  const contests = MARCH([REV0]);
  const s = season({ contests, through: 3 });
  const errs = errors(s);
  assert.equal(errs.length, 2, errs.join("\n"));
  assert.match(errs[0], /ballot 3 is already resolved \(league\/ballots\/ballot-03\.yml\) with m1 entering at wealth_in 140\.5/);
  assert.match(errs[0], /contest dem-zz-mar revision 0 \(recorded_at 2027-03-02T10:00\)/);
  assert.match(errs[0], /Past auctions are sealed.*recorded_at is when it was actually recorded/);
  // Stamped with the real time (after lock 3), it lands at lock 4, which in
  // this scenario has not been resolved yet.
  const { 4: _unresolved, ...open } = LOADED.ballots;
  const stamped = MARCH([rev("2027-04-24T09:00", REV0.delegates)]);
  const t = season({ contests: stamped, ballots: open, through: 4 });
  assert.deepEqual(errors(t), []);
  assert.equal(row(t, "b04:m1:D-ZZALPHA:dividend:dem-zz-mar").value, 5);
  assert.equal(row(t, "b03:m1:D-ZZALPHA:dividend:dem-zz-mar"), undefined);
});

/* Regression scenarios on the R side: rep-zz-x (dated 2027-05-01, ballot 3's
   window) pays m2's R-ZZDELTA ƒ6.25 at lock 4; zz-a (2027-01-10, ballot 1's
   window) pays m1's R-ZZBRAVO ƒ5 at lock 2; zz-b (2027-03-01, ballot 2's
   window) pays m1's R-ZZBRAVO ƒ5 at lock 3. */
const REPX = (revisions) => contest("rep-zz-x", "R", "2027-05-01", revisions);
const REPX0 = rev("2027-05-02T10:00", { "R-ZZDELTA": 50 });
const ZZA = (delegates = { "R-ZZBRAVO": 40 }) => contest("zz-a", "R", "2027-01-10", [rev("2027-01-11T10:00", delegates)]);
const ZZB = contest("zz-b", "R", "2027-03-01", [rev("2027-03-02T10:00", { "R-ZZBRAVO": 40 })]);
const ADJUST_M2_MARK = {
  id: "ovr-b02-m2-adjust", kind: "adjust", value: 1,
  target: { ballot: 2, manager: "m2", candidate: "R-ZZDELTA", kind: "mark", ledger_row: "b02:m2:R-ZZDELTA:mark" },
  source: "fixture: appeal", reason: "fixture appeal upheld", ruled_by: "the-chair", ruled_at: "2027-08-01T12:00",
};
const warnings = (s) => s.issues.filter((i) => i.level === "warning").map((i) => i.message);

for (const exact of [true, false]) {
  const how = exact ? "sealed dividends_in" : "wealth_in fallback";

  test(`THE GUARD (${how}): a later ruling on an earlier row is not blamed on an honest dividend`, () => {
    const contests = [REPX([REPX0])];
    const ballots = sealedWith(contests, { exact });
    assert.equal(row(season({ contests, ballots }), "b04:m2:R-ZZDELTA:dividend:rep-zz-x").value, 6.25);
    const s = season({ contests, ballots, overrides: [...LOADED.overrides, ADJUST_M2_MARK], rollCall: true });
    assert.deepEqual(errors(s), [], "a routine ruling must not block scoring");
    assert.ok(warnings(s).some((w) => /^ballot 4: m2 entered with wealth_in/.test(w)), warnings(s).join("\n"));
  });

  test(`THE GUARD (${how}): a back-dated revision that zeroes a sealed dividend is an error`, () => {
    const ballots = sealedWith([REPX([REPX0])], { exact });
    for (const zero of [{ "R-ZZDELTA": 0 }, {}]) {
      const s = season({ contests: [REPX([REPX0, rev("2027-05-03T10:00", zero)])], ballots });
      assert.equal(row(s, "b04:m2:R-ZZDELTA:dividend:rep-zz-x"), undefined, "no row is written for 0");
      assert.ok(errors(s).some((e) => /ballot 4 is already resolved.*m2/.test(e)), errors(s).join("\n"));
    }
  });

  test(`THE GUARD (${how}): zeroing a credited contest names it, never an honest later one`, () => {
    const ballots = sealedWith([ZZA(), ZZB], { exact });
    assert.deepEqual(errors(season({ contests: [ZZA(), ZZB], ballots })), []);
    const s = season({ contests: [ZZA({ "R-ZZBRAVO": 0 }), ZZB], ballots });
    const errs = errors(s);
    assert.ok(errs.length >= 1 && errs.every((e) => /ballot 2 is already resolved/.test(e) && /zz-a/.test(e) && !/zz-b/.test(e)), errs.join("\n"));
  });
}

test("THE GUARD (sealed dividends_in): deleting a credited contest is an error naming it", () => {
  const ballots = sealedWith([ZZA(), ZZB]);
  const errs = errors(season({ contests: [ZZB], ballots }));
  assert.equal(errs.length, 1, errs.join("\n"));
  assert.match(errs[0], /ballot 2 is already resolved.*b02:m1:R-ZZBRAVO:dividend:zz-a.*contest zz-a revision 0.*append-only/);
  assert.doesNotMatch(errs[0], /zz-b/);
});

test("THE LOCK SNAPSHOT: a revision a lock did not see is credited at the next lock, whatever its recorded_at", () => {
  const seen = contestSnapshot([REPX([REPX0])]);
  assert.deepEqual(seen, [{ contest: "rep-zz-x", revision: 0, recorded_at: "2027-05-02T10:00", delegates: { "R-ZZDELTA": 50 }, event: null, contest_delegates: null }]);
  const locks = { ...LOADED.locks, 4: { ...LOADED.locks[4], contest_revisions: seen } };
  const ballots = sealedWith([REPX([REPX0])], { locks });
  // Revision 1 is stamped before lock 4 but was committed after it: lock 4's
  // record does not list it, so it waits for the next step (here the Roll Call).
  const contests = [REPX([REPX0, rev("2027-05-03T10:00", { "R-ZZDELTA": 0 })])];
  const s = season({ contests, ballots, locks });
  assert.deepEqual(errors(s), []);
  assert.equal(row(s, "b04:m2:R-ZZDELTA:dividend:rep-zz-x").value, 6.25, "the sealed lock's ledger is unchanged");
  assert.deepEqual(s.dividends.contests[0].revisions.map((r) => r.credited_at), [4, null]);
  const rc = season({ contests, ballots, locks, rollCall: true });
  assert.deepEqual(errors(rc), []);
  assert.equal(row(rc, "b05:m2:R-ZZDELTA:dividend_adjustment:rep-zz-x").inputs.uncapped ?? row(rc, "b05:m2:R-ZZDELTA:dividend_adjustment:rep-zz-x").value, -6.25);
  // Without a snapshot, recorded_at alone decides (and the guard catches it).
  const { 4: plain, ...rest } = locks;
  assert.ok(errors(season({ contests, ballots, locks: { ...rest, 4: { ...plain, contest_revisions: null } } })).some((e) => /ballot 4 is already resolved/.test(e)));
});

test("THE LOCK SNAPSHOT: editing or deleting a revision a lock saw is an error", () => {
  const locks = { ...LOADED.locks, 4: { ...LOADED.locks[4], contest_revisions: contestSnapshot([REPX([REPX0])]) } };
  const edited = season({ contests: [REPX([rev("2027-05-02T10:00", { "R-ZZDELTA": 40 })])], locks });
  assert.ok(errors(edited).some((e) => /contest rep-zz-x revision 0 has been edited since lock 4 sealed it.*append-only/.test(e)), errors(edited).join("\n"));
  const restamped = season({ contests: [REPX([rev("2027-04-20T10:00", { "R-ZZDELTA": 50 })])], locks });
  assert.ok(errors(restamped).some((e) => /has been edited since lock 4/.test(e)));
  const gone = season({ contests: [], locks });
  assert.ok(errors(gone).some((e) => /contest rep-zz-x revision 0 was in league\/results\.yml when lock 4 was sealed.*gone now/.test(e)));
  // A zero entry added or dropped is not an edit.
  const same = season({ contests: [REPX([rev("2027-05-02T10:00", { "R-ZZDELTA": 50, "R-ZZGOLF": 0 })])], locks, ballots: sealedWith([REPX([REPX0])], { locks }) });
  assert.deepEqual(errors(same), []);
});

test("past ledgers: a season view through step i shows only the dividends credited by then", () => {
  const contests = [ZZB];
  const s = season({ contests, ballots: sealedWith(contests) });
  assert.equal(row(s, "b03:m1:R-ZZBRAVO:dividend:zz-b").value, 5);
  const at2 = seasonAt(s, 0);
  assert.equal(at2.steps[0].ballot, 2);
  assert.deepEqual(delegateMetrics(at2, LOADED.managers).map((m) => [m.id, m.dividends]), [["m1", 0], ["m2", 0], ["m3", 0]]);
  assert.equal(at2.dividends.totals.m1, 0);
  assert.equal(delegateMetrics(seasonAt(s, 1), LOADED.managers)[0].dividends, 5);
  assert.equal(delegateMetrics(s, LOADED.managers)[0].dividends, s.dividends.totals.m1);
});

test("THE ROLL CALL: cash + payouts + dividends_at_roll_call = score; dividends is the season total", () => {
  const contests = [...MARCH([REV0, REV1]), contest("rep-zz-aug", "R", "2027-08-01", [rev("2027-08-02T10:00", { "R-ZZDELTA": 80, "R-ZZGOLF": 8 })])];
  const s = season({ contests, ballots: sealedWith(contests), rollCall: true });
  assert.deepEqual(errors(s), []);
  for (const [m, f] of Object.entries(s.final.scores)) {
    assert.equal(roundFavors(f.cash + f.payouts + f.dividends_at_roll_call), f.score, m);
    assert.equal(f.dividends, s.dividends.totals[m]);
  }
  assert.equal(s.final.scores.m2.dividends_at_roll_call, 10, "R-ZZDELTA 80 of 400 x 100 x 0.5, credited after the last lock");
  assert.ok(s.final.scores.m1.dividends > s.final.scores.m1.dividends_at_roll_call, "lock-credited dividends are already in cash");
});

test("a contest decided between a lock and its commit deadline is flagged (decidedBeforeSealing)", () => {
  const b2 = CAL4[1];
  assert.equal(b2.lock_date, "2027-02-12");
  const commitDay = b2.commit_deadline.slice(0, 10);
  assert.equal(decidedBeforeSealing({ date: "2027-02-12", ballot: b2 }), false, "on the lock day: before the lock");
  assert.equal(decidedBeforeSealing({ date: "2027-02-13", ballot: b2 }), true);
  assert.equal(decidedBeforeSealing({ date: commitDay, ballot: b2 }), true, "the commit day itself counts");
  assert.equal(decidedBeforeSealing({ date: "2027-03-01", ballot: b2 }), false);
});

test("a revision recorded before its contest's date, or out of order, is an error in scoring too", () => {
  const early = season({ contests: MARCH([rev("2027-02-28T10:00", { "D-ZZALPHA": 1 })]) });
  assert.ok(errors(early).some((e) => /before the contest's date/.test(e)));
  const backwards = season({ contests: MARCH([REV1, REV0]) });
  assert.ok(errors(backwards).some((e) => /not listed in the order they were recorded/.test(e)));
  const noTotal = season({ contests: MARCH([REV0]), league: { ...LEAGUE4, delegates: {} } });
  assert.ok(errors(noTotal).some((e) => /no pledged-delegate total for party D/.test(e)));
});

test("prepareContests places each revision on the calendar", () => {
  const { contests, issues } = prepareContests({
    contests: MARCH([REV0, REV1]), calendar: CAL4, closes: { D: { ballot: 3 }, R: { ballot: 4 } }, finalBallot: 4, delegates: DELEGATES,
  });
  assert.deepEqual(issues, []);
  assert.deepEqual([contests[0].holding_ballot, contests[0].pledged, contests[0].revisions.map((r) => r.credit)], [2, 1000, [3, 4]]);
});

/* ------------------------------------------------------------ validation */

const DOC = (contests) => ({ meta: { version: "1.0.0" }, nominees: [], contests });
const CTX = { parties: ["D", "R"], delegates: DELEGATES, firstLockDate: CAL4[0].lock_date };

test("results.yml contests: the schema accepts the documented shape and rejects bad ones", () => {
  const good = DOC(MARCH([REV0, REV1]));
  assert.equal(validate(resultsSchema.schema, good).ok, true, JSON.stringify(validate(resultsSchema.schema, good).errors));
  assert.deepEqual(resultsSchema.crossChecks(good, CTX), { errors: [], warnings: [] });
  assert.equal(validate(resultsSchema.schema, { meta: { version: "1.0.0" }, nominees: [] }).ok, true, "contests is optional");
  const bad = (mutate) => { const d = structuredClone(good); mutate(d.contests[0]); return validate(resultsSchema.schema, d).ok; };
  assert.equal(bad((c) => { delete c.source; }), false, "a contest must cite a source");
  assert.equal(bad((c) => { c.revisions = []; }), false, "at least one revision");
  assert.equal(bad((c) => { c.revisions[0].delegates["D-ZZALPHA"] = 1.5; }), false, "whole delegates");
  assert.equal(bad((c) => { c.revisions[0].delegates["D-ZZALPHA"] = -1; }), false, "never negative");
  assert.equal(bad((c) => { c.revisions[0].delegates.uncommitted = 3; }), false, "keys are candidate ids");
  assert.equal(bad((c) => { c.id = "Dem 2028 NH"; }), false, "ids are slugs");
  assert.equal(bad((c) => { c.revisions[0].recorded_at = "2027-03-02"; }), false, "recorded_at is a datetime");
  assert.equal(bad((c) => { c.extra = true; }), false, "unknown keys are errors");
});

test("results.yml contests: unique ids, party-matched candidates, ordered revisions, not before the contest", () => {
  const check = (contests) => resultsSchema.crossChecks(DOC(contests), CTX).errors.join("\n");
  assert.match(check([...MARCH([REV0]), ...MARCH([REV1])]), /dem-zz-mar: the id is used more than once/);
  assert.match(check(MARCH([rev("2027-03-02T10:00", { "R-ZZBRAVO": 3 })])), /R-ZZBRAVO is not a D candidate/);
  assert.match(check(MARCH([REV1, REV0])), /revision 1 is recorded at 2027-03-02T10:00, not after revision 0/);
  assert.match(check(MARCH([rev("2027-02-27T10:00", { "D-ZZALPHA": 3 })])), /before the contest's date/);
});

test("PARTY TOTAL ABOVE pledged_delegates IS REJECTED (latest revisions only)", () => {
  const over = [
    contest("dem-zz-a", "D", "2027-03-01", [rev("2027-03-02T10:00", { "D-ZZALPHA": 900 })]),
    contest("dem-zz-b", "D", "2027-03-08", [rev("2027-03-09T10:00", { "D-ZZCHARLIE": 101 })]),
  ];
  assert.match(resultsSchema.crossChecks(DOC(over), CTX).errors.join("\n"),
    /party D: the contests' latest revisions hand out 1001 pledged delegates, more than the 1000/);
  // An over-allocation corrected by a later revision passes.
  const fixed = [over[0], contest("dem-zz-b", "D", "2027-03-08", [rev("2027-03-09T10:00", { "D-ZZCHARLIE": 101 }), rev("2027-03-10T10:00", { "D-ZZCHARLIE": 100 })])];
  assert.deepEqual(resultsSchema.crossChecks(DOC(fixed), CTX).errors, []);
});

test("config: league.yml delegates and scoring.yml results are validated", () => {
  assert.equal(CFG.league.delegates.D.pledged > 0 && CFG.league.delegates.R.pledged > 0, true);
  const league = structuredClone(CFG.league);
  league.delegates.D.pledged = 0;
  assert.equal(validate(leagueSchema.schema, league).ok, false, "a pledged total is a positive integer");
  const missing = structuredClone(CFG.league);
  delete missing.delegates.R;
  assert.match(leagueSchema.crossChecks(missing, {}).errors.join("\n"), /delegates has no entry for party R/);
  const scoring = structuredClone(CFG.scoring);
  scoring.results.delegate_payout = 50;
  assert.equal(validate(scoringSchema.schema, scoring).ok, false, "a percentage where a proportion belongs is rejected");
  const big = structuredClone(CFG.scoring);
  big.results.delegate_payout = 1;
  big.endgame.settlement_payout = 0.9;
  assert.match(scoringSchema.crossChecks(big, {}).warnings.join("\n"), /delegate_payout \(1\) is above endgame.settlement_payout/);
  assert.equal(CFG.scoring.news.scored, false, "contest results score; the news layer still does not");
});
