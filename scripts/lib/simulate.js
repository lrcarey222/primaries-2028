/* ============================================================================
   SIMULATE — a synthetic market world and bot delegates.
   ----------------------------------------------------------------------------
   Shared by scripts/05_calibrate.mjs (thousands of in-memory seasons) and
   scripts/90_rehearse_season.mjs (one season written to a temporary league/).
   Everything here is FICTIONAL: candidates are ZZ-prefixed ids with made-up
   names (GUARDRAIL 1), prices are a seeded random walk. Nothing here is a
   forecast and nothing here touches the real league/.

   Deterministic: every random draw comes from lib/draft.js makeRng, seeded from
   a string. Same seed, same world, same bids, same season.

   THE WORLD. Each party starts with `field_size` listed candidates. Each has a
   latent strength x that random-walks daily (daily_sigma_logit). A party's
   prices are a softmax of c(t) * x, where c grows linearly from 1 at the first
   lock to `concentration_end` at the last, so fields narrow and a nominee
   emerges. Candidates outside a party's top two quit with `dropout_per_ballot`
   per ballot window (their market drifts to the bottom tick, as design section
   6 says real withdrawals do); new candidates are listed with
   `late_entrants_per_ballot` per window and must age past min_listing_age_days.

   The world is fed to the REAL lib/market.js buildLockRecord through the same
   input shapes scripts/10_price_lock.mjs builds from Polymarket, so the lock
   recipe, listing age, spread test, party close and lot rationing all run for
   real.

   This module lives in scripts/ (not lib/) because it is a test harness, not
   league logic; its tuning knobs are still in config/scoring.yml
   calibration.simulation.
   ============================================================================ */
import { makeRng, seedFrom } from "../../lib/draft.js";
import { parseCivil, addDays, formatCivil } from "../../lib/calendar.js";
import { toMicro, fromMicro } from "../../lib/pledge.js";

export const BOT_STYLES = Object.freeze(["steady", "overbidder", "hoarder", "chalk", "longshot", "idle"]);

/* Fictional surnames for the ZZ candidates: ZZ + a phonetic-alphabet word. */
const WORDS = [
  "ALPHA", "BRAVO", "CHARLIE", "DELTA", "ECHO", "FOXTROT", "GOLF", "HOTEL", "INDIA", "JULIET", "KILO", "LIMA",
  "MIKE", "NOVEMBER", "OSCAR", "PAPA", "QUEBEC", "ROMEO", "SIERRA", "TANGO", "UNIFORM", "VICTOR", "WHISKEY",
  "XRAY", "YANKEE", "ZULU",
];
const FIRST = { D: "Dana", R: "Riley" };
const title = (w) => w[0] + w.slice(1).toLowerCase();

const PRICE_MIN = 0.001; // the venue's bottom tick
const PRICE_MAX = 0.999;
const VOLUME = 1_000_000; // a liquid market; clears pool.min_volume
const LEAD_DAYS = 7; // listed this many days before the history the first lock needs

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
const dayIndex = (days, date) => days.indexOf(date);

/* --------------------------------------------------------------------------
   The world
   -------------------------------------------------------------------------- */

/**
 * Build a world: candidates and a daily price series per candidate.
 *
 * @param {object} args
 *   cfg        {league, scoring}
 *   calendar   lib/calendar.js buildBallots() output
 *   seed       string
 *   scripted   optional {presumptive: {D: 7}}: from the window of that ballot's
 *              lock on, the party's leader trades at `pin` (default 0.95), so a
 *              rehearsal is guaranteed to close that party early
 * @returns {{days: string[], candidates: object[], prices: Map<string, number[]>}}
 */
export function makeWorld({ cfg, calendar, seed, scripted = {} }) {
  const sim = cfg.scoring.calibration.simulation;
  const sigma = cfg.scoring.calibration.daily_sigma_logit;
  const rng = rngFor(`${seed}:world`);
  const parties = cfg.league.parties;
  const history = cfg.scoring.pool.min_listing_age_days + cfg.scoring.market.window_days + LEAD_DAYS;
  const first = addDays(parseCivil(calendar[0].lock_date), -history);
  const last = parseCivil(calendar[calendar.length - 1].lock_date);
  const days = [];
  for (let c = first; formatCivil(c) <= formatCivil(last); c = addDays(c, 1)) days.push(day(c));
  const lockIdx = calendar.map((b) => dayIndex(days, b.lock_date));

  /* Candidates. */
  const candidates = [];
  const used = new Set();
  const mint = (party, enterIdx, x0) => {
    const free = WORDS.filter((w) => !used.has(`${party}${w}`));
    const w = free.length ? free[Math.floor(rng() * free.length)] : `${WORDS[candidates.length % WORDS.length]}${candidates.length}`;
    used.add(`${party}${w}`);
    const slug = `ZZ${w}`;
    const c = {
      id: `${party}-${slug}`,
      party,
      label: `${FIRST[party]} ${title(slug)}`,
      market_id: `zz-${party.toLowerCase()}-${w.toLowerCase()}`,
      token_id: `zz-token-${party.toLowerCase()}-${w.toLowerCase()}`,
      enter: enterIdx,
      exit: null,
      x: x0,
    };
    candidates.push(c);
    return c;
  };
  for (const p of parties) {
    for (let i = 0; i < sim.field_size; i++) mint(p, 0, rng.normal() * sim.initial_spread_logit);
  }
  // Late entrants: one chance per party per ballot window after the first.
  const entrants = [];
  for (let b = 1; b < calendar.length; b++) {
    for (const p of parties) {
      if (rng() < sim.late_entrants_per_ballot) {
        const lo = lockIdx[b - 1] + 1;
        const hi = lockIdx[b];
        entrants.push({ party: p, at: lo + Math.floor(rng() * Math.max(1, hi - lo)) });
      }
    }
  }

  /* Daily walk. */
  const prices = new Map(candidates.map((c) => [c.id, new Array(days.length).fill(null)]));
  const x = new Map(candidates.map((c) => [c.id, c.x]));
  const span = lockIdx[lockIdx.length - 1] - lockIdx[0] || 1;
  const pinFrom = {};
  for (const [p, b] of Object.entries(scripted.presumptive ?? {})) {
    pinFrom[p] = lockIdx[b - 1] - cfg.scoring.market.window_days - 1;
  }
  const pin = scripted.pin ?? 0.95;
  const pinned = {};

  for (let t = 0; t < days.length; t++) {
    for (const e of entrants.filter((e) => e.at === t)) {
      const live = candidates.filter((c) => c.party === e.party && c.exit === null && c.enter <= t);
      const low = Math.min(...live.map((c) => x.get(c.id)));
      const c = mint(e.party, t, low + rng.normal() * sim.initial_spread_logit / 2);
      x.set(c.id, c.x);
      prices.set(c.id, new Array(days.length).fill(null));
    }
    // Dropouts happen at each lock after the first, outside the top two.
    const lockNo = lockIdx.indexOf(t);
    if (lockNo > 0) {
      for (const p of parties) {
        const live = candidates.filter((c) => c.party === p && c.exit === null && c.enter <= t)
          .sort((a, b) => x.get(b.id) - x.get(a.id));
        for (const c of live.slice(2)) if (pinned[p] !== c.id && rng() < sim.dropout_per_ballot) c.exit = t;
      }
    }
    const frac = Math.min(1, Math.max(0, (t - lockIdx[0]) / span));
    const conc = 1 + (sim.concentration_end - 1) * frac * frac; // slow through the invisible primary, fast once voting starts
    for (const p of parties) {
      const live = candidates.filter((c) => c.party === p && c.enter <= t);
      for (const c of live) if (c.exit === null) x.set(c.id, x.get(c.id) + sigma * rng.normal());
      const active = live.filter((c) => c.exit === null);
      const z = active.map((c) => Math.exp(conc * x.get(c.id)));
      const total = z.reduce((a, b) => a + b, 0) || 1;
      let ps = active.map((c, i) => [c.id, z[i] / total]);
      if (pinFrom[p] !== undefined && t >= pinFrom[p]) {
        if (!pinned[p]) pinned[p] = [...ps].sort((a, b) => b[1] - a[1])[0][0];
        const rest = ps.filter(([id]) => id !== pinned[p]);
        const restTotal = rest.reduce((a, [, v]) => a + v, 0) || 1;
        ps = [[pinned[p], pin], ...rest.map(([id, v]) => [id, (v / restTotal) * (1 - pin)])];
      }
      for (const [id, v] of ps) prices.get(id)[t] = clampPrice(v);
      for (const c of live.filter((c) => c.exit !== null)) prices.get(c.id)[t] = PRICE_MIN;
    }
  }
  return { days, candidates, prices, lockIdx, pinned };
}

function clampPrice(v) {
  const r = Math.round(v * 1000) / 1000;
  return Math.min(PRICE_MAX, Math.max(PRICE_MIN, r));
}

/** A candidate's display price on a civil date, or null before it is listed. */
export function priceOn(world, id, date) {
  const t = dayIndex(world.days, date);
  return t < 0 ? null : world.prices.get(id)?.[t] ?? null;
}

/**
 * The inputs scripts/10_price_lock.mjs would hand lib/market.js buildLockRecord,
 * built from the world instead of from Polymarket.
 * @returns {{markets, ids: Map, histories, quotes}}
 */
export function marketInputs(world, ballot, cfg) {
  const t = dayIndex(world.days, ballot.lock_date);
  const half = cfg.scoring.calibration.simulation.quote_half_spread;
  const markets = [];
  const ids = new Map();
  const histories = {};
  const quotes = {};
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
    for (let i = c.enter; i <= t; i++) {
      if (series[i] === null) continue;
      pts.push({ t: Date.UTC(...ymd(world.days[i])), date: world.days[i], p: series[i] });
    }
    histories[c.token_id] = pts;
    quotes[c.token_id] = {
      mid: pNow,
      best_bid: Number(Math.max(0, pNow - half).toFixed(4)),
      best_ask: Number(Math.min(1, pNow + half).toFixed(4)),
      fetched_at: ballot.locks_at,
    };
  }
  return { markets, ids, histories, quotes };
}

function ymd(date) {
  const c = parseCivil(date);
  return [c.y, c.m - 1, c.d];
}

/* --------------------------------------------------------------------------
   Bot delegates
   -------------------------------------------------------------------------- */

const STYLE = {
  // [markup low, markup high]; how the bot ranks the pool
  steady: { markup: [0, 0.15], rank: "value" },
  overbidder: { markup: [0.25, 0.7], rank: "favourite" },
  hoarder: { markup: [0, 0], rank: "cheap" },
  chalk: { markup: [0.05, 0.3], rank: "favourite" },
  longshot: { markup: [0, 0.4], rank: "longshot" },
  idle: { markup: [0, 0], rank: "none" },
};

/** Ceil an amount to the bid tick, in integer micro-Favors (no float drift). */
export function ceilToTick(amount, tick) {
  const t = toMicro(tick);
  return fromMicro(Math.ceil(toMicro(amount) / t) * t);
}
export function floorToTick(amount, tick) {
  const t = toMicro(tick);
  return fromMicro(Math.floor(toMicro(amount) / t) * t);
}

/**
 * One bot's Pledge Card for a ballot.
 * @param {object} args
 *   style     one of BOT_STYLES
 *   manager   delegate id
 *   ballot    ballot number
 *   pool      lib/pledge.js normalisePool() output
 *   wealth    the delegate's opening wealth
 *   cfg       {league, scoring}
 *   rng       rngFor(...)
 * @returns {{ballot, manager, bids: {candidate, max}[]}}
 */
export function botCard({ style, manager, ballot, pool, wealth, cfg, rng }) {
  const s = STYLE[style] ?? STYLE.steady;
  const card = { ballot, manager, bids: [] };
  if (s.rank === "none" || typeof wealth !== "number") return card;
  const tick = cfg.scoring.auction.bid_tick;
  const maxBids = cfg.league.cards.max_bids;
  const { min: hMin, max: hMax, party_min: partyMin } = cfg.league.holdings;
  const cands = pool.candidates.filter((c) => c.reserve <= wealth);
  const score = (c) => {
    switch (s.rank) {
      case "favourite": return c.p_lock + rng() * 0.05;
      case "cheap": return -c.reserve + rng();
      case "longshot": return (c.p_lock < 0.15 ? 1 : 0) + rng() * 0.5;
      default: return rng(); // "value": no edge in a fair market; pick at random
    }
  };
  const ranked = cands.map((c) => ({ c, k: score(c) })).sort((a, b) => b.k - a.k).map((x) => x.c);
  const chosen = [];
  // party_min first: the bot's best-ranked entries from each open party.
  for (const p of pool.openParties) {
    const need = pool.openParties.length > 1 ? partyMin : hMin;
    for (const c of ranked.filter((x) => x.party === p).slice(0, need + 1)) if (!chosen.includes(c)) chosen.push(c);
  }
  const target = style === "hoarder" ? hMin + 1 : Math.min(maxBids, hMax + 2 + Math.floor(rng() * 3));
  for (const c of ranked) {
    if (chosen.length >= target) break;
    if (!chosen.includes(c)) chosen.push(c);
  }
  const ordered = ranked.filter((c) => chosen.includes(c)).slice(0, maxBids);
  for (const c of ordered) {
    const markup = rng.uniform(s.markup[0], s.markup[1]);
    let max = ceilToTick(c.reserve * (1 + markup), tick);
    if (max < c.reserve) max = ceilToTick(c.reserve, tick);
    if (max > wealth) max = floorToTick(wealth, tick);
    if (max < c.reserve || max <= 0) continue;
    card.bids.push({ candidate: c.candidate, max });
  }
  return card;
}

/** Which style delegate number i (0-based) plays. */
export function styleFor(cfg, i) {
  const bots = cfg.scoring.calibration.simulation.bots;
  return bots[i % bots.length];
}

/** 32 lowercase hex chars from the seeded generator: a rehearsal's "Web Crypto" salt. */
export function saltFrom(rng) {
  let out = "";
  for (let i = 0; i < 32; i++) out += Math.floor(rng() * 16).toString(16);
  return out;
}

/* --------------------------------------------------------------------------
   Season statistics
   -------------------------------------------------------------------------- */

/** Gini coefficient of a list of non-negative numbers (0 = equal). */
export function gini(values) {
  const v = values.filter((x) => typeof x === "number" && Number.isFinite(x)).sort((a, b) => a - b);
  const n = v.length;
  if (n === 0) return null;
  const total = v.reduce((a, b) => a + b, 0);
  if (total === 0) return 0;
  let cum = 0;
  v.forEach((x, i) => { cum += (2 * (i + 1) - n - 1) * x; });
  return cum / (n * total);
}
