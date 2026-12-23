#!/usr/bin/env node
/* ============================================================================
   32 — the Chair files a waiver claim list or an accepted trade by hand.
   ----------------------------------------------------------------------------
   usage: node scripts/32_file_move.mjs --claims=<file.yml> [--at=YYYY-MM-DDTHH:MM] [--note=...] [--dry-run]
          node scripts/32_file_move.mjs --trade=<file.yml>  [--at=...] [--proposed-at=...] [--note=...] [--dry-run]

   docs/design.md sections 8, 9 and 15. The league runs with Firebase disabled:
   a team without a sign-in (uid: null in league/roster.yml) hands the Chair
   its claim list ({week, team, claims}, the canonical block My Team
   shows; a claim's drop is null when the roster has room), or
   both sides of a trade confirm its terms ({id, week, from, to, from_gives,
   to_gives}). The Chair files it here, at the time it was handed over (--at,
   league time; default now). The SAME rules as scripts/33_pull_moves.mjs apply
   (scripts/lib/moves.js planFile): the shape, the register, the claim window
   (after lock k-1, by lock k's claim deadline), the trade deadline, and "the
   last submission counts, whichever path it took".

   Writes league/claims/week-NN/<team>.yml or league/trades/week-NN/<id>.yml.
   Idempotent. Exit 1 when the filing is refused.
   ============================================================================ */
import yaml from "js-yaml";
import { readFileSync } from "node:fs";
import { loadConfigs, writeTextAtomic, relative, log } from "./lib/io.js";
import { buildWeeks, formatCivil } from "../lib/calendar.js";
import { planFile } from "./lib/moves.js";
import { loadRegister, civilNow, LEAGUE_DIR } from "./lib/league.js";

export function parseArgs(argv) {
  const out = { claims: null, trade: null, at: null, proposedAt: null, note: null, dryRun: false };
  for (const a of argv) {
    const [k, ...rest] = a.replace(/^--/, "").split("=");
    const v = rest.join("=");
    if (k === "claims") out.claims = v;
    else if (k === "trade") out.trade = v;
    else if (k === "at") out.at = v;
    else if (k === "proposed-at") out.proposedAt = v;
    else if (k === "note") out.note = v;
    else if (k === "dry-run") out.dryRun = true;
    else throw new Error(`unknown argument ${a}`);
  }
  if (Boolean(out.claims) === Boolean(out.trade)) throw new Error("pass exactly one of --claims=<file> or --trade=<file>");
  return out;
}

/**
 * Plan (and unless dryRun, write) a hand filing.
 * @param {object} args { cfg, dir, kind: "claims"|"trade", raw, at, proposedAt, note, write }
 * @returns {object} planFile()'s result
 */
export function fileMove({ cfg = loadConfigs(), dir = LEAGUE_DIR, kind, raw, at, proposedAt, note, write = true }) {
  const plan = planFile({
    kind, raw, at, proposedAt, serverAt: null, source: "chair", note,
    register: loadRegister({ dir }), weeks: buildWeeks(cfg.league.calendar), timeZone: cfg.league.calendar.timezone, dir,
    limits: { waivers: cfg.scoring.waivers, trades: cfg.scoring.trades, draft: cfg.scoring.draft },
  });
  if (plan.ok && plan.action === "write" && write) writeTextAtomic(plan.path, plan.text);
  return plan;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const cfg = loadConfigs();
  const kind = args.claims ? "claims" : "trade";
  const raw = yaml.load(readFileSync(args.claims ?? args.trade, "utf8"));
  const at = args.at ?? formatCivil(civilNow(cfg.league.calendar.timezone));
  const plan = fileMove({ cfg, kind, raw, at, proposedAt: args.proposedAt ?? undefined, note: args.note ?? undefined, write: !args.dryRun });
  plan.warnings.forEach((w) => log.warn(w));
  if (!plan.ok) {
    plan.errors.forEach((e) => log.error(e));
    process.exit(1);
  }
  log.ok(`${relative(plan.path)}: ${plan.action === "write" ? (args.dryRun ? "would write" : "written") : "unchanged (already on file)"}`);
}

if (process.argv[1]?.endsWith("32_file_move.mjs")) {
  main();
}
