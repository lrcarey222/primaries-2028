/* ============================================================================
   OVERRIDES — the Chair's rulings, applied to computed rows.
   ----------------------------------------------------------------------------
   GUARDRAIL 4: manual overrides must survive recomputation. A re-score of week 4
   must not silently reverse a week-4 ruling.

   THE WHOLE DESIGN IN ONE SENTENCE: a ruling is an INPUT to scoring, never an
   edit to its output.

   Rulings live in league/overrides.yml (shape: config/schema/overrides.schema.js),
   are read on every run, and are applied AFTER the automated value is computed.
   Replaying them is not a special case; it is the only path.

   The automated value is never discarded. Every overridden row keeps its original
   under `automated`, so the site shows what the pipeline said and what the Chair
   did about it, side by side.

   ROW SHAPE this module expects (docs/design.md sections 7 and 14):
     { id, week, team?, candidate, kind, value, ... }
   `value` is a number or NA. A lock-price row has no team. Rulings are keyed
   by target.week; a ruling may target a move, h2h or price row, or add a
   manual_award. Dividend rows are never ruled on (design section 11): a
   correction is a new contest revision.
   ============================================================================ */
import { NA, isMissing } from "./na.js";

/**
 * Apply rulings to a set of rows.
 *
 * @param {object[]} rows       freshly computed rows
 * @param {object[]} overrides  records from league/overrides.yml
 * @param {object} [opts]       { week } to scope to a single week
 * @returns {{rows, applied, unmatched}}
 *
 * `unmatched` matters: a ruling that no longer finds its row is reported, never
 * dropped. A silently ignored ruling is exactly what this module exists to prevent.
 */
export function applyOverrides(rows, overrides = [], opts = {}) {
  const scoped = overrides.filter((o) => opts.week === undefined || o.target?.week === opts.week);
  const superseded = new Set(scoped.filter((o) => o.superseded_by).map((o) => o.id));
  const live = scoped.filter((o) => !superseded.has(o.id));

  const out = rows.map((r) => ({ ...r }));
  const indexOf = new Map(out.map((r, i) => [r.id, i]));
  const applied = [];
  const unmatched = [];

  for (const o of live) {
    const targetId = resolveTarget(o, out);
    if (targetId === null) {
      // A manual_award may legitimately have no computed row — it exists to
      // record something the pipeline cannot reach. Everything else is a miss.
      if (o.kind === "manual_award") {
        const row = manualRow(o);
        out.push(row);
        indexOf.set(row.id, out.length - 1);
        applied.push({ override: o.id, row: row.id, kind: o.kind, created: true });
        continue;
      }
      unmatched.push({ override: o.id, reason: `no row matches ${describeTarget(o.target)}` });
      continue;
    }

    const i = indexOf.get(targetId);
    const row = out[i];
    const automated = row.automated ?? { value: row.value };

    out[i] = {
      ...row,
      ...applyOne(o, row),
      automated,
      overridden_by: [...(row.overridden_by ?? []), o.id],
      override_reason: o.reason,
      override_source: o.source ?? row.override_source ?? null,
      ruled_by: o.ruled_by,
      ruled_at: o.ruled_at,
    };
    applied.push({ override: o.id, row: targetId, kind: o.kind });
  }

  return { rows: out, applied, unmatched };
}

function applyOne(o, row) {
  switch (o.kind) {
    case "set_value":
      return { value: o.value, voided: false, needs_adjudication: false };
    case "adjust":
      // An adjustment on top of an NA row has nothing to adjust. Treating NA as
      // zero here would quietly turn "unmeasurable" into a number.
      return isMissing(row.value)
        ? { value: NA, adjust_skipped: "cannot adjust a row with no automated value" }
        : { value: round(row.value + o.value), voided: false };
    case "void":
      // Distinct from setting zero: a voided row does not count at all.
      return { value: NA, voided: true, needs_adjudication: false };
    case "manual_award":
      return { value: o.value, voided: false, needs_adjudication: false };
    default:
      return {};
  }
}

function manualRow(o) {
  const t = o.target;
  return {
    id: `w${pad(t.week)}:${t.team ?? "_"}:${t.candidate}:${t.kind}:${o.id}`,
    week: t.week,
    team: t.team,
    candidate: t.candidate,
    kind: t.kind,
    value: o.value,
    manual: true,
    overridden_by: [o.id],
    override_reason: o.reason,
    override_source: o.source ?? null,
    ruled_by: o.ruled_by,
    ruled_at: o.ruled_at,
  };
}

/* An override names a row directly, or names enough of one to find it. Direct
   ids are preferred; the field-wise fallback keeps a ruling attached when a row
   id format changes, which would otherwise orphan every historical ruling. */
function resolveTarget(o, rows) {
  const t = o.target ?? {};
  if (t.ledger_row && rows.some((r) => r.id === t.ledger_row)) return t.ledger_row;
  const hit = rows.find((r) =>
    r.week === t.week &&
    (r.team ?? undefined) === (t.team ?? undefined) &&
    r.candidate === t.candidate &&
    r.kind === t.kind,
  );
  return hit ? hit.id : null;
}

function describeTarget(t) {
  return `week ${t?.week} / ${t?.team ?? "(league)"} / ${t?.candidate} / ${t?.kind}`;
}

const TAG_WIDTH = 2; // literal-ok: week NN is two digits in row ids
const pad = (n) => String(n).padStart(TAG_WIDTH, "0");
const DP = 6; // literal-ok: decimal places kept when adjusting points (float dust only)
const round = (n) => Number(n.toFixed(DP));
