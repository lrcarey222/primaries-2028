/* ============================================================================
   SCHEMA — config/scoring.yml
   ----------------------------------------------------------------------------
   GUARDRAIL 3 lives or dies here. If a number can be omitted from this file
   without the validator complaining, someone will eventually write it in code
   instead. Unknown keys are errors: a typo would otherwise silently disable a rule.

   Block owners (docs/design.md section 21):
     market, pool    lib/market.js + scripts/10_price_lock.mjs
     points          lib/season.js + scripts/11_score_week.mjs
     draft           lib/auction_draft.js + scripts/06_draft.mjs (and the
                     minimum bid at every lock, lib/market.js)
     waivers         lib/waivers.js + scripts/30_process_week.mjs
     trades          lib/trades.js + scripts/30_process_week.mjs
     h2h             lib/schedule.js + lib/season.js
     endgame         lib/settlement.js, lib/leaderboard.js
     results         lib/dividends.js (delegate dividends) + scripts/11
     awards          lib/awards.js
     news            lib/classify.js, lib/cluster.js, scripts/12_news_wire.mjs
     briefing        lib/briefing.js + scripts/20_write_briefing.mjs
     rulebook        scripts/99_build_rulebook.mjs
     calibration     scripts/05_calibrate.mjs
   ============================================================================ */
import { S } from "../../lib/schema.js";

export const NEWS_TAGS = Object.freeze([
  "launch", "exploratory", "endorsement", "poll", "fundraising", "debate",
  "early_state_travel", "staff", "legal", "withdrawal", "other",
]);

/**
 * Bot managers for the calibrator and the rehearsal (design section 19): the
 * auction-draft strategy bots of the 2026-12-07 study (stars, depth,
 * balanced, hedger, idle), plus the earlier weekly-move bots.
 */
export const BOTS = Object.freeze(["stars", "depth", "balanced", "hedger", "idle", "autodraft", "chalk", "momentum", "value", "trader"]);

const positive = S.number({ min: 0 });
const count = (min = 0) => S.number({ integer: true, min });
const wordRange = S.object({ min: count(1), max: count(1) });
// A calibration target: a band on a proportion (min, max), a ceiling as a
// multiple of the fair share 1/teams (max_ratio_to_fair), or report_only (the
// calibrator reports it with no pass or fail).
const band = S.object(
  { min: S.probability(), max: S.probability(), max_ratio_to_fair: S.number({ min: 0 }), report_only: S.boolean() },
  { optional: ["min", "max", "max_ratio_to_fair", "report_only"] },
);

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
    min_listing_age_days: count(0),
    listing_lookback_days: count(1),
    spread_abs: S.probability(),
    spread_rel: S.number({ min: 0 }),
    min_volume: positive,
  }),

  // Points: move = round_to(scale x (P_k - P_(k-1)), precision). Whole points
  // since the Chair's decision of 2026-12-08 (scale 10000, precision 1); the
  // schema does not pin either, only that both are positive.
  points: S.object({
    scale: S.number({ min: 0 }),
    precision: S.number({ min: 0 }),
  }),

  // The auction draft. Whole dollars. Minimum bid =
  // max(min_bid_floor, ceil(min_bid_fraction x P x budget)).
  draft: S.object({
    budget: count(1),
    min_bid_floor: count(1),
    // A share of the price in dollars: above 0 (checked below), at most 1.
    min_bid_fraction: S.number({ min: 0, max: 1 }),
    // The neutral note on the auction board and in the rulebook.
    note: S.string({ minLength: 1 }),
  }),

  // FAAB waivers: the unspent draft money. Whole dollars.
  waivers: S.object({
    max_claims: count(1),
    tiebreak_seed: S.string({ minLength: 1 }),
  }),

  trades: S.object({
    max_per_side: count(1),
  }),

  h2h: S.object({
    win_bonus: S.number({ min: 0 }),
    seed: S.string({ minLength: 1 }),
  }),

  endgame: S.object({
    // Prices, so probabilities: the nominee settles at `nominee`, the rest at `others`.
    settlement_prices: S.object({ nominee: S.probability(), others: S.probability() }),
    tiebreak_seed: S.string({ minLength: 1 }),
  }),

  // Delegate dividends (lib/dividends.js): a sweep of a party's pledged
  // delegates earns points.scale x delegate_payout over the season.
  results: S.object({
    delegate_payout: S.probability(),
    // The early-state bonus: sweeping one early contest (calendar.events
    // early: true) earns points.scale x early_state_bonus.
    early_state_bonus: S.probability(),
    // Warnings on league/results.yml contests (config/schema/results.schema.js).
    plausibility: S.object({
      max_contest_share: S.probability(),
      max_record_lag_days: count(1),
    }),
  }),

  // lib/awards.js. No award needs a number today; a future one adds its key here.
  awards: S.object({}),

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

  rulebook: S.object({
    max_words: count(1),
  }),

  calibration: S.object({
    synthetic_seasons: count(1),
    seed: S.string({ minLength: 1 }),
    daily_sigma_logit: S.number({ min: 0 }),
    simulation: S.object({
      field_size: count(2),
      late_entrants_per_week: S.probability(),
      dropout_per_week: S.probability(),
      initial_spread_logit: positive,
      concentration_end: S.number({ min: 1 }),
      quote_half_spread: S.probability(),
      bots: S.array(S.enum([...BOTS]), { min: 1 }),
      // Synthetic primaries and caucuses (scripts/lib/simulate_contests.js).
      contests: S.object({
        schedule: S.record(
          S.array(S.object({ after_lock: count(0), days: count(0), share: S.probability() })),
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

  /* --- the auction draft: a minimum bid a team can pay --- */
  const dr = cfg.draft;
  if (dr.min_bid_floor > dr.budget)
    E(`draft.min_bid_floor (${dr.min_bid_floor}) exceeds draft.budget (${dr.budget}) — nobody could buy anyone`);
  if (context.league?.roster && context.league.parties
    && dr.min_bid_floor * context.league.roster.min_per_party * context.league.parties.length > dr.budget)
    E(`draft.budget (${dr.budget}) cannot buy roster.min_per_party of each party at draft.min_bid_floor (${dr.min_bid_floor})`);
  if (!(dr.min_bid_fraction > 0))
    E(`draft.min_bid_fraction (${dr.min_bid_fraction}) must be above 0 — every candidate would cost the floor, whatever its price`);
  if (mk.price_precision > 0 && Math.abs(1 / mk.price_precision - Math.round(1 / mk.price_precision)) > 1e-9) // literal-ok: floating-point tolerance
    E(`market.price_precision (${mk.price_precision}) must divide 1, or the minimum bid's price grid is undefined`);

  /* --- points: a positive scale and precision --- */
  const pts = cfg.points;
  if (pts.scale <= 0) E(`points.scale must be positive`);
  if (pts.precision <= 0) E(`points.precision must be positive`);

  /* --- head-to-head: a tie splits the bonus exactly (design section 10) --- */
  const halves = cfg.h2h.win_bonus / (2 * pts.precision); // literal-ok: a tie splits the bonus in two
  if (pts.precision > 0 && Math.abs(halves - Math.round(halves)) > 1e-9) // literal-ok: floating-point tolerance
    E(`h2h.win_bonus (${cfg.h2h.win_bonus}) is not a whole multiple of 2 x points.precision ` +
      `(${round(2 * pts.precision)}) — a tie could not split it exactly`); // literal-ok: a tie splits the bonus in two
  if (cfg.h2h.win_bonus === 0)
    W(`h2h.win_bonus is 0: head-to-head matchups would decide nothing`);

  /* --- trades: a side need not give more than a whole roster --- */
  if (context.league?.roster) {
    const size = context.league.roster.max;
    if (cfg.trades.max_per_side > size)
      W(`trades.max_per_side (${cfg.trades.max_per_side}) exceeds roster.max (${size}); it can never bind`);
  }

  /* --- settlement prices: the nominee above everyone else --- */
  const sp = cfg.endgame.settlement_prices;
  if (sp.nominee <= sp.others)
    E(`endgame.settlement_prices.nominee (${sp.nominee}) must be above .others (${sp.others}) — settlement would not reward the nominee`);
  if (sp.nominee !== 1 || sp.others !== 0)
    W(`endgame.settlement_prices are ${sp.nominee} / ${sp.others}, not 1.0 / 0.0: settlement no longer prices ` +
      `the nomination as certain`);

  /* --- delegate dividends --- */
  if (cfg.results.delegate_payout > sp.nominee - sp.others)
    W(`results.delegate_payout (${cfg.results.delegate_payout}) is above the settlement spread ` +
      `(${round(sp.nominee - sp.others)}): sweeping the primaries would be worth more than winning the nomination`);
  if (cfg.results.early_state_bonus > cfg.results.delegate_payout)
    W(`results.early_state_bonus (${cfg.results.early_state_bonus}) is above results.delegate_payout ` +
      `(${cfg.results.delegate_payout}): sweeping one early contest would pay more than sweeping every pledged delegate all season`);

  /* --- news is context, never points --- */
  if (cfg.news.scored !== false)
    E(`news.scored must be false. The market already prices the news; scoring it would count it twice ` +
      `(docs/design.md section 17).`);
  if (!cfg.news.tags.includes("other"))
    E(`news.tags must include "other", or the tagger is forced to mislabel anything unusual`);

  /* --- briefing --- */
  const ww = cfg.briefing.weekly_words;
  if (ww.min > ww.max) E(`briefing.weekly_words.min (${ww.min}) exceeds .max (${ww.max})`);
  if ("temperature" in cfg.briefing.llm)
    E(`briefing.llm.temperature is set, but the pinned model rejects sampling parameters.`);

  /* --- calibration targets --- */
  for (const [id, b] of Object.entries(cfg.calibration.targets)) {
    if (b.min === undefined && b.max === undefined && b.max_ratio_to_fair === undefined && b.report_only !== true)
      E(`calibration.targets.${id} has no min, max or max_ratio_to_fair and is not report_only — a target with no band can never pass or fail`);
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
    W(`scoring.meta.tuned is false. The scoring defaults have not been through scripts/05_calibrate.mjs yet — ` +
      `run it before the draft.`);

  return { errors, warnings };
}

const round = (n) => Number(n.toFixed(3)); // literal-ok: three decimals for a message
