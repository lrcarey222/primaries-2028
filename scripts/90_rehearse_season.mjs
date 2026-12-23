#!/usr/bin/env node
/* ============================================================================
   90 — rehearse a whole season end to end, on fictional data, in a temp dir.
   ----------------------------------------------------------------------------
   usage: node scripts/90_rehearse_season.mjs [--seed S] [--teams N] [--full]
                                              [--room contested|ignored]
                                              [--out DIR] [--site]

   Runs the real pipeline (design section 19) against a synthetic market world
   (scripts/lib/simulate.js: ZZ candidates, seeded martingale prices) and bot
   managers, writing into a TEMPORARY league/ that is never the real one:

     league/roster.yml (the team register) and an empty league/results.yml
     draft-pool lock      lib/market.js buildLockRecord kind draft, sealed as
                          prices/draft.yml (scripts/10_price_lock.mjs renderLock)
     the auction draft    the bots' nomination auction (scripts/lib/simulate_auction.js,
                          every legality question answered by lib/auction_draft.js;
                          the nomination order seeded by the pool lock's sha256),
                          recorded in league/draft.yml (renderDraftLog) and checked
                          by scripts/06_draft.mjs
     lock 0               sealed with meta.draft_sha256 (scripts/10
                          draftCheckAtLock0 refuses an invalid draft); then
                          scripts/30_process_week.mjs --week=0 writes rosters/week-01
     each week k          the bots' claims and accepted trades are FILED through
                          scripts/32_file_move.mjs (lib planFile, inside the claim
                          window; one claim list is re-submitted, the last counts;
                          one trade is vetoed in league/vetoes.yml) -> the Chair's
                          results.yml (contests recorded by the lock; nominees) ->
                          lock k sealed -> scripts/11_score_week.mjs (ledger, state)
                          -> scripts/30_process_week.mjs (trades, then waivers,
                          sealed transactions/week-NN, rosters/week-NN+1)
     until both parties have settled (the season's final lock).

   THE SEASON. --full plays the configured calendar: lock 0 on 2027-01-08, the
   synthetic primaries from 2028, and each nominee recorded the day after its
   convention (about 85 weeks; slow, a minute or two). The default is a SHORT
   season for the unit test: the synthetic contest schedule is moved
   SHORT_SHIFT locks earlier (the first contests fall in late January 2027) and
   the Chair records each party's nominee (the market leader that morning) on
   the day of lock SHORT_SETTLE[party], so the season ends at lock 24. Same
   code path, same files, fewer weeks.

   Primaries and caucuses (scripts/lib/simulate_contests.js) are recorded the
   way the Chair records them: before each lock is sealed, league/results.yml
   `contests` holds every revision recorded by that lock's moment, and no more,
   so the lock snapshots exactly what it saw and the real scorer credits each
   delegate dividend at the lock it would really land on. Certifications of
   DEFAULTS.reviseContests are guaranteed, so dividend_adjustment rows appear.

   Then it audits the result (auditRehearsal):
     - every sealed file (prices, transactions) verifies against its .sha256
     - every roster file is legal (at most roster.max, each party held),
       matches the replay of the draft and the
       sealed transactions, has whole FAAB >= 0, and ownership is exclusive
     - FAAB never goes negative in any transaction record
     - a cold recompute (scripts/lib/league.js scoreLeague) reports no error and
       no ledger drift, reproduces every published ledger byte for byte, and
       its final standings are the published final standings
     - delegate dividends: each credit's rows add up to the value of the
       revision in force, and nothing is credited before it was recorded
     - the season is complete (both parties settled) and every team ranked

   Determinism (same seed => byte-identical files) is asserted by the unit test
   tests/unit/rehearsal.test.mjs, which runs this twice.

   Without --out the temp dir is deleted afterwards. --site also builds the site
   from the rehearsal league into <out>/site (needs --out).
   ============================================================================ */
import { mkdtempSync, rmSync, readdirSync, statSync, readFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative as relPath } from "node:path";
import yaml from "js-yaml";
import { loadConfigs, readTextIfExists, writeTextAtomic, writeSealedFile, sha256, listFiles, log } from "./lib/io.js";
import { buildWeeks, draftWindow, parseCivil, addDays, formatCivil, compareCivil, weekTag } from "../lib/calendar.js";
import { buildLockRecord } from "../lib/market.js";
import { renderDraftLog } from "../lib/auction_draft.js";
import { rosterMap, faabMap, rosterRules, checkRosterInvariants, ownerMap } from "../lib/rosters.js";
import { verifySealed, sidecarPathFor } from "../lib/locks.js";
import { settlingAt, nomineeSnapshot } from "../lib/settlement.js";
import { DIVIDEND_KINDS, dividendValue, earlyBonusValue, creditKey, contestSnapshot } from "../lib/dividends.js";
import { roundPoints, formatPoints } from "../lib/points.js";
import { renderLock, draftCheckAtLock0 } from "./10_price_lock.mjs";
import { run as scoreRun, dumpLedger } from "./11_score_week.mjs";
import { run as processRun } from "./30_process_week.mjs";
import { fileMove } from "./32_file_move.mjs";
import { draftState } from "./06_draft.mjs";
import { scoreLeague, ledgerDocument, pricePath, draftPath, registerPath, resultsPath, vetoesPath, overridesPath, rostersPath, transactionsPath } from "./lib/league.js";
import { draftPoolLock, botAuction, openPartiesAt } from "./05_calibrate.mjs";
import { makeWorld, marketInputs, marketView, styleFor, rngFor, botClaims, botOffer, botAccepts, TRADERS, priceOn } from "./lib/simulate.js";
import { DEFAULT_ROOM } from "./lib/simulate_auction.js";
import { simulateContests, contestsKnownAt, withContestEvents, peakDay, RECORDED_BY } from "./lib/simulate_contests.js";

export const DEFAULTS = Object.freeze({
  seed: "superdelegates-rehearsal",
  teams: 8,
  full: false,
  room: DEFAULT_ROOM,
  // Always certified later (a dividend_adjustment): a contest of each party.
  reviseContests: ["zz-d-contest-01", "zz-r-contest-03"],
  // m3 (balanced) files a claim list for lock 2, then a different one: the last counts.
  resubmit: { week: 2, team: "m3" },
  // The first trade accepted for this lock or later is vetoed by the Chair.
  vetoFrom: 3,
  // Chance per week that a trading bot (simulate.js TRADERS) proposes a trade.
  tradeChance: 0.5,
});

/** The short season: contests this many locks earlier, nominees recorded on these lock days. */
export const SHORT_SHIFT = 50;
export const SHORT_SETTLE = Object.freeze({ D: 22, R: 24 });
const EPS = 1e-6;

/** league/results.yml as the Chair would have it: nominees (if any) and the contests recorded so far. */
export function resultsText({ nominees = [], contests = [] }) {
  const doc = { meta: { version: "1.0.0" }, nominees };
  if (contests.length) doc.contests = contests;
  return `# REHEARSAL — fictional nominees and contests.\n${yaml.dump(doc, { lineWidth: -1 })}`;
}

function listTree(root) {
  const out = [];
  const walk = (d) => {
    for (const name of readdirSync(d).sort()) {
      const full = join(d, name);
      if (statSync(full).isDirectory()) walk(full);
      else out.push(full);
    }
  };
  walk(root);
  return out;
}

/** Every file under root as {path (relative, forward slashes): sha256}. */
export function treeDigest(root) {
  return Object.fromEntries(listTree(root).map((f) => [relPath(root, f).replaceAll("\\", "/"), sha256(readFileSync(f, "utf8"))]));
}

const plus = (civil, days, hhmm) => {
  const c = addDays(parseCivil(civil), days);
  if (hhmm) { const [hh, mm] = hhmm.split(":").map(Number); c.hh = hh; c.mm = mm; }
  return formatCivil(c);
};

/** The rehearsal's config: an active league, the synthetic contest events, the short schedule if asked. */
export function rehearsalConfig(base, { full }) {
  const active = { ...base, league: { ...base.league, league: { ...base.league.league, status: "active" } } };
  let cfg = active;
  if (!full) {
    const contests = cfg.scoring.calibration.simulation.contests;
    const schedule = Object.fromEntries(Object.entries(contests.schedule).map(([p, list]) => [p, list.map((e) => ({ ...e, after_lock: e.after_lock - SHORT_SHIFT }))]));
    cfg = {
      ...cfg,
      scoring: {
        ...cfg.scoring,
        calibration: { ...cfg.scoring.calibration, simulation: { ...cfg.scoring.calibration.simulation, contests: { ...contests, schedule } } },
      },
    };
  }
  return withContestEvents({ cfg, weeks: buildWeeks(cfg.league.calendar) });
}

/**
 * Run the season. Returns {root, leagueDir, statePath, cfg, notes, world, teams, nominees, contests, finalLock}.
 * @param {object} opts  {root?, seed?, teams?, full?, cfg?, quiet?}
 */
export function rehearseSeason(opts = {}) {
  const o = { ...DEFAULTS, ...Object.fromEntries(Object.entries(opts).filter(([, v]) => v !== undefined)) };
  const cfg = rehearsalConfig(opts.cfg ?? loadConfigs(), { full: o.full });
  const root = o.root ?? mkdtempSync(join(tmpdir(), "superdelegates-rehearsal-"));
  const dir = join(root, "league");
  mkdirSync(dir, { recursive: true });
  const statePath = join(root, "generated", "state.js");
  const notes = [];
  const say = (m) => { notes.push(m); if (!o.quiet) log.info(m); };
  const opt = { dir };

  const weeks = buildWeeks(cfg.league.calendar);
  const draftW = draftWindow(cfg.league.calendar);
  const parties = cfg.league.parties;
  const rules = rosterRules(cfg.league);
  const world = makeWorld({ cfg, weeks, draft: draftW, seed: o.seed, peakDay: peakDay({ cfg, weeks }) });
  const contests = simulateContests({ cfg, weeks, world, seed: o.seed, scripted: { revise: o.reviseContests ?? [] } });
  const recordedTime = cfg.scoring.calibration.simulation.contests.recorded_time;
  const nomineeOn = (p) => {
    if (o.full) return { date: world.nominations[p].recorded_on, winner: world.nominations[p].nominee, nominated_on: world.nominations[p].convention_ends };
    const date = weeks[SHORT_SETTLE[p]].lock_date;
    const field = world.candidates.filter((c) => c.party === p && priceOn(world, c.id, date) !== null);
    field.sort((a, b) => priceOn(world, b.id, date) - priceOn(world, a.id, date) || (a.id < b.id ? -1 : 1));
    return { date, winner: field[0].id, nominated_on: date };
  };
  const nominees = parties.map((p) => {
    const n = nomineeOn(p);
    return {
      party: p, winner: n.winner, source: "Rehearsal: fictional nominee (scripts/90_rehearse_season.mjs)",
      recorded_by: RECORDED_BY, recorded_at: `${n.date}T${recordedTime}`, nominated_on: n.nominated_on,
    };
  });
  const teams = Array.from({ length: o.teams }, (_, i) => `m${i + 1}`);
  const styles = Object.fromEntries(teams.map((t, i) => [t, styleFor(cfg, i)]));
  const rng = rngFor(`${o.seed}:managers`);

  /* 0. The register, empty results and rulings. */
  writeTextAtomic(registerPath(opt), `# REHEARSAL — fictional teams.\n${yaml.dump({ version: 1, teams: teams.map((id) => ({ id, uid: null, name: `Team ${id.toUpperCase()}` })) })}`);
  writeTextAtomic(resultsPath(opt), resultsText({}));
  writeTextAtomic(overridesPath(opt), "# REHEARSAL — no rulings.\nmeta:\n  version: 1.0.0\noverrides: []\n");

  /* 1. The draft-pool lock (it refuses to seal if a party has fewer eligible candidates than teams). */
  const pool = draftPoolLock({ cfg, world, teams: o.teams });
  if (!pool.playable) throw new Error(`the draft pool cannot seal for ${o.teams} teams: ${pool.errors.join("; ")}; try another seed`);
  const lockMeta = (lock) => ({ generated_at: lock.locks_at, mode: "fixture", sources: { scoring: "rehearsal world (fictional)" }, gaps: [] });
  const draftText = renderLock({ ...pool.record, meta: { ...pool.record.meta, ...lockMeta(pool.record.meta) } }, { fixture: true });
  writeSealedFile(pricePath("draft", opt), draftText, draftW.pool_locks_at);
  const sup = pool.record.meta.supply;
  say(`draft-pool lock sealed: ${sup.eligible.total} eligible (${Object.entries(sup.eligible.by_party).map(([p, n]) => `${p} ${n}`).join(", ")}; ${o.teams} full rosters would take ${sup.required.total})`);

  /* 2. The auction, recorded nomination by nomination and checked by 06. */
  const { draft, auction, order } = botAuction({
    cfg, poolRecord: yaml.load(draftText), teams, styles, orderSeed: sha256(draftText), recordedSeed: null,
    seed: o.seed, room: o.room, heldOn: draftW.held_by,
  });
  writeTextAtomic(draftPath(opt), `# REHEARSAL — the bots' auction draft.\n${renderDraftLog(draft)}`);
  const ds = draftState({ cfg, dir });
  if (ds.errors.length) throw new Error(`draft: ${ds.errors.join("; ")}`);
  if (!ds.board.ended) throw new Error("draft: the recorded auction has not ended");
  say(`draft recorded: ${ds.board.sales.length} sold over ${draft.nominations.length} nominations, order ${order.join(" ")}`);

  /* 3. The weeks. */
  const vetoes = [];
  let vetoed = false;
  let finalLock = null;
  for (const lock of weeks) {
    const k = lock.k;
    const rosterDoc = k >= 1 ? yaml.load(readFileSync(rostersPath(k, opt), "utf8")) : null;

    /* 3a. Moves for lock k, filed inside the claim window (the bots look at the market at the claim deadline). */
    if (k >= 1) {
      const view = marketView(world, lock, cfg);
      const past = k >= 3 ? marketView(world, weeks[k - 2], cfg) : null;
      const map = rosterMap(rosterDoc);
      const faab = faabMap(rosterDoc);
      const owned = new Set(Object.values(rosterMap(rosterDoc)).flat());
      const prev = yaml.load(readFileSync(pricePath(k - 1, opt), "utf8"));
      const eligible = new Set(Object.entries(prev.candidates).filter(([, c]) => c.eligible).map(([id]) => id));
      const openParties = openPartiesAt({ parties: prev.meta.parties }, parties);
      const submitAt = plus(lock.opens_at, 1, "12:00");
      const file = (kind, raw, at, proposedAt) => {
        const plan = fileMove({ cfg, dir, kind, raw, at, proposedAt, write: true });
        if (!plan.ok) throw new Error(`lock ${k}: ${kind} refused: ${plan.errors.join("; ")}`);
        return plan;
      };
      for (const t of teams) {
        const c = botClaims({
          style: styles[t], team: t, k, view, past, roster: map[t], faab: faab[t], owned, eligible, openParties,
          hedgeParty: auction.teams[t].hedge_party, cfg,
        });
        if (!c) continue;
        if (o.resubmit && o.resubmit.week === k && o.resubmit.team === t) {
          // A first list (every bid at the floor), then the real one two days later: the last submission counts.
          file("claims", { ...c, claims: c.claims.map((x) => ({ ...x, bid: cfg.scoring.draft.min_bid_floor })) }, submitAt);
          file("claims", c, plus(lock.opens_at, 3, "09:00"));
          say(`  ${t} re-submitted its claim list for lock ${k}`);
        } else file("claims", c, submitAt);
      }
      if (lock.trades_open) {
        for (const t of teams) {
          if (!TRADERS.includes(styles[t]) || rng() >= o.tradeChance) continue;
          const offer = botOffer({ team: t, k, view, rosters: map, styles, rules, rng });
          if (!offer || !botAccepts({ style: styles[offer.to], terms: offer, view })) continue;
          file("trade", offer, plus(lock.opens_at, 2, "18:00"), plus(lock.opens_at, 1, "18:00"));
          if (!vetoed && k >= o.vetoFrom) {
            vetoed = true;
            vetoes.push({ trade: offer.id, week: k, reason: "Rehearsal: the Chair rules this trade collusive (scripted)", recorded_by: "the Chair", recorded_at: lock.claim_deadline });
            writeTextAtomic(vetoesPath(opt), `# REHEARSAL — the Chair's vetoes.\n${yaml.dump({ version: 1, vetoes })}`);
            say(`  the Chair vetoes trade ${offer.id}`);
          }
        }
      }
    }

    /* 3b. What the Chair has recorded by the lock moment, then the lock, sealed. */
    const knownContests = contestsKnownAt(contests, lock.price_lock);
    const knownNominees = nominees.filter((n) => compareCivil(parseCivil(n.recorded_at), parseCivil(lock.price_lock)) <= 0);
    writeTextAtomic(resultsPath(opt), resultsText({ nominees: knownNominees, contests: knownContests }));
    const priorLocks = [];
    for (let j = 0; j < k; j++) {
      const doc = yaml.load(readFileSync(pricePath(j, opt), "utf8"));
      priorLocks.push({ k: j, parties: doc.meta.parties, candidates: doc.candidates });
    }
    const settledBefore = {};
    for (const l of priorLocks) for (const [p, s] of Object.entries(l.parties)) if (s.status === "settled" && settledBefore[p] === undefined) settledBefore[p] = s.settled_at;
    const settling = settlingAt({ nominees: knownNominees, lock, settledBefore });
    let draftSha = null;
    if (k === 0) {
      const dc = draftCheckAtLock0({ cfg, dir });
      if (dc.errors.length) throw new Error(`lock 0 refuses the draft: ${dc.errors.join("; ")}`);
      draftSha = dc.sha;
    }
    const rostered = rosterDoc ? Object.values(rosterMap(rosterDoc)).flat() : ds.board.sales.map((x) => x.candidate);
    const { record } = buildLockRecord({
      lock, kind: "week", scoring: cfg.scoring, league: cfg.league,
      teams: { count: teams.length, basis: "the team register (league/roster.yml)" },
      ...marketInputs(world, lock, cfg),
      predictit: { status: "not_run", reason: "rehearsal: the cross-check source is needs_verification", by_candidate: {} },
      priorLocks, rostered, settling,
      meta: {
        ...lockMeta(lock),
        contest_revisions: contestSnapshot(knownContests),
        nominees: nomineeSnapshot(knownNominees),
        ...(k === 0 ? { draft_sha256: draftSha } : {}),
      },
    });
    writeSealedFile(pricePath(k, opt), renderLock(record, { fixture: true }), lock.locks_at);
    const settledNow = parties.filter((p) => record.meta.parties[p].status === "settled" && record.meta.parties[p].settled_at === k);
    if (settledNow.length) say(`lock ${k}: ${settledNow.map((p) => `${p} settles (${record.meta.parties[p].nominee})`).join(", ")}`);

    /* 3c. Lock 0: the week-1 rosters. Otherwise score week k, then process lock k. */
    if (k === 0) {
      const r = processRun({ cfg, dir, week: 0, validateConfig: false });
      if (!r.ok) throw new Error(`30 --week=0: ${r.errors.join("; ")}`);
      continue;
    }
    const scored = scoreRun({ cfg, dir, week: k, now: plus(lock.locks_at, 0, "06:30"), statePath, validateConfig: false });
    if (!scored.ok) throw new Error(`11 week ${k}: ${scored.errors.join("; ")}`);
    if (parties.every((p) => record.meta.parties[p].status === "settled")) { finalLock = k; break; }
    const processed = processRun({ cfg, dir, week: k, validateConfig: false, statePath });
    if (!processed.ok) throw new Error(`30 week ${k}: ${processed.errors.join("; ")}`);
    const won = processed.record.waivers.filter((w) => w.status === "won").length;
    const tr = processed.record.trades.map((t) => `${t.id}:${t.status}`).join(" ");
    if (won || tr) say(`lock ${k}: ${won} waiver claim(s) won${tr ? `; trades ${tr}` : ""}`);
  }
  if (finalLock === null) throw new Error("the calendar ran out before both parties settled");
  writeTextAtomic(resultsPath(opt), resultsText({ nominees, contests: contestsKnownAt(contests, weeks[finalLock].price_lock) }));
  const settled = { ...cfg, league: { ...cfg.league, league: { ...cfg.league.league, status: "settled" } } };
  say(`season over at lock ${finalLock}: ${nominees.map((x) => `${x.party} ${x.winner}`).join(", ")}`);
  return { root, leagueDir: dir, statePath, cfg: settled, notes, world, teams, nominees, contests, finalLock };
}

/**
 * Audit a rehearsal league. Returns {ok, failures: string[], facts}.
 */
export function auditRehearsal({ leagueDir, cfg }) {
  const failures = [];
  const fail = (m) => failures.push(m);
  const opt = { dir: leagueDir };

  /* Seals. */
  let sealed = 0;
  for (const sub of ["prices", "transactions"]) {
    for (const f of listFiles(join(leagueDir, sub), { extension: ".yml" })) {
      const full = join(leagueDir, sub, f);
      const v = verifySealed({ path: `${sub}/${f}`, content: readFileSync(full, "utf8"), sidecarText: readTextIfExists(sidecarPathFor(full)), hash: sha256 });
      if (v.state !== "sealed") fail(`${sub}/${f}: ${v.state}`);
      else sealed++;
    }
  }

  /* The season, recomputed cold from the files. */
  const ctx = scoreLeague({ cfg, dir: leagueDir });
  const { season, loaded } = ctx;
  for (const i of season.issues) if (i.level === "error") fail(`scoreSeason: ${i.message}`);
  for (const d of ctx.drift) fail(`ledger drift: ${d}`);
  for (const e of loaded.rosterErrors) fail(`rosters: ${e}`);
  for (const s of loaded.seals) fail(`seal: ${s.path} ${s.state}`);
  if (!season.complete) fail("the season is not complete (both parties settled and scored)");
  for (const w of season.weeks) {
    const onDisk = readTextIfExists(join(leagueDir, "ledger", `${weekTag(w.k)}.yml`));
    if (onDisk !== dumpLedger(ledgerDocument({ ctx, cfg, k: w.k }))) fail(`ledger/${weekTag(w.k)}.yml does not reproduce from a cold recompute`);
  }

  /* Rosters: legal, exclusive, whole FAAB >= 0, every week. */
  const ids = loaded.teams.map((t) => t.id);
  const weeksWithRosters = Object.keys(loaded.rosters).map(Number).sort((a, b) => a - b);
  for (const k of weeksWithRosters) {
    const doc = yaml.load(readTextIfExists(rostersPath(k, opt)) ?? "null");
    if (!doc) { fail(`rosters/${weekTag(k)}.yml is missing`); continue; }
    for (const e of checkRosterInvariants(doc, { rules: rosterRules(cfg.league), teams: ids })) fail(`rosters/${weekTag(k)}.yml: ${e}`);
    try { ownerMap(rosterMap(doc)); } catch (e) { fail(`rosters/${weekTag(k)}.yml: ${e.message}`); }
    for (const t of doc.teams) if (!Number.isInteger(t.faab) || t.faab < 0) fail(`rosters/${weekTag(k)}.yml: ${t.team} FAAB ${t.faab}`);
  }
  const reasons = {};
  let tradesDone = 0;
  let tradesVetoed = 0;
  let waiversWon = 0;
  for (const [k, rec] of Object.entries(loaded.transactions)) {
    for (const [t, f] of Object.entries(rec.faab_after)) if (!Number.isInteger(f) || f < 0) fail(`transactions/${weekTag(Number(k))}.yml: ${t} FAAB after ${f}`);
    for (const w of rec.waivers) {
      if (w.status === "won") waiversWon++;
      else reasons[w.reason] = (reasons[w.reason] ?? 0) + 1;
    }
    tradesDone += rec.trades.filter((t) => t.status === "done").length;
    tradesVetoed += rec.trades.filter((t) => t.status === "vetoed").length;
  }

  /* Final standings: the published final ledger is the cold recompute's. */
  const last = season.scored_through;
  const published = yaml.load(readTextIfExists(join(leagueDir, "ledger", `${weekTag(last)}.yml`)) ?? "null");
  const order = season.standings.map((e) => e.id);
  if (!published || JSON.stringify(published.standings_order) !== JSON.stringify(order)) fail("the published final standings differ from the cold recompute");
  if (season.standings.some((e) => e.rank === null)) fail("some team is unranked at the end of the season");

  /* Delegate dividends. */
  const div = auditDividends({ season, cfg, ids });
  failures.push(...div.failures);

  return {
    ok: failures.length === 0,
    failures,
    facts: {
      sealed,
      weeks: season.weeks.length,
      final_lock: season.final_lock,
      settlements: Object.fromEntries(Object.entries(season.settlements).map(([p, s]) => [p, s.k])),
      waivers_won: waiversWon,
      waiver_failures: reasons,
      trades_done: tradesDone,
      trades_vetoed: tradesVetoed,
      standings: season.standings.map((e) => ({ rank: e.rank, id: e.id, total: e.total, decided_by: e.decided_by })),
      dividends: div.facts,
    },
  };
}

/**
 * The dividend checks of auditRehearsal, on a scored season. Uses the real
 * lib/dividends.js arithmetic (dividendValue, plus earlyBonusValue on an early
 * contest, each rounded to points.precision) on the revision in force as the
 * scorer reports it; it never re-derives who rostered whom.
 *   - forward only: a row credited at lock k was recorded by that lock
 *   - every credit's rows add up to its last row's value, which is the
 *     in-force revision's value for that candidate
 *   - every row's delegate_component + early_component is its value
 *   - the per-team totals in season.dividends match the rows
 */
export function auditDividends({ season, cfg, ids }) {
  const failures = [];
  const fail = (m) => failures.push(m);
  const { scale, precision } = cfg.scoring.points;
  const weeks = buildWeeks(cfg.league.calendar);
  const live = season.weeks.flatMap((w) => w.rows.map((r) => ({ r, k: w.k }))).filter(({ r }) => DIVIDEND_KINDS.includes(r.kind) && !r.voided);
  for (const { r, k } of live) {
    const lock = weeks[k].price_lock;
    if (compareCivil(parseCivil(r.inputs.recorded_at), parseCivil(lock)) > 0)
      fail(`${r.id}: credited at lock ${k} (${lock}) but recorded at ${r.inputs.recorded_at}`);
    if (Math.abs((r.inputs.delegate_component ?? 0) + (r.inputs.early_component ?? 0) - r.inputs.value) > EPS)
      fail(`${r.id}: delegate_component ${r.inputs.delegate_component} + early_component ${r.inputs.early_component} != value ${r.inputs.value}`);
  }
  const byCredit = new Map();
  for (const { r } of live) {
    const key = creditKey({ contest: r.inputs.contest, week: r.inputs.roster_week, candidate: r.candidate, team: r.team });
    byCredit.set(key, [...(byCredit.get(key) ?? []), r]);
  }
  const contests = new Map((season.dividends?.contests ?? []).map((c) => [c.id, c]));
  let early = 0;
  for (const [key, list] of byCredit) {
    const lastRow = list[list.length - 1];
    const credited = roundPoints(list.reduce((a, r) => a + r.value, 0), precision);
    if (Math.abs(credited - lastRow.inputs.value) > EPS)
      fail(`dividends ${key}: rows credit ${credited}, but the last row says the credit is worth ${lastRow.inputs.value}`);
    const c = contests.get(lastRow.inputs.contest);
    if (!c) { fail(`dividends ${key}: contest ${lastRow.inputs.contest} is missing from the season's dividend summary`); continue; }
    const won = c.delegates?.[lastRow.candidate] ?? 0;
    const delegatePart = roundPoints(dividendValue({ scale, payout: cfg.scoring.results.delegate_payout, won, pledged: c.pledged }), precision);
    const earlyPart = c.early && !lastRow.inputs.early_withheld
      ? roundPoints(earlyBonusValue({ scale, bonus: cfg.scoring.results.early_state_bonus, won, contestDelegates: c.contest_delegates }), precision)
      : 0;
    const value = roundPoints(delegatePart + earlyPart, precision);
    early += lastRow.inputs.early_component ?? 0;
    if (Math.abs(value - lastRow.inputs.value) > EPS)
      fail(`dividends ${key}: the revision in force gives ${lastRow.candidate} ${won} delegates, worth ${value}, but the last row credits ${lastRow.inputs.value}`);
  }
  for (const t of ids) {
    const rowsTotal = roundPoints(live.filter(({ r }) => r.team === t).reduce((a, { r }) => a + r.value, 0), precision);
    const reported = season.dividends?.totals?.[t] ?? 0;
    if (Math.abs(rowsTotal - reported) > EPS) fail(`dividends: ${t}'s rows total ${rowsTotal}, but the season reports ${reported}`);
  }
  return {
    failures,
    facts: {
      contests: season.dividends?.contests?.length ?? 0,
      early_contests: (season.dividends?.contests ?? []).filter((c) => c.early).length,
      rows: live.length,
      adjustments: live.filter(({ r }) => r.kind === "dividend_adjustment").length,
      total: roundPoints(live.reduce((a, { r }) => a + r.value, 0), precision),
      early_bonus: roundPoints(early, precision),
    },
  };
}

/* --------------------------------------------------------------------------
   CLI
   -------------------------------------------------------------------------- */

export function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) continue;
    const [k, v] = a.slice(2).split("=");
    out[k] = v ?? (argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[++i] : true);
  }
  return {
    out: typeof out.out === "string" ? out.out : undefined,
    seed: typeof out.seed === "string" ? out.seed : undefined,
    teams: out.teams ? Number(out.teams) : undefined,
    full: Boolean(out.full),
    room: typeof out.room === "string" ? out.room : undefined,
    site: Boolean(out.site),
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const started = Date.now();
  const r = rehearseSeason({ root: args.out, seed: args.seed, teams: args.teams, full: args.full, room: args.room });
  const audit = auditRehearsal(r);
  log.heading("Audit");
  const f = audit.facts;
  log.info(`  sealed files verified: ${f.sealed}`);
  log.info(`  weeks scored: ${f.weeks} (final lock ${f.final_lock}; settled ${Object.entries(f.settlements).map(([p, k]) => `${p} at lock ${k}`).join(", ")})`);
  log.info(`  waivers: ${f.waivers_won} won; failed ${Object.entries(f.waiver_failures).map(([k, v]) => `${k} ${v}`).join(", ") || "none"}`);
  log.info(`  trades: ${f.trades_done} done, ${f.trades_vetoed} vetoed`);
  const d = f.dividends;
  const pts = (v) => formatPoints(v, r.cfg.scoring.points.precision, { sign: false });
  log.info(`  delegate dividends: ${pts(d.total)} points over ${d.rows} row(s) from ${d.contests} contests (${pts(d.early_bonus)} of it the early-state bonus, ${d.early_contests} early contests; ${d.adjustments} adjustment(s))`);
  log.heading("Final standings");
  for (const e of f.standings) log.info(`  ${String(e.rank).padStart(2)}. ${e.id.padEnd(4)} ${pts(e.total).padStart(7)}  (${e.decided_by ?? "-"})`);
  if (args.site) {
    if (!args.out) log.warn("--site needs --out DIR; skipped");
    else {
      const { buildSite } = await import("./21_build_site.mjs");
      const out = buildSite({ leagueDir: r.leagueDir, statePath: r.statePath, outDir: join(args.out, "site"), cfg: r.cfg, now: "2028-09-01T12:00", rehearsal: true });
      log.ok(`site written to ${out.outDir} (${out.pages.length} pages)`);
    }
  }
  if (!args.out) rmSync(r.root, { recursive: true, force: true });
  if (!audit.ok) {
    log.heading("FAILURES");
    audit.failures.forEach((m) => log.error(m));
    process.exit(1);
  }
  log.ok(`${args.out ? `rehearsal passed; files kept in ${args.out}` : "rehearsal passed (temp files removed)"} (${((Date.now() - started) / 1000).toFixed(1)} s)`);
}

if (process.argv[1]?.endsWith("90_rehearse_season.mjs")) {
  main().catch((e) => { log.error(e.stack ?? e.message); process.exit(1); });
}
