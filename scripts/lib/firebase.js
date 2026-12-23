/* ============================================================================
   FIREBASE (node side) — read-only REST access to the Realtime Database.
   ----------------------------------------------------------------------------
   docs/design.md section 15. The pull scripts (33, 34) read from Firebase; they
   never write to it. REST only, no SDK, no new dependency:

     GET <databaseURL>/<path>.json            (public nodes: acceptances and vetoes
                                               at once; waiver claims, offers and
                                               sent/ pointers after the claim deadline)
     GET <databaseURL>/<path>.json?auth=<id token>   (signups: signed-in only)

   `fetchImpl` is injectable so tests never make a live request. A console
   export (Realtime Database -> ⋮ -> Export JSON) can stand in for the live
   database with fromExport().
   ============================================================================ */

/** The database origin without a trailing slash. */
export function databaseOrigin(firebaseCfg) {
  const url = firebaseCfg?.web?.databaseURL;
  if (!url) throw new Error("config/firebase.yml has no web.databaseURL: Firebase is not configured (docs/firebase-setup.md)");
  return String(url).replace(/\/+$/, "");
}

/** <databaseURL>/<path>.json[?auth=token] */
export function restUrl(firebaseCfg, path, idToken) {
  const clean = String(path).replace(/^\/+|\/+$/g, "");
  const q = idToken ? `?auth=${encodeURIComponent(idToken)}` : "";
  return `${databaseOrigin(firebaseCfg)}/${clean}.json${q}`;
}

/**
 * GET one node. Resolves to its value ({} when the node is empty).
 * Throws with the HTTP status on any non-2xx answer ("Permission denied" is a 401).
 */
export async function firebaseGet({ firebaseCfg, path, idToken, fetchImpl = globalThis.fetch, userAgent }) {
  const url = restUrl(firebaseCfg, path, idToken);
  let res;
  try {
    res = await fetchImpl(url, { method: "GET", headers: { accept: "application/json", ...(userAgent ? { "user-agent": userAgent } : {}) } });
  } catch (e) {
    throw new Error(`could not reach Firebase at ${databaseOrigin(firebaseCfg)}: ${e.message}`);
  }
  const text = await res.text();
  let body;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  if (!res.ok) {
    const why = body && typeof body === "object" && body.error ? body.error : String(body ?? "").slice(0, 200);
    const err = new Error(`Firebase answered ${res.status} for /${path}: ${why}`);
    err.status = res.status;
    throw err;
  }
  return body ?? {};
}

/** The value at `path` inside a console export of the database (the whole tree or the root's subtree). */
export function fromExport(exported, path, root) {
  const parts = String(path).split("/").filter(Boolean);
  const walk = (node, keys) => keys.reduce((n, k) => (n && typeof n === "object" ? n[k] : undefined), node);
  let v = walk(exported, parts);
  // An export of just the /<root> node lacks the first segment.
  if (v === undefined && root && parts[0] === root) v = walk(exported, parts.slice(1));
  return v ?? {};
}

/* --------------------------------------------------------------------------
   The database layout (docs/design.md section 15). One definition, shared with
   My Team and the rules generator: lib/firebase_rules.js dbPaths().
   -------------------------------------------------------------------------- */

/** wNN: the per-week key under waivers/, offers/, sent/, accepted/ and vetoes/. */
export { weekKey } from "../../lib/firebase_rules.js";

/** Paths under /<root> (lib/firebase_rules.js dbPaths). */
export { dbPaths as movePaths } from "../../lib/firebase_rules.js";
