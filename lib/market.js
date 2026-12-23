/* ============================================================================
   MARKET — the reference price and the pool (docs/design.md sections 3 and 4).
   ----------------------------------------------------------------------------
   Pure. scripts/10_price_lock.mjs fetches (Polymarket Gamma + CLOB, PredictIt
   daily snapshots) and hands the raw-but-normalised data to this module, which
   decides every number in league/prices/week-NN.yml (and draft.yml):

     referencePrice   the recipe: 7 daily points ending at the lock, carried
                      forward over gaps, at least 4 real ones, trimmed mean,
                      rounded to the venue tick
     activeFilter     active && acceptingOrders && bestBid present
     eligibility      the market-quality checks: a valid price, listing age,
                      active filter, spread, volume, open party (no price floor)
     minBid           (lib/auction_draft.js) max(draft.min_bid_floor,
                      ceil(draft.min_bid_fraction x P x draft.budget)): the least a team may bid for the
                      candidate at this lock (the draft-pool lock: in the draft;
                      a weekly lock: on waivers)
     crossCheck       |P_pm - P_pi| > max(abs, rel x P_pm)  ->  needs_review
     partyStates      open / settled, from prior locks and this lock's nominees
     buildLockRecord  all of the above, as the lock file's data: every listed
                      OR ROSTERED candidate priced, settlement prices applied
                      to a settling party, each candidate's `eligible` flag
                      and `min_bid`, and the supply check (lib/rosters.js
                      supplyCheck: enough of each party for every team, and
                      enough in all to fill every roster), an error at the
                      draft-pool lock when a party is short, a report at weekly
                      locks

   Every threshold comes from config/scoring.yml (`market`, `pool`, `endgame`)
   (`draft` for the minimum bid) or config/league.yml (`parties`, `roster`). Missing data is NA
   (lib/na.js), never 0: a candidate with too little history has NO price, not a
   price of zero, and is ineligible for that reason rather than for being cheap.

   Dates here are civil strings in the league's timezone ("2026-12-11"). The
   script converts venue timestamps before calling in; nothing here reads a clock.
   ============================================================================ */
import { NA, isNA, isMissing, encode } from "./na.js";
import { parseCivil, addDays, formatCivil, compareCivil } from "./calendar.js";
import { supplyCheck, rosterRules } from "./rosters.js";
import { minBid, bidRules } from "./auction_draft.js";

/* --------------------------------------------------------------------------
   Small numeric helpers
   -------------------------------------------------------------------------- */

const DECIMAL_BASE = 10; // literal-ok: decimal places of a precision such as 0.001
const FLOAT_TOLERANCE = 1e-9; // literal-ok: floating-point tolerance for log10 of an exact power of ten

/** Decimal places implied by a precision: 0.001 -> 3, 0.1 -> 1, 1 -> 0. */
export function decimalsOf(precision) {
  if (!(precision > 0)) throw new RangeError(`precision must be positive, got ${precision}`);
  return Math.max(0, Math.ceil(-Math.log(precision) / Math.log(DECIMAL_BASE) - FLOAT_TOLERANCE));
}

/** Round to the nearest multiple of `precision`, without float dust. NA in, NA out. */
export function roundTo(value, precision) {
  if (isMissing(value)) return NA;
  return Number((Math.round(value / precision) * precision).toFixed(decimalsOf(precision)));
}

const isProbability = (p) => typeof p === "number" && Number.isFinite(p) && p >= 0 && p <= 1;

/* --------------------------------------------------------------------------
   The recipe (design section 3)
   -------------------------------------------------------------------------- */

/**
 * Daily series over the window ending at `lockDate` (inclusive).
 *
 * @param {{t?: number, date: string, p: number}[]} points  civil-dated venue
 *        points, already restricted to moments BEFORE the lock took effect (the
 *        script does that, because it knows the instant). Several points on one
 *        day: the latest (by t, else by order) wins.
 * @param {{lockDate: string, windowDays: number}} opts
 * @returns {{days: {date, p, carried}[], valid_days: number, rejected: object[]}}
 *        `p` is NA on a day before any value exists. `rejected` lists points
 *        that were not probabilities (a raw 22 is refused, not divided by 100).
 */
export function dailySeries(points, { lockDate, windowDays }) {
  const lock = parseCivil(lockDate);
  const start = addDays(lock, 1 - windowDays);
  const startKey = formatCivil(start, { withTime: false });
  const lockKey = formatCivil(lock, { withTime: false });
  const rejected = [];
  const lastByDay = new Map();

  const ordered = (points ?? [])
    .map((pt, i) => ({ ...pt, _i: i }))
    .sort((a, b) => (a.t ?? a._i) - (b.t ?? b._i) || a._i - b._i);
  for (const pt of ordered) {
    if (!isProbability(pt.p)) { rejected.push({ date: pt.date, p: pt.p, reason: "not_a_probability" }); continue; }
    if (pt.date > lockKey) { rejected.push({ date: pt.date, p: pt.p, reason: "after_lock" }); continue; }
    lastByDay.set(pt.date, pt.p);
  }

  // The carry seed: the last real value before the window opens.
  let carry = NA;
  for (const [date, p] of [...lastByDay.entries()].sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (date < startKey) carry = p;
  }

  const days = [];
  let valid = 0;
  for (let i = 0; i < windowDays; i++) {
    const date = formatCivil(addDays(start, i), { withTime: false });
    if (lastByDay.has(date)) {
      carry = lastByDay.get(date);
      days.push({ date, p: carry, carried: false });
      valid++;
    } else {
      days.push({ date, p: carry, carried: true });
    }
  }
  return { days, valid_days: valid, rejected };
}

/**
 * Trimmed mean: drop `trim` of the highest and `trim` of the lowest values,
 * average the rest. NA when nothing would be left. Values must be numbers.
 */
export function trimmedMean(values, trim) {
  const sorted = [...values].sort((a, b) => a - b);
  const kept = sorted.slice(trim, sorted.length - trim);
  if (kept.length === 0) return NA;
  return kept.reduce((a, b) => a + b, 0) / kept.length;
}

/**
 * The reference price P_c from one source's history.
 *
 * @param {object[]} points  see dailySeries
 * @param {{lockDate: string, market: object}} opts  market = scoring.yml `market`
 * @returns {{p: number|NA, valid_days, reason: string|null, series, rejected}}
 */
export function referencePrice(points, { lockDate, market }) {
  const { days, valid_days, rejected } = dailySeries(points, { lockDate, windowDays: market.window_days });
  const base = { valid_days, series: days, rejected };
  if (valid_days < market.min_valid_days)
    return { ...base, p: NA, reason: `insufficient_history: ${valid_days} real daily point(s) in the window, need ${market.min_valid_days}` };
  // The trim runs over the carried-forward window, not just the real points
  // (scoring.schema.js crossChecks warns about exactly this).
  const values = days.filter((d) => !isNA(d.p)).map((d) => d.p);
  const m = trimmedMean(values, market.trim);
  if (isNA(m)) return { ...base, p: NA, reason: "nothing_left_after_trim" };
  return { ...base, p: roundTo(m, market.price_precision), reason: null };
}

/* --------------------------------------------------------------------------
   The active filter and the live quote
   -------------------------------------------------------------------------- */

/**
 * Design section 3: `active && acceptingOrders && bestBid != null`. The live Gamma
 * response OMITS bestBid when the book has no bids, so absent counts as null.
 * Returns the list of reasons it fails (empty = passes).
 */
export function activeFilter(market) {
  const reasons = [];
  if (market.active !== true) reasons.push("not_active");
  if (market.acceptingOrders !== true) reasons.push("not_accepting_orders");
  if (market.bestBid === undefined || market.bestBid === null) reasons.push("no_best_bid");
  return reasons;
}

/**
 * Best bid / ask from a CLOB order book. The live book lists bids ascending and
 * asks descending, but the order is not relied on: best = max bid, min ask.
 * Prices arrive as strings. Returns NA fields when a side is empty.
 */
export function bookTop(book) {
  const prices = (side) => (side ?? []).map((o) => Number(o.price)).filter(isProbability);
  const bids = prices(book?.bids);
  const asks = prices(book?.asks);
  return {
    best_bid: bids.length ? Math.max(...bids) : NA,
    best_ask: asks.length ? Math.min(...asks) : NA,
  };
}

/**
 * Spread test: spread <= max(spread_abs, spread_rel x mid). Compared at the price
 * precision so 0.010000000000000009 is 0.01.
 * @returns {{ok: boolean|NA, spread, limit, mid}}
 */
export function spreadCheck({ mid, best_bid, best_ask }, { pool, market }) {
  if (isMissing(mid) || isMissing(best_bid) || isMissing(best_ask)) return { ok: NA, spread: NA, limit: NA, mid: isMissing(mid) ? NA : mid };
  const spread = roundTo(best_ask - best_bid, market.price_precision);
  const limit = roundTo(Math.max(pool.spread_abs, pool.spread_rel * mid), market.price_precision);
  return { ok: spread <= limit, spread, limit, mid };
}

/* --------------------------------------------------------------------------
   Eligibility (design section 4)
   -------------------------------------------------------------------------- */

export const REASONS = Object.freeze({
  inactive: "failed_active_filter",
  priceNA: "price_na",
  tooNew: "listing_too_new",
  listingNA: "listing_age_na",
  spreadWide: "spread_too_wide",
  spreadNA: "spread_na",
  lowVolume: "low_volume",
  volumeNA: "volume_na",
  partySettled: "party_settled",
  notListed: "not_listed",
  duplicate: "duplicate_title",
});

/**
 * Listing age: the market must have existed for min_listing_age_days at the lock.
 * "Existed" needs BOTH the venue's start date and a price point at least that old:
 * a placeholder slot renamed into a real candidate keeps its original start date,
 * so the start date alone would make every newcomer look old.
 *
 * @param {{startDate: string|null, firstPointDate: string|null, lockDate: string, minDays: number}}
 * @returns {{ok: boolean|NA, listed: string|NA, age_days: number|NA}}
 */
export function listingAge({ startDate, firstPointDate, lockDate, minDays }) {
  if (!startDate || !firstPointDate) return { ok: NA, listed: NA, age_days: NA };
  const listed = startDate > firstPointDate ? startDate : firstPointDate;
  const age = Math.round(
    (Date.UTC(...ymd(lockDate)) - Date.UTC(...ymd(listed))) / MS_PER_DAY,
  );
  return { ok: age >= minDays, listed, age_days: age };
}

const MS_PER_DAY = 86400000; // literal-ok: milliseconds in a day, on the DST-free UTC calendar
const MONTH_OFFSET = 1; // Date.UTC months are 0-based
function ymd(dateStr) {
  const c = parseCivil(dateStr);
  return [c.y, c.m - MONTH_OFFSET, c.d];
}

/**
 * Decide one candidate's eligibility: the market-quality checks, which put a
 * candidate in the draft pool and make them claimable as a free agent. There
 * is no price floor. Pure, so every reason is
 * listed, not just the first: the Chair should see everything that kept a
 * candidate out.
 *
 * @param {object} c   { p, active_reasons, listing, spread, volume, party_open, duplicate }
 * @param {object} scoring  { pool, market }
 * @returns {{eligible: boolean, reasons: string[]}}
 */
export function eligibility(c, { pool }) {
  const reasons = [];
  if (c.duplicate) reasons.push(REASONS.duplicate);
  if (c.active_reasons?.length) reasons.push(REASONS.inactive, ...c.active_reasons);
  if (isMissing(c.p)) reasons.push(REASONS.priceNA);
  // History (and so the listing age) is only fetched for a market that passes
  // the active filter.
  const fetched = !c.active_reasons?.length;
  if (fetched && isMissing(c.listing?.ok)) reasons.push(REASONS.listingNA);
  else if (fetched && !c.listing.ok) reasons.push(REASONS.tooNew);
  // The live quote is sought for every priced candidate, so a missing spread
  // is a reason whenever there is a price (without one, price_na says it all).
  const quoted = !isMissing(c.p);
  if (quoted && isMissing(c.spread?.ok)) reasons.push(REASONS.spreadNA);
  else if (quoted && !c.spread.ok) reasons.push(REASONS.spreadWide);
  if (isMissing(c.volume)) reasons.push(REASONS.volumeNA);
  else if (c.volume < pool.min_volume) reasons.push(REASONS.lowVolume);
  if (!c.party_open) reasons.push(REASONS.partySettled);
  return { eligible: reasons.length === 0, reasons };
}

/* --------------------------------------------------------------------------
   Party state (design section 12): open until it settles
   -------------------------------------------------------------------------- */

/**
 * Where each party stands at THIS lock.
 *   open     its candidates may be drafted and claimed.
 *   settled  its nominee was recorded and seen by this lock or an earlier one:
 *            at the settlement lock (settled_at = this k) its prices are the
 *            settlement prices; afterwards it is frozen. Never eligible.
 *
 * @param {object} args
 *   k           this lock's index (null for the draft-pool lock)
 *   parties     ["D", "R"]
 *   priorLocks  [{k, parties?: {D: {status, settled_at, nominee}}}] earlier sealed locks
 *   settling    {party: {nominee, recorded_at, source}} parties settling at this lock
 *               (lib/settlement.js settlingAt)
 */
export function partyStates({ k, parties, priorLocks = [], settling = {} }) {
  const out = {};
  for (const party of parties) {
    let before = null;
    for (const lock of [...priorLocks].sort((a, b) => (a.k ?? -1) - (b.k ?? -1))) {
      if (k !== null && lock.k !== null && lock.k >= k) continue;
      const s = lock.parties?.[party];
      if (s?.status === "settled") { before = { status: "settled", settled_at: s.settled_at ?? lock.k, nominee: s.nominee ?? null }; break; }
    }
    if (before) out[party] = before;
    else if (k !== null && settling[party]) {
      out[party] = { status: "settled", settled_at: k, nominee: settling[party].nominee, recorded_at: settling[party].recorded_at ?? null };
    } else out[party] = { status: "open", settled_at: null, nominee: null };
  }
  return out;
}

/** A party's candidates are in the pool (draftable, claimable) only while it is open. */
export const inPool = (state) => state?.status === "open";

/* --------------------------------------------------------------------------
   The PredictIt cross-check (design section 3) — flags, never prices
   -------------------------------------------------------------------------- */

/**
 * Midpoint of bestBuyYesCost and bestSellYesCost when both exist; NA otherwise.
 * Never lastTradePrice.
 */
export function predictitMid(contract) {
  const buy = contract?.bestBuyYesCost;
  const sell = contract?.bestSellYesCost;
  if (!isProbability(buy) || !isProbability(sell)) return NA;
  return (buy + sell) / 2; // literal-ok: a midpoint is the mean of two quotes
}

/** Mean of the available daily mids. NA when there are none. Skipping missing days is deliberate and recorded (`days`). */
export function windowMean(mids) {
  const ok = (mids ?? []).filter(isProbability);
  return ok.length ? { mean: ok.reduce((a, b) => a + b, 0) / ok.length, days: ok.length } : { mean: NA, days: 0 };
}

/** |P_pm - P_pi| > max(crosscheck_abs, crosscheck_rel x P_pm) -> needs_review. */
export function crossCheck(pPm, pPi, market) {
  if (isMissing(pPm) || isMissing(pPi)) return { checked: false, needs_review: false, diff: NA, threshold: NA };
  const diff = roundTo(Math.abs(pPm - pPi), market.price_precision);
  const threshold = roundTo(Math.max(market.crosscheck_abs, market.crosscheck_rel * pPm), market.price_precision);
  return { checked: true, needs_review: diff > threshold, diff, threshold };
}

/* --------------------------------------------------------------------------
   Daily snapshots — which ones fall in a lock's window
   -------------------------------------------------------------------------- */

/** Civil dates of the `windowDays` days ending at `lockDate`, oldest first. */
export function windowDates(lockDate, windowDays) {
  const lock = parseCivil(lockDate);
  const out = [];
  for (let i = windowDays - 1; i >= 0; i--) out.push(formatCivil(addDays(lock, -i), { withTime: false }));
  return out;
}

/** Civil date `days` before `date`. */
export function daysBefore(date, days) {
  return formatCivil(addDays(parseCivil(date), -days), { withTime: false });
}

/** True when civil datetime a is strictly before b. */
export function isBefore(a, b) {
  return compareCivil(parseCivil(a), parseCivil(b)) < 0;
}

/* --------------------------------------------------------------------------
   The lock record
   -------------------------------------------------------------------------- */

/* --------------------------------------------------------------------------
   The lock record
   -------------------------------------------------------------------------- */

/**
 * Assemble league/prices/week-NN.yml's (or league/prices/draft.yml's) data.
 *
 * @param {object} args
 *   lock          lib/calendar.js buildWeeks() entry {k, tag, lock_date, price_lock, locks_at,
 *                 claim_deadline}, or for the draft-pool lock {k: null, tag: "draft", ...}
 *   kind          "week" | "draft"
 *   scoring       config/scoring.yml
 *   league        config/league.yml
 *   teams         { count, basis }: the league size the supply check uses
 *   markets       [{market_id, party, title, active, acceptingOrders, bestBid,
 *                   volume, startDate (civil date), token_id, event_slug}]
 *   ids           Map market_id -> candidate id (lib/aliases.js resolveMarkets)
 *   histories     { token_id: [{t, date, p}] | NA }  points before the lock
 *   quotes        { token_id: {mid, best_bid, best_ask, fetched_at} | NA }
 *   predictit     { status: "run" | "not_run", reason, by_candidate: {id: {mean, days, contract_id, confirmed}} }
 *   priorLocks    earlier sealed locks [{k, parties}] (party settlement)
 *   rostered      candidate ids on any roster: priced whatever the active filter
 *                 says, and listed even when no market lists them (NA then)
 *   settling      {party: {nominee, recorded_at, source}}: parties whose nominee this
 *                 lock saw for the first time (lib/settlement.js settlingAt)
 *   meta          extra meta fields from the script (generated_at, mode, sources,
 *                 gaps, contest_revisions, nominees, draft_sha256)
 * @returns {{record: object, supply: object, errors: string[], warnings: string[]}}
 *   Each candidate row carries `eligible` (the quality checks: in the draft
 *   pool, claimable as a free agent) and `min_bid` (lib/auction_draft.js
 *   minBid on its reference price; NA without one), sealed with the lock.
 *   errors: the supply check's per-party errors, at the draft-pool lock only (it
 *   refuses to seal); its warnings, and at a weekly lock everything, are
 *   warnings (a lock never misses its time).
 *   record has NA values encoded (lib/na.js encode) and is ready to dump.
 */
export function buildLockRecord(args) {
  const {
    lock, kind = "week", scoring, league, teams, markets, ids, histories = {}, quotes = {}, predictit, priorLocks = [], meta = {},
    firstPoints = {}, rostered = [], settling = {},
  } = args;
  const rosteredIds = new Set(rostered);
  const { market: mk, pool, endgame } = scoring;
  const bid = bidRules(scoring);
  const rules = rosterRules(league);
  const lockDate = lock.lock_date;
  const parties = league.parties;
  const warnings = [];
  const k = kind === "draft" ? null : lock.k;

  /* 1. Party state: open, or settled (at this lock or before). */
  const states = partyStates({ k, parties, priorLocks, settling: kind === "draft" ? {} : settling });
  const settlingHere = (p) => states[p]?.status === "settled" && states[p].settled_at === k && k !== null;

  /* 2. Inactive slots (placeholders, phantoms) never become candidates, unless
        the candidate is rostered (it is priced and scored, never pooled). */
  const excluded = { inactive_markets: 0, duplicates: [] };
  const live = [];
  for (const m of markets) {
    if (m.active !== true && !rosteredIds.has(ids.get(m.market_id))) { excluded.inactive_markets++; continue; }
    live.push(m);
  }

  /* 3. Duplicate titles among ACTIVE markets: keep the higher-volume one, flag both. */
  const byTitle = new Map();
  for (const m of live) {
    const key = `${m.party}|${m.title}`;
    (byTitle.get(key) ?? byTitle.set(key, []).get(key)).push(m);
  }
  const duplicateOf = new Map();
  for (const group of byTitle.values()) {
    if (group.length < 2) continue; // literal-ok: a duplicate needs two
    const vol = (m) => (Number.isFinite(volumeNumber(m.volume)) ? volumeNumber(m.volume) : -Infinity);
    const ranked = [...group].sort((a, b) => vol(b) - vol(a) || (a.market_id < b.market_id ? -1 : 1));
    for (const loser of ranked.slice(1)) duplicateOf.set(loser.market_id, ranked[0].market_id);
    excluded.duplicates.push({ title: group[0].title, party: group[0].party, kept: ranked[0].market_id, dropped: ranked.slice(1).map((m) => m.market_id) });
  }

  /* 4. Prices. */
  const priced = live.map((m) => {
    const id = ids.get(m.market_id);
    const hist = histories[m.token_id];
    const activeReasons = activeFilter(m);
    let ref;
    if (activeReasons.length && hist === undefined && !rosteredIds.has(id)) {
      ref = { p: NA, valid_days: 0, reason: "not_fetched: failed the active filter", series: [], rejected: [] };
    } else if (hist === undefined || isNA(hist)) {
      ref = { p: NA, valid_days: 0, reason: "history_unavailable", series: [], rejected: [] };
    } else {
      ref = referencePrice(hist, { lockDate, market: mk });
    }
    return { m, id, activeReasons, ref, hist: isNA(hist) ? undefined : hist };
  });

  /* 5. Eligibility. */
  const minFirstPoint = daysBefore(lockDate, pool.min_listing_age_days);
  const rows = priced.map((x) => {
    const { m } = x;
    const q = quotes[m.token_id];
    const quote = q === undefined || isNA(q) ? { mid: NA, best_bid: NA, best_ask: NA } : q;
    const spread = spreadCheck(quote, { pool, market: mk });
    const firstPointDate = firstPoints[m.token_id] ?? (x.hist?.length ? x.hist.map((h) => h.date).sort()[0] : null);
    const listing = listingAge({ startDate: m.startDate, firstPointDate, lockDate, minDays: pool.min_listing_age_days });
    const volume = volumeNumber(m.volume);
    const el = eligibility(
      {
        p: x.ref.p,
        active_reasons: x.activeReasons,
        listing,
        spread,
        volume: Number.isFinite(volume) ? volume : NA,
        party_open: inPool(states[m.party]),
        duplicate: duplicateOf.has(m.market_id),
      },
      { pool, market: mk },
    );
    return { ...x, quote, spread, listing, volume, el, firstPointDate, minFirstPoint };
  });

  /* 6. Cross-check. */
  const pi = predictit ?? { status: "not_run", reason: "no cross-check data supplied", by_candidate: {} };

  /* 7. Rows. */
  const candidates = {};
  for (const r of [...rows].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
    const { m, ref } = r;
    if (candidates[r.id] && duplicateOf.has(m.market_id)) continue; // the kept market already priced this id
    const flags = [];
    if (duplicateOf.has(m.market_id)) flags.push("duplicate_title");
    if (rosteredIds.has(r.id)) flags.push("rostered");
    let crosscheck = { status: pi.status };
    if (pi.status === "run") {
      const ref2 = pi.by_candidate?.[r.id];
      if (!ref2 || isNA(ref2.mean)) crosscheck = { status: "no_predictit_data" };
      else {
        const cc = crossCheck(ref.p, ref2.mean, mk);
        crosscheck = {
          status: cc.checked ? "checked" : "not_comparable",
          predictit_mean: encode(roundTo(ref2.mean, mk.price_precision)),
          predictit_days: ref2.days,
          diff: encode(cc.diff),
          threshold: encode(cc.threshold),
          alias_confirmed: ref2.confirmed === true,
        };
        if (cc.needs_review) flags.push("needs_review");
        if (cc.checked && ref2.confirmed !== true) flags.push("crosscheck_unconfirmed_alias");
      }
    }
    candidates[r.id] = {
      party: m.party,
      label: m.title,
      p: encode(ref.p),
      eligible: r.el.eligible,
      // The least a team may bid for the candidate at this lock (the draft, or a waiver claim).
      min_bid: encode(minBid(ref.p, bid) ?? NA),
      reasons: r.el.reasons,
      flags,
      source_refs: {
        polymarket: {
          event_slug: m.event_slug ?? null,
          market_id: m.market_id,
          token_id: m.token_id ?? null,
          volume: Number.isFinite(r.volume) ? r.volume : encode(NA),
          start_date: m.startDate ?? null,
          first_point: r.firstPointDate,
          listing_age_days: encode(r.listing.age_days),
          valid_days: ref.valid_days,
          price_note: ref.reason,
          window: ref.series.map((d) => ({ date: d.date, p: encode(d.p), carried: d.carried })),
          rejected_points: ref.rejected.length,
          quote: {
            mid: encode(r.quote.mid),
            best_bid: encode(r.quote.best_bid),
            best_ask: encode(r.quote.best_ask),
            spread: encode(r.spread.spread),
            spread_limit: encode(r.spread.limit),
            fetched_at: r.quote.fetched_at ?? null,
          },
        },
        crosscheck,
      },
    };
  }

  /* 8. Every rostered candidate (and a settling party's nominee) is in the lock,
        listed or not: an unlisted one has no market price (NA, a ruling). */
  const mustPrice = new Set(rosteredIds);
  for (const p of parties) if (settlingHere(p) && states[p].nominee) mustPrice.add(states[p].nominee);
  for (const id of [...mustPrice].sort()) {
    if (candidates[id]) continue;
    const party = id.slice(0, id.indexOf("-"));
    candidates[id] = {
      party,
      label: null,
      p: encode(NA),
      eligible: false,
      min_bid: encode(NA),
      reasons: [REASONS.notListed],
      flags: rosteredIds.has(id) ? ["rostered"] : [],
      source_refs: { polymarket: null, crosscheck: { status: "no_market" } },
    };
  }

  /* 9. Settlement prices (design section 12): the settling party's candidates
        are priced at endgame.settlement_prices; the market price is kept. */
  for (const [id, c] of Object.entries(candidates)) {
    if (!settlingHere(c.party)) continue;
    const nominee = states[c.party].nominee;
    c.market_p = c.p;
    c.p = id === nominee ? endgame.settlement_prices.nominee : endgame.settlement_prices.others;
    c.settled = true;
  }
  const sorted = Object.fromEntries(Object.keys(candidates).sort().map((id) => [id, candidates[id]]));

  /* 10. Supply: enough of each party for every team, and enough to fill every roster? */
  const supplyPool = Object.entries(sorted).filter(([, c]) => c.eligible).map(([id]) => id);
  const supply = supplyCheck({ teams: teams.count, rules, pool: supplyPool });
  const errors = [];
  if (kind === "draft") errors.push(...supply.errors);
  else warnings.push(...supply.errors.map((e) => `thin pool (reported, never blocking): ${e}`));
  warnings.push(...supply.warnings.map((e) => `thin pool (reported, never blocking): ${e}`));

  const record = {
    meta: {
      k,
      tag: lock.tag,
      kind,
      lock_at: lock.price_lock,
      locks_at: lock.locks_at,
      lock_date: lockDate,
      claim_deadline: lock.claim_deadline ?? null,
      ...meta,
      recipe: {
        scoring_version: scoring.meta.version,
        window_days: mk.window_days,
        min_valid_days: mk.min_valid_days,
        trim: mk.trim,
        price_precision: mk.price_precision,
        draft_budget: bid.budget,
        min_bid_floor: bid.floor,
        min_bid_fraction: bid.fraction,
        roster_max: rules.max,
        min_per_party: rules.min_per_party,
        min_listing_age_days: pool.min_listing_age_days,
        spread_abs: pool.spread_abs,
        spread_rel: pool.spread_rel,
        min_volume: pool.min_volume,
        settlement_prices: { ...endgame.settlement_prices },
      },
      crosscheck_status: pi.status,
      crosscheck_reason: pi.reason ?? null,
      teams,
      parties: Object.fromEntries(parties.map((p) => [p, {
        ...states[p],
        eligible: supply.eligible.by_party[p] ?? 0,
      }])),
      supply: {
        ok: supply.ok, required: supply.required, eligible: supply.eligible, headroom: supply.headroom,
        full_rosters: supply.full_rosters, max_teams: supply.max_teams, errors: supply.errors, warnings: supply.warnings,
      },
      excluded,
    },
    candidates: sorted,
  };
  return { record, supply, errors, warnings };
}


/** Gamma reports `volumeNum` (number) and `volume` (string); the script passes whichever exists. */
function volumeNumber(v) {
  if (typeof v === "number") return v;
  if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) return Number(v);
  return Number.NaN;
}
