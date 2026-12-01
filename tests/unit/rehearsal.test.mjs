/* scripts/90_rehearse_season.mjs — a whole season, end to end, on fictional ZZ
   data in a temporary directory (never the real league/). Runs the season twice
   with the same seed and checks the two runs are byte-identical. */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync, writeFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import yaml from "js-yaml";
import { rehearseSeason, auditRehearsal, treeDigest } from "../../scripts/90_rehearse_season.mjs";
import { planIngest } from "../../scripts/32_ingest_pledge.mjs";
import { buildBallots } from "../../lib/calendar.js";
import { commitmentPreimage, revealBlock } from "../../lib/pledge.js";
import { loadConfigs, paths, sha256, listFiles, readTextIfExists } from "../../scripts/lib/io.js";

const dirs = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "sd-rehearsal-test-")); dirs.push(d); return d; };
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

const realLeagueBefore = treeDigest(paths.league());
const first = rehearseSeason({ root: tmp(), quiet: true });
const second = rehearseSeason({ root: tmp(), quiet: true });
const audit = auditRehearsal(first);

test("the rehearsal audit passes: seals, wealth identity, no negative cash, premiums = money destroyed", () => {
  assert.deepEqual(audit.failures, []);
  assert.ok(audit.facts.sealed >= 4, "price and ballot records were sealed");
});

test("every sealed record in the rehearsal league verifies", () => {
  const prices = listFiles(join(first.leagueDir, "prices"), { extension: ".yml" });
  const ballots = listFiles(join(first.leagueDir, "ballots"), { extension: ".yml" });
  assert.equal(prices.length, ballots.length, "every lock was followed by a resolved ballot");
  assert.equal(audit.facts.sealed, prices.length + ballots.length);
  for (const f of [...prices, ...ballots]) {
    assert.ok(readTextIfExists(join(first.leagueDir, prices.includes(f) ? "prices" : "ballots", f.replace(/\.yml$/, ".sha256"))), `${f} has a sidecar`);
  }
});

test("the season runs through a party close and The Roll Call", () => {
  const closes = audit.facts.closes;
  const cfg = loadConfigs();
  const last = buildBallots(cfg.league.calendar).length;
  assert.ok(Object.values(closes).some((c) => c.ballot < last), `some party closed before the final ballot: ${JSON.stringify(closes)}`);
  const rc = yaml.load(readFileSync(join(first.leagueDir, "ledger", "roll-call.yml"), "utf8"));
  assert.equal(rc.meta.kind, "roll_call");
  assert.equal(rc.meta.partial, false);
  assert.ok(rc.rows.some((r) => r.kind === "settlement"), "held stakes settled");
  assert.ok(rc.season_awards.some((a) => a.award === "the_gavel" && !a.empty), "The Gavel is awarded");
});

test("a later lock after a party has closed still passes the supply check", () => {
  const closedAt = Math.min(...Object.values(audit.facts.closes).map((c) => c.ballot));
  const next = join(first.leagueDir, "prices", `ballot-${String(closedAt + 1).padStart(2, "0")}.yml`);
  const doc = yaml.load(readFileSync(next, "utf8"));
  assert.equal(doc.meta.supply.ok, true);
  assert.ok(Object.values(doc.meta.parties).some((p) => p.status === "closed"));
});

test("a skipped reveal and a wrong salt become empty cards, not errors", () => {
  const b3 = yaml.load(readFileSync(join(first.leagueDir, "ballots", "ballot-03.yml"), "utf8"));
  const b4 = yaml.load(readFileSync(join(first.leagueDir, "ballots", "ballot-04.yml"), "utf8"));
  assert.equal(b3.managers.find((m) => m.id === "m5").card_status, "missing");
  assert.equal(b4.managers.find((m) => m.id === "m6").card_status, "mismatch");
  assert.equal(b4.lots.filter((l) => l.winner === "m6").length, 0);
});

test("SAME SEED, BYTE-IDENTICAL OUTPUT: every file of a re-run matches", () => {
  const a = treeDigest(first.root);
  const b = treeDigest(second.root);
  assert.deepEqual(Object.keys(a), Object.keys(b));
  const differing = Object.keys(a).filter((k) => a[k] !== b[k]);
  assert.deepEqual(differing, []);
});

test("the final ranking is deterministic for a fixed seed", () => {
  assert.deepEqual(auditRehearsal(second).facts.leaderboard, audit.facts.leaderboard);
  assert.equal(new Set(audit.facts.leaderboard.map((e) => e.rank)).size, audit.facts.leaderboard.length, "no shared ranks after tiebreaks");
});

test("a different seed gives a different season", () => {
  const other = rehearseSeason({ root: tmp(), seed: "another-seed", quiet: true });
  assert.notDeepEqual(treeDigest(other.root), treeDigest(first.root));
  assert.deepEqual(auditRehearsal(other).failures, []);
});

test("the real league/ was not touched", () => {
  assert.deepEqual(treeDigest(paths.league()), realLeagueBefore);
});

test("an early reveal is rejected by the intake (it would leak the card)", () => {
  const cfg = loadConfigs();
  const ballots = buildBallots(cfg.league.calendar);
  const card = { ballot: 1, manager: "m1", bids: [{ candidate: "D-ZZALPHA", max: 5 }] };
  const salt = "0123456789abcdef0123456789abcdef";
  const plan = planIngest({
    kind: "reveal", blockText: revealBlock(card, salt), at: "2026-12-12T09:00", ballots,
    readFile: () => `ballot: 1\nmanager: m1\ncommitment: ${sha256(commitmentPreimage(card, salt))}\n`,
    listCommits: () => ["m1"], maxManagers: cfg.league.managers.max, source: "test", hash: sha256,
  });
  assert.equal(plan.ok, false);
});

test("the rehearsal league builds a full site, marked REHEARSAL, and bundles to one offline file", async () => {
  const { buildSite } = await import("../../scripts/21_build_site.mjs");
  const { bundleSite, siteStyles } = await import("../../scripts/24_bundle_site.mjs");
  const { REHEARSAL_TEXT } = await import("../../lib/site.js");
  const outDir = join(first.root, "site-test");
  const r = buildSite({ leagueDir: first.leagueDir, statePath: first.statePath, outDir, cfg: first.cfg, now: "2028-09-01T12:00", rehearsal: true });
  const pages = Object.fromEntries(r.pages.map((p) => [p, readFileSync(join(outDir, p), "utf8")]));
  for (const html of Object.values(pages)) assert.ok(html.includes(REHEARSAL_TEXT));
  assert.match(pages["index.html"], /Final — The Roll Call/);
  assert.match(pages["index.html"], /The Gavel/);
  assert.match(pages["the-record.html"], /second bid from|reserve \(no other valid bid\)/);
  const { html } = bundleSite(pages, siteStyles(outDir));
  assert.ok(html.includes(REHEARSAL_TEXT));
});

/* --------------------------------------------------------------------------
   Delegate dividends in the rehearsal: synthetic contests recorded in
   results.yml as the season goes, paid by the real scorer.
   -------------------------------------------------------------------------- */
import { cpSync } from "node:fs";
import { DIVIDEND_KINDS } from "../../lib/dividends.js";

const ledgerRows = (root) => listFiles(join(root, "league", "ledger"), { extension: ".yml" })
  .flatMap((f) => yaml.load(readFileSync(join(root, "league", "ledger", f), "utf8")).rows.map((r) => ({ ...r, file: f })));

test("delegate dividends are credited at the locks, adjusted on certification, and reconcile", () => {
  const d = audit.facts.dividends;
  assert.ok(d.contests > 0 && d.rows > 0 && d.total > 0, JSON.stringify(d));
  assert.ok(d.adjustments >= 1, "a certification revision wrote a dividend_adjustment");
  const rows = ledgerRows(first.root).filter((r) => DIVIDEND_KINDS.includes(r.kind));
  assert.ok(rows.some((r) => r.file.startsWith("ballot-")), "some dividends land at a ballot lock, before the Roll Call");
  assert.ok(rows.some((r) => r.kind === "dividend_adjustment" && r.file.startsWith("ballot-")), "an adjustment lands at a later lock");
  for (const r of rows) {
    assert.match(r.id, new RegExp(`:${r.kind}:${r.inputs.contest}$`), "the row id carries the contest");
    assert.ok(r.candidate.startsWith("D-ZZ") || r.candidate.startsWith("R-ZZ"), "fictional candidates only");
  }
  assert.equal(new Set(rows.map((r) => r.id)).size, rows.length, "dividend row ids are unique");
  // The early-state bonus: early contests pay it, the rest do not, and every row
  // shows both components adding up to the stake's value.
  assert.ok(d.early_contests > 0 && d.early_bonus > 0 && d.early_bonus < d.total, JSON.stringify(d));
  assert.ok(rows.some((r) => r.inputs.early && r.inputs.early_component > 0), "an early contest paid an early-state bonus");
  assert.ok(rows.some((r) => !r.inputs.early && r.inputs.early_component === 0 && r.inputs.early_state_bonus === 0), "a later contest paid none");
  for (const r of rows) {
    assert.ok(Math.abs(r.inputs.delegate_component + r.inputs.early_component - r.inputs.value) < 0.005, r.id);
    assert.ok(Number.isInteger(r.inputs.contest_delegates), `${r.id} shows contest_delegates`);
    assert.match(r.inputs.event, /^zz_[dr]_contest_\d\d$/);
  }
  // The scripted certification revisions are in the final results file.
  const results = yaml.load(readFileSync(join(first.leagueDir, "results.yml"), "utf8"));
  for (const id of ["zz-d-contest-01", "zz-r-contest-03"]) assert.ok(results.contests.find((c) => c.id === id).revisions.length >= 2, id);
  assert.equal(results.nominees.length, 2);
});

test("a back-dated revision that would rewrite a sealed auction's wealth is caught (the lock snapshot saw it)", () => {
  const root = tmp();
  cpSync(first.root, root, { recursive: true });
  const leagueDir = join(root, "league");
  // An adjustment credited at a ballot lock: back-date its revision to a minute
  // after the one before it, so it would land at that earlier, already-resolved
  // lock. The price locks sealed what results.yml held (meta.contest_revisions),
  // so the edit itself is the error.
  const adj = ledgerRows(root).find((r) => r.kind === "dividend_adjustment" && r.file.startsWith("ballot-"));
  assert.ok(adj, "the rehearsal has an adjustment at a ballot lock");
  const file = join(leagueDir, "results.yml");
  const doc = yaml.load(readFileSync(file, "utf8"));
  const contest = doc.contests.find((c) => c.id === adj.inputs.contest);
  const prev = contest.revisions[adj.inputs.revision - 1].recorded_at;
  contest.revisions[adj.inputs.revision].recorded_at = prev.replace(/T(\d\d):(\d\d)$/, (_, h, m) => `T${h}:${String(Number(m) + 1).padStart(2, "0")}`);
  writeFileSync(file, yaml.dump(doc, { lineWidth: -1 }));
  const r = auditRehearsal({ leagueDir, cfg: first.cfg });
  const edited = new RegExp(`contest ${adj.inputs.contest} revision ${adj.inputs.revision} has been edited since lock \\d+ sealed it`);
  assert.ok(r.failures.some((f) => edited.test(f) && /append-only/.test(f)), r.failures.join("\n"));
});

test("locks seal the contest revisions they saw; ballot records seal the dividends in their opening wealth", () => {
  const credits = ledgerRows(first.root).filter((r) => r.file.startsWith("ballot-") && /dividend/.test(r.kind));
  assert.ok(credits.length, "the rehearsal credits dividends at ballot locks");
  const leagueDir = first.leagueDir;
  for (const f of readdirSync(join(leagueDir, "prices")).filter((x) => x.endsWith(".yml"))) {
    const doc = yaml.load(readFileSync(join(leagueDir, "prices", f), "utf8"));
    assert.ok(Array.isArray(doc.meta.contest_revisions), `${f} has meta.contest_revisions`);
    for (const e of doc.meta.contest_revisions) {
      assert.match(e.event, /^zz_[dr]_contest_\d\d$/, `${f} seals the event link`);
      assert.ok(Number.isInteger(e.contest_delegates), `${f} seals contest_delegates`);
    }
  }
  let checked = 0;
  for (const f of readdirSync(join(leagueDir, "ballots")).filter((x) => x.endsWith(".yml"))) {
    const doc = yaml.load(readFileSync(join(leagueDir, "ballots", f), "utf8"));
    assert.ok(Array.isArray(doc.meta.dividends_in), `${f} has meta.dividends_in`);
    const sealedIds = doc.meta.dividends_in.map((e) => e.id).sort();
    assert.deepEqual(sealedIds, credits.filter((r) => r.file === f).map((r) => r.id).sort(), f);
    checked += sealedIds.length;
  }
  assert.ok(checked > 0, "some ballot record seals dividends");
});

test("editing an early contest's contest_delegates after a lock saw it is caught", () => {
  const root = tmp();
  cpSync(first.root, root, { recursive: true });
  const leagueDir = join(root, "league");
  const file = join(leagueDir, "results.yml");
  const doc = yaml.load(readFileSync(file, "utf8"));
  const early = doc.contests.find((c) => first.cfg.league.calendar.events.find((e) => e.id === c.event)?.early);
  assert.ok(early, "the rehearsal has an early contest");
  early.revisions[0].contest_delegates += 1;
  writeFileSync(file, yaml.dump(doc, { lineWidth: -1 }));
  const r = auditRehearsal({ leagueDir, cfg: first.cfg });
  assert.ok(r.failures.some((f) => f.includes(`contest ${early.id} revision 0 has been edited`) && /contest_delegates/.test(f)), r.failures.join("\n"));
});

test("every ledger's leaderboard shows only the dividends credited by its own step", () => {
  const dir = join(first.leagueDir, "ledger");
  const files = readdirSync(dir).filter((x) => x.endsWith(".yml"))
    .sort((a, b) => (a === "roll-call.yml" ? 1 : b === "roll-call.yml" ? -1 : a < b ? -1 : 1));
  const running = {};
  let sawLater = false;
  for (const f of files) {
    const doc = yaml.load(readFileSync(join(dir, f), "utf8"));
    for (const r of doc.rows) if (/dividend/.test(r.kind) && !r.voided) running[r.manager] = (running[r.manager] ?? 0) + r.value;
    for (const e of doc.leaderboard) assert.equal(e.dividends, Math.round((running[e.id] ?? 0) * 100) / 100, `${f} ${e.id}`);
    if (Object.keys(running).length) sawLater = true;
  }
  assert.ok(sawLater);
});

test("the dividend audit notices a row that does not add up to the revision in force", async () => {
  const { auditDividends } = await import("../../scripts/90_rehearse_season.mjs");
  const { scoreLeague } = await import("../../scripts/lib/league.js");
  const { season, loaded } = scoreLeague({ cfg: first.cfg, dir: first.leagueDir, rollCall: true });
  const ids = loaded.managers.map((m) => m.id);
  assert.deepEqual(auditDividends({ season, cfg: first.cfg, ids }).failures, []);
  const row = season.steps.flatMap((s) => s.rows).find((r) => r.kind === "dividend");
  row.value += 1;
  const failures = auditDividends({ season, cfg: first.cfg, ids }).failures;
  assert.ok(failures.some((f) => f.includes(row.inputs.contest)), failures.join("\n"));
});
