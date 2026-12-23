#!/usr/bin/env node
/* ============================================================================
   21 — build the site from the committed league records.
   ----------------------------------------------------------------------------
   usage: node scripts/21_build_site.mjs [--now=YYYY-MM-DDTHH:MM] [--out=DIR]

   Reads league/ through scripts/lib/league.js loadSeason() (the team register,
   the draft and the sealed draft-pool lock, every sealed weekly price lock and
   transaction run, the rosters derived from them, the published ledgers,
   results, overrides, vetoes), plus the accepted trades waiting for the next
   lock, the latest daily snapshot, the Floor Reports, generated/state.js,
   generated/wire.js and docs/rulebook.md. Renders every page with lib/site.js
   (pure) and writes site/*.html (or DIR/*.html with --out, plus copies of the
   stylesheets: site/theme.css, the shared CONVENTION theme, and site/site.css).

   Safe to run at any time, including pre-season with an empty league: every
   page has an empty state. A missing input is a blank (—) with a gap note,
   never a zero. The pages are static HTML with no external request. The one
   exception to "no script" is the auction board (site/draft.html, design
   section 5): once the draft-pool lock is sealed, and until lock 0 freezes the
   draft, it carries the board's data and its script — site/auction.js with the
   lib/ modules it imports (lib/auction_draft.js, lib/auction_board.js, ...),
   inlined in one <script type="module"> (auctionScript), so the page works
   opened straight from disk, with no server and no request.
   ============================================================================ */
import { mkdirSync, copyFileSync } from "node:fs";
import { join } from "node:path";
import yaml from "js-yaml";
import { loadConfigs, paths, readTextIfExists, writeTextAtomic, listFiles, log, relative } from "./lib/io.js";
import { buildWeeks, formatCivil } from "../lib/calendar.js";
import { buildPages, STYLESHEETS } from "../lib/site.js";
import { loadSeason, loadTrades, civilNow } from "./lib/league.js";
import { moduleOrder, transformModule } from "./25_bundle_team.mjs";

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

/** The auction board's browser entry point (hand-written; inlined into site/draft.html). */
export const AUCTION_ENTRY = "site/auction.js";

/**
 * The auction board's script: site/auction.js and every module it imports,
 * each as a function scope (scripts/25_bundle_team.mjs transformModule), in
 * dependency order, ready for one inline <script type="module">.
 * @param {(p: string) => string} read  repo-relative path -> source text
 */
export function auctionScript(read = (p) => readTextIfExists(join(paths.root, p))) {
  return moduleOrder(AUCTION_ENTRY, read).map((p) => transformModule(p, read(p))).join("\n\n");
}

/** Every input the pages need, read from disk. */
export function loadSiteInputs({
  cfg, leagueDir = paths.league(), statePath = paths.generated("state.js"), wirePath = paths.generated("wire.js"),
  rulebookPath = paths.docs("rulebook.md"),
}) {
  const at = (...p) => join(leagueDir, ...p);
  const opts = { dir: leagueDir };
  const loaded = loadSeason(cfg, opts);
  for (const s of loaded.seals) log.warn(`${s.path}: ${s.state}${s.message ? ` (${s.message})` : ""}`);
  const weeks = buildWeeks(cfg.league.calendar);
  const ledgers = Object.fromEntries(Object.entries(loaded.ledgers).filter(([, doc]) => doc));
  const scored = Math.max(0, ...Object.keys(ledgers).map(Number));
  const coming = scored + 1;
  const snapshots = listFiles(at("snapshots", "daily"), { extension: ".yml" }).filter((f) => /^\d{4}-\d{2}-\d{2}\.yml$/.test(f)).sort();
  const latestSnap = snapshots.length ? loadYaml(at("snapshots", "daily", snapshots[snapshots.length - 1])) : null;
  const briefings = listFiles(at("briefings"), { extension: ".md" })
    .filter((f) => /^week-\d{2}/.test(f))
    .map((f) => ({ name: f.replace(/\.md$/, ""), markdown: readTextIfExists(at("briefings", f)) }));
  return {
    cfg,
    weeks,
    teams: loaded.teams,
    draft: loaded.draft ?? null,
    draftLock: loaded.draftLock?.doc ?? null,
    draftLockSha: loaded.draftLock?.sha256 ?? null,
    locks: Object.fromEntries(Object.entries(loaded.lockRecords).map(([k, rec]) => [k, rec.doc])),
    rosters: loaded.rosters,
    transactions: loaded.transactions,
    ledgers,
    pending: weeks.some((w) => w.k === coming) ? loadTrades(coming, opts) : [],
    vetoes: loaded.vetoes ?? [],
    snapshot: latestSnap ?? null,
    state: readGeneratedModule(statePath, "STATE") ?? null,
    wire: readGeneratedModule(wirePath, "WIRE") ?? null,
    briefings,
    overrides: loaded.overrides ?? [],
    results: loaded.results ?? null,
    rulebook: readTextIfExists(rulebookPath) ?? "",
  };
}

/**
 * Build the site. Returns {outDir, pages: [filename]}.
 * @param {object} opts {cfg?, leagueDir?, statePath?, wirePath?, rulebookPath?, outDir?, now?, rehearsal?}
 */
export function buildSite(opts = {}) {
  const cfg = opts.cfg ?? loadConfigs();
  const tz = cfg.league.calendar.timezone;
  const now = opts.now ?? formatCivil(civilNow(tz));
  const outDir = opts.outDir ?? paths.site();
  const input = loadSiteInputs({ cfg, leagueDir: opts.leagueDir, statePath: opts.statePath, wirePath: opts.wirePath, rulebookPath: opts.rulebookPath });
  const pages = buildPages({ ...input, now, builtAt: now, rehearsal: Boolean(opts.rehearsal), auctionScript: auctionScript() });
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
