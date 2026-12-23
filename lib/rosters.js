/* ============================================================================
   ROSTERS — composition, the supply check, and the rosters in force each week
   (league/rosters/week-NN.yml).
   ----------------------------------------------------------------------------
   docs/design.md sections 4, 6 and 14. Pure and browser-safe (My Team imports
   it for its legality hints).

   COMPOSITION (config/league.yml `roster`; the Chair's decision of
   2026-12-07). A roster holds UP TO roster.max candidates (8), with no slots:
   every rostered candidate scores every week. The only other rule: at all
   times a roster holds at least roster.min_per_party (1) of each party. A
   roster is a list of candidate ids. rosterProblem() says why a roster breaks
   the rule; every transaction that would leave one breaking it fails.

   PARTY. A candidate id is `<party>-<SURNAME-SLUG>` (design section 3), so a
   candidate's party is its id prefix; nothing here needs a lookup table.

   ROSTER FILES. The rosters in force for week k, with each team's FAAB at the
   start of the week:

     week: 2
     teams:
       - team: m1
         faab: 37
         candidates:
           - {candidate: D-ZZALPHA, party: D, since_week: 1, via: draft}
           - ...

   They are DERIVED (replayRosters) from the auction draft (lib/auction_draft.js
   replayDraft: the sales, and each team's unspent draft dollars as its FAAB)
   and the sealed transaction records, and checked against the files on disk
   every run (checkRosterFile).
   ============================================================================ */
import { weekTag } from "./calendar.js";
import { partyOf } from "./auction_draft.js";

export { partyOf } from "./auction_draft.js";

/** A team id: m1, m2, ... Letters first so YAML never reads it as a number. */
export const TEAM_ID = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/;
/** A candidate id: <party>-<SURNAME-SLUG>, e.g. D-ZZALPHA. */
export const CANDIDATE_ID = /^[A-Z]{1,3}-[A-Z0-9]+(?:-[A-Z0-9]+)*$/;
/** How a candidate joined a roster. */
export const VIA = Object.freeze(["draft", "waiver", "trade"]);
/** Why a roster is not legal (rosterProblem), in the order tested. */
export const ROSTER_PROBLEMS = Object.freeze(["duplicate", "roster_full", "party_minimum"]);

const byId = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const idOf = (x) => (typeof x === "string" ? x : x.candidate);

/* --------------------------------------------------------------------------
   Composition
   -------------------------------------------------------------------------- */

/** The composition rules from config/league.yml: { max, min_per_party, parties }. */
export function rosterRules(league) {
  return { max: league.roster.max, min_per_party: league.roster.min_per_party, parties: [...league.parties] };
}

/** {party: count} for a list of candidate ids (every configured party present). */
export function partyCounts(roster, parties) {
  const out = Object.fromEntries(parties.map((p) => [p, 0]));
  for (const c of roster) {
    const p = partyOf(idOf(c));
    if (p in out) out[p] += 1;
  }
  return out;
}

/**
 * Why a roster breaks the rules, or null: "duplicate" (a candidate twice),
 * "roster_full" (more than roster.max), "party_minimum" (fewer than
 * roster.min_per_party of a party; `party` names the first such party).
 * @param {string[]} roster  candidate ids (entries {candidate} are accepted too)
 * @returns {{reason: string, party: string|null}|null}
 */
export function rosterProblem(roster, rules) {
  const ids = roster.map(idOf);
  if (new Set(ids).size !== ids.length) return { reason: "duplicate", party: null };
  if (ids.length > rules.max) return { reason: "roster_full", party: null };
  const counts = partyCounts(ids, rules.parties);
  const short = rules.parties.find((p) => counts[p] < rules.min_per_party);
  if (short) return { reason: "party_minimum", party: short };
  return null;
}

/** Is the roster legal? {ok, reason, party}. */
export function rosterLegal(roster, rules) {
  const p = rosterProblem(roster, rules);
  return p ? { ok: false, ...p } : { ok: true, reason: null, party: null };
}

/* --------------------------------------------------------------------------
   Supply (design section 4)
   -------------------------------------------------------------------------- */

function poolIds(pool) {
  const seen = new Set();
  for (const c of pool) {
    if (typeof c === "object" && c !== null && c.eligible === false) continue;
    seen.add(typeof c === "string" ? c : c.id ?? c.candidate);
  }
  return [...seen].sort(byId);
}

/**
 * Can the pool support M teams? Two tests:
 *   per party   at least M x roster.min_per_party eligible candidates of each
 *               party, or some team could never hold the party: an ERROR (the
 *               draft-pool lock refuses to seal);
 *   in total    at least M x roster.max eligible candidates, or not every
 *               roster can fill up: a WARNING only (rosters need not be full).
 *
 * @param {object} args { teams: M, rules: {max, min_per_party, parties},
 *   pool: eligible candidates ([{id, eligible?}] or ids) }
 * @returns {{ok: boolean, required: {total, per_party}, eligible: {total, by_party},
 *   headroom: {total, per_party}, full_rosters: boolean, max_teams: number,
 *   errors: string[], warnings: string[]}}
 *   max_teams  the most teams the pool can give each party (supplyCapacity)
 */
export function supplyCheck({ teams, rules, pool }) {
  const ids = poolIds(pool);
  const byParty = partyCounts(ids, rules.parties);
  const required = {
    total: teams * rules.max,
    per_party: Object.fromEntries(rules.parties.map((p) => [p, teams * rules.min_per_party])),
  };
  const eligible = { total: ids.length, by_party: byParty };
  const headroom = {
    total: ids.length - required.total,
    per_party: Object.fromEntries(rules.parties.map((p) => [p, byParty[p] - required.per_party[p]])),
  };
  const errors = [];
  const warnings = [];
  for (const p of rules.parties) {
    if (headroom.per_party[p] < 0)
      errors.push(`party ${p} has ${byParty[p]} eligible candidates; ${teams} teams x ${rules.min_per_party} each need ${required.per_party[p]}`);
  }
  const fullRosters = headroom.total >= 0;
  if (!fullRosters)
    warnings.push(`the pool has ${ids.length} eligible candidates; ${teams} full rosters of ${rules.max} would need ${required.total}, so not every roster can fill up`);
  return { ok: errors.length === 0, required, eligible, headroom, full_rosters: fullRosters, max_teams: supplyCapacity({ rules, pool: ids }), errors, warnings };
}

/** The most teams the pool can give roster.min_per_party of every party. */
export function supplyCapacity({ rules, pool }) {
  const byParty = partyCounts(poolIds(pool), rules.parties);
  if (rules.min_per_party <= 0) return Infinity;
  return Math.min(...rules.parties.map((p) => Math.floor(byParty[p] / rules.min_per_party)));
}

/* --------------------------------------------------------------------------
   Roster documents (league/rosters/week-NN.yml)
   -------------------------------------------------------------------------- */

/**
 * Build a roster document from per-team state.
 * @param {number} week
 * @param {{team: string, faab: number, candidates: {candidate, since_week, via}[]}[]} teams
 */
export function rostersDocument(week, teams) {
  return {
    week,
    teams: [...teams].sort((a, b) => byId(a.team, b.team)).map((t) => ({
      team: t.team,
      faab: t.faab,
      candidates: t.candidates.map((c) => ({
        candidate: c.candidate,
        party: partyOf(c.candidate),
        since_week: c.since_week,
        via: c.via,
      })),
    })),
  };
}

/** {team: [candidate ids]} from a roster document. */
export function rosterMap(doc) {
  return Object.fromEntries((doc?.teams ?? []).map((t) => [t.team, t.candidates.map((c) => c.candidate)]));
}

/** {team: faab} from a roster document. */
export function faabMap(doc) {
  return Object.fromEntries((doc?.teams ?? []).map((t) => [t.team, t.faab]));
}

/** Map candidate -> team, from a {team: [ids or entries]} map. Throws if a candidate is on two rosters. */
export function ownerMap(rosters) {
  const out = new Map();
  for (const [team, list] of Object.entries(rosters)) {
    for (const x of list) {
      const c = idOf(x);
      if (out.has(c)) throw new RangeError(`${c} is on two rosters (${out.get(c)} and ${team}) — ownership is exclusive`);
      out.set(c, team);
    }
  }
  return out;
}

/**
 * Every invariant a roster document must hold: each roster legal (at most
 * roster.max, at least roster.min_per_party of each party, no duplicate),
 * FAAB a whole number >= 0, ownership exclusive, the team set as registered.
 * @returns {string[]} errors
 */
export function checkRosterInvariants(doc, { rules, teams } = {}) {
  const errors = [];
  const where = `rosters for week ${doc.week}`;
  const seen = new Map();
  for (const t of doc.teams) {
    const ids = t.candidates.map((c) => c.candidate);
    const problem = rosterProblem(ids, rules);
    if (problem) errors.push(`${where}: ${t.team}'s roster [${ids.join(", ")}] is not legal (${problem.reason}${problem.party ? `: no ${problem.party}` : ""})`);
    if (!Number.isInteger(t.faab) || t.faab < 0) errors.push(`${where}: ${t.team}'s FAAB ${t.faab} is not a whole number of dollars >= 0`);
    for (const c of ids) {
      if (seen.has(c)) errors.push(`${where}: ${c} is on two rosters (${seen.get(c)} and ${t.team}) — ownership is exclusive`);
      else seen.set(c, t.team);
    }
  }
  if (teams) {
    const have = doc.teams.map((t) => t.team).sort(byId);
    const want = [...teams].sort(byId);
    if (have.join(",") !== want.join(","))
      errors.push(`${where}: teams [${have.join(", ")}] are not the registered teams [${want.join(", ")}]`);
  }
  return errors;
}

/**
 * Apply one SEALED transaction record (lib/transactions.js) to the rosters of
 * week k, giving the rosters of week k+1. Only outcomes are applied, in record
 * order (trades with status done, then waivers with status won); nothing is
 * re-decided. New arrivals join the end of the roster with since_week k+1.
 *
 * @returns {{doc: object, errors: string[]}}
 */
export function applyTransactions(doc, record, { rules }) {
  const errors = [];
  const k = record.meta.k;
  if (doc.week !== k) errors.push(`transactions for lock ${k} applied to the rosters of week ${doc.week}`);
  const next = k + 1;
  const teams = new Map(doc.teams.map((t) => [t.team, {
    team: t.team,
    faab: t.faab,
    candidates: t.candidates.map((c) => ({ candidate: c.candidate, since_week: c.since_week, via: c.via })),
  }]));
  const where = `transactions ${weekTag(k)}`;
  const take = (team, cand, label) => {
    const t = teams.get(team);
    const i = t ? t.candidates.findIndex((c) => c.candidate === cand) : -1;
    if (i === -1) { errors.push(`${where}: ${label}: ${cand} is not on ${team}'s roster`); return; }
    t.candidates.splice(i, 1);
  };
  const give = (team, cand, via) => {
    const t = teams.get(team);
    if (!t) { errors.push(`${where}: unknown team ${team}`); return; }
    t.candidates.push({ candidate: cand, since_week: next, via });
  };

  for (const tr of record.trades ?? []) {
    if (tr.status !== "done") continue;
    const label = `trade ${tr.id}`;
    const { from_gives: fg, to_gives: tg } = tr.terms;
    for (const c of fg.candidates) take(tr.from, c, label);
    for (const c of tg.candidates) take(tr.to, c, label);
    for (const c of fg.candidates) give(tr.to, c, "trade");
    for (const c of tg.candidates) give(tr.from, c, "trade");
    const from = teams.get(tr.from);
    const to = teams.get(tr.to);
    if (from && to) {
      from.faab += tg.faab - fg.faab;
      to.faab += fg.faab - tg.faab;
    }
  }
  for (const w of record.waivers ?? []) {
    if (w.status !== "won") continue;
    if (w.drop !== null && w.drop !== undefined) take(w.team, w.drop, `waiver ${w.id}`);
    give(w.team, w.add, "waiver");
    const t = teams.get(w.team);
    if (t) t.faab -= w.bid;
  }

  const out = rostersDocument(next, [...teams.values()]);
  errors.push(...checkRosterInvariants(out, { rules }));
  for (const t of out.teams) {
    const sealed = record.faab_after?.[t.team];
    if (sealed !== undefined && sealed !== t.faab)
      errors.push(`${where}: faab_after for ${t.team} is $${sealed}, but replaying the record gives $${t.faab}`);
  }
  return { doc: out, errors };
}

/**
 * The week-1 rosters from the auction draft: each team's purchases in sale
 * order, since_week 1, via draft, with its unspent draft dollars as FAAB.
 * @param {object} args { teams: registered ids, sales: [{n, team, candidate, price}],
 *   cash: {team: unspent draft dollars} (lib/auction_draft.js replayDraft) }
 */
export function draftRosters({ teams, sales, cash }) {
  const state = teams.map((team) => ({
    team,
    faab: cash[team],
    candidates: [...sales]
      .sort((a, b) => a.n - b.n)
      .filter((s) => s.team === team)
      .map((s) => ({ candidate: s.candidate, since_week: 1, via: "draft" })),
  }));
  return rostersDocument(1, state);
}

/**
 * The rosters in force for every week so far: week 1 from the draft, then
 * week k+1 from week k and the sealed transactions of lock k (which must run
 * 1, 2, 3, ... without a gap).
 *
 * @param {object} args { teams, draft: {sales, cash} (replayDraft's), transactions: sealed records, rules }
 * @returns {{weeks: object[], errors: string[]}}  weeks[i] is the doc for week i+1
 */
export function replayRosters({ teams, draft, transactions = [], rules }) {
  const errors = [];
  const first = draftRosters({ teams, sales: draft.sales ?? [], cash: draft.cash ?? {} });
  errors.push(...checkRosterInvariants(first, { rules, teams }));
  const weeks = [first];
  const ordered = [...transactions].sort((a, b) => a.meta.k - b.meta.k);
  ordered.forEach((rec, i) => {
    if (rec.meta.k !== i + 1) {
      errors.push(`transaction records must run from lock 1 without a gap; found lock ${rec.meta.k} where lock ${i + 1} belongs`);
      return;
    }
    if (errors.length) return;
    const { doc, errors: e } = applyTransactions(weeks[weeks.length - 1], rec, { rules });
    errors.push(...e);
    weeks.push(doc);
  });
  return { weeks, errors };
}

/**
 * Compare a roster file on disk with the derived one. Any difference is an
 * error: the files are derived and must never be edited by hand.
 * @returns {string[]} errors
 */
export function checkRosterFile(onDisk, derived) {
  const errors = [];
  const where = `league/rosters/${weekTag(derived.week)}.yml`;
  if (!onDisk || !Array.isArray(onDisk.teams)) return [`${where}: missing or not a roster document`];
  if (onDisk.week !== derived.week) errors.push(`${where}: says week ${onDisk.week}, expected ${derived.week}`);
  const disk = new Map(onDisk.teams.map((t) => [t.team, t]));
  for (const t of derived.teams) {
    const d = disk.get(t.team);
    if (!d) { errors.push(`${where}: team ${t.team} is missing`); continue; }
    if (d.faab !== t.faab) errors.push(`${where}: ${t.team} FAAB is $${d.faab}, derived $${t.faab}`);
    const fmt = (c) => `${c.candidate}/${c.since_week}/${c.via}`;
    const a = (d.candidates ?? []).map(fmt).join(", ");
    const b = t.candidates.map(fmt).join(", ");
    if (a !== b) errors.push(`${where}: ${t.team} roster is [${a}], derived [${b}]`);
  }
  for (const team of disk.keys()) {
    if (!derived.teams.some((t) => t.team === team)) errors.push(`${where}: team ${team} is not in the derived rosters`);
  }
  return errors;
}
