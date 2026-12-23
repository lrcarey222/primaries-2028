/* ============================================================================
   WAIVERS — FAAB waiver claims: canonical form, validation, and the weekly run.
   ----------------------------------------------------------------------------
   docs/design.md section 8. Pure and browser-safe: My Team imports this file to
   validate a claim list and to produce the exact bytes it stores in Firebase,
   and scripts/30_process_week.mjs imports it to run the claims at the lock.

   A team's claim list for lock k:

     week: 12
     team: m4
     claims:
       - {add: D-ZZALPHA, drop: D-ZZCHARLIE, bid: 14, priority: 1}
       - {add: R-ZZDELTA, drop: null, bid: 3, priority: 2}

   Every add is a waiver claim (no first-come pickups). `drop` is optional:
   null when the roster has room (fewer than roster.max candidates), required
   in practice when it is full (the claim fails `roster_full` otherwise). FAAB
   is the team's unspent draft money plus or minus any traded dollars; bids are
   whole dollars and first-price (pay what you bid). A bid must be at least the
   add's MINIMUM BID at the lock that processes it: max(draft.min_bid_floor,
   ceil(draft.min_bid_fraction x P x draft.budget)) on that lock's reference
   price (lib/auction_draft.js minBid, the same function as the draft), sealed
   per candidate in the lock record (`min_bid`).

   PROCESSING at lock k (processWaivers), after that lock's trades:
     order every claim by bid (highest first), then the team's standing (lower
     in the standings first), then a seeded coin flip per team
     (coinFlip("<waivers.tiebreak_seed>:week-NN", team), lower first), then the
     team's own priority (lowest number first). ONE pass in that order; each
     claim succeeds or fails with the first reason that applies:
       not_eligible      add is not eligible at lock k
       taken             add is on a roster (including claimed earlier this run)
       dropped_this_run  add was dropped earlier in this run (a free agent from
                         the NEXT run)
       below_minimum     bid is below the add's minimum bid at lock k
       drop_gone         the named drop is no longer on the claiming team's roster
       roster_full       no drop, and the roster already holds roster.max
       insufficient_faab bid exceeds the team's current balance
       party_minimum     the roster after the swap would hold fewer than
                         roster.min_per_party of a party (e.g. dropping the
                         team's only Republican for a Democrat)
   A failed claim is not retried.
   ============================================================================ */
import { yamlScalar, NL } from "./yaml.js";
import { TEAM_ID, CANDIDATE_ID, rosterProblem } from "./rosters.js";
import { weekTag } from "./calendar.js";
import { coinFlip } from "./leaderboard.js";

export { TEAM_ID, CANDIDATE_ID } from "./rosters.js";

/** Failure reasons, in the order they are tested. */
export const FAIL_REASONS = Object.freeze([
  "not_eligible", "taken", "dropped_this_run", "below_minimum", "drop_gone", "roster_full", "insufficient_faab", "party_minimum",
]);

const CLAIM_KEYS = ["add", "drop", "bid", "priority"];
const DOC_KEYS = ["week", "team", "claims"];

/** The ledger-style id of a claim: w12:waiver:m4:1. */
export function claimId(k, team, priority) {
  return `w${weekTag(k).slice("week-".length)}:waiver:${team}:${priority}`;
}

/* --------------------------------------------------------------------------
   Shape and canonical form
   -------------------------------------------------------------------------- */

/**
 * Check a raw claim list's SHAPE (from js-yaml or the browser form) and return
 * it in normal form: claims sorted by priority, a missing drop as null. Does
 * not look at rosters.
 * @returns {{ok: boolean, doc?: object, errors: string[]}}
 */
export function parseClaims(raw) {
  const errors = [];
  if (raw === null || typeof raw !== "object" || Array.isArray(raw))
    return { ok: false, errors: ["a claim list must be a mapping with week, team and claims"] };
  for (const k of Object.keys(raw)) if (!DOC_KEYS.includes(k)) errors.push(`unknown key "${k}" (a claim list has only ${DOC_KEYS.join(", ")})`);
  if (!Number.isInteger(raw.week) || raw.week < 1) errors.push(`week must be a lock number >= 1, got ${JSON.stringify(raw.week)}`);
  if (typeof raw.team !== "string" || !TEAM_ID.test(raw.team)) errors.push(`team must be a team id like m4, got ${JSON.stringify(raw.team)}`);
  const list = raw.claims === undefined || raw.claims === null ? [] : raw.claims;
  const claims = [];
  if (!Array.isArray(list)) errors.push("claims must be a list");
  else {
    list.forEach((c, i) => {
      const where = `claims[${i}]`;
      if (c === null || typeof c !== "object" || Array.isArray(c)) { errors.push(`${where} must be a mapping {add, drop, bid, priority}`); return; }
      for (const k of Object.keys(c)) if (!CLAIM_KEYS.includes(k)) errors.push(`${where}: unknown key "${k}" (a claim has only ${CLAIM_KEYS.join(", ")})`);
      if (typeof c.add !== "string" || !CANDIDATE_ID.test(c.add)) errors.push(`${where}: add must be a candidate id like D-ZZALPHA, got ${JSON.stringify(c.add)}`);
      const drop = c.drop === undefined ? null : c.drop;
      if (drop !== null && (typeof drop !== "string" || !CANDIDATE_ID.test(drop))) errors.push(`${where}: drop must be a candidate id on your roster, or null, got ${JSON.stringify(c.drop)}`);
      if (!Number.isInteger(c.bid) || c.bid < 0) errors.push(`${where}: bid must be a whole number of dollars >= 0, got ${JSON.stringify(c.bid)}`);
      if (!Number.isInteger(c.priority) || c.priority < 1) errors.push(`${where}: priority must be a whole number >= 1, got ${JSON.stringify(c.priority)}`);
      claims.push({ add: c.add, drop, bid: c.bid, priority: c.priority });
    });
  }
  if (errors.length) return { ok: false, errors };
  claims.sort((a, b) => a.priority - b.priority);
  return { ok: true, doc: { week: raw.week, team: raw.team, claims }, errors: [] };
}

/**
 * The canonical text of a claim list: keys in the order week, team, claims;
 * claims by priority, each as a flow mapping {add, drop, bid, priority} (a
 * claim with no drop writes `drop: null`); LF line endings; no trailing
 * newline. My Team stores exactly this string in Firebase and compares it with
 * what the server holds; the pull script writes it to league/claims/.
 */
export function canonicalClaims(doc) {
  const claims = [...(doc.claims ?? [])].sort((a, b) => a.priority - b.priority);
  const lines = [`week: ${yamlScalar(doc.week)}`, `team: ${yamlScalar(doc.team)}`];
  if (!claims.length) lines.push("claims: []");
  else {
    lines.push("claims:");
    for (const c of claims)
      lines.push(`  - {add: ${yamlScalar(c.add)}, drop: ${yamlScalar(c.drop ?? null)}, bid: ${yamlScalar(c.bid)}, priority: ${yamlScalar(c.priority)}}`);
  }
  return lines.join(NL);
}

/* --------------------------------------------------------------------------
   Submission-time validation (My Team and the pull script)
   -------------------------------------------------------------------------- */

/**
 * The checks a claim list must pass when it is submitted. Anything that can
 * change before the lock (eligibility, the minimum bid, ownership, the
 * roster after trades, balance) is decided at processing, not here; the
 * optional context adds hints.
 *
 * @param {object} doc      parseClaims().doc
 * @param {object} context  { roster: the team's candidate ids, waivers: config waivers block,
 *                            floor: draft.min_bid_floor (bids below it always fail),
 *                            rules: {max, min_per_party, parties} (optional, roster hints),
 *                            balance (optional), minBids (optional): {id: $} at the latest lock }
 * @returns {{errors: string[], warnings: string[]}}
 */
export function validateClaims(doc, { roster = null, waivers, floor = 0, rules = null, balance, minBids = null } = {}) {
  const errors = [];
  const warnings = [];
  const mine = new Set((roster ?? []).map((e) => (typeof e === "string" ? e : e.candidate)));
  if (doc.claims.length > waivers.max_claims)
    errors.push(`${doc.claims.length} claims; at most ${waivers.max_claims} per week`);
  const priorities = new Set();
  const pairs = new Set();
  doc.claims.forEach((c) => {
    const where = `claim ${c.priority} (add ${c.add}${c.drop ? `, drop ${c.drop}` : ""})`;
    if (priorities.has(c.priority)) errors.push(`${where}: priority ${c.priority} is used twice — priorities are distinct`);
    priorities.add(c.priority);
    const pair = `${c.add}|${c.drop ?? ""}`;
    if (pairs.has(pair)) errors.push(`${where}: the same add and drop are claimed twice`);
    pairs.add(pair);
    if (c.add === c.drop) errors.push(`${where}: add and drop are the same candidate`);
    if (c.bid < floor) errors.push(`${where}: bid $${c.bid} is below the lowest minimum bid, $${floor}`);
    if (roster) {
      if (mine.has(c.add)) errors.push(`${where}: ${c.add} is already on your roster`);
      if (c.drop !== null && !mine.has(c.drop)) errors.push(`${where}: ${c.drop} is not on your roster`);
    }
    // No upper bound here: trades can move FAAB. The balance decides, at the lock.
    if (balance !== undefined && c.bid > balance)
      warnings.push(`${where}: bid $${c.bid} is above your current balance $${balance}; it will fail unless a trade brings FAAB in first`);
    const min = minBids?.[c.add];
    if (Number.isInteger(min) && c.bid < min)
      warnings.push(`${where}: bid $${c.bid} is below ${c.add}'s minimum bid at the last lock ($${min}); it fails unless their price falls by this lock`);
    if (rules && roster && !mine.has(c.add) && (c.drop === null || mine.has(c.drop))) {
      if (c.drop === null && mine.size >= rules.max)
        warnings.push(`${where}: your roster holds ${rules.max}, the most allowed; the claim fails unless it names a drop or a trade processed first at this lock frees a place`);
      const after = [...mine].filter((x) => x !== c.drop).concat([c.add]);
      const p = rosterProblem(after, rules);
      if (p?.reason === "party_minimum")
        warnings.push(`${where}: dropping ${c.drop} would leave you without a ${p.party} (every roster holds at least ${rules.min_per_party} of each party); it will fail`);
    }
  });
  return { errors, warnings };
}

/* --------------------------------------------------------------------------
   Processing (design section 8)
   -------------------------------------------------------------------------- */

/**
 * Standings as a place per team. Each entry is a team id, or a list of team
 * ids level with each other (teams whose total is NA are unranked together at
 * the bottom); level teams share a place and fall to the coin flip.
 * @returns {Map<string, number>}
 */
export function standingPlaces(standings) {
  const place = new Map();
  standings.forEach((entry, i) => {
    for (const t of Array.isArray(entry) ? entry : [entry]) {
      if (place.has(t)) throw new RangeError(`team ${t} appears twice in the standings`);
      place.set(t, i);
    }
  });
  return place;
}

/**
 * The standings a lock's waiver run uses, first place to last (design section
 * 8): for lock 1 the draft's nomination order as listed, so the LAST seat
 * counts as lowest and wins equal bids; for lock k > 1 the standings
 * published after week k-1, as given (team ids, or lists of teams level with
 * each other).
 * @param {object} args { k, draftOrder: lib/auction_draft.js nominationOrder(), published: standings after week k-1 }
 * @returns {(string|string[])[]}
 */
export function waiverStandings({ k, draftOrder, published = null }) {
  if (!Number.isInteger(k) || k < 1) throw new RangeError(`waivers run from lock 1; got lock ${k}`);
  if (k === 1) {
    if (!Array.isArray(draftOrder) || !draftOrder.length) throw new TypeError("lock 1's waiver order needs the draft's nomination order");
    return [...draftOrder];
  }
  if (!Array.isArray(published) || !published.length)
    throw new TypeError(`lock ${k}'s waiver order needs the standings published after week ${k - 1}`);
  return published.map((e) => (Array.isArray(e) ? [...e] : e));
}

/**
 * Put every claim of every team in processing order.
 * @param {object} args {
 *   claims: [{team, add, drop, bid, priority}],
 *   standings: first place to last (see standingPlaces),
 *   seed: waivers.tiebreak_seed, k: the lock }
 * @returns {object[]} the claims, each with `rank` (1-based) and `coin`
 */
export function orderClaims({ claims, standings, seed, k }) {
  const place = standingPlaces(standings);
  const coinSeed = `${seed}:${weekTag(k)}`;
  const coins = new Map();
  for (const c of claims) {
    if (!place.has(c.team)) throw new RangeError(`team ${c.team} is not in the standings used for the waiver order`);
    if (!coins.has(c.team)) coins.set(c.team, coinFlip(coinSeed, c.team));
  }
  return [...claims]
    .sort((a, b) =>
      b.bid - a.bid
      || place.get(b.team) - place.get(a.team)   // lower in the standings first
      || coins.get(a.team) - coins.get(b.team)
      || (a.team < b.team ? -1 : a.team > b.team ? 1 : 0)
      || a.priority - b.priority)
    .map((c, i) => ({ ...c, rank: i + 1, coin: coins.get(c.team) }));
}

const dollars = (n) => `$${n}`;

/**
 * Run lock k's waiver claims in one pass.
 *
 * @param {object} args {
 *   k:          the lock (>= 1)
 *   claims:     [{team, claims: [{add, drop, bid, priority}]}] — each team's last submission
 *   rosters:    {team: [candidate ids]} after lock k's trades
 *   faab:       {team: dollars} after lock k's trades
 *   eligible:   candidate ids eligible at lock k (an iterable): the market-quality checks
 *   minBids:    {candidate: dollars} each eligible candidate's minimum bid at lock k
 *               (the lock record's min_bid); a candidate without one cannot be claimed
 *   standings:  team ids, first place to last
 *   seed:       waivers.tiebreak_seed
 *   rules:      {max, min_per_party, parties} (lib/rosters.js rosterRules) }
 * @returns {{results: object[], rosters: object, faab: object, dropped: string[], audit: string[]}}
 *   results   every claim in processing order: {id, team, add, drop, bid, priority, rank,
 *             min_bid (the add's at lock k; null when it has none), status: "won" | "failed", reason}
 *   rosters   {team: [ids]} after the run (adds appended, drops removed)
 *   faab      balances after the run
 *   dropped   candidates dropped in this run, in order
 */
export function processWaivers({ k, claims, rosters, faab, eligible, minBids, standings, seed, rules }) {
  if (minBids === undefined || minBids === null)
    throw new TypeError("processWaivers needs minBids: each candidate's minimum bid at lock k (the lock record's min_bid)");
  if (!rules) throw new TypeError("processWaivers needs the roster rules {max, min_per_party, parties}");
  const isEligible = new Set(eligible);
  const minOf = (id) => (Number.isInteger(minBids[id]) ? minBids[id] : null);
  const flat = [];
  for (const doc of claims) {
    for (const c of doc.claims) {
      if (!Number.isInteger(c.bid) || c.bid < 0) throw new TypeError(`${doc.team} claim ${c.priority}: bid must be a whole number >= 0`);
      flat.push({ team: doc.team, add: c.add, drop: c.drop ?? null, bid: c.bid, priority: c.priority });
    }
  }
  const ordered = orderClaims({ claims: flat, standings, seed, k });
  const live = Object.fromEntries(Object.entries(rosters).map(([t, list]) => [t, list.map((e) => {
    if (typeof e !== "string") throw new TypeError(`team ${t}: roster entries are candidate ids, got ${JSON.stringify(e)}`);
    return e;
  })]));
  const balance = { ...faab };
  const owner = new Map();
  for (const [t, list] of Object.entries(live)) for (const c of list) owner.set(c, t);
  const droppedThisRun = new Set();
  const dropped = [];
  const results = [];

  for (const c of ordered) {
    const roster = live[c.team];
    if (!roster) throw new RangeError(`team ${c.team} has no roster`);
    const min = minOf(c.add);
    const at = c.drop === null ? -1 : roster.indexOf(c.drop);
    let reason = null;
    if (!isEligible.has(c.add) || min === null) reason = "not_eligible";
    else if (owner.has(c.add)) reason = "taken";
    else if (droppedThisRun.has(c.add)) reason = "dropped_this_run";
    else if (c.bid < min) reason = "below_minimum";
    else if (c.drop !== null && at === -1) reason = "drop_gone";
    else if (c.drop === null && roster.length >= rules.max) reason = "roster_full";
    else if (c.bid > balance[c.team]) reason = "insufficient_faab";
    else {
      const after = roster.filter((x) => x !== c.drop).concat([c.add]);
      if (rosterProblem(after, rules)?.reason === "party_minimum") reason = "party_minimum";
    }

    if (reason === null) {
      if (c.drop !== null) {
        roster.splice(at, 1);
        owner.delete(c.drop);
        droppedThisRun.add(c.drop);
        dropped.push(c.drop);
      }
      roster.push(c.add);
      owner.set(c.add, c.team);
      balance[c.team] -= c.bid;
    }
    results.push({
      id: claimId(k, c.team, c.priority),
      team: c.team, add: c.add, drop: c.drop, bid: c.bid, priority: c.priority,
      rank: c.rank, min_bid: min, status: reason === null ? "won" : "failed", reason,
    });
  }

  return { results, rosters: live, faab: balance, dropped, audit: waiverAudit(results) };
}

/**
 * One audit line per claim, in processing order:
 *   "m4 added D-ZZALPHA for $14 (minimum $9), dropping D-ZZCHARLIE; outbid m2's $11"
 *   "m2's claim on D-ZZALPHA ($11, dropping R-ZZECHO) failed: taken"
 */
export function waiverAudit(results) {
  return results.map((r) => {
    const drop = r.drop ? `, dropping ${r.drop}` : "";
    if (r.status === "won") {
      const rival = results.find((x) => x.add === r.add && x.team !== r.team && x.rank > r.rank && x.status === "failed" && x.reason === "taken");
      let tail = "";
      if (rival) tail = rival.bid < r.bid ? `; outbid ${rival.team}'s ${dollars(rival.bid)}` : `; won the tiebreak over ${rival.team}'s ${dollars(rival.bid)}`;
      return `${r.team} added ${r.add} for ${dollars(r.bid)} (minimum ${dollars(r.min_bid)})${drop}${tail}`;
    }
    return `${r.team}'s claim on ${r.add} (${dollars(r.bid)}${drop}) failed: ${r.reason}`;
  });
}

