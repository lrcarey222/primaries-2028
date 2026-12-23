/* ============================================================================
   ROSTER — the team register: the Chair's list of teams and the Firebase
   sign-in each one submits from (league/roster.yml). Pure.
   ----------------------------------------------------------------------------
   docs/design.md sections 5 and 15. Identity is a Firebase Auth uid (approved
   by the Chair on 2026-11-30 under GUARDRAIL 7). A manager signs in on My Team
   with an email link and claims a team id once, before
   calendar.draft.signup_deadline; the database rules (lib/firebase_rules.js)
   make each id unique and each sign-in hold at most one. The Chair then
   CONFIRMS the binding here, by committing league/roster.yml
   (scripts/34_pull_teams.mjs proposes the entries from the signups). Git, not
   Firebase, is what the scorer trusts:

     - scripts/33_pull_moves.mjs accepts a waiver claim or trade offer stored
       under uid U only when this register binds U to the team in the record.
       Anything from another uid is logged and set aside.
     - scripts/32_file_move.mjs (the Chair's manual path) accepts only teams in
       the register once it lists anyone.
     - the draft (league/draft.yml) and every weekly run use exactly these teams.

   (The file keeps its name, roster.yml, as the Chair asked; the candidates on
   each team's roster live in league/rosters/week-NN.yml.)

   league/roster.yml shape (validated by rosterSchema):

     version: 1
     teams:
       - id: m1                  the team id used in claims, trades and the ledger
         uid: <firebase uid>     the sign-in that submits for m1; null = the
                                 team files only through the Chair
         name: Zara Alpha        optional display name (from the signup)
         note: ...               optional
   ============================================================================ */
import { S } from "./schema.js";
import { TEAM_ID } from "./rosters.js";

/** A Firebase Auth uid as the database stores it: a plain key, at most 128 characters. */
export const FIREBASE_UID = /^[A-Za-z0-9_-]{1,128}$/;

const teamSchema = S.object(
  {
    id: S.string({ pattern: TEAM_ID }),
    uid: S.nullable(S.string({ pattern: FIREBASE_UID })),
    name: S.nullable(S.string()),
    note: S.nullable(S.string()),
  },
  { optional: ["uid", "name", "note"] },
);

export const rosterSchema = S.object({
  version: S.number({ integer: true, min: 1 }),
  teams: S.nullable(S.array(teamSchema)),
});

/** Cross-field checks: duplicate ids or uids, more teams than teams.max. */
export function checkRoster(doc, { maxTeams } = {}) {
  const errors = [];
  const warnings = [];
  const list = doc?.teams ?? [];
  const ids = new Set();
  const uids = new Map();
  for (const d of list) {
    if (ids.has(d.id)) errors.push(`team id ${d.id} is listed twice`);
    ids.add(d.id);
    if (d.uid) {
      if (uids.has(d.uid)) errors.push(`Firebase uid ${d.uid} is bound to both ${uids.get(d.uid)} and ${d.id}`);
      uids.set(d.uid, d.id);
    }
  }
  if (Number.isInteger(maxTeams) && list.length > maxTeams)
    errors.push(`${list.length} teams listed, more than teams.max (${maxTeams})`);
  if (!list.length) warnings.push("no teams yet: the draft cannot start and Firebase claims are set aside until the Chair confirms the register (npm run pull-teams)");
  const unbound = list.filter((d) => !d.uid).map((d) => d.id);
  if (list.length && unbound.length)
    warnings.push(`no Firebase sign-in bound to ${unbound.join(", ")}: they can file only through the Chair`);
  return { errors, warnings };
}

/** The registered teams, [{id, name}], in id order. [] when the register is empty or absent. */
export function registeredTeams(doc) {
  return (doc?.teams ?? []).map((t) => ({ id: t.id, name: t.name ?? t.id })).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/**
 * The register as a lookup, or null when it lists nobody (or the file is absent).
 * @returns {{ids: string[], has: (id) => boolean, uidOf: (id) => string|null|undefined,
 *            idOfUid: (uid) => string|undefined, nameOf: (id) => string|null|undefined} | null}
 */
export function rosterIndex(doc) {
  const list = doc?.teams ?? [];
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
 * May this submission count for `team`?
 *
 * @param {object} args
 *   roster  rosterIndex() output, or null
 *   team    the team id named in the record
 *   uid     the Firebase uid the record was stored under; omit for a file the
 *           Chair files by hand
 * @returns {{ok: true} | {ok: false, reason: string}}
 */
export function checkSubmitter({ roster, team, uid }) {
  const viaFirebase = uid !== undefined && uid !== null;
  if (!roster) {
    return viaFirebase
      ? { ok: false, reason: "Firebase claims and offers are set aside until the Chair confirms the teams and their sign-ins in league/roster.yml (npm run pull-teams)" }
      : { ok: true };
  }
  if (!roster.has(team))
    return { ok: false, reason: `${team} is not in the team register (league/roster.yml). Check your team id, or ask the Chair to add you` };
  if (!viaFirebase) return { ok: true };
  const bound = roster.uidOf(team);
  if (bound !== uid)
    return { ok: false, reason: `the Firebase sign-in ${uid} is not the one bound to ${team} in the register. Only ${team}'s own sign-in can submit for ${team}` };
  return { ok: true };
}

/**
 * Propose register entries from the Firebase signups. Pure; the Chair confirms
 * by committing league/roster.yml.
 *
 * @param {object} args
 *   signups   {uid: {team, name, at}} from /<root>/signups
 *   teamIds   {team: uid} from /<root>/team_ids (optional; checked when given)
 *   rosterDoc the current league/roster.yml (or undefined)
 *   maxTeams  league.teams.max
 * @returns {{add: object[], bind: object[], same: string[], problems: string[]}}
 *
 * Signups are taken in server-time order (earliest first). Once the register
 * plus the additions reaches maxTeams, every later signup is listed as a
 * problem instead of proposed: the Chair reviews the list and edits by hand.
 */
export function proposeRoster({ signups, teamIds, rosterDoc, maxTeams }) {
  const list = rosterDoc?.teams ?? [];
  const byId = new Map(list.map((d) => [d.id, d]));
  const byUid = new Map(list.filter((d) => d.uid).map((d) => [d.uid, d.id]));
  const add = [];
  const bind = [];
  const same = [];
  const problems = [];
  const entries = Object.entries(signups ?? {}).sort(([, a], [, b]) => (Number(a?.at) || 0) - (Number(b?.at) || 0) || String(a?.team).localeCompare(String(b?.team)));
  for (const [uid, signup] of entries) {
    const id = signup?.team;
    if (!FIREBASE_UID.test(uid)) { problems.push(`signup under "${uid}": not a Firebase uid`); continue; }
    if (typeof id !== "string" || !TEAM_ID.test(id)) { problems.push(`signup by ${uid}: "${id}" is not a team id`); continue; }
    if (teamIds && teamIds[id] !== uid) {
      problems.push(`signup by ${uid} for ${id}: team_ids/${id} is ${JSON.stringify(teamIds[id] ?? null)}, not this uid`);
      continue;
    }
    const name = typeof signup.name === "string" && signup.name.trim() ? signup.name.trim() : null;
    const boundId = byUid.get(uid);
    const existing = byId.get(id);
    if (boundId && boundId !== id) { problems.push(`${uid} signed up for ${id}, but the register binds that sign-in to ${boundId}`); continue; }
    if (existing?.uid && existing.uid !== uid) { problems.push(`${id} is bound to ${existing.uid} in the register, but ${uid} signed up for it`); continue; }
    if (existing?.uid === uid) { same.push(id); continue; }
    if (existing) { bind.push({ id, uid, name: existing.name ?? name }); continue; }
    if (Number.isInteger(maxTeams) && list.length + add.length >= maxTeams) {
      problems.push(
        `signup by ${uid} for ${id}${name ? ` (${name})` : ""} not proposed: the register would list more than teams.max ` +
          `(${maxTeams}) teams. The earliest signups were proposed; edit league/roster.yml by hand to seat this one instead`,
      );
      continue;
    }
    add.push({ id, uid, name });
  }
  return { add, bind, same, problems };
}

/** league/roster.yml with the proposal applied (bindings filled, additions appended). */
export function applyProposal(rosterDoc, { add = [], bind = [] }) {
  const list = (rosterDoc?.teams ?? []).map((d) => {
    const b = bind.find((x) => x.id === d.id);
    return b ? { ...d, uid: b.uid, ...(d.name || !b.name ? {} : { name: b.name }) } : { ...d };
  });
  for (const a of add) list.push({ id: a.id, uid: a.uid, ...(a.name ? { name: a.name } : {}) });
  return { version: rosterDoc?.version ?? 1, teams: list };
}
