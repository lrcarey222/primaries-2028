#!/usr/bin/env node
/* ============================================================================
   10 — the price lock (docs/design.md sections 2, 3, 4, 5, 12).
   ----------------------------------------------------------------------------
   usage: node scripts/10_price_lock.mjs --week=N | --draft  [--teams=M]
                                        [--dry-run] [--out=PATH] [--now=YYYY-MM-DDTHH:MM]

   --week=N  the weekly lock N (Friday 23:59:59 ET): writes league/prices/week-NN.yml.
             Lock 0 fixes the opening prices; lock k scores week k.
   --draft   the draft-pool lock (calendar.draft.pool_lock): writes
             league/prices/draft.yml, whose eligible candidates are the draftable
             pool and whose prices are the draft board's. It scores nothing.

   Computes every candidate's reference price at the lock (the unchanged
   recipe, lib/market.js), applies the eligibility rules, prices EVERY
   ROSTERED candidate (listed or not, eligible or not: rostered candidates
   score at every lock), applies SETTLEMENT PRICES to a party whose nominee
   this lock sees for the first time (lib/settlement.js: nominee 1.0, every
   other candidate of the party 0.0, the market price kept beside it), marks
   each candidate `eligible` (the market-quality checks, no price floor: in
   the draft pool, claimable on waivers) with its `min_bid` (lib/auction_draft.js:
   max(draft.min_bid_floor, ceil(draft.min_bid_fraction x P x draft.budget)), the least a team may bid
   for it in the draft or on a waiver claim processed at this lock), runs the
   supply check (lib/rosters.js: at least teams x roster.min_per_party of each
   party, and teams x roster.max in all) and the PredictIt cross-check (or records that it was not run), and writes the
   lock SEALED with a .sha256 sidecar (lib/locks.js).

   The lock also seals what league/results.yml held at this moment:
   meta.contest_revisions (delegate dividends are credited only at a lock that
   saw the revision) and meta.nominees (a party settles only at a lock that saw
   its nominee). Lock 0 seals the draft's sha256 (meta.draft_sha256): any later
   edit to league/draft.yml is a scoring error.

   REFUSALS, in the order they are checked:
     - the lock file (or its sidecar) already exists: write-once, no --force;
     - LIVE mode before the lock has taken effect (prices of the future);
     - FIXTURE mode (SKIP_LIVE_DATA, the default) writing into league/: a
       fixture is not a price, so a fixture run prints (--dry-run) or writes to
       --out=PATH, never to league/prices/;
     - lock 0 while league/draft.yml is incomplete or invalid (the draft
       completes before the first weekly lock);
     - the DRAFT-POOL lock when the per-party supply check fails (fewer than
       teams x roster.min_per_party eligible candidates of a party: some team
       could never hold that party): nothing is written and the exit code is
       1. Fewer than teams x roster.max eligible in all is only a warning
       (rosters need not be full). At a weekly lock a thin pool is only
       reported: a lock never misses its time.

   TEAMS: the register (league/roster.yml) sizes the supply check; before
   anyone has registered, teams.max (the conservative choice). --teams=M
   overrides both. The headroom per party and the most teams the pool could
   give each party are printed, so the Chair can confirm a smaller league before
   the draft if the live field is too thin.

   Live runs also append an alias PROPOSAL (confirmed: false) to
   league/aliases.yml for each candidate seen for the first time.
   ============================================================================ */
import yaml from "js-yaml";
import { isAbsolute } from "node:path";
import {
  loadConfigs, readYamlIfExists, readTextIfExists, writeTextAtomic, writeSealedRecord, readSealedRecord,
  listSealedRecords, paths, relative, log, sha256,
} from "./lib/io.js";
import { skipLiveData, modeBanner, isCI } from "./lib/env.js";
import { GapLog } from "./lib/ingest.js";
import { buildWeeks, weekAt, draftWindow, formatCivil, parseCivil, compareCivil, weekTag } from "../lib/calendar.js";
import { sealedRecordPath } from "../lib/locks.js";
import { NA, isNA, isMissing, decode } from "../lib/na.js";
import { buildLockRecord, activeFilter, referencePrice, windowDates, windowMean } from "../lib/market.js";
import { resolveMarkets, aliasesSchema, checkAliases } from "../lib/aliases.js";
import { validate, formatErrors } from "../lib/schema.js";
import { contestSnapshot } from "../lib/dividends.js";
import { nomineeSnapshot, settlingAt } from "../lib/settlement.js";
import { rosterMap } from "../lib/rosters.js";
import * as pm from "./ingesters/polymarket.mjs";
import { loadResults, loadSeason, loadTeams, loadDraft, resultsContext, civilNow, draftPath, draftReplay } from "./lib/league.js";
import * as resultsSchema from "../config/schema/results.schema.js";
import * as draftSchema from "../config/schema/draft.schema.js";

const MS_PER_SECOND = 1000; // literal-ok: milliseconds in a second
const MS_PER_DAY = 86400000; // literal-ok: milliseconds in a day
const DATE_LENGTH = 10; // literal-ok: "YYYY-MM-DD"
const LATE_LOCK_DAYS = 1; // literal-ok: warn when a live lock runs more than a day late

/* --------------------------------------------------------------------------
   Civil time <-> instants, in the league's timezone
   -------------------------------------------------------------------------- */

/** Instant (ms) -> civil "YYYY-MM-DDTHH:MM" in `tz`. */
export function civilOfInstant(ms, tz) {
  return formatCivil(civilNow(tz, new Date(ms)));
}

/** Civil "YYYY-MM-DDTHH:MM" in `tz` -> instant (ms). Two passes settle the offset, DST included. */
export function instantOfCivil(civil, tz) {
  const c = parseCivil(civil);
  const asUtc = Date.UTC(c.y, c.m - 1, c.d, c.hh, c.mm);
  let t = asUtc;
  for (let i = 0; i < 2; i++) { // literal-ok: two fixed-point passes settle a timezone offset
    const seen = parseCivil(civilOfInstant(t, tz));
    const seenUtc = Date.UTC(seen.y, seen.m - 1, seen.d, seen.hh, seen.mm);
    t += asUtc - seenUtc;
  }
  return t;
}

/** Venue {t (unix seconds), p} -> {t, date, civil, p} in `tz`. */
export function datePoints(points, tz) {
  return (points ?? []).map(({ t, p }) => {
    const civil = civilOfInstant(t * MS_PER_SECOND, tz);
    return { t, p, civil, date: civil.slice(0, DATE_LENGTH) };
  });
}

/** Only points from moments before the lock took effect count. */
export function beforeLock(points, locksAt) {
  const lock = parseCivil(locksAt);
  return points.filter((pt) => compareCivil(parseCivil(pt.civil), lock) < 0);
}


/* --------------------------------------------------------------------------
   Arguments
   -------------------------------------------------------------------------- */

export function parseArgs(argv) {
  const out = { week: null, draft: false, teams: null, dryRun: false, out: null, now: null };
  for (const a of argv) {
    const [k, v] = a.replace(/^--/, "").split("=");
    if (k === "week") out.week = Number(v);
    else if (k === "draft") out.draft = true;
    else if (k === "teams") out.teams = Number(v);
    else if (k === "dry-run") out.dryRun = true;
    else if (k === "out") out.out = v;
    else if (k === "now") out.now = v;
    else throw new Error(`unknown argument ${a}`);
  }
  if (out.draft && out.week !== null) throw new Error("--draft and --week=N are two different locks; pass one");
  if (!out.draft && (!Number.isInteger(out.week) || out.week < 0)) throw new Error("--week=N (a whole number >= 0) or --draft is required");
  if (out.teams !== null && (!Number.isInteger(out.teams) || out.teams < 1)) throw new Error("--teams=M must be a positive integer");
  return out;
}

/* --------------------------------------------------------------------------
   Which lock
   -------------------------------------------------------------------------- */

/**
 * The calendar entry of the lock: buildWeeks()'s entry for week k, or for the
 * draft-pool lock {k: null, tag: "draft", lock_date, price_lock, locks_at}.
 */
export function lockEntry(cfg, which) {
  if (which === "draft") {
    const d = draftWindow(cfg.league.calendar);
    return { k: null, tag: "draft", lock_date: d.pool_lock_date, price_lock: d.pool_lock, locks_at: d.pool_locks_at, claim_deadline: null };
  }
  return weekAt(buildWeeks(cfg.league.calendar), which);
}

/* --------------------------------------------------------------------------
   League state the lock reads
   -------------------------------------------------------------------------- */

/** Earlier sealed weekly price locks, verified. A broken seal stops the lock. */
export function loadPriorLocks(k, { records = listSealedRecords(), read = readSealedRecord } = {}) {
  const out = [];
  for (const r of records) {
    if (!r.path.startsWith("league/prices/") || r.k === null || r.k === undefined || (k !== null && r.k >= k)) continue;
    const v = read(r.path);
    if (!v.ok || v.state !== "sealed") throw new Error(`prior lock ${r.path} does not verify (${v.state}): ${v.message}`);
    const doc = yaml.load(v.content);
    out.push({
      k: doc.meta.k, parties: doc.meta.parties, candidates: doc.candidates ?? {},
      contest_revisions: doc.meta.contest_revisions ?? null,
      nominees: doc.meta.nominees ?? null,
    });
  }
  return out;
}

/**
 * The candidates lock k must price whatever the active filter says: those on
 * the rosters in force for week k (lock k closes week k). For lock 0, the
 * drafted rosters (week 1's). [] for the draft-pool lock or before the draft.
 */
export function rosteredForLock(k, { cfg, dir } = {}) {
  if (k === null || k === undefined) return [];
  const loaded = loadSeason(cfg, { dir });
  const doc = loaded.rosters[Math.max(1, k)];
  if (!doc) return [];
  return [...new Set(Object.values(rosterMap(doc)).flat())].sort();
}

export function priorIdsFrom(priorLocks) {
  const ids = [];
  for (const lock of priorLocks) {
    for (const [id, c] of Object.entries(lock.candidates ?? {})) {
      const mid = c.source_refs?.polymarket?.market_id;
      if (mid) ids.push({ id, market_id: String(mid) });
    }
  }
  return ids;
}

export function loadAliases(path = paths.league("aliases.yml")) {
  const doc = readYamlIfExists(path) ?? { version: 1, candidates: null };
  const v = validate(aliasesSchema, doc, { label: relative(path) });
  if (!v.ok) throw new Error(formatErrors(v));
  const cross = checkAliases(doc);
  if (cross.errors.length) throw new Error(`${relative(path)}:\n  ${cross.errors.join("\n  ")}`);
  for (const w of cross.warnings) log.warn(`${relative(path)}: ${w}`);
  return doc;
}

/**
 * Append alias proposals to league/aliases.yml as text, so the Chair's comments
 * survive. Only NEW ids are appended; the result is re-parsed and re-validated
 * before anything is written.
 */
export function appendAliasProposals(proposals, { path = paths.league("aliases.yml"), proposedAt, proposedBy } = {}) {
  if (!proposals.length) return [];
  const text = readTextIfExists(path) ?? "version: 1\ncandidates:\n";
  const doc = yaml.load(text) ?? {};
  const existing = new Set(Object.keys(doc.candidates ?? {}));
  const fresh = proposals.filter((p) => !existing.has(p.id));
  if (!fresh.length) return [];
  if (doc.candidates !== null && doc.candidates !== undefined && Object.keys(doc.candidates).length === 0 && /candidates:\s*\{\}\s*$/.test(text))
    throw new Error(`${relative(path)}: write \`candidates:\` with no value (not {}) so entries can be appended`);
  const block = fresh.map((p) => {
    const entry = { ...p.entry, proposed_at: proposedAt ?? null, proposed_by: proposedBy ?? null, confirmed_by: null, confirmed_at: null, note: null };
    return yaml.dump({ [p.id]: entry }, { lineWidth: 120, noRefs: true, flowLevel: 2 })
      .split("\n").filter(Boolean).map((l) => `  ${l}`).join("\n");
  }).join("\n");
  const next = `${text.endsWith("\n") ? text : `${text}\n`}${block}\n`;
  const parsed = yaml.load(next);
  const v = validate(aliasesSchema, parsed, { label: relative(path) });
  if (!v.ok) throw new Error(`refusing to append alias proposals: ${formatErrors(v)}`);
  writeTextAtomic(path, next);
  return fresh.map((p) => p.id);
}

/* --------------------------------------------------------------------------
   The cross-check input (design section 3)
   -------------------------------------------------------------------------- */

/**
 * PredictIt daily mids over the lock window, per candidate, from
 * league/snapshots/daily/. "not_run" whenever the source is not verified or no
 * snapshot in the window carries PredictIt data: never a silent pass.
 */
export function crosscheckInput({ cfg, lock, snapshotsDir = paths.league("snapshots", "daily"), readSnapshot }) {
  const sourceId = cfg.scoring.market.crosscheck_source;
  const source = cfg.sources.sources?.[sourceId];
  if (!source || source.status !== "verified")
    return {
      status: "not_run",
      reason: `${sourceId} is ${source?.status ?? "missing"}: its terms have not been verified, so the cross-check was NOT run (not passed)`,
      by_candidate: {},
    };
  const read = readSnapshot ?? ((date) => readYamlIfExists(`${snapshotsDir}/${date}.yml`));
  const mids = {};
  let snapshots = 0;
  for (const date of windowDates(lock.lock_date, cfg.scoring.market.window_days)) {
    const snap = read(date);
    if (!snap || snap.predictit?.status !== "ok") continue;
    snapshots++;
    for (const [id, c] of Object.entries(snap.predictit.contracts ?? {})) {
      const mid = decode(c.mid);
      (mids[id] ??= { values: [], confirmed: true, contract_id: c.contract_id });
      if (!isMissing(mid)) mids[id].values.push(mid);
      if (c.confirmed !== true) mids[id].confirmed = false;
    }
  }
  if (snapshots === 0)
    return { status: "not_run", reason: `no ${sourceId} daily snapshot in the window ending ${lock.lock_date}`, by_candidate: {} };
  const by = {};
  for (const [id, m] of Object.entries(mids)) {
    const w = windowMean(m.values);
    by[id] = { mean: w.mean, days: w.days, confirmed: m.confirmed, contract_id: m.contract_id };
  }
  return { status: "run", reason: `${snapshots} daily snapshot(s) in the window`, by_candidate: by };
}

/* --------------------------------------------------------------------------
   Gathering (IO) and computing (pure lib/market.js)
   -------------------------------------------------------------------------- */

function recordFailures(gaps, sourceId, field, failures, at) {
  for (const f of failures ?? []) gaps.record({ source: sourceId, subject: f.subject, field, reason: `fetch_failed: ${f.reason}`, at });
}

/**
 * Fetch (or load fixtures for) everything the lock needs, and compute it.
 * @param {object} args {
 *   cfg, which: k (a lock index) or "draft", lock: override the calendar entry (tests),
 *   teams: override the league size, now, aliases, priorLocks, crosscheck, sources,
 *   rostered: candidate ids to price, results: league/results.yml (contests, nominees),
 *   draftSha: league/draft.yml's sha256 (lock 0) }
 * @returns {Promise<{record, errors, warnings, proposals, gaps, lock, prior}>}
 */
export async function computePriceLock({
  cfg = loadConfigs(), which, lock: lockIn, teams = null, now, aliases, priorLocks, crosscheck, sources, rostered, results, draftSha = null,
} = {}) {
  const tz = cfg.league.calendar.timezone;
  const lock = lockIn ?? lockEntry(cfg, which);
  if (!lock) throw new Error(`lock ${which} is not in config/league.yml calendar.weeks`);
  const kind = which === "draft" || lock.tag === "draft" ? "draft" : "week";
  const k = kind === "draft" ? null : lock.k;
  const mk = cfg.scoring.market;
  const pool = cfg.scoring.pool;
  const gaps = new GapLog();
  const ctxBase = { gaps, sources: sources ?? cfg.sources.sources, defaults: cfg.sources.defaults, now };

  /* Markets. */
  const g = await pm.gamma.run({ ...ctxBase, events: mk.polymarket_events });
  if (isNA(g.data)) throw new Error(`Polymarket Gamma events unavailable — no lock without the scoring source.\n${gaps.summary()}`);
  recordFailures(gaps, "polymarket_gamma", "events", g.data.failures, now);
  const markets = g.data.markets.map((m) => ({
    ...m,
    startDate: m.startDate ? civilOfInstant(Date.parse(m.startDate), tz).slice(0, DATE_LENGTH) : null,
  }));
  for (const party of cfg.league.parties) {
    if (!g.data.events[party]) gaps.record({ source: "polymarket_gamma", subject: party, field: "events", reason: "no event for this party", at: now });
  }

  /* Identity. */
  const aliasDoc = aliases ?? loadAliases();
  const prior = priorLocks ?? (kind === "draft" ? [] : loadPriorLocks(k));
  const active = markets.filter((m) => m.active);
  const priorIds = priorIdsFrom(prior);
  const { ids, proposals } = resolveMarkets(active, aliasDoc, priorIds);

  /* Rostered candidates are priced whatever the active filter says: they score
     for their team at every lock. An inactive market is mapped to its id
     through the aliases and prior locks only (never a new-listing proposal). */
  const rosteredIds = new Set(rostered ?? (kind === "draft" ? [] : rosteredForLock(k, { cfg })));
  if (rosteredIds.size) {
    const taken = new Set(ids.values());
    const inactive = markets.filter((m) => !m.active);
    const r = resolveMarkets(inactive, aliasDoc, priorIds);
    for (const m of inactive) {
      const id = r.ids.get(m.market_id);
      if (r.basis.get(m.market_id) !== "new_listing" && rosteredIds.has(id) && !taken.has(id)) {
        ids.set(m.market_id, id);
        taken.add(id);
      }
    }
  }
  const isRostered = (m) => rosteredIds.has(ids.get(m.market_id));

  /* History, for markets that pass the active filter or are rostered. */
  const lockMs = instantOfCivil(lock.locks_at, tz);
  const spanDays = pool.min_listing_age_days + mk.window_days;
  const lookbackDays = Math.max(spanDays, pool.listing_lookback_days ?? spanDays);
  const tokens = markets
    .filter((m) => m.token_id && ((m.active && activeFilter(m).length === 0) || isRostered(m)))
    .map((m) => m.token_id);
  const h = await pm.history.run({
    ...ctxBase,
    tokens,
    startTs: Math.floor((lockMs - lookbackDays * MS_PER_DAY) / MS_PER_SECOND),
    endTs: Math.floor(lockMs / MS_PER_SECOND),
    fidelity: mk.history_fidelity_minutes,
    maxRangeDays: mk.history_max_range_days,
  });
  const histories = {};
  const firstPoints = {};
  const spanStart = civilOfInstant(lockMs - spanDays * MS_PER_DAY, tz).slice(0, DATE_LENGTH);
  if (!isNA(h.data)) {
    recordFailures(gaps, "polymarket_clob", "prices_history", h.data.failures, now);
    for (const token of tokens) {
      const pts = h.data.histories[token];
      if (!pts) {
        histories[token] = NA;
        gaps.record({ source: "polymarket_clob", subject: token, field: "prices_history", reason: "no history returned", at: now });
        continue;
      }
      const all = beforeLock(datePoints(pts, tz), lock.locks_at);
      histories[token] = all.filter((p) => p.date >= spanStart);
      if (all.length) firstPoints[token] = all.map((p) => p.date).sort()[0];
    }
  } else {
    for (const token of tokens) histories[token] = NA;
  }

  /* Live quotes for every priced candidate: the spread test is a quality check
     for every candidate (there is no price floor). */
  const quoteTokens = tokens.filter((t) => {
    if (isNA(histories[t])) return false;
    const r = referencePrice(histories[t], { lockDate: lock.lock_date, market: mk });
    return !isNA(r.p);
  });
  const q = await pm.quotes.run({ ...ctxBase, tokens: quoteTokens, clock: () => civilOfInstant(Date.now(), tz) });
  const quotes = {};
  if (!isNA(q.data)) {
    recordFailures(gaps, "polymarket_clob", "quotes", q.data.failures, now);
    for (const t of quoteTokens) {
      const r = q.data.quotes[t];
      quotes[t] = r
        ? { mid: r.mid ?? NA, best_bid: r.best_bid ?? NA, best_ask: r.best_ask ?? NA, fetched_at: r.fetched_at ?? null }
        : NA;
    }
  }

  /* Teams: the register sizes the supply check; before it lists anyone, teams.max. */
  const registered = teams === null ? loadTeams().length : 0;
  const t = teams
    ? { count: teams, basis: "--teams flag" }
    : registered
      ? { count: registered, basis: "the team register (league/roster.yml)" }
      : { count: cfg.league.teams.max, basis: "teams.max: nobody has registered yet, so the pool is checked for a full league" };

  /* Settlement: the parties whose nominee this lock sees for the first time. */
  const res = results === undefined ? loadResults() : results;
  const settledBefore = {};
  for (const l of prior) {
    for (const [p, s] of Object.entries(l.parties ?? {})) if (s?.status === "settled" && settledBefore[p] === undefined) settledBefore[p] = s.settled_at ?? l.k;
  }
  const settling = kind === "draft" ? {} : settlingAt({ nominees: res?.nominees ?? [], lock, settledBefore });

  const cc = crosscheck ?? crosscheckInput({ cfg, lock });
  const { record, errors, warnings } = buildLockRecord({
    lock,
    kind,
    scoring: cfg.scoring,
    league: cfg.league,
    teams: t,
    markets,
    ids,
    histories,
    firstPoints,
    rostered: [...rosteredIds],
    settling,
    quotes,
    predictit: cc,
    priorLocks: prior,
    meta: {
      generated_at: now,
      mode: skipLiveData() ? "fixture" : "live",
      sources: {
        scoring: mk.scoring_source,
        metadata: "polymarket_gamma",
        crosscheck: mk.crosscheck_source,
        events: Object.fromEntries(Object.entries(g.data.events).map(([p, e]) => [p, { id: e.id, slug: e.slug, markets: e.markets }])),
        provenance: { gamma: g.provenance, history: h.provenance, quotes: q.provenance },
        price_assumption: "prices-history p is recorded as the source's price; that it is the midpoint is unverified (config/sources.yml polymarket_clob)",
      },
      gaps: gaps.toJSON(),
      // Every contest revision and nominee record in league/results.yml at the
      // lock: dividends are credited, and a party settles, only at a lock that saw it.
      contest_revisions: contestSnapshot(res?.contests ?? []),
      nominees: nomineeSnapshot(res?.nominees ?? []),
      ...(k === 0 ? { draft_sha256: draftSha } : {}),
    },
  });
  return { record, errors, warnings, proposals, gaps, lock, prior };
}

/**
 * league/results.yml's contest rules, run against what this lock is about to
 * seal (the schema, then contestChecks with the earlier locks' snapshots for
 * the append-only rule). The lock is sealed whatever this finds (a lock must
 * not miss its time); its errors are printed loudly.
 * @param {object} args { cfg, results, prior: loadPriorLocks() }
 * @returns {{errors: string[], warnings: string[]}}
 */
export function contestCheckAtLock({ cfg, results, prior = [] }) {
  if (!results) return { errors: [], warnings: [] };
  const v = validate(resultsSchema.schema, results, { label: "results.yml" });
  if (!v.ok) return { errors: v.errors.map((e) => `${e.path || "(root)"} ${e.message}`), warnings: [] };
  const snapshots = Object.fromEntries((prior ?? []).map((l) => [l.k, l.contest_revisions ?? null]));
  const c = resultsSchema.contestChecks(results.contests ?? [], { ...resultsContext(cfg), snapshots });
  return { errors: c.errors, warnings: c.warnings };
}

/**
 * Lock 0 seals the draft: it refuses while league/draft.yml is missing,
 * malformed, invalid or has not ended (lib/auction_draft.js replayDraft against
 * the sealed draft-pool lock and the register: every sale legal, a full
 * rotation with no sale, every team holding each party).
 * @returns {{errors: string[], sha: string|null}}
 */
export function draftCheckAtLock0({ cfg, dir } = {}) {
  const text = readTextIfExists(draftPath({ dir }));
  if (text === undefined) return { errors: ["league/draft.yml does not exist: lock 0 needs the completed draft"], sha: null };
  const draft = yaml.load(text);
  const v = validate(draftSchema.schema, draft, { label: "league/draft.yml" });
  if (!v.ok) return { errors: v.errors.map((e) => `league/draft.yml: ${e.path || "(root)"} ${e.message}`), sha: null };
  const loaded = loadSeason(cfg, { dir });
  if (!loaded.draftLock) return { errors: ["league/prices/draft.yml (the draft-pool lock) is not sealed"], sha: null };
  const c = draftSchema.crossChecks(draft);
  if (c.errors.length) return { errors: c.errors.map((e) => `league/draft.yml: ${e}`), sha: null };
  if (!loaded.teams.length) return { errors: ["league/roster.yml lists no teams: lock 0 needs the completed draft"], sha: null };
  const check = draftReplay({ cfg, draft, teams: loaded.teams, draftLock: loaded.draftLock, requireComplete: true });
  const errors = check.errors.map((e) => `league/draft.yml: ${e}`);
  if (!errors.length && !check.complete) errors.push("league/draft.yml: the draft has not ended");
  return { errors, sha: sha256(text) };
}

export function renderLock(record, { fixture = false } = {}) {
  const tag = record.meta.tag ?? (record.meta.k === null ? "draft" : weekTag(record.meta.k));
  const head = fixture
    ? [
      "# FIXTURE RUN — NOT A LEAGUE RECORD. Computed from tests/fixtures/markets/ (fictional ZZ data)",
      "# by scripts/10_price_lock.mjs with SKIP_LIVE_DATA. Never copy this into league/prices/.",
    ]
    : [
      `# SEALED PRICE LOCK — league/prices/${tag}.yml`,
      `# Written once by scripts/10_price_lock.mjs at ${record.meta.generated_at}. Do not edit: the`,
      "# .sha256 sidecar would fail verification. A correction is a ruling in league/overrides.yml.",
    ];
  return `${head.join("\n")}\n${yaml.dump(record, { lineWidth: 120, noRefs: true, sortKeys: false, flowLevel: 6 })}`;
}

/* --------------------------------------------------------------------------
   Main
   -------------------------------------------------------------------------- */

export async function main(argv = process.argv.slice(2), { readSealed = readSealedRecord, cfg: cfgIn, draftCheck = draftCheckAtLock0 } = {}) {
  const args = parseArgs(argv);
  const cfg = cfgIn ?? loadConfigs();
  const tz = cfg.league.calendar.timezone;
  const fixture = skipLiveData();
  const say = args.dryRun ? (m) => console.error(m) : (m) => console.log(m);
  say(modeBanner());

  const which = args.draft ? "draft" : args.week;
  const target = sealedRecordPath("prices", which);
  const existing = readSealed(target);
  if (existing.state !== "not_yet_written") {
    log.error(`${target} is already sealed (${existing.state}). Price locks are write-once; a correction is a ruling in league/overrides.yml.`);
    return 1;
  }

  const lock = lockEntry(cfg, which);
  if (!lock) { log.error(`lock ${which} is not in the calendar`); return 1; }

  const realNow = formatCivil(civilNow(tz));
  if (!fixture) {
    if (args.now) { log.error("--now is for fixture runs only; a live lock uses the wall clock"); return 1; }
    if (compareCivil(parseCivil(realNow), parseCivil(lock.locks_at)) < 0) {
      log.error(`${lock.tag} locks at ${lock.locks_at} (${tz}); it is ${realNow}. A lock cannot be taken early.`);
      return 1;
    }
    const lateMs = instantOfCivil(realNow, tz) - instantOfCivil(lock.locks_at, tz);
    if (lateMs > LATE_LOCK_DAYS * MS_PER_DAY)
      log.warn(`this lock is running ${Math.floor(lateMs / MS_PER_DAY)} day(s) after ${lock.locks_at}: history is cut at the lock, but live quotes (spread test) are from now`);
  } else if (!args.dryRun && !args.out) {
    log.error("fixture mode (SKIP_LIVE_DATA) never writes to league/prices/. Pass --dry-run to print or --out=PATH to write elsewhere.");
    return 1;
  }
  if (args.out && /(^|[\\/])league[\\/]prices[\\/]/.test(args.out)) {
    log.error("--out may not point into league/prices/; sealed locks are written only by a live run");
    return 1;
  }

  // Lock 0 seals the draft: it must be complete and valid.
  let draftSha = null;
  if (which === 0) {
    const d = draftCheck({ cfg });
    if (d.errors.length) {
      for (const e of d.errors) log.error(e);
      log.error("lock 0 refuses to seal while the draft is incomplete or invalid: the draft completes before the first weekly lock");
      return 1;
    }
    draftSha = d.sha;
  }

  const now = fixture && args.now ? args.now : realNow;
  const result = await computePriceLock({ cfg, which, teams: args.teams, now, draftSha });
  const { record, errors, warnings, proposals, gaps } = result;

  say(`\nPrice lock — ${lock.tag}, lock ${lock.price_lock} ${tz}`);
  for (const [p, s] of Object.entries(record.meta.parties)) {
    say(`  ${p}: ${s.status}${s.settled_at !== null && s.settled_at !== undefined ? ` (settled at lock ${s.settled_at}, nominee ${s.nominee})` : ""}, ${s.eligible} eligible`);
  }
  const sup = record.meta.supply;
  say(`  supply: ${sup.eligible.total} eligible for ${record.meta.teams.count} teams x roster.max = ${sup.required.total} ` +
    `(headroom ${sup.headroom.total}; per-party headroom ${Object.entries(sup.headroom.per_party).map(([p, h]) => `${p} ${h}`).join(", ")}; ` +
    `the pool can give each party to ${sup.max_teams} teams) — ${record.meta.teams.basis}`);
  say(`  cross-check: ${record.meta.crosscheck_status} — ${record.meta.crosscheck_reason}`);
  for (const w of warnings) log.warn(w);
  if (gaps.count) log.warn(`data gaps:\n${gaps.summary()}`);

  if (errors.length) {
    for (const e of errors) log.error(e);
    log.error(`supply check FAILED at the draft-pool lock — nothing written. The pool can give each party to ${sup.max_teams} teams: confirm a league of at most that many teams before the draft.`);
    return 1;
  }

  // The contests this lock seals, checked (never a refusal: see contestCheckAtLock).
  let cc;
  try {
    cc = contestCheckAtLock({ cfg, results: loadResults(), prior: result.prior });
  } catch (e) {
    cc = { errors: [`the contest check itself failed (${e.message}); run npm run validate`], warnings: [] };
  }
  for (const w of cc.warnings) log.warn(`league/results.yml: ${w}`);
  if (cc.errors.length) {
    for (const e of cc.errors) {
      log.error(`league/results.yml: ${e}`);
      if (isCI()) console.log(`::error title=league/results.yml (sealed by this lock)::${e.replace(/\s+/g, " ")}`);
    }
    log.error(`league/results.yml has ${cc.errors.length} contest error(s), and this lock seals it anyway (a lock never misses its time). ` +
      "Scoring stops until they are fixed: append a corrected revision to each contest named (never edit a sealed one).");
  }

  const text = renderLock(record, { fixture });
  if (args.dryRun) {
    process.stdout.write(text);
  } else if (args.out) {
    writeTextAtomic(isAbsolute(args.out) ? args.out : paths.from(args.out), text);
    log.ok(`wrote ${args.out} (not sealed: not a league record)`);
  } else {
    const w = writeSealedRecord(target, text, lock.locks_at);
    log.ok(`sealed ${w.path} + ${w.sidecar} (${w.seal.digest.slice(0, 12)}…)`); // literal-ok: short digest for the log
  }

  if (proposals.length) {
    if (fixture || args.dryRun) {
      say(`alias proposals (not written in a ${fixture ? "fixture" : "dry"} run): ${proposals.map((p) => p.id).join(", ")}`);
    } else {
      const added = appendAliasProposals(proposals, { proposedAt: now, proposedBy: "scripts/10_price_lock.mjs" });
      log.ok(`proposed ${added.length} new alias(es) in league/aliases.yml (confirmed: false): ${added.join(", ")}`);
    }
  }
  return 0;
}

if (process.argv[1]?.endsWith("10_price_lock.mjs")) {
  main().then((code) => { process.exitCode = code; }, (e) => { log.error(e.stack ?? e.message); process.exitCode = 1; });
}
