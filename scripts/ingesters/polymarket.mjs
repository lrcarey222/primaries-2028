#!/usr/bin/env node
/* ============================================================================
   INGESTER — Polymarket, the scoring source (docs/design.md section 3).
   ----------------------------------------------------------------------------
   Three ingesters, all behind scripts/lib/ingest.js defineIngester(), so the ToS
   gate, SKIP_LIVE_DATA and the "a failed live fetch is a gap, never a fixture"
   rule apply exactly as they do everywhere else:

     gamma    GET gamma-api.polymarket.com/events?slug=<party event>
              -> every market slot in the party's negRisk nomination event
     history  GET clob.polymarket.com/prices-history?market=<token>&startTs=&endTs=&fidelity=
              -> daily {t, p} points, paged in <= history_max_range_days chunks
     quotes   GET clob.polymarket.com/midpoint?token_id=  and  /book?token_id=
              -> the live mid and the best bid/ask (for the spread test)

   LIVE SHAPES, checked against the real endpoints on 2026-11-29 (read-only,
   generic client, one request each):

     /events?slug=     a JSON ARRAY holding one event. event.markets is an array of
                       ~128 market objects with ~90 keys each. `outcomes`,
                       `outcomePrices` and `clobTokenIds` are JSON-ENCODED STRINGS,
                       not arrays. `volume` is a string, `volumeNum` a number.
                       `bestBid` is OMITTED (not null) when the book has no bids.
                       Placeholder slots ("Person AC", ..) are active:false,
                       acceptingOrders:true, bestBid 0, bestAsk 1, volumeNum 0. The
                       phantom duplicate repeats a real groupItemTitle with
                       active:false, no volumeNum and no bestBid. Every market's
                       startDate was the event's creation day, placeholders
                       included.
     /prices-history   {"history":[{"t":<unix seconds>,"p":<number>}, ...]}. Daily
                       points land a few seconds after 00:00 UTC (the previous
                       evening in New York). Days are MISSING when nothing traded,
                       and the response can include a point after endTs, so the
                       caller filters by time. Observed p values were exact
                       half-ticks between the best bid and ask (0.0005, 0.0015),
                       which supports, but does not prove, "p is the midpoint".
     /midpoint         {"mid":"0.0155"}  (a string)
     /book             {market, asset_id, timestamp, hash, bids, asks,
                       min_order_size, tick_size, neg_risk, last_trade_price};
                       bids/asks are [{price, size}] with STRING values, bids
                       ascending and asks descending (best last).

   Fixtures in tests/fixtures/markets/ keep these shapes with fictional ZZ names.
   ============================================================================ */
import { defineIngester } from "../lib/ingest.js";

export const GAMMA_API = "https://gamma-api.polymarket.com";
export const CLOB_API = "https://clob.polymarket.com";
const MS_PER_SECOND = 1000; // literal-ok: milliseconds in a second
const SECONDS_PER_DAY = 86400; // literal-ok: seconds in a day

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function settings(ctx) {
  const d = ctx.defaults ?? {};
  const s = ctx.source ?? {};
  return {
    userAgent: d.user_agent ?? "superdelegates/0.1 (private non-commercial fantasy league)",
    delayMs: (s.min_seconds_between_requests ?? d.min_seconds_between_requests ?? 0) * MS_PER_SECOND,
    timeoutMs: (s.timeout_seconds ?? d.timeout_seconds ?? 0) * MS_PER_SECOND,
    retries: s.retries ?? d.retries ?? 0,
  };
}

/** GET a JSON URL with the generic UA, a timeout, and per-request retries. */
async function getJson(url, ctx) {
  const { userAgent, timeoutMs, retries, delayMs } = settings(ctx);
  let last;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, {
        headers: { "user-agent": userAgent, accept: "application/json" },
        signal: timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined,
      });
      if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).pathname}`);
      return await res.json();
    } catch (e) {
      last = e;
      if (attempt < retries && delayMs) await sleep(delayMs);
    }
  }
  throw last;
}

/* --------------------------------------------------------------------------
   Normalisers (pure; applied to live AND fixture data alike)
   -------------------------------------------------------------------------- */

/** `clobTokenIds` / `outcomes` arrive as JSON-encoded strings; accept arrays too. */
export function decodeList(v) {
  if (Array.isArray(v)) return v;
  if (typeof v !== "string" || v.trim() === "") return [];
  try {
    const parsed = JSON.parse(v);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/** The YES token: the clobTokenIds entry at the index of "Yes" in outcomes (index 0 in practice). */
export function yesToken(market) {
  const tokens = decodeList(market.clobTokenIds);
  const outcomes = decodeList(market.outcomes);
  const i = outcomes.findIndex((o) => String(o).toLowerCase() === "yes");
  return tokens[i >= 0 ? i : 0] ?? null;
}

const num = (v) => (typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v)) ? Number(v) : undefined);

/** One Gamma market -> the fields the price lock reads. Missing stays missing. */
export function normaliseMarket(m, { party, eventSlug }) {
  return {
    market_id: String(m.id),
    party,
    event_slug: eventSlug,
    title: String(m.groupItemTitle ?? m.question ?? "").trim(),
    active: m.active === true,
    closed: m.closed === true,
    acceptingOrders: m.acceptingOrders === true,
    bestBid: num(m.bestBid),
    bestAsk: num(m.bestAsk),
    volume: num(m.volumeNum) ?? num(m.volume),
    startDate: m.startDate ?? m.createdAt ?? null,
    token_id: yesToken(m),
  };
}

/** raw = { responses: { D: [event], R: [event] }, failures } */
export function normaliseGamma(raw) {
  const markets = [];
  const events = {};
  const failures = [...(raw?.failures ?? [])];
  for (const [party, body] of Object.entries(raw?.responses ?? {})) {
    const list = Array.isArray(body) ? body : body ? [body] : [];
    const event = list[0];
    if (!event) {
      failures.push({ subject: party, reason: "no event in response" });
      continue;
    }
    events[party] = { id: String(event.id), slug: event.slug, title: event.title ?? null, neg_risk: event.negRisk === true, markets: (event.markets ?? []).length };
    for (const m of event.markets ?? []) markets.push(normaliseMarket(m, { party, eventSlug: event.slug }));
  }
  return { markets, events, failures };
}

/** raw = { results: { token: {history: [{t, p}]} | [{history}] }, failures } -> { histories: {token: [{t, p}]} } */
export function normaliseHistory(raw) {
  const histories = {};
  for (const [token, body] of Object.entries(raw?.results ?? {})) {
    const pages = Array.isArray(body) ? body : [body];
    const byT = new Map();
    for (const page of pages) for (const pt of page?.history ?? []) {
      if (typeof pt?.t === "number" && typeof pt?.p === "number") byT.set(pt.t, pt.p);
    }
    histories[token] = [...byT.entries()].sort(([a], [b]) => a - b).map(([t, p]) => ({ t, p }));
  }
  return { histories, failures: raw?.failures ?? [] };
}

/** Best bid / ask from a raw book, without trusting its sort order. */
export function bookBestPrices(book) {
  const vals = (side) => (side ?? []).map((o) => Number(o?.price)).filter((p) => Number.isFinite(p));
  const bids = vals(book?.bids);
  const asks = vals(book?.asks);
  return { best_bid: bids.length ? Math.max(...bids) : null, best_ask: asks.length ? Math.min(...asks) : null };
}

/** raw = { results: { token: {midpoint: {mid}, book, fetched_at} }, failures } */
export function normaliseQuotes(raw) {
  const quotes = {};
  for (const [token, r] of Object.entries(raw?.results ?? {})) {
    const mid = num(r?.midpoint?.mid);
    const top = bookBestPrices(r?.book);
    quotes[token] = { mid: mid ?? null, best_bid: top.best_bid, best_ask: top.best_ask, fetched_at: r?.fetched_at ?? null };
  }
  return { quotes, failures: raw?.failures ?? [] };
}

/* --------------------------------------------------------------------------
   Request planning
   -------------------------------------------------------------------------- */

/** Split [startTs, endTs] into ranges of at most maxDays days. */
export function pageRanges(startTs, endTs, maxDays) {
  const step = maxDays * SECONDS_PER_DAY;
  const out = [];
  for (let s = startTs; s < endTs; s += step) out.push({ startTs: s, endTs: Math.min(s + step, endTs) });
  return out;
}

/* --------------------------------------------------------------------------
   The ingesters
   -------------------------------------------------------------------------- */

export const gamma = defineIngester({
  id: "polymarket_gamma_events",
  sourceId: "polymarket_gamma",
  kind: "probability",
  fixture: "markets/polymarket_gamma_events.yml",
  // ctx.events = { D: slug, R: slug }
  fetchLive: async (ctx) => {
    const responses = {};
    const failures = [];
    const { delayMs } = settings(ctx);
    for (const [party, slug] of Object.entries(ctx.events ?? {})) {
      const url = new URL("/events", GAMMA_API);
      url.searchParams.set("slug", slug);
      try {
        responses[party] = await getJson(url, ctx);
      } catch (e) {
        failures.push({ subject: party, reason: e.message });
      }
      if (delayMs) await sleep(delayMs);
    }
    if (Object.keys(responses).length === 0) throw new Error(`no Gamma event could be fetched: ${failures.map((f) => f.reason).join("; ")}`);
    return { responses, failures };
  },
  normalise: normaliseGamma,
});

export const history = defineIngester({
  id: "polymarket_prices_history",
  sourceId: "polymarket_clob",
  kind: "probability",
  fixture: "markets/polymarket_prices_history.yml",
  // ctx.tokens = [token], ctx.startTs, ctx.endTs, ctx.fidelity, ctx.maxRangeDays
  fetchLive: async (ctx) => {
    const results = {};
    const failures = [];
    const { delayMs } = settings(ctx);
    for (const token of ctx.tokens ?? []) {
      const pages = [];
      try {
        for (const r of pageRanges(ctx.startTs, ctx.endTs, ctx.maxRangeDays)) {
          const url = new URL("/prices-history", CLOB_API);
          url.searchParams.set("market", token);
          url.searchParams.set("startTs", String(r.startTs));
          url.searchParams.set("endTs", String(r.endTs));
          url.searchParams.set("fidelity", String(ctx.fidelity));
          pages.push(await getJson(url, ctx));
          if (delayMs) await sleep(delayMs);
        }
        results[token] = pages;
      } catch (e) {
        failures.push({ subject: token, reason: e.message });
      }
    }
    return { results, failures };
  },
  normalise: normaliseHistory,
});

export const quotes = defineIngester({
  id: "polymarket_quotes",
  sourceId: "polymarket_clob",
  kind: "probability",
  fixture: "markets/polymarket_quotes.yml",
  // ctx.tokens = [token], ctx.clock = () => civil datetime string
  fetchLive: async (ctx) => {
    const results = {};
    const failures = [];
    const { delayMs } = settings(ctx);
    for (const token of ctx.tokens ?? []) {
      try {
        const mUrl = new URL("/midpoint", CLOB_API);
        mUrl.searchParams.set("token_id", token);
        const midpoint = await getJson(mUrl, ctx);
        if (delayMs) await sleep(delayMs);
        const bUrl = new URL("/book", CLOB_API);
        bUrl.searchParams.set("token_id", token);
        const book = await getJson(bUrl, ctx);
        if (delayMs) await sleep(delayMs);
        results[token] = { midpoint, book, fetched_at: ctx.clock ? ctx.clock() : null };
      } catch (e) {
        failures.push({ subject: token, reason: e.message });
      }
    }
    return { results, failures };
  },
  normalise: normaliseQuotes,
});

export default { gamma, history, quotes };
