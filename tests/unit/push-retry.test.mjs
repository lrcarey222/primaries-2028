/* .github/scripts/push-with-retry.sh — two workflows racing to push a rebuilt
   site/ must not leave a rebase in progress or lose a commit. Runs against
   throwaway local git repositories in the OS temp directory (no network). Skips
   when git or bash is not on PATH. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import yaml from "js-yaml";
import { paths } from "../../scripts/lib/io.js";

const SCRIPT = paths.from(".github/scripts/push-with-retry.sh");
const has = (cmd) => spawnSync(cmd, ["--version"], { encoding: "utf8" }).status === 0;
const skip = !(has("git") && has("bash")) && "git and bash are needed";

const sh = (cwd, cmd, args) => {
  const r = spawnSync(cmd, args, { cwd, encoding: "utf8", env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
  return { ...r, out: `${r.stdout}${r.stderr}` };
};
const git = (cwd, ...args) => {
  const r = sh(cwd, "git", args);
  assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.out}`);
  return r.stdout.trim();
};
const ident = (dir) => {
  git(dir, "config", "user.name", "zz-bot");
  git(dir, "config", "user.email", "zz-bot@example.invalid");
  git(dir, "config", "commit.gpgsign", "false");
  git(dir, "config", "core.autocrlf", "false");
};
// bash on Windows wants forward slashes.
const fwd = (p) => p.replace(/\\/g, "/");

function setup() {
  const root = mkdtempSync(join(tmpdir(), "sd-push-"));
  const origin = join(root, "origin.git");
  git(root, "init", "-q", "--bare", "-b", "main", origin);
  const a = join(root, "a");
  git(root, "clone", "-q", "-c", "core.autocrlf=false", origin, a);
  ident(a);
  mkdirSync(join(a, "site"));
  mkdirSync(join(a, "league"));
  writeFileSync(join(a, "site", "index.html"), "built at t0\n");
  writeFileSync(join(a, "league", "record.yml"), "v: 0\n");
  git(a, "add", ".");
  git(a, "commit", "-q", "-m", "init");
  git(a, "push", "-q", "-u", "origin", "main");
  const b = join(root, "b");
  git(root, "clone", "-q", "-c", "core.autocrlf=false", origin, b);
  ident(b);
  return { root, origin, a, b };
}

test("A SITE CONFLICT WITH ANOTHER WORKFLOW IS REBUILT ON TOP OF THE REMOTE, not left mid-rebase", { skip }, () => {
  const { root, a, b } = setup();
  try {
    // Workflow A (say daily) pushes a rebuilt site first.
    writeFileSync(join(a, "site", "index.html"), "built at t1 by daily\n");
    git(a, "commit", "-qam", "daily site");
    git(a, "push", "-q");
    // Workflow B (say resolve) built its own site from the older tree.
    writeFileSync(join(b, "site", "index.html"), "built at t2 by resolve\n");
    const rebuild = "printf 'rebuilt by resolve\\n' > site/index.html";
    const r = sh(b, "bash", [fwd(SCRIPT), "resolve: site", rebuild, "site"]);
    assert.equal(r.status, 0, r.out);
    assert.ok(!existsSync(join(b, ".git", "rebase-merge")) && !existsSync(join(b, ".git", "rebase-apply")), "no rebase left in progress");
    git(a, "pull", "-q");
    assert.equal(readFileSync(join(a, "site", "index.html"), "utf8"), "rebuilt by resolve\n");
    assert.match(git(a, "log", "--format=%s", "-3"), /daily site/, "the other workflow's commit survives");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("A CONFLICT ON A RECORD THAT CANNOT BE REBUILT STOPS LOUDLY and keeps the local commit", { skip }, () => {
  const { root, a, b } = setup();
  try {
    writeFileSync(join(a, "league", "record.yml"), "v: 1\n");
    git(a, "commit", "-qam", "a record");
    git(a, "push", "-q");
    writeFileSync(join(b, "league", "record.yml"), "v: 2\n");
    const r = sh(b, "bash", [fwd(SCRIPT), "b record", "", "league"]);
    assert.notEqual(r.status, 0);
    assert.match(r.out, /cannot be rebuilt/);
    assert.ok(!existsSync(join(b, ".git", "rebase-merge")), "the rebase was aborted");
    assert.equal(git(b, "log", "-1", "--format=%s"), "b record", "the local commit is still there for a human");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a sealed record is pushed alongside an unrelated remote change", { skip }, () => {
  const { root, a, b } = setup();
  try {
    writeFileSync(join(a, "site", "index.html"), "daily\n");
    git(a, "commit", "-qam", "daily");
    git(a, "push", "-q");
    writeFileSync(join(b, "league", "ballot-01.yml"), "sealed: true\n");
    const r = sh(b, "bash", [fwd(SCRIPT), "seal", "", "league"]);
    assert.equal(r.status, 0, r.out);
    git(a, "pull", "-q");
    assert.ok(existsSync(join(a, "league", "ballot-01.yml")));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("THE BALLOT AND RESOLVE WORKFLOWS PUSH THE SEAL BEFORE ANY STEP THAT MAY FAIL", () => {
  for (const [file, sealStep] of [["ballot.yml", "Push the sealed price lock"], ["resolve.yml", "Push the sealed ballot result"]]) {
    const wf = yaml.load(readFileSync(paths.from(".github/workflows", file), "utf8"));
    const steps = Object.values(wf.jobs)[0].steps;
    const names = steps.map((s) => s.name ?? s.run ?? s.uses);
    const seal = names.indexOf(sealStep);
    assert.ok(seal > 0, `${file}: has "${sealStep}"`);
    const sealer = names.findIndex((n) => /^(Price lock|Resolve) \(sealed\)$/.test(n));
    assert.equal(seal, sealer + 1, `${file}: the seal is pushed right after it is written`);
    for (const s of steps.slice(sealer + 1)) {
      if (typeof s.run === "string" && /git (pull|push)/.test(s.run)) assert.fail(`${file}: raw git push in "${s.name}"; use push-with-retry.sh`);
    }
  }
  for (const file of ["daily.yml", "resolve.yml"]) {
    const text = readFileSync(paths.from(".github/workflows", file), "utf8");
    assert.ok(!/git pull --rebase/.test(text), `${file}: uses push-with-retry.sh`);
  }
});

test("resolve.yml pulls the Firebase pledges BEFORE it resolves, and there is no Issue Form pledge intake", () => {
  const wf = yaml.load(readFileSync(paths.from(".github/workflows", "resolve.yml"), "utf8"));
  const steps = Object.values(wf.jobs)[0].steps;
  const pull = steps.findIndex((s) => typeof s.run === "string" && s.run.includes("33_pull_pledges.mjs"));
  const resolve = steps.findIndex((s) => typeof s.run === "string" && s.run.includes("30_resolve_ballot.mjs"));
  assert.ok(pull >= 0 && resolve > pull, "33_pull_pledges runs before 30_resolve_ballot");
  for (const gone of [".github/workflows/pledge.yml", ".github/ISSUE_TEMPLATE/pledge-commit.yml", ".github/ISSUE_TEMPLATE/pledge-reveal.yml"])
    assert.ok(!existsSync(paths.from(gone)), `${gone} is retired: pledges go through Firebase or the Chair`);
  for (const kept of [".github/ISSUE_TEMPLATE/result.yml", ".github/ISSUE_TEMPLATE/appeal.yml"])
    assert.ok(existsSync(paths.from(kept)), `${kept} stays`);
});

test("no document a delegate or the Chair follows still sends pledges through Issue Forms or binds GitHub accounts", () => {
  // The rulebook generator (and so docs/rulebook.md and the published Rules page).
  const rulebook = readFileSync(paths.from("scripts", "99_build_rulebook.mjs"), "utf8");
  const pledgeLine = rulebook.split("\n").find((l) => l.includes("**The Pledge Card**"));
  assert.ok(pledgeLine, "the rulebook describes the Pledge Card");
  assert.doesNotMatch(pledgeLine, /Issue Form/i, "pledges no longer go through Issue Forms");
  assert.match(rulebook, /sign in with an email link/);
  assert.match(rulebook, /send the blocks the page shows to the Chair/);
  for (const doc of ["docs/rulebook.md", "site/rules.html"]) {
    const text = readFileSync(paths.from(doc), "utf8");
    assert.doesNotMatch(text, /reveal through the Issue Forms/, `${doc} is regenerated`);
  }
  // league/README.md, the Chair's map of the database.
  const league = readFileSync(paths.from("league", "README.md"), "utf8");
  assert.doesNotMatch(league, /Issue Form Action|Pledge Card issues|GitHub account|issue was opened|Issue intake/i);
  assert.match(league, /33_pull_pledges\.mjs/);
  assert.match(league, /Firebase `uid`/);
});
