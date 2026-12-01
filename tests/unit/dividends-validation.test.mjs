/* DELEGATE DIVIDENDS — the checks around the scorer: civil-time stamps, the
   contests' plausibility warnings, contests decided while a ballot is still
   bid, the price lock's snapshot of league/results.yml, and what scripts/30
   seals (meta.dividends_in) and refuses (a stale ledger).

   Fictional ZZ ids and fixture data only. */
import { test } from "node:test";
import assert from "node:assert/strict";
import yaml from "js-yaml";
import { loadConfigs, paths } from "../../scripts/lib/io.js";
import { loadSeason, resultsContext } from "../../scripts/lib/league.js";
import { buildBallots } from "../../lib/calendar.js";
import { validate } from "../../lib/schema.js";
import { scoreSeason, dividendsIn } from "../../lib/economy.js";
import { scheduledContests } from "../../lib/hold_window.js";
import { contestSnapshot } from "../../lib/dividends.js";
import * as resultsSchema from "../../config/schema/results.schema.js";
import * as leagueSchema from "../../config/schema/league.schema.js";
import * as scoringSchema from "../../config/schema/scoring.schema.js";
import { buildBallotRecord, ledgerDrift } from "../../scripts/30_resolve_ballot.mjs";

const CFG = loadConfigs();
const CAL = buildBallots(CFG.league.calendar);
const contest = (id, party, date, revisions, extra = {}) => ({ id, party, label: `fixture contest ${id}`, date, source: "fixture: state party release", revisions, ...extra });
const rev = (recorded_at, delegates) => ({ recorded_at, recorded_by: "the-chair", delegates });
const DOC = (contests) => ({ meta: { version: "1.0.0" }, nominees: [], contests });

/* ------------------------------------------------------------ civil time */

test("recorded_at with seconds or a UTC offset is rejected (js-yaml would read it as an instant)", () => {
  const text = [
    "meta: { version: 1.0.0 }",
    "nominees: []",
    "contests:",
    "  - id: dem-zz-offset",
    "    party: D",
    "    label: fixture",
    "    date: 2028-03-03",
    "    source: fixture source",
    "    revisions:",
    "      - recorded_at: 2028-03-03T22:00:00-05:00",
    "        recorded_by: the-chair",
    "        delegates: { D-ZZALPHA: 10 }",
  ].join("\n");
  const doc = yaml.load(text);
  assert.ok(doc.contests[0].revisions[0].recorded_at instanceof Date, "js-yaml turns it into an instant");
  const r = validate(resultsSchema.schema, doc);
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => /contests\[0\]\.revisions\[0\]\.recorded_at/.test(e.path) && /no seconds and no timezone offset/.test(e.message)),
    JSON.stringify(r.errors));
  // The documented forms still pass: a bare date (a Date at UTC midnight) and HH:MM (a string).
  const ok = yaml.load(text.replace("2028-03-03T22:00:00-05:00", "2028-03-03T22:00"));
  assert.equal(validate(resultsSchema.schema, ok).ok, true, JSON.stringify(validate(resultsSchema.schema, ok).errors));
  // A date-only field holding a timestamp with a time is rejected too.
  const timed = yaml.load(text.replace("date: 2028-03-03", "date: 2028-03-03T10:00:00Z").replace("2028-03-03T22:00:00-05:00", "2028-03-04T10:00"));
  assert.equal(validate(resultsSchema.schema, timed).ok, false);
});

/* ------------------------------------------------------------ plausibility */

test("plausibility warnings: a typo id, a date on no scheduled contest, a late stamp, an oversized count, a duplicate", () => {
  const ctx = {
    ...resultsContext(CFG),
    pool: ["D-ZZALPHA", "D-ZZCHARLIE", "R-ZZBRAVO"],
  };
  const clean = DOC([contest("dem-zz-nh", "D", "2028-02-08", [{ ...rev("2028-02-09T10:00", { "D-ZZALPHA": 12, "D-ZZCHARLIE": 8 }), contest_delegates: 20 }],
    { event: "dem_new_hampshire" })]);
  assert.deepEqual(resultsSchema.crossChecks(clean, ctx), { errors: [], warnings: [] }, "a dated, sized, pooled contest is quiet");

  const warn = (contests) => resultsSchema.crossChecks(DOC(contests), ctx).warnings.join("\n");
  assert.match(warn([contest("dem-zz-nh", "D", "2028-02-08", [rev("2028-02-09T10:00", { "D-ZZALPA": 12 })])]),
    /D-ZZALPA is not in the candidate pool .* a typo\?/);
  assert.match(warn([contest("dem-zz-nh", "D", "2027-02-08", [rev("2027-02-09T10:00", { "D-ZZALPHA": 12 })])]),
    /dated 2027-02-08, which matches no D contest in config\/league\.yml calendar\.events/);
  assert.match(warn([contest("dem-zz-nh", "D", "2028-02-08", [rev("2029-02-09T10:00", { "D-ZZALPHA": 12 })])]),
    /revision 0 is recorded 367 days after the contest .*max_record_lag_days/);
  assert.match(warn([contest("dem-zz-nh", "D", "2028-02-08", [rev("2028-02-09T10:00", { "D-ZZALPHA": 12 }), rev("2029-03-01T10:00", { "D-ZZALPHA": 11 })])]),
    /revision 1 is recorded \d+ days after revision 0/);
  assert.match(warn([contest("dem-zz-nh", "D", "2028-02-08", [rev("2028-02-09T10:00", { "D-ZZALPHA": 2400 })])]),
    /hands out 2400 of 3949 pledged D delegates, more than results\.plausibility\.max_contest_share/);
  assert.match(warn([
    contest("dem-zz-nh", "D", "2028-02-08", [rev("2028-02-09T10:00", { "D-ZZALPHA": 12 })]),
    contest("dem-zz-new-hampshire", "D", "2028-02-08", [rev("2028-02-09T11:00", { "D-ZZALPHA": 12 })]),
  ]), /dem-zz-new-hampshire and contest dem-zz-nh are both D contests on 2028-02-08 .* Both pay/);
  // Super Tuesday (party null) counts for both parties; a multi-day event counts on any of its days.
  assert.doesNotMatch(warn([contest("rep-zz-st", "R", "2028-03-07", [rev("2028-03-08T10:00", { "R-ZZBRAVO": 40 })])]), /matches no/);
});

test("the scorer warns when a credited delegate id is in no price lock or ballot record", () => {
  const loaded = loadSeason({ dir: paths.fixtures("league", "season-basic") });
  const league = {
    ...CFG.league,
    delegates: { D: { pledged: 1000, status: "proposed" }, R: { pledged: 400, status: "proposed" } },
    calendar: { ...CFG.league.calendar, ballots: CFG.league.calendar.ballots.slice(0, 4).map((b, i) => (i === 3 ? { ...b, parties: ["D", "R"] } : b)) },
  };
  const s = scoreSeason({
    scoring: { ...CFG.scoring, economy: { ...CFG.scoring.economy, starting_wealth: 60 } }, league, calendar: buildBallots(league.calendar),
    managers: loaded.managers, ballots: loaded.ballots, locks: loaded.locks, overrides: loaded.overrides, through: 2,
    contests: [contest("rep-zz-jan", "R", "2027-01-15", [rev("2027-01-16T10:00", { "R-ZZBRAVA": 4 })])],
  });
  assert.ok(s.issues.some((i) => i.level === "warning" && /contest rep-zz-jan: R-ZZBRAVA won delegates but no price lock or ballot record offers that id/.test(i.message)),
    s.issues.map((i) => i.message).join("\n"));
});

/* ------------------------------------------------------------ decided before sealing */

// A fictional calendar: a Friday lock, cards due Sunday 21:00.
const FRI = [
  { ballot: 1, label: "First Ballot", lock_date: "2028-01-07", price_lock: "2028-01-07T23:59", commit_deadline: "2028-01-09T21:00" },
  { ballot: 2, label: "Second Ballot", lock_date: "2028-02-04", price_lock: "2028-02-04T23:59", commit_deadline: "2028-02-06T21:00" },
  { ballot: 3, label: "Third Ballot", lock_date: "2028-03-03", price_lock: "2028-03-03T23:59", commit_deadline: "2028-03-05T21:00" },
];
const SATURDAY = { id: "zz_saturday", label: "Republican primary, Zed Coast (fictional)", kind: "contest", party: "R", date: "2028-02-05", status: "confirmed" };

test("a contest decided between a lock and its commit deadline: validator warns, Pledge Card marks it decided", () => {
  // The scheduled calendar (config/league.yml) check.
  const league = structuredClone(CFG.league);
  league.calendar.events = [...league.calendar.events, { ...SATURDAY, date: "2028-02-05" }];
  const ws = leagueSchema.crossChecks(league, {}).warnings.join("\n");
  assert.match(ws, /calendar\.events zz_saturday on 2028-02-05 falls between Seventh Ballot's price lock \(2028-02-04T23:59\) and its commit deadline \(2028-02-06T21:00\)/);
  assert.doesNotMatch(leagueSchema.crossChecks(CFG.league, {}).warnings.join("\n"), /falls between/, "the configured calendar has none");

  // A recorded contest.
  const doc = DOC([contest("rep-zz-coast", "R", "2028-02-05", [rev("2028-02-06T10:00", { "R-ZZBRAVO": 10 })])]);
  assert.match(resultsSchema.crossChecks(doc, { parties: ["D", "R"], ballots: FRI }).warnings.join("\n"),
    /contest rep-zz-coast on 2028-02-05 was decided between Second Ballot's price lock .* public while that ballot was bid/);

  // The Pledge Card: still in ballot 1's window (it pays those stakes), but already decided.
  const w = scheduledContests({ ballot: 1, ballots: FRI, events: [SATURDAY], party: "R", finalBallot: 3 });
  assert.deepEqual(w.contests.map((e) => [e.id, e.decided]), []);
  const w2 = scheduledContests({ ballot: 2, ballots: FRI, events: [SATURDAY], party: "R", finalBallot: 3 });
  assert.deepEqual(w2.contests.map((e) => [e.id, e.decided]), [["zz_saturday", true]]);
});

/* ------------------------------------------------------------ the price lock's snapshot */

test("the price lock seals league/results.yml's contest revisions as meta.contest_revisions", async () => {
  const saved = process.env.SKIP_LIVE_DATA;
  process.env.SKIP_LIVE_DATA = "true";
  const quiet = [console.log, console.error, console.warn];
  console.log = () => {}; console.error = () => {}; console.warn = () => {};
  try {
    const lock = await import("../../scripts/10_price_lock.mjs");
    const aliases = { meta: { version: "1.0.0" }, aliases: [] };
    const contests = [contest("dem-zz-a", "D", "2026-12-20", [rev("2026-12-21T10:00", { "D-ZZALPHA": 5 })])];
    const { record } = await lock.computePriceLock({ cfg: CFG, ballotNumber: 1, now: "2026-12-12T00:05", aliases, priorLocks: [], contests });
    assert.deepEqual(record.meta.contest_revisions, [{
      contest: "dem-zz-a", revision: 0, recorded_at: "2026-12-21T10:00", delegates: { "D-ZZALPHA": 5 }, event: null, contest_delegates: null,
    }]);
    const rendered = yaml.load(lock.renderLock(record, { fixture: true }));
    assert.deepEqual(rendered.meta.contest_revisions, record.meta.contest_revisions, "it survives the YAML round trip");
  } finally {
    [console.log, console.error, console.warn] = quiet;
    if (saved === undefined) delete process.env.SKIP_LIVE_DATA; else process.env.SKIP_LIVE_DATA = saved;
  }
});

/* ------------------------------------------------------------ scripts/30 */

test("scripts/30 seals the dividend rows of the opening wealth as meta.dividends_in", () => {
  const rows = [
    { id: "b03:m1:D-ZZALPHA:dividend:dem-zz-a", manager: "m1", candidate: "D-ZZALPHA", kind: "dividend", value: 5, inputs: { contest: "dem-zz-a", revision: 0, recorded_at: "2027-03-02T10:00" } },
    { id: "b03:m2:D-ZZECHO:dividend_adjustment:dem-zz-b", manager: "m2", candidate: "D-ZZECHO", kind: "dividend_adjustment", value: -1, inputs: { contest: "dem-zz-b", revision: 1, recorded_at: "2027-03-01T10:00", uncapped: -3 } },
    { id: "b03:m1:_:stipend", manager: "m1", candidate: "_", kind: "stipend", value: 5, inputs: {} },
  ];
  const sealed = dividendsIn(rows);
  assert.deepEqual(sealed, [
    { id: "b03:m1:D-ZZALPHA:dividend:dem-zz-a", manager: "m1", contest: "dem-zz-a", revision: 0, recorded_at: "2027-03-02T10:00", value: 5 },
    { id: "b03:m2:D-ZZECHO:dividend_adjustment:dem-zz-b", manager: "m2", contest: "dem-zz-b", revision: 1, recorded_at: "2027-03-01T10:00", value: -1, uncapped: -3 },
  ]);
  const priceDoc = {
    meta: { ballot: 3, parties: { D: { status: "open" }, R: { status: "open" } } },
    candidates: { "D-ZZALPHA": { party: "D", label: "Zara Alpha", p: 0.4, eligible: true, lots: 2, reserve: 40, flags: [] } },
  };
  const { record } = buildBallotRecord({
    ballot: CAL[2], priceDoc, priceSha: "0".repeat(64), commits: {}, reveals: {}, wealth: { m1: 70, m2: 60 }, cfg: CFG,
    resolvedAt: CAL[2].reveal_deadline, dividendsIn: sealed,
  });
  assert.deepEqual(record.meta.dividends_in, sealed);
});

test("scripts/30 refuses to seal a ballot whose ledger file is not what the season gives now (ledgerDrift)", () => {
  const season = {
    issues: [],
    steps: [{ kind: "ballot", ballot: 3, delegates: { m1: { wealth: 70 }, m2: { wealth: 61.25 } } }],
  };
  assert.deepEqual(ledgerDrift({ ledgerDoc: { wealth: { m1: 70, m2: 61.25 } }, season, ballot: 3 }), []);
  const drift = ledgerDrift({ ledgerDoc: { wealth: { m1: 70, m2: 55 } }, season, ballot: 3 });
  assert.equal(drift.length, 1);
  assert.match(drift[0], /m2: league\/ledger\/ballot-03\.yml says 55, but the season recomputed now gives 61\.25/);
  assert.match(ledgerDrift({ ledgerDoc: { wealth: { m1: 70, m2: 61.25 } }, season: { ...season, issues: [{ level: "error", message: "contest x was edited" }] }, ballot: 3 })[0],
    /^scoring: contest x was edited/);
  assert.deepEqual(ledgerDrift({ ledgerDoc: { wealth: { m1: 70, m2: { __na: true } } }, season: { ...season, steps: [{ ...season.steps[0], delegates: { m1: { wealth: 70 }, m2: { wealth: { __na: true } } } }] }, ballot: 3 }).length, 1,
    "an NA in the recompute against a number on disk is drift");
});

test("npm run validate applies the append-only rule against the price locks' snapshots", () => {
  const seen = [contest("dem-zz-a", "D", "2028-02-08", [rev("2028-02-09T10:00", { "D-ZZALPHA": 12 })])];
  const snapshots = { 7: null, 8: contestSnapshot(seen) };
  assert.deepEqual(resultsSchema.crossChecks(DOC(seen), { parties: ["D", "R"], snapshots }).errors, []);
  const appended = [contest("dem-zz-a", "D", "2028-02-08", [...seen[0].revisions, rev("2028-03-01T10:00", { "D-ZZALPHA": 11 })])];
  assert.deepEqual(resultsSchema.crossChecks(DOC(appended), { parties: ["D", "R"], snapshots }).errors, [], "appending is the correction");
  const edited = [contest("dem-zz-a", "D", "2028-02-08", [rev("2028-02-09T10:00", { "D-ZZALPHA": 13 })])];
  assert.match(resultsSchema.crossChecks(DOC(edited), { parties: ["D", "R"], snapshots }).errors.join("\n"),
    /contest dem-zz-a revision 0 has been edited since lock 8 sealed it/);
  assert.match(resultsSchema.crossChecks(DOC([]), { parties: ["D", "R"], snapshots }).errors.join("\n"),
    /contest dem-zz-a revision 0 was in league\/results\.yml when lock 8 was sealed .* gone now/);
});

/* ------------------------------------------------------------ config */

test("config: results.plausibility is validated", () => {
  assert.deepEqual(Object.keys(CFG.scoring.results.plausibility).sort(), ["max_contest_share", "max_record_lag_days"]);
  const bad = structuredClone(CFG.scoring);
  bad.results.plausibility.max_contest_share = 15;
  assert.equal(validate(scoringSchema.schema, bad).ok, false, "a percentage is rejected");
});
