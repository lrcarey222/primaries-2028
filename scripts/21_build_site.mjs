#!/usr/bin/env node
/* ============================================================================
   21 — build the site from the committed league records.
   ----------------------------------------------------------------------------
   usage: node scripts/21_build_site.mjs [--now=YYYY-MM-DDTHH:MM] [--out=DIR]

   Reads league/ (ledger, ballots, prices, daily snapshots, briefings,
   overrides, results), generated/state.js and generated/wire.js, and
   docs/rulebook.md; renders every page with lib/site.js (pure); writes
   site/*.html (or DIR/*.html with --out, plus copies of the stylesheets:
   site/theme.css, the shared CONVENTION theme, and site/site.css).

   Safe to run at any time, including pre-season with an empty league: every
   page has an empty state. A missing input is a blank (—) with a gap note,
   never a zero. The pages are static HTML: no script, no external request.
   ============================================================================ */
import { mkdirSync, copyFileSync } from "node:fs";
import { join } from "node:path";
import yaml from "js-yaml";
import { loadConfigs, paths, readTextIfExists, writeTextAtomic, listFiles, log, relative } from "./lib/io.js";
import { buildBallots, formatCivil } from "../lib/calendar.js";
import { buildPages, STYLESHEETS } from "../lib/site.js";
import { civilNow } from "./22_current_ballot.mjs";

/**
 * Read a generated ES module of the form `export const NAME = <JSON>;` without
 * importing it (no module cache, works for any path). undefined if absent.
 */
export function readGeneratedModule(path, name) {
  const text = readTextIfExists(path);
  if (text === undefined) return undefined;
  const m = new RegExp(`export const ${name} = ([\\s\\S]*?);\\s*(?:export default[^\\n]*\\s*)?$`).exec(text);
  if (!m) throw new Error(`${relative(path)}: no \`export const ${name} = …;\``);
  return JSON.parse(m[1]);
}

const loadYaml = (full) => {
  const text = readTextIfExists(full);
  return text === undefined ? undefined : yaml.load(text);
};

/** Every input the pages need, read from disk. */
export function loadSiteInputs({ cfg, leagueDir = paths.league(), statePath = paths.generated("state.js"), wirePath = paths.generated("wire.js"), rulebookPath = paths.docs("rulebook.md") }) {
  const at = (...p) => join(leagueDir, ...p);
  const numbered = (sub) => Object.fromEntries(
    listFiles(at(sub), { extension: ".yml" })
      .map((f) => [/^ballot-(\d{2})\.yml$/.exec(f), f])
      .filter(([m]) => m)
      .map(([m, f]) => [Number(m[1]), loadYaml(at(sub, f))]),
  );
  const ledgers = listFiles(at("ledger"), { extension: ".yml" })
    .filter((f) => /^(ballot-\d{2}|roll-call)\.yml$/.test(f))
    .map((f) => ({ name: f, doc: loadYaml(at("ledger", f)) }));
  const snapshots = listFiles(at("snapshots", "daily"), { extension: ".yml" }).filter((f) => /^\d{4}-\d{2}-\d{2}\.yml$/.test(f)).sort();
  const latestSnap = snapshots.length ? loadYaml(at("snapshots", "daily", snapshots[snapshots.length - 1])) : null;
  const briefings = listFiles(at("briefings"), { extension: ".md" })
    .filter((f) => /^ballot-\d{2}/.test(f))
    .map((f) => ({ name: f.replace(/\.md$/, ""), markdown: readTextIfExists(at("briefings", f)) }));
  return {
    cfg,
    ballots: buildBallots(cfg.league.calendar),
    ledgers,
    records: numbered("ballots"),
    locks: numbered("prices"),
    snapshot: latestSnap ?? null,
    state: readGeneratedModule(statePath, "STATE") ?? null,
    wire: readGeneratedModule(wirePath, "WIRE") ?? null,
    briefings,
    overrides: loadYaml(at("overrides.yml"))?.overrides ?? [],
    results: loadYaml(at("results.yml")) ?? null,
    rulebook: readTextIfExists(rulebookPath) ?? "",
  };
}

/**
 * Build the site. Returns {outDir, pages: [filename]}.
 * @param {object} opts {cfg?, leagueDir?, statePath?, wirePath?, outDir?, now?, rehearsal?}
 */
export function buildSite(opts = {}) {
  const cfg = opts.cfg ?? loadConfigs();
  const tz = cfg.league.calendar.timezone;
  const now = opts.now ?? formatCivil(civilNow(tz));
  const outDir = opts.outDir ?? paths.site();
  const input = loadSiteInputs({ cfg, leagueDir: opts.leagueDir, statePath: opts.statePath, wirePath: opts.wirePath });
  const pages = buildPages({ ...input, now, builtAt: now, rehearsal: Boolean(opts.rehearsal) });
  mkdirSync(outDir, { recursive: true });
  for (const [name, html] of Object.entries(pages)) writeTextAtomic(join(outDir, name), html);
  if (outDir !== paths.site()) for (const css of STYLESHEETS) copyFileSync(paths.site(css), join(outDir, css));
  return { outDir, pages: Object.keys(pages) };
}

function main() {
  const args = Object.fromEntries(process.argv.slice(2).filter((a) => a.startsWith("--")).map((a) => {
    const [k, ...v] = a.slice(2).split("=");
    return [k, v.length ? v.join("=") : true];
  }));
  const r = buildSite({ now: typeof args.now === "string" ? args.now : undefined, outDir: typeof args.out === "string" ? args.out : undefined });
  log.heading("Site");
  for (const p of r.pages) log.ok(relative(join(r.outDir, p)));
}

if (process.argv[1]?.endsWith("21_build_site.mjs")) {
  try {
    main();
  } catch (e) {
    log.error(e.stack ?? e.message);
    process.exit(1);
  }
}

