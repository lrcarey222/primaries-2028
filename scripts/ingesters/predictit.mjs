#!/usr/bin/env node
/* ============================================================================
   INGESTER — PredictIt, the cross-check (docs/design.md section 3). NEVER scores.
   ----------------------------------------------------------------------------
   config/sources.yml marks `predictit` as needs_verification: its terms have not
   been read and dated by a human. scripts/lib/ingest.js therefore REFUSES every
   live fetch, and this ingester only ever runs on its fixture. The cross-check at
   the price lock then reports "not run" rather than passing silently.

   NOT VERIFIED AGAINST A LIVE RESPONSE (deliberately: fetching it would be the
   live use the gate forbids). The normaliser follows the publicly documented
   /api/marketdata/all/ shape:

     { markets: [ { id, name, shortName, url, status, timeStamp,
                    contracts: [ { id, name, shortName, status, lastTradePrice,
                                   bestBuyYesCost, bestBuyNoCost,
                                   bestSellYesCost, bestSellNoCost,
                                   lastClosePrice, displayOrder } ] } ] }

   Price = midpoint of bestBuyYesCost and bestSellYesCost when BOTH exist, else NA.
   Never lastTradePrice: a stale trade is not a quote. SHAPE_UNVERIFIED is
   exported so a caller can say so.
   ============================================================================ */
import { defineIngester } from "../lib/ingest.js";
import { predictitMid } from "../../lib/market.js";
import { isNA } from "../../lib/na.js";

export const SHAPE_UNVERIFIED = true;

/** True when `name` contains every word in `words` (case-insensitive). */
export function nameMatches(name, words) {
  const n = String(name ?? "").toLowerCase();
  return (words ?? []).length > 0 && words.every((w) => n.includes(String(w).toLowerCase()));
}

/**
 * The party nomination contracts in a marketdata payload.
 * @param {object} raw              { markets: [...] }
 * @param {{D: string[], R: string[]}} match   scoring.yml market.predictit_match
 * @returns {{contracts: {party, market_id, market_name, contract_id, name, mid: number|null, status}[], markets: object[]}}
 *          mid is null where lib/market.js predictitMid() returns NA (serialisable;
 *          the caller decodes null back to "missing").
 */
export function nominationContracts(raw, match) {
  const contracts = [];
  const markets = [];
  for (const m of raw?.markets ?? []) {
    const party = Object.keys(match ?? {}).find((p) => nameMatches(m.name, match[p]));
    if (!party) continue;
    markets.push({ party, market_id: m.id, name: m.name, status: m.status ?? null, timeStamp: m.timeStamp ?? null });
    for (const c of m.contracts ?? []) {
      const mid = predictitMid(c);
      contracts.push({
        party,
        market_id: m.id,
        market_name: m.name,
        contract_id: c.id,
        name: String(c.name ?? c.shortName ?? "").trim(),
        mid: isNA(mid) ? null : mid,
        status: c.status ?? null,
      });
    }
  }
  return { contracts, markets };
}

export const marketdata = defineIngester({
  id: "predictit_marketdata",
  sourceId: "predictit",
  kind: "probability",
  fixture: "markets/predictit_marketdata.yml",
  fetchLive: async (ctx) => {
    // Unreachable while the source is needs_verification: ingest.js refuses
    // before calling this. Kept so that verifying the terms is a config change.
    const d = ctx.defaults ?? {};
    const res = await fetch(ctx.source.endpoint, {
      headers: { "user-agent": d.user_agent ?? "superdelegates/0.1 (private non-commercial fantasy league)", accept: "application/json" },
    });
    if (!res.ok) throw new Error(`PredictIt HTTP ${res.status}`);
    return res.json();
  },
});

export default marketdata;
