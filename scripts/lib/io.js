/* ============================================================================
   IO — every filesystem touch in the project goes through here.
   ----------------------------------------------------------------------------
   AGENTS.md: functions in lib/ are pure; IO lives in scripts/. This module is the
   boundary. Paths are resolved from the repo root, never hard-coded relative to a
   caller's location, so a script works the same whether it is run from the repo
   root, from a subdirectory, or from a GitHub Action.
   ============================================================================ */
import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync, readdirSync, rmSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import yaml from "js-yaml";
import {
  SEALED_DIRS, sidecarPathFor, seal, serialiseSidecar, verifySealed, canWriteSealed, pairSealedFiles,
} from "../../lib/locks.js";

const HERE = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(HERE, "..", "..");

export const paths = {
  root: REPO_ROOT,
  config: (...p) => join(REPO_ROOT, "config", ...p),
  league: (...p) => join(REPO_ROOT, "league", ...p),
  docs: (...p) => join(REPO_ROOT, "docs", ...p),
  site: (...p) => join(REPO_ROOT, "site", ...p),
  pledge: (...p) => join(REPO_ROOT, "pledge", ...p),
  generated: (...p) => join(REPO_ROOT, "generated", ...p),
  fixtures: (...p) => join(REPO_ROOT, "tests", "fixtures", ...p),
  data: (...p) => join(REPO_ROOT, "data", ...p),
  firebase: (...p) => join(REPO_ROOT, "firebase", ...p),
  from: (...p) => join(REPO_ROOT, ...p),
};

export function exists(path) {
  return existsSync(path);
}

export function readText(path) {
  return readFileSync(path, "utf8");
}

export function readTextIfExists(path) {
  return existsSync(path) ? readFileSync(path, "utf8") : undefined;
}

export function readYaml(path) {
  try {
    return yaml.load(readFileSync(path, "utf8"));
  } catch (e) {
    throw new Error(`could not parse ${relative(path)}: ${e.message}`);
  }
}

export function readYamlIfExists(path) {
  return existsSync(path) ? readYaml(path) : undefined;
}

/* Atomic: write to a temp file in the same directory, then rename. A crash
   mid-write leaves the previous file intact rather than a truncated one — which
   matters for league/ files, since they are the league's only record. */
export function writeTextAtomic(path, content) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, content, "utf8");
  renameWithRetry(tmp, path);
  return path;
}

/* On Windows, OneDrive, antivirus and the search indexer briefly hold handles on a
   file that was just written, so the rename fails with EPERM/EACCES/EBUSY even
   though nothing is wrong. Retry with a short synchronous backoff (about 3 s total)
   before giving up, and remove the temp file if the rename never succeeds. */
const TRANSIENT_RENAME = new Set(["EPERM", "EACCES", "EBUSY"]);
function renameWithRetry(from, to, attempts = 12) {
  const sleeper = new Int32Array(new SharedArrayBuffer(4));
  for (let i = 1; ; i++) {
    try {
      renameSync(from, to);
      return;
    } catch (e) {
      if (!TRANSIENT_RENAME.has(e.code) || i >= attempts) {
        try { rmSync(from, { force: true }); } catch { /* best effort */ }
        throw e;
      }
      Atomics.wait(sleeper, 0, 0, Math.min(50 * i, 500));
    }
  }
}

export function writeYamlAtomic(path, data, { header = "" } = {}) {
  const body = yaml.dump(data, { lineWidth: 100, noRefs: true, sortKeys: false });
  return writeTextAtomic(path, header ? `${header.trimEnd()}\n${body}` : body);
}

export function listFiles(dir, { extension } = {}) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isFile())
    .map((d) => d.name)
    .filter((n) => (extension ? n.endsWith(extension) : true))
    .sort();
}

export function sha256(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function relative(path) {
  return path.startsWith(REPO_ROOT) ? path.slice(REPO_ROOT.length + 1).replaceAll("\\", "/") : path;
}

/* --------------------------------------------------------------------------
   Loading the configs, once, together.
   Several cross-field checks compare across files (the market sources named in
   scoring.yml against sources.yml, the holdings in league.yml against the
   economy in scoring.yml), so the configs are loaded as a set.
   -------------------------------------------------------------------------- */

export const CONFIG_FILES = Object.freeze(["league.yml", "scoring.yml", "sources.yml", "firebase.yml"]);

export function loadConfigs() {
  return {
    league: readYaml(paths.config("league.yml")),
    scoring: readYaml(paths.config("scoring.yml")),
    sources: readYaml(paths.config("sources.yml")),
    firebase: readYaml(paths.config("firebase.yml")),
  };
}

/* --------------------------------------------------------------------------
   Sealed records (GUARDRAIL 5) — league/prices/ballot-NN.yml and
   league/ballots/ballot-NN.yml. lib/locks.js holds the pure rules; these are the
   only functions that should touch the files.
   -------------------------------------------------------------------------- */

/**
 * Write a sealed record and its .sha256 sidecar, refusing if either exists.
 * There is deliberately no force option.
 * @param {string} repoRelPath  e.g. sealedRecordPath("prices", 3)
 * @param {string} content      exact text to write
 * @param {string} writtenAt    civil datetime of the lock / resolution
 * @returns {{path: string, sidecar: string, seal: object}}
 */
export function writeSealedRecord(repoRelPath, content, writtenAt) {
  const r = writeSealedFile(paths.from(repoRelPath), content, writtenAt, { label: repoRelPath });
  return { path: repoRelPath, sidecar: sidecarPathFor(repoRelPath), seal: r.seal };
}

/**
 * The same sealing path for an absolute file anywhere (a rehearsal's temporary
 * league, a test fixture). Same refusal rules: never overwrites.
 * @returns {{path: string, sidecar: string, seal: object}}
 */
export function writeSealedFile(fullPath, content, writtenAt, { label = relative(fullPath) } = {}) {
  const sidecarFull = sidecarPathFor(fullPath);
  const check = canWriteSealed({
    path: label,
    existingContent: readTextIfExists(fullPath),
    existingSidecar: readTextIfExists(sidecarFull),
  });
  if (!check.ok) throw new Error(check.reason);
  const s = seal(content, writtenAt, sha256);
  writeTextAtomic(fullPath, content);
  writeTextAtomic(sidecarFull, serialiseSidecar(s));
  return { path: fullPath, sidecar: sidecarFull, seal: s };
}

/** Read and verify a sealed record. Returns verifySealed()'s result plus `content`. */
export function readSealedRecord(repoRelPath) {
  const content = readTextIfExists(paths.from(repoRelPath));
  const sidecarText = readTextIfExists(paths.from(sidecarPathFor(repoRelPath)));
  return { ...verifySealed({ path: repoRelPath, content, sidecarText, hash: sha256 }), content };
}

/** Every sealed record pair on disk, across league/prices and league/ballots. */
export function listSealedRecords() {
  return SEALED_DIRS.flatMap((dir) => {
    const full = paths.from(dir);
    const names = existsSync(full)
      ? readdirSync(full, { withFileTypes: true }).filter((d) => d.isFile()).map((d) => d.name)
      : [];
    return pairSealedFiles(dir, names);
  });
}

/* --------------------------------------------------------------------------
   Console output. Kept boring and greppable — these run in Actions logs.
   -------------------------------------------------------------------------- */

export const log = {
  info: (msg) => console.log(msg),
  ok: (msg) => console.log(`  ok    ${msg}`),
  warn: (msg) => console.warn(`  WARN  ${msg}`),
  error: (msg) => console.error(`  ERROR ${msg}`),
  heading: (msg) => console.log(`\n${msg}\n${"-".repeat(msg.length)}`),
};
