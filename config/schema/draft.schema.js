/* ============================================================================
   SCHEMA — league/draft.yml (docs/design.md section 5)
   ----------------------------------------------------------------------------
   The auction draft, recorded by the Chair on the auction board during the
   live call (the board exports it; lib/auction_draft.js renderDraftLog):

     version: 2
     format: auction
     pool_ref: league/prices/draft.yml   the sealed draft-pool lock
     order_seed: null                    null: the sha256 of the pool lock
     order: null                         or [m3, m1, m7, ...] set by the Chair
     held_on: 2027-01-05T20:00           civil ET, informational
     nominations:                        in order; skipped teams are not listed
       - {n: 1, nominator: m3, candidate: D-ZZALPHA, opening: 12, team: m5, price: 31}
       - {n: 2, nominator: m7, pass: true}
       - {n: 3, nominator: m1, candidate: R-ZZBRAVO, opening: 1, team: m1, price: 1, auto: true}

   A sale records the candidate, the buying team and the price (and,
   optionally, the opening bid); a pass records only `pass: true`. Shape only.
   The rules (the snake nomination order with its skips, minimum and maximum
   bids, the end of the draft, the party minimum) are lib/auction_draft.js
   replayDraft(), which needs the register, the pool lock and the config.
   Frozen at lock 0 by meta.draft_sha256: a later edit is a scoring error.
   ============================================================================ */
import { S } from "../../lib/schema.js";
import { TEAM_ID, CANDIDATE_ID } from "../../lib/rosters.js";
import { DRAFT_FORMAT } from "../../lib/auction_draft.js";

const dollars = S.number({ integer: true, min: 0 });

const nomination = S.object(
  {
    n: S.number({ integer: true, min: 1 }),
    nominator: S.string({ pattern: TEAM_ID }),
    candidate: S.string({ pattern: CANDIDATE_ID }),
    // The nominator's opening bid (optional): at least the minimum bid.
    opening: dollars,
    // The buying team and the price paid.
    team: S.string({ pattern: TEAM_ID }),
    price: dollars,
    pass: S.boolean(),
    // The Chair nominated for an absent manager (lib/auction_draft.js autoNomination).
    auto: S.boolean(),
    note: S.string({ minLength: 1 }),
  },
  { optional: ["candidate", "opening", "team", "price", "pass", "auto", "note"] },
);

export const schema = S.object(
  {
    version: S.number({ integer: true, min: 2 }),
    format: S.enum([DRAFT_FORMAT]),
    pool_ref: S.string({ pattern: /^league\/prices\/draft\.yml$/ }),
    order_seed: S.nullable(S.string({ minLength: 1 })),
    order: S.nullable(S.array(S.string({ pattern: TEAM_ID }), { min: 1, unique: true })),
    held_on: S.nullable(S.date()),
    nominations: S.nullable(S.array(nomination)),
  },
);

/** Shape rules the schema cannot express: a sale has candidate, team and price; a pass none of them. */
export function crossChecks(doc) {
  const errors = [];
  for (const e of doc.nominations ?? []) {
    const where = `nominations n=${e.n}`;
    const sale = ["candidate", "team", "price"].filter((k) => e[k] !== undefined);
    if (e.pass === true) {
      if (sale.length || e.opening !== undefined) errors.push(`${where}: a pass records no candidate, opening, team or price`);
    } else if (sale.length !== 3) // literal-ok: a sale names candidate, team and price
      errors.push(`${where}: a sale records candidate, team and price (or the entry is pass: true)`);
  }
  return { errors, warnings: [] };
}
