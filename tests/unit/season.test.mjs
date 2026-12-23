/* lib/season.js — the points engine (docs/design.md sections 7, 10, 11, 12).
   Synthetic four-team seasons on the real calendar (tests/unit/season-helpers.mjs);
   fictional ZZ ids only. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { isNA } from "../../lib/na.js";
import { makeRow, contribution, normaliseLock, ledgerDrift, buildState, weekScores, ROW_KINDS } from "../../lib/season.js";
import { rankTeams, standingsOrder, coinFlip } from "../../lib/leaderboard.js";
import { weeklyAwards, seasonAwards, stints } from "../../lib/awards.js";
import { matchupsForWeek } from "../../lib/schedule.js";
import { movePoints, roundPoints, formatPoints } from "../../lib/points.js";
import { sweepPayout, earlySweepPayout } from "../../lib/dividends.js";
import {
  CFG, BASE, TEAMS, rosters, sameRosters, locks, lockDoc, score, allRows, rowById, errorsOf,
} from "./season-helpers.mjs";

/* The configured head-to-head bonus (calibrated, so never pinned here) and its exact half. */
const B = CFG.scoring.h2h.win_bonus;
const P = CFG.scoring.points.precision;
const r1 = (v) => Math.round(v / P) * P;
const at1 = (v) => Number(r1(v).toFixed(6));

const ruling = (id, target, kind, value, extra = {}) => ({
  id, kind, target, value, source: "fixture: venue page", reason: "fixture ruling for the test", ruled_by: "the-chair", ruled_at: "2027-01-20T10:00", ...extra,
});

/* ------------------------------------------------------------ rows */

test("row ids are wNN:<team>:<candidate|_>:<kind>, values rounded to the points precision; NA needs adjudication", () => {
  const r = makeRow({ week: 4, team: "m3", candidate: "D-ZZALPHA", kind: "move", value: 3.4000000001, precision: 0.1, scoringVersion: "0.1.0" });
  assert.equal(r.id, "w04:m3:D-ZZALPHA:move");
  assert.equal(r.value, 3.4);
  assert.equal(r.needs_adjudication, false);
  const na = makeRow({ week: 4, team: "m3", kind: "h2h", value: Number.NaN, precision: 0.1 });
  assert.equal(na.id, "w04:m3:_:h2h");
  assert.ok(isNA(na.value) && na.needs_adjudication);
  assert.equal(makeRow({ week: 1, team: "m1", kind: "move", value: -0.00001, precision: 0.1 }).value, 0, "-0 is 0");
  assert.equal(contribution({ value: 5, voided: true }), 0);
  assert.ok(isNA(contribution({ value: Number.NaN })));
  assert.deepEqual([...ROW_KINDS], ["move", "dividend", "dividend_adjustment", "h2h", "manual_award"]);
});

/* ------------------------------------------------------------ moves */

test("MOVES: 10,000 x the weekly price change, in whole points — ups plus, downs minus (+340, -230)", () => {
  const s = score({ n: 2, prices: { 1: { "D-ZZALPHA": 0.254 }, 0: { "D-ZZALPHA": 0.22 }, 2: { "D-ZZALPHA": 0.231 } } });
  assert.deepEqual(errorsOf(s), []);
  assert.equal(rowById(s, "w01:m1:D-ZZALPHA:move").value, 340, "0.220 -> 0.254");
  assert.equal(rowById(s, "w02:m1:D-ZZALPHA:move").value, -230, "0.254 -> 0.231");
  assert.equal(rowById(s, "w01:m1:D-ZZBRAVO:move").value, 0, "no change, no points");
  assert.equal(s.weeks[0].scores.m1, 340);
  assert.equal(s.weeks[1].scores.m1, -230);
  assert.equal(allRows(s).filter((r) => r.kind === "move" && r.week === 1).length, 20, "one row per rostered candidate");
  assert.ok(!allRows(s).some((r) => r.candidate === "D-ZZKILO"), "free agents score for nobody");
});

test("POINTS x100 (the Chair, 2026-12-08): a 0.003 move is 30 whole points; every points figure scaled with it", () => {
  const pts = CFG.scoring.points;
  assert.deepEqual(pts, { scale: 10000, precision: 1 });
  assert.equal(movePoints(0.2, 0.203, pts), 30, "a 0.3 percentage-point move earns 30 points, not 0.3");
  assert.equal(movePoints(0.203, 0.2, pts), -30);
  assert.equal(movePoints(0.22, 0.254, pts), 340);
  assert.equal(movePoints(0.001, 0.002, pts), 10, "the smallest move on the 0.001 price grid is 10 points");
  // Off-grid inputs (a ruling, a test) round to WHOLE points, half away from zero.
  assert.equal(movePoints(0.2, 0.20304, pts), 30, "30.4 -> 30");
  assert.equal(movePoints(0.2, 0.20305, pts), 31, "30.5 -> 31");
  assert.equal(movePoints(0.20305, 0.2, pts), -31, "-30.5 -> -31");
  assert.equal(roundPoints(0.4, pts.precision), 0);
  assert.equal(Object.is(roundPoints(-0.4, pts.precision), -0), false, "-0 is 0");
  assert.equal(formatPoints(1234, pts.precision), "+1,234", "whole points, thousands separated");
  // In a season: 0.100 -> 0.103 for D-ZZALPHA.
  const s = score({ n: 1, prices: { 1: { "D-ZZALPHA": 0.103 } } });
  assert.equal(rowById(s, "w01:m1:D-ZZALPHA:move").value, 30);
  // Every other points figure is x100 too, so the balance is unchanged.
  assert.equal(B, 260, "h2h.win_bonus 2.6 -> 260 (a tie: 130 each)");
  assert.equal(roundPoints(B / 2, P), 130);
  assert.equal(sweepPayout(CFG.scoring), 5000, "a season-long dividend sweep: 50 -> 5,000");
  assert.equal(earlySweepPayout(CFG.scoring), 500, "an early-state sweep: 5 -> 500");
  assert.equal(movePoints(0.62, CFG.scoring.endgame.settlement_prices.nominee, pts), 3800, "settlement: a nominee at 0.62 scores +3,800 (was +38.0)");
});

test("A TRADE MID-SEASON SPLITS THE POINTS: each team keeps what the candidate scored while on its roster", () => {
  // D-ZZALPHA <-> D-ZZCHARLIE traded at lock 1: on m2 from week 2.
  const traded = { ...BASE, m1: ["D-ZZCHARLIE", "D-ZZBRAVO", "R-ZZALPHA", "R-ZZBRAVO", "D-ZZINDIA"], m2: ["D-ZZALPHA", "D-ZZDELTA", "R-ZZCHARLIE", "R-ZZDELTA", "R-ZZINDIA"] };
  const since = { "D-ZZALPHA": [2, "trade"], "D-ZZCHARLIE": [2, "trade"] };
  const s = score({
    n: 2,
    prices: { 1: { "D-ZZALPHA": 0.15 }, 2: { "D-ZZALPHA": 0.18 } },
    rosterDocs: { 1: rosters(1), 2: rosters(2, traded, since) },
  });
  assert.deepEqual(errorsOf(s), []);
  assert.equal(rowById(s, "w01:m1:D-ZZALPHA:move").value, 500, "week 1 (0.10 -> 0.15) stays with m1");
  assert.equal(rowById(s, "w02:m2:D-ZZALPHA:move").value, 300, "week 2 (0.15 -> 0.18) goes to m2, from the lock-1 price onward");
  assert.equal(rowById(s, "w02:m1:D-ZZALPHA:move"), undefined);
  assert.equal(rowById(s, "w02:m2:D-ZZALPHA:move").inputs.via, "trade");
  assert.equal(s.totals.m1.moves, 500);
  assert.equal(s.totals.m2.moves, 300);
});

test("A WAIVER ADD SCORES FROM THE LOCK THAT PROCESSED IT: the rise before it stays unscored by the new team", () => {
  // D-ZZKILO (a free agent) jumps in week 1; m3 adds it at lock 1, dropping D-ZZJULIET.
  const added = { ...BASE, m3: ["D-ZZECHO", "D-ZZFOXTROT", "R-ZZECHO", "R-ZZFOXTROT", "D-ZZKILO"] };
  const s = score({
    n: 2,
    prices: { 1: { "D-ZZKILO": 0.3, "D-ZZJULIET": 0.05 }, 2: { "D-ZZKILO": 0.32, "D-ZZJULIET": 0.01 } },
    rosterDocs: { 1: rosters(1), 2: rosters(2, added, { "D-ZZKILO": [2, "waiver"] }) },
  });
  assert.equal(rowById(s, "w01:m3:D-ZZKILO:move"), undefined, "a free agent's week-1 jump scores for nobody");
  assert.equal(rowById(s, "w02:m3:D-ZZKILO:move").value, 200, "0.30 -> 0.32 from the lock-1 price");
  assert.equal(rowById(s, "w01:m3:D-ZZJULIET:move").value, -500, "the dropping team keeps what the dropped candidate scored through week 1");
  assert.equal(rowById(s, "w02:m3:D-ZZJULIET:move"), undefined, "and nothing after");
});

test("NA: a missing price makes the move NA (needs_adjudication), the team's total NA and unranked — never 0", () => {
  const s = score({ n: 1, prices: { 1: { "R-ZZGOLF": null } } });
  const r = rowById(s, "w01:m4:R-ZZGOLF:move");
  assert.ok(isNA(r.value));
  assert.equal(r.needs_adjudication, true);
  assert.match(r.inputs.gap, /no price for R-ZZGOLF at lock 1/);
  assert.ok(isNA(s.weeks[0].scores.m4));
  assert.ok(isNA(s.totals.m4.total));
  const m4 = s.standings.find((e) => e.id === "m4");
  assert.equal(m4.rank, null);
  assert.equal(s.standings[s.standings.length - 1].id, "m4", "listed after the ranked teams");
  const opp = matchupsForWeek(1, { teams: TEAMS.map((t) => t.id), seed: CFG.scoring.h2h.seed }).pairs.find((p) => p.includes("m4"));
  const other = opp.find((t) => t !== "m4");
  assert.ok(isNA(rowById(s, `w01:${other}:_:h2h`).value), "the matchup's bonus waits too");
});

test("RULINGS: a price ruling fixes the NA move and re-flows; a move ruling survives a re-score", () => {
  const price = ruling("ovr-w01-price-r-zzgolf", { week: 1, candidate: "R-ZZGOLF", kind: "price" }, "set_value", 0.12);
  const s = score({ n: 1, prices: { 1: { "R-ZZGOLF": null } }, overrides: [price] });
  const r = rowById(s, "w01:m4:R-ZZGOLF:move");
  assert.equal(r.value, 200, "0.10 -> 0.12 (ruled)");
  assert.equal(r.inputs.price_ruled, true);
  assert.equal(s.standings.find((e) => e.id === "m4").rank !== null, true);
  const voided = ruling("ovr-w01-m1-move", { week: 1, team: "m1", candidate: "D-ZZALPHA", kind: "move" }, "set_value", 7);
  const t = score({ n: 1, overrides: [voided] });
  assert.equal(rowById(t, "w01:m1:D-ZZALPHA:move").value, 7);
  assert.deepEqual(rowById(t, "w01:m1:D-ZZALPHA:move").automated, { value: 0 });
  assert.equal(t.weeks[0].scores.m1, 7, "the ruled move counts in the week score");
  const award = ruling("ovr-w01-m2-award", { week: 1, team: "m2", candidate: "_", kind: "manual_award" }, "manual_award", 150);
  const u = score({ n: 1, overrides: [award] });
  assert.equal(u.totals.m2.manual, 150);
  assert.equal(u.totals.m2.total, 150 + u.totals.m2.h2h);
});

test("rulings may not target dividend rows: refused as an error", () => {
  const bad = ruling("ovr-w01-div", { week: 1, team: "m1", candidate: "D-ZZALPHA", kind: "dividend" }, "set_value", 1);
  assert.match(errorsOf(score({ n: 1, overrides: [bad] })).join("\n"), /rulings never change delegate dividends/);
});

/* ------------------------------------------------------------ h2h in the season */

test("H2H in the season: the bonus goes to the higher week score; a tie splits it; rows written every week (zeros too)", () => {
  const s = score({ n: 1, prices: { 1: { "D-ZZALPHA": 0.15 } } });
  const w = s.weeks[0];
  const h2h = w.h2h;
  assert.equal(h2h.length, 4, "one row per team, zero rows included");
  for (const [a, b] of w.matchups.pairs) {
    const ra = h2h.find((r) => r.team === a);
    const rb = h2h.find((r) => r.team === b);
    if (w.scores[a] === w.scores[b]) assert.deepEqual([ra.value, rb.value], [at1(B / 2), at1(B / 2)], "a tie splits the bonus");
    else assert.equal(ra.value + rb.value, CFG.scoring.h2h.win_bonus);
  }
  assert.equal(h2h.find((r) => r.team === "m1").inputs.result, "win");
  assert.deepEqual(s.records.m1, { w: 1, l: 0, t: 0 });
  assert.equal(s.totals.m1.total, at1(500 + B));
});

/* ------------------------------------------------------------ settlement */

test("SETTLEMENT: the nominee moves to 1.0 and every rival to 0.0 at the settlement lock, then the party is frozen", () => {
  // D settles at lock 2 with D-ZZALPHA the nominee (0.62 at lock 1) and D-ZZBRAVO a rival at 0.30.
  const L = {
    0: lockDoc(0).lock,
    1: lockDoc(1, { "D-ZZALPHA": 0.62, "D-ZZBRAVO": 0.3 }).lock,
    2: lockDoc(2, { "D-ZZALPHA": 0.7, "D-ZZBRAVO": 0.2 }, { settle: { D: { nominee: "D-ZZALPHA" } } }).lock,
    3: lockDoc(3, { "D-ZZALPHA": 0.99, "R-ZZALPHA": 0.15 }, { settledBefore: { D: 2 } }).lock,
  };
  const s = score({ n: 3, locksIn: L, rosterDocs: sameRosters(3) });
  assert.deepEqual(errorsOf(s), []);
  assert.equal(rowById(s, "w02:m1:D-ZZALPHA:move").value, 3800, "a nominee rostered at 0.62 scores +3,800");
  assert.equal(rowById(s, "w02:m1:D-ZZBRAVO:move").value, -3000, "a rival at 0.30 scores -3,000");
  assert.equal(rowById(s, "w02:m1:D-ZZALPHA:move").inputs.settled, true);
  assert.equal(rowById(s, "w03:m1:D-ZZALPHA:move"), undefined, "settled candidates stop scoring");
  assert.equal(rowById(s, "w03:m1:R-ZZALPHA:move").value, 500, "the open party keeps scoring");
  assert.deepEqual(s.settlements, { D: { k: 2, nominee: "D-ZZALPHA" } });
  assert.equal(s.final_lock, null, "one party is still open");
  assert.equal(s.complete, false);
  assert.deepEqual(s.weeks[2].frozen, ["D"]);
});

test("SEASON END: the second settlement is the final lock; later locks score nothing; The Gavel is awarded", () => {
  const L = {
    0: lockDoc(0, { "R-ZZCHARLIE": 0.2 }).lock,
    1: lockDoc(1, { "D-ZZALPHA": 0.6, "R-ZZCHARLIE": 0.5 }, { settle: { D: { nominee: "D-ZZALPHA" } } }).lock,
    2: lockDoc(2, { "R-ZZCHARLIE": 0.55 }, { settledBefore: { D: 1 }, settle: { R: { nominee: "R-ZZCHARLIE" } } }).lock,
    3: lockDoc(3, { "R-ZZCHARLIE": 0.2 }, { settledBefore: { D: 1, R: 2 } }).lock,
  };
  const s = score({ n: 3, locksIn: L, rosterDocs: sameRosters(3) });
  assert.equal(s.final_lock, 2);
  assert.equal(s.scored_through, 2, "nothing scores after the final lock");
  assert.equal(s.complete, true);
  assert.match(s.issues.map((i) => i.message).join("\n"), /the season ended at lock 2/);
  assert.equal(rowById(s, "w01:m1:D-ZZALPHA:move").value, 9000, "D settles at lock 1: 0.10 -> 1.0");
  assert.equal(rowById(s, "w02:m2:R-ZZCHARLIE:move").value, 5000, "R settles at lock 2: 0.50 -> 1.0");
  const awards = seasonAwards({ season: s, scoring: CFG.scoring });
  const gavel = awards.find((a) => a.award === "the_gavel");
  assert.equal(gavel.empty, false);
  assert.equal(gavel.winners[0].team, s.standings[0].id);
  const pick = awards.find((a) => a.award === "best_draft_pick");
  assert.deepEqual([pick.winners[0].team, pick.winners[0].candidate, pick.value], ["m1", "D-ZZALPHA", 9000]);
});

test("The Gavel stays empty until both parties have settled", () => {
  const s = score({ n: 1 });
  assert.equal(seasonAwards({ season: s, scoring: CFG.scoring }).find((a) => a.award === "the_gavel").empty, true);
});

/* ------------------------------------------------------------ standings and tiebreaks */

test("STANDINGS: season total, then H2H wins (a tie half), then dividend points, then a seeded coin flip", () => {
  const seed = "fixture-seed:2028";
  const base = { total: 10, h2h_wins: 1, dividends: 0 };
  const ranked = rankTeams([
    { id: "m1", ...base, total: 12 },
    { id: "m2", ...base, h2h_wins: 1.5 },
    { id: "m3", ...base, dividends: 2 },
    { id: "m4", ...base },
    { id: "m5", ...base },
  ], { seed });
  assert.deepEqual(ranked.slice(0, 3).map((e) => [e.id, e.decided_by]), [["m1", null], ["m2", "total"], ["m3", "h2h_wins"]]);
  assert.equal(ranked[3].decided_by, "dividends");
  const coinOrder = ["m4", "m5"].sort((a, b) => coinFlip(seed, a) - coinFlip(seed, b));
  assert.deepEqual(ranked.slice(3).map((e) => e.id), coinOrder);
  assert.equal(ranked[4].decided_by, "coin_flip");
  const again = rankTeams([...ranked].reverse(), { seed });
  assert.deepEqual(again.map((e) => e.id), ranked.map((e) => e.id), "order-independent");
  const withNA = rankTeams([{ id: "m1", total: Number.NaN }, { id: "m2", total: 1 }, { id: "m3", total: Number.NaN }], { seed });
  assert.deepEqual(withNA.map((e) => [e.id, e.rank]), [["m2", 1], ["m1", null], ["m3", null]]);
  assert.deepEqual(standingsOrder(withNA), ["m2", ["m1", "m3"]], "unranked teams are level at the bottom for the waiver order");
});

/* ------------------------------------------------------------ ledger drift */

test("LEDGER DRIFT: a published week whose rows change other than by a ruling is reported", () => {
  const s = score({ n: 1, prices: { 1: { "D-ZZALPHA": 0.15 } } });
  const published = { 1: { rows: s.weeks[0].rows.map((r) => ({ ...r })) } };
  assert.deepEqual(ledgerDrift({ season: s, published }), []);
  published[1].rows.find((r) => r.id === "w01:m1:D-ZZALPHA:move").value = 4;
  assert.match(ledgerDrift({ season: s, published }).join("\n"), /w01:m1:D-ZZALPHA:move was 4 when published and is now 500/);
  published[1].rows.push({ id: "w01:m1:D-ZZALPHA:dividend:zz-gone", value: 1, kind: "dividend" });
  assert.match(ledgerDrift({ season: s, published }).join("\n"), /has vanished/);
  // A ruled row is allowed to change.
  const ruled = score({ n: 1, prices: { 1: { "D-ZZALPHA": 0.15 } }, overrides: [ruling("ovr-w01-m1-x", { week: 1, team: "m1", candidate: "D-ZZALPHA", kind: "move" }, "set_value", 9)] });
  assert.deepEqual(ledgerDrift({ season: ruled, published: { 1: { rows: s.weeks[0].rows } } }), []);
});

/* ------------------------------------------------------------ the lock file and the state */

test("normaliseLock reads the written lock shape: scoring price, market price on settlement, NA kept", () => {
  const { lock } = lockDoc(2, { "R-ZZBRAVO": null }, { settle: { D: { nominee: "D-ZZALPHA" } } });
  const a = lock.candidates.find((c) => c.candidate === "D-ZZALPHA");
  assert.deepEqual([a.p, a.market_p, a.settled], [1, 0.1, true]);
  assert.ok(isNA(lock.candidates.find((c) => c.candidate === "R-ZZBRAVO").p));
  assert.equal(lock.parties.D.status, "settled");
  assert.equal(normaliseLock({ candidates: [{ id: "D-ZZALPHA", p: 0.2 }] }, 1).candidates[0].p, 0.2, "a list shape is accepted too");
});

test("buildState: each team's roster with price and last week's points, totals, record, rank and matchups", () => {
  const s = score({ n: 1, prices: { 1: { "D-ZZALPHA": 0.15 } } });
  const st = buildState({
    season: s, teams: TEAMS, rosters: rosters(2), lock: locks(1, { 1: { "D-ZZALPHA": 0.15 } })[1], week: 2, phase: "claiming",
    scheduleWeeks: [2, 3], scoring: CFG.scoring,
  });
  const m1 = st.teams.find((t) => t.id === "m1");
  assert.equal(m1.faab, CFG.scoring.draft.budget, "the fixture's unspent draft money");
  const alpha = m1.roster.find((r) => r.candidate === "D-ZZALPHA");
  assert.deepEqual([alpha.price, alpha.week_points, alpha.min_bid], [0.15, 500, 12], "the lock's minimum bid: ceil(0.75 x 0.15 x $100)");
  assert.equal("slot" in alpha, false, "no slots");
  assert.deepEqual(m1.totals, { total: at1(500 + B), moves: 500, dividends: 0, h2h: B });
  assert.deepEqual(m1.record, { w: 1, l: 0, t: 0 });
  assert.equal(m1.rank, 1);
  assert.equal(st.matchups.current.k, 2);
  assert.equal(st.matchups.last.k, 1);
  assert.equal(st.schedule.length, 2);
  assert.equal(st.week, 2);
});

test("awards: weekly High Score (ties share); Best Pickup comes only from waiver adds; nobody earns an empty award", () => {
  const s = score({ n: 1, prices: { 1: { "D-ZZALPHA": 0.15, "D-ZZGOLF": 0.15 } } });
  const hs = weeklyAwards({ week: s.weeks[0] })[0];
  assert.equal(hs.award, "high_score");
  assert.deepEqual(hs.winners.map((w) => w.team).sort(), ["m1", "m4"]);
  assert.equal(hs.value, 500);
  const pickup = seasonAwards({ season: s, scoring: CFG.scoring }).find((a) => a.award === "best_pickup");
  assert.equal(pickup.empty, true, "nobody added anyone by waiver");
  assert.ok(stints(s, { precision: CFG.scoring.points.precision }).every((x) => x.via === "draft"));
  const added = { ...BASE, m3: ["D-ZZECHO", "D-ZZFOXTROT", "R-ZZECHO", "R-ZZFOXTROT", "D-ZZKILO"] };
  const t = score({ n: 2, prices: { 2: { "D-ZZKILO": 0.2 } }, rosterDocs: { 1: rosters(1), 2: rosters(2, added, { "D-ZZKILO": [2, "waiver"] }) } });
  const best = seasonAwards({ season: t, scoring: CFG.scoring }).find((a) => a.award === "best_pickup");
  assert.deepEqual([best.winners[0].team, best.winners[0].candidate, best.value], ["m3", "D-ZZKILO", 1000]);
});

test("weekScores counts moves and dividends, not h2h; voided rows count nothing", () => {
  const rows = [
    { team: "m1", kind: "move", value: 1 }, { team: "m1", kind: "dividend", value: 0.5 },
    { team: "m1", kind: "h2h", value: 2.4 }, { team: "m1", kind: "move", value: 9, voided: true },
  ];
  assert.deepEqual(weekScores(rows, ["m1", "m2"], 0.1), { m1: 1.5, m2: 0 });
});

test("scoring stops, with an error, where a lock or the rosters are missing", () => {
  const s = score({ n: 2, rosterDocs: { 1: rosters(1) }, through: 2 });
  assert.equal(s.scored_through, 1);
  assert.match(errorsOf(s).join("\n"), /cannot score through week 2: week 2 needs the week-2 rosters/);
});
