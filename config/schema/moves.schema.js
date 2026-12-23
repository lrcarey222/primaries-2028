/* ============================================================================
   SCHEMA — the weekly run's inputs (docs/design.md sections 8, 9, 14, 15)
   ----------------------------------------------------------------------------
     league/claims/week-NN/<team>.yml        a team's waiver claims as last submitted
     league/trades/week-NN/<trade-id>.yml    an accepted trade
     league/vetoes.yml                       the Chair's vetoes (collusion only)

   Written by scripts/33_pull_moves.mjs (from Firebase) or by the Chair
   (scripts/32_file_move.mjs). Not sealed themselves: the transaction record
   seals what was run (meta.inputs_sha256). Shape here; the rules are
   lib/waivers.js validateClaims, lib/trades.js validateOffer / checkVetoes.
   ============================================================================ */
import { S } from "../../lib/schema.js";
import { TEAM_ID, CANDIDATE_ID } from "../../lib/rosters.js";
import { TRADE_ID } from "../../lib/trades.js";

export const SOURCES = Object.freeze(["firebase", "chair"]);

const week = S.number({ integer: true, min: 1 });
const dollars = S.number({ integer: true, min: 0 });
const candidate = S.string({ pattern: CANDIDATE_ID });
// Firebase server time in epoch ms; null for a hand-filed record.
const serverAt = S.nullable(S.number({ integer: true, min: 0 }));

// drop: null (or omitted) when the roster has room (lib/waivers.js).
const claim = S.object({
  add: candidate,
  drop: S.nullable(candidate),
  bid: dollars,
  priority: S.number({ integer: true, min: 1 }),
}, { optional: ["drop"] });

/** league/claims/week-NN/<team>.yml */
export const claimsFileSchema = S.object(
  {
    week,
    team: S.string({ pattern: TEAM_ID }),
    claims: S.array(claim),
    submitted_at: S.date({ withTime: true }),
    server_at: serverAt,
    source: S.enum([...SOURCES]),
    note: S.string({ minLength: 1 }),
  },
  { optional: ["note"] },
);

// A side may give FAAB only (the Chair's decision of 2026-12-08): what the
// trade as a whole must move is lib/trades.js sideProblem, checked on intake.
const side = S.object({
  candidates: S.array(candidate, { unique: true }),
  faab: dollars,
});

/** league/trades/week-NN/<trade-id>.yml (accepted trades only) */
export const tradeFileSchema = S.object(
  {
    id: S.string({ pattern: TRADE_ID }),
    week,
    from: S.string({ pattern: TEAM_ID }),
    to: S.string({ pattern: TEAM_ID }),
    from_gives: side,
    to_gives: side,
    proposed_at: S.date({ withTime: true }),
    accepted_at: S.date({ withTime: true }),
    server_at: serverAt,
    source: S.enum([...SOURCES]),
    note: S.string({ minLength: 1 }),
  },
  { optional: ["note"] },
);

/** league/vetoes.yml */
export const vetoesSchema = S.object({
  version: S.number({ integer: true, min: 1 }),
  vetoes: S.nullable(S.array(S.object({
    trade: S.string({ pattern: TRADE_ID }),
    week,
    reason: S.string({ minLength: 1 }),
    recorded_by: S.string({ minLength: 1 }),
    recorded_at: S.date({ withTime: true }),
  }))),
});

/** The terms part of a trade file (what lib/trades.js parseTerms takes). */
export function termsOf(file) {
  const { id, week: k, from, to, from_gives, to_gives } = file;
  return { id, week: k, from, to, from_gives, to_gives };
}
