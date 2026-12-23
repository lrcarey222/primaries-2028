/* DELEGATE DIVIDENDS — the checks around the scorer: civil-time stamps, the
   contests' plausibility warnings, the price lock's snapshot of
   league/results.yml, the validator's append-only rules, and ledger drift (a
   published week whose dividend rows change other than by a ruling).

   Fictional ZZ ids and fixture data only. */
import { test } from "node:test";
import assert from "node:assert/strict";
import yaml from "js-yaml";
import { loadConfigs } from "../../scripts/lib/io.js";
import { resultsContext } from "../../scripts/lib/league.js";
import { validate } from "../../lib/schema.js";
import { ledgerDrift } from "../../lib/season.js";
import { contestSnapshot } from "../../lib/dividends.js";
import * as resultsSchema from "../../config/schema/results.schema.js";
import * as scoringSchema from "../../config/schema/scoring.schema.js";
import { score, sameRosters, leagueWith } from "./season-helpers.mjs";

const CFG = loadConfigs();
const contest = (id, party, date, revisions, extra = {}) => ({ id, party, label: `fixture contest ${id}`, date, source: "fixture: state party release", revisions, ...extra });
const rev = (recorded_at, delegates) => ({ recorded_at, recorded_by: "the-chair", delegates });
const DOC = (contests) => ({ meta: { version: "1.0.0" }, nominees: [], contests });
const LEAGUE = leagueWith();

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

test("the scorer warns when a credited delegate id is in no price lock", () => {
  const s = score({ n: 2, league: LEAGUE, contests: [contest("rep-zz-jan", "R", "2027-01-15", [rev("2027-01-16T10:00", { "R-ZZBRAVA": 4 })])] });
  assert.ok(s.issues.some((i) => i.level === "warning" && /contest rep-zz-jan: R-ZZBRAVA won delegates but no price lock lists that id/.test(i.message)),
    s.issues.map((i) => i.message).join("\n"));
});

/* ------------------------------------------------------------ the price lock's snapshot */

test("the price lock seals league/results.yml's contest revisions and nominees (meta.contest_revisions, meta.nominees)", async () => {
  const saved = process.env.SKIP_LIVE_DATA;
  process.env.SKIP_LIVE_DATA = "true";
  const quiet = [console.log, console.error, console.warn];
  console.log = () => {}; console.error = () => {}; console.warn = () => {};
  try {
    const lock = await import("../../scripts/10_price_lock.mjs");
    const aliases = { version: 1, candidates: null };
    const results = {
      contests: [contest("dem-zz-a", "D", "2026-12-20", [rev("2026-12-21T10:00", { "D-ZZALPHA": 5 })])],
      nominees: [],
    };
    const L = { k: 3, tag: "week-03", lock_date: "2026-12-11", price_lock: "2026-12-11T23:59", locks_at: "2026-12-12T00:00", claim_deadline: "2026-12-11T21:00" };
    const { record } = await lock.computePriceLock({ cfg: CFG, which: 3, lock: L, now: "2026-12-12T00:05", aliases, priorLocks: [], rostered: [], results });
    assert.deepEqual(record.meta.contest_revisions, [{
      contest: "dem-zz-a", revision: 0, recorded_at: "2026-12-21T10:00", delegates: { "D-ZZALPHA": 5 }, event: null, contest_delegates: null,
    }]);
    assert.deepEqual(record.meta.nominees, []);
    const rendered = yaml.load(lock.renderLock(record, { fixture: true }));
    assert.deepEqual(rendered.meta.contest_revisions, record.meta.contest_revisions, "it survives the YAML round trip");
  } finally {
    [console.log, console.error, console.warn] = quiet;
    if (saved === undefined) delete process.env.SKIP_LIVE_DATA; else process.env.SKIP_LIVE_DATA = saved;
  }
});

/* ------------------------------------------------------------ ledger drift */

test("LEDGER DRIFT: a dividend row that changes after its ledger was published (a flipped early flag) is reported", () => {
  const EV = (early) => [{ id: "zz_first_state", label: "First State (fictional)", kind: "contest", party: "D", date: "2027-01-20", status: "confirmed", early }];
  const contests = [contest("dem-zz-a", "D", "2027-01-20", [{ ...rev("2027-01-21T10:00", { "D-ZZALPHA": 10 }), contest_delegates: 20 }], { event: "zz_first_state" })];
  const before = score({ n: 2, league: leagueWith({ events: EV(true) }), contests, rosterDocs: sameRosters(2) });
  const published = { 1: { rows: before.weeks[0].rows }, 2: { rows: before.weeks[1].rows } };
  assert.deepEqual(ledgerDrift({ season: before, published }), []);
  const after = score({ n: 2, league: leagueWith({ events: EV(false) }), contests, rosterDocs: sameRosters(2) });
  assert.match(ledgerDrift({ season: after, published }).join("\n"), /league\/ledger\/week-02\.yml: row w02:m1:D-ZZALPHA:dividend:dem-zz-a was 300 when published and is now 50/);
});

/* ------------------------------------------------------------ the validator */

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
