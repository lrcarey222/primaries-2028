/* The YAML the draft room hands you has to parse. An earlier version of this
   writer over-indented keys inside list items, producing a file that looked
   right and was rejected by every parser — so it is round-tripped here against
   the same js-yaml the pipeline reads league/ files with. */
import { test } from "node:test";
import assert from "node:assert/strict";
import yaml from "js-yaml";
import { toYaml, yamlScalar } from "../../lib/yaml.js";

const roundTrip = (v) => yaml.load(toYaml(v));

test("nested mappings round-trip", () => {
  const v = { meta: { room_code: "ZZROOM", order_seed: 993964083, rounds: 9 } };
  assert.deepEqual(roundTrip(v), v);
});

test("A SEQUENCE OF MAPPINGS ROUND-TRIPS", () => {
  // The exact shape that was broken: keys after the first must align with it,
  // not indent past it.
  const v = {
    picks: [
      { overall: 2, round: 1, asset: "EMPIRE_D", auto: false },
      { overall: 11, round: 2, asset: "CORN_BELT_D", auto: true },
    ],
  };
  assert.deepEqual(roundTrip(v), v);
  const lines = toYaml(v).split("\n");
  const dash = lines.find((l) => l.includes("- overall"));
  const next = lines[lines.indexOf(dash) + 1];
  assert.equal(
    dash.indexOf("overall"), next.indexOf("round"),
    "a list item's later keys must align with its first key",
  );
});

test("deeply nested structures round-trip", () => {
  const v = {
    meta: { draft_order: ["m4", "m1", "m2"], nested: { a: { b: [1, 2, 3] } } },
    managers: [
      { id: "m1", name: "Josh Lyman", roster: { "SEN-1": "SEN-ZZ0", LONG: null }, picks: [{ overall: 1 }] },
      { id: "m2", name: "CJ Cregg", roster: {}, picks: [] },
    ],
  };
  assert.deepEqual(roundTrip(v), v);
});

test("empty collections round-trip", () => {
  assert.deepEqual(roundTrip({ a: [], b: {}, c: null }), { a: [], b: {}, c: null });
});

test("strings that could be read as other types are quoted", () => {
  const v = { a: "yes", b: "no", c: "null", d: "123", e: "1.5", f: "on", g: "2026-09-24", h: "a: b" };
  const back = roundTrip(v);
  for (const [k, want] of Object.entries(v)) {
    assert.equal(typeof back[k], "string", `${k} came back as ${typeof back[k]}`);
    assert.equal(back[k], want);
  }
});

test("numbers and booleans stay numbers and booleans", () => {
  const back = roundTrip({ n: 0.8204, i: 54, t: true, f: false });
  assert.equal(typeof back.n, "number");
  assert.equal(back.n, 0.8204);
  assert.equal(typeof back.i, "number");
  assert.equal(back.t, true);
  assert.equal(back.f, false);
});

test("names with spaces and punctuation survive", () => {
  const v = { managers: [{ name: "Josh Lyman" }, { name: "C.J. Cregg" }, { name: "Toby — Ziegler" }] };
  assert.deepEqual(roundTrip(v), v);
});

test("yamlScalar leaves bare identifiers unquoted for readability", () => {
  assert.equal(yamlScalar("ZZROOM"), "ZZROOM");
  assert.equal(yamlScalar("EMPIRE_D"), "EMPIRE_D");
  assert.equal(yamlScalar("SEN-1"), "SEN-1");
  assert.equal(yamlScalar("yes"), '"yes"');
});

test("the output ends with a single newline", () => {
  const text = toYaml({ a: 1 });
  assert.ok(text.endsWith("\n"));
  assert.ok(!text.endsWith("\n\n"));
});
