/* ============================================================================
   SETTLEMENT — The Roll Call: one nominee implies every sibling lost.
   ----------------------------------------------------------------------------
   docs/design.md section 7. When the Chair records a party's nominee in
   league/results.yml, the nominee's lots pay lot_contracts x settlement_payout
   and every OTHER candidate in that party pays 0, without anyone typing each
   loss in. Ported from the midterms league's election-night settlement.

   A party with no recorded nominee resolves nobody: an unrecorded result is
   unknown, not a loss (GUARDRAIL 2). The rows themselves are built by
   lib/economy.js rollCallRows().

   Pure. No IO, no clock, no config imports.
   ============================================================================ */
import { isMissing } from "./na.js";

/**
 * Resolve each candidate's outcome from the recorded nominees.
 *
 * @param {object} args
 *   calls  [{ party: "D", winner: "D-ZZALPHA", source: "..." }] — league/results.yml nominees
 *   pool   [{ id: "D-ZZALPHA", party: "D" }, ...] — every candidate that may hold a stake
 * @returns {{ results: Record<string, {won: boolean, party: string, source: string|null}>, unmatched: string[] }}
 */
export function resolveNominees({ calls = [], pool = [] }) {
  const results = {};
  const unmatched = [];
  const byId = new Map(pool.map((c) => [c.id, c]));
  const seenParty = new Set();

  for (const call of calls) {
    if (!call?.winner) { unmatched.push(`a result for party ${call?.party ?? "?"} names no winner`); continue; }
    const winner = byId.get(call.winner);
    if (!winner) { unmatched.push(`${call.winner} is not a candidate in any pool`); continue; }
    if (call.party && call.party !== winner.party) {
      unmatched.push(`${call.winner} is recorded as the ${call.party} nominee but is in party ${winner.party}`);
      continue;
    }
    if (seenParty.has(winner.party)) {
      unmatched.push(`party ${winner.party} has more than one recorded nominee; the second (${call.winner}) is ignored`);
      continue;
    }
    seenParty.add(winner.party);

    const source = call.source ?? null;
    results[winner.id] = { won: true, party: winner.party, source };
    for (const c of pool) {
      if (c.id === winner.id || c.party !== winner.party) continue;
      results[c.id] = { won: false, party: c.party, source };
    }
  }

  return { results, unmatched };
}

/** Rows that need a ruling before the season can be scored. */
export function adjudicationQueue(rows) {
  return rows.filter((r) => r.needs_adjudication && !r.voided).map((r) => ({
    row: r.id, manager: r.manager, candidate: r.candidate, kind: r.kind, reason: r.inputs?.gap ?? null,
  }));
}

/** Per-manager totals of `field` (default "value"), NA rows excluded rather than counted as zero. */
export function settlementTotals(rows, { field = "value" } = {}) {
  const totals = {};
  for (const r of rows) {
    if (r.voided || isMissing(r[field])) continue;
    totals[r.manager] = round((totals[r.manager] ?? 0) + r[field]);
  }
  return totals;
}

const DP = 2; // literal-ok: decimal places kept on a Favors value
const round = (n) => Number(n.toFixed(DP));
