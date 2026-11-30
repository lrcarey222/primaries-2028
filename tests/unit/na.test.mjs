/* GUARDRAIL 2 — never fabricate data.
   These tests exist because the failure mode is silent. A missing probability that
   becomes 0 is not a blank cell; it is a scored claim that a candidate cannot win. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { NA, isNA, isMissing, sum, mean, delta, scale, capSymmetric, encode, decode } from "../../lib/na.js";

test("NA refuses to be used as a number", () => {
  assert.throws(() => NA + 1, TypeError);
  assert.throws(() => NA * 2, TypeError);
  assert.throws(() => Number(NA), TypeError);
  assert.throws(() => -NA, TypeError);
});

test("NA refuses to be used as a string", () => {
  assert.throws(() => `${NA}`, TypeError);
  assert.throws(() => NA + "", TypeError);
  assert.throws(() => String(NA), TypeError);
});

test("NA refuses to be silently serialised", () => {
  assert.throws(() => JSON.stringify({ p: NA }), TypeError);
});

test("NA does not compare equal to zero or to itself numerically", () => {
  assert.equal(isNA(NA), true);
  assert.equal(isNA(0), false);
  assert.equal(isNA(null), false);
  assert.equal(isNA(undefined), false);
});

test("isMissing catches the whole family of holes", () => {
  // Labelled by index, not by value: String(NA) throws by design, so a test
  // message that interpolated the value would fail before the assertion ran.
  const missing = [undefined, null, NA, NaN];
  missing.forEach((v, i) => assert.equal(isMissing(v), true, `missing[${i}] should be missing`));
  for (const v of [0, -1, 0.5, 1]) assert.equal(isMissing(v), false, `${v} should not be missing`);
});

test("arithmetic helpers propagate NA rather than skipping it", () => {
  assert.equal(isNA(sum([1, NA, 3])), true);
  assert.equal(isNA(mean([1, NA])), true);
  assert.equal(isNA(delta(NA, 0.4)), true);
  assert.equal(isNA(delta(0.6, NA)), true);
  assert.equal(isNA(scale(NA, 100)), true);
  assert.equal(isNA(capSymmetric(NA, 60)), true);
});

test("a missing value never becomes a confident zero", () => {
  // The bug this whole module exists to prevent: an absent probability being
  // averaged in as 0, dragging a blend toward "cannot win".
  const withHole = mean([0.6, NA, 0.5]);
  assert.equal(isNA(withHole), true);
  assert.notEqual(withHole, 0);
});

test("arithmetic helpers still work on complete data", () => {
  assert.equal(sum([1, 2, 3]), 6);
  assert.equal(mean([2, 4]), 3);
  assert.equal(delta(0.6, 0.4).toFixed(2), "0.20");
  assert.equal(scale(0.2, 100).toFixed(0), "20");
});

test("caps clamp symmetrically", () => {
  assert.equal(capSymmetric(120, 60), 60);
  assert.equal(capSymmetric(-120, 60), -60);
  assert.equal(capSymmetric(30, 60), 30);
});

test("mean of an empty set is NA, not zero", () => {
  assert.equal(isNA(mean([])), true);
});

test("NA survives a round trip through storage as a tagged value, not as null", () => {
  const encoded = encode(NA);
  assert.deepEqual(encoded, { __na: true });
  // null would be indistinguishable from "this key was never written"
  assert.notEqual(encoded, null);
  const roundTripped = decode(JSON.parse(JSON.stringify(encoded)));
  assert.equal(isNA(roundTripped), true);
});

test("encode leaves real values alone", () => {
  assert.equal(encode(0.42), 0.42);
  assert.equal(decode(0.42), 0.42);
  assert.equal(decode(null), null);
});
