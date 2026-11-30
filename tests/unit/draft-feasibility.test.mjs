/* lib/draft.js (the seeded generator every tie-break uses) and
   lib/feasibility.js (bipartite matching and cheapestCompletion, the resolver's
   affordability rule), tested directly on fictional ZZ data. Resolver-level
   coverage is in tests/unit/auction.test.mjs. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { seedFrom, makeRng, seededShuffle } from "../../lib/draft.js";
import { slotAccepts, maximumMatching, cheapestCompletion } from "../../lib/feasibility.js";

/* ============================================================ seeded order */

test("the seeded shuffle is reproducible, depends on the seed, and loses nobody", () => {
  const ids = ["m1", "m2", "m3", "m4", "m5", "m6", "m7", "m8"];
  assert.deepEqual(seededShuffle(ids, seedFrom("alpha")), seededShuffle(ids, seedFrom("alpha")));
  assert.notDeepEqual(seededShuffle(ids, seedFrom("alpha")), seededShuffle(ids, seedFrom("bravo")));
  assert.deepEqual([...seededShuffle(ids, seedFrom("alpha"))].sort(), [...ids].sort());
});

test("the rng produces values in [0,1) and does not immediately repeat", () => {
  const rng = makeRng(seedFrom("x"));
  const vals = Array.from({ length: 50 }, () => rng());
  for (const v of vals) assert.ok(v >= 0 && v < 1);
  assert.ok(new Set(vals).size > 40);
});

test("orders derived from the same text agree (pick-order helpers dropped with the draft room)", () => {
  const order = (text, ids) => seededShuffle(ids, seedFrom(text));
  assert.deepEqual(order("seed-text", ["a", "b", "c"]), order("seed-text", ["a", "b", "c"]));
});

/* ============================================================ feasibility */

/* Slots are party requirements now (docs/design.md section 5); the draft-time
   probability bands went with the draft room, so a slot accepts by class only. */
const SLOTS = [
  { id: "D", classes: ["D"] },
  { id: "R", classes: ["R"] },
  { id: "ANY", classes: ["D", "R"] },
];
const lot = (id, cls, cost) => ({ id, class: cls, cost });

test("slot eligibility respects class", () => {
  assert.equal(slotAccepts(SLOTS[2], lot("a", "D", 1)), true);
  assert.equal(slotAccepts(SLOTS[0], lot("d", "R", 1)), false);
  assert.deepEqual(SLOTS.filter((s) => slotAccepts(s, lot("e", "D", 1))).map((s) => s.id), ["D", "ANY"]);
});

test("maximum matching finds a perfect matching where greedy would not", () => {
  assert.deepEqual(maximumMatching([[0], [0, 1]], 2), [0, 1]);
  assert.equal(maximumMatching([[0], [0]], 1).filter((m) => m === -1).length, 1);
});

/* canCompleteRoster / canAllComplete were replaced by cheapestCompletion, which
   answers the resolver's question (the cheapest feasible completion, not just
   whether one exists). The same scenarios, checked against the replacement. */

test("THE OVERLAPPING-SLOT TRAP — exact matching does not double-count an asset", () => {
  const pool = [lot("D-ZZLONG", "D", 1), lot("R-ZZBIG", "R", 6), lot("D-ZZMID", "D", 4), lot("R-ZZLONG", "R", 2)];
  const got = cheapestCompletion({ slots: SLOTS, assets: pool });
  assert.equal(got.feasible, true);
  const ids = got.picks.map((a) => a.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.equal(ids.length, SLOTS.length);
});

test("an unfillable slot is reported", () => {
  const noR = cheapestCompletion({ slots: SLOTS, assets: [lot("a", "D", 5), lot("c", "D", 5)] });
  assert.equal(noR.feasible, false);
  assert.equal(noR.unfilled, 1);
});

test("one asset cannot serve two demands", () => {
  const slots = [{ id: "D1", classes: ["D"] }, { id: "D2", classes: ["D"] }];
  assert.equal(cheapestCompletion({ slots: [slots[0]], assets: [lot("D-ZZALPHA", "D", 5)] }).feasible, true);
  assert.equal(cheapestCompletion({ slots, assets: [lot("D-ZZALPHA", "D", 5)] }).feasible, false);
});
