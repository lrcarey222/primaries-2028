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

const fixtureLock = (extra = {}) =>
  lock.computePriceLock({ cfg, ballotNumber: 1, now: "2026-12-12T00:05", aliases: EMPTY_ALIASES, priorLocks: [], ...extra });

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

test("parseArgs requires --ballot and rejects strays", () => {
  assert.deepEqual(lock.parseArgs(["--ballot=3", "--dry-run"]), { ballot: 3, managers: null, dryRun: true, out: null, now: null });
  assert.throws(() => lock.parseArgs([]), /--ballot=N is required/);
  assert.throws(() => lock.parseArgs(["--ballot=1", "--force"]), /unknown argument/);
  assert.throws(() => lock.parseArgs(["--ballot=1", "--managers=0"]));
});

/* ------------------------------------------------------------ the fixture lock */

test("fixture lock: prices, eligibility and lots follow the recipe", async () => {
  const { record, errors, proposals } = await fixtureLock();
  assert.deepEqual(errors, []);
  const c = record.candidates;
  const summary = Object.fromEntries(Object.entries(c).map(([id, x]) => [id, [isNA(decode(x.p)) ? "NA" : x.p, x.eligible, x.lots, x.reasons.join(",")]]));
  const L = Math.ceil((cfg.league.managers.max * cfg.league.holdings.party_min) / 2);
  assert.deepEqual(summary, {
    "D-ZZALPHA": [0.22, true, L, ""],
    "D-ZZDELTA": [0.053, true, L, ""],
    "D-ZZECHO": ["NA", false, 0, "failed_active_filter,no_best_bid,price_na"],
    "D-ZZFOXTROT": ["NA", false, 0, "price_na"],
    "D-ZZGOLF": [0.03, false, 0, "listing_too_new"],
    "D-ZZHOTEL": [0.04, false, 0, "spread_too_wide"],
    "D-ZZOMEGA-JR": [0.004, false, 0, "below_floor"],
    "R-ZZBRAVO": [0.35, true, L, ""],
    "R-ZZCHARLIE": [0.12, true, L, ""],
    "R-ZZINDIA": [0.03, false, 0, "low_volume"],
  });
  assert.equal(c["D-ZZALPHA"].reserve, cfg.scoring.auction.lot_contracts * 0.22);
  assert.equal(record.meta.excluded.inactive_markets, 4, "3 placeholders + the phantom duplicate");
  assert.equal(record.meta.managers.count, cfg.league.managers.max);
  assert.equal(record.meta.mode, "fixture");
  assert.equal(record.meta.supply.ok, true);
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

/* Rationing scales lots with M, so a bigger league alone never starves the
   pool; a party with NO eligible candidate does. Raise the floor so only one
   Republican and no Democrat clears it. */
const starvedCfg = () => {
  const c = structuredClone(cfg);
  c.scoring.pool.pool_floor = 0.3;
  return c;
};

test("fixture lock: lots scale with the league size (L = ceil(M x party_min / E))", async () => {
  const { errors, record } = await fixtureLock({ managers: 30 });
  assert.deepEqual(errors, []);
  assert.equal(record.candidates["D-ZZALPHA"].lots, Math.ceil((30 * cfg.league.holdings.party_min) / 2));
});

test("fixture lock: the supply check fails (hard error) when an open party has nothing eligible", async () => {
  const { errors, record } = await fixtureLock({ cfg: starvedCfg() });
  assert.ok(errors.some((e) => /party D supplies 0/.test(e)));
  assert.equal(record.meta.supply.ok, false);
});

test("the rendered lock parses back, keeps NA as a tagged value, and names only ZZ candidates", async () => {
  const { record } = await fixtureLock();
  const text = lock.renderLock(record);
  assert.match(text, /^# SEALED PRICE LOCK — league\/prices\/ballot-01\.yml/);
  const back = yaml.load(text);
  assert.deepEqual(back.candidates["D-ZZFOXTROT"].p, { __na: true });
  assert.deepEqual(findCandidateIds(text), []);
  assert.match(lock.renderLock(record, { fixture: true }), /NOT A LEAGUE RECORD/);
});

test("a sealed lock written from the render verifies, and any edit is caught", async () => {
  const { record } = await fixtureLock();
  const text = lock.renderLock(record);
  const sidecar = serialiseSidecar(seal(text, "2026-12-12T00:00", sha256));
  assert.equal(verifySealed({ path: "league/prices/ballot-01.yml", content: text, sidecarText: sidecar, hash: sha256 }).state, "sealed");
  const edited = text.replace("p: 0.22", "p: 0.23");
  assert.equal(verifySealed({ path: "league/prices/ballot-01.yml", content: edited, sidecarText: sidecar, hash: sha256 }).state, "modified");
});

/* ------------------------------------------------------------ cross-check */

const verifiedCfg = () => {
  const c = structuredClone(cfg);
  c.sources.sources.predictit = { ...c.sources.sources.predictit, status: "verified", tos_checked: "2026-12-01" };
  return c;
};

test("crosscheckInput: not_run when unverified, not_run with no snapshots, run with them", () => {
  const ballot = { lock_date: "2026-12-11" };
  assert.equal(lock.crosscheckInput({ cfg, ballot }).status, "not_run");
  const none = lock.crosscheckInput({ cfg: verifiedCfg(), ballot, readSnapshot: () => undefined });
  assert.equal(none.status, "not_run");
  assert.match(none.reason, /no predictit daily snapshot/);
  const snaps = {
    "2026-12-10": { predictit: { status: "ok", contracts: { "D-ZZALPHA": { contract_id: 1, mid: 0.2, confirmed: true } } } },
    "2026-12-11": { predictit: { status: "ok", contracts: { "D-ZZALPHA": { contract_id: 1, mid: 0.3, confirmed: true }, "D-ZZDELTA": { contract_id: 2, mid: { __na: true }, confirmed: false } } } },
    "2026-12-09": { predictit: { status: "not_run", contracts: {} } },
  };
  const run = lock.crosscheckInput({ cfg: verifiedCfg(), ballot, readSnapshot: (d) => snaps[d] });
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
  const crosscheck = lock.crosscheckInput({ cfg: vcfg, ballot: { lock_date: "2026-12-11" }, readSnapshot: () => snap });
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
  assert.equal(await lock.main(["--ballot=1", "--now=2026-12-12T00:05"]), 1);
  assert.equal(existsSync(paths.league("prices", "ballot-01.yml")), false);
});

test("main refuses when the lock is already sealed, before fetching anything", async () => {
  quiet();
  let fetched = false;
  globalThis.fetch = async () => { fetched = true; throw new Error("no"); };
  const code = await lock.main(["--ballot=1", "--dry-run"], { readSealed: () => ({ ok: true, state: "sealed", message: "x" }) });
  assert.equal(code, 1);
  assert.equal(fetched, false);
});

test("main refuses --out into league/prices", async () => {
  quiet();
  assert.equal(await lock.main(["--ballot=1", "--out=league/prices/ballot-01.yml"]), 1);
});

test("main refuses a live lock before the lock time, and --now in live mode", async () => {
  quiet();
  process.env.SKIP_LIVE_DATA = "false";
  // ballot 10 locks in 2028; today is well before that.
  assert.equal(await lock.main(["--ballot=10", "--dry-run"]), 1);
  assert.equal(await lock.main(["--ballot=1", "--dry-run", "--now=2026-12-12T00:05"]), 1);
});

test("main writes a fixture lock to --out (unsealed, marked as not a league record)", async () => {
  quiet();
  const out = join(TMP, "lock-out.yml");
  assert.equal(await lock.main(["--ballot=1", `--out=${out}`, "--now=2026-12-12T00:05"]), 0);
  const text = readFileSync(out, "utf8");
  assert.match(text, /NOT A LEAGUE RECORD/);
  assert.equal(yaml.load(text).meta.ballot, 1);
});

test("main exits 1 and writes nothing when the supply check fails", async () => {
  quiet();
  const out = join(TMP, "lock-fail.yml");
  assert.equal(await lock.main(["--ballot=1", `--out=${out}`, "--now=2026-12-12T00:05"], { cfg: starvedCfg() }), 1);
  assert.equal(existsSync(out), false);
});

/* ------------------------------------------------------------ prior locks + aliases */

test("loadPriorLocks reads earlier sealed locks only, and stops on a broken seal", () => {
  const content = "meta:\n  ballot: 1\n  parties: {D: {status: open}}\ncandidates:\n  D-ZZALPHA: {party: D, p: 0.2, source_refs: {polymarket: {market_id: '900101'}}}\n";
  const records = [{ ballot: 1, path: "league/prices/ballot-01.yml" }, { ballot: 2, path: "league/prices/ballot-02.yml" }, { ballot: 1, path: "league/ballots/ballot-01.yml" }];
  const prior = lock.loadPriorLocks(2, { records, read: () => ({ ok: true, state: "sealed", content }) });
  assert.equal(prior.length, 1);
  assert.deepEqual(lock.priorIdsFrom(prior), [{ id: "D-ZZALPHA", market_id: "900101" }]);
  assert.throws(() => lock.loadPriorLocks(2, { records, read: () => ({ ok: false, state: "modified", message: "edited" }) }), /does not verify/);
});

test("appendAliasProposals appends new entries as text, keeps the comments, and validates", async () => {
  const path = join(TMP, "aliases.yml");
  copyFileSync(paths.league("aliases.yml"), path);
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
  const records = [{ ballot: 1, path: "league/prices/ballot-01.yml" }, { ballot: 1, path: "league/ballots/ballot-01.yml" }];
  const latest = poolExport.latestSealedLock({ records, read: () => ({ ok: true, state: "sealed", content, sealed: { digest: "abc" } }) });
  const pool = poolExport.buildPool(latest);
  assert.equal(pool.ballot, 1);
  assert.equal(pool.digest, "abc");
  assert.deepEqual(pool.candidates.slice(0, 4).map((c) => c.id), ["R-ZZBRAVO", "D-ZZALPHA", "R-ZZCHARLIE", "D-ZZDELTA"], "eligible first, by price");
  const fox = pool.candidates.find((c) => c.id === "D-ZZFOXTROT");
  assert.equal(fox.p, null);
  assert.deepEqual(fox.missing, ["p", "reserve"]);
  const js = poolExport.renderPool(pool, latest.path);
  assert.doesNotMatch(js, /__na/);
  const mod = await import(`data:text/javascript,${encodeURIComponent(js)}`);
  assert.equal(mod.POOL.candidates.length, 10);
  assert.throws(() => poolExport.latestSealedLock({ records, read: () => ({ ok: false, state: "modified", message: "x" }) }), /does not verify/);
});

test("the lock prices the candidates won on the previous ballot (held stakes)", () => {
  const load = (n) => (n === 2 ? { doc: { lots: [
    { candidate: "D-ZZECHO", winner: "m1" }, { candidate: "D-ZZECHO", winner: "m2" },
    { candidate: "R-ZZBRAVO", winner: null }, { candidate: "D-ZZALPHA", winner: "m3" },
  ] } } : undefined);
  assert.deepEqual(lock.heldFromPreviousBallot(3, { load }), ["D-ZZALPHA", "D-ZZECHO"]);
  assert.deepEqual(lock.heldFromPreviousBallot(1, { load }), []);
  assert.deepEqual(lock.heldFromPreviousBallot(5, { load }), [], "the previous ballot is not resolved yet");
});

test("THE PLEDGE CARD'S POOL SHOWS THE RESERVE THE RESOLVER WILL USE: on-time price rulings applied, late ones not", async () => {
  const { record } = await fixtureLock();
  const content = lock.renderLock(record);
  const latest = poolExport.latestSealedLock({
    records: [{ ballot: 1, path: "league/prices/ballot-01.yml" }],
    read: () => ({ ok: true, state: "sealed", content, sealed: { digest: "abc" } }),
  });
  const ruling = (id, at) => ({
    id, kind: "set_value", target: { ballot: 1, candidate: "D-ZZALPHA", kind: "price" }, value: 0.5,
    source: "fictional venue page", reason: "cross-check flag", ruled_by: "the-chair", ruled_at: at,
  });
  const commitDeadline = "2026-12-13T21:00";
  const opts = (r) => ({ overrides: [r], scoring: cfg.scoring, commitDeadline });
  const ruled = poolExport.buildPool(latest, opts(ruling("ovr-zz-a", "2026-12-12T09:00"))).candidates.find((c) => c.id === "D-ZZALPHA");
  assert.deepEqual([ruled.p, ruled.reserve], [0.5, 50]);
  assert.ok(ruled.flags.includes("price_ruling"));
  const late = poolExport.buildPool(latest, opts(ruling("ovr-zz-b", "2026-12-14T09:00"))).candidates.find((c) => c.id === "D-ZZALPHA");
  const raw = poolExport.buildPool(latest).candidates.find((c) => c.id === "D-ZZALPHA");
  assert.deepEqual([late.p, late.reserve], [raw.p, raw.reserve]);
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
  const prior = [{ ballot: 7, contest_revisions: contestSnapshot([nh([rev0])]) }];
  const fixed = nh([rev0, { ...rev0, recorded_at: "2028-02-10T10:00", contest_delegates: 23 }]);
  assert.deepEqual(lock.contestCheckAtLock({ cfg, results: doc([fixed]), prior }).errors, []);
  // Editing the sealed revision instead is caught by the append-only rule.
  const edited = nh([{ ...rev0, contest_delegates: 23 }]);
  assert.match(lock.contestCheckAtLock({ cfg, results: doc([edited]), prior }).errors.join("\n"), /has been edited since lock 7 sealed it/);
  assert.deepEqual(lock.contestCheckAtLock({ cfg, results: null, prior }), { errors: [], warnings: [] });
  // loadPriorLocks carries each earlier lock's snapshot (null for a lock sealed before snapshots).
  const content = "meta:\n  ballot: 1\n  parties: {D: {status: open}}\ncandidates: {}\n";
  const records = [{ ballot: 1, path: "league/prices/ballot-01.yml" }];
  assert.equal(lock.loadPriorLocks(2, { records, read: () => ({ ok: true, state: "sealed", content }) })[0].contest_revisions, null);
  const withSnap = `${content.replace("candidates: {}\n", "")}  contest_revisions: [{contest: dem-zz-nh, revision: 0, recorded_at: '2028-02-09T10:00', delegates: {D-ZZALPHA: 12}}]\ncandidates: {}\n`;
  assert.equal(lock.loadPriorLocks(2, { records, read: () => ({ ok: true, state: "sealed", content: withSnap }) })[0].contest_revisions.length, 1);
});
