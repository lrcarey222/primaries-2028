/* scripts/10_price_lock.mjs, 13_daily_snapshot.mjs and 03_export_pool.mjs,
   end to end on fixtures (SKIP_LIVE_DATA). Nothing here writes into league/:
   every write goes to a temp directory. */
import { test, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, copyFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import yaml from "js-yaml";
import { loadConfigs, paths, sha256 } from "../../scripts/lib/io.js";
import { decode, isNA } from "../../lib/na.js";
import { seal, serialiseSidecar, verifySealed } from "../../lib/locks.js";
import { aliasesSchema } from "../../lib/aliases.js";
import { validate } from "../../lib/schema.js";
import { findCandidateIds } from "./scan-helpers.mjs";
import * as lock from "../../scripts/10_price_lock.mjs";
import * as daily from "../../scripts/13_daily_snapshot.mjs";
import * as poolExport from "../../scripts/03_export_pool.mjs";

const cfg = loadConfigs();
const TZ = cfg.league.calendar.timezone;
const MAX = cfg.league.roster.max;
const EMPTY_ALIASES = { version: 1, candidates: null };
let TMP;

const saved = {};
before(() => { TMP = mkdtempSync(join(tmpdir(), "sd-price-lock-")); });
after(() => { rmSync(TMP, { recursive: true, force: true }); });
beforeEach(() => {
  saved.skip = process.env.SKIP_LIVE_DATA;
  saved.fetch = globalThis.fetch;
  saved.log = console.log; saved.err = console.error; saved.warn = console.warn;
  process.env.SKIP_LIVE_DATA = "true";
  globalThis.fetch = async () => { throw new Error("no network in tests"); };
});
afterEach(() => {
  if (saved.skip === undefined) delete process.env.SKIP_LIVE_DATA;
  else process.env.SKIP_LIVE_DATA = saved.skip;
  globalThis.fetch = saved.fetch;
  console.log = saved.log; console.error = saved.err; console.warn = saved.warn;
});
const quiet = () => { console.log = () => {}; console.error = () => {}; console.warn = () => {}; };

/* The fixture markets (tests/fixtures/markets/) are dated around 2026-12-11,
   so the fixture lock is taken on that day: lock 0's index, the fixture's date. */
const FIXTURE_LOCK = { k: 0, tag: "week-00", lock_date: "2026-12-11", price_lock: "2026-12-11T23:59", locks_at: "2026-12-12T00:00", claim_deadline: null };
const FIXTURE_DRAFT = { ...FIXTURE_LOCK, k: null, tag: "draft" };
const fixtureLock = (extra = {}) =>
  lock.computePriceLock({ cfg, which: 0, lock: FIXTURE_LOCK, now: "2026-12-12T00:05", aliases: EMPTY_ALIASES, priorLocks: [], rostered: [], results: null, ...extra });

/* ------------------------------------------------------------ civil time */

test("civil time <-> instants in the league timezone, across a DST change", () => {
  for (const c of ["2026-12-12T00:00", "2027-03-14T03:30", "2027-07-01T12:00", "2027-11-07T01:30"]) {
    assert.equal(lock.civilOfInstant(lock.instantOfCivil(c, TZ), TZ), c, c);
  }
  // 00:00 ET in December is 05:00 UTC.
  assert.equal(new Date(lock.instantOfCivil("2026-12-12T00:00", TZ)).toISOString(), "2026-12-12T05:00:00.000Z");
});

test("a daily point stamped just after 00:00 UTC belongs to the previous New York day", () => {
  const t = Date.parse("2026-12-12T00:00:27Z") / 1000;
  const [pt] = lock.datePoints([{ t, p: 0.2 }], TZ);
  assert.equal(pt.date, "2026-12-11");
  assert.equal(pt.civil, "2026-12-11T19:00");
});

test("beforeLock drops every point at or after the moment the lock took effect", () => {
  const pts = [{ civil: "2026-12-11T23:59" }, { civil: "2026-12-12T00:00" }, { civil: "2026-12-12T19:00" }];
  assert.deepEqual(lock.beforeLock(pts, "2026-12-12T00:00"), [{ civil: "2026-12-11T23:59" }]);
});

test("parseArgs takes --week=N or --draft, and rejects strays", () => {
  assert.deepEqual(lock.parseArgs(["--week=3", "--dry-run"]), { week: 3, draft: false, teams: null, dryRun: true, out: null, now: null });
  assert.deepEqual(lock.parseArgs(["--draft"]).draft, true);
  assert.equal(lock.parseArgs(["--week=0"]).week, 0, "lock 0 is a lock");
  assert.throws(() => lock.parseArgs([]), /--week=N .* or --draft is required/);
  assert.throws(() => lock.parseArgs(["--draft", "--week=1"]), /two different locks/);
  assert.throws(() => lock.parseArgs(["--week=1", "--force"]), /unknown argument/);
  assert.throws(() => lock.parseArgs(["--week=1", "--teams=0"]));
});

test("lockEntry: a weekly lock from the calendar, and the draft-pool lock", () => {
  const w = lock.lockEntry(cfg, 1);
  assert.deepEqual([w.k, w.tag, w.lock_date, w.claim_deadline], [1, "week-01", "2027-01-15", "2027-01-15T21:00"]);
  const d = lock.lockEntry(cfg, "draft");
  assert.deepEqual([d.k, d.tag, d.lock_date], [null, "draft", "2027-01-01"]);
});

/* ------------------------------------------------------------ the fixture lock */

test("fixture lock: prices and eligibility follow the recipe", async () => {
  const { record, errors, proposals } = await fixtureLock();
  assert.deepEqual(errors, []);
  const c = record.candidates;
  const na = (v) => (isNA(decode(v)) ? "NA" : v);
  const summary = Object.fromEntries(Object.entries(c).map(([id, x]) => [id, [na(x.p), x.eligible, na(x.min_bid), x.reasons.join(",")]]));
  // [price, eligible, minimum bid = max($1, ceil(0.75 x P x $100)), reasons]
  assert.deepEqual(summary, {
    "D-ZZALPHA": [0.22, true, 17, ""],
    "D-ZZDELTA": [0.053, true, 4, ""],
    "D-ZZECHO": ["NA", false, "NA", "failed_active_filter,no_best_bid,price_na"],
    "D-ZZFOXTROT": ["NA", false, "NA", "price_na"],
    "D-ZZGOLF": [0.03, false, 3, "listing_too_new"],
    "D-ZZHOTEL": [0.04, false, 3, "spread_too_wide"],
    // No price floor: 0.004 is a real price, so the market needs a live
    // quote like any other, and the fixture has none (spread_na).
    "D-ZZOMEGA-JR": [0.004, false, 1, "spread_na"],
    "R-ZZBRAVO": [0.35, true, 27, ""],
    "R-ZZCHARLIE": [0.12, true, 9, ""],
    "R-ZZINDIA": [0.03, false, 3, "low_volume"],
  });
  for (const x of Object.values(c)) assert.equal("party_slot" in x, false, "no party slots");
  assert.equal(c["D-ZZALPHA"].reserve, undefined, "no auction fields");
  assert.equal(record.meta.excluded.inactive_markets, 4, "3 placeholders + the phantom duplicate");
  assert.equal(record.meta.teams.count, cfg.league.teams.max, "nobody has registered: the pool is checked for a full league");
  assert.equal(record.meta.mode, "fixture");
  assert.equal(record.meta.supply.ok, false, "two of each party cannot give a full league one of each");
  assert.deepEqual(record.meta.supply.headroom.total, 4 - cfg.league.teams.max * MAX);
  assert.equal(record.meta.supply.max_teams, 2, "two of each party: two teams can each hold one of each");
  assert.deepEqual(record.meta.nominees, []);
  assert.equal(record.meta.draft_sha256, null, "lock 0 records the draft's sha256 (none given here)");
  assert.equal(proposals.length, 10, "every candidate is new against an empty aliases file");
  assert.ok(proposals.every((p) => p.entry.confirmed === false));
});

test("fixture lock: the point after the lock (0.9) is ignored and the spike is trimmed", async () => {
  const { record } = await fixtureLock();
  const w = record.candidates["D-ZZALPHA"].source_refs.polymarket.window;
  assert.equal(w.length, cfg.scoring.market.window_days);
  assert.equal(w[w.length - 1].date, "2026-12-11");
  assert.ok(!w.some((d) => d.p === 0.9));
});

test("fixture lock: the PredictIt cross-check is reported NOT RUN while the source is unverified", async () => {
  const { record } = await fixtureLock();
  assert.equal(record.meta.crosscheck_status, "not_run");
  assert.match(record.meta.crosscheck_reason, /needs_verification/);
  assert.ok(Object.values(record.candidates).every((x) => !x.flags.includes("needs_review")));
});

test("fixture lock: --teams sizes the supply check (teams x roster.max in all, teams x roster.min_per_party of each party)", async () => {
  const { record } = await fixtureLock({ teams: 2 });
  assert.equal(record.meta.teams.count, 2);
  assert.equal(record.meta.supply.required.total, 2 * MAX);
  assert.deepEqual(record.meta.supply.required.per_party, { D: 2, R: 2 });
  assert.equal(record.meta.supply.ok, true, "two of each party for two teams");
  assert.equal(record.meta.supply.full_rosters, false, "but four candidates cannot fill two rosters of 8");
});

test("the DRAFT-POOL lock refuses when a party is short for the teams (a hard error); too few to fill rosters only warns; a weekly lock only reports", async () => {
  const draft = await fixtureLock({ which: "draft", lock: FIXTURE_DRAFT });
  assert.ok(draft.errors.some((e) => /party D has 2 eligible candidates; 8 teams x 1 each need 8/.test(e)), draft.errors.join("\n"));
  assert.equal(draft.record.meta.supply.ok, false);
  const two = await fixtureLock({ which: "draft", lock: FIXTURE_DRAFT, teams: 2 });
  assert.deepEqual(two.errors, [], "two teams get one of each party");
  assert.ok(two.warnings.some((w) => /not every roster can fill up/.test(w)));
  const weekly = await fixtureLock();
  assert.deepEqual(weekly.errors, []);
  assert.ok(weekly.warnings.some((w) => /thin pool/.test(w)));
});

test("a rostered candidate is priced and flagged whatever the active filter says", async () => {
  const { record } = await fixtureLock({ rostered: ["D-ZZECHO"] });
  assert.ok(record.candidates["D-ZZECHO"].flags.includes("rostered"));
});

test("a nominee the lock sees settles its party at that lock: settlement prices, market price kept", async () => {
  const results = { contests: [], nominees: [{ party: "R", winner: "R-ZZBRAVO", source: "fixture: roll call", recorded_by: "the-chair", recorded_at: "2026-12-10T09:00" }] };
  const { record } = await fixtureLock({ which: 3, lock: { ...FIXTURE_LOCK, k: 3, tag: "week-03" }, results });
  assert.deepEqual([record.candidates["R-ZZBRAVO"].p, record.candidates["R-ZZBRAVO"].market_p, record.candidates["R-ZZBRAVO"].settled], [1, 0.35, true]);
  assert.equal(record.candidates["R-ZZCHARLIE"].p, 0);
  assert.equal(record.meta.parties.R.settled_at, 3);
  assert.deepEqual(record.meta.nominees, [{ party: "R", winner: "R-ZZBRAVO", recorded_at: "2026-12-10T09:00" }]);
  const later = await fixtureLock({ which: 4, lock: { ...FIXTURE_LOCK, k: 4, tag: "week-04" }, results, priorLocks: [{ k: 3, parties: record.meta.parties, candidates: {} }] });
  assert.equal(later.record.candidates["R-ZZBRAVO"].settled, undefined, "only the settlement lock carries settlement prices");
  assert.equal(later.record.meta.parties.R.settled_at, 3);
  const after = await fixtureLock({ which: 3, lock: { ...FIXTURE_LOCK, k: 3, tag: "week-03" }, results: { ...results, nominees: [{ ...results.nominees[0], recorded_at: "2026-12-12T09:00" }] } });
  assert.equal(after.record.meta.parties.R.status, "open", "recorded after the lock: the next lock settles it");
});

test("the rendered lock parses back, keeps NA as a tagged value, and names only ZZ candidates", async () => {
  const { record } = await fixtureLock();
  const text = lock.renderLock(record);
  assert.match(text, /^# SEALED PRICE LOCK — league\/prices\/week-00\.yml/);
  const back = yaml.load(text);
  assert.deepEqual(back.candidates["D-ZZFOXTROT"].p, { __na: true });
  assert.deepEqual(findCandidateIds(text), []);
  assert.match(lock.renderLock(record, { fixture: true }), /NOT A LEAGUE RECORD/);
});

test("a sealed lock written from the render verifies, and any edit is caught", async () => {
  const { record } = await fixtureLock();
  const text = lock.renderLock(record);
  const sidecar = serialiseSidecar(seal(text, "2026-12-12T00:00", sha256));
  assert.equal(verifySealed({ path: "league/prices/week-00.yml", content: text, sidecarText: sidecar, hash: sha256 }).state, "sealed");
  const edited = text.replace("p: 0.22", "p: 0.23");
  assert.equal(verifySealed({ path: "league/prices/week-00.yml", content: edited, sidecarText: sidecar, hash: sha256 }).state, "modified");
});

/* ------------------------------------------------------------ cross-check */

const verifiedCfg = () => {
  const c = structuredClone(cfg);
  c.sources.sources.predictit = { ...c.sources.sources.predictit, status: "verified", tos_checked: "2026-12-01" };
  return c;
};

test("crosscheckInput: not_run when unverified, not_run with no snapshots, run with them", () => {
  const at = { lock_date: "2026-12-11" };
  assert.equal(lock.crosscheckInput({ cfg, lock: at }).status, "not_run");
  const none = lock.crosscheckInput({ cfg: verifiedCfg(), lock: at, readSnapshot: () => undefined });
  assert.equal(none.status, "not_run");
  assert.match(none.reason, /no predictit daily snapshot/);
  const snaps = {
    "2026-12-10": { predictit: { status: "ok", contracts: { "D-ZZALPHA": { contract_id: 1, mid: 0.2, confirmed: true } } } },
    "2026-12-11": { predictit: { status: "ok", contracts: { "D-ZZALPHA": { contract_id: 1, mid: 0.3, confirmed: true }, "D-ZZDELTA": { contract_id: 2, mid: { __na: true }, confirmed: false } } } },
    "2026-12-09": { predictit: { status: "not_run", contracts: {} } },
  };
  const run = lock.crosscheckInput({ cfg: verifiedCfg(), lock: at, readSnapshot: (d) => snaps[d] });
  assert.equal(run.status, "run");
  assert.ok(Math.abs(run.by_candidate["D-ZZALPHA"].mean - 0.25) < 1e-12);
  assert.equal(run.by_candidate["D-ZZALPHA"].days, 2);
  assert.equal(run.by_candidate["D-ZZALPHA"].confirmed, true);
  assert.ok(isNA(run.by_candidate["D-ZZDELTA"].mean));
  assert.equal(run.by_candidate["D-ZZDELTA"].confirmed, false);
});

test("end to end: daily snapshots feed the lock's cross-check, which FLAGS but never moves a price", async () => {
  const { doc } = await daily.computeSnapshot({ cfg, date: "2026-12-11", now: "2026-12-11T18:00", aliases: EMPTY_ALIASES, priorLocks: [] });
  const snap = yaml.load(daily.renderSnapshot(doc));
  const vcfg = verifiedCfg();
  const crosscheck = lock.crosscheckInput({ cfg: vcfg, lock: { lock_date: "2026-12-11" }, readSnapshot: () => snap });
  assert.equal(crosscheck.status, "run");
  const { record } = await fixtureLock({ cfg: vcfg, crosscheck });
  const delta = record.candidates["D-ZZDELTA"];
  assert.equal(delta.p, 0.053, "the price is the Polymarket recipe's, untouched");
  assert.ok(delta.flags.includes("needs_review"), "0.053 vs a PredictIt mid of 0.12");
  assert.ok(delta.flags.includes("crosscheck_unconfirmed_alias"));
  const alpha = record.candidates["D-ZZALPHA"];
  assert.ok(!alpha.flags.includes("needs_review"), "0.22 vs 0.23 is inside the band");
  assert.equal(record.candidates["R-ZZCHARLIE"].source_refs.crosscheck.status, "checked", "matched by surname");
  assert.equal(record.candidates["D-ZZHOTEL"].source_refs.crosscheck.status, "no_predictit_data");
  assert.equal(record.meta.crosscheck_status, "run");
});

/* ------------------------------------------------------------ main(): refusals */

test("main refuses to write a fixture lock into league/prices", async () => {
  quiet();
  assert.equal(await lock.main(["--week=1", "--now=2026-12-12T00:05"]), 1);
  assert.equal(existsSync(paths.league("prices", "week-01.yml")), false);
});

test("main refuses when the lock is already sealed, before fetching anything", async () => {
  quiet();
  let fetched = false;
  globalThis.fetch = async () => { fetched = true; throw new Error("no"); };
  const code = await lock.main(["--week=1", "--dry-run"], { readSealed: () => ({ ok: true, state: "sealed", message: "x" }) });
  assert.equal(code, 1);
  assert.equal(fetched, false);
});

test("main refuses --out into league/prices", async () => {
  quiet();
  assert.equal(await lock.main(["--week=1", "--out=league/prices/week-01.yml"]), 1);
});

test("main refuses a live lock before the lock time, and --now in live mode", async () => {
  quiet();
  process.env.SKIP_LIVE_DATA = "false";
  // lock 70 is in 2028; today is well before that.
  assert.equal(await lock.main(["--week=70", "--dry-run"]), 1);
  assert.equal(await lock.main(["--week=1", "--dry-run", "--now=2026-12-12T00:05"]), 1);
});

test("main writes a fixture lock to --out (unsealed, marked as not a league record)", async () => {
  quiet();
  const out = join(TMP, "lock-out.yml");
  assert.equal(await lock.main(["--week=1", `--out=${out}`, "--now=2027-01-16T00:05"]), 0);
  const text = readFileSync(out, "utf8");
  assert.match(text, /NOT A LEAGUE RECORD/);
  assert.equal(yaml.load(text).meta.k, 1);
  assert.equal(yaml.load(text).meta.tag, "week-01");
});

test("main exits 1 and writes nothing when the DRAFT-POOL lock fails the supply check", async () => {
  quiet();
  const out = join(TMP, "lock-fail.yml");
  assert.equal(await lock.main(["--draft", "--teams=8", `--out=${out}`, "--now=2027-01-02T00:05"], { cfg }), 1, "two Democrats cannot give eight teams one each");
  assert.equal(existsSync(out), false);
});

test("main refuses lock 0 while the draft is incomplete or invalid (it seals the draft)", async () => {
  quiet();
  const out = join(TMP, "lock-0.yml");
  const code = await lock.main(["--week=0", `--out=${out}`, "--now=2027-01-09T00:05"], { draftCheck: () => ({ errors: ["league/draft.yml: the draft is incomplete"], sha: null }) });
  assert.equal(code, 1);
  assert.equal(existsSync(out), false);
  assert.equal(await lock.main(["--week=0", `--out=${out}`, "--now=2027-01-09T00:05"], { draftCheck: () => ({ errors: [], sha: "f".repeat(64) }) }), 0);
  assert.equal(yaml.load(readFileSync(out, "utf8")).meta.draft_sha256, "f".repeat(64));
});

/* ------------------------------------------------------------ prior locks + aliases */

test("loadPriorLocks reads earlier sealed locks only, and stops on a broken seal", () => {
  const content = "meta:\n  k: 1\n  parties: {D: {status: open}}\ncandidates:\n  D-ZZALPHA: {party: D, p: 0.2, source_refs: {polymarket: {market_id: '900101'}}}\n";
  const records = [{ k: 1, path: "league/prices/week-01.yml" }, { k: 2, path: "league/prices/week-02.yml" }, { k: 1, path: "league/transactions/week-01.yml" }, { k: null, path: "league/prices/draft.yml" }];
  const prior = lock.loadPriorLocks(2, { records, read: () => ({ ok: true, state: "sealed", content }) });
  assert.equal(prior.length, 1);
  assert.deepEqual(lock.priorIdsFrom(prior), [{ id: "D-ZZALPHA", market_id: "900101" }]);
  assert.throws(() => lock.loadPriorLocks(2, { records, read: () => ({ ok: false, state: "modified", message: "edited" }) }), /does not verify/);
});

test("appendAliasProposals appends new entries as text, keeps the comments, and validates", async () => {
  // The shipped file's header with no entries: the live file gains real entries
  // from the daily job, so the test starts from its template, not its contents.
  const path = join(TMP, "aliases.yml");
  const live = readFileSync(paths.league("aliases.yml"), "utf8");
  writeFileSync(path, live.slice(0, live.indexOf("\ncandidates:") + "\ncandidates:\n".length));
  const { proposals } = await fixtureLock();
  const added = lock.appendAliasProposals(proposals, { path, proposedAt: "2026-12-12T00:05", proposedBy: "test" });
  assert.equal(added.length, proposals.length);
  const text = readFileSync(path, "utf8");
  assert.match(text, /SUPERDELEGATES — candidate aliases/, "the Chair's header survives");
  const doc = yaml.load(text);
  assert.ok(validate(aliasesSchema, doc).ok);
  assert.equal(doc.candidates["D-ZZALPHA"].confirmed, false);
  assert.equal(doc.candidates["D-ZZALPHA"].polymarket.market_id, "900101");
  assert.deepEqual(lock.appendAliasProposals(proposals, { path }), [], "nothing new the second time");
  // and a re-run of the lock now resolves the same ids from the file
  const again = await fixtureLock({ aliases: doc });
  assert.equal(again.proposals.length, 0);
  assert.deepEqual(Object.keys(again.record.candidates), Object.keys(doc.candidates).sort());
});

/* ------------------------------------------------------------ 13 daily snapshot */

test("daily: parseArgs and the display mark", () => {
  assert.throws(() => daily.parseArgs(["--if-absent", "--replace"]));
  assert.throws(() => daily.parseArgs(["--date=12/11/2026"]));
  assert.equal(daily.displayMark({ active: true, acceptingOrders: true, bestBid: 0.221, bestAsk: 0.223 }, 0.001), 0.222);
  assert.ok(isNA(daily.displayMark({ active: true, acceptingOrders: true, bestAsk: 0.001 }, 0.001)));
});

test("daily: fixture snapshot has marks for active markets and PredictIt mids keyed by candidate", async () => {
  const { doc } = await daily.computeSnapshot({ cfg, date: "2026-12-11", now: "2026-12-11T18:00", aliases: EMPTY_ALIASES, priorLocks: [] });
  assert.equal(doc.display_only, true);
  assert.equal(Object.keys(doc.marks).length, 10);
  assert.equal(doc.marks["D-ZZALPHA"].mid, 0.222);
  assert.deepEqual(doc.marks["D-ZZECHO"].mid, { __na: true });
  assert.equal(doc.predictit.status, "ok");
  assert.equal(doc.predictit.contracts["D-ZZALPHA"].mid, 0.23);
  assert.deepEqual(doc.predictit.contracts["D-ZZECHO"].mid, { __na: true });
  assert.ok(doc.predictit.proposals.every((p) => p.predictit.confirmed === false));
  assert.deepEqual(findCandidateIds(daily.renderSnapshot(doc)), []);
});

test("daily: --if-absent skips an existing file without fetching; no flag refuses; fixture mode never writes league/", async () => {
  quiet();
  const out = join(TMP, "2026-12-11.yml");
  writeFileSync(out, "existing\n");
  let fetched = false;
  globalThis.fetch = async () => { fetched = true; throw new Error("no"); };
  assert.equal(await daily.main([`--out=${out}`, "--if-absent", "--date=2026-12-11"]), 0);
  assert.equal(readFileSync(out, "utf8"), "existing\n");
  assert.equal(await daily.main([`--out=${out}`, "--date=2026-12-11"]), 1);
  assert.equal(fetched, false);
  assert.equal(await daily.main(["--date=2026-12-11"]), 1, "fixture mode without --out/--dry-run");
  assert.equal(await daily.main([`--out=${out}`, "--replace", "--date=2026-12-11"]), 0);
  assert.match(readFileSync(out, "utf8"), /NOT A LEAGUE RECORD/);
});

test("daily: a refused PredictIt fetch is recorded as not_run, never as data", () => {
  const doc = daily.buildSnapshot({
    date: "2026-12-11", now: "2026-12-11T18:00", mode: "live", markets: [], ids: new Map(),
    predictit: { status: "not_run", reason: "source_not_verified" }, precision: 0.001,
  });
  assert.equal(doc.predictit.status, "not_run");
  assert.deepEqual(doc.predictit.contracts, {});
});

/* ------------------------------------------------------------ 03 pool export */

test("pool export: null before any lock; a sealed lock becomes a browser module without NA objects", async () => {
  assert.equal(poolExport.latestSealedLock({ records: [] }), null);
  assert.match(poolExport.renderPool(null), /^\/\* GENERATED FILE/);
  const { record } = await fixtureLock();
  const content = lock.renderLock(record);
  const records = [{ k: null, path: "league/prices/draft.yml" }, { k: 0, path: "league/prices/week-00.yml" }, { k: 1, path: "league/transactions/week-01.yml" }];
  const latest = poolExport.latestSealedLock({ records, read: () => ({ ok: true, state: "sealed", content, sealed: { digest: "abc" } }) });
  assert.equal(latest.path, "league/prices/week-00.yml");
  const pool = poolExport.buildPool(latest, { owners: new Map([["D-ZZALPHA", "m1"]]), rostersWeek: 1 });
  assert.equal(pool.week, 0);
  assert.equal(pool.digest, "abc");
  assert.deepEqual(pool.candidates.slice(0, 3).map((c) => c.id), ["R-ZZBRAVO", "R-ZZCHARLIE", "D-ZZDELTA"], "free agents first, by price");
  const alpha = pool.candidates.find((c) => c.id === "D-ZZALPHA");
  assert.deepEqual([alpha.team, alpha.free_agent, alpha.eligible], ["m1", false, true], "a rostered candidate is not a free agent");
  const fox = pool.candidates.find((c) => c.id === "D-ZZFOXTROT");
  assert.equal(fox.p, null);
  assert.deepEqual(fox.missing, ["p"]);
  const js = poolExport.renderPool(pool, latest.path);
  assert.doesNotMatch(js, /__na/);
  const mod = await import(`data:text/javascript,${encodeURIComponent(js)}`);
  assert.equal(mod.POOL.candidates.length, 10);
  assert.throws(() => poolExport.latestSealedLock({ records, read: () => ({ ok: false, state: "modified", message: "x" }) }), /does not verify/);
});

test("the pool export applies the Chair's price rulings for that lock, as the scorer does", async () => {
  const { record } = await fixtureLock();
  const latest = { path: "league/prices/week-00.yml", digest: "abc", record: yaml.load(lock.renderLock(record)) };
  const ruling = {
    id: "ovr-zz-a", kind: "set_value", target: { week: 0, candidate: "D-ZZALPHA", kind: "price" }, value: 0.5,
    source: "fictional venue page", reason: "cross-check flag", ruled_by: "the-chair", ruled_at: "2026-12-12T09:00",
  };
  const ruled = poolExport.buildPool(latest, { overrides: [ruling] }).candidates.find((c) => c.id === "D-ZZALPHA");
  assert.equal(ruled.p, 0.5);
  assert.ok(ruled.flags.includes("price_ruling"));
  const other = poolExport.buildPool(latest, { overrides: [{ ...ruling, target: { ...ruling.target, week: 1 } }] }).candidates.find((c) => c.id === "D-ZZALPHA");
  assert.equal(other.p, 0.22, "a ruling for another lock does not apply");
});

test("the pool export carries the lock's SEALED min_bid, which My Team shows instead of recomputing from live config or a ruled price", async () => {
  const { minBidOf } = await import("../../team/model.js");
  const { encode, NA } = await import("../../lib/na.js");
  const at75 = { ...cfg, scoring: { ...cfg.scoring, draft: { ...cfg.scoring.draft, min_bid_fraction: 0.75 } } };
  const lockOf = (alpha) => ({
    path: "league/prices/week-03.yml", digest: "abc",
    record: { meta: { k: 3, parties: {} }, candidates: { "D-ZZALPHA": { party: "D", p: 0.2, eligible: true, ...alpha } } },
  });
  // (a) sealed at fraction 1.0 ($20); config now says 0.75 ($15): the sealed $20 wins.
  const [a] = poolExport.buildPool(lockOf({ min_bid: 20 })).candidates;
  assert.equal(a.min_bid, 20);
  assert.equal(minBidOf(a, at75), 20, "not the $15 the live 75% config would compute");
  // (b) a Chair's price ruling moves p, not the sealed minimum the waiver run enforces.
  const ruling = {
    id: "ovr-zz-b", kind: "set_value", target: { week: 3, candidate: "D-ZZALPHA", kind: "price" }, value: 0.5,
    source: "fictional venue page", reason: "cross-check flag", ruled_by: "the-chair", ruled_at: "2026-12-12T09:00",
  };
  const [b] = poolExport.buildPool(lockOf({ min_bid: 20 }), { overrides: [ruling] }).candidates;
  assert.deepEqual([b.p, b.min_bid, b.flags.includes("price_ruling")], [0.5, 20, true]);
  assert.equal(minBidOf(b, at75), 20);
  // (c) NA (unpriced) exports null and My Team falls back to computing from p; so does an older lock without the field.
  const [c] = poolExport.buildPool(lockOf({ min_bid: encode(NA) })).candidates;
  assert.equal(c.min_bid, null);
  assert.equal(minBidOf(c, at75), 15);
  const [d] = poolExport.buildPool(lockOf({})).candidates;
  assert.equal(d.min_bid, null);
  assert.equal(minBidOf(d, at75), 15);
});

/* ------------------------------------------------------------ the contests a lock seals */

test("the lock checks the league/results.yml it seals (contestCheckAtLock), with the earlier locks' snapshots, and never refuses", async () => {
  const { contestSnapshot } = await import("../../lib/dividends.js");
  const rev0 = { recorded_at: "2028-02-09T10:00", recorded_by: "the-chair", delegates: { "D-ZZALPHA": 12 } };
  const nh = (revisions) => ({ id: "dem-zz-nh", party: "D", label: "fixture", date: "2028-02-08", event: "dem_new_hampshire", source: "fixture: state party release", revisions });
  const doc = (contests) => ({ meta: { version: "1.0.0" }, nominees: [], contests });
  // An early contest's latest revision without contest_delegates: reported loudly, before scoring stops on it.
  const bare = lock.contestCheckAtLock({ cfg, results: doc([nh([rev0])]), prior: [] });
  assert.match(bare.errors.join("\n"), /dem-zz-nh revision 0: contest_delegates is required on every revision of an early contest/);
  // The fix (an appended revision) passes, even against a lock that sealed the bare one.
  const prior = [{ k: 7, contest_revisions: contestSnapshot([nh([rev0])]) }];
  const fixed = nh([rev0, { ...rev0, recorded_at: "2028-02-10T10:00", contest_delegates: 23 }]);
  assert.deepEqual(lock.contestCheckAtLock({ cfg, results: doc([fixed]), prior }).errors, []);
  // Editing the sealed revision instead is caught by the append-only rule.
  const edited = nh([{ ...rev0, contest_delegates: 23 }]);
  assert.match(lock.contestCheckAtLock({ cfg, results: doc([edited]), prior }).errors.join("\n"), /has been edited since lock 7 sealed it/);
  assert.deepEqual(lock.contestCheckAtLock({ cfg, results: null, prior }), { errors: [], warnings: [] });
  // loadPriorLocks carries each earlier lock's snapshot (null for a lock sealed before snapshots).
  const content = "meta:\n  k: 1\n  parties: {D: {status: open}}\ncandidates: {}\n";
  const records = [{ k: 1, path: "league/prices/week-01.yml" }];
  assert.equal(lock.loadPriorLocks(2, { records, read: () => ({ ok: true, state: "sealed", content }) })[0].contest_revisions, null);
  const withSnap = `${content.replace("candidates: {}\n", "")}  contest_revisions: [{contest: dem-zz-nh, revision: 0, recorded_at: '2028-02-09T10:00', delegates: {D-ZZALPHA: 12}}]\ncandidates: {}\n`;
  assert.equal(lock.loadPriorLocks(2, { records, read: () => ({ ok: true, state: "sealed", content: withSnap }) })[0].contest_revisions.length, 1);
});
