/* Firebase identity and transport (docs/design.md section 15,
   docs/firebase-setup.md), offline: the civil-time conversion, the generated
   security rules (exercised write by write against an offline rules simulator,
   tests/unit/rules-sim.mjs), the records My Team writes, the config schema,
   and the pull scripts (33 claims, trades and vetoes; 34 teams; the intake
   limits shared with the hand filing). No test makes a live request; fictional
   ZZ ids and uids only. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import yaml from "js-yaml";
import { loadConfigs, readTextIfExists } from "../../scripts/lib/io.js";
import { validate } from "../../lib/schema.js";
import { buildWeeks, draftWindow, weekAt, civilToEpochMs, epochToCivil, formatCivil, zoneOffsetMs } from "../../lib/calendar.js";
import {
  buildDatabaseRules, renderDatabaseRules, dbPaths, weekKey, weekInstants, claimsMaxLength, termsMaxLength,
  signupUpdate, waiverRecord, offerUpdate, acceptRecord, vetoRecord,
  VERIFIED_SIGN_IN, SERVER_TIMESTAMP, ID_MAX_LENGTH, NAME_MAX_LENGTH, RULES_MAX_BYTES,
} from "../../lib/firebase_rules.js";
import { canonicalClaims, parseClaims } from "../../lib/waivers.js";
import { canonicalTerms, parseTerms } from "../../lib/trades.js";
import { proposeRoster, applyProposal, rosterSchema, checkRoster } from "../../lib/roster.js";
import * as firebaseSchema from "../../config/schema/firebase.schema.js";
import { vetoesSchema } from "../../config/schema/moves.schema.js";
import { restUrl, fromExport, movePaths, firebaseGet } from "../../scripts/lib/firebase.js";
import { planFile, intakeProblems } from "../../scripts/lib/moves.js";
import { fetchMoves, planMoves, vetoEntries, vetoesText, parseArgs as pullArgs } from "../../scripts/33_pull_moves.mjs";
import { fetchSignups, rosterText } from "../../scripts/34_pull_teams.mjs";
import { rulesText, rulesInputs, RULES_PATH } from "../../scripts/40_firebase_rules.mjs";
import { buildBundle } from "../../scripts/01_build_config_bundle.mjs";
import { createDatabase } from "./rules-sim.mjs";
import { createFirebaseClient, memoryStorage, STORAGE_KEYS, TOKEN_HOST } from "../../team/firebase.js";

const CFG = loadConfigs();
const TZ = CFG.league.calendar.timezone;
const WEEKS = buildWeeks(CFG.league.calendar);
const DRAFT = draftWindow(CFG.league.calendar);
const ROOT = "superdelegates";
const P = dbPaths(ROOT);
const ms = (civil) => civilToEpochMs(civil, TZ);
const utc = (...a) => Date.UTC(...a);
const user = (uid, verified = true) => ({ uid, token: { email_verified: verified } });

/* Fictional sign-ins: four managers (the Chair plays as m4) and a stranger. */
const UID = { m1: "zzUidAlpha0001", m2: "zzUidBravo0002", m3: "zzUidCharlie03", m4: "zzUidChairDelta" };
const STRANGER = "zzUidStranger99";
const CHAIR = UID.m4;
const CHAIR_TEAM = "m4";
const W1 = weekAt(WEEKS, 1);
const T1 = weekInstants(W1, TZ);
const LAST_TRADE = WEEKS.filter((w) => w.trades_open).at(-1);
const NO_TRADE = WEEKS.find((w) => w.k === LAST_TRADE.k + 1);
const IN_W1 = ms("2027-01-12T12:00"); // Tuesday of week 1
const BEFORE_SIGNUP = ms("2026-12-20T12:00");

/* A fictional, well-formed web config (never a real project). */
const WEB = {
  apiKey: "AIzaZZfakeKeyForTestsOnly000000000000000",
  authDomain: "zz-superdelegates-test.firebaseapp.com",
  databaseURL: "https://zz-superdelegates-test-default-rtdb.firebaseio.com",
  projectId: "zz-superdelegates-test",
  appId: "1:000000000000:web:0000000000000000",
};
const CONTINUE = "https://zz-owner.github.io/primaries-2028/team/index.html";
const FB = { enabled: true, root: ROOT, web: WEB, auth: { method: "email_link", continue_url: CONTINUE }, chair_team: CHAIR_TEAM };

const RULES = buildDatabaseRules({ ...rulesInputs(CFG), root: ROOT, chairTeam: CHAIR_TEAM });
const R = RULES.rules[ROOT];

/** A database with every team signed up (through the rules, before the deadline). */
function leagueDb(rules = RULES) {
  const db = createDatabase(rules);
  for (const [team, uid] of Object.entries(UID))
    assert.ok(db.update(signupUpdate({ root: ROOT, uid, team, name: `Team ${team}` }), { auth: user(uid), now: BEFORE_SIGNUP }), `signup ${team}`);
  return db;
}

/* Fictional terms and claims. */
const terms = (over = {}) => parseTerms({
  id: "m1-0a1b2c3d", week: 1, from: "m1", to: "m2",
  from_gives: { candidates: ["D-ZZALPHA"], faab: 0 }, to_gives: { candidates: ["D-ZZBRAVO"], faab: 3 }, ...over,
}).terms;
const claims = (team = "m1", week = 1) => parseClaims({ week, team, claims: [{ add: "R-ZZECHO", drop: "R-ZZFOXTROT", bid: 7, priority: 1 }] }).doc;

/* ======================================================= civil time -> instants */

test("civil league time converts to the right instant on both sides of every DST change", () => {
  assert.equal(ms("2027-01-15T21:00"), utc(2027, 0, 16, 2, 0), "a winter claim deadline is 02:00Z");
  assert.equal(ms("2027-07-16T21:00"), utc(2027, 6, 17, 1, 0), "a summer one is 01:00Z");
  assert.equal(ms("2027-03-13T21:00"), utc(2027, 2, 14, 2, 0));
  assert.equal(ms("2027-03-14T21:00"), utc(2027, 2, 15, 1, 0));
  assert.equal(ms("2027-11-06T21:00"), utc(2027, 10, 7, 1, 0));
  assert.equal(ms("2027-11-07T21:00"), utc(2027, 10, 8, 2, 0));
  assert.equal(zoneOffsetMs(utc(2027, 0, 1), TZ), -5 * 3600 * 1000);
  assert.throws(() => ms("2027-03-14T02:30"), /does not exist/);
  for (const w of WEEKS.filter((x) => x.k >= 1))
    for (const k of ["opens_at", "claim_deadline", "locks_at"]) assert.equal(formatCivil(epochToCivil(ms(w[k]), TZ)), w[k], `lock ${w.k} ${k}`);
});

test("each week's window opens at the previous lock and closes at its claim deadline; locks follow", () => {
  assert.equal(T1.key, "w01");
  assert.equal(T1.opens, ms("2027-01-09T00:00"));
  assert.equal(T1.deadline, ms("2027-01-15T21:00"));
  assert.equal(T1.locks_at, ms("2027-01-16T00:00"));
  assert.equal(weekInstants(weekAt(WEEKS, 0), TZ), null, "lock 0 has no window");
  const windows = WEEKS.map((w) => weekInstants(w, TZ)).filter(Boolean);
  for (let i = 1; i < windows.length; i += 1) {
    assert.ok(windows[i - 1].deadline < windows[i - 1].locks_at, "the claim deadline is before the lock");
    assert.equal(windows[i].opens, windows[i - 1].locks_at, "the next window opens at the lock");
  }
  assert.equal(weekKey(7), "w07");
  assert.equal(weekKey(61), "w61");
});

/* ======================================================= the rules document */

function walk(node, path, visit) {
  visit(node, path);
  if (node && typeof node === "object") for (const [k, v] of Object.entries(node)) if (!k.startsWith(".")) walk(v, [...path, k], visit);
}

test("the rules deny by default, list exactly the league's paths, and fit Firebase's size limit", () => {
  assert.equal(RULES.rules[".read"], false);
  assert.equal(RULES.rules[".write"], false);
  assert.deepEqual(RULES.rules.$other, { ".read": false, ".write": false });
  assert.deepEqual(R.$other, { ".read": false, ".write": false });
  assert.deepEqual(Object.keys(R).sort(), ["$other", "accepted", "offers", "sent", "signups", "team_ids", "vetoes", "waivers"]);
  const noChair = buildDatabaseRules({ ...rulesInputs(CFG), root: ROOT, chairTeam: null });
  assert.ok(!("vetoes" in noChair.rules[ROOT]), "no chair_team, no veto path");
  for (const r of [RULES, noChair]) assert.ok(Buffer.byteLength(renderDatabaseRules(r)) < RULES_MAX_BYTES / 2, "well inside 256 KB");
});

test("EVERY WRITE NEEDS A VERIFIED SIGN-IN; .read: true appears only on acceptances and vetoes", () => {
  assert.equal(VERIFIED_SIGN_IN, "auth != null && auth.token.email_verified === true");
  let writes = 0;
  walk(RULES, [], (n, path) => {
    if (!n || typeof n !== "object") return;
    const w = n[".write"];
    if (w !== undefined && w !== false) {
      writes += 1;
      assert.equal(typeof w, "string", `${path.join("/")}: a write grant must be a condition`);
      assert.ok(w.startsWith(VERIFIED_SIGN_IN), `${path.join("/")} write: ${w.slice(0, 80)}`);
    }
    const r = n[".read"];
    if (r === true) assert.match(path.join("/"), /^rules\/superdelegates\/(accepted|vetoes)$/);
    if (typeof r === "string" && r.includes("auth")) assert.ok(r.startsWith(VERIFIED_SIGN_IN), `${path.join("/")} read`);
  });
  assert.equal(writes, 9, "team_ids, signups, waivers, offers, withdrawn_at, declined_at, sent, accepted, vetoes");
});

test("THE WINDOWS ARE THE CALENDAR'S: every weekly window is in the rules, trade windows stop at the trade deadline", () => {
  const waiverWrite = R.waivers.$week.$uid[".write"];
  const offerWrite = R.offers.$week.$to.$id[".write"];
  for (const w of WEEKS.filter((x) => x.k >= 1)) {
    const t = weekInstants(w, TZ);
    const term = `$week === '${t.key}' && now >= ${t.opens} && now < ${t.deadline}`;
    assert.ok(waiverWrite.includes(term), `waivers ${t.key}`);
    assert.equal(offerWrite.includes(term), w.trades_open, `offers ${t.key} (trades_open ${w.trades_open})`);
  }
  assert.equal(LAST_TRADE.lock_date, CFG.league.calendar.trade_deadline instanceof Date
    ? CFG.league.calendar.trade_deadline.toISOString().slice(0, 10) : String(CFG.league.calendar.trade_deadline));
  assert.ok(R.signups.$uid[".write"].includes(`now < ${ms(DRAFT.signup_deadline)}`));
});

test("the builder refuses bad inputs, and the committed rules file is the generator's output", () => {
  const base = rulesInputs(CFG);
  assert.throws(() => buildDatabaseRules({ ...base, root: "bad/root" }), /plain key/);
  assert.throws(() => buildDatabaseRules({ ...base, weeks: WEEKS.slice(0, 1) }), /at least one weekly window/);
  assert.throws(() => buildDatabaseRules({ ...base, draft: null }), /signup_deadline/);
  assert.throws(() => buildDatabaseRules({ ...base, waivers: {} }), /max_claims/);
  assert.throws(() => buildDatabaseRules({ ...base, chairTeam: "not a team!" }), /chair_team/);
  assert.equal(renderDatabaseRules(buildDatabaseRules(base)), renderDatabaseRules(buildDatabaseRules(base)), "deterministic");
  assert.equal(readTextIfExists(RULES_PATH()), rulesText(CFG), "run `npm run firebase-rules`");
  assert.ok(rulesText(CFG).endsWith("}\n"));
});

/* ======================================================= signups */

test("SIGNUP: a team id and a sign-in are each claimed once, together, before the signup deadline", () => {
  const db = createDatabase(RULES);
  const opts = (uid, now = BEFORE_SIGNUP, verified = true) => ({ auth: user(uid, verified), now });
  assert.equal(db.update(signupUpdate({ root: ROOT, uid: UID.m1, team: "m1", name: "Zara Alpha" }), opts(UID.m1)), true);
  assert.deepEqual(db.get(P.signup(UID.m1)), { team: "m1", name: "Zara Alpha", at: BEFORE_SIGNUP }, "server time");
  assert.equal(db.get(P.teamId("m1")), UID.m1);
  // The id is taken; the sign-in already holds one; halves must match; both halves are needed.
  assert.equal(db.update(signupUpdate({ root: ROOT, uid: UID.m2, team: "m1", name: "B" }), opts(UID.m2)), false, "m1 is taken");
  assert.equal(db.update(signupUpdate({ root: ROOT, uid: UID.m1, team: "m3", name: "A again" }), opts(UID.m1)), false, "one team per sign-in");
  assert.equal(db.set(P.teamId("m2"), UID.m2, opts(UID.m2)), false, "team_ids alone");
  assert.equal(db.set(P.signup(UID.m2), { team: "m2", name: "B", at: SERVER_TIMESTAMP }, opts(UID.m2)), false, "signups alone");
  assert.equal(db.update({ [P.teamId("m2")]: UID.m2, [P.signup(UID.m2)]: { team: "m5", name: "B", at: SERVER_TIMESTAMP } }, opts(UID.m2)), false, "mismatched halves");
  assert.equal(db.update(signupUpdate({ root: ROOT, uid: UID.m2, team: "m2", name: "B" }), opts(UID.m3)), false, "for someone else's uid");
  assert.equal(db.update(signupUpdate({ root: ROOT, uid: UID.m2, team: "m2", name: "B" }), opts(UID.m2, BEFORE_SIGNUP, false)), false, "unverified");
  assert.equal(db.update(signupUpdate({ root: ROOT, uid: UID.m2, team: "m2", name: "B" }), opts(UID.m2, ms(DRAFT.signup_deadline))), false, "at the deadline");
  assert.equal(db.update(signupUpdate({ root: ROOT, uid: UID.m2, team: "x".repeat(ID_MAX_LENGTH + 1), name: "B" }), opts(UID.m2)), false, "id too long");
  assert.equal(db.update(signupUpdate({ root: ROOT, uid: UID.m2, team: "m2", name: "N".repeat(NAME_MAX_LENGTH + 1) }), opts(UID.m2)), false, "name too long");
  assert.equal(db.update({ ...signupUpdate({ root: ROOT, uid: UID.m2, team: "m2", name: "B" }), [P.signup(UID.m2)]: { team: "m2", name: "B", at: 5 } }, opts(UID.m2)), false, "a client-made time");
  assert.equal(db.update({ ...signupUpdate({ root: ROOT, uid: UID.m2, team: "m2", name: "B" }), [P.signup(UID.m2)]: { team: "m2", name: "B", at: SERVER_TIMESTAMP, extra: 1 } }, opts(UID.m2)), false, "an unknown field");
  assert.equal(db.update(signupUpdate({ root: ROOT, uid: UID.m2, team: "m2", name: "B" }), opts(UID.m2)), true);
  assert.equal(db.set(P.signup(UID.m2), null, opts(UID.m2)), false, "no deletes");
  // Reads: verified sign-ins only.
  assert.equal(db.canRead(P.signups(), { auth: user(STRANGER), now: IN_W1 }), true);
  assert.equal(db.canRead(P.signups(), { auth: user(STRANGER, false), now: IN_W1 }), false);
  assert.equal(db.canRead(P.teamIds(), { auth: null, now: IN_W1 }), false);
});

/* ======================================================= waiver claims */

test("WAIVERS ARE BLIND: a team writes only its own claims, inside the window, and nobody else reads them until the deadline", () => {
  const db = leagueDb();
  const at = { auth: user(UID.m1), now: IN_W1 };
  assert.equal(db.set(P.waiver(1, UID.m1), waiverRecord(claims("m1")), at), true);
  assert.equal(db.get(P.waiver(1, UID.m1)).claims, canonicalClaims(claims("m1")));
  assert.equal(db.get(P.waiver(1, UID.m1)).at, IN_W1);
  assert.equal(db.set(P.waiver(1, UID.m1), waiverRecord({ week: 1, team: "m1", claims: [] }), { ...at, now: IN_W1 + 1 }), true, "resubmitting replaces; an empty list withdraws");
  assert.equal(db.set(P.waiver(1, UID.m1), null, at), false, "no deletes");
  // Reads before the deadline: the owner only. After: everyone, unauthenticated.
  assert.equal(db.canRead(P.waiver(1, UID.m1), at), true);
  assert.equal(db.canRead(P.waiver(1, UID.m1), { auth: user(UID.m2), now: IN_W1 }), false, "another team");
  assert.equal(db.canRead(P.waivers(1), at), false, "not even the owner lists the week");
  assert.equal(db.canRead(P.waivers(1), { auth: null, now: T1.deadline - 1 }), false);
  assert.equal(db.canRead(P.waivers(1), { auth: null, now: T1.deadline }), true, "public at the claim deadline");
  assert.equal(db.canRead(P.waivers(2), { auth: null, now: T1.deadline }), false, "next week's are blind");
});

test("WAIVERS: impostors, strangers, wrong weeks, closed windows and malformed records are refused", () => {
  const db = leagueDb();
  const put = (uid, rec, { now = IN_W1, week = 1, as = uid, verified = true } = {}) => db.set(P.waiver(week, uid), rec, { auth: user(as, verified), now });
  assert.equal(put(UID.m2, waiverRecord(claims("m2")), { as: UID.m1 }), false, "under another sign-in");
  assert.equal(put(UID.m1, waiverRecord(claims("m2"))), false, "for a team not bound to this sign-in");
  assert.equal(put(STRANGER, waiverRecord(claims("m1"))), false, "a verified stranger with no team");
  assert.equal(put(UID.m1, waiverRecord(claims("m1")), { verified: false }), false, "unverified");
  assert.equal(put(UID.m1, waiverRecord(claims("m1")), { now: T1.opens - 1 }), false, "before the window (lock 0's week)");
  assert.equal(put(UID.m1, waiverRecord(claims("m1")), { now: T1.deadline }), false, "at the claim deadline");
  assert.equal(put(UID.m1, waiverRecord(claims("m1", 2)), { week: 2 }), false, "next week's window is not open");
  assert.equal(db.set(`${ROOT}/waivers/w1/${UID.m1}`, waiverRecord(claims("m1")), { auth: user(UID.m1), now: IN_W1 }), false, "a malformed week key");
  assert.equal(db.set(`${ROOT}/waivers/w99/${UID.m1}`, waiverRecord(claims("m1")), { auth: user(UID.m1), now: IN_W1 }), false, "a week outside the calendar");
  assert.equal(put(UID.m1, { ...waiverRecord(claims("m1")), at: IN_W1 - 60000 }), false, "a client-made time");
  assert.equal(put(UID.m1, { ...waiverRecord(claims("m1")), note: "x" }), false, "an unknown field");
  assert.equal(put(UID.m1, { team: "m1", at: SERVER_TIMESTAMP }), false, "no claims");
  assert.equal(put(UID.m1, { ...waiverRecord(claims("m1")), claims: "x".repeat(claimsMaxLength(CFG.scoring.waivers.max_claims) + 1) }), false, "too long");
  assert.equal(db.set(P.waiver(1, UID.m1), waiverRecord(claims("m1")), { auth: user(UID.m1), now: IN_W1 }), true, "the honest write still works");
  // The window of the last lock before the trade deadline and of the first after it: waivers run all season.
  const tNo = weekInstants(NO_TRADE, TZ);
  assert.equal(db.set(P.waiver(NO_TRADE.k, UID.m1), waiverRecord(claims("m1", NO_TRADE.k)), { auth: user(UID.m1), now: tNo.opens + 1 }), true);
});

test("a full claim list and a full trade fit the length caps", () => {
  const max = CFG.scoring.waivers.max_claims;
  const long = (p, i) => `${p}-ZZ${"Q".repeat(30)}${String.fromCharCode(65 + i)}`;
  const doc = { week: 90, team: "t".repeat(ID_MAX_LENGTH), claims: Array.from({ length: max }, (_, i) => ({ add: long("D", i), drop: long("R", i), bid: 100, priority: i + 1 })) };
  assert.ok(canonicalClaims(doc).length <= claimsMaxLength(max), `${canonicalClaims(doc).length} <= ${claimsMaxLength(max)}`);
  // The design bound: max_claims claims, every id at the full 48-character
  // allowance (docs/design.md section 15). A claim with no drop is shorter.
  const full = (p, i) => `${p}-ZZ${"Q".repeat(43)}${String.fromCharCode(65 + i)}`;
  assert.equal(full("D", 0).length, 48);
  const widest = { week: 90, team: "t".repeat(ID_MAX_LENGTH),
    claims: Array.from({ length: max }, (_, i) => ({ add: full("D", i), drop: full("R", i), bid: 100, priority: i + 1 })) };
  assert.ok(canonicalClaims(widest).length <= claimsMaxLength(max), `${canonicalClaims(widest).length} <= ${claimsMaxLength(max)}`);
  const noDrops = { ...widest, claims: widest.claims.map((c) => ({ ...c, drop: null })) };
  assert.ok(canonicalClaims(noDrops).length < canonicalClaims(widest).length);
  // The rules file carries the cap.
  const rules = JSON.stringify(buildDatabaseRules(rulesInputs(CFG)));
  assert.ok(rules.includes(`newData.val().length <= ${claimsMaxLength(max)}`), "database rules use claimsMaxLength(max_claims)");
  const side = (p) => ({ candidates: Array.from({ length: CFG.scoring.trades.max_per_side }, (_, i) => long(p, i)), faab: 100 });
  const team = "t".repeat(ID_MAX_LENGTH);
  const t = { id: `${team}-0a1b2c3d`, week: 60, from: team, to: `${"u".repeat(ID_MAX_LENGTH)}`, from_gives: side("D"), to_gives: side("R") };
  assert.ok(canonicalTerms(t).length <= termsMaxLength(CFG.scoring.trades.max_per_side));
});

/* ======================================================= trades */

const propose = (db, t, { uid = UID[t.from], now = IN_W1, ...over } = {}) => db.update(offerUpdate({ root: ROOT, terms: t, uid, ...over }), { auth: user(uid), now });

test("OFFERS: the proposer files the offer in the receiver's inbox with a sent/ pointer; only the two teams can read it until the deadline", () => {
  const db = leagueDb();
  const t = terms();
  assert.equal(propose(db, t), true);
  assert.deepEqual(db.get(P.offer(1, "m2", t.id)), { from: "m1", to: "m2", terms: canonicalTerms(t), by: UID.m1, at: IN_W1 });
  assert.equal(db.get(P.sentOffer(1, "m1", t.id)), "m2");
  const read = (path, uid, now = IN_W1) => db.canRead(path, { auth: uid ? user(uid) : null, now });
  assert.equal(read(P.inbox(1, "m2"), UID.m2), true, "the receiver lists its inbox");
  assert.equal(read(P.offer(1, "m2", t.id), UID.m1), true, "the proposer reads its offer");
  assert.equal(read(P.inbox(1, "m2"), UID.m1), false, "but not the receiver's whole inbox");
  assert.equal(read(P.sent(1, "m1"), UID.m1), true, "the proposer lists what it sent");
  assert.equal(read(P.sent(1, "m1"), UID.m2), false);
  assert.equal(read(P.offer(1, "m2", t.id), UID.m3), false, "a third team");
  assert.equal(read(P.offers(1), null), false);
  assert.equal(read(P.offers(1), null, T1.deadline), true, "public after the claim deadline");
  assert.equal(read(P.sent(1, "m1"), null, T1.deadline), true);
  assert.equal(propose(db, t), false, "write-once");
});

test("OFFERS: impersonation, self-trades, foreign ids, missing pointers and closed windows are refused", () => {
  const db = leagueDb();
  assert.equal(propose(db, terms(), { uid: UID.m3 }), false, "m3 proposing as m1");
  assert.equal(propose(db, terms({ id: "m1-0a1b2c3e", to: "m1" }), { uid: UID.m1 }), false, "a team cannot trade with itself");
  assert.equal(propose(db, { ...terms(), id: "m3-0a1b2c3d" }), false, "the id must start with the proposer's team");
  assert.equal(propose(db, terms(), { uid: UID.m1, now: T1.deadline }), false, "at the claim deadline");
  assert.equal(propose(db, terms({ week: 2 })), false, "next week's window is not open");
  const t = terms();
  assert.equal(db.set(P.offer(1, "m2", t.id), offerUpdate({ root: ROOT, terms: t, uid: UID.m1 })[P.offer(1, "m2", t.id)], { auth: user(UID.m1), now: IN_W1 }), false, "no sent/ pointer");
  assert.equal(db.set(P.sentOffer(1, "m1", t.id), "m2", { auth: user(UID.m1), now: IN_W1 }), false, "a pointer with no offer");
  const forged = offerUpdate({ root: ROOT, terms: t, uid: UID.m1 });
  forged[P.sentOffer(1, "m1", t.id)] = "m3";
  assert.equal(db.update(forged, { auth: user(UID.m1), now: IN_W1 }), false, "a pointer to another inbox");
  const byOther = offerUpdate({ root: ROOT, terms: t, uid: UID.m1 });
  byOther[P.offer(1, "m2", t.id)].by = UID.m2;
  assert.equal(db.update(byOther, { auth: user(UID.m1), now: IN_W1 }), false, "`by` must be the writer");
  const preWithdrawn = offerUpdate({ root: ROOT, terms: t, uid: UID.m1 });
  preWithdrawn[P.offer(1, "m2", t.id)].declined_at = SERVER_TIMESTAMP;
  assert.equal(db.update(preWithdrawn, { auth: user(UID.m1), now: IN_W1 }), false, "an offer cannot be created already declined");
  // After the trade deadline: no offers at all, in a window where waivers still run.
  const tNo = weekInstants(NO_TRADE, TZ);
  const late = terms({ week: NO_TRADE.k });
  assert.equal(propose(db, late, { uid: UID.m1, now: tNo.opens + 1 }), false, `lock ${NO_TRADE.k} is after the trade deadline`);
  const tLast = weekInstants(LAST_TRADE, TZ);
  assert.equal(propose(db, terms({ week: LAST_TRADE.k }), { uid: UID.m1, now: tLast.deadline - 1 }), true, `lock ${LAST_TRADE.k} is the trade deadline`);
  assert.equal(propose(db, terms()), true, "the honest offer still works");
});

test("ACCEPT: only the receiving team, with the offer's exact terms, before the deadline, and only once", () => {
  const db = leagueDb();
  const t = terms();
  assert.ok(propose(db, t));
  const accept = (uid, rec = acceptRecord({ terms: t, uid }), now = IN_W1 + 1000) => db.set(P.acceptance(1, t.id), rec, { auth: user(uid), now });
  assert.equal(accept(UID.m3), false, "a third team");
  assert.equal(accept(UID.m1), false, "the proposer");
  assert.equal(accept(UID.m2, { ...acceptRecord({ terms: t, uid: UID.m2 }), terms: canonicalTerms(terms({ to_gives: { candidates: ["D-ZZBRAVO"], faab: 0 } })) }), false, "different terms");
  assert.equal(accept(UID.m2, { ...acceptRecord({ terms: t, uid: UID.m2 }), by: UID.m1 }), false, "`by` must be the writer");
  assert.equal(accept(UID.m2, acceptRecord({ terms: t, uid: UID.m2 }), T1.deadline), false, "at the claim deadline");
  assert.equal(accept(UID.m2), true);
  assert.equal(db.canRead(P.acceptance(1, t.id), { auth: null, now: IN_W1 + 2000 }), true, "an accepted trade is public at once");
  assert.equal(accept(UID.m2), false, "write-once");
  // Binding: neither side can withdraw or decline it now.
  assert.equal(db.set(P.withdrawn(1, "m2", t.id), SERVER_TIMESTAMP, { auth: user(UID.m1), now: IN_W1 + 3000 }), false);
  assert.equal(db.set(P.declined(1, "m2", t.id), SERVER_TIMESTAMP, { auth: user(UID.m2), now: IN_W1 + 3000 }), false);
  assert.equal(db.set(P.acceptance(1, t.id), null, { auth: user(UID.m2), now: IN_W1 + 3000 }), false, "no deletes");
});

test("WITHDRAW AND DECLINE: the proposer withdraws, the receiver declines, before acceptance; then it cannot be accepted", () => {
  const db = leagueDb();
  const a = terms();
  const b = terms({ id: "m1-0a1b2c3e" });
  assert.ok(propose(db, a) && propose(db, b));
  const flag = (path, uid, value = SERVER_TIMESTAMP) => db.set(path, value, { auth: user(uid), now: IN_W1 + 500 });
  assert.equal(flag(P.withdrawn(1, "m2", a.id), UID.m2), false, "the receiver cannot withdraw");
  assert.equal(flag(P.declined(1, "m2", a.id), UID.m1), false, "the proposer cannot decline");
  assert.equal(flag(P.withdrawn(1, "m2", a.id), UID.m1, 12345), false, "server time only");
  assert.equal(flag(P.withdrawn(1, "m2", "m1-0a1b2c3f"), UID.m1), false, "no offer, no withdrawal");
  assert.equal(flag(P.withdrawn(1, "m2", a.id), UID.m1), true);
  assert.equal(flag(P.declined(1, "m2", b.id), UID.m2), true);
  assert.equal(flag(P.withdrawn(1, "m2", a.id), UID.m1), false, "once");
  for (const t of [a, b]) assert.equal(db.set(P.acceptance(1, t.id), acceptRecord({ terms: t, uid: UID.m2 }), { auth: user(UID.m2), now: IN_W1 + 900 }), false, `${t.id} is dead`);
  assert.equal(db.set(`${P.offer(1, "m2", a.id)}/terms`, "rewritten", { auth: user(UID.m1), now: IN_W1 + 900 }), false, "an offer's terms never change");
});

/* ======================================================= the Chair's veto */

test("VETO: only the chair_team's sign-in, only an accepted trade, only before the lock, never a trade the Chair's team is in", () => {
  const db = leagueDb();
  const t = terms();
  const mine = terms({ id: "m4-0a1b2c3d", from: "m4", to: "m3" });
  const toMe = terms({ id: "m3-0a1b2c3d", from: "m3", to: "m4" });
  assert.ok(propose(db, t) && propose(db, mine) && propose(db, toMe));
  const veto = (id, uid = CHAIR, now = T1.deadline + 60000) => db.set(P.veto(1, id), vetoRecord({ reason: "collusion: a $0 dump", uid }), { auth: user(uid), now });
  assert.equal(veto(t.id), false, "not accepted yet");
  for (const [x, to] of [[t, UID.m2], [mine, UID.m3], [toMe, CHAIR]])
    assert.ok(db.set(P.acceptance(1, x.id), acceptRecord({ terms: x, uid: to }), { auth: user(to), now: IN_W1 + 1000 }), `accept ${x.id}`);
  assert.equal(veto(t.id, UID.m3), false, "another manager");
  assert.equal(veto(t.id, CHAIR, T1.locks_at), false, "at the lock");
  assert.equal(veto(mine.id), false, "the Chair's team proposed it");
  assert.equal(veto(toMe.id), false, "the Chair's team received it");
  assert.equal(db.set(P.veto(1, t.id), { reason: "", by: CHAIR, at: SERVER_TIMESTAMP }, { auth: user(CHAIR), now: T1.deadline + 60000 }), false, "a reason is needed");
  assert.equal(veto(t.id), true, "after the claim deadline, before the lock");
  assert.equal(veto(t.id), false, "once");
  assert.equal(db.canRead(P.vetoes(1), { auth: null, now: T1.locks_at }), true, "public");
  const noChair = leagueDb(buildDatabaseRules({ ...rulesInputs(CFG), root: ROOT, chairTeam: null }));
  assert.equal(noChair.set(P.veto(1, t.id), vetoRecord({ reason: "x", uid: CHAIR }), { auth: user(CHAIR), now: T1.deadline + 1 }), false, "no chair_team, no veto path");
});

test("nothing else is writable or readable", () => {
  const db = leagueDb();
  for (const path of [`${ROOT}/config`, "elsewhere/x", `${ROOT}/waivers`, `${ROOT}/accepted/w01`])
    assert.equal(db.set(path, { x: 1 }, { auth: user(UID.m1), now: IN_W1 }), false, path);
  assert.equal(db.canRead("", { auth: user(UID.m1), now: IN_W1 }), false);
  assert.equal(db.canRead(ROOT, { auth: user(UID.m1), now: IN_W1 }), false);
});

/* ======================================================= config/firebase.yml */

const fbErrors = (doc) => {
  const shape = validate(firebaseSchema.schema, doc);
  return shape.ok ? firebaseSchema.crossChecks(doc).errors : shape.errors.map((e) => `${e.path} ${e.message}`);
};

test("config/firebase.yml ships disabled with nulls, and is valid", () => {
  assert.equal(CFG.firebase.enabled, false);
  assert.equal(CFG.firebase.web, null);
  assert.equal(CFG.firebase.auth.continue_url, null);
  assert.equal(CFG.firebase.auth.method, "email_link");
  assert.equal(CFG.firebase.chair_team ?? null, null);
  assert.deepEqual(fbErrors(CFG.firebase), []);
  assert.equal(buildBundle(CFG).firebase.enabled, false, "bundled into generated/config.js");
});

test("enabled with a missing field is an error; a complete config passes; unknown keys and bad uids are rejected", () => {
  assert.deepEqual(fbErrors(FB), []);
  const { chair_team: _omit, ...withoutChair } = FB;
  assert.deepEqual(fbErrors(withoutChair), [], "chair_team is optional");
  assert.ok(fbErrors({ ...FB, chair_team: "bad team" }).length > 0);
  assert.ok(fbErrors({ ...FB, chair_uid: CHAIR }).some((e) => /not a recognised key/.test(e)), "the Chair is named by team, never by uid");
  assert.ok(fbErrors({ ...FB, web: null }).some((e) => /web is null/.test(e)));
  assert.ok(fbErrors({ ...FB, auth: { method: "email_link", continue_url: null } }).some((e) => /continue_url is null/.test(e)));
  assert.ok(fbErrors({ ...FB, extra: 1 }).some((e) => /not a recognised key/.test(e)));
  assert.ok(fbErrors({ ...FB, web: { ...WEB, databaseURL: "https://evil.example.com" } }).length > 0);
  assert.ok(fbErrors({ ...FB, auth: { method: "email_link", continue_url: "http://zz.example/x" } }).length > 0, "https only");
  assert.deepEqual(fbErrors({ ...FB, auth: { method: "email_link", continue_url: "http://localhost:8137/team/" } }), []);
  assert.equal(firebaseSchema.databaseHost(FB), "zz-superdelegates-test-default-rtdb.firebaseio.com");
});

/* ======================================================= REST helpers */

test("REST urls, console exports, and the paths the pull scripts share with the rules", async () => {
  assert.equal(restUrl(FB, `/${P.waivers(3)}/`), `${WEB.databaseURL}/superdelegates/waivers/w03.json`);
  assert.equal(restUrl(FB, P.signups(), "tok en"), `${WEB.databaseURL}/superdelegates/signups.json?auth=tok%20en`);
  assert.equal(movePaths, dbPaths, "scripts/lib/firebase.js uses lib/firebase_rules.js dbPaths");
  const exported = { superdelegates: { waivers: { w03: { u: 1 } } } };
  assert.deepEqual(fromExport(exported, P.waivers(3), ROOT), { u: 1 });
  assert.deepEqual(fromExport(exported.superdelegates, P.waivers(3), ROOT), { u: 1 }, "an export of the root node");
  assert.deepEqual(fromExport(exported, P.waivers(4), ROOT), {});
  const denied = async () => ({ ok: false, status: 401, text: async () => JSON.stringify({ error: "Permission denied" }) });
  await assert.rejects(firebaseGet({ firebaseCfg: FB, path: P.waivers(3), fetchImpl: denied }), /401.*Permission denied/);
});

/* ======================================================= 33: pulling into league/ */

const REGISTER = { version: 1, teams: Object.entries(UID).map(([id, uid]) => ({ id, uid, name: `Team ${id}` })) };
const CFG_CHAIR = { ...CFG, firebase: { ...CFG.firebase, chair_team: CHAIR_TEAM } };

function withLeague(fn) {
  const dir = mkdtempSync(join(tmpdir(), "sd-pull-"));
  try {
    writeFileSync(join(dir, "roster.yml"), yaml.dump(REGISTER));
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** What the database holds for lock 1 after a typical week (built through the rules). */
function weekOneMoves() {
  const db = leagueDb();
  assert.ok(db.set(P.waiver(1, UID.m1), waiverRecord(claims("m1")), { auth: user(UID.m1), now: IN_W1 }));
  assert.ok(db.set(P.waiver(1, UID.m3), waiverRecord(claims("m3")), { auth: user(UID.m3), now: IN_W1 + 1 }));
  const t = terms();
  const lapsed = terms({ id: "m1-0a1b2c3e", to: "m3" });
  assert.ok(propose(db, t) && propose(db, lapsed));
  assert.ok(db.set(P.acceptance(1, t.id), acceptRecord({ terms: t, uid: UID.m2 }), { auth: user(UID.m2), now: IN_W1 + 5000 }));
  assert.ok(db.set(P.veto(1, t.id), vetoRecord({ reason: "collusion", uid: CHAIR }), { auth: user(CHAIR), now: T1.deadline + 60000 }));
  const node = (path) => db.get(path) ?? {};
  return { waivers: node(P.waivers(1)), offers: node(P.offers(1)), accepted: node(P.accepted(1)), vetoes: node(P.vetoes(1)), t };
}

test("33 FILES WHAT THE RULES LET THROUGH: claims by the bound uid, accepted trades by both bound teams, vetoes by the Chair", () => withLeague((dir) => {
  const moves = weekOneMoves();
  const plan = planMoves({ cfg: CFG_CHAIR, dir, k: 1, moves, register: REGISTER });
  assert.deepEqual(plan.setAside, []);
  assert.deepEqual(plan.plans.map((p) => [p.ok, p.action, p.file.source]), [[true, "write", "firebase"], [true, "write", "firebase"], [true, "write", "firebase"]]);
  const [c1, , trade] = plan.plans;
  assert.equal(c1.path, join(dir, "claims", "week-01", "m1.yml"));
  assert.equal(c1.file.server_at, IN_W1);
  assert.equal(c1.file.submitted_at, "2027-01-12T12:00", "server time, in league time");
  assert.equal(trade.path, join(dir, "trades", "week-01", `${moves.t.id}.yml`));
  assert.equal(trade.file.accepted_at, formatCivil(epochToCivil(IN_W1 + 5000, TZ)));
  assert.match(plan.log.join("\n"), /offer m1-0a1b2c3e \(m1 to m3\) lapsed/);
  assert.equal(plan.vetoes.ok, true);
  assert.deepEqual(plan.vetoes.entries, [{ trade: moves.t.id, week: 1, reason: "collusion", recorded_by: "m4 (Firebase)", recorded_at: formatCivil(epochToCivil(T1.deadline + 60000, TZ)) }]);
  assert.ok(validate(vetoesSchema, yaml.load(plan.vetoes.text)).ok);
  assert.match(plan.vetoes.text, /^# The Chair's trade vetoes/);
  // Idempotent: written once, a second pull changes nothing.
  for (const p of plan.plans) { mkdirSync(join(p.path, ".."), { recursive: true }); writeFileSync(p.path, p.text); }
  writeFileSync(plan.vetoes.path, plan.vetoes.text);
  const again = planMoves({ cfg: CFG_CHAIR, dir, k: 1, moves, register: REGISTER });
  assert.deepEqual(again.plans.map((p) => p.action), ["keep", "keep", "keep"]);
  assert.equal(again.vetoes, null, "the veto is already on file");
}));

test("33 SETS ASIDE what the register does not bind, or what the window, week or terms do not match", () => withLeague((dir) => {
  const moves = weekOneMoves();
  const id = moves.t.id;
  const offer = moves.offers.m2[id];
  const acc = moves.accepted[id];
  const run = (over, cfg = CFG_CHAIR, register = REGISTER) => planMoves({ cfg, dir, k: 1, moves: { ...moves, ...over }, register });
  const aside = (over, re, cfg, register) => assert.match(run(over, cfg, register).setAside.join("\n"), re);
  // A claim stored under a uid the register does not bind (a squatter on team_ids).
  aside({ waivers: { [STRANGER]: { ...moves.waivers[UID.m1] } } }, /waivers\/zzUidStranger99: this sign-in is not bound to m1/);
  // The register binds m1 to a different sign-in than the one Firebase let write.
  const rebound = { version: 1, teams: REGISTER.teams.map((t) => (t.id === "m1" ? { ...t, uid: "zzUidRealAlpha" } : t)) };
  aside({}, /accepted\/m1-0a1b2c3d: the offer was not made by the sign-in bound to m1/, CFG_CHAIR, rebound);
  aside({ accepted: { [id]: { ...acc, by: UID.m3 } } }, /acceptance was not made by the sign-in bound to m2/);
  aside({ accepted: { [id]: { ...acc, terms: `${acc.terms} ` } } }, /accepted terms differ from the offer/);
  aside({ offers: { m2: { [id]: { ...offer, withdrawn_at: IN_W1 + 1 } } } }, /the offer was withdrawn/);
  aside({ accepted: { [id]: { ...acc, at: T1.deadline } } }, /outside lock 1's window/);
  aside({ waivers: { [UID.m1]: { ...moves.waivers[UID.m1], at: T1.opens - 1 } } }, /waivers\/zzUidAlpha0001: server time .* outside lock 1's window/);
  aside({ waivers: { [UID.m1]: { ...moves.waivers[UID.m1], claims: canonicalClaims(claims("m1", 2)) } } }, /the claim list is for lock 2, but it sits under lock 1/);
  aside({ vetoes: { [id]: { ...moves.vetoes[id], by: UID.m3 } } }, /not written by the sign-in league\/roster\.yml binds to the Chair's team/);
  aside({ vetoes: { [id]: { ...moves.vetoes[id], at: T1.locks_at } } }, /not recorded inside lock 1's veto window/);
  aside({ vetoes: { "m3-0a1b2c3d": { ...moves.vetoes[id] } } }, /no trade accepted for lock 1 with that id/);
  aside({}, /not written by the sign-in league\/roster\.yml binds to the Chair's team/, CFG, REGISTER); // chair_team unset: no Firebase veto counts
  // An empty register: nothing from Firebase counts.
  const none = run({}, CFG_CHAIR, { version: 1, teams: [] });
  assert.equal(none.plans.length, 0);
  assert.ok(none.setAside.length >= 3);
}));

test("33 keeps a hand-recorded veto for the same trade, and refuses before the claim deadline", () => withLeague((dir) => {
  const moves = weekOneMoves();
  const existing = { version: 1, vetoes: [{ trade: moves.t.id, week: 1, reason: "by hand", recorded_by: "the-chair", recorded_at: "2027-01-15T22:00" }] };
  assert.deepEqual(vetoEntries({ cfg: CFG_CHAIR, k: 1, moves, accepted: new Map([[moves.t.id, { from: "m1", to: "m2" }]]), register: REGISTER, existing: existing.vetoes }).entries, []);
  const own = vetoEntries({ cfg: CFG_CHAIR, k: 1, moves, accepted: new Map([[moves.t.id, { from: "m4", to: "m2" }]]), register: REGISTER });
  assert.deepEqual(own.entries, []);
  assert.match(own.setAside.join("\n"), /the Chair's own team \(m4\) is in this trade/, "even from a hand-edited export");
  writeFileSync(join(dir, "vetoes.yml"), `# my header\n${yaml.dump(existing)}`);
  assert.equal(planMoves({ cfg: CFG_CHAIR, dir, k: 1, moves, register: REGISTER }).vetoes, null);
  assert.match(vetoesText("# my header\nversion: 1\n", { version: 1, vetoes: [] }), /^# my header\nversion: 1/);
  assert.deepEqual(pullArgs(["--week=3", "--dry-run"]), { week: 3, file: null, now: null, dryRun: true });
  assert.throws(() => pullArgs(["--week=0"]), /lock >= 1/);
}));

test("33 READS UNAUTHENTICATED: four GETs with no token, vetoes only with chair_team; an export stands in", async () => {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    return { ok: true, status: 200, text: async () => "null" };
  };
  const got = await fetchMoves({ firebaseCfg: FB, k: 7, fetchImpl });
  assert.deepEqual(got, { waivers: {}, offers: {}, accepted: {}, vetoes: {} });
  assert.deepEqual(calls.map((u) => new URL(u).pathname), ["/superdelegates/waivers/w07.json", "/superdelegates/offers/w07.json", "/superdelegates/accepted/w07.json", "/superdelegates/vetoes/w07.json"]);
  assert.ok(calls.every((u) => !u.includes("auth=")), "never authenticated");
  calls.length = 0;
  await fetchMoves({ firebaseCfg: { ...FB, chair_team: null }, k: 7, fetchImpl });
  assert.equal(calls.length, 3, "no vetoes node without a chair_team");
  const exported = { superdelegates: { waivers: { w07: { u1: { team: "m1" } } } } };
  assert.deepEqual((await fetchMoves({ firebaseCfg: FB, k: 7, exported })).waivers, { u1: { team: "m1" } });
});

test("AFTER THE TRADE DEADLINE THE WEEKLY PULL STILL READS: every path 33 reads is public an hour after each deadline, and trade nodes are skipped", async () => {
  // Every lock: whatever fetchMoves reads must be readable by auth:null after the
  // claim deadline, or Firebase answers 401 and the weekly run stops.
  const db = createDatabase(RULES);
  const denying = (now) => async (url) => {
    const path = new URL(url).pathname.replace(/^\//, "").replace(/\.json$/, "");
    return db.canRead(path, { auth: null, now })
      ? { ok: true, status: 200, text: async () => "null" }
      : { ok: false, status: 401, text: async () => JSON.stringify({ error: "Permission denied" }) };
  };
  for (const lock of [LAST_TRADE, NO_TRADE, WEEKS.at(-1)]) {
    const t = weekInstants(lock, TZ);
    const now = t.deadline + 60 * 60 * 1000;
    for (const node of [P.waivers(lock.k), P.offers(lock.k), P.accepted(lock.k), P.vetoes(lock.k)])
      assert.equal(db.canRead(node, { auth: null, now }), true, `${node} is public after lock ${lock.k}'s deadline`);
    const got = await fetchMoves({ firebaseCfg: FB, k: lock.k, tradesOpen: lock.trades_open, fetchImpl: denying(now) });
    assert.deepEqual(got, { waivers: {}, offers: {}, accepted: {}, vetoes: {} }, `lock ${lock.k} pulls without a 401`);
  }
  // A lock after the trade deadline reads only the waivers node.
  const calls = [];
  await fetchMoves({ firebaseCfg: FB, k: NO_TRADE.k, tradesOpen: false, fetchImpl: async (u) => { calls.push(new URL(u).pathname); return { ok: true, status: 200, text: async () => "null" }; } });
  assert.deepEqual(calls, [`/${P.waivers(NO_TRADE.k)}.json`]);
  assert.equal(NO_TRADE.trades_open, false);
});

/* ======================================================= intake limits (32 and 33) */

test("INTAKE LIMITS: too many claims, repeated priorities, bids below the minimum and lopsided trades are refused at filing", () => {
  const W = CFG.scoring.waivers;
  const many = { week: 1, team: "m1", claims: Array.from({ length: W.max_claims + 1 }, (_, i) => ({ add: `D-ZZA${i}`, drop: "D-ZZB", bid: 0, priority: i + 1 })) };
  assert.match(intakeProblems("claims", many, { waivers: W }).join("\n"), new RegExp(`at most ${W.max_claims} per week`));
  const dup = { week: 1, team: "m1", claims: [{ add: "D-ZZA", drop: "D-ZZB", bid: 1, priority: 1 }, { add: "D-ZZA", drop: "D-ZZB", bid: CFG.scoring.draft.budget + 1, priority: 1 }] };
  const d = intakeProblems("claims", dup, { waivers: W }).join("\n");
  assert.match(d, /priority 1 is used twice/);
  assert.match(d, /same add and drop/);
  assert.doesNotMatch(d, /\$\d+ is (outside|above)/, "a bid above the draft budget is filed: trades can raise a balance, and the lock checks it");
  const low = { week: 1, team: "m1", claims: [{ add: "D-ZZA", drop: null, bid: 0, priority: 1 }] };
  assert.match(intakeProblems("claims", low, { waivers: W, draft: CFG.scoring.draft }).join(), /bid 0 is below the lowest minimum bid, 1/,
    "every minimum bid is at least draft.min_bid_floor: a lower bid can never win");
  assert.deepEqual(intakeProblems("claims", { ...low, claims: [{ ...low.claims[0], bid: 1 }] }, { waivers: W, draft: CFG.scoring.draft }), [], "no drop is fine at filing");
  assert.match(intakeProblems("claims", { week: 1, team: "m1", claims: [{ add: "D-ZZA", drop: "D-ZZA", bid: 0, priority: 1 }] }).join(), /same candidate/);
  assert.deepEqual(intakeProblems("claims", claims("m1"), { waivers: W }), []);
  const T = CFG.scoring.trades;
  const big = terms({ from_gives: { candidates: Array.from({ length: T.max_per_side + 1 }, (_, i) => `D-ZZX${i}`), faab: 0 } });
  assert.match(intakeProblems("trade", big, { trades: T }).join(), new RegExp(`at most ${T.max_per_side} per side`));
  assert.match(intakeProblems("trade", terms({ to_gives: { candidates: ["D-ZZALPHA"], faab: 0 } })).join(), /on both sides/);
  assert.deepEqual(intakeProblems("trade", terms({ to_gives: { candidates: [], faab: 5 } })), [], "a candidate for dollars only (the Chair, 2026-12-08)");
  assert.match(intakeProblems("trade", terms({ to_gives: { candidates: [], faab: 0 } })).join(), /each side gives something/);
  assert.match(intakeProblems("trade", terms({ from_gives: { candidates: [], faab: 3 }, to_gives: { candidates: [], faab: 5 } })).join(), /at least one candidate/);
  const uneven = terms({ to_gives: { candidates: ["R-ZZX1", "R-ZZX2"], faab: 0 } });
  assert.deepEqual(intakeProblems("trade", uneven, { trades: T }), [], "the counts each way may differ");
  withLeague((dir) => {
    const plan = planFile({ kind: "claims", raw: many, at: "2027-01-12T12:00", source: "chair", register: REGISTER, weeks: WEEKS, timeZone: TZ, dir, limits: { waivers: W } });
    assert.equal(plan.ok, false);
    assert.equal(existsSync(join(dir, "claims")), false, "nothing written");
  });
});

/* ======================================================= 34: the team register from signups */

test("34: signups become register proposals (earliest first, up to teams.max); conflicts are listed, never applied", async () => {
  const db = leagueDb();
  const exported = { superdelegates: { signups: db.get(P.signups()), team_ids: db.get(P.teamIds()) } };
  const { signups, teamIds } = await fetchSignups({ firebaseCfg: FB, exported });
  assert.equal(Object.keys(signups).length, 4);
  const proposal = proposeRoster({ signups, teamIds, rosterDoc: { version: 1, teams: [] }, maxTeams: CFG.league.teams.max });
  assert.deepEqual(proposal.add.map((a) => a.id).sort(), ["m1", "m2", "m3", "m4"]);
  const next = applyProposal({ version: 1, teams: [] }, proposal);
  assert.ok(validate(rosterSchema, next).ok);
  assert.deepEqual(checkRoster(next, { maxTeams: CFG.league.teams.max }).errors, []);
  const tight = proposeRoster({ signups, teamIds, rosterDoc: { version: 1, teams: [] }, maxTeams: 3 });
  assert.equal(tight.add.length, 3);
  assert.match(tight.problems.join("\n"), /more than teams.max \(3\)/);
  const squatted = proposeRoster({ signups, teamIds: { ...teamIds, m2: STRANGER }, rosterDoc: null, maxTeams: 14 });
  assert.match(squatted.problems.join("\n"), /team_ids\/m2 is "zzUidStranger99", not this uid/);
  const header = "# The team register\n# (comments kept)\nversion: 1\nteams: []\n";
  assert.match(rosterText(header, next), /^# The team register\n# \(comments kept\)\nversion: 1\nteams:\n {2}- id: m/);
  // Reading signups live needs a token: the GET carries it.
  const seen = [];
  await fetchSignups({ firebaseCfg: FB, idToken: "zz-token", fetchImpl: async (url) => { seen.push(url); return { ok: true, status: 200, text: async () => "{}" }; } });
  assert.ok(seen.every((u) => u.endsWith("?auth=zz-token")));
});

/* ======================================================= files */

test("the browser never needs a secret: the rules file is committed and the docs describe the new paths", () => {
  const doc = readFileSync(new URL("../../docs/firebase-setup.md", import.meta.url), "utf8");
  for (const p of ["team_ids/<team>", "waivers/wNN/<uid>", "offers/wNN/<to>/<id>", "sent/wNN/<from>/<id>", "accepted/wNN/<id>", "vetoes/wNN/<id>", "chair_team", "npm run pull-moves", "npm run file-move"])
    assert.ok(doc.includes(p), `docs/firebase-setup.md mentions ${p}`);
  assert.doesNotMatch(doc, /Pledge Card|commitment|reveal deadline|pull-pledges|pledge-ingest/);
  assert.ok(existsSync(RULES_PATH()));
});

/* ======================================================= My Team's own writes, through the rules */

/** A fetch that answers My Team's REST calls from a rules-guarded database. */
function rulesFetch(db, { uid, now }) {
  const unauth = () => ({ ok: false, status: 401, text: async () => JSON.stringify({ error: "Permission denied" }) });
  const ok = (v) => ({ ok: true, status: 200, text: async () => JSON.stringify(v ?? null) });
  return async (url, init = {}) => {
    const u = new URL(url);
    if (u.host === TOKEN_HOST) return ok({ id_token: "tok", refresh_token: "ref", expires_in: "3600", user_id: uid });
    const path = decodeURIComponent(u.pathname).replace(/^\/|\.json$/g, "");
    const opts = { auth: user(uid), now: now() };
    const method = init.method ?? "GET";
    if (method === "GET") return db.canRead(path, opts) ? ok(db.get(path)) : unauth();
    const body = JSON.parse(init.body);
    if (method === "PUT") return db.set(path, body, opts) ? ok(body) : unauth();
    if (method === "PATCH") return db.update(Object.fromEntries(Object.entries(body).map(([k, v]) => [`${path}/${k}`, v])), opts) ? ok(body) : unauth();
    throw new Error(`unexpected ${method}`);
  };
}
const clientFor = (db, team, now) => createFirebaseClient({
  config: FB,
  fetch: rulesFetch(db, { uid: UID[team], now }),
  storage: memoryStorage({ [STORAGE_KEYS.refresh]: "ref", [STORAGE_KEYS.uid]: UID[team], [STORAGE_KEYS.email]: `${team}@example.com` }),
});

test("MY TEAM'S TRADE WRITES PASS THE RULES: propose and accept carry `by`, and 33 files the result", async () => withLeague(async (dir) => {
  const db = leagueDb();
  let clock = IN_W1;
  const now = () => clock;
  const t = terms();
  const text = canonicalTerms(t);
  const offer = await clientFor(db, "m1", now).proposeTrade(1, { id: t.id, from: "m1", to: "m2", terms: text });
  assert.deepEqual(offer, { from: "m1", to: "m2", terms: text, by: UID.m1, at: IN_W1 });
  clock += 5000;
  const acc = await clientFor(db, "m2", now).acceptOffer(1, { to: "m2", id: t.id, terms: text });
  assert.deepEqual(acc, { to: "m2", terms: text, by: UID.m2, at: IN_W1 + 5000 });
  // The rules refuse the same records without `by`, or with another sign-in's uid.
  const t2 = terms({ id: "m1-0a1b2c3e", to: "m3" });
  const bare = { [P.offer(1, "m3", t2.id)]: { from: "m1", to: "m3", terms: canonicalTerms(t2), at: SERVER_TIMESTAMP }, [P.sentOffer(1, "m1", t2.id)]: "m3" };
  assert.equal(db.update(bare, { auth: user(UID.m1), now: IN_W1 }), false, "an offer without `by` is refused");
  const forged = { ...bare, [P.offer(1, "m3", t2.id)]: { ...bare[P.offer(1, "m3", t2.id)], by: UID.m3 } };
  assert.equal(db.update(forged, { auth: user(UID.m1), now: IN_W1 }), false, "`by` must be the writer");
  // What My Team stored is exactly what 33 files.
  const node = (path) => db.get(path) ?? {};
  const moves = { waivers: node(P.waivers(1)), offers: node(P.offers(1)), accepted: node(P.accepted(1)), vetoes: {} };
  const plan = planMoves({ cfg: CFG, dir, k: 1, moves, register: REGISTER });
  assert.deepEqual(plan.setAside, []);
  assert.deepEqual(plan.plans.map((p) => [p.ok, p.file.id]), [[true, t.id]]);
}));
