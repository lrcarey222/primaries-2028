/* GUARDRAIL 4 — manual overrides survive recomputation.

   "A re-score of week 4 must not silently reverse a week-4 ruling."

   The rows here are built by the real scorer (lib/season.js moveRows) so the
   property is tested against a recomputation, not a static fixture: compute,
   apply rulings, recompute from moved inputs, apply again — the ruling still
   stands. tests/unit/season.test.mjs covers the same property end to end
   through scoreSeason(), where a ruling re-flows into the standings. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { applyOverrides } from "../../lib/overrides.js";
import { moveRows } from "../../lib/season.js";
import { rostersDocument } from "../../lib/rosters.js";
import { NA, isNA } from "../../lib/na.js";
import { readYaml, paths, loadConfigs } from "../../scripts/lib/io.js";
import { validate } from "../../lib/schema.js";
import * as overridesSchema from "../../config/schema/overrides.schema.js";
import * as resultsSchema from "../../config/schema/results.schema.js";
import { readFileSync } from "node:fs";
import yaml from "js-yaml";

const CFG = loadConfigs();

/* The week scorer at lock `week`: one move row per rostered candidate,
   ids in the design's wNN:<team>:<candidate>:move. */
function score({ week, holdings, pOpen, pClose }) {
  const doc = rostersDocument(week, Object.entries(holdings).map(([team, ids]) => ({
    team, faab: 0, candidates: ids.map((c) => ({ candidate: c, since_week: 1, via: "draft" })),
  })));
  const map = (prices) => new Map(Object.entries(prices).map(([c, p]) => [c, { p }]));
  return moveRows({ k: week, rosters: doc, open: map(pOpen), close: map(pClose), scoring: CFG.scoring });
}

const HOLDINGS = { m1: ["D-ZZALPHA", "R-ZZBRAVO"], m2: ["D-ZZCHARLIE"] };
const P_LOCK = { "D-ZZALPHA": 0.2, "R-ZZBRAVO": 0.1, "D-ZZCHARLIE": 0.3 };
const P_NEXT = { "D-ZZALPHA": 0.25, "R-ZZBRAVO": NA, "D-ZZCHARLIE": 0.28 };

const ruling = (over = {}) => ({
  id: "ovr-w04-m1-bravo",
  kind: "set_value",
  target: { week: 4, team: "m1", candidate: "R-ZZBRAVO", kind: "move" },
  value: -120,
  source: "fixture re-fetch",
  reason: "Lock price was NA; recomputed from a re-fetched history.",
  ruled_by: "the-chair",
  ruled_at: "2027-07-24T10:00",
  ...over,
});

const rowOf = (rows, id) => rows.find((r) => r.id === id);

/** The YAML list a header comment shows after the nth line containing `marker`, up to the next rule. */
function commentedExamples(file, marker, nth = 0) {
  const lines = readFileSync(paths.league(file), "utf8").split("\n");
  const start = lines.map((l, i) => (l.includes(marker) ? i : -1)).filter((i) => i >= 0)[nth] ?? -1;
  assert.ok(start >= 0, `${file} has "${marker}" (#${nth + 1})`);
  const out = [];
  for (const line of lines.slice(start + 1)) {
    if (!line.startsWith("#") || /^# =+$|^# -+$/.test(line)) break;
    out.push(line.replace(/^# ?/, ""));
  }
  return yaml.load(out.join("\n"));
}

test("THE HEADER EXAMPLES THE CHAIR COPIES ARE VALID: overrides.yml rulings keyed by target.week, and results.yml's nominee and contest", () => {
  const rulings = commentedExamples("overrides.yml", "Examples, for reference");
  assert.ok(rulings.length >= 2);
  const doc = { meta: { version: "1.0.0" }, overrides: rulings };
  const r = validate(overridesSchema.schema, doc);
  assert.ok(r.ok, JSON.stringify(r.errors));
  assert.deepEqual(overridesSchema.crossChecks(doc).errors, []);
  const sc = loadConfigs().scoring;
  const inUnits = overridesSchema.crossChecks(doc, { points: sc.points, tick: sc.market.price_precision });
  assert.deepEqual([inUnits.errors, inUnits.warnings], [[], []], "the examples are in whole points (the units of 2026-12-08)");
  for (const o of rulings) assert.equal(typeof o.target.week, "number", `${o.id} is keyed by target.week`);
  const text = readFileSync(paths.league("overrides.yml"), "utf8") + readFileSync(paths.league("results.yml"), "utf8");
  for (const old of [/\bballots?\b/i, /\bstakes?\b/i, /roll-call\.yml|31_roll_call|lot_contracts|Favors|ƒ\d|manager: m\d|kind: mark/i])
    assert.doesNotMatch(text, old, "the Chair's files speak the season-long format");
  const nominees = commentedExamples("results.yml", "Example (fictional):", 0);
  const contests = commentedExamples("results.yml", "Example (fictional):", 1);
  const res = { meta: { version: "1.0.0" }, nominees, contests };
  const rv = validate(resultsSchema.schema, res);
  assert.ok(rv.ok, JSON.stringify(rv.errors));
});

test("the committed league/overrides.yml is valid against the schema", () => {
  const doc = readYaml(paths.league("overrides.yml"));
  const r = validate(overridesSchema.schema, doc);
  assert.equal(r.ok, true, JSON.stringify(r.errors));
  assert.deepEqual(overridesSchema.crossChecks(doc).errors, []);
});

test("A RE-SCORE OF WEEK 4 DOES NOT REVERSE A WEEK-4 RULING", () => {
  const first = applyOverrides(score({ week: 4, holdings: HOLDINGS, pOpen: P_LOCK, pClose: P_NEXT }), [ruling()]);
  const again = applyOverrides(score({ week: 4, holdings: HOLDINGS, pOpen: P_LOCK, pClose: P_NEXT }), [ruling()]);
  assert.equal(rowOf(first.rows, "w04:m1:R-ZZBRAVO:move").value, -120);
  assert.deepEqual(again.rows, first.rows, "recomputation is idempotent with the ruling applied");
});

test("THE RULING SURVIVES EVEN WHEN THE UNDERLYING DATA CHANGES", () => {
  const moved = { ...P_NEXT, "R-ZZBRAVO": 0.15 };
  const { rows } = applyOverrides(score({ week: 4, holdings: HOLDINGS, pOpen: P_LOCK, pClose: moved }), [ruling()]);
  const r = rowOf(rows, "w04:m1:R-ZZBRAVO:move");
  assert.equal(r.value, -120, "the ruling wins over the recomputed value");
  assert.equal(r.automated.value, 500, "and the recomputed value is preserved underneath");
});

test("the automated value is preserved, with who ruled, why and on what source", () => {
  const { rows } = applyOverrides(score({ week: 4, holdings: HOLDINGS, pOpen: P_LOCK, pClose: P_NEXT }), [ruling()]);
  const r = rowOf(rows, "w04:m1:R-ZZBRAVO:move");
  assert.equal(isNA(r.automated.value), true);
  assert.deepEqual(r.overridden_by, ["ovr-w04-m1-bravo"]);
  assert.equal(r.override_source, "fixture re-fetch");
  assert.equal(r.ruled_by, "the-chair");
});

test("adjust adds to the automated value; ADJUSTING AN NA ROW DOES NOT INVENT A NUMBER", () => {
  const rows = score({ week: 4, holdings: HOLDINGS, pOpen: P_LOCK, pClose: P_NEXT });
  const adj = (candidate) => ruling({ id: `ovr-adj-${candidate.toLowerCase()}`, kind: "adjust", value: 1, target: { week: 4, team: candidate === "D-ZZCHARLIE" ? "m2" : "m1", candidate, kind: "move" } });
  const out = applyOverrides(rows, [adj("D-ZZCHARLIE"), adj("R-ZZBRAVO")]).rows;
  assert.equal(rowOf(out, "w04:m2:D-ZZCHARLIE:move").value, -199, "-200 + 1");
  assert.equal(isNA(rowOf(out, "w04:m1:R-ZZBRAVO:move").value), true);
  assert.match(rowOf(out, "w04:m1:R-ZZBRAVO:move").adjust_skipped, /no automated value/);
});

test("VOID IS NOT THE SAME AS ZERO", () => {
  const { rows } = applyOverrides(score({ week: 4, holdings: HOLDINGS, pOpen: P_LOCK, pClose: P_NEXT }),
    [ruling({ kind: "void", value: null, target: { week: 4, team: "m1", candidate: "D-ZZALPHA", kind: "move" } })]);
  const r = rowOf(rows, "w04:m1:D-ZZALPHA:move");
  assert.equal(isNA(r.value), true);
  assert.equal(r.voided, true);
});

test("a manual award creates a row the pipeline could not produce", () => {
  const { rows, applied } = applyOverrides([], [ruling({ id: "ovr-manual", kind: "manual_award", value: 3, target: { week: 4, team: "m2", candidate: "_", kind: "manual_award" } })]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].value, 3);
  assert.equal(rows[0].manual, true);
  assert.equal(rows[0].id, "w04:m2:_:manual_award:ovr-manual");
  assert.equal(applied[0].created, true);
});

test("A RULING THAT FINDS NO ROW IS REPORTED, NOT DROPPED", () => {
  const { unmatched } = applyOverrides(score({ week: 4, holdings: HOLDINGS, pOpen: P_LOCK, pClose: P_NEXT }),
    [ruling({ target: { week: 4, team: "m9", candidate: "D-ZZALPHA", kind: "move" } })]);
  assert.equal(unmatched.length, 1);
  assert.match(unmatched[0].reason, /week 4 \/ m9 \/ D-ZZALPHA \/ move/);
});

test("a ruling for another week does not touch this one when scoped", () => {
  const rows = score({ week: 4, holdings: HOLDINGS, pOpen: P_LOCK, pClose: P_NEXT });
  const other = ruling({ target: { week: 5, team: "m1", candidate: "R-ZZBRAVO", kind: "move" } });
  const { applied } = applyOverrides(rows, [other], { week: 4 });
  assert.equal(applied.length, 0);
});

test("a superseded ruling is ignored in favour of the one that replaced it", () => {
  const rows = score({ week: 4, holdings: HOLDINGS, pOpen: P_LOCK, pClose: P_NEXT });
  const old = ruling({ id: "ovr-old", value: -9, superseded_by: "ovr-new" });
  const neu = ruling({ id: "ovr-new", value: -2 });
  assert.equal(rowOf(applyOverrides(rows, [old, neu]).rows, "w04:m1:R-ZZBRAVO:move").value, -2);
});

test("targeting by explicit ledger_row is preferred, and a league-wide price row matches with no team", () => {
  const rows = [
    { id: "w04:price:D-ZZALPHA", week: 4, candidate: "D-ZZALPHA", kind: "price", value: 0.2 },
    ...score({ week: 4, holdings: HOLDINGS, pOpen: P_LOCK, pClose: P_NEXT }),
  ];
  const price = ruling({ id: "ovr-price", value: 0.214, target: { week: 4, candidate: "D-ZZALPHA", kind: "price" } });
  const byRow = ruling({ id: "ovr-row", value: 7, target: { week: 4, team: "m1", candidate: "D-ZZALPHA", kind: "move", ledger_row: "w04:m1:D-ZZALPHA:move" } });
  const out = applyOverrides(rows, [price, byRow]).rows;
  assert.equal(rowOf(out, "w04:price:D-ZZALPHA").value, 0.214);
  assert.equal(rowOf(out, "w04:m1:D-ZZALPHA:move").value, 7);
});

test("applying overrides does not mutate the input rows; two rulings on one row both record", () => {
  const rows = score({ week: 4, holdings: HOLDINGS, pOpen: P_LOCK, pClose: P_NEXT });
  const snapshot = rows.map((r) => ({ ...r }));
  const out = applyOverrides(rows, [ruling(), ruling({ id: "ovr-second", kind: "adjust", value: 20 })]).rows;
  assert.deepEqual(rows, snapshot);
  assert.equal(rows.find((r) => r.id === "w04:m1:R-ZZBRAVO:move").overridden_by, undefined);
  const r = rowOf(out, "w04:m1:R-ZZBRAVO:move");
  assert.deepEqual(r.overridden_by, ["ovr-w04-m1-bravo", "ovr-second"]);
  assert.equal(r.value, -100);
});

/* ------------------------------------------------------------- schema rules */

const check = (records) => {
  const doc = { meta: { version: "1.0.0" }, overrides: records };
  const shape = validate(overridesSchema.schema, doc);
  return shape.ok ? overridesSchema.crossChecks(doc) : { errors: shape.errors.map((e) => `${e.path} ${e.message}`), warnings: [] };
};

test("the schema keys overrides by week and team (the redraft's ballot and manager are gone)", () => {
  assert.deepEqual(check([ruling()]).errors, []);
  const { errors } = check([ruling({ target: { ballot: 4, manager: "m1", candidate: "R-ZZBRAVO", kind: "move" } })]);
  assert.ok(errors.some((e) => /target\.ballot is not a recognised key/.test(e)), errors.join("\n"));
  const div = check([ruling({ target: { week: 4, team: "m1", candidate: "R-ZZBRAVO", kind: "dividend" } })]).errors.join("\n");
  assert.match(div, /rulings never change delegate dividends/, "dividend rows are refused: a correction is a new contest revision");
  assert.match(check([ruling({ target: { week: 0, team: "m1", candidate: "R-ZZBRAVO", kind: "move" } })]).errors.join("\n"), /week 0, which scores nothing/);
  assert.deepEqual(check([ruling({ id: "ovr-p0", value: 0.2, target: { week: 0, candidate: "D-ZZALPHA", kind: "price" } })]).errors, [], "a price ruling may name lock 0");
});

test("set_value must cite a source; a price ruling is league-wide and in [0, 1]", () => {
  const { source, ...noSource } = ruling();
  assert.ok(check([noSource]).errors.some((e) => /no source/.test(e)));
  const priced = ruling({ id: "ovr-p", value: 22, target: { week: 4, team: "m1", candidate: "D-ZZALPHA", kind: "price" } });
  const errs = check([priced]).errors.join("\n");
  assert.match(errs, /league-wide/);
  assert.match(errs, /prices are probabilities/);
  assert.ok(check([ruling({ target: { week: 4, candidate: "D-ZZALPHA", kind: "move" } })]).errors.some((e) => /names no team/.test(e)));
});

test("a points ruling (move, h2h, manual_award) must sit on the whole-point grid; an old-units value is refused or flagged; a price ruling is not grid-checked", async () => {
  const { validateLeagueRecords } = await import("../../scripts/00_validate_config.mjs");
  const sc = loadConfigs().scoring;
  const units = { points: sc.points, tick: sc.market.price_precision };
  const base = { source: "fictional venue page", reason: "fixture ruling for the units test", ruled_by: "the-chair", ruled_at: "2027-02-13T18:00" };
  const award = (id, value) => ({ ...base, id, kind: "manual_award", target: { week: 9, team: "m2", candidate: "_", kind: "manual_award" }, value });
  const adjust = (id, value) => ({ ...base, id, kind: "adjust", target: { week: 5, team: "m3", candidate: "R-ZZBRAVO", kind: "move" }, value });
  const price = (id, value) => ({ ...base, id, kind: "set_value", target: { week: 4, candidate: "D-ZZALPHA", kind: "price" }, value });
  const check = (o) => overridesSchema.crossChecks({ meta: { version: "1.0.0" }, overrides: [o] }, units);
  assert.match(check(award("ovr-zz-a", 2.6)).errors.join("\n"), /value 2\.6, which is not a whole multiple of points\.precision \(1\).*100x too small/);
  assert.match(check(adjust("ovr-zz-b", 0.3)).errors.join("\n"), /value 0\.3, which is not a whole multiple/);
  assert.deepEqual(check(adjust("ovr-zz-c", 30)), { errors: [], warnings: [] }, "a 0.3-point swing in the new units");
  assert.deepEqual(check(award("ovr-zz-d", -260)), { errors: [], warnings: [] });
  assert.deepEqual(check(price("ovr-zz-e", 0.214)), { errors: [], warnings: [] }, "a price is a probability, not points");
  const small = check(award("ovr-zz-f", 5));
  assert.deepEqual(small.errors, []);
  assert.match(small.warnings.join("\n"), /value 5, below one price tick's worth of points \(10\); check it is not in the old units/);
  // Without units (an older caller) the shape and the other cross-checks still run; the grid check is skipped.
  assert.deepEqual(overridesSchema.crossChecks({ meta: { version: "1.0.0" }, overrides: [award("ovr-zz-g", 2.6)] }).errors, []);
  // The validator passes config's units through.
  const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "sd-ovr-units-"));
  try {
    writeFileSync(join(dir, "overrides.yml"), yaml.dump({ meta: { version: "1.0.0" }, overrides: [award("ovr-zz-h", 2.6)] }));
    const r = validateLeagueRecords({ dir, cfg: loadConfigs() });
    assert.match(r.errors.join("\n"), /ovr-zz-h has value 2\.6, which is not a whole multiple of points\.precision/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
