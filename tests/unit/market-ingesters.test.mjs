/* The Polymarket and PredictIt ingesters, offline, against fixtures that keep
   the live response shapes (checked 2026-11-29) with fictional ZZ data. */
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readYaml, paths, loadConfigs } from "../../scripts/lib/io.js";
import { GapLog } from "../../scripts/lib/ingest.js";
import { isNA } from "../../lib/na.js";
import * as pm from "../../scripts/ingesters/polymarket.mjs";
import * as pi from "../../scripts/ingesters/predictit.mjs";

const cfg = loadConfigs();
const fx = (name) => readYaml(paths.fixtures("markets", name));

const saved = {};
beforeEach(() => { saved.skip = process.env.SKIP_LIVE_DATA; saved.fetch = globalThis.fetch; });
afterEach(() => {
  if (saved.skip === undefined) delete process.env.SKIP_LIVE_DATA;
  else process.env.SKIP_LIVE_DATA = saved.skip;
  globalThis.fetch = saved.fetch;
});

/* ------------------------------------------------------------ fixture shapes */

test("the Gamma fixture keeps the live quirks: JSON-string token ids, omitted bestBid, placeholders, a phantom duplicate", () => {
  const raw = fx("polymarket_gamma_events.yml");
  const d = raw.responses.D[0];
  assert.ok(Array.isArray(raw.responses.D), "the live endpoint returns an ARRAY of events");
  assert.equal(typeof d.markets[0].clobTokenIds, "string");
  assert.equal(typeof d.markets[0].outcomes, "string");
  assert.equal(typeof d.markets[0].volume, "string");
  assert.equal(typeof d.markets[0].volumeNum, "number");
  const echo = d.markets.find((m) => m.groupItemTitle === "Zeb Zzecho");
  assert.equal("bestBid" in echo, false, "no bids: the key is OMITTED, as live");
  const placeholder = d.markets.find((m) => m.groupItemTitle.startsWith("Person "));
  assert.equal(placeholder.active, false);
  assert.equal(placeholder.bestBid, 0);
  const r = raw.responses.R[0].markets.filter((m) => m.groupItemTitle === "Zane Zzbravo");
  assert.equal(r.length, 2, "the phantom duplicate repeats a real title");
  assert.ok(r.some((m) => m.active === false && !("volumeNum" in m) && !("bestBid" in m)));
});

test("every fixture market title is fictional (Z names or placeholders)", () => {
  const raw = fx("polymarket_gamma_events.yml");
  for (const ev of [...raw.responses.D, ...raw.responses.R]) {
    for (const m of ev.markets) assert.match(m.groupItemTitle, /^(Z\S* |Person [A-Z]+$)/, m.groupItemTitle);
  }
});

/* ------------------------------------------------------------ normalisers */

test("decodeList / yesToken read JSON-encoded strings and pick the YES token", () => {
  assert.deepEqual(pm.decodeList('["a", "b"]'), ["a", "b"]);
  assert.deepEqual(pm.decodeList(["a"]), ["a"]);
  assert.deepEqual(pm.decodeList("not json"), []);
  assert.equal(pm.yesToken({ clobTokenIds: '["y", "n"]', outcomes: '["Yes", "No"]' }), "y");
  assert.equal(pm.yesToken({ clobTokenIds: '["n", "y"]', outcomes: '["No", "Yes"]' }), "y");
});

test("normaliseGamma flattens both events and keeps missing fields missing", () => {
  const { markets, events, failures } = pm.normaliseGamma(fx("polymarket_gamma_events.yml"));
  assert.deepEqual(failures, []);
  assert.equal(events.D.markets, 9);
  assert.equal(events.R.markets, 5);
  const alpha = markets.find((m) => m.title === "Zara Zzalpha");
  assert.equal(alpha.party, "D");
  assert.equal(alpha.token_id, "zz-token-zzalpha-yes");
  assert.equal(alpha.volume, 2500000.25);
  assert.equal(alpha.bestBid, 0.221);
  const echo = markets.find((m) => m.title === "Zeb Zzecho");
  assert.equal(echo.bestBid, undefined);
  const phantom = markets.find((m) => m.market_id === "900204");
  assert.equal(phantom.volume, undefined);
  assert.equal(phantom.active, false);
});

test("normaliseGamma records a party whose response held no event", () => {
  const out = pm.normaliseGamma({ responses: { D: [] }, failures: [] });
  assert.equal(out.failures[0].subject, "D");
});

test("normaliseHistory merges pages, de-duplicates by t and sorts", () => {
  const out = pm.normaliseHistory({ results: { tok: [{ history: [{ t: 3, p: 0.3 }, { t: 1, p: 0.1 }] }, { history: [{ t: 3, p: 0.3 }, { t: 2, p: 0.2 }] }] } });
  assert.deepEqual(out.histories.tok, [{ t: 1, p: 0.1 }, { t: 2, p: 0.2 }, { t: 3, p: 0.3 }]);
  const real = pm.normaliseHistory(fx("polymarket_prices_history.yml"));
  assert.ok(real.histories["zz-token-zzalpha-yes"].length > 20);
});

test("normaliseQuotes reads the string mid and the best prices from an unsorted book", () => {
  const { quotes } = pm.normaliseQuotes(fx("polymarket_quotes.yml"));
  const a = quotes["zz-token-zzalpha-yes"];
  assert.equal(a.mid, 0.222);
  assert.equal(a.best_bid, 0.221);
  assert.equal(a.best_ask, 0.223);
  assert.deepEqual(pm.bookBestPrices({ bids: [], asks: [] }), { best_bid: null, best_ask: null });
});

test("pageRanges splits a long range into <= history_max_range_days requests", () => {
  const day = 86400;
  const r = pm.pageRanges(0, 21 * day, cfg.scoring.market.history_max_range_days);
  assert.equal(r.length, Math.ceil(21 / cfg.scoring.market.history_max_range_days));
  assert.equal(r[0].startTs, 0);
  assert.equal(r[r.length - 1].endTs, 21 * day);
  assert.ok(r.every((x) => x.endTs - x.startTs <= cfg.scoring.market.history_max_range_days * day));
});

/* ------------------------------------------------------------ the gates */

test("fixture mode: Gamma, history and quotes load through defineIngester", async () => {
  process.env.SKIP_LIVE_DATA = "true";
  globalThis.fetch = async () => { throw new Error("no network in tests"); };
  const ctx = { gaps: new GapLog(), sources: cfg.sources.sources, defaults: cfg.sources.defaults };
  const g = await pm.gamma.run({ ...ctx, events: cfg.scoring.market.polymarket_events });
  assert.equal(g.provenance.mode, "fixture");
  assert.ok(g.data.markets.length > 0);
  const h = await pm.history.run(ctx);
  assert.ok(Object.keys(h.data.histories).length > 0);
  const q = await pm.quotes.run(ctx);
  assert.ok(Object.keys(q.data.quotes).length > 0);
});

test("live mode: PredictIt (needs_verification) is REFUSED before any request, and the gap says why", async () => {
  process.env.SKIP_LIVE_DATA = "false";
  let called = false;
  globalThis.fetch = async () => { called = true; throw new Error("must not be called"); };
  const gaps = new GapLog();
  const r = await pi.marketdata.run({ gaps, sources: cfg.sources.sources, defaults: cfg.sources.defaults });
  assert.ok(isNA(r.data));
  assert.equal(r.provenance.refused, true);
  assert.equal(called, false);
  assert.match(gaps.entries[0].reason, /source_not_verified/);
});

test("live mode: a failed Polymarket fetch is a gap, NEVER the fixture", async () => {
  process.env.SKIP_LIVE_DATA = "false";
  globalThis.fetch = async () => { throw new Error("offline"); };
  const sources = { ...cfg.sources.sources, polymarket_gamma: { ...cfg.sources.sources.polymarket_gamma, retries: 0 } };
  const gaps = new GapLog();
  const g = await pm.gamma.run({ gaps, sources, defaults: { ...cfg.sources.defaults, retries: 0, min_seconds_between_requests: 0 }, events: { D: "zz-slug" } });
  assert.ok(isNA(g.data));
  assert.equal(gaps.count, 1);
});

test("live mode: requests carry the generic User-Agent from sources.yml and hit only the documented endpoints", async () => {
  process.env.SKIP_LIVE_DATA = "false";
  const seen = [];
  globalThis.fetch = async (url, init) => {
    seen.push({ url: String(url), ua: init.headers["user-agent"] });
    const u = new URL(String(url));
    const body = u.pathname === "/events" ? [{ id: "1", slug: "zz", markets: [] }]
      : u.pathname === "/prices-history" ? { history: [{ t: 1, p: 0.1 }] }
      : u.pathname === "/midpoint" ? { mid: "0.1" } : { bids: [], asks: [] };
    return { ok: true, status: 200, json: async () => body };
  };
  const defaults = { ...cfg.sources.defaults, min_seconds_between_requests: 0 };
  const sources = Object.fromEntries(Object.entries(cfg.sources.sources).map(([k, v]) => [k, { ...v, min_seconds_between_requests: 0 }]));
  const ctx = { gaps: new GapLog(), sources, defaults };
  await pm.gamma.run({ ...ctx, events: { D: "zz-slug" } });
  await pm.history.run({ ...ctx, tokens: ["zz-tok"], startTs: 0, endTs: 20 * 86400, fidelity: 1440, maxRangeDays: 14 });
  await pm.quotes.run({ ...ctx, tokens: ["zz-tok"] });
  assert.equal(seen.length, 1 + 2 + 2);
  for (const s of seen) {
    assert.equal(s.ua, cfg.sources.defaults.user_agent);
    assert.match(s.url, /^https:\/\/(gamma-api|clob)\.polymarket\.com\/(events|prices-history|midpoint|book)\?/);
  }
  assert.doesNotMatch(cfg.sources.defaults.user_agent, /@|github|http/i, "no personal or project details");
  const hist = seen.find((s) => s.url.includes("prices-history"));
  assert.match(hist.url, /fidelity=1440/);
});

/* ------------------------------------------------------------ PredictIt */

test("nominationContracts keeps only the configured party nomination markets", () => {
  const { contracts, markets } = pi.nominationContracts(fx("predictit_marketdata.yml"), cfg.scoring.market.predictit_match);
  assert.deepEqual(markets.map((m) => m.party), ["D", "R"]);
  assert.equal(contracts.length, 6);
  assert.ok(Math.abs(contracts.find((c) => c.name === "Zara Zzalpha").mid - 0.23) < 1e-12);
  assert.equal(contracts.find((c) => c.name === "Zeb Zzecho").mid, null, "one-sided quote -> no mid, never lastTradePrice");
});

test("nameMatches needs every configured word", () => {
  assert.equal(pi.nameMatches("Who will win the 2028 Democratic presidential nomination?", ["2028", "democratic", "nomin"]), true);
  assert.equal(pi.nameMatches("Which party will win the 2028 presidential election?", ["2028", "democratic", "nomin"]), false);
  assert.equal(pi.nameMatches("anything", []), false);
  assert.equal(pi.SHAPE_UNVERIFIED, true);
});
