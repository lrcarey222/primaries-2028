/* The configs and their validators (docs/design.md sections 13, 18 and 21).
   Every cross-check in config/schema/*.js has a test here that breaks it on
   purpose and expects the validator to say so.

   validateAll below composes the schema modules exactly as
   scripts/00_validate_config.mjs does (shape first, cross-checks only when every
   file is well shaped), so these tests exercise the schemas without depending on
   the validator script. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { loadConfigs, paths } from "../../scripts/lib/io.js";
import { validate, S, formatErrors } from "../../lib/schema.js";
import * as leagueSchema from "../../config/schema/league.schema.js";
import * as scoringSchema from "../../config/schema/scoring.schema.js";
import * as sourcesSchema from "../../config/schema/sources.schema.js";
import * as firebaseSchema from "../../config/schema/firebase.schema.js";
import { supplyCheck } from "../../lib/rosters.js";

const cfg = loadConfigs();
const NO_ARTEFACTS = { hasDraftPool: false, hasPriceLocks: false, hasResults: false };

function validateAll(c, artefacts = NO_ARTEFACTS) {
  const errors = [];
  const warnings = [];
  const files = [
    { name: "config/league.yml", data: c.league, mod: leagueSchema, context: artefacts },
    { name: "config/scoring.yml", data: c.scoring, mod: scoringSchema, context: { league: c.league } },
    { name: "config/sources.yml", data: c.sources, mod: sourcesSchema, context: { scoring: c.scoring } },
    { name: "config/firebase.yml", data: c.firebase, mod: firebaseSchema, context: {} },
  ];
  let shapesOk = true;
  for (const f of files) {
    const r = validate(f.mod.schema, f.data, { label: f.name });
    if (!r.ok) {
      shapesOk = false;
      errors.push(...r.errors.map((e) => `${f.name}: ${e.path || "(root)"} ${e.message}`));
    }
  }
  if (shapesOk) {
    for (const f of files) {
      const x = f.mod.crossChecks(f.data, f.context);
      errors.push(...x.errors.map((m) => `${f.name}: ${m}`));
      warnings.push(...x.warnings.map((m) => `${f.name}: ${m}`));
    }
  }
  return { errors, warnings };
}

const clone = () => structuredClone(cfg);
const errorsOf = (c, artefacts = NO_ARTEFACTS) => validateAll(c, artefacts).errors;
const warningsOf = (c, artefacts = NO_ARTEFACTS) => validateAll(c, artefacts).warnings;
const has = (list, re) => list.some((e) => re.test(e));
const day = (d) => (d instanceof Date ? d.toISOString().slice(0, 10) : String(d));

/* ================================================================ committed */

test("the committed configs are valid", () => {
  assert.deepEqual(validateAll(cfg).errors, []);
});

test("the configs carry the design's defaults (section 21 key map)", () => {
  const s = cfg.scoring;
  assert.deepEqual(
    [s.market.window_days, s.market.min_valid_days, s.market.trim, s.market.price_precision, s.market.crosscheck_abs, s.market.crosscheck_rel],
    [7, 4, 1, 0.001, 0.02, 0.25],
    "the reference-price recipe is unchanged",
  );
  assert.deepEqual([s.pool.min_listing_age_days, s.pool.spread_abs, s.pool.spread_rel, s.pool.min_volume], [14, 0.01, 0.5, 10000]);
  for (const k of ["pool_floor", "party_slot_floor"]) assert.equal(k in s.pool, false, `pool.${k}: there is no price floor on the pool (the Chair, 2026-12-07)`);
  assert.deepEqual(s.points, { scale: 10000, precision: 1 }, "whole points: a 0.003 move is 30 (the Chair, 2026-12-08)");
  assert.deepEqual([s.draft.budget, s.draft.min_bid_floor], [100, 1], "a $100 auction budget; every minimum bid at least $1");
  assert.equal(s.draft.min_bid_fraction, 0.75, "a minimum bid is 75% of the price in dollars (the Chair, 2026-12-08)");
  assert.match(s.draft.note, /Favourites are usually worth bidding well above their minimum/);
  assert.match(s.draft.note, /only a few percent of each party's chances/);
  assert.deepEqual(Object.keys(s.waivers).sort(), ["max_claims", "tiebreak_seed"], "FAAB is the unspent draft money: no separate budget, no fixed minimum bid, no slot swaps");
  assert.equal(s.waivers.max_claims, 10);
  assert.equal(typeof s.waivers.tiebreak_seed, "string");
  assert.deepEqual(s.trades, { max_per_side: 4 });
  assert.equal(s.h2h.win_bonus, 260, "the calibrated default, 2.6 on the old scale x 100 (docs/design.md section 10)");
  const halves = s.h2h.win_bonus / (2 * s.points.precision);
  assert.ok(Math.abs(halves - Math.round(halves)) < 1e-9, "a multiple of 2 x the precision, so a tie splits exactly");
  assert.deepEqual(s.endgame.settlement_prices, { nominee: 1.0, others: 0.0 });
  assert.deepEqual([s.results.delegate_payout, s.results.early_state_bonus], [0.5, 0.05]);
  assert.equal(s.rulebook.max_words, 600);
  assert.equal(s.news.scored, false);
  const t = s.calibration.targets;
  assert.equal("draft_slot_fairness" in t, false, "the snake-era target is gone");
  assert.deepEqual(t.nomination_seat_fairness, { max: 0.04 });
  assert.deepEqual(t.idle_team_win_share, { max_ratio_to_fair: 1.0 });
  assert.deepEqual(t.strategy_worst_gap, { report_only: true });
  assert.equal(s.meta.tuned, true, "the auction-format calibration (2026-12-08, 2000 seasons, 8 teams, both rooms) passed every pass/fail target");
  assert.deepEqual(s.calibration.targets.h2h_share_of_spread, { min: 0.15, max: 0.25 });

  const l = cfg.league;
  assert.equal(l.league.name, "Superdelegates");
  assert.equal(l.league.commissioner_title, "the Chair");
  assert.deepEqual(l.teams, { min: 6, max: 8, expected: 8 });
  assert.deepEqual(l.parties, ["D", "R"]);
  assert.deepEqual([l.delegates.D.pledged, l.delegates.R.pledged], [3949, 2429]); // 2024 figures until the Chair confirms 2028's
  assert.deepEqual(l.roster, { max: 8, min_per_party: 1 }, "up to 8 candidates, no slots, at least one of each party");
  const c = l.calendar;
  assert.equal(c.timezone, "America/New_York");
  assert.equal(c.lock_weekday, "friday");
  assert.deepEqual([day(c.draft.pool_lock), c.draft.signup_deadline, c.draft.held_by, c.draft.status],
    ["2027-01-01", "2027-01-01T21:00", "2027-01-07T21:00", "proposed"]);
  assert.deepEqual([day(c.weeks.first_lock), c.weeks.every_days, c.weeks.claim_time, day(c.weeks.last_lock), c.weeks.status],
    ["2027-01-08", 7, "21:00", "2028-09-29", "proposed"]);
  assert.equal(day(c.trade_deadline), "2028-03-03");
});

test("the redraft blocks are gone, and would be rejected if they came back", () => {
  for (const k of ["auction", "economy"]) assert.equal(k in cfg.scoring, false, `scoring.${k}`);
  for (const k of ["presumptive_threshold", "settlement_payout"]) assert.equal(k in cfg.scoring.endgame, false, `endgame.${k}`);
  for (const k of ["managers", "holdings", "cards"]) assert.equal(k in cfg.league, false, `league.yml ${k}`);
  assert.equal("ballots" in cfg.league.calendar, false);

  let c = clone();
  c.scoring.auction = { lot_contracts: 100, bid_tick: 0.1 };
  assert.ok(has(errorsOf(c), /auction is not a recognised key/));
  c = clone();
  c.scoring.endgame.presumptive_threshold = 0.9;
  assert.ok(has(errorsOf(c), /endgame\.presumptive_threshold is not a recognised key/));
  c = clone();
  c.league.holdings = { min: 2, max: 3, party_min: 1 };
  assert.ok(has(errorsOf(c), /holdings is not a recognised key/));
  c = clone();
  c.league.calendar.ballots = [];
  assert.ok(has(errorsOf(c), /calendar\.ballots is not a recognised key/));
  c = clone();
  c.scoring.ledger_a = {};
  assert.ok(has(errorsOf(c), /ledger_a is not a recognised key/), "the midterms blocks stay gone too");
});

test("no team is named in config — the league is configured by shape", () => {
  assert.deepEqual(Object.keys(cfg.league.teams).sort(), ["expected", "max", "min"]);
});

test("the league schema derives the season: 91 locks, rosters of up to 8 with one of each party", () => {
  const x = leagueSchema.crossChecks(cfg.league, NO_ARTEFACTS);
  assert.equal(x.derived.weeks[0].lock_date, "2027-01-08");
  assert.equal(x.derived.weeks.at(-1).lock_date, "2028-09-29");
  assert.equal(x.derived.weeks.length, 91);
  assert.equal(x.derived.draft.pool_lock_date, "2027-01-01");
  assert.equal(x.derived.roster_max, 8);
  assert.equal(x.derived.min_per_party, 1);
});

/* ================================================================ league.yml: teams and rosters */

test("an inverted team range, or an expected count outside it, is caught", () => {
  let c = clone();
  c.league.teams.min = 15;
  assert.ok(has(errorsOf(c), /teams\.min \(15\) exceeds teams\.max \(8\)/));
  c = clone();
  c.league.teams.expected = 10;
  assert.ok(has(errorsOf(c), /teams\.expected \(10\) falls outside the 6–8 range/));
  c = clone();
  c.league.teams.min = 1;
  assert.ok(has(errorsOf(c), /teams\.min must be >= 2/));
});

test("roster: a whole-number maximum that holds the party minimum; the slots cannot come back", () => {
  let c = clone();
  c.league.roster.max = 1;
  assert.ok(has(errorsOf(c), /roster\.max \(1\) cannot hold roster\.min_per_party \(1\) of each of the 2 parties/));
  c = clone();
  c.league.roster.min_per_party = 0;
  assert.ok(has(errorsOf(c), /roster\.min_per_party must be >= 1/));
  c = clone();
  c.league.roster.max = 7.5;
  assert.ok(has(errorsOf(c), /roster\.max must be an integer/));
  c = clone();
  c.league.roster.slots = [{ slot: "FLEX", accepts: ["D", "R"], count: 2, entry_floor: false }];
  assert.ok(has(errorsOf(c), /roster\.slots is not a recognised key/), "the slots are gone (the Chair, 2026-12-07)");
  c = clone();
  c.scoring.pool.party_slot_floor = 0.01;
  assert.ok(has(errorsOf(c), /pool\.party_slot_floor is not a recognised key/), "the party-slot floor is gone");
  c = clone();
  c.scoring.waivers.max_swaps = 2;
  assert.ok(has(errorsOf(c), /waivers\.max_swaps is not a recognised key/), "slot swaps are gone");
  c = clone();
  c.scoring.waivers.faab_budget = 100;
  assert.ok(has(errorsOf(c), /waivers\.faab_budget is not a recognised key/), "FAAB is the unspent draft money");
});

test("trades.max_per_side above roster.max can never bind, and warns", () => {
  const c = clone();
  c.scoring.trades.max_per_side = 9;
  assert.deepEqual(errorsOf(c), []);
  assert.ok(has(warningsOf(c), /trades\.max_per_side \(9\) exceeds roster\.max \(8\)/));
});

/* ================================================================ league.yml: calendar */

test("the trade deadline must be a lock day, and not lock 0", () => {
  let c = clone();
  c.league.calendar.trade_deadline = "2028-03-04";
  assert.ok(has(errorsOf(c), /trade_deadline 2028-03-04 is not a lock day/));
  c = clone();
  c.league.calendar.trade_deadline = "2027-01-08";
  assert.ok(has(errorsOf(c), /trade_deadline 2027-01-08 is lock 0/));
});

test("a claim deadline after its lock is caught (it could buy a decided contest)", () => {
  const c = clone();
  c.league.calendar.weeks.moves = [{ lock: 5, price_lock: "2027-02-12", claim_deadline: "2027-02-13T09:00" }];
  assert.ok(has(errorsOf(c), /lock 5 \(2027-02-12\): claim deadline 2027-02-13T09:00 is after the lock/));
});

test("a move naming no scheduled lock is caught", () => {
  const c = clone();
  c.league.calendar.weeks.moves = [{ lock: 400, price_lock: "2027-02-12" }];
  assert.ok(has(errorsOf(c), /calendar could not be derived: .*names lock 400/));
});

test("more locks than the two-digit file tag holds is caught", () => {
  const c = clone();
  c.league.calendar.weeks.last_lock = "2029-12-28";
  assert.ok(has(errorsOf(c), /file tags hold at most lock 99/));
});

test("the draft window must run signup, pool lock, draft, all before lock 0", () => {
  let c = clone();
  c.league.calendar.draft.held_by = "2027-01-09T12:00";
  assert.ok(has(errorsOf(c), /held_by 2027-01-09T12:00 is not before lock 0/));
  c = clone();
  c.league.calendar.draft.signup_deadline = "2027-01-02T09:00";
  assert.ok(has(errorsOf(c), /signup_deadline 2027-01-02T09:00 is after the draft-pool lock/));
  c = clone();
  c.league.calendar.draft.pool_lock = "2027-01-08";
  assert.ok(has(errorsOf(c), /pool_lock 2027-01-08 is not before lock 0/));
});

test("a lock off the configured weekday warns; a malformed calendar is caught by shape", () => {
  let c = clone();
  c.league.calendar.weeks.moves = [{ lock: 51, price_lock: "2027-12-30" }];
  const r = validateAll(c);
  assert.deepEqual(r.errors, []);
  assert.ok(has(r.warnings, /lock 51 \(2027-12-30\) is a thursday, not a friday \(moved\)/));
  c = clone();
  c.league.calendar.weeks.every_days = 0;
  assert.ok(has(errorsOf(c), /calendar\.weeks\.every_days must be >= 1/));
  c = clone();
  c.league.calendar.weeks.claim_time = "9pm";
  assert.ok(has(errorsOf(c), /calendar\.weeks\.claim_time must match/));
  c = clone();
  c.league.calendar.weeks.status = "maybe";
  assert.ok(has(errorsOf(c), /calendar\.weeks\.status must be one of: proposed, confirmed/));
});

test("a convention the calendar does not reach past warns", () => {
  const c = clone();
  c.league.calendar.weeks.last_lock = "2028-08-04";
  assert.ok(has(warningsOf(c), /dnc_convention ends 2028-08-10, on or after the last lock \(2028-08-04\)/));
});

test("an undated event must be tbd, event ids are unique, early only on a one-party contest", () => {
  let c = clone();
  c.league.calendar.events.find((e) => e.id === "gop_iowa").status = "confirmed";
  assert.ok(has(errorsOf(c), /gop_iowa has no date but status "confirmed"/));
  c = clone();
  c.league.calendar.events[1].id = c.league.calendar.events[0].id;
  assert.ok(has(errorsOf(c), /duplicate ids/));
  c = clone();
  c.league.calendar.events.find((e) => e.id === "dnc_convention").early = true;
  assert.ok(has(errorsOf(c), /dnc_convention is a convention; only a contest can be marked early/));
  c = clone();
  c.league.calendar.events.find((e) => e.id === "super_tuesday").early = true;
  assert.ok(has(errorsOf(c), /super_tuesday is marked early but has no party/));
});

test("STATUS GATES — drafting needs the draft pool, active a weekly lock, settled the results", () => {
  let c = clone();
  c.league.league.status = "drafting";
  assert.ok(has(errorsOf(c), /"drafting" but league\/prices\/draft\.yml does not exist/));
  assert.deepEqual(errorsOf(c, { ...NO_ARTEFACTS, hasDraftPool: true }), []);
  c = clone();
  c.league.league.status = "active";
  assert.ok(has(errorsOf(c), /"active" but no league\/prices\/week-NN\.yml exists/));
  assert.deepEqual(errorsOf(c, { ...NO_ARTEFACTS, hasPriceLocks: true }), []);
  c = clone();
  c.league.league.status = "settled";
  assert.ok(has(errorsOf(c, { ...NO_ARTEFACTS, hasPriceLocks: true }), /league\/results\.yml does not exist/));
  c = clone();
  c.league.league.status = "settling";
  assert.ok(has(errorsOf(c), /status must be one of: setup, drafting, active, settled/));
  c = clone();
  assert.ok(has(warningsOf(c, { ...NO_ARTEFACTS, hasDraftPool: true }), /advance the status to "drafting"/));
  assert.ok(has(warningsOf(c, { ...NO_ARTEFACTS, hasPriceLocks: true }), /advance the status to "active"/));
});

test("every party needs a pledged-delegate total", () => {
  const c = clone();
  delete c.league.delegates.R;
  assert.ok(has(errorsOf(c), /delegates has no entry for party R/));
});

/* ================================================================ scoring.yml */

test("a percentage where a probability belongs is rejected", () => {
  let c = clone();
  c.scoring.endgame.settlement_prices.nominee = 100;
  assert.ok(has(errorsOf(c), /endgame\.settlement_prices\.nominee must be a proportion between 0 and 1/));
  c = clone();
  c.scoring.results.delegate_payout = 50;
  assert.ok(has(errorsOf(c), /results\.delegate_payout must be a proportion/));
});

test("H2H: the bonus must split exactly on a tie (a multiple of 2 x points.precision)", () => {
  let c = clone();
  c.scoring.h2h.win_bonus = 255;
  assert.ok(has(errorsOf(c), /h2h\.win_bonus \(255\) is not a whole multiple of 2 x points\.precision \(2\)/));
  for (const ok of [200, 240, 300]) {
    c = clone();
    c.scoring.h2h.win_bonus = ok;
    assert.deepEqual(errorsOf(c), [], String(ok));
  }
  c = clone();
  c.scoring.points.precision = 100;
  assert.ok(has(errorsOf(c), /not a whole multiple of 2 x points\.precision \(200\)/));
  c = clone();
  c.scoring.h2h.win_bonus = 0;
  assert.ok(has(warningsOf(c), /h2h\.win_bonus is 0/));
});

test("DRAFT: whole dollars, a $1-or-more floor the budget can pay for one of each party, a price grid that divides 1", () => {
  let c = clone();
  c.scoring.draft.budget = 99.5;
  assert.ok(has(errorsOf(c), /draft\.budget must be an integer/));
  c = clone();
  c.scoring.draft.min_bid_floor = 0;
  assert.ok(has(errorsOf(c), /draft\.min_bid_floor must be >= 1/), "nobody is free: the floor is at least a dollar");
  c = clone();
  c.scoring.draft.min_bid_floor = 101;
  assert.ok(has(errorsOf(c), /draft\.min_bid_floor \(101\) exceeds draft\.budget \(100\)/));
  c = clone();
  c.scoring.draft.min_bid_floor = 60;
  assert.ok(has(errorsOf(c), /draft\.budget \(100\) cannot buy roster\.min_per_party of each party at draft\.min_bid_floor \(60\)/));
  c = clone();
  c.scoring.market.price_precision = 0.003;
  assert.ok(has(errorsOf(c), /price_precision \(0\.003\) must divide 1/));
  c = clone();
  c.scoring.draft.min_bid_fraction = 0;
  assert.ok(has(errorsOf(c), /draft\.min_bid_fraction \(0\) must be above 0/), "a fraction of 0 would price everyone at the floor");
  c = clone();
  c.scoring.draft.min_bid_fraction = 1.2;
  assert.ok(has(errorsOf(c), /draft\.min_bid_fraction must be <= 1/), "a minimum bid above the price in dollars is refused");
  c = clone();
  delete c.scoring.draft.min_bid_fraction;
  assert.ok(errorsOf(c).some((e) => /min_bid_fraction/.test(e)), "the fraction is required");
  for (const ok of [0.5, 1]) {
    c = clone();
    c.scoring.draft.min_bid_fraction = ok;
    assert.deepEqual(errorsOf(c), [], String(ok));
  }
  c = clone();
  c.scoring.waivers.max_claims = 0;
  assert.ok(has(errorsOf(c), /waivers\.max_claims must be >= 1/));
});

test("points: a positive scale and precision", () => {
  const c = clone();
  c.scoring.points.scale = 0;
  assert.ok(has(errorsOf(c), /points\.scale must be positive/));
});

test("settlement must reward the nominee; anything but 1/0 warns", () => {
  let c = clone();
  c.scoring.endgame.settlement_prices = { nominee: 0.4, others: 0.5 };
  assert.ok(has(errorsOf(c), /settlement_prices\.nominee \(0\.4\) must be above \.others \(0\.5\)/));
  c = clone();
  c.scoring.endgame.settlement_prices = { nominee: 0.95, others: 0.0 };
  assert.ok(has(warningsOf(c), /not 1\.0 \/ 0\.0/));
});

test("the early-state bonus above the delegate payout warns", () => {
  const c = clone();
  c.scoring.results.early_state_bonus = 0.6;
  assert.ok(has(warningsOf(c), /early_state_bonus \(0\.6\) is above results\.delegate_payout/));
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

test("a calibration target with no band, or an inverted one, is caught; an unknown bot is rejected", () => {
  let c = clone();
  c.scoring.calibration.targets.empty = {};
  c.scoring.calibration.targets.inverted = { min: 0.6, max: 0.2 };
  const errors = errorsOf(c);
  assert.ok(has(errors, /targets\.empty has no min, max or max_ratio_to_fair and is not report_only/));
  assert.ok(has(errors, /targets\.inverted\.min \(0\.6\) exceeds \.max/));
  c = clone();
  c.scoring.calibration.targets.ratio = { max_ratio_to_fair: 1.0 };
  c.scoring.calibration.targets.reported = { report_only: true };
  assert.deepEqual(errorsOf(c), [], "a ceiling relative to the fair share 1/teams, and a report-only metric, are targets too");
  c = clone();
  c.scoring.calibration.simulation.bots = ["stars", "sniper"];
  assert.ok(has(errorsOf(c), /bots\[1\] must be one of: stars, depth, balanced, hedger, idle/));
});

test("THE DRAFT POOL CAN SUPPLY teams.max: the dated field counts documented beside teams support the configured league size", () => {
  // config/league.yml documents the Polymarket field the strategy study used:
  // how many Democratic and Republican markets it listed. The supply check
  // (lib/rosters.js) needs teams x roster.min_per_party of each party (an
  // error at the draft-pool lock) and teams x roster.max in all (a warning).
  // Fictional ZZ ids stand in for the counted markets.
  const text = readFileSync(paths.config("league.yml"), "utf8");
  const m = text.match(/(\d+) Democratic and\s+#?\s*(\d+) Republican markets/);
  assert.ok(m, "config/league.yml documents the field's per-party market counts");
  const counts = { D: Number(m[1]), R: Number(m[2]) };
  const pool = [
    ...Array.from({ length: counts.D }, (_, i) => `D-ZZFIELD${i}`),
    ...Array.from({ length: counts.R }, (_, i) => `R-ZZFIELD${i}`),
  ];
  const rules = { max: cfg.league.roster.max, min_per_party: cfg.league.roster.min_per_party, parties: cfg.league.parties };
  for (const teams of [cfg.league.teams.min, cfg.league.teams.expected, cfg.league.teams.max]) {
    const r = supplyCheck({ teams, rules, pool });
    assert.equal(r.ok, true, `${teams} teams: one of each party for everyone`);
    assert.equal(r.full_rosters, true, `${teams} teams: every roster can fill to ${rules.max}`);
  }
});

/* ================================================================ sources.yml */

test("a verified source must have a dated terms check", () => {
  const c = clone();
  c.sources.sources.polymarket_clob.tos_checked = null;
  assert.ok(has(errorsOf(c), /polymarket_clob" is marked verified but tos_checked is null/));
});

test("with no verified results source, the validator says a party cannot settle (season-long wording, no Roll Call or ballots)", () => {
  const c = clone();
  for (const src of Object.values(c.sources.sources)) if (src.kind === "results") src.status = "needs_verification";
  const errors = errorsOf(c);
  assert.ok(has(errors, /no results source is verified\. A party cannot settle \(the Chair recording its nominee\) without one/));
  assert.ok(!errors.some((e) => /Roll Call|\bballot/i.test(e)), errors.join("\n"));
});

test("the scoring source must be verified and the cross-check must not be blocked", () => {
  let c = clone();
  c.sources.sources.polymarket_clob.status = "needs_verification";
  c.sources.sources.polymarket_gamma.status = "needs_verification";
  let errors = errorsOf(c);
  assert.ok(has(errors, /no verified probability source has role "scoring", so no reference price can be computed and no weekly price lock can be sealed/));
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
  assert.equal(day(s.polymarket_clob.tos_checked), "2026-11-29");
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
  assert.doesNotMatch(cfg.sources.defaults.user_agent, /@|github\.com|https?:/i);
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
  for (const mod of [leagueSchema, scoringSchema, sourcesSchema, firebaseSchema]) {
    assert.equal(typeof mod.crossChecks, "function");
    assert.equal(typeof mod.schema.validate, "function");
  }
});
