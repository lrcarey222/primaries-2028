/* lib/leaderboard.js and lib/awards.js — The Floor's standings and the awards
   (docs/design.md section 12). Fictional ids only. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { rankTeams, coinFlip, standingsOrder } from "../../lib/leaderboard.js";
import { weeklyAwards, seasonAwards, AWARDS } from "../../lib/awards.js";
import { NA } from "../../lib/na.js";
import { CFG, BASE, rosters, score } from "./season-helpers.mjs";

const SEED = "fixture-tiebreak:2028";
const entry = (id, total, h2h_wins = 0, dividends = 0) => ({ id, total, h2h_wins, dividends });

test("the coin flip is in [0, 1), reproducible from the seed and the team id alone", () => {
  const a = coinFlip(SEED, "m1");
  assert.ok(a >= 0 && a < 1);
  assert.equal(coinFlip(SEED, "m1"), a);
  assert.notEqual(coinFlip(SEED, "m2"), a);
  assert.notEqual(coinFlip("another-seed", "m1"), a);
});

test("higher season total ranks first; every team gets a distinct rank", () => {
  const r = rankTeams([entry("m1", 5), entry("m2", 9), entry("m3", -1)], { seed: SEED });
  assert.deepEqual(r.map((e) => [e.id, e.rank]), [["m2", 1], ["m1", 2], ["m3", 3]]);
  assert.equal(r[1].decided_by, "total");
});

test("TIEBREAK 1: more head-to-head wins (a tied matchup counts half)", () => {
  const r = rankTeams([entry("m1", 5, 3), entry("m2", 5, 3.5)], { seed: SEED });
  assert.deepEqual(r.map((e) => e.id), ["m2", "m1"]);
  assert.equal(r[1].decided_by, "h2h_wins");
});

test("TIEBREAK 2: then more dividend points", () => {
  const r = rankTeams([entry("m1", 5, 3, 1.2), entry("m2", 5, 3, 4.8)], { seed: SEED });
  assert.deepEqual([r[0].id, r[1].decided_by], ["m2", "dividends"]);
});

test("TIEBREAK 3: then a seeded coin flip — reproducible and order-independent", () => {
  const teams = ["m1", "m2", "m3", "m4"].map((id) => entry(id, 5, 3, 1));
  const r = rankTeams(teams, { seed: SEED });
  assert.deepEqual(r.map((e) => e.id), [...teams.map((e) => e.id)].sort((a, b) => coinFlip(SEED, a) - coinFlip(SEED, b)));
  assert.deepEqual(rankTeams([...teams].reverse(), { seed: SEED }).map((e) => e.id), r.map((e) => e.id));
  assert.ok(r.slice(1).every((e) => e.decided_by === "coin_flip"));
});

test("a team with an NA total is listed unranked, never ranked as zero", () => {
  const r = rankTeams([entry("m1", NA), entry("m2", -3)], { seed: SEED });
  assert.deepEqual(r.map((e) => [e.id, e.rank, e.needs_adjudication ?? false]), [["m2", 1, false], ["m1", null, true]]);
  assert.deepEqual(standingsOrder(r), ["m2", "m1"]);
});

test("the awards are plain words: High Score, The Gavel, Best Pickup, Best Draft Pick", () => {
  assert.deepEqual(AWARDS.map((a) => a.title), ["High Score", "The Gavel", "Best Pickup", "Best Draft Pick"]);
});

test("AN AWARD NOBODY EARNED IS EMPTY, NOT GIVEN TO THE LEAST-BAD ENTRY", () => {
  // Every price falls: no stint made points, so neither season pick award has a winner.
  const s = score({ n: 1, prices: { 1: Object.fromEntries(Object.values(BASE).flat().map((c) => [c, 0.05])) } });
  const season = seasonAwards({ season: s, scoring: CFG.scoring });
  assert.equal(season.find((a) => a.award === "best_draft_pick").empty, true);
  assert.equal(season.find((a) => a.award === "best_pickup").empty, true);
  assert.equal(season.find((a) => a.award === "the_gavel").empty, true, "the season is not over");
  const hs = weeklyAwards({ week: s.weeks[0] })[0];
  assert.equal(hs.empty, false, "the week's high score exists even when every score is negative");
  assert.equal(hs.value, -2500);
});

test("a week whose scores are all NA has no High Score", () => {
  const nas = Object.fromEntries(Object.values(BASE).flat().map((c) => [c, null]));
  const s = score({ n: 1, prices: { 1: nas } });
  assert.equal(weeklyAwards({ week: s.weeks[0] })[0].empty, true);
});

test("each award cites the ledger rows it rests on", () => {
  const added = { ...BASE, m2: ["D-ZZKILO", "D-ZZDELTA", "R-ZZCHARLIE", "R-ZZDELTA", "R-ZZINDIA"] };
  const s = score({ n: 2, prices: { 2: { "D-ZZKILO": 0.3 } }, rosterDocs: { 1: rosters(1), 2: rosters(2, added, { "D-ZZKILO": [2, "waiver"] }) } });
  const pickup = seasonAwards({ season: s, scoring: CFG.scoring }).find((a) => a.award === "best_pickup");
  assert.deepEqual(pickup.winners[0].rows, ["w02:m2:D-ZZKILO:move"]);
  const hs = weeklyAwards({ week: s.weeks[1] })[0];
  assert.deepEqual(hs.winners.map((w) => w.team), ["m2"]);
  assert.ok(hs.winners[0].rows.includes("w02:m2:D-ZZKILO:move"));
});
