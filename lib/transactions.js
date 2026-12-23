/* ============================================================================
   TRANSACTIONS — the weekly run: trades, then waivers, into one sealed record.
   ----------------------------------------------------------------------------
   docs/design.md sections 2, 8, 9 and 14. Pure. scripts/30_process_week.mjs
   loads the inputs, calls processWeek(), seals the record as
   league/transactions/week-NN.yml (lib/locks.js) and writes the next week's
   rosters (league/rosters/week-(NN+1).yml).

   THE RECORD (league/transactions/week-NN.yml, sealed):

     meta:
       k: 12
       prices_sha256: <digest of league/prices/week-12.yml>
       claim_deadline: 2027-04-02T21:00
       standings: [m3, m1, ...]     first to last, as published after week k-1
                                    (a nested list holds teams level with each other)
       tiebreak_seed: <waivers.tiebreak_seed>
       inputs_sha256: <digest of inputsText(): claims, trades and vetoes as run>
     trades:  [{id, from, to, terms: {from_gives, to_gives}, accepted_at, status, reason}]
     waivers: [{id, team, add, drop, bid, priority, rank, min_bid, status, reason}]
                                                         min_bid: the add's at lock k
     faab_after: {m1: 86, ...}
     audit: ["trade m2-7f3a9c01: ...", "m4 added D-ZZALPHA for $14 (minimum $9), ..."]

   Every waiver decision is made on lock k's sealed record: `eligible` (the
   market-quality checks) and `min_bid` (the minimum bid at lock k), passed in
   as an id list and a map.

   The waiver tiebreak uses the standings published after week k-1, sealed in
   meta.standings, so a later ruling or credit never re-runs a sealed run.
   Hashing happens in scripts/ (it needs node:crypto); this module supplies the
   exact text to hash (inputsText).
   ============================================================================ */
import { NL } from "./yaml.js";
import { canonicalClaims, processWaivers, standingPlaces } from "./waivers.js";
import { canonicalTerms, processTrades } from "./trades.js";
import { rosterMap, faabMap, applyTransactions } from "./rosters.js";
import { weekTag } from "./calendar.js";

const byId = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * The exact inputs a run used, as one canonical text (scripts/ hash it into
 * meta.inputs_sha256): each team's claim list (canonicalClaims) by team id,
 * each accepted trade (canonicalTerms plus its acceptance time) by trade id,
 * and the vetoes for this lock by trade id.
 */
export function inputsText({ k, claims = [], trades = [], vetoes = [] }) {
  const parts = [`inputs for ${weekTag(k)}`];
  for (const c of [...claims].sort((a, b) => byId(a.team, b.team))) parts.push("--- claims", canonicalClaims(c));
  for (const t of [...trades].sort((a, b) => byId(a.terms.id, b.terms.id)))
    parts.push("--- trade", canonicalTerms(t.terms), `accepted_at: ${t.accepted_at ?? "null"}`, `server_at: ${t.server_at ?? "null"}`);
  for (const v of [...vetoes].filter((x) => x.week === k).sort((a, b) => byId(a.trade, b.trade)))
    parts.push("--- veto", `trade: ${v.trade}`, `reason: ${JSON.stringify(v.reason)}`, `recorded_at: ${v.recorded_at}`);
  return parts.join(NL);
}

/**
 * Run lock k: trades first, then waivers.
 *
 * @param {object} args {
 *   lock:        buildWeeks() entry for k (k >= 1)
 *   rosters:     the roster document in force for week k (league/rosters/week-NN.yml)
 *   claims:      [{week, team, claims}] each team's last submission for lock k
 *   trades:      [{terms, accepted_at, server_at?}] accepted trades for lock k
 *   vetoes:      league/vetoes.yml entries
 *   eligible:    candidate ids eligible at lock k (the sealed price lock's eligible)
 *   minBids:     {candidate: $} the sealed price lock's min_bid
 *   standings:   team ids first to last, as published after week k-1
 *   scoring:     config/scoring.yml (waivers.tiebreak_seed)
 *   rules:       {max, min_per_party, parties} (lib/rosters.js rosterRules)
 *   timeZone:    calendar.timezone
 *   prices_sha256, inputs_sha256: digests computed by the script }
 * @returns {{record: object, next: object, errors: string[]}}
 *   next is the roster document for week k+1.
 */
export function processWeek(args) {
  const { lock, rosters, claims = [], trades = [], vetoes = [], eligible, minBids, standings, scoring, rules, timeZone } = args;
  const k = lock.k;
  const errors = [];
  if (k < 1) throw new RangeError("lock 0 runs no transactions; the first trades and waivers run at lock 1");
  if (rosters.week !== k) errors.push(`the rosters given are for week ${rosters.week}; lock ${k} processes the week-${k} rosters`);
  const teams = rosters.teams.map((t) => t.team);
  for (const c of claims) {
    if (c.week !== k) errors.push(`${c.team}'s claim list is for lock ${c.week}, not lock ${k}`);
    if (!teams.includes(c.team)) errors.push(`claims from ${c.team}, which is not a team`);
  }
  let places = new Map();
  try { places = standingPlaces(standings); } catch (e) { errors.push(e.message); }
  const missing = teams.filter((t) => !places.has(t));
  if (missing.length) errors.push(`the standings omit ${missing.join(", ")}`);
  if (minBids === undefined) errors.push("processWeek needs minBids: each candidate's minimum bid at lock k (the lock record's min_bid)");
  if (!rules) errors.push("processWeek needs the roster rules {max, min_per_party, parties}");
  if (errors.length) return { record: null, next: null, errors };

  const mine = claims.filter((c) => c.week === k);
  const t = processTrades({
    k, tradesOpen: lock.trades_open, trades, vetoes,
    rosters: rosterMap(rosters), faab: faabMap(rosters), rules, timeZone,
  });
  const w = processWaivers({
    k, claims: mine, rosters: t.rosters, faab: t.faab,
    eligible, minBids, standings, seed: scoring.waivers.tiebreak_seed, rules,
  });

  const record = {
    meta: {
      k,
      prices_sha256: args.prices_sha256 ?? null,
      claim_deadline: lock.claim_deadline,
      standings: standings.map((e) => (Array.isArray(e) ? [...e] : e)),
      tiebreak_seed: scoring.waivers.tiebreak_seed,
      inputs_sha256: args.inputs_sha256 ?? null,
    },
    trades: t.results,
    waivers: w.results,
    faab_after: Object.fromEntries(Object.entries(w.faab).sort(([a], [b]) => byId(a, b))),
    audit: [...t.audit, ...w.audit],
  };
  const applied = applyTransactions(rosters, record, { rules });
  errors.push(...applied.errors);
  return { record, next: applied.doc, errors };
}

/**
 * The sealed minimum bids and eligible ids of a normalised lock
 * (lib/season.js normaliseLock), for processWeek.
 * @returns {{eligible: string[], minBids: Record<string, number>}}
 */
export function lockInputs(lock) {
  const eligible = [];
  const minBids = {};
  for (const c of lock?.candidates ?? []) {
    if (c.eligible) eligible.push(c.candidate);
    if (Number.isInteger(c.min_bid)) minBids[c.candidate] = c.min_bid;
  }
  return { eligible, minBids };
}
