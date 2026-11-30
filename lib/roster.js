/* ============================================================================
   ROSTER — the Chair's list of delegates and the Firebase sign-in each one
   submits from (league/roster.yml). Pure.
   ----------------------------------------------------------------------------
   docs/design.md section 5. Identity is a Firebase Auth uid (approved by the
   Chair on 2026-11-30 under GUARDRAIL 7). A delegate signs in on the Pledge Card
   with an email link and claims a delegate id once; the database rules
   (lib/firebase_rules.js) make each id unique and each sign-in hold at most one.
   The Chair then CONFIRMS the binding here, by committing league/roster.yml
   (scripts/34_pull_claims.mjs proposes the entries from the claims). Git, not
   Firebase, is what the scorer trusts:

     - scripts/33_pull_pledges.mjs accepts a commitment or reveal stored under
       uid U only when this roster binds U to the delegate id in the record.
       Pledges from any other uid are logged and set aside.
     - scripts/32_ingest_pledge.mjs (the Chair's manual path, for files handed
       over by other means) accepts only ids on the roster once it lists anyone.
     - scripts/30_resolve_ballot.mjs seats exactly the roster on the First
       Ballot, instead of every id that happened to commit.

   league/roster.yml shape (validated by rosterSchema):

     version: 1
     delegates:
       - id: m1                  the delegate id used in Pledge Cards
         uid: <firebase uid>     the sign-in that submits for m1; null = the
                                 delegate submits only through the Chair
         name: Zara Alpha        optional display name (from the claim)
         note: ...               optional
   ============================================================================ */
import { S } from "./schema.js";
import { MANAGER_ID } from "./pledge.js";

/** A Firebase Auth uid as the database stores it: a plain key, at most 128 characters. */
export const FIREBASE_UID = /^[A-Za-z0-9_-]{1,128}$/;

const delegateSchema = S.object(
  {
    id: S.string({ pattern: MANAGER_ID }),
    uid: S.nullable(S.string({ pattern: FIREBASE_UID })),
    name: S.nullable(S.string()),
    note: S.nullable(S.string()),
  },
  { optional: ["uid", "name", "note"] },
);

export const rosterSchema = S.object({
  version: S.number({ integer: true, min: 1 }),
  delegates: S.nullable(S.array(delegateSchema)),
});

/** Cross-field checks: duplicate ids or uids, more delegates than seats. */
export function checkRoster(doc, { maxManagers } = {}) {
  const errors = [];
  const warnings = [];
  const list = doc?.delegates ?? [];
  const ids = new Set();
  const uids = new Map();
  for (const d of list) {
    if (ids.has(d.id)) errors.push(`delegate id ${d.id} is listed twice`);
    ids.add(d.id);
    if (d.uid) {
      if (uids.has(d.uid)) errors.push(`Firebase uid ${d.uid} is bound to both ${uids.get(d.uid)} and ${d.id}`);
      uids.set(d.uid, d.id);
    }
  }
  if (Number.isInteger(maxManagers) && list.length > maxManagers)
    errors.push(`${list.length} delegates listed, more than managers.max (${maxManagers})`);
  if (!list.length) warnings.push("no delegates yet: Firebase pledges are set aside until the Chair confirms the roster (npm run pull-claims)");
  const unbound = list.filter((d) => !d.uid).map((d) => d.id);
  if (list.length && unbound.length)
    warnings.push(`no Firebase sign-in bound to ${unbound.join(", ")}: they can submit only through the Chair`);
  return { errors, warnings };
}

/**
 * The roster as a lookup, or null when it lists nobody (or the file is absent).
 * @returns {{ids: string[], has: (id) => boolean, uidOf: (id) => string|null|undefined,
 *            idOfUid: (uid) => string|undefined, nameOf: (id) => string|null|undefined} | null}
 */
export function rosterIndex(doc) {
  const list = doc?.delegates ?? [];
  if (!list.length) return null;
  const byId = new Map(list.map((d) => [d.id, d]));
  const byUid = new Map(list.filter((d) => d.uid).map((d) => [d.uid, d.id]));
  return {
    ids: [...byId.keys()].sort(),
    has: (id) => byId.has(id),
    uidOf: (id) => byId.get(id)?.uid ?? (byId.has(id) ? null : undefined),
    idOfUid: (uid) => byUid.get(uid),
    nameOf: (id) => byId.get(id)?.name ?? null,
  };
}

/**
 * May this submission count for `manager`?
 *
 * @param {object} args
 *   roster   rosterIndex() output, or null
 *   manager  the delegate id named in the record
 *   uid      the Firebase uid the record was stored under; omit for a file the
 *            Chair ingests by hand
 * @returns {{ok: true} | {ok: false, reason: string}}
 */
export function checkSubmitter({ roster, manager, uid }) {
  const viaFirebase = uid !== undefined && uid !== null;
  if (!roster) {
    return viaFirebase
      ? { ok: false, reason: "Firebase pledges are set aside until the Chair confirms the delegates and their sign-ins in league/roster.yml (npm run pull-claims)" }
      : { ok: true };
  }
  if (!roster.has(manager))
    return { ok: false, reason: `${manager} is not on the Chair's roster (league/roster.yml). Check your delegate id, or ask the Chair to add you` };
  if (!viaFirebase) return { ok: true };
  const bound = roster.uidOf(manager);
  if (bound !== uid)
    return { ok: false, reason: `the Firebase sign-in ${uid} is not the one bound to ${manager} on the roster. Only ${manager}'s own sign-in can submit for ${manager}` };
  return { ok: true };
}

/**
 * Propose roster entries from the Firebase claims. Pure; the Chair confirms by
 * committing league/roster.yml.
 *
 * @param {object} args
 *   claims      {uid: {id, name, at}} from /<root>/claims
 *   claimedIds  {id: uid} from /<root>/claimed_ids (optional; checked when given)
 *   rosterDoc   the current league/roster.yml (or undefined)
 *   maxManagers league.managers.max
 * @returns {{add: object[], bind: object[], same: string[], problems: string[]}}
 *   add   new entries {id, uid, name}
 *   bind  existing ids with no uid yet that a claim fills {id, uid, name}
 *   same  ids already bound to the claiming uid
 *   problems  claims the Chair must look at (nothing is proposed for them)
 *
 * Claims are taken in server-time order (earliest first). Once the roster plus
 * the additions reaches maxManagers, every later claim is listed as a problem
 * instead of proposed, so one stray or squatted claim never blocks the proposal
 * for everyone else: the Chair reviews the list and swaps entries by hand.
 */
export function proposeRoster({ claims, claimedIds, rosterDoc, maxManagers }) {
  const list = rosterDoc?.delegates ?? [];
  const byId = new Map(list.map((d) => [d.id, d]));
  const byUid = new Map(list.filter((d) => d.uid).map((d) => [d.uid, d.id]));
  const add = [];
  const bind = [];
  const same = [];
  const problems = [];
  const entries = Object.entries(claims ?? {}).sort(([, a], [, b]) => (Number(a?.at) || 0) - (Number(b?.at) || 0) || String(a?.id).localeCompare(String(b?.id)));
  for (const [uid, claim] of entries) {
    const id = claim?.id;
    if (!FIREBASE_UID.test(uid)) { problems.push(`claim under "${uid}": not a Firebase uid`); continue; }
    if (typeof id !== "string" || !MANAGER_ID.test(id)) { problems.push(`claim by ${uid}: "${id}" is not a delegate id`); continue; }
    if (claimedIds && claimedIds[id] !== uid) {
      problems.push(`claim by ${uid} for ${id}: claimed_ids/${id} is ${JSON.stringify(claimedIds[id] ?? null)}, not this uid`);
      continue;
    }
    const name = typeof claim.name === "string" && claim.name.trim() ? claim.name.trim() : null;
    const boundId = byUid.get(uid);
    const existing = byId.get(id);
    if (boundId && boundId !== id) { problems.push(`${uid} claimed ${id}, but the roster binds that sign-in to ${boundId}`); continue; }
    if (existing?.uid && existing.uid !== uid) { problems.push(`${id} is bound to ${existing.uid} on the roster, but ${uid} claimed it`); continue; }
    if (existing?.uid === uid) { same.push(id); continue; }
    if (existing) { bind.push({ id, uid, name: existing.name ?? name }); continue; }
    if (Number.isInteger(maxManagers) && list.length + add.length >= maxManagers) {
      problems.push(
        `claim by ${uid} for ${id}${name ? ` (${name})` : ""} not proposed: the roster would list more than managers.max ` +
          `(${maxManagers}) delegates. The earliest claims were proposed; edit league/roster.yml by hand to seat this one instead`,
      );
      continue;
    }
    add.push({ id, uid, name });
  }
  return { add, bind, same, problems };
}

/** league/roster.yml with the proposal applied (bindings filled, additions appended). */
export function applyProposal(rosterDoc, { add = [], bind = [] }) {
  const list = (rosterDoc?.delegates ?? []).map((d) => {
    const b = bind.find((x) => x.id === d.id);
    return b ? { ...d, uid: b.uid, ...(d.name || !b.name ? {} : { name: b.name }) } : { ...d };
  });
  for (const a of add) list.push({ id: a.id, uid: a.uid, ...(a.name ? { name: a.name } : {}) });
  return { version: rosterDoc?.version ?? 1, delegates: list };
}
