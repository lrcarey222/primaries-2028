#!/usr/bin/env node
/* ============================================================================
   30 — resolve a ballot's sealed-bid auction.
   ----------------------------------------------------------------------------
   usage: node scripts/30_resolve_ballot.mjs [--ballot N] [--at YYYY-MM-DDTHH:MM]
                                             [--wealth <file.yml>] [--dry-run]

   docs/design.md sections 2.4 and 5. After the reveal deadline:

     1. read the sealed price lock league/prices/ballot-NN.yml (must verify)
     2. read every commitment and reveal under league/pledges/ballot-NN/
     3. verify each reveal against its commitment with sha256 (node:crypto):
        no commitment, no reveal, an unreadable reveal or a hash mismatch means an
        EMPTY card for that delegate — not an error (design section 5)
     4. seed = sha256 of all commitment hashes, sorted and concatenated, then
        the salts of every verified reveal, sorted and concatenated. The salts
        are secret until the reveal window, so the last delegate to commit
        cannot grind their own salt for a favourable tie order (docs/design.md
        section 5 names the commitments alone; this adds the salts — see
        computeSeed)
     5. run lib/auction.js resolveBallot and check its invariants
     6. write league/ballots/ballot-NN.yml, sealed write-once (lib/locks.js),
        with meta.dividends_in: the delegate dividend rows inside the opening
        wealth (ledger NN), which lib/economy.js holds the ledger to forever

   Before sealing, the season is recomputed through lock NN and must give the
   ledger file's wealth exactly (ledgerDrift): an auction never runs on a stale
   budget, and a sealed record never fails the sealed-ballot guard afterwards.

   Opening wealth comes from --wealth, else from the ballot's ledger file
   (league/ledger/ballot-NN.yml, written by scripts/11_score_ballot.mjs), else —
   for the First Ballot only — economy.starting_wealth for every delegate on the
   Chair's roster (league/roster.yml, lib/roster.js). The First Ballot is NOT
   sealed while the roster is empty: whoever happened to commit is not a league
   (--dry-run lists the ids that committed, for the Chair to copy). A commitment
   from an id off the roster is set aside. A delegate whose wealth is NA stops
   the run: the Chair rules first.

   --dry-run prints the record instead of sealing it. Without --ballot, the most
   recent ballot whose reveal deadline has passed is resolved.
   ============================================================================ */
import yaml from "js-yaml";
import {
  loadConfigs, paths, readTextIfExists, readYaml, readYamlIfExists, listFiles, exists,
  readSealedRecord, writeSealedRecord, sha256, log,
} from "./lib/io.js";
import { buildBallots, ballotTag, formatCivil, parseCivil, compareCivil } from "../lib/calendar.js";
import { sealedRecordPath, parseSidecar, sidecarPathFor } from "../lib/locks.js";
import { parseCommitObject, parseRevealObject, commitmentPreimage } from "../lib/pledge.js";
import { resolveBallot, checkResolution } from "../lib/auction.js";
import { isMissing, decode } from "../lib/na.js";
import { applyPriceRulings, dividendsIn } from "../lib/economy.js";
import { scoreLeague } from "./lib/league.js";

const WEALTH_TOLERANCE = 1e-6; // literal-ok: floating-point tolerance on a Favors comparison
import { applyOverrides } from "../lib/overrides.js";
import { rosterIndex } from "../lib/roster.js";
import { civilNow } from "./22_current_ballot.mjs";
import { validateAll } from "./00_validate_config.mjs";

/* --------------------------------------------------------------------------
   Pure-ish helpers (exported for tests)
   -------------------------------------------------------------------------- */

/**
 * The tie-break seed: sha256 of every commitment hash (sorted, concatenated),
 * followed by "|" and the salts of the verified reveals (sorted, concatenated).
 *
 * Commitments alone are public while the commit window is open, so a delegate
 * who commits last could re-seal with fresh salts offline until the seeded
 * order put them first (about N tries for N delegates). The salts are secret
 * until reveals open, after every commitment is fixed, so nobody can steer the
 * order by choosing theirs. What remains is a withhold-or-reveal choice, which
 * already exists (a missing reveal is an empty card) and is visible to all.
 * With no salts (nobody revealed) the seed is the commitments-only hash.
 */
export function computeSeed(hashes, salts = []) {
  const base = [...hashes].sort().join("");
  return sha256(salts.length ? `${base}|${[...salts].sort().join("")}` : base);
}

/**
 * Turn a sealed price-lock document into the pool lib/auction.js reads.
 *
 * The price-lock file belongs to scripts/10_price_lock.mjs. This accepts the
 * shapes it may take: `pool` as a list of candidate entries, `pool` as a list of
 * ids selecting from `candidates`, or `candidates` alone with `eligible` flags.
 * Open parties come from `open_parties` (or `parties_open`) when present.
 */
export function poolFromPriceLock(doc, cfg) {
  if (!doc || typeof doc !== "object") throw new Error("the price lock is empty");
  const asList = (x) => (Array.isArray(x) ? x : x && typeof x === "object"
    ? Object.entries(x).map(([id, e]) => ({ candidate: id, ...e })) : []);
  let entries;
  if (Array.isArray(doc.pool) && doc.pool.every((x) => typeof x === "string")) {
    const ids = new Set(doc.pool);
    entries = asList(doc.candidates).filter((e) => ids.has(e.candidate ?? e.id));
  } else if (doc.pool) {
    entries = asList(doc.pool);
  } else {
    entries = asList(doc.candidates);
  }
  const open = doc.open_parties ?? doc.parties_open;
  const parties = doc.meta?.parties ?? doc.parties;
  return {
    candidates: entries,
    ...(Array.isArray(open) ? { open_parties: open } : {}),
    ...(parties && typeof parties === "object" && !Array.isArray(parties) ? { parties } : {}),
  };
}

/**
 * Verify every delegate's reveal against their commitment.
 *
 * @param {{commits: object, reveals: object, managers: string[], hash: Function}} args
 *   commits / reveals: {managerId: parsed YAML object}
 * @returns {{cards: object, commitHashes: object}}
 *   cards: {managerId: {status: revealed|missing|mismatch, card?, reason?}}
 */
export function verifyReveals({ commits, reveals, managers, hash = sha256 }) {
  const cards = {};
  const commitHashes = {};
  for (const id of managers) {
    const commitRaw = commits[id];
    const revealRaw = reveals[id];
    if (!commitRaw) {
      cards[id] = { status: "missing", reason: revealRaw ? "a reveal but no commitment on file" : "no commitment on file" };
      continue;
    }
    const commit = parseCommitObject(commitRaw);
    if (!commit.ok || commit.manager !== id) {
      cards[id] = { status: "mismatch", reason: commit.ok ? `commitment file names ${commit.manager}` : commit.errors.join("; ") };
      continue;
    }
    commitHashes[id] = commit.commitment;
    if (!revealRaw) {
      cards[id] = { status: "missing", reason: "committed but did not reveal" };
      continue;
    }
    const reveal = parseRevealObject(revealRaw);
    if (!reveal.ok) {
      cards[id] = { status: "mismatch", reason: `unreadable reveal: ${reveal.errors.join("; ")}` };
      continue;
    }
    const digest = hash(commitmentPreimage(reveal.card, reveal.salt));
    if (digest !== commit.commitment) {
      cards[id] = { status: "mismatch", reason: "the reveal does not hash to the commitment" };
      continue;
    }
    cards[id] = { status: "revealed", card: reveal.card, salt: reveal.salt };
  }
  return { cards, commitHashes };
}

/**
 * Opening wealth by delegate, from (in order) an explicit map, the ballot's
 * ledger file, or — First Ballot only — starting_wealth for each participant.
 * Returns {wealth, source}; throws when none applies.
 */
export function openingWealth({ ballot, explicit, ledgerDoc, participants, scoring }) {
  // NA arrives encoded as {__na: true}; decode it so it stays NA, never a number.
  const fromMap = (m) => Object.fromEntries(Object.entries(m).map(([k, v]) => [k, decode(v)]));
  if (explicit) return { wealth: fromMap(explicit.wealth ?? explicit), source: "--wealth" };
  if (ledgerDoc) {
    const map = ledgerDoc.wealth ?? ledgerDoc.opening_wealth;
    if (map && typeof map === "object" && !Array.isArray(map)) return { wealth: fromMap(map), source: "ledger" };
    if (Array.isArray(ledgerDoc.managers)) {
      const w = {};
      for (const m of ledgerDoc.managers) w[m.id] = decode(m.wealth ?? m.opening_wealth ?? m.wealth_in);
      return { wealth: w, source: "ledger" };
    }
  }
  if (ballot === 1) {
    const w = {};
    for (const id of participants) w[id] = scoring.economy.starting_wealth;
    return { wealth: w, source: "starting_wealth" };
  }
  throw new Error(
    `no opening wealth for ballot ${ballot}: expected league/ledger/ballot-${ballotTag(ballot)}.yml ` +
      "(scripts/11_score_ballot.mjs) or --wealth <file>",
  );
}

/**
 * Before sealing ballot NN: the season recomputed from the records now on disk
 * must give exactly the opening wealth in league/ledger/ballot-NN.yml. If it
 * does not (a ruling or a contest result changed after scripts/11 last ran,
 * or the recompute has errors), the auction would run on a stale budget, or the
 * record would fail the sealed-ballot guard right after it was pushed. Refuse
 * instead: run `npm run score` first. Pure.
 * @param {object} args { ledgerDoc, season: scoreSeason() through NN, ballot: NN }
 * @returns {string[]} problems (empty = the ledger is current)
 */
export function ledgerDrift({ ledgerDoc, season, ballot }) {
  const problems = season.issues.filter((i) => i.level === "error").map((i) => `scoring: ${i.message}`);
  if (problems.length) return problems;
  const step = season.steps.find((s) => s.kind === "ballot" && s.ballot === ballot);
  if (!step) return [`the season recomputed through lock ${ballot} has no step for it`];
  const onDisk = ledgerDoc?.wealth ?? {};
  for (const [id, d] of Object.entries(step.delegates)) {
    const a = decode(onDisk[id]);
    const b = d.wealth;
    const same = (isMissing(a) && isMissing(b)) || (!isMissing(a) && !isMissing(b) && Math.abs(a - b) <= WEALTH_TOLERANCE);
    if (!same) problems.push(`${id}: league/ledger/ballot-${ballotTag(ballot)}.yml says ${isMissing(a) ? "NA" : a}, but the season recomputed now gives ${isMissing(b) ? "NA" : b}`);
  }
  for (const id of Object.keys(onDisk)) if (!(id in step.delegates)) problems.push(`${id} is in the ledger file but not in the recomputed season`);
  return problems;
}

/**
 * Who is seated on the First Ballot: the Chair's roster. With no roster, a dry
 * run falls back to the ids that committed (so the Chair can see them) and a
 * real run refuses — any id that reached league/pledges/ would otherwise mint a seat.
 * @returns {{participants: string[], notes: string[]}}
 */
export function firstBallotParticipants({ rosterDoc, commits, dryRun = false }) {
  const index = rosterIndex(rosterDoc);
  const committed = Object.keys(commits ?? {}).sort();
  if (index) {
    const off = committed.filter((id) => !index.has(id));
    return { participants: index.ids, notes: off.length ? [`commitments from ids not on the roster are set aside: ${off.join(", ")}`] : [] };
  }
  const listed = committed.length ? committed.join(", ") : "(none)";
  if (dryRun) return { participants: committed, notes: [`no roster yet: this dry run seats the ids that committed (${listed}). List the real delegates in league/roster.yml before sealing.`] };
  throw new Error(
    `the First Ballot seats the Chair's roster, and league/roster.yml lists no delegates. Ids that committed: ${listed}. ` +
      "Confirm the delegates (and their Firebase sign-ins: npm run pull-claims) in league/roster.yml, then resolve again",
  );
}

/* applyPriceRulings lives in lib/economy.js (pure), so scripts/03, scripts/32
   and scripts/lib/league.js apply the Chair's price rulings exactly as this
   resolver does. Re-exported here for existing callers. */
export { applyPriceRulings };


/**
 * Build the ballot record. No IO.
 * @returns {{record: object, text: string, problems: string[]}}
 */
export function buildBallotRecord({ ballot, priceDoc, priceSha, commits, reveals, wealth, cfg, resolvedAt, priceRulings = [], latePriceRulings = [], dividendsIn = null }) {
  const pool = poolFromPriceLock(priceDoc, cfg);
  // The delegates are the ones with an opening wealth. On the First Ballot that
  // is the Chair's roster; later, the ledger. A pledge from an id that is not seated
  // is set aside (and listed) rather than blocking everyone else's auction.
  const managers = Object.keys(wealth).sort();
  const unknown = [...new Set([...Object.keys(commits), ...Object.keys(reveals)])].filter((id) => !(id in wealth)).sort();
  for (const id of managers) {
    if (isMissing(wealth[id]) || typeof wealth[id] !== "number")
      throw new Error(`${id}'s opening wealth for ballot ${ballot.ballot} is NA; the Chair must rule (league/overrides.yml) before the ballot can be resolved`);
  }
  const { cards, commitHashes } = verifyReveals({ commits, reveals, managers });
  const seed = computeSeed(Object.values(commitHashes),
    Object.values(cards).filter((c) => c.status === "revealed").map((c) => c.salt));
  const result = resolveBallot({ pool, cards, wealth, cfg, seed, ballot: ballot.ballot });
  const problems = checkResolution(result, { pool, cards: Object.fromEntries(
    Object.entries(cards).filter(([, c]) => c.status === "revealed")), wealth, cfg });

  const record = {
    meta: {
      ballot: ballot.ballot,
      label: ballot.label,
      price_lock_sha256: priceSha,
      seed,
      commit_hashes: Object.fromEntries(Object.entries(commitHashes).sort(([a], [b]) => (a < b ? -1 : 1))),
      resolved_at: resolvedAt,
      scoring_version: cfg.scoring.meta.version,
      tie_order: result.order,
      ...(priceRulings.length ? { price_rulings: priceRulings.map((a) => ({ candidate: a.candidate, p: a.to, ruling: a.ruling })) } : {}),
      ...(latePriceRulings.length ? { late_price_rulings: latePriceRulings.map((l) => ({ ruling: l.id, candidate: l.candidate, ruled_at: l.ruled_at, note: "after the commit deadline: not applied to reserves" })) } : {}),
      ...(unknown.length ? { set_aside: unknown.map((id) => ({ id, reason: ballot.ballot === 1 ? "not on the First Ballot roster" : "not a delegate in this ballot's ledger" })) } : {}),
      // The delegate dividends inside this auction's opening wealth (ledger
      // NN's dividend rows). lib/economy.js holds the ledger to them exactly
      // ever after: a sealed auction's inputs never change.
      ...(Array.isArray(dividendsIn) ? { dividends_in: dividendsIn } : {}),
    },
    managers: result.managers,
    lots: result.lots,
    audit: result.audit,
  };
  const header =
    `# ${ballot.label} (ballot ${ballot.ballot}) — sealed-bid result. Written by scripts/30_resolve_ballot.mjs.\n` +
    "# SEALED, write-once (docs/design.md section 5, GUARDRAIL 5). A correction is a ruling in league/overrides.yml.\n";
  // lineWidth -1: every audit entry stays on one physical line.
  const text = header + yaml.dump(record, { lineWidth: -1, noRefs: true, sortKeys: false });
  return { record, text, problems };
}

/* --------------------------------------------------------------------------
   CLI
   -------------------------------------------------------------------------- */

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) continue;
    out[a.slice(2)] = argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[++i] : true;
  }
  return out;
}

function readPledges(ballotNo) {
  const dir = paths.league("pledges", `ballot-${ballotTag(ballotNo)}`);
  const read = (suffix) => Object.fromEntries(
    listFiles(dir, { extension: suffix }).map((f) => {
      const id = f.slice(0, -suffix.length);
      try {
        return [id, readYaml(`${dir}/${f}`)];
      } catch {
        return [id, { unreadable: true }];
      }
    }),
  );
  return { commits: read(".commit.yml"), reveals: read(".reveal.yml") };
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const cfg = loadConfigs();
  const v = validateAll(cfg);
  if (v.errors.length) {
    v.errors.forEach((e) => log.error(e));
    process.exit(1);
  }
  const tz = cfg.league.calendar.timezone;
  const ballots = buildBallots(cfg.league.calendar);
  const now = args.at ?? formatCivil(civilNow(tz));

  const ballot = args.ballot
    ? ballots.find((b) => b.ballot === Number(args.ballot))
    : [...ballots].reverse().find((b) => compareCivil(parseCivil(now), parseCivil(b.reveal_deadline)) >= 0);
  if (!ballot) {
    log.error(args.ballot ? `no ballot ${args.ballot} in the calendar` : `no ballot's reveal deadline has passed at ${now}`);
    process.exit(1);
  }
  if (compareCivil(parseCivil(now), parseCivil(ballot.reveal_deadline)) < 0) {
    log.error(`${ballot.label} cannot be resolved before its reveal deadline (${ballot.reveal_deadline}); it is ${now}`);
    process.exit(1);
  }

  const lockPath = sealedRecordPath("prices", ballot.ballot);
  const lock = readSealedRecord(lockPath);
  if (lock.state !== "sealed") {
    log.error(`${lockPath}: ${lock.message}`);
    process.exit(1);
  }
  const priceSha = parseSidecar(readTextIfExists(paths.from(sidecarPathFor(lockPath)))).digest;

  const { commits, reveals } = readPledges(ballot.ballot);
  const explicit = args.wealth ? readYaml(args.wealth) : undefined;
  const ledgerDoc = readYamlIfExists(paths.league("ledger", `ballot-${ballotTag(ballot.ballot)}.yml`));
  let participants = [];
  if (ballot.ballot === 1 && !explicit && !ledgerDoc) {
    try {
      const seated = firstBallotParticipants({ rosterDoc: readYamlIfExists(paths.league("roster.yml")), commits, dryRun: Boolean(args["dry-run"]) });
      participants = seated.participants;
      seated.notes.forEach((n) => log.warn(n));
    } catch (e) {
      log.error(e.message);
      process.exit(1);
    }
  }
  const { wealth, source } = openingWealth({
    ballot: ballot.ballot, explicit, ledgerDoc, participants, scoring: cfg.scoring,
  });
  if (source === "ledger") {
    const drift = ledgerDrift({ ledgerDoc, season: scoreLeague({ cfg, through: ballot.ballot }).season, ballot: ballot.ballot });
    if (drift.length) {
      drift.forEach((d) => log.error(d));
      log.error(`league/ledger/ballot-${ballotTag(ballot.ballot)}.yml is not what the season gives now; run \`npm run score\` ` +
        "(scripts/11_score_ballot.mjs), commit, and resolve again. Nothing was sealed.");
      process.exit(1);
    }
  }

  const overrides = readYamlIfExists(paths.league("overrides.yml"))?.overrides ?? [];
  const { doc: priceDoc, applied, late } = applyPriceRulings(yaml.load(lock.content), overrides, ballot.ballot, cfg.scoring,
    { commitDeadline: ballot.commit_deadline });
  for (const a of applied) log.info(`price ruling ${a.ruling}: ${a.candidate} ${a.from} -> ${a.to}`);
  for (const l of late)
    log.warn(`price ruling ${l.id} (${l.candidate}) was recorded at ${l.ruled_at ?? "an unknown time"}, not before the commit ` +
      `deadline ${ballot.commit_deadline}: cards were already sealed, so it does not move this auction's reserve ` +
      "(it still corrects the mark at this lock)");

  const { record, text, problems } = buildBallotRecord({
    ballot, priceDoc, priceSha, commits, reveals, wealth, cfg, resolvedAt: now, priceRulings: applied, latePriceRulings: late,
    dividendsIn: dividendsIn(ledgerDoc?.rows ?? []),
  });
  if (problems.length) {
    problems.forEach((p) => log.error(p));
    log.error("the resolution failed its invariant check; nothing was sealed");
    process.exit(1);
  }

  log.heading(`${ballot.label} — ${record.lots.filter((l) => l.winner).length} of ${record.lots.length} lots awarded (wealth from ${source})`);
  record.audit.forEach((line) => log.info(`  ${line}`));
  const outPath = sealedRecordPath("ballots", ballot.ballot);
  if (args["dry-run"]) {
    log.info(`\n--dry-run: ${outPath} NOT written. It would read:\n`);
    log.info(text);
    return;
  }
  if (exists(paths.from(outPath))) {
    log.error(`${outPath} is already sealed. Sealed records are write-once.`);
    process.exit(1);
  }
  writeSealedRecord(outPath, text, now);
  log.ok(`sealed ${outPath}`);
}

if (process.argv[1]?.endsWith("30_resolve_ballot.mjs")) {
  main();
}
