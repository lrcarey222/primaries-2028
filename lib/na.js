/* ============================================================================
   NA — the missing-value sentinel.
   ----------------------------------------------------------------------------
   GUARDRAIL 2: never fabricate data. If a source is unavailable we write NA, log
   it, and surface it on the site as a gap.

   The danger this file exists to remove is the SILENT one. In plain JavaScript a
   missing probability that arrives as `undefined` becomes `NaN` in arithmetic and
   then, after a `|| 0` somewhere downstream, becomes a confident zero. A zero win
   probability is not a missing number — it is a claim that a candidate cannot win,
   and it would be scored as one.

   So NA is hostile. Any attempt to coerce it to a number or a string THROWS. You
   cannot add it, average it, format it, or `JSON.stringify` it by accident. Every
   consumer must handle it deliberately, via isNA() or the propagating helpers
   below, or the pipeline stops with a stack trace pointing at the exact line.

   `NA` is not a value that behaves like a number. That is the point.
   ============================================================================ */

const NA_BRAND = Symbol.for("superdelegates.NA");

function refuse(operation) {
  throw new TypeError(
    `NA cannot be ${operation}. A missing value reached arithmetic or formatting ` +
      `without being handled. Use isNA() to branch, or one of the NA-propagating ` +
      `helpers in lib/na.js. Never substitute a default — see GUARDRAIL 2.`,
  );
}

export const NA = Object.freeze({
  [NA_BRAND]: true,
  valueOf() {
    refuse("used as a number");
  },
  toString() {
    refuse("converted to a string");
  },
  toJSON() {
    refuse("serialised directly — serialise via lib/na.js encode()");
  },
  [Symbol.toPrimitive]() {
    refuse("coerced to a primitive");
  },
});

export function isNA(v) {
  return v === NA || (v !== null && typeof v === "object" && v[NA_BRAND] === true);
}

/* `undefined` and `null` are treated as missing too, so an ingester that simply
   forgets to return a field cannot quietly produce a zero further down. */
export function isMissing(v) {
  return v === undefined || v === null || isNA(v) || (typeof v === "number" && Number.isNaN(v));
}

/* ---------------------------------------------------------------------------
   Propagating helpers. Each returns NA if ANY input is missing, rather than
   skipping the missing ones — a mean over "the sources that happened to respond"
   silently changes what the number means.

   Where skipping IS the intended behaviour (the probability blend renormalises
   over available sources), the caller filters explicitly first, and records which
   sources it used. That is a deliberate, logged decision, not a default.
   --------------------------------------------------------------------------- */

export function sum(values) {
  if (values.some(isMissing)) return NA;
  return values.reduce((a, b) => a + b, 0); // literal-ok: additive identity
}

export function mean(values) {
  if (values.length === 0) return NA;
  const total = sum(values);
  return isNA(total) ? NA : total / values.length;
}

export function delta(close, open) {
  if (isMissing(close) || isMissing(open)) return NA;
  return close - open;
}

export function scale(value, factor) {
  if (isMissing(value) || isMissing(factor)) return NA;
  return value * factor;
}

/* Clamp to a symmetric cap, as every Ledger A rule does. The cap comes from
   config/scoring.yml; this function never supplies one. */
export function capSymmetric(value, cap) {
  if (isMissing(value) || isMissing(cap)) return NA;
  return Math.min(Math.max(value, -cap), cap);
}

/* ---------------------------------------------------------------------------
   Serialisation. NA has to survive a round trip through YAML and JSON, because
   the ledger is stored in git and re-read by the next run. It is encoded as an
   explicit tagged object, never as null — `null` in YAML is indistinguishable
   from "this key was never written", and we need to tell those apart.
   --------------------------------------------------------------------------- */

const ENCODED = { __na: true };

export function encode(v) {
  return isNA(v) ? { ...ENCODED } : v;
}

export function decode(v) {
  return v !== null && typeof v === "object" && v.__na === true ? NA : v;
}

/* ---------------------------------------------------------------------------
   Gap records. Every NA in the system is paired with one of these, so the site
   can answer "why is this blank" rather than just showing a blank.
   --------------------------------------------------------------------------- */

export function gap({ source, subject, field, reason, at }) {
  return Object.freeze({ source, subject, field, reason, at });
}

export function formatForDisplay(v, placeholder) {
  return isMissing(v) ? placeholder : v;
}
