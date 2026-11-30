#!/usr/bin/env node
/* ============================================================================
   32 — file one Pledge Card commitment or reveal by hand (the Chair's path).
   ----------------------------------------------------------------------------
   usage:
     node scripts/32_ingest_pledge.mjs --kind commit|reveal --body-file <file>
                                       [--at <instant or civil time>] [--source <text>]

   docs/design.md section 5. Delegates normally submit from the Pledge Card
   through Firebase, and scripts/33_pull_pledges.mjs files those. This script is
   the FALLBACK: when Firebase is disabled or a delegate could not reach it, the
   delegate hands the Chair the block their Pledge Card showed (by email, chat,
   on paper) and the Chair files it here — or simply drops the file in. The files
   are the source of truth either way. 33 reuses planIngest() below, so both paths
   apply exactly the same rules.

   Writes league/pledges/ballot-NN/<manager>.commit.yml or .reveal.yml.

   Rules (lib/pledge.js submissionWindow, from lib/calendar.js buildBallots):
     - a commitment is accepted from the price lock until commit_deadline
     - a reveal is accepted from commit_deadline until reveal_deadline; an early
       reveal is REJECTED (it would leak the card while others can still commit)
     - a reveal needs a commitment on file; whether it matches is reported here
       and decided for good by scripts/30_resolve_ballot.mjs
     - idempotent: the same block twice changes nothing. A different block from
       the same delegate inside the window replaces the earlier one (only the
       last commitment counts; every version stays visible in git history).
     - a reveal that does NOT match the commitment never replaces one that does
       (a stale or mistyped paste cannot void a good card)
     - an OLDER submission never replaces a later one on file (laterOnFile): a
       Firebase commitment pulled after the Chair filed the delegate's later,
       hand-delivered one is refused, on every pull, instead of reverting it
     - at most managers.max delegates may commit to one ballot
     - IDENTITY (lib/roster.js): once league/roster.yml lists anyone, every id must
       be on it. A pledge pulled from Firebase must also come from the uid the
       roster binds to that id; a block the Chair files by hand carries no uid.
     - a reveal handed over before the commit deadline is rejected and reported
       as a LEAK: the delegate must seal a fresh card.

   --at is when the delegate handed the block over (an ISO instant, or a civil
   time in the league's timezone); without it, now. Give the time the block was
   SENT, not when it was filed.

   Prints a short report. Exit 0 when the submission was accepted (written or
   unchanged), 1 when it was rejected, 2 on a usage error.
   ============================================================================ */
import yaml from "js-yaml";
import { readFileSync } from "node:fs";
import { loadConfigs, paths, readTextIfExists, readYamlIfExists, writeTextAtomic, listFiles, readSealedRecord, sha256, relative } from "./lib/io.js";
import { buildBallots, ballotTag, formatCivil, parseCivil, compareCivil } from "../lib/calendar.js";
import { sealedRecordPath } from "../lib/locks.js";
import {
  parseCommitObject, parseRevealObject, commitmentPreimage, canonicalYaml, submissionWindow, validateCard,
} from "../lib/pledge.js";
import { rosterIndex, checkSubmitter } from "../lib/roster.js";
import { civilNow } from "./22_current_ballot.mjs";
import { poolFromPriceLock } from "./30_resolve_ballot.mjs";
import { applyPriceRulings } from "../lib/economy.js";

export const PLEDGE_KINDS = Object.freeze(["commit", "reveal"]);

/** Repo-relative path of a pledge file. */
export function pledgePath(ballot, manager, kind) {
  return `league/pledges/ballot-${ballotTag(ballot)}/${manager}.${kind}.yml`;
}

/**
 * Pull the YAML block out of what a delegate sent: a bare block is taken whole;
 * a block inside a ``` fence (as chat apps and email often wrap it) is unwrapped.
 */
export function extractBlock(body) {
  const text = String(body ?? "").replace(/\r\n/g, "\n");
  const fenced = /```[a-z]*\n([\s\S]*?)```/i.exec(text);
  return (fenced ? fenced[1] : text).trim();
}

/** An ISO instant (with Z or an offset) -> civil time in `timeZone`; a civil string passes through. */
export function toCivil(at, timeZone) {
  if (at === undefined || at === null) return formatCivil(civilNow(timeZone));
  const s = String(at).trim();
  if (/(Z|[+-]\d{2}:?\d{2})$/.test(s)) {
    const d = new Date(s);
    if (Number.isNaN(d.getTime())) throw new Error(`cannot read the time "${s}"`);
    return formatCivil(civilNow(timeZone, d));
  }
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(s)) return s.slice(0, "YYYY-MM-DDTHH:MM".length);
  throw new Error(`cannot read the time "${s}" — give an ISO instant or YYYY-MM-DDTHH:MM`);
}

const yamlLine = (k, v) => `${k}: ${v}`;
const quote = (s) => JSON.stringify(String(s));

function commitFileText({ ballot, manager, commitment, at, source, serverAt, writer }) {
  return [
    `# Pledge Card commitment. Written by ${writer} (docs/design.md section 5).`,
    yamlLine("ballot", ballot),
    yamlLine("manager", manager),
    yamlLine("commitment", commitment),
    yamlLine("committed_at", at),
    ...(serverAt ? [yamlLine("server_at", quote(serverAt))] : []),
    yamlLine("source", quote(source)),
    "",
  ].join("\n");
}

function revealFileText({ card, salt, at, source, serverAt, writer }) {
  return [
    `# Pledge Card reveal. Written by ${writer} (docs/design.md section 5).`,
    canonicalYaml(card),
    yamlLine("salt", salt),
    yamlLine("revealed_at", at),
    ...(serverAt ? [yamlLine("server_at", quote(serverAt))] : []),
    yamlLine("source", quote(source)),
    "",
  ].join("\n");
}

/**
 * Is the file already on disk a LATER submission than the incoming one? Only the
 * last commitment (or reveal) counts, so an older submission must never replace a
 * newer one, whichever path each arrived by: a Firebase record pulled after the
 * Chair filed a later hand-delivered block (or the other way round) is older and
 * is refused, on every pull, instead of reverting the newer file.
 *
 * Both server timestamps (two Firebase records): compared to the millisecond.
 * Otherwise the civil minutes are compared; on a tie between a Firebase record
 * and a hand-filed block the file on disk is kept, so a repeated pull never
 * flip-flops it. Two hand-filed blocks in the same minute: the Chair's latest
 * filing wins, as before. A file with no readable time cannot be ordered and
 * may be replaced.
 *
 * @returns {string|null}  the existing file's time when it is later, else null
 */
export function laterOnFile(prevDoc, timeKey, at, serverAt) {
  const prevAt = prevDoc?.[timeKey];
  let prevCivil;
  try {
    prevCivil = parseCivil(prevAt);
  } catch {
    return null;
  }
  const prevServer = typeof prevDoc?.server_at === "string" ? Date.parse(prevDoc.server_at) : NaN;
  const nextServer = serverAt ? Date.parse(serverAt) : NaN;
  if (Number.isFinite(prevServer) && Number.isFinite(nextServer)) return prevServer > nextServer ? String(prevAt) : null;
  const cmp = compareCivil(prevCivil, parseCivil(at));
  if (cmp > 0) return String(prevAt);
  const mixed = Number.isFinite(prevServer) !== Number.isFinite(nextServer);
  return cmp === 0 && mixed ? String(prevAt) : null;
}

/** A block that carries a card and a salt — i.e. a reveal, whatever form it was sent in. */
export function looksLikeReveal(obj) {
  return Boolean(obj && typeof obj === "object" && !Array.isArray(obj) && "salt" in obj && "bids" in obj);
}

/**
 * Decide what one submission does. No writes: returns the file to write, if any.
 *
 * @param {object} args
 *   kind        "commit" | "reveal"
 *   blockText   the YAML block the delegate sent (or `parsed`)
 *   parsed      the submission as an already-parsed object, instead of blockText
 *               (scripts/33 builds it from the Firebase record)
 *   at          civil time of the submission
 *   ballots     lib/calendar.js buildBallots() output
 *   readFile    (repoRelPath) => text | undefined   — the current league/ state
 *   listCommits (ballot) => manager ids with a commitment on file
 *   maxManagers league.managers.max
 *   source      e.g. "chair" or "firebase:<uid>"
 *   hash        (text) => sha256 hex
 *   pool        optional normalised pool for advisory card checks; with cfg
 *   roster      league/roster.yml as parsed YAML (or lib/roster.js rosterIndex output), optional
 *   uid         the Firebase uid a pulled pledge was stored under; omit for a
 *               block the Chair files by hand
 *   serverAt    the Firebase server timestamp as an ISO instant, recorded in the file
 *   writer      the script named in the file header
 * @returns {{ok: boolean, action: "written"|"replaced"|"unchanged"|"rejected", path?: string,
 *            content?: string, messages: string[], leak?: boolean, matches?: boolean}}
 */
export function planIngest({
  kind, blockText, parsed: parsedIn, at, ballots, readFile, listCommits, maxManagers, source, hash, pool, cfg,
  roster = null, uid, serverAt, writer = "scripts/32_ingest_pledge.mjs",
}) {
  const reject = (...messages) => ({ ok: false, action: "rejected", messages });
  if (!PLEDGE_KINDS.includes(kind)) return reject(`unknown submission kind "${kind}"`);
  let obj = parsedIn;
  if (obj === undefined) {
    if (!blockText) return reject("The block was empty. Paste the whole block exactly as your Pledge Card page showed it.");
    try {
      obj = yaml.load(blockText);
    } catch (e) {
      return reject(`The block is not readable YAML (${e.message.split("\n")[0]}). Paste it exactly as the page showed it.`);
    }
  }

  // A rejected submission that carries a card and its salt, handed over while
  // delegates can still commit, has leaked that card to whoever saw it.
  const leaked = (plan) => {
    if (plan.ok || !looksLikeReveal(obj)) return plan;
    const b = ballots.find((x) => x.ballot === obj.ballot);
    const early = !b || compareCivil(parseCivil(at), parseCivil(b.commit_deadline)) < 0;
    if (!early) return plan;
    return {
      ...plan, leak: true,
      messages: [...plan.messages,
        "**This showed your bids and salt while delegates can still commit.** Treat the card as seen. Build a NEW card " +
          "on the Pledge Card page (sealing gives a fresh salt) and submit its commitment before the deadline."],
    };
  };

  const parsed = kind === "commit" ? parseCommitObject(obj) : parseRevealObject(obj);
  if (!parsed.ok) return leaked(reject(...parsed.errors.map((e) => `The block is not a valid ${kind}: ${e}.`)));
  const ballotNo = kind === "commit" ? parsed.ballot : parsed.card.ballot;
  const manager = kind === "commit" ? parsed.manager : parsed.card.manager;
  const index = roster && typeof roster.has === "function" ? roster : rosterIndex(roster);
  const who = checkSubmitter({ roster: index, manager, uid });
  if (!who.ok) return leaked(reject(`Rejected: ${who.reason}.`));
  const ballot = ballots.find((b) => b.ballot === ballotNo);
  if (!ballot) return leaked(reject(`There is no ballot ${ballotNo} in the calendar.`));

  const window = submissionWindow(kind, ballot, at);
  if (!window.ok) return leaked(reject(`Rejected: ${window.reason}.`));

  const path = pledgePath(ballotNo, manager, kind);
  const existing = readFile(path);
  const messages = [];

  if (kind === "commit") {
    const others = listCommits(ballotNo).filter((m) => m !== manager);
    if (!existing && others.length >= maxManagers)
      return reject(`${ballot.label} already has commitments from ${others.length} delegates, the league maximum.`);
    if (existing) {
      const prevDoc = yaml.load(existing);
      const prev = parseCommitObject(prevDoc);
      if (prev.ok && prev.commitment === parsed.commitment)
        return { ok: true, action: "unchanged", path, messages: [`Commitment for ${manager}, ${ballot.label}, was already on file. Nothing changed.`] };
      const later = laterOnFile(prevDoc, "committed_at", at, serverAt);
      if (later)
        return reject(
          `A LATER commitment for ${manager}, ${ballot.label}, is already on file (made ${later} ET); this one (${at} ET) is older ` +
            "and was not recorded. Only the last commitment before the deadline counts.",
        );
    }
    const content = commitFileText({ ballot: ballotNo, manager, commitment: parsed.commitment, at, source, serverAt, writer });
    messages.push(
      `${existing ? "Replaced the earlier commitment" : "Commitment recorded"} for ${manager}, ${ballot.label}: ` +
        `\`${parsed.commitment.slice(0, 12)}…\`. Reveal between ${ballot.commit_deadline} and ${ballot.reveal_deadline} ET.`,
    );
    return { ok: true, action: existing ? "replaced" : "written", path, content, messages };
  }

  // reveal
  const commitText = readFile(pledgePath(ballotNo, manager, "commit"));
  if (!commitText) return reject(`No commitment from ${manager} is on file for ${ballot.label}, so this reveal cannot count.`);
  const commit = parseCommitObject(yaml.load(commitText));
  const digest = hash(commitmentPreimage(parsed.card, parsed.salt));
  const matches = commit.ok && commit.commitment === digest;

  if (existing) {
    const prevDoc = yaml.load(existing);
    const prev = parseRevealObject(prevDoc);
    if (prev.ok && prev.salt === parsed.salt && canonicalYaml(prev.card) === canonicalYaml(parsed.card))
      return { ok: true, action: "unchanged", path, messages: [`That reveal for ${manager}, ${ballot.label}, was already on file. Nothing changed.`], matches };
    // Never let a reveal that does not match replace one that does: a stale paste
    // (the reveal of an older card) or a typo would otherwise void a good card.
    const prevMatches = prev.ok && commit.ok && commit.commitment === hash(commitmentPreimage(prev.card, prev.salt));
    if (prevMatches && !matches)
      return reject(
        `A reveal for ${manager}, ${ballot.label}, that matches the commitment is already on file, and this one does NOT match ` +
          "(is it the reveal of an older card?). It was not recorded: your card stands as revealed.",
      );
    // A matching reveal always replaces a non-matching one. Between two that do
    // not match, the later one stands (an older one never reverts it).
    const later = matches && !prevMatches ? null : laterOnFile(prevDoc, "revealed_at", at, serverAt);
    if (later)
      return reject(
        `A LATER reveal for ${manager}, ${ballot.label}, is already on file (made ${later} ET); this one (${at} ET) is older ` +
          "and was not recorded.",
      );
  }
  const content = revealFileText({ card: parsed.card, salt: parsed.salt, at, source, serverAt, writer });
  messages.push(
    matches
      ? `Reveal recorded for ${manager}, ${ballot.label}. It matches the commitment on file.`
      : `Reveal recorded for ${manager}, ${ballot.label}, but it does NOT match the commitment on file, so as things ` +
        `stand the card counts as empty. Submit the reveal exactly as your Pledge Card page showed it, before ${ballot.reveal_deadline} ET.`,
  );
  if (matches && pool && cfg) {
    const v = validateCard(parsed.card, { pool, ballot: ballotNo, manager, league: cfg.league, scoring: cfg.scoring });
    for (const d of v.dropped) messages.push(`Note: bid ${d.rank} (${d.candidate}) will not count: ${d.reason}.`);
  }
  return { ok: true, action: existing ? "replaced" : "written", path, content, messages, matches };
}

/* --------------------------------------------------------------------------
   Helpers shared with scripts/33_pull_pledges.mjs
   -------------------------------------------------------------------------- */

/** `--key value` and `--key=value`. */
export function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) continue;
    const eq = a.indexOf("=");
    if (eq !== -1) out[a.slice(2, eq)] = a.slice(eq + 1);
    else out[a.slice(2)] = argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[++i] : true;
  }
  return out;
}

/** The pool as the resolver will see it, for advisory "this bid will not count" notes. Null when unknown. */
export function advisoryPool(cfg, ballots, ballotNo) {
  try {
    if (!Number.isInteger(ballotNo)) return null;
    const lock = readSealedRecord(sealedRecordPath("prices", ballotNo));
    if (lock.state !== "sealed") return null;
    // The same price rulings the resolver will apply (scripts/30), so the advice
    // matches the reserve the auction uses.
    const overrides = readYamlIfExists(paths.league("overrides.yml"))?.overrides ?? [];
    const b = ballots.find((x) => x.ballot === ballotNo);
    const { doc } = applyPriceRulings(yaml.load(lock.content), overrides, ballotNo, cfg.scoring, { commitDeadline: b?.commit_deadline });
    return poolFromPriceLock(doc, cfg);
  } catch {
    return null;
  }
}

/** Manager ids with a commitment on file for a ballot. */
export function listCommitsOnDisk(ballotNo) {
  return listFiles(paths.league("pledges", `ballot-${ballotTag(ballotNo)}`), { extension: ".commit.yml" })
    .map((f) => f.replace(/\.commit\.yml$/, ""));
}

/* --------------------------------------------------------------------------
   CLI
   -------------------------------------------------------------------------- */

function main() {
  const args = parseArgs(process.argv.slice(2));
  const cfg = loadConfigs();
  const tz = cfg.league.calendar.timezone;
  const kind = args.kind;
  const body = typeof args["body-file"] === "string" ? readFileSync(args["body-file"], "utf8") : undefined;
  if (!PLEDGE_KINDS.includes(kind) || body === undefined) {
    console.error("usage: 32_ingest_pledge.mjs --kind commit|reveal --body-file <file> [--at <time>] [--source <text>]");
    process.exit(2);
  }

  const ballots = buildBallots(cfg.league.calendar);
  const civilAt = toCivil(args.at, tz);
  const blockText = extractBlock(body);
  let peek;
  try {
    peek = yaml.load(blockText ?? "");
  } catch {
    peek = null;
  }

  const plan = planIngest({
    kind, blockText, at: civilAt, ballots,
    readFile: (p) => readTextIfExists(paths.from(p)),
    listCommits: listCommitsOnDisk,
    maxManagers: cfg.league.managers.max,
    source: typeof args.source === "string" ? args.source : "chair", hash: sha256,
    pool: advisoryPool(cfg, ballots, peek?.ballot), cfg,
    roster: readYamlIfExists(paths.league("roster.yml")) ?? null,
  });

  if (plan.content !== undefined) writeTextAtomic(paths.from(plan.path), plan.content);
  console.log(plan.messages.join("\n\n"));
  if (plan.path) console.log(`\n\`${relative(paths.from(plan.path))}\` — ${plan.action} (submission time ${civilAt} ${tz}).`);
  process.exit(plan.ok ? 0 : 1);
}

if (process.argv[1]?.endsWith("32_ingest_pledge.mjs")) {
  main();
}
