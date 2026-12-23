/* ============================================================================
   SCHEMA — league/overrides.yml
   ----------------------------------------------------------------------------
   GUARDRAIL 4: manual overrides must survive recomputation. A re-score of week 4
   must not silently reverse a week-4 ruling.

   WHY OVERRIDES ARE RECORDS, NOT EDITS
   ------------------------------------
   The tempting implementation is to let the Chair edit the ledger directly. That
   works exactly once. The next time the week is recomputed — a late price, a
   bug fix, a backfill — the scorer regenerates the ledger from the inputs and the
   ruling vanishes, silently, because nothing in the pipeline knows it existed.

   So a ruling is an input, not an output: a first-class record with its own id,
   in git next to the configs, that the scorer reads on every run and applies
   after computing the automated value (lib/overrides.js). Recomputation replays it.

   TARGETS
   -------
   A ruling attaches to a ledger row (docs/design.md section 7), or to a lock
   price flagged needs_review (section 3):
     week       the week NN the row belongs to (for a price: the lock index k,
                0 for the opening prices)
     team       the team; omitted for a price ruling, which is league-wide
     candidate  candidate id (e.g. D-ZZALPHA), or "_" for a team-level row
     kind       move | h2h | price | manual_award
                (dividend and dividend_adjustment are refused: a contest result
                is corrected by a new revision in league/results.yml, design 11)
     ledger_row the exact row id, e.g. w04:m3:D-ZZALPHA:move — preferred when known
   ============================================================================ */
import { S } from "../../lib/schema.js";
import { roundPoints } from "../../lib/points.js";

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

/* The ledger row kinds a ruling may name (design section 7), plus `price` for a
   lock-price ruling. The dividend kinds are accepted by the shape only so the
   cross-check can refuse them with a helpful message. */
export const TARGET_KINDS = Object.freeze(["move", "h2h", "price", "manual_award", "dividend", "dividend_adjustment"]);
export const REFUSED_TARGET_KINDS = Object.freeze(["dividend", "dividend_adjustment"]);

const civil = S.date({ withTime: true });
const TEAM_ID = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/;
const CANDIDATE_OR_NONE = /^(_|[DR]-[A-Z0-9-]+)$/;

export const overrideRecord = S.object(
  {
    id: S.string({ pattern: /^ovr-[a-z0-9-]+$/ }),
    kind: S.enum([...OVERRIDE_KINDS]),
    target: S.object(
      {
        week: S.number({ integer: true, min: 0 }),
        team: S.string({ pattern: TEAM_ID }),
        candidate: S.string({ pattern: CANDIDATE_OR_NONE }),
        kind: S.enum([...TARGET_KINDS]),
        ledger_row: S.string({ minLength: 1 }),
      },
      { optional: ["team", "ledger_row"] },
    ),
    value: S.nullable(S.number()),
    // Where the replacement number came from. Required for set_value (design
    // section 7: "set_value, with a cited source").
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

/**
 * @param {object} cfg       the parsed league/overrides.yml
 * @param {object} [units]   { points: config.scoring.points ({scale, precision}),
 *                           tick: config.scoring.market.price_precision }. With
 *                           points given, a points value (any non-price
 *                           set_value, adjust or manual_award) must sit on the
 *                           points.precision grid, and one smaller than a single
 *                           price tick's worth of points (scale x tick) is
 *                           warned about: since the Chair's decision of
 *                           2026-12-08 points are 100x the old units, so a
 *                           carried-over 2.6 or 0.3 is almost certainly stale.
 */
export function crossChecks(cfg, { points = null, tick = null } = {}) {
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
    if (REFUSED_TARGET_KINDS.includes(t.kind)) {
      errors.push(`override ${o.id} targets a ${t.kind} row: rulings never change delegate dividends. Record the correction as a new revision of the contest in league/results.yml (a lost early-state bonus link is made good with a manual_award)`);
      continue;
    }
    if (o.kind === "manual_award" && t.kind !== "manual_award")
      errors.push(`override ${o.id} is a manual_award, so its target.kind must be manual_award (got ${t.kind})`);
    if (o.kind !== "manual_award" && t.kind === "manual_award")
      errors.push(`override ${o.id} targets kind manual_award but is a ${o.kind}; only a manual_award creates one`);
    if (t.kind === "price") {
      if (t.team !== undefined)
        errors.push(`override ${o.id} rules on a lock price, which is league-wide — remove target.team`);
      if (t.candidate === "_")
        errors.push(`override ${o.id} rules on a lock price but names no candidate`);
      if (o.kind === "set_value" && o.value !== null && (o.value < 0 || o.value > 1))
        errors.push(`override ${o.id} sets a price of ${o.value}; prices are probabilities in [0, 1]`);
    } else {
      if (t.team === undefined) errors.push(`override ${o.id} targets a ${t.kind} row but names no team`);
      if (t.week === 0) errors.push(`override ${o.id} targets week 0, which scores nothing (only a price ruling may name lock 0)`);
    }
    if (points && t.kind !== "price" && typeof o.value === "number") {
      if (roundPoints(o.value, points.precision) !== o.value)
        errors.push(`override ${o.id} has value ${o.value}, which is not a whole multiple of points.precision (${points.precision}); points are hundredths of a percentage point (points.scale ${points.scale}), so a value in the old units is 100x too small`);
      else if (typeof tick === "number" && o.value !== 0 && Math.abs(o.value) < points.scale * tick)
        warnings.push(`override ${o.id} has value ${o.value}, below one price tick's worth of points (${points.scale * tick}); check it is not in the old units (100x too small)`);
    }
    if (t.kind === "h2h" && t.candidate !== "_")
      warnings.push(`override ${o.id} targets an h2h row with candidate ${t.candidate}; h2h rows use "_"`);
  }

  return { errors, warnings };
}
