/* ============================================================================
   MARKET — the reference price and the pool (docs/design.md sections 3 and 4).
   ----------------------------------------------------------------------------
   Pure. scripts/10_price_lock.mjs fetches (Polymarket Gamma + CLOB, PredictIt
   daily snapshots) and hands the raw-but-normalised data to this module, which
   decides every number in league/prices/ballot-NN.yml:

     referencePrice   the recipe: 7 daily points ending at the lock, carried
                      forward over gaps, at least 4 real ones, trimmed mean,
                      rounded to the venue tick
     activeFilter     active && acceptingOrders && bestBid present
     eligibility      floor, listing age, active filter, spread, volume, open party
     lotsPerParty     L = max(1, ceil(M x need_party / E_party)), where
                      need_party = max(party_min, holdings.min - party_min x
                      (open parties - 1)): party_min while both parties are
                      open, holdings.min once only one is
     supplyCheck      sum of lots >= M x holdings.min, and >= M x party_min per
                      open party, or the lock FAILS
     crossCheck       |P_pm - P_pi| > max(abs, rel x P_pm)  ->  needs_review
     partyStates      open / final / closed, from prior locks and this one
     buildLockRecord  all of the above, as the lock file's data

   Every threshold comes from config/scoring.yml (`market`, `pool`, `auction`,
   `endgame`) or config/league.yml (`holdings`, `parties`). Missing data is NA
   (lib/na.js), never 0: a candidate with too little history has NO price, not a
   price of zero, and is ineligible for that reason rather than for being cheap.

   Dates here are civil strings in the league's timezone ("2026-12-11"). The
   script converts venue timestamps before calling in; nothing here reads a clock.
   ============================================================================ */
import { NA, isNA, isMissing, encode } from "./na.js";
import { parseCivil, addDays, formatCivil, compareCivil } from "./calendar.js";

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
  belowFloor: "below_floor",
  tooNew: "listing_too_new",
  listingNA: "listing_age_na",
  spreadWide: "spread_too_wide",
  spreadNA: "spread_na",
  lowVolume: "low_volume",
  volumeNA: "volume_na",
  partyClosed: "party_closed",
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
 * Decide one candidate's eligibility. Pure, so every reason is listed, not just
 * the first: the Chair should see everything that kept a candidate out.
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
  else if (c.p < pool.pool_floor) reasons.push(REASONS.belowFloor);
  // History (and so the listing age) is only fetched for a market that passes
  // the active filter.
  const fetched = !c.active_reasons?.length;
  if (fetched && isMissing(c.listing?.ok)) reasons.push(REASONS.listingNA);
  else if (fetched && !c.listing.ok) reasons.push(REASONS.tooNew);
  // The live quote is only sought for a price that clears the floor, so a
  // missing spread is a reason only then (otherwise it is noise).
  const quoted = !isMissing(c.p) && c.p >= pool.pool_floor;
  if (quoted && isMissing(c.spread?.ok)) reasons.push(REASONS.spreadNA);
  else if (quoted && !c.spread.ok) reasons.push(REASONS.spreadWide);
  if (isMissing(c.volume)) reasons.push(REASONS.volumeNA);
  else if (c.volume < pool.min_volume) reasons.push(REASONS.lowVolume);
  if (!c.party_open) reasons.push(REASONS.partyClosed);
  return { eligible: reasons.length === 0, reasons };
}

/* --------------------------------------------------------------------------
   Lots and supply (design section 4)
   -------------------------------------------------------------------------- */

/**
 * How many lots each open party must be able to supply per delegate. While both
 * parties are open that is party_min (design section 4). Once one party has
 * closed, every holding a delegate needs comes from the open party (holdings
 * start empty each ballot; stakes held to settlement do not count), so the open
 * party must cover holdings.min. In general: a delegate takes party_min from
 * every OTHER open party, and this party covers the rest of holdings.min.
 */
export function partyNeed(holdings, openCount) {
  return Math.max(holdings.party_min, holdings.min - holdings.party_min * Math.max(0, openCount - 1));
}

/**
 * L = max(1, ceil(M x need_party / E_party)) for each open party with E > 0,
 * need_party from partyNeed(). With both parties open this is exactly design
 * section 4's max(1, ceil(M x party_min / E_party)).
 * A party with no eligible candidate offers nothing (and the supply check fails).
 */
export function lotsPerParty({ managers, holdings, eligibleByParty, openParties }) {
  const out = {};
  const need = partyNeed(holdings, openParties.length);
  for (const p of openParties) {
    const e = eligibleByParty[p] ?? 0;
    out[p] = e > 0 ? Math.max(1, Math.ceil((managers * need) / e)) : 0;
  }
  return out;
}

/**
 * The supply check. A hard error at lock time: an auction that cannot let every
 * delegate meet holdings.min and party_min is not run.
 * @returns {{ok, errors, warnings, total, required: {total, per_party, max_demand}, per_party}}
 */
export function supplyCheck({ managers, holdings, lotsByParty, eligibleByParty, openParties }) {
  const errors = [];
  const warnings = [];
  const perParty = {};
  let total = 0;
  for (const p of openParties) {
    perParty[p] = (lotsByParty[p] ?? 0) * (eligibleByParty[p] ?? 0);
    total += perParty[p];
  }
  const required = {
    total: managers * holdings.min,
    per_party: Object.fromEntries(openParties.map((p) => [p, managers * partyNeed(holdings, openParties.length)])),
    max_demand: managers * holdings.max,
  };
  if (openParties.length === 0) errors.push("no party is open: there is nothing to auction");
  if (total < required.total)
    errors.push(`pool supply ${total} lot(s) is below managers x holdings.min = ${managers} x ${holdings.min} = ${required.total}`);
  for (const p of openParties) {
    if (perParty[p] < required.per_party[p])
      errors.push(`party ${p} supplies ${perParty[p]} lot(s), below managers x its per-delegate need = ${required.per_party[p]}`);
  }
  const distinct = openParties.reduce((a, p) => a + (eligibleByParty[p] ?? 0), 0);
  if (openParties.length > 0 && distinct < holdings.min)
    warnings.push(`only ${distinct} eligible candidate(s) across the open parties, below holdings.min = ${holdings.min}: ` +
      "a delegate may hold one lot per candidate, so nobody can reach holdings.min");
  if (total < required.max_demand)
    warnings.push(`pool supply ${total} lot(s) is below the maximum demand managers x holdings.max = ${required.max_demand}; ` +
      `some delegates will not reach holdings.max`);
  return { ok: errors.length === 0, errors, warnings, total, required, per_party: perParty };
}

/* --------------------------------------------------------------------------
   Party state (design section 7)
   -------------------------------------------------------------------------- */

/**
 * Where each party stands at THIS lock.
 *   closed  an earlier lock was its final ballot. Not in the pool.
 *   final   this lock is its final ballot: some candidate is at or above the
 *           presumptive threshold now, or this is its last scheduled ballot.
 *           In the pool; its lots are held to settlement.
 *   open    otherwise.
 *
 * @param {object} args
 *   ballot         this ballot number
 *   parties        ["D", "R"]
 *   lastBallot     { D: 10, R: 10 } (lib/calendar.js lastBallotByParty)
 *   priorLocks     [{ballot, parties?: {D: {status}}, candidates: {id: {party, p}}}]
 *   current        [{party, p}] reference prices at this lock
 *   threshold      endgame.presumptive_threshold
 */
export function partyStates({ ballot, parties, lastBallot, priorLocks = [], current = [], threshold }) {
  const out = {};
  for (const party of parties) {
    let closedAt = null;
    for (const lock of [...priorLocks].sort((a, b) => a.ballot - b.ballot)) {
      if (lock.ballot >= ballot) continue;
      const recorded = lock.parties?.[party]?.status;
      const presumptive = Object.values(lock.candidates ?? {}).some(
        (c) => c.party === party && typeof c.p === "number" && c.p >= threshold,
      );
      if (recorded === "final" || recorded === "closed" || presumptive || lock.ballot >= lastBallot[party]) {
        closedAt = recorded === "closed" ? lock.parties[party].closed_at ?? lock.ballot : lock.ballot;
        break;
      }
    }
    if (closedAt !== null) {
      out[party] = { status: "closed", closed_at: closedAt, reason: `final ballot was ballot ${closedAt}` };
      continue;
    }
    const top = current.filter((c) => c.party === party && typeof c.p === "number" && c.p >= threshold);
    if (top.length) out[party] = { status: "final", closed_at: ballot, reason: "presumptive_threshold" };
    else if (ballot >= lastBallot[party]) out[party] = { status: "final", closed_at: ballot, reason: "last_scheduled_ballot" };
    else out[party] = { status: "open", closed_at: null, reason: null };
  }
  return out;
}

export const inPool = (state) => state.status === "open" || state.status === "final";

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

/**
 * Assemble league/prices/ballot-NN.yml's data.
 *
 * @param {object} args
 *   ballot        lib/calendar.js buildBallots() entry
 *   scoring       config/scoring.yml
 *   league        config/league.yml
 *   managers      { count, basis }
 *   markets       [{market_id, party, title, active, acceptingOrders, bestBid,
 *                   volume, startDate (civil date), token_id, event_slug}]
 *   ids           Map market_id -> candidate id (lib/aliases.js resolveMarkets)
 *   histories     { token_id: [{t, date, p}] | NA }  points before the lock
 *   quotes        { token_id: {mid, best_bid, best_ask, fetched_at} | NA }
 *   predictit     { status: "run" | "not_run", reason, by_candidate: {id: {mean, days, contract_id, confirmed}} }
 *   priorLocks    see partyStates
 *   meta          extra meta fields from the script (generated_at, mode, sources, gaps)
 * @returns {{record: object, supply: object, errors: string[], warnings: string[]}}
 *   record has NA values encoded (lib/na.js encode) and is ready to dump.
 */
export function buildLockRecord(args) {
  const {
    ballot, scoring, league, managers, markets, ids, histories = {}, quotes = {}, predictit, priorLocks = [], meta = {},
    firstPoints = {}, held = [],
  } = args;
  // Candidates a delegate holds from the previous ballot. Their price is needed
  // to mark the stake whatever the active filter says (a withdrawal closes the
  // market or empties its book), so they are priced and kept in the lock even
  // when inactive. The filter still keeps them out of the POOL.
  const heldIds = new Set(held);
  const { market: mk, pool, auction, endgame } = scoring;
  const lockDate = ballot.lock_date;
  const parties = league.parties;
  const warnings = [];

  /* 1. Inactive slots (placeholders, phantoms) never become candidates, unless
        a delegate holds the candidate (it is priced for the mark, never pooled). */
  const excluded = { inactive_markets: 0, duplicates: [] };
  const live = [];
  for (const m of markets) {
    if (m.active !== true && !heldIds.has(ids.get(m.market_id))) { excluded.inactive_markets++; continue; }
    live.push(m);
  }

  /* 2. Duplicate titles among ACTIVE markets: keep the higher-volume one, flag both. */
  const byTitle = new Map();
  for (const m of live) {
    const k = `${m.party}|${m.title}`;
    (byTitle.get(k) ?? byTitle.set(k, []).get(k)).push(m);
  }
  const duplicateOf = new Map();
  for (const group of byTitle.values()) {
    if (group.length < 2) continue; // literal-ok: a duplicate needs two
    const vol = (m) => (Number.isFinite(volumeNumber(m.volume)) ? volumeNumber(m.volume) : -Infinity);
    const ranked = [...group].sort((a, b) => vol(b) - vol(a) || (a.market_id < b.market_id ? -1 : 1));
    for (const loser of ranked.slice(1)) duplicateOf.set(loser.market_id, ranked[0].market_id);
    excluded.duplicates.push({ title: group[0].title, party: group[0].party, kept: ranked[0].market_id, dropped: ranked.slice(1).map((m) => m.market_id) });
  }

  /* 3. Prices. */
  const priced = live.map((m) => {
    const id = ids.get(m.market_id);
    const hist = histories[m.token_id];
    const activeReasons = activeFilter(m);
    let ref;
    if (activeReasons.length && hist === undefined && !heldIds.has(id)) {
      ref = { p: NA, valid_days: 0, reason: "not_fetched: failed the active filter", series: [], rejected: [] };
    } else if (hist === undefined || isNA(hist)) {
      ref = { p: NA, valid_days: 0, reason: "history_unavailable", series: [], rejected: [] };
    } else {
      ref = referencePrice(hist, { lockDate, market: mk });
    }
    return { m, id, activeReasons, ref, hist: isNA(hist) ? undefined : hist };
  });

  /* 4. Party state, from prior locks and this lock's prices. */
  const lastBallot = args.lastBallot;
  const states = partyStates({
    ballot: ballot.ballot,
    parties,
    lastBallot,
    priorLocks,
    current: priced.filter((x) => !duplicateOf.has(x.m.market_id)).map((x) => ({ party: x.m.party, p: isNA(x.ref.p) ? null : x.ref.p })),
    threshold: endgame.presumptive_threshold,
  });

  /* 5. Eligibility. */
  const minFirstPoint = daysBefore(lockDate, pool.min_listing_age_days);
  const rows = priced.map((x) => {
    const { m } = x;
    const q = quotes[m.token_id];
    const quote = q === undefined || isNA(q) ? { mid: NA, best_bid: NA, best_ask: NA } : q;
    const spread = spreadCheck(quote, { pool, market: mk });
    // The earliest point over the (longer) listing lookback when the script
    // fetched one, else the earliest in the price history.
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

  /* 6. Lots and supply. */
  const openParties = parties.filter((p) => inPool(states[p]));
  const eligibleByParty = Object.fromEntries(parties.map((p) => [p, rows.filter((r) => r.el.eligible && r.m.party === p).length]));
  const lotsByParty = lotsPerParty({ managers: managers.count, holdings: league.holdings, eligibleByParty, openParties });
  const supply = supplyCheck({ managers: managers.count, holdings: league.holdings, lotsByParty, eligibleByParty, openParties });
  warnings.push(...supply.warnings);

  /* 7. Cross-check. */
  const pi = predictit ?? { status: "not_run", reason: "no cross-check data supplied", by_candidate: {} };

  /* 8. Rows. */
  const reserveDp = decimalsOf(mk.price_precision * auction.lot_contracts);
  const candidates = {};
  for (const r of [...rows].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
    const { m, ref } = r;
    const flags = [];
    if (duplicateOf.has(m.market_id)) flags.push("duplicate_title");
    if (heldIds.has(r.id)) flags.push("held");
    if (!isNA(ref.p) && ref.p >= endgame.presumptive_threshold) flags.push("presumptive");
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
    const reserve = isNA(ref.p) ? NA : Number((auction.lot_contracts * ref.p).toFixed(reserveDp));
    candidates[r.id] = {
      party: m.party,
      label: m.title,
      p: encode(ref.p),
      eligible: r.el.eligible,
      reasons: r.el.reasons,
      lots: r.el.eligible ? lotsByParty[m.party] : 0,
      reserve: encode(reserve),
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

  const record = {
    meta: {
      ballot: ballot.ballot,
      label: ballot.label,
      lock_at: ballot.price_lock,
      locks_at: ballot.locks_at,
      lock_date: lockDate,
      ...meta,
      recipe: {
        scoring_version: scoring.meta.version,
        window_days: mk.window_days,
        min_valid_days: mk.min_valid_days,
        trim: mk.trim,
        price_precision: mk.price_precision,
        pool_floor: pool.pool_floor,
        min_listing_age_days: pool.min_listing_age_days,
        spread_abs: pool.spread_abs,
        spread_rel: pool.spread_rel,
        min_volume: pool.min_volume,
        lot_contracts: auction.lot_contracts,
        presumptive_threshold: endgame.presumptive_threshold,
      },
      crosscheck_status: pi.status,
      crosscheck_reason: pi.reason ?? null,
      managers,
      parties: Object.fromEntries(parties.map((p) => [p, {
        ...states[p],
        eligible: eligibleByParty[p],
        lots_per_candidate: lotsByParty[p] ?? 0,
        lots: supply.per_party[p] ?? 0,
      }])),
      supply: { ok: supply.ok, total: supply.total, required: supply.required, errors: supply.errors, warnings: supply.warnings },
      excluded,
    },
    candidates,
  };
  return { record, supply, errors: supply.errors, warnings };
}

/** Gamma reports `volumeNum` (number) and `volume` (string); the script passes whichever exists. */
function volumeNumber(v) {
  if (typeof v === "number") return v;
  if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) return Number(v);
  return Number.NaN;
}
