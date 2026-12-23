/* ============================================================================
   SIMULATE — a synthetic market world and bot managers.
   ----------------------------------------------------------------------------
   Shared by scripts/05_calibrate.mjs (thousands of in-memory seasons) and
   scripts/90_rehearse_season.mjs (one season written to a temporary league/).
   Everything here is FICTIONAL: candidates are ZZ-prefixed ids with made-up
   names (GUARDRAIL 1), prices are a seeded random process. Nothing here is a
   forecast and nothing here touches the real league/.

   Deterministic: every random draw comes from lib/draft.js makeRng, seeded from
   a string. Same seed, same world, same picks, same claims, same season.

   THE WORLD (config/scoring.yml calibration.simulation; design section 19).
   Each party opens with `field_size` listed candidates whose prices are a
   softmax of initial_spread_logit x N(0,1): a few favourites and a long tail,
   shaped like the live nomination markets. Prices then move DAILY as a
   MARTINGALE that keeps the field summing to one:

       p_i <- p_i x (1 + sigma(t) x (e_i - sum_j p_j e_j)),  e ~ N(0,1) clipped

   so E[p_i tomorrow] = p_i today. That matters more than anything else here:
   points are price CHANGES, and a world whose favourites drift up predictably
   (the previous softmax-with-rising-concentration world did) hands the season
   to whoever drafts by price. A real prediction market is close to a
   martingale; the only predictability left is the lock recipe's own 7-day
   trimmed-mean lag (design section 7), which the active bots may exploit,
   exactly as real managers may.

   with e uniform on [-sqrt 3, sqrt 3] (mean 0, sd 1, bounded so no price can
   go negative), and

       sigma(t) = daily_sigma_logit x (1 + (concentration_end - 1) x f(t)^4)

   where f runs from 0 at lock 0 to 1 at the delegate midpoint of the synthetic
   contest schedule (half of a party's pledged delegates allocated) and stays
   there: quiet through the invisible primary, violent once voting starts, so a
   field concentrates on a nominee through the primaries. For a small price the
   daily relative move is about sigma(t), i.e. the volatility of its log-odds.
   (Capped where a shock could take a price to zero.)

   Candidates outside a party's top two quit with `dropout_per_week` per week
   (their market drifts to the bottom tick, as design section 7 says real
   withdrawals do; their share is spread over the rest). New candidates are
   listed with `late_entrants_per_week` per party and week, at a tail price, and
   must age past pool.min_listing_age_days before they are eligible.

   THE NOMINEE. The Chair records a party's nominee when it is formally
   nominated (league/results.yml): the day after the party's convention ends
   (config/league.yml calendar.events, kind convention). A convention with no
   date yet is assumed UNDATED_CONVENTION_GAP_DAYS after the latest dated one
   (the party holding the White House traditionally meets second). The nominee
   is the market leader on the convention's last day, whose price is then pinned
   at NOMINATED_PRICE: the formal nomination removes the residual doubt.

   The world is fed to the REAL lib/market.js buildLockRecord through the same
   input shapes scripts/10_price_lock.mjs builds from Polymarket, so the lock
   recipe, listing age, spread test, volume floor and settlement all run for
   real.

   This module lives in scripts/ (not lib/) because it is a test harness, not
   league logic; its tuning knobs are still in config/scoring.yml
   calibration.simulation.
   ============================================================================ */
import { makeRng, seedFrom } from "../../lib/draft.js";
import { parseCivil, addDays, formatCivil, compareCivil } from "../../lib/calendar.js";
import { partyOf } from "../../lib/rosters.js";
import { bidRules, minBid } from "../../lib/auction_draft.js";
import { tradeRosterProblem } from "../../lib/trades.js";
import { civilDay } from "../../lib/dividends.js";

/* Fictional surnames for the ZZ candidates: ZZ + a phonetic-alphabet word,
   then numbered once the alphabet is used up. */
const WORDS = [
  "ALPHA", "BRAVO", "CHARLIE", "DELTA", "ECHO", "FOXTROT", "GOLF", "HOTEL", "INDIA", "JULIET", "KILO", "LIMA",
  "MIKE", "NOVEMBER", "OSCAR", "PAPA", "QUEBEC", "ROMEO", "SIERRA", "TANGO", "UNIFORM", "VICTOR", "WHISKEY",
  "XRAY", "YANKEE", "ZULU",
];
const FIRST = { D: "Dana", R: "Riley" };
const title = (w) => w[0] + w.slice(1).toLowerCase();

const PRICE_MIN = 0.001; // the venue's bottom tick
const PRICE_MAX = 0.999;
const TICK = 1000; // display prices are rounded to the venue tick (0.001)
const VOLUME = 1_000_000; // a liquid market; clears pool.min_volume
const LEAD_DAYS = 7; // history before a window, so a carried-forward seed exists
const HALF_WIDTH = Math.sqrt(3); // shocks are uniform on [-sqrt 3, sqrt 3]: mean 0, sd 1, bounded
const MAX_SIGMA = 0.95 / (2 * HALF_WIDTH); // |e_i - mean| <= 2 x HALF_WIDTH, so 1 + sigma x (...) stays > 0
export const NOMINATED_PRICE = 0.995; // a formally nominated candidate's market price
export const UNDATED_CONVENTION_GAP_DAYS = 14; // see the header
const TOP_SAFE = 2; // the top two of a party never quit
const RAMP_POWER = 4; // sigma ramps as f^4: flat through 2027, steep into the primaries

/* --------------------------------------------------------------------------
   Random helpers
   -------------------------------------------------------------------------- */

export function rngFor(seed) {
  const rng = makeRng(seedFrom(String(seed)));
  let spare = null;
  rng.normal = () => {
    if (spare !== null) { const s = spare; spare = null; return s; }
    let u = 0;
    while (u === 0) u = rng();
    const v = rng();
    const r = Math.sqrt(-2 * Math.log(u));
    spare = r * Math.sin(2 * Math.PI * v);
    return r * Math.cos(2 * Math.PI * v);
  };
  rng.uniform = (a, b) => a + (b - a) * rng();
  rng.pick = (arr) => arr[Math.floor(rng() * arr.length)];
  return rng;
}

const day = (c) => formatCivil(c, { withTime: false });
const byId = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/* --------------------------------------------------------------------------
   The world
   -------------------------------------------------------------------------- */

/** The date (civil day) each party's nominee is recorded, and the convention's last day. */
export function nominationDates(cfg) {
  const conv = (cfg.league.calendar.events ?? []).filter((e) => e.kind === "convention" && e.party);
  const ends = (e) => (e?.date ? civilDay(e.date_end ?? e.date) : null);
  const latest = conv.map(ends).filter(Boolean).sort().pop() ?? null;
  const out = {};
  for (const p of cfg.league.parties) {
    let last = ends(conv.find((x) => x.party === p));
    if (!last && latest) last = day(addDays(parseCivil(latest), UNDATED_CONVENTION_GAP_DAYS));
    if (!last) throw new Error(`config/league.yml calendar.events has no convention for party ${p}, and none is dated`);
    out[p] = { convention_ends: last, recorded_on: day(addDays(parseCivil(last), 1)) };
  }
  return out;
}

/**
 * Build a world: candidates and a daily price series per candidate.
 *
 * @param {object} args
 *   cfg        {league, scoring}
 *   weeks      lib/calendar.js buildWeeks() output
 *   draft      lib/calendar.js draftWindow() output
 *   seed       string
 *   peakDay    civil date on which sigma reaches its peak (and stays there):
 *              the calibrator passes the delegate midpoint of the synthetic
 *              contest schedule (scripts/lib/simulate_contests.js peakDay);
 *              defaults to the last lock
 * @returns {{days: string[], index: Map<string, number>, candidates: object[],
 *   prices: Map<string, (number|null)[]>, nominations: {[party]: {convention_ends, recorded_on, nominee}}}}
 */
export function makeWorld({ cfg, weeks, draft, seed, peakDay = null }) {
  const sim = cfg.scoring.calibration.simulation;
  const sigma0 = cfg.scoring.calibration.daily_sigma_logit;
  const rng = rngFor(`${seed}:world`);
  const parties = cfg.league.parties;
  const history = cfg.scoring.pool.min_listing_age_days + cfg.scoring.market.window_days + LEAD_DAYS;
  const first = addDays(parseCivil(draft.pool_lock_date), -history);
  const nominations = nominationDates(cfg);
  const lastLock = weeks[weeks.length - 1].lock_date;
  const lastDay = [lastLock, ...Object.values(nominations).map((n) => n.recorded_on)].sort().pop();
  const days = [];
  for (let c = first; compareCivil(c, parseCivil(lastDay)) <= 0; c = addDays(c, 1)) days.push(day(c));
  const index = new Map(days.map((d, i) => [d, i]));
  const t0 = index.get(weeks[0].lock_date);
  const tPeak = index.get(peakDay ?? lastLock) ?? days.length - 1;
  const lockDays = new Set(weeks.map((w) => index.get(w.lock_date)));
  const nomDay = Object.fromEntries(parties.map((p) => [p, index.get(nominations[p].convention_ends)]));

  /* Candidates. */
  const candidates = [];
  const used = new Set();
  const mint = (party, enter) => {
    const free = WORDS.filter((w) => !used.has(`${party}${w}`));
    const w = free.length ? free[Math.floor(rng() * free.length)] : `${WORDS[used.size % WORDS.length]}${used.size}`;
    used.add(`${party}${w}`);
    const slug = `ZZ${w}`;
    const c = {
      id: `${party}-${slug}`,
      party,
      label: `${FIRST[party]} ${title(slug)}`,
      market_id: `zz-${party.toLowerCase()}-${w.toLowerCase()}`,
      token_id: `zz-token-${party.toLowerCase()}-${w.toLowerCase()}`,
      enter,
      exit: null,
    };
    candidates.push(c);
    return c;
  };

  const prices = new Map();
  const state = {}; // party -> Map(id -> unrounded p) of the LIVE field
  for (const p of parties) {
    const field = [];
    for (let i = 0; i < sim.field_size; i++) field.push([mint(p, 0), Math.exp(sim.initial_spread_logit * rng.normal())]);
    const total = field.reduce((a, [, w]) => a + w, 0);
    state[p] = new Map(field.map(([c, w]) => [c.id, w / total]));
    for (const [c] of field) prices.set(c.id, new Array(days.length).fill(null));
  }
  const nominee = {};

  for (let t = 0; t < days.length; t++) {
    const weekly = lockDays.has(t) && t > t0;
    const f = Math.min(1, Math.max(0, (t - t0) / Math.max(1, tPeak - t0)));
    const sigma = Math.min(MAX_SIGMA, sigma0 * (1 + (sim.concentration_end - 1) * f ** RAMP_POWER));
    for (const p of parties) {
      const live = state[p];
      if (nominee[p]) {
        // Formally nominated: pinned, the rest share what is left.
        writeDay({ prices, candidates, party: p, live, t, pinned: nominee[p] });
        continue;
      }
      if (weekly) {
        // Entrants and dropouts happen once a week, at the lock day.
        if (rng() < sim.late_entrants_per_week) {
          const vals = [...live.values()].sort((a, b) => a - b);
          const median = vals[Math.floor(vals.length / 2)];
          const q = Math.min(median, median * Math.exp(sim.initial_spread_logit * rng.normal() / 2));
          for (const [id, v] of live) live.set(id, v * (1 - q));
          const c = mint(p, t);
          live.set(c.id, q);
          prices.set(c.id, new Array(days.length).fill(null));
        }
        const ranked = [...live.entries()].sort((a, b) => b[1] - a[1] || byId(a[0], b[0]));
        for (const [id, v] of ranked.slice(TOP_SAFE)) {
          if (rng() >= sim.dropout_per_week) continue;
          live.delete(id);
          candidates.find((c) => c.id === id).exit = t;
          for (const [o, w] of live) live.set(o, w / (1 - v));
        }
      }
      // The martingale step.
      const ids = [...live.keys()];
      const e = ids.map(() => rng.uniform(-HALF_WIDTH, HALF_WIDTH));
      const mean = ids.reduce((a, id, i) => a + live.get(id) * e[i], 0);
      let total = 0;
      ids.forEach((id, i) => {
        const v = live.get(id) * (1 + sigma * (e[i] - mean));
        live.set(id, v);
        total += v;
      });
      for (const id of ids) live.set(id, live.get(id) / total); // float hygiene only: the step keeps the sum
      if (t === nomDay[p]) nominee[p] = [...live.entries()].sort((a, b) => b[1] - a[1] || byId(a[0], b[0]))[0][0];
      writeDay({ prices, candidates, party: p, live, t, pinned: nominee[p] ?? null });
    }
  }
  for (const p of parties) nominations[p].nominee = nominee[p] ?? null;
  return { days, index, candidates, prices, nominations };
}

function writeDay({ prices, candidates, party, live, t, pinned }) {
  if (pinned) {
    const rest = [...live.entries()].filter(([id]) => id !== pinned);
    const restTotal = rest.reduce((a, [, v]) => a + v, 0) || 1;
    prices.get(pinned)[t] = clampPrice(NOMINATED_PRICE);
    for (const [id, v] of rest) prices.get(id)[t] = clampPrice((v / restTotal) * (1 - NOMINATED_PRICE));
  } else {
    for (const [id, v] of live) prices.get(id)[t] = clampPrice(v);
  }
  for (const c of candidates) if (c.party === party && c.exit !== null && c.exit <= t) prices.get(c.id)[t] = PRICE_MIN;
}

function clampPrice(v) {
  return Math.min(PRICE_MAX, Math.max(PRICE_MIN, Math.round(v * TICK) / TICK));
}

/** A candidate's display price on a civil date, or null before it is listed. */
export function priceOn(world, id, date) {
  const t = world.index.get(date);
  return t === undefined ? null : world.prices.get(id)?.[t] ?? null;
}

/**
 * The inputs scripts/10_price_lock.mjs would hand lib/market.js buildLockRecord,
 * built from the world instead of from Polymarket. Only the days the recipe
 * reads are sent (the window plus a carried-forward seed); the listing age
 * comes from firstPoints, as the script supplies it.
 * @param {object} world   makeWorld()
 * @param {object} lock    {lock_date, locks_at}
 * @returns {{markets, ids: Map, histories, quotes, firstPoints}}
 */
export function marketInputs(world, lock, cfg) {
  const t = world.index.get(lock.lock_date);
  const half = cfg.scoring.calibration.simulation.quote_half_spread;
  const span = cfg.scoring.market.window_days + LEAD_DAYS;
  const markets = [];
  const ids = new Map();
  const histories = {};
  const quotes = {};
  const firstPoints = {};
  for (const c of world.candidates) {
    if (c.enter > t) continue;
    const series = world.prices.get(c.id);
    const pNow = series[t];
    markets.push({
      market_id: c.market_id,
      party: c.party,
      title: c.label,
      active: true,
      acceptingOrders: true,
      bestBid: Math.max(0, pNow - half),
      volume: VOLUME,
      startDate: world.days[c.enter],
      token_id: c.token_id,
      event_slug: `zz-${c.party.toLowerCase()}-nomination`,
    });
    ids.set(c.market_id, c.id);
    const pts = [];
    for (let i = Math.max(c.enter, t - span); i <= t; i++) {
      if (series[i] === null) continue;
      pts.push({ t: i, date: world.days[i], p: series[i] });
    }
    histories[c.token_id] = pts;
    firstPoints[c.token_id] = world.days[c.enter];
    quotes[c.token_id] = {
      mid: pNow,
      best_bid: Number(Math.max(0, pNow - half).toFixed(4)),
      best_ask: Number(Math.min(1, pNow + half).toFixed(4)),
      fetched_at: lock.locks_at,
    };
  }
  return { markets, ids, histories, quotes, firstPoints };
}

/**
 * What every manager can see at lock k's claim deadline (Friday 21:00 of the
 * lock day): each listed candidate's price that day (`spot`) and the 7-day
 * trimmed mean the lock is about to compute (`ref`, from public price
 * history), and the expected next move `lag` = spot - ref (in a martingale the
 * next lock's window averages about today's price). Bots never see the future.
 * @returns {Map<string, {party, spot, ref, lag, age}>}
 */
export function marketView(world, lock, cfg) {
  const t = world.index.get(lock.lock_date);
  const { window_days: w, trim } = cfg.scoring.market;
  const out = new Map();
  for (const c of world.candidates) {
    if (c.enter > t) continue;
    const s = world.prices.get(c.id);
    const win = [];
    for (let i = Math.max(c.enter, t - w + 1); i <= t; i++) win.push(s[i]);
    const sorted = [...win].sort((a, b) => a - b);
    const kept = sorted.length > 2 * trim ? sorted.slice(trim, sorted.length - trim) : sorted;
    const ref = kept.reduce((a, b) => a + b, 0) / kept.length;
    out.set(c.id, { party: c.party, spot: s[t], ref, lag: s[t] - ref, age: t - c.enter, out: c.exit !== null && c.exit <= t });
  }
  return out;
}

/* --------------------------------------------------------------------------
   Bot managers after the draft (the draft itself: scripts/lib/simulate_auction.js)
   -------------------------------------------------------------------------- */

/*
   The waiver habits of the 2026-12-07 strategy study's five strategies
   (config/scoring.yml calibration.simulation.bots), ported from its
   league.mjs waivers(). Every bid is at least the add's MINIMUM BID at the
   lock that processes it (lib/auction_draft.js minBid on the trimmed mean the
   lock is about to compute, which every manager can work out from public
   price history: marketView `ref`), and at most the team's FAAB.

   STRATEGY  CLAIMS (at most three a week)
   stars     a free agent among a party's top two by price at 0.10 or more:
             its minimum plus half the FAAB above it; then a cheap filler for
             each holding that has quit (bottom tick)
   depth     RISERS: a free agent at 0.005 or more, at least 1.2 x its lock
             price two locks ago and still rising (above the lagging
             reference, or up over two locks): minimum plus 0.02-0.35 of FAAB
             by how fast it rises
   balanced  a filler for each holding that has quit; one lag claim (spot at
             0.02 or more and 0.02 above the reference), minimum plus 0.15 of
             FAAB; proposes one-for-one lag trades (TRADERS, botOffer)
   hedger    a free agent among its hedge party's top two at 0.05 or more:
             minimum plus 0.4 of the FAAB above it; fillers as balanced
   idle      never claims, never trades, never accepts

   A claim names a drop only when the roster is full: the lowest-priced
   holding (spot) that is not one of the add's party's top two, that the add
   outprices, and whose departure keeps roster.min_per_party of its party.
*/

const DEAD = 0.002; // literal: below this spot a holding counts as quit (the study's live floor)
const MAX_BOT_CLAIMS = 3; // literal: bots keep lists short
const WAIVER = Object.freeze({ // literal: bot temperament (the study's waiver habits)
  stars: { fav: 0.10, share: 0.5, filler: 0.1 },
  hedger: { fav: 0.05, share: 0.4, filler: 0.3, fillerBid: 0.05 },
  balanced: { filler: 0.3, fillerBid: 0.05, fillers: 2, lagMin: 0.02, lagBid: 0.15 },
  depth: { min: 0.005, rise: 1.2, lag: 0.001, mom: 0.002, momWeight: 0.5, scale: 4, bidMin: 0.02, bidMax: 0.35 },
});
const TOPS = 2; // literal: a party's top two by price
/** Strategies that propose trades. */
export const TRADERS = Object.freeze(["balanced"]);
/** The most price (spot) a trading bot gives away in a one-for-one trade. */
export const TRADE_PRICE_GAP = 0.002; // literal: two ticks (see botOffer)

/** Which strategy team number i (0-based) plays, taking the configured bots in turn. */
export function styleFor(cfg, i) {
  const bots = cfg.scoring.calibration.simulation.bots;
  return bots[i % bots.length];
}

/**
 * One bot's claim list for lock k: {week, team, claims}, or null for none.
 * @param {object} args {
 *   style, team, k,
 *   view:        marketView() at lock k's claim deadline
 *   past:        marketView() at lock k-2 (momentum), or null
 *   roster:      the team's candidate ids
 *   faab:        its balance
 *   owned:       Set of every rostered id
 *   eligible:    Set of the ids eligible at the last lock (the free agents it may claim)
 *   openParties: Set of the parties not settled at the last lock
 *   hedgeParty:  the hedger's party from the draft (null: the last configured party)
 *   cfg }
 */
export function botClaims({ style, team, k, view, past = null, roster, faab, owned, eligible, openParties, hedgeParty = null, cfg }) {
  if (style === "idle") return null;
  if (!WAIVER[style]) throw new RangeError(`unknown strategy ${style}`);
  const rules = { max: cfg.league.roster.max, min_per_party: cfg.league.roster.min_per_party };
  const bid = bidRules(cfg.scoring);
  for (const id of roster) if (typeof id !== "string") throw new TypeError(`team ${team}: roster entries are candidate ids, got ${JSON.stringify(id)}`);
  const v = (id) => view.get(id) ?? { party: partyOf(id), spot: 0, ref: 0, lag: 0, out: true };
  const live = (id) => (v(id).out ? 0 : v(id).spot);
  const wm = (id) => minBid(v(id).ref, bid) ?? Infinity;
  const lag = (id) => v(id).lag;
  const mom = (id) => { const p = past?.get(id); return p ? v(id).ref - p.ref : 0; };
  const fa = [...view.keys()]
    .filter((id) => !owned.has(id) && eligible.has(id) && openParties.has(v(id).party) && live(id) >= DEAD)
    .sort((a, b) => live(b) - live(a) || byId(a, b));
  const isFa = new Set(fa);
  const topBy = (party, n) => [...view.keys()].filter((id) => v(id).party === party)
    .sort((a, b) => live(b) - live(a) || byId(a, b)).slice(0, n);

  const claims = [];
  const usedDrop = new Set();
  const usedAdd = new Set();
  let free = rules.max - roster.length;
  const pickDrop = (add, protect = new Set()) => {
    if (free > 0) { free--; return null; }
    const cands = roster.filter((g) => !usedDrop.has(g) && !protect.has(g)).sort((a, b) => live(a) - live(b) || byId(a, b));
    for (const g of cands) {
      if (live(g) >= live(add)) return undefined;
      const left = roster.filter((x) => v(x).party === v(g).party && !usedDrop.has(x)).length;
      if (v(g).party !== v(add).party && left <= rules.min_per_party) continue;
      usedDrop.add(g);
      return g;
    }
    return undefined;
  };
  const claim = (add, want, protect) => {
    if (add === undefined || usedAdd.has(add) || claims.length >= Math.min(cfg.scoring.waivers.max_claims, MAX_BOT_CLAIMS)) return false;
    const m = wm(add);
    if (m > faab) return false;
    const amount = Math.max(m, Math.min(faab, want));
    const drop = pickDrop(add, protect);
    if (drop === undefined) return false;
    usedAdd.add(add);
    claims.push({ add, drop, bid: amount, priority: claims.length + 1 });
    return true;
  };
  const dead = roster.filter((g) => !(live(g) >= DEAD));
  const fillers = (count, cap, extra) => {
    for (let i = 0; i < dead.length && claims.length < count; i++) {
      const g = fa.find((x) => !usedAdd.has(x) && wm(x) <= cap);
      if (g !== undefined) claim(g, wm(g) + extra);
    }
  };
  const favourites = (party, floor, share) => {
    if (!openParties.has(party)) return;
    const tops = topBy(party, TOPS);
    const protect = new Set(roster.filter((x) => tops.includes(x)));
    for (const g of tops) {
      if (!isFa.has(g) || live(g) < floor) continue;
      const m = wm(g);
      claim(g, m + Math.ceil(share * Math.max(0, faab - m)), protect);
    }
  };
  const W = WAIVER[style];
  if (style === "stars") {
    for (const party of cfg.league.parties) favourites(party, W.fav, W.share);
    fillers(MAX_BOT_CLAIMS, Math.max(bid.floor, Math.floor(W.filler * faab)), 0);
  } else if (style === "depth") {
    const risers = fa.filter((g) => {
      const r2 = past?.get(g)?.ref ?? v(g).ref;
      return live(g) >= W.min && live(g) >= W.rise * r2 && (lag(g) >= W.lag || mom(g) >= W.mom);
    }).map((g) => [g, lag(g) + W.momWeight * mom(g)]).sort((a, b) => b[1] - a[1] || byId(a[0], b[0]));
    for (const [g, sc] of risers) {
      if (claims.length >= MAX_BOT_CLAIMS) break;
      claim(g, wm(g) + Math.ceil(faab * Math.min(W.bidMax, Math.max(W.bidMin, W.scale * sc))));
    }
  } else if (style === "balanced") {
    fillers(W.fillers, W.filler * faab, Math.ceil(W.fillerBid * faab));
    const r = fa.filter((g) => live(g) >= W.lagMin && lag(g) >= W.lagMin).sort((a, b) => lag(b) - lag(a) || byId(a, b))[0];
    if (r !== undefined) claim(r, wm(r) + Math.ceil(W.lagBid * faab));
  } else if (style === "hedger") {
    favourites(hedgeParty ?? cfg.league.parties[cfg.league.parties.length - 1], W.fav, W.share);
    fillers(MAX_BOT_CLAIMS, W.filler * faab, Math.ceil(W.fillerBid * faab));
  }
  return claims.length ? { week: k, team, claims } : null;
}

/** 8 lowercase hex from the seeded generator: a trade id's suffix. */
export function hexFrom(rng, n = 8) {
  let out = "";
  for (let i = 0; i < n; i++) out += Math.floor(rng() * 16).toString(16);
  return out;
}

/**
 * A trading bot's offer for lock k, or null: it gives its holding with the
 * worst lag and asks for another (non-idle) team's holding with the best,
 * choosing one the other side should accept (it receives at least the price it
 * gives) that leaves both rosters legal (lib/trades.js tradeRosterProblem).
 * It gives away at most TRADE_PRICE_GAP of price: a trader that kept handing
 * over price for lag bled its share of the nomination chances (in a first
 * calibration run it won 0.02 of seasons on 0.20 of the seats; the strategy
 * study it stands in for simulated no trades at all).
 * @param {object} args { team, k, view, rosters: {team: [ids]}, styles: {team: strategy}, rules, rng }
 */
export function botOffer({ team, k, view, rosters, styles, rules, rng }) {
  const others = Object.keys(rosters).filter((t) => t !== team && styles[t] !== "idle").sort(byId);
  if (!others.length) return null;
  const to = others[Math.floor(rng() * others.length)];
  const v = (id) => view.get(id) ?? { spot: 0, lag: 0, out: true };
  const mine = rosters[team].filter((id) => !v(id).out).sort((a, b) => v(a).lag - v(b).lag || byId(a, b));
  const theirs = rosters[to].filter((id) => !v(id).out).sort((a, b) => v(b).lag - v(a).lag || byId(a, b));
  for (const give of mine) {
    for (const get of theirs) {
      const gap = v(give).spot - v(get).spot;
      if (v(get).lag <= v(give).lag || gap < 0 || gap > TRADE_PRICE_GAP) continue;
      const terms = {
        id: null, week: k, from: team, to,
        from_gives: { candidates: [give], faab: 0 }, to_gives: { candidates: [get], faab: 0 },
      };
      if (tradeRosterProblem({ terms, rosters, rules }) !== null) continue;
      return { ...terms, id: `${team}-${hexFrom(rng)}` };
    }
  }
  return null;
}

/** Does the receiving bot accept? Idle never does; the rest when the price sum favours them. */
export function botAccepts({ style, terms, view }) {
  if (style === "idle") return false;
  const p = (ids) => ids.reduce((a, id) => a + (view.get(id)?.spot ?? 0), 0);
  return p(terms.from_gives.candidates) + terms.from_gives.faab / 100 >= p(terms.to_gives.candidates) + terms.to_gives.faab / 100; // literal: $1 counts as a cent of price
}

/* --------------------------------------------------------------------------
   Season statistics
   -------------------------------------------------------------------------- */

/** Population standard deviation (0 for fewer than two values). */
export function sd(values) {
  const v = values.filter((x) => typeof x === "number" && Number.isFinite(x));
  if (v.length < 2) return 0;
  const m = v.reduce((a, b) => a + b, 0) / v.length;
  return Math.sqrt(v.reduce((a, x) => a + (x - m) ** 2, 0) / v.length);
}
