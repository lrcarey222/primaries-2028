/* lib/waivers.js — FAAB waiver claims: canonical form, submission checks, the
   processing order (bid, then lower standing, then the seeded coin, then the
   team's own priority), the minimum bid at the processing lock, the roster
   rules (at most roster.max, at least roster.min_per_party of each party),
   every failure reason, and the contest-timing invariant (docs/design.md
   sections 6 and 8). Fictional ZZ ids only. */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  FAIL_REASONS, claimId, parseClaims, canonicalClaims, validateClaims, orderClaims, standingPlaces, processWaivers, waiverAudit,
  waiverStandings,
} from "../../lib/waivers.js";
import { rosterLegal } from "../../lib/rosters.js";
import { minBid, bidRules } from "../../lib/auction_draft.js";
import { coinFlip } from "../../lib/leaderboard.js";
import { buildWeeks, weekOfDate, parseCivil, formatCivil, addDays, compareCivil } from "../../lib/calendar.js";
import { loadConfigs } from "../../scripts/lib/io.js";

const RULES = { max: 8, min_per_party: 1, parties: ["D", "R"] };
const WAIVERS = { max_claims: 10, tiebreak_seed: "zz-waivers" };
const SEED = WAIVERS.tiebreak_seed;
const FLOOR = 1;

/* Four teams. m1 holds one Republican, m2 one Democrat, m4 a full roster of 8.
   Free agents D-ZZFA1..3 and R-ZZFA1..2, each with a minimum bid at lock 5. */
const ROSTERS = () => ({
  m1: ["D-ZZA", "R-ZZA", "D-ZZB", "D-ZZC"],
  m2: ["D-ZZD", "R-ZZC", "R-ZZD", "R-ZZE"],
  m3: ["D-ZZF", "R-ZZF", "D-ZZG", "R-ZZG"],
  m4: ["D-ZZH", "R-ZZI", "D-ZZI", "D-ZZJ", "R-ZZJ", "D-ZZK", "R-ZZK", "D-ZZL"],
});
const FAAB = () => ({ m1: 100, m2: 100, m3: 100, m4: 100 });
const FREE = ["D-ZZFA1", "D-ZZFA2", "D-ZZFA3", "R-ZZFA1", "R-ZZFA2"];
const ROSTERED = Object.values(ROSTERS()).flat();
const ELIGIBLE = [...FREE, ...ROSTERED];
/* Minimum bids at lock 5: max($1, ceil(0.75 x P x $100)) on lock 5's prices. */
const MIN = { "D-ZZFA1": 9, "D-ZZFA2": 3, "D-ZZFA3": 1, "R-ZZFA1": 4, "R-ZZFA2": 1, ...Object.fromEntries(ROSTERED.map((c) => [c, 5])) };
const STANDINGS = ["m1", "m2", "m3", "m4"]; // m4 is last

const doc = (team, ...claims) => ({ week: 5, team, claims: claims.map(([add, drop, bid, priority]) => ({ add, drop, bid, priority })) });
const run = (claims, over = {}) => processWaivers({
  k: 5, claims, rosters: ROSTERS(), faab: FAAB(), eligible: ELIGIBLE, minBids: MIN, standings: STANDINGS, seed: SEED, rules: RULES, ...over,
});
const byTeam = (r, team) => r.results.filter((x) => x.team === team);

/* ============================================================ shape */

test("canonical claims: fixed key order, sorted by priority, flow items, no trailing newline", () => {
  const text = canonicalClaims({ week: 12, team: "m4", claims: [
    { add: "R-ZZECHO", drop: null, bid: 1, priority: 3 },
    { add: "D-ZZALPHA", drop: "D-ZZCHARLIE", bid: 14, priority: 1 },
  ] });
  assert.equal(text, [
    "week: 12",
    "team: m4",
    "claims:",
    "  - {add: D-ZZALPHA, drop: D-ZZCHARLIE, bid: 14, priority: 1}",
    "  - {add: R-ZZECHO, drop: null, bid: 1, priority: 3}",
  ].join("\n"));
  assert.equal(canonicalClaims({ week: 1, team: "m1", claims: [] }), "week: 1\nteam: m1\nclaims: []");
});

test("parseClaims normalises a good list (a missing drop is null) and reports every shape error; slot swaps are gone", () => {
  const ok = parseClaims({ week: 3, team: "m2", claims: [{ add: "D-ZZB", drop: "D-ZZA", bid: 1, priority: 2 }, { add: "D-ZZC", bid: 1, priority: 1 }] });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.doc.claims.map((c) => [c.priority, c.drop]), [[1, null], [2, "D-ZZA"]]);
  const bad = parseClaims({ week: 0, team: "2m", claims: [{ add: "zz", drop: 7, bid: 1.5, priority: 0, extra: 1 }], note: "x" });
  assert.equal(bad.ok, false);
  for (const re of [/unknown key "note"/, /week must be a lock number/, /team must be a team id/, /unknown key "extra"/,
    /add must be a candidate id/, /drop must be a candidate id on your roster, or null/, /bid must be a whole number of dollars/, /priority must be a whole number >= 1/])
    assert.ok(bad.errors.some((e) => re.test(e)), re.source);
  assert.equal(parseClaims(null).ok, false);
  const swaps = parseClaims({ week: 3, team: "m2", claims: [], swaps: [{ a: "D-ZZA", b: "D-ZZB" }] });
  assert.ok(swaps.errors.some((e) => /unknown key "swaps"/.test(e)), "no slots, so no slot swaps");
});

test("claim ids are wNN:waiver:<team>:<priority>", () => {
  assert.equal(claimId(5, "m4", 2), "w05:waiver:m4:2");
  assert.equal(claimId(62, "m10", 1), "w62:waiver:m10:1");
});

/* ============================================================ submission checks */

test("validateClaims: add not yours, drop yours, add != drop, no duplicate pair, distinct priorities, at most max_claims, at least the $1 floor", () => {
  const roster = ROSTERS().m1;
  const good = parseClaims(doc("m1", ["D-ZZFA1", "D-ZZC", 14, 1], ["D-ZZFA2", null, 3, 2])).doc;
  assert.deepEqual(validateClaims(good, { roster, waivers: WAIVERS, floor: FLOOR }), { errors: [], warnings: [] });
  const bad = parseClaims(doc("m1",
    ["D-ZZB", "D-ZZC", 1, 1],      // add already mine
    ["D-ZZFA1", "D-ZZQ", 1, 2],    // drop not mine
    ["D-ZZC", "D-ZZC", 1, 3],      // add == drop (and add is mine)
    ["D-ZZFA2", "D-ZZC", 101, 4],  // above $100: allowed (trades can raise a balance)
    ["D-ZZFA3", "D-ZZC", 1, 5],
    ["D-ZZFA3", "D-ZZC", 2, 5],    // duplicate pair and priority
    ["R-ZZFA2", null, 0, 6],       // below the $1 floor every minimum bid clears
  )).doc;
  const { errors } = validateClaims(bad, { roster, waivers: WAIVERS, floor: FLOOR });
  assert.ok(!errors.some((e) => /\$101/.test(e)), "a large bid is not an error: the balance decides");
  for (const re of [/D-ZZB is already on your roster/, /D-ZZQ is not on your roster/, /add and drop are the same candidate/,
    /the same add and drop are claimed twice/, /priority 5 is used twice/, /claim 6 .*bid \$0 is below the lowest minimum bid, \$1/])
    assert.ok(errors.some((e) => re.test(e)), `${re.source}\n${errors.join("\n")}`);
  const many = parseClaims({ week: 5, team: "m1", claims: Array.from({ length: 11 }, (_, i) => ({ add: `D-ZZN${i}`, drop: "D-ZZA", bid: 1, priority: i + 1 })) }).doc;
  assert.ok(validateClaims(many, { roster, waivers: WAIVERS }).errors.some((e) => /11 claims; at most 10/.test(e)));
});

test("validateClaims hints: above the balance, below the add's minimum bid at the last lock, a full roster with no drop, a drop leaving a party empty", () => {
  const d1 = parseClaims(doc("m1", ["D-ZZFA1", "D-ZZC", 30, 1], ["D-ZZFA1", "D-ZZB", 8, 2], ["D-ZZFA2", "R-ZZA", 3, 3], ["R-ZZFA1", "R-ZZA", 4, 4])).doc;
  const w1 = validateClaims(d1, { roster: ROSTERS().m1, waivers: WAIVERS, floor: FLOOR, balance: 20, rules: RULES, minBids: MIN }).warnings;
  assert.ok(w1.some((w) => /claim 1 .*bid \$30 is above your current balance \$20/.test(w)), w1.join("\n"));
  assert.ok(w1.some((w) => /claim 2 .*bid \$8 is below D-ZZFA1's minimum bid at the last lock \(\$9\)/.test(w)));
  assert.ok(w1.some((w) => /claim 3 .*dropping R-ZZA would leave you without a R/.test(w)), "m1's only Republican");
  assert.ok(!w1.some((w) => /claim 4/.test(w)), "a Republican for the only Republican keeps the party");
  const d4 = parseClaims({ week: 5, team: "m4", claims: [{ add: "D-ZZFA3", drop: null, bid: 1, priority: 1 }, { add: "D-ZZFA2", drop: "D-ZZL", bid: 3, priority: 2 }] }).doc;
  const w4 = validateClaims(d4, { roster: ROSTERS().m4, waivers: WAIVERS, floor: FLOOR, rules: RULES }).warnings;
  assert.ok(w4.some((w) => /claim 1 .*your roster holds 8, the most allowed; the claim fails unless it names a drop or a trade processed first at this lock frees a place/.test(w)), w4.join("\n"));
  assert.ok(!w4.some((w) => /claim 2/.test(w)));
});

test("FAAB RECEIVED IN A TRADE CAN BE BID: the balance, not the draft budget, decides", () => {
  const roster = ROSTERS().m1;
  const big = parseClaims(doc("m1", ["D-ZZFA1", "D-ZZC", 120, 1])).doc;
  assert.deepEqual(validateClaims(big, { roster, waivers: WAIVERS, balance: 130 }), { errors: [], warnings: [] }, "$120 of a $130 balance");
  const short = validateClaims(big, { roster, waivers: WAIVERS, balance: 20 });
  assert.deepEqual(short.errors, []);
  assert.ok(short.warnings.some((w) => /bid \$120 is above your current balance \$20/.test(w)));
  const out = run([{ team: "m1", claims: big.claims }], { faab: { ...FAAB(), m1: 130 } });
  assert.equal(out.results[0].status, "won", JSON.stringify(out.results[0]));
  assert.equal(out.faab.m1, 10);
});

/* ============================================================ order */

test("ORDER — highest bid first, whatever the standings", () => {
  const ordered = orderClaims({ claims: [
    { team: "m4", add: "x", drop: "y", bid: 5, priority: 1 },
    { team: "m1", add: "x", drop: "y", bid: 9, priority: 1 },
  ], standings: STANDINGS, seed: SEED, k: 5 });
  assert.deepEqual(ordered.map((c) => [c.team, c.rank]), [["m1", 1], ["m4", 2]]);
});

test("ORDER — equal bids go to the team LOWER in the standings", () => {
  const ordered = orderClaims({ claims: [
    { team: "m1", add: "x", drop: "y", bid: 7, priority: 1 },
    { team: "m3", add: "x", drop: "y", bid: 7, priority: 1 },
    { team: "m2", add: "x", drop: "y", bid: 7, priority: 1 },
  ], standings: STANDINGS, seed: SEED, k: 5 });
  assert.deepEqual(ordered.map((c) => c.team), ["m3", "m2", "m1"]);
});

test("WEEK 1 — the waiver order is the reverse of the nomination order: the last seat wins equal bids", () => {
  const order = ["m3", "m1", "m4", "m2"]; // m2 nominates last in the first rotation
  const standings = waiverStandings({ k: 1, draftOrder: order });
  assert.deepEqual(standings, order);
  const ordered = orderClaims({ claims: order.map((team) => ({ team, add: "x", drop: "y", bid: 4, priority: 1 })), standings, seed: SEED, k: 1 });
  assert.deepEqual(ordered.map((c) => c.team), ["m2", "m4", "m1", "m3"]);
  assert.deepEqual(waiverStandings({ k: 2, draftOrder: order, published: ["m1", ["m2", "m3"], "m4"] }), ["m1", ["m2", "m3"], "m4"]);
  assert.throws(() => waiverStandings({ k: 2, draftOrder: order }), /standings published after week 1/);
  assert.throws(() => waiverStandings({ k: 0, draftOrder: order }), /waivers run from lock 1/);
});

test("ORDER — teams level in the standings fall to the seeded coin flip, week by week", () => {
  const claims = [
    { team: "m3", add: "x", drop: "y", bid: 7, priority: 1 },
    { team: "m4", add: "x", drop: "y", bid: 7, priority: 1 },
  ];
  const level = ["m1", "m2", ["m3", "m4"]];
  for (const k of [1, 2, 3, 4, 5, 6]) {
    const first = coinFlip(`${SEED}:week-0${k}`, "m3") < coinFlip(`${SEED}:week-0${k}`, "m4") ? "m3" : "m4";
    assert.equal(orderClaims({ claims, standings: level, seed: SEED, k })[0].team, first, `week ${k}`);
  }
  const winners = new Set([1, 2, 3, 4, 5, 6, 7, 8].map((k) => orderClaims({ claims, standings: level, seed: SEED, k })[0].team));
  assert.equal(winners.size, 2, "the coin is re-flipped each week, so neither team always wins");
  assert.throws(() => standingPlaces(["m1", ["m1", "m2"]]), /appears twice/);
  assert.throws(() => orderClaims({ claims, standings: ["m1"], seed: SEED, k: 1 }), /not in the standings/);
});

test("ORDER — a team's own priority only orders its own equal bids", () => {
  const ordered = orderClaims({ claims: [
    { team: "m1", add: "a", drop: "y", bid: 3, priority: 1 },
    { team: "m1", add: "b", drop: "y", bid: 8, priority: 2 },
    { team: "m1", add: "c", drop: "y", bid: 8, priority: 3 },
    { team: "m4", add: "d", drop: "y", bid: 3, priority: 9 },
  ], standings: STANDINGS, seed: SEED, k: 5 });
  assert.deepEqual(ordered.map((c) => c.add), ["b", "c", "d", "a"], "priority 1 at $3 runs after m1's $8 bids and after m4's equal $3");
});

/* ============================================================ processing */

test("A WINNING CLAIM — add in, drop out, bid deducted (first price), the minimum recorded", () => {
  const r = run([doc("m4", ["D-ZZFA1", "D-ZZJ", 14, 1])]);
  assert.deepEqual(r.results, [{ id: "w05:waiver:m4:1", team: "m4", add: "D-ZZFA1", drop: "D-ZZJ", bid: 14, priority: 1, rank: 1, min_bid: 9, status: "won", reason: null }]);
  assert.deepEqual(r.rosters.m4, ["D-ZZH", "R-ZZI", "D-ZZI", "R-ZZJ", "D-ZZK", "R-ZZK", "D-ZZL", "D-ZZFA1"]);
  assert.equal(r.faab.m4, 86);
  assert.deepEqual(r.dropped, ["D-ZZJ"]);
  assert.deepEqual(r.audit, ["m4 added D-ZZFA1 for $14 (minimum $9), dropping D-ZZJ"]);
  assert.throws(() => run([], { rosters: { m1: ROSTERS().m1.map((candidate) => ({ candidate })) } }), /roster entries are candidate ids/);
  assert.throws(() => run([], { minBids: undefined }), /needs minBids/);
  assert.throws(() => run([], { rules: undefined }), /needs the roster rules/);
});

test("THE MINIMUM BID — a bid below the add's minimum at the PROCESSING lock fails 'below_minimum'; at the minimum it wins", () => {
  const below = run([doc("m1", ["D-ZZFA1", null, 8, 1])]);
  assert.deepEqual([below.results[0].status, below.results[0].reason, below.results[0].min_bid], ["failed", "below_minimum", 9]);
  assert.equal(below.faab.m1, 100, "a failed claim costs nothing");
  assert.equal(below.audit[0], "m1's claim on D-ZZFA1 ($8) failed: below_minimum");
  const at = run([doc("m1", ["D-ZZFA1", null, 9, 1])]);
  assert.deepEqual([at.results[0].status, at.faab.m1], ["won", 91]);
  // The minimum is the lock's, not the draft's: the price has risen since the claim was filed.
  const risen = run([doc("m1", ["D-ZZFA2", null, 3, 1])], { minBids: { ...MIN, "D-ZZFA2": 4 } });
  assert.equal(risen.results[0].reason, "below_minimum");
  // It is max($1, ceil(0.75 x P x budget)) on the lock's price: the draft's own
  // lib/auction_draft.js minBid (the Chair's decision of 2026-12-08).
  const rules = { budget: 100, floor: 1, fraction: 0.75, precision: 0.001 };
  assert.deepEqual([minBid(0.120, rules), minBid(0.028, rules), minBid(0.004, rules)], [9, 3, 1]);
  assert.deepEqual([minBid(0.200, rules), minBid(0.216, rules), minBid(0.013, rules), minBid(0.014, rules)], [15, 17, 1, 2]);
  // A free agent at 0.200 at the processing lock: $15 wins, $14 fails.
  const at200 = { ...MIN, "D-ZZFA1": minBid(0.200, rules) };
  const fourteen = run([doc("m1", ["D-ZZFA1", null, 14, 1])], { minBids: at200 });
  assert.deepEqual([fourteen.results[0].reason, fourteen.results[0].min_bid], ["below_minimum", 15]);
  const fifteen = run([doc("m1", ["D-ZZFA1", null, 15, 1])], { minBids: at200 });
  assert.deepEqual([fifteen.results[0].status, fifteen.faab.m1], ["won", 85]);
  // The configured rules give the same numbers.
  assert.equal(minBid(0.2, bidRules(loadConfigs().scoring)), 15);
  // A candidate with no minimum bid at the lock (no price) cannot be claimed.
  const { "R-ZZFA2": _, ...noPrice } = MIN;
  assert.equal(run([doc("m1", ["R-ZZFA2", null, 50, 1])], { minBids: noPrice }).results[0].reason, "not_eligible");
});

test("A FULL ROSTER (8) MUST NAME A DROP — without one the claim fails 'roster_full'; a roster of 7 grows to 8", () => {
  const full = run([doc("m4", ["D-ZZFA3", null, 1, 1])]);
  assert.deepEqual([full.results[0].status, full.results[0].reason], ["failed", "roster_full"]);
  const swap = run([doc("m4", ["D-ZZFA3", "D-ZZL", 1, 1])]);
  assert.equal(swap.results[0].status, "won");
  assert.equal(swap.rosters.m4.length, 8);
  const seven = ROSTERS();
  seven.m4.pop();
  const grow = run([doc("m4", ["D-ZZFA3", null, 1, 1])], { rosters: seven });
  assert.equal(grow.results[0].status, "won");
  assert.equal(grow.rosters.m4.length, 8);
  // Two adds with no drop at 7: the first fills the roster, the second fails.
  const two = run([doc("m4", ["D-ZZFA3", null, 2, 1], ["R-ZZFA2", null, 1, 2])], { rosters: seven });
  assert.deepEqual(two.results.map((x) => [x.add, x.status, x.reason]), [["D-ZZFA3", "won", null], ["R-ZZFA2", "failed", "roster_full"]]);
  // A small roster adds without dropping.
  const small = run([doc("m1", ["R-ZZFA1", null, 4, 1])]);
  assert.deepEqual([small.results[0].status, small.rosters.m1.length], ["won", 5]);
});

test("A DROP THAT LEAVES NO DEMOCRAT (OR NO REPUBLICAN) FAILS 'party_minimum'", () => {
  const noR = run([doc("m1", ["D-ZZFA1", "R-ZZA", 9, 1])]);
  assert.deepEqual([noR.results[0].status, noR.results[0].reason], ["failed", "party_minimum"], "m1's only Republican for a Democrat");
  const noD = run([doc("m2", ["R-ZZFA1", "D-ZZD", 4, 1])]);
  assert.deepEqual([noD.results[0].status, noD.results[0].reason], ["failed", "party_minimum"], "m2's only Democrat for a Republican");
  const sameParty = run([doc("m1", ["R-ZZFA1", "R-ZZA", 4, 1])]);
  assert.equal(sameParty.results[0].status, "won", "a Republican for the only Republican keeps the party");
  const spare = run([doc("m1", ["R-ZZFA1", "D-ZZC", 4, 1])]);
  assert.equal(spare.results[0].status, "won", "dropping one of three Democrats is fine");
});

test("TAKEN — the higher bid wins; the loser fails 'taken'; the audit names the outbid", () => {
  const r = run([doc("m2", ["D-ZZFA1", "R-ZZE", 10, 1]), doc("m4", ["D-ZZFA1", "D-ZZJ", 14, 1])]);
  assert.deepEqual(r.results.map((x) => [x.team, x.status, x.reason]), [["m4", "won", null], ["m2", "failed", "taken"]]);
  assert.equal(r.faab.m2, 100, "a failed claim costs nothing");
  assert.equal(r.audit[0], "m4 added D-ZZFA1 for $14 (minimum $9), dropping D-ZZJ; outbid m2's $10");
  assert.equal(r.audit[1], "m2's claim on D-ZZFA1 ($10, dropping R-ZZE) failed: taken");
});

test("TIES — equal bids: the lower-standing team wins, and the audit says it won the tiebreak", () => {
  const r = run([doc("m1", ["D-ZZFA1", "D-ZZC", 10, 1]), doc("m3", ["D-ZZFA1", "D-ZZG", 10, 1])]);
  assert.equal(byTeam(r, "m3")[0].status, "won");
  assert.equal(byTeam(r, "m1")[0].reason, "taken");
  assert.match(r.audit[0], /won the tiebreak over m1's \$10/);
});

test("a rostered candidate cannot be claimed: 'taken'", () => {
  const r = run([doc("m1", ["D-ZZD", "D-ZZC", 50, 1])]);
  assert.equal(r.results[0].reason, "taken");
});

test("NOT ELIGIBLE comes first — even for a candidate who is also rostered", () => {
  const eligible = ELIGIBLE.filter((c) => c !== "D-ZZFA3" && c !== "D-ZZD");
  const r = run([doc("m1", ["D-ZZFA3", "D-ZZC", 5, 1], ["D-ZZD", "D-ZZB", 5, 2])], { eligible });
  assert.deepEqual(r.results.map((x) => x.reason), ["not_eligible", "not_eligible"]);
});

test("DROPPED THIS RUN — a candidate dropped earlier in the run is a free agent only from the NEXT run", () => {
  const r = run([doc("m4", ["D-ZZFA1", "D-ZZJ", 20, 1]), doc("m1", ["D-ZZJ", "D-ZZC", 5, 1])]);
  assert.deepEqual(r.results.map((x) => [x.team, x.status, x.reason]), [["m4", "won", null], ["m1", "failed", "dropped_this_run"]]);
});

test("DROP GONE — a team's second success cannot drop the same candidate again; no retry", () => {
  const r = run([doc("m1", ["D-ZZFA1", "D-ZZC", 10, 1], ["D-ZZFA2", "D-ZZC", 6, 2])]);
  assert.deepEqual(r.results.map((x) => [x.add, x.status, x.reason]), [["D-ZZFA1", "won", null], ["D-ZZFA2", "failed", "drop_gone"]]);
  const pref = run([doc("m1", ["D-ZZFA2", "D-ZZC", 9, 2], ["D-ZZFA1", "D-ZZC", 9, 1])]);
  assert.deepEqual(pref.results.map((x) => [x.add, x.status]), [["D-ZZFA1", "won"], ["D-ZZFA2", "failed"]], "equal bids: the team's priority decides");
});

test("A FAILED CLAIM IS NOT RETRIED — the backup claim runs in its own place in the order", () => {
  const r = run([doc("m4", ["D-ZZFA1", "D-ZZJ", 25, 1], ["D-ZZFA2", "D-ZZJ", 3, 2]), doc("m2", ["D-ZZFA1", "R-ZZE", 30, 1])]);
  assert.deepEqual(r.results.map((x) => [x.team, x.add, x.status, x.reason]), [
    ["m2", "D-ZZFA1", "won", null], ["m4", "D-ZZFA1", "failed", "taken"], ["m4", "D-ZZFA2", "won", null],
  ]);
  assert.equal(r.faab.m4, 97);
});

test("INSUFFICIENT FAAB — the balance is judged when the claim is reached, after earlier wins", () => {
  const faab = { ...FAAB(), m1: 20 };
  const r = run([doc("m1", ["D-ZZFA1", "D-ZZC", 15, 1], ["R-ZZFA1", "D-ZZB", 10, 2])], { faab });
  assert.deepEqual(r.results.map((x) => [x.add, x.status, x.reason]), [["D-ZZFA1", "won", null], ["R-ZZFA1", "failed", "insufficient_faab"]]);
  assert.equal(r.faab.m1, 5);
  const broke = run([doc("m1", ["D-ZZFA1", "D-ZZC", 21, 1])], { faab });
  assert.equal(broke.results[0].reason, "insufficient_faab");
});

test("failure reasons are tested in the documented order", () => {
  assert.deepEqual(FAIL_REASONS, ["not_eligible", "taken", "dropped_this_run", "below_minimum", "drop_gone", "roster_full", "insufficient_faab", "party_minimum"]);
  const broke = { faab: { ...FAAB(), m1: 0, m4: 0 } };
  assert.equal(run([doc("m1", ["D-ZZD", "D-ZZQ", 0, 1])], broke).results[0].reason, "taken", "taken beats below_minimum and drop_gone");
  assert.equal(run([doc("m1", ["D-ZZFA1", "D-ZZQ", 0, 1])], broke).results[0].reason, "below_minimum", "below_minimum beats drop_gone");
  assert.equal(run([doc("m1", ["D-ZZFA1", "D-ZZQ", 500, 1])], broke).results[0].reason, "drop_gone", "drop_gone beats insufficient_faab");
  assert.equal(run([doc("m4", ["D-ZZFA1", null, 500, 1])], broke).results[0].reason, "roster_full", "roster_full beats insufficient_faab");
  assert.equal(run([doc("m1", ["D-ZZFA1", "R-ZZA", 500, 1])], broke).results[0].reason, "insufficient_faab", "insufficient_faab beats party_minimum");
});

test("EXCLUSIVE OWNERSHIP — after any run no candidate is on two rosters and every roster is legal", () => {
  const r = run([
    doc("m1", ["D-ZZFA1", "D-ZZC", 10, 1], ["R-ZZFA1", "R-ZZA", 5, 2], ["D-ZZFA2", null, 5, 3]),
    doc("m2", ["D-ZZFA1", "D-ZZD", 10, 1], ["R-ZZFA1", "R-ZZE", 6, 2], ["D-ZZC", null, 5, 3]),
    doc("m3", ["D-ZZFA2", "R-ZZF", 5, 1], ["R-ZZFA2", "R-ZZF", 5, 2]),
    doc("m4", ["D-ZZFA3", null, 1, 1], ["R-ZZFA2", "D-ZZJ", 9, 2]),
  ]);
  const all = Object.values(r.rosters).flat();
  assert.equal(new Set(all).size, all.length);
  for (const list of Object.values(r.rosters)) assert.deepEqual(rosterLegal(list, RULES), { ok: true, reason: null, party: null });
  assert.ok(Object.values(r.faab).every((f) => f >= 0));
  assert.deepEqual(r.results.map((x) => x.rank), r.results.map((_, i) => i + 1));
  assert.equal(waiverAudit(r.results).length, r.results.length);
});

test("a malformed bid is refused outright rather than processed", () => {
  assert.throws(() => run([doc("m1", ["D-ZZFA1", "D-ZZC", 1.5, 1])]), /whole number/);
});

/* ============================================================ the contest-timing invariant */

test("CLAIMS AFTER A CONTEST GAIN NOTHING — every contest knowable before a claim deadline is in a week the new owner does not hold", () => {
  // A claim processed at lock k first rosters its candidate for week k+1. Any
  // contest decided before lock k's claim deadline is dated on or before that
  // day, so (lib/calendar.js weekOfDate) it falls in week k or earlier, which
  // pays the OLD roster. Checked on every configured lock.
  const cfg = loadConfigs();
  const weeks = buildWeeks(cfg.league.calendar);
  for (const w of weeks.filter((x) => x.k >= 1)) {
    const deadline = parseCivil(w.claim_deadline);
    assert.ok(compareCivil(deadline, parseCivil(w.locks_at)) <= 0, `${w.tag}: the claim deadline is at or before the lock`);
    const lastKnowable = formatCivil(deadline, { withTime: false });
    assert.ok(weekOfDate(lastKnowable, weeks) <= w.k, `${w.tag}: a contest on ${lastKnowable} is paid by week ${w.k} or earlier`);
    const firstHeld = w.k + 1;
    const dayAfterLock = formatCivil(addDays(parseCivil(w.lock_date), 1), { withTime: false });
    if (weeks.some((x) => x.k === firstHeld)) assert.equal(weekOfDate(dayAfterLock, weeks), firstHeld, `${w.tag}: the new owner's first contest day`);
  }
});
