#!/usr/bin/env node
/* ============================================================================
   40 — generate the Firebase Realtime Database security rules.
   ----------------------------------------------------------------------------
   usage: node scripts/40_firebase_rules.mjs        (npm run firebase-rules)

   Writes firebase/database.rules.json from config/firebase.yml (root,
   chair_team), the calendar in config/league.yml (the signup deadline and every
   weekly window) and config/scoring.yml (the length caps from waivers.max_claims
   and trades.max_per_side), with lib/firebase_rules.js doing the work. Every
   instant in the rules is epoch milliseconds converted from the civil
   America/New_York time by lib/calendar.js, so daylight saving is right.

   The Chair pastes the file into the Firebase console (Realtime Database ->
   Rules -> Publish) after any calendar or chair_team change.
   tests/unit/generated-fresh.test.mjs fails if the committed file is stale, and
   `npm run build` regenerates it.
   ============================================================================ */
import { loadConfigs, writeTextAtomic, paths, relative, log } from "./lib/io.js";
import { validateAll } from "./00_validate_config.mjs";
import { buildWeeks, draftWindow } from "../lib/calendar.js";
import { buildDatabaseRules, renderDatabaseRules, weekInstants, RULES_MAX_BYTES } from "../lib/firebase_rules.js";

export const RULES_PATH = () => paths.firebase("database.rules.json");

/** The arguments buildDatabaseRules takes, from a loaded config set. */
export function rulesInputs(cfg) {
  return {
    root: cfg.firebase.root,
    weeks: buildWeeks(cfg.league.calendar),
    draft: draftWindow(cfg.league.calendar),
    timeZone: cfg.league.calendar.timezone,
    waivers: cfg.scoring.waivers,
    trades: cfg.scoring.trades,
    chairTeam: cfg.firebase.chair_team ?? null,
  };
}

/** The rules text for a loaded config set. */
export function rulesText(cfg) {
  return renderDatabaseRules(buildDatabaseRules(rulesInputs(cfg)));
}

function main() {
  const cfg = loadConfigs();
  const { errors } = validateAll(cfg);
  if (errors.length) {
    log.error("refusing to generate rules from invalid configs:");
    errors.forEach((e) => log.error(e));
    process.exit(1);
  }
  const text = rulesText(cfg);
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes > RULES_MAX_BYTES) {
    log.error(`the rules are ${bytes} bytes, over Firebase's ${RULES_MAX_BYTES}-byte limit; nothing was written`);
    process.exit(1);
  }
  const out = RULES_PATH();
  writeTextAtomic(out, text);
  const inputs = rulesInputs(cfg);
  const tz = inputs.timeZone;
  const windows = inputs.weeks.map((w) => [w, weekInstants(w, tz)]).filter(([, t]) => t);
  const iso = (ms) => new Date(ms).toISOString();
  log.heading("Firebase rules");
  log.info(`  signups close ${inputs.draft.signup_deadline} ${tz}`);
  const show = (w, t) => log.info(`  ${t.key}  ${iso(t.opens)} to ${iso(t.deadline)}  (${w.opens_at} to ${w.claim_deadline} ${tz})${t.trades_open ? "" : "  waivers only"}`);
  for (const [w, t] of windows.slice(0, 3)) show(w, t); // literal-ok: a short sample, not the whole season
  if (windows.length > 3) log.info(`  ... ${windows.length - 3} more weekly windows`); // literal-ok: as above
  log.ok(`${relative(out)} (root /${inputs.root}, ${windows.length} weekly windows, ${windows.filter(([, t]) => t.trades_open).length} with trades, ` +
    `${inputs.chairTeam ? `Chair veto path for ${inputs.chairTeam}` : "no Chair veto path"}, ${bytes} bytes${cfg.firebase.enabled ? "" : "; Firebase is disabled in config/firebase.yml"})`);
  log.info("Paste it into the Firebase console: Realtime Database -> Rules -> Publish (docs/firebase-setup.md).");
}

if (process.argv[1]?.endsWith("40_firebase_rules.mjs")) {
  main();
}
