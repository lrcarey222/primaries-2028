#!/usr/bin/env node
/* ============================================================================
   00 — validate every config.
   ----------------------------------------------------------------------------
   Shape validation, then the cross-field checks within each file, then the
   cross-FILE checks (the market sources named in scoring.yml against
   sources.yml; the holdings in league.yml against the economy in scoring.yml).
   league/overrides.yml is validated here too, because a ruling is an INPUT to
   scoring (GUARDRAIL 4) and a malformed one must stop the pipeline.

   Exit 1 on any error. Warnings are printed and do not fail — a warning is
   something the Chair should look at, not something that stops a run.

   Every other script in the pipeline runs validateAll() first. `npm run check`
   runs this and the tests.
   ============================================================================ */
import { validate } from "../lib/schema.js";
import { buildBallots, buildEvents } from "../lib/calendar.js";
import { loadConfigs, readYamlIfExists, exists, paths, log, listSealedRecords } from "./lib/io.js";
import { modeBanner } from "./lib/env.js";

import * as leagueSchema from "../config/schema/league.schema.js";
import * as scoringSchema from "../config/schema/scoring.schema.js";
import * as sourcesSchema from "../config/schema/sources.schema.js";
import * as overridesSchema from "../config/schema/overrides.schema.js";
import * as resultsSchema from "../config/schema/results.schema.js";
import * as firebaseSchema from "../config/schema/firebase.schema.js";
import { aliasesSchema, checkAliases } from "../lib/aliases.js";
import { rosterSchema, checkRoster } from "../lib/roster.js";
import { candidatePool } from "../lib/economy.js";
import { loadSeason, resultsContext } from "./lib/league.js";

/**
 * From the league's sealed records (IO): the candidate ids in the price locks
 * and ballot records (the contests' plausibility warnings) and what each price
 * lock saw of league/results.yml (the append-only rule on contest revisions).
 */
function leagueRecords() {
  const { ballots, locks } = loadSeason();
  return {
    pool: candidatePool({ ballots, locks }).map((c) => c.id),
    snapshots: Object.fromEntries(Object.entries(locks).map(([n, l]) => [n, l.contest_revisions ?? null])),
  };
}

/**
 * league/ records that are inputs to scoring or identity: overrides.yml (the
 * Chair's rulings), results.yml (the Roll Call's nominees and the contests'
 * delegate allocations, which pay delegate dividends) and aliases.yml
 * (candidate identities). A malformed one must stop the pipeline.
 * @param {object} [opts] { dir: league directory (default league/), parties, status,
 *   delegates (config/league.yml delegates, for the contests' party totals),
 *   firstLockDate (the First Ballot's lock day, for the early-contest warning),
 *   and for the contests' plausibility warnings: ballots (buildBallots), events
 *   (buildEvents; also the contests' event links and the early-state bonus
 *   rules, which are errors), plausibility (scoring results.plausibility), pool (candidate
 *   ids in the price locks and ballot records), and snapshots (each price
 *   lock's meta.contest_revisions, for the append-only rule) }
 */
export function validateLeagueRecords(opts = {}) {
  const errors = [];
  const warnings = [];
  const at = (f) => (opts.dir ? `${opts.dir}/${f}` : paths.league(f));

  const overrides = readYamlIfExists(at("overrides.yml"));
  if (overrides === undefined) {
    warnings.push("league/overrides.yml: missing — rulings have nowhere to go");
  } else {
    const result = validate(overridesSchema.schema, overrides, { label: "league/overrides.yml" });
    if (!result.ok) {
      errors.push(...result.errors.map((e) => `league/overrides.yml: ${e.path || "(root)"} ${e.message}`));
    } else {
      const cross = overridesSchema.crossChecks(overrides);
      errors.push(...cross.errors.map((m) => `league/overrides.yml: ${m}`));
      warnings.push(...cross.warnings.map((m) => `league/overrides.yml: ${m}`));
    }
  }

  const results = readYamlIfExists(at("results.yml"));
  if (results !== undefined) {
    const r = validate(resultsSchema.schema, results, { label: "league/results.yml" });
    if (!r.ok) errors.push(...r.errors.map((e) => `league/results.yml: ${e.path || "(root)"} ${e.message}`));
    else {
      const c = resultsSchema.crossChecks(results, {
        parties: opts.parties, status: opts.status, delegates: opts.delegates, firstLockDate: opts.firstLockDate,
        ballots: opts.ballots, events: opts.events, plausibility: opts.plausibility, pool: opts.pool, snapshots: opts.snapshots,
      });
      errors.push(...c.errors.map((m) => `league/results.yml: ${m}`));
      warnings.push(...c.warnings.map((m) => `league/results.yml: ${m}`));
    }
  }

  const aliases = readYamlIfExists(at("aliases.yml"));
  if (aliases !== undefined) {
    const r = validate(aliasesSchema, aliases, { label: "league/aliases.yml" });
    if (!r.ok) errors.push(...r.errors.map((e) => `league/aliases.yml: ${e.path || "(root)"} ${e.message}`));
    else {
      const c = checkAliases(aliases);
      errors.push(...c.errors.map((m) => `league/aliases.yml: ${m}`));
      warnings.push(...c.warnings.map((m) => `league/aliases.yml: ${m}`));
    }
  }

  const roster = readYamlIfExists(at("roster.yml"));
  if (roster !== undefined) {
    const r = validate(rosterSchema, roster, { label: "league/roster.yml" });
    if (!r.ok) errors.push(...r.errors.map((e) => `league/roster.yml: ${e.path || "(root)"} ${e.message}`));
    else {
      const c = checkRoster(roster, { maxManagers: opts.maxManagers });
      errors.push(...c.errors.map((m) => `league/roster.yml: ${m}`));
      warnings.push(...c.warnings.map((m) => `league/roster.yml: ${m}`));
    }
  }
  return { errors, warnings };
}

/**
 * Validate the three configs as a set.
 * @param {object} cfg        { league, scoring, sources, firebase } as loaded by loadConfigs().
 *                            firebase is optional here (a test may hand in only the
 *                            first three); loadConfigs() always reads it.
 * @param {object} [artefacts] which league/ artefacts exist; read from disk if omitted
 */
export function validateAll(cfg, artefacts) {
  const errors = [];
  const warnings = [];

  const context = artefacts ?? {
    hasPriceLocks: listSealedRecords().some((p) => p.path.startsWith("league/prices/") && p.hasRecord),
    hasResults: exists(paths.league("results.yml")),
  };

  const files = [
    { name: "config/league.yml", data: cfg.league, mod: leagueSchema, context: () => context },
    { name: "config/scoring.yml", data: cfg.scoring, mod: scoringSchema, context: () => ({ league: cfg.league }) },
    { name: "config/sources.yml", data: cfg.sources, mod: sourcesSchema, context: () => ({ scoring: cfg.scoring }) },
    ...(cfg.firebase === undefined ? [] : [{ name: "config/firebase.yml", data: cfg.firebase, mod: firebaseSchema, context: () => ({}) }]),
  ];

  const shapeOk = {};
  for (const f of files) {
    const result = validate(f.mod.schema, f.data, { label: f.name });
    shapeOk[f.name] = result.ok;
    if (!result.ok) {
      errors.push(...result.errors.map((e) =>
        `${f.name}: ${e.path || "(root)"} ${e.message}${e.got === undefined ? "" : ` (got: ${JSON.stringify(e.got)})`}`));
    }
  }
  // Cross-field checks assume well-shaped objects (including the files they look
  // across to), so they are skipped when any file failed shape validation —
  // otherwise they produce a cascade of confusing secondary errors.
  if (Object.values(shapeOk).every(Boolean)) {
    for (const f of files) {
      const cross = f.mod.crossChecks(f.data, f.context());
      errors.push(...cross.errors.map((m) => `${f.name}: ${m}`));
      warnings.push(...cross.warnings.map((m) => `${f.name}: ${m}`));
    }
  }

  return { errors, warnings };
}

function describeSeason(cfg) {
  const lines = [];
  for (const b of buildBallots(cfg.league.calendar)) {
    const closes = b.last_for.length ? `  <- last ballot for ${b.last_for.join(", ")}` : "";
    lines.push(
      `  ${String(b.ballot).padStart(2)}. ${b.label.padEnd(14)} lock ${b.price_lock}  commit ${b.commit_deadline}  ` +
        `reveal ${b.reveal_deadline}  [${b.status}]${closes}`,
    );
  }
  lines.push("");
  for (const e of buildEvents(cfg.league.calendar)) {
    const when = e.date ? `${e.date}${e.date_end ? ` to ${e.date_end}` : ""}` : "date TBD";
    lines.push(`      ${when.padEnd(24)} ${e.label} [${e.status}]${e.early ? " (early: early-state bonus)" : ""}`);
  }
  return lines;
}

function main() {
  log.info(`superdelegates config validation — ${modeBanner()}`);

  let cfg;
  try {
    cfg = loadConfigs();
  } catch (e) {
    log.error(e.message);
    process.exit(1);
  }

  const configResult = validateAll(cfg);
  const records = leagueRecords();
  const recordResult = validateLeagueRecords({
    ...resultsContext(cfg, { pool: records.pool }), snapshots: records.snapshots, maxManagers: cfg.league.managers?.max,
  });
  const errors = [...configResult.errors, ...recordResult.errors];
  const warnings = [...configResult.warnings, ...recordResult.warnings];

  if (errors.length === 0) {
    log.heading("Season");
    describeSeason(cfg).forEach((l) => log.info(l));
  }

  if (warnings.length) {
    log.heading(`Warnings (${warnings.length})`);
    warnings.forEach((w) => log.warn(w));
  }

  if (errors.length) {
    log.heading(`Errors (${errors.length})`);
    errors.forEach((e) => log.error(e));
    log.info("");
    process.exit(1);
  }

  log.heading("Result");
  log.ok(`${cfg.firebase === undefined ? 3 : 4} config files + league records valid${warnings.length ? `, ${warnings.length} warning(s)` : ""}`);
}

if (process.argv[1]?.endsWith("00_validate_config.mjs")) {
  main();
}
