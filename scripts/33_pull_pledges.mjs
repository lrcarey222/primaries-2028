#!/usr/bin/env node
/* ============================================================================
   33 — pull a ballot's Pledge Card commitments and reveals from Firebase.
   ----------------------------------------------------------------------------
   usage: node scripts/33_pull_pledges.mjs [--ballot=N] [--at=YYYY-MM-DDTHH:MM]
                                           [--file=<console export.json>] [--dry-run]

   docs/design.md section 5. Delegates submit from the Pledge Card to the
   Realtime Database (lib/firebase_rules.js is the layout and the rules). This
   script copies what is there into league/pledges/ballot-NN/ in exactly the
   format scripts/30_resolve_ballot.mjs reads, so git stays the source of truth:

     <id>.commit.yml   ballot, manager, commitment, committed_at (civil, league
                       time), server_at (the Firebase server timestamp), source
                       "firebase:<uid>"
     <id>.reveal.yml   the canonical card, salt, revealed_at, server_at, source

   Rules:
     - commitments are read at any time (the node is public); REVEALS ONLY AFTER
       THE REVEAL DEADLINE — before it the script refuses (and the database
       would refuse an unauthenticated read anyway)
     - reads are unauthenticated REST GETs; nothing is ever written to Firebase
     - only uids bound in league/roster.yml are accepted; every other record is
       logged and set aside, never filed
     - every record then goes through scripts/32's planIngest(): the same
       windows (judged by the SERVER timestamp, not by when this runs), the same
       idempotency, and the same "a non-matching reveal never replaces a matching
       one" rule as a block the Chair files by hand
     - idempotent: pulling twice changes nothing

   Without --ballot: the latest ballot whose reveal deadline has passed (the one
   30 would resolve), else the ballot whose pledge window is open now.
   --file reads a console export (Realtime Database -> ⋮ -> Export JSON) instead
   of the live database. Live reads need SKIP_LIVE_DATA=false.
   Exit 0 on success (including "nothing to pull"), 1 when Firebase could not be
   read or the arguments are wrong.
   ============================================================================ */
import yaml from "js-yaml";
import {
  loadConfigs, paths, readTextIfExists, readYamlIfExists, readYaml, writeTextAtomic, sha256, log, relative,
} from "./lib/io.js";
import { skipLiveData } from "./lib/env.js";
import { firebaseGet, fromExport } from "./lib/firebase.js";
import {
  buildBallots, currentBallot, formatCivil, parseCivil, compareCivil, epochToCivil, civilToEpochMs, ballotTag,
} from "../lib/calendar.js";
import { dbPaths, ballotInstants } from "../lib/firebase_rules.js";
import { rosterIndex } from "../lib/roster.js";
import { planIngest, parseArgs, advisoryPool, listCommitsOnDisk } from "./32_ingest_pledge.mjs";
import { civilNow } from "./22_current_ballot.mjs";

const WRITER = "scripts/33_pull_pledges.mjs";

/**
 * Read a ballot's commits (always) and reveals (only once the reveal deadline
 * has passed) from the live database or a console export.
 *
 * @returns {Promise<{commits: object, reveals: object, revealsPulled: boolean, note: string|null}>}
 */
export async function fetchPledges({ firebaseCfg, ballot, timeZone, nowMs, fetchImpl, exported, userAgent }) {
  const p = dbPaths(firebaseCfg.root);
  const t = ballotInstants(ballot, timeZone);
  const get = (path) => (exported !== undefined
    ? Promise.resolve(fromExport(exported, path, firebaseCfg.root))
    : firebaseGet({ firebaseCfg, path, fetchImpl, userAgent }));
  const commits = (await get(p.commits(ballot.ballot))) ?? {};
  if (nowMs < t.reveal_deadline) {
    return {
      commits, reveals: {}, revealsPulled: false,
      note: `reveals for ${ballot.label} are not pulled before its reveal deadline (${ballot.reveal_deadline} ${timeZone})`,
    };
  }
  const reveals = (await get(p.reveals(ballot.ballot))) ?? {};
  return { commits, reveals, revealsPulled: true, note: null };
}

const isPlainObject = (x) => x !== null && typeof x === "object" && !Array.isArray(x);
const isInstant = (x) => typeof x === "number" && Number.isFinite(x) && x > 0;

/**
 * Decide what the pulled records do. No IO: returns the files to write.
 *
 * @param {object} args
 *   ballot       the lib/calendar.js ballot being pulled
 *   ballots      every ballot (buildBallots)
 *   commits      {uid: {manager, commitment, at}}   as read from Firebase
 *   reveals      {uid: {manager, card, salt, at}}
 *   rosterDoc    league/roster.yml as parsed YAML (or undefined)
 *   readFile     (repoRelPath) => text | undefined — league/ as it stands
 *   listCommits  (ballot) => ids with a commitment on file
 *   maxManagers, hash, timeZone, pool?, cfg?
 * @returns {{results: object[], setAside: {kind, uid, reason}[], writes: {path, content}[]}}
 */
export function planPull({ ballot, ballots, commits, reveals, rosterDoc, readFile, listCommits, maxManagers, hash, timeZone, pool, cfg }) {
  const roster = rosterIndex(rosterDoc);
  const overlay = new Map();
  const read = (p) => (overlay.has(p) ? overlay.get(p) : readFile(p));
  const tag = `ballot-${ballotTag(ballot.ballot)}/`;
  const listAll = (n) => {
    const onDisk = listCommits(n);
    const planned = [...overlay.keys()].filter((p) => p.includes(tag) && p.endsWith(".commit.yml"))
      .map((p) => p.split("/").pop().replace(/\.commit\.yml$/, ""));
    return [...new Set([...onDisk, ...planned])];
  };
  const results = [];
  const setAside = [];

  const handle = (kind, uid, rec, toParsed) => {
    const aside = (reason) => setAside.push({ kind, uid, reason });
    if (!isPlainObject(rec) || typeof rec.manager !== "string" || !isInstant(rec.at)) return aside("not a well-formed record");
    if (!roster) return aside("league/roster.yml lists no delegates yet (npm run pull-claims, then commit the roster)");
    const bound = roster.idOfUid(uid);
    if (bound === undefined) return aside(`this sign-in is not bound to any delegate in league/roster.yml (it names ${rec.manager})`);
    const parsed = toParsed(rec);
    if (typeof parsed === "string") return aside(parsed);
    const at = formatCivil(epochToCivil(rec.at, timeZone));
    const plan = planIngest({
      kind, parsed, at, ballots, readFile: read, listCommits: listAll, maxManagers,
      source: `firebase:${uid}`, hash, pool, cfg, roster, uid,
      serverAt: new Date(rec.at).toISOString(), writer: WRITER,
    });
    if (plan.content !== undefined) overlay.set(plan.path, plan.content);
    results.push({ kind, uid, manager: rec.manager, at, ...plan });
  };

  const byTime = (o) => Object.entries(isPlainObject(o) ? o : {})
    .sort(([ua, a], [ub, b]) => (Number(a?.at) || 0) - (Number(b?.at) || 0) || (ua < ub ? -1 : 1));

  for (const [uid, rec] of byTime(commits)) {
    handle("commit", uid, rec, (r) => (typeof r.commitment === "string"
      ? { ballot: ballot.ballot, manager: r.manager, commitment: r.commitment }
      : "the record has no commitment"));
  }
  for (const [uid, rec] of byTime(reveals)) {
    handle("reveal", uid, rec, (r) => {
      if (typeof r.card !== "string" || typeof r.salt !== "string") return "the record has no card or salt";
      let card;
      try {
        card = yaml.load(r.card);
      } catch {
        return "the card is not readable YAML";
      }
      if (!isPlainObject(card) || "salt" in card) return "the card is not a Pledge Card";
      if (card.manager !== r.manager) return `the card names ${JSON.stringify(card.manager)}, but the record is ${r.manager}'s`;
      if (card.ballot !== ballot.ballot) return `the card is for ballot ${JSON.stringify(card.ballot)}, not ${ballot.ballot}`;
      return { ...card, salt: r.salt };
    });
  }
  return { results, setAside, writes: [...overlay].map(([path, content]) => ({ path, content })) };
}

/** Which ballot to pull: --ballot, else the one 30 would resolve, else the open one. */
export function chooseBallot(ballots, nowCivil, requested) {
  if (requested !== undefined && requested !== true) return ballots.find((b) => b.ballot === Number(requested)) ?? null;
  const t = parseCivil(nowCivil);
  const resolvable = [...ballots].reverse().find((b) => compareCivil(t, parseCivil(b.reveal_deadline)) >= 0);
  return resolvable ?? currentBallot(ballots, t).ballot ?? null;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const cfg = loadConfigs();
  const fb = cfg.firebase;
  const tz = cfg.league.calendar.timezone;
  const ballots = buildBallots(cfg.league.calendar);
  const nowCivil = typeof args.at === "string" ? args.at : formatCivil(civilNow(tz));
  const nowMs = typeof args.at === "string" ? civilToEpochMs(args.at, tz) : Date.now();

  const exported = typeof args.file === "string" ? readYaml(args.file) : undefined; // JSON is YAML
  if (exported === undefined) {
    if (!fb.enabled) {
      log.info("Firebase is disabled in config/firebase.yml: nothing to pull. Pledges arrive as files the Chair drops in (scripts/32_ingest_pledge.mjs).");
      return;
    }
    if (skipLiveData()) {
      log.info("SKIP_LIVE_DATA is set: not contacting Firebase. Run with SKIP_LIVE_DATA=false, or pass --file=<console export>.");
      return;
    }
  }

  const ballot = chooseBallot(ballots, nowCivil, args.ballot);
  if (!ballot) {
    log.error(args.ballot ? `no ballot ${args.ballot} in the calendar` : `no ballot has locked at ${nowCivil}`);
    process.exit(1);
  }

  let pulled;
  try {
    pulled = await fetchPledges({
      firebaseCfg: fb, ballot, timeZone: tz, nowMs, exported, userAgent: cfg.sources.defaults?.user_agent,
    });
  } catch (e) {
    log.error(e.message);
    process.exit(1);
  }
  if (pulled.note) log.warn(pulled.note);

  const plan = planPull({
    ballot, ballots, commits: pulled.commits, reveals: pulled.reveals,
    rosterDoc: readYamlIfExists(paths.league("roster.yml")),
    readFile: (p) => readTextIfExists(paths.from(p)),
    listCommits: listCommitsOnDisk,
    maxManagers: cfg.league.managers.max, hash: sha256, timeZone: tz,
    pool: advisoryPool(cfg, ballots, ballot.ballot), cfg,
  });

  log.heading(`${ballot.label}: ${Object.keys(pulled.commits).length} commitment(s), ` +
    `${pulled.revealsPulled ? `${Object.keys(pulled.reveals).length} reveal(s)` : "reveals not pulled yet"} in Firebase`);
  for (const r of plan.results) {
    const line = `${r.kind} ${r.manager} (firebase:${r.uid}, ${r.at} ${tz}): ${r.action} — ${r.messages.join(" ")}`;
    if (r.ok) log.ok(line);
    else log.warn(line);
  }
  for (const s of plan.setAside) log.warn(`set aside: ${s.kind} from firebase:${s.uid} — ${s.reason}`);
  if (args["dry-run"]) {
    log.info(`\n--dry-run: ${plan.writes.length} file(s) NOT written.`);
    return;
  }
  for (const w of plan.writes) {
    writeTextAtomic(paths.from(w.path), w.content);
    log.ok(`wrote ${relative(paths.from(w.path))}`);
  }
  if (!plan.writes.length) log.info("Nothing new to file.");
}

if (process.argv[1]?.endsWith("33_pull_pledges.mjs")) {
  main().catch((e) => {
    log.error(e.stack ?? e.message);
    process.exit(1);
  });
}
