#!/usr/bin/env node
/* ============================================================================
   30 — process lock NN's trades, then waivers (docs/design.md 2, 6, 8, 9, 14).
   ----------------------------------------------------------------------------
   usage: node scripts/30_process_week.mjs --week=N [--dry-run]

   Step (3)-(4) of the weekly run, after the price lock (10) and the scoring
   (11). Reads:

     league/prices/week-NN.yml          sealed: lock NN's eligible pool and, per
                                        candidate, min_bid (the least a waiver
                                        claim processed at lock NN may bid)
     league/claims/week-NN/<team>.yml   each team's last waiver claim list
     league/trades/week-NN/<id>.yml     accepted trades
     league/vetoes.yml                  the Chair's vetoes (collusion only)
     the week-NN rosters and FAAB       replayed from the auction draft (week 1:
                                        each team's purchases, its unspent draft
                                        dollars as FAAB) and the sealed
                                        transactions of locks 1..NN-1
     the standings published after week NN-1   (for lock 1: the nomination order)

   and runs lib/transactions.js processWeek(): accepted, unvetoed trades in
   order of acceptance (rosters may change size; both must stay within
   roster.max and keep roster.min_per_party of each party), then every waiver
   claim in FAAB order (bid, then lower in the standings, then a seeded coin
   flip, then the team's own priority; a bid below the add's min_bid fails; a
   full roster must name a drop). It writes:

     league/transactions/week-NN.yml   SEALED (+ .sha256): every trade and claim
                                       with its outcome, FAAB after, audit lines,
                                       the standings and the inputs' sha256
     league/rosters/week-(NN+1).yml    the rosters and FAAB in force for week NN+1

   --week=0 writes league/rosters/week-01.yml from the draft (lock 0 runs no
   transactions).

   THE SEASON'S END: at or after the final lock (every party settled) there is
   nothing to process; 30 says so and writes nothing.

   REFUSALS: lock NN's price record is not sealed; a sealed earlier run's
   inputs changed afterwards (meta.inputs_sha256, meta.prices_sha256); the transaction record is
   already sealed (write-once); the rosters for week NN are not known; the
   previous week's ledger is stale or missing (run 11 first: the waiver
   tiebreak uses the published standings); any input fails validation.
   ============================================================================ */
import yaml from "js-yaml";
import {
  loadConfigs, writeTextAtomic, readTextIfExists, writeSealedFile, sha256, log, relative,
} from "./lib/io.js";
import { validateAll } from "./00_validate_config.mjs";
import { weekAt, weekTag } from "../lib/calendar.js";
import { processWeek, inputsText, lockInputs } from "../lib/transactions.js";
import { rosterRules } from "../lib/rosters.js";
import { validate } from "../lib/schema.js";
import { transactionsSchema, checkTransactions } from "../config/schema/transactions.schema.js";
import {
  scoreLeague, validateInputs, ledgerDocument, ledgerPath, rostersPath, transactionsPath,
  standingsForLock, leagueRef, stateFor, LEAGUE_DIR, runInputs, sealedInputIssues,
} from "./lib/league.js";
import { dumpLedger } from "./11_score_week.mjs";
import { writeState, STATE_PATH } from "./lib/state.js";

export function parseArgs(argv) {
  const out = { week: null, dryRun: false };
  for (const a of argv) {
    const [k, v] = a.replace(/^--/, "").split("=");
    if (k === "week") out.week = Number(v);
    else if (k === "dry-run") out.dryRun = true;
    else throw new Error(`unknown argument ${a}`);
  }
  if (!Number.isInteger(out.week) || out.week < 0) throw new Error("--week=N (a whole number >= 0) is required");
  return out;
}

const ROSTERS_HEADER = (k) => `# DERIVED by scripts/30_process_week.mjs: the rosters and FAAB in force for week ${k},
# replayed from league/draft.yml and the sealed league/transactions/. Never edit by
# hand: every run re-derives it and reports any difference as an error.`;

export function renderRosters(doc) {
  return `${ROSTERS_HEADER(doc.week)}\n${yaml.dump(doc, { lineWidth: 120, noRefs: true, sortKeys: false })}`;
}

export function renderTransactions(record) {
  return [
    `# SEALED TRANSACTION RECORD — league/transactions/${weekTag(record.meta.k)}.yml`,
    "# Written once by scripts/30_process_week.mjs: the lock's trades and waivers, as processed.",
    "# Do not edit: the .sha256 sidecar would fail verification. A sealed run is never re-run.",
    yaml.dump(record, { lineWidth: 120, noRefs: true, sortKeys: false, flowLevel: 4 }),
  ].join("\n");
}

/* runInputs lives in scripts/lib/league.js (00_validate_config re-checks every
   sealed run's inputs with it); re-exported here for callers of this script. */
export { runInputs };

/**
 * Process lock `week` (or, for week 0, write the week-1 rosters from the draft).
 * @param {object} args { cfg, dir, week, write, validateConfig, statePath: also refresh
 *   generated/state.js there (the browser then shows the new rosters and FAAB) }
 * @returns {{ok, files, record, next, errors, warnings}}
 */
export function run({ cfg = loadConfigs(), dir = LEAGUE_DIR, week, write = true, validateConfig = true, statePath = null } = {}) {
  const errors = [];
  const warnings = [];
  const files = [];
  if (validateConfig) errors.push(...validateAll(cfg).errors);
  const k = week;
  const ctx = scoreLeague({ cfg, dir, through: null });
  const inputs = validateInputs(ctx.loaded, cfg, ctx.opts);
  errors.push(...inputs.errors);
  warnings.push(...inputs.warnings);
  for (const d of ctx.drift) errors.push(`ledger drift: ${d}`);
  errors.push(...sealedInputIssues({ cfg, ctx }));
  const lock = weekAt(ctx.weeks, k);
  if (!lock) errors.push(`lock ${k} is not in the calendar`);

  if (k === 0) {
    const doc = ctx.loaded.rosters[1];
    if (!doc) errors.push("the week-1 rosters need a complete, valid league/draft.yml and the team register");
    if (!ctx.loaded.locks[0]) errors.push("lock 0 (league/prices/week-00.yml) is not sealed yet: it seals the draft");
    if (errors.length) return { ok: false, files, record: null, next: null, errors, warnings };
    const path = rostersPath(1, ctx.opts);
    const text = renderRosters(doc);
    files.push({ path, changed: readTextIfExists(path) !== text, text });
    if (write) for (const f of files) if (f.changed) writeTextAtomic(f.path, f.text);
    return { ok: true, files, record: null, next: doc, errors, warnings };
  }

  if (!ctx.loaded.lockRecords[k]) errors.push(`lock ${k}'s price record (league/prices/${weekTag(k)}.yml) is not sealed yet — run the price lock first`);
  // The season ends at the final lock (both parties settled): nothing after it
  // is a week anyone plays, so no trades or waivers are processed there.
  const finalLock = ctx.season.final_lock;
  if (finalLock !== null && finalLock !== undefined && k >= finalLock) {
    if (errors.length) return { ok: false, files, record: null, next: null, errors, warnings };
    warnings.push(`the season ended at lock ${finalLock} (every party has settled): no trades or waivers are processed at lock ${k}`);
    return { ok: true, files, record: null, next: null, errors, warnings };
  }
  if (readTextIfExists(transactionsPath(k, ctx.opts)) !== undefined)
    errors.push(`league/transactions/${weekTag(k)}.yml is already sealed: a sealed run is never re-run`);
  const rosters = ctx.loaded.rosters[k];
  if (!rosters) errors.push(`the week-${k} rosters are not known: lock ${k - 1}'s transactions (or, for lock 1, the draft) must come first`);
  // The waiver tiebreak uses the standings published after week k-1: that
  // ledger must exist and be current.
  if (k >= 2 && !errors.length) {
    const path = ledgerPath(k - 1, ctx.opts);
    const onDisk = readTextIfExists(path);
    const scored = ctx.season.weeks.some((w) => w.k === k - 1);
    if (!scored || onDisk === undefined || onDisk !== dumpLedger(ledgerDocument({ ctx, cfg, k: k - 1 })))
      errors.push(`league/ledger/${weekTag(k - 1)}.yml is ${onDisk === undefined ? "missing" : "stale"}: run scripts/11_score_week.mjs first (the waiver tiebreak uses the published standings)`);
  }
  if (errors.length) return { ok: false, files, record: null, next: null, errors, warnings };

  const inp = runInputs({ cfg, ctx, k, lock });
  errors.push(...inp.errors);
  warnings.push(...inp.warnings);
  let standings = null;
  try { standings = standingsForLock({ ctx, k }); } catch (e) { errors.push(e.message); }
  if (errors.length) return { ok: false, files, record: null, next: null, errors, warnings };

  const lockRec = ctx.loaded.lockRecords[k];
  const { eligible, minBids } = lockInputs(lockRec.lock);
  const out = processWeek({
    lock, rosters, claims: inp.claims, trades: inp.trades, vetoes: inp.vetoes, eligible, minBids, standings,
    scoring: cfg.scoring, rules: rosterRules(cfg.league), timeZone: cfg.league.calendar.timezone,
    prices_sha256: lockRec.sha256,
    inputs_sha256: sha256(inputsText({ k, claims: inp.claims, trades: inp.trades, vetoes: inp.vetoes })),
  });
  errors.push(...out.errors);
  if (out.record) {
    const v = validate(transactionsSchema, out.record, { label: "transactions" });
    if (!v.ok) errors.push(...v.errors.map((e) => `transaction record: ${e.path || "(root)"} ${e.message}`));
    errors.push(...checkTransactions(out.record).errors);
  }
  if (errors.length) return { ok: false, files, record: out.record, next: out.next, errors, warnings };

  const txText = renderTransactions(out.record);
  const rosterText = renderRosters(out.next);
  files.push({ path: transactionsPath(k, ctx.opts), changed: true, text: txText, sealed: true });
  files.push({ path: rostersPath(k + 1, ctx.opts), changed: readTextIfExists(rostersPath(k + 1, ctx.opts)) !== rosterText, text: rosterText });
  if (write) {
    writeSealedFile(transactionsPath(k, ctx.opts), txText, lock.locks_at, { label: leagueRef(transactionsPath(k, ctx.opts), ctx.opts) });
    writeTextAtomic(rostersPath(k + 1, ctx.opts), rosterText);
    if (statePath) {
      const fresh = scoreLeague({ cfg, dir, through: null });
      writeState(stateFor({ ctx: fresh, cfg }), { path: statePath, source: "scripts/30_process_week.mjs" });
    }
  }
  return { ok: true, files, record: out.record, next: out.next, errors, warnings };
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const result = run({ week: args.week, write: !args.dryRun, statePath: STATE_PATH() });
  log.info(`superdelegates — process lock ${args.week}${args.dryRun ? " (dry run)" : ""}`);
  if (result.warnings.length) {
    log.heading(`Warnings (${result.warnings.length})`);
    result.warnings.forEach((w) => log.warn(w));
  }
  if (!result.ok) {
    log.heading(`Errors (${result.errors.length})`);
    result.errors.forEach((e) => log.error(e));
    process.exit(1);
  }
  if (result.record) {
    log.heading("Audit");
    for (const line of result.record.audit) log.info(`  ${line}`);
  }
  for (const f of result.files) log.ok(`${relative(f.path)}${args.dryRun ? " (dry run: not written)" : f.sealed ? " (sealed)" : f.changed ? " (written)" : " (unchanged)"}`);
}

if (process.argv[1]?.endsWith("30_process_week.mjs")) {
  main();
}
