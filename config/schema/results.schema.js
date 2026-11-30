/* ============================================================================
   SCHEMA — league/results.yml (The Roll Call)
   ----------------------------------------------------------------------------
   docs/design.md section 7. The Chair records each party's nominee when the
   nominee is formally nominated and accepts, citing a source. One record per
   party; the nominee's lots pay lot_contracts x settlement_payout and every
   other candidate in that party pays 0 (lib/settlement.js).

   GUARDRAIL 1: this is a Chair-confirmed league/ file, which is exactly where a
   real result belongs. GUARDRAIL 2: a party with no record is unresolved, never
   a loss for everyone.

   Read by scripts/31_roll_call.mjs.
   ============================================================================ */
import { S } from "../../lib/schema.js";

const CANDIDATE = /^[DR]-[A-Z0-9-]+$/;

export const nomineeRecord = S.object(
  {
    party: S.enum(["D", "R"]),
    winner: S.string({ pattern: CANDIDATE }),
    // Where the result comes from: the convention roll call, the acceptance, a
    // party release. Required, and at least a few characters of it.
    source: S.string({ minLength: 3 }),
    recorded_by: S.string({ minLength: 1 }),
    recorded_at: S.date({ withTime: true }),
    nominated_on: S.date(),
    note: S.string(),
  },
  { optional: ["nominated_on", "note"] },
);

export const schema = S.object({
  meta: S.object({ version: S.string({ pattern: /^\d+\.\d+\.\d+$/ }) }),
  nominees: S.array(nomineeRecord),
});

/**
 * @param {object} doc      parsed league/results.yml
 * @param {object} context  { parties: ["D","R"], status: league.status }
 */
export function crossChecks(doc, context = {}) {
  const errors = [];
  const warnings = [];
  const parties = context.parties ?? ["D", "R"];
  const seen = new Set();
  for (const n of doc.nominees) {
    if (!parties.includes(n.party)) errors.push(`nominee ${n.winner}: party ${n.party} is not one of the league's parties`);
    if (seen.has(n.party)) errors.push(`party ${n.party} has more than one recorded nominee — a party has one`);
    seen.add(n.party);
    if (!n.winner.startsWith(`${n.party}-`))
      errors.push(`nominee ${n.winner} is recorded for party ${n.party}, but the id belongs to another party`);
  }
  if (context.status === "settled" && !resultsComplete(doc, parties))
    errors.push(`league.status is "settled" but league/results.yml does not record a nominee for every party ` +
      `(${parties.filter((p) => !seen.has(p)).join(", ")} missing)`);
  return { errors, warnings };
}

/** True when every party has a recorded nominee. */
export function resultsComplete(doc, parties = ["D", "R"]) {
  const recorded = new Set((doc?.nominees ?? []).map((n) => n.party));
  return parties.every((p) => recorded.has(p));
}
