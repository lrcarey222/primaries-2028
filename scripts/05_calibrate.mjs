#!/usr/bin/env node
/* ============================================================================
   05 — calibrate the season-long format on thousands of synthetic seasons.
   ----------------------------------------------------------------------------
   usage: node scripts/05_calibrate.mjs [--seasons=N] [--seed=S] [--teams=M]
                                        [--room=contested|ignored]
                                        [--workers=W] [--sweep=200,240,300] [--json]

   Plays `calibration.synthetic_seasons` whole seasons IN MEMORY (design
   section 19) on fictional worlds (scripts/lib/simulate.js: ZZ candidates
   whose prices move as a martingale, fields that narrow through the primaries,
   dropouts, late entrants that must age into the pool; the nominee formally
   chosen at each party's convention), with synthetic primaries and caucuses
   (scripts/lib/simulate_contests.js, recorded and sometimes revised like the
   Chair's league/results.yml `contests`; the first few of each party are
   early contests). Every season runs the REAL code, in the real order:

     lib/market.js buildLockRecord   the draft-pool lock (the supply check: an
                                     error), then every weekly lock: reference
                                     price, eligibility, min_bid, settlement
                                     prices, contest and nominee snapshots
     lib/auction_draft.js            the bots' nomination auction
                                     (scripts/lib/simulate_auction.js asks
                                     nominationSeat, skipReason, maxBid and
                                     autoNomination for every legality
                                     question), then replayDraft of the
                                     recorded league/draft.yml (requireComplete)
     lib/rosters.js draftRosters     week 1: the purchases, unspent cash as FAAB
     lib/transactions.js processWeek trades (lib/trades.js), then FAAB waivers
                                     (lib/waivers.js) on the lock's sealed
                                     eligible and min_bid, with the waiver
                                     standings published after week k-1
                                     (lib/waivers.js waiverStandings: the
                                     nomination order at lock 1)
     lib/season.js scoreSeason       moves, delegate dividends and the early-state
                                     bonus (lib/dividends.js), H2H bonuses
                                     (lib/schedule.js), settlement, standings
                                     (lib/leaderboard.js rankTeams)

   THE MANAGERS are the five strategies of the Chair's 2026-12-07 auction-draft
   study (calibration.simulation.bots: stars, depth, balanced, hedger, idle;
   scripts/lib/simulate_auction.js and simulate.js botClaims). Each season
   seats them in a BALANCED LINE-UP (simulate_auction.js lineup): every
   strategy holds floor(M/5) teams and the M mod 5 extra teams rotate over
   every subset of strategies with the season index, so over a multiple of
   patternCount(M) seasons each strategy holds exactly a fifth of the seats.
   --room picks how the room prices the favourites (simulate_auction.js
   ROOMS): contested (the default; every bot bids up to 3 x the minimum for a
   party's top three) or ignored (only the plans bid).

   The waiver standings at lock k are the standings after week k-1. Calling
   scoreSeason afresh every week would cost O(weeks^2) per season, so they come
   from weeklyStandings(), which steps the same lib/season.js pieces
   (moveRows, dividendRows, weekScores, lib/schedule.js h2hRows, rankTeams) one
   week at a time; at the end of every season each week's standings are
   checked against the full scoreSeason and any difference stops the run, so a
   waiver tiebreak in a simulated season is decided exactly as in the league.

   SUPPLY. The draft-pool lock refuses to seal when a party has fewer eligible
   candidates than the league has teams (lib/rosters.js supplyCheck); such a
   world is unplayable and counted. Supply at teams.min / expected / max is
   reported for every world.

   THE H2H SWEEP. --sweep re-scores every simulated season at each listed
   h2h.win_bonus, holding every purchase, claim and trade fixed: a team's total
   at bonus B is (total - its H2H points) + B x (wins + ties/2), ranked by the
   real lib/leaderboard.js rankTeams. (The only thing held fixed that a
   different bonus could change is the waiver tiebreak order, which uses the
   standings; it decides only equal bids.) The configured bonus is always in
   the sweep, and its row equals the main table.

   TARGETS (calibration.targets; design section 19). A target is a band on a
   proportion (min / max), a ceiling relative to the fair share 1/M
   (max_ratio_to_fair), or report_only (printed, never pass or fail). It
   reports each (PASS / FAIL / REPORT), the headline numbers, and a
   recommendation. It NEVER edits config: meta.tuned is the Chair's (or the
   calibration task's) edit, made only when every pass/fail target passes.

   Deterministic: same config + seed + room => same table, whatever --workers is.
   ============================================================================ */
import { cpus } from "node:os";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { loadConfigs, log } from "./lib/io.js";
import { buildWeeks, draftWindow } from "../lib/calendar.js";
import { buildLockRecord } from "../lib/market.js";
import { auctionPool, bidRules, nominationOrder, replayDraft, DRAFT_VERSION, DRAFT_FORMAT, POOL_REF } from "../lib/auction_draft.js";
import { draftRosters, rosterMap, faabMap, rosterRules } from "../lib/rosters.js";
import { processWeek, lockInputs } from "../lib/transactions.js";
import { waiverStandings } from "../lib/waivers.js";
import { normaliseLock, scoreSeason, moveRows, dividendRows, weekScores, contribution } from "../lib/season.js";
import { rankTeams, standingsOrder } from "../lib/leaderboard.js";
import { settlingAt, nomineeSnapshot, settlementLocks } from "../lib/settlement.js";
import { contestSnapshot, creditKey, prepareContests, DIVIDEND_KINDS } from "../lib/dividends.js";
import { matchupsForWeek, h2hRows } from "../lib/schedule.js";
import { roundPoints, formatPoints } from "../lib/points.js";
import { isMissing } from "../lib/na.js";
import { makeWorld, marketInputs, marketView, rngFor, botClaims, botOffer, botAccepts, TRADERS, sd, priceOn } from "./lib/simulate.js";
import { runAuction, lineup, patternCount, DEFAULT_ROOM, ROOMS } from "./lib/simulate_auction.js";
import { simulateContests, contestsKnownAt, withContestEvents, peakDay, RECORDED_BY } from "./lib/simulate_contests.js";

/** Chance per week that a trading bot proposes a trade (before the deadline). */
export const TRADE_CHANCE = 0.25;
const HALF = 2; // a tied matchup counts half a win

const byId = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** The strategies the calibration seats, from calibration.simulation.bots (each once, in config order). */
export const strategiesOf = (cfg) => [...new Set(cfg.scoring.calibration.simulation.bots)];

/** One lock, in memory: buildLockRecord on the world's inputs. */
function lockFor({ cfg, world, lock, kind, teams, priorLocks = [], rostered = [], settling = {}, meta = {} }) {
  const inputs = marketInputs(world, lock, cfg);
  return buildLockRecord({
    lock, kind, scoring: cfg.scoring, league: cfg.league,
    teams: { count: teams, basis: "calibration" },
    ...inputs,
    predictit: { status: "not_run", reason: "calibration", by_candidate: {} },
    priorLocks, rostered, settling,
    meta: { generated_at: lock.locks_at, mode: "fixture", sources: { scoring: "calibration world (fictional)" }, gaps: [], ...meta },
  });
}

/** The draft-pool lock entry (lib/calendar.js draftWindow), in buildWeeks() shape. */
export function draftLockEntry(cfg) {
  const d = draftWindow(cfg.league.calendar);
  return { k: null, tag: "draft", lock_date: d.pool_lock_date, price_lock: d.pool_lock, locks_at: d.pool_locks_at, claim_deadline: null };
}

/**
 * The draft-pool lock at `teams`. playable is false when the supply check
 * refuses it (a party with fewer eligible candidates than teams x
 * roster.min_per_party): the Chair could not hold the draft.
 * @returns {{record, errors: string[], playable: boolean}}
 */
export function draftPoolLock({ cfg, world, teams }) {
  const out = lockFor({ cfg, world, lock: draftLockEntry(cfg), kind: "draft", teams });
  return { record: out.record, errors: out.errors, playable: out.errors.length === 0 };
}

/**
 * Per team, the early-state bonus in its credited dividends: for each credit
 * (lib/dividends.js creditKey), the early component of the value in force on
 * its latest row. A credit's rows sum to that value (each adjustment is the
 * change in it), so this is the part of the dividends the bonus paid.
 */
export function earlyBonusByTeam(rows) {
  const latest = new Map();
  for (const r of rows) {
    if (!DIVIDEND_KINDS.includes(r.kind) || r.voided) continue;
    latest.set(creditKey({ contest: r.inputs?.contest, week: r.inputs?.roster_week, candidate: r.candidate, team: r.team }), r);
  }
  const out = {};
  for (const r of latest.values()) out[r.team] = (out[r.team] ?? 0) + (Number(r.inputs?.early_component) || 0);
  return out;
}

/**
 * The standings after each week, one week at a time, as lib/season.js
 * scoreSeason computes them for a season without rulings (the calibrator's
 * seasons have none). simulateSeason checks every week against scoreSeason.
 * @param {object} args { cfg, weeks, teams: [{id}], contests }
 * @returns {{step: (k, locks, rosters) => object[]}} step returns rankTeams() output
 */
export function weeklyStandings({ cfg, weeks, teams, contests }) {
  const { scoring, league } = cfg;
  const { precision } = scoring.points;
  const ids = teams.map((t) => t.id).sort(byId);
  const totals = Object.fromEntries(ids.map((t) => [t, { moves: 0, dividends: 0, h2h: 0, total: 0 }]));
  const records = Object.fromEntries(ids.map((t) => [t, { w: 0, l: 0, t: 0 }]));
  const credited = new Map();
  const seed = `${scoring.endgame.tiebreak_seed}:${league.league.season}`;
  const bucket = { move: "moves", dividend: "dividends", dividend_adjustment: "dividends", h2h: "h2h" };
  const prices = (lock) => new Map(lock.candidates.map((c) => [c.candidate, { p: c.p, party: c.party, ruled: false, settled: c.settled }]));
  return {
    step(k, locks, rosters) {
      const settled = settlementLocks(locks);
      const frozen = new Set(league.parties.filter((p) => settled[p] && settled[p].k < k));
      const moves = moveRows({ k, rosters: rosters[k], open: prices(locks[k - 1]), close: prices(locks[k]), frozen, scoring });
      const prepared = prepareContests({
        contests, weeks, finalLock: weeks[weeks.length - 1].k, delegates: league.delegates,
        snapshots: Object.fromEntries(Object.entries(locks).map(([n, l]) => [n, l.contest_revisions ?? null])),
        events: league.calendar?.events ?? null,
      });
      const div = dividendRows({ k, contests: prepared.contests, rostersFor: (w) => rosters[w] ?? null, credited, scoring });
      for (const r of div.rows) {
        const key = creditKey({ contest: r.inputs.contest, week: r.inputs.roster_week, candidate: r.candidate, team: r.team });
        credited.set(key, roundPoints((credited.get(key) ?? 0) + r.value, precision));
      }
      const scores = weekScores([...moves, ...div.rows], ids, precision);
      const matchups = matchupsForWeek(k, { teams: ids, seed: scoring.h2h.seed });
      const h2h = h2hRows({ k, matchups, scores, winBonus: scoring.h2h.win_bonus, precision, scoringVersion: scoring.meta.version });
      for (const r of [...moves, ...div.rows, ...h2h]) {
        const b = bucket[r.kind];
        totals[r.team][b] = roundPoints(totals[r.team][b] + contribution(r), precision);
      }
      for (const t of ids) {
        totals[t].total = roundPoints(totals[t].moves + totals[t].dividends + totals[t].h2h, precision);
        const res = h2h.find((r) => r.team === t)?.inputs?.result;
        if (res === "win") records[t].w++;
        else if (res === "loss") records[t].l++;
        else if (res === "tie") records[t].t++;
      }
      return rankTeams(ids.map((id) => ({
        id, total: totals[id].total, dividends: totals[id].dividends, h2h_wins: records[id].w + records[id].t / HALF,
      })), { seed });
    },
  };
}

/** The parties not settled at a (normalised) lock. */
export const openPartiesAt = (lock, parties) => new Set(parties.filter((p) => lock?.parties?.[p]?.status !== "settled"));

/**
 * Play the bots' auction on a draft-pool lock and record it as league/draft.yml
 * would hold it. Shared with scripts/90_rehearse_season.mjs.
 * @param {object} args { cfg, poolRecord: the draft-pool lock record (or its parsed file),
 *   teams: ids, styles: {team: strategy}, orderSeed: the seed the order is drawn with,
 *   recordedSeed: the order_seed to write (null: the pool lock's sha256), seed, room, heldOn }
 * @returns {{draft, auction, pool, order}}
 */
export function botAuction({ cfg, poolRecord, teams, styles, orderSeed, recordedSeed = orderSeed, seed, room = DEFAULT_ROOM, heldOn }) {
  const bid = bidRules(cfg.scoring);
  const pool = auctionPool(poolRecord, bid);
  const order = nominationOrder({ teams, seed: orderSeed });
  const auction = runAuction({ pool, order, styles, rules: rosterRules(cfg.league), budget: bid.budget, seed, room });
  const draft = {
    version: DRAFT_VERSION, format: DRAFT_FORMAT, pool_ref: POOL_REF, order_seed: recordedSeed, order: null,
    held_on: heldOn, nominations: auction.nominations,
  };
  return { draft, auction, pool, order };
}

/**
 * Play one season. Returns plain per-season facts (serialisable, for workers).
 * @param {object} args {cfg, seed, teams: M, index: the season's number (the line-up rotation), room}
 */
export function simulateSeason({ cfg: base, seed, teams: M, index = 0, room = DEFAULT_ROOM }) {
  const weeksAll = buildWeeks(base.league.calendar);
  const cfg = withContestEvents({ cfg: base, weeks: weeksAll });
  const parties = cfg.league.parties;
  const rules = rosterRules(cfg.league);
  const tz = cfg.league.calendar.timezone;
  const draftW = draftWindow(cfg.league.calendar);
  const world = makeWorld({ cfg, weeks: weeksAll, draft: draftW, seed, peakDay: peakDay({ cfg, weeks: weeksAll }) });
  const contests = simulateContests({ cfg, weeks: weeksAll, world, seed });
  const recordedTime = cfg.scoring.calibration.simulation.contests.recorded_time;
  const nominees = parties.filter((p) => world.nominations[p].nominee).map((p) => ({
    party: p, winner: world.nominations[p].nominee,
    source: "Synthetic convention roll call (scripts/lib/simulate.js); fictional",
    recorded_by: RECORDED_BY, recorded_at: `${world.nominations[p].recorded_on}T${recordedTime}`,
    nominated_on: world.nominations[p].convention_ends,
  }));

  /* Supply at every league size the config allows, on this world. */
  const supply = {};
  for (const [label, n] of Object.entries({ min: cfg.league.teams.min, expected: cfg.league.teams.expected, max: cfg.league.teams.max })) {
    supply[label] = lockFor({ cfg, world, lock: draftLockEntry(cfg), kind: "draft", teams: n }).errors.length === 0;
  }

  /* The draft-pool lock and the auction. */
  const poolLock = draftPoolLock({ cfg, world, teams: M });
  const teamIds = Array.from({ length: M }, (_, i) => `m${i + 1}`);
  const seats = lineup({ teams: M, index, strategies: strategiesOf(cfg), seed });
  const styles = Object.fromEntries(teamIds.map((t, i) => [t, seats[i]]));
  const base0 = { seed, index, room, teams: M, supply, playable: poolLock.playable, styles };
  if (!poolLock.playable) return { ...base0, complete: false };
  const orderSeed = `${seed}:draft-order`;
  const { draft, auction, pool, order } = botAuction({ cfg, poolRecord: poolLock.record, teams: teamIds, styles, orderSeed, seed, room, heldOn: draftW.held_by });
  const bid = bidRules(cfg.scoring);
  const replay = replayDraft({ draft, pool, teams: teamIds, rules, budget: bid.budget, requireComplete: true });
  if (replay.errors.length) {
    if (replay.errors.every((e) => /ended the draft without/.test(e))) return { ...base0, complete: false, draft_failed: true, draft_errors: replay.errors };
    throw new Error(`season ${seed}: the simulated auction is invalid: ${replay.errors.join("; ")}`);
  }
  const p0 = new Map(pool.map((c) => [c.id, c.p ?? 0]));
  const unsold = replay.available;
  const draftStats = {
    nominations: draft.nominations.length,
    passes: auction.passes,
    forced: auction.forced,
    sold: replay.sales.length,
    unsold: unsold.length,
    free_agent_mass: Object.fromEntries(parties.map((p) => [p, unsold.filter((c) => c.party === p).reduce((a, c) => a + (c.p ?? 0), 0)])),
  };

  /* The weekly locks, trades and waivers. */
  const rosters = { 1: draftRosters({ teams: teamIds, sales: replay.sales, cash: replay.cash }) };
  const locks = {};
  const priorLocks = [];
  const teams = teamIds.map((id) => ({ id, name: id }));
  const stats = { waivers_won: 0, claims: 0, faab_spent: 0, trades_done: 0, trades_offered: 0, thin_weeks: 0 };
  const adds = Object.fromEntries(teamIds.map((t) => [t, { won: 0, spent: 0 }]));
  const rng = rngFor(`${seed}:managers`);
  const views = {};
  let finalLock = null;
  const weekly = weeklyStandings({ cfg, weeks: weeksAll, teams, contests });
  const published = {}; // k -> the standings after week k

  for (const lock of weeksAll) {
    const k = lock.k;
    const known = nominees.filter((n) => n.recorded_at <= lock.price_lock);
    const settledBefore = {};
    for (const l of priorLocks) for (const [p, s] of Object.entries(l.parties ?? {})) if (s?.status === "settled" && settledBefore[p] === undefined) settledBefore[p] = s.settled_at;
    const settling = settlingAt({ nominees: known, lock, settledBefore });
    const rostered = Object.values(rosterMap(rosters[Math.max(1, k)])).flat();
    const { record, supply: sup } = lockFor({
      cfg, world, lock, kind: "week", teams: M, priorLocks, rostered, settling,
      meta: {
        contest_revisions: contestSnapshot(contestsKnownAt(contests, lock.price_lock)),
        nominees: nomineeSnapshot(known),
        ...(k === 0 ? { draft_sha256: "calibration (in memory)" } : {}),
      },
    });
    if (!sup.ok) stats.thin_weeks++;
    priorLocks.push({ k, parties: record.meta.parties, candidates: record.candidates });
    locks[k] = normaliseLock(record, k);
    if (parties.every((p) => record.meta.parties[p].status === "settled")) { finalLock = k; break; }
    if (k === 0) continue;

    /* Lock k's moves (the bots decide at the claim deadline, from what is public then). */
    if (k >= 2) published[k - 1] = weekly.step(k - 1, locks, rosters);
    const standings = k === 1
      ? waiverStandings({ k, draftOrder: order })
      : waiverStandings({ k, published: standingsOrder(published[k - 1]) });
    views[k] = marketView(world, lock, cfg);
    delete views[k - 3];
    const view = views[k];
    const map = rosterMap(rosters[k]);
    const faab = faabMap(rosters[k]);
    const owned = new Set(Object.values(map).flat());
    const lastEligible = new Set(locks[k - 1].candidates.filter((c) => c.eligible).map((c) => c.candidate));
    const openParties = openPartiesAt(locks[k - 1], parties);
    const claims = [];
    for (const t of teamIds) {
      const doc = botClaims({
        style: styles[t], team: t, k, view, past: views[k - 2] ?? null, roster: map[t], faab: faab[t], owned,
        eligible: lastEligible, openParties, hedgeParty: auction.teams[t].hedge_party, cfg,
      });
      if (doc) claims.push(doc);
    }
    const trades = [];
    if (lock.trades_open) {
      for (const t of teamIds) {
        if (!TRADERS.includes(styles[t]) || rng() >= TRADE_CHANCE) continue;
        const offer = botOffer({ team: t, k, view, rosters: map, styles, rules, rng });
        if (!offer) continue;
        stats.trades_offered++;
        if (botAccepts({ style: styles[offer.to], terms: offer, view })) trades.push({ terms: offer, accepted_at: lock.opens_at });
      }
    }
    const { eligible, minBids } = lockInputs(locks[k]);
    const out = processWeek({
      lock, rosters: rosters[k], claims, trades, vetoes: [], eligible, minBids, standings,
      scoring: cfg.scoring, rules, timeZone: tz, prices_sha256: null, inputs_sha256: null,
    });
    if (out.errors.length) throw new Error(`season ${seed}, lock ${k}: ${out.errors.join("; ")}`);
    rosters[k + 1] = out.next;
    stats.claims += out.record.waivers.length;
    for (const w of out.record.waivers) {
      if (w.status !== "won") continue;
      stats.waivers_won++;
      stats.faab_spent += w.bid;
      adds[w.team].won++;
      adds[w.team].spent += w.bid;
    }
    stats.trades_done += out.record.trades.filter((t) => t.status === "done").length;
  }

  if (finalLock === null) return { ...base0, complete: false, stats, draft: draftStats };
  const season = scoreSeason({
    scoring: cfg.scoring, league: cfg.league, weeks: weeksAll, teams, locks, rosters, contests, nominees, overrides: [], through: finalLock,
  });
  const errors = season.issues.filter((i) => i.level === "error").map((i) => i.message);
  for (const [k, st] of Object.entries(published)) {
    const full = season.weeks.find((w) => w.k === Number(k))?.standings ?? [];
    const a = st.map((e) => `${e.id}:${e.total}`).join(",");
    const b = full.map((e) => `${e.id}:${e.total}`).join(",");
    if (a !== b) throw new Error(`season ${seed}: the waiver standings after week ${k} (${a}) differ from scoreSeason's (${b})`);
  }
  const early = earlyBonusByTeam(season.weeks.flatMap((w) => w.rows));
  const settlementPts = {};
  for (const w of season.weeks) {
    for (const r of w.rows) if (r.kind === "move" && r.inputs?.settled && !isMissing(r.value)) settlementPts[r.team] = (settlementPts[r.team] ?? 0) + r.value;
  }
  const mid = Math.floor(finalLock / 2);
  const midWeek = season.weeks.find((w) => w.k === mid);
  const nomineeIds = new Set(nominees.map((n) => n.winner));
  const lastRosters = rosterMap(rosters[Math.max(...Object.keys(rosters).map(Number).filter((w) => w <= finalLock))]);
  const per = Object.fromEntries(teamIds.map((t) => {
    const tot = season.totals[t];
    const rec = season.records[t];
    const a = auction.teams[t];
    return [t, {
      total: tot.total, moves: tot.moves, dividends: tot.dividends, h2h: tot.h2h,
      wins: rec.w + rec.t / HALF, early: early[t] ?? 0, settlement: settlementPts[t] ?? 0,
      mid_total: midWeek.totals[t].total, mid_h2h: midWeek.totals[t].h2h,
      mid_wins: midWeek.records[t].w + midWeek.records[t].t / HALF, mid_dividends: midWeek.totals[t].dividends,
      seat: order.indexOf(t), style: styles[t],
      draft_spend: a.spend, draft_picks: a.roster.length, draft_mass: a.roster.reduce((s, g) => s + (p0.get(g) ?? 0), 0),
      faab0: replay.cash[t], adds: adds[t].won, faab_spent: adds[t].spent,
      nominees_owned: (lastRosters[t] ?? []).filter((g) => nomineeIds.has(g)).length,
    }];
  }));
  return {
    ...base0,
    complete: season.complete,
    final_lock: finalLock,
    mid_week: mid,
    settlements: Object.fromEntries(Object.entries(season.settlements).map(([p, s]) => [p, s.k])),
    nominee_drafted: [...nomineeIds].filter((id) => replay.sales.some((x) => x.candidate === id)).length,
    nominee_price_at_draft: [...nomineeIds].map((id) => priceOn(world, id, draftW.pool_lock_date)),
    per,
    stats,
    draft: draftStats,
    scoring_errors: errors,
    tiebreak_seed: `${cfg.scoring.endgame.tiebreak_seed}:${cfg.league.league.season}`,
  };
}

/* --------------------------------------------------------------------------
   Metrics (any H2H bonus, from the per-season facts)
   -------------------------------------------------------------------------- */

const meanOf = (xs) => {
  const v = xs.filter((x) => typeof x === "number" && Number.isFinite(x));
  return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
};
const ratio = (a, b) => (b > 0 ? a / b : null);

/** Rank a season's teams with H2H bonus `bonus` (lib/leaderboard.js rankTeams). */
function rankAt(r, bonus, { mid = false } = {}) {
  const entries = Object.entries(r.per).map(([id, x]) => {
    const total = mid ? x.mid_total - x.mid_h2h + bonus * x.mid_wins : x.total - x.h2h + bonus * x.wins;
    return { id, total, h2h_wins: mid ? x.mid_wins : x.wins, dividends: mid ? x.mid_dividends : x.dividends };
  });
  return rankTeams(entries, { seed: r.tiebreak_seed });
}

/**
 * Every target metric (and the extras) for H2H bonus `bonus`.
 *   idle_team_win_share       seasons won by idle teams / idle team-seasons (a team's
 *                             win rate; fair is 1/M)
 *   nomination_seat_fairness  max over nomination seats of |seat's win share - 1/M|
 *   strategy_worst_gap        max over strategies of |its share of season wins - its
 *                             share of the seats| (1/5 with balanced line-ups)
 * @param {object[]} results simulateSeason() facts
 */
export function metricsAt(results, bonus) {
  const done = results.filter((r) => r.complete);
  const shares = { h2h: [], dividends: [], early: [], settlement: [] };
  let lastWon = 0;
  let leaderWon = 0;
  let seatsAll = 0;
  let winnerOwnsNominee = 0;
  const seatWins = new Map();
  const seasonsAt = new Map();
  const strat = {};
  for (const r of done) {
    const ranked = rankAt(r, bonus);
    const winner = ranked[0].id;
    const ids = Object.keys(r.per);
    const M = ids.length;
    const totals = ids.map((t) => r.per[t].total - r.per[t].h2h + bonus * r.per[t].wins);
    const spread = sd(totals);
    shares.h2h.push(ratio(sd(ids.map((t) => bonus * r.per[t].wins)), spread));
    shares.dividends.push(ratio(sd(ids.map((t) => r.per[t].dividends)), spread));
    shares.early.push(ratio(sd(ids.map((t) => r.per[t].early)), spread));
    shares.settlement.push(ratio(sd(ids.map((t) => r.per[t].settlement)), spread));
    for (const t of ids) {
      const s = (strat[r.per[t].style] ??= { seats: 0, wins: 0 });
      s.seats++;
      if (t === winner) s.wins++;
    }
    seatsAll += M;
    if ((r.per[winner].nominees_owned ?? 0) > 0) winnerOwnsNominee++;
    const midRanked = rankAt(r, bonus, { mid: true }).filter((e) => e.rank !== null);
    if (midRanked.length) {
      if (midRanked[midRanked.length - 1].id === winner) lastWon++;
      if (midRanked[0].id === winner) leaderWon++;
    }
    seasonsAt.set(M, (seasonsAt.get(M) ?? 0) + 1);
    const key = `${M}:${r.per[winner].seat}`;
    seatWins.set(key, (seatWins.get(key) ?? 0) + 1);
  }
  // Nomination-seat fairness: the largest gap between any seat's win share and 1/M.
  let seatGap = null;
  const bySeat = {};
  for (const [M, n] of seasonsAt) {
    for (let s = 0; s < M; s++) {
      const w = (seatWins.get(`${M}:${s}`) ?? 0) / n;
      bySeat[s + 1] = w;
      const gap = Math.abs(w - 1 / M);
      seatGap = seatGap === null ? gap : Math.max(seatGap, gap);
    }
  }
  // Strategies: share of season wins against share of seats.
  const n = done.length;
  const byStrategy = {};
  let worst = null;
  for (const s of Object.keys(strat).sort()) {
    const x = strat[s];
    const share = x.wins / n;
    const fair = x.seats / seatsAll;
    byStrategy[s] = { win_share: share, seat_share: fair, win_rate_per_team: x.wins / x.seats, seats_per_season: x.seats / n };
    const gap = Math.abs(share - fair);
    worst = worst === null ? gap : Math.max(worst, gap);
  }
  const idle = strat.idle;
  return {
    metrics: {
      h2h_share_of_spread: meanOf(shares.h2h),
      dividend_share_of_spread: meanOf(shares.dividends),
      early_bonus_share_of_spread: meanOf(shares.early),
      idle_team_win_share: idle && idle.seats ? idle.wins / idle.seats : null,
      nomination_seat_fairness: seatGap,
      strategy_worst_gap: n ? worst : null,
      last_at_midseason_wins: n ? lastWon / n : null,
      leader_at_midseason_wins: n ? leaderWon / n : null,
    },
    extras: {
      settlement_share_of_spread: meanOf(shares.settlement),
      by_strategy: byStrategy,
      win_share_by_nomination_seat: bySeat,
      winner_owns_a_nominee: n ? winnerOwnsNominee / n : null,
      idle_seats: idle?.seats ?? 0,
    },
  };
}

/**
 * Run the calibration. Returns {metrics, extras, targets, sweep, recommendation}.
 * @param {object} args { cfg, seasons, seed, teams, room, sweep: [bonus], onProgress, results (precomputed facts) }
 */
export function calibrate({ cfg = loadConfigs(), seasons, seed, teams, room = DEFAULT_ROOM, sweep = [], onProgress, results: given } = {}) {
  const cal = cfg.scoring.calibration;
  const N = seasons ?? cal.synthetic_seasons;
  const S = seed ?? cal.seed;
  const M = teams ?? cfg.league.teams.expected;
  const results = given ?? [];
  if (!given) {
    for (let i = 0; i < N; i++) {
      results.push(simulateSeason({ cfg, seed: `${S}:${i}`, teams: M, index: i, room }));
      if (onProgress) onProgress(i + 1, N);
    }
  }
  return summarise({ cfg, results, seasons: N, seed: S, teams: M, room, sweep });
}

/** The report from per-season facts (shared by the in-process and the worker paths). */
export function summarise({ cfg, results, seasons, seed, teams, room = DEFAULT_ROOM, sweep = [] }) {
  const bonus = cfg.scoring.h2h.win_bonus;
  const { metrics, extras } = metricsAt(results, bonus);
  const done = results.filter((r) => r.complete);
  const sum = (f) => done.reduce((a, r) => a + f(r), 0);
  const perTeam = (k) => meanOf(done.flatMap((r) => Object.values(r.per).map((x) => x[k])));
  const spreadOf = (k) => meanOf(done.map((r) => sd(Object.values(r.per).map((x) => x[k]))));
  Object.assign(extras, {
    seasons,
    seed,
    teams,
    room,
    line_up_patterns: patternCount(teams, strategiesOf(cfg)),
    complete_seasons: done.length,
    unplayable_seasons: results.filter((r) => !r.playable).length,
    failed_drafts: results.filter((r) => r.draft_failed).length,
    win_bonus: bonus,
    draft_supply_failure_share: { min: share(results, (r) => !r.supply.min), expected: share(results, (r) => !r.supply.expected), max: share(results, (r) => !r.supply.max) },
    thin_weekly_lock_share: ratio(sum((r) => r.stats.thin_weeks), sum((r) => r.final_lock + 1)),
    average_final_lock: meanOf(done.map((r) => r.final_lock)),
    average_total_per_team: perTeam("total"),
    sd_of_totals: spreadOf("total"),
    sd_of_h2h: spreadOf("h2h"),
    average_dividends_per_team: perTeam("dividends"),
    average_early_bonus_per_team: perTeam("early"),
    average_settlement_points_per_team: perTeam("settlement"),
    waivers_won_per_season: meanOf(done.map((r) => r.stats.waivers_won)),
    claims_per_season: meanOf(done.map((r) => r.stats.claims)),
    faab_spent_per_team: meanOf(done.map((r) => r.stats.faab_spent / r.teams)),
    trades_per_season: meanOf(done.map((r) => r.stats.trades_done)),
    trade_offers_per_season: meanOf(done.map((r) => r.stats.trades_offered)),
    draft: {
      nominations: meanOf(done.map((r) => r.draft.nominations)),
      sold: meanOf(done.map((r) => r.draft.sold)),
      unsold: meanOf(done.map((r) => r.draft.unsold)),
      passes: meanOf(done.map((r) => r.draft.passes)),
      forced_nominations: meanOf(done.map((r) => r.draft.forced)),
      free_agent_mass: Object.fromEntries(cfg.league.parties.map((p) => [p, meanOf(done.map((r) => r.draft.free_agent_mass[p]))])),
    },
    by_strategy_season: byStyle(done),
    nominees_drafted_share: ratio(sum((r) => r.nominee_drafted), done.length * cfg.league.parties.length),
    seasons_with_scoring_errors: done.filter((r) => r.scoring_errors.length).length,
    scoring_error_examples: [...new Set(done.flatMap((r) => r.scoring_errors))].slice(0, 3),
  });
  const targets = bandTable(cfg.scoring.calibration.targets, metrics, { teams });
  const bonuses = [...new Set([...sweep, bonus])].sort((a, b) => a - b);
  const sweepRows = bonuses.map((b) => {
    const m = metricsAt(results, b).metrics;
    return { win_bonus: b, metrics: m, targets: bandTable(cfg.scoring.calibration.targets, m, { teams }) };
  });
  return { metrics, extras, targets, sweep: sweepRows, recommendation: recommend({ targets, extras, cfg, sweep: sweepRows }) };
}

const STYLE_KEYS = ["total", "moves", "dividends", "h2h", "draft_spend", "draft_picks", "draft_mass", "faab0", "adds", "faab_spent", "nominees_owned"];

/** Mean season facts per team, by strategy: {strategy: {total, moves, ..., nominees_owned}}. */
function byStyle(done) {
  const acc = {};
  for (const r of done) {
    for (const x of Object.values(r.per)) {
      const a = (acc[x.style] ??= { n: 0, ...Object.fromEntries(STYLE_KEYS.map((k) => [k, 0])) });
      a.n++;
      for (const k of STYLE_KEYS) a[k] += x[k] ?? 0;
    }
  }
  return Object.fromEntries(Object.keys(acc).sort().map((st) => [st, Object.fromEntries(STYLE_KEYS.map((k) => [k, acc[st][k] / acc[st].n]))]));
}

const share = (xs, f) => (xs.length ? xs.filter(f).length / xs.length : null);

/**
 * Each configured target against the metrics: {key, value, min, max, ratio, report, pass, known}.
 * max_ratio_to_fair r becomes the ceiling r / teams; a report_only target has pass null.
 */
export function bandTable(bands, metrics, { teams }) {
  return Object.entries(bands).map(([key, band]) => {
    const known = key in metrics;
    const value = known ? metrics[key] : null;
    const ceilings = [band.max, band.max_ratio_to_fair === undefined ? undefined : band.max_ratio_to_fair / teams].filter((x) => x !== undefined);
    const max = ceilings.length ? Math.min(...ceilings) : null;
    const min = band.min ?? null;
    const report = band.report_only === true;
    const inBand = known && value !== null && (min === null || value >= min) && (max === null || value <= max);
    return { key, value, min, max, ratio: band.max_ratio_to_fair ?? null, report, pass: report ? null : inBand, known };
  });
}

/** Do all pass/fail targets pass (report-only ones aside)? */
export const allPass = (targets) => targets.filter((t) => !t.report).every((t) => t.known && t.pass);

/** Plain-language advice from the failing bands. Never edits config. */
export function recommend({ targets, extras, cfg, sweep = [] }) {
  const lines = [];
  const fail = Object.fromEntries(targets.filter((t) => t.known && !t.report && !t.pass).map((t) => [t.key, t]));
  const over = (t) => t.max !== null && t.value > t.max;
  if (fail.h2h_share_of_spread) {
    const ok = sweep.filter((s) => s.targets.find((t) => t.key === "h2h_share_of_spread")?.pass).map((s) => s.win_bonus);
    lines.push(`Head-to-head bonuses are ${over(fail.h2h_share_of_spread) ? "too large" : "too small"} a share of the spread: ` +
      `${over(fail.h2h_share_of_spread) ? "lower" : "raise"} h2h.win_bonus (now ${cfg.scoring.h2h.win_bonus})` +
      (ok.length ? `; in the sweep ${ok.join(", ")} pass.` : "; widen --sweep to find a passing value."));
  }
  if (fail.dividend_share_of_spread) {
    lines.push(`Delegate dividends are ${over(fail.dividend_share_of_spread) ? "too large" : "too small"} a share of the spread: ` +
      `${over(fail.dividend_share_of_spread) ? "lower" : "raise"} results.delegate_payout (now ${cfg.scoring.results.delegate_payout}).`);
  }
  if (fail.early_bonus_share_of_spread) {
    lines.push(`The early-state bonus is ${over(fail.early_bonus_share_of_spread) ? "too large" : "too small"} a share of the spread: ` +
      `${over(fail.early_bonus_share_of_spread) ? "lower" : "raise"} results.early_state_bonus (now ${cfg.scoring.results.early_state_bonus}).`);
  }
  if (fail.idle_team_win_share) {
    lines.push(`A team that drafts and never moves wins ${fmt(fail.idle_team_win_share.value)} of its seasons, above ${fmt(fail.idle_team_win_share.max)} ` +
      "(the fair share 1/teams): waivers and trades add too little edge over a passive roster. The study found the draft is almost the whole game; " +
      "levers outside this calibration are the waiver minimum bid and the roster cap.");
  }
  if (fail.nomination_seat_fairness) lines.push("Some nomination seat wins noticeably more (or less) than 1/M: check the snake nomination order, or run more seasons (the band allows sampling noise).");
  if (fail.last_at_midseason_wins) lines.push("The team in last place at mid-season essentially never wins: the season is decided too early.");
  if (fail.leader_at_midseason_wins) lines.push("The mid-season leader wins too often: the second half matters too little.");
  const unknown = targets.filter((t) => !t.known).map((t) => t.key);
  if (unknown.length) lines.push(`The calibrator cannot measure: ${unknown.join(", ")}.`);
  const reported = targets.filter((t) => t.report && t.known);
  for (const t of reported) lines.push(`${t.key} is reported, not pass/fail: ${fmt(t.value)}.`);
  if (allPass(targets)) lines.push("Every pass/fail target passes on these synthetic seasons: scoring.yml meta.tuned may be set to true.");
  else lines.push("meta.tuned stays false until every pass/fail target passes; re-run after each change.");
  return lines;
}

const fmt = (v) => (v === null || v === undefined ? "NA" : typeof v === "number" ? v.toFixed(3) : String(v));

const bandText = (t) => {
  if (t.report) return "reported";
  if (t.ratio !== null) return `<= ${fmt(t.max)} (${t.ratio} x fair)`;
  if (t.min !== null && t.max !== null) return `${fmt(t.min)}-${fmt(t.max)}`;
  return t.min !== null ? `>= ${fmt(t.min)}` : `<= ${fmt(t.max)}`;
};

export function renderTable({ targets }) {
  const rows = targets.map((t) => [t.key, fmt(t.value), bandText(t), !t.known ? "N/A" : t.report ? "REPORT" : t.pass ? "PASS" : "FAIL"]);
  const head = ["target", "value", "band", "result"];
  const w = head.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
  const line = (r) => r.map((c, i) => (i === 0 ? c.padEnd(w[i]) : c.padStart(w[i]))).join("  ");
  return [line(head), w.map((x) => "-".repeat(x)).join("  "), ...rows.map(line)].join("\n");
}

export function renderSweep(sweep) {
  const keys = ["h2h_share_of_spread", "idle_team_win_share", "last_at_midseason_wins", "leader_at_midseason_wins", "nomination_seat_fairness", "strategy_worst_gap"];
  const head = ["win_bonus", ...keys, "all pass"];
  const rows = sweep.map((s) => [String(s.win_bonus), ...keys.map((k) => {
    const t = s.targets.find((x) => x.key === k);
    return `${fmt(s.metrics[k])}${t && !t.report ? (t.pass ? " ok" : " X ") : ""}`;
  }), allPass(s.targets) ? "yes" : "no"]);
  const w = head.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
  const line = (r) => r.map((c, i) => c.padStart(w[i])).join("  ");
  return [line(head), w.map((x) => "-".repeat(x)).join("  "), ...rows.map(line)].join("\n");
}

/* --------------------------------------------------------------------------
   Parallel seasons (worker_threads): each worker plays a slice of the season
   indices; results are re-ordered by index, so the output never depends on
   the number of workers.
   -------------------------------------------------------------------------- */

function runParallel({ seasons, seed, teams, room, workers, onProgress }) {
  return new Promise((resolve, reject) => {
    const results = new Array(seasons);
    let done = 0;
    let live = 0;
    const W = Math.max(1, Math.min(workers, seasons));
    for (let w = 0; w < W; w++) {
      const indices = [];
      for (let i = w; i < seasons; i += W) indices.push(i);
      const worker = new Worker(new URL(import.meta.url), { workerData: { calibrateWorker: true, indices, seed, teams, room } });
      live++;
      worker.on("message", (m) => {
        results[m.i] = m.result;
        done++;
        if (onProgress) onProgress(done, seasons);
      });
      worker.on("error", reject);
      worker.on("exit", (code) => {
        if (code !== 0) reject(new Error(`calibration worker exited with code ${code}`));
        if (--live === 0) resolve(results);
      });
    }
  });
}

function runWorker() {
  const cfg = loadConfigs();
  const { indices, seed, teams, room } = workerData;
  for (const i of indices) parentPort.postMessage({ i, result: simulateSeason({ cfg, seed: `${seed}:${i}`, teams, index: i, room }) });
}

export function parseArgs(argv) {
  const args = Object.fromEntries(argv.filter((a) => a.startsWith("--")).map((a) => {
    const [k, ...v] = a.slice(2).split("=");
    return [k, v.length ? v.join("=") : true];
  }));
  const room = typeof args.room === "string" ? args.room : DEFAULT_ROOM;
  if (!(room in ROOMS)) throw new RangeError(`--room must be one of ${Object.keys(ROOMS).join(", ")}`);
  return {
    seasons: args.seasons ? Number(args.seasons) : undefined,
    seed: typeof args.seed === "string" ? args.seed : undefined,
    teams: args.teams ? Number(args.teams) : undefined,
    room,
    workers: args.workers ? Number(args.workers) : Math.max(1, Math.min(cpus().length - 1, 12)), // literal: leave a core free
    sweep: typeof args.sweep === "string" ? args.sweep.split(",").map(Number) : [],
    json: Boolean(args.json),
  };
}

const pct = (v) => (v === null || v === undefined ? "NA" : v.toFixed(3));
/** A season average in points (whole points, thousands separated): lib/points.js formatPoints at points.precision. */
const ptsOf = (cfg) => (v) => (v === null || v === undefined ? "NA" : formatPoints(v, cfg.scoring.points.precision, { sign: false }));

async function main() {
  const a = parseArgs(process.argv.slice(2));
  const cfg = loadConfigs();
  const cal = cfg.scoring.calibration;
  const seasons = a.seasons ?? cal.synthetic_seasons;
  const seed = a.seed ?? cal.seed;
  const teams = a.teams ?? cfg.league.teams.expected;
  const started = Date.now();
  const progress = a.json ? undefined : (i, n) => { if (i % Math.max(1, Math.floor(n / 10)) === 0) process.stderr.write(`  ${i}/${n} seasons\n`); };
  const results = a.workers > 1
    ? await runParallel({ seasons, seed, teams, room: a.room, workers: a.workers, onProgress: progress })
    : undefined;
  const out = calibrate({ cfg, seasons, seed, teams, room: a.room, sweep: a.sweep, onProgress: progress, results });
  if (a.json) {
    console.log(JSON.stringify(out, null, 2));
    return;
  }
  const x = out.extras;
  const pts = ptsOf(cfg);
  log.heading(`Calibration — ${x.seasons} synthetic seasons (${x.complete_seasons} complete), ${x.teams} teams, room "${x.room}", seed "${seed}", h2h.win_bonus ${x.win_bonus}`);
  log.info(renderTable(out));
  if (out.sweep.length > 1) {
    log.heading("H2H win_bonus sweep (every purchase, claim and trade held fixed)");
    log.info(renderSweep(out.sweep));
  }
  log.heading("Strategies (balanced line-ups; a strategy's fair share of wins is its share of the seats)");
  for (const [s, v] of Object.entries(x.by_strategy)) {
    const f = x.by_strategy_season[s] ?? {};
    log.info(`  ${s.padEnd(9)} wins ${pct(v.win_share)} (seats ${pct(v.seat_share)}; per team ${pct(v.win_rate_per_team)})  points ${pts(f.total)}  draft $${fmt(f.draft_spend)} on ${fmt(f.draft_picks)} (mass ${fmt(f.draft_mass)})  waiver adds ${fmt(f.adds)} for $${fmt(f.faab_spent)}  nominees held ${fmt(f.nominees_owned)}`);
  }
  log.heading("Also measured");
  log.info(`  draft-pool supply failures          min ${fmt(x.draft_supply_failure_share.min)}, expected ${fmt(x.draft_supply_failure_share.expected)}, max ${fmt(x.draft_supply_failure_share.max)} of worlds; unplayable ${x.unplayable_seasons}; failed drafts ${x.failed_drafts}`);
  log.info(`  the auction                         ${fmt(x.draft.sold)} sold of ${fmt(x.draft.nominations)} nominations (${fmt(x.draft.passes)} passes, ${fmt(x.draft.forced_nominations)} forced); ${fmt(x.draft.unsold)} unsold`);
  log.info(`  free-agent pool after the draft     ${Object.entries(x.draft.free_agent_mass).map(([p, v]) => `${p} ${fmt(v)}`).join(", ")} of each party's price`);
  log.info(`  winner owned an eventual nominee    ${fmt(x.winner_owns_a_nominee)} of seasons`);
  log.info(`  thin weekly locks (reported only)   ${fmt(x.thin_weekly_lock_share)} of locks`);
  log.info(`  season length                       final lock ${fmt(x.average_final_lock)} on average`);
  log.info(`  points per team                     total ${pts(x.average_total_per_team)} (SD across teams ${pts(x.sd_of_totals)}; H2H SD ${pts(x.sd_of_h2h)})`);
  log.info(`  dividends per team                  ${pts(x.average_dividends_per_team)} (early-state bonus ${pts(x.average_early_bonus_per_team)})`);
  log.info(`  settlement-week points per team     ${pts(x.average_settlement_points_per_team)} (share of spread ${fmt(x.settlement_share_of_spread)}; not a target)`);
  log.info(`  waivers                             ${fmt(x.waivers_won_per_season)} won of ${fmt(x.claims_per_season)} claims a season; $${fmt(x.faab_spent_per_team)} FAAB spent per team`);
  log.info(`  trades                              ${fmt(x.trades_per_season)} done of ${fmt(x.trade_offers_per_season)} offered a season`);
  log.info(`  nominees bought at the draft        ${fmt(x.nominees_drafted_share)} of nominees`);
  log.info(`  win share by nomination seat        ${Object.entries(x.win_share_by_nomination_seat).map(([k, v]) => `${k}:${fmt(v)}`).join(" ")}`);
  if (x.seasons_with_scoring_errors) log.warn(`seasons whose scoring reported an error: ${x.seasons_with_scoring_errors} (e.g. ${x.scoring_error_examples.join(" | ")})`);
  if (x.seasons % x.line_up_patterns) log.warn(`${x.seasons} seasons is not a multiple of the ${x.line_up_patterns} line-up patterns at ${x.teams} teams: the strategies' seat shares are not exactly equal`);
  log.heading("Recommendation");
  out.recommendation.forEach((l) => log.info(`  - ${l}`));
  log.info(`\n  (${((Date.now() - started) / 1000).toFixed(1)} s, ${a.workers} worker(s); meta.tuned is ${cfg.scoring.meta.tuned} and is never changed by this script)`);
}

if (!isMainThread && workerData?.calibrateWorker) {
  runWorker();
} else if (isMainThread && process.argv[1]?.endsWith("05_calibrate.mjs")) {
  main().catch((e) => {
    log.error(e.stack ?? e.message);
    process.exit(1);
  });
}
