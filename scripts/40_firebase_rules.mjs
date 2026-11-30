#!/usr/bin/env node
/* ============================================================================
   40 — generate the Firebase Realtime Database security rules.
   ----------------------------------------------------------------------------
   usage: node scripts/40_firebase_rules.mjs        (npm run firebase-rules)

   Writes firebase/database.rules.json from config/firebase.yml (root) and the
   calendar in config/league.yml, with lib/firebase_rules.js doing the work. Every
   deadline in the rules is an epoch-millisecond instant converted from the civil
   America/New_York time by lib/calendar.js, so daylight saving is right.

   The Chair pastes the file into the Firebase console (Realtime Database ->
   Rules -> Publish) after any calendar change. tests/unit/generated-fresh.test.mjs
   fails if the committed file is stale, and `npm run build` regenerates it.
   ============================================================================ */
import { loadConfigs, writeTextAtomic, paths, relative, log } from "./lib/io.js";
import { validateAll } from "./00_validate_config.mjs";
import { buildBallots } from "../lib/calendar.js";
import { buildDatabaseRules, renderDatabaseRules, ballotInstants } from "../lib/firebase_rules.js";

export const RULES_PATH = () => paths.firebase("database.rules.json");

/** The rules text for a loaded config set. */
export function rulesText(cfg) {
  const ballots = buildBallots(cfg.league.calendar);
  return renderDatabaseRules(buildDatabaseRules({
    root: cfg.firebase.root,
    ballots,
    timeZone: cfg.league.calendar.timezone,
    maxBids: cfg.league.cards.max_bids,
  }));
}

function main() {
  const cfg = loadConfigs();
  const { errors } = validateAll(cfg);
  if (errors.length) {
    log.error("refusing to generate rules from invalid configs:");
    errors.forEach((e) => log.error(e));
    process.exit(1);
  }
  const out = RULES_PATH();
  writeTextAtomic(out, rulesText(cfg));
  const tz = cfg.league.calendar.timezone;
  const ballots = buildBallots(cfg.league.calendar);
  log.heading("Firebase rules");
  for (const b of ballots) {
    const t = ballotInstants(b, tz);
    log.info(`  ${t.key}  commit < ${new Date(t.commit_deadline).toISOString()}  reveal < ${new Date(t.reveal_deadline).toISOString()}  (${b.commit_deadline} / ${b.reveal_deadline} ${tz})`);
  }
  log.ok(`${relative(out)} (root /${cfg.firebase.root}, ${ballots.length} ballots${cfg.firebase.enabled ? "" : "; Firebase is disabled in config/firebase.yml"})`);
  log.info("Paste it into the Firebase console: Realtime Database -> Rules -> Publish (docs/firebase-setup.md).");
}

if (process.argv[1]?.endsWith("40_firebase_rules.mjs")) {
  main();
}
