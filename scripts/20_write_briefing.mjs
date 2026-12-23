#!/usr/bin/env node
/* ============================================================================
   20 — The Floor Report, weekly (docs/design.md section 17).
   ----------------------------------------------------------------------------
   usage: node scripts/20_write_briefing.mjs [--week=N] [--force] [--dry-run]

   Keyed by week: the report for week NN is league/briefings/week-NN.md, about
   the week just scored (league/ledger/week-NN.yml: moves, dividends,
   matchups) and the transactions processed at its lock
   (league/transactions/week-NN.yml: waiver claims and trades). Every figure
   cites a ledger or transaction row (lib/briefing.js). Without --week it
   reports on the latest scored week.

   NOTHING ELSE DEPENDS ON THIS. No ANTHROPIC_API_KEY, a failed call, or a report
   that fails validation means no report that week: the reason is logged and
   the script exits 0. A report is never "fixed up" and published anyway.
   An existing report is not overwritten without --force.
   ============================================================================ */
import { join } from "node:path";
import { loadConfigs, readYamlIfExists, writeTextAtomic, exists, paths, relative, log, listFiles } from "./lib/io.js";
import { validateAll } from "./00_validate_config.mjs";
import { civilNow } from "./22_current_week.mjs";
import { modeBanner } from "./lib/env.js";
import { writeText, makeClient } from "./lib/anthropic.js";
import { buildWeeks, parseCivil, formatCivil, weekTag, parseWeekTag } from "../lib/calendar.js";
import {
  FLOOR_REPORT_SYSTEM, buildReportPrompt, citableRows, derivedFacts, validateFloorReport,
  renderReportMarkdown, weekNotes,
} from "../lib/briefing.js";

const MAX_GAPS_IN_PROMPT = 10;

export const reportPath = (leagueDir, k) => join(leagueDir, "briefings", `${weekTag(k)}.md`);

/** Ledger rows from a league/ledger/week-NN.yml, whatever its top-level key. */
export function ledgerRowsOf(doc) {
  if (!doc) return [];
  if (Array.isArray(doc)) return doc;
  return doc.rows ?? doc.ledger ?? doc.entries ?? [];
}

/** Calendar years the season spans: its locks' years and league.season. */
export function seasonYears(league, weeks) {
  const years = new Set([Number(league.league.season)]);
  for (const w of weeks) years.add(parseCivil(w.lock_date).y);
  return [...years].sort();
}

/** The latest week with a ledger file in `leagueDir`, or null. */
export function latestScoredWeek(leagueDir) {
  const ks = listFiles(join(leagueDir, "ledger"), { extension: ".yml" }).map((n) => parseWeekTag(n.replace(/\.yml$/, ""))).filter((k) => k !== null);
  return ks.length ? Math.max(...ks) : null;
}

/**
 * Gather everything the report needs. Pure apart from reading league files.
 * Returns {status: "ready", ...} or {status: "skipped", reason}.
 */
export function planFloorReport({ configs, week = null, leagueDir = paths.league() }) {
  const weeks = buildWeeks(configs.league.calendar);
  const k = week ?? latestScoredWeek(leagueDir);
  if (k === null) return { status: "skipped", reason: "pre-season: no week has been scored yet" };
  const ledger = readYamlIfExists(join(leagueDir, "ledger", `${weekTag(k)}.yml`));
  if (!ledger) return { status: "skipped", reason: `week ${k} has not been scored yet (league/ledger/${weekTag(k)}.yml)` };
  const tx = readYamlIfExists(join(leagueDir, "transactions", `${weekTag(k)}.yml`));
  const transactions = tx ? [tx] : [];
  const ledgerRows = ledgerRowsOf(ledger);
  const teams = [...new Set(ledgerRows.map((r) => r.team).filter((t) => t && t !== "_"))].sort();

  const rows = citableRows({ ledgerRows, transactions });
  const derived = derivedFacts({
    weeks: weeks.filter((w) => w.k >= 1).map((w) => w.k),
    years: seasonYears(configs.league, weeks),
    teams,
    transactions,
    ledgerRows,
  });
  const words = configs.scoring.briefing.weekly_words;
  const prompt = buildReportPrompt({ week: k, rows, notes: weekNotes({ ledger, transactions }), derived, words, maxGaps: MAX_GAPS_IN_PROMPT });
  return { status: "ready", week: k, rows, derived, words, prompt, path: reportPath(leagueDir, k) };
}

/**
 * Plan, write, validate, publish. Never throws for a model problem.
 * @returns {{status: "written"|"skipped"|"rejected", reason?, path?, violations?}}
 */
export async function runFloorReport({ configs, week = null, leagueDir = paths.league(), client, force = false, dryRun = false, generatedAt }) {
  const plan = planFloorReport({ configs, week, leagueDir });
  if (plan.status !== "ready") return plan;
  if (exists(plan.path) && !force) return { status: "skipped", reason: `${relative(plan.path)} already exists (pass --force to rewrite)` };
  if (dryRun) return { status: "skipped", reason: "dry run", prompt: plan.prompt, path: plan.path };

  const llm = configs.scoring.briefing.llm;
  const api = client === undefined ? makeClient() : client;
  if (!api) return { status: "skipped", reason: "ANTHROPIC_API_KEY is not set: no Floor Report this week" };

  const reply = await writeText({
    llmConfig: llm, system: FLOOR_REPORT_SYSTEM, user: plan.prompt,
    maxTokens: configs.scoring.briefing.report_max_tokens, client: api,
  });
  if (!reply.ok) return { status: "skipped", reason: `the model call failed: ${reply.reason}` };

  const checked = validateFloorReport({ text: reply.text, rows: plan.rows, derived: plan.derived, words: plan.words });
  if (!checked.ok) return { status: "rejected", reason: "the report failed citation validation", violations: checked.violations };

  writeTextAtomic(plan.path, renderReportMarkdown({ week: plan.week, text: reply.text, generatedAt, model: llm.model }));
  return { status: "written", path: plan.path, words: checked.words, citations: checked.citations.length };
}

async function main() {
  const args = process.argv.slice(2);
  const weekArg = args.find((a) => a.startsWith("--week="))?.split("=")[1];
  const configs = loadConfigs();
  log.info(`superdelegates: the Floor Report | ${modeBanner()}`);

  const { errors } = validateAll(configs);
  if (errors.length) {
    errors.forEach((e) => log.error(e));
    process.exit(1);
  }

  const now = formatCivil(civilNow(configs.league.calendar.timezone));
  const result = await runFloorReport({
    configs, week: weekArg ? Number(weekArg) : null, force: args.includes("--force"), dryRun: args.includes("--dry-run"), generatedAt: now,
  });

  if (result.status === "written") {
    log.ok(`wrote ${relative(result.path)} (${result.words} words, ${result.citations} citations)`);
  } else if (result.status === "rejected") {
    log.warn(`no Floor Report this week: ${result.reason}`);
    for (const v of result.violations) log.warn(`  ${v.kind}: ${v.detail}${v.context ? ` [${v.context}]` : ""}`);
  } else {
    log.info(`no Floor Report: ${result.reason}`);
    if (result.prompt) log.info(`\n${result.prompt}`);
  }
  // Exit 0 in every case: nothing else in the league depends on this report.
}

if (process.argv[1]?.endsWith("20_write_briefing.mjs")) {
  main().catch((e) => {
    // Even an unexpected failure must not take a scheduled job down with it.
    log.error(`Floor Report failed unexpectedly: ${e.stack ?? e.message}`);
    process.exit(0);
  });
}
