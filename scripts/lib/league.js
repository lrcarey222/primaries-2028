/* ============================================================================
   LEAGUE — shared readers for the league/ database (docs/design.md section 14).
   ----------------------------------------------------------------------------
   Paths and loaders every pipeline script needs, so no script imports another
   script to borrow a helper. Every loader takes an optional `dir` (the league
   directory) so tests and the rehearsal can point it at a temporary league.

     roster.yml                 the team register (lib/roster.js): the teams
     prices/draft.yml           the draft-pool lock (sealed)
     draft.yml                  the auction draft's nominations and sales (frozen at lock 0)
     prices/week-NN.yml         the weekly price locks (sealed)
     transactions/week-NN.yml   the weekly runs: trades, then waivers (sealed)
     rosters/week-NN.yml        the rosters in force for week NN (derived;
                                replayed from the draft and the sealed
                                transactions on every run and checked)
     claims/week-NN/<team>.yml  waiver claims as filed (run inputs)
     trades/week-NN/<id>.yml    accepted trades as filed (run inputs)
     vetoes.yml, overrides.yml, results.yml
     ledger/week-NN.yml         the scored weeks (recomputed every run)

   TEAMS are read from the register, never retyped.
   ============================================================================ */
import { join } from "node:path";
import yaml from "js-yaml";
import { paths, readTextIfExists, readYamlIfExists, sha256, listFiles } from "./io.js";
import { weekTag, buildWeeks, buildEvents, draftWindow, parseWeekTag, weekAt, formatCivil, parseCivil, compareCivil } from "../../lib/calendar.js";
import { sidecarPathFor, verifySealed } from "../../lib/locks.js";
import { validate } from "../../lib/schema.js";
import { normaliseLock, scoreSeason, buildState, candidatePool, ledgerDrift } from "../../lib/season.js";
import { replayRosters, checkRosterFile, rosterRules } from "../../lib/rosters.js";
import { registeredTeams } from "../../lib/roster.js";
import { nominationOrder, replayDraft, auctionPool, bidRules, draftRulesOf } from "../../lib/auction_draft.js";
import { waiverStandings } from "../../lib/waivers.js";
import { standingsOrder } from "../../lib/leaderboard.js";
import { weeklyAwards, seasonAwards } from "../../lib/awards.js";
import { adjudicationQueue } from "../../lib/settlement.js";
import { termsOf, claimsFileSchema, tradeFileSchema, vetoesSchema } from "../../config/schema/moves.schema.js";
import { parseClaims } from "../../lib/waivers.js";
import { parseTerms, checkVetoes, sideProblem, SIDE_PROBLEM_TEXT } from "../../lib/trades.js";
import { inputsText } from "../../lib/transactions.js";
import { limitProblems } from "../../lib/intake.js";
import * as overridesSchema from "../../config/schema/overrides.schema.js";
import * as resultsSchema from "../../config/schema/results.schema.js";
import { transactionsSchema, checkTransactions } from "../../config/schema/transactions.schema.js";
import { encodeDeep } from "./state.js";

export const LEAGUE_DIR = paths.league();

const at = (dir, ...p) => join(dir ?? LEAGUE_DIR, ...p);
const tagOf = (which) => (which === "draft" ? "draft" : weekTag(which));

export const registerPath = ({ dir } = {}) => at(dir, "roster.yml");
export const draftPath = ({ dir } = {}) => at(dir, "draft.yml");
export const pricePath = (which, { dir } = {}) => at(dir, "prices", `${tagOf(which)}.yml`);
export const transactionsPath = (k, { dir } = {}) => at(dir, "transactions", `${weekTag(k)}.yml`);
export const rostersPath = (k, { dir } = {}) => at(dir, "rosters", `${weekTag(k)}.yml`);
export const ledgerPath = (k, { dir } = {}) => at(dir, "ledger", `${weekTag(k)}.yml`);
export const claimsDir = (k, { dir } = {}) => at(dir, "claims", weekTag(k));
export const tradesDir = (k, { dir } = {}) => at(dir, "trades", weekTag(k));
export const vetoesPath = ({ dir } = {}) => at(dir, "vetoes.yml");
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
 * Read a sealed record and check its seal. undefined when the file does not
 * exist yet; otherwise { doc, text, seal, sha256 } where seal is lib/locks.js
 * verifySealed()'s result (state sealed | unsealed | modified | ...).
 */
export function readSealed(full, opts = {}) {
  const text = readTextIfExists(full);
  if (text === undefined) {
    const side = readTextIfExists(sidecarPathFor(full));
    if (side === undefined) return undefined;
    return { doc: null, text: undefined, seal: verifySealed({ path: leagueRef(full, opts), content: undefined, sidecarText: side, hash: sha256 }), sha256: null };
  }
  const sidecarText = readTextIfExists(sidecarPathFor(full));
  const seal = verifySealed({ path: leagueRef(full, opts), content: text, sidecarText, hash: sha256 });
  return { doc: yaml.load(text), text, seal, sha256: sha256(text) };
}

/** Lock k's price record (or the draft-pool lock), normalised, or undefined. */
export function loadLock(which, opts = {}) {
  const rec = readSealed(pricePath(which, opts), opts);
  if (!rec || !rec.doc) return rec;
  return { ...rec, lock: normaliseLock(rec.doc, which === "draft" ? null : which) };
}

/** Every lock index with a week-NN file in `sub` (prices | transactions | rosters | ledger), ascending. */
export function recordedWeeks(sub, { dir } = {}) {
  return listFiles(at(dir, sub), { extension: ".yml" })
    .map((name) => parseWeekTag(name.replace(/\.yml$/, "")))
    .filter((k) => k !== null)
    .sort((a, b) => a - b);
}

export const loadRegister = (opts = {}) => readYamlIfExists(registerPath(opts));
/** The registered teams [{id, name}] (league/roster.yml). */
export const loadTeams = (opts = {}) => registeredTeams(loadRegister(opts));
export const loadDraft = (opts = {}) => readYamlIfExists(draftPath(opts));
export const loadOverrides = (opts = {}) => readYamlIfExists(overridesPath(opts))?.overrides ?? [];
export const loadResults = (opts = {}) => readYamlIfExists(resultsPath(opts));
export const loadVetoes = (opts = {}) => readYamlIfExists(vetoesPath(opts))?.vetoes ?? [];

/** The waiver claim files for lock k: [{week, team, claims, submitted_at, server_at, source, ...}]. */
export function loadClaims(k, opts = {}) {
  const dir = claimsDir(k, opts);
  return listFiles(dir, { extension: ".yml" }).map((n) => readYamlIfExists(join(dir, n))).filter(Boolean);
}

/** The accepted trades for lock k: [{terms, accepted_at, server_at, file}]. */
export function loadTrades(k, opts = {}) {
  const dir = tradesDir(k, opts);
  return listFiles(dir, { extension: ".yml" }).map((n) => readYamlIfExists(join(dir, n))).filter(Boolean)
    .map((f) => ({ terms: termsOf(f), accepted_at: f.accepted_at ?? null, server_at: f.server_at ?? null, file: f }));
}

/** The nomination order: the Chair's, else seeded by order_seed or the pool lock's sha256. null before it is known. */
export function draftOrderOf({ draft, teams, poolSha }) {
  if (!draft || !teams.length) return null;
  try {
    return nominationOrder({ teams: teams.map((t) => t.id), order: draft.order ?? null, seed: draft.order_seed ?? poolSha });
  } catch {
    return null;
  }
}

/**
 * Replay league/draft.yml against the sealed draft-pool lock and the register
 * (lib/auction_draft.js replayDraft): rosters, unspent cash, the next
 * nominator, errors. null before the pool lock is sealed or with no teams.
 * The budget, the minimum-bid floor and the roster rules are the ones the
 * draft-pool lock sealed (lib/auction_draft.js draftRulesOf); a config value
 * that differs is added to errors by name (and listed in `drift`), while
 * `complete` and the replay itself keep to the sealed rules.
 * @param {object} args { cfg, draft, teams: [{id}], draftLock: {doc, sha256}, requireComplete, withLimits }
 * @returns {object|null} replayDraft()'s result plus drift: string[] and
 *   sealed: {budget, floor, rules}
 */
export function draftReplay({ cfg, draft, teams, draftLock, requireComplete = false, withLimits = true }) {
  if (!draft || !draftLock?.doc || !teams.length) return null;
  // The draft is replayed under the rules the draft-pool lock sealed (budget,
  // floor, roster.max, min_per_party), never under later config edits; any
  // difference is an error by name, but the replay (and the rosters and
  // week-1 FAAB it gives) stays the draft's own.
  const sealed = draftRulesOf(draftLock.doc, { bid: bidRules(cfg.scoring), rules: rosterRules(cfg.league) });
  const r = replayDraft({
    draft, pool: auctionPool(draftLock.doc, sealed.bid), teams: teams.map((t) => t.id), rules: sealed.rules,
    budget: sealed.budget, defaultSeed: draftLock.sha256, limits: withLimits ? cfg.league.teams : null, requireComplete,
  });
  return { ...r, errors: [...r.errors, ...sealed.drift], drift: sealed.drift, sealed: { budget: sealed.budget, floor: sealed.floor, rules: sealed.rules } };
}

/**
 * Everything the season needs, read from disk.
 * @returns {{teams, register, draft, draftLock, draftReplay, locks, lockRecords, transactions, transactionRecords,
 *   rosters, rosterErrors, overrides, results, vetoes, seals, ledgers}}
 *   draftReplay   lib/auction_draft.js replayDraft() of league/draft.yml (null before the pool lock)
 *   rosters   {k: roster document in force for week k}, derived (replayRosters) once the draft is complete
 *   rosterErrors  replay errors, plus any league/rosters/week-NN.yml that differs from the derived one
 *   seals     [{path, state, message}] for every sealed record that is not intact
 *   ledgers   {k: parsed league/ledger/week-NN.yml} as published
 */
export function loadSeason(cfg, opts = {}) {
  const seals = [];
  const sealedOk = (rec) => {
    if (rec && rec.seal.state !== "sealed") seals.push({ path: rec.seal.path, state: rec.seal.state, message: rec.seal.message });
    return rec?.doc ? rec : undefined;
  };
  const teams = loadTeams(opts);
  const draft = loadDraft(opts);
  const draftLock = sealedOk(loadLock("draft", opts));
  const locks = {};
  const lockRecords = {};
  for (const k of recordedWeeks("prices", opts)) {
    const rec = sealedOk(loadLock(k, opts));
    if (!rec) continue;
    locks[k] = rec.lock;
    lockRecords[k] = rec;
  }
  const transactions = {};
  const transactionRecords = {};
  for (const k of recordedWeeks("transactions", opts)) {
    const rec = sealedOk(readSealed(transactionsPath(k, opts), opts));
    if (!rec) continue;
    transactions[k] = rec.doc;
    transactionRecords[k] = rec;
  }
  const rosterErrors = [];
  const rosters = {};
  // The league size is the validator's and lock 0's to police (teams.min..max);
  // the rosters derive from any draft that has ended cleanly.
  const replayed = draftReplay({ cfg, draft, teams, draftLock, withLimits: false });
  if (replayed?.complete) {
    const r = replayRosters({
      teams: teams.map((t) => t.id), draft: replayed, transactions: Object.values(transactions), rules: replayed.sealed.rules,
    });
    rosterErrors.push(...r.errors);
    r.weeks.forEach((doc) => { rosters[doc.week] = doc; });
    for (const k of recordedWeeks("rosters", opts)) {
      const onDisk = readYamlIfExists(rostersPath(k, opts));
      if (!rosters[k]) { rosterErrors.push(`league/rosters/${weekTag(k)}.yml exists, but the draft and sealed transactions give rosters only through week ${Math.max(0, ...Object.keys(rosters).map(Number))}`); continue; }
      rosterErrors.push(...checkRosterFile(onDisk, rosters[k]));
    }
  }
  const ledgers = {};
  for (const k of recordedWeeks("ledger", opts)) ledgers[k] = readYamlIfExists(ledgerPath(k, opts));
  return {
    teams, register: loadRegister(opts), draft, draftLock, draftReplay: replayed, locks, lockRecords, transactions, transactionRecords,
    rosters, rosterErrors, overrides: loadOverrides(opts), results: loadResults(opts), vetoes: loadVetoes(opts), seals, ledgers,
  };
}

/** Validate the league records that are scoring inputs. */
export function validateInputs(loaded, cfg, opts = {}) {
  const errors = [];
  const warnings = [];
  const ov = readYamlIfExists(overridesPath(opts));
  if (ov !== undefined) {
    const r = validate(overridesSchema.schema, ov, { label: "overrides.yml" });
    if (!r.ok) errors.push(...r.errors.map((e) => `overrides.yml: ${e.path || "(root)"} ${e.message}`));
    else {
      const c = overridesSchema.crossChecks(ov, { points: cfg?.scoring?.points ?? null, tick: cfg?.scoring?.market?.price_precision ?? null });
      errors.push(...c.errors.map((m) => `overrides.yml: ${m}`));
      warnings.push(...c.warnings.map((m) => `overrides.yml: ${m}`));
    }
  }
  if (loaded.results !== undefined) {
    const r = validate(resultsSchema.schema, loaded.results, { label: "results.yml" });
    if (!r.ok) errors.push(...r.errors.map((e) => `results.yml: ${e.path || "(root)"} ${e.message}`));
    else {
      const c = resultsSchema.crossChecks(loaded.results, resultsContext(cfg, {
        pool: candidatePool(loaded.locks).map((x) => x.id),
      }));
      errors.push(...c.errors.map((m) => `results.yml: ${m}`));
      warnings.push(...c.warnings.map((m) => `results.yml: ${m}`));
    }
  }
  for (const [k, doc] of Object.entries(loaded.transactions ?? {})) {
    const v = validate(transactionsSchema, doc, { label: `transactions/${weekTag(Number(k))}.yml` });
    if (!v.ok) errors.push(...v.errors.map((e) => `transactions/${weekTag(Number(k))}.yml: ${e.path || "(root)"} ${e.message}`));
    else errors.push(...checkTransactions(doc).errors.map((m) => `transactions/${weekTag(Number(k))}.yml: ${m}`));
  }
  errors.push(...(loaded.rosterErrors ?? []));
  for (const s of loaded.seals) errors.push(`${s.path}: ${s.state} — ${s.message.split("\n")[0]}`);
  return { errors, warnings };
}

/**
 * The Chair's team, by id (config/firebase.yml chair_team), or null. The one
 * key 30 (hand-recorded vetoes), 33 (Firebase vetoes) and 40 (the rules) read,
 * so the rule that the Chair may not veto their own team's trade holds on
 * every path.
 */
export const chairTeamOf = (cfg) => cfg.firebase?.chair_team ?? null;

/**
 * Load and check lock k's run inputs: the claim files (schema, parseClaims,
 * at most waivers.max_claims claims, filed
 * for this lock by a registered team, submitted by the claim deadline) and the
 * accepted trades (schema, parseTerms, sideProblem, at most trades.max_per_side candidates
 * a side, accepted by the deadline), and the vetoes. The count caps
 * (lib/intake.js limitProblems) are checked here as well as at filing, so a
 * file committed straight into league/ cannot exceed them. Bad files are
 * errors: the run does not guess.
 */
export function runInputs({ cfg, ctx, k, lock }) {
  const errors = [];
  const warnings = [];
  const teamIds = new Set(ctx.loaded.teams.map((t) => t.id));
  const deadline = parseCivil(lock.claim_deadline);
  const limits = { waivers: cfg.scoring?.waivers, trades: cfg.scoring?.trades, draft: cfg.scoring?.draft };
  const claims = [];
  for (const f of loadClaims(k, ctx.opts)) {
    const where = `league/claims/${weekTag(k)}/${f?.team ?? "?"}.yml`;
    const v = validate(claimsFileSchema, f, { label: where });
    if (!v.ok) { errors.push(...v.errors.map((e) => `${where}: ${e.path || "(root)"} ${e.message}`)); continue; }
    const p = parseClaims({ week: f.week, team: f.team, claims: f.claims });
    if (!p.ok) { errors.push(...p.errors.map((e) => `${where}: ${e}`)); continue; }
    const over = limitProblems("claims", p.doc, limits);
    if (over.length) { errors.push(...over.map((e) => `${where}: ${e}`)); continue; }
    if (f.week !== k) { errors.push(`${where}: filed for lock ${f.week}`); continue; }
    if (!teamIds.has(f.team)) { errors.push(`${where}: ${f.team} is not in the team register`); continue; }
    if (compareCivil(parseCivil(f.submitted_at), deadline) > 0) { errors.push(`${where}: submitted ${f.submitted_at}, after the claim deadline ${lock.claim_deadline}`); continue; }
    claims.push(p.doc);
  }
  const trades = [];
  for (const t of loadTrades(k, ctx.opts)) {
    const where = `league/trades/${weekTag(k)}/${t.file?.id ?? "?"}.yml`;
    const v = validate(tradeFileSchema, t.file, { label: where });
    if (!v.ok) { errors.push(...v.errors.map((e) => `${where}: ${e.path || "(root)"} ${e.message}`)); continue; }
    const p = parseTerms(t.terms);
    if (!p.ok) { errors.push(...p.errors.map((e) => `${where}: ${e}`)); continue; }
    const overT = limitProblems("trade", p.terms, limits);
    if (overT.length) { errors.push(...overT.map((e) => `${where}: ${e}`)); continue; }
    if (p.terms.week !== k) { errors.push(`${where}: filed for lock ${p.terms.week}`); continue; }
    if (p.terms.from === p.terms.to) { errors.push(`${where}: a team cannot trade with itself`); continue; }
    // What the trade must move (a side may give FAAB only; dollars for dollars is not a trade).
    const shape = sideProblem(p.terms.from_gives, p.terms.to_gives);
    if (shape) { errors.push(`${where}: ${SIDE_PROBLEM_TEXT[shape]}`); continue; }
    if (![p.terms.from, p.terms.to].every((x) => teamIds.has(x))) { errors.push(`${where}: a side is not in the team register`); continue; }
    if (compareCivil(parseCivil(formatCivil(parseCivil(t.accepted_at))), deadline) > 0) { errors.push(`${where}: accepted ${t.accepted_at}, after the claim deadline`); continue; }
    trades.push({ terms: p.terms, accepted_at: formatCivil(parseCivil(t.accepted_at)), server_at: t.server_at ?? null });
  }
  const vdoc = readYamlIfExists(vetoesPath(ctx.opts));
  let vetoes = [];
  if (vdoc !== undefined) {
    const v = validate(vetoesSchema, vdoc, { label: "league/vetoes.yml" });
    if (!v.ok) errors.push(...v.errors.map((e) => `league/vetoes.yml: ${e.path || "(root)"} ${e.message}`));
    else {
      vetoes = (vdoc.vetoes ?? []).map((x) => ({ ...x, recorded_at: formatCivil(parseCivil(x.recorded_at)) }));
      const chairTeam = chairTeamOf(cfg);
      const mine = vetoes.filter((x) => x.week === k);
      if (chairTeam !== null && !teamIds.has(chairTeam))
        errors.push(`config/firebase.yml chair_team ${chairTeam} is not a team in league/roster.yml: the rule that the Chair may not veto their own team's trade cannot be checked`);
      if (chairTeam === null && mine.length)
        warnings.push("config/firebase.yml chair_team is not set: the rule that the Chair may not veto a trade their own team is in cannot be checked for hand-recorded vetoes");
      const c = checkVetoes(mine, { weeks: ctx.weeks, trades: trades.map((t) => t.terms), chairTeam });
      errors.push(...c.errors.map((m) => `league/vetoes.yml: ${m}`));
      warnings.push(...c.warnings.map((m) => `league/vetoes.yml: ${m}`));
    }
  }
  return { claims, trades, vetoes, errors, warnings };
}

/**
 * Every sealed transaction run whose inputs or price lock no longer match what
 * it recorded. For each league/transactions/week-NN.yml (k >= 1) the claim,
 * trade and veto files for lock NN are re-read and re-hashed (inputsText) and
 * compared with meta.inputs_sha256, and meta.prices_sha256 is compared with the
 * sealed price lock's digest. Records whose digests are null (calibrator
 * fixtures) are skipped.
 * @returns {string[]} errors
 */
export function sealedInputIssues({ cfg, ctx }) {
  const errors = [];
  for (const [key, record] of Object.entries(ctx.loaded.transactions ?? {})) {
    const k = Number(key);
    const meta = record?.meta ?? {};
    if (k < 1) continue;
    const tag = weekTag(k);
    if (meta.prices_sha256) {
      const lockSha = ctx.loaded.lockRecords?.[k]?.sha256 ?? null;
      if (lockSha !== meta.prices_sha256)
        errors.push(`league/transactions/${tag}.yml: prices_sha256 ${meta.prices_sha256.slice(0, 12)} does not match the sealed league/prices/${tag}.yml (${lockSha ? lockSha.slice(0, 12) : "missing"})`);
    }
    if (!meta.inputs_sha256) continue;
    const lock = weekAt(ctx.weeks, k);
    if (!lock) continue;
    const inp = runInputs({ cfg, ctx, k, lock });
    const now = sha256(inputsText({ k, claims: inp.claims, trades: inp.trades, vetoes: inp.vetoes }));
    if (inp.errors.length || now !== meta.inputs_sha256)
      errors.push(`league/claims/${tag}, league/trades/${tag} or league/vetoes.yml (lock ${k}) changed after the sealed run: inputs_sha256 ${meta.inputs_sha256.slice(0, 12)} recorded, ${now.slice(0, 12)} on disk${inp.errors.length ? ` (${inp.errors[0]})` : ""}`);
  }
  return errors;
}

/**
 * What league/results.yml's cross-checks need from config: the parties, the
 * season status, each party's pledged delegates, lock 0's and the last lock's
 * days, the scheduled contests (event links, early-state bonus), the
 * plausibility bands and, when given, the candidate pool.
 */
export function resultsContext(cfg, { pool = null } = {}) {
  const weeks = buildWeeks(cfg.league.calendar);
  return {
    parties: cfg.league.parties, status: cfg.league.league.status,
    delegates: cfg.league.delegates,
    firstLockDate: weeks[0]?.lock_date ?? null,
    lastLockDate: weeks[weeks.length - 1]?.lock_date ?? null,
    events: buildEvents(cfg.league.calendar), plausibility: cfg.scoring.results?.plausibility ?? null, pool,
  };
}

/** Score the league in `dir` through lock `through` (default: every scorable week). */
export function scoreLeague({ cfg, dir, through = null }) {
  const opts = { dir };
  const weeks = buildWeeks(cfg.league.calendar);
  const loaded = loadSeason(cfg, opts);
  const season = scoreSeason({
    scoring: cfg.scoring, league: cfg.league, weeks, teams: loaded.teams,
    locks: loaded.locks, rosters: loaded.rosters, contests: loaded.results?.contests ?? [],
    nominees: loaded.results?.nominees ?? [], overrides: loaded.overrides, through,
  });
  const drift = ledgerDrift({
    season,
    published: Object.fromEntries(Object.entries(loaded.ledgers).filter(([k]) => Number(k) <= season.scored_through)),
  });
  return { weeks, loaded, season, drift, opts };
}

/** The YAML document for one scored week (league/ledger/week-NN.yml). */
export function ledgerDocument({ ctx, cfg, k }) {
  const { season, loaded } = ctx;
  const week = season.weeks.find((w) => w.k === k);
  const lockRec = loaded.lockRecords[k];
  const openRec = loaded.lockRecords[k - 1];
  const final = season.complete && k === season.final_lock;
  const doc = {
    meta: {
      week: k,
      tag: weekTag(k),
      price_lock: lockRec ? leagueRef(pricePath(k, ctx.opts), ctx.opts) : null,
      price_lock_sha256: lockRec?.sha256 ?? null,
      opening_lock_sha256: openRec?.sha256 ?? null,
      rosters: leagueRef(rostersPath(k, ctx.opts), ctx.opts),
      scoring_version: cfg.scoring.meta.version,
      frozen_parties: week.frozen,
      final_week: final,
      generated_by: "scripts/11_score_week.mjs",
    },
    scores: week.scores,
    matchups: { pairs: week.matchups.pairs, bye: week.matchups.bye },
    rows: week.rows,
    rulings: { applied: week.applied, unmatched: week.unmatched },
    totals: week.totals,
    records: week.records,
    standings: week.standings,
    standings_order: standingsOrder(week.standings),
    adjudication: adjudicationQueue(week.rows),
    awards: weeklyAwards({ week }),
  };
  if (final) doc.season_awards = seasonAwards({ season, scoring: cfg.scoring });
  return encodeDeep(doc);
}

/**
 * The standings the waiver run at lock k uses (lib/waivers.js waiverStandings):
 * the draft's nomination order for lock 1; from lock 2 the standings published after week
 * k-1 (league/ledger/week-(k-1).yml standings_order, else recomputed).
 */
export function standingsForLock({ ctx, k }) {
  const { loaded, season } = ctx;
  if (k === 1) {
    const order = draftOrderOf({ draft: loaded.draft, teams: loaded.teams, poolSha: loaded.draftLock?.sha256 ?? null });
    return waiverStandings({ k, draftOrder: order });
  }
  const published = loaded.ledgers[k - 1]?.standings_order;
  if (Array.isArray(published) && published.length) return waiverStandings({ k, published });
  const week = season.weeks.find((w) => w.k === k - 1);
  if (!week) throw new Error(`lock ${k}'s waiver run needs the standings after week ${k - 1}, which has not been scored`);
  return waiverStandings({ k, published: standingsOrder(week.standings) });
}

/**
 * generated/state.js payload.
 * @param {object} args { ctx, cfg, now: {phase, k, lock, last} from lib/calendar.js currentWeek }
 */
export function stateFor({ ctx, cfg, now = null, scheduleAhead = 0 }) {
  const { season, loaded, weeks } = ctx;
  const week = season.scored_through + 1;
  const latest = Math.max(-1, ...Object.keys(loaded.locks).map(Number));
  const lockRec = latest >= 0 ? loaded.lockRecords[latest] : null;
  const pending = loaded.trades ?? [];
  const w = weekAt(weeks, week);
  const lastK = weeks.length ? weeks[weeks.length - 1].k : week;
  const ahead = [];
  for (let k = week; k <= Math.min(lastK, week + scheduleAhead); k++) ahead.push(k);
  return buildState({
    season,
    teams: loaded.teams,
    // The rosters in force for the coming week; until lock k's transactions
    // run, the latest known ones (scripts/30 refreshes the state after it runs).
    rosters: loaded.rosters[week] ?? loaded.rosters[Math.max(0, ...Object.keys(loaded.rosters).map(Number))] ?? null,
    lock: lockRec?.lock ?? null,
    week: loaded.teams.length ? week : null,
    phase: now?.phase ?? null,
    deadlines: {
      claim_deadline: w?.claim_deadline ?? null,
      lock: w?.price_lock ?? null,
      trade_deadline: cfg.league.calendar.trade_deadline ? formatCivil(parseCivil(cfg.league.calendar.trade_deadline), { withTime: false }) : null,
      draft: draftWindow(cfg.league.calendar),
    },
    scheduleWeeks: loaded.teams.length >= 2 ? ahead : [],
    tradesPending: pending,
    poolRef: lockRec ? leagueRef(pricePath(latest, ctx.opts), ctx.opts) : null,
    asOf: lockRec?.lock?.locks_at ?? null,
    scoring: cfg.scoring,
  });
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
