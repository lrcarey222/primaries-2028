/* The configs and their validators. Every cross-check in config/schema/*.js has
   a test here that breaks it on purpose and expects the validator to say so. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { loadConfigs } from "../../scripts/lib/io.js";
import { validateAll } from "../../scripts/00_validate_config.mjs";
import { validate, S, formatErrors } from "../../lib/schema.js";
import * as leagueSchema from "../../config/schema/league.schema.js";
import * as scoringSchema from "../../config/schema/scoring.schema.js";
import * as sourcesSchema from "../../config/schema/sources.schema.js";

const cfg = loadConfigs();
const NO_ARTEFACTS = { hasPriceLocks: false, hasResults: false };
const clone = () => structuredClone(cfg);
const errorsOf = (c, artefacts = NO_ARTEFACTS) => validateAll(c, artefacts).errors;
const has = (errors, re) => errors.some((e) => re.test(e));

/* ================================================================ committed */

test("the committed configs are valid", () => {
  const { errors } = validateAll(cfg, NO_ARTEFACTS);
  assert.deepEqual(errors, []);
});

test("the configs carry the design's defaults", () => {
  // docs/design.md is the source of truth. If one of these moves, the design
  // (or a calibration sign-off) must have moved first.
  const s = cfg.scoring;
  assert.deepEqual(
    [s.market.window_days, s.market.min_valid_days, s.market.trim, s.market.price_precision,
      s.market.crosscheck_abs, s.market.crosscheck_rel],
    [7, 4, 1, 0.001, 0.02, 0.25],
  );
  assert.deepEqual([s.pool.pool_floor, s.pool.min_listing_age_days, s.pool.spread_abs, s.pool.spread_rel], [0.01, 14, 0.01, 0.5]);
  assert.deepEqual([s.auction.lot_contracts, s.auction.bid_tick], [100, 0.1]);
  assert.deepEqual([s.economy.starting_wealth, s.economy.stipend, s.economy.cash_carry_rate], [100, 5, 1]); // starting_wealth raised from 60 by the Chair, 2026-11-30
  assert.deepEqual([s.endgame.presumptive_threshold, s.endgame.settlement_payout], [0.9, 1]);
  assert.equal(s.news.scored, false);
  assert.equal(s.results.delegate_payout, 0.5, "delegate dividends: a sweep pays half the Roll Call's payout");
  assert.ok(s.news.gdelt_delay_ms >= 5000);
  assert.equal(s.news.why_moved_threshold, 0.03);
  assert.equal(s.meta.tuned, false, "nothing is tuned until the calibrator signs off");

  const l = cfg.league;
  assert.equal(l.league.name, "Superdelegates");
  assert.equal(l.league.commissioner_title, "the Chair");
  assert.deepEqual(l.managers, { min: 6, max: 9, expected: 8 });
  assert.deepEqual(l.parties, ["D", "R"]);
  assert.deepEqual([l.delegates.D.pledged, l.delegates.R.pledged], [3949, 2429]); // 2024 figures until the Chair confirms 2028's
  assert.deepEqual([l.delegates.D.status, l.delegates.R.status], ["proposed", "proposed"]);
  assert.deepEqual(l.holdings, { min: 2, max: 3, party_min: 1 });
  assert.equal(l.cards.max_bids, 8);
  assert.equal(l.calendar.timezone, "America/New_York");
  assert.equal(l.calendar.ballots.length, 10);
});

test("no delegate is named in config — the league is configured by shape", () => {
  assert.equal(Array.isArray(cfg.league.managers), false);
  assert.deepEqual(Object.keys(cfg.league.managers).sort(), ["expected", "max", "min"]);
});

/* ================================================================ league.yml */

test("an inverted seat range, or an expected count outside it, is caught", () => {
  let c = clone();
  c.league.managers.min = 14;
  assert.ok(has(errorsOf(c), /managers\.min \(14\) exceeds managers\.max/));
  c = clone();
  c.league.managers.expected = 20;
  assert.ok(has(errorsOf(c), /managers\.expected \(20\) falls outside/));
});

test("holdings.min above holdings.max is caught", () => {
  const c = clone();
  c.league.holdings.min = 4;
  assert.ok(has(errorsOf(c), /holdings\.min \(4\) exceeds holdings\.max \(3\)/));
});

test("party_min x parties above holdings.max is caught; above holdings.min is warned", () => {
  let c = clone();
  c.league.holdings.party_min = 2;
  assert.ok(has(errorsOf(c), /party_min \(2\) x 2 parties = 4 exceeds holdings\.max \(3\)/));
  c = clone();
  c.league.holdings.min = 1;
  const { errors, warnings } = validateAll(c, NO_ARTEFACTS);
  assert.deepEqual(errors, []);
  assert.ok(warnings.some((w) => /effective minimum is 2/.test(w)));
});

test("a card too short to fill the holdings is caught", () => {
  const c = clone();
  c.league.cards.max_bids = 2;
  assert.ok(has(errorsOf(c), /cards\.max_bids \(2\) is below holdings\.max/));
});

test("ballots must be strictly increasing: commit < reveal < next lock", () => {
  let c = clone();
  c.league.calendar.ballots[0].reveal_deadline = "2026-12-13T20:00";
  assert.ok(has(errorsOf(c), /reveal_deadline 2026-12-13T20:00 must be after commit_deadline/));
  c = clone();
  c.league.calendar.ballots[1].price_lock = "2026-12-13";
  c.league.calendar.ballots[1].commit_deadline = "2026-12-15T21:00";
  c.league.calendar.ballots[1].reveal_deadline = "2026-12-16T21:00";
  assert.ok(has(errorsOf(c), /must be before the next ballot's price lock/));
});

test("an unknown party, a bad status or an unknown key in the calendar is caught", () => {
  let c = clone();
  c.league.calendar.ballots[9].parties = ["D", "G"];
  assert.ok(has(errorsOf(c), /parties\[1\] must be one of: D, R/));
  c = clone();
  c.league.calendar.ballots[0].status = "maybe";
  assert.ok(has(errorsOf(c), /ballots\[0\]\.status must be one of: proposed, confirmed/));
  c = clone();
  c.league.calendar.ballots[0].week = 1;
  assert.ok(has(errorsOf(c), /ballots\[0\]\.week is not a recognised key/));
});

test("an undated event must be tbd, and event ids are unique", () => {
  let c = clone();
  c.league.calendar.events.find((e) => e.id === "gop_iowa").status = "confirmed";
  assert.ok(has(errorsOf(c), /gop_iowa has no date but status "confirmed"/));
  c = clone();
  c.league.calendar.events[1].id = c.league.calendar.events[0].id;
  assert.ok(has(errorsOf(c), /duplicate ids/));
});

test("STATUS GATES — active needs a sealed price lock; settled needs results", () => {
  let c = clone();
  c.league.league.status = "active";
  assert.ok(has(errorsOf(c), /no league\/prices\/ballot-NN\.yml exists/));
  assert.deepEqual(errorsOf(c, { hasPriceLocks: true, hasResults: false }), []);
  c = clone();
  c.league.league.status = "settled";
  assert.ok(has(errorsOf(c, { hasPriceLocks: true, hasResults: false }), /league\/results\.yml does not exist/));
  c = clone();
  c.league.league.status = "drafting";
  assert.ok(has(errorsOf(c), /status must be one of: setup, active, settling, settled/));
});

test("requiredLots states the runtime pool-supply rule", () => {
  assert.deepEqual(leagueSchema.requiredLots(cfg.league, 8), { total: 16, per_party: { D: 8, R: 8 }, max_demand: 24 });
  assert.deepEqual(leagueSchema.requiredLots(cfg.league, 9, ["R"]), { total: 18, per_party: { R: 18 }, max_demand: 27 });
});

/* ================================================================ scoring.yml */

test("a percentage where a probability belongs is rejected", () => {
  const c = clone();
  c.scoring.pool.pool_floor = 1;
  c.scoring.endgame.presumptive_threshold = 90;
  const errors = errorsOf(c);
  assert.ok(has(errors, /endgame\.presumptive_threshold must be a proportion between 0 and 1/));
});

test("THE STIPEND RULE — stipend >= 2 x (pool_floor x lot_contracts + bid_tick)", () => {
  const c = clone();
  c.scoring.economy.stipend = 2.1; // the floor is 2 x (0.01 x 100 + 0.1) = 2.2
  assert.ok(has(errorsOf(c), /economy\.stipend \(2\.1\) is below 2 x \(pool_floor x lot_contracts \+ bid_tick\) = 2\.2/));
  c.scoring.economy.stipend = 2.2;
  assert.deepEqual(errorsOf(c), []);
});

test("an uncomputable market recipe is caught", () => {
  let c = clone();
  c.scoring.market.min_valid_days = 8;
  assert.ok(has(errorsOf(c), /min_valid_days \(8\) exceeds market\.window_days \(7\)/));
  c = clone();
  c.scoring.market.trim = 4;
  assert.ok(has(errorsOf(c), /removes both ends of a 7-day window/));
});

test("news can never be scored", () => {
  const c = clone();
  c.scoring.news.scored = true;
  assert.ok(has(errorsOf(c), /news\.scored must be false/));
});

test("an unknown news tag, or a GDELT delay under 5 seconds, is rejected", () => {
  let c = clone();
  c.scoring.news.tags = [...c.scoring.news.tags, "scandal"];
  assert.ok(has(errorsOf(c), /news\.tags\[\d+\] must be one of/));
  c = clone();
  c.scoring.news.gdelt_delay_ms = 1000;
  assert.ok(has(errorsOf(c), /gdelt_delay_ms must be >= 5000/));
});

test("a presumptive threshold at or below a majority is caught", () => {
  const c = clone();
  c.scoring.endgame.presumptive_threshold = 0.5;
  assert.ok(has(errorsOf(c), /must be above 0\.5/));
});

test("a calibration target with no band, or an inverted one, is caught", () => {
  const c = clone();
  c.scoring.calibration.targets.empty = {};
  c.scoring.calibration.targets.inverted = { min: 0.6, max: 0.2 };
  const errors = errorsOf(c);
  assert.ok(has(errors, /targets\.empty has neither min nor max/));
  assert.ok(has(errors, /targets\.inverted\.min \(0\.6\) exceeds \.max/));
});

test("the old midterms blocks are gone and would be rejected", () => {
  const c = clone();
  c.scoring.ledger_a = {};
  assert.ok(has(errorsOf(c), /ledger_a is not a recognised key/));
});

/* ================================================================ sources.yml */

test("a verified source must have a dated terms check", () => {
  const c = clone();
  c.sources.sources.polymarket_clob.tos_checked = null;
  assert.ok(has(errorsOf(c), /polymarket_clob" is marked verified but tos_checked is null/));
});

test("the scoring source must be verified and the cross-check must not be blocked", () => {
  let c = clone();
  c.sources.sources.polymarket_clob.status = "needs_verification";
  c.sources.sources.polymarket_gamma.status = "needs_verification";
  let errors = errorsOf(c);
  assert.ok(has(errors, /no verified probability source has role "scoring"/));
  assert.ok(has(errors, /scoring_source "polymarket_clob" is needs_verification, not verified/));
  c = clone();
  c.scoring.market.crosscheck_source = "kalshi";
  errors = errorsOf(c);
  assert.ok(has(errors, /crosscheck_source "kalshi" has role "scoring", not "crosscheck"/));
  assert.ok(has(errors, /crosscheck_source "kalshi" is blocked/));
});

test("the registry states match the design", () => {
  const s = cfg.sources.sources;
  assert.equal(s.polymarket_gamma.status, "verified");
  assert.equal(s.polymarket_clob.status, "verified");
  assert.equal(s.polymarket_clob.tos_checked instanceof Date ? s.polymarket_clob.tos_checked.toISOString().slice(0, 10) : s.polymarket_clob.tos_checked, "2026-11-29");
  assert.match(s.polymarket_clob.tos_note, /4\.2/);
  assert.match(s.polymarket_clob.tos_note, /midpoint/);
  assert.equal(s.predictit.status, "needs_verification");
  assert.equal(s.kalshi.status, "blocked");
  assert.equal(s.gdelt.status, "verified");
  assert.ok(s.gdelt.min_seconds_between_requests >= 5);
  assert.equal(s.fec.status, "verified");
  assert.equal(s.wikipedia_pageviews.status, "needs_verification");
  assert.equal(s.commissioner_manual.status, "verified");
  assert.equal(s.commissioner_manual.kind, "results");
});

test("the default User-Agent carries no personal or project details", () => {
  const ua = cfg.sources.defaults.user_agent;
  assert.doesNotMatch(ua, /@|github\.com|https?:/i);
});

test("a blocked source must say BLOCKED and why", () => {
  const c = clone();
  c.sources.sources.kalshi.tos_note = "Not allowed.";
  assert.ok(has(errorsOf(c), /kalshi" is blocked but its tos_note does not say BLOCKED/));
});

/* ================================================================ schema lib */

test("unknown keys are errors, because a typo would silently disable a rule", () => {
  const r = validate(S.object({ cap: S.number() }), { cap: 60, capp: 100 });
  assert.equal(r.ok, false);
  assert.match(r.errors[0].message, /did you mean one of: cap/);
});

test("missing keys, array indices and every error are reported by path", () => {
  assert.equal(validate(S.object({ a: S.object({ b: S.number() }) }), { a: {} }).errors[0].path, "a.b");
  assert.equal(validate(S.array(S.number()), [1, "two", 3]).errors[0].path, "[1]");
  assert.equal(validate(S.object({ a: S.number(), b: S.number() }), { a: "x", b: "y" }).errors.length, 2);
});

test("nullable is distinct from optional, and dates reject a timezone suffix", () => {
  const schema = S.object({ c: S.nullable(S.string()) });
  assert.equal(validate(schema, { c: null }).ok, true);
  assert.equal(validate(schema, {}).ok, false);
  assert.equal(validate(S.date(), "2026-12-11").ok, true);
  assert.equal(validate(S.date(), "2026-12-11T18:00:00Z").ok, false);
  assert.equal(validate(S.date({ withTime: true }), "2026-12-11").ok, false);
});

test("formatErrors produces something a human can act on", () => {
  const text = formatErrors(validate(S.object({ cap: S.number() }), { cap: "sixty" }, { label: "config/scoring.yml" }));
  assert.match(text, /config\/scoring\.yml/);
  assert.match(text, /"sixty"/);
});

test("schema modules export their cross-checks", () => {
  for (const mod of [leagueSchema, scoringSchema, sourcesSchema]) {
    assert.equal(typeof mod.crossChecks, "function");
    assert.equal(typeof mod.schema.validate, "function");
  }
});

/* ================================================================ league/results.yml contests */

test("validateLeagueRecords checks results.yml contests against the pledged totals and the First Ballot's lock", async () => {
  const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { validateLeagueRecords } = await import("../../scripts/00_validate_config.mjs");
  const dir = mkdtempSync(join(tmpdir(), "sd-results-"));
  try {
    writeFileSync(join(dir, "overrides.yml"), ["meta:", "  version: 1.0.0", "overrides: []", ""].join("\n"));
    const contest = (id, date, n) => [
      `  - id: ${id}`, "    party: R", "    label: fixture contest", `    date: ${date}`, "    source: \"fixture: party release\"",
      "    revisions:", `      - recorded_at: ${date}T23:00`, "        recorded_by: the-chair", `        delegates: { R-ZZBRAVO: ${n} }`,
    ].join("\n");
    const write = (...cs) => writeFileSync(join(dir, "results.yml"), [["meta:", "  version: 1.0.0", "nominees: []", "contests:", ...cs].join("\n"), ""].join("\n"));
    const opts = { dir, parties: cfg.league.parties, delegates: { R: { pledged: 10 } }, firstLockDate: "2026-12-11" };
    write(contest("rep-zz-a", "2027-01-10", 6), contest("rep-zz-b", "2027-01-17", 5));
    assert.ok(validateLeagueRecords(opts).errors.some((e) => /party R: the contests' latest revisions hand out 11 pledged delegates, more than the 10/.test(e)));
    write(contest("rep-zz-early", "2026-12-01", 2));
    const early = validateLeagueRecords(opts);
    assert.deepEqual(early.errors, []);
    assert.ok(early.warnings.some((w) => /rep-zz-early .* pays nobody/.test(w)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
