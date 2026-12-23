/* ============================================================================
   LOCKS — write-once sealing for league records.
   ----------------------------------------------------------------------------
   GUARDRAIL 5: sealed records are write-once. Two kinds exist (docs/design.md
   section 14):

     league/prices/draft.yml              the draft-pool lock: who can be drafted,
                                          and the draft board's prices
     league/prices/week-NN.yml            the weekly price lock: every listed or
                                          rostered candidate's reference price,
                                          eligibility and settlement at lock NN
     league/transactions/week-NN.yml      the weekly run: trades and waivers as
                                          processed at lock NN (NN >= 01)

   Each is written once, at the moment it becomes true, with a sidecar
   `week-NN.sha256` (or `draft.sha256`) beside it holding a content hash. Any later edit changes the
   content and therefore the hash, and verifySealed() fails — and the test suite
   loops over every sealed file in the repo, so `npm test` fails too. Rewriting
   the sidecar as well is possible (this is git, not a vault), but it is no longer
   SILENT: it is a visible diff to a file whose only purpose is to be immutable.

   A legitimate correction is never an edit to a sealed file. It is a ruling in
   league/overrides.yml, applied as an input on top.

   Pure, and browser-safe: the hash function is injected rather than imported, so
   this module pulls in no node builtins. scripts/lib/io.js supplies sha256 and
   writeSealedRecord(), which is the only path that should write these files.
   ============================================================================ */

/** The sealed record kinds, and the league/ subdirectory each lives in. */
export const SEALED_KINDS = Object.freeze({
  prices: "league/prices",
  transactions: "league/transactions",
});

export const SEALED_DIRS = Object.freeze(Object.values(SEALED_KINDS));

/** `week-03.yml` (lock 3) or `draft.yml` (the draft-pool lock); anything else does not match. */
export const RECORD_NAME = /^(?:week-(\d{2})|(draft))\.yml$/;
export const SIDECAR_NAME = /^(?:week-(\d{2})|(draft))\.sha256$/;

const TAG_WIDTH = 2; // literal-ok: week NN is two digits in file names
/** RECORD_NAME / SIDECAR_NAME capture group 2 holds "draft". */
const DRAFT_GROUP = 2; // literal-ok: the regex capture group of the draft name
/** The draft-pool lock's tag: league/prices/draft.yml. */
export const DRAFT_TAG = "draft";

/** `week-03` for 3, `draft` for "draft". */
export function recordTag(which) {
  if (which === DRAFT_TAG) return DRAFT_TAG;
  if (!Number.isInteger(which) || which < 0) throw new TypeError(`a lock index must be a whole number >= 0 (or "draft"), got ${which}`);
  return `week-${String(which).padStart(TAG_WIDTH, "0")}`;
}

/**
 * Repo-relative path of a sealed record:
 *   sealedRecordPath("prices", 3)         -> league/prices/week-03.yml
 *   sealedRecordPath("prices", "draft")   -> league/prices/draft.yml
 *   sealedRecordPath("transactions", 3)   -> league/transactions/week-03.yml (lock 1 on)
 */
export function sealedRecordPath(kind, which) {
  const dir = SEALED_KINDS[kind];
  if (!dir) throw new TypeError(`unknown sealed record kind "${kind}" (expected ${Object.keys(SEALED_KINDS).join(" or ")})`);
  if (kind === "transactions" && (which === DRAFT_TAG || which === 0))
    throw new TypeError("transactions run from lock 1: there is no draft or lock-0 transaction record");
  return `${dir}/${recordTag(which)}.yml`;
}

/** league/prices/week-03.yml -> league/prices/week-03.sha256 */
export function sidecarPathFor(recordPath) {
  if (!/\.yml$/.test(recordPath)) throw new TypeError(`not a .yml record path: ${recordPath}`);
  return recordPath.replace(/\.yml$/, ".sha256");
}

/**
 * Build the sidecar record written alongside a sealed file.
 * @param {string} content   exact text of the record as written
 * @param {string} writtenAt civil datetime string (the lock or resolution moment)
 * @param {(s: string) => string} hash
 */
export function seal(content, writtenAt, hash) {
  return {
    algorithm: "sha256",
    digest: hash(content),
    written_at: writtenAt,
    bytes: content.length,
  };
}

export function serialiseSidecar(s) {
  // Deliberately a flat, boring, one-line-per-field format rather than YAML: the
  // sidecar must be readable and diffable even if the YAML parser is what broke.
  return [
    `algorithm ${s.algorithm}`,
    `digest ${s.digest}`,
    `written_at ${s.written_at}`,
    `bytes ${s.bytes}`,
    "",
  ].join("\n");
}

export function parseSidecar(text) {
  const out = {};
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const sp = trimmed.indexOf(" ");
    if (sp === -1) continue;
    out[trimmed.slice(0, sp)] = trimmed.slice(sp + 1);
  }
  return {
    algorithm: out.algorithm,
    digest: out.digest,
    written_at: out.written_at,
    bytes: out.bytes === undefined ? undefined : Number(out.bytes),
  };
}

/**
 * Verify one sealed record against its sidecar.
 *
 * `state` is one of:
 *   not_yet_written  neither file exists. Legal before the record's moment.
 *   sealed           both exist and match. The only legal state afterwards.
 *   unsealed         the record exists with no sidecar — written by something
 *                    that bypassed the sealing path.
 *   orphan_sidecar   the sidecar exists but the record does not.
 *   modified         both exist and the digest does not match.
 *
 * @param {object} args
 *   path         repo-relative record path, for messages
 *   content      record text, or undefined if absent
 *   sidecarText  sidecar text, or undefined if absent
 *   hash         (s) => hex digest
 */
export function verifySealed({ path = "sealed record", content, sidecarText, hash }) {
  const sidecar = /\.yml$/.test(path) ? sidecarPathFor(path) : `${path} sidecar`;
  const hasRecord = typeof content === "string";
  const hasSidecar = typeof sidecarText === "string" && sidecarText.trim() !== "";

  if (!hasRecord && !hasSidecar)
    return { ok: true, state: "not_yet_written", path, message: `${path} has not been written yet` };
  if (hasRecord && !hasSidecar)
    return {
      ok: false, state: "unsealed", path,
      message: `${path} exists but ${sidecar} does not. Sealed records must be written through the ` +
        `sealing path (scripts/lib/io.js writeSealedRecord) so they can be verified afterwards.`,
    };
  if (!hasRecord && hasSidecar)
    return {
      ok: false, state: "orphan_sidecar", path,
      message: `${sidecar} exists but ${path} is missing. The record was deleted after it was sealed.`,
    };

  const s = parseSidecar(sidecarText);
  const actual = hash(content);
  if (actual !== s.digest) {
    return {
      ok: false, state: "modified", path,
      message:
        `${path} has been modified since it was sealed at ${s.written_at}.\n` +
        `  sealed digest: ${s.digest}\n` +
        `  actual digest: ${actual}\n` +
        `  sealed length: ${s.bytes} bytes, actual: ${content.length} bytes\n` +
        `Sealed records are write-once: every team scored, claimed and traded against these numbers. If a change is ` +
        `legitimate, it belongs in league/overrides.yml as a ruling by the Chair, applied on top — ` +
        `not as an edit to the sealed file.`,
      sealed: s,
      actual,
    };
  }
  return { ok: true, state: "sealed", path, message: `${path} sealed at ${s.written_at} and intact`, sealed: s };
}

/**
 * May a sealed record be written now? Only if neither it nor its sidecar exists.
 * There is no force flag: to unseal, delete both files by hand in a commit that
 * says why.
 */
export function canWriteSealed({ path = "sealed record", existingContent, existingSidecar }) {
  if (typeof existingContent === "string" || (typeof existingSidecar === "string" && existingSidecar.trim() !== ""))
    return {
      ok: false,
      reason: `${path} is already sealed (or half-written). Sealed records are write-once; a correction ` +
        `is a ruling in league/overrides.yml.`,
    };
  return { ok: true, reason: null };
}

/**
 * Pair up the file names found in one sealed directory, so a caller can verify
 * every record AND catch every orphan sidecar. Names that are neither a record
 * nor a sidecar (README.md, .gitkeep) are ignored.
 *
 * @param {string} dir         repo-relative directory, e.g. "league/prices"
 * @param {string[]} fileNames names in that directory
 * @returns {{tag: string, k: number|null, path: string, sidecar: string, hasRecord: boolean, hasSidecar: boolean}[]}
 *   k is the lock index (null for the draft-pool lock, which sorts first)
 */
export function pairSealedFiles(dir, fileNames) {
  const byTag = new Map();
  for (const name of fileNames) {
    const rec = RECORD_NAME.exec(name);
    const side = SIDECAR_NAME.exec(name);
    const m = rec ?? side;
    if (!m) continue;
    const isDraft = Boolean(m[DRAFT_GROUP]);
    const tag = isDraft ? DRAFT_TAG : `week-${m[1]}`;
    const entry = byTag.get(tag) ?? {
      tag,
      k: isDraft ? null : Number(m[1]),
      path: `${dir}/${tag}.yml`,
      sidecar: `${dir}/${tag}.sha256`,
      hasRecord: false,
      hasSidecar: false,
    };
    if (rec) entry.hasRecord = true;
    if (side) entry.hasSidecar = true;
    byTag.set(tag, entry);
  }
  const order = (e) => (e.k === null ? -1 : e.k);
  return [...byTag.values()].sort((a, b) => order(a) - order(b));
}
