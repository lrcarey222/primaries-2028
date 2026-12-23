/* scripts/05_calibrate.mjs and scripts/lib/simulate*.js — synthetic seasons of
   the season-long format through the real lock, auction draft, waiver, trade
   and scoring code. A handful of seasons only: the full run is a CLI job
   (npm run calibrate). Fictional ZZ ids only. */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  simulateSeason, calibrate, renderTable, renderSweep, recommend, metricsAt, draftPoolLock, earlyBonusByTeam, parseArgs,
  bandTable, allPass, botAuction, strategiesOf,
} from "../../scripts/05_calibrate.mjs";
import { loadConfigs } from "../../scripts/lib/io.js";
import {
  makeWorld, marketView, marketInputs, nominationDates, botClaims, botOffer, botAccepts, rngFor, sd, TRADERS, TRADE_PRICE_GAP,
  NOMINATED_PRICE, UNDATED_CONVENTION_GAP_DAYS, priceOn,
} from "../../scripts/lib/simulate.js";
import { runAuction, lineup, patternCount, STRATEGIES, PLAN, ROOMS, DEFAULT_ROOM } from "../../scripts/lib/simulate_auction.js";
import { allocate, contestSchedule, simulateContests, contestsKnownAt, contestEvents, withContestEvents, earlyCounts, peakDay } from "../../scripts/lib/simulate_contests.js";
import { buildWeeks, draftWindow, buildEvents, parseCivil, addDays, formatCivil } from "../../lib/calendar.js";
import { buildLockRecord } from "../../lib/market.js";
import { rosterLegal, rosterRules } from "../../lib/rosters.js";
import { replayDraft, auctionPool, bidRules, minBid, nominationOrder } from "../../lib/auction_draft.js";
import { tradeRosterProblem } from "../../lib/trades.js";
import { validate } from "../../lib/schema.js";
import * as resultsSchema from "../../config/schema/results.schema.js";
import { resultsContext } from "../../scripts/lib/league.js";

const cfg = loadConfigs();
const weeks = buildWeeks(cfg.league.calendar);
const draft = draftWindow(cfg.league.calendar);
const rules = rosterRules(cfg.league);
const bid = bidRules(cfg.scoring);

/* One season, shared by several tests (each season takes a second or less). */
const SEASON = simulateSeason({ cfg, seed: "test-season:0", teams: 8 });

test("one synthetic season runs the auction, every weekly lock, trades and waivers, and settles both parties", () => {
  const r = SEASON;
  assert.equal(r.playable, true);
  assert.equal(r.complete, true);
  assert.equal(r.room, DEFAULT_ROOM);
  assert.deepEqual(r.scoring_errors, [], "the real scorer reports no error");
  assert.deepEqual(Object.keys(r.per).sort(), ["m1", "m2", "m3", "m4", "m5", "m6", "m7", "m8"]);
  assert.ok(r.settlements.D && r.settlements.R, "both parties settle");
  assert.equal(r.final_lock, Math.max(r.settlements.D, r.settlements.R), "the season ends at the second settlement");
  assert.equal(r.mid_week, Math.floor(r.final_lock / 2));
  assert.ok(r.stats.claims > 0 && r.stats.waivers_won > 0, "the bots claim, and some claims win");
  assert.ok(r.stats.trades_done > 0 && r.stats.trades_done <= r.stats.trades_offered, "the trading bots trade");
  assert.ok(r.draft.sold > 0 && r.draft.sold <= 8 * cfg.league.roster.max);
  assert.ok(r.draft.passes >= 8, "the draft ends with a rotation of passes (or skips)");
  for (const x of Object.values(r.per)) {
    assert.ok(Math.abs(x.total - (x.moves + x.dividends + x.h2h)) < 1e-6, "a total is moves + dividends + H2H");
    assert.ok(x.h2h >= 0 && x.wins >= 0);
    assert.ok(Math.abs(x.h2h - cfg.scoring.h2h.win_bonus * x.wins) < 1e-6, "H2H points are the bonus per win, half per tie");
    assert.equal(x.faab0, bid.budget - x.draft_spend, "unspent draft money is the season's FAAB");
    assert.ok(x.draft_picks >= 2 && x.draft_picks <= cfg.league.roster.max);
    assert.ok(x.faab_spent <= x.faab0, "waiver bids come out of the carried-over draft money (the bots trade no dollars)");
    if (x.style === "idle") assert.equal(x.adds, 0, "idle never claims");
  }
  assert.equal(new Set(Object.values(r.per).map((x) => x.seat)).size, 8, "every team has its own nomination seat");
  assert.deepEqual([...new Set(Object.values(r.per).map((x) => x.style))].sort(), [...STRATEGIES].sort(), "every strategy is seated at 8 teams");
});

test("the calibration is deterministic for a seed and reports every configured target", () => {
  const a = calibrate({ cfg, seasons: 1, seed: "test-cal", sweep: [200] });
  const b = calibrate({ cfg, seasons: 1, seed: "test-cal", sweep: [200] });
  assert.deepEqual(a, b);
  assert.deepEqual(a.targets.map((t) => t.key), Object.keys(cfg.scoring.calibration.targets));
  assert.ok(a.targets.every((t) => t.known), "the calibrator measures every target it is given");
  const table = renderTable(a);
  for (const t of a.targets) assert.ok(table.includes(t.key));
  assert.match(table, /REPORT/, "strategy_worst_gap is reported, not pass/fail");
  assert.ok(a.recommendation.length >= 1);
  assert.deepEqual(a.sweep.map((s) => s.win_bonus), [200, cfg.scoring.h2h.win_bonus], "the configured bonus is always swept");
  assert.ok(renderSweep(a.sweep).includes("win_bonus"));
  assert.ok(renderSweep(a.sweep).split("\n").some((l) => l.trim().startsWith(`${cfg.scoring.h2h.win_bonus} `)), "a bonus is shown in whole points, as configured");
  assert.doesNotMatch(renderSweep(a.sweep), /^\s*200\.0/m);
  const idle = a.targets.find((t) => t.key === "idle_team_win_share");
  assert.equal(idle.max, cfg.scoring.calibration.targets.idle_team_win_share.max_ratio_to_fair / 8, "the idle ceiling is the ratio times 1/teams");
});

test("the room is a parameter: the same seed in the other room is a different auction", () => {
  const ignored = simulateSeason({ cfg, seed: "test-season:0", teams: 8, room: "ignored" });
  assert.equal(ignored.complete, true);
  assert.notDeepEqual(Object.values(ignored.per).map((x) => x.draft_spend), Object.values(SEASON.per).map((x) => x.draft_spend));
  assert.throws(() => simulateSeason({ cfg, seed: "x", teams: 8, room: "rowdy" }), /unknown room/);
});

test("the sweep re-scores the same seasons: the configured bonus matches the main table, and the H2H share grows with the bonus", () => {
  const results = [SEASON];
  const main = metricsAt(results, cfg.scoring.h2h.win_bonus).metrics;
  const out = calibrate({ cfg, results, seasons: 1, seed: "x", sweep: [100, 400] });
  assert.deepEqual(out.sweep.find((s) => s.win_bonus === cfg.scoring.h2h.win_bonus).metrics, main);
  const shares = out.sweep.map((s) => s.metrics.h2h_share_of_spread);
  assert.deepEqual([...shares].sort((x, y) => x - y), shares, "a bigger bonus is a bigger share of the spread");
  assert.equal(metricsAt(results, 0).metrics.h2h_share_of_spread, 0, "no bonus, no H2H spread");
});

test("metrics: spread shares, the idle team's win rate, nomination seats, strategies, the mid-season comeback", () => {
  const team = (style, seat, total, h2h, wins, dividends, early, mid, nominees = 0) => ({
    style, seat, total, h2h, wins, dividends, early, settlement: 0, moves: total - h2h - dividends,
    mid_total: mid, mid_h2h: 0, mid_wins: 0, mid_dividends: 0, nominees_owned: nominees,
  });
  const facts = [{
    complete: true, playable: true, teams: 2, supply: { min: true, expected: true, max: true }, tiebreak_seed: "t",
    per: { m1: team("idle", 0, 10, 2, 1, 4, 1, -5, 1), m2: team("stars", 1, 0, 0, 0, 0, 0, 5) },
  }];
  const { metrics, extras } = metricsAt(facts, 2);
  assert.equal(metrics.idle_team_win_share, 1, "the idle team won its only season");
  assert.equal(metrics.last_at_midseason_wins, 1, "m1 was last at mid-season and won");
  assert.equal(metrics.leader_at_midseason_wins, 0);
  assert.equal(metrics.nomination_seat_fairness, 0.5, "seat 1 won the only season: |1 - 1/2|");
  assert.equal(metrics.strategy_worst_gap, 0.5, "idle took every win with half the seats");
  assert.deepEqual(extras.by_strategy.idle, { win_share: 1, seat_share: 0.5, win_rate_per_team: 1, seats_per_season: 1 });
  assert.equal(extras.winner_owns_a_nominee, 1);
  assert.equal(metrics.h2h_share_of_spread, sd([2, 0]) / sd([10, 0]));
  assert.equal(metrics.dividend_share_of_spread, sd([4, 0]) / sd([10, 0]));
  assert.equal(metrics.early_bonus_share_of_spread, sd([1, 0]) / sd([10, 0]));
  // At bonus 0 the team totals lose their H2H points: 8 vs 0, m1 still wins.
  assert.equal(metricsAt(facts, 0).metrics.idle_team_win_share, 1);
  // Two idle teams in a season, one wins: the per-team rate is a half.
  const two = [{ ...facts[0], per: { m1: team("idle", 0, 10, 0, 0, 0, 0, 0), m2: team("idle", 1, 0, 0, 0, 0, 0, 0) } }];
  assert.equal(metricsAt(two, 0).metrics.idle_team_win_share, 0.5);
});

test("bands: min/max, a ceiling as a ratio to the fair share, and report-only targets that never fail", () => {
  const bands = { a: { min: 0.1, max: 0.3 }, idle: { max_ratio_to_fair: 1.0 }, gap: { report_only: true }, missing: { max: 1 } };
  const t = bandTable(bands, { a: 0.2, idle: 0.13, gap: 0.9 }, { teams: 8 });
  assert.deepEqual(t.map((x) => [x.key, x.pass, x.known]), [["a", true, true], ["idle", false, true], ["gap", null, true], ["missing", false, false]]);
  assert.equal(t[1].max, 0.125);
  assert.equal(bandTable(bands, { a: 0.2, idle: 0.12, gap: 0.9 }, { teams: 8 })[1].pass, true);
  assert.equal(allPass(t.slice(0, 1).concat(t[2])), true, "a report-only target does not stop meta.tuned");
  assert.equal(allPass(t), false);
});

test("the recommendation never claims to tune, names unmeasurable targets, and points each lever the right way", () => {
  const lines = recommend({ targets: [{ key: "mystery", known: false, pass: false, value: null, report: false }], extras: {}, cfg });
  assert.ok(lines.some((l) => l.includes("cannot measure: mystery")));
  assert.ok(lines.some((l) => l.includes("meta.tuned stays false")));
  const t = (key, value, min, max) => ({ key, value, min, max, known: true, pass: false, report: false });
  const say = (target, sweep = []) => recommend({ targets: [target], extras: {}, cfg, sweep }).join(" ");
  assert.match(say(t("h2h_share_of_spread", 0.3, 0.15, 0.25)), /lower h2h\.win_bonus/);
  assert.match(say(t("h2h_share_of_spread", 0.1, 0.15, 0.25)), /raise h2h\.win_bonus/);
  assert.match(say(t("h2h_share_of_spread", 0.1, 0.15, 0.25), [{ win_bonus: 320, targets: [{ key: "h2h_share_of_spread", pass: true }] }]), /320 pass/);
  assert.match(say(t("dividend_share_of_spread", 0.5, 0.08, 0.35)), /lower results\.delegate_payout/);
  assert.match(say(t("dividend_share_of_spread", 0.01, 0.08, 0.35)), /raise results\.delegate_payout/);
  assert.match(say(t("early_bonus_share_of_spread", 0.3, 0.02, 0.15)), /lower results\.early_state_bonus/);
  assert.match(say(t("early_bonus_share_of_spread", 0.001, 0.02, 0.15)), /raise results\.early_state_bonus/);
  assert.match(say(t("idle_team_win_share", 0.15, null, 0.125)), /never moves wins 0\.150 of its seasons, above 0\.125/);
  assert.match(say(t("nomination_seat_fairness", 0.06, null, 0.04)), /nomination seat/);
  const pass = (key) => ({ key, value: 0.1, min: 0, max: 1, known: true, pass: true, report: false });
  const allOk = recommend({ targets: [pass("x"), { key: "strategy_worst_gap", value: 0.06, min: null, max: null, known: true, pass: null, report: true }], extras: {}, cfg });
  assert.ok(allOk.some((l) => l.includes("meta.tuned may be set to true")), "a report-only target never holds meta.tuned back");
  assert.ok(allOk.some((l) => l.includes("strategy_worst_gap is reported")));
});

test("argument parsing", () => {
  const a = parseArgs(["--seasons=10", "--seed=s", "--teams=4", "--workers=1", "--sweep=200,280", "--room=ignored", "--json"]);
  assert.deepEqual(a, { seasons: 10, seed: "s", teams: 4, room: "ignored", workers: 1, sweep: [200, 280], json: true });
  assert.ok(parseArgs([]).workers >= 1);
  assert.equal(parseArgs([]).room, DEFAULT_ROOM);
  assert.throws(() => parseArgs(["--room=quiet"]), /--room/);
});

/* --------------------------------------------------------------------------
   The synthetic world
   -------------------------------------------------------------------------- */

test("the world is deterministic, prices stay on the venue's grid, and each party's field sums to about one", () => {
  const a = makeWorld({ cfg, weeks, draft, seed: "test-world" });
  const b = makeWorld({ cfg, weeks, draft, seed: "test-world" });
  assert.deepEqual([...a.prices.entries()], [...b.prices.entries()]);
  assert.notDeepEqual([...makeWorld({ cfg, weeks, draft, seed: "other" }).prices.entries()], [...a.prices.entries()]);
  for (const [, series] of a.prices) for (const p of series) if (p !== null) assert.ok(p >= 0.001 && p <= 0.999 && Math.abs(p * 1000 - Math.round(p * 1000)) < 1e-9);
  for (const date of [weeks[0].lock_date, weeks[40].lock_date]) {
    for (const party of cfg.league.parties) {
      const total = a.candidates.filter((c) => c.party === party).reduce((s, c) => s + (priceOn(a, c.id, date) ?? 0), 0);
      assert.ok(Math.abs(total - 1) < 0.06, `${party} sums to ${total} on ${date} (rounding and bottom-tick floors only)`);
    }
  }
  assert.ok(a.candidates.every((c) => /^[DR]-ZZ[A-Z0-9]+$/.test(c.id)), "fictional ZZ ids only");
  assert.equal(new Set(a.candidates.map((c) => c.id)).size, a.candidates.length);
});

test("prices are a martingale: the opening favourites do not drift up on average (the old world handed seasons to the chalk)", () => {
  let drift = 0;
  let n = 0;
  for (let s = 0; s < 30; s++) {
    const w = makeWorld({ cfg, weeks, draft, seed: `test-martingale:${s}` });
    for (const party of cfg.league.parties) {
      const field = w.candidates.filter((c) => c.party === party && priceOn(w, c.id, weeks[0].lock_date) !== null)
        .sort((x, y) => priceOn(w, y.id, weeks[0].lock_date) - priceOn(w, x.id, weeks[0].lock_date)).slice(0, 3);
      for (const c of field) { drift += priceOn(w, c.id, weeks[40].lock_date) - priceOn(w, c.id, weeks[0].lock_date); n++; }
    }
  }
  assert.ok(Math.abs(drift / n) < 0.05, `mean drift of the top three over 40 weeks: ${(drift / n).toFixed(3)}`);
});

test("nominees are recorded the day after each convention; an undated convention follows the dated one", () => {
  const nd = nominationDates(cfg);
  assert.deepEqual(nd.D, { convention_ends: "2028-08-10", recorded_on: "2028-08-11" });
  const r = formatCivil(addDays(parseCivil("2028-08-10"), UNDATED_CONVENTION_GAP_DAYS), { withTime: false });
  assert.equal(nd.R.convention_ends, r, "the RNC has no date yet");
  const w = makeWorld({ cfg, weeks, draft, seed: "test-world" });
  for (const p of cfg.league.parties) {
    const { nominee, convention_ends: end } = w.nominations[p];
    assert.match(nominee, new RegExp(`^${p}-ZZ`));
    assert.equal(priceOn(w, nominee, end), NOMINATED_PRICE, "the formally nominated candidate trades at the nominated price");
  }
});

test("what the bots see at the claim deadline is exactly what the lock then computes (no peeking, no lag error)", () => {
  const w = makeWorld({ cfg, weeks, draft, seed: "test-view" });
  const lock = weeks[10];
  const view = marketView(w, lock, cfg);
  const { record } = buildLockRecord({
    lock, kind: "week", scoring: cfg.scoring, league: cfg.league, teams: { count: 8, basis: "test" },
    ...marketInputs(w, lock, cfg), predictit: { status: "not_run", by_candidate: {} },
  });
  let checked = 0;
  for (const [id, c] of Object.entries(record.candidates)) {
    const v = view.get(id);
    assert.ok(v, `${id} is in the view`);
    assert.equal(Math.round(v.ref * 1000) / 1000, c.p, `${id}: the trimmed mean the bots compute is the lock price`);
    assert.equal(minBid(v.ref, bid), c.min_bid, `${id}: so is the minimum bid a claim must meet`);
    assert.ok(Math.abs(v.lag - (v.spot - v.ref)) < 1e-12);
    checked++;
  }
  assert.ok(checked > 20);
});

test("draftPoolLock: a party with fewer eligible candidates than teams makes the world unplayable", () => {
  const w = makeWorld({ cfg, weeks, draft, seed: "test-season:0" });
  const small = draftPoolLock({ cfg, world: w, teams: cfg.league.teams.max });
  assert.deepEqual([small.playable, small.errors], [true, []]);
  const { by_party: byParty } = small.record.meta.supply.eligible;
  const M = Math.min(...Object.values(byParty)) + 1;
  const thin = draftPoolLock({ cfg, world: w, teams: M });
  assert.equal(thin.playable, false, `${M} teams fail the per-party supply check`);
  assert.ok(thin.errors.length > 0);
});

/* --------------------------------------------------------------------------
   The bots: the auction (scripts/lib/simulate_auction.js)
   -------------------------------------------------------------------------- */

test("line-ups are balanced: floor(M/5) of each strategy, the extra seats rotating over every subset", () => {
  assert.equal(patternCount(8), 10, "C(5, 3)");
  assert.equal(patternCount(6), 5);
  assert.equal(patternCount(10), 1);
  const seats = Object.fromEntries(STRATEGIES.map((s) => [s, 0]));
  for (let i = 0; i < patternCount(8); i++) {
    const l = lineup({ teams: 8, index: i, seed: "x" });
    assert.equal(l.length, 8);
    for (const s of STRATEGIES) assert.ok(l.filter((x) => x === s).length >= 1, `${s} holds a seat in every 8-team line-up`);
    for (const s of l) seats[s]++;
  }
  assert.deepEqual(Object.values(seats), STRATEGIES.map(() => 16), "over the 10 patterns each strategy holds 16 of 80 seats");
  assert.deepEqual(lineup({ teams: 8, index: 3, seed: "x" }), lineup({ teams: 8, index: 3, seed: "x" }));
  assert.deepEqual(strategiesOf(cfg), [...STRATEGIES], "config/scoring.yml seats the study's five strategies");
  assert.deepEqual(PLAN.idle, PLAN.balanced, "idle drafts like balanced");
});

/* The draft pool as lib/auction_draft.js auctionPool returns it: three favourites a party, then a tail. */
const zz = ["ALPHA", "BRAVO", "CHARLIE", "DELTA", "ECHO", "FOXTROT", "GOLF", "HOTEL", "INDIA", "JULIET", "KILO", "LIMA"];
const POOL = ["D", "R"].flatMap((party) => zz.map((n, i) => {
  const p = [0.3, 0.2, 0.12, 0.06, 0.04, 0.03, 0.02, 0.012, 0.008, 0.005, 0.003, 0.002][i];
  return { id: `${party}-ZZ${n}`, party, p, label: null, min_bid: minBid(p, bid) };
}));
const TEAMS = ["m1", "m2", "m3", "m4", "m5", "m6"];
const STYLES = { m1: "stars", m2: "depth", m3: "balanced", m4: "hedger", m5: "idle", m6: "stars" };

test("the bots' auction is one lib/auction_draft.js replayDraft accepts: complete, every team holding each party", () => {
  for (const room of Object.keys(ROOMS)) {
    const order = nominationOrder({ teams: TEAMS, seed: "o" });
    const a = runAuction({ pool: POOL, order, styles: STYLES, rules, budget: bid.budget, seed: "s", room });
    const draft = { version: 2, format: "auction", pool_ref: "league/prices/draft.yml", order_seed: "o", order: null, held_on: null, nominations: a.nominations };
    const r = replayDraft({ draft, pool: POOL, teams: TEAMS, rules, budget: bid.budget, requireComplete: true });
    assert.deepEqual(r.errors, [], room);
    assert.deepEqual(r.warnings, [], room);
    assert.equal(r.complete, true);
    for (const t of TEAMS) {
      assert.ok(rosterLegal(r.rosters[t], rules).ok, `${room}: ${t} holds each party, at most roster.max`);
      assert.deepEqual(r.rosters[t], a.teams[t].roster);
      assert.equal(r.cash[t], a.teams[t].cash);
      assert.ok(r.cash[t] >= 0);
    }
    assert.deepEqual(runAuction({ pool: POOL, order, styles: STYLES, rules, budget: bid.budget, seed: "s", room }), a, "deterministic");
  }
});

test("a contested room sells the favourites dearer than a room that ignores them", () => {
  const order = nominationOrder({ teams: TEAMS, seed: "o" });
  const price = (room) => {
    const a = runAuction({ pool: POOL, order, styles: STYLES, rules, budget: bid.budget, seed: "s", room });
    const sold = a.nominations.filter((e) => !e.pass && ["D-ZZALPHA", "D-ZZBRAVO", "R-ZZALPHA", "R-ZZBRAVO"].includes(e.candidate));
    return sold.reduce((s, e) => s + e.price / e.opening, 0) / sold.length;
  };
  assert.ok(price("contested") > price("ignored"), `${price("contested")} vs ${price("ignored")} times the minimum`);
});

test("a team still lacking a party never passes: with no plan it nominates the absent-manager choice", () => {
  // Every candidate is above the long-shot range and two depth bots plan nothing.
  const pool = ["D", "R"].flatMap((party) => ["ALPHA", "BRAVO"].map((n) => ({ id: `${party}-ZZ${n}`, party, p: 0.2, label: null, min_bid: 20 })));
  const a = runAuction({ pool, order: ["m1", "m2"], styles: { m1: "depth", m2: "depth" }, rules, budget: bid.budget, seed: "s", room: "ignored" });
  assert.ok(a.forced > 0);
  assert.ok(a.nominations.some((e) => e.auto === true));
  const draft = { version: 2, format: "auction", pool_ref: "x", order_seed: null, order: ["m1", "m2"], held_on: null, nominations: a.nominations };
  const r = replayDraft({ draft, pool, teams: ["m1", "m2"], rules, budget: bid.budget, requireComplete: true });
  assert.deepEqual([r.errors, r.warnings, r.complete], [[], [], true], "auto entries are autoNomination's choice");
  assert.throws(() => runAuction({ pool, order: ["m1"], styles: { m1: "sniper" }, rules, budget: 100, seed: "s" }), /unknown strategy/);
});

test("botAuction records the auction as league/draft.yml holds it, for the season's real replay", () => {
  const w = makeWorld({ cfg, weeks, draft, seed: "test-season:0" });
  const pool = draftPoolLock({ cfg, world: w, teams: 8 });
  const teams = TEAMS.concat(["m7", "m8"]);
  const styles = Object.fromEntries(teams.map((t, i) => [t, STRATEGIES[i % STRATEGIES.length]]));
  const out = botAuction({ cfg, poolRecord: pool.record, teams, styles, orderSeed: "o", recordedSeed: null, seed: "s", heldOn: draft.held_by });
  assert.equal(out.draft.order_seed, null);
  assert.equal(out.draft.format, "auction");
  assert.deepEqual(out.pool, auctionPool(pool.record, bid));
  const r = replayDraft({ draft: out.draft, pool: out.pool, teams, rules, budget: bid.budget, defaultSeed: "o", requireComplete: true });
  assert.deepEqual(r.errors, []);
  for (const s of r.sales) assert.ok(s.price >= s.min_bid);
});

/* --------------------------------------------------------------------------
   The bots after the draft (scripts/lib/simulate.js)
   -------------------------------------------------------------------------- */

test("bot claims are well-formed: the add free and eligible, bids between its minimum bid and the FAAB, a drop only when full, rosters legal", () => {
  const w = makeWorld({ cfg, weeks, draft, seed: "test-view" });
  const lock = weeks[10];
  const view = marketView(w, lock, cfg);
  const past = marketView(w, weeks[8], cfg);
  const ids = [...view.keys()].sort((a, b) => view.get(b).spot - view.get(a).spot);
  const ds = ids.filter((id) => id.startsWith("D-"));
  const rs = ids.filter((id) => id.startsWith("R-"));
  // A full roster of long shots with one quitter, and a short roster.
  const quit = ids.find((id) => view.get(id).out || view.get(id).spot < 0.002);
  const full = [...ds.slice(-4), ...rs.slice(-4)].slice(0, 7).concat(quit && !ds.slice(-4).concat(rs.slice(-4)).includes(quit) ? [quit] : [ds[ds.length - 5]]);
  const short = [ds[ds.length - 1], rs[rs.length - 1]];
  const eligible = new Set(ids);
  const open = new Set(cfg.league.parties);
  let seen = 0;
  for (const roster of [full, short]) {
    assert.ok(rosterLegal(roster, rules).ok);
    const owned = new Set(roster);
    for (const style of ["stars", "depth", "balanced", "hedger"]) {
      const c = botClaims({ style, team: "m1", k: 10, view, past, roster, faab: 37, owned, eligible, openParties: open, hedgeParty: "D", cfg });
      if (!c) continue;
      assert.equal(c.week, 10);
      assert.ok(c.claims.length <= 3);
      assert.equal(new Set(c.claims.map((x) => x.priority)).size, c.claims.length);
      let after = [...roster];
      for (const x of c.claims) {
        seen++;
        assert.ok(!owned.has(x.add) && eligible.has(x.add));
        assert.ok(Number.isInteger(x.bid) && x.bid >= minBid(view.get(x.add).ref, bid) && x.bid <= 37, `${style}: bid ${x.bid}`);
        if (x.drop === null) assert.ok(roster.length < rules.max, "no drop only with room");
        else assert.ok(roster.includes(x.drop));
        after = after.filter((y) => y !== x.drop).concat([x.add]);
      }
      assert.ok(rosterLegal(after, rules).ok, `${style}: the roster after every claim is legal`);
    }
  }
  assert.ok(seen > 0, "some strategy claims on this world");
  assert.equal(botClaims({ style: "idle", team: "m1", k: 10, view, roster: full, faab: 37, owned: new Set(full), eligible, openParties: open, cfg }), null);
  assert.equal(botClaims({ style: "stars", team: "m1", k: 10, view, roster: full, faab: 0, owned: new Set(full), eligible, openParties: open, cfg }), null, "no FAAB, no claim");
  assert.throws(() => botClaims({ style: "stars", team: "m1", k: 10, view, roster: full.map((candidate) => ({ candidate })), faab: 37, owned: new Set(full), eligible, openParties: open, cfg }), /candidate ids/);
});

test("trading bots offer a legal trade the other side should accept, giving away at most TRADE_PRICE_GAP of price; idle never trades or accepts", () => {
  assert.deepEqual(TRADERS, ["balanced"]);
  const view = new Map([
    ["D-ZZALPHA", { party: "D", spot: 0.201, lag: -0.02, out: false }],
    ["D-ZZBRAVO", { party: "D", spot: 0.200, lag: 0.03, out: false }],
    ...["D-ZZCHARLIE", "R-ZZALPHA", "R-ZZBRAVO"].map((id) => [id, { party: id[0], spot: 0.05, lag: 0, out: false }]),
  ]);
  const rosters = { m1: ["D-ZZALPHA", "R-ZZALPHA"], m2: ["D-ZZBRAVO", "R-ZZBRAVO", "D-ZZCHARLIE"] };
  const styles = { m1: "balanced", m2: "stars" };
  const offer = botOffer({ team: "m1", k: 5, view, rosters, styles, rules, rng: rngFor("t") });
  assert.ok(offer);
  assert.match(offer.id, /^m1-[0-9a-f]{8}$/);
  assert.deepEqual([offer.from_gives.candidates, offer.to_gives.candidates], [["D-ZZALPHA"], ["D-ZZBRAVO"]]);
  assert.equal(tradeRosterProblem({ terms: offer, rosters, rules }), null);
  assert.equal(botAccepts({ style: "stars", terms: offer, view }), true, "m2 receives 0.201 of price for 0.200");
  // A trade that gives away more price than TRADE_PRICE_GAP is never offered (it would bleed nomination chances).
  const dear = new Map([...view, ["D-ZZALPHA", { party: "D", spot: 0.200 + TRADE_PRICE_GAP + 0.01, lag: -0.02, out: false }]]);
  const o3 = botOffer({ team: "m1", k: 5, view: dear, rosters, styles, rules, rng: rngFor("t") });
  assert.ok(!o3 || o3.from_gives.candidates[0] !== "D-ZZALPHA");
  assert.equal(botAccepts({ style: "idle", terms: offer, view }), false);
  assert.equal(botOffer({ team: "m1", k: 5, view, rosters, styles: { m1: "balanced", m2: "idle" }, rules, rng: rngFor("t") }), null, "nobody to trade with");
  // m1's only Republican for m2's Democrat would leave m1 without a Republican: never offered.
  const view2 = new Map([...view, ["R-ZZALPHA", { party: "R", spot: 0.40, lag: -0.05, out: false }]]);
  const o2 = botOffer({ team: "m1", k: 5, view: view2, rosters, styles, rules, rng: rngFor("t") });
  assert.ok(!o2 || !o2.from_gives.candidates.includes("R-ZZALPHA") || o2.to_gives.candidates.some((c) => c.startsWith("R-")));
});

test("earlyBonusByTeam takes each credit's early component in force from its latest row", () => {
  const row = (kind, early, value, team = "m1") => ({ kind, team, candidate: "D-ZZALPHA", value,
    inputs: { contest: "zz-d-contest-01", roster_week: 55, early_component: early } });
  // Credited with an early part of 3.0, then a certification lowers it to 2.5.
  assert.deepEqual(earlyBonusByTeam([row("dividend", 3, 3.4), row("dividend_adjustment", 2.5, -0.6), row("move", 9, 9)]), { m1: 2.5 });
  assert.deepEqual(earlyBonusByTeam([]), {});
});

/* --------------------------------------------------------------------------
   Synthetic contests and delegate dividends (scripts/lib/simulate_contests.js).
   The payout itself is the real scorer's; these tests check the simulation
   feeds it honest, schema-valid records.
   -------------------------------------------------------------------------- */

test("allocate: proportional among the viable, by largest remainder, every delegate handed out", () => {
  const out = allocate({ total: 10, votes: [["D-ZZALPHA", 5], ["D-ZZBRAVO", 3], ["D-ZZCHARLIE", 1.9], ["D-ZZDELTA", 0.1]], viability: 0.15 });
  assert.deepEqual(out, { "D-ZZALPHA": 5, "D-ZZBRAVO": 3, "D-ZZCHARLIE": 2, "D-ZZDELTA": 0 });
  assert.deepEqual(allocate({ total: 3, votes: [["R-ZZALPHA", 1], ["R-ZZBRAVO", 1], ["R-ZZCHARLIE", 1]], viability: 0.5 }),
    { "R-ZZALPHA": 3, "R-ZZBRAVO": 0, "R-ZZCHARLIE": 0 });
});

test("allocate: winner-take-all at or above the share, proportional below it", () => {
  assert.deepEqual(allocate({ total: 50, votes: [["R-ZZALPHA", 6], ["R-ZZBRAVO", 4]], winnerTakeAll: 0.5 }), { "R-ZZALPHA": 50, "R-ZZBRAVO": 0 });
  assert.deepEqual(allocate({ total: 50, votes: [["R-ZZALPHA", 4], ["R-ZZBRAVO", 4], ["R-ZZCHARLIE", 2]], winnerTakeAll: 0.5 }),
    { "R-ZZALPHA": 20, "R-ZZBRAVO": 20, "R-ZZCHARLIE": 10 });
  assert.deepEqual(allocate({ total: 0, votes: [["R-ZZALPHA", 1]] }), { "R-ZZALPHA": 0 });
});

test("the contest schedule sits after lock 0 on the weekly locks and never exceeds a party's pledged total", () => {
  const sched = contestSchedule({ cfg, weeks });
  assert.ok(sched.length > 0);
  for (const p of cfg.league.parties) {
    const mine = sched.filter((c) => c.party === p);
    assert.equal(mine.length, cfg.scoring.calibration.simulation.contests.schedule[p].length);
    assert.ok(mine.reduce((a, c) => a + c.total, 0) <= cfg.league.delegates[p].pledged);
    assert.deepEqual(mine.map((c) => c.date), [...mine.map((c) => c.date)].sort(), "numbered in date order");
  }
  for (const c of sched) assert.ok(c.date > weeks[0].lock_date, `${c.id} is after lock 0, so some roster holds it`);
  assert.equal(new Set(sched.map((c) => c.id)).size, sched.length);
  const bad = { ...cfg, scoring: { ...cfg.scoring, calibration: { ...cfg.scoring.calibration, simulation: { ...cfg.scoring.calibration.simulation,
    contests: { ...cfg.scoring.calibration.simulation.contests, schedule: { D: [{ after_lock: 999, days: 1, share: 0.1 }] } } } } } };
  assert.throws(() => contestSchedule({ cfg: bad, weeks }), /after_lock 999/);
  const peak = peakDay({ cfg, weeks });
  assert.ok(sched.some((c) => c.date === peak), "the volatility peak is a contest day");
  for (const p of cfg.league.parties) {
    const mine = sched.filter((c) => c.party === p);
    const by = mine.filter((c) => c.date <= peak).reduce((a, c) => a + c.total, 0);
    assert.ok(by >= 0.5 * mine.reduce((a, c) => a + c.total, 0), `${p} has allocated half its scheduled delegates by the peak`);
  }
});

test("simulated contests are valid league/results.yml records, deterministic, and favour the market leader", () => {
  const world = makeWorld({ cfg, weeks, draft, seed: "test-contests" });
  const contests = simulateContests({ cfg, weeks, world, seed: "test-contests" });
  assert.deepEqual(simulateContests({ cfg, weeks, world, seed: "test-contests" }), contests);
  const doc = { meta: { version: "1.0.0" }, nominees: [], contests };
  assert.deepEqual(validate(resultsSchema.schema, doc).errors, []);
  // Against the synthetic events they name (as the scorer sees them), every link
  // resolves: no error, and no "matches no contest" or "forgot to link" warning.
  const linked = resultsSchema.crossChecks(doc, { ...resultsContext(withContestEvents({ cfg, weeks })), plausibility: null });
  assert.deepEqual(linked.errors, []);
  assert.deepEqual(linked.warnings, []);
  for (const c of contests) for (const r of c.revisions) {
    assert.ok(Number.isInteger(r.contest_delegates) && r.contest_delegates >= 1, `${c.id} records contest_delegates`);
    assert.ok(Object.values(r.delegates).reduce((a, n) => a + n, 0) <= r.contest_delegates);
  }
  assert.ok(contests.some((c) => c.revisions.length > 1), "some contests are revised on certification");
  let leaderTop = 0;
  for (const c of contests) {
    const t = world.index.get(c.date);
    const field = world.candidates.filter((x) => x.party === c.party && x.enter <= t && (x.exit === null || x.exit > t));
    const leader = field.sort((a, b) => world.prices.get(b.id)[t] - world.prices.get(a.id)[t])[0].id;
    const d = c.revisions[0].delegates;
    const top = Object.keys(d).sort((a, b) => d[b] - d[a])[0];
    if (top === leader) leaderTop++;
  }
  assert.ok(leaderTop / contests.length > 0.5, `the market leader topped ${leaderTop}/${contests.length} contests`);
});

test("the earliest contests of each party are early, as many as config/league.yml marks early, each linked to a synthetic event marked early", () => {
  const sched = contestSchedule({ cfg, weeks });
  const want = Object.fromEntries(cfg.league.parties.map((p) => [p,
    cfg.league.calendar.events.filter((e) => e.kind === "contest" && e.party === p && e.early === true).length]));
  assert.deepEqual(want, { D: 6, R: 1 }, "six Democratic early-window contests, one Republican (Iowa)");
  assert.deepEqual(earlyCounts(cfg), want);
  const events = contestEvents({ cfg, weeks });
  assert.equal(events.length, sched.length);
  for (const p of cfg.league.parties) {
    const mine = sched.filter((c) => c.party === p);
    assert.deepEqual(mine.map((c) => c.early), mine.map((_, i) => i < want[p]), `the first ${want[p]} ${p} contests, in date order`);
  }
  for (const s of sched) {
    const e = events.find((x) => x.id === s.event);
    assert.deepEqual([e.kind, e.party, e.date, e.early === true], ["contest", s.party, s.date, s.early]);
  }
  const swapped = withContestEvents({ cfg, weeks }).league.calendar;
  assert.equal(buildEvents(swapped).filter((e) => e.early).length, want.D + want.R);
  assert.deepEqual(buildWeeks(swapped), weeks, "the weeks are untouched");
  assert.ok(swapped.events.some((e) => e.kind === "convention"), "the conventions stay: they date the nominations");
  assert.deepEqual(earlyCounts(withContestEvents({ cfg, weeks })), want, "swapping is idempotent");
});

test("contestsKnownAt keeps only the revisions recorded by a moment", () => {
  const contests = [
    { id: "zz-d-contest-01", party: "D", label: "x", date: "2028-01-22", source: "test", revisions: [
      { recorded_at: "2028-01-23T10:00", recorded_by: "t", delegates: { "D-ZZALPHA": 5 } },
      { recorded_at: "2028-02-06T10:00", recorded_by: "t", delegates: { "D-ZZALPHA": 4 } },
    ] },
    { id: "zz-d-contest-02", party: "D", label: "y", date: "2028-03-07", source: "test", revisions: [
      { recorded_at: "2028-03-08T10:00", recorded_by: "t", delegates: { "D-ZZALPHA": 9 } },
    ] },
  ];
  const known = contestsKnownAt(contests, "2028-02-04T23:59");
  assert.equal(known.length, 1);
  assert.equal(known[0].revisions.length, 1);
  assert.equal(contestsKnownAt(contests, "2028-02-06T10:00")[0].revisions.length, 2, "a revision recorded AT the moment is known");
  assert.equal(contests[0].revisions.length, 2, "the input is not mutated");
});

test("a synthetic season pays delegate dividends and the early-state bonus through the real scorer, at the configured rates", () => {
  const per = Object.values(SEASON.per);
  const dividends = per.reduce((a, x) => a + x.dividends, 0);
  const early = per.reduce((a, x) => a + x.early, 0);
  assert.ok(dividends > 0, "candidates rostered over contests were paid");
  assert.ok(early > 0 && early < dividends, "the early contests paid an early-state bonus, on top of the delegate dividends");
  const none = { ...cfg, scoring: { ...cfg.scoring, results: { ...cfg.scoring.results, delegate_payout: 0, early_state_bonus: 0 } } };
  const zero = simulateSeason({ cfg: none, seed: "test-season:0", teams: 8 });
  assert.deepEqual(zero.scoring_errors, []);
  assert.equal(Object.values(zero.per).reduce((a, x) => a + x.dividends, 0), 0, "no rate, no dividends: the rates come from config, through scoreSeason");
});
