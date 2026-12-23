#!/usr/bin/env node
/* ============================================================================
   03 — export the free-agent pool for the browser (generated/pool.js).
   ----------------------------------------------------------------------------
   usage: node scripts/03_export_pool.mjs

   Reads the LATEST sealed price lock (league/prices/week-NN.yml, else the
   draft-pool lock league/prices/draft.yml; verified against its .sha256
   sidecar) and writes it as a dependency-free ES module, so My Team, the draft
   board and The Floor can show prices and free agents without parsing YAML.

   A lock whose seal does not verify is not exported: the browser would show
   prices nobody can vouch for. With no lock yet (pre-season), POOL is null.

   The Chair's price rulings for that lock (league/overrides.yml, target.kind
   price, target.week k) are applied, exactly as the scorer applies them; a
   ruled candidate carries the flag "price_ruling". Each candidate says which
   team rosters it (in the latest rosters on file), so `free_agent` is true
   exactly for the eligible candidates on no roster: the ones a waiver claim
   can add.

   Browser shape (no NA sentinel in the browser: a missing number is null, and
   the field is named in `missing`):
     POOL = { week, tag, lock_at, locks_at, digest, crosscheck_status, rosters_week,
              parties: {D: {status, settled_at, nominee, eligible}},
              supply: {ok, required, eligible, headroom},
              candidates: [{id, party, label, p, market_p, min_bid, settled, eligible, team,
                            free_agent, reasons, flags, missing}] }
              free agents first, then by p desc. `min_bid` is the lock's SEALED
              minimum bid (null when unpriced, or when an older lock did not
              carry it): it is the figure the waiver run enforces, so it is never
              recomputed here from live config or from a ruled price.
   ============================================================================ */
import yaml from "js-yaml";
import { listSealedRecords, readSealedRecord, writeTextAtomic, paths, relative, log, loadConfigs, readYamlIfExists } from "./lib/io.js";
import { decode, isNA } from "../lib/na.js";
import { applyOverrides } from "../lib/overrides.js";
import { ownerMap, rosterMap } from "../lib/rosters.js";
import { loadSeason } from "./lib/league.js";

export const POOL_PATH = () => paths.generated("pool.js");

/** The newest sealed price lock (a weekly lock, else the draft-pool lock), verified. null if none. Throws on a broken seal. */
export function latestSealedLock({ records = listSealedRecords(), read = readSealedRecord } = {}) {
  const prices = records.filter((r) => r.path.startsWith("league/prices/") && r.hasRecord !== false)
    .sort((a, b) => (b.k ?? -1) - (a.k ?? -1));
  if (!prices.length) return null;
  const v = read(prices[0].path);
  if (!v.ok || v.state !== "sealed") throw new Error(`${prices[0].path} does not verify (${v.state}): ${v.message}`);
  return { path: prices[0].path, digest: v.sealed?.digest ?? null, record: yaml.load(v.content) };
}

const plain = (v) => {
  const d = decode(v);
  return isNA(d) ? null : d;
};

/** The lock's sealed minimum bid for a candidate: a whole-dollar integer, else null (NA, or absent on an older lock). */
const sealedMinBid = (v) => {
  const m = v === undefined ? null : plain(v);
  return Number.isInteger(m) ? m : null;
};

/**
 * @param {object|null} lock   latestSealedLock() output
 * @param {object} [opts]      { overrides: league/overrides.yml rulings, owners: Map candidate -> team, rostersWeek }
 */
export function buildPool(lock, { overrides = [], owners = new Map(), rostersWeek = null } = {}) {
  if (!lock) return null;
  const { digest, record } = lock;
  const k = record.meta.k ?? null;
  const ruled = new Map();
  if (k !== null && overrides.length) {
    const rows = Object.entries(record.candidates ?? {}).map(([id, c]) => ({
      id: `price:${id}`, week: k, candidate: id, kind: "price", value: decode(c.p),
    }));
    for (const r of applyOverrides(rows, overrides.filter((o) => o.target?.kind === "price"), { week: k }).rows) {
      if (r.overridden_by?.length) ruled.set(r.candidate, r.voided ? null : r.value);
    }
  }
  const candidates = Object.entries(record.candidates ?? {}).map(([id, c]) => {
    const p = ruled.has(id) ? ruled.get(id) : plain(c.p);
    const team = owners.get(id) ?? null;
    return {
      id,
      party: c.party,
      label: c.label ?? null,
      p: isNA(p) ? null : p,
      market_p: c.market_p === undefined ? null : plain(c.market_p),
      min_bid: sealedMinBid(c.min_bid),
      settled: c.settled === true,
      eligible: c.eligible === true,
      team,
      free_agent: c.eligible === true && team === null,
      reasons: c.reasons ?? [],
      flags: ruled.has(id) ? [...(c.flags ?? []), "price_ruling"] : c.flags ?? [],
      missing: p === null || isNA(p) ? ["p"] : [],
    };
  });
  candidates.sort((a, b) => Number(b.free_agent) - Number(a.free_agent) || (b.p ?? -1) - (a.p ?? -1) || (a.id < b.id ? -1 : 1));
  const sup = record.meta.supply ?? null;
  return {
    week: k,
    tag: record.meta.tag ?? null,
    lock_at: record.meta.lock_at,
    locks_at: record.meta.locks_at,
    digest,
    crosscheck_status: record.meta.crosscheck_status,
    rosters_week: rostersWeek,
    parties: Object.fromEntries(Object.entries(record.meta.parties ?? {}).map(([p, s]) => [p, {
      status: s.status, settled_at: s.settled_at ?? null, nominee: s.nominee ?? null, eligible: s.eligible,
    }])),
    supply: sup ? { ok: sup.ok, required: sup.required, eligible: sup.eligible, headroom: sup.headroom } : null,
    candidates,
  };
}

export function renderPool(pool, source) {
  return `/* GENERATED FILE — DO NOT EDIT.
   Written by scripts/03_export_pool.mjs from ${source ?? "no sealed price lock (pre-season)"}.
   Re-run \`node scripts/03_export_pool.mjs\`. Any edit here is overwritten.
*/
export const POOL = ${JSON.stringify(pool, null, 2)};

export default POOL;
`;
}

function main() {
  const lock = latestSealedLock();
  const cfg = loadConfigs();
  const overrides = readYamlIfExists(paths.league("overrides.yml"))?.overrides ?? [];
  const loaded = loadSeason(cfg);
  const weeks = Object.keys(loaded.rosters).map(Number);
  const latest = weeks.length ? Math.max(...weeks) : null;
  const owners = latest === null ? new Map() : ownerMap(rosterMap(loaded.rosters[latest]));
  const text = renderPool(buildPool(lock, { overrides, owners, rostersWeek: latest }), lock?.path);
  writeTextAtomic(POOL_PATH(), text);
  log.ok(`wrote ${relative(POOL_PATH())} from ${lock?.path ?? "no lock (POOL = null)"}`);
}

if (process.argv[1]?.endsWith("03_export_pool.mjs")) {
  try { main(); } catch (e) { log.error(e.message); process.exitCode = 1; }
}
