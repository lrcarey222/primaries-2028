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
import { renderRulebook, workedExample, EXAMPLE } from "../../scripts/99_build_rulebook.mjs";
import { buildBallots } from "../../lib/calendar.js";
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

test("the bundle's ballots are lib/calendar's ballots", () => {
  const payload = buildBundle(cfg);
  assert.deepEqual(payload.season.ballots, buildBallots(cfg.league.calendar));
  assert.deepEqual(payload.season.last_ballot, { D: 10, R: 10 });
  assert.equal(payload.season.events.length, cfg.league.calendar.events.length);
});

/* ------------------------------------------------------------ the rulebook */

test("the worked example reconciles: the ledger rows sum to the change in wealth", () => {
  const ex = workedExample(cfg.scoring);
  assert.equal(ex.reserveA, cfg.scoring.auction.lot_contracts * EXAMPLE.alpha.p_lock);
  assert.equal(ex.rowsSum, Number((ex.w1 - ex.w0).toFixed(ex.dp)));
  assert.ok(ex.priceA <= ex.winningBid, "the winner never pays more than their bid");
  assert.ok(ex.premiumA >= 0);
});

test("the rulebook quotes the configured numbers, and the computed example", () => {
  const md = renderRulebook(cfg);
  const s = cfg.scoring;
  const ex = workedExample(s);
  const f = (n) => `ƒ${n.toFixed(ex.dp)}`;
  assert.match(md, new RegExp(`\\*\\*${s.auction.lot_contracts} contracts\\*\\*`));
  assert.ok(md.includes(`Everyone starts with **${f(s.economy.starting_wealth)}**`));
  assert.ok(md.includes(`= **${f(ex.w1)}**`), "next wealth from the example");
  assert.ok(md.includes(`a premium of **${f(ex.premiumA)}**`));
  assert.ok(md.includes(`**${s.endgame.presumptive_threshold}**`));
  assert.ok(md.includes(`up to **${cfg.league.cards.max_bids}** bids`));
  for (const b of buildBallots(cfg.league.calendar)) assert.ok(md.includes(b.lock_date), `${b.label} missing`);
});

test("changing a config value changes the rulebook and its example", () => {
  const bumped = structuredClone(cfg);
  bumped.scoring.economy.stipend = 7;
  const md = renderRulebook(bumped);
  assert.notEqual(md, renderRulebook(cfg));
  assert.ok(md.includes(`= **ƒ${workedExample(bumped.scoring).w1.toFixed(1)}**`));
});

test("the rulebook names no blocked source and uses fictional candidates only", () => {
  const md = renderRulebook(cfg);
  for (const [id, src] of Object.entries(cfg.sources.sources)) {
    if (src.status === "blocked") assert.ok(!md.includes(src.label), `rulebook advertises blocked source ${id}`);
  }
  assert.ok(md.includes(EXAMPLE.alpha.id));
});
