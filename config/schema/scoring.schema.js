/* ============================================================================
   SCHEMA — config/scoring.yml
   ----------------------------------------------------------------------------
   GUARDRAIL 3 lives or dies here. If a number can be omitted from this file
   without the validator complaining, someone will eventually write it in code
   instead. Unknown keys are errors: a typo would otherwise silently disable a rule.

   Block owners (docs/design.md):
     market, pool    lib/market.js + scripts/10_price_lock.mjs
     auction         lib/auction.js + scripts/30_resolve_ballot.mjs
     economy         lib/economy.js + scripts/11_score_ballot.mjs
     endgame         lib/settlement.js, lib/leaderboard.js + scripts/31_roll_call.mjs
     results         lib/dividends.js (delegate dividends) + scripts/11, scripts/31
     awards          lib/awards.js
     news            lib/classify.js, lib/cluster.js, scripts/12_news_wire.mjs
     briefing        lib/briefing.js + scripts/20_write_briefing.mjs
     calibration     scripts/05_calibrate.mjs
   ============================================================================ */
import { S } from "../../lib/schema.js";

export const NEWS_TAGS = Object.freeze([
  "launch", "exploratory", "endorsement", "poll", "fundraising", "debate",
  "early_state_travel", "staff", "legal", "withdrawal", "other",
]);

const positive = S.number({ min: 0 });
const count = (min = 0) => S.number({ integer: true, min });
const wordRange = S.object({ min: count(1), max: count(1) });
const band = S.object({ min: S.probability(), max: S.probability() }, { optional: ["min", "max"] });

export const schema = S.object({
  meta: S.object({
    version: S.string({ pattern: /^\d+\.\d+\.\d+$/ }),
    tuned: S.boolean(),
  }),

  market: S.object({
    scoring_source: S.string({ pattern: /^[a-z0-9_]+$/ }),
    crosscheck_source: S.string({ pattern: /^[a-z0-9_]+$/ }),
    window_days: count(1),
    min_valid_days: count(1),
    trim: count(0),
    price_precision: S.number({ min: 0, max: 1 }),
    crosscheck_abs: S.probability(),
    crosscheck_rel: S.number({ min: 0 }),
    polymarket_events: S.record(S.string({ pattern: /^[a-z0-9-]+$/ }), { keyPattern: /^[DR]$/ }),
    predictit_match: S.record(S.array(S.string({ minLength: 1 }), { min: 1 }), { keyPattern: /^[DR]$/ }),
    history_fidelity_minutes: count(1),
    history_max_range_days: count(1),
  }),

  pool: S.object({
    pool_floor: S.probability(),
    min_listing_age_days: count(0),
    listing_lookback_days: count(1),
    spread_abs: S.probability(),
    spread_rel: S.number({ min: 0 }),
    min_volume: positive,
  }),

  auction: S.object({
    lot_contracts: count(1),
    bid_tick: S.number({ min: 0 }),
  }),

  economy: S.object({
    starting_wealth: positive,
    stipend: positive,
    cash_carry_rate: S.number({ min: 0 }),
  }),

  endgame: S.object({
    presumptive_threshold: S.probability(),
    settlement_payout: S.probability(),
    tiebreak_seed: S.string({ minLength: 1 }),
  }),

  // Delegate dividends (lib/dividends.js): a sweep of a party's pledged
  // delegates pays lot_contracts x delegate_payout per stake over the season.
  results: S.object({
    delegate_payout: S.probability(),
    // The early-state bonus: sweeping one early contest (calendar.events
    // early: true) pays lot_contracts x early_state_bonus per stake.
    early_state_bonus: S.probability(),
    // Warnings on league/results.yml contests (config/schema/results.schema.js).
    plausibility: S.object({
      max_contest_share: S.probability(),
      max_record_lag_days: count(1),
    }),
  }),

  // Owned by the economy build (lib/awards.js).
  awards: S.object({
    dark_horse_reserve_share: S.probability(),
    floor_fight_min_bids: count(2),
  }),

  news: S.object({
    scored: S.boolean(),
    tags: S.array(S.enum([...NEWS_TAGS]), { min: 1, unique: true }),
    why_moved_threshold: S.probability(),
    why_moved_window_days: count(1),
    why_moved_top_clusters: count(1),
    gdelt_delay_ms: S.number({ integer: true, min: 5000 }),
    gdelt_max_records: count(1),
    gdelt_lookback_days: count(1),
    cluster_window_hours: S.number({ min: 1 }),
    cluster_similarity: S.probability(),
    classify_batch_size: count(1),
    wire_window_days: count(1),
    wire_feed_size: count(1),
    attention_days: count(1),
  }),

  briefing: S.object({
    weekly_words: wordRange,
    daily_note_max_words: count(1),
    report_max_tokens: count(1),
    llm: S.object({
      model: S.string({ minLength: 1 }),
      // No `temperature`: the pinned model rejects sampling parameters.
      determinism: S.enum(["cached_classifications"]),
      effort: S.enum(["low", "medium", "high", "xhigh", "max"]),
      max_tokens: count(1),
      log_reasoning: S.boolean(),
      fallback_when_unavailable: S.enum(["keyword_rules", "skip"]),
      min_confidence: S.probability(),
    }),
  }),

  calibration: S.object({
    synthetic_seasons: count(1),
    seed: S.string({ minLength: 1 }),
    daily_sigma_logit: S.number({ min: 0 }),
    simulation: S.object({
      field_size: count(2),
      late_entrants_per_ballot: S.probability(),
      dropout_per_ballot: S.probability(),
      initial_spread_logit: positive,
      concentration_end: S.number({ min: 1 }),
      quote_half_spread: S.probability(),
      bots: S.array(S.enum(["steady", "overbidder", "hoarder", "chalk", "longshot", "idle"]), { min: 1 }),
      // Synthetic primaries and caucuses (scripts/lib/simulate_contests.js).
      contests: S.object({
        schedule: S.record(
          S.array(S.object({ after_ballot: count(1), days: count(0), share: S.probability() })),
          { keyPattern: /^[DR]$/ },
        ),
        vote_power: positive,
        vote_noise_logit: positive,
        viability: S.record(S.probability(), { keyPattern: /^[DR]$/ }),
        winner_take_all: S.record(S.probability(), { keyPattern: /^[DR]$/ }),
        recorded_after_days: count(0),
        recorded_time: S.string({ pattern: /^([01]\d|2[0-3]):[0-5]\d$/ }),
        revision_chance: S.probability(),
        revision_after_days: count(1),
        revision_shift: S.probability(),
      }),
    }),
    targets: S.record(band, { keyPattern: /^[a-z0-9_]+$/ }),
  }),
});

/**
 * Cross-field rules within scoring.yml, plus the ones that need league.yml.
 * @param {object} cfg      parsed scoring.yml
 * @param {object} context  { league } — parsed league.yml, when available
 */
export function crossChecks(cfg, context = {}) {
  const errors = [];
  const warnings = [];
  const E = (m) => errors.push(m);
  const W = (m) => warnings.push(m);

  /* --- market recipe must be computable --- */
  const mk = cfg.market;
  if (mk.min_valid_days > mk.window_days)
    E(`market.min_valid_days (${mk.min_valid_days}) exceeds market.window_days (${mk.window_days}) — ` +
      `no window could ever qualify`);
  if (mk.window_days - 2 * mk.trim < 1) // literal-ok: trim removes from both ends
    E(`market.trim (${mk.trim}) removes both ends of a ${mk.window_days}-day window and leaves nothing to average`);
  if (mk.min_valid_days - 2 * mk.trim < 1) // literal-ok: trim removes from both ends
    W(`market.trim (${mk.trim}) would leave nothing to average when only min_valid_days ` +
      `(${mk.min_valid_days}) real points exist; the recipe must trim the carried-forward window, not the real points`);
  if (mk.price_precision <= 0) E(`market.price_precision must be positive`);
  if (mk.scoring_source === mk.crosscheck_source)
    E(`market.scoring_source and market.crosscheck_source are both "${mk.scoring_source}" — a source cannot check itself`);
  if (context.league?.parties) {
    for (const p of context.league.parties) {
      if (!mk.polymarket_events?.[p]) E(`market.polymarket_events has no event for party ${p} — its prices could never be locked`);
      if (!mk.predictit_match?.[p]) W(`market.predictit_match has no pattern for party ${p} — it would never be cross-checked`);
    }
  }
  if (mk.history_max_range_days > 15) // literal-ok: the venue's explicit-range limit on prices-history
    E(`market.history_max_range_days (${mk.history_max_range_days}) exceeds the venue's ~15-day limit per prices-history request`);

  /* --- the listing-age lookback must reach past the age cutoff and the window --- */
  if (cfg.pool.listing_lookback_days < cfg.pool.min_listing_age_days + mk.window_days)
    E(`pool.listing_lookback_days (${cfg.pool.listing_lookback_days}) is shorter than min_listing_age_days + market.window_days ` +
      `(${cfg.pool.min_listing_age_days + mk.window_days}): an old market with sparse history would look too new`);

  /* --- the pool floor must sit above the price precision, or it rounds to 0 --- */
  if (cfg.pool.pool_floor < mk.price_precision)
    E(`pool.pool_floor (${cfg.pool.pool_floor}) is below market.price_precision (${mk.price_precision})`);

  /* --- the stipend must keep everyone in the game (design section 6) ---
     stipend >= 2 x (cheapest plausible reserve + bid_tick), where the cheapest
     plausible reserve is a lot at the pool floor. */
  const cheapestReserve = cfg.pool.pool_floor * cfg.auction.lot_contracts;
  const needed = 2 * (cheapestReserve + cfg.auction.bid_tick); // literal-ok: design section 6, two cheapest lots
  if (cfg.economy.stipend < needed - 1e-9) // literal-ok: floating-point tolerance
    E(`economy.stipend (${cfg.economy.stipend}) is below 2 x (pool_floor x lot_contracts + bid_tick) = ` +
      `${round(needed)} — a delegate wiped out to the stipend could not afford two of the cheapest lots`);

  /* --- bid tick must divide sensibly into a lot at the price precision --- */
  const tickInPrecision = cfg.auction.bid_tick / (mk.price_precision * cfg.auction.lot_contracts);
  if (cfg.auction.bid_tick <= 0) E(`auction.bid_tick must be positive`);
  else if (Math.abs(tickInPrecision - Math.round(tickInPrecision)) > 1e-9) // literal-ok: floating-point tolerance
    W(`auction.bid_tick (${cfg.auction.bid_tick}) is not a whole multiple of one price tick on a lot ` +
      `(${round(mk.price_precision * cfg.auction.lot_contracts)}); reserves will not land on the bid grid`);

  /* --- economy sanity --- */
  if (cfg.economy.starting_wealth < cheapestReserve)
    E(`economy.starting_wealth (${cfg.economy.starting_wealth}) cannot buy even one lot at the pool floor (ƒ${round(cheapestReserve)})`);
  if (context.league?.holdings) {
    const lots = context.league.holdings.min;
    if (cfg.economy.starting_wealth < lots * (cheapestReserve + cfg.auction.bid_tick))
      E(`economy.starting_wealth (${cfg.economy.starting_wealth}) cannot buy holdings.min (${lots}) of the cheapest lots`);
  }
  if (cfg.economy.cash_carry_rate > 1)
    W(`economy.cash_carry_rate (${cfg.economy.cash_carry_rate}) is above 1: idle cash GROWS between ballots, ` +
      `which rewards not bidding`);

  /* --- endgame --- */
  if (cfg.endgame.presumptive_threshold <= 0.5) // literal-ok: a majority is the least a presumptive nominee can be
    E(`endgame.presumptive_threshold (${cfg.endgame.presumptive_threshold}) must be above 0.5 — two candidates ` +
      `could both be "presumptive"`);
  if (cfg.endgame.settlement_payout !== 1)
    W(`endgame.settlement_payout is ${cfg.endgame.settlement_payout}, not 1.0: a nominee's lot pays less than a ` +
      `certain contract, so holding to the Roll Call is worth less than the market says`);

  /* --- delegate dividends --- */
  if (cfg.results.delegate_payout > cfg.endgame.settlement_payout)
    W(`results.delegate_payout (${cfg.results.delegate_payout}) is above endgame.settlement_payout ` +
      `(${cfg.endgame.settlement_payout}): sweeping the primaries would pay more than winning the nomination`);
  if (cfg.results.early_state_bonus > cfg.results.delegate_payout)
    W(`results.early_state_bonus (${cfg.results.early_state_bonus}) is above results.delegate_payout ` +
      `(${cfg.results.delegate_payout}): sweeping one early contest would pay more than sweeping every pledged delegate all season`);

  /* --- news is context, never points --- */
  if (cfg.news.scored !== false)
    E(`news.scored must be false. The market already prices the news; scoring it would count it twice ` +
      `(docs/design.md section 9).`);
  if (!cfg.news.tags.includes("other"))
    E(`news.tags must include "other", or the tagger is forced to mislabel anything unusual`);

  /* --- briefing --- */
  const ww = cfg.briefing.weekly_words;
  if (ww.min > ww.max) E(`briefing.weekly_words.min (${ww.min}) exceeds .max (${ww.max})`);
  if ("temperature" in cfg.briefing.llm)
    E(`briefing.llm.temperature is set, but the pinned model rejects sampling parameters.`);

  /* --- calibration targets --- */
  for (const [id, b] of Object.entries(cfg.calibration.targets)) {
    if (b.min === undefined && b.max === undefined)
      E(`calibration.targets.${id} has neither min nor max — a target with no band can never pass or fail`);
    if (b.min !== undefined && b.max !== undefined && b.min > b.max)
      E(`calibration.targets.${id}.min (${b.min}) exceeds .max (${b.max})`);
  }
  /* --- synthetic contests: no more than a party's whole pledged total --- */
  for (const [party, list] of Object.entries(cfg.calibration.simulation.contests.schedule)) {
    const shares = list.reduce((a, e) => a + e.share, 0);
    if (shares > 1 + Number.EPSILON * list.length)
      E(`calibration.simulation.contests.schedule.${party}: shares sum to ${shares}, more than a party's whole pledged total (1)`);
  }

  if (!cfg.meta.tuned)
    W(`scoring.meta.tuned is false. The economy has not been through scripts/05_calibrate.mjs yet — ` +
      `run it before the First Ballot.`);

  return { errors, warnings };
}

const round = (n) => Number(n.toFixed(3)); // literal-ok: three decimals for a message
