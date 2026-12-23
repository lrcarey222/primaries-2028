/* lib/schedule.js — the head-to-head round robin (docs/design.md section 10). */
import { test } from "node:test";
import assert from "node:assert/strict";
import { roundPoints, opponentPrecision, formatPoints } from "../../lib/points.js";
import { isNA, NA } from "../../lib/na.js";
import { roundRobin, roundsPerCycle, matchupsForWeek, scheduleFor, median, compareScores, h2hRows, BYE, MEDIAN } from "../../lib/schedule.js";
import { loadConfigs } from "../../scripts/lib/io.js";

const CFG = loadConfigs();
const SEED = "fixture-schedule";
const teamsOf = (m) => Array.from({ length: m }, (_, i) => `m${i + 1}`);
const pairKey = (a, b) => [a, b].sort().join("|");

test("rounds per cycle: M - 1 for an even league, M (one bye a round) for an odd one", () => {
  assert.equal(roundsPerCycle(4), 3);
  assert.equal(roundsPerCycle(8), 7);
  assert.equal(roundsPerCycle(5), 5);
  assert.equal(roundsPerCycle(14), 13);
  assert.throws(() => roundsPerCycle(1), /at least two teams/);
});

for (const m of [4, 7, 8, 14]) {
  test(`CIRCLE METHOD, ${m} teams: every pair meets exactly once per cycle, every team plays once a round`, () => {
    const teams = teamsOf(m);
    const rounds = roundRobin({ teams, seed: SEED, cycle: 0 });
    assert.equal(rounds.length, roundsPerCycle(m));
    const met = new Map();
    for (const round of rounds) {
      const seen = round.flat();
      assert.equal(new Set(seen).size, seen.length, "nobody plays twice in a round");
      assert.equal(seen.filter((t) => t !== BYE).length, m, "everybody plays (or has the bye) each round");
      for (const [a, b] of round) if (a !== BYE && b !== BYE) met.set(pairKey(a, b), (met.get(pairKey(a, b)) ?? 0) + 1);
    }
    assert.equal(met.size, (m * (m - 1)) / 2, "every pair");
    assert.ok([...met.values()].every((n) => n === 1), "exactly once");
    if (m % 2) {
      const byes = rounds.map((r) => r.find((p) => p.includes(BYE)).find((t) => t !== BYE));
      assert.equal(new Set(byes).size, m, "each team has the bye once a cycle");
    }
  });
}

test("the schedule is deterministic from the seed and the teams, and each cycle reshuffles", () => {
  const teams = teamsOf(8);
  assert.deepEqual(roundRobin({ teams, seed: SEED, cycle: 0 }), roundRobin({ teams: [...teams].reverse(), seed: SEED, cycle: 0 }), "input order does not matter");
  assert.notDeepEqual(roundRobin({ teams, seed: SEED, cycle: 0 }), roundRobin({ teams, seed: SEED, cycle: 1 }), "a new cycle is a new shuffle");
  assert.notDeepEqual(roundRobin({ teams, seed: SEED, cycle: 0 }), roundRobin({ teams, seed: "another seed", cycle: 0 }));
});

test("week k uses cycle floor((k-1)/R), round (k-1) mod R", () => {
  const teams = teamsOf(4);
  const w1 = matchupsForWeek(1, { teams, seed: SEED });
  const w4 = matchupsForWeek(4, { teams, seed: SEED });
  assert.deepEqual([w1.cycle, w1.round, w4.cycle, w4.round], [0, 0, 1, 0]);
  const cycle = roundRobin({ teams, seed: SEED, cycle: 1 })[0].map((p) => [...p].sort());
  assert.deepEqual(w4.pairs.map((p) => pairKey(...p)).sort(), cycle.map((p) => pairKey(...p)).sort());
  assert.equal(w1.bye, null);
  assert.equal(matchupsForWeek(2, { teams: teamsOf(5), seed: SEED }).pairs.length, 2);
  assert.ok(matchupsForWeek(2, { teams: teamsOf(5), seed: SEED }).bye);
  assert.equal(scheduleFor({ teams, seed: SEED, from: 3, to: 6 }).length, 4, "The Floor can show the coming weeks");
  assert.throws(() => matchupsForWeek(0, { teams, seed: SEED }), /week 1/);
});

test("median: the middle value, or the mean of the middle two; NA if any score is NA", () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 3, 2]), 2.5);
  assert.ok(isNA(median([1, NA, 3])));
  assert.ok(isNA(median([])));
});

test("scores are compared at the points precision: 3.40 and 3.4000001 are a tie", () => {
  assert.equal(compareScores(3.4, 3.4000001, 0.1), "tie");
  assert.equal(compareScores(3.5, 3.4, 0.1), "win");
  assert.equal(compareScores(-1, 0, 0.1), "loss");
});

test("H2H ROWS: win = the bonus, a TIE SPLITS IT, a loss 0; zero rows are written", () => {
  const matchups = { k: 3, pairs: [["m1", "m2"], ["m3", "m4"]], bye: null };
  const rows = h2hRows({ k: 3, matchups, scores: { m1: 500, m2: 210, m3: 120, m4: 120 }, winBonus: CFG.scoring.h2h.win_bonus, precision: CFG.scoring.points.precision, scoringVersion: "x" });
  const by = Object.fromEntries(rows.map((r) => [r.team, r]));
  assert.deepEqual(rows.map((r) => r.id), ["w03:m1:_:h2h", "w03:m2:_:h2h", "w03:m3:_:h2h", "w03:m4:_:h2h"]);
  const B = CFG.scoring.h2h.win_bonus;
  const half = roundPoints(B / 2, CFG.scoring.points.precision);
  assert.equal(half * 2, B, "the configured bonus splits exactly at the points precision");
  assert.deepEqual([by.m1.value, by.m2.value, by.m3.value, by.m4.value], [B, 0, half, half]);
  assert.deepEqual(by.m1.inputs, { opponent: "m2", score: 500, opponent_score: 210, result: "win", win_bonus: B, gap: null });
  assert.equal(by.m2.inputs.result, "loss");
  assert.equal(by.m3.inputs.result, "tie");
});

test("H2H AT x100 (the Chair, 2026-12-08): a win is worth 260 whole points, a tie 130 each; a bye median can sit on a half point", () => {
  assert.deepEqual([CFG.scoring.h2h.win_bonus, CFG.scoring.points.precision], [260, 1], "2.6 on the old scale, x 100");
  const P = CFG.scoring.points.precision;
  const W = CFG.scoring.h2h.win_bonus;
  const rows = h2hRows({ k: 4, matchups: { k: 4, pairs: [["m1", "m2"], ["m3", "m4"]], bye: null }, scores: { m1: 340, m2: 330, m3: 120, m4: 120 }, winBonus: W, precision: P });
  assert.deepEqual(rows.map((r) => [r.team, r.inputs.result, r.value]), [["m1", "win", 260], ["m2", "loss", 0], ["m3", "tie", 130], ["m4", "tie", 130]]);
  // Five teams: the bye team (106) against the median of 100, 105, 110, 120 = 107.5, and of 90, 105, 106, 120 = 105.5.
  const bye = (scores) => h2hRows({ k: 4, matchups: { k: 4, pairs: [["m1", "m2"], ["m3", "m4"]], bye: "m5" }, scores, winBonus: W, precision: P }).find((r) => r.team === "m5");
  const below = bye({ m1: 100, m2: 105, m3: 110, m4: 120, m5: 106 });
  assert.deepEqual([below.inputs.opponent_score, below.inputs.result, below.value], [107.5, "loss", 0]);
  const above = bye({ m1: 90, m2: 105, m3: 106, m4: 120, m5: 106 });
  assert.deepEqual([above.inputs.opponent_score, above.inputs.result, above.value], [105.5, "win", 260], "106 beats 105.5: never rounded into a tie");
  assert.equal(formatPoints(105.5, opponentPrecision(105.5, P)), "+105.5");
  assert.equal(formatPoints(106, opponentPrecision(106, P)), "+106", "an on-grid median shows whole points");
});

test("THE BYE: with an odd league the bye team is compared with the median of the other teams' week scores", () => {
  const matchups = { k: 1, pairs: [["m1", "m2"], ["m3", "m4"]], bye: "m5" };
  const scores = { m1: 1, m2: 2, m3: 3, m4: 4, m5: 2.6 };
  const above = h2hRows({ k: 1, matchups, scores, winBonus: 2.4, precision: 0.1 }).find((r) => r.team === "m5");
  assert.deepEqual([above.inputs.opponent, above.inputs.opponent_score, above.value], [MEDIAN, 2.5, 2.4], "median of 1,2,3,4 is 2.5: above it wins");
  const equal = h2hRows({ k: 1, matchups, scores: { ...scores, m5: 2.5 }, winBonus: 2.4, precision: 0.1 }).find((r) => r.team === "m5");
  assert.equal(equal.value, 1.2, "equal to the median: half");
  const below = h2hRows({ k: 1, matchups, scores: { ...scores, m5: 2.4 }, winBonus: 2.4, precision: 0.1 }).find((r) => r.team === "m5");
  assert.equal(below.value, 0);
});

test("THE BYE is compared with the EXACT median: a .x5 median is not rounded into a tie, whatever the sign", () => {
  const matchups = { k: 2, pairs: [["m1", "m2"], ["m3", "m4"]], bye: "m5" };
  const up = h2hRows({ k: 2, matchups, scores: { m1: 0.9, m2: 1.0, m3: 1.1, m4: 1.2, m5: 1.1 }, winBonus: 2.6, precision: 0.1 }).find((r) => r.team === "m5");
  assert.deepEqual([up.inputs.result, up.value, up.inputs.opponent_score], ["win", 2.6, 1.05], "1.1 beats a median of 1.05");
  const down = h2hRows({ k: 2, matchups, scores: { m1: -0.9, m2: -1.0, m3: -1.1, m4: -1.2, m5: -1.1 }, winBonus: 2.6, precision: 0.1 }).find((r) => r.team === "m5");
  assert.deepEqual([down.inputs.result, down.value, down.inputs.opponent_score], ["loss", 0, -1.05], "-1.1 is below a median of -1.05");
  const dust = h2hRows({ k: 2, matchups, scores: { m1: 0.1, m2: 0.2, m3: 0.3, m4: 0.4, m5: 0.3 }, winBonus: 2.6, precision: 0.1 }).find((r) => r.team === "m5");
  assert.equal(dust.inputs.result, "win", "float dust in (0.2 + 0.3) / 2 does not decide it");
  assert.equal(compareScores(1.1, 1.05, 0.1, 0.05), "win");
  assert.equal(compareScores(1.0, 1.05, 0.1, 0.05), "loss");
  assert.equal(compareScores(1.1, 1.05, 0.1), "tie", "team-vs-team precision would have tied it");
  // Shown unrounded too, so a page never reads "1.1 v 1.1: win".
  assert.equal(formatPoints(1.05, opponentPrecision(1.05, 0.1)), "+1.05");
  assert.equal(formatPoints(1.1, opponentPrecision(1.1, 0.1)), "+1.1", "an on-grid median keeps one decimal");
  assert.equal(opponentPrecision(NA, 0.1), 0.1);
});

test("NA: a matchup with an NA week score (or an NA in the bye's median) has NA bonus rows", () => {
  const rows = h2hRows({ k: 1, matchups: { k: 1, pairs: [["m1", "m2"]], bye: "m3" }, scores: { m1: NA, m2: 1, m3: 2 }, winBonus: 2.4, precision: 0.1 });
  assert.ok(rows.every((r) => isNA(r.value) && r.needs_adjudication), "m1-m2 is NA, and m1 sits in m3's median");
});

test("config: the bonus is a multiple of 2 x the points precision, so a tie splits it exactly", () => {
  const halves = CFG.scoring.h2h.win_bonus / (2 * CFG.scoring.points.precision);
  assert.ok(Math.abs(halves - Math.round(halves)) < 1e-9);
});
