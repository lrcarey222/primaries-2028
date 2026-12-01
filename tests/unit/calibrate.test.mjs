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

/* --------------------------------------------------------------------------
   Synthetic contests and delegate dividends (scripts/lib/simulate_contests.js).
   The payout itself is the real scorer's; these tests check the simulation
   feeds it honest, schema-valid records.
   -------------------------------------------------------------------------- */
import { allocate, contestSchedule, simulateContests, contestsKnownAt, contestEvents, withContestEvents, earlyCounts } from "../../scripts/lib/simulate_contests.js";
import { makeWorld } from "../../scripts/lib/simulate.js";
import { buildBallots, buildEvents } from "../../lib/calendar.js";
import { validate } from "../../lib/schema.js";
import * as resultsSchema from "../../config/schema/results.schema.js";
import { resultsContext } from "../../scripts/lib/league.js";

const calendar = buildBallots(cfg.league.calendar);

test("allocate: proportional among the viable, by largest remainder, every delegate handed out", () => {
  const out = allocate({ total: 10, votes: [["D-ZZALPHA", 5], ["D-ZZBRAVO", 3], ["D-ZZCHARLIE", 1.9], ["D-ZZDELTA", 0.1]], viability: 0.15 });
  assert.deepEqual(out, { "D-ZZALPHA": 5, "D-ZZBRAVO": 3, "D-ZZCHARLIE": 2, "D-ZZDELTA": 0 });
  assert.equal(Object.values(out).reduce((a, b) => a + b, 0), 10);
  // The leader always qualifies, even under the threshold.
  assert.deepEqual(allocate({ total: 3, votes: [["R-ZZALPHA", 1], ["R-ZZBRAVO", 1], ["R-ZZCHARLIE", 1]], viability: 0.5 }),
    { "R-ZZALPHA": 3, "R-ZZBRAVO": 0, "R-ZZCHARLIE": 0 });
});

test("allocate: winner-take-all at or above the share, proportional below it", () => {
  assert.deepEqual(allocate({ total: 50, votes: [["R-ZZALPHA", 6], ["R-ZZBRAVO", 4]], winnerTakeAll: 0.5 }), { "R-ZZALPHA": 50, "R-ZZBRAVO": 0 });
  assert.deepEqual(allocate({ total: 50, votes: [["R-ZZALPHA", 4], ["R-ZZBRAVO", 4], ["R-ZZCHARLIE", 2]], winnerTakeAll: 0.5 }),
    { "R-ZZALPHA": 20, "R-ZZBRAVO": 20, "R-ZZCHARLIE": 10 });
  assert.deepEqual(allocate({ total: 0, votes: [["R-ZZALPHA", 1]] }), { "R-ZZALPHA": 0 });
});

test("the contest schedule sits between the configured ballots and never exceeds a party's pledged total", () => {
  const sched = contestSchedule({ cfg, calendar });
  const first = calendar[0].lock_date;
  assert.ok(sched.length > 0);
  for (const p of cfg.league.parties) {
    const mine = sched.filter((c) => c.party === p);
    assert.equal(mine.length, cfg.scoring.calibration.simulation.contests.schedule[p].length);
    assert.ok(mine.reduce((a, c) => a + c.total, 0) <= cfg.league.delegates[p].pledged);
    assert.deepEqual(mine.map((c) => c.date), [...mine.map((c) => c.date)].sort(), "numbered in date order");
  }
  for (const c of sched) assert.ok(c.date > first, `${c.id} is after the First Ballot's lock, so somebody holds it`);
  assert.equal(new Set(sched.map((c) => c.id)).size, sched.length);
  const bad = { ...cfg, scoring: { ...cfg.scoring, calibration: { ...cfg.scoring.calibration, simulation: { ...cfg.scoring.calibration.simulation,
    contests: { ...cfg.scoring.calibration.simulation.contests, schedule: { D: [{ after_ballot: 99, days: 1, share: 0.1 }] } } } } } };
  assert.throws(() => contestSchedule({ cfg: bad, calendar }), /after_ballot 99/);
});

test("simulated contests are valid league/results.yml records, deterministic, and favour the market leader", () => {
  const world = makeWorld({ cfg, calendar, seed: "test-contests" });
  const contests = simulateContests({ cfg, calendar, world, seed: "test-contests" });
  assert.deepEqual(simulateContests({ cfg, calendar, world, seed: "test-contests" }), contests);
  const doc = { meta: { version: "1.0.0" }, nominees: [], contests };
  assert.deepEqual(validate(resultsSchema.schema, doc).errors, []);
  // The simulated schedule is synthetic: it is not config's calendar.events and
  // lumps a Super Tuesday into one contest, so the plausibility warnings that
  // compare against the real calendar and contest sizes are left out here.
  const checks = resultsSchema.crossChecks(doc, { ...resultsContext(cfg), events: null, plausibility: null });
  assert.deepEqual(checks.errors, []);
  assert.deepEqual(checks.warnings, []);
  // Against the synthetic events they name (as the scorer sees them), every link
  // resolves: no error, and no "matches no contest" or "forgot to link" warning.
  const linked = resultsSchema.crossChecks(doc, { ...resultsContext(withContestEvents({ cfg, calendar })), plausibility: null });
  assert.deepEqual(linked.errors, []);
  assert.deepEqual(linked.warnings, []);
  for (const c of contests) for (const r of c.revisions) {
    assert.ok(Number.isInteger(r.contest_delegates) && r.contest_delegates >= 1, `${c.id} records contest_delegates`);
    assert.ok(Object.values(r.delegates).reduce((a, n) => a + n, 0) <= r.contest_delegates);
  }
  assert.ok(contests.some((c) => c.revisions.length > 1), "some contests are revised on certification");
  // The leader of the world on contest day wins the most delegates more often than not.
  let leaderTop = 0;
  for (const c of contests) {
    const i = world.days.indexOf(c.date);
    const t = i < 0 ? world.days.length - 1 : i; // after the world's last day: its last prices
    const field = world.candidates.filter((x) => x.party === c.party && x.enter <= t && (x.exit === null || x.exit > t));
    const leader = field.sort((a, b) => world.prices.get(b.id)[t] - world.prices.get(a.id)[t])[0].id;
    const d = c.revisions[0].delegates;
    const top = Object.keys(d).sort((a, b) => d[b] - d[a])[0];
    if (top === leader) leaderTop++;
  }
  assert.ok(leaderTop / contests.length > 0.5, `the market leader topped ${leaderTop}/${contests.length} contests`);
});

test("the earliest contests of each party are early, as many as config/league.yml marks early, each linked to a synthetic event marked early", () => {
  const sched = contestSchedule({ cfg, calendar });
  // The early count is the configured calendar's, never a separate knob that could drift.
  const want = Object.fromEntries(cfg.league.parties.map((p) => [p,
    cfg.league.calendar.events.filter((e) => e.kind === "contest" && e.party === p && e.early === true).length]));
  assert.deepEqual(want, { D: 6, R: 1 }, "six Democratic early-window contests, one Republican (Iowa)");
  assert.deepEqual(earlyCounts(cfg), want);
  assert.equal(cfg.scoring.calibration.simulation.contests.early, undefined, "no early-count knob in config/scoring.yml");
  const events = contestEvents({ cfg, calendar });
  assert.equal(events.length, sched.length);
  for (const p of cfg.league.parties) {
    const mine = sched.filter((c) => c.party === p);
    assert.ok(want[p] >= 1, `some ${p} contest is early`);
    assert.deepEqual(mine.map((c) => c.early), mine.map((_, i) => i < want[p]), `the first ${want[p]} ${p} contests, in date order`);
  }
  for (const s of sched) {
    const e = events.find((x) => x.id === s.event);
    assert.ok(e, `${s.id} has an event`);
    assert.match(e.id, /^[a-z0-9_]+$/);
    assert.deepEqual([e.kind, e.party, e.date, e.early === true], ["contest", s.party, s.date, s.early]);
  }
  // The swapped-in calendar: early only on a party's contest, the ballots untouched.
  const swapped = withContestEvents({ cfg, calendar }).league.calendar;
  assert.equal(buildEvents(swapped).filter((e) => e.early).length, want.D + want.R);
  assert.deepEqual(buildBallots(swapped), calendar, "the ballots are untouched");
  // Swapping is idempotent: the synthetic calendar marks the same counts early.
  assert.deepEqual(earlyCounts(withContestEvents({ cfg, calendar })), want);
  // A calendar with more early D events than the schedule has D contests cannot be placed.
  const scheduled = sched.filter((c) => c.party === "D").length;
  const extra = Array.from({ length: scheduled + 1 }, (_, i) => ({
    id: `zz_early_${i}`, label: `Early contest ${i} (fictional)`, kind: "contest", party: "D", date: null, status: "tbd", early: true,
  }));
  const tooMany = { ...cfg, league: { ...cfg.league, calendar: { ...cfg.league.calendar, events: extra } } };
  assert.throws(() => contestSchedule({ cfg: tooMany, calendar }), /marks \d+ D calendar\.events early, more than the \d+ contests/);
});

test("contestsKnownAt keeps only the revisions recorded by a moment", () => {
  const contests = [
    { id: "zz-d-contest-01", party: "D", label: "x", date: "2028-01-22", source: "test", revisions: [
      { recorded_at: "2028-01-23T10:00", recorded_by: "t", delegates: { "D-ZZALPHA": 5 } },
      { recorded_at: "2028-02-06T10:00", recorded_by: "t", delegates: { "D-ZZALPHA": 4 } },
    ] },
    { id: "zz-d-contest-02", party: "D", label: "y", date: "2028-03-07", source: "test", revisions: [
      { recorded_at: "2028-03-08T10:00", recorded_by: "t", delegates: { "D-ZZALPHA": 9 } },
    ] },
  ];
  const known = contestsKnownAt(contests, "2028-02-04T23:59");
  assert.equal(known.length, 1);
  assert.equal(known[0].revisions.length, 1);
  assert.equal(contestsKnownAt(contests, "2028-02-06T10:00")[0].revisions.length, 2, "a revision recorded AT the moment is known");
  assert.equal(contests[0].revisions.length, 2, "the input is not mutated");
});

test("a synthetic season pays delegate dividends through the real scorer, at the configured rate", () => {
  const r = simulateSeason({ cfg, seed: "test-season:0", managers: 8 });
  assert.deepEqual(r.scoring_errors, [], "no scoring error (the sealed-ballot guard included)");
  assert.ok(r.contests > 0);
  assert.ok(r.dividends > 0, "stakes held over contests were paid");
  assert.ok(r.nominee_dividends <= r.dividends + 1e-9);
  assert.ok(r.early_contests > 0);
  assert.ok(r.early_bonus > 0 && r.early_bonus < r.dividends, "the early contests paid an early-state bonus, on top of the delegate dividends");
  const none = { ...cfg, scoring: { ...cfg.scoring, results: { ...cfg.scoring.results, delegate_payout: 0, early_state_bonus: 0 } } };
  const zero = simulateSeason({ cfg: none, seed: "test-season:0", managers: 8 });
  assert.equal(zero.dividends, 0, "delegate_payout 0 and early_state_bonus 0 pay nothing: the rates come from config, through scoreSeason");
  assert.deepEqual(zero.scoring_errors, []);
  // With only the bonus left, every dividend is early-state bonus.
  const bonusOnly = simulateSeason({ cfg: { ...cfg, scoring: { ...cfg.scoring, results: { ...cfg.scoring.results, delegate_payout: 0 } } }, seed: "test-season:0", managers: 8 });
  assert.deepEqual(bonusOnly.scoring_errors, []);
  assert.ok(bonusOnly.dividends > 0);
  assert.ok(Math.abs(bonusOnly.early_bonus - bonusOnly.dividends) < 0.01, `${bonusOnly.early_bonus} vs ${bonusOnly.dividends}`);
});

test("earlyBonusTotal takes each stake's early component in force from its latest row", async () => {
  const { earlyBonusTotal } = await import("../../scripts/05_calibrate.mjs");
  const row = (kind, early, value) => ({ kind, manager: "m1", candidate: "D-ZZALPHA", lot_ballot: 2, value,
    inputs: { contest: "zz-d-contest-01", lot_id: "L1", early_component: early } });
  // Credited with an early part of 3.00, then a certification lowers it to 2.50.
  assert.equal(earlyBonusTotal([row("dividend", 3, 3.4), row("dividend_adjustment", 2.5, -0.55)]), 2.5);
  assert.equal(earlyBonusTotal([]), 0);
});

test("the early-state bonus recommendation names early_state_bonus in the right direction", () => {
  const high = recommend({ targets: [{ key: "early_bonus_share_of_final_wealth", known: true, pass: false, value: 0.3, min: 0.02, max: 0.15 }], extras: {}, cfg });
  assert.ok(high.some((l) => /lower results\.early_state_bonus/.test(l)));
  const low = recommend({ targets: [{ key: "early_bonus_share_of_final_wealth", known: true, pass: false, value: 0.001, min: 0.02, max: 0.15 }], extras: {}, cfg });
  assert.ok(low.some((l) => /raise results\.early_state_bonus/.test(l)));
});

test("the dividend recommendation names delegate_payout in the right direction", () => {
  const high = recommend({ targets: [{ key: "dividend_share_of_final_wealth", known: true, pass: false, value: 0.5, min: 0.08, max: 0.35 }], extras: {}, cfg });
  assert.ok(high.some((l) => /lower results\.delegate_payout/.test(l)));
  const low = recommend({ targets: [{ key: "dividend_share_of_final_wealth", known: true, pass: false, value: 0.01, min: 0.08, max: 0.35 }], extras: {}, cfg });
  assert.ok(low.some((l) => /raise results\.delegate_payout/.test(l)));
});
