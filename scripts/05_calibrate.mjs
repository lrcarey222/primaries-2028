#!/usr/bin/env node
/* ============================================================================
   05 — calibrate the economy on thousands of synthetic seasons.
   ----------------------------------------------------------------------------
   usage: node scripts/05_calibrate.mjs [--seasons=N] [--seed=S] [--managers=M] [--json]

   Plays `calibration.synthetic_seasons` whole seasons IN MEMORY on fictional
   worlds (scripts/lib/simulate.js: ZZ candidates whose prices random-walk on
   the logit scale, fields that narrow, dropouts that drift to the bottom tick,
   late entrants that must age into the pool) with bot delegates of mixed
   styles (steady, overbidder, hoarder, chalk, longshot, idle), and synthetic
   primaries and caucuses (scripts/lib/simulate_contests.js: a configured
   contest schedule whose delegates go mostly to the market leaders of the
   day, recorded and sometimes revised like the Chair's league/results.yml
   `contests`; the first few of each party are early contests, linked to
   synthetic calendar events marked early, so they also pay the early-state
   bonus). Every season runs the REAL code:
     lib/market.js buildLockRecord  — reference price, eligibility, lot rationing,
                                      supply check, party close
     lib/auction.js resolveBallot   — the sealed-bid resolver
     lib/economy.js scoreSeason     — the ledger, wealth, delegate dividends
                                      (lib/dividends.js) and The Roll Call
     lib/leaderboard.js             — the final ranking with tiebreaks

   It reports each `calibration.targets` band (PASS / FAIL), plus the headline
   numbers the Chair asked for, and a recommendation. It NEVER sets
   meta.tuned: true — the Chair decides, by editing config/scoring.yml.

   Delegate dividends are never computed here: the simulated contests are
   handed to scoreSeason exactly as the Chair would record them, and at each
   lock only the revisions recorded by then (contestsKnownAt), so a credit can
   reach the wealth an auction used only if it was known at that lock. The
   season's league is the configured one with the synthetic contest events in
   place of calendar.events (withContestEvents), so the scorer resolves each
   contest's event link, and its early-state bonus, as it would the Chair's.

   Deterministic: same config + seed => same table.
   ============================================================================ */
import yaml from "js-yaml";
import { loadConfigs, log } from "./lib/io.js";
import { buildBallots, lastBallotByParty } from "../lib/calendar.js";
import { buildLockRecord, partyStates, inPool } from "../lib/market.js";
import { normalisePool } from "../lib/pledge.js";
import { resolveBallot } from "../lib/auction.js";
import { normaliseLock, scoreSeason, delegateMetrics, dividendsIn } from "../lib/economy.js";
import { rankDelegates } from "../lib/leaderboard.js";
import { decode, isMissing } from "../lib/na.js";
import { renderLock } from "./10_price_lock.mjs";
import { poolFromPriceLock } from "./30_resolve_ballot.mjs";
import { makeWorld, marketInputs, botCard, styleFor, rngFor, priceOn, gini } from "./lib/simulate.js";
import { simulateContests, contestsKnownAt, withContestEvents } from "./lib/simulate_contests.js";
import { DIVIDEND_KINDS, contestSnapshot, creditKey } from "../lib/dividends.js";

/** The ballot whose stakes, once marked, define "after the Fifth Ballot". */
export const MIDSEASON_BALLOT = 5;

const num = (v) => {
  const d = decode(v);
  return typeof d === "number" && Number.isFinite(d) ? d : null;
};

/** One lock, in memory: the record and its document form (as sealed on disk). */
function lockFor({ cfg, world, ballot, managers, priorLocks, lastBallot }) {
  const inputs = marketInputs(world, ballot, cfg);
  const { record, errors } = buildLockRecord({
    ballot, scoring: cfg.scoring, league: cfg.league,
    managers: { count: managers, basis: "calibration" },
    ...inputs,
    predictit: { status: "not_run", reason: "calibration", by_candidate: {} },
    priorLocks, lastBallot,
    meta: { generated_at: ballot.locks_at, mode: "fixture", sources: { scoring: "calibration world (fictional)" }, gaps: [] },
  });
  const doc = record ? yaml.load(renderLock(record, { fixture: true })) : null;
  return { doc, errors };
}

/**
 * The early-state bonus in a season's dividend rows: per stake (creditKey), the
 * early component of the value in force on its latest row. A stake's rows sum
 * to that value (each adjustment is the change in it), so this is the part of
 * the credited dividends the bonus paid.
 */
export function earlyBonusTotal(dividendRows) {
  const latest = new Map();
  for (const r of dividendRows) {
    latest.set(creditKey({ contest: r.inputs?.contest, lotBallot: r.lot_ballot, lotId: r.inputs?.lot_id, candidate: r.candidate, manager: r.manager }), r);
  }
  return [...latest.values()].reduce((a, r) => a + (num(r.inputs?.early_component) ?? 0), 0);
}

/**
 * Play one season. Returns per-season facts for the report.
 * @param {object} args {cfg, seed, managers}
 */
export function simulateSeason({ cfg: base, seed, managers: M }) {
  const calendar = buildBallots(base.league.calendar);
  // The synthetic contests' own calendar events (early ones marked) replace the
  // configured ones, so their event links resolve in the real scorer.
  const cfg = withContestEvents({ cfg: base, calendar });
  const parties = cfg.league.parties;
  const lastBallot = lastBallotByParty(calendar, parties);
  const threshold = cfg.scoring.endgame.presumptive_threshold;
  const world = makeWorld({ cfg, calendar, seed });
  const contests = simulateContests({ cfg, calendar, world, seed });
  const managers = Array.from({ length: M }, (_, i) => ({ id: `m${i + 1}`, name: `m${i + 1}` }));
  const styles = Object.fromEntries(managers.map((m, i) => [m.id, styleFor(cfg, i)]));
  const rng = rngFor(`${seed}:delegates`);
  const priorLocks = [];
  const locks = {};
  const ballots = {};
  const finalLock = {};
  let supplyFailures = 0;
  let locksRun = 0;
  let spend = 0;
  let premiums = 0;

  for (const ballot of calendar) {
    const n = ballot.ballot;
    const before = partyStates({ ballot: n, parties, lastBallot, priorLocks, current: [], threshold });
    if (!parties.some((p) => inPool(before[p]))) break;
    const { doc, errors } = lockFor({ cfg, world, ballot, managers: M, priorLocks, lastBallot });
    locksRun++;
    if (errors.length) supplyFailures++;
    if (!doc) break;
    priorLocks.push({ ballot: n, parties: doc.meta.parties, candidates: doc.candidates });
    for (const p of parties) if (doc.meta.parties[p].status === "final") finalLock[p] = n;
    locks[n] = normaliseLock(doc, n);
    // The lock seals the contest revisions recorded by its moment, as scripts/10 does.
    locks[n].contest_revisions = contestSnapshot(contestsKnownAt(contests, ballot.price_lock));

    // Opening wealth: the scorer's own figure for this lock.
    let wealth;
    let sealedDividends = [];
    if (n === 1) wealth = Object.fromEntries(managers.map((m) => [m.id, cfg.scoring.economy.starting_wealth]));
    else {
      const season = scoreSeason({
        scoring: cfg.scoring, league: cfg.league, calendar, managers, ballots, locks, overrides: [], through: n, rollCall: false, results: [],
        contests: contestsKnownAt(contests, ballot.price_lock),
      });
      const step = season.steps.find((s) => s.ballot === n);
      sealedDividends = dividendsIn(step.rows);
      wealth = Object.fromEntries(managers.map((m) => [m.id, num(step.delegates[m.id].wealth)]));
      if (Object.values(wealth).some((w) => w === null)) throw new Error(`season ${seed}: NA wealth at ballot ${n}`);
    }

    const pool = normalisePool(poolFromPriceLock(doc, cfg), cfg);
    const cards = Object.fromEntries(managers.map((m) => [m.id, {
      status: "revealed",
      card: botCard({ style: styles[m.id], manager: m.id, ballot: n, pool, wealth: wealth[m.id], cfg, rng }),
    }]));
    const result = resolveBallot({ pool, cards, wealth, cfg, seed: `${seed}:ballot:${n}`, ballot: n });
    ballots[n] = { meta: { ballot: n, label: ballot.label, dividends_in: sealedDividends }, managers: result.managers, lots: result.lots, audit: result.audit };
    for (const l of result.lots) {
      if (!l.winner) continue;
      spend += num(l.price);
      premiums += num(l.price) - num(l.reserve);
    }
  }

  // The Chair records the nominees: the leader at each party's final lock.
  const nominees = parties.filter((p) => finalLock[p]).map((p) => {
    const date = calendar[finalLock[p] - 1].lock_date;
    const field = world.candidates.filter((c) => c.party === p && priceOn(world, c.id, date) !== null);
    field.sort((a, b) => priceOn(world, b.id, date) - priceOn(world, a.id, date) || (a.id < b.id ? -1 : 1));
    return { party: p, winner: field[0].id, source: "calibration", recorded_by: "calibration", recorded_at: ballot0(calendar) };
  });
  const through = Math.max(...Object.keys(locks).map(Number));
  const season = scoreSeason({
    scoring: cfg.scoring, league: cfg.league, calendar, managers, ballots, locks, overrides: [],
    through, rollCall: true, results: nominees, contests,
  });
  const complete = Boolean(season.final?.complete);
  const board = rankDelegates(delegateMetrics(season, managers), { seed: `${cfg.scoring.endgame.tiebreak_seed}:${seed}` });
  const winner = board.find((e) => e.rank === 1)?.id ?? null;

  // Net worth once the Fifth Ballot's stakes are marked (the next lock's step).
  const mid = season.steps.find((s) => s.kind === "ballot" && s.ballot === MIDSEASON_BALLOT + 1)
    ?? season.steps.find((s) => s.kind === "ballot" && s.ballot === MIDSEASON_BALLOT);
  const midWorth = mid ? managers.map((m) => num(mid.delegates[m.id].net_worth)) : [];
  const lastAtMid = mid && midWorth.every((v) => v !== null)
    ? managers[midWorth.indexOf(Math.min(...midWorth))].id : null;

  const rows = season.steps.flatMap((s) => s.rows).filter((r) => !r.voided && !isMissing(r.value));
  const sumKind = (k) => rows.filter((r) => r.kind === k).reduce((a, r) => a + r.value, 0);
  const payouts = rows.filter((r) => r.kind === "settlement").reduce((a, r) => a + (num(r.inputs?.payout) ?? 0), 0);
  const dividendRows = rows.filter((r) => DIVIDEND_KINDS.includes(r.kind));
  const nomineeIds = new Set(nominees.map((x) => x.winner));
  const finalTotal = complete ? managers.reduce((a, m) => a + (num(season.final.scores[m.id].score) ?? 0), 0) : null;

  return {
    seed,
    complete,
    locks: locksRun,
    supply_failures: supplyFailures,
    closes: Object.fromEntries(Object.entries(season.closes).map(([p, c]) => [p, c.ballot])),
    winner,
    winner_style: winner ? styles[winner] : null,
    last_at_mid: lastAtMid,
    last_at_mid_won: lastAtMid !== null && lastAtMid === winner,
    gini_mid: midWorth.length ? gini(midWorth.map((v) => Math.max(0, v))) : null,
    final_total: finalTotal,
    stipends: sumKind("stipend"),
    settlement_payouts: payouts,
    dividends: dividendRows.reduce((a, r) => a + r.value, 0),
    early_bonus: earlyBonusTotal(dividendRows),
    nominee_dividends: dividendRows.filter((r) => nomineeIds.has(r.candidate)).reduce((a, r) => a + r.value, 0),
    dividend_adjustments: dividendRows.filter((r) => r.kind === "dividend_adjustment").length,
    dividends_forgiven: dividendRows.reduce((a, r) => a + (num(r.inputs?.forgiven) ?? 0), 0),
    contests: contests.length,
    early_contests: cfg.league.calendar.events.filter((e) => e.early === true).length,
    scoring_errors: season.issues.filter((i) => i.level === "error").map((i) => i.message),
    spend,
    premiums,
    idle: managers.filter((m) => styles[m.id] === "idle").map((m) => m.id),
  };
}

const ballot0 = (calendar) => calendar[calendar.length - 1].reveal_deadline;

/** Supply check only, at a given delegate count, over the same worlds. */
export function supplyOnly({ cfg, seed, managers }) {
  const calendar = buildBallots(cfg.league.calendar);
  const parties = cfg.league.parties;
  const lastBallot = lastBallotByParty(calendar, parties);
  const world = makeWorld({ cfg, calendar, seed });
  const priorLocks = [];
  let failures = 0;
  let locks = 0;
  for (const ballot of calendar) {
    const before = partyStates({ ballot: ballot.ballot, parties, lastBallot, priorLocks, current: [], threshold: cfg.scoring.endgame.presumptive_threshold });
    if (!parties.some((p) => inPool(before[p]))) break;
    const { doc, errors } = lockFor({ cfg, world, ballot, managers, priorLocks, lastBallot });
    locks++;
    if (errors.length) failures++;
    if (!doc) break;
    priorLocks.push({ ballot: ballot.ballot, parties: doc.meta.parties, candidates: doc.candidates });
  }
  return { locks, failures };
}

const share = (a, b) => (b > 0 ? a / b : null);
const meanOf = (xs) => {
  const v = xs.filter((x) => typeof x === "number" && Number.isFinite(x));
  return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
};

/**
 * Run the calibration. Returns {metrics: {key: value}, targets: [{key, value, min, max, pass}], seasons, report}.
 */
export function calibrate({ cfg = loadConfigs(), seasons, seed, managers, onProgress } = {}) {
  const cal = cfg.scoring.calibration;
  const N = seasons ?? cal.synthetic_seasons;
  const S = seed ?? cal.seed;
  const M = managers ?? cfg.league.managers.expected;
  const maxM = cfg.league.managers.max;
  const results = [];
  let supLocks = 0;
  let supFail = 0;
  for (let i = 0; i < N; i++) {
    const s = `${S}:${i}`;
    results.push(simulateSeason({ cfg, seed: s, managers: M }));
    const sup = supplyOnly({ cfg, seed: s, managers: maxM });
    supLocks += sup.locks;
    supFail += sup.failures;
    if (onProgress) onProgress(i + 1, N);
  }
  const done = results.filter((r) => r.complete);
  const withIdle = done.filter((r) => r.idle.length);
  const sum = (k) => done.reduce((a, r) => a + (r[k] ?? 0), 0);
  const metrics = {
    idle_strategy_win_share: withIdle.length ? withIdle.filter((r) => r.idle.includes(r.winner)).length / withIdle.length : null,
    stipend_share_of_final_wealth: share(sum("stipends"), sum("final_total")),
    premium_share_of_spend: share(sum("premiums"), sum("spend")),
    settlement_share_of_final_wealth: share(sum("settlement_payouts"), sum("final_total")),
    dividend_share_of_final_wealth: share(sum("dividends"), sum("final_total")),
    early_bonus_share_of_final_wealth: share(sum("early_bonus"), sum("final_total")),
    gini_after_ballot_5: meanOf(done.map((r) => r.gini_mid)),
    last_after_ballot_5_wins: done.length ? done.filter((r) => r.last_at_mid_won).length / done.length : null,
    supply_failure_share_at_max_managers: supLocks ? supFail / supLocks : null,
  };
  const extras = {
    seasons: N,
    complete_seasons: done.length,
    managers: M,
    supply_check_managers: maxM,
    average_premium_burned_per_season: meanOf(done.map((r) => r.premiums)),
    average_spend_per_season: meanOf(done.map((r) => r.spend)),
    average_dividends_per_season: meanOf(done.map((r) => r.dividends)),
    nominee_share_of_dividends: share(sum("nominee_dividends"), sum("dividends")),
    average_early_bonus_per_season: meanOf(done.map((r) => r.early_bonus)),
    early_bonus_share_of_dividends: share(sum("early_bonus"), sum("dividends")),
    early_contests_per_season: meanOf(done.map((r) => r.early_contests)),
    dividend_adjustments_per_season: meanOf(done.map((r) => r.dividend_adjustments)),
    dividends_forgiven_by_wealth_floor: sum("dividends_forgiven"),
    seasons_with_scoring_errors: results.filter((r) => r.scoring_errors.length).length,
    supply_failure_share_at_expected_managers: share(results.reduce((a, r) => a + r.supply_failures, 0), results.reduce((a, r) => a + r.locks, 0)),
    wins_by_style: Object.fromEntries([...new Set(done.map((r) => r.winner_style))].sort().map((st) => [st, done.filter((r) => r.winner_style === st).length / done.length])),
  };
  const targets = Object.entries(cal.targets).map(([key, band]) => {
    const value = key in metrics ? metrics[key] : undefined;
    const known = value !== undefined;
    const pass = known && value !== null && (band.min === undefined || value >= band.min) && (band.max === undefined || value <= band.max);
    return { key, value: known ? value : null, min: band.min ?? null, max: band.max ?? null, pass, known };
  });
  return { metrics, extras, targets, recommendation: recommend({ targets, extras, cfg }) };
}

/** Plain-language advice from the failing bands. Never edits config. */
export function recommend({ targets, extras, cfg }) {
  const lines = [];
  const fail = Object.fromEntries(targets.filter((t) => t.known && !t.pass).map((t) => [t.key, t]));
  const e = cfg.scoring.economy;
  if (fail.stipend_share_of_final_wealth) {
    const t = fail.stipend_share_of_final_wealth;
    lines.push(t.max !== null && t.value > t.max
      ? `Stipends are too large a share of final wealth: lower economy.stipend (now ƒ${e.stipend}) toward the validator floor, or raise starting_wealth.`
      : `Stipends barely matter: consider raising economy.stipend (now ƒ${e.stipend}).`);
  }
  if (fail.settlement_share_of_final_wealth) {
    const t = fail.settlement_share_of_final_wealth;
    lines.push(t.max !== null && t.value > t.max
      ? "The Roll Call decides too much of the season: consider a lower endgame.settlement_payout or more weight on interim marks (more stipend, more ballots)."
      : "The Roll Call is worth too little: held stakes rarely pay. Check presumptive_threshold and the party-close timing.");
  }
  if (fail.premium_share_of_spend) {
    const t = fail.premium_share_of_spend;
    lines.push(t.max !== null && t.value > t.max
      ? "Premiums burn too much of what is spent: competition is fierce relative to supply. Consider more lots per candidate (holdings.max) or a larger pool (lower pool_floor)."
      : "Premiums are negligible: the auction is rarely contested. Consider fewer lots (lower holdings.max) or a higher pool_floor.");
  }
  if (fail.dividend_share_of_final_wealth) {
    const t = fail.dividend_share_of_final_wealth;
    const rate = cfg.scoring.results.delegate_payout;
    lines.push(t.max !== null && t.value > t.max
      ? `Delegate dividends decide too much of the season: lower results.delegate_payout (now ${rate}).`
      : `Delegate dividends barely register: raise results.delegate_payout (now ${rate}), keeping it at or below endgame.settlement_payout.`);
  }
  if (fail.early_bonus_share_of_final_wealth) {
    const t = fail.early_bonus_share_of_final_wealth;
    const bonus = cfg.scoring.results.early_state_bonus;
    lines.push(t.max !== null && t.value > t.max
      ? `The early-state bonus decides too much of the season: lower results.early_state_bonus (now ${bonus}).`
      : `The early-state bonus barely registers: raise results.early_state_bonus (now ${bonus}), keeping it at or below results.delegate_payout.`);
  }
  if (fail.gini_after_ballot_5) lines.push("Wealth is too unequal by the autumn: consider a larger stipend relative to starting_wealth so the trailing delegates can still buy in.");
  if (fail.last_after_ballot_5_wins) {
    const stipendHigh = fail.stipend_share_of_final_wealth && fail.stipend_share_of_final_wealth.max !== null
      && fail.stipend_share_of_final_wealth.value > fail.stipend_share_of_final_wealth.max;
    lines.push(stipendHigh
      ? "The delegate in last place at mid-season essentially never wins, and stipends are already too large, so a bigger stipend is not the lever: consider raising starting_wealth (it dilutes the stipend share and lets a trailing delegate buy back in) or more weight on The Roll Call."
      : "The delegate in last place at mid-season essentially never wins: the season is decided too early. Consider a larger stipend or settlement weight.");
  }
  if (fail.idle_strategy_win_share) lines.push("Doing nothing wins too often: the market drifts against bidders. Consider a smaller stipend for idle delegates or a premium-free minimum fill.");
  if (fail.supply_failure_share_at_max_managers) lines.push(`Supply checks fail with a full league (${extras.supply_check_managers} delegates): the pool is too thin late in the season. Consider a lower pool_floor or holdings.min.`);
  const unknown = targets.filter((t) => !t.known).map((t) => t.key);
  if (unknown.length) lines.push(`The calibrator cannot measure: ${unknown.join(", ")}.`);
  if (!lines.length) lines.push("Every target band passes on these synthetic seasons. The Chair may set scoring.yml meta.tuned: true (the calibrator never does).");
  else lines.push("meta.tuned stays false until the Chair is satisfied; re-run after each change.");
  return lines;
}

const fmt = (v) => (v === null || v === undefined ? "NA" : typeof v === "number" ? v.toFixed(3) : String(v));

export function renderTable({ targets, extras }) {
  const rows = targets.map((t) => [t.key, fmt(t.value), t.min === null ? "" : fmt(t.min), t.max === null ? "" : fmt(t.max), !t.known ? "N/A" : t.pass ? "PASS" : "FAIL"]);
  const head = ["target", "value", "min", "max", "result"];
  const w = head.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
  const line = (r) => r.map((c, i) => (i === 0 ? c.padEnd(w[i]) : c.padStart(w[i]))).join("  ");
  return [line(head), w.map((x) => "-".repeat(x)).join("  "), ...rows.map(line)].join("\n");
}

function main() {
  const args = Object.fromEntries(process.argv.slice(2).filter((a) => a.startsWith("--")).map((a) => {
    const [k, ...v] = a.slice(2).split("=");
    return [k, v.length ? v.join("=") : true];
  }));
  const cfg = loadConfigs();
  const started = Date.now();
  const out = calibrate({
    cfg,
    seasons: args.seasons ? Number(args.seasons) : undefined,
    seed: typeof args.seed === "string" ? args.seed : undefined,
    managers: args.managers ? Number(args.managers) : undefined,
    onProgress: args.json ? undefined : (i, n) => { if (i % Math.max(1, Math.floor(n / 10)) === 0) process.stderr.write(`  ${i}/${n} seasons\n`); },
  });
  if (args.json) {
    console.log(JSON.stringify(out, null, 2));
    return;
  }
  const x = out.extras;
  log.heading(`Calibration — ${x.seasons} synthetic seasons (${x.complete_seasons} complete), ${x.managers} delegates, seed "${typeof args.seed === "string" ? args.seed : cfg.scoring.calibration.seed}"`);
  log.info(renderTable(out));
  log.heading("Also measured");
  log.info(`  average premium burned per season   ƒ${fmt(x.average_premium_burned_per_season)} (of ƒ${fmt(x.average_spend_per_season)} spent)`);
  log.info(`  supply-check failures at ${x.supply_check_managers} delegates   ${fmt(out.metrics.supply_failure_share_at_max_managers)} of locks`);
  log.info(`  supply-check failures at ${x.managers} delegates   ${fmt(x.supply_failure_share_at_expected_managers)} of locks`);
  log.info(`  delegate dividends per season       ƒ${fmt(x.average_dividends_per_season)} (${fmt(x.nominee_share_of_dividends)} of them on the eventual nominees' stakes)`);
  log.info(`  early-state bonus per season        ƒ${fmt(x.average_early_bonus_per_season)} (${fmt(x.early_bonus_share_of_dividends)} of the dividends; ${fmt(x.early_contests_per_season)} early contests a season)`);
  log.info(`  dividend adjustments per season     ${fmt(x.dividend_adjustments_per_season)} (ƒ${fmt(x.dividends_forgiven_by_wealth_floor)} forgiven by the wealth floor, all seasons)`);
  if (x.seasons_with_scoring_errors) log.warn(`seasons whose scoring reported an error: ${x.seasons_with_scoring_errors}`);
  log.info(`  wins by bot style                   ${Object.entries(x.wins_by_style).map(([k, v]) => `${k} ${fmt(v)}`).join(", ")}`);
  log.heading("Recommendation");
  out.recommendation.forEach((l) => log.info(`  - ${l}`));
  log.info(`\n  (${((Date.now() - started) / 1000).toFixed(1)} s; meta.tuned is ${cfg.scoring.meta.tuned} and is never changed by this script)`);
}

if (process.argv[1]?.endsWith("05_calibrate.mjs")) {
  try {
    main();
  } catch (e) {
    log.error(e.stack ?? e.message);
    process.exit(1);
  }
}
