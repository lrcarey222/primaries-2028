/* ============================================================================
   TRADES — terms, submission checks, vetoes and processing at the lock.
   ----------------------------------------------------------------------------
   docs/design.md section 9. Pure and browser-safe (My Team builds and compares
   offers with this file; scripts/30_process_week.mjs runs them).

   Terms (candidates and whole FAAB dollars, either way):

     id: m2-7f3a9c01              <proposer>-<8 hex>, chosen by My Team
     week: 12                     the lock that processes it
     from: m2                     proposer
     to: m5
     from_gives: {candidates: [D-ZZALPHA], faab: 0}
     to_gives:   {candidates: [D-ZZGOLF], faab: 5}

   WHAT A TRADE MUST MOVE (the Chair's decision of 2026-12-08; sideProblem):
   at least one candidate in total, and each side gives something — a side
   that gives no candidate gives at least $1 of FAAB. So a candidate may go one
   way for FAAB dollars only (from_gives: {candidates: [], faab: 12}); a side
   giving nothing at all, and dollars for dollars, are not trades.

   LIFE. Proposed in the claim window of lock k; withdrawn or declined before
   acceptance; accepted by the `to` team before the claim deadline (binding and
   public); vetoed by the Chair for collusion only, before lock k
   (league/vetoes.yml); processed at lock k BEFORE waivers.

   ROSTERS. There are no slots. The counts each way may differ (two for one,
   one for three, one for dollars) as long as, after the trade, both rosters hold at most
   roster.max candidates and at least roster.min_per_party of each party
   (config/league.yml; lib/rosters.js rosterProblem).

   PROCESSING (processTrades): accepted, unvetoed week-k trades in order of
   acceptance time (server time, then trade id). Each succeeds if, at that
   moment, lock k is on or before the trade deadline, every listed candidate is
   still on the team giving it, each side's FAAB covers what it gives, and both
   rosters stay legal. Otherwise it fails with the first of after_deadline,
   asset_gone, insufficient_faab, roster_full (a side would hold more than
   roster.max), party_minimum (a side would hold fewer than
   roster.min_per_party of a party).
   ============================================================================ */
import { yamlScalar, NL } from "./yaml.js";
import { TEAM_ID, CANDIDATE_ID, rosterProblem } from "./rosters.js";
import { weekTag, parseCivil, compareCivil, civilToEpochMs } from "./calendar.js";

/** A trade id: <proposer team id>-<8 lowercase hex>. */
export const TRADE_ID = /^[A-Za-z][A-Za-z0-9_-]{0,31}-[0-9a-f]{8}$/;

/** Failure reasons, in the order they are tested. */
export const TRADE_FAIL_REASONS = Object.freeze(["after_deadline", "asset_gone", "insufficient_faab", "roster_full", "party_minimum"]);

const TERM_KEYS = ["id", "week", "from", "to", "from_gives", "to_gives"];
const SIDE_KEYS = ["candidates", "faab"];
const byId = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * What the trade must move (design section 9): null when the terms are a
 * trade, else why not. At least one candidate moves in total; a side that
 * gives no candidate gives at least a dollar (no gift for nothing); so
 * dollars for dollars is not a trade. Takes the two sides {candidates, faab}.
 * @returns {null|"no_candidate"|"empty_side"}
 */
export function sideProblem(fromGives, toGives) {
  const count = (s) => (Array.isArray(s?.candidates) ? s.candidates.length : 0);
  if (count(fromGives) + count(toGives) === 0) return "no_candidate";
  for (const s of [fromGives, toGives]) if (count(s) === 0 && !((s?.faab ?? 0) > 0)) return "empty_side";
  return null;
}

/** sideProblem() in words. */
export const SIDE_PROBLEM_TEXT = Object.freeze({
  no_candidate: "a trade moves at least one candidate (dollars for dollars is not a trade)",
  empty_side: "each side gives something: a side that gives no candidate gives at least $1 of FAAB",
});

/** The transaction-record id of a trade: w12:trade:m2-7f3a9c01. */
export function tradeRowId(k, id) {
  return `w${weekTag(k).slice("week-".length)}:trade:${id}`;
}

/* --------------------------------------------------------------------------
   Shape and canonical form
   -------------------------------------------------------------------------- */

function parseSide(raw, where, errors) {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    errors.push(`${where} must be a mapping {candidates, faab}`);
    return { candidates: [], faab: 0 };
  }
  for (const k of Object.keys(raw)) if (!SIDE_KEYS.includes(k)) errors.push(`${where}: unknown key "${k}"`);
  const list = raw.candidates ?? [];
  if (!Array.isArray(list)) errors.push(`${where}.candidates must be a list`);
  const candidates = Array.isArray(list) ? list : [];
  for (const c of candidates) if (typeof c !== "string" || !CANDIDATE_ID.test(c)) errors.push(`${where}: ${JSON.stringify(c)} is not a candidate id`);
  const faab = raw.faab ?? 0;
  if (!Number.isInteger(faab) || faab < 0) errors.push(`${where}.faab must be a whole number of dollars >= 0, got ${JSON.stringify(faab)}`);
  return { candidates: [...candidates].sort(byId), faab };
}

/**
 * Check raw terms' SHAPE and return them in normal form (candidate lists
 * sorted, faab defaulting to 0). Does not look at rosters.
 * @returns {{ok: boolean, terms?: object, errors: string[]}}
 */
export function parseTerms(raw) {
  const errors = [];
  if (raw === null || typeof raw !== "object" || Array.isArray(raw))
    return { ok: false, errors: ["trade terms must be a mapping with id, week, from, to, from_gives and to_gives"] };
  for (const k of Object.keys(raw)) if (!TERM_KEYS.includes(k)) errors.push(`unknown key "${k}" (trade terms have only ${TERM_KEYS.join(", ")})`);
  if (!Number.isInteger(raw.week) || raw.week < 1) errors.push(`week must be a lock number >= 1, got ${JSON.stringify(raw.week)}`);
  for (const side of ["from", "to"]) {
    if (typeof raw[side] !== "string" || !TEAM_ID.test(raw[side])) errors.push(`${side} must be a team id, got ${JSON.stringify(raw[side])}`);
  }
  if (typeof raw.id !== "string" || !TRADE_ID.test(raw.id)) errors.push(`id must be <proposer>-<8 hex>, got ${JSON.stringify(raw.id)}`);
  else if (typeof raw.from === "string" && !raw.id.startsWith(`${raw.from}-`)) errors.push(`id ${raw.id} must start with the proposer's team id (${raw.from}-)`);
  const fromGives = parseSide(raw.from_gives, "from_gives", errors);
  const toGives = parseSide(raw.to_gives, "to_gives", errors);
  if (errors.length) return { ok: false, errors };
  return { ok: true, terms: { id: raw.id, week: raw.week, from: raw.from, to: raw.to, from_gives: fromGives, to_gives: toGives }, errors: [] };
}

const sideText = (s) => `{candidates: [${[...s.candidates].sort(byId).map(yamlScalar).join(", ")}], faab: ${yamlScalar(s.faab ?? 0)}}`;

/**
 * The canonical text of trade terms: keys in the order id, week, from, to,
 * from_gives, to_gives; candidate lists sorted; LF endings; no trailing newline.
 * The offer and the acceptance are compared byte for byte on this.
 */
export function canonicalTerms(terms) {
  return [
    `id: ${yamlScalar(terms.id)}`,
    `week: ${yamlScalar(terms.week)}`,
    `from: ${yamlScalar(terms.from)}`,
    `to: ${yamlScalar(terms.to)}`,
    `from_gives: ${sideText(terms.from_gives)}`,
    `to_gives: ${sideText(terms.to_gives)}`,
  ].join(NL);
}

/* --------------------------------------------------------------------------
   Windows and submission checks
   -------------------------------------------------------------------------- */

/**
 * When offers and acceptances for lock k may be made: from lock k-1's moment
 * to lock k's claim deadline, and only if lock k processes trades.
 * @param {object} lock  a buildWeeks() entry
 * @returns {{open: boolean, opens_at: string|null, closes_at: string|null, reason: string|null}}
 */
export function tradeWindow(lock) {
  if (!lock || lock.k < 1) return { open: false, opens_at: null, closes_at: null, reason: "lock 0 runs no transactions" };
  if (!lock.trades_open) return { open: false, opens_at: lock.opens_at, closes_at: lock.claim_deadline, reason: "after the trade deadline" };
  return { open: true, opens_at: lock.opens_at, closes_at: lock.claim_deadline, reason: null };
}

/** Is civil time `at` inside lock k's trade window? */
export function inTradeWindow(lock, at) {
  const w = tradeWindow(lock);
  if (!w.open) return false;
  const t = parseCivil(at);
  return compareCivil(t, parseCivil(w.opens_at)) >= 0 && compareCivil(t, parseCivil(w.closes_at)) < 0;
}

/**
 * Submission-time checks on an offer (My Team before proposing or accepting,
 * the pull script on the way into git). Whether it still works at the lock is
 * decided by processTrades.
 *
 * @param {object} terms   parseTerms().terms
 * @param {object} ctx { rosters: {team: [candidate ids]}, faab: {team: $}, trades: config trades block,
 *                       rules: {max, min_per_party, parties} (optional: the roster checks),
 *                       lock: buildWeeks() entry (optional) }
 * @returns {{errors: string[], warnings: string[]}}
 */
export function validateOffer(terms, { rosters, faab = {}, trades, rules = null, lock } = {}) {
  const errors = [];
  const warnings = [];
  const { from, to, from_gives: fg, to_gives: tg } = terms;
  if (from === to) errors.push("a team cannot trade with itself");
  for (const t of [from, to]) if (rosters && !(t in rosters)) errors.push(`team ${t} is not in the league`);
  const shape = sideProblem(fg, tg);
  if (shape) errors.push(SIDE_PROBLEM_TEXT[shape]);
  for (const [side, s] of [["from_gives", fg], ["to_gives", tg]]) {
    if (s.candidates.length > trades.max_per_side) errors.push(`${side} lists ${s.candidates.length} candidates; at most ${trades.max_per_side} per side`);
    if (new Set(s.candidates).size !== s.candidates.length) errors.push(`${side} lists a candidate twice`);
  }
  if (lock) {
    if (lock.k !== terms.week) errors.push(`the offer is for lock ${terms.week}, but the window open is lock ${lock.k}`);
    const w = tradeWindow(lock);
    if (!w.open) errors.push(`lock ${lock.k} processes no trades (${w.reason})`);
  }
  if (rosters && from in rosters && to in rosters && from !== to) {
    const ids = (t) => rosters[t].map((e) => (typeof e === "string" ? e : e.candidate));
    for (const c of fg.candidates) if (!ids(from).includes(c)) errors.push(`${c} is not on ${from}'s roster`);
    for (const c of tg.candidates) if (!ids(to).includes(c)) errors.push(`${c} is not on ${to}'s roster`);
    if (fg.faab > (faab[from] ?? 0)) warnings.push(`${from} offers $${fg.faab} but has $${faab[from] ?? 0}; the trade will fail unless that changes`);
    if (tg.faab > (faab[to] ?? 0)) warnings.push(`${to} is asked for $${tg.faab} but has $${faab[to] ?? 0}; the trade will fail unless that changes`);
    if (!errors.length && rules) {
      const after = tradeRosters({ terms, rosters: { [from]: ids(from), [to]: ids(to) } });
      for (const t of [from, to]) {
        const p = rosterProblem(after[t], rules);
        if (p?.reason === "roster_full") errors.push(`${t} would hold ${after[t].length} candidates; a roster holds at most ${rules.max}`);
        else if (p?.reason === "party_minimum") errors.push(`${t} would be left without a ${p.party}: every roster holds at least ${rules.min_per_party} of each party`);
      }
    }
  }
  return { errors, warnings };
}

/** The rosters after a trade: departures removed, arrivals appended (in the terms' order). */
export function tradeRosters({ terms, rosters }) {
  const { from, to, from_gives: fg, to_gives: tg } = terms;
  return {
    ...rosters,
    [from]: [...rosters[from].filter((c) => !fg.candidates.includes(c)), ...tg.candidates],
    [to]: [...rosters[to].filter((c) => !tg.candidates.includes(c)), ...fg.candidates],
  };
}

/**
 * Would the trade leave both rosters legal? null when it would, else the first
 * reason over both sides: "roster_full" (more than roster.max), then
 * "party_minimum" (fewer than roster.min_per_party of a party).
 */
export function tradeRosterProblem({ terms, rosters, rules }) {
  const after = tradeRosters({ terms, rosters });
  const problems = [terms.from, terms.to].map((t) => rosterProblem(after[t], rules)?.reason ?? null);
  return TRADE_FAIL_REASONS.find((r) => problems.includes(r)) ?? null;
}

/* --------------------------------------------------------------------------
   Vetoes (league/vetoes.yml)
   -------------------------------------------------------------------------- */

/**
 * Check the Chair's vetoes: each names a trade and its lock, and is recorded at
 * or before that lock's moment; the Chair may not veto a trade their own team
 * is in. Errors stop the run; a veto naming no accepted trade is a warning.
 *
 * @param {object[]} vetoes  [{trade, week, reason, recorded_by, recorded_at}]
 * @param {object} ctx { weeks (buildWeeks), trades: accepted terms [{id, week, from, to}], chairTeam }
 */
export function checkVetoes(vetoes, { weeks = [], trades = [], chairTeam = null } = {}) {
  const errors = [];
  const warnings = [];
  const seen = new Set();
  for (const v of vetoes ?? []) {
    const where = `veto of ${v.trade} (lock ${v.week})`;
    if (seen.has(v.trade)) errors.push(`${where}: the trade is vetoed twice`);
    seen.add(v.trade);
    const lock = weeks.find((w) => w.k === v.week);
    if (!lock) errors.push(`${where}: lock ${v.week} is not in the calendar`);
    else if (compareCivil(parseCivil(v.recorded_at), parseCivil(lock.locks_at)) > 0)
      errors.push(`${where}: recorded ${v.recorded_at}, after the lock (${lock.price_lock}) — a veto must come before the trade is processed`);
    const t = trades.find((x) => x.id === v.trade);
    if (!t) warnings.push(`${where}: no accepted trade with that id`);
    else {
      if (t.week !== v.week) errors.push(`${where}: the trade is for lock ${t.week}`);
      if (chairTeam && (t.from === chairTeam || t.to === chairTeam))
        errors.push(`${where}: the Chair's own team (${chairTeam}) is in this trade — the league decides it by appeal, not the Chair`);
    }
  }
  return { errors, warnings };
}

/* --------------------------------------------------------------------------
   Processing (design section 9)
   -------------------------------------------------------------------------- */

/**
 * Order accepted trades by acceptance time: Firebase server time (epoch ms)
 * where recorded, else the civil `accepted_at` converted in `timeZone`; then id.
 */
export function orderTrades(trades, { timeZone }) {
  const key = (t) => (Number.isFinite(t.server_at) ? t.server_at : civilToEpochMs(t.accepted_at, timeZone));
  return [...trades].sort((a, b) => key(a) - key(b) || byId(a.terms.id, b.terms.id));
}

/**
 * Process lock k's accepted trades, before its waivers.
 *
 * @param {object} args {
 *   k, tradesOpen: lock k is on or before the trade deadline (buildWeeks trades_open),
 *   trades: [{terms, accepted_at, server_at?}]  accepted trades for lock k,
 *   vetoes: [{trade, week, reason}],
 *   rosters: {team: [candidate ids]}, faab: {team: $},
 *   rules: {max, min_per_party, parties} (lib/rosters.js rosterRules), timeZone }
 * @returns {{results: object[], rosters: object, faab: object, audit: string[]}}
 *   results [{id, from, to, terms: {from_gives, to_gives}, accepted_at, status: done|failed|vetoed, reason}]
 */
export function processTrades({ k, tradesOpen, trades, vetoes = [], rosters, faab, rules, timeZone }) {
  if (!rules) throw new TypeError("processTrades needs the roster rules {max, min_per_party, parties}");
  const live = Object.fromEntries(Object.entries(rosters).map(([t, list]) => [t, list.map((e) => {
    if (typeof e !== "string") throw new TypeError(`team ${t}: roster entries are candidate ids, got ${JSON.stringify(e)}`);
    return e;
  })]));
  const balance = { ...faab };
  const vetoed = new Map(vetoes.filter((v) => v.week === k).map((v) => [v.trade, v]));
  const results = [];
  const audit = [];

  for (const tr of orderTrades(trades.filter((t) => t.terms.week === k), { timeZone })) {
    const { id, from, to, from_gives: fg, to_gives: tg } = tr.terms;
    // Terms reach this point through parseTerms + validateOffer; anything that
    // could corrupt a roster if swapped is refused outright, not processed.
    if (from === to) throw new TypeError(`trade ${id}: ${from} cannot trade with itself`);
    const shape = sideProblem(fg, tg);
    if (shape) throw new TypeError(`trade ${id}: ${SIDE_PROBLEM_TEXT[shape]}`);
    for (const [side, s] of [["from_gives", fg], ["to_gives", tg]]) {
      if (new Set(s.candidates).size !== s.candidates.length) throw new TypeError(`trade ${id}: ${side} lists a candidate twice`);
      if (!Number.isInteger(s.faab) || s.faab < 0) throw new TypeError(`trade ${id}: ${side}.faab must be a whole number of dollars >= 0`);
    }
    let status = "done";
    let reason = null;
    const veto = vetoed.get(id);
    if (veto) { status = "vetoed"; reason = veto.reason; }
    else if (!tradesOpen) reason = "after_deadline";
    else if (!live[from] || !live[to]
      || fg.candidates.some((c) => !live[from].includes(c))
      || tg.candidates.some((c) => !live[to].includes(c))) reason = "asset_gone";
    else if (fg.faab > balance[from] || tg.faab > balance[to]) reason = "insufficient_faab";
    else reason = tradeRosterProblem({ terms: tr.terms, rosters: live, rules });
    if (reason !== null && status === "done") status = "failed";

    if (status === "done") {
      const after = tradeRosters({ terms: tr.terms, rosters: live });
      live[from] = after[from];
      live[to] = after[to];
      balance[from] += tg.faab - fg.faab;
      balance[to] += fg.faab - tg.faab;
    }
    results.push({
      id, from, to,
      terms: { from_gives: { candidates: [...fg.candidates], faab: fg.faab }, to_gives: { candidates: [...tg.candidates], faab: tg.faab } },
      accepted_at: tr.accepted_at ?? null,
      status, reason,
    });
    audit.push(tradeAuditLine({ id, from, to, fg, tg, status, reason }));
  }
  return { results, rosters: live, faab: balance, audit };
}

function sideWords(s) {
  const parts = [...s.candidates];
  if (s.faab) parts.push(`$${s.faab}`);
  return parts.length ? parts.join(" + ") : "nothing";
}

function tradeAuditLine({ id, from, to, fg, tg, status, reason }) {
  const what = `${from} sends ${sideWords(fg)} to ${to} for ${sideWords(tg)}`;
  if (status === "done") return `trade ${id}: ${what}`;
  if (status === "vetoed") return `trade ${id} (${what}) vetoed by the Chair: ${reason}`;
  return `trade ${id} (${what}) failed: ${reason}`;
}
