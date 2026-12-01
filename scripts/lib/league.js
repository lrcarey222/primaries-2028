/* ============================================================================
   LEAGUE — shared readers for the league/ database.
   ----------------------------------------------------------------------------
   Paths and loaders every pipeline script needs, so no script imports another
   script to borrow a helper. Every loader takes an optional `dir` (the league
   directory) so tests can point it at tests/fixtures/league/<scenario>/.

   DELEGATE IDENTITIES are minted once, from the First Ballot's resolved record
   (league/ballots/ballot-01.yml `managers`), and loaded from there ever after.
   Nobody retypes the list, so a typo cannot create a new delegate.
   ============================================================================ */
import { join } from "node:path";
import { paths, readTextIfExists, readYamlIfExists, sha256, listFiles } from "./io.js";
import { ballotTag } from "../../lib/calendar.js";
import { sidecarPathFor, verifySealed } from "../../lib/locks.js";
import { normaliseLock, applyPriceRulings } from "../../lib/economy.js";
import yaml from "js-yaml";

export const LEAGUE_DIR = paths.league();

const at = (dir, ...p) => join(dir ?? LEAGUE_DIR, ...p);

export const ledgerPath = (n, { dir } = {}) => at(dir, "ledger", `ballot-${ballotTag(n)}.yml`);
export const rollCallLedgerPath = ({ dir } = {}) => at(dir, "ledger", "roll-call.yml");
export const ballotPath = (n, { dir } = {}) => at(dir, "ballots", `ballot-${ballotTag(n)}.yml`);
export const pricePath = (n, { dir } = {}) => at(dir, "prices", `ballot-${ballotTag(n)}.yml`);
export const pledgeDir = (n, { dir } = {}) => at(dir, "pledges", `ballot-${ballotTag(n)}`);
export const overridesPath = ({ dir } = {}) => at(dir, "overrides.yml");
export const resultsPath = ({ dir } = {}) => at(dir, "results.yml");

/**
 * Repo-relative form of a league path, for citations and pool_ref. A path inside
 * the league directory `dir` (the real league/ or a rehearsal/test copy) is
 * written as `league/<sub-path>`, so the citation never depends on where a
 * temporary league happens to live (re-runs stay byte-identical).
 */
export function leagueRef(full, { dir } = {}) {
  const f = full.replaceAll("\\", "/");
  const base = (dir ?? LEAGUE_DIR).replaceAll("\\", "/").replace(/\/$/, "");
  if (f.startsWith(`${base}/`)) return `league/${f.slice(base.length + 1)}`;
  const root = paths.root.replaceAll("\\", "/");
  return f.startsWith(`${root}/`) ? f.slice(root.length + 1) : f;
}

/**
 * Read a sealed record and check its seal. Returns undefined when the file does
 * not exist yet; otherwise { doc, text, seal } where seal is lib/locks.js
 * verifySealed()'s result (state sealed | unsealed | modified | ...).
 */
export function readSealed(full, opts = {}) {
  const text = readTextIfExists(full);
  if (text === undefined) return undefined;
  const sidecarText = readTextIfExists(sidecarPathFor(full));
  const seal = verifySealed({ path: leagueRef(full, opts), content: text, sidecarText, hash: sha256 });
  return { doc: yaml.load(text), text, seal, sha256: sha256(text) };
}

/** The resolved record of ballot n (league/ballots/ballot-NN.yml), or undefined. */
export function loadBallot(n, opts = {}) {
  return readSealed(ballotPath(n, opts), opts);
}

/** The price lock of ballot n, normalised (lib/economy.js normaliseLock), or undefined. */
export function loadLock(n, opts = {}) {
  const rec = readSealed(pricePath(n, opts), opts);
  if (!rec) return undefined;
  return { ...rec, lock: normaliseLock(rec.doc, n) };
}

/** Every ballot number with a file in `sub` (ballots | prices), ascending. */
export function recordedBallots(sub, { dir } = {}) {
  return listFiles(at(dir, sub), { extension: ".yml" })
    .map((name) => /^ballot-(\d{2})\.yml$/.exec(name))
    .filter(Boolean)
    .map((m) => Number(m[1]));
}

/**
 * The league's delegates, minted from the First Ballot's resolved record.
 * [] before the First Ballot is resolved.
 */
export function loadManagers(opts = {}) {
  const first = loadBallot(1, opts);
  if (!first) return [];
  return (first.doc?.managers ?? []).map((m) => ({ id: m.id, name: m.name ?? m.id }));
}

export function loadOverrides(opts = {}) {
  return readYamlIfExists(overridesPath(opts))?.overrides ?? [];
}

export function loadResults(opts = {}) {
  return readYamlIfExists(resultsPath(opts));
}

/** A delegate's revealed Pledge Card for ballot n, if a reveal file exists. */
export function loadReveal(n, manager, opts = {}) {
  const doc = readYamlIfExists(join(pledgeDir(n, opts), `${manager}.reveal.yml`));
  if (!doc) return undefined;
  return doc.card ?? doc;
}

/**
 * Per-candidate bid counts for ballot n, for the Floor Fight award. Taken from
 * the ballot record when the resolver wrote them (lot.bid_count, lot.bids or
 * lot.bidders); otherwise counted from the reveals of delegates whose card the
 * resolver accepted (card_status: revealed).
 * @returns {{ballot, candidate, lots: string[], bids: number, bidders: string[]}[]}
 */
export function bidContests(n, ballotDoc, opts = {}) {
  const lots = ballotDoc?.lots ?? [];
  const byCandidate = new Map();
  for (const l of lots) {
    const c = byCandidate.get(l.candidate) ?? { ballot: n, candidate: l.candidate, lots: [], bids: null, bidders: [] };
    if (l.lot_id) c.lots.push(l.lot_id);
    const count = Number.isFinite(l.bid_count) ? l.bid_count
      : Array.isArray(l.bids) ? l.bids.length
        : Number.isFinite(l.bids) ? l.bids
          : Array.isArray(l.bidders) ? l.bidders.length : null;
    if (count !== null) c.bids = Math.max(c.bids ?? 0, count);
    if (Array.isArray(l.bidders)) c.bidders = [...new Set([...c.bidders, ...l.bidders])];
    byCandidate.set(l.candidate, c);
  }
  if ([...byCandidate.values()].every((c) => c.bids === null)) {
    for (const m of ballotDoc?.managers ?? []) {
      if (m.card_status !== "revealed") continue;
      const card = loadReveal(n, m.id, opts);
      for (const b of card?.bids ?? []) {
        const c = byCandidate.get(b.candidate);
        if (c && !c.bidders.includes(m.id)) c.bidders.push(m.id);
      }
    }
    for (const c of byCandidate.values()) c.bids = c.bidders.length;
  }
  return [...byCandidate.values()];
}

/**
 * Everything scoreSeason() needs, read from disk.
 * @returns {{managers, ballots, locks, lockRecords, ballotRecords, overrides, results, seals}}
 *   seals: [{path, state, message}] for every sealed record that is not intact
 */
export function loadSeason(opts = {}) {
  const ballots = {};
  const ballotRecords = {};
  const locks = {};
  const lockRecords = {};
  const seals = [];
  for (const n of recordedBallots("ballots", opts)) {
    const rec = loadBallot(n, opts);
    ballots[n] = rec.doc;
    ballotRecords[n] = rec;
    if (rec.seal.state !== "sealed") seals.push({ path: rec.seal.path, state: rec.seal.state, message: rec.seal.message });
  }
  for (const n of recordedBallots("prices", opts)) {
    const rec = loadLock(n, opts);
    locks[n] = rec.lock;
    lockRecords[n] = rec;
    if (rec.seal.state !== "sealed") seals.push({ path: rec.seal.path, state: rec.seal.state, message: rec.seal.message });
  }
  return {
    managers: loadManagers(opts),
    ballots, ballotRecords, locks, lockRecords,
    overrides: loadOverrides(opts),
    results: loadResults(opts),
    seals,
  };
}

/* ==========================================================================
   Scoring the season — shared by scripts/11_score_ballot.mjs and
   scripts/31_roll_call.mjs, so neither imports the other.
   ========================================================================== */
import { validate } from "../../lib/schema.js";
import { buildBallots, buildEvents } from "../../lib/calendar.js";
import { scoreSeason, lotOutcomes, delegateMetrics, buildState, roundFavors, candidatePool } from "../../lib/economy.js";
import { DIVIDEND_KINDS } from "../../lib/dividends.js";
import { isMissing } from "../../lib/na.js";
import { rankDelegates } from "../../lib/leaderboard.js";
import { ballotAwards, seasonAwards } from "../../lib/awards.js";
import { adjudicationQueue } from "../../lib/settlement.js";
import * as overridesSchema from "../../config/schema/overrides.schema.js";
import * as resultsSchema from "../../config/schema/results.schema.js";
import { encodeDeep } from "./state.js";

/** Validate the league records that are scoring inputs, from `dir`. */
export function validateInputs(loaded, cfg, opts = {}) {
  const errors = [];
  const warnings = [];
  const ov = readYamlIfExists(overridesPath(opts));
  if (ov !== undefined) {
    const r = validate(overridesSchema.schema, ov, { label: "overrides.yml" });
    if (!r.ok) errors.push(...r.errors.map((e) => `overrides.yml: ${e.path || "(root)"} ${e.message}`));
    else {
      const c = overridesSchema.crossChecks(ov);
      errors.push(...c.errors.map((m) => `overrides.yml: ${m}`));
      warnings.push(...c.warnings.map((m) => `overrides.yml: ${m}`));
    }
  }
  if (loaded.results !== undefined) {
    const r = validate(resultsSchema.schema, loaded.results, { label: "results.yml" });
    if (!r.ok) errors.push(...r.errors.map((e) => `results.yml: ${e.path || "(root)"} ${e.message}`));
    else {
      const pool = candidatePool({ ballots: loaded.ballots, locks: loaded.locks }).map((x) => x.id);
      const c = resultsSchema.crossChecks(loaded.results, resultsContext(cfg, { pool }));
      errors.push(...c.errors.map((m) => `results.yml: ${m}`));
      warnings.push(...c.warnings.map((m) => `results.yml: ${m}`));
    }
  }
  for (const s of loaded.seals) errors.push(`${s.path}: ${s.state} — ${s.message.split("\n")[0]}`);
  return { errors, warnings };
}

/**
 * What league/results.yml's cross-checks need from config: the parties, the
 * season status, each party's pledged delegates and the First Ballot's lock day,
 * plus what the plausibility warnings compare against (the ballots, the
 * scheduled contests, results.plausibility and, when given, the candidate pool).
 * `events` (buildEvents, each with its `early` flag) also decides the contests'
 * event links and which are early (the early-state bonus; lib/dividends.js
 * contestLink), the same calendar scoreSeason reads from cfg.league.
 */
export function resultsContext(cfg, { pool = null } = {}) {
  const ballots = buildBallots(cfg.league.calendar);
  return {
    parties: cfg.league.parties, status: cfg.league.league.status,
    delegates: cfg.league.delegates, firstLockDate: ballots[0]?.lock_date ?? null,
    // Plausibility warnings (config/schema/results.schema.js).
    ballots, events: buildEvents(cfg.league.calendar), plausibility: cfg.scoring.results?.plausibility ?? null, pool,
  };
}

/** Score the league in `dir` through lock `through` (and the Roll Call if asked). */
export function scoreLeague({ cfg, dir, through = 1, rollCall = false }) {
  const opts = { dir };
  const calendar = buildBallots(cfg.league.calendar);
  const loaded = loadSeason(opts);
  const season = scoreSeason({
    scoring: cfg.scoring, league: cfg.league, calendar,
    managers: loaded.managers, ballots: loaded.ballots, locks: loaded.locks, overrides: loaded.overrides,
    through, rollCall, results: loaded.results?.nominees ?? [], contests: loaded.results?.contests ?? [],
  });
  return { calendar, loaded, season, opts };
}

/** The season as it stood after step index i (for per-step leaderboards). */
export function seasonAt(season, i) {
  const step = season.steps[i];
  const opening = Object.fromEntries(Object.entries(step.delegates).map(([m, d]) => [m, {
    wealth: d.wealth, escrow: d.escrow, net_worth: d.net_worth,
  }]));
  const steps = season.steps.slice(0, i + 1);
  // Only what was credited by this step: a past ledger is a stable snapshot,
  // never rewritten with later dividends.
  const totals = Object.fromEntries(Object.keys(step.delegates).map((m) => [m,
    roundFavors(steps.flatMap((s) => s.rows)
      .filter((r) => r.manager === m && DIVIDEND_KINDS.includes(r.kind) && !r.voided && !isMissing(r.value))
      .reduce((a, r) => a + r.value, 0))]));
  return {
    ...season,
    steps,
    opening,
    final: step.kind === "roll_call" ? season.final : null,
    dividends: { ...(season.dividends ?? { contests: [] }), totals },
  };
}

export function leaderboardFor(season, managers, cfg) {
  const seed = `${cfg.scoring.endgame.tiebreak_seed}:${cfg.league.league.season}`;
  return rankDelegates(delegateMetrics(season, managers), { seed });
}

/** The YAML document for one ledger step (league/ledger/ballot-NN.yml or roll-call.yml). */
export function ledgerDocument({ ctx, cfg, i }) {
  const { season, loaded, calendar } = ctx;
  const step = season.steps[i];
  const view = seasonAt(season, i);
  const managers = loaded.managers;
  const outcomes = lotOutcomes(view);
  const k = step.lots_ballot;
  const contests = bidContests(k, loaded.ballots[k], ctx.opts);
  const lockRec = loaded.lockRecords[step.ballot];
  const ballotRec = loaded.ballotRecords[k];
  const isRollCall = step.kind === "roll_call";
  const leaderboard = leaderboardFor(view, managers, cfg);
  const awards = ballotAwards({ ballot: k, outcomes, contests, scoring: cfg.scoring });
  const doc = {
    meta: {
      ballot: step.ballot,
      label: isRollCall ? "The Roll Call" : calendar[step.ballot - 1]?.label ?? null,
      kind: step.kind,
      lots_ballot: k,
      price_lock: isRollCall ? null : lockRec ? leagueRef(pricePath(step.ballot, ctx.opts), ctx.opts) : null,
      price_lock_sha256: isRollCall ? null : lockRec?.sha256 ?? null,
      ballot_record: ballotRec ? leagueRef(ballotPath(k, ctx.opts), ctx.opts) : null,
      ballot_record_sha256: ballotRec?.sha256 ?? null,
      scoring_version: cfg.scoring.meta.version,
      generated_by: isRollCall ? "scripts/31_roll_call.mjs" : "scripts/11_score_ballot.mjs",
    },
    parties: season.closes,
    // Opening (liquid) wealth for ballot NN by delegate — what
    // scripts/30_resolve_ballot.mjs reads. NA is {__na: true}, never 0 or null.
    wealth: Object.fromEntries(managers.map((m) => [m.id, step.delegates[m.id].wealth])),
    rows: step.rows,
    rulings: { applied: step.applied, unmatched: step.unmatched },
    delegates: managers.map((m) => ({ id: m.id, ...step.delegates[m.id] })),
    adjudication: adjudicationQueue(step.rows),
    leaderboard,
    awards,
  };
  if (isRollCall) {
    const gavelRows = Object.fromEntries(managers.map((m) => [m.id, step.rows.filter((r) => r.manager === m.id).map((r) => r.id)]));
    const allContests = Object.keys(loaded.ballots).flatMap((n) => bidContests(Number(n), loaded.ballots[n], ctx.opts));
    doc.final = season.final;
    doc.season_awards = seasonAwards({
      outcomes, contests: allContests, leaderboard, final: season.final, rows: gavelRows, scoring: cfg.scoring,
    });
  }
  return encodeDeep(doc);
}

/** generated/state.js payload for ballot n. */
export function stateFor({ ctx, cfg, ballot }) {
  const { season, loaded, calendar } = ctx;
  const lockRec = loaded.lockRecords[ballot];
  // The pool shows the reserve the resolver will use: the Chair's price rulings
  // recorded before the commit deadline, applied exactly as scripts/30 does.
  let lock = loaded.locks[ballot] ?? null;
  if (lockRec?.doc && (loaded.overrides ?? []).some((o) => o.target?.kind === "price" && o.target?.ballot === ballot)) {
    const { doc } = applyPriceRulings(lockRec.doc, loaded.overrides, ballot, cfg.scoring, { commitDeadline: calendar[ballot - 1]?.commit_deadline });
    lock = normaliseLock(doc, ballot);
  }
  const state = buildState({
    ballot,
    season,
    managers: loaded.managers,
    lock,
    poolRef: lockRec ? leagueRef(pricePath(ballot, ctx.opts), ctx.opts) : null,
    resolved: loaded.ballots[ballot] ?? null,
    asOf: calendar[ballot - 1]?.locks_at ?? null,
    scoring: cfg.scoring,
  });
  return { ...state, pool_sha256: lockRec?.sha256 ?? null };
}

/** The current wall-clock time in `timeZone`, as a civil tuple (IO: reads the clock). */
export function civilNow(timeZone, date = new Date()) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
    }).formatToParts(date).map((p) => [p.type, p.value]),
  );
  return { y: +parts.year, m: +parts.month, d: +parts.day, hh: +parts.hour, mm: +parts.minute };
}
