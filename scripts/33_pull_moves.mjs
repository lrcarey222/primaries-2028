#!/usr/bin/env node
/* ============================================================================
   33 — pull lock NN's waiver claims, accepted trades and vetoes from Firebase.
   ----------------------------------------------------------------------------
   usage: node scripts/33_pull_moves.mjs --week=N [--file=<console export.json>]
                                         [--now=YYYY-MM-DDTHH:MM] [--dry-run]

   docs/design.md section 15; the rules are lib/firebase_rules.js. Teams
   submit from My Team to the Realtime Database; this script copies what is
   there into league/ in exactly the files scripts/30_process_week.mjs reads,
   so git stays the source of truth:

     waivers/wNN/<uid>             {team, claims (canonical string: the claims,
                                   lib/waivers.js canonicalClaims), at}
       -> league/claims/week-NN/<team>.yml
     accepted/wNN/<trade-id>       {to, terms (canonical string), by, at}, matched to
     offers/wNN/<to>/<trade-id>    {from, to, terms, by, at, withdrawn_at?, declined_at?}
       -> league/trades/week-NN/<trade-id>.yml
     vetoes/wNN/<trade-id>         {reason, by, at}   (only with config/firebase.yml chair_team)
       -> appended to league/vetoes.yml

   Rules:
     - it runs ONLY AFTER lock NN's claim deadline (earlier it refuses): claims
       and offers become publicly readable then, so the reads are
       unauthenticated REST GETs; nothing is ever written to Firebase;
     - only sign-ins bound in league/roster.yml count: a claim's uid (its key),
       an offer's `by` (bound to the proposing team) and an acceptance's `by`
       (bound to the receiving team). Others are logged and set aside;
     - the record must be for lock NN (the week inside the text matches the
       node it sits under) and its SERVER time inside lock NN's window, to the
       millisecond (the rules enforce the same; this catches a hand-edited
       console export);
     - an acceptance counts only when its terms equal the offer's byte for byte
       and the offer was neither withdrawn nor declined;
     - every record then goes through scripts/lib/moves.js planFile(): the same
       shapes, limits, windows, trade deadline and "the last submission counts"
       rule as a hand filing (scripts/32_file_move.mjs);
     - a veto counts only when written by the sign-in league/roster.yml binds
       to chair_team, before lock NN's moment, for a trade accepted for lock NN
       that chair_team is not in; one already in league/vetoes.yml for that
       trade is kept as it is;
     - lapsed (never accepted), withdrawn and declined offers are logged;
     - idempotent: pulling twice changes nothing.

   --file reads a console export instead of the live database. Live reads need
   SKIP_LIVE_DATA=false and Firebase enabled. Exit 1 when Firebase could not be
   read or the arguments are wrong; set-aside records are warnings.
   ============================================================================ */
import yaml from "js-yaml";
import { loadConfigs, readYaml, readTextIfExists, writeTextAtomic, relative, log } from "./lib/io.js";
import { skipLiveData } from "./lib/env.js";
import { firebaseGet, fromExport, movePaths } from "./lib/firebase.js";
import { buildWeeks, weekAt, formatCivil, epochToCivil, parseCivil, compareCivil } from "../lib/calendar.js";
import { weekInstants } from "../lib/firebase_rules.js";
import { rosterIndex } from "../lib/roster.js";
import { validate } from "../lib/schema.js";
import { vetoesSchema } from "../config/schema/moves.schema.js";
import { planFile } from "./lib/moves.js";
import { loadRegister, civilNow, vetoesPath, transactionsPath, LEAGUE_DIR } from "./lib/league.js";

export function parseArgs(argv) {
  const out = { week: null, file: null, now: null, dryRun: false };
  for (const a of argv) {
    const [k, ...rest] = a.replace(/^--/, "").split("=");
    const v = rest.join("=");
    if (k === "week") out.week = Number(v);
    else if (k === "file") out.file = v;
    else if (k === "now") out.now = v;
    else if (k === "dry-run") out.dryRun = true;
    else throw new Error(`unknown argument ${a}`);
  }
  if (!Number.isInteger(out.week) || out.week < 1) throw new Error("--week=N (a lock >= 1) is required");
  return out;
}

/**
 * Read lock k's waivers, offers, acceptances and vetoes, live or from an export.
 * A lock after the trade deadline (buildWeeks trades_open false) processes no
 * trades and the rules refuse every trade write for it, so its trade nodes are
 * not read at all: nothing can be there, and a read must never be what stops
 * the weekly run.
 * @param {object} args { firebaseCfg, k, tradesOpen (lock k's trades_open; default true), exported, fetchImpl, userAgent }
 */
export async function fetchMoves({ firebaseCfg, k, tradesOpen = true, exported, fetchImpl, userAgent }) {
  const p = movePaths(firebaseCfg.root);
  const get = (path) => (exported !== undefined
    ? Promise.resolve(fromExport(exported, path, firebaseCfg.root))
    : firebaseGet({ firebaseCfg, path, fetchImpl, userAgent }));
  return {
    waivers: (await get(p.waivers(k))) ?? {},
    offers: tradesOpen ? ((await get(p.offers(k))) ?? {}) : {},
    accepted: tradesOpen ? ((await get(p.accepted(k))) ?? {}) : {},
    // The vetoes node exists only when the rules were generated with a chair_team.
    vetoes: tradesOpen && firebaseCfg.chair_team ? ((await get(p.vetoes(k))) ?? {}) : {},
  };
}

const VETOES_HEADER = [
  "# The Chair's trade vetoes (docs/design.md section 9): collusion only, recorded",
  "# at or before the lock that would process the trade, never for a trade the",
  "# Chair's own team is in (lib/trades.js checkVetoes). Written by hand, or",
  "# copied from Firebase by scripts/33_pull_moves.mjs when config/firebase.yml",
  "# sets chair_team.",
].join("\n");

/** The text of league/vetoes.yml: the existing header comments (or a default one), then the document. */
export function vetoesText(existingText, doc) {
  const header = [];
  for (const line of String(existingText ?? "").split("\n")) {
    if (line.startsWith("#")) header.push(line);
    else break;
  }
  const body = yaml.dump(doc, { lineWidth: -1, noRefs: true, sortKeys: false });
  return `${header.length ? header.join("\n") : VETOES_HEADER}\n${body}`;
}

/**
 * The vetoes Firebase holds for lock k, as league/vetoes.yml entries to append.
 * @param {object} args { cfg, k, moves, accepted: Map trade id -> {from, to} of the trades
 *                        filed for lock k, register: league/roster.yml, existing: vetoes on file }
 * @returns {{entries: object[], setAside: string[]}}
 */
export function vetoEntries({ cfg, k, moves, accepted, register, existing = [] }) {
  const tz = cfg.league.calendar.timezone;
  const chairTeam = cfg.firebase.chair_team ?? null;
  const chair = chairTeam ? rosterIndex(register)?.uidOf(chairTeam) ?? null : null;
  const lock = weekAt(buildWeeks(cfg.league.calendar), k);
  const t = weekInstants(lock, tz);
  const entries = [];
  const setAside = [];
  for (const [id, v] of Object.entries(moves.vetoes ?? {})) {
    if (!chair || v?.by !== chair) { setAside.push(`vetoes/${id}: not written by the sign-in league/roster.yml binds to the Chair's team (config/firebase.yml chair_team)`); continue; }
    if (!Number.isFinite(v?.at) || !t || v.at < t.opens || v.at >= t.locks_at) { setAside.push(`vetoes/${id}: not recorded inside lock ${k}'s veto window (before ${lock?.locks_at})`); continue; }
    if (typeof v?.reason !== "string" || !v.reason.trim()) { setAside.push(`vetoes/${id}: no reason`); continue; }
    const trade = accepted.get(id);
    if (!trade) { setAside.push(`vetoes/${id}: no trade accepted for lock ${k} with that id`); continue; }
    if (trade.from === chairTeam || trade.to === chairTeam) { setAside.push(`vetoes/${id}: the Chair's own team (${chairTeam}) is in this trade; the league decides it by appeal`); continue; }
    if (existing.some((e) => e.trade === id)) continue; // already on file: the file stands
    entries.push({ trade: id, week: k, reason: v.reason.trim(), recorded_by: `${chairTeam} (Firebase)`, recorded_at: formatCivil(epochToCivil(v.at, tz)) });
  }
  return { entries, setAside };
}

/**
 * Plan every filing from what Firebase holds for lock k. Pure apart from
 * reading the files already on disk (planFile, league/vetoes.yml).
 * @returns {{plans: object[], vetoes: object|null, setAside: string[], log: string[], lock: object}}
 */
export function planMoves({ cfg, dir = LEAGUE_DIR, k, moves, register }) {
  const tz = cfg.league.calendar.timezone;
  const weeks = buildWeeks(cfg.league.calendar);
  const lock = weekAt(weeks, k);
  const t = weekInstants(lock, tz);
  const index = rosterIndex(register);
  const limits = { waivers: cfg.scoring.waivers, trades: cfg.scoring.trades, draft: cfg.scoring.draft };
  const civilAt = (ms) => formatCivil(epochToCivil(ms, tz));
  const inWindow = (ms) => Boolean(t) && Number.isFinite(ms) && ms >= t.opens && ms < t.deadline;
  const plans = [];
  const setAside = [];
  const notes = [];
  // A lock whose run is sealed was pulled before it ran: a re-dispatch is a
  // no-op, never a late filing (Firebase is frozen after the deadline anyway).
  if (readTextIfExists(transactionsPath(k, { dir })) !== undefined) {
    notes.push(`lock ${k}'s run is already sealed: nothing to pull`);
    return { plans, vetoes: null, setAside, log: notes, lock };
  }

  for (const [uid, rec] of Object.entries(moves.waivers ?? {})) {
    let raw;
    try { raw = yaml.load(String(rec?.claims ?? "")); } catch (e) { setAside.push(`waivers/${uid}: the claims text does not parse (${e.message})`); continue; }
    if (!index || index.idOfUid(uid) !== rec?.team) { setAside.push(`waivers/${uid}: this sign-in is not bound to ${rec?.team} in league/roster.yml`); continue; }
    if (!inWindow(rec?.at)) { setAside.push(`waivers/${uid}: server time ${Number.isFinite(rec?.at) ? civilAt(rec.at) : "missing"} is outside lock ${k}'s window`); continue; }
    if (raw?.team !== rec.team) { setAside.push(`waivers/${uid}: the claim list names ${raw?.team}, but the record is filed for ${rec.team}`); continue; }
    if (raw?.week !== k) { setAside.push(`waivers/${uid}: the claim list is for lock ${raw?.week}, but it sits under lock ${k}`); continue; }
    plans.push(planFile({
      kind: "claims", raw, at: civilAt(rec.at), serverAt: rec.at, source: "firebase", uid,
      register, weeks, timeZone: tz, dir, limits,
    }));
  }

  const offerOf = (to, id) => moves.offers?.[to]?.[id];
  const accepted = new Map();
  for (const [id, acc] of Object.entries(moves.accepted ?? {})) {
    const offer = offerOf(acc?.to, id);
    if (!offer) { setAside.push(`accepted/${id}: no offer offers/${acc?.to}/${id}`); continue; }
    if (offer.withdrawn_at || offer.declined_at) { setAside.push(`accepted/${id}: the offer was ${offer.withdrawn_at ? "withdrawn" : "declined"}`); continue; }
    if (String(offer.terms) !== String(acc.terms)) { setAside.push(`accepted/${id}: the accepted terms differ from the offer`); continue; }
    if (!inWindow(acc?.at)) { setAside.push(`accepted/${id}: server time ${Number.isFinite(acc?.at) ? civilAt(acc.at) : "missing"} is outside lock ${k}'s window`); continue; }
    if (!index || index.uidOf(offer.from) !== offer.by || !offer.by) { setAside.push(`accepted/${id}: the offer was not made by the sign-in bound to ${offer.from} in league/roster.yml`); continue; }
    if (index.uidOf(acc.to) !== acc.by || !acc.by) { setAside.push(`accepted/${id}: the acceptance was not made by the sign-in bound to ${acc.to} in league/roster.yml`); continue; }
    let raw;
    try { raw = yaml.load(String(acc.terms)); } catch (e) { setAside.push(`accepted/${id}: the terms do not parse (${e.message})`); continue; }
    if (raw?.id !== id || raw?.to !== acc.to || raw?.from !== offer.from) { setAside.push(`accepted/${id}: the terms name a different trade or teams`); continue; }
    if (raw?.week !== k) { setAside.push(`accepted/${id}: the terms are for lock ${raw?.week}, but they sit under lock ${k}`); continue; }
    const plan = planFile({
      kind: "trade", raw, at: civilAt(acc.at), proposedAt: Number.isFinite(offer.at) ? civilAt(offer.at) : civilAt(acc.at),
      serverAt: acc.at, source: "firebase", register, weeks, timeZone: tz, dir, limits,
    });
    if (plan.ok) accepted.set(id, { from: raw.from, to: raw.to });
    plans.push(plan);
  }
  for (const [to, inbox] of Object.entries(moves.offers ?? {})) {
    for (const [id, offer] of Object.entries(inbox ?? {})) {
      if (moves.accepted?.[id]) continue;
      notes.push(`offer ${id} (${offer?.from} to ${to}) ${offer?.withdrawn_at ? "was withdrawn" : offer?.declined_at ? "was declined" : "lapsed (not accepted by the claim deadline)"}`);
    }
  }

  // Vetoes: appended to league/vetoes.yml (a hand-recorded entry for the same trade stands).
  let vetoes = null;
  if (Object.keys(moves.vetoes ?? {}).length) {
    const path = vetoesPath({ dir });
    const existingText = readTextIfExists(path);
    const doc = existingText ? (yaml.load(existingText) ?? { version: 1, vetoes: [] }) : { version: 1, vetoes: [] };
    const r = vetoEntries({ cfg, k, moves, accepted, register, existing: doc.vetoes ?? [] });
    setAside.push(...r.setAside);
    if (r.entries.length) {
      const next = { ...doc, version: doc.version ?? 1, vetoes: [...(doc.vetoes ?? []), ...r.entries] };
      const shape = validate(vetoesSchema, next, { label: "league/vetoes.yml" });
      vetoes = shape.ok
        ? { ok: true, path, entries: r.entries, text: vetoesText(existingText, next), errors: [] }
        : { ok: false, path, entries: r.entries, text: null, errors: shape.errors.map((e) => `${e.path || "(root)"} ${e.message}`) };
    }
  }
  return { plans, vetoes, setAside, log: notes, lock };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const cfg = loadConfigs();
  const tz = cfg.league.calendar.timezone;
  const lock = weekAt(buildWeeks(cfg.league.calendar), args.week);
  if (!lock) { log.error(`lock ${args.week} is not in the calendar`); process.exit(1); }
  const now = args.now && skipLiveData() ? args.now : formatCivil(civilNow(tz));
  if (compareCivil(parseCivil(now), parseCivil(lock.claim_deadline)) <= 0) {
    log.error(`lock ${args.week}'s claims are blind until ${lock.claim_deadline} (${tz}); it is ${now}. Pull after the claim deadline.`);
    process.exit(1);
  }
  const fb = cfg.firebase;
  const exported = args.file ? readYaml(args.file) : undefined;
  if (exported === undefined && (!fb.enabled || skipLiveData())) {
    log.info(`Firebase is ${fb.enabled ? "not read in fixture mode (SKIP_LIVE_DATA)" : "disabled"}: nothing to pull. Pass --file=<console export> to pull from an export.`);
    return;
  }
  let moves;
  try {
    moves = await fetchMoves({ firebaseCfg: fb, k: args.week, tradesOpen: lock.trades_open, exported, userAgent: cfg.sources.defaults?.user_agent });
  } catch (e) {
    log.error(e.message);
    process.exit(1);
  }
  const r = planMoves({ cfg, k: args.week, moves, register: loadRegister() });
  for (const s of r.setAside) log.warn(`set aside: ${s}`);
  for (const n of r.log) log.info(`  ${n}`);
  for (const p of r.plans) {
    p.warnings.forEach((w) => log.warn(w));
    if (!p.ok) { p.errors.forEach((e) => log.warn(`refused: ${e}`)); continue; }
    if (p.action === "write" && !args.dryRun) writeTextAtomic(p.path, p.text);
    log.ok(`${relative(p.path)}: ${p.action === "write" ? (args.dryRun ? "would write" : "written") : "unchanged"}`);
  }
  if (r.vetoes) {
    if (!r.vetoes.ok) r.vetoes.errors.forEach((e) => log.warn(`refused veto: ${e}`));
    else {
      if (!args.dryRun) writeTextAtomic(r.vetoes.path, r.vetoes.text);
      log.ok(`${relative(r.vetoes.path)}: ${args.dryRun ? "would add" : "added"} ${r.vetoes.entries.map((e) => `the veto of ${e.trade}`).join(", ")}`);
    }
  }
}

if (process.argv[1]?.endsWith("33_pull_moves.mjs")) {
  main().catch((e) => { log.error(e.stack ?? e.message); process.exit(1); });
}
