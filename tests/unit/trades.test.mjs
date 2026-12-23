/* lib/trades.js and lib/transactions.js — trade terms, submission checks, the
   trade window and deadline, vetoes, processing order, FAAB in trades, the
   roster rules (counts each way may differ; both rosters stay at most
   roster.max and keep roster.min_per_party of each party), and the weekly run
   (trades, then waivers) with its sealed record and the next week's rosters
   (docs/design.md sections 6, 8, 9 and 14). Fictional ZZ ids. */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  TRADE_ID, TRADE_FAIL_REASONS, tradeRowId, parseTerms, canonicalTerms, tradeWindow, inTradeWindow, validateOffer,
  checkVetoes, orderTrades, processTrades, tradeRosters, tradeRosterProblem, sideProblem,
} from "../../lib/trades.js";
import { intakeProblems } from "../../lib/intake.js";
import { processWeek, inputsText, lockInputs } from "../../lib/transactions.js";
import { draftRosters, rosterLegal, faabMap, replayRosters, checkRosterInvariants } from "../../lib/rosters.js";
import { buildWeeks, weekAt } from "../../lib/calendar.js";
import { validate } from "../../lib/schema.js";
import { transactionsSchema, rostersSchema, checkTransactions } from "../../config/schema/transactions.schema.js";
import { claimsFileSchema, tradeFileSchema, vetoesSchema, termsOf } from "../../config/schema/moves.schema.js";

const RULES = { max: 8, min_per_party: 1, parties: ["D", "R"] };
const TZ = "America/New_York";
const TRADES = { max_per_side: 4 };
const SCORING = { waivers: { max_claims: 10, tiebreak_seed: "zz-waivers" } };

const CAL = {
  timezone: TZ,
  weeks: { first_lock: "2027-01-08", every_days: 7, claim_time: "21:00", last_lock: "2027-03-05", moves: [], status: "proposed" },
  trade_deadline: "2027-01-29",
};
const WEEKS = buildWeeks(CAL); // lock 3 (2027-01-29) is the trade deadline

/* m1 holds one Republican; m2 one Democrat; m4 a full roster of 8. */
const ROSTERS = () => ({
  m1: ["D-ZZA", "R-ZZA", "D-ZZB", "D-ZZC"],
  m2: ["D-ZZD", "R-ZZC", "R-ZZD", "R-ZZE"],
  m3: ["D-ZZF", "R-ZZF", "D-ZZG", "R-ZZG", "R-ZZH"],
  m4: ["D-ZZH", "R-ZZI", "D-ZZI", "D-ZZJ", "R-ZZJ", "D-ZZK", "R-ZZK", "D-ZZL"],
});
const FAAB = () => ({ m1: 100, m2: 40, m3: 100, m4: 3 });
const ROSTERED = Object.values(ROSTERS()).flat();

const terms = (id, week, from, to, fg, tg, fFaab = 0, tFaab = 0) => ({
  id, week, from, to, from_gives: { candidates: fg, faab: fFaab }, to_gives: { candidates: tg, faab: tFaab },
});
const accepted = (t, at, server_at) => ({ terms: t, accepted_at: at, ...(server_at === undefined ? {} : { server_at }) });

const run = (trades, over = {}) => processTrades({
  k: 2, tradesOpen: true, trades, vetoes: [], rosters: ROSTERS(), faab: FAAB(), rules: RULES, timeZone: TZ, ...over,
});

/* ============================================================ terms */

test("canonical terms: fixed key order, sorted candidate lists, faab always written", () => {
  const t = terms("m2-7f3a9c01", 12, "m2", "m5", ["R-ZZB", "D-ZZALPHA"], ["D-ZZGOLF"], 0, 5);
  assert.equal(canonicalTerms(t), [
    "id: m2-7f3a9c01",
    "week: 12",
    "from: m2",
    "to: m5",
    "from_gives: {candidates: [D-ZZALPHA, R-ZZB], faab: 0}",
    "to_gives: {candidates: [D-ZZGOLF], faab: 5}",
  ].join("\n"));
  const reordered = terms("m2-7f3a9c01", 12, "m2", "m5", ["D-ZZALPHA", "R-ZZB"], ["D-ZZGOLF"], 0, 5);
  assert.equal(canonicalTerms(t), canonicalTerms(reordered), "the offer and the acceptance compare byte for byte");
});

test("parseTerms: the id is <proposer>-<8 hex>, sides are {candidates, faab}, faab defaults to 0", () => {
  const ok = parseTerms({ id: "m2-0123abcd", week: 3, from: "m2", to: "m4", from_gives: { candidates: ["D-ZZE"] }, to_gives: { candidates: ["D-ZZH"], faab: 2 } });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.terms.from_gives, { candidates: ["D-ZZE"], faab: 0 });
  assert.ok(TRADE_ID.test("m10-deadbeef"));
  const bad = parseTerms({ id: "m3-0123abcd", week: 0, from: "m2", to: "9", from_gives: { candidates: ["zz"], faab: -1, x: 1 }, to_gives: [], extra: 1 });
  for (const re of [/unknown key "extra"/, /week must be a lock number/, /to must be a team id/, /must start with the proposer's team id/,
    /"zz" is not a candidate id/, /from_gives\.faab must be a whole number/, /from_gives: unknown key "x"/, /to_gives must be a mapping/])
    assert.ok(bad.errors.some((e) => re.test(e)), `${re.source}\n${bad.errors.join("\n")}`);
  assert.ok(parseTerms({ id: "m2-XYZ", week: 1, from: "m2", to: "m3", from_gives: { candidates: [] }, to_gives: { candidates: [] } }).errors.some((e) => /<proposer>-<8 hex>/.test(e)));
});

test("trade row ids are wNN:trade:<id>", () => {
  assert.equal(tradeRowId(7, "m2-7f3a9c01"), "w07:trade:m2-7f3a9c01");
});

/* ============================================================ window and deadline */

test("THE TRADE WINDOW — from the previous lock to the claim deadline; closed at lock 0 and after the deadline", () => {
  assert.deepEqual(tradeWindow(weekAt(WEEKS, 0)), { open: false, opens_at: null, closes_at: null, reason: "lock 0 runs no transactions" });
  assert.deepEqual(tradeWindow(weekAt(WEEKS, 3)), { open: true, opens_at: "2027-01-23T00:00", closes_at: "2027-01-29T21:00", reason: null });
  assert.equal(tradeWindow(weekAt(WEEKS, 4)).open, false);
  assert.equal(tradeWindow(weekAt(WEEKS, 4)).reason, "after the trade deadline");
  assert.equal(inTradeWindow(weekAt(WEEKS, 3), "2027-01-29T20:59"), true);
  assert.equal(inTradeWindow(weekAt(WEEKS, 3), "2027-01-29T21:00"), false, "closes at the claim deadline");
  assert.equal(inTradeWindow(weekAt(WEEKS, 3), "2027-01-22T23:59"), false, "opens at the previous lock");
});

/* ============================================================ submission checks */

test("validateOffer: candidates each way, each on the giving roster, at most max_per_side; UNEVEN COUNTS ARE LEGAL", () => {
  const ok = terms("m1-0000000a", 2, "m1", "m2", ["D-ZZC"], ["R-ZZD"]);
  assert.deepEqual(validateOffer(ok, { rosters: ROSTERS(), faab: FAAB(), trades: TRADES, rules: RULES, lock: weekAt(WEEKS, 2) }), { errors: [], warnings: [] });
  const errs = (t, extra = {}) => validateOffer(t, { rosters: ROSTERS(), faab: FAAB(), trades: TRADES, rules: RULES, ...extra }).errors;
  assert.deepEqual(errs(terms("m1-0000000a", 2, "m1", "m3", ["D-ZZB", "D-ZZC"], ["R-ZZH"])), [], "two for one");
  assert.deepEqual(errs(terms("m3-0000000a", 2, "m3", "m1", ["R-ZZG"], ["D-ZZB", "D-ZZC"])), [], "one for two");
  assert.ok(errs(terms("m1-0000000a", 2, "m1", "m1", ["D-ZZC"], ["D-ZZA"])).some((e) => /cannot trade with itself/.test(e)));
  assert.deepEqual(errs(terms("m1-0000000a", 2, "m1", "m2", [], ["R-ZZE"], 10)), [], "dollars for a candidate (the Chair, 2026-12-08)");
  assert.ok(errs(terms("m1-0000000a", 2, "m1", "m2", [], ["R-ZZE"], 0)).some((e) => /a side that gives no candidate gives at least \$1/.test(e)));
  assert.ok(errs(terms("m1-0000000a", 2, "m1", "m2", ["D-ZZD"], ["R-ZZE"])).some((e) => /D-ZZD is not on m1's roster/.test(e)));
  assert.ok(errs(terms("m1-0000000a", 2, "m1", "m9", ["D-ZZC"], ["D-ZZD"])).some((e) => /team m9 is not in the league/.test(e)));
  assert.ok(errs(terms("m1-0000000a", 2, "m1", "m2", ["D-ZZC", "D-ZZB"], ["R-ZZD"]), { trades: { max_per_side: 1 } }).some((e) => /at most 1 per side/.test(e)));
  assert.ok(errs(ok, { lock: weekAt(WEEKS, 4) }).some((e) => /the offer is for lock 2, but the window open is lock 4/.test(e)));
  assert.ok(errs(terms("m1-0000000a", 4, "m1", "m2", ["D-ZZC"], ["D-ZZD"]), { lock: weekAt(WEEKS, 4) }).some((e) => /processes no trades \(after the trade deadline\)/.test(e)));
});

test("validateOffer: a trade leaving a roster at 9, or with no Republican (or no Democrat), is refused", () => {
  const errs = (t) => validateOffer(t, { rosters: ROSTERS(), faab: FAAB(), trades: TRADES, rules: RULES }).errors;
  // m4 holds 8: two in for one out would make 9.
  assert.ok(errs(terms("m1-0000000a", 2, "m1", "m4", ["D-ZZB", "D-ZZC"], ["D-ZZL"])).some((e) => /m4 would hold 9 candidates; a roster holds at most 8/.test(e)));
  assert.deepEqual(errs(terms("m1-0000000a", 2, "m1", "m4", ["D-ZZB"], ["D-ZZL"])), [], "one for one keeps m4 at 8");
  // m1 gives its only Republican for a Democrat.
  assert.ok(errs(terms("m1-0000000a", 2, "m1", "m3", ["R-ZZA"], ["D-ZZG"])).some((e) => /m1 would be left without a R/.test(e)));
  // m2 gives its only Democrat for Republicans.
  assert.ok(errs(terms("m2-0000000a", 2, "m2", "m3", ["D-ZZD"], ["R-ZZH"])).some((e) => /m2 would be left without a D/.test(e)));
  assert.deepEqual(errs(terms("m1-0000000a", 2, "m1", "m3", ["R-ZZA"], ["R-ZZH"])), [], "a Republican for the only Republican keeps the party");
  // Without the rules (an old caller) the roster checks are skipped rather than guessed.
  assert.deepEqual(validateOffer(terms("m1-0000000a", 2, "m1", "m3", ["R-ZZA"], ["D-ZZG"]), { rosters: ROSTERS(), faab: FAAB(), trades: TRADES }).errors, []);
});

test("validateOffer: FAAB beyond a balance is only a warning (it is judged at the lock)", () => {
  const t = terms("m4-0000000a", 2, "m4", "m1", ["D-ZZJ"], ["D-ZZC"], 10, 0);
  const r = validateOffer(t, { rosters: ROSTERS(), faab: FAAB(), trades: TRADES, rules: RULES });
  assert.deepEqual(r.errors, []);
  assert.ok(r.warnings.some((w) => /m4 offers \$10 but has \$3/.test(w)));
});

/* ============================================================ FAAB-only sides (the Chair, 2026-12-08) */

test("FAAB-ONLY SIDES — a candidate one way and only dollars back is a trade; a side giving nothing, or dollars for dollars, is not", () => {
  assert.equal(sideProblem({ candidates: [], faab: 12 }, { candidates: ["D-ZZD"], faab: 0 }), null, "Team A gives $12, Team B a candidate");
  assert.equal(sideProblem({ candidates: ["D-ZZC"], faab: 0 }, { candidates: [], faab: 1 }), null, "$1 is enough");
  assert.equal(sideProblem({ candidates: ["D-ZZC"], faab: 3 }, { candidates: ["D-ZZD"], faab: 0 }), null, "candidates both ways, as before");
  assert.equal(sideProblem({ candidates: [], faab: 0 }, { candidates: ["D-ZZD"], faab: 0 }), "empty_side", "a gift for nothing");
  assert.equal(sideProblem({ candidates: ["D-ZZC"], faab: 0 }, { candidates: [], faab: 0 }), "empty_side", "the other side gives nothing");
  assert.equal(sideProblem({ candidates: [], faab: 10 }, { candidates: [], faab: 5 }), "no_candidate", "dollars for dollars");
  assert.equal(sideProblem({ candidates: [], faab: 0 }, { candidates: [], faab: 0 }), "no_candidate");

  const errs = (t, extra = {}) => validateOffer(t, { rosters: ROSTERS(), faab: FAAB(), trades: TRADES, rules: RULES, ...extra }).errors;
  // m1 buys m2's R-ZZE for $12.
  const cash = terms("m1-0000000a", 2, "m1", "m2", [], ["R-ZZE"], 12, 0);
  assert.deepEqual(validateOffer(cash, { rosters: ROSTERS(), faab: FAAB(), trades: TRADES, rules: RULES, lock: weekAt(WEEKS, 2) }), { errors: [], warnings: [] });
  assert.deepEqual(errs(terms("m2-0000000a", 2, "m2", "m1", ["R-ZZE"], [], 0, 12)), [], "the seller may propose it too");
  assert.ok(errs(terms("m1-0000000a", 2, "m1", "m2", [], ["R-ZZE"], 0, 0)).some((e) => /each side gives something/.test(e)), "a side giving nothing");
  assert.ok(errs(terms("m1-0000000a", 2, "m1", "m2", [], [], 10, 5)).some((e) => /at least one candidate/.test(e)), "FAAB for FAAB");
  assert.ok(errs(terms("m1-0000000a", 2, "m1", "m2", [], ["R-ZZE"], 0, 5)).some((e) => /each side gives something/.test(e)), "a candidate AND dollars for nothing");
  assert.ok(errs(terms("m1-0000000a", 2, "m1", "m2", [], ["R-ZZB", "R-ZZC", "R-ZZD", "R-ZZE", "D-ZZD"], 20)).some((e) => /at most 4 per side/.test(e)),
    "the per-side cap still applies to the candidate side");
  // The roster rules still apply to a 1-for-$ trade: m4 holds 8, so it cannot receive a candidate for cash.
  assert.ok(errs(terms("m4-0000000a", 2, "m4", "m1", [], ["D-ZZC"], 2, 0)).some((e) => /m4 would hold 9 candidates; a roster holds at most 8/.test(e)));
  // ...and the seller must keep each party: m1's only Republican cannot go for cash.
  assert.ok(errs(terms("m2-0000000a", 2, "m2", "m1", [], ["R-ZZA"], 12, 0)).some((e) => /m1 would be left without a R/.test(e)));
  // The filing paths (32_file_move, 33_pull_moves) apply the same rule.
  assert.deepEqual(intakeProblems("trade", cash, { trades: TRADES }), []);
  assert.ok(intakeProblems("trade", terms("m1-0000000a", 2, "m1", "m2", [], [], 10, 5), { trades: TRADES }).some((e) => /at least one candidate/.test(e)));
  assert.ok(intakeProblems("trade", terms("m1-0000000a", 2, "m1", "m2", [], ["R-ZZE"]), { trades: TRADES }).some((e) => /each side gives something/.test(e)));
});

test("FAAB-ONLY SIDES AT THE LOCK — the candidate moves and the dollars move; a receiver at 8, or dollars not covered, fail", () => {
  const cash = terms("m1-0000000a", 2, "m1", "m2", [], ["R-ZZE"], 12, 0);
  const r = run([accepted(cash, "2027-01-20T10:00")]);
  assert.deepEqual([r.results[0].status, r.results[0].reason], ["done", null]);
  assert.ok(r.rosters.m1.includes("R-ZZE") && !r.rosters.m2.includes("R-ZZE"), "the candidate moves to the buyer");
  assert.deepEqual([r.faab.m1, r.faab.m2], [88, 52], "the dollars move to the seller");
  assert.deepEqual(r.results[0].terms, { from_gives: { candidates: [], faab: 12 }, to_gives: { candidates: ["R-ZZE"], faab: 0 } });
  assert.match(r.audit[0], /m1 sends \$12 to m2 for R-ZZE/);
  // Insufficient FAAB at the lock: m2 offers $50 for m1's D-ZZC but has $40.
  const offer = terms("m2-0000000b", 2, "m2", "m1", [], ["D-ZZC"], 50, 0);
  assert.ok(validateOffer(offer, { rosters: ROSTERS(), faab: FAAB(), trades: TRADES, rules: RULES }).warnings.some((w) => /m2 offers \$50 but has \$40/.test(w)),
    "only a warning when proposed");
  const short = run([accepted(offer, "2027-01-20T10:00")]);
  assert.deepEqual([short.results[0].status, short.results[0].reason], ["failed", "insufficient_faab"], "m2 has $40, not $50");
  assert.deepEqual([short.faab.m1, short.faab.m2, short.rosters.m1.includes("D-ZZC")], [100, 40, true], "nothing moves");
  // A receiver at roster.max fails at the lock too (validateOffer only judges the rosters as they stood).
  const full = run([accepted(terms("m4-0000000a", 2, "m4", "m1", [], ["D-ZZC"], 2, 0), "2027-01-20T10:00")]);
  assert.deepEqual([full.results[0].status, full.results[0].reason], ["failed", "roster_full"]);
  // A seller left without a party fails party_minimum.
  const party = run([accepted(terms("m2-0000000a", 2, "m2", "m1", [], ["R-ZZA"], 12, 0), "2027-01-20T10:00")]);
  assert.deepEqual([party.results[0].status, party.results[0].reason], ["failed", "party_minimum"]);
});

/* ============================================================ vetoes */

test("VETOES — before the lock, never by the Chair on their own trade, never twice", () => {
  const accepted2 = [{ id: "m1-0000000a", week: 2, from: "m1", to: "m2" }, { id: "m3-0000000b", week: 2, from: "m3", to: "m4" }];
  const ok = [{ trade: "m1-0000000a", week: 2, reason: "collusion", recorded_by: "the-chair", recorded_at: "2027-01-22T22:00" }];
  assert.deepEqual(checkVetoes(ok, { weeks: WEEKS, trades: accepted2, chairTeam: "m4" }), { errors: [], warnings: [] });
  const late = [{ ...ok[0], recorded_at: "2027-01-23T09:00" }];
  assert.ok(checkVetoes(late, { weeks: WEEKS, trades: accepted2 }).errors.some((e) => /after the lock/.test(e)));
  const own = [{ ...ok[0], trade: "m3-0000000b" }];
  assert.ok(checkVetoes(own, { weeks: WEEKS, trades: accepted2, chairTeam: "m4" }).errors.some((e) => /the Chair's own team \(m4\) is in this trade/.test(e)));
  assert.ok(checkVetoes([ok[0], ok[0]], { weeks: WEEKS, trades: accepted2 }).errors.some((e) => /vetoed twice/.test(e)));
  assert.ok(checkVetoes([{ ...ok[0], week: 3 }], { weeks: WEEKS, trades: accepted2 }).errors.some((e) => /the trade is for lock 2/.test(e)));
  assert.ok(checkVetoes([{ ...ok[0], trade: "m9-00000000" }], { weeks: WEEKS, trades: accepted2 }).warnings.some((w) => /no accepted trade/.test(w)));
});

test("A VETOED TRADE does not happen; the record says why", () => {
  const t = terms("m1-0000000a", 2, "m1", "m2", ["D-ZZC"], ["R-ZZD"]);
  const r = run([accepted(t, "2027-01-20T10:00")], { vetoes: [{ trade: "m1-0000000a", week: 2, reason: "collusion between m1 and m2" }] });
  assert.equal(r.results[0].status, "vetoed");
  assert.equal(r.results[0].reason, "collusion between m1 and m2");
  assert.deepEqual(r.rosters, ROSTERS());
  assert.match(r.audit[0], /vetoed by the Chair: collusion/);
  const otherWeek = run([accepted(t, "2027-01-20T10:00")], { vetoes: [{ trade: "m1-0000000a", week: 3, reason: "x" }] });
  assert.equal(otherWeek.results[0].status, "done", "a veto binds only its own lock");
});

/* ============================================================ processing */

test("A TRADE — candidates change rosters (departures out, arrivals appended), FAAB moves", () => {
  const t = terms("m2-0000000a", 2, "m2", "m1", ["R-ZZE"], ["D-ZZC"], 0, 15);
  const r = run([accepted(t, "2027-01-20T10:00")]);
  assert.deepEqual(r.results[0], {
    id: "m2-0000000a", from: "m2", to: "m1",
    terms: { from_gives: { candidates: ["R-ZZE"], faab: 0 }, to_gives: { candidates: ["D-ZZC"], faab: 15 } },
    accepted_at: "2027-01-20T10:00", status: "done", reason: null,
  });
  assert.deepEqual(r.rosters.m2, ["D-ZZD", "R-ZZC", "R-ZZD", "D-ZZC"]);
  assert.deepEqual(r.rosters.m1, ["D-ZZA", "R-ZZA", "D-ZZB", "R-ZZE"]);
  assert.deepEqual([r.faab.m1, r.faab.m2], [85, 55], "FAAB in a trade moves from the giver to the receiver");
  assert.equal(r.audit[0], "trade m2-0000000a: m2 sends R-ZZE to m1 for D-ZZC + $15");
  assert.throws(() => run([], { rules: undefined }), /needs the roster rules/);
  assert.throws(() => run([], { rosters: { m1: [{ candidate: "D-ZZA" }] } }), /roster entries are candidate ids/);
});

test("AN UNEVEN TRADE IS LEGAL — two for one, as long as both rosters stay within 8 and keep each party", () => {
  const t = terms("m1-0000000a", 2, "m1", "m3", ["D-ZZB", "D-ZZC"], ["R-ZZH"]);
  const r = run([accepted(t, "2027-01-20T10:00")]);
  assert.equal(r.results[0].status, "done", JSON.stringify(r.results[0]));
  assert.deepEqual(r.rosters.m1, ["D-ZZA", "R-ZZA", "R-ZZH"]);
  assert.deepEqual(r.rosters.m3, ["D-ZZF", "R-ZZF", "D-ZZG", "R-ZZG", "D-ZZB", "D-ZZC"]);
  for (const team of ["m1", "m3"]) assert.equal(rosterLegal(r.rosters[team], RULES).ok, true, team);
});

test("A TRADE LEAVING A TEAM WITH 9 fails 'roster_full'; ONE LEAVING A TEAM WITH NO REPUBLICAN fails 'party_minimum'", () => {
  const nine = terms("m1-0000000a", 2, "m1", "m4", ["D-ZZB", "D-ZZC"], ["D-ZZL"]);
  const r9 = run([accepted(nine, "2027-01-20T10:00")]);
  assert.deepEqual([r9.results[0].status, r9.results[0].reason], ["failed", "roster_full"]);
  assert.deepEqual(r9.rosters, ROSTERS());
  const noR = terms("m1-0000000a", 2, "m1", "m3", ["R-ZZA"], ["D-ZZG"]);
  assert.deepEqual([run([accepted(noR, "2027-01-20T10:00")]).results[0].reason], ["party_minimum"]);
  const noD = terms("m2-0000000a", 2, "m2", "m3", ["D-ZZD"], ["R-ZZH"]);
  assert.equal(run([accepted(noD, "2027-01-20T10:00")]).results[0].reason, "party_minimum");
  assert.equal(tradeRosterProblem({ terms: nine, rosters: ROSTERS(), rules: RULES }), "roster_full");
  assert.equal(tradeRosterProblem({ terms: noR, rosters: ROSTERS(), rules: RULES }), "party_minimum");
  assert.deepEqual(tradeRosters({ terms: noR, rosters: ROSTERS() }).m1, ["D-ZZA", "D-ZZB", "D-ZZC", "D-ZZG"]);
  assert.deepEqual(TRADE_FAIL_REASONS, ["after_deadline", "asset_gone", "insufficient_faab", "roster_full", "party_minimum"]);
});

test("AFTER THE DEADLINE — a lock past the trade deadline fails every trade", () => {
  const t = terms("m1-0000000a", 4, "m1", "m2", ["D-ZZC"], ["R-ZZD"]);
  const r = run([accepted(t, "2027-02-03T10:00")], { k: 4, tradesOpen: weekAt(WEEKS, 4).trades_open });
  assert.deepEqual([r.results[0].status, r.results[0].reason], ["failed", "after_deadline"]);
  assert.deepEqual(r.rosters, ROSTERS());
});

test("ORDER OF ACCEPTANCE — the earlier acceptance goes first; the later one finds its asset gone", () => {
  const a = terms("m1-0000000a", 2, "m1", "m2", ["D-ZZC"], ["R-ZZD"]);
  const b = terms("m1-0000000b", 2, "m1", "m4", ["D-ZZC"], ["D-ZZH"]);
  const r = run([accepted(b, "2027-01-21T09:00"), accepted(a, "2027-01-20T09:00")]);
  assert.deepEqual(r.results.map((x) => [x.id, x.status, x.reason]), [["m1-0000000a", "done", null], ["m1-0000000b", "failed", "asset_gone"]]);
  const s = orderTrades([accepted(b, "2027-01-20T09:00", 1800000000500), accepted(a, "2027-01-20T09:00", 1800000000900)], { timeZone: TZ });
  assert.deepEqual(s.map((x) => x.terms.id), ["m1-0000000b", "m1-0000000a"]);
  const tie = orderTrades([accepted(b, "2027-01-20T09:00"), accepted(a, "2027-01-20T09:00")], { timeZone: TZ });
  assert.deepEqual(tie.map((x) => x.terms.id), ["m1-0000000a", "m1-0000000b"]);
});

test("INSUFFICIENT FAAB — judged at processing, after earlier trades moved dollars", () => {
  const pay = terms("m4-0000000a", 2, "m4", "m1", ["D-ZZJ"], ["D-ZZC"], 10, 0); // m4 has $3
  assert.equal(run([accepted(pay, "2027-01-20T10:00")]).results[0].reason, "insufficient_faab");
  const fund = terms("m2-0000000a", 2, "m2", "m4", ["R-ZZE"], ["R-ZZK"], 20, 0); // m2 sends m4 $20 first
  const r = run([accepted(fund, "2027-01-19T10:00"), accepted(pay, "2027-01-20T10:00")]);
  assert.deepEqual(r.results.map((x) => x.status), ["done", "done"]);
  assert.deepEqual([r.faab.m2, r.faab.m4, r.faab.m1], [20, 13, 110]);
});

test("malformed terms are refused outright, never applied to a roster", () => {
  assert.throws(() => run([accepted(terms("m1-0000000a", 2, "m1", "m1", ["D-ZZC"], ["D-ZZA"]), "2027-01-20T10:00")]), /cannot trade with itself/);
  assert.throws(() => run([accepted(terms("m1-0000000a", 2, "m1", "m2", [], ["D-ZZD"], 0), "2027-01-20T10:00")]), /a side that gives no candidate gives at least/);
  assert.throws(() => run([accepted(terms("m1-0000000a", 2, "m1", "m2", [], [], 5, 3), "2027-01-20T10:00")]), /at least one candidate/);
  assert.throws(() => run([accepted(terms("m1-0000000a", 2, "m1", "m2", ["D-ZZC", "D-ZZC"], ["D-ZZD"]), "2027-01-20T10:00")]), /lists a candidate twice/);
  assert.throws(() => run([accepted(terms("m1-0000000a", 2, "m1", "m2", ["D-ZZC"], ["D-ZZD"], 1.5), "2027-01-20T10:00")]), /faab must be a whole number/);
});

test("EXCLUSIVE OWNERSHIP — after any mix of trades no candidate is on two rosters and every roster is legal", () => {
  const r = run([
    accepted(terms("m1-0000000a", 2, "m1", "m2", ["D-ZZC"], ["R-ZZD"]), "2027-01-20T09:00"),
    accepted(terms("m2-0000000b", 2, "m2", "m3", ["D-ZZC", "R-ZZE"], ["R-ZZG", "R-ZZH"], 5, 0), "2027-01-20T10:00"),
    accepted(terms("m4-0000000c", 2, "m4", "m3", ["D-ZZJ"], ["D-ZZC", "D-ZZG"]), "2027-01-20T11:00"),
    accepted(terms("m3-0000000d", 2, "m3", "m1", ["D-ZZC"], ["D-ZZA", "D-ZZB"]), "2027-01-20T12:00"),
  ]);
  assert.deepEqual(r.results.map((x) => x.status), ["done", "done", "failed", "done"]);
  assert.equal(r.results[2].reason, "roster_full", "m4 is full: one out, two in");
  const all = Object.values(r.rosters).flat();
  assert.equal(new Set(all).size, all.length);
  assert.deepEqual(all.slice().sort(), ROSTERED.slice().sort(), "trades move candidates; they never create or lose one");
  for (const t of Object.keys(r.rosters))
    assert.deepEqual(checkRosterInvariants({ week: 3, teams: [{ team: t, faab: r.faab[t], candidates: r.rosters[t].map((candidate) => ({ candidate })) }] }, { rules: RULES }), [], t);
  assert.equal(Object.values(r.faab).reduce((a, b) => a + b, 0), Object.values(FAAB()).reduce((a, b) => a + b, 0), "FAAB in trades is conserved");
});

test("trades for another lock are ignored by this lock's run", () => {
  const t = terms("m1-0000000a", 3, "m1", "m2", ["D-ZZC"], ["D-ZZD"]);
  assert.deepEqual(run([accepted(t, "2027-01-20T10:00")]).results, []);
});

/* ============================================================ the weekly run */

const TEAMS = ["m1", "m2", "m3", "m4"];
// The auction's sales (sale numbers only order each team's list here) and unspent dollars.
const SALES = Object.entries(ROSTERS()).flatMap(([team, list]) => list.map((candidate) => ({ team, candidate, price: 1 })))
  .map((s, i) => ({ n: i + 1, ...s }));
const DRAFT = (cash = FAAB()) => ({ sales: SALES, cash });
const startRosters = (k = 2, faab = FAAB()) => ({ ...draftRosters({ teams: TEAMS, sales: SALES, cash: faab }), week: k });
const FREE = ["D-ZZFA1", "D-ZZFA2", "R-ZZFA1"];
const ELIGIBLE = [...FREE, ...ROSTERED];
const MIN = Object.fromEntries(ELIGIBLE.map((c) => [c, 1]));
const STANDINGS = ["m1", "m2", "m3", "m4"];
const claims = (team, ...cs) => ({ week: 2, team, claims: cs.map(([add, drop, bid, priority]) => ({ add, drop, bid, priority })) });

const week = (over = {}) => processWeek({
  lock: weekAt(WEEKS, 2), rosters: startRosters(), claims: [], trades: [], vetoes: [], eligible: ELIGIBLE, minBids: MIN,
  standings: STANDINGS, scoring: SCORING, rules: RULES, timeZone: TZ, prices_sha256: "a".repeat(64), inputs_sha256: "b".repeat(64), ...over,
});

test("lockInputs reads a normalised lock's eligible ids and sealed minimum bids", () => {
  const lock = { candidates: [
    { candidate: "D-ZZA", eligible: true, min_bid: 12 },
    { candidate: "R-ZZB", eligible: false, min_bid: 3 },
    { candidate: "R-ZZC", eligible: false, min_bid: null },
  ] };
  assert.deepEqual(lockInputs(lock), { eligible: ["D-ZZA"], minBids: { "D-ZZA": 12, "R-ZZB": 3 } });
});

test("TRADES BEFORE WAIVERS — a claim dropping a candidate traded away this lock fails 'drop_gone'", () => {
  const t = terms("m1-0000000a", 2, "m1", "m2", ["D-ZZC"], ["R-ZZD"]);
  const r = week({ trades: [accepted(t, "2027-01-20T10:00")], claims: [claims("m1", ["D-ZZFA1", "D-ZZC", 5, 1])] });
  assert.deepEqual(r.errors, []);
  assert.equal(r.record.trades[0].status, "done");
  assert.deepEqual([r.record.waivers[0].status, r.record.waivers[0].reason], ["failed", "drop_gone"]);
});

test("TRADES BEFORE WAIVERS — a candidate traded this lock cannot be claimed: 'taken'", () => {
  const t = terms("m1-0000000a", 2, "m1", "m2", ["D-ZZC"], ["R-ZZD"]);
  const r = week({ trades: [accepted(t, "2027-01-20T10:00")], claims: [claims("m3", ["D-ZZC", "R-ZZG", 50, 1])] });
  assert.equal(r.record.waivers[0].reason, "taken");
});

test("TRADES BEFORE WAIVERS — FAAB received in a trade can be bid in the same lock's waivers", () => {
  const t = terms("m2-0000000a", 2, "m2", "m4", ["R-ZZE"], ["R-ZZK"], 20, 0); // m2 sends m4 $20; m4 had $3
  const bid = claims("m4", ["D-ZZFA1", "D-ZZJ", 15, 1]);
  const without = week({ claims: [bid] });
  assert.equal(without.record.waivers[0].reason, "insufficient_faab");
  const r = week({ trades: [accepted(t, "2027-01-20T10:00")], claims: [bid] });
  assert.equal(r.record.waivers[0].status, "won");
  assert.equal(r.record.faab_after.m4, 8);
  assert.equal(r.record.faab_after.m2, 20);
});

test("TRADES BEFORE WAIVERS — a 2-for-1 trade frees a place: a full roster's claim with NO DROP wins at the same lock (My Team only warns)", () => {
  const t = terms("m4-0000000a", 2, "m4", "m3", ["D-ZZI", "D-ZZJ"], ["R-ZZF"]); // m4 (8) sends two, gets one: 7
  const bid = claims("m4", ["D-ZZFA1", null, 1, 1]);
  const without = week({ claims: [bid] });
  assert.deepEqual([without.record.waivers[0].status, without.record.waivers[0].reason], ["failed", "roster_full"]);
  const r = week({ trades: [accepted(t, "2027-01-20T10:00")], claims: [bid] });
  assert.deepEqual(r.errors, []);
  assert.equal(r.record.trades[0].status, "done");
  assert.equal(r.record.waivers[0].status, "won");
  assert.equal(r.next.teams.find((x) => x.team === "m4").candidates.length, 8);
});

test("THE PROCESSING LOCK'S MINIMUM BID DECIDES: a bid below last lock's minimum wins if the price has fallen by this lock", () => {
  const bid = claims("m1", ["D-ZZFA1", null, 3, 1]);
  assert.deepEqual([week({ claims: [bid], minBids: { ...MIN, "D-ZZFA1": 4 } }).record.waivers[0].reason], ["below_minimum"], "still $4 at this lock: fails");
  assert.equal(week({ claims: [bid], minBids: { ...MIN, "D-ZZFA1": 3 } }).record.waivers[0].status, "won", "fallen to $3 by this lock: wins");
});

test("THE RECORD — sealed shape, standings and seed, minimum bids, audit lines, and the next week's rosters", () => {
  const t = terms("m2-0000000a", 2, "m2", "m4", ["R-ZZE"], ["R-ZZK"], 20, 0);
  const r = week({
    trades: [accepted(t, "2027-01-20T10:00")],
    claims: [claims("m4", ["D-ZZFA1", "D-ZZJ", 15, 1]), claims("m1", ["D-ZZFA1", "D-ZZC", 15, 1], ["R-ZZFA1", null, 1, 2])],
  });
  assert.deepEqual(r.errors, []);
  const v = validate(transactionsSchema, r.record);
  assert.ok(v.ok, JSON.stringify(v.errors));
  assert.deepEqual(checkTransactions(r.record).errors, []);
  assert.deepEqual(r.record.meta, {
    k: 2, prices_sha256: "a".repeat(64), claim_deadline: "2027-01-22T21:00", standings: STANDINGS,
    tiebreak_seed: "zz-waivers", inputs_sha256: "b".repeat(64),
  });
  assert.equal("swaps" in r.record, false, "no slot swaps");
  // Equal $15 bids for D-ZZFA1: m4 is lower in the standings than m1.
  assert.deepEqual(r.record.waivers.map((w) => [w.id, w.status, w.reason, w.min_bid]), [
    ["w02:waiver:m4:1", "won", null, 1], ["w02:waiver:m1:1", "failed", "taken", 1], ["w02:waiver:m1:2", "won", null, 1],
  ]);
  assert.equal(r.record.audit.length, 4);
  assert.equal(r.record.audit[0], "trade m2-0000000a: m2 sends R-ZZE + $20 to m4 for R-ZZK");
  assert.equal(r.next.week, 3);
  assert.ok(validate(rostersSchema, r.next).ok);
  assert.deepEqual(checkRosterInvariants(r.next, { rules: RULES, teams: TEAMS }), []);
  const m4 = r.next.teams.find((x) => x.team === "m4");
  assert.deepEqual(m4.candidates.filter((c) => c.since_week === 3).map((c) => [c.candidate, c.via]), [["R-ZZE", "trade"], ["D-ZZFA1", "waiver"]]);
  assert.equal(r.next.teams.find((x) => x.team === "m1").candidates.length, 5, "a claim with no drop grows the roster");
  assert.deepEqual(faabMap(r.next), r.record.faab_after);
  // A won claim below its minimum bid would be caught by the record checks.
  const bad = structuredClone(r.record);
  bad.waivers[0].min_bid = 20;
  assert.ok(checkTransactions(bad).errors.some((e) => /won with a bid below the add's minimum bid/.test(e)));
});

test("THE RECORD — a cold replay from the draft and the sealed records reproduces the rosters and FAAB", () => {
  const START = { m1: 100, m2: 100, m3: 100, m4: 100 };
  const t1 = terms("m2-0000000a", 1, "m2", "m4", ["R-ZZE"], ["R-ZZK"], 20, 0);
  const lock1 = week({
    lock: weekAt(WEEKS, 1), rosters: startRosters(1, START),
    trades: [accepted(t1, "2027-01-13T10:00")],
    claims: [{ ...claims("m4", ["D-ZZFA1", "D-ZZJ", 15, 1]), week: 1 }],
  });
  assert.deepEqual(lock1.errors, []);
  const t2 = terms("m1-0000000b", 2, "m1", "m3", ["D-ZZC", "D-ZZB"], ["R-ZZH"], 0, 7);
  const lock2 = week({
    rosters: lock1.next, trades: [accepted(t2, "2027-01-20T10:00")],
    claims: [claims("m2", ["D-ZZFA2", "R-ZZD", 30, 1])],
  });
  assert.deepEqual(lock2.errors, []);
  const replayed = replayRosters({ teams: TEAMS, draft: DRAFT(START), transactions: [lock2.record, lock1.record], rules: RULES });
  assert.deepEqual(replayed.errors, []);
  assert.equal(replayed.weeks.length, 3);
  assert.deepEqual(replayed.weeks[1], lock1.next);
  assert.deepEqual(replayed.weeks[2], lock2.next);
  assert.deepEqual(faabMap(replayed.weeks[2]), { m1: 107, m2: 50, m3: 93, m4: 105 });
  const tampered = { ...lock2.record, faab_after: { ...lock2.record.faab_after, m2: 80 } };
  const bad = replayRosters({ teams: TEAMS, draft: DRAFT(START), transactions: [lock1.record, tampered], rules: RULES });
  assert.ok(bad.errors.some((e) => /faab_after for m2 is \$80, but replaying the record gives \$50/.test(e)), bad.errors.join("\n"));
});

test("THE RECORD — lock 0 runs nothing; mismatched inputs are refused before anything runs", () => {
  assert.throws(() => week({ lock: weekAt(WEEKS, 0) }), /lock 0 runs no transactions/);
  const wrongWeek = week({ rosters: startRosters(3) });
  assert.ok(wrongWeek.errors.some((e) => /rosters given are for week 3/.test(e)));
  assert.equal(wrongWeek.record, null);
  assert.ok(week({ claims: [{ ...claims("m1"), week: 3 }] }).errors.some((e) => /m1's claim list is for lock 3/.test(e)));
  assert.ok(week({ claims: [claims("m9")] }).errors.some((e) => /claims from m9/.test(e)));
  assert.ok(week({ standings: ["m1", "m2", "m3"] }).errors.some((e) => /the standings omit m4/.test(e)));
  assert.ok(week({ minBids: undefined }).errors.some((e) => /processWeek needs minBids/.test(e)));
  assert.ok(week({ rules: undefined }).errors.some((e) => /processWeek needs the roster rules/.test(e)));
});

test("THE RECORD — teams level in the standings are sealed as a group", () => {
  const r = week({ standings: ["m1", "m2", ["m3", "m4"]] });
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.record.meta.standings, ["m1", "m2", ["m3", "m4"]]);
  assert.ok(validate(transactionsSchema, r.record).ok);
});

test("inputsText is canonical: order-independent, and changes when any input changes", () => {
  const a = terms("m1-0000000a", 2, "m1", "m2", ["D-ZZC"], ["D-ZZD"]);
  const b = terms("m3-0000000b", 2, "m3", "m4", ["D-ZZF"], ["D-ZZH"]);
  const c1 = claims("m1", ["D-ZZFA1", "D-ZZC", 5, 1]);
  const c2 = claims("m4", ["D-ZZFA2", "D-ZZJ", 1, 1]);
  const x = inputsText({ k: 2, claims: [c1, c2], trades: [accepted(a, "2027-01-20T10:00"), accepted(b, "2027-01-21T10:00")] });
  const y = inputsText({ k: 2, claims: [c2, c1], trades: [accepted(b, "2027-01-21T10:00"), accepted(a, "2027-01-20T10:00")] });
  assert.equal(x, y);
  const z = inputsText({ k: 2, claims: [c1, claims("m4", ["D-ZZFA2", "D-ZZJ", 2, 1])], trades: [accepted(a, "2027-01-20T10:00"), accepted(b, "2027-01-21T10:00")] });
  assert.notEqual(x, z);
  const v = inputsText({ k: 2, claims: [c1, c2], trades: [accepted(a, "2027-01-20T10:00"), accepted(b, "2027-01-21T10:00")],
    vetoes: [{ trade: "m1-0000000a", week: 2, reason: "collusion", recorded_at: "2027-01-22T20:00" }] });
  assert.notEqual(x, v);
});

/* ============================================================ input file schemas */

test("the claim, trade and veto file schemas accept the documented shapes and reject strays", () => {
  const claimFile = { week: 2, team: "m4", claims: [{ add: "D-ZZFA1", drop: "D-ZZJ", bid: 14, priority: 1 }, { add: "R-ZZFA1", drop: null, bid: 1, priority: 2 }],
    submitted_at: "2027-01-21T18:03", server_at: 1800000000000, source: "firebase" };
  assert.ok(validate(claimsFileSchema, claimFile).ok);
  assert.equal(validate(claimsFileSchema, { ...claimFile, swaps: [{ a: "D-ZZI", b: "D-ZZH" }] }).ok, false, "no slot swaps");
  assert.equal(validate(claimsFileSchema, { ...claimFile, source: "email" }).ok, false);
  assert.equal(validate(claimsFileSchema, { ...claimFile, claims: [{ add: "D-ZZFA1", drop: "D-ZZJ", bid: 1.5, priority: 1 }] }).ok, false);
  const tradeFile = { ...terms("m2-7f3a9c01", 2, "m2", "m4", ["D-ZZE", "R-ZZE"], ["D-ZZI"], 0, 5),
    proposed_at: "2027-01-19T12:00", accepted_at: "2027-01-20T10:00", server_at: null, source: "chair" };
  assert.ok(validate(tradeFileSchema, tradeFile).ok, "uneven counts are a valid shape");
  assert.ok(parseTerms(termsOf(tradeFile)).ok);
  assert.ok(validate(tradeFileSchema, { ...tradeFile, to_gives: { candidates: [], faab: 5 } }).ok, "a side may give FAAB only (what the trade must move is checked on intake)");
  assert.ok(validate(vetoesSchema, { version: 1, vetoes: [{ trade: "m2-7f3a9c01", week: 2, reason: "collusion", recorded_by: "the-chair", recorded_at: "2027-01-22T20:00" }] }).ok);
  assert.ok(validate(vetoesSchema, { version: 1, vetoes: null }).ok);
});
