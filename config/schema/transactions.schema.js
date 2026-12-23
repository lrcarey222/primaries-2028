/* ============================================================================
   SCHEMA — the weekly run's outputs (docs/design.md section 14)
   ----------------------------------------------------------------------------
     league/transactions/week-NN.yml   SEALED: trades and waivers as run
                                       at lock NN (lib/transactions.js processWeek)
     league/rosters/week-NN.yml        DERIVED: the rosters in force for week NN
                                       (lib/rosters.js replayRosters / checkRosterFile)

   Shape only; the rosters are re-derived from the draft and the sealed records
   on every run, and any difference from the file is an error.
   ============================================================================ */
import { S } from "../../lib/schema.js";
import { TEAM_ID, CANDIDATE_ID, VIA } from "../../lib/rosters.js";
import { TRADE_ID, TRADE_FAIL_REASONS } from "../../lib/trades.js";
import { FAIL_REASONS } from "../../lib/waivers.js";

const team = S.string({ pattern: TEAM_ID });
const candidate = S.string({ pattern: CANDIDATE_ID });
const dollars = S.number({ integer: true, min: 0 });
const sha = S.nullable(S.string({ pattern: /^[0-9a-f]{64}$/ }));
// A side may give FAAB only (lib/trades.js sideProblem: at least one candidate moves in all).
const side = S.object({ candidates: S.array(candidate), faab: dollars });

const tradeResult = S.object({
  id: S.string({ pattern: TRADE_ID }),
  from: team,
  to: team,
  terms: S.object({ from_gives: side, to_gives: side }),
  accepted_at: S.nullable(S.date({ withTime: true })),
  status: S.enum(["done", "failed", "vetoed"]),
  // A failure reason (TRADE_FAIL_REASONS), the veto's reason text, or null.
  reason: S.nullable(S.string({ minLength: 1 })),
});

const waiverResult = S.object({
  id: S.string({ pattern: /^w\d{2}:waiver:[A-Za-z][A-Za-z0-9_-]*:\d+$/ }),
  team,
  add: candidate,
  // null: an add with no drop (the roster had room).
  drop: S.nullable(candidate),
  bid: dollars,
  priority: S.number({ integer: true, min: 1 }),
  rank: S.number({ integer: true, min: 1 }),
  // The add's minimum bid at the lock; null when it had none (not eligible).
  min_bid: S.nullable(dollars),
  status: S.enum(["won", "failed"]),
  reason: S.nullable(S.enum([...FAIL_REASONS])),
});

/** league/transactions/week-NN.yml */
export const transactionsSchema = S.object({
  meta: S.object({
    k: S.number({ integer: true, min: 1 }),
    prices_sha256: sha,
    claim_deadline: S.date({ withTime: true }),
    // First to last; a nested list holds teams level with each other.
    standings: S.array(S.oneOf([team, S.array(team, { min: 2, unique: true })]), { min: 1 }),
    tiebreak_seed: S.string({ minLength: 1 }),
    inputs_sha256: sha,
  }),
  trades: S.array(tradeResult),
  waivers: S.array(waiverResult),
  faab_after: S.record(dollars, { keyPattern: TEAM_ID }),
  audit: S.array(S.string({ minLength: 1 })),
});

/** league/rosters/week-NN.yml */
export const rostersSchema = S.object({
  week: S.number({ integer: true, min: 1 }),
  teams: S.array(S.object({
    team,
    faab: dollars,
    candidates: S.array(S.object({
      candidate,
      party: S.string({ pattern: /^[A-Z]{1,3}$/ }),
      since_week: S.number({ integer: true, min: 1 }),
      via: S.enum([...VIA]),
    })),
  })),
});

/** Cross-field checks on a transaction record that its shape cannot express. */
export function checkTransactions(record) {
  const errors = [];
  for (const t of record.trades) {
    if (t.status === "done" && t.reason !== null) errors.push(`trade ${t.id}: done but carries reason "${t.reason}"`);
    if (t.status === "failed" && !TRADE_FAIL_REASONS.includes(t.reason)) errors.push(`trade ${t.id}: failed with unknown reason "${t.reason}"`);
  }
  for (const w of record.waivers) {
    if (w.status === "won" && w.reason !== null) errors.push(`${w.id}: won but carries reason "${w.reason}"`);
    if (w.status === "won" && (w.min_bid === null || w.bid < w.min_bid)) errors.push(`${w.id}: won with a bid below the add's minimum bid`);
    if (w.status === "failed" && w.reason === null) errors.push(`${w.id}: failed with no reason`);
  }
  const ranks = record.waivers.map((w) => w.rank);
  if (ranks.some((r, i) => r !== i + 1)) errors.push("waiver ranks must run 1, 2, 3, ... in processing order");
  return { errors, warnings: [] };
}
