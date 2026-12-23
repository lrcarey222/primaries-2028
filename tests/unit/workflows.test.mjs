/* The GitHub Actions workflows and the weekly run's planner
   (scripts/23_week_plan.mjs): the weekly run pulls, locks, scores, processes
   and builds in the design's order (docs/design.md sections 2 and 21), pushes
   every seal on its own before anything that may fail, and works out which
   lock is due from the civil calendar. Offline; the planner runs on a
   temporary league directory. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import yaml from "js-yaml";
import { loadConfigs, paths } from "../../scripts/lib/io.js";
import { weekPlan, parseArgs, finalLockOf } from "../../scripts/23_week_plan.mjs";

const CFG = loadConfigs();
const wf = (file) => yaml.load(readFileSync(paths.from(".github/workflows", file), "utf8"));
const stepsOf = (file) => Object.values(wf(file).jobs)[0].steps;
const runs = (s) => (typeof s.run === "string" ? s.run : "");
const indexOfRun = (steps, needle) => steps.findIndex((s) => runs(s).includes(needle));

test("the ballot-era workflows are gone; week.yml replaces them", () => {
  const files = readdirSync(paths.from(".github/workflows")).sort();
  assert.deepEqual(files, ["ci.yml", "daily.yml", "pages.yml", "week.yml"]);
  for (const gone of [".github/workflows/ballot.yml", ".github/workflows/resolve.yml", ".github/workflows/pledge.yml"])
    assert.ok(!existsSync(paths.from(gone)), `${gone} is retired`);
});

test("THE WEEKLY RUN'S ORDER: plan, price lock (sealed first, needs no Firebase), pull moves, score, process, pool, site", () => {
  const steps = stepsOf("week.yml");
  const order = ["23_week_plan.mjs", "10_price_lock.mjs --week", "33_pull_moves.mjs", "11_score_week.mjs", "30_process_week.mjs", "03_export_pool.mjs", "21_build_site.mjs"]
    .map((n) => [n, indexOfRun(steps, n)]);
  for (const [n, i] of order) assert.ok(i >= 0, `week.yml runs ${n}`);
  for (let i = 1; i < order.length; i += 1) assert.ok(order[i - 1][1] < order[i][1], `${order[i - 1][0]} before ${order[i][0]}`);
  const w = wf("week.yml");
  assert.equal(w.concurrency.group, "weekly-run");
  assert.ok(w.on.schedule.some((s) => s.cron === "15 6 * * 6"), "the Saturday early-hours cron");
  assert.ok(w.on.workflow_dispatch.inputs.week, "a manual run may name a lock");
  assert.equal(w.permissions.contents, "write");
});

test("EVERY SEAL IS PUSHED ON ITS OWN, right after it is written, with no rebuild command", () => {
  const steps = stepsOf("week.yml");
  const names = steps.map((s) => s.name ?? s.run ?? s.uses);
  for (const [sealer, push, dirs] of [
    ["Draft-pool lock (sealed)", "Push the sealed draft-pool lock", "league/prices"],
    ["Price lock (sealed)", "Push the sealed price lock", "league/prices"],
    ["Process trades, then waivers (sealed)", "Push the sealed transactions and the new rosters", "league/transactions"],
    ["Pull claims, trades and vetoes from Firebase", "Push the pulled moves", "league/claims"],
    ["The Floor Report", "Push the Floor Report", "league/briefings"],
  ]) {
    const i = names.indexOf(sealer);
    assert.ok(i > 0, `week.yml has "${sealer}"`);
    assert.equal(names[i + 1], push, `"${push}" comes right after "${sealer}"`);
    const cmd = runs(steps[i + 1]);
    assert.match(cmd, /push-with-retry\.sh "[^"]+" "" /, `${push}: no rebuild command (records cannot be rebuilt)`);
    assert.ok(cmd.includes(dirs), `${push} pushes ${dirs}`);
    assert.equal(steps[i + 1].if, steps[i].if, `${push} runs exactly when ${sealer} does`);
  }
  for (const s of steps) if (/git (pull|push)/.test(runs(s))) assert.fail(`week.yml: raw git push in "${s.name}"; use push-with-retry.sh`);
  for (const file of ["daily.yml", "week.yml"]) assert.ok(!/git pull --rebase/.test(readFileSync(paths.from(".github/workflows", file), "utf8")), `${file}: uses push-with-retry.sh`);
  // The derived files are pushed last, with a rebuild command, and never carry
  // a record the rebuild cannot regenerate (the Floor Report).
  const last = steps.at(-1);
  assert.doesNotMatch(runs(last), /league\/briefings|league\/prices|league\/transactions|league\/claims/);
  assert.match(runs(last), /push-with-retry\.sh "[^"]+" \\\s*\n\s*"node scripts\/11_score_week\.mjs && node scripts\/03_export_pool\.mjs && node scripts\/21_build_site\.mjs"/);
});

test("validation before a lock never blocks it, and the Floor Report never blocks the run", () => {
  const steps = stepsOf("week.yml");
  for (const s of steps.filter((x) => /npm run validate|20_write_briefing|Floor Report/.test(runs(x)))) assert.equal(s["continue-on-error"], true, s.name);
});

test("THE SEAL NEEDS NO FIREBASE, AND THE DERIVED STEPS RUN FOR THE PLANNED `process` LOCK", () => {
  const steps = stepsOf("week.yml");
  const named = (n) => steps.find((s) => s.name === n);
  const plan = named("What is due?");
  assert.match(runs(plan), /for k in mode week seal process pull/, "the plan exports `process`");
  // The lock step does not depend on the pull: no step before it reads Firebase.
  const lockAt = steps.indexOf(named("Price lock (sealed)"));
  assert.ok(steps.slice(0, lockAt).every((s) => !runs(s).includes("33_pull_moves")), "33 runs after the seal");
  for (const s of steps.slice(0, lockAt)) assert.ok(s["continue-on-error"] === true || !/npm run validate/.test(runs(s)));
  // Pull, score, process and their pushes act on `process`, not on the sealed `week`.
  for (const n of ["Pull claims, trades and vetoes from Firebase", "Push the pulled moves", "Score the week", "Process trades, then waivers (sealed)", "Push the sealed transactions and the new rosters"])
    assert.equal(named(n).env?.PROCESS, "${{ steps.plan.outputs.process }}", `${n} uses the planned process lock`);
  // A failed pull still skips scoring and processing (no continue-on-error).
  assert.notEqual(named("Pull claims, trades and vetoes from Firebase")["continue-on-error"], true);
});

test("package.json has every npm script the workflows run (CI's bundle:team included)", () => {
  const pkg = JSON.parse(readFileSync(paths.from("package.json"), "utf8"));
  for (const f of readdirSync(paths.from(".github/workflows"))) {
    const text = readFileSync(paths.from(".github/workflows", f), "utf8");
    for (const m of text.matchAll(/npm run ([\w:-]+)/g)) assert.ok(pkg.scripts[m[1]], `${f} runs npm run ${m[1]}, which package.json does not define`);
  }
  assert.equal(pkg.scripts["bundle:team"], "node scripts/25_bundle_team.mjs dist/my-team.html");
});

test("the other workflows point at the season-long scripts and pages", () => {
  assert.ok(indexOfRun(stepsOf("daily.yml"), "22_current_week.mjs") >= 0);
  const ci = readFileSync(paths.from(".github/workflows/ci.yml"), "utf8");
  assert.match(ci, /npm run bundle:team/);
  assert.match(ci, /npm run firebase-rules/);
  const pages = readFileSync(paths.from(".github/workflows/pages.yml"), "utf8");
  assert.match(pages, /cp -r team\/\. _site\/team\//);
  for (const f of readdirSync(paths.from(".github/workflows"))) {
    const text = readFileSync(paths.from(".github/workflows", f), "utf8");
    assert.doesNotMatch(text, /ballot|pledge|resolve_ballot|roll_call|Pledge Card/i, `${f} still names the redraft format`);
  }
});

test("the Issue Forms are for results and appeals only, in the season-long vocabulary", () => {
  const dir = paths.from(".github/ISSUE_TEMPLATE");
  assert.deepEqual(readdirSync(dir).sort(), ["appeal.yml", "config.yml", "contest.yml", "result.yml"]);
  for (const f of readdirSync(dir)) {
    const text = readFileSync(join(dir, f), "utf8");
    assert.doesNotMatch(text, /\bballots?\b|\bstakes?\b|Favors|Pledge Card|lot_contracts|roll call payout|npm run rollcall|delegate id/i, `${f} still uses the redraft vocabulary`);
    assert.ok(yaml.load(text), `${f} parses`);
  }
  const appeal = yaml.load(readFileSync(join(dir, "appeal.yml"), "utf8"));
  assert.match(JSON.stringify(appeal), /wNN:<team>:<candidate or _>:<kind>/);
  assert.match(JSON.stringify(appeal), /vetoed \(collusion/);
});

test("no document the Chair or a manager follows routes claims or trades through Issue Forms or GitHub accounts", () => {
  const sendsMovesByIssue = /Issue Forms?[^.\n]*(claim|trade|pledge|reveal|commitment)|(claim|trade|pledge|reveal|commitment)[^.\n]*Issue Forms?/i;
  for (const doc of ["docs/rulebook.md", "site/rules.html", "docs/firebase-setup.md"]) {
    const full = paths.from(doc);
    if (!existsSync(full)) continue;
    for (const line of readFileSync(full, "utf8").split("\n"))
      if (sendsMovesByIssue.test(line) && !/appeal|veto/i.test(line)) assert.fail(`${doc}: "${line.trim().slice(0, 100)}"`);
  }
  const league = readFileSync(paths.from("league", "README.md"), "utf8");
  assert.doesNotMatch(league, /Issue Form Action|Pledge Card issues|GitHub account|issue was opened|Issue intake/i);
});

/* ======================================================= scripts/23_week_plan.mjs */

function withLeague(fn) {
  const dir = mkdtempSync(join(tmpdir(), "sd-plan-"));
  const put = (rel) => {
    mkdirSync(join(dir, rel, ".."), { recursive: true });
    writeFileSync(join(dir, rel), "x: 1\n");
  };
  try {
    return fn(dir, put);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("23: the draft-pool lock, then each weekly lock as it passes, then re-runs of unfinished locks", () => withLeague((dir, put) => {
  const plan = (now, extra = {}) => weekPlan({ league: CFG.league, now, dir, ...extra });
  assert.equal(plan("2026-12-20T12:00").mode, "none", "pre-season");
  assert.deepEqual(plan("2027-01-02T01:15"), { mode: "draft", week: null, seal: true, process: null, pull: false, reason: "the draft-pool lock (2027-01-01T23:59) has passed and is not sealed" });
  put("prices/draft.yml");
  assert.equal(plan("2027-01-02T01:15").mode, "none", "the draft is on; lock 0 is not due yet");
  assert.deepEqual(plan("2027-01-09T01:15"), { mode: "week", week: 0, seal: true, process: 0, pull: false, reason: "lock 0 has passed and is not sealed" });
  put("prices/week-00.yml");
  assert.deepEqual(plan("2027-01-09T13:15"), { mode: "week", week: 0, seal: false, process: 0, pull: false, reason: "lock 0 is sealed but the week-1 rosters were never written" });
  put("rosters/week-01.yml");
  assert.equal(plan("2027-01-09T13:15").mode, "none");
  const w1 = plan("2027-01-16T01:15");
  assert.deepEqual([w1.mode, w1.week, w1.seal, w1.pull], ["week", 1, true, true]);
  put("prices/week-01.yml");
  const rerun = plan("2027-01-16T13:15");
  assert.deepEqual([rerun.mode, rerun.week, rerun.seal, rerun.pull], ["week", 1, false, true], "sealed, not processed: re-run the rest");
  put("transactions/week-01.yml");
  assert.equal(plan("2027-01-16T13:15").mode, "none");
  // A missed Saturday: the earliest due lock first.
  const backlog = plan("2027-01-30T01:15");
  assert.deepEqual([backlog.week, backlog.seal], [2, true]);
  // Manual runs.
  assert.deepEqual(plan("2027-01-30T01:15", { week: 1 }), { mode: "week", week: 1, seal: false, process: 1, pull: false, reason: "asked for lock 1" }, "a processed lock is never re-pulled");
  assert.equal(plan("2027-01-30T01:15", { week: 2 }).pull, true);
  assert.equal(plan("2027-01-30T01:15", { draft: true }).seal, false, "the draft pool is sealed already");
}));

test("23: an EARLIER lock whose run failed is processed first, so a failed run never wedges the season", () => withLeague((dir, put) => {
  const plan = (now) => weekPlan({ league: CFG.league, now, dir });
  for (const f of ["prices/draft.yml", "prices/week-00.yml", "rosters/week-01.yml", "prices/week-01.yml", "transactions/week-01.yml", "prices/week-02.yml"]) put(f);
  // Lock 2's run failed (no transactions) and nobody fixed it before the next Saturday.
  const next = plan("2027-01-30T01:15");
  assert.deepEqual([next.mode, next.week, next.seal, next.process, next.pull], ["week", 3, true, 2, true], "seal lock 3 on time, process lock 2");
  assert.match(next.reason, /lock 2 is sealed but its transactions were never processed, so lock 2 is processed first/);
  put("prices/week-03.yml");
  const after = plan("2027-01-30T13:15");
  assert.deepEqual([after.week, after.seal, after.process], [2, false, 2], "still lock 2 first, not lock 3 forever");
  put("transactions/week-02.yml");
  const then = plan("2027-01-30T13:15");
  assert.deepEqual([then.week, then.seal, then.process, then.pull], [3, false, 3, true]);
}));

test("23: once every party has settled, nothing after the final lock is sealed or processed", () => withLeague((dir, put) => {
  const plan = (now) => weekPlan({ league: CFG.league, now, dir });
  const lock = (k, parties) => {
    mkdirSync(join(dir, "prices"), { recursive: true });
    writeFileSync(join(dir, "prices", `week-${String(k).padStart(2, "0")}.yml`), yaml.dump({ meta: { k, parties } }));
  };
  for (const f of ["prices/draft.yml", "prices/week-00.yml", "rosters/week-01.yml"]) put(f);
  const open = { D: { status: "open" }, R: { status: "open" } };
  for (let k = 1; k <= 3; k++) { lock(k, open); if (k < 3) put(`transactions/week-${String(k).padStart(2, "0")}.yml`); }
  lock(3, { D: { status: "settled", settled_at: 3, nominee: "D-ZZALPHA" }, R: { status: "open" } });
  put("transactions/week-03.yml");
  lock(4, { D: { status: "settled", settled_at: 3, nominee: "D-ZZALPHA" }, R: { status: "settled", settled_at: 4, nominee: "R-ZZBRAVO" } });
  assert.equal(finalLockOf({ league: CFG.league, sealed: [0, 1, 2, 3, 4], opts: { dir } }), 4);
  const score = plan("2027-02-06T13:15");
  assert.deepEqual([score.mode, score.week, score.seal, score.process, score.pull], ["week", 4, false, 4, false], "the final lock is scored; it runs no waivers or trades");
  put("ledger/week-04.yml");
  const done = plan("2027-03-06T01:15");
  assert.deepEqual([done.mode, done.week, done.seal], ["none", null, false], "locks 5.. are due by the calendar but never sealed");
  assert.match(done.reason, /the season ended at lock 4/);
}));

test("23: argument parsing", () => {
  assert.deepEqual(parseArgs([]), { week: null, draft: false, now: null });
  assert.deepEqual(parseArgs(["--week="]), { week: null, draft: false, now: null }, "a blank dispatch input");
  assert.deepEqual(parseArgs(["--week=4", "--now=2027-02-06T01:15"]), { week: 4, draft: false, now: "2027-02-06T01:15" });
  assert.equal(parseArgs(["--draft"]).draft, true);
  assert.throws(() => parseArgs(["--week=-1"]), /whole number/);
  assert.throws(() => parseArgs(["--week=2", "--draft"]), /not both/);
  assert.throws(() => parseArgs(["--ballot=2"]), /unknown argument/);
});
