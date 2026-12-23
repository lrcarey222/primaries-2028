/* lib/auction_draft.js — the pre-season nomination auction (docs/design.md
   section 5): the minimum bid (with its $1 floor and price-grid rounding), the
   snake nomination order with skips and passes, the maximum bid and its
   reserve for a missing party, sale legality, the end of the draft, the
   replay of a recorded draft into rosters and leftover cash (the season's
   FAAB), and the canonical league/draft.yml. Fictional ZZ ids only. */
import { test } from "node:test";
import assert from "node:assert/strict";
import yaml from "js-yaml";
import {
  DRAFT_FORMAT, DRAFT_VERSION, POOL_REF, partyOf, bidRules, minBid, nominationOrder, nominationSeat, auctionPool,
  partyNeed, lacking, maxBid, canAfford, skipReason, autoNomination, replayDraft, draftBoard, emptyDraft, renderDraftLog, draftRulesOf,
  fractionText, minBidWords,
} from "../../lib/auction_draft.js";
import { draftRosters, rosterRules } from "../../lib/rosters.js";
import { NA } from "../../lib/na.js";
import { validate } from "../../lib/schema.js";
import * as draftSchema from "../../config/schema/draft.schema.js";
import { loadConfigs } from "../../scripts/lib/io.js";

const cfg = loadConfigs();
/* The draft MECHANICS below (orders, set-asides, replays) are tested at a
   fraction of 1 (a minimum bid of the whole price in dollars), so their
   dollar figures read straight off the prices; the minimum bid at the
   configured fraction (0.75, the Chair's decision of 2026-12-08) is tested on
   its own (BID75). The mechanics do not depend on the fraction. */
const BID = { budget: 100, floor: 1, fraction: 1, precision: 0.001 };
const BID75 = { ...BID, fraction: 0.75 };
const RULES = { max: 8, min_per_party: 1, parties: ["D", "R"] };

/* The draft-pool lock: prices (and so minimum bids) per candidate. */
const PRICES = {
  "D-ZZA": 0.300, "D-ZZB": 0.200, "D-ZZC": 0.050, "D-ZZD": 0.004, "D-ZZE": 0.002,
  "R-ZZA": 0.400, "R-ZZB": 0.100, "R-ZZC": 0.020, "R-ZZD": 0.003, "R-ZZE": 0.001,
};
const lockDoc = (prices = PRICES, extra = {}) => ({
  meta: { tag: "draft" },
  candidates: {
    ...Object.fromEntries(Object.entries(prices).map(([id, p]) => [id, { party: partyOf(id), label: `Zz ${id}`, p, eligible: true, min_bid: minBid(p, BID) }])),
    ...extra,
  },
});
const POOL = auctionPool(lockDoc(), BID);
const TEAMS = ["m1", "m2", "m3"];

const sale = (n, nominator, candidate, team, price, more = {}) => ({ n, nominator, candidate, team, price, ...more });
const pass = (n, nominator, more = {}) => ({ n, nominator, pass: true, ...more });
const replay = (nominations, over = {}) => replayDraft({
  draft: { ...emptyDraft(), order: TEAMS, nominations }, pool: POOL, teams: TEAMS, rules: RULES, budget: BID.budget, ...over,
});
const has = (list, re) => list.some((e) => re.test(e));

/* ============================================================ the minimum bid */

test("MINIMUM BID = 75% OF THE PRICE (the Chair's decision of 2026-12-08): max($1, ceil(0.75 x P x $100)), in whole grid ticks", () => {
  assert.equal(minBid(0.200, BID75), 15, "a 20% candidate: exactly $15, never $16 from float dust");
  assert.equal(minBid(0.216, BID75), 17, "0.216 x 0.75 x $100 = $16.20, rounded up to $17");
  assert.equal(minBid(0.004, BID75), 1, "$0.30: the $1 floor");
  assert.equal(minBid(0.013, BID75), 1, "$0.975 rounds up to $1");
  assert.equal(minBid(0.014, BID75), 2, "$1.05 rounds up to $2");
  assert.equal(minBid(0.120, BID75), 9, "$9.00 exactly");
  assert.equal(minBid(0.123, BID75), 10, "$9.225 rounds up to $10");
  assert.equal(minBid(1, BID75), 75);
  assert.equal(minBid(0, BID75), 1, "nobody is free");
  assert.equal(minBid(0.2004, BID75), 15, "put on the 0.001 grid first (0.200)");
  // Exhaustive on the grid, against integer arithmetic: 0.75 x $100 = $75 per unit of price.
  for (let i = 0; i <= 1000; i++) assert.equal(minBid(i / 1000, BID75), Math.max(1, Math.ceil((i * 75) / 1000)), `p = ${i / 1000}`);
  // Fractions whose product with the budget is dusty in binary still land on whole dollars.
  assert.equal(minBid(0.100, { ...BID, fraction: 0.07 }), 1, "0.07 x 100 is 7.000000000000001: 0.1 x $7 = $0.70 -> $1");
  assert.equal(minBid(0.500, { ...BID, fraction: 0.07 }), 4, "0.5 x $7 = $3.50 -> $4");
  assert.equal(minBid(0.300, { ...BID, fraction: 0.7 }), 21, "0.3 x $70 = $21.00 exactly, not $22");
  assert.throws(() => minBid(0.2, { ...BID, fraction: 0 }), /min_bid_fraction/, "a fraction of 0 is refused");
  assert.equal(fractionText(0.75), "75%");
  assert.equal(minBidWords(BID75), "75% of its price × $100, rounded up to a whole dollar, and never below $1");
  assert.deepEqual(bidRules(cfg.scoring), { budget: 100, floor: 1, fraction: 0.75, precision: 0.001 },
    "config/scoring.yml draft (min_bid_fraction 0.75) and market.price_precision");
  assert.equal(minBid(0.2, bidRules(cfg.scoring)), 15, "the configured rules: a 20% candidate opens at $15");
});

test("MINIMUM BID at fraction 1 = max($1, ceil(P x budget)) on the price grid: the $1 floor, whole-dollar rounding up, no float dust", () => {
  assert.equal(minBid(0.123, BID), 13, "0.123 x $100 = $12.30 rounds up to $13");
  assert.equal(minBid(0.120, BID), 12, "0.12 x 100 is 12.000000000000002 in floating point: still $12");
  assert.equal(minBid(0.290, BID), 29, "0.29 x 100 is 28.999999999999996: $29");
  assert.equal(minBid(0.570, BID), 57);
  assert.equal(minBid(0.0105, BID), 2, "put on the 0.001 grid first (0.011), then $1.10 rounds up to $2");
  assert.equal(minBid(0.002, BID), 1, "$0.20 is below the floor: $1");
  assert.equal(minBid(0.001, BID), 1);
  assert.equal(minBid(0, BID), 1, "nobody is free");
  assert.equal(minBid(1, BID), 100);
  assert.equal(minBid(0.123, { ...BID, budget: 200 }), 25, "$24.60 at a $200 budget");
  assert.equal(minBid(0.001, { ...BID, floor: 3 }), 3, "the floor is config (draft.min_bid_floor)");
  for (const missing of [NA, null, undefined, Number.NaN]) assert.equal(minBid(missing, BID), null, "no price, no minimum bid");
  // The strategy study's formula, on every grid price.
  const sim = (p, B) => Math.max(1, Math.ceil((Math.round(p * 1000) * B) / 1000 - 1e-9));
  for (let i = 0; i <= 1000; i++) {
    const p = i / 1000;
    for (const B of [100, 200]) assert.equal(minBid(p, { ...BID, budget: B }), sim(p, B), `p = ${p}, B = ${B}`);
  }
});

test("THE DRAFT POOL — the lock's eligible candidates (no price floor), each with its sealed minimum bid; no price, no place", () => {
  const pool = auctionPool(lockDoc(PRICES, {
    "D-ZZX": { party: "D", p: 0.15, eligible: false, min_bid: 15 },          // failed a quality check
    "R-ZZY": { party: "R", p: { __na: true }, eligible: true, min_bid: { __na: true } }, // no price
    "R-ZZZ": { party: "R", p: 0.0004, eligible: true },                     // no sealed min_bid: computed
  }), BID);
  assert.deepEqual(pool.map((c) => c.id), [...Object.keys(PRICES).sort(), "R-ZZZ"].sort());
  assert.deepEqual(pool.find((c) => c.id === "D-ZZA"), { id: "D-ZZA", party: "D", p: 0.3, label: "Zz D-ZZA", min_bid: 30 });
  assert.equal(pool.find((c) => c.id === "R-ZZZ").min_bid, 1);
  assert.equal(pool.find((c) => c.id === "D-ZZE").min_bid, 1, "a long shot at $1: in the pool");
});

/* ============================================================ order */

test("THE NOMINATION ORDER — the Chair's list, or the sorted teams shuffled by the seed; it SNAKES: 1..M, M..1, 1..M", () => {
  assert.deepEqual(nominationOrder({ teams: ["m2", "m1", "m3"], order: ["m3", "m1", "m2"] }), ["m3", "m1", "m2"]);
  assert.throws(() => nominationOrder({ teams: TEAMS, order: ["m1", "m2"] }), /must list every registered team exactly once/);
  assert.throws(() => nominationOrder({ teams: TEAMS, order: ["m1", "m1", "m2"] }), /exactly once/);
  assert.throws(() => nominationOrder({ teams: TEAMS }), /needs either an explicit order or a seed/);
  const seeded = nominationOrder({ teams: ["m3", "m2", "m1"], seed: "zz-pool-sha" });
  assert.deepEqual(seeded, nominationOrder({ teams: TEAMS, seed: "zz-pool-sha" }), "the register's order does not matter");
  assert.deepEqual([...seeded].sort(), TEAMS);
  assert.deepEqual(Array.from({ length: 9 }, (_, i) => nominationSeat(i, 3)), [0, 1, 2, 2, 1, 0, 0, 1, 2]);
  assert.throws(() => nominationSeat(-1, 3), /whole number/);
});

test("SNAKE NOMINATION WITH SKIPS AND PASSES — the next nominator follows the snake, skipping full or broke teams; a pass is a turn", () => {
  const two = { ...RULES, max: 2 }; // tiny rosters make full teams quickly
  let r = replay([], { rules: two });
  assert.deepEqual([r.next.n, r.next.nominator, r.next.skipped], [1, "m1", []]);
  r = replay([sale(1, "m1", "D-ZZA", "m1", 30)], { rules: two });
  assert.equal(r.next.nominator, "m2");
  r = replay([sale(1, "m1", "D-ZZA", "m1", 30), sale(2, "m2", "R-ZZA", "m2", 40), sale(3, "m3", "D-ZZB", "m3", 20)], { rules: two });
  assert.equal(r.next.nominator, "m3", "the end seat nominates twice in a row (the snake turns)");
  const seq = [
    sale(1, "m1", "D-ZZA", "m1", 30), sale(2, "m2", "R-ZZA", "m2", 40), sale(3, "m3", "D-ZZB", "m3", 20),
    sale(4, "m3", "R-ZZB", "m1", 10), // m1 is now full (2 of 2)
    sale(5, "m2", "D-ZZC", "m2", 5),  // m2 full
  ];
  r = replay(seq, { rules: two });
  assert.deepEqual(r.errors, []);
  assert.deepEqual([r.next.n, r.next.nominator, r.next.skipped], [6, "m3", ["m1", "m1", "m2"]],
    "the next turns are m1's twice (seat 0 at the turn of the snake), then m2's: all full, so skipped");
  r = replay([...seq, sale(6, "m3", "R-ZZC", "m3", 2)], { rules: two });
  assert.equal(r.ended, true, "every team is full: all skipped");
  assert.equal(r.next, null);
  // A pass is recorded and counts as that team's turn.
  r = replay([sale(1, "m1", "D-ZZA", "m1", 30), sale(2, "m2", "R-ZZA", "m1", 40), sale(3, "m3", "D-ZZB", "m2", 20), sale(4, "m3", "R-ZZB", "m2", 10),
    sale(5, "m2", "D-ZZC", "m3", 5), sale(6, "m1", "R-ZZC", "m3", 2), pass(7, "m1")]);
  assert.deepEqual(r.errors, []);
  assert.equal(r.next.nominator, "m2");
  assert.equal(r.log.at(-1).pass, true);
});

test("A TEAM THAT CANNOT AFFORD ANY MINIMUM BID IS SKIPPED", () => {
  // m1 spends all but the $5 it must keep for a Democrat (three teams lack one:
  // the third-cheapest Democrat is D-ZZC at $5), then spends that $5 on D-ZZC.
  const nominations = [
    sale(1, "m1", "R-ZZA", "m1", 95), sale(2, "m2", "D-ZZA", "m2", 30), sale(3, "m3", "D-ZZB", "m3", 20),
    sale(4, "m3", "R-ZZB", "m3", 10), sale(5, "m2", "R-ZZC", "m2", 2), sale(6, "m1", "D-ZZC", "m1", 5),
  ];
  const r = replay(nominations);
  assert.deepEqual(r.errors, []);
  assert.equal(r.cash.m1, 0);
  assert.equal(skipReason({ roster: r.rosters.m1, cash: 0, available: r.available, rosters: Object.values(r.rosters), rules: RULES }), "cannot_afford");
  assert.deepEqual([r.next.nominator, r.next.skipped], ["m2", ["m1"]], "m1's turn (7) is skipped");
});

test("THE DRAFT ENDS only when EVERY team has passed or been skipped since the last sale (the snake gives the end seat two turns in a row)", () => {
  const base = [
    sale(1, "m1", "D-ZZA", "m1", 30), sale(2, "m2", "R-ZZA", "m1", 40), sale(3, "m3", "D-ZZB", "m2", 20),
    sale(4, "m3", "R-ZZB", "m2", 10), sale(5, "m2", "D-ZZC", "m3", 5), sale(6, "m1", "R-ZZC", "m3", 2),
  ];
  // Turns 7.. run m1, m2, m3, m3, m2, m1. A sale at turn 8 (m2), then m3, m3, m2 pass: m1 has not had a turn since.
  let r = replay([...base, pass(7, "m1"), sale(8, "m2", "D-ZZD", "m2", 1), pass(9, "m3"), pass(10, "m3"), pass(11, "m2")]);
  assert.deepEqual(r.errors, []);
  assert.equal(r.ended, false, "three turns without a sale, but m1 has not passed since the last sale");
  assert.equal(r.next.nominator, "m1");
  r = replay([...base, pass(7, "m1"), sale(8, "m2", "D-ZZD", "m2", 1), pass(9, "m3"), pass(10, "m3"), pass(11, "m2"), pass(12, "m1")]);
  assert.equal(r.ended, true);
  assert.equal(r.complete, true, "ended, no errors, every team holds each party");
  // Anything recorded after the end is an error.
  r = replay([...base, pass(7, "m1"), pass(8, "m2"), pass(9, "m3"), sale(10, "m3", "D-ZZE", "m3", 1)]);
  assert.equal(r.ended, true);
  assert.ok(has(r.errors, /nomination 10: the draft had already ended/), r.errors.join("\n"));
  // Unsold candidates are free agents.
  assert.deepEqual(r.available.map((c) => c.id), ["D-ZZD", "R-ZZD", "D-ZZE", "R-ZZE"]);
});

test("A TEAM STILL LACKING A PARTY MAY NOT PASS; a draft that ends with a team lacking one is an error", () => {
  const r = replay([pass(1, "m1")]);
  assert.ok(has(r.errors, /nomination 1: m1 may not pass while it lacks D and R: it must nominate/));
  assert.equal(replay([]).next.must_nominate, true);
});

/* ============================================================ bidding limits */

const avail = (...ids) => POOL.filter((c) => ids.includes(c.id));
const c = (id) => POOL.find((x) => x.id === id);

test("MAXIMUM BID = cash less the cheapest available minimum bids for each party still lacked AFTER buying the candidate on the block", () => {
  // D on offer: D-ZZA $30, D-ZZC $5. R: R-ZZA $40, R-ZZB $10.
  const pool = avail("D-ZZA", "D-ZZC", "R-ZZA", "R-ZZB");
  const at = (roster, id, cash = 50) => maxBid({ roster, cash, c: c(id), available: pool, rosters: [roster], rules: RULES });
  assert.deepEqual(at([], "R-ZZB"), { max: 45, set_aside: 5, reason: null }, "an empty roster buying a Republican keeps $5 for the cheapest Democrat");
  assert.deepEqual(at([], "D-ZZA"), { max: 40, set_aside: 10, reason: null }, "buying a Democrat keeps $10 for the cheapest Republican");
  assert.deepEqual(at([], "D-ZZC"), { max: 40, set_aside: 10, reason: null },
    "THE CANDIDATE ON THE BLOCK FILLS THE NEED: D-ZZC is the cheapest Democrat, but buying it means no Democrat need be set aside");
  assert.deepEqual(at(["R-ZZX"], "R-ZZB"), { max: 45, set_aside: 5, reason: null }, "holding a Republican, a second one still leaves the Democrat to buy");
  assert.deepEqual(at(["R-ZZX"], "D-ZZA"), { max: 50, set_aside: 0, reason: null }, "this Democrat completes the roster: all cash");
  assert.deepEqual(at(["R-ZZX", "D-ZZX"], "R-ZZA"), { max: 50, set_aside: 0, reason: null });
  assert.deepEqual(at([], "R-ZZB", 3), { max: 0, set_aside: 5, reason: null }, "never below zero");
  // With two of a party required, the block candidate fills one need and is excluded from the set-aside for the other.
  const two = { ...RULES, min_per_party: 2 };
  const d = avail("D-ZZA", "D-ZZB", "D-ZZC", "R-ZZA", "R-ZZB", "R-ZZC");
  assert.deepEqual(maxBid({ roster: ["R-ZZX", "R-ZZY"], cash: 60, c: c("D-ZZC"), available: d, rosters: [], rules: two }),
    { max: 40, set_aside: 20, reason: null }, "after D-ZZC ($5) one more Democrat is needed: the cheapest OTHER one is D-ZZB ($20)");
});

test("A FULL ROSTER (8) CANNOT BID; nor can a team on a candidate that would leave no room for a party it lacks", () => {
  const eight = ["D-ZZ1", "D-ZZ2", "D-ZZ3", "D-ZZ4", "R-ZZ1", "R-ZZ2", "R-ZZ3", "R-ZZ4"];
  assert.deepEqual(maxBid({ roster: eight, cash: 100, c: c("D-ZZE"), available: POOL, rosters: [eight], rules: RULES }), { max: 0, set_aside: 0, reason: "full" });
  assert.equal(canAfford({ roster: eight, cash: 100, c: c("D-ZZE"), available: POOL, rosters: [eight], rules: RULES }), false);
  assert.equal(skipReason({ roster: eight, cash: 100, available: POOL, rosters: [eight], rules: RULES }), "full");
  const sevenD = eight.slice(0, 4).concat(["D-ZZ5", "D-ZZ6", "D-ZZ7"]);
  assert.equal(maxBid({ roster: sevenD, cash: 100, c: c("D-ZZE"), available: POOL, rosters: [sevenD], rules: RULES }).reason, "roster_space",
    "seven Democrats: the last place must go to a Republican");
  assert.equal(maxBid({ roster: sevenD, cash: 100, c: c("R-ZZE"), available: POOL, rosters: [sevenD], rules: RULES }).max, 100);
});

test("THE CHEAPEST CANDIDATES OF A PARTY ARE KEPT FOR THE TEAMS STILL LACKING IT (ties at one price counted together)", () => {
  const pool = avail("D-ZZC", "D-ZZD", "D-ZZE", "R-ZZA"); // D-ZZD and D-ZZE at $1, D-ZZC $5
  const holder = ["D-ZZX", "R-ZZX"];
  const lackers = [["R-ZZY"], ["R-ZZZ"]]; // two teams still need a Democrat
  const rosters = [holder, ...lackers];
  const at = (id, available = pool) => maxBid({ roster: holder, cash: 50, c: c(id), available, rosters, rules: RULES });
  assert.equal(at("D-ZZD").reason, "party_scarce", "two teams need the two $1 Democrats");
  assert.equal(at("D-ZZC").reason, null, "the $5 Democrat is not one they need");
  const three = [...pool, { ...c("D-ZZB"), min_bid: 1 }];
  assert.equal(at("D-ZZD", three).reason, null, "three at $1 for two teams: one can go");
  assert.equal(maxBid({ roster: lackers[0], cash: 50, c: c("D-ZZD"), available: pool, rosters, rules: RULES }).reason, null, "a team lacking the party may buy one");
});

test("autoNomination (an absent manager): the priciest affordable candidate of a party the team lacks, at its minimum; none when it lacks nothing", () => {
  const rosters = [[], ["D-ZZX", "R-ZZX"]];
  assert.deepEqual(autoNomination({ roster: [], cash: 100, available: POOL, rosters, rules: RULES }), { candidate: "R-ZZA", opening: 40 });
  assert.deepEqual(autoNomination({ roster: ["R-ZZX"], cash: 10, available: POOL, rosters, rules: RULES }), { candidate: "D-ZZC", opening: 5 }, "D-ZZA and D-ZZB cost more than $10");
  assert.equal(autoNomination({ roster: ["D-ZZX", "R-ZZX"], cash: 100, available: POOL, rosters, rules: RULES }), null);
  assert.deepEqual(lacking(["R-ZZX"], RULES), ["D"]);
  assert.equal(partyNeed([], "R", RULES), 1);
});

/* ============================================================ sale legality */

test("AN ILLEGAL SALE IS REJECTED AND NOT APPLIED — over the buyer's maximum bid, not in the pool, already sold, below the minimum or the opening", () => {
  const cases = [
    [sale(1, "m1", "R-ZZA", "m2", 100), /m2's maximum bid on R-ZZA is \$95 \(\$100 less \$5 set aside for the parties it still lacks\), below the price \$100/],
    [sale(1, "m1", "D-ZZA", "m2", 35, { opening: 35 }), /the opening bid \$35 is m1's own bid and the first at that amount: m2 must bid more than \$35 to buy D-ZZA/],
    [sale(1, "m1", "D-ZZX", "m1", 5), /D-ZZX is not in the draft pool/],
    [sale(1, "m1", "D-ZZA", "m1", 29), /the price \$29 is below D-ZZA's minimum bid \$30/],
    [sale(1, "m1", "D-ZZA", "m1", 30, { opening: 25 }), /the opening bid \$25 is below D-ZZA's minimum bid \$30/],
    [sale(1, "m1", "D-ZZA", "m1", 31, { opening: 35 }), /the price \$31 is below the opening bid \$35/],
    [sale(1, "m1", "D-ZZA", "m9", 30), /m9 is not in the register/],
    [{ n: 1, nominator: "m1", candidate: "D-ZZA" }, /a sale records candidate, team and price/],
  ];
  for (const [entry, re] of cases) {
    const r = replay([entry]);
    assert.ok(has(r.errors, re), `${re.source}\n${r.errors.join("\n")}`);
    assert.deepEqual(r.sales, [], "nothing applied");
    assert.deepEqual(r.cash, { m1: 100, m2: 100, m3: 100 });
    assert.equal(r.log[0].ok, false);
  }
  // A candidate the draft-pool lock found ineligible (a failed quality check) is not in the pool.
  const withIneligible = auctionPool(lockDoc(PRICES, { "D-ZZX": { party: "D", p: 0.15, eligible: false, min_bid: 15 } }), BID);
  const inel = replay([sale(1, "m1", "D-ZZX", "m1", 15)], { pool: withIneligible });
  assert.ok(has(inel.errors, /nomination 1: D-ZZX is not in the draft pool/), inel.errors.join("\n"));
  assert.deepEqual(inel.sales, []);
  const owned = replay([sale(1, "m1", "D-ZZA", "m1", 30), sale(2, "m2", "D-ZZA", "m2", 31)]);
  assert.ok(has(owned.errors, /nomination 2: D-ZZA has already been sold/));
  assert.deepEqual(owned.rosters, { m1: ["D-ZZA"], m2: [], m3: [] });
  const wrongTurn = replay([sale(1, "m2", "D-ZZA", "m2", 30)]);
  assert.ok(has(wrongTurn.errors, /nomination 1: it is m1's turn to nominate, not m2's/));
  const order = replay([sale(2, "m1", "D-ZZA", "m1", 30)]);
  assert.ok(has(order.errors, /nomination 2 is listed in position 1/));
  // A full team cannot buy.
  const two = { ...RULES, max: 2 };
  const full = replay([sale(1, "m1", "D-ZZA", "m1", 30), sale(2, "m2", "R-ZZA", "m1", 40), sale(3, "m3", "D-ZZB", "m1", 20)], { rules: two });
  assert.ok(has(full.errors, /nomination 3: m1 already holds 2 candidates and cannot bid/), full.errors.join("\n"));
  // The nominator's opening bid must be one it could pay.
  const broke = replay([sale(1, "m1", "R-ZZA", "m1", 95), sale(2, "m2", "D-ZZA", "m2", 30), sale(3, "m3", "R-ZZB", "m3", 10),
    sale(4, "m3", "D-ZZB", "m3", 20), sale(5, "m2", "R-ZZC", "m2", 2), sale(6, "m1", "D-ZZC", "m1", 6, { opening: 6 })]);
  assert.ok(has(broke.errors, /the opening bid \$6 is above m1's maximum bid \$5/), broke.errors.join("\n"));
});

test("THE OPENING BID IS THE NOMINATOR'S OWN BID, the first at that amount: another team buys only by bidding more; the nominator may buy at it", () => {
  const above = replay([sale(1, "m1", "D-ZZA", "m2", 36, { opening: 35 })]);
  assert.deepEqual(above.errors, []);
  assert.deepEqual(above.rosters.m2, ["D-ZZA"]);
  const tie = replay([sale(1, "m1", "D-ZZA", "m2", 35, { opening: 35 })]);
  assert.ok(has(tie.errors, /m2 must bid more than \$35 to buy D-ZZA/), tie.errors.join("\n"));
  assert.deepEqual(tie.sales, [], "not applied");
  assert.deepEqual(replay([sale(1, "m1", "D-ZZA", "m1", 35, { opening: 35 })]).errors, [], "the nominator buys at its own opening");
  assert.deepEqual(replay([sale(1, "m1", "D-ZZA", "m2", 30)]).errors, [], "with no opening recorded, the minimum bid is the only floor");
});

/* The set-aside counts league-wide demand. Six teams; one $1 Democrat, the
   next at $6, $8, $9, $9, $10. Under the old rule (keep back only the
   cheapest Democrat, $1) m1 and m2 could each buy a Republican for $99, m1
   could then buy the $1 Democrat, and m2 was left with $1 against a $6
   Democrat: skipped, and the draft ended with m2 lacking a Democrat. */
const SIX = ["m1", "m2", "m3", "m4", "m5", "m6"];
const SCARCE = auctionPool(lockDoc({
  "D-ZZG": 0.005, "D-ZZH": 0.06, "D-ZZI": 0.08, "D-ZZJ": 0.09, "D-ZZK": 0.09, "D-ZZL": 0.10, "D-ZZM": 0.30,
  "R-ZZH": 0.30, "R-ZZI": 0.25, "R-ZZJ": 0.001, "R-ZZK": 0.001, "R-ZZL": 0.001, "R-ZZM": 0.001, "R-ZZN": 0.001, "R-ZZO": 0.001,
}), BID);
const replaySix = (nominations) => replayDraft({ draft: { ...emptyDraft(), order: SIX, nominations }, pool: SCARCE, teams: SIX, rules: RULES, budget: 100 });

test("THE SET-ASIDE COUNTS EVERY TEAM STILL LACKING THE PARTY: with six teams lacking a Democrat each keeps back the sixth-cheapest ($10), not the cheapest ($1)", () => {
  const rejected = replaySix([sale(1, "m1", "R-ZZH", "m1", 99)]);
  assert.ok(has(rejected.errors, /m1's maximum bid on R-ZZH is \$90 \(\$100 less \$10 set aside for the parties it still lacks\), below the price \$99/), rejected.errors.join("\n"));
  // The old trace, at the new maximum: m1 and m2 each pay $90 for a Republican; m1 then takes the $1 Democrat.
  const r = replaySix([sale(1, "m1", "R-ZZH", "m1", 90), sale(2, "m2", "R-ZZI", "m2", 90), sale(3, "m3", "D-ZZG", "m1", 1)]);
  assert.deepEqual(r.errors, []);
  assert.equal(r.cash.m2, 10);
  const rosters = Object.values(r.rosters);
  assert.equal(skipReason({ roster: r.rosters.m2, cash: r.cash.m2, available: r.available, rosters, rules: RULES }), null, "m2 can still buy a Democrat");
  // Five teams now lack a Democrat: m2 keeps back the fifth-cheapest of $6, $8, $9, $9, $10, $30.
  const c6 = r.available.find((x) => x.id === "D-ZZH");
  assert.deepEqual(maxBid({ roster: r.rosters.m2, cash: 10, c: r.available.find((x) => x.id === "R-ZZJ"), available: r.available, rosters, rules: RULES }),
    { max: 0, set_aside: 10, reason: null }, "m2 must keep its $10 for a Democrat");
  assert.equal(maxBid({ roster: r.rosters.m2, cash: 10, c: c6, available: r.available, rosters, rules: RULES }).max, 10);
  // Without the rosters (one team alone) the set-aside is its own cheapest need.
  assert.equal(maxBid({ roster: [], cash: 100, c: SCARCE.find((x) => x.id === "R-ZZH"), available: SCARCE, rules: RULES }).set_aside, 1);
});

/* A small seeded generator for the fuzz below (lib/draft.js's is for the league; this one only drives the test). */
const lcg = (seed) => { let s = seed; return () => ((s = (s * 1103515245 + 12345) % 2147483648) / 2147483648); };

test("EVERY TEAM CAN STILL FINISH WITH EACH PARTY: random legal auctions (6-8 teams, thin and deep pools, bidders spending up to their maximum) never end with a team lacking one", () => {
  const rng = lcg(7);
  const ri = (a, b) => a + Math.floor(rng() * (b - a + 1));
  let drafts = 0;
  for (const thin of [false, true]) for (let k = 0; k < 60; k++) {
    const M = ri(6, 8);
    const teams = Array.from({ length: M }, (_, i) => `m${i + 1}`);
    const pool = [];
    for (const p of RULES.parties) {
      const n = thin ? ri(M, M + 7) : ri(20, 35);
      const cheap = 0.1 + rng() * 0.1;
      for (let i = 0; i < n; i++) {
        const min_bid = rng() < cheap ? 1 : ri(2, 40);
        pool.push({ id: `${p}-ZZ${i}`, party: p, p: min_bid / 100, label: null, min_bid });
      }
    }
    const st = Object.fromEntries(teams.map((t) => [t, { cash: 100, roster: [] }]));
    let available = [...pool];
    const ctx = (t) => ({ roster: st[t].roster, cash: st[t].cash, available, rosters: teams.map((u) => st[u].roster), rules: RULES });
    const nominations = [];
    const idle = new Set();
    for (let turn = 0; idle.size < M; turn++) {
      const t = teams[nominationSeat(turn, M)];
      if (skipReason(ctx(t)) !== null) { idle.add(t); continue; }
      if (!lacking(st[t].roster, RULES).length && rng() < 0.3) { nominations.push(pass(nominations.length + 1, t)); idle.add(t); continue; }
      const can = available.filter((x) => maxBid({ ...ctx(t), c: x }).max >= x.min_bid);
      const x = can[ri(0, can.length - 1)];
      const bidders = teams.filter((u) => maxBid({ ...ctx(u), c: x }).max >= x.min_bid + (u === t ? 0 : 1));
      const b = bidders[ri(0, bidders.length - 1)];
      const top = maxBid({ ...ctx(b), c: x }).max;
      const price = rng() < 0.5 ? top : ri(x.min_bid + (b === t ? 0 : 1), top);
      nominations.push(sale(nominations.length + 1, t, x.id, b, price, { opening: x.min_bid }));
      st[b].cash -= price;
      st[b].roster.push(x.id);
      available = available.filter((y) => y !== x);
      idle.clear();
    }
    const r = replayDraft({ draft: { ...emptyDraft(), order: teams, nominations }, pool, teams, rules: RULES, budget: 100 });
    assert.deepEqual(r.errors, [], `draft ${k} (${thin ? "thin" : "deep"} pool, ${M} teams)`);
    assert.equal(r.complete, true);
    drafts++;
  }
  assert.equal(drafts, 120);
});

test("the register must be teams.min..teams.max; from lock 0 an unfinished draft is an error; a wrong auto mark warns", () => {
  const limits = replay([], { limits: cfg.league.teams });
  assert.ok(has(limits.errors, /the register has 3 teams; the league takes 6–8/));
  const open = replay([sale(1, "m1", "D-ZZA", "m1", 30)], { requireComplete: true });
  assert.ok(has(open.errors, /the draft has not ended: m2 is due to nominate \(nomination 2\)/));
  const auto = replay([sale(1, "m1", "D-ZZB", "m1", 20, { auto: true })]);
  assert.ok(has(auto.warnings, /marked auto, but the absent-manager rule nominates R-ZZA, not D-ZZB/));
  assert.deepEqual(replay([sale(1, "m1", "R-ZZA", "m1", 40, { auto: true, opening: 40 })]).warnings, []);
});

/* ============================================================ replay to rosters and FAAB */

const FULL_DRAFT = [
  sale(1, "m1", "R-ZZA", "m2", 61, { opening: 40 }), sale(2, "m2", "D-ZZA", "m1", 45), sale(3, "m3", "D-ZZB", "m3", 33),
  sale(4, "m3", "R-ZZB", "m3", 10), sale(5, "m2", "D-ZZC", "m2", 5), sale(6, "m1", "R-ZZC", "m1", 2),
  sale(7, "m1", "D-ZZD", "m1", 3), pass(8, "m2"), pass(9, "m3"), pass(10, "m3"), pass(11, "m2"), pass(12, "m1"),
];

test("THE REPLAY gives each team's purchases and LEFTOVER CASH, WHICH BECOMES ITS SEASON FAAB", () => {
  const r = replay(FULL_DRAFT);
  assert.deepEqual(r.errors, []);
  assert.equal(r.complete, true);
  assert.deepEqual(r.order, TEAMS);
  assert.deepEqual(r.rosters, { m1: ["D-ZZA", "R-ZZC", "D-ZZD"], m2: ["R-ZZA", "D-ZZC"], m3: ["D-ZZB", "R-ZZB"] });
  assert.deepEqual(r.cash, { m1: 100 - 45 - 2 - 3, m2: 100 - 61 - 5, m3: 100 - 33 - 10 });
  assert.deepEqual(r.teams.map((t) => [t.team, t.spent, t.lacks, t.full]), [["m1", 50, [], false], ["m2", 66, [], false], ["m3", 43, [], false]]);
  assert.deepEqual(r.sales[0], { n: 1, nominator: "m1", candidate: "R-ZZA", party: "R", team: "m2", price: 61, min_bid: 40 });
  const week1 = draftRosters({ teams: TEAMS, sales: r.sales, cash: r.cash });
  assert.deepEqual(week1.teams.map((t) => [t.team, t.faab]), [["m1", 50], ["m2", 34], ["m3", 57]], "no separate FAAB grant: the unspent draft dollars");
  assert.deepEqual(week1.teams[0].candidates.map((x) => x.candidate), ["D-ZZA", "R-ZZC", "D-ZZD"]);
});

test("draftBoard: the replay plus each team's maximum bid on the best available of each party, and the draft-sheet note", () => {
  const b = draftBoard({
    draft: { ...emptyDraft(), order: TEAMS, nominations: FULL_DRAFT.slice(0, 3) }, pool: POOL, teams: TEAMS, rules: RULES, budget: 100,
    names: { m1: "Team Alpha" }, note: cfg.scoring.draft.note,
  });
  assert.equal(b.note, cfg.scoring.draft.note);
  assert.equal(b.teams[0].name, "Team Alpha");
  assert.equal(b.teams[1].name, null);
  // m1 holds D-ZZA, $55 left: on R-ZZB (best R) it completes the roster, all cash.
  assert.deepEqual(b.teams[0].max_bid.R, { candidate: "R-ZZB", max: 55, set_aside: 0, reason: null, min_bid: 10 });
  // m1 on another Democrat keeps the cheapest Republican's $1.
  assert.deepEqual(b.teams[0].max_bid.D, { candidate: "D-ZZC", max: 54, set_aside: 1, reason: null, min_bid: 5 });
  assert.equal(b.next.nominator, "m3");
  assert.deepEqual(b.rules, RULES);
});

/* ============================================================ the sealed rules */

test("draftRulesOf: the draft is replayed under the budget, floor and roster rules the DRAFT-POOL LOCK SEALED; config drift is named", () => {
  const recipe = { draft_budget: 100, min_bid_floor: 1, min_bid_fraction: 1, price_precision: 0.001, roster_max: 8, min_per_party: 1 };
  const same = draftRulesOf({ meta: { recipe } }, { bid: BID, rules: RULES });
  assert.deepEqual(same, { bid: BID, budget: 100, floor: 1, fraction: 1, rules: RULES, drift: [] });
  const edited = draftRulesOf({ meta: { recipe } }, { bid: { ...BID, budget: 90 }, rules: { ...RULES, max: 7 } });
  assert.deepEqual([edited.budget, edited.rules.max], [100, 8], "the sealed values win");
  assert.deepEqual(edited.drift, [
    "config/scoring.yml draft.budget is $90 but the draft-pool lock (league/prices/draft.yml) sealed $100; the draft is replayed with the sealed value",
    "config/league.yml roster.max is 7 but the draft-pool lock (league/prices/draft.yml) sealed 8; the draft is replayed with the sealed value",
  ]);
  const old = draftRulesOf({ meta: { recipe: { draft_budget: 100, min_bid_floor: 1 } } }, { bid: BID, rules: { ...RULES, max: 7 } });
  assert.deepEqual([old.rules.max, old.drift], [7, []], "a lock that predates the roster keys falls back to config");
  assert.equal(old.fraction, BID.fraction, "a lock that predates min_bid_fraction falls back to config");
  assert.deepEqual(draftRulesOf(null, { bid: BID, rules: RULES }).drift, []);
  // Replayed under the sealed rules, cash (week-1 FAAB) and the 8th purchase stand.
  const r = replay(FULL_DRAFT, { budget: edited.budget, rules: edited.rules });
  assert.deepEqual(r.cash, replay(FULL_DRAFT).cash);
});

/* ============================================================ the file */

test("league/draft.yml: canonical text, which parses back to the same document and passes the schema", () => {
  const doc = { ...emptyDraft(), held_on: "2027-01-05T20:00", nominations: [
    sale(1, "m1", "R-ZZA", "m2", 61, { opening: 40 }), pass(2, "m2"), sale(3, "m3", "D-ZZB", "m3", 33, { auto: true, note: "absent" }),
  ] };
  const text = renderDraftLog(doc);
  assert.equal(text, [
    "version: 2",
    "format: auction",
    "pool_ref: league/prices/draft.yml",
    "order_seed: null",
    "order: null",
    'held_on: "2027-01-05T20:00"',  // quoted so YAML keeps it a civil string, not a timestamp
    "nominations:",
    "  - {n: 1, nominator: m1, candidate: R-ZZA, opening: 40, team: m2, price: 61}",
    "  - {n: 2, nominator: m2, pass: true}",
    "  - {n: 3, nominator: m3, candidate: D-ZZB, team: m3, price: 33, auto: true, note: absent}",
    "",
  ].join("\n"));
  const back = yaml.load(text);
  assert.deepEqual(back.nominations, doc.nominations);
  assert.ok(validate(draftSchema.schema, back).ok);
  assert.deepEqual(draftSchema.crossChecks(back).errors, []);
  assert.equal(renderDraftLog(emptyDraft()).trimEnd().split("\n").at(-1), "nominations: []");
  assert.deepEqual([DRAFT_FORMAT, DRAFT_VERSION, POOL_REF], ["auction", 2, "league/prices/draft.yml"]);
});

test("the draft schema: a sale has candidate, team and price; a pass none of them; the snake format is refused", () => {
  const ok = { ...emptyDraft(), nominations: [sale(1, "m1", "D-ZZA", "m1", 30), pass(2, "m2")] };
  assert.ok(validate(draftSchema.schema, ok).ok);
  const half = { ...emptyDraft(), nominations: [{ n: 1, nominator: "m1", candidate: "D-ZZA", price: 30 }] };
  assert.ok(draftSchema.crossChecks(half).errors.some((e) => /a sale records candidate, team and price/.test(e)));
  const passSale = { ...emptyDraft(), nominations: [{ n: 1, nominator: "m1", pass: true, team: "m1" }] };
  assert.ok(draftSchema.crossChecks(passSale).errors.some((e) => /a pass records no candidate, opening, team or price/.test(e)));
  const snake = { version: 1, pool_ref: "league/prices/draft.yml", order_seed: null, order: null, held_on: null, picks: [{ pick: 1, team: "m1", candidate: "D-ZZA", slot: "D" }] };
  assert.equal(validate(draftSchema.schema, snake).ok, false);
  assert.equal(validate(draftSchema.schema, { ...ok, price: 3 }).ok, false, "unknown keys are errors");
});

test("A DRAFT SEALED AT FRACTION 1.0 still replays at 1.0 after config moved to 0.75, and the drift is reported", () => {
  const recipe = { draft_budget: 100, min_bid_floor: 1, min_bid_fraction: 1, price_precision: 0.001, roster_max: 8, min_per_party: 1 };
  const sealed = draftRulesOf({ meta: { recipe } }, { bid: BID75, rules: RULES });
  assert.equal(sealed.fraction, 1, "the sealed fraction wins");
  assert.deepEqual(sealed.bid, BID, "the replay's bid rules carry the sealed fraction");
  assert.deepEqual(sealed.drift, [
    "config/scoring.yml draft.min_bid_fraction is 0.75 but the draft-pool lock (league/prices/draft.yml) sealed 1; the draft is replayed with the sealed value",
  ]);
  // A pool computed under the sealed rules (no per-candidate min_bid sealed) prices as the lock did...
  const unsealedLock = { candidates: Object.fromEntries(Object.entries(PRICES).map(([id, p]) => [id, { party: partyOf(id), p, eligible: true }])) };
  const pool = auctionPool(unsealedLock, sealed.bid);
  assert.equal(pool.find((c) => c.id === "D-ZZA").min_bid, 30, "0.300 at fraction 1: $30, not the $23 of 0.75");
  assert.deepEqual(pool, POOL.map((c) => ({ ...c, label: null })), "the same minimum bids as the sealed lock");
  // ...so a recorded draft whose sales were legal at 1.0 replays unchanged.
  const r = replayDraft({ draft: { ...emptyDraft(), order: TEAMS, nominations: FULL_DRAFT }, pool, teams: TEAMS, rules: sealed.rules, budget: sealed.budget });
  assert.deepEqual([r.errors, r.cash], [[], replay(FULL_DRAFT).cash]);
  // The lock's own sealed min_bid per candidate is what the pool uses, whatever the rules passed.
  assert.equal(auctionPool(lockDoc(), BID75).find((c) => c.id === "D-ZZA").min_bid, 30, "a sealed min_bid is never recomputed");
});

test("the configured draft: $100 each, a $1 floor, a 75% minimum bid, rosters of up to 8 with one of each party, the neutral note", () => {
  assert.deepEqual([cfg.scoring.draft.budget, cfg.scoring.draft.min_bid_floor, cfg.scoring.draft.min_bid_fraction], [100, 1, 0.75]);
  assert.deepEqual(rosterRules(cfg.league), RULES);
  assert.equal(cfg.scoring.draft.note,
    "Favourites are usually worth bidding well above their minimum. Cash saved for waivers buys little: after the draft the free-agent pool usually holds only a few percent of each party's chances.");
});
