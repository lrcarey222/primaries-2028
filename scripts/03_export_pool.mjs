#!/usr/bin/env node
/* ============================================================================
   03 — export the current pool for the browser (generated/pool.js).
   ----------------------------------------------------------------------------
   usage: node scripts/03_export_pool.mjs

   Reads the LATEST sealed price lock (league/prices/ballot-NN.yml, verified
   against its .sha256 sidecar) and writes it as a dependency-free ES module, so
   the Pledge Card page and The Floor can show the pool without parsing YAML.

   A lock whose seal does not verify is not exported: the browser would show
   prices nobody can vouch for. With no lock yet (pre-season), POOL is null.

   The Chair's price rulings for the ballot (league/overrides.yml) are applied
   exactly as scripts/30_resolve_ballot.mjs applies them (applyPriceRulings,
   rulings recorded before the commit deadline only), so the reserve a delegate
   sees, and the default bid the Pledge Card offers, is the reserve the resolver
   will use. A ruled candidate carries the flag "price_ruling". Re-run after a
   ruling (the daily workflow does).

   Browser shape (no NA sentinel in the browser: a missing number is null, and
   the field is named in `missing`):
     POOL = { ballot, label, lock_at, locks_at, digest, crosscheck_status,
              parties: {D: {status, eligible, lots_per_candidate, lots}},
              candidates: [{id, party, label, p, reserve, eligible, lots, reasons,
                            flags, missing}] }   eligible first, then by p desc.
   ============================================================================ */
import yaml from "js-yaml";
import { listSealedRecords, readSealedRecord, writeTextAtomic, paths, relative, log, loadConfigs, readYamlIfExists } from "./lib/io.js";
import { decode, isNA } from "../lib/na.js";
import { buildBallots } from "../lib/calendar.js";
import { applyPriceRulings } from "../lib/economy.js";

export const POOL_PATH = () => paths.generated("pool.js");

/** The newest sealed price lock, verified. Returns null if none exists. Throws on a broken seal. */
export function latestSealedLock({ records = listSealedRecords(), read = readSealedRecord } = {}) {
  const prices = records.filter((r) => r.path.startsWith("league/prices/")).sort((a, b) => b.ballot - a.ballot);
  if (!prices.length) return null;
  const v = read(prices[0].path);
  if (!v.ok || v.state !== "sealed") throw new Error(`${prices[0].path} does not verify (${v.state}): ${v.message}`);
  return { path: prices[0].path, digest: v.sealed?.digest ?? null, record: yaml.load(v.content) };
}

const plain = (v) => {
  const d = decode(v);
  return isNA(d) ? null : d;
};

/**
 * @param {object|null} lock     latestSealedLock() output
 * @param {object} [opts]        { overrides, scoring, commitDeadline } to apply the Chair's price rulings
 */
export function buildPool(lock, { overrides = [], scoring, commitDeadline } = {}) {
  if (!lock) return null;
  const { digest } = lock;
  let record = lock.record;
  const ruled = new Set();
  if (scoring && overrides.length) {
    const r = applyPriceRulings(record, overrides, record.meta.ballot, scoring, { commitDeadline });
    record = r.doc;
    for (const a of r.applied) ruled.add(a.candidate);
  }
  const candidates = Object.entries(record.candidates ?? {}).map(([id, c]) => {
    const missing = ["p", "reserve"].filter((k) => isNA(decode(c[k])));
    return {
      id,
      party: c.party,
      label: c.label,
      p: plain(c.p),
      reserve: plain(c.reserve),
      eligible: c.eligible === true,
      lots: c.lots ?? 0,
      reasons: c.reasons ?? [],
      flags: ruled.has(id) ? [...(c.flags ?? []), "price_ruling"] : c.flags ?? [],
      missing,
    };
  });
  candidates.sort((a, b) => Number(b.eligible) - Number(a.eligible) || (b.p ?? -1) - (a.p ?? -1) || (a.id < b.id ? -1 : 1));
  return {
    ballot: record.meta.ballot,
    label: record.meta.label,
    lock_at: record.meta.lock_at,
    locks_at: record.meta.locks_at,
    digest,
    crosscheck_status: record.meta.crosscheck_status,
    parties: Object.fromEntries(Object.entries(record.meta.parties ?? {}).map(([p, s]) => [p, {
      status: s.status, eligible: s.eligible, lots_per_candidate: s.lots_per_candidate, lots: s.lots,
    }])),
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
  const ballot = lock ? buildBallots(cfg.league.calendar).find((b) => b.ballot === lock.record.meta.ballot) : null;
  const overrides = readYamlIfExists(paths.league("overrides.yml"))?.overrides ?? [];
  const text = renderPool(buildPool(lock, { overrides, scoring: cfg.scoring, commitDeadline: ballot?.commit_deadline }), lock?.path);
  writeTextAtomic(POOL_PATH(), text);
  log.ok(`wrote ${relative(POOL_PATH())} from ${lock?.path ?? "no lock (POOL = null)"}`);
}

if (process.argv[1]?.endsWith("03_export_pool.mjs")) {
  try { main(); } catch (e) { log.error(e.message); process.exitCode = 1; }
}
