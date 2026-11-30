/* GUARDRAIL 4 — manual overrides survive recomputation.

   "A re-score of ballot 4 must not silently reverse a ballot-4 ruling."

   The rows here are built by the real scorer (lib/economy.js closingRows) so the
   property is tested against a recomputation, not a static fixture: compute,
   apply rulings, recompute from moved inputs, apply again — the ruling still
   stands. tests/unit/economy.test.mjs covers the same property end to end
   through scoreSeason(), where a ruling re-flows into every later wealth. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { applyOverrides } from "../../lib/overrides.js";
import { closingRows } from "../../lib/economy.js";
import { NA, isNA } from "../../lib/na.js";
import { readYaml, paths } from "../../scripts/lib/io.js";
import { validate } from "../../lib/schema.js";
import * as overridesSchema from "../../config/schema/overrides.schema.js";

const SCORING = {
  meta: { version: "0.1.0" },
  auction: { lot_contracts: 100 },
  economy: { stipend: 5, cash_carry_rate: 1 },
};

/* The ballot scorer at lock `ballot`: every held stake bought at reserve at the
   previous ballot, so each delegate gets mark + premium rows per stake plus
   cash_carry and stipend, ids in the design's bNN:<manager>:<candidate>:<kind>. */
function score({ ballot, holdings, pLock, pNext }) {
  const lots = Object.entries(holdings).flatMap(([manager, candidates]) => candidates.map((c) => ({
    lot_id: `l-${c}`, candidate: c, winner: manager, p_lock: pLock[c], reserve: 100 * pLock[c], price: 100 * pLock[c],
  })));
  const prices = new Map(Object.entries(pNext).map(([c, p]) => [c, { p }]));
  const managers = Object.keys(holdings);
  return closingRows({
    ballot, lotBallot: ballot - 1, managers, lots, prices, scoring: SCORING,
    opening: Object.fromEntries(managers.map((m) => [m, 60])),
  }).rows;
}

const HOLDINGS = { m1: ["D-ZZALPHA", "R-ZZBRAVO"], m2: ["D-ZZCHARLIE"] };
const P_LOCK = { "D-ZZALPHA": 0.2, "R-ZZBRAVO": 0.1, "D-ZZCHARLIE": 0.3 };
const P_NEXT = { "D-ZZALPHA": 0.25, "R-ZZBRAVO": NA, "D-ZZCHARLIE": 0.28 };

const ruling = (over = {}) => ({
  id: "ovr-b04-m1-bravo",
  kind: "set_value",
  target: { ballot: 4, manager: "m1", candidate: "R-ZZBRAVO", kind: "mark" },
  value: -1.2,
  source: "fixture re-fetch",
  reason: "Lock price was NA; recomputed from a re-fetched history.",
  ruled_by: "the-chair",
  ruled_at: "2027-07-24T10:00",
  ...over,
});

const rowOf = (rows, id) => rows.find((r) => r.id === id);

test("the committed league/overrides.yml is valid against the schema", () => {
  const doc = readYaml(paths.league("overrides.yml"));
  const r = validate(overridesSchema.schema, doc);
  assert.equal(r.ok, true, JSON.stringify(r.errors));
  assert.deepEqual(overridesSchema.crossChecks(doc).errors, []);
});

test("A RE-SCORE OF BALLOT 4 DOES NOT REVERSE A BALLOT-4 RULING", () => {
  const first = applyOverrides(score({ ballot: 4, holdings: HOLDINGS, pLock: P_LOCK, pNext: P_NEXT }), [ruling()]);
  const again = applyOverrides(score({ ballot: 4, holdings: HOLDINGS, pLock: P_LOCK, pNext: P_NEXT }), [ruling()]);
  assert.equal(rowOf(first.rows, "b04:m1:R-ZZBRAVO:mark").value, -1.2);
  assert.deepEqual(again.rows, first.rows, "recomputation is idempotent with the ruling applied");
});

test("THE RULING SURVIVES EVEN WHEN THE UNDERLYING DATA CHANGES", () => {
  const moved = { ...P_NEXT, "R-ZZBRAVO": 0.15 };
  const { rows } = applyOverrides(score({ ballot: 4, holdings: HOLDINGS, pLock: P_LOCK, pNext: moved }), [ruling()]);
  const r = rowOf(rows, "b04:m1:R-ZZBRAVO:mark");
  assert.equal(r.value, -1.2, "the ruling wins over the recomputed value");
  assert.equal(r.automated.value, 5, "and the recomputed value is preserved underneath");
});

test("the automated value is preserved, with who ruled, why and on what source", () => {
  const { rows } = applyOverrides(score({ ballot: 4, holdings: HOLDINGS, pLock: P_LOCK, pNext: P_NEXT }), [ruling()]);
  const r = rowOf(rows, "b04:m1:R-ZZBRAVO:mark");
  assert.equal(isNA(r.automated.value), true);
  assert.deepEqual(r.overridden_by, ["ovr-b04-m1-bravo"]);
  assert.equal(r.override_source, "fixture re-fetch");
  assert.equal(r.ruled_by, "the-chair");
});

test("adjust adds to the automated value; ADJUSTING AN NA ROW DOES NOT INVENT A NUMBER", () => {
  const rows = score({ ballot: 4, holdings: HOLDINGS, pLock: P_LOCK, pNext: P_NEXT });
  const adj = (candidate) => ruling({ id: `ovr-adj-${candidate.toLowerCase()}`, kind: "adjust", value: 1, target: { ballot: 4, manager: candidate === "D-ZZCHARLIE" ? "m2" : "m1", candidate, kind: "mark" } });
  const out = applyOverrides(rows, [adj("D-ZZCHARLIE"), adj("R-ZZBRAVO")]).rows;
  assert.equal(rowOf(out, "b04:m2:D-ZZCHARLIE:mark").value, -1);
  assert.equal(isNA(rowOf(out, "b04:m1:R-ZZBRAVO:mark").value), true);
  assert.match(rowOf(out, "b04:m1:R-ZZBRAVO:mark").adjust_skipped, /no automated value/);
});

test("VOID IS NOT THE SAME AS ZERO", () => {
  const { rows } = applyOverrides(score({ ballot: 4, holdings: HOLDINGS, pLock: P_LOCK, pNext: P_NEXT }),
    [ruling({ kind: "void", value: null, target: { ballot: 4, manager: "m1", candidate: "D-ZZALPHA", kind: "mark" } })]);
  const r = rowOf(rows, "b04:m1:D-ZZALPHA:mark");
  assert.equal(isNA(r.value), true);
  assert.equal(r.voided, true);
});

test("a manual award creates a row the pipeline could not produce", () => {
  const { rows, applied } = applyOverrides([], [ruling({ id: "ovr-manual", kind: "manual_award", value: 3, target: { ballot: 4, manager: "m2", candidate: "_", kind: "cash_carry" } })]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].value, 3);
  assert.equal(rows[0].manual, true);
  assert.equal(rows[0].id, "b04:m2:_:cash_carry:ovr-manual");
  assert.equal(applied[0].created, true);
});

test("A RULING THAT FINDS NO ROW IS REPORTED, NOT DROPPED", () => {
  const { unmatched } = applyOverrides(score({ ballot: 4, holdings: HOLDINGS, pLock: P_LOCK, pNext: P_NEXT }),
    [ruling({ target: { ballot: 4, manager: "m9", candidate: "D-ZZALPHA", kind: "mark" } })]);
  assert.equal(unmatched.length, 1);
  assert.match(unmatched[0].reason, /ballot 4 \/ m9 \/ D-ZZALPHA \/ mark/);
});

test("a ruling for another ballot does not touch this one when scoped", () => {
  const rows = score({ ballot: 4, holdings: HOLDINGS, pLock: P_LOCK, pNext: P_NEXT });
  const other = ruling({ target: { ballot: 5, manager: "m1", candidate: "R-ZZBRAVO", kind: "mark" } });
  const { applied } = applyOverrides(rows, [other], { ballot: 4 });
  assert.equal(applied.length, 0);
});

test("a superseded ruling is ignored in favour of the one that replaced it", () => {
  const rows = score({ ballot: 4, holdings: HOLDINGS, pLock: P_LOCK, pNext: P_NEXT });
  const old = ruling({ id: "ovr-old", value: -9, superseded_by: "ovr-new" });
  const neu = ruling({ id: "ovr-new", value: -2 });
  assert.equal(rowOf(applyOverrides(rows, [old, neu]).rows, "b04:m1:R-ZZBRAVO:mark").value, -2);
});

test("targeting by explicit ledger_row is preferred, and a league-wide price row matches with no manager", () => {
  const rows = [
    { id: "b04:price:D-ZZALPHA", ballot: 4, candidate: "D-ZZALPHA", kind: "price", value: 0.2 },
    ...score({ ballot: 4, holdings: HOLDINGS, pLock: P_LOCK, pNext: P_NEXT }),
  ];
  const price = ruling({ id: "ovr-price", value: 0.214, target: { ballot: 4, candidate: "D-ZZALPHA", kind: "price" } });
  const byRow = ruling({ id: "ovr-row", value: 7, target: { ballot: 4, manager: "m1", candidate: "D-ZZALPHA", kind: "mark", ledger_row: "b04:m1:D-ZZALPHA:mark" } });
  const out = applyOverrides(rows, [price, byRow]).rows;
  assert.equal(rowOf(out, "b04:price:D-ZZALPHA").value, 0.214);
  assert.equal(rowOf(out, "b04:m1:D-ZZALPHA:mark").value, 7);
});

test("applying overrides does not mutate the input rows; two rulings on one row both record", () => {
  const rows = score({ ballot: 4, holdings: HOLDINGS, pLock: P_LOCK, pNext: P_NEXT });
  const snapshot = rows.map((r) => ({ ...r }));
  const out = applyOverrides(rows, [ruling(), ruling({ id: "ovr-second", kind: "adjust", value: 0.2 })]).rows;
  assert.deepEqual(rows, snapshot);
  assert.equal(rows.find((r) => r.id === "b04:m1:R-ZZBRAVO:mark").overridden_by, undefined);
  const r = rowOf(out, "b04:m1:R-ZZBRAVO:mark");
  assert.deepEqual(r.overridden_by, ["ovr-b04-m1-bravo", "ovr-second"]);
  assert.equal(r.value, -1);
});

/* ------------------------------------------------------------- schema rules */

const check = (records) => {
  const doc = { meta: { version: "1.0.0" }, overrides: records };
  const shape = validate(overridesSchema.schema, doc);
  return shape.ok ? overridesSchema.crossChecks(doc) : { errors: shape.errors.map((e) => `${e.path} ${e.message}`), warnings: [] };
};

test("the schema keys overrides by ballot, not week", () => {
  assert.deepEqual(check([ruling()]).errors, []);
  const { errors } = check([ruling({ target: { week: 4, manager: "m1", candidate: "R-ZZBRAVO", kind: "mark" } })]);
  assert.ok(errors.some((e) => /target\.week is not a recognised key/.test(e)), errors.join("\n"));
});

test("set_value must cite a source; a price ruling is league-wide and in [0, 1]", () => {
  const { source, ...noSource } = ruling();
  assert.ok(check([noSource]).errors.some((e) => /no source/.test(e)));
  const priced = ruling({ id: "ovr-p", value: 22, target: { ballot: 4, manager: "m1", candidate: "D-ZZALPHA", kind: "price" } });
  const errs = check([priced]).errors.join("\n");
  assert.match(errs, /league-wide/);
  assert.match(errs, /prices are probabilities/);
  assert.ok(check([ruling({ target: { ballot: 4, candidate: "D-ZZALPHA", kind: "mark" } })]).errors.some((e) => /names no manager/.test(e)));
});
