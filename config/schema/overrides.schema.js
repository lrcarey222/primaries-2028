/* ============================================================================
   SCHEMA — league/overrides.yml
   ----------------------------------------------------------------------------
   GUARDRAIL 4: manual overrides must survive recomputation. A re-score of ballot 4
   must not silently reverse a ballot-4 ruling.

   WHY OVERRIDES ARE RECORDS, NOT EDITS
   ------------------------------------
   The tempting implementation is to let the Chair edit the ledger directly. That
   works exactly once. The next time the ballot is recomputed — a late price, a
   bug fix, a backfill — the scorer regenerates the ledger from the inputs and the
   ruling vanishes, silently, because nothing in the pipeline knows it existed.

   So a ruling is an input, not an output: a first-class record with its own id,
   in git next to the configs, that the scorer reads on every run and applies
   after computing the automated value (lib/overrides.js). Recomputation replays it.

   TARGETS
   -------
   A ruling attaches to a ledger row (docs/design.md section 6), or to a lock
   price flagged needs_review (section 3):
     ballot     the ballot NN the row belongs to (was `week` in the midterms league)
     manager    the delegate; omitted for a price ruling, which is league-wide
     candidate  candidate id (e.g. D-ZZALPHA), or "_" for a delegate-level row
     kind       mark | premium | cash_carry | stipend | settlement | price
     ledger_row the exact row id, e.g. b04:m3:D-ZZALPHA:mark — preferred when known
   ============================================================================ */
import { S } from "../../lib/schema.js";

export const OVERRIDE_KINDS = Object.freeze([
  // Replace a computed value outright. `value` is authoritative and needs a `source`.
  "set_value",
  // Add to the computed value, leaving the automated part visible underneath.
  "adjust",
  // Refuse to count a row at all. Distinct from setting it to zero.
  "void",
  // Record something the automated pipeline cannot reach.
  "manual_award",
]);

/* The ledger row kinds of design section 6, plus `price` for a lock-price ruling. */
export const TARGET_KINDS = Object.freeze(["mark", "premium", "cash_carry", "stipend", "settlement", "price"]);

const civil = S.date({ withTime: true });
const MANAGER_ID = /^[a-z0-9_-]+$/;
const CANDIDATE_OR_NONE = /^(_|[DR]-[A-Z0-9-]+)$/;

export const overrideRecord = S.object(
  {
    id: S.string({ pattern: /^ovr-[a-z0-9-]+$/ }),
    kind: S.enum([...OVERRIDE_KINDS]),
    target: S.object(
      {
        ballot: S.number({ integer: true, min: 1 }),
        manager: S.string({ pattern: MANAGER_ID }),
        candidate: S.string({ pattern: CANDIDATE_OR_NONE }),
        kind: S.enum([...TARGET_KINDS]),
        ledger_row: S.string({ minLength: 1 }),
      },
      { optional: ["manager", "ledger_row"] },
    ),
    value: S.nullable(S.number()),
    // Where the replacement number came from. Required for set_value (design
    // section 6: "set_value, with a cited source").
    source: S.string({ minLength: 3 }),
    // Non-negotiable. An unexplained override is indistinguishable from a mistake,
    // and the Floor Report cites this text when it reports the adjustment.
    reason: S.string({ minLength: 10 }),
    ruled_by: S.string({ minLength: 1 }),
    ruled_at: civil,
    appeal_issue: S.nullable(S.number({ integer: true, min: 1 })),
    superseded_by: S.nullable(S.string({ pattern: /^ovr-[a-z0-9-]+$/ })),
  },
  { optional: ["source", "appeal_issue", "superseded_by"] },
);

export const schema = S.object({
  meta: S.object({
    version: S.string({ pattern: /^\d+\.\d+\.\d+$/ }),
  }),
  overrides: S.array(overrideRecord),
});

export function crossChecks(cfg) {
  const errors = [];
  const warnings = [];

  const ids = cfg.overrides.map((o) => o.id);
  const dup = ids.filter((x, i) => ids.indexOf(x) !== i);
  if (dup.length) errors.push(`duplicate override ids: ${[...new Set(dup)].join(", ")}`);

  for (const o of cfg.overrides) {
    if (o.kind === "void" && o.value !== null)
      errors.push(`override ${o.id} voids a row but also sets a value (${o.value}) — void takes no value`);
    if ((o.kind === "set_value" || o.kind === "adjust" || o.kind === "manual_award") && o.value === null)
      errors.push(`override ${o.id} is a ${o.kind} but has no value`);
    if (o.kind === "set_value" && !o.source)
      errors.push(`override ${o.id} is a set_value with no source — a replacement number must cite where it came from`);
    if (o.superseded_by && !ids.includes(o.superseded_by))
      errors.push(`override ${o.id} is superseded by ${o.superseded_by}, which does not exist`);

    const t = o.target;
    if (t.kind === "price") {
      if (t.manager !== undefined)
        errors.push(`override ${o.id} rules on a lock price, which is league-wide — remove target.manager`);
      if (t.candidate === "_")
        errors.push(`override ${o.id} rules on a lock price but names no candidate`);
      if (o.kind === "set_value" && o.value !== null && (o.value < 0 || o.value > 1))
        errors.push(`override ${o.id} sets a price of ${o.value}; prices are probabilities in [0, 1]`);
    } else if (t.manager === undefined) {
      errors.push(`override ${o.id} targets a ${t.kind} row but names no manager`);
    }
    if (t.kind === "stipend" && t.candidate !== "_")
      warnings.push(`override ${o.id} targets a stipend row with candidate ${t.candidate}; stipend rows use "_"`);
  }

  return { errors, warnings };
}
