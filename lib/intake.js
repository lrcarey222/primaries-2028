/* ============================================================================
   INTAKE — the roster-independent checks on a claim list or trade terms.
   ----------------------------------------------------------------------------
   docs/design.md sections 8, 9 and 14. Shared by every path a move can take
   into a weekly run, so the published limits hold on all of them:

     - scripts/lib/moves.js planFile (scripts/32_file_move.mjs, the Chair's
       hand filing, and scripts/33_pull_moves.mjs, copied from Firebase):
       intakeProblems, every check below;
     - scripts/lib/league.js runInputs (scripts/30_process_week.mjs, which also
       reads a claim or trade file committed straight into league/):
       limitProblems, the count caps, so a hand-committed file cannot run more
       claims or candidates a side than config/scoring.yml allows.

   What depends on rosters or prices (ownership, the FAAB balance, the roster
   limits, each candidate's minimum bid) is decided at the lock, not here. Pure: data in, strings
   out.
   ============================================================================ */
import { sideProblem, SIDE_PROBLEM_TEXT } from "./trades.js";

/**
 * The count caps alone: at most waivers.max_claims claims a week; at most
 * trades.max_per_side candidates a side.
 * @param {"claims"|"trade"} kind
 * @param {object} body  parseClaims().doc or parseTerms().terms
 * @param {object} limits { waivers: config waivers block, trades: config trades block } (each optional)
 * @returns {string[]}
 */
export function limitProblems(kind, body, { waivers, trades } = {}) {
  const out = [];
  if (kind === "claims") {
    const claims = body.claims ?? [];
    if (waivers && claims.length > waivers.max_claims) out.push(`${claims.length} claims; at most ${waivers.max_claims} per week`);
    return out;
  }
  for (const [side, list] of [["from_gives", body.from_gives.candidates], ["to_gives", body.to_gives.candidates]]) {
    if (trades && list.length > trades.max_per_side) out.push(`trade ${body.id}: ${side} lists ${list.length} candidates; at most ${trades.max_per_side} per side`);
  }
  return out;
}

/**
 * Every check a filing must pass that does not depend on anyone's roster:
 * the count caps (limitProblems), plus distinct priorities, no repeated
 * add/drop pair, add != drop, bids at least draft.min_bid_floor (every
 * minimum bid is at least that); for a trade, at least one candidate moving,
 * a side with no candidate giving at least $1 of FAAB (lib/trades.js
 * sideProblem), none twice or on both sides (the counts each way may differ).
 * @param {"claims"|"trade"} kind
 * @param {object} body  parseClaims().doc or parseTerms().terms
 * @param {object} limits { waivers, trades, draft } from config/scoring.yml (each optional)
 * @returns {string[]}
 */
export function intakeProblems(kind, body, limits = {}) {
  const { draft } = limits;
  const out = [];
  if (kind === "claims") {
    const claims = body.claims ?? [];
    const priorities = new Set();
    const pairs = new Set();
    for (const c of claims) {
      const where = `claim ${c.priority} (add ${c.add}${c.drop ? `, drop ${c.drop}` : ""})`;
      if (priorities.has(c.priority)) out.push(`${where}: priority ${c.priority} is used twice`);
      priorities.add(c.priority);
      if (pairs.has(`${c.add}|${c.drop ?? ""}`)) out.push(`${where}: the same add and drop are claimed twice`);
      pairs.add(`${c.add}|${c.drop ?? ""}`);
      if (c.add === c.drop) out.push(`${where}: add and drop are the same candidate`);
      if (draft && c.bid < draft.min_bid_floor)
        out.push(`${where}: bid ${c.bid} is below the lowest minimum bid, ${draft.min_bid_floor}`);
    }
    return [...limitProblems(kind, body, limits), ...out];
  }
  const fg = body.from_gives.candidates;
  const tg = body.to_gives.candidates;
  const shape = sideProblem(body.from_gives, body.to_gives);
  if (shape) out.push(`trade ${body.id}: ${SIDE_PROBLEM_TEXT[shape]}`);
  out.push(...limitProblems(kind, body, limits));
  for (const [side, list] of [["from_gives", fg], ["to_gives", tg]]) {
    if (new Set(list).size !== list.length) out.push(`trade ${body.id}: ${side} lists a candidate twice`);
  }
  for (const c of fg) if (tg.includes(c)) out.push(`trade ${body.id}: ${c} is on both sides`);
  return out;
}
