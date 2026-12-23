/* GUARDRAIL 10 — generated artefacts cannot drift from the configs.
   A config edit that was never re-generated must not reach a pledge window: the
   Pledge Card page would be running yesterday's rules while the rulebook
   advertised today's. The same goes for the Firebase security rules, whose
   deadlines are generated from the calendar: stale rules would open or close a
   pledge window at the wrong instant. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { loadConfigs, readText, readTextIfExists, paths, relative } from "../../scripts/lib/io.js";
import { buildBundle, renderBundle, currentDigest, BUNDLE_PATH } from "../../scripts/01_build_config_bundle.mjs";
import { renderRulebook } from "../../scripts/99_build_rulebook.mjs";
import { buildWeeks } from "../../lib/calendar.js";
import { rulesText, RULES_PATH } from "../../scripts/40_firebase_rules.mjs";

const cfg = loadConfigs();

test("generated/config.js is current", () => {
  const expected = renderBundle(buildBundle(cfg), currentDigest());
  const actual = readTextIfExists(BUNDLE_PATH());
  assert.ok(actual !== undefined, `${relative(BUNDLE_PATH())} is missing — run \`npm run bundle\``);
  assert.equal(actual, expected, "generated/config.js is stale — run `npm run bundle` and commit the result");
});

test("docs/rulebook.md is current", () => {
  const actual = readTextIfExists(paths.docs("rulebook.md"));
  assert.ok(actual !== undefined, "docs/rulebook.md is missing — run `npm run rulebook`");
  assert.equal(actual, renderRulebook(cfg), "docs/rulebook.md is stale — run `npm run rulebook` and commit the result");
});

test("firebase/database.rules.json is current", () => {
  const actual = readTextIfExists(RULES_PATH());
  assert.ok(actual !== undefined, "firebase/database.rules.json is missing — run `npm run firebase-rules`");
  assert.equal(actual, rulesText(cfg),
    "firebase/database.rules.json is stale (a calendar or config/firebase.yml change?) — run `npm run firebase-rules`, " +
      "commit it, and publish it in the Firebase console (docs/firebase-setup.md)");
});

test("the bundle carries no secrets, endpoints or terms notes", () => {
  const bundle = readText(BUNDLE_PATH());
  assert.doesNotMatch(bundle, /key_env/);
  assert.doesNotMatch(bundle, /endpoint/);
  assert.doesNotMatch(bundle, /tos_note/);
});

test("the bundle exposes source status and role, so the site can show gaps honestly", () => {
  const payload = buildBundle(cfg);
  const entries = Object.values(payload.sources.sources);
  assert.ok(entries.length > 0);
  assert.ok(entries.every((s) => ["verified", "needs_verification", "blocked"].includes(s.status)));
  assert.ok(entries.every((s) => typeof s.role === "string"));
});

test("dates in the bundle are plain civil strings, with no timezone suffix", () => {
  assert.doesNotMatch(readText(BUNDLE_PATH()), /\d{2}:\d{2}:\d{2}\.\d{3}Z/);
});

test("the bundle's weeks are lib/calendar's weeks", () => {
  const payload = buildBundle(cfg);
  assert.deepEqual(payload.season.weeks, buildWeeks(cfg.league.calendar));
  assert.equal(payload.season.events.length, cfg.league.calendar.events.length);
});

/* The rulebook itself (one page, the configured numbers, the worked examples)
   is tested in rulebook.test.mjs and rulebook-dividends.test.mjs. */
