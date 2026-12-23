/* scripts/90_rehearse_season.mjs — a whole season, end to end, on fictional ZZ
   data in a temporary directory (never the real league/): the draft-pool lock,
   the bots' auction draft, lock 0, then every week's filed claims and trades,
   lock, score and processing, through both settlements. Runs the (short)
   season twice with the same seed and checks the two runs are byte-identical. */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync, writeFileSync, cpSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import yaml from "js-yaml";
import { rehearseSeason, auditRehearsal, auditDividends, treeDigest, SHORT_SETTLE, DEFAULTS, parseArgs } from "../../scripts/90_rehearse_season.mjs";
import { paths, listFiles, readTextIfExists } from "../../scripts/lib/io.js";
import { scoreLeague } from "../../scripts/lib/league.js";
import { DIVIDEND_KINDS } from "../../lib/dividends.js";
import { weekTag } from "../../lib/calendar.js";
import { rosterLegal, rosterRules } from "../../lib/rosters.js";
import { auctionPool, bidRules } from "../../lib/auction_draft.js";

const dirs = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "sd-rehearsal-test-")); dirs.push(d); return d; };
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

const realLeagueBefore = treeDigest(paths.league());
const first = rehearseSeason({ root: tmp(), quiet: true });
const second = rehearseSeason({ root: tmp(), quiet: true });
const audit = auditRehearsal(first);
const at = (rel) => join(first.leagueDir, rel);

test("the rehearsal audit passes: seals, legal and exclusive rosters, FAAB >= 0, cold recompute, dividends", () => {
  assert.deepEqual(audit.failures, []);
  assert.equal(audit.ok, true);
});

test("every sealed record verifies: the draft-pool lock, every weekly lock and every transaction run", () => {
  const prices = listFiles(at("prices"), { extension: ".yml" });
  const tx = listFiles(at("transactions"), { extension: ".yml" });
  assert.ok(prices.includes("draft.yml") && prices.includes("week-00.yml"));
  assert.equal(prices.length, first.finalLock + 2, "draft.yml and week-00 .. the final lock");
  assert.equal(tx.length, first.finalLock - 1, "transactions run at locks 1 .. final - 1 (nothing after the season ends)");
  assert.equal(audit.facts.sealed, prices.length + tx.length);
  for (const f of [...prices.map((x) => `prices/${x}`), ...tx.map((x) => `transactions/${x}`)])
    assert.ok(readTextIfExists(at(`${f.replace(/\.yml$/, "")}.sha256`)) !== undefined, `${f} has its sidecar`);
});

test("the season settles each party at the lock that saw its nominee, and ends at the second", () => {
  assert.deepEqual(audit.facts.settlements, { ...SHORT_SETTLE });
  assert.equal(first.finalLock, Math.max(...Object.values(SHORT_SETTLE)));
  assert.equal(audit.facts.final_lock, first.finalLock);
  const final = yaml.load(readFileSync(at(`ledger/${weekTag(first.finalLock)}.yml`), "utf8"));
  assert.equal(final.meta.final_week, true);
  const settled = final.rows.filter((r) => r.kind === "move" && r.inputs.settled);
  assert.ok(settled.length > 0, "the settlement week scores the settlement prices");
  for (const r of settled) assert.ok([0, 1].includes(r.inputs.p_close));
  // After its settlement lock a party is frozen: no move rows for it.
  const later = yaml.load(readFileSync(at(`ledger/${weekTag(SHORT_SETTLE.D + 1)}.yml`), "utf8"));
  assert.ok(later.meta.frozen_parties.includes("D"));
  assert.equal(later.rows.filter((r) => r.kind === "move" && r.candidate.startsWith("D-")).length, 0);
  assert.equal(audit.facts.standings.length, DEFAULTS.teams);
  assert.ok(audit.facts.standings.every((e) => e.rank !== null));
});

test("the draft: the bots' auction, its order seeded by the pool lock's digest, replayed and sealed into lock 0", () => {
  const draft = yaml.load(readFileSync(at("draft.yml"), "utf8"));
  const cfg = first.cfg;
  const rules = rosterRules(cfg.league);
  const bid = bidRules(cfg.scoring);
  assert.deepEqual([draft.version, draft.format], [2, "auction"]);
  assert.equal(draft.order_seed, null, "the default seed: the sha256 of prices/draft.yml");
  const poolLock = yaml.load(readFileSync(at("prices/draft.yml"), "utf8"));
  const pool = new Map(auctionPool(poolLock, bid).map((c) => [c.id, c]));
  const sales = draft.nominations.filter((e) => !e.pass);
  assert.ok(sales.length >= 2 * DEFAULTS.teams, "every team bought at least one of each party");
  assert.ok(draft.nominations.some((e) => e.pass), "the draft ends with passes");
  draft.nominations.forEach((e, i) => assert.equal(e.n, i + 1));
  for (const e of sales) {
    assert.ok(pool.has(e.candidate), `${e.candidate} was in the draft pool`);
    assert.ok(e.price >= pool.get(e.candidate).min_bid && e.opening === pool.get(e.candidate).min_bid, `nomination ${e.n}: opened at the minimum bid, sold at or above it`);
  }
  const lock0 = yaml.load(readFileSync(at("prices/week-00.yml"), "utf8"));
  assert.match(lock0.meta.draft_sha256, /^[0-9a-f]{64}$/);
  const r1 = yaml.load(readFileSync(at("rosters/week-01.yml"), "utf8"));
  for (const t of r1.teams) {
    assert.ok(t.candidates.every((c) => c.via === "draft" && c.since_week === 1));
    assert.ok(rosterLegal(t.candidates.map((c) => c.candidate), rules).ok, `${t.team} holds each party, at most roster.max`);
    const spent = sales.filter((e) => e.team === t.team).reduce((a, e) => a + e.price, 0);
    assert.equal(t.faab, bid.budget - spent, `${t.team}: unspent draft money is its FAAB`);
  }
});

test("claims, trades and the veto went through the real filing and processing", () => {
  assert.ok(audit.facts.waivers_won > 0, "some waiver claims won");
  assert.ok(Object.keys(audit.facts.waiver_failures).length > 0, "and some failed, with a reason");
  assert.ok(audit.facts.trades_done > 0, "some trades went through");
  assert.equal(audit.facts.trades_vetoed, 1, "the Chair vetoed one");
  const r1 = yaml.load(readFileSync(at("rosters/week-01.yml"), "utf8"));
  assert.ok(r1.teams.every((t) => t.candidates.every((c) => c.slot === undefined)), "no slots: a roster is a list of candidates");
  const tx = listFiles(at("transactions"), { extension: ".yml" }).map((f) => yaml.load(readFileSync(at(`transactions/${f}`), "utf8")));
  for (const rec of tx) for (const w of rec.waivers) if (w.status === "won") assert.ok(w.bid >= w.min_bid, `${w.id}: a winning bid meets the add's minimum bid at the lock`);
  const vetoes = yaml.load(readFileSync(at("vetoes.yml"), "utf8")).vetoes;
  assert.equal(vetoes.length, 1);
  // The re-submitted claim list: the later one is on file and was the one processed.
  const { week, team } = DEFAULTS.resubmit;
  const file = readTextIfExists(at(`claims/${weekTag(week)}/${team}.yml`));
  if (file !== undefined) {
    const doc = yaml.load(file);
    assert.match(String(doc.submitted_at), /T09:00/, "the second submission (09:00) replaced the first (12:00)");
    const tx = yaml.load(readFileSync(at(`transactions/${weekTag(week)}.yml`), "utf8"));
    const mine = tx.waivers.filter((w) => w.team === team);
    assert.deepEqual(mine.map((w) => w.bid).sort(), doc.claims.map((c) => c.bid).sort(), "the processed bids are the last list's");
  }
});

test("delegate dividends are credited as the season goes, adjusted on certification, and include the early-state bonus", () => {
  const d = audit.facts.dividends;
  assert.ok(d.contests > 0 && d.rows > 0 && d.total > 0);
  assert.ok(d.adjustments > 0, "a certification produced dividend_adjustment rows");
  assert.ok(d.early_contests > 0 && d.early_bonus > 0);
  // Each dividend row's week is the lock at or after its recorded_at.
  const ctx = scoreLeague({ cfg: first.cfg, dir: first.leagueDir });
  const rows = ctx.season.weeks.flatMap((w) => w.rows).filter((r) => DIVIDEND_KINDS.includes(r.kind));
  assert.equal(rows.length, d.rows);
  assert.ok(rows.every((r) => r.inputs.roster_week <= r.week), "a contest pays the week it fell in, credited no earlier than that week ends");
});

test("SAME SEED, BYTE-IDENTICAL OUTPUT: every file of a re-run matches", () => {
  const a = treeDigest(first.root);
  const b = treeDigest(second.root);
  assert.deepEqual(Object.keys(a).sort(), Object.keys(b).sort());
  for (const k of Object.keys(a)) assert.equal(a[k], b[k], `${k} differs between two runs with the same seed`);
});

test("the real league/ was not touched", () => {
  assert.deepEqual(treeDigest(paths.league()), realLeagueBefore);
});

test("the audit catches a tampered sealed record and a hand-edited roster file", () => {
  const copy = tmp();
  cpSync(first.root, copy, { recursive: true });
  const dir = join(copy, "league");
  const tx = join(dir, "transactions", "week-02.yml");
  writeFileSync(tx, readFileSync(tx, "utf8").replace("faab_after:", "faab_after: # edited\n  "), "utf8");
  const r1 = auditRehearsal({ leagueDir: dir, cfg: first.cfg });
  assert.equal(r1.ok, false);
  assert.ok(r1.failures.some((f) => /transactions\/week-02\.yml/.test(f)), r1.failures.join("\n"));

  const copy2 = tmp();
  cpSync(first.root, copy2, { recursive: true });
  const dir2 = join(copy2, "league");
  const rp = join(dir2, "rosters", "week-03.yml");
  const doc = yaml.load(readFileSync(rp, "utf8"));
  doc.teams[0].faab += 1;
  writeFileSync(rp, yaml.dump(doc), "utf8");
  const r2 = auditRehearsal({ leagueDir: dir2, cfg: first.cfg });
  assert.equal(r2.ok, false);
  assert.ok(r2.failures.some((f) => /week-03/.test(f)), r2.failures.join("\n"));
});

test("the dividend audit notices a row that does not add up to the revision in force", () => {
  const ctx = scoreLeague({ cfg: first.cfg, dir: first.leagueDir });
  // A copy whose rows can be edited (NA values cannot be structured-cloned).
  const season = { ...ctx.season, weeks: ctx.season.weeks.map((w) => ({ ...w, rows: w.rows.map((r) => ({ ...r, inputs: { ...r.inputs } })) })) };
  assert.deepEqual(auditDividends({ season, cfg: first.cfg, ids: ctx.loaded.teams.map((t) => t.id) }).failures, [], "the untouched copy passes");
  const row = season.weeks.flatMap((w) => w.rows).find((r) => r.kind === "dividend");
  row.value += 1;
  row.inputs.value += 1;
  const out = auditDividends({ season, cfg: first.cfg, ids: ctx.loaded.teams.map((t) => t.id) });
  assert.ok(out.failures.length > 0);
});

test("argument parsing", () => {
  assert.deepEqual(parseArgs(["--seed", "s", "--teams=6", "--full", "--out", "x", "--site", "--room", "ignored"]), { out: "x", seed: "s", teams: 6, full: true, room: "ignored", site: true });
  assert.deepEqual(parseArgs([]), { out: undefined, seed: undefined, teams: undefined, full: false, room: undefined, site: false });
});

/* The site is built by scripts/21_build_site.mjs (another module's job). The
   rehearsal league must feed it; skip only if that builder cannot load yet. */
let buildSite = null;
let siteError = null;
try { ({ buildSite } = await import("../../scripts/21_build_site.mjs")); } catch (e) { siteError = e.message.split("\n")[0]; }

test("the rehearsal league builds a full site, marked REHEARSAL", { skip: buildSite ? false : `scripts/21_build_site.mjs does not load yet: ${siteError}` }, async () => {
  const { REHEARSAL_TEXT } = await import("../../lib/site.js");
  const outDir = join(first.root, "site-test");
  const r = buildSite({ leagueDir: first.leagueDir, statePath: first.statePath, outDir, cfg: first.cfg, now: "2028-09-01T12:00", rehearsal: true });
  assert.ok(r.pages.length > 0);
  for (const p of r.pages) assert.ok(readFileSync(join(outDir, p), "utf8").includes(REHEARSAL_TEXT), `${p} is marked REHEARSAL`);
});
