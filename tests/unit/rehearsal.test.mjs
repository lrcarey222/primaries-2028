/* scripts/90_rehearse_season.mjs — a whole season, end to end, on fictional ZZ
   data in a temporary directory (never the real league/). Runs the season twice
   with the same seed and checks the two runs are byte-identical. */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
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
