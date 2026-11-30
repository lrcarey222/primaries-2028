#!/usr/bin/env node
/* ============================================================================
   13 — the daily snapshot (docs/design.md sections 2.5 and 3). NEVER scores.
   ----------------------------------------------------------------------------
   usage: node scripts/13_daily_snapshot.mjs [--if-absent | --replace]
                                            [--dry-run] [--out=PATH] [--date=YYYY-MM-DD]

   Writes league/snapshots/daily/YYYY-MM-DD.yml (the civil date in the league's
   timezone):

     marks      display-only marks: the Polymarket mid (bestBid + bestAsk) / 2
                from the Gamma event, for every market that passes the active
                filter. Nothing between locks affects scoring.
     predictit  PredictIt's nomination contracts mapped to candidate ids, with
                each contract's mid (bestBuyYesCost + bestSellYesCost) / 2. PredictIt
                has no history endpoint, so these daily files ARE its history, and
                the price lock's cross-check averages the ones in its window.
                While predictit is needs_verification the ingest gate refuses the
                live fetch and this block says `status: not_run`.

   --if-absent   exit 0 without fetching if today's file already exists (for a
                 scheduled job that may fire twice).
   --replace     overwrite today's file. Without either flag an existing file is
                 an error, so a second run never silently changes the record.

   FIXTURE MODE never writes into league/: a fixture is not a quote. Use
   --dry-run (print) or --out=PATH.

   PredictIt contracts are matched to candidates by alias (league/aliases.yml),
   else by normalised name, else by a surname unique on both sides. Name matches
   are PROPOSALS (confirmed: false), listed in the file and printed for the
   Chair to copy into league/aliases.yml. This script never edits an existing
   alias entry. New Polymarket listings get a new_listing alias proposal appended
   (live runs only), exactly as at a price lock.
   ============================================================================ */
import yaml from "js-yaml";
import { isAbsolute } from "node:path";
import { loadConfigs, exists, writeTextAtomic, paths, log } from "./lib/io.js";
import { skipLiveData, modeBanner } from "./lib/env.js";
import { GapLog } from "./lib/ingest.js";
import { formatCivil } from "../lib/calendar.js";
import { NA, isNA, isMissing, encode } from "../lib/na.js";
import { activeFilter, roundTo } from "../lib/market.js";
import { resolveMarkets, matchPredictit } from "../lib/aliases.js";
import * as pm from "./ingesters/polymarket.mjs";
import * as pi from "./ingesters/predictit.mjs";
import { civilNow } from "./22_current_ballot.mjs";
import { loadAliases, loadPriorLocks, priorIdsFrom, appendAliasProposals } from "./10_price_lock.mjs";

const DATE_LENGTH = 10; // literal-ok: "YYYY-MM-DD"
const BIG_BALLOT = 1e6; // literal-ok: "every prior lock" when listing ids for a daily snapshot

export function parseArgs(argv) {
  const out = { ifAbsent: false, replace: false, dryRun: false, out: null, date: null };
  for (const a of argv) {
    const [k, v] = a.replace(/^--/, "").split("=");
    if (k === "if-absent") out.ifAbsent = true;
    else if (k === "replace") out.replace = true;
    else if (k === "dry-run") out.dryRun = true;
    else if (k === "out") out.out = v;
    else if (k === "date") out.date = v;
    else throw new Error(`unknown argument ${a}`);
  }
  if (out.ifAbsent && out.replace) throw new Error("--if-absent and --replace contradict each other");
  if (out.date && !/^\d{4}-\d{2}-\d{2}$/.test(out.date)) throw new Error("--date must be YYYY-MM-DD");
  return out;
}

export const snapshotPath = (date) => paths.league("snapshots", "daily", `${date}.yml`);

/** Display mark from a Gamma market: (bestBid + bestAsk) / 2 when both exist and it passes the active filter. */
export function displayMark(m, precision) {
  if (activeFilter(m).length) return NA;
  if (isMissing(m.bestBid) || isMissing(m.bestAsk)) return NA;
  return roundTo((m.bestBid + m.bestAsk) / 2, precision); // literal-ok: a midpoint is the mean of two quotes
}

/**
 * Build the snapshot document (pure given its inputs).
 * @param {object} args { date, now, mode, markets (normalised, active only), ids, predictit, precision, gaps }
 *   predictit: { status: "ok"|"not_run", reason, contracts: [...] from nominationContracts, aliases }
 */
export function buildSnapshot({ date, now, mode, markets, ids, predictit, precision, gaps = [] }) {
  const marks = {};
  const candidates = [];
  for (const m of [...markets].sort((a, b) => (ids.get(a.market_id) < ids.get(b.market_id) ? -1 : 1))) {
    const id = ids.get(m.market_id);
    if (!id || marks[id]) continue;
    const mid = displayMark(m, precision);
    marks[id] = {
      party: m.party,
      label: m.title,
      mid: encode(mid),
      best_bid: encode(isMissing(m.bestBid) ? NA : m.bestBid),
      best_ask: encode(isMissing(m.bestAsk) ? NA : m.bestAsk),
      market_id: m.market_id,
    };
    candidates.push({ id, party: m.party, label: m.title });
  }

  let pBlock;
  let proposals = [];
  if (predictit.status !== "ok") {
    pBlock = { status: "not_run", reason: predictit.reason, contracts: {}, unmatched: [], proposals: [] };
  } else {
    const { mapped, proposals: props, unmatched } = matchPredictit(
      predictit.contracts.map((c) => ({ contract_id: c.contract_id, party: c.party, name: c.name })),
      candidates,
      predictit.aliases,
    );
    proposals = props;
    const contracts = {};
    for (const c of predictit.contracts) {
      const hit = mapped.get(c.contract_id);
      if (!hit) continue;
      contracts[hit.id] = {
        contract_id: c.contract_id,
        name: c.name,
        mid: encode(c.mid === null ? NA : roundTo(c.mid, precision)),
        confirmed: hit.confirmed,
        basis: hit.basis,
      };
    }
    pBlock = {
      status: "ok",
      reason: predictit.reason ?? null,
      contracts: Object.fromEntries(Object.entries(contracts).sort(([a], [b]) => (a < b ? -1 : 1))),
      unmatched: unmatched.map((u) => ({ contract_id: u.contract_id, party: u.party, name: u.name })),
      proposals,
    };
  }

  return {
    date,
    generated_at: now,
    mode,
    display_only: true,
    marks,
    predictit: pBlock,
    gaps,
  };
}

export async function computeSnapshot({ cfg = loadConfigs(), date, now, aliases, priorLocks } = {}) {
  const tz = cfg.league.calendar.timezone;
  const gaps = new GapLog();
  const ctx = { gaps, sources: cfg.sources.sources, defaults: cfg.sources.defaults, now };
  const g = await pm.gamma.run({ ...ctx, events: cfg.scoring.market.polymarket_events });
  const markets = isNA(g.data) ? [] : g.data.markets.filter((m) => m.active);
  const aliasDoc = aliases ?? loadAliases();
  const prior = priorLocks ?? loadPriorLocks(BIG_BALLOT);
  const { ids, proposals } = resolveMarkets(markets, aliasDoc, priorIdsFrom(prior));

  const r = await pi.marketdata.run(ctx);
  let predictit;
  if (isNA(r.data)) {
    const reason = gaps.entries.filter((e) => e.source === "predictit").map((e) => e.reason).join("; ") || "unavailable";
    predictit = { status: "not_run", reason };
  } else {
    const { contracts } = pi.nominationContracts(r.data, cfg.scoring.market.predictit_match);
    predictit = { status: "ok", reason: r.provenance.mode === "fixture" ? "fixture" : null, contracts, aliases: aliasDoc };
  }
  const doc = buildSnapshot({
    date, now, mode: skipLiveData() ? "fixture" : "live", markets, ids, predictit,
    precision: cfg.scoring.market.price_precision, gaps: gaps.toJSON(),
  });
  return { doc, proposals, gaps, tz, gammaOk: !isNA(g.data) };
}

export function renderSnapshot(doc, { fixture = false } = {}) {
  const head = fixture
    ? "# FIXTURE RUN — NOT A LEAGUE RECORD (tests/fixtures/markets/, fictional ZZ data).\n"
    : `# Daily snapshot ${doc.date}, written by scripts/13_daily_snapshot.mjs. DISPLAY ONLY: never scores.\n`;
  return head + yaml.dump(doc, { lineWidth: 120, noRefs: true, sortKeys: false, flowLevel: 3 });
}

export async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  const cfg = loadConfigs();
  const tz = cfg.league.calendar.timezone;
  const fixture = skipLiveData();
  const say = args.dryRun ? (m) => console.error(m) : (m) => console.log(m);
  say(modeBanner());

  const now = formatCivil(civilNow(tz));
  if (args.date && !fixture) { log.error("--date is for fixture runs only; a live snapshot is dated today"); return 1; }
  const date = args.date ?? now.slice(0, DATE_LENGTH);
  if (fixture && !args.dryRun && !args.out) {
    log.error("fixture mode (SKIP_LIVE_DATA) never writes to league/snapshots/. Pass --dry-run or --out=PATH.");
    return 1;
  }
  const target = args.out ? (isAbsolute(args.out) ? args.out : paths.from(args.out)) : snapshotPath(date);
  if (!args.dryRun && exists(target)) {
    if (args.ifAbsent) { say(`  ok    ${date} snapshot already exists — nothing to do (--if-absent)`); return 0; }
    if (!args.replace) { log.error(`${target} exists. Use --if-absent to skip or --replace to overwrite.`); return 1; }
  }

  const { doc, proposals, gammaOk, gaps } = await computeSnapshot({ cfg, date, now });
  if (!gammaOk) {
    log.error(`Polymarket Gamma unavailable — no snapshot written, so a later run today can retry.
${gaps.summary()}`);
    return 1;
  }
  say(`  marks: ${Object.keys(doc.marks).length} candidate(s); predictit: ${doc.predictit.status}${doc.predictit.reason ? ` (${doc.predictit.reason})` : ""}`);
  for (const p of doc.predictit.proposals ?? [])
    say(`  PROPOSED alias (confirm in league/aliases.yml): ${p.id} <- predictit contract ${p.predictit.contract_id} "${p.predictit.name}" (${p.predictit.match_basis})`);

  const text = renderSnapshot(doc, { fixture });
  if (args.dryRun) process.stdout.write(text);
  else {
    writeTextAtomic(target, text);
    say(`  ok    wrote ${args.out ?? `league/snapshots/daily/${date}.yml`}`);
  }
  if (proposals.length && !fixture && !args.dryRun) {
    const added = appendAliasProposals(proposals, { proposedAt: now, proposedBy: "scripts/13_daily_snapshot.mjs" });
    say(`  ok    proposed ${added.length} new alias(es): ${added.join(", ")}`);
  }
  return 0;
}

if (process.argv[1]?.endsWith("13_daily_snapshot.mjs")) {
  main().then((code) => { process.exitCode = code; }, (e) => { log.error(e.stack ?? e.message); process.exitCode = 1; });
}
