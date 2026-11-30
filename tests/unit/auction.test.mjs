/* lib/auction.js — the sealed-bid resolver (docs/design.md section 5), plus the
   pieces it stands on: lib/feasibility.js cheapestCompletion and the seeded
   order in lib/draft.js. Fictional ZZ candidates throughout. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveBallot, checkResolution } from "../../lib/auction.js";
import { cheapestCompletion, maximumMatching, slotAccepts } from "../../lib/feasibility.js";
import { seedFrom, makeRng, seededShuffle } from "../../lib/draft.js";
import { NA } from "../../lib/na.js";
import { loadConfigs } from "../../scripts/lib/io.js";

const BASE = loadConfigs();
const CFG = { league: BASE.league, scoring: BASE.scoring };
const withHoldings = (h) => ({ league: { ...BASE.league, holdings: { ...BASE.league.holdings, ...h } }, scoring: BASE.scoring });

const POOL = {
  open_parties: ["D", "R"],
  candidates: [
    { candidate: "D-ZZALPHA", p_lock: 0.2 },   // reserve 20
    { candidate: "D-ZZCHARLIE", p_lock: 0.1 }, // reserve 10
    { candidate: "D-ZZECHO", p_lock: 0.05 },   // reserve 5
    { candidate: "R-ZZBRAVO", p_lock: 0.09 },  // reserve 9
    { candidate: "R-ZZDELTA", p_lock: 0.3 },   // reserve 30
    { candidate: "R-ZZINDIA", p_lock: 0.04 },  // reserve 4
  ],
};
const card = (manager, ...bids) => ({ ballot: 1, manager, bids: bids.map(([candidate, max]) => ({ candidate, max })) });
const run = (cards, wealth, { pool = POOL, cfg = CFG, seed = "seed" } = {}) => {
  const cardMap = Object.fromEntries(cards.map((c) => [c.manager, c]));
  const w = typeof wealth === "number" ? Object.fromEntries(cards.map((c) => [c.manager, wealth])) : wealth;
  const r = resolveBallot({ pool, cards: cardMap, wealth: w, cfg, seed, ballot: 1 });
  assert.deepEqual(checkResolution(r, { pool, cards: cardMap, wealth: w, cfg }), [], "invariants hold");
  return r;
};
const lot = (r, id) => r.lots.find((l) => l.lot_id === id);
const mgr = (r, id) => r.managers.find((m) => m.id === id);

/* ============================================================ pass 1 */

test("SECOND PRICE: the winner pays the runner-up's bid, and the audit says so", () => {
  const r = run([
    card("m4", ["D-ZZALPHA", 24.5], ["R-ZZBRAVO", 9]),
    card("m2", ["D-ZZALPHA", 21], ["R-ZZINDIA", 4]),
  ], 60);
  assert.equal(lot(r, "D-ZZALPHA").winner, "m4");
  assert.equal(lot(r, "D-ZZALPHA").price, 21);
  assert.equal(lot(r, "D-ZZALPHA").second_bid, 21);
  assert.equal(lot(r, "D-ZZALPHA").pass, 1);
  assert.ok(r.audit.includes("m4 won D-ZZALPHA at ƒ21.0 = second bid from m2; m4 bid ƒ24.5"), r.audit.join("\n"));
});

test("a lone bidder pays the reserve, never their own bid", () => {
  const r = run([card("m1", ["D-ZZALPHA", 29.9], ["R-ZZBRAVO", 15])], 60);
  assert.equal(lot(r, "D-ZZALPHA").price, 20);
  assert.equal(lot(r, "R-ZZBRAVO").price, 9);
  assert.match(r.audit[0], /= reserve \(no other valid bid\)/);
});

test("OWN-BID EXCLUSION: a delegate's other entries never set their own price", () => {
  // m1 bids on both lots of a two-lot candidate's party and on others; only m2's
  // bid on the same lot counts as the second price.
  const pool = { open_parties: ["D", "R"], candidates: [{ candidate: "D-ZZALPHA", p_lock: 0.2, lots: 2 }, { candidate: "R-ZZBRAVO", p_lock: 0.09 }] };
  const r = run([card("m1", ["D-ZZALPHA", 30], ["R-ZZBRAVO", 28]), card("m2", ["D-ZZALPHA", 22], ["R-ZZBRAVO", 9])], 60, { pool });
  assert.equal(lot(r, "D-ZZALPHA#1").winner, "m1");
  assert.equal(lot(r, "D-ZZALPHA#1").price, 22, "m2's bid, not m1's own 28 on another lot");
  assert.equal(lot(r, "R-ZZBRAVO").winner, "m1");
  assert.equal(lot(r, "R-ZZBRAVO").price, 9, "m2's 9 is the only other bid on this lot");
});

test("the second price is rounded UP to the tick and capped at the winner's bid", () => {
  const pool = { candidates: [{ candidate: "D-ZZALPHA", p_lock: 0.2005 }, { candidate: "D-ZZECHO", p_lock: 0.05 }] };
  const r = run([card("m1", ["D-ZZALPHA", 21], ["D-ZZECHO", 5])], 60, { pool, cfg: withHoldings({ party_min: 0 }) });
  assert.equal(lot(r, "D-ZZALPHA").reserve, 20.05);
  assert.equal(lot(r, "D-ZZALPHA").price, 20.1);
});

test("MAXBID FEASIBILITY: a bid that would leave no cash for party_min is invalid this iteration, then filled at reserve", () => {
  // m1 has 30. Winning D-ZZALPHA at 28 would leave 2, less than the cheapest R
  // (R-ZZINDIA, 4), so the bid is invalid. m1 wins R-ZZBRAVO first; ALPHA is
  // still invalid at 28 (cash 21) but affordable at its 20 reserve in pass 2.
  const r = run([card("m1", ["D-ZZALPHA", 28], ["R-ZZBRAVO", 9])], 30);
  assert.equal(lot(r, "R-ZZBRAVO").winner, "m1");
  assert.equal(lot(r, "R-ZZBRAVO").pass, 1);
  assert.equal(lot(r, "D-ZZALPHA").winner, "m1");
  assert.equal(lot(r, "D-ZZALPHA").pass, 2);
  assert.equal(lot(r, "D-ZZALPHA").price, 20);
  assert.equal(mgr(r, "m1").cash_left, 1);
  assert.ok(r.audit.some((l) => /m1 filled D-ZZALPHA at reserve ƒ20\.0 \(pass 2/.test(l)));
});

test("an invalid bid is not a second price either", () => {
  // m2 bids 35 on ALPHA but has only 36: winning would leave 1, short of any R.
  // So m2's 35 is invalid and m1 pays the runner-up among VALID bids — the reserve.
  const r = run([card("m1", ["D-ZZALPHA", 25], ["R-ZZINDIA", 4]), card("m2", ["D-ZZALPHA", 35], ["R-ZZINDIA", 4])],
    { m1: 60, m2: 36 }, { seed: "x" });
  assert.equal(lot(r, "D-ZZALPHA").winner, "m1");
  assert.equal(lot(r, "D-ZZALPHA").price, 20);
});

test("PARTY_MIN: a delegate listing only D candidates can take two D stakes but not a third", () => {
  const r = run([card("m6", ["D-ZZALPHA", 25], ["D-ZZCHARLIE", 12], ["D-ZZECHO", 6])], 60);
  assert.deepEqual(mgr(r, "m6").holdings, ["D-ZZALPHA", "D-ZZCHARLIE"], "the third D would leave no room for an R");
  assert.equal(mgr(r, "m6").shortfall, 1);
  assert.ok(r.audit.some((l) => /m6 stays short by 1: .*none in R/.test(l)));
});

test("HOLDINGS.MAX: nobody holds more than the maximum", () => {
  const cfg = withHoldings({ party_min: 0 });
  const r = run([card("m1", ["D-ZZALPHA", 21], ["D-ZZCHARLIE", 11], ["D-ZZECHO", 6], ["R-ZZBRAVO", 10], ["R-ZZINDIA", 5])], 100, { cfg });
  assert.equal(mgr(r, "m1").holdings.length, cfg.league.holdings.max);
  assert.deepEqual(mgr(r, "m1").holdings, ["D-ZZALPHA", "D-ZZCHARLIE", "R-ZZBRAVO"], "highest bids first");
});

test("PASS 2 FILLS ONLY FROM THE DELEGATE'S OWN LIST", () => {
  // m1 lists only D-ZZALPHA and loses it. Cheap unlisted lots remain; m1 gets none.
  const r = run([card("m1", ["D-ZZALPHA", 21]), card("m2", ["D-ZZALPHA", 25], ["R-ZZINDIA", 4])], 60);
  assert.equal(lot(r, "D-ZZALPHA").winner, "m2");
  assert.deepEqual(mgr(r, "m1").holdings, []);
  assert.equal(mgr(r, "m1").cash_left, 60, "the cash carries over");
  assert.equal(mgr(r, "m1").shortfall, 2);
});

test("pass 2 skips an entry that would not reduce the shortfall", () => {
  // m1 holds two D after pass 1 and lists a third D (now affordable only at
  // reserve) plus nothing in R: no fill, because a third D does not help.
  const r = run([card("m1", ["D-ZZALPHA", 21], ["D-ZZCHARLIE", 11], ["D-ZZECHO", 5])], 60);
  assert.equal(mgr(r, "m1").holdings.length, 2);
  assert.ok(r.lots.every((l) => l.pass !== 2));
});

test("TIES: equal bids go to the earlier card rank, then to the seeded order — deterministically", () => {
  // Rank decides regardless of the seed.
  for (const seed of ["a", "b", "c", "d", "e"]) {
    const r = run([card("m1", ["R-ZZBRAVO", 12], ["D-ZZALPHA", 25]), card("m2", ["D-ZZALPHA", 25], ["R-ZZINDIA", 4])], 60, { seed });
    assert.equal(lot(r, "D-ZZALPHA").winner, "m2", `rank 1 beats rank 2 (seed ${seed})`);
    assert.equal(lot(r, "D-ZZALPHA").price, 25, "a tie pays the tied amount");
    assert.ok(r.audit.some((l) => /tie at ƒ25\.0, broken by card rank 1 vs 2/.test(l)));
  }
  // Same rank: the seeded order decides, the same way every time for one seed,
  // and the seed (not the input order) is what matters.
  const winners = new Set();
  for (const seed of ["a", "b", "c", "d", "e", "f", "g", "h"]) {
    const cards = [card("m1", ["D-ZZALPHA", 25], ["R-ZZINDIA", 4]), card("m2", ["D-ZZALPHA", 25], ["R-ZZBRAVO", 9])];
    const once = run(cards, 60, { seed });
    const again = run([...cards].reverse(), 60, { seed });
    assert.deepEqual(once, again, "input order never matters");
    const w = lot(once, "D-ZZALPHA").winner;
    assert.equal(w, once.order.find((id) => id === "m1" || id === "m2"));
    assert.ok(once.audit.some((l) => /broken by the seeded draw/.test(l)));
    winners.add(w);
  }
  assert.equal(winners.size, 2, "different seeds can break the tie differently");
});

test("MULTI-LOT: each lot is its own item and nobody holds two of one candidate", () => {
  const pool = { open_parties: ["D"], candidates: [{ candidate: "D-ZZALPHA", p_lock: 0.2, lots: 2 }, { candidate: "D-ZZECHO", p_lock: 0.05, lots: 3 }] };
  const r = run([
    card("m1", ["D-ZZALPHA", 30], ["D-ZZECHO", 5]),
    card("m2", ["D-ZZALPHA", 25], ["D-ZZECHO", 5]),
    card("m3", ["D-ZZALPHA", 22], ["D-ZZECHO", 5]),
  ], 60, { pool });
  assert.deepEqual([lot(r, "D-ZZALPHA#1").winner, lot(r, "D-ZZALPHA#1").price], ["m1", 25]);
  assert.deepEqual([lot(r, "D-ZZALPHA#2").winner, lot(r, "D-ZZALPHA#2").price], ["m2", 22]);
  assert.equal(mgr(r, "m3").holdings.length, 1);
  assert.match(mgr(r, "m3").holdings[0], /^D-ZZECHO#[123]$/);
  assert.equal(r.lots.filter((l) => l.candidate === "D-ZZECHO" && l.winner).length, 3, "all three ECHO lots sell, one each");
  assert.ok(r.audit.some((l) => l.startsWith("m1 won D-ZZALPHA (lot 1 of 2) at ƒ25.0")));
  for (const m of r.managers) assert.equal(new Set(m.holdings.map((h) => h.split("#")[0])).size, m.holdings.length);
});

test("missing and mismatched cards are empty cards, not errors", () => {
  const r = resolveBallot({
    pool: POOL,
    cards: { m1: { status: "missing", reason: "committed but did not reveal" }, m2: { status: "mismatch", reason: "hash" } },
    wealth: { m1: 60, m2: 60, m3: 60 }, cfg: CFG, seed: "s",
  });
  assert.deepEqual(r.managers.map((m) => [m.id, m.card_status, m.holdings.length, m.cash_left]),
    [["m1", "missing", 0, 60], ["m2", "mismatch", 0, 60], ["m3", "missing", 0, 60]]);
  assert.ok(r.lots.every((l) => l.winner === null));
});

test("a revealed card for the wrong ballot counts as a mismatch", () => {
  const r = resolveBallot({ pool: POOL, cards: { m1: { ...card("m1", ["D-ZZALPHA", 25]), ballot: 2 } }, wealth: { m1: 60 }, cfg: CFG, seed: "s", ballot: 1 });
  assert.equal(r.managers[0].card_status, "mismatch");
  assert.match(r.managers[0].card_note, /ballot 2/);
});

test("A MISSING WEALTH STOPS THE RESOLUTION — NA is never zero", () => {
  assert.throws(() => resolveBallot({ pool: POOL, cards: { m1: card("m1") }, wealth: { m1: NA }, cfg: CFG, seed: "s" }), /no opening wealth/);
  assert.throws(() => resolveBallot({ pool: POOL, cards: { m9: card("m9") }, wealth: {}, cfg: CFG, seed: "s" }), /no opening wealth/);
});

test("dropped bids are reported on the delegate's row", () => {
  const r = run([card("m1", ["D-ZZALPHA", 19.9], ["R-ZZBRAVO", 9.05], ["R-ZZINDIA", 4])], 60);
  assert.deepEqual(mgr(r, "m1").dropped_bids.map((d) => d.rank), [1, 2]);
});

/* ============================================================ property test */

/* Many random leagues, pools and cards from a seeded generator, so a failure is
   reproducible from the scenario number. Every resolution must satisfy the
   design's invariants. */
function scenario(n) {
  const rng = makeRng(seedFrom(`scenario-${n}`));
  const int = (lo, hi) => lo + Math.floor(rng() * (hi - lo + 1));
  const names = ["ALPHA", "BRAVO", "CHARLIE", "DELTA", "ECHO", "FOX", "GOLF", "HOTEL", "INDIA", "JULIET", "KILO", "LIMA", "MIKE", "OSCAR"];
  const nCands = int(3, names.length);
  const candidates = [];
  for (let i = 0; i < nCands; i++) {
    const party = i % 2 === 0 ? "D" : "R";
    candidates.push({ candidate: `${party}-ZZ${names[i]}`, p_lock: int(10, 450) / 1000, lots: int(1, 3) === 3 ? 2 : 1 });
  }
  const pool = { open_parties: rng() < 0.15 ? ["R"] : ["D", "R"], candidates };
  if (pool.open_parties.length === 1) pool.candidates = candidates.filter((c) => c.candidate.startsWith("R"));
  if (pool.candidates.length === 0) pool.candidates = [{ candidate: "R-ZZSOLO", p_lock: 0.2 }];
  const nMgr = int(1, 9);
  const cards = {};
  const wealth = {};
  for (let m = 1; m <= nMgr; m++) {
    const id = `m${m}`;
    wealth[id] = int(50, 900) / 10;
    const r = rng();
    if (r < 0.08) { cards[id] = { status: "missing" }; continue; }
    if (r < 0.12) { cards[id] = { status: "mismatch", reason: "fixture" }; continue; }
    const bids = [];
    for (let k = int(0, 9); k > 0; k--) {
      const c = pool.candidates[int(0, pool.candidates.length - 1)];
      const reserve = Math.round(c.p_lock * 1000) / 10;
      let max = Math.round((reserve + int(-5, 120) / 10) * 10) / 10;
      if (rng() < 0.05) max += 0.05; // off-tick
      if (max <= 0) max = 0.1;
      bids.push({ candidate: c.candidate, max });
    }
    cards[id] = { ballot: 1, manager: id, bids };
  }
  return { pool, cards, wealth, seed: `seed-${n}` };
}

test("PROPERTY: over many seeded random ballots every invariant holds", () => {
  const cfgs = [CFG, withHoldings({ party_min: 0 }), withHoldings({ min: 1, max: 2 }), withHoldings({ min: 3, max: 3, party_min: 1 })];
  const SCENARIOS = 400;
  let awarded = 0;
  let pass2 = 0;
  for (let n = 0; n < SCENARIOS; n++) {
    const s = scenario(n);
    const cfg = cfgs[n % cfgs.length];
    const r = resolveBallot({ ...s, cfg, ballot: 1 });
    const where = `scenario ${n}`;

    // The shared invariant check: spend adds up, cash never negative, never above
    // holdings.max, never two lots of one candidate, never an unlisted candidate,
    // never above the bid, never below reserve.
    assert.deepEqual(checkResolution(r, { ...s, cfg }), [], where);

    for (const l of r.lots) {
      if (l.winner === null) {
        assert.equal(l.price, null, where);
        continue;
      }
      awarded++;
      if (l.pass === 2) {
        pass2++;
        assert.equal(l.price, l.reserve, `${where}: pass 2 is at reserve`);
      } else {
        assert.equal(l.pass, 1, where);
        if (l.second_bid !== null) assert.ok(l.price >= Math.min(l.second_bid, l.price), where);
      }
    }
    for (const m of r.managers) {
      assert.ok(m.cash_left >= 0, `${where}: ${m.id} budget negative`);
      assert.ok(m.holdings.length <= cfg.league.holdings.max, where);
      if (m.card_status !== "revealed") assert.equal(m.holdings.length, 0, where);
    }
    // Every award has exactly one audit line.
    assert.equal(r.audit.filter((a) => / (won|filled) /.test(a)).length, r.lots.filter((l) => l.winner).length, where);
    // Deterministic.
    assert.deepEqual(resolveBallot({ ...s, cfg, ballot: 1 }), r, `${where}: not deterministic`);
  }
  assert.ok(awarded > SCENARIOS, `the generator should produce plenty of awards (got ${awarded})`);
  assert.ok(pass2 > 0, "and some pass-2 fills");
});

/* ============================================================ feasibility */

test("cheapestCompletion finds the cheapest set that fills every slot, exactly", () => {
  const slots = [{ id: "D", classes: ["D"] }, { id: "R", classes: ["R"] }, { id: "ANY", classes: ["D", "R"] }];
  const assets = [
    { id: "D-ZZALPHA", class: "D", cost: 20 }, { id: "D-ZZECHO", class: "D", cost: 5 },
    { id: "R-ZZBRAVO", class: "R", cost: 9 }, { id: "R-ZZINDIA", class: "R", cost: 4 },
  ];
  const c = cheapestCompletion({ slots, assets });
  assert.equal(c.feasible, true);
  assert.equal(c.cost, 5 + 4 + 9);
  assert.deepEqual(c.picks.map((a) => a.id), ["R-ZZINDIA", "D-ZZECHO", "R-ZZBRAVO"]);
});

test("cheapestCompletion: a cheap asset that fits no open slot is skipped, not counted", () => {
  // The two cheapest are both D, but only one D slot exists: greedy-by-cost
  // must not take the second D.
  const slots = [{ id: "D", classes: ["D"] }, { id: "R", classes: ["R"] }];
  const assets = [{ id: "a", class: "D", cost: 1 }, { id: "b", class: "D", cost: 2 }, { id: "c", class: "R", cost: 50 }];
  const c = cheapestCompletion({ slots, assets });
  assert.deepEqual([c.cost, c.picks.map((a) => a.id)], [51, ["a", "c"]]);
});

test("cheapestCompletion reports what cannot be filled, and the cheapest fill of the rest", () => {
  const c = cheapestCompletion({ slots: [{ id: "D", classes: ["D"] }, { id: "R", classes: ["R"] }], assets: [{ id: "a", class: "D", cost: 3 }] });
  assert.deepEqual([c.feasible, c.filled, c.unfilled, c.cost], [false, 1, 1, 3]);
  assert.deepEqual(cheapestCompletion({ slots: [], assets: [] }), { feasible: true, filled: 0, unfilled: 0, cost: 0, picks: [] });
});

test("cheapestCompletion matches brute force on random small instances", () => {
  const rng = makeRng(seedFrom("brute"));
  const classes = ["D", "R"];
  for (let n = 0; n < 200; n++) {
    const slots = Array.from({ length: 1 + Math.floor(rng() * 3) }, (_, i) => {
      const r = rng();
      return { id: `s${i}`, classes: r < 0.33 ? ["D"] : r < 0.66 ? ["R"] : ["D", "R"] };
    });
    const assets = Array.from({ length: Math.floor(rng() * 6) }, (_, i) => ({
      id: `a${i}`, class: classes[Math.floor(rng() * 2)], cost: 1 + Math.floor(rng() * 30),
    }));
    // Brute force: every subset; the best fill count, then the least cost.
    let best = { filled: -1, cost: Infinity };
    for (let mask = 0; mask < 1 << assets.length; mask++) {
      const pick = assets.filter((_, i) => mask & (1 << i));
      const cand = slots.map((s) => pick.map((a, j) => (slotAccepts(s, a) ? j : -1)).filter((j) => j >= 0));
      const filled = maximumMatching(cand, pick.length).filter((m) => m !== -1).length;
      if (filled < pick.length) continue; // every picked asset must be used
      const cost = pick.reduce((t, a) => t + a.cost, 0);
      if (filled > best.filled || (filled === best.filled && cost < best.cost)) best = { filled, cost };
    }
    const got = cheapestCompletion({ slots, assets });
    assert.deepEqual([got.filled, got.cost], [best.filled, best.cost], `instance ${n}`);
  }
});

test("maximum matching finds a perfect matching where greedy would not", () => {
  assert.deepEqual(maximumMatching([[0], [0, 1]], 2), [0, 1]);
  assert.equal(maximumMatching([[0], [0]], 1).filter((m) => m === -1).length, 1);
});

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

/* ============================================================ integration fix */

test("AN UNAFFORDABLE PARTY DOES NOT FREEZE THE AUCTION: cash is reserved only for lots a delegate could buy", () => {
  // A party at its final ballot whose only eligible candidate is a presumptive
  // favourite (reserve ƒ95) nobody can afford. Before the fix, every delegate's
  // cheapest completion included that ƒ95 lot, so maxBid went negative and no
  // lot sold at all. Now the D requirement simply stays unfilled.
  const pool = {
    open_parties: ["D", "R"],
    candidates: [
      { candidate: "D-ZZALPHA", p_lock: 0.95, lots: 2 },
      { candidate: "R-ZZBRAVO", p_lock: 0.3 },
      { candidate: "R-ZZDELTA", p_lock: 0.2 },
      { candidate: "R-ZZINDIA", p_lock: 0.04 },
    ],
  };
  const r = run([
    card("m1", ["R-ZZBRAVO", 32], ["R-ZZINDIA", 5]),
    card("m2", ["R-ZZDELTA", 21], ["R-ZZBRAVO", 30]),
  ], 60, { pool });
  assert.equal(lot(r, "R-ZZBRAVO").winner, "m1");
  assert.equal(lot(r, "R-ZZDELTA").winner, "m2");
  assert.ok(mgr(r, "m1").holdings.length >= 1);
  assert.ok(r.lots.filter((l) => l.candidate === "D-ZZALPHA").every((l) => l.winner === null));
});

/* ---------------- jointly unaffordable sets (review finding) ---------------- */

test("A DELEGATE WHO CAN AFFORD EACH LOT BUT NOT THE WHOLE SET STILL WINS WHAT THEY CAN PAY FOR", () => {
  // Cash 30, card [D 25, R 10]: D alone or R alone is affordable, both together
  // are not. The delegate must not end with nothing.
  const pool = { open_parties: ["D", "R"], candidates: [{ candidate: "D-ZZALPHA", p_lock: 0.25 }, { candidate: "R-ZZBRAVO", p_lock: 0.1 }] };
  const r = run([card("m1", ["D-ZZALPHA", 25], ["R-ZZBRAVO", 10])], 30, { pool });
  assert.equal(mgr(r, "m1").holdings.length, 1, r.audit.join("\n"));
  assert.deepEqual(mgr(r, "m1").holdings, ["D-ZZALPHA"], "the highest valid bid wins first");
  assert.equal(mgr(r, "m1").shortfall, 1);
});

test("VALIDITY IS MONOTONIC IN RESERVES: making a lot cheaper never strips a delegate of every stake", () => {
  const poolAt = (pD) => ({ open_parties: ["D", "R"], candidates: [{ candidate: "D-ZZALPHA", p_lock: pD }, { candidate: "R-ZZBRAVO", p_lock: 0.1 }] });
  const dear = run([card("m1", ["D-ZZALPHA", 31], ["R-ZZBRAVO", 10])], 30, { pool: poolAt(0.31) });
  const cheap = run([card("m1", ["D-ZZALPHA", 25], ["R-ZZBRAVO", 10])], 30, { pool: poolAt(0.25) });
  assert.equal(dear.managers[0].holdings.length, 1);
  assert.ok(cheap.managers[0].holdings.length >= dear.managers[0].holdings.length,
    `cheaper D gave ${cheap.managers[0].holdings.length} stakes, dearer D gave ${dear.managers[0].holdings.length}`);
});

test("A THIN POOL WITH NINE DELEGATES WHO CAN EACH AFFORD ONE LOT: everyone gets one, nobody gets nothing", () => {
  const pool = { open_parties: ["D", "R"], candidates: [{ candidate: "D-ZZALPHA", p_lock: 0.5, lots: 9 }, { candidate: "R-ZZBRAVO", p_lock: 0.4, lots: 9 }] };
  const ids = Array.from({ length: 9 }, (_, i) => `m${i + 1}`);
  const r = run(ids.map((id) => card(id, ["D-ZZALPHA", 50], ["R-ZZBRAVO", 40])), 60, { pool });
  for (const m of r.managers) {
    assert.equal(m.holdings.length, 1, `${m.id}: ${r.audit.join("\n")}`);
    assert.ok(m.holdings[0].startsWith("D-ZZALPHA"), "their first-ranked, highest bid");
  }
});
