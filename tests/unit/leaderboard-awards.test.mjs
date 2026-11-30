/* THE FLOOR's ranking (design section 7 tiebreaks) and the awards.
   Awards are checked on the season-basic fixture (see economy.test.mjs for the
   hand-worked numbers) and on small synthetic outcome lists for the empty cases. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { loadConfigs, paths } from "../../scripts/lib/io.js";
import { loadSeason, bidContests } from "../../scripts/lib/league.js";
import { buildBallots } from "../../lib/calendar.js";
import { NA } from "../../lib/na.js";
import { scoreSeason, lotOutcomes, delegateMetrics } from "../../lib/economy.js";
import { rankDelegates, coinFlip } from "../../lib/leaderboard.js";
import { ballotAwards, seasonAwards, BALLOT_AWARDS } from "../../lib/awards.js";

const CFG = loadConfigs();
/* The season-basic fixture was worked by hand at a starting wealth of ƒ60 (the
   value before the Chair raised economy.starting_wealth to 100 on 2026-11-30).
   The tests pin it, so its outcomes stay checkable. */
const FIXTURE_STARTING_WEALTH = 60;
const SCORING = { ...CFG.scoring, economy: { ...CFG.scoring.economy, starting_wealth: FIXTURE_STARTING_WEALTH } };
const DIR = paths.fixtures("league", "season-basic");
const LOADED = loadSeason({ dir: DIR });
const LEAGUE4 = {
  ...CFG.league,
  calendar: { ...CFG.league.calendar, ballots: CFG.league.calendar.ballots.slice(0, 4).map((b, i) => (i === 3 ? { ...b, parties: ["D", "R"] } : b)) },
};
const run = (opts = {}) => scoreSeason({
  scoring: SCORING, league: LEAGUE4, calendar: buildBallots(LEAGUE4.calendar), managers: LOADED.managers,
  ballots: LOADED.ballots, locks: LOADED.locks, overrides: LOADED.overrides, results: LOADED.results.nominees, rollCall: true, ...opts,
});
const SEED = "test-seed";
const entry = (id, score, premiums_paid, best_ballot_gain) => ({ id, name: id, score, premiums_paid, best_ballot_gain });

/* ------------------------------------------------------------ leaderboard */

test("higher score ranks first", () => {
  const board = rankDelegates([entry("m1", 50, 0, 1), entry("m2", 80, 9, 1), entry("m3", 60, 0, 1)], { seed: SEED });
  assert.deepEqual(board.map((e) => [e.rank, e.id]), [[1, "m2"], [2, "m3"], [3, "m1"]]);
  assert.deepEqual(board.map((e) => e.decided_by), [null, "score", "score"]);
});

test("TIEBREAK 1: on equal scores, smaller total premiums paid ranks first", () => {
  const board = rankDelegates([entry("m1", 70, 4.5, 9), entry("m2", 70, 1, 2)], { seed: SEED });
  assert.deepEqual(board.map((e) => e.id), ["m2", "m1"]);
  assert.equal(board[1].decided_by, "premiums");
});

test("TIEBREAK 2: then the best single-ballot gain", () => {
  const board = rankDelegates([entry("m1", 70, 1, 3), entry("m2", 70, 1, 12), entry("m3", 70, 1, null)], { seed: SEED });
  assert.deepEqual(board.map((e) => e.id), ["m2", "m1", "m3"], "no gain at all ranks below any gain");
  assert.equal(board[1].decided_by, "best_gain");
});

test("TIEBREAK 3: then a seeded coin flip by manager id — reproducible and order-independent", () => {
  const tied = [entry("m1", 70, 1, 3), entry("m2", 70, 1, 3), entry("m3", 70, 1, 3), entry("m4", 70, 1, 3)];
  const a = rankDelegates(tied, { seed: SEED }).map((e) => e.id);
  const b = rankDelegates([...tied].reverse(), { seed: SEED }).map((e) => e.id);
  assert.deepEqual(a, b);
  const expected = [...tied].sort((x, y) => coinFlip(SEED, x.id) - coinFlip(SEED, y.id)).map((e) => e.id);
  assert.deepEqual(a, expected);
  assert.ok(rankDelegates(tied, { seed: SEED }).slice(1).every((e) => e.decided_by === "coin_flip"));
  const flips = new Set(["s1", "s2", "s3", "s4", "s5"].map((s) => rankDelegates(tied, { seed: s }).map((e) => e.id).join()));
  assert.ok(flips.size > 1, "the seed matters");
});

test("a delegate with an NA score is listed unranked, never ranked as zero", () => {
  const board = rankDelegates([entry("m1", NA, 0, 0), entry("m2", 5, 0, 0)], { seed: SEED });
  assert.deepEqual(board.map((e) => [e.id, e.rank]), [["m2", 1], ["m1", null]]);
  assert.equal(board[1].needs_adjudication, true);
});

test("the fixture season's final board: cash plus settled lots", () => {
  const s = run();
  const board = rankDelegates(delegateMetrics(s, LOADED.managers), { seed: SEED });
  assert.deepEqual(board.map((e) => [e.rank, e.id, e.score]), [[1, "m1", 139.5], [2, "m2", 111], [3, "m3", 53]]);
});

/* ------------------------------------------------------------ ballot awards */

const byId = (awards) => Object.fromEntries(awards.map((a) => [a.award, a]));
const who = (a) => a.winners.map((w) => `${w.manager ?? ""}:${w.candidate ?? ""}`);

test("ballot 1's awards on the fixture, each citing its rows", () => {
  const s = run();
  const contests = bidContests(1, LOADED.ballots[1], { dir: DIR });
  const a = byId(ballotAwards({ ballot: 1, outcomes: lotOutcomes(s), contests, scoring: SCORING }));
  assert.deepEqual(BALLOT_AWARDS.map((x) => x.id), Object.keys(a));

  assert.deepEqual([who(a.kingmaker), a.kingmaker.value], [["m2:R-ZZDELTA"], 6]);
  assert.deepEqual(a.kingmaker.winners[0].rows, ["b02:m2:R-ZZDELTA:mark", "b02:m2:R-ZZDELTA:premium"]);
  assert.deepEqual(a.kingmaker.winners[0].lots, ["b01-R-ZZDELTA-1"]);

  assert.deepEqual([who(a.buyers_remorse), a.buyers_remorse.value], [["m3:D-ZZCHARLIE"], 1]);
  // Dark horse: reserve under 0.05 x 100 = 5.0. D-ZZECHO (3.0) qualifies; R-ZZFOXTROT (5.0) does not.
  assert.deepEqual([who(a.dark_horse), a.dark_horse.value], [["m2:D-ZZECHO"], 5]);
  assert.deepEqual([who(a.floor_fight), a.floor_fight.value], [[":D-ZZCHARLIE"], 3]);
});

test("AN AWARD NOBODY EARNED IS EMPTY, NOT GIVEN TO THE LEAST-BAD ENTRY", () => {
  const losing = [
    { ballot: 2, manager: "m1", candidate: "D-ZZALPHA", reserve: 30, premium: 0, gain: -4, net: -4, rows: ["r1"], voided: false },
    { ballot: 2, manager: "m2", candidate: "R-ZZBRAVO", reserve: 2, premium: 0, gain: -1, net: -1, rows: ["r2"], voided: false },
  ];
  const a = byId(ballotAwards({ ballot: 2, outcomes: losing, contests: [{ ballot: 2, candidate: "D-ZZALPHA", bids: 1 }], scoring: SCORING }));
  assert.equal(a.kingmaker.empty, true);
  assert.equal(a.kingmaker.winners.length, 0);
  assert.equal(a.buyers_remorse.empty, true, "no premium was paid");
  assert.equal(a.dark_horse.empty, true, "the long shot lost money");
  assert.equal(a.floor_fight.empty, true, "one bid is not a fight");
  assert.match(a.floor_fight.why, /2 or more/);
});

test("a gain that is still NA (or awaiting a result) wins nothing", () => {
  const pending = [{ ballot: 3, manager: "m1", candidate: "D-ZZALPHA", reserve: 2, premium: 0, gain: NA, net: NA, rows: ["r"], voided: false }];
  const a = byId(ballotAwards({ ballot: 3, outcomes: pending, scoring: SCORING }));
  assert.equal(a.kingmaker.empty, true);
  assert.equal(a.dark_horse.empty, true);
});

test("ties share an award", () => {
  const tie = [
    { ballot: 2, manager: "m1", candidate: "D-ZZALPHA", reserve: 30, premium: 0, gain: 4, net: 4, rows: ["r1"], voided: false },
    { ballot: 2, manager: "m2", candidate: "R-ZZBRAVO", reserve: 30, premium: 0, gain: 4, net: 4, rows: ["r2"], voided: false },
  ];
  assert.deepEqual(who(byId(ballotAwards({ ballot: 2, outcomes: tie, scoring: SCORING })).kingmaker), ["m1:D-ZZALPHA", "m2:R-ZZBRAVO"]);
});

test("bid counts come from the ballot record when present, else from accepted reveals", () => {
  const counts = bidContests(1, LOADED.ballots[1], { dir: DIR });
  assert.equal(counts.find((c) => c.candidate === "D-ZZCHARLIE").bids, 3);
  const noCounts = { managers: [{ id: "m1", card_status: "revealed" }], lots: [{ lot_id: "x", candidate: "D-ZZALPHA" }] };
  assert.equal(bidContests(1, noCounts, { dir: DIR })[0].bids, 0, "no reveal files: zero, never invented");
});

/* ------------------------------------------------------------ season awards */

test("season awards and THE GAVEL once both parties have settled", () => {
  const s = run();
  const board = rankDelegates(delegateMetrics(s, LOADED.managers), { seed: SEED });
  const contests = [1, 2, 3, 4].flatMap((n) => bidContests(n, LOADED.ballots[n], { dir: DIR }));
  const a = byId(seasonAwards({ outcomes: lotOutcomes(s), contests, leaderboard: board, final: s.final, rows: { m1: ["b05:m1:_:x"] }, scoring: SCORING }));
  assert.deepEqual([who(a.kingmaker), a.kingmaker.value], [["m1:D-ZZALPHA"], 68]);
  assert.equal(a.kingmaker.winners[0].ballot, 2);
  assert.deepEqual(who(a.buyers_remorse).sort(), ["m1:R-ZZBRAVO", "m2:D-ZZCHARLIE", "m3:D-ZZCHARLIE"]);
  assert.equal(a.the_gavel.empty, false);
  assert.equal(a.the_gavel.winners[0].manager, "m1");
  assert.equal(a.the_gavel.value, 139.5);
  assert.deepEqual(a.the_gavel.winners[0].rows, ["b05:m1:_:x"]);
});

test("The Gavel stays empty until the Roll Call is complete", () => {
  const s = run({ results: LOADED.results.nominees.filter((n) => n.party === "D") });
  const board = rankDelegates(delegateMetrics(s, LOADED.managers), { seed: SEED });
  const gavel = seasonAwards({ outcomes: lotOutcomes(s), leaderboard: board, final: s.final, scoring: SCORING }).find((x) => x.award === "the_gavel");
  assert.equal(gavel.empty, true);
  assert.match(gavel.why, /Roll Call/);
  const mid = seasonAwards({ outcomes: [], leaderboard: [], final: null, scoring: SCORING }).find((x) => x.award === "the_gavel");
  assert.equal(mid.empty, true);
});
