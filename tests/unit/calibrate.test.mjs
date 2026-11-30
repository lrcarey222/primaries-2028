/* scripts/05_calibrate.mjs — synthetic seasons through the real lock, auction
   and economy code. A handful of seasons only: the full run is a CLI job. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { simulateSeason, calibrate, renderTable, recommend, supplyOnly } from "../../scripts/05_calibrate.mjs";
import { loadConfigs } from "../../scripts/lib/io.js";
import { gini } from "../../scripts/lib/simulate.js";

const cfg = loadConfigs();

test("one synthetic season completes through The Roll Call with a winner", () => {
  const r = simulateSeason({ cfg, seed: "test-season:0", managers: 8 });
  assert.equal(r.complete, true);
  assert.match(r.winner, /^m\d$/);
  assert.ok(r.locks >= 2);
  assert.ok(r.spend > 0 && r.premiums >= 0 && r.premiums <= r.spend, "premiums are a part of what was spent");
  assert.ok(r.final_total > 0);
  assert.ok(r.gini_mid >= 0 && r.gini_mid < 1);
});

test("the calibration is deterministic for a seed and reports every configured target", () => {
  const a = calibrate({ cfg, seasons: 2, seed: "test-cal" });
  const b = calibrate({ cfg, seasons: 2, seed: "test-cal" });
  assert.deepEqual(a, b);
  assert.deepEqual(a.targets.map((t) => t.key), Object.keys(cfg.scoring.calibration.targets));
  assert.ok(a.targets.every((t) => t.known), "the calibrator measures every target it is given");
  const table = renderTable(a);
  for (const t of a.targets) assert.ok(table.includes(t.key));
  assert.ok(a.recommendation.length >= 1);
});

test("the recommendation never claims to tune, and names unmeasurable targets", () => {
  const lines = recommend({
    targets: [{ key: "mystery", known: false, pass: false, value: null }],
    extras: { supply_check_managers: 9 },
    cfg,
  });
  assert.ok(lines.some((l) => l.includes("cannot measure: mystery")));
  assert.ok(lines.some((l) => l.includes("meta.tuned stays false")));
});

test("the supply-only pass runs every lock of a world at the given delegate count", () => {
  const r = supplyOnly({ cfg, seed: "test-season:0", managers: cfg.league.managers.max });
  assert.ok(r.locks >= 2);
  assert.ok(r.failures >= 0 && r.failures <= r.locks);
});

test("gini: 0 when equal, larger when concentrated", () => {
  assert.equal(gini([5, 5, 5, 5]), 0);
  assert.ok(gini([0, 0, 0, 20]) > gini([4, 5, 5, 6]));
});
