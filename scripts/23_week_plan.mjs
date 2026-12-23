#!/usr/bin/env node
/* ============================================================================
   23 — what should the weekly run do now? (.github/workflows/week.yml)
   ----------------------------------------------------------------------------
   usage: node scripts/23_week_plan.mjs [--week=N | --draft] [--now=YYYY-MM-DDTHH:MM]

   Prints one JSON line for the workflow to branch on:

     {"mode": "draft" | "week" | "none", "week": N | null, "seal": true | false,
      "process": P | null, "pull": true | false, "reason": "..."}

     mode draft   seal (if not sealed yet) the draft-pool lock, league/prices/draft.yml
     mode week    seal lock N's price record when seal is true, then run the
                  derived steps (pull, score, process) for lock P. P is N unless
                  an EARLIER sealed lock never finished its run: that one is
                  processed first, so a failed run can never wedge the season
                  behind a newer seal. pull: whether to pull lock P's claims and
                  trades from Firebase first (a lock >= 1 whose run is not sealed
                  yet and that is before the season's final lock)
     mode none    nothing is due

   Without --week/--draft it works it out (lock times come from the civil
   calendar in config/league.yml, never from the cron):
     1. the draft-pool lock has passed and league/prices/draft.yml is missing
        -> draft;
     2. a weekly lock has passed and is not sealed (scripts/22_current_week.mjs
        `due`, the earliest such lock) -> week N, seal; P is the earliest
        unfinished lock (3) if there is one, else N;
     3. the EARLIEST sealed lock that never finished its run (lock 0 without
        league/rosters/week-01.yml, lock N >= 1 before the final lock without
        the sealed league/transactions/week-NN.yml) -> week N, no seal;
     4. the season's final lock is sealed but not scored -> week F, no seal;
     5. otherwise none.
   THE SEASON'S END. Once the sealed price records show every party settled
   (lib/settlement.js settlementLocks, the rule lib/season.js scores by), the
   final lock F is the last settlement lock: no lock after F is ever sealed or
   planned, and lock F itself processes no trades or waivers.
   One lock is sealed per run; a backlog is cleared earliest first.
   ============================================================================ */
import { existsSync } from "node:fs";
import { loadConfigs } from "./lib/io.js";
import { draftWindow, formatCivil, parseCivil, compareCivil } from "../lib/calendar.js";
import { report } from "./22_current_week.mjs";
import { recordedWeeks, pricePath, rostersPath, transactionsPath, ledgerPath, civilNow, LEAGUE_DIR } from "./lib/league.js";
import { readYamlIfExists } from "./lib/io.js";
import { settlementLocks } from "../lib/settlement.js";

/**
 * The season's final lock from the sealed price records: the last party's
 * settlement lock once every party has settled, else null.
 * @param {object} args { league, sealed: sealed lock indexes, opts }
 */
export function finalLockOf({ league, sealed, opts }) {
  const locks = {};
  for (const k of sealed) {
    let doc;
    try { doc = readYamlIfExists(pricePath(k, opts)); } catch { doc = undefined; }
    locks[k] = { parties: doc?.meta?.parties ?? null };
  }
  const settled = settlementLocks(locks);
  const parties = league.parties ?? [];
  if (!parties.length || !parties.every((p) => settled[p])) return null;
  return Math.max(...parties.map((p) => settled[p].k));
}

export function parseArgs(argv) {
  const out = { week: null, draft: false, now: null };
  for (const a of argv) {
    const [k, ...rest] = a.replace(/^--/, "").split("=");
    const v = rest.join("=");
    if (k === "week") { if (v !== "") out.week = Number(v); }
    else if (k === "draft") out.draft = true;
    else if (k === "now") out.now = v;
    else throw new Error(`unknown argument ${a}`);
  }
  if (out.week !== null && (!Number.isInteger(out.week) || out.week < 0)) throw new Error("--week=N must be a whole number >= 0");
  if (out.draft && out.week !== null) throw new Error("pass --week=N or --draft, not both");
  return out;
}

/**
 * The plan for one run.
 * @param {object} args { league: config/league.yml, now: civil string, dir: the league directory,
 *                        week: an explicit lock or null, draft: true for the draft-pool lock }
 */
export function weekPlan({ league, now, dir = LEAGUE_DIR, week = null, draft = false }) {
  const opts = { dir };
  const has = (p) => existsSync(p);
  const sealed = recordedWeeks("prices", opts);
  const finalLock = finalLockOf({ league, sealed, opts });
  const before = (k) => finalLock === null || k < finalLock;
  const pullFor = (k) => k >= 1 && before(k) && !has(transactionsPath(k, opts));
  const weekly = (k, seal, reason, process = k) => ({ mode: "week", week: k, seal, process, pull: pullFor(process), reason });
  if (draft) return { mode: "draft", week: null, seal: !has(pricePath("draft", opts)), process: null, pull: false, reason: "asked for the draft-pool lock" };
  if (week !== null) return weekly(week, !has(pricePath(week, opts)), `asked for lock ${week}`);

  const dw = draftWindow(league.calendar);
  if (dw && compareCivil(parseCivil(now), parseCivil(dw.pool_locks_at)) >= 0 && !has(pricePath("draft", opts)))
    return { mode: "draft", week: null, seal: true, process: null, pull: false, reason: `the draft-pool lock (${dw.pool_lock}) has passed and is not sealed` };

  // The earliest sealed lock whose run never finished (ascending scan).
  let unfinished = null;
  let why = null;
  for (const k of sealed) {
    if (finalLock !== null && k >= finalLock) break;
    if (k === 0 && !has(rostersPath(1, opts))) { unfinished = 0; why = "lock 0 is sealed but the week-1 rosters were never written"; break; }
    if (k >= 1 && !has(transactionsPath(k, opts))) { unfinished = k; why = `lock ${k} is sealed but its transactions were never processed`; break; }
  }

  const r = report({ league, now, sealed });
  const due = r.due !== null && (finalLock === null || r.due <= finalLock) ? r.due : null; // never a lock after the final one
  if (due !== null) {
    const process = unfinished ?? due;
    return weekly(due, true, `lock ${due} has passed and is not sealed${process !== due ? `; ${why}, so lock ${process} is processed first` : ""}`, process);
  }
  if (unfinished !== null) return weekly(unfinished, false, why);
  if (finalLock !== null && !has(ledgerPath(finalLock, opts)))
    return weekly(finalLock, false, `lock ${finalLock} is the season's final lock and is sealed but not scored`);
  return {
    mode: "none", week: null, seal: false, process: null, pull: false,
    reason: finalLock !== null ? `the season ended at lock ${finalLock} (every party has settled)` : "nothing is due",
  };
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const { league } = loadConfigs();
  const now = args.now ?? formatCivil(civilNow(league.calendar.timezone));
  console.log(JSON.stringify(weekPlan({ league, now, week: args.week, draft: args.draft })));
}

if (process.argv[1]?.endsWith("23_week_plan.mjs")) {
  main();
}
