#!/usr/bin/env node
/* ============================================================================
   34 — propose league/roster.yml (team register) entries from the Firebase signups.
   ----------------------------------------------------------------------------
   usage: node scripts/34_pull_teams.mjs [--file=<console export.json>] [--write]

   docs/design.md section 15. Before calendar.draft.signup_deadline each manager
   signs in on My Team and claims a team id and a display name
   (/<root>/signups/<uid> and /<root>/team_ids/<team>; the rules make both
   write-once). This script reads those signups and proposes the matching
   register entries (lib/roster.js proposeRoster), earliest first by server time,
   up to teams.max (8). The league needs at least teams.min (6) for the auction
   draft (design section 5): fewer is reported, and the draft refuses to run
   on it. The CHAIR CONFIRMS them by reviewing and committing
   league/roster.yml: nothing written to Firebase binds an identity until it is
   in git.

   The signups node is readable by verified (email-link) sign-ins only, so give either:
     --file=<export.json>   Realtime Database -> ⋮ -> Export JSON in the console, or
     FIREBASE_ID_TOKEN      an ID token of an email-link sign-in, with SKIP_LIVE_DATA=false.

   Without --write it prints the proposal; with --write it updates
   league/roster.yml (keeping its header comments) for the Chair to review.
   ============================================================================ */
import yaml from "js-yaml";
import { loadConfigs, paths, readTextIfExists, readYaml, writeTextAtomic, log, relative } from "./lib/io.js";
import { skipLiveData, firebaseIdToken } from "./lib/env.js";
import { firebaseGet, fromExport, movePaths } from "./lib/firebase.js";
import { proposeRoster, applyProposal, rosterSchema, checkRoster } from "../lib/roster.js";
import { validate } from "../lib/schema.js";

export function parseArgs(argv) {
  const out = { file: null, write: false };
  for (const a of argv) {
    const [k, ...rest] = a.replace(/^--/, "").split("=");
    if (k === "file") out.file = rest.join("=");
    else if (k === "write") out.write = true;
    else throw new Error(`unknown argument ${a}`);
  }
  return out;
}

/** The register file text: the existing header comments, then the document. */
export function rosterText(existingText, doc) {
  const header = [];
  for (const line of String(existingText ?? "").split("\n")) {
    if (line.startsWith("#") || (header.length && line.trim() === "" && !line.includes(":"))) header.push(line);
    else break;
  }
  const body = yaml.dump(doc, { lineWidth: -1, noRefs: true, sortKeys: false });
  return `${header.length ? `${header.join("\n").trimEnd()}\n` : ""}${body}`;
}

/** Read signups and team_ids, live or from an export. */
export async function fetchSignups({ firebaseCfg, exported, idToken, fetchImpl, userAgent }) {
  const p = movePaths(firebaseCfg.root);
  const get = (path) => (exported !== undefined
    ? Promise.resolve(fromExport(exported, path, firebaseCfg.root))
    : firebaseGet({ firebaseCfg, path, idToken, fetchImpl, userAgent }));
  return { signups: (await get(p.signups())) ?? {}, teamIds: (await get(p.teamIds())) ?? {} };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const cfg = loadConfigs();
  const fb = cfg.firebase;
  const exported = args.file ? readYaml(args.file) : undefined;
  if (exported === undefined) {
    if (!fb.enabled) {
      log.error("Firebase is disabled in config/firebase.yml. Pass --file=<console export> or enable it (docs/firebase-setup.md).");
      process.exit(1);
    }
    if (skipLiveData() || !firebaseIdToken()) {
      log.error("The signups node needs a signed-in reader: pass --file=<console export>, or set FIREBASE_ID_TOKEN with SKIP_LIVE_DATA=false.");
      process.exit(1);
    }
  }
  let signups;
  let teamIds;
  try {
    ({ signups, teamIds } = await fetchSignups({ firebaseCfg: fb, exported, idToken: firebaseIdToken(), userAgent: cfg.sources.defaults?.user_agent }));
  } catch (e) {
    log.error(e.message);
    process.exit(1);
  }
  const path = paths.league("roster.yml");
  const existingText = readTextIfExists(path);
  const rosterDoc = existingText ? yaml.load(existingText) : { version: 1, teams: [] };
  const proposal = proposeRoster({ signups, teamIds, rosterDoc, maxTeams: cfg.league.teams.max });

  log.heading(`Signups in Firebase: ${Object.keys(signups).length}`);
  for (const a of proposal.add) log.ok(`add   ${a.id}  uid ${a.uid}${a.name ? `  (${a.name})` : ""}`);
  for (const b of proposal.bind) log.ok(`bind  ${b.id}  uid ${b.uid}  (already registered with no sign-in)`);
  for (const id of proposal.same) log.info(`  same  ${id}  already bound to the signing-up sign-in`);
  for (const p of proposal.problems) log.warn(p);
  if (!proposal.add.length && !proposal.bind.length) { log.info("Nothing to propose."); return; }

  const next = applyProposal(rosterDoc, proposal);
  const shape = validate(rosterSchema, next);
  const cross = checkRoster(next, { maxTeams: cfg.league.teams.max });
  if (!shape.ok || cross.errors.length) {
    for (const e of shape.errors) log.error(`${e.path} ${e.message}`);
    for (const e of cross.errors) log.error(e);
    log.error("the proposed register is not valid; nothing was written");
    process.exit(1);
  }
  const count = (next.teams ?? []).length;
  if (count < cfg.league.teams.min)
    log.warn(`${count} team(s) registered; the auction draft needs at least ${cfg.league.teams.min} (config/league.yml teams.min)`);
  const text = rosterText(existingText, next);
  if (!args.write) {
    log.info("\nProposed league/roster.yml (re-run with --write to write it, then review and commit):\n");
    log.info(text);
    return;
  }
  writeTextAtomic(path, text);
  log.ok(`wrote ${relative(path)}: review it, then commit it to confirm the teams`);
}

if (process.argv[1]?.endsWith("34_pull_teams.mjs")) {
  main().catch((e) => { log.error(e.stack ?? e.message); process.exit(1); });
}
