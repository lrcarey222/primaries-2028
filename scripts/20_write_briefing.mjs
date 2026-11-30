#!/usr/bin/env node
/* ============================================================================
   20 — The Floor Report, weekly.
   ----------------------------------------------------------------------------
   usage: node scripts/20_write_briefing.mjs [--now=YYYY-MM-DDTHH:MM] [--force] [--dry-run]

   Keyed by ballot window: the report for week K of ballot NN is
   league/briefings/ballot-NN-wK.md. It gossips about the delegates' decisions
   in the window (the current ballot's auction and ledger, and the one before),
   and every figure cites a ledger row or a ballot row (lib/briefing.js).

   NOTHING ELSE DEPENDS ON THIS. No ANTHROPIC_API_KEY, a failed call, or a report
   that fails validation means no report that week: the reason is logged and
   the script exits 0. A report is never "fixed up" and published anyway.
   An existing report is not overwritten without --force.
   ============================================================================ */
import { join } from "node:path";
import { loadConfigs, readYamlIfExists, writeTextAtomic, exists, paths, relative, log } from "./lib/io.js";
import { validateAll } from "./00_validate_config.mjs";
import { civilNow } from "./22_current_ballot.mjs";
import { modeBanner } from "./lib/env.js";
import { writeText, makeClient } from "./lib/anthropic.js";
import { buildBallots, currentBallot, parseCivil, daysBetween, formatCivil, ballotTag } from "../lib/calendar.js";
import {
  FLOOR_REPORT_SYSTEM, buildReportPrompt, citableRows, derivedFacts, validateFloorReport,
  renderReportMarkdown, ballotNotes,
} from "../lib/briefing.js";

const DAYS_PER_WEEK = 7;
const MAX_GAPS_IN_PROMPT = 10;

export const reportPath = (leagueDir, ballot, week) => join(leagueDir, "briefings", `ballot-${ballotTag(ballot)}-w${week}.md`);

/** Ledger rows from a league/ledger/ballot-NN.yml, whatever its top-level key. */
export function ledgerRowsOf(doc) {
  if (!doc) return [];
  if (Array.isArray(doc)) return doc;
  return doc.rows ?? doc.ledger ?? doc.entries ?? [];
}

/** Calendar years the season spans: its ballots' lock years and league.season. */
export function seasonYears(league, ballots) {
  const years = new Set([Number(league.league.season)]);
  for (const b of ballots) years.add(parseCivil(b.lock_date).y);
  return [...years].sort();
}

/**
 * Gather everything the report needs. Pure apart from reading league files.
 * Returns {status: "ready", ...} or {status: "skipped", reason}.
 */
export function planFloorReport({ configs, now, leagueDir = paths.league() }) {
  const ballots = buildBallots(configs.league.calendar);
  const t = typeof now === "string" ? parseCivil(now) : now;
  const { ballot } = currentBallot(ballots, t);
  if (!ballot) return { status: "skipped", reason: "pre-season: no ballot window is open" };

  const week = Math.floor(daysBetween(parseCivil(ballot.locks_at), t) / DAYS_PER_WEEK) + 1;
  const window = [ballot.ballot - 1, ballot.ballot].filter((n) => n >= 1);
  const ballotDocs = window
    .map((n) => readYamlIfExists(join(leagueDir, "ballots", `ballot-${ballotTag(n)}.yml`)))
    .filter(Boolean);
  const ledgerRows = window.flatMap((n) => ledgerRowsOf(readYamlIfExists(join(leagueDir, "ledger", `ballot-${ballotTag(n)}.yml`))));

  if (ballotDocs.length === 0 && ledgerRows.length === 0)
    return { status: "skipped", reason: `no resolved ballot or ledger in the window of ballot ${ballot.ballot} yet` };

  const managers = [...new Set([
    ...ballotDocs.flatMap((d) => (d.managers ?? []).map((m) => m.id)),
    ...ledgerRows.map((r) => r.manager).filter((m) => m && m !== "_"),
  ])].sort();

  const rows = citableRows({ ledgerRows, ballots: ballotDocs });
  const derived = derivedFacts({
    ballotNumbers: ballots.map((b) => b.ballot),
    years: seasonYears(configs.league, ballots),
    week,
    managers,
    ballots: ballotDocs,
    ledgerRows,
  });
  const words = configs.scoring.briefing.weekly_words;
  const prompt = buildReportPrompt({
    ballot, week, rows, notes: ballotNotes(ballotDocs), derived, words, maxGaps: MAX_GAPS_IN_PROMPT,
  });
  return { status: "ready", ballot, week, rows, derived, words, prompt, path: reportPath(leagueDir, ballot.ballot, week) };
}

/**
 * Plan, write, validate, publish. Never throws for a model problem.
 * @returns {{status: "written"|"skipped"|"rejected", reason?, path?, violations?}}
 */
export async function runFloorReport({ configs, now, leagueDir = paths.league(), client, force = false, dryRun = false, generatedAt }) {
  const plan = planFloorReport({ configs, now, leagueDir });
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

  writeTextAtomic(plan.path, renderReportMarkdown({
    ballot: plan.ballot, week: plan.week, text: reply.text, generatedAt, model: llm.model,
  }));
  return { status: "written", path: plan.path, words: checked.words, citations: checked.citations.length };
}

async function main() {
  const args = process.argv.slice(2);
  const nowArg = args.find((a) => a.startsWith("--now="))?.split("=")[1];
  const configs = loadConfigs();
  log.info(`superdelegates: the Floor Report | ${modeBanner()}`);

  const { errors } = validateAll(configs);
  if (errors.length) {
    errors.forEach((e) => log.error(e));
    process.exit(1);
  }

  const now = nowArg ?? formatCivil(civilNow(configs.league.calendar.timezone));
  const result = await runFloorReport({
    configs, now, force: args.includes("--force"), dryRun: args.includes("--dry-run"), generatedAt: now,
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
