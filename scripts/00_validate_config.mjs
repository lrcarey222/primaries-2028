#!/usr/bin/env node
/* ============================================================================
   00 — validate every config and every league record that is a scoring input.
   ----------------------------------------------------------------------------
   Shape validation, then the cross-field checks within each file, then the
   cross-FILE checks (the market sources named in scoring.yml against
   sources.yml; the roster rules against the parties; the H2H bonus against
   the points precision; the calendar: claim deadline at or before each lock, the trade
   deadline a lock, the calendar past both conventions, k <= 99).

   League records (docs/design.md section 14), because each is an INPUT to
   scoring and a malformed one must stop the pipeline:

     roster.yml        the team register (lib/roster.js)
     draft.yml         the auction draft (config/schema/draft.schema.js, then
                       lib/auction_draft.js replayDraft against the sealed
                       draft-pool lock: every nominator, sale and the end)
     results.yml       nominees and contests (config/schema/results.schema.js,
                       with the sealed locks' snapshots for the append-only rules)
     overrides.yml     the Chair's rulings (keyed by target.week)
     vetoes.yml        the Chair's trade vetoes (lib/trades.js checkVetoes)
     aliases.yml       candidate identities
     claims/, trades/  the filed waiver claims and accepted trades (shape)

   Exit 1 on any error. Warnings are printed and do not fail. Every other
   script in the pipeline runs validateAll() first. `npm run check` runs this
   and the tests.
   ============================================================================ */
import { join } from "node:path";
import { validate } from "../lib/schema.js";
import { buildWeeks, buildEvents, draftWindow, tradeDeadlineLock, weekTag, MAX_WEEK } from "../lib/calendar.js";
import { loadConfigs, readYamlIfExists, exists, paths, log, listSealedRecords, listFiles } from "./lib/io.js";
import { modeBanner } from "./lib/env.js";

import * as leagueSchema from "../config/schema/league.schema.js";
import * as scoringSchema from "../config/schema/scoring.schema.js";
import * as sourcesSchema from "../config/schema/sources.schema.js";
import * as overridesSchema from "../config/schema/overrides.schema.js";
import * as resultsSchema from "../config/schema/results.schema.js";
import * as firebaseSchema from "../config/schema/firebase.schema.js";
import * as draftSchema from "../config/schema/draft.schema.js";
import { claimsFileSchema, tradeFileSchema, vetoesSchema, termsOf } from "../config/schema/moves.schema.js";
import { aliasesSchema, checkAliases } from "../lib/aliases.js";
import { rosterSchema, checkRoster, registeredTeams } from "../lib/roster.js";
import { candidatePool } from "../lib/season.js";
import { checkVetoes } from "../lib/trades.js";
import { loadSeason, resultsContext, chairTeamOf, sealedInputIssues, draftReplay } from "./lib/league.js";

/**
 * From the league's sealed records (IO): the candidate ids in the price locks
 * (the contests' plausibility warnings), what each price lock saw of
 * league/results.yml (the append-only rules), and the draft-pool lock.
 */
function leagueRecords(cfg, dir) {
  const loaded = loadSeason(cfg, { dir });
  return {
    pool: candidatePool(loaded.locks).map((c) => c.id),
    snapshots: Object.fromEntries(Object.entries(loaded.locks).map(([k, l]) => [k, l.contest_revisions ?? null])),
    nomineeSnapshots: Object.fromEntries(Object.entries(loaded.locks).map(([k, l]) => [k, l.nominees ?? null])),
    draftLock: loaded.draftLock ?? null,
    lock0: Boolean(loaded.locks[0]),
  };
}

/** Validate one YAML record against a schema, then its cross-checks. */
function checkFile({ errors, warnings, label, doc, schema, cross }) {
  const r = validate(schema, doc, { label });
  if (!r.ok) {
    errors.push(...r.errors.map((e) => `${label}: ${e.path || "(root)"} ${e.message}`));
    return false;
  }
  if (cross) {
    const c = cross(doc);
    errors.push(...(c.errors ?? []).map((m) => `${label}: ${m}`));
    warnings.push(...(c.warnings ?? []).map((m) => `${label}: ${m}`));
  }
  return true;
}

/** The points units a ruling's value is checked against (config/schema/overrides.schema.js crossChecks). */
export const overrideUnits = (cfg) => ({ points: cfg?.scoring?.points ?? null, tick: cfg?.scoring?.market?.price_precision ?? null });

/**
 * league/ records that are inputs to scoring or identity.
 * @param {object} [opts] { dir: league directory (default league/), cfg (for the draft,
 *   vetoes and calendar checks), the resultsContext() fields (parties, status, delegates,
 *   firstLockDate, lastLockDate, events, plausibility, pool), snapshots and
 *   nomineeSnapshots (the sealed locks' views of league/results.yml), maxTeams,
 *   draftLock (the sealed draft-pool lock record), lock0 (lock 0 is sealed) }
 */
export function validateLeagueRecords(opts = {}) {
  const errors = [];
  const warnings = [];
  const at = (...f) => (opts.dir ? join(opts.dir, ...f) : paths.league(...f));
  const label = (f) => `league/${f}`;

  const overrides = readYamlIfExists(at("overrides.yml"));
  if (overrides === undefined) warnings.push("league/overrides.yml: missing — rulings have nowhere to go");
  else checkFile({ errors, warnings, label: label("overrides.yml"), doc: overrides, schema: overridesSchema.schema, cross: (d) => overridesSchema.crossChecks(d, overrideUnits(opts.cfg)) });

  const results = readYamlIfExists(at("results.yml"));
  if (results !== undefined) {
    checkFile({
      errors, warnings, label: label("results.yml"), doc: results, schema: resultsSchema.schema,
      cross: (d) => resultsSchema.crossChecks(d, {
        parties: opts.parties, status: opts.status, delegates: opts.delegates, firstLockDate: opts.firstLockDate,
        lastLockDate: opts.lastLockDate, events: opts.events, plausibility: opts.plausibility, pool: opts.pool,
        snapshots: opts.snapshots, nomineeSnapshots: opts.nomineeSnapshots,
      }),
    });
  }

  const aliases = readYamlIfExists(at("aliases.yml"));
  if (aliases !== undefined) checkFile({ errors, warnings, label: label("aliases.yml"), doc: aliases, schema: aliasesSchema, cross: (d) => checkAliases(d) });

  const register = readYamlIfExists(at("roster.yml"));
  let teams = [];
  if (register !== undefined && checkFile({
    errors, warnings, label: label("roster.yml"), doc: register, schema: rosterSchema, cross: (d) => checkRoster(d, { maxTeams: opts.maxTeams }),
  })) teams = registeredTeams(register).map((t) => t.id);

  const cfg = opts.cfg;
  const chairTeam = cfg ? chairTeamOf(cfg) : null;
  if (chairTeam !== null && register !== undefined && teams.length && !teams.includes(chairTeam))
    errors.push(`config/firebase.yml chair_team ${chairTeam} is not a team in league/roster.yml`);
  const draft = readYamlIfExists(at("draft.yml"));
  if (draft !== undefined && checkFile({ errors, warnings, label: label("draft.yml"), doc: draft, schema: draftSchema.schema }) && cfg) {
    if (!opts.draftLock) {
      if ((draft.nominations ?? []).length) errors.push("league/draft.yml records nominations, but the draft-pool lock (league/prices/draft.yml) is not sealed");
    } else {
      const c = draftReplay({
        cfg, draft, teams: teams.map((id) => ({ id })), draftLock: opts.draftLock, requireComplete: Boolean(opts.lock0),
      });
      if (c) {
        errors.push(...c.errors.map((m) => `league/draft.yml: ${m}`));
        warnings.push(...c.warnings.map((m) => `league/draft.yml: ${m}`));
      }
    }
  }

  const vetoes = readYamlIfExists(at("vetoes.yml"));
  if (vetoes !== undefined && checkFile({ errors, warnings, label: label("vetoes.yml"), doc: vetoes, schema: vetoesSchema }) && cfg) {
    const weeks = buildWeeks(cfg.league.calendar);
    const c = checkVetoes(vetoes.vetoes ?? [], { weeks, trades: filedTrades(at), chairTeam });
    errors.push(...c.errors.map((m) => `league/vetoes.yml: ${m}`));
    warnings.push(...c.warnings.map((m) => `league/vetoes.yml: ${m}`));
  }

  for (const { path, name, doc } of filedMoves(at, "claims")) {
    const v = validate(claimsFileSchema, doc, { label: name });
    if (!v.ok) errors.push(...v.errors.map((e) => `${name}: ${e.path || "(root)"} ${e.message}`));
    else if (`${doc.team}.yml` !== path.split(/[\\/]/).pop()) errors.push(`${name}: the file is named for a different team than ${doc.team}`);
  }
  for (const { name, doc } of filedMoves(at, "trades")) {
    const v = validate(tradeFileSchema, doc, { label: name });
    if (!v.ok) errors.push(...v.errors.map((e) => `${name}: ${e.path || "(root)"} ${e.message}`));
  }
  // A sealed run's inputs never change afterwards (meta.inputs_sha256, meta.prices_sha256).
  if (cfg) {
    const dir = opts.dir ?? undefined;
    const loaded = loadSeason(cfg, { dir });
    if (Object.keys(loaded.transactions).length)
      errors.push(...sealedInputIssues({ cfg, ctx: { loaded, weeks: buildWeeks(cfg.league.calendar), opts: { dir } } }));
  }
  return { errors, warnings };
}

/** Every filed claims/ or trades/ file: [{path, name, doc}]. */
function filedMoves(at, sub) {
  const out = [];
  for (let k = 1; k <= MAX_WEEK; k++) {
    const tag = weekTag(k);
    const dir = at(sub, tag);
    if (!exists(dir)) continue;
    for (const n of listFiles(dir, { extension: ".yml" })) {
      out.push({ path: join(dir, n), name: `league/${sub}/${tag}/${n}`, doc: readYamlIfExists(join(dir, n)) });
    }
  }
  return out;
}

/** The accepted trades on file, as {id, week, from, to}, for the veto checks. */
function filedTrades(at) {
  return filedMoves(at, "trades").map(({ doc }) => {
    const t = termsOf(doc ?? {});
    return { id: t.id, week: t.week, from: t.from, to: t.to };
  });
}

/**
 * Validate the configs as a set.
 * @param {object} cfg        { league, scoring, sources, firebase } as loaded by loadConfigs()
 * @param {object} [artefacts] which league/ artefacts exist; read from disk if omitted
 */
export function validateAll(cfg, artefacts) {
  const errors = [];
  const warnings = [];

  const context = artefacts ?? {
    hasDraftPool: listSealedRecords().some((p) => p.path === "league/prices/draft.yml" && p.hasRecord),
    hasPriceLocks: listSealedRecords().some((p) => p.path.startsWith("league/prices/week-") && p.hasRecord),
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
  // Cross-field checks assume well-shaped objects, so they are skipped when any
  // file failed shape validation (a cascade of secondary errors helps nobody).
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
  const weeks = buildWeeks(cfg.league.calendar);
  const d = draftWindow(cfg.league.calendar);
  const deadline = tradeDeadlineLock(weeks);
  lines.push(`  draft: signups close ${d.signup_deadline}, pool lock ${d.pool_lock}, recorded by ${d.held_by} [${d.status}]`);
  const show = (w, what) => lines.push(`  lock ${String(w.k).padStart(2)} ${w.lock_date}  claims close ${w.claim_deadline ?? "—"}  ${what}`);
  if (weeks.length) show(weeks[0], "opening prices (scores nothing)");
  if (weeks.length > 1) show(weeks[1], "week 1 scored; first trades and waivers");
  if (deadline) show(deadline, "trade deadline (last lock processing trades)");
  if (weeks.length) show(weeks[weeks.length - 1], `last lock in the calendar (${weeks.length} locks)`);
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
  let recordResult = { errors: [], warnings: [] };
  if (!configResult.errors.length) {
    const records = leagueRecords(cfg);
    recordResult = validateLeagueRecords({
      ...resultsContext(cfg, { pool: records.pool }), ...records, cfg, maxTeams: cfg.league.teams.max,
    });
  }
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
