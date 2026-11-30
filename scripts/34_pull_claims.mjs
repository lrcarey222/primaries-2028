#!/usr/bin/env node
/* ============================================================================
   34 — propose league/roster.yml entries from the delegates' Firebase claims.
   ----------------------------------------------------------------------------
   usage: node scripts/34_pull_claims.mjs [--file=<console export.json>] [--write]

   docs/design.md section 5. Before the First Ballot's commit deadline each
   delegate signs in on the Pledge Card and claims a delegate id and a display
   name (/<root>/claims/<uid> and /<root>/claimed_ids/<id>; the rules make both
   write-once). This script reads those claims and proposes the matching roster
   entries (lib/roster.js proposeRoster). The CHAIR CONFIRMS them by reviewing and
   committing league/roster.yml: nothing a delegate writes to Firebase binds an
   identity until it is in git.

   The claims node is readable by verified (email-link) sign-ins only, so give either:
     --file=<export.json>   Realtime Database -> ⋮ -> Export JSON in the console
                            (the whole database, or just the /<root> node), or
     FIREBASE_ID_TOKEN      an ID token of an email-link sign-in, with
                            SKIP_LIVE_DATA=false.

   Without --write it prints the proposal. With --write it updates
   league/roster.yml (keeping its header comments) for the Chair to review and
   commit. Claims that conflict with the roster are listed and never applied, and
   so is every claim beyond managers.max: the earliest claims (server time) are
   proposed, the rest listed, so one stray claim never blocks the proposal.
   ============================================================================ */
import yaml from "js-yaml";
import { loadConfigs, paths, readTextIfExists, readYaml, writeTextAtomic, log, relative } from "./lib/io.js";
import { skipLiveData, firebaseIdToken } from "./lib/env.js";
import { firebaseGet, fromExport } from "./lib/firebase.js";
import { dbPaths } from "../lib/firebase_rules.js";
import { proposeRoster, applyProposal, rosterSchema, checkRoster } from "../lib/roster.js";
import { validate } from "../lib/schema.js";
import { parseArgs } from "./32_ingest_pledge.mjs";

/** The roster file text: the existing header comments, then the document. */
export function rosterText(existingText, doc) {
  const header = [];
  for (const line of String(existingText ?? "").split("\n")) {
    if (line.startsWith("#") || (header.length && line.trim() === "" && !line.includes(":"))) header.push(line);
    else break;
  }
  const body = yaml.dump(doc, { lineWidth: -1, noRefs: true, sortKeys: false });
  return `${header.length ? `${header.join("\n").trimEnd()}\n` : ""}${body}`;
}

/** Read claims and claimed_ids, live or from an export. */
export async function fetchClaims({ firebaseCfg, exported, idToken, fetchImpl, userAgent }) {
  const p = dbPaths(firebaseCfg.root);
  const get = (path) => (exported !== undefined
    ? Promise.resolve(fromExport(exported, path, firebaseCfg.root))
    : firebaseGet({ firebaseCfg, path, idToken, fetchImpl, userAgent }));
  return { claims: (await get(p.claims())) ?? {}, claimedIds: (await get(p.claimedIds())) ?? {} };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const cfg = loadConfigs();
  const fb = cfg.firebase;
  const exported = typeof args.file === "string" ? readYaml(args.file) : undefined;
  if (exported === undefined) {
    if (!fb.enabled) {
      log.error("Firebase is disabled in config/firebase.yml. Pass --file=<console export> or enable it (docs/firebase-setup.md).");
      process.exit(1);
    }
    if (skipLiveData() || !firebaseIdToken()) {
      log.error("The claims node needs a signed-in reader: pass --file=<console export>, or set FIREBASE_ID_TOKEN with SKIP_LIVE_DATA=false.");
      process.exit(1);
    }
  }

  let claims;
  let claimedIds;
  try {
    ({ claims, claimedIds } = await fetchClaims({
      firebaseCfg: fb, exported, idToken: firebaseIdToken(), userAgent: cfg.sources.defaults?.user_agent,
    }));
  } catch (e) {
    log.error(e.message);
    process.exit(1);
  }

  const rosterPath = paths.league("roster.yml");
  const existingText = readTextIfExists(rosterPath);
  const rosterDoc = existingText ? yaml.load(existingText) : { version: 1, delegates: [] };
  const proposal = proposeRoster({ claims, claimedIds, rosterDoc, maxManagers: cfg.league.managers.max });

  log.heading(`Claims in Firebase: ${Object.keys(claims).length}`);
  for (const a of proposal.add) log.ok(`add   ${a.id}  uid ${a.uid}${a.name ? `  (${a.name})` : ""}`);
  for (const b of proposal.bind) log.ok(`bind  ${b.id}  uid ${b.uid}  (already on the roster with no sign-in)`);
  for (const id of proposal.same) log.info(`  same  ${id}  already bound to the claiming sign-in`);
  for (const p of proposal.problems) log.warn(p);

  if (!proposal.add.length && !proposal.bind.length) {
    log.info("Nothing to propose.");
    return;
  }
  const next = applyProposal(rosterDoc, proposal);
  const shape = validate(rosterSchema, next);
  const cross = checkRoster(next, { maxManagers: cfg.league.managers.max });
  if (!shape.ok || cross.errors.length) {
    for (const e of shape.errors) log.error(`${e.path} ${e.message}`);
    for (const e of cross.errors) log.error(e);
    log.error("the proposed roster is not valid; nothing was written");
    process.exit(1);
  }
  const text = rosterText(existingText, next);
  if (!args.write) {
    log.info("\nProposed league/roster.yml (re-run with --write to write it, then review and commit):\n");
    log.info(text);
    return;
  }
  writeTextAtomic(rosterPath, text);
  log.ok(`wrote ${relative(rosterPath)}: review it, then commit it to confirm the roster`);
}

if (process.argv[1]?.endsWith("34_pull_claims.mjs")) {
  main().catch((e) => {
    log.error(e.stack ?? e.message);
    process.exit(1);
  });
}
