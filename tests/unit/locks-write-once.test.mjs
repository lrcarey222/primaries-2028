/* GUARDRAIL 5 — sealed records are write-once.

   Two halves. The first proves the sealing mechanism detects tampering, on a
   synthetic record. The second loops over EVERY sealed record in the repo
   (league/prices/draft.yml, league/prices/week-NN.yml and
   league/transactions/week-NN.yml), so from the
   moment the first price lock is written, `npm test` fails on any later edit to
   any of them. Zero sealed files is a pass: that is the state before the season. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import {
  seal, serialiseSidecar, parseSidecar, verifySealed, canWriteSealed, pairSealedFiles,
  sealedRecordPath, sidecarPathFor, SEALED_DIRS, SEALED_KINDS,
} from "../../lib/locks.js";
import {
  sha256, readTextIfExists, paths, listSealedRecords, writeSealedRecord, readSealedRecord,
} from "../../scripts/lib/io.js";

const WRITTEN_AT = "2026-12-12T00:00";
const PATH = "league/prices/week-01.yml";
const CONTENT = [
  "# SYNTHETIC price lock. See tests/fixtures/README.md.",
  "meta: { k: 1, locks_at: 2026-12-12T00:00 }",
  "candidates:",
  "  - { id: D-ZZALPHA, p_lock: 0.215, eligible: true }",
  "  - { id: R-ZZBRAVO, p_lock: 0.087, eligible: true }",
  "",
].join("\n");

const sidecar = (content = CONTENT) => serialiseSidecar(seal(content, WRITTEN_AT, sha256));
const verify = (content, sidecarText) => verifySealed({ path: PATH, content, sidecarText, hash: sha256 });

/* ------------------------------------------------------------- paths */

test("sealed record paths are week-NN (two digits) or draft, under the kind's directory", () => {
  assert.equal(sealedRecordPath("prices", 3), "league/prices/week-03.yml");
  assert.equal(sealedRecordPath("prices", 0), "league/prices/week-00.yml", "lock 0 is sealed too");
  assert.equal(sealedRecordPath("prices", "draft"), "league/prices/draft.yml", "the draft-pool lock");
  assert.equal(sealedRecordPath("transactions", 10), "league/transactions/week-10.yml");
  assert.equal(sidecarPathFor("league/prices/week-03.yml"), "league/prices/week-03.sha256");
  assert.deepEqual([...SEALED_DIRS].sort(), ["league/prices", "league/transactions"]);
  assert.deepEqual(Object.keys(SEALED_KINDS).sort(), ["prices", "transactions"]);
});

test("an unknown kind or a bad lock index is refused", () => {
  assert.throws(() => sealedRecordPath("locks", 1), /unknown sealed record kind/);
  assert.throws(() => sealedRecordPath("prices", -1), /whole number >= 0/);
  assert.throws(() => sealedRecordPath("prices", 1.5), /whole number >= 0/);
  assert.throws(() => sealedRecordPath("transactions", 0), /transactions run from lock 1/);
  assert.throws(() => sealedRecordPath("transactions", "draft"), /transactions run from lock 1/);
});

/* ------------------------------------------------------------- verification */

test("a sealed, untouched record verifies", () => {
  const r = verify(CONTENT, sidecar());
  assert.equal(r.ok, true);
  assert.equal(r.state, "sealed");
});

test("EDITING A LOCKED PRICE FAILS", () => {
  // The attack: quietly moving a lock price after delegates have bid against it.
  const r = verify(CONTENT.replace("p_lock: 0.215", "p_lock: 0.315"), sidecar());
  assert.equal(r.ok, false);
  assert.equal(r.state, "modified");
  assert.match(r.message, /league\/prices\/week-01\.yml has been modified since it was sealed at 2026-12-12T00:00/);
});

test("even a whitespace-only edit fails", () => {
  assert.equal(verify(`${CONTENT} `, sidecar()).state, "modified");
});

test("adding a candidate after the lock fails", () => {
  const extra = `${CONTENT}  - { id: D-ZZCHARLIE, p_lock: 0.4, eligible: true }\n`;
  assert.equal(verify(extra, sidecar()).state, "modified");
});

test("a record written outside the sealing path is rejected, not trusted", () => {
  const r = verify(CONTENT, undefined);
  assert.equal(r.ok, false);
  assert.equal(r.state, "unsealed");
  assert.match(r.message, /week-01\.sha256 does not/);
});

test("deleting the record but keeping the sidecar is caught", () => {
  const r = verify(undefined, sidecar());
  assert.equal(r.ok, false);
  assert.equal(r.state, "orphan_sidecar");
});

test("before the record's moment, neither file existing is legal", () => {
  const r = verify(undefined, undefined);
  assert.equal(r.ok, true);
  assert.equal(r.state, "not_yet_written");
});

test("the sidecar round-trips", () => {
  const s = seal(CONTENT, WRITTEN_AT, sha256);
  assert.deepEqual(parseSidecar(serialiseSidecar(s)), s);
});

test("the failure message tells the Chair what to do instead", () => {
  const r = verify(`${CONTENT}x`, sidecar());
  assert.match(r.message, /league\/overrides\.yml/, "must point at the legitimate route for a change");
});

/* ------------------------------------------------------------- write-once */

test("a sealed record cannot be written twice", () => {
  assert.equal(canWriteSealed({ path: PATH }).ok, true);
  assert.equal(canWriteSealed({ path: PATH, existingContent: CONTENT }).ok, false);
  assert.equal(canWriteSealed({ path: PATH, existingSidecar: sidecar() }).ok, false, "a half-written seal blocks too");
  assert.match(canWriteSealed({ path: PATH, existingContent: CONTENT }).reason, /write-once/);
});

test("pairing finds records, sidecars and orphans, and ignores everything else", () => {
  const pairs = pairSealedFiles("league/prices", [
    "README.md", ".gitkeep", "week-01.yml", "week-01.sha256", "week-02.yml", "week-03.sha256", "week-1.yml", "draft.yml", "draft.sha256", "ballot-04.yml",
  ]);
  assert.deepEqual(pairs.map((p) => [p.tag, p.k, p.hasRecord, p.hasSidecar]), [
    ["draft", null, true, true], ["week-01", 1, true, true], ["week-02", 2, true, false], ["week-03", 3, false, true],
  ]);
  assert.equal(pairs[1].path, "league/prices/week-01.yml");
  assert.equal(pairs[1].sidecar, "league/prices/week-01.sha256");
});

test("writeSealedRecord seals, reads back intact, and refuses a second write", () => {
  // A scratch directory under the repo (writeSealedRecord takes repo-relative
  // paths). The `.tmp-` name is gitignored and the directory is removed after.
  const rel = `tests/.tmp-sealed-${process.pid}/week-01.yml`;
  try {
    const written = writeSealedRecord(rel, CONTENT, WRITTEN_AT);
    assert.equal(written.sidecar, `tests/.tmp-sealed-${process.pid}/week-01.sha256`);
    const back = readSealedRecord(rel);
    assert.equal(back.state, "sealed");
    assert.equal(back.content, CONTENT);
    assert.throws(() => writeSealedRecord(rel, `${CONTENT}# again\n`, WRITTEN_AT), /write-once/);
  } finally {
    rmSync(paths.from("tests", `.tmp-sealed-${process.pid}`), { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------- the real league */

test("EVERY sealed record in league/ is intact (zero records is a pass)", () => {
  const pairs = listSealedRecords();
  const failures = [];
  for (const p of pairs) {
    const r = verifySealed({
      path: p.path,
      content: readTextIfExists(paths.from(p.path)),
      sidecarText: readTextIfExists(paths.from(p.sidecar)),
      hash: sha256,
    });
    if (!r.ok || r.state !== "sealed") failures.push(r.message);
  }
  assert.deepEqual(failures, [], failures.join("\n\n"));
});
