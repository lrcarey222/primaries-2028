#!/usr/bin/env node
/* ============================================================================
   90 — rehearse a whole season end to end, on fictional data, in a temp dir.
   ----------------------------------------------------------------------------
   usage: node scripts/90_rehearse_season.mjs [--seed S] [--managers N]
                                              [--out DIR] [--site]

   Runs the real pipeline, ballot by ballot, against a synthetic market world
   (scripts/lib/simulate.js — ZZ candidates, seeded random prices) and bot
   delegates, writing into a TEMPORARY league/ that is never the real one:

     lock B1 (lib/market.js buildLockRecord, sealed)  ->  score (11 run())
       -> 8 bot Pledge Cards -> commit + reveal files (32 planIngest, inside the
          windows) -> resolve (30 buildBallotRecord, sealed) -> refresh state
     lock B2 -> score -> ... through a party close (the D leader is pinned at a
     presumptive price from ballot `close_ballot`) ... -> results.yml -> The Roll
     Call (31 run()).

   Primaries and caucuses (scripts/lib/simulate_contests.js) are recorded the
   way the Chair records them: before each lock is scored, league/results.yml
   `contests` holds every revision recorded by that lock's moment, and no
   more, so the real scorer (11 run(), lib/dividends.js) credits each delegate
   dividend at the lock it would really land on. A later certification of
   `reviseContests` is guaranteed, so dividend_adjustment rows appear. The
   first few contests of each party are early: each names a synthetic calendar
   event marked early, and the rehearsal league's calendar.events ARE those
   synthetic events (withContestEvents), so the early-state bonus is paid,
   validated and snapshotted by the real code.

   Then it audits the result (auditRehearsal):
     - every sealed file verifies against its .sha256 sidecar
     - the wealth identity holds at every step (rows sum to the change in net
       worth; scoreSeason's own formula check and its sealed-ballot guard
       report no error)
     - nobody's cash is ever negative
     - money destroyed (sum of price - reserve over every lot) equals the
       premiums in the ledger, and the Favors in circulation reconcile,
       delegate dividends included
     - every stake's dividend rows add up to the value of the revision in
       force (its delegate component plus, on an early contest, its early-state
       bonus), and no dividend is credited at a lock before it was recorded
     - the final ranking is complete

   Determinism (same seed => byte-identical files) is asserted by the unit test
   tests/unit/rehearsal.test.mjs, which runs this twice.

   Without --out the temp dir is deleted afterwards. --site also builds the site
   from the rehearsal league into <out>/site (needs --out).
   ============================================================================ */
import { mkdtempSync, rmSync, readdirSync, statSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative as relPath } from "node:path";
import yaml from "js-yaml";
import { loadConfigs, readTextIfExists, writeTextAtomic, writeSealedFile, sha256, listFiles, log } from "./lib/io.js";
import { buildBallots, lastBallotByParty, parseCivil, addDays, formatCivil, compareCivil, ballotTag } from "../lib/calendar.js";
import { buildLockRecord, partyStates, inPool } from "../lib/market.js";
import { normalisePool, commitBlock, revealBlock, commitmentPreimage } from "../lib/pledge.js";
import { decode, isMissing } from "../lib/na.js";
import { verifySealed, sidecarPathFor } from "../lib/locks.js";
import { renderLock } from "./10_price_lock.mjs";
import { run as scoreRun } from "./11_score_ballot.mjs";
import { run as rollCallRun } from "./31_roll_call.mjs";
import { poolFromPriceLock, openingWealth, buildBallotRecord } from "./30_resolve_ballot.mjs";
import { planIngest } from "./32_ingest_pledge.mjs";
import { scoreLeague, leaderboardFor } from "./lib/league.js";
import { makeWorld, marketInputs, botCard, styleFor, rngFor, saltFrom, priceOn } from "./lib/simulate.js";
import { simulateContests, contestsKnownAt, withContestEvents } from "./lib/simulate_contests.js";
import { DIVIDEND_KINDS, dividendValue, earlyBonusValue, creditKey, contestSnapshot } from "../lib/dividends.js";
import { roundFavors, dividendsIn } from "../lib/economy.js";

export const DEFAULTS = Object.freeze({
  seed: "superdelegates-rehearsal",
  managers: 8,
  closeParty: "D",
  closeBallot: 6,
  skipReveal: { ballot: 3, manager: "m5" }, // committed, never revealed -> empty card
  badSalt: { ballot: 4, manager: "m6" }, // revealed with the wrong salt -> mismatch
  // Always certified later (a dividend_adjustment): a contest of each party
  // whose certification lands at the lock after its first allocation's.
  reviseContests: ["zz-d-contest-01", "zz-r-contest-03"],
});

/** league/results.yml as the Chair would have it: nominees (if any) and the contests recorded so far. */
export function resultsText({ nominees = [], contests = [] }) {
  const doc = { meta: { version: "1.0.0" }, nominees };
  if (contests.length) doc.contests = contests;
  return `# REHEARSAL — fictional nominees and contests.\n${yaml.dump(doc, { lineWidth: -1 })}`;
}

const EPS = 0.005; // Favors are kept to 2 dp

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

/**
 * Run the season. Returns {root, leagueDir, statePath, log: string[], world, managers}.
 * @param {object} opts  {root?, seed?, managers?, closeParty?, closeBallot?, cfg?, quiet?}
 */
export function rehearseSeason(opts = {}) {
  const o = { ...DEFAULTS, ...Object.fromEntries(Object.entries(opts).filter(([, v]) => v !== undefined)) };
  const base = opts.cfg ?? loadConfigs();
  // The rehearsal league is mid-season, then settling: the status gates follow.
  // Its calendar.events are the synthetic contests' own (early ones marked).
  const active = { ...base, league: { ...base.league, league: { ...base.league.league, status: "active" } } };
  const cfg = withContestEvents({ cfg: active, calendar: buildBallots(active.league.calendar) });
  const root = o.root ?? mkdtempSync(join(tmpdir(), "superdelegates-rehearsal-"));
  const leagueDir = join(root, "league");
  const statePath = join(root, "generated", "state.js");
  const at = (rel) => join(root, rel);
  const notes = [];
  const say = (m) => { notes.push(m); if (!o.quiet) log.info(m); };

  const calendar = buildBallots(cfg.league.calendar);
  const parties = cfg.league.parties;
  const lastBallot = lastBallotByParty(calendar, parties);
  const world = makeWorld({ cfg, calendar, seed: o.seed, scripted: { presumptive: { [o.closeParty]: o.closeBallot } } });
  const contests = simulateContests({ cfg, calendar, world, seed: o.seed, scripted: { revise: o.reviseContests ?? [] } });
  const resultsPath = join(leagueDir, "results.yml");
  const managers = Array.from({ length: o.managers }, (_, i) => `m${i + 1}`);
  const rng = rngFor(`${o.seed}:delegates`);
  const priorLocks = [];
  const finalLock = {};

  for (const ballot of calendar) {
    const n = ballot.ballot;
    const before = partyStates({ ballot: n, parties, lastBallot, priorLocks, current: [], threshold: cfg.scoring.endgame.presumptive_threshold });
    if (!parties.some((p) => inPool(before[p]))) break; // every party has run its final ballot

    /* 1. Price lock, sealed. It snapshots the contest revisions the Chair has
          recorded by this lock (meta.contest_revisions), as scripts/10 does. */
    const known = contestsKnownAt(contests, ballot.price_lock);
    const inputs = marketInputs(world, ballot, cfg);
    const { record, errors } = buildLockRecord({
      ballot, scoring: cfg.scoring, league: cfg.league,
      managers: { count: o.managers, basis: "rehearsal roster" },
      ...inputs,
      predictit: { status: "not_run", reason: "rehearsal: the cross-check source is needs_verification", by_candidate: {} },
      priorLocks, lastBallot,
      meta: {
        generated_at: ballot.locks_at, mode: "fixture", sources: { scoring: "rehearsal world (fictional)" }, gaps: [],
        contest_revisions: contestSnapshot(known),
      },
    });
    if (errors.length) throw new Error(`lock ${n}: ${errors.join("; ")}`);
    const lockText = renderLock(record, { fixture: true });
    writeSealedFile(join(leagueDir, "prices", `ballot-${ballotTag(n)}.yml`), lockText, ballot.locks_at);
    const lockDoc = yaml.load(lockText);
    priorLocks.push({ ballot: n, parties: lockDoc.meta.parties, candidates: lockDoc.candidates });
    for (const p of parties) if (lockDoc.meta.parties[p].status === "final") finalLock[p] = n;
    const status = parties.map((p) => `${p} ${lockDoc.meta.parties[p].status}`).join(", ");
    say(`${ballot.label}: lock sealed (${status}; supply ${lockDoc.meta.supply.total}/${lockDoc.meta.supply.required.total})`);

    /* 2. The contests the Chair has recorded by this lock, then score the
          closing window (writes ledger/ballot-NN.yml and state). */
    if (known.length) writeTextAtomic(resultsPath, resultsText({ contests: known }));
    const scored = scoreRun({ cfg, dir: leagueDir, ballot: n, write: true, statePath, validateConfig: false });
    if (!scored.ok) throw new Error(`score ${n}: ${scored.errors.join("; ")}`);
    const paid = (scored.ctx.season.steps.find((s) => s.ballot === n)?.rows ?? []).filter((r) => DIVIDEND_KINDS.includes(r.kind) && !r.voided);
    if (paid.length) say(`  delegate dividends credited: ƒ${roundFavors(paid.reduce((a, r) => a + r.value, 0))} over ${paid.length} row(s)`);

    /* 3. Pledge Cards: commit inside the window, reveal after the deadline. */
    const pool = normalisePool(poolFromPriceLock(lockDoc, cfg), cfg);
    const ledgerText = readTextIfExists(join(leagueDir, "ledger", `ballot-${ballotTag(n)}.yml`));
    const ledgerDoc = ledgerText ? yaml.load(ledgerText) : undefined;
    const seated = n === 1 ? managers : Object.keys(ledgerDoc?.wealth ?? {});
    const wealthOf = (m) => (n === 1 ? cfg.scoring.economy.starting_wealth : decode(ledgerDoc.wealth[m]));
    const commitAt = plus(ballot.locks_at, 1, "12:00");
    const revealAt = plus(ballot.commit_deadline, 0, "22:00");
    const ingest = (kind, blockText, when) => {
      const plan = planIngest({
        kind, blockText, at: when, ballots: calendar,
        readFile: (rel) => readTextIfExists(at(rel)),
        listCommits: (b) => listFiles(join(leagueDir, "pledges", `ballot-${ballotTag(b)}`), { extension: ".commit.yml" }).map((f) => f.replace(/\.commit\.yml$/, "")),
        maxManagers: cfg.league.managers.max, source: "rehearsal", hash: sha256,
      });
      if (!plan.ok) throw new Error(`${kind} rejected: ${plan.messages.join(" ")}`);
      if (plan.content) writeTextAtomic(at(plan.path), plan.content);
      return plan;
    };
    for (const m of seated) {
      const w = wealthOf(m);
      const style = styleFor(cfg, managers.indexOf(m));
      const card = botCard({ style, manager: m, ballot: n, pool, wealth: isMissing(w) ? undefined : w, cfg, rng });
      const salt = saltFrom(rng);
      ingest("commit", commitBlock({ ballot: n, manager: m, commitment: sha256(commitmentPreimage(card, salt)) }), commitAt);
      if (o.skipReveal && o.skipReveal.ballot === n && o.skipReveal.manager === m) continue;
      const revealSalt = o.badSalt && o.badSalt.ballot === n && o.badSalt.manager === m ? saltFrom(rng) : salt;
      ingest("reveal", revealBlock(card, revealSalt), revealAt);
    }

    /* 4. Resolve, sealed. */
    const read = (suffix) => Object.fromEntries(
      listFiles(join(leagueDir, "pledges", `ballot-${ballotTag(n)}`), { extension: suffix })
        .map((f) => [f.slice(0, -suffix.length), yaml.load(readFileSync(join(leagueDir, "pledges", `ballot-${ballotTag(n)}`, f), "utf8"))]),
    );
    const commits = read(".commit.yml");
    const reveals = read(".reveal.yml");
    const { wealth } = openingWealth({ ballot: n, ledgerDoc, participants: Object.keys(commits).sort(), scoring: cfg.scoring });
    const { record: rec, text, problems } = buildBallotRecord({
      ballot, priceDoc: lockDoc, priceSha: sha256(lockText), commits, reveals, wealth, cfg, resolvedAt: ballot.reveal_deadline,
      dividendsIn: dividendsIn(ledgerDoc?.rows ?? []),
    });
    if (problems.length) throw new Error(`resolve ${n}: ${problems.join("; ")}`);
    writeSealedFile(join(leagueDir, "ballots", `ballot-${ballotTag(n)}.yml`), text, ballot.reveal_deadline);
    const sold = rec.lots.filter((l) => l.winner).length;
    say(`  resolved: ${sold}/${rec.lots.length} lots sold; cards ${rec.managers.map((x) => `${x.id}:${x.card_status}`).join(" ")}`);

    /* 5. Refresh the browser state with this ballot's holdings. */
    const refreshed = scoreRun({ cfg, dir: leagueDir, ballot: n, write: true, statePath, validateConfig: false });
    if (!refreshed.ok) throw new Error(`refresh ${n}: ${refreshed.errors.join("; ")}`);
  }

  /* 6. The Chair records the nominees (the leader at each party's final lock). */
  const nominees = parties.map((p) => {
    const n = finalLock[p];
    const date = calendar[n - 1].lock_date;
    const field = world.candidates.filter((c) => c.party === p && priceOn(world, c.id, date) !== null);
    const winner = world.pinned[p] ?? field.sort((a, b) => priceOn(world, b.id, date) - priceOn(world, a.id, date) || (a.id < b.id ? -1 : 1))[0].id;
    return { party: p, winner, source: "Rehearsal: fictional nominee (scripts/90_rehearse_season.mjs)", recorded_by: "the Chair", recorded_at: plus(calendar[n - 1].reveal_deadline, 60, "12:00") };
  });
  writeTextAtomic(resultsPath, resultsText({ nominees, contests }));

  /* 7. The Roll Call. */
  const settling = { ...cfg, league: { ...cfg.league, league: { ...cfg.league.league, status: "settled" } } };
  const rc = rollCallRun({ cfg: settling, dir: leagueDir, write: true, statePath, validateConfig: false });
  if (!rc.ok) throw new Error(`roll call: ${rc.errors.join("; ")}`);
  say(`The Roll Call: ${nominees.map((x) => `${x.party} ${x.winner}`).join(", ")}${rc.partial ? " (partial)" : ""}`);

  return { root, leagueDir, statePath, cfg: settling, notes, world, managers, finalLock, nominees, contests };
}

/**
 * Audit a rehearsal league. Returns {ok, failures: string[], facts}.
 */
export function auditRehearsal({ leagueDir, cfg }) {
  const failures = [];
  const fail = (m) => failures.push(m);

  /* Seals. */
  let sealed = 0;
  for (const sub of ["prices", "ballots"]) {
    for (const f of listFiles(join(leagueDir, sub), { extension: ".yml" })) {
      const full = join(leagueDir, sub, f);
      const v = verifySealed({ path: `${sub}/${f}`, content: readFileSync(full, "utf8"), sidecarText: readTextIfExists(sidecarPathFor(full)), hash: sha256 });
      if (v.state !== "sealed") fail(`${sub}/${f}: ${v.state}`);
      else sealed++;
    }
  }

  /* The season, recomputed from the files. */
  const ctx = scoreLeague({ cfg, dir: leagueDir, rollCall: true });
  const { season, loaded } = ctx;
  for (const i of season.issues) if (i.level === "error") fail(`scoreSeason: ${i.message}`);
  const ids = loaded.managers.map((m) => m.id);

  /* Wealth identity, step by step: net worth moves by exactly the rows. */
  let prev = Object.fromEntries(ids.map((m) => [m, cfg.scoring.economy.starting_wealth]));
  for (const step of season.steps) {
    for (const m of ids) {
      const d = step.delegates[m];
      const delta = step.rows.filter((r) => r.manager === m && !r.voided).reduce((a, r) => a + r.value, 0);
      if (Math.abs(prev[m] + delta - d.net_worth) > EPS) fail(`step ${step.ballot} ${m}: ${prev[m]} + ${delta.toFixed(2)} != ${d.net_worth}`);
      if (typeof d.cash === "number" && d.cash < -EPS) fail(`step ${step.ballot} ${m}: negative cash ${d.cash}`);
      prev[m] = d.net_worth;
    }
  }

  /* No negative cash on any ballot record; money destroyed = premiums. */
  let destroyed = 0;
  for (const [n, doc] of Object.entries(loaded.ballots)) {
    for (const m of doc.managers) if (m.cash_left < -EPS) fail(`ballot ${n} ${m.id}: cash_left ${m.cash_left}`);
    for (const l of doc.lots) if (l.winner) destroyed += l.price - l.reserve;
  }
  const rows = season.steps.flatMap((s) => s.rows);
  const sumKind = (k) => rows.filter((r) => r.kind === k).reduce((a, r) => a + r.value, 0);
  const premiums = -sumKind("premium");
  if (Math.abs(premiums - destroyed) > EPS * rows.length) fail(`premiums in the ledger ${premiums.toFixed(2)} != money destroyed ${destroyed.toFixed(2)}`);
  const final = season.final;
  if (!final?.complete) fail("the Roll Call is not complete");
  const total = ids.reduce((a, m) => a + (final?.scores[m]?.score ?? 0), 0);
  const dividends = DIVIDEND_KINDS.reduce((a, k) => a + sumKind(k), 0);
  const expected = ids.length * cfg.scoring.economy.starting_wealth + sumKind("stipend") + sumKind("mark") + sumKind("settlement") + sumKind("cash_carry") + dividends - destroyed;
  if (Math.abs(total - expected) > EPS * rows.length) fail(`Favors do not reconcile: final ${total.toFixed(2)} vs ${expected.toFixed(2)}`);

  /* Delegate dividends: each stake's rows add up to the revision in force. */
  const div = auditDividends({ season, cfg, ids });
  failures.push(...div.failures);

  const leaderboard = leaderboardFor(season, loaded.managers, cfg);
  if (leaderboard.some((e) => e.rank === null)) fail("some delegate is unranked at the Roll Call");

  return {
    ok: failures.length === 0,
    failures,
    facts: {
      sealed, steps: season.steps.length, closes: season.closes, destroyed: Number(destroyed.toFixed(2)),
      total: Number(total.toFixed(2)), leaderboard: leaderboard.map((e) => ({ rank: e.rank, id: e.id, score: e.score, decided_by: e.decided_by })),
      dividends: div.facts,
    },
  };
}

/**
 * The dividend checks of auditRehearsal, on a scored season. Uses the real
 * lib/dividends.js arithmetic (dividendValue, plus earlyBonusValue on an early
 * contest, each rounded to the cent) on the revision in force as the scorer
 * reports it; it never re-derives who held what.
 *   - forward only: a row credited at a ballot lock was recorded by that lock
 *   - every stake's rows (plus any clawback the wealth floor forgave on the last
 *     one) add up to that row's value, which is the in-force revision's value
 *   - every row's delegate_component + early_component is its stake's value
 *   - the per-delegate totals in season.dividends match the rows
 */
export function auditDividends({ season, cfg, ids }) {
  const failures = [];
  const fail = (m) => failures.push(m);
  const live = season.steps.flatMap((s) => s.rows.map((r) => ({ r, step: s })))
    .filter(({ r }) => DIVIDEND_KINDS.includes(r.kind) && !r.voided);
  const calendar = buildBallots(cfg.league.calendar);
  for (const { r, step } of live) {
    if (step.kind !== "ballot") continue;
    const lock = calendar[step.ballot - 1].price_lock;
    if (compareCivil(parseCivil(r.inputs.recorded_at), parseCivil(lock)) > 0)
      fail(`${r.id}: credited at lock ${step.ballot} (${lock}) but recorded at ${r.inputs.recorded_at}`);
  }
  const byStake = new Map();
  for (const { r } of live) {
    const key = creditKey({ contest: r.inputs.contest, lotBallot: r.lot_ballot, lotId: r.inputs.lot_id, candidate: r.candidate, manager: r.manager });
    byStake.set(key, [...(byStake.get(key) ?? []), r]);
  }
  const contests = new Map((season.dividends?.contests ?? []).map((c) => [c.id, c]));
  let forgiven = 0;
  let early = 0;
  for (const { r } of live) {
    if (Math.abs((r.inputs.delegate_component ?? 0) + (r.inputs.early_component ?? 0) - r.inputs.value) > EPS)
      fail(`${r.id}: delegate_component ${r.inputs.delegate_component} + early_component ${r.inputs.early_component} != value ${r.inputs.value}`);
  }
  for (const [key, list] of byStake) {
    const last = list[list.length - 1];
    const credited = list.reduce((a, r) => a + r.value, 0);
    const lastForgiven = last.inputs.forgiven ?? 0;
    forgiven += list.reduce((a, r) => a + (r.inputs.forgiven ?? 0), 0);
    if (Math.abs(credited + lastForgiven - last.inputs.value) > EPS)
      fail(`dividends ${key}: rows credit ${roundFavors(credited)} (+${lastForgiven} forgiven), but the last row says the stake is worth ${last.inputs.value}`);
    const c = contests.get(last.inputs.contest);
    if (!c) { fail(`dividends ${key}: contest ${last.inputs.contest} is missing from the season's dividend summary`); continue; }
    const won = c.delegates?.[last.candidate] ?? 0;
    const lotContracts = cfg.scoring.auction.lot_contracts;
    const delegatePart = roundFavors(dividendValue({ lotContracts, payout: cfg.scoring.results.delegate_payout, won, pledged: c.pledged }));
    // A superseded early revision that broke a contest_delegates rule pays no
    // bonus while in force (inputs.early_withheld; lib/dividends.js contestLink).
    const earlyPart = c.early && !last.inputs.early_withheld
      ? roundFavors(earlyBonusValue({ lotContracts, bonus: cfg.scoring.results.early_state_bonus, won, contestDelegates: c.contest_delegates }))
      : 0;
    const value = roundFavors(delegatePart + earlyPart);
    early += last.inputs.early_component ?? 0;
    if (Math.abs(value - last.inputs.value) > EPS)
      fail(`dividends ${key}: the revision in force (${c.in_force}) gives ${last.candidate} ${won} delegates, worth ${value}` +
        `${c.early ? ` (${delegatePart} + early-state bonus ${earlyPart})` : ""}, but the last row credits up to ${last.inputs.value}`);
  }
  for (const m of ids) {
    const rowsTotal = roundFavors(live.filter(({ r }) => r.manager === m).reduce((a, { r }) => a + r.value, 0));
    const reported = season.dividends?.totals?.[m] ?? 0;
    if (Math.abs(rowsTotal - reported) > EPS) fail(`dividends: ${m}'s rows total ${rowsTotal}, but the season reports ${reported}`);
  }
  const value = roundFavors(live.reduce((a, { r }) => a + r.value, 0));
  return {
    failures,
    facts: {
      contests: season.dividends?.contests?.length ?? 0,
      early_contests: (season.dividends?.contests ?? []).filter((c) => c.early).length,
      rows: live.length,
      adjustments: live.filter(({ r }) => r.kind === "dividend_adjustment").length,
      at_roll_call: live.filter(({ step }) => step.kind === "roll_call").length,
      total: value,
      early_bonus: roundFavors(early),
      forgiven: roundFavors(forgiven),
    },
  };
}

/* --------------------------------------------------------------------------
   CLI
   -------------------------------------------------------------------------- */

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) continue;
    const [k, v] = a.slice(2).split("=");
    out[k] = v ?? (argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[++i] : true);
  }
  return out;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const root = args.out ? String(args.out) : undefined;
  const r = rehearseSeason({ root, seed: args.seed ? String(args.seed) : undefined, managers: args.managers ? Number(args.managers) : undefined });
  const audit = auditRehearsal(r);
  log.heading("Audit");
  log.info(`  sealed files verified: ${audit.facts.sealed}`);
  log.info(`  ledger steps: ${audit.facts.steps}`);
  log.info(`  party closes: ${Object.entries(audit.facts.closes).map(([p, c]) => `${p} at ballot ${c.ballot} (${c.reason})`).join(", ")}`);
  log.info(`  money destroyed (premiums): ƒ${audit.facts.destroyed}`);
  const d = audit.facts.dividends;
  log.info(`  delegate dividends: ƒ${d.total} over ${d.rows} row(s) from ${d.contests} contests (ƒ${d.early_bonus} of it the early-state bonus, from ${d.early_contests} early contests; ${d.adjustments} adjustment(s), ${d.at_roll_call} at the Roll Call, ƒ${d.forgiven} forgiven by the wealth floor)`);
  log.heading("Final board");
  for (const e of audit.facts.leaderboard) log.info(`  ${String(e.rank).padStart(2)}. ${e.id.padEnd(4)} ƒ${e.score}  (${e.decided_by})`);
  if (args.site) {
    if (!root) log.warn("--site needs --out DIR; skipped");
    else {
      const { buildSite } = await import("./21_build_site.mjs");
      const out = buildSite({ leagueDir: r.leagueDir, statePath: r.statePath, outDir: join(root, "site"), cfg: r.cfg, now: "2028-09-01T12:00", rehearsal: true });
      log.ok(`site written to ${out.outDir} (${out.pages.length} pages)`);
    }
  }
  if (!root) rmSync(r.root, { recursive: true, force: true });
  if (!audit.ok) {
    log.heading("FAILURES");
    audit.failures.forEach((f) => log.error(f));
    process.exit(1);
  }
  log.ok(root ? `rehearsal passed; files kept in ${root}` : "rehearsal passed (temp files removed)");
}

if (process.argv[1]?.endsWith("90_rehearse_season.mjs")) {
  main().catch((e) => { log.error(e.stack ?? e.message); process.exit(1); });
}
