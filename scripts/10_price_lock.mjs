#!/usr/bin/env node
/* ============================================================================
   10 — the price lock (docs/design.md sections 2.1, 3, 4).
   ----------------------------------------------------------------------------
   usage: node scripts/10_price_lock.mjs --ballot=N [--managers=M]
                                        [--dry-run] [--out=PATH] [--now=YYYY-MM-DDTHH:MM]

   Computes every candidate's reference price at ballot N's lock, applies the
   eligibility rules, sizes the lots, checks pool supply, runs the PredictIt
   cross-check (or records that it was not run), and writes
   league/prices/ballot-NN.yml SEALED with a .sha256 sidecar (lib/locks.js).

   REFUSALS, in the order they are checked:
     - the lock file (or its sidecar) already exists: write-once, no --force;
     - LIVE mode before the lock has taken effect (prices of the future);
     - FIXTURE mode (SKIP_LIVE_DATA, the default) writing into league/: a
       fixture is not a price, so a fixture run prints (--dry-run) or writes to
       --out=PATH, never to league/prices/;
     - the supply check fails (sum of lots < managers x holdings.min, or a party
       below managers x party_min): nothing is written and the exit code is 1.

   MANAGERS: delegates are not configured in advance (league/README.md). Before
   the First Ballot is resolved the lock sizes the pool for managers.max (the
   conservative choice: more lots, never fewer than the league needs); after it,
   for the roster minted in league/ballots/ballot-01.yml. --managers=M overrides
   both.

   DELEGATE DIVIDENDS: the lock also seals what league/results.yml held at this
   moment, as meta.contest_revisions (lib/dividends.js contestSnapshot). A
   contest revision is credited only at a lock that saw it, so one committed
   after this lock (whatever its recorded_at says) lands at the next lock, and
   a revision a lock saw cannot be edited or deleted unnoticed. Each entry
   carries the revision's recorded_at, delegates and contest_delegates and its
   contest's event link (null when absent), the inputs of the early-state
   bonus included; a lock sealed before those two fields existed simply lacks
   them and is compared on the rest.

   Live runs also append an alias PROPOSAL (confirmed: false) to
   league/aliases.yml for each candidate seen for the first time.
   ============================================================================ */
import yaml from "js-yaml";
import { isAbsolute } from "node:path";
import {
  loadConfigs, readYamlIfExists, readTextIfExists, writeTextAtomic, writeSealedRecord, readSealedRecord,
  listSealedRecords, paths, relative, log,
} from "./lib/io.js";
import { skipLiveData, modeBanner, isCI } from "./lib/env.js";
import { GapLog } from "./lib/ingest.js";
import { buildBallots, lastBallotByParty, formatCivil, parseCivil, compareCivil } from "../lib/calendar.js";
import { sealedRecordPath } from "../lib/locks.js";
import { NA, isNA, isMissing, decode } from "../lib/na.js";
import { buildLockRecord, activeFilter, referencePrice, windowDates, windowMean } from "../lib/market.js";
import { resolveMarkets, aliasesSchema, checkAliases } from "../lib/aliases.js";
import { validate, formatErrors } from "../lib/schema.js";
import * as pm from "./ingesters/polymarket.mjs";
import { civilNow } from "./22_current_ballot.mjs";
import { loadManagers, loadBallot, loadResults, resultsContext } from "./lib/league.js";
import { contestSnapshot } from "../lib/dividends.js";
import * as resultsSchema from "../config/schema/results.schema.js";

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
  const out = { ballot: null, managers: null, dryRun: false, out: null, now: null };
  for (const a of argv) {
    const [k, v] = a.replace(/^--/, "").split("=");
    if (k === "ballot") out.ballot = Number(v);
    else if (k === "managers") out.managers = Number(v);
    else if (k === "dry-run") out.dryRun = true;
    else if (k === "out") out.out = v;
    else if (k === "now") out.now = v;
    else throw new Error(`unknown argument ${a}`);
  }
  if (!Number.isInteger(out.ballot) || out.ballot < 1) throw new Error("--ballot=N is required (a positive integer)");
  if (out.managers !== null && (!Number.isInteger(out.managers) || out.managers < 1)) throw new Error("--managers=M must be a positive integer");
  return out;
}

/* --------------------------------------------------------------------------
   League state the lock reads
   -------------------------------------------------------------------------- */

/** Earlier sealed price locks, verified. A broken seal stops the lock. */
export function loadPriorLocks(ballotNumber, { records = listSealedRecords(), read = readSealedRecord } = {}) {
  const out = [];
  for (const r of records) {
    if (!r.path.startsWith("league/prices/") || r.ballot >= ballotNumber) continue;
    const v = read(r.path);
    if (!v.ok || v.state !== "sealed") throw new Error(`prior lock ${r.path} does not verify (${v.state}): ${v.message}`);
    const doc = yaml.load(v.content);
    out.push({
      ballot: doc.meta.ballot, parties: doc.meta.parties, candidates: doc.candidates ?? {},
      // What that lock sealed of league/results.yml (null: sealed before snapshots).
      contest_revisions: doc.meta.contest_revisions ?? null,
    });
  }
  return out;
}

/**
 * Candidates a delegate won on ballot n-1 (from its sealed record), i.e. the
 * stakes ballot n's lock must price. [] for the First Ballot or before n-1 is
 * resolved.
 */
export function heldFromPreviousBallot(ballotNumber, { load = loadBallot } = {}) {
  if (ballotNumber <= 1) return [];
  const rec = load(ballotNumber - 1);
  const lots = rec?.doc?.lots ?? [];
  return [...new Set(lots.filter((l) => l.winner).map((l) => l.candidate))].sort();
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
export function crosscheckInput({ cfg, ballot, snapshotsDir = paths.league("snapshots", "daily"), readSnapshot }) {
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
  for (const date of windowDates(ballot.lock_date, cfg.scoring.market.window_days)) {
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
    return { status: "not_run", reason: `no ${sourceId} daily snapshot in the window ending ${ballot.lock_date}`, by_candidate: {} };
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
 * @returns {Promise<{record, errors, warnings, proposals, gaps, ballot, prior}>} prior: the earlier locks read (loadPriorLocks)
 */
export async function computePriceLock({
  cfg = loadConfigs(), ballotNumber, managers = null, now, aliases, priorLocks, crosscheck, sources, roster, held, contests,
} = {}) {
  const tz = cfg.league.calendar.timezone;
  const ballots = buildBallots(cfg.league.calendar);
  const ballot = ballots.find((b) => b.ballot === ballotNumber);
  if (!ballot) throw new Error(`ballot ${ballotNumber} is not in config/league.yml calendar.ballots (1..${ballots.length})`);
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
  const prior = priorLocks ?? loadPriorLocks(ballotNumber);
  const active = markets.filter((m) => m.active);
  const priorIds = priorIdsFrom(prior);
  const { ids, proposals } = resolveMarkets(active, aliasDoc, priorIds);

  /* Held candidates (won on the previous ballot) are priced whatever the active
     filter says: their stake is marked at this lock, and a missing price would
     make the holder's wealth NA and stop the next auction for everyone. An
     inactive market is mapped to its id through the aliases and prior locks
     only (never a new-listing proposal). */
  const heldIds = new Set(held ?? heldFromPreviousBallot(ballotNumber));
  if (heldIds.size) {
    const taken = new Set(ids.values());
    const inactive = markets.filter((m) => !m.active);
    const r = resolveMarkets(inactive, aliasDoc, priorIds);
    for (const m of inactive) {
      const id = r.ids.get(m.market_id);
      if (r.basis.get(m.market_id) !== "new_listing" && heldIds.has(id) && !taken.has(id)) {
        ids.set(m.market_id, id);
        taken.add(id);
      }
    }
  }
  const isHeld = (m) => heldIds.has(ids.get(m.market_id));

  /* History, for markets that pass the active filter or are held. The price
     uses min_listing_age_days + window_days of it, as always; the listing-age
     test looks further back (pool.listing_lookback_days), because sparse
     history can leave an old market with no point just past the age cutoff. */
  const lockMs = instantOfCivil(ballot.locks_at, tz);
  const spanDays = pool.min_listing_age_days + mk.window_days;
  const lookbackDays = Math.max(spanDays, pool.listing_lookback_days ?? spanDays);
  const tokens = markets
    .filter((m) => m.token_id && ((m.active && activeFilter(m).length === 0) || isHeld(m)))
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
      const all = beforeLock(datePoints(pts, tz), ballot.locks_at);
      histories[token] = all.filter((p) => p.date >= spanStart);
      if (all.length) firstPoints[token] = all.map((p) => p.date).sort()[0];
    }
  } else {
    for (const token of tokens) histories[token] = NA;
  }

  /* Live quotes, only for candidates whose price clears the floor. */
  const quoteTokens = tokens.filter((t) => {
    if (isNA(histories[t])) return false;
    const r = referencePrice(histories[t], { lockDate: ballot.lock_date, market: mk });
    return !isNA(r.p) && r.p >= pool.pool_floor;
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

  /* Managers. */
  const seated = roster ?? (ballotNumber > 1 ? loadManagers() : []);
  const m = managers
    ? { count: managers, basis: "--managers flag" }
    : seated.length
      ? { count: seated.length, basis: "the roster minted in league/ballots/ballot-01.yml" }
      : { count: cfg.league.managers.max, basis: "managers.max: no delegate roster yet, so the pool is sized for a full league" };

  const cc = crosscheck ?? crosscheckInput({ cfg, ballot });
  const { record, errors, warnings } = buildLockRecord({
    ballot,
    scoring: cfg.scoring,
    league: cfg.league,
    managers: m,
    markets,
    ids,
    histories,
    firstPoints,
    held: [...heldIds],
    quotes,
    predictit: cc,
    priorLocks: prior,
    lastBallot: lastBallotByParty(ballots, cfg.league.parties),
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
      // Every contest revision in league/results.yml at the lock (delegate
      // dividends are credited only at a lock that saw the revision), with its
      // contest_delegates and its contest's event (the early-state bonus).
      contest_revisions: contestSnapshot(contests ?? loadResults()?.contests ?? []),
    },
  });
  return { record, errors, warnings, proposals, gaps, ballot, prior };
}

/**
 * league/results.yml's contest rules, run against what this lock is about to
 * seal (config/schema/results.schema.js: the schema, then contestChecks with
 * the earlier locks' snapshots for the append-only rule). The lock is sealed
 * whatever this finds (a lock must not miss its time); its errors are printed
 * loudly, before scoring, because once sealed a broken record can only be
 * fixed by appending a corrected revision (league/README.md).
 * @param {object} args { cfg, results: parsed league/results.yml (or null), prior: loadPriorLocks() }
 * @returns {{errors: string[], warnings: string[]}}
 */
export function contestCheckAtLock({ cfg, results, prior = [] }) {
  if (!results) return { errors: [], warnings: [] };
  const v = validate(resultsSchema.schema, results, { label: "results.yml" });
  if (!v.ok) return { errors: v.errors.map((e) => `${e.path || "(root)"} ${e.message}`), warnings: [] };
  const snapshots = Object.fromEntries((prior ?? []).map((l) => [l.ballot, l.contest_revisions ?? null]));
  const c = resultsSchema.contestChecks(results.contests ?? [], { ...resultsContext(cfg), snapshots });
  return { errors: c.errors, warnings: c.warnings };
}

export function renderLock(record, { fixture = false } = {}) {
  const tag = String(record.meta.ballot).padStart(2, "0"); // literal-ok: ballot files are two digits
  const head = fixture
    ? [
      "# FIXTURE RUN — NOT A LEAGUE RECORD. Computed from tests/fixtures/markets/ (fictional ZZ data)",
      "# by scripts/10_price_lock.mjs with SKIP_LIVE_DATA. Never copy this into league/prices/.",
    ]
    : [
      `# SEALED PRICE LOCK — league/prices/ballot-${tag}.yml`,
      `# Written once by scripts/10_price_lock.mjs at ${record.meta.generated_at}. Do not edit: the`,
      "# .sha256 sidecar would fail verification. A correction is a ruling in league/overrides.yml.",
    ];
  return `${head.join("\n")}\n${yaml.dump(record, { lineWidth: 120, noRefs: true, sortKeys: false, flowLevel: 6 })}`;
}

/* --------------------------------------------------------------------------
   Main
   -------------------------------------------------------------------------- */

export async function main(argv = process.argv.slice(2), { readSealed = readSealedRecord, cfg: cfgIn } = {}) {
  const args = parseArgs(argv);
  const cfg = cfgIn ?? loadConfigs();
  const tz = cfg.league.calendar.timezone;
  const fixture = skipLiveData();
  const say = args.dryRun ? (m) => console.error(m) : (m) => console.log(m);
  say(modeBanner());

  const target = sealedRecordPath("prices", args.ballot);
  const existing = readSealed(target);
  if (existing.state !== "not_yet_written") {
    log.error(`${target} is already sealed (${existing.state}). Price locks are write-once; a correction is a ruling in league/overrides.yml.`);
    return 1;
  }

  const ballot = buildBallots(cfg.league.calendar).find((b) => b.ballot === args.ballot);
  if (!ballot) { log.error(`ballot ${args.ballot} is not in the calendar`); return 1; }

  const realNow = formatCivil(civilNow(tz));
  if (!fixture) {
    if (args.now) { log.error("--now is for fixture runs only; a live lock uses the wall clock"); return 1; }
    if (compareCivil(parseCivil(realNow), parseCivil(ballot.locks_at)) < 0) {
      log.error(`ballot ${args.ballot} locks at ${ballot.locks_at} (${tz}); it is ${realNow}. A lock cannot be taken early.`);
      return 1;
    }
    const lateMs = instantOfCivil(realNow, tz) - instantOfCivil(ballot.locks_at, tz);
    if (lateMs > LATE_LOCK_DAYS * MS_PER_DAY)
      log.warn(`this lock is running ${Math.floor(lateMs / MS_PER_DAY)} day(s) after ${ballot.locks_at}: history is cut at the lock, but live quotes (spread test) are from now`);
  } else if (!args.dryRun && !args.out) {
    log.error("fixture mode (SKIP_LIVE_DATA) never writes to league/prices/. Pass --dry-run to print or --out=PATH to write elsewhere.");
    return 1;
  }
  if (args.out && /(^|[\\/])league[\\/]prices[\\/]/.test(args.out)) {
    log.error("--out may not point into league/prices/; sealed locks are written only by a live run");
    return 1;
  }

  const now = fixture && args.now ? args.now : realNow;
  const result = await computePriceLock({ cfg, ballotNumber: args.ballot, managers: args.managers, now });
  const { record, errors, warnings, proposals, gaps } = result;

  say(`\nPrice lock — ballot ${args.ballot} (${ballot.label}), lock ${ballot.price_lock} ${tz}`);
  for (const [p, s] of Object.entries(record.meta.parties)) {
    say(`  ${p}: ${s.status}${s.reason ? ` (${s.reason})` : ""}, ${s.eligible} eligible x ${s.lots_per_candidate} lot(s) = ${s.lots}`);
  }
  say(`  supply ${record.meta.supply.total} lot(s); required ${record.meta.supply.required.total}; managers ${record.meta.managers.count} (${record.meta.managers.basis})`);
  say(`  cross-check: ${record.meta.crosscheck_status} — ${record.meta.crosscheck_reason}`);
  for (const w of warnings) log.warn(w);
  if (gaps.count) log.warn(`data gaps:\n${gaps.summary()}`);

  if (errors.length) {
    for (const e of errors) log.error(e);
    log.error("supply check FAILED — nothing written. The auction cannot let every delegate meet holdings.min / party_min.");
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
      // A GitHub Actions annotation: shown on the workflow run's summary page.
      if (isCI()) console.log(`::error title=league/results.yml (sealed by this lock)::${e.replace(/\s+/g, " ")}`);
    }
    log.error(`league/results.yml has ${cc.errors.length} contest error(s), and this lock seals it anyway (a lock never misses its time). ` +
      "Scoring stops until they are fixed: append a corrected revision to each contest named (never edit a sealed one), " +
      "then re-run this workflow for the same ballot.");
  }

  const text = renderLock(record, { fixture });
  if (args.dryRun) {
    process.stdout.write(text);
  } else if (args.out) {
    writeTextAtomic(isAbsolute(args.out) ? args.out : paths.from(args.out), text);
    log.ok(`wrote ${args.out} (not sealed: not a league record)`);
  } else {
    const w = writeSealedRecord(target, text, ballot.locks_at);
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
