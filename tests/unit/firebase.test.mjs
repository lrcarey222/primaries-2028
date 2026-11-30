/* Firebase identity and pledge transport (docs/design.md section 5,
   docs/firebase-setup.md), offline: the civil-time conversion, the generated
   security rules, the browser REST client against a fake fetch, the pull
   scripts' planning, the roster proposal, the config schema and the Pledge
   Card bundle's network allowlist. No test makes a live request. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import yaml from "js-yaml";
import { loadConfigs, readYaml, paths } from "../../scripts/lib/io.js";
import { validate } from "../../lib/schema.js";
import { buildBallots, civilToEpochMs, epochToCivil, formatCivil, zoneOffsetMs } from "../../lib/calendar.js";
import {
  buildDatabaseRules, renderDatabaseRules, ballotKey, dbPaths, ballotInstants, cardMaxLength,
  COMMITMENT_LENGTH, SALT_LENGTH, ID_MAX_LENGTH, VERIFIED_SIGN_IN,
} from "../../lib/firebase_rules.js";
import { commitmentPreimage, canonicalYaml, MANAGER_ID } from "../../lib/pledge.js";
import { proposeRoster, applyProposal, rosterSchema, rosterIndex, checkRoster } from "../../lib/roster.js";
import * as firebaseSchema from "../../config/schema/firebase.schema.js";
import {
  createFirebaseClient, memoryStorage, STORAGE_KEYS, signInLinkCode, withoutSignInParams, allowedHosts,
  AUTH_HOST, TOKEN_HOST, DEAD_SESSION_CODES,
} from "../../pledge/firebase.js";
import { fetchPledges, planPull, chooseBallot } from "../../scripts/33_pull_pledges.mjs";
import { fetchClaims, rosterText } from "../../scripts/34_pull_claims.mjs";
import { restUrl, fromExport } from "../../scripts/lib/firebase.js";
import { pledgePath, planIngest, laterOnFile } from "../../scripts/32_ingest_pledge.mjs";
import { rulesText, RULES_PATH } from "../../scripts/40_firebase_rules.mjs";
import {
  bundlePledge, networkProblems, allowedHostsFor, firebaseFromConfigText,
} from "../../scripts/25_bundle_pledge.mjs";
import { buildBundle } from "../../scripts/01_build_config_bundle.mjs";

const CFG = loadConfigs();
const TZ = CFG.league.calendar.timezone;
const BALLOTS = buildBallots(CFG.league.calendar);
const B1 = BALLOTS[0];
const sha = (s) => createHash("sha256").update(s, "utf8").digest("hex");
const utc = (...a) => Date.UTC(...a);

/* A fictional, well-formed web config (never a real project). */
const WEB = {
  apiKey: "AIzaZZfakeKeyForTestsOnly000000000000000",
  authDomain: "zz-superdelegates-test.firebaseapp.com",
  databaseURL: "https://zz-superdelegates-test-default-rtdb.firebaseio.com",
  projectId: "zz-superdelegates-test",
  appId: "1:000000000000:web:0000000000000000",
};
const DB_HOST = "zz-superdelegates-test-default-rtdb.firebaseio.com";
const CONTINUE = "https://zz-owner.github.io/primaries-2028/pledge/index.html";
const FB = { enabled: true, root: "superdelegates", web: WEB, auth: { method: "email_link", continue_url: CONTINUE } };

/* ======================================================= civil time -> instants */

test("civil league time converts to the right instant on both sides of every DST change", () => {
  // Winter (EST, UTC-5) and summer (EDT, UTC-4).
  assert.equal(civilToEpochMs("2026-12-13T21:00", TZ), utc(2026, 11, 14, 2, 0));
  assert.equal(civilToEpochMs("2027-04-25T21:00", TZ), utc(2027, 3, 26, 1, 0));
  // The evening before and after the 2027 spring-forward (Sunday 14 March).
  assert.equal(civilToEpochMs("2027-03-13T21:00", TZ), utc(2027, 2, 14, 2, 0));
  assert.equal(civilToEpochMs("2027-03-14T21:00", TZ), utc(2027, 2, 15, 1, 0));
  // Around the 2027 fall-back (Sunday 7 November).
  assert.equal(civilToEpochMs("2027-11-06T21:00", TZ), utc(2027, 10, 7, 1, 0));
  assert.equal(civilToEpochMs("2027-11-07T21:00", TZ), utc(2027, 10, 8, 2, 0));
  // Midnight locks.
  assert.equal(civilToEpochMs("2026-12-12T00:00", TZ), utc(2026, 11, 12, 5, 0));
  assert.equal(civilToEpochMs("2027-07-24T00:00", TZ), utc(2027, 6, 24, 4, 0));
  assert.equal(zoneOffsetMs(utc(2027, 0, 1), TZ), -5 * 3600 * 1000);
  assert.equal(zoneOffsetMs(utc(2027, 6, 1), TZ), -4 * 3600 * 1000);
});

test("a skipped wall-clock time throws; a repeated one resolves to its first occurrence; round trips hold", () => {
  assert.throws(() => civilToEpochMs("2027-03-14T02:30", TZ), /does not exist/);
  assert.equal(civilToEpochMs("2027-11-07T01:30", TZ), utc(2027, 10, 7, 5, 30), "01:30 EDT, not 01:30 EST");
  for (const b of BALLOTS) {
    for (const k of ["locks_at", "commit_deadline", "reveal_deadline"])
      assert.equal(formatCivil(epochToCivil(civilToEpochMs(b[k], TZ), TZ)), b[k], `${b.label} ${k}`);
  }
});

/* ======================================================= the security rules */

const RULES = buildDatabaseRules({ root: "superdelegates", ballots: BALLOTS, timeZone: TZ, maxBids: CFG.league.cards.max_bids });
const ROOT = RULES.rules.superdelegates;

function walk(node, path, visit) {
  visit(node, path);
  if (node && typeof node === "object") for (const [k, v] of Object.entries(node)) if (!k.startsWith(".")) walk(v, [...path, k], visit);
}

test("the rules deny by default at the top, and every unknown key is denied", () => {
  assert.equal(RULES.rules[".read"], false);
  assert.equal(RULES.rules[".write"], false);
  assert.deepEqual(RULES.rules.$other, { ".read": false, ".write": false });
  assert.deepEqual(ROOT.$other, { ".read": false, ".write": false });
  assert.deepEqual(ROOT.ballots.$other, { ".read": false, ".write": false });
  assert.deepEqual(Object.keys(ROOT).sort(), ["$other", "ballots", "claimed_ids", "claims"]);
});

test("EVERY BALLOT IS PRESENT, with its deadlines as DST-correct epoch milliseconds", () => {
  const keys = Object.keys(ROOT.ballots).filter((k) => k !== "$other");
  assert.deepEqual(keys, BALLOTS.map((b) => ballotKey(b.ballot)));
  assert.equal(keys.length, CFG.league.calendar.ballots.length);
  for (const b of BALLOTS) {
    const t = ballotInstants(b, TZ);
    const node = ROOT.ballots[t.key];
    assert.match(node.commits.$uid[".write"], new RegExp(`now >= ${t.locks_at} && now < ${t.commit_deadline}$`));
    assert.match(node.reveals.$uid[".write"], new RegExp(`now >= ${t.commit_deadline} && now < ${t.reveal_deadline}$`));
    assert.equal(node.reveals[".read"], `now >= ${t.reveal_deadline}`);
    assert.equal(node.commits[".read"], true, "commitments are public");
    assert.deepEqual(node.$other, { ".read": false, ".write": false });
  }
  // Spot checks across the season's DST changes: EST deadlines are 02:00Z, EDT ones 01:00Z.
  const commitOf = (n) => ballotInstants(BALLOTS[n - 1], TZ).commit_deadline;
  assert.equal(commitOf(1), utc(2026, 11, 14, 2, 0));
  assert.equal(commitOf(3), utc(2027, 3, 26, 1, 0));
  assert.equal(commitOf(8), utc(2028, 2, 6, 2, 0), "Super Tuesday eve is still EST");
  assert.equal(commitOf(9), utc(2028, 2, 27, 1, 0), "after the 2028 spring-forward");
});

test("WRITE-ONCE CLAIMS: an id and a sign-in can each be claimed once, together, before the First Ballot's commit deadline", () => {
  const deadline = ballotInstants(B1, TZ).commit_deadline;
  const idRule = ROOT.claimed_ids.$id;
  const claimRule = ROOT.claims.$uid;
  for (const r of [idRule[".write"], claimRule[".write"]]) {
    assert.match(r, /auth != null/);
    assert.match(r, /!data\.exists\(\)/, "write-once");
    assert.match(r, /newData\.exists\(\)/, "no deletes");
    assert.ok(r.includes(`now < ${deadline}`));
  }
  assert.match(claimRule[".write"], /auth\.uid === \$uid/, "only the owner writes their claim");
  assert.match(idRule[".validate"], /newData\.val\(\) === auth\.uid/, "an id points at the claimant");
  assert.match(idRule[".validate"], /child\('claims'\)\.child\(auth\.uid\)\.child\('id'\)\.val\(\) === \$id/, "the same update claims that id");
  assert.match(claimRule[".validate"], /child\('claimed_ids'\)\.child\(newData\.child\('id'\)\.val\(\)\)\.val\(\) === \$uid/, "the id half names this uid");
  assert.ok(idRule[".validate"].includes(`$id.length <= ${ID_MAX_LENGTH}`));
  assert.deepEqual(claimRule.$other, { ".validate": false });
  assert.equal(ROOT.claims[".read"], VERIFIED_SIGN_IN);
  assert.equal(ROOT.claimed_ids[".read"], VERIFIED_SIGN_IN);
});

test("ONLY VERIFIED SIGN-INS: a bare password sign-up (email_verified false) can neither claim, read claims, commit nor reveal", () => {
  assert.equal(VERIFIED_SIGN_IN, "auth != null && auth.token.email_verified === true");
  const node = ROOT.ballots.b01;
  const gated = [
    ["claimed_ids read", ROOT.claimed_ids[".read"]], ["claims read", ROOT.claims[".read"]],
    ["claimed_ids write", ROOT.claimed_ids.$id[".write"]], ["claims write", ROOT.claims.$uid[".write"]],
    ["commits write", node.commits.$uid[".write"]], ["reveals write", node.reveals.$uid[".write"]],
    ["own reveal read", node.reveals.$uid[".read"]],
  ];
  for (const [what, rule] of gated) assert.ok(rule.startsWith(VERIFIED_SIGN_IN), `${what}: ${rule}`);
  // Every write anywhere, and every read that names auth at all, demands a verified sign-in.
  walk(RULES, [], (n, path) => {
    if (!n || typeof n !== "object") return;
    const w = n[".write"];
    if (typeof w === "string") assert.ok(w.includes("auth.token.email_verified === true"), `${path.join("/")} write`);
    const r = n[".read"];
    if (typeof r === "string" && r.includes("auth")) assert.ok(r.includes("auth.token.email_verified === true"), `${path.join("/")} read`);
  });
});

test("commits and reveals: owner-only, the claimed id, server time, exact formats, no stray fields", () => {
  const node = ROOT.ballots.b01;
  const c = node.commits.$uid;
  assert.ok(c[".write"].startsWith(`${VERIFIED_SIGN_IN} && auth.uid === $uid && newData.exists()`), c[".write"]);
  assert.ok(c[".validate"].includes("newData.child('manager').val() === root.child('superdelegates').child('claims').child($uid).child('id').val()"));
  assert.equal(c.at[".validate"], "newData.val() === now");
  assert.ok(c.commitment[".validate"].includes(`length === ${COMMITMENT_LENGTH}`));
  assert.ok(c.commitment[".validate"].includes("matches(/^[0-9a-f]+$/)"));
  assert.deepEqual(c.$other, { ".validate": false });
  const r = node.reveals.$uid;
  assert.equal(r[".read"], `${VERIFIED_SIGN_IN} && auth.uid === $uid`, "before the deadline a delegate reads only their own reveal");
  assert.ok(r[".validate"].includes("child('ballots').child('b01').child('commits').child($uid).exists()"), "a reveal needs a commitment");
  assert.ok(r.salt[".validate"].includes(`length === ${SALT_LENGTH}`));
  assert.ok(r.card[".validate"].includes(`length <= ${cardMaxLength(CFG.league.cards.max_bids)}`));
  assert.equal(r.at[".validate"], "newData.val() === now");
});

test("NO WILDCARD WRITES: no rule anywhere grants a write without a signed-in owner", () => {
  const writes = [];
  walk(RULES, [], (node, path) => {
    if (node && typeof node === "object" && ".write" in node) writes.push([path.join("/"), node[".write"]]);
  });
  assert.ok(writes.length >= 3 + 2 * BALLOTS.length);
  for (const [where, w] of writes) {
    assert.notEqual(w, true, `${where} grants write to everyone`);
    if (w === false) continue;
    assert.equal(typeof w, "string", where);
    assert.match(w, /^auth != null && /, `${where}: a write needs a signed-in user`);
    if (!where.endsWith("claimed_ids/$id")) assert.match(w, /auth\.uid === \$uid/, `${where}: only the owner`);
  }
  // .read: true appears only on the public commitments.
  walk(RULES, [], (node, path) => {
    if (node && typeof node === "object" && node[".read"] === true) assert.match(path.join("/"), /ballots\/b\d{2}\/commits$/);
  });
});

test("the canonical card of a full card fits the rules' length bound, and the id rule matches MANAGER_ID", () => {
  const card = { ballot: 10, manager: "m".repeat(ID_MAX_LENGTH), bids: Array.from({ length: CFG.league.cards.max_bids }, (_, i) => ({ candidate: `D-ZZCANDIDATE-NUMBER-${i}`, max: 123456.123456 })) };
  assert.ok(canonicalYaml(card).length <= cardMaxLength(CFG.league.cards.max_bids));
  const rule = /^[A-Za-z][A-Za-z0-9_-]*$/;
  for (const id of ["m1", "m4", "Zed_9", "a-b", "x".repeat(ID_MAX_LENGTH), "x".repeat(ID_MAX_LENGTH + 1), "1m", "-m", "m.1", ""])
    assert.equal(rule.test(id) && id.length <= ID_MAX_LENGTH, MANAGER_ID.test(id), id);
});

test("the rules builder refuses a bad root or an empty calendar, and renders stable JSON", () => {
  assert.throws(() => buildDatabaseRules({ root: "a/b", ballots: BALLOTS, timeZone: TZ, maxBids: 8 }), /plain key/);
  assert.throws(() => buildDatabaseRules({ root: "x", ballots: [], timeZone: TZ, maxBids: 8 }), /at least one ballot/);
  const text = renderDatabaseRules(RULES);
  assert.deepEqual(JSON.parse(text), RULES);
  assert.ok(text.endsWith("}\n"));
  const other = buildDatabaseRules({ root: "league_zz", ballots: BALLOTS.slice(0, 2), timeZone: TZ, maxBids: 8 });
  assert.deepEqual(Object.keys(other.rules), [".read", ".write", "league_zz", "$other"]);
  assert.ok(JSON.stringify(other).includes("root.child('league_zz')"));
});

test("the committed rules file is the generator's output for the committed configs", () => {
  assert.deepEqual(JSON.parse(rulesText(CFG)), RULES);
  assert.ok(existsSync(RULES_PATH()));
});

test("database paths", () => {
  const p = dbPaths("superdelegates");
  assert.equal(p.commit(3, "U1"), "superdelegates/ballots/b03/commits/U1");
  assert.equal(p.reveals(10), "superdelegates/ballots/b10/reveals");
  assert.equal(p.claim("U1"), "superdelegates/claims/U1");
  assert.equal(p.claimedId("m4"), "superdelegates/claimed_ids/m4");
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
  assert.deepEqual(fbErrors(CFG.firebase), []);
  assert.equal(buildBundle(CFG).firebase.enabled, false, "bundled into generated/config.js");
});

test("enabled with a missing field is an error; a complete config passes; unknown keys are rejected", () => {
  assert.deepEqual(fbErrors(FB), []);
  assert.ok(fbErrors({ ...FB, web: null }).some((e) => /web is null/.test(e)));
  assert.ok(fbErrors({ ...FB, auth: { method: "email_link", continue_url: null } }).some((e) => /continue_url is null/.test(e)));
  assert.ok(fbErrors({ ...FB, extra: 1 }).some((e) => /not a recognised key/.test(e)));
  assert.ok(fbErrors({ ...FB, web: { ...WEB, measurementId: "G-1" } }).some((e) => /not a recognised key/.test(e)));
  assert.ok(fbErrors({ ...FB, auth: { ...FB.auth, provider: "x" } }).some((e) => /not a recognised key/.test(e)));
  assert.ok(fbErrors({ ...FB, web: { ...WEB, databaseURL: "https://evil.example.com" } }).length > 0);
  assert.ok(fbErrors({ ...FB, auth: { method: "password", continue_url: CONTINUE } }).length > 0);
  assert.ok(fbErrors({ ...FB, auth: { method: "email_link", continue_url: "http://zz.example/x" } }).length > 0, "https only");
  assert.deepEqual(fbErrors({ ...FB, auth: { method: "email_link", continue_url: "http://localhost:8137/pledge/" } }), []);
  assert.deepEqual(fbErrors({ ...FB, enabled: false, web: null, auth: { method: "email_link", continue_url: null } }), []);
  assert.equal(firebaseSchema.databaseHost(FB), DB_HOST);
});

/* ======================================================= the browser REST client */

const okJson = (body, status = 200) => ({ ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) });

/** A fake fetch: routes by "METHOD host/path", records every call, refuses hosts off the allowlist. */
function fakeFetch(routes) {
  const calls = [];
  const fn = async (url, init = {}) => {
    const u = new URL(url);
    const method = init.method ?? "GET";
    calls.push({ url, method, host: u.host, path: u.pathname, query: Object.fromEntries(u.searchParams), body: init.body, headers: init.headers ?? {} });
    assert.ok([AUTH_HOST, TOKEN_HOST, DB_HOST].includes(u.host), `request to ${u.host}`);
    for (const [pattern, handler] of routes) {
      const [m, p] = pattern.split(" ");
      if (m === method && (u.host + u.pathname).includes(p)) return handler({ url: u, init, body: init.body });
    }
    throw new Error(`no route for ${method} ${url}`);
  };
  fn.calls = calls;
  return fn;
}

const NOW0 = utc(2026, 11, 12, 15, 0);
const signedInStorage = () => memoryStorage({ [STORAGE_KEYS.refresh]: "refresh-1", [STORAGE_KEYS.uid]: "zzUid1", [STORAGE_KEYS.email]: "zz@example.com" });
const tokenRoute = (token = "id-1") => ["POST securetoken.googleapis.com/v1/token", () => okJson({ id_token: token, refresh_token: "refresh-2", expires_in: "3600", user_id: "zzUid1" })];

test("a disabled or unconfigured client is inert", () => {
  assert.deepEqual(createFirebaseClient({ config: CFG.firebase }), { enabled: false });
  assert.deepEqual(createFirebaseClient({ config: { ...FB, enabled: false } }), { enabled: false });
  assert.deepEqual(createFirebaseClient({ config: { ...FB, web: null } }), { enabled: false });
  assert.deepEqual(allowedHosts(FB), [AUTH_HOST, TOKEN_HOST, DB_HOST]);
});

test("sign-in step 1: sendOobCode with EMAIL_SIGNIN and the continue URL, and the email is remembered", async () => {
  const fetch = fakeFetch([["POST identitytoolkit.googleapis.com/v1/accounts:sendOobCode", () => okJson({ email: "zz@example.com" })]]);
  const storage = memoryStorage();
  const fb = createFirebaseClient({ config: FB, fetch, storage, now: () => NOW0 });
  await fb.sendSignInLink("  zz@example.com ", CONTINUE);
  const [call] = fetch.calls;
  assert.equal(call.query.key, WEB.apiKey);
  assert.deepEqual(JSON.parse(call.body), { requestType: "EMAIL_SIGNIN", email: "zz@example.com", continueUrl: CONTINUE, canHandleCodeInApp: true });
  assert.equal(storage.get(STORAGE_KEYS.email), "zz@example.com");
  await assert.rejects(fb.sendSignInLink("not-an-email", CONTINUE), { code: "INVALID_EMAIL" });
  assert.equal(fetch.calls.length, 1, "a bad address never reaches the network");
});

test("sign-in step 2: the link's oobCode is exchanged for tokens; the refresh token and uid are kept", async () => {
  const fetch = fakeFetch([["POST identitytoolkit.googleapis.com/v1/accounts:signInWithEmailLink", ({ body }) => {
    assert.deepEqual(JSON.parse(body), { email: "zz@example.com", oobCode: "CODE123" });
    return okJson({ idToken: "id-0", refreshToken: "refresh-1", expiresIn: "3600", localId: "zzUid1", email: "zz@example.com" });
  }]]);
  const storage = memoryStorage({ [STORAGE_KEYS.email]: "zz@example.com" });
  const fb = createFirebaseClient({ config: FB, fetch, storage, now: () => NOW0 });
  const href = `${CONTINUE}?apiKey=${WEB.apiKey}&oobCode=CODE123&mode=signIn&lang=en`;
  assert.equal(fb.isSignInLink(href), true);
  assert.equal(fb.isSignInLink(CONTINUE), false);
  assert.deepEqual(await fb.completeSignIn(href), { uid: "zzUid1", email: "zz@example.com" });
  assert.deepEqual(fb.currentUser(), { uid: "zzUid1", email: "zz@example.com" });
  assert.equal(storage.get(STORAGE_KEYS.refresh), "refresh-1");
  assert.equal(await fb.idToken(), "id-0", "the fresh ID token is used without a refresh");
  assert.equal(fetch.calls.length, 1);
  assert.equal(withoutSignInParams(href), CONTINUE);
});

test("sign-in links wrapped in a `link` parameter are understood; a missing email or a dead code is reported", async () => {
  const inner = `https://zz-superdelegates-test.firebaseapp.com/__/auth/action?mode=signIn&oobCode=NESTED&apiKey=x`;
  assert.equal(signInLinkCode(`${CONTINUE}?link=${encodeURIComponent(inner)}`), "NESTED");
  assert.equal(signInLinkCode("not a url"), null);
  const fetch = fakeFetch([["POST identitytoolkit.googleapis.com/v1/accounts:signInWithEmailLink", () => okJson({ error: { code: 400, message: "INVALID_OOB_CODE" } }, 400)]]);
  const fb = createFirebaseClient({ config: FB, fetch, storage: memoryStorage(), now: () => NOW0 });
  await assert.rejects(fb.completeSignIn(`${CONTINUE}?mode=signIn&oobCode=X`), { code: "EMAIL_NEEDED" });
  await assert.rejects(fb.completeSignIn(`${CONTINUE}?mode=signIn&oobCode=X`, "zz@example.com"), (e) => e.code === "INVALID_OOB_CODE" && /expired or was already used/.test(e.message));
  assert.equal(fb.currentUser(), null);
});

test("the ID token is refreshed through the secure token endpoint when it expires", async () => {
  let t = NOW0;
  let n = 0;
  const fetch = fakeFetch([
    ["POST securetoken.googleapis.com/v1/token", ({ body }) => {
      n++;
      assert.equal(body, `grant_type=refresh_token&refresh_token=${n === 1 ? "refresh-1" : "refresh-2"}`);
      return okJson({ id_token: `id-${n}`, refresh_token: "refresh-2", expires_in: "3600", user_id: "zzUid1" });
    }],
  ]);
  const storage = signedInStorage();
  const fb = createFirebaseClient({ config: FB, fetch, storage, now: () => t });
  assert.equal(await fb.idToken(), "id-1");
  assert.equal(await fb.idToken(), "id-1", "cached while valid");
  t += 3600 * 1000;
  assert.equal(await fb.idToken(), "id-2", "refreshed after expiry");
  assert.equal(storage.get(STORAGE_KEYS.refresh), "refresh-2");
  assert.equal(fetch.calls.filter((c) => c.host === TOKEN_HOST).length, 2);
  assert.equal(fetch.calls[0].headers["content-type"], "application/x-www-form-urlencoded");
});

test("a refused refresh signs the device out; a network failure does not, and is flagged for the fallback", async () => {
  const dead = fakeFetch([["POST securetoken.googleapis.com/v1/token", () => okJson({ error: { message: "TOKEN_EXPIRED" } }, 400)]]);
  const s1 = signedInStorage();
  const fb1 = createFirebaseClient({ config: FB, fetch: dead, storage: s1, now: () => NOW0 });
  await assert.rejects(fb1.getClaim(), { code: "TOKEN_EXPIRED" });
  assert.equal(fb1.currentUser(), null);
  assert.equal(s1.get(STORAGE_KEYS.refresh), null);

  const offline = async () => { throw new TypeError("Failed to fetch"); };
  const s2 = signedInStorage();
  const fb2 = createFirebaseClient({ config: FB, fetch: offline, storage: s2, now: () => NOW0 });
  await assert.rejects(fb2.getCommit(1), (e) => e.code === "NETWORK" && e.network === true);
  assert.equal(s2.get(STORAGE_KEYS.refresh), "refresh-1", "still signed in");

  for (const code of ["INVALID_REFRESH_TOKEN", "USER_DISABLED", "USER_NOT_FOUND"]) {
    const s = signedInStorage();
    const f = fakeFetch([["POST securetoken.googleapis.com/v1/token", () => okJson({ error: { message: code } }, 400)]]);
    await assert.rejects(createFirebaseClient({ config: FB, fetch: f, storage: s, now: () => NOW0 }).idToken(), { code });
    assert.equal(s.get(STORAGE_KEYS.refresh), null, `${code} signs out`);
  }
  assert.deepEqual([...DEAD_SESSION_CODES].sort(), ["INVALID_REFRESH_TOKEN", "TOKEN_EXPIRED", "USER_DISABLED", "USER_NOT_FOUND"]);

  const nobody = createFirebaseClient({ config: FB, fetch: dead, storage: memoryStorage(), now: () => NOW0 });
  await assert.rejects(nobody.getClaim(), { code: "SIGNED_OUT" });
  assert.equal(dead.calls.length, 1, "no request without a sign-in");
});

test("A TRANSIENT 5xx FROM THE TOKEN ENDPOINT KEEPS THE SIGN-IN, and is flagged for the fallback like a network failure", async () => {
  const html503 = { ok: false, status: 503, text: async () => "<html><body>Service Unavailable</body></html>" };
  let down = true;
  const fetch = fakeFetch([["POST securetoken.googleapis.com/v1/token", () => (down ? html503 : okJson({ id_token: "id-9", refresh_token: "refresh-1", expires_in: "3600", user_id: "zzUid1" }))]]);
  const storage = signedInStorage();
  const fb = createFirebaseClient({ config: FB, fetch, storage, now: () => NOW0 });
  await assert.rejects(fb.getCommit(1), (e) => e.code === "UNAVAILABLE" && e.network === true && e.status === 503 && /HTTP 503/.test(e.message));
  assert.equal(storage.get(STORAGE_KEYS.refresh), "refresh-1", "the refresh token survives the outage");
  assert.equal(storage.get(STORAGE_KEYS.uid), "zzUid1");
  assert.deepEqual(fb.currentUser(), { uid: "zzUid1", email: "zz@example.com" });
  // An unexpected 4xx code (a rate limit, say) is not a dead session either.
  const limited = fakeFetch([["POST securetoken.googleapis.com/v1/token", () => okJson({ error: { message: "TOO_MANY_ATTEMPTS_TRY_LATER" } }, 429)]]);
  const s2 = signedInStorage();
  await assert.rejects(createFirebaseClient({ config: FB, fetch: limited, storage: s2, now: () => NOW0 }).idToken(), { code: "TOO_MANY_ATTEMPTS_TRY_LATER" });
  assert.equal(s2.get(STORAGE_KEYS.refresh), "refresh-1");
  down = false;
  assert.equal(await fb.idToken(), "id-9", "once the endpoint recovers, the same sign-in carries on");
});

test("claiming a seat writes claimed_ids/<id> and claims/<uid> in ONE multi-path update with a server timestamp", async () => {
  const fetch = fakeFetch([
    tokenRoute(),
    ["PATCH zz-superdelegates-test-default-rtdb.firebaseio.com/superdelegates.json", ({ url, body }) => {
      assert.equal(url.searchParams.get("auth"), "id-1");
      assert.deepEqual(JSON.parse(body), {
        "claimed_ids/m4": "zzUid1",
        "claims/zzUid1": { id: "m4", name: "Zara Alpha", at: { ".sv": "timestamp" } },
      });
      return okJson(JSON.parse(body));
    }],
    ["GET zz-superdelegates-test-default-rtdb.firebaseio.com/superdelegates/claims/zzUid1.json", () => okJson({ id: "m4", name: "Zara Alpha", at: NOW0 })],
  ]);
  const fb = createFirebaseClient({ config: FB, fetch, storage: signedInStorage(), now: () => NOW0 });
  assert.deepEqual(await fb.claimSeat({ id: " m4 ", name: " Zara Alpha " }), { id: "m4", name: "Zara Alpha", at: NOW0 });
  await assert.rejects(fb.claimSeat({ id: "4m", name: "x" }), { code: "BAD_ID" });
  await assert.rejects(fb.claimSeat({ id: "m4", name: "" }), { code: "BAD_NAME" });
});

test("a claim refused because the id is taken says so", async () => {
  const fetch = fakeFetch([
    tokenRoute(),
    ["PATCH /superdelegates.json", () => okJson({ error: "Permission denied" }, 401)],
    ["GET /superdelegates/claimed_ids/m4.json", () => okJson("zzSomeoneElse")],
  ]);
  const fb = createFirebaseClient({ config: FB, fetch, storage: signedInStorage(), now: () => NOW0 });
  await assert.rejects(fb.claimSeat({ id: "m4", name: "Zed" }), { code: "ID_TAKEN" });
});

test("submitting a commitment PUTs {manager, commitment, server time} under the uid, then reads back the server's record", async () => {
  const commitment = "ab".repeat(32);
  const fetch = fakeFetch([
    tokenRoute(),
    ["PUT /superdelegates/ballots/b01/commits/zzUid1.json", ({ body }) => {
      assert.deepEqual(JSON.parse(body), { manager: "m4", commitment, at: { ".sv": "timestamp" } });
      return okJson({ manager: "m4", commitment, at: NOW0 });
    }],
    ["GET /superdelegates/ballots/b01/commits/zzUid1.json", () => okJson({ manager: "m4", commitment, at: NOW0 + 7 })],
  ]);
  const fb = createFirebaseClient({ config: FB, fetch, storage: signedInStorage(), now: () => NOW0 });
  assert.deepEqual(await fb.submitCommit(1, { manager: "m4", commitment }), { manager: "m4", commitment, at: NOW0 + 7 });
  await assert.rejects(fb.submitCommit(1, { manager: "m4", commitment: "nope" }), { code: "BAD_COMMITMENT" });
});

test("submitting a reveal PUTs the canonical card and salt; a closed window comes back as PERMISSION_DENIED", async () => {
  const card = canonicalYaml({ ballot: 1, manager: "m4", bids: [{ candidate: "D-ZZALPHA", max: 24 }] });
  const salt = "0a".repeat(16);
  let open = true;
  const fetch = fakeFetch([
    tokenRoute(),
    ["PUT /superdelegates/ballots/b01/reveals/zzUid1.json", ({ body }) => {
      if (!open) return okJson({ error: "Permission denied" }, 401);
      assert.deepEqual(JSON.parse(body), { manager: "m4", card, salt, at: { ".sv": "timestamp" } });
      return okJson({});
    }],
    ["GET /superdelegates/ballots/b01/reveals/zzUid1.json", () => okJson({ manager: "m4", card, salt, at: NOW0 })],
  ]);
  const fb = createFirebaseClient({ config: FB, fetch, storage: signedInStorage(), now: () => NOW0 });
  assert.equal((await fb.submitReveal(1, { manager: "m4", card, salt })).card, card);
  open = false;
  await assert.rejects(fb.submitReveal(1, { manager: "m4", card, salt }), (e) => e.code === "PERMISSION_DENIED" && e.status === 401);
  await assert.rejects(fb.submitReveal(1, { manager: "m4", card, salt: "short" }), { code: "BAD_REVEAL" });
  assert.ok(fetch.calls.every((c) => [AUTH_HOST, TOKEN_HOST, DB_HOST].includes(c.host)));
});

/* ======================================================= pulling pledges into league/ */

const CARDS = readYaml(paths.fixtures("pledges", "cards.yml")).cards;
const cardOf = (id) => ({ ballot: 1, manager: id, bids: CARDS[id].bids });
const commitmentOf = (id) => sha(commitmentPreimage(cardOf(id), CARDS[id].salt));
const UID = { m1: "zzUidOne0000000000000000001", m4: "zzUidFour000000000000000004" };
const ROSTER = { version: 1, delegates: [{ id: "m1", uid: UID.m1 }, { id: "m4", uid: UID.m4 }] };
const inWindow = civilToEpochMs("2026-12-12T10:00", TZ) + 1234;
const revealTime = civilToEpochMs("2026-12-14T08:00", TZ);

function memoryLeague(initial = {}) {
  const files = { ...initial };
  return {
    files,
    readFile: (p) => files[p],
    listCommits: () => Object.keys(files).filter((p) => p.endsWith(".commit.yml")).map((p) => p.split("/").pop().replace(".commit.yml", "")),
  };
}
const pull = (league, { commits = {}, reveals = {}, rosterDoc = ROSTER } = {}) => {
  const plan = planPull({
    ballot: B1, ballots: BALLOTS, commits, reveals, rosterDoc, readFile: league.readFile, listCommits: league.listCommits,
    maxManagers: CFG.league.managers.max, hash: sha, timeZone: TZ,
  });
  for (const w of plan.writes) league.files[w.path] = w.content;
  return plan;
};
const commitRec = (id, at = inWindow) => ({ manager: id, commitment: commitmentOf(id), at });
const revealRec = (id, at = revealTime, salt = CARDS[id].salt) => ({ manager: id, card: canonicalYaml(cardOf(id)), salt, at });

test("PULLED COMMITMENTS AND REVEALS ARE FILED in the format the resolver reads, with source firebase:<uid> and the server time", () => {
  const L = memoryLeague();
  const plan = pull(L, { commits: { [UID.m1]: commitRec("m1") }, reveals: { [UID.m1]: revealRec("m1") } });
  assert.deepEqual(plan.setAside, []);
  assert.deepEqual(plan.results.map((r) => [r.kind, r.action]), [["commit", "written"], ["reveal", "written"]]);
  const commit = yaml.load(L.files[pledgePath(1, "m1", "commit")]);
  assert.deepEqual(commit, {
    ballot: 1, manager: "m1", commitment: commitmentOf("m1"), committed_at: "2026-12-12T10:00",
    server_at: new Date(inWindow).toISOString(), source: `firebase:${UID.m1}`,
  });
  const reveal = yaml.load(L.files[pledgePath(1, "m1", "reveal")]);
  assert.equal(reveal.salt, CARDS.m1.salt);
  assert.equal(reveal.revealed_at, "2026-12-14T08:00");
  assert.equal(reveal.source, `firebase:${UID.m1}`);
  assert.equal(plan.results[1].matches, true);
  assert.match(L.files[pledgePath(1, "m1", "commit")], /^# Pledge Card commitment\. Written by scripts\/33_pull_pledges\.mjs/);
});

test("PULLING IS IDEMPOTENT, and a newer commitment in Firebase replaces the filed one", () => {
  const L = memoryLeague();
  pull(L, { commits: { [UID.m1]: commitRec("m1") } });
  const before = { ...L.files };
  const again = pull(L, { commits: { [UID.m1]: commitRec("m1") } });
  assert.deepEqual(again.results.map((r) => r.action), ["unchanged"]);
  assert.deepEqual(again.writes, []);
  assert.deepEqual(L.files, before);
  const newer = { manager: "m1", commitment: commitmentOf("m4"), at: inWindow + 60000 };
  assert.deepEqual(pull(L, { commits: { [UID.m1]: newer } }).results.map((r) => r.action), ["replaced"]);
});

test("A PULLED COMMITMENT NEVER OVERWRITES A LATER ONE THE CHAIR FILED BY HAND, on any pull", () => {
  const L = memoryLeague();
  const at = (civil) => civilToEpochMs(civil, TZ) + 1234;
  const oldSalt = "a".repeat(32);
  const commitmentA = sha(commitmentPreimage(cardOf("m4"), oldSalt)); // the card m4 later re-sealed
  const fromFirebase = { [UID.m4]: { manager: "m4", commitment: commitmentA, at: at("2026-12-13T18:00") } };
  // 1. m4 submits commitment A through Firebase; a pull files it.
  assert.deepEqual(pull(L, { commits: fromFirebase }).results.map((r) => r.action), ["written"]);
  // 2. m4 re-seals card B at 20:50; Firebase is unreachable, so the Chair files B by hand.
  const handFiled = planIngest({
    kind: "commit", blockText: yaml.dump({ ballot: 1, manager: "m4", commitment: commitmentOf("m4") }), at: "2026-12-13T20:50",
    ballots: BALLOTS, readFile: L.readFile, listCommits: L.listCommits, maxManagers: CFG.league.managers.max,
    source: "chair", hash: sha, roster: ROSTER,
  });
  assert.equal(handFiled.action, "replaced");
  L.files[handFiled.path] = handFiled.content;
  // 3. Every later pull (resolve.yml pulls first) sees Firebase still holding A at 18:00, and leaves B alone.
  for (let i = 0; i < 2; i++) {
    const plan = pull(L, { commits: fromFirebase });
    assert.deepEqual(plan.writes, []);
    assert.equal(plan.results[0].ok, false);
    assert.match(plan.results[0].messages[0], /LATER commitment .* 2026-12-13T20:50 .* older/);
    assert.equal(yaml.load(L.files[pledgePath(1, "m4", "commit")]).commitment, commitmentOf("m4"));
  }
  // 4. m4's hand-delivered reveal of B matches.
  const reveal = planIngest({
    kind: "reveal", parsed: { ...cardOf("m4"), salt: CARDS.m4.salt }, at: "2026-12-14T08:00", ballots: BALLOTS,
    readFile: L.readFile, listCommits: L.listCommits, maxManagers: CFG.league.managers.max, source: "chair", hash: sha, roster: ROSTER,
  });
  assert.equal(reveal.matches, true);
  L.files[reveal.path] = reveal.content;
  // ...and an older, non-matching Firebase reveal of A pulled afterwards never displaces it.
  const staleReveal = pull(L, { reveals: { [UID.m4]: { manager: "m4", card: canonicalYaml(cardOf("m4")), salt: oldSalt, at: at("2026-12-14T07:00") } } });
  assert.deepEqual(staleReveal.writes, []);

  // A Firebase commitment made AFTER the hand-filed one still replaces it.
  const newer = pull(L, { commits: { [UID.m4]: { manager: "m4", commitment: commitmentA, at: at("2026-12-13T20:55") } } });
  assert.deepEqual(newer.results.map((r) => r.action), ["replaced"]);
});

test("laterOnFile orders by server time when both have one, else by civil minute; ties keep the file over a Firebase record", () => {
  const iso = (civil, ms = 0) => new Date(civilToEpochMs(civil, TZ) + ms).toISOString();
  const doc = (at, serverAt) => ({ committed_at: at, ...(serverAt ? { server_at: serverAt } : {}) });
  assert.equal(laterOnFile(doc("2026-12-13T20:50"), "committed_at", "2026-12-13T18:00"), "2026-12-13T20:50");
  assert.equal(laterOnFile(doc("2026-12-13T18:00"), "committed_at", "2026-12-13T20:50"), null);
  assert.equal(laterOnFile(doc("2026-12-13T18:00"), "committed_at", "2026-12-13T18:00"), null, "two hand filings in one minute: the latest filing wins");
  assert.equal(laterOnFile(doc("2026-12-13T18:00"), "committed_at", "2026-12-13T18:00", iso("2026-12-13T18:00", 5000)), "2026-12-13T18:00", "hand-filed vs Firebase in one minute: the file stands");
  assert.equal(laterOnFile(doc("2026-12-13T18:00", iso("2026-12-13T18:00", 9000)), "committed_at", "2026-12-13T18:00", iso("2026-12-13T18:00", 5000)), "2026-12-13T18:00");
  assert.equal(laterOnFile(doc("2026-12-13T18:00", iso("2026-12-13T18:00", 5000)), "committed_at", "2026-12-13T18:00", iso("2026-12-13T18:00", 9000)), null);
  assert.equal(laterOnFile({}, "committed_at", "2026-12-13T18:00"), null, "a file with no time can be replaced");
});

test("ONLY ROSTER-BOUND UIDS ARE ACCEPTED: strangers, impostors and an empty roster are set aside, never filed", () => {
  const L = memoryLeague();
  const plan = pull(L, {
    commits: {
      zzStranger000000000000000000: commitRec("m7"),
      [UID.m1]: commitRec("m1"),
      [UID.m4]: { ...commitRec("m1"), manager: "m1" }, // m4's sign-in naming m1
    },
  });
  assert.deepEqual(plan.setAside.map((s) => s.uid), ["zzStranger000000000000000000"]);
  assert.match(plan.setAside[0].reason, /not bound to any delegate/);
  const impostor = plan.results.find((r) => r.uid === UID.m4);
  assert.equal(impostor.ok, false);
  assert.match(impostor.messages[0], /not the one bound to m1/);
  assert.deepEqual(Object.keys(L.files), [pledgePath(1, "m1", "commit")]);

  const none = pull(memoryLeague(), { commits: { [UID.m1]: commitRec("m1") }, rosterDoc: { version: 1, delegates: [] } });
  assert.equal(none.writes.length, 0);
  assert.match(none.setAside[0].reason, /lists no delegates/);
});

test("the server timestamp decides the window; malformed and mismatched records are set aside or rejected", () => {
  const L = memoryLeague();
  const late = civilToEpochMs(B1.commit_deadline, TZ);
  const plan = pull(L, {
    commits: { [UID.m1]: commitRec("m1", late), [UID.m4]: { manager: "m4", at: inWindow } },
    reveals: { [UID.m1]: revealRec("m1") },
  });
  const m1 = plan.results.find((r) => r.kind === "commit");
  assert.equal(m1.ok, false);
  assert.match(m1.messages[0], /late/);
  assert.match(plan.setAside.find((s) => s.uid === UID.m4).reason, /no commitment/);
  assert.match(plan.results.find((r) => r.kind === "reveal").messages[0], /No commitment/);
  assert.deepEqual(L.files, {});

  const M = memoryLeague();
  pull(M, { commits: { [UID.m4]: commitRec("m4") } });
  const tampered = pull(M, { reveals: { [UID.m4]: { ...revealRec("m4"), card: canonicalYaml(cardOf("m1")) } } });
  assert.match(tampered.setAside[0].reason, /card names "m1"/);
  const junk = pull(M, { reveals: { [UID.m4]: { ...revealRec("m4"), card: "ballot: [" } } });
  assert.match(junk.setAside[0].reason, /not readable YAML/);
  const sneaky = pull(M, { reveals: { [UID.m4]: { ...revealRec("m4"), card: `${canonicalYaml(cardOf("m4"))}\nsalt: ${"f".repeat(32)}` } } });
  assert.ok(sneaky.setAside.length === 1, "a card may not smuggle in its own salt");
  // A non-matching reveal never replaces a matching one, from Firebase too.
  pull(M, { reveals: { [UID.m4]: revealRec("m4") } });
  const stale = pull(M, { reveals: { [UID.m4]: revealRec("m4", revealTime + 1000, "c".repeat(32)) } });
  assert.equal(stale.results[0].ok, false);
  assert.match(stale.results[0].messages[0], /already on file/);
});

test("reveals are not even fetched before the reveal deadline; reads are unauthenticated GETs", async () => {
  const fetch = fakeFetch([
    ["GET /superdelegates/ballots/b01/commits.json", () => okJson({ [UID.m1]: commitRec("m1") })],
    ["GET /superdelegates/ballots/b01/reveals.json", () => okJson({ [UID.m1]: revealRec("m1") })],
  ]);
  const t = ballotInstants(B1, TZ);
  const early = await fetchPledges({ firebaseCfg: FB, ballot: B1, timeZone: TZ, nowMs: t.reveal_deadline - 1, fetchImpl: fetch });
  assert.equal(early.revealsPulled, false);
  assert.match(early.note, /not pulled before its reveal deadline/);
  assert.deepEqual(fetch.calls.map((c) => c.path), ["/superdelegates/ballots/b01/commits.json"]);
  const later = await fetchPledges({ firebaseCfg: FB, ballot: B1, timeZone: TZ, nowMs: t.reveal_deadline, fetchImpl: fetch });
  assert.equal(later.revealsPulled, true);
  assert.deepEqual(Object.keys(later.reveals), [UID.m1]);
  assert.ok(fetch.calls.every((c) => c.method === "GET" && !("auth" in c.query)));
  const denied = fakeFetch([["GET /commits.json", () => okJson({ error: "Permission denied" }, 401)]]);
  await assert.rejects(fetchPledges({ firebaseCfg: FB, ballot: B1, timeZone: TZ, nowMs: 0, fetchImpl: denied }), /401.*Permission denied/);
});

test("a console export can stand in for the live database", async () => {
  const exported = { superdelegates: { ballots: { b01: { commits: { [UID.m1]: commitRec("m1") } } }, claims: { [UID.m1]: { id: "m1", name: "Zara", at: 1 } } } };
  const r = await fetchPledges({ firebaseCfg: FB, ballot: B1, timeZone: TZ, nowMs: 0, exported });
  assert.deepEqual(Object.keys(r.commits), [UID.m1]);
  assert.deepEqual(fromExport(exported.superdelegates, "superdelegates/claims", "superdelegates"), exported.superdelegates.claims, "an export of just the root node");
  const c = await fetchClaims({ firebaseCfg: FB, exported });
  assert.deepEqual(c.claimedIds, {});
  assert.equal(restUrl(FB, "/superdelegates/claims/", "t k"), `${WEB.databaseURL}/superdelegates/claims.json?auth=t%20k`);
});

test("which ballot to pull by default: the one 30 would resolve, else the open one", () => {
  assert.equal(chooseBallot(BALLOTS, "2026-12-15T09:00").ballot, 1);
  assert.equal(chooseBallot(BALLOTS, "2026-12-12T09:00").ballot, 1, "the First Ballot's pledge window");
  assert.equal(chooseBallot(BALLOTS, "2026-11-30T09:00"), null, "pre-season");
  assert.equal(chooseBallot(BALLOTS, "2027-02-16T09:00").ballot, 2);
  assert.equal(chooseBallot(BALLOTS, "2027-02-16T09:00", "1").ballot, 1);
});

/* ======================================================= the roster from claims */

test("claims become roster proposals; conflicts are listed, never applied", () => {
  const claims = {
    zzA: { id: "m1", name: "Zara Alpha", at: 3 },
    zzB: { id: "m2", name: "  Zeke Bravo ", at: 1 },
    zzC: { id: "m3", name: "Zoe", at: 2 },
    zzD: { id: "9bad", name: "x", at: 4 },
    zzE: { id: "m5", name: "Zed", at: 5 },
  };
  const claimedIds = { m1: "zzA", m2: "zzB", m3: "zzC", m5: "zzOther" };
  const rosterDoc = { version: 1, delegates: [{ id: "m3", uid: null, name: "Zoe C" }, { id: "m9", uid: "zzA" }] };
  const p = proposeRoster({ claims, claimedIds, rosterDoc, maxManagers: 9 });
  assert.deepEqual(p.add, [{ id: "m2", uid: "zzB", name: "Zeke Bravo" }]);
  assert.deepEqual(p.bind, [{ id: "m3", uid: "zzC", name: "Zoe C" }]);
  assert.ok(p.problems.some((x) => /zzA claimed m1, but the roster binds that sign-in to m9/.test(x)));
  assert.ok(p.problems.some((x) => /"9bad" is not a delegate id/.test(x)));
  assert.ok(p.problems.some((x) => /claimed_ids\/m5 is "zzOther"/.test(x)));
  const next = applyProposal(rosterDoc, p);
  assert.equal(validate(rosterSchema, next).ok, true);
  assert.deepEqual(next.delegates.map((d) => [d.id, d.uid]), [["m3", "zzC"], ["m9", "zzA"], ["m2", "zzB"]]);
  assert.equal(rosterIndex(next).idOfUid("zzC"), "m3");
  assert.ok(proposeRoster({ claims: { zzX: { id: "m1", at: 1 } }, rosterDoc: { version: 1, delegates: [] }, maxManagers: 0 }).problems.some((x) => /more than managers.max/.test(x)));
  // One stray claim beyond managers.max never blocks the proposal: the earliest are proposed, the rest listed.
  const many = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`zzU${i}`, { id: `m${i + 1}`, name: `Z${i}`, at: 100 - i }]));
  const capped = proposeRoster({ claims: many, rosterDoc: { version: 1, delegates: [] }, maxManagers: 9 });
  assert.equal(capped.add.length, 9);
  assert.ok(!capped.add.some((a) => a.uid === "zzU0"), "the LATEST claim (at 100) is the one left out");
  assert.equal(capped.problems.length, 1);
  assert.match(capped.problems[0], /claim by zzU0 for m1 .*not proposed: the roster would list more than managers.max \(9\)/);
  assert.deepEqual(checkRoster(applyProposal({ version: 1, delegates: [] }, capped), { maxManagers: 9 }).errors, []);
  assert.deepEqual(proposeRoster({ claims: { zzA: { id: "m9", at: 1 } }, rosterDoc }).same, ["m9"]);
});

test("the proposed roster keeps the file's header comments", () => {
  const existing = readFileSync(paths.league("roster.yml"), "utf8");
  const text = rosterText(existing, { version: 1, delegates: [{ id: "m1", uid: "zzA", name: "Zara" }] });
  assert.ok(text.startsWith("# The Chair's roster of delegates"));
  assert.deepEqual(yaml.load(text), { version: 1, delegates: [{ id: "m1", uid: "zzA", name: "Zara" }] });
});

/* ======================================================= the bundle's network allowlist */

const read = (p) => readFileSync(join(paths.root, p), "utf8");
const has = (p) => existsSync(join(paths.root, p));
const configWith = (firebase) => {
  const text = read("generated/config.js");
  const payload = JSON.parse(/export const CONFIG = (\{[\s\S]*?\n\});\n/.exec(text)[1]);
  return text.replace(/export const CONFIG = \{[\s\S]*?\n\};\n/, `export const CONFIG = ${JSON.stringify({ ...payload, firebase }, null, 2)};\n`);
};

test("the committed bundle allows exactly the two Google auth hosts while Firebase is unconfigured", () => {
  assert.deepEqual(firebaseFromConfigText(read("generated/config.js")), buildBundle(CFG).firebase);
  const { allowedHosts: hosts } = bundlePledge({ read, has });
  assert.deepEqual(hosts, ["identitytoolkit.googleapis.com", "securetoken.googleapis.com"]);
});

test("a configured database adds exactly its host; the continue URL is exempt because it is never fetched", () => {
  const r = (p) => (p === "generated/config.js" ? configWith(FB) : read(p));
  const { html, allowedHosts: hosts } = bundlePledge({ read: r, has });
  assert.deepEqual(hosts, [AUTH_HOST, TOKEN_HOST, DB_HOST]);
  assert.ok(html.includes(CONTINUE));
  assert.ok(html.includes("const __m_pledge_firebase_js"));
  assert.deepEqual(allowedHostsFor(FB), hosts);
});

test("ANY OTHER REQUEST IS REFUSED: a fetch outside pledge/firebase.js, or a URL to another host", () => {
  const inject = (file, extra) => (p) => (p === file ? `${read(p)}\n${extra}\n` : read(p));
  assert.throws(() => bundlePledge({ read: inject("pledge/pledge.js", 'globalThis.fetch("/x");'), has }), /network call outside pledge\/firebase\.js/);
  assert.throws(() => bundlePledge({ read: inject("pledge/pledge.js", "const ws = new WebSocket(addr);"), has }), /network call outside/);
  assert.throws(() => bundlePledge({ read: inject("pledge/firebase.js", 'export const X = "https://evil.example.com/collect";'), has }), /host that is not allowed: https:\/\/evil\.example\.com/);
  assert.throws(() => bundlePledge({ read: inject("lib/pledge.js", '// see https://tracker.example.net/'), has }), /not allowed/);
  const html = '<script type="module">const __m_pledge_firebase_js = (() => {\nfetch("https://identitytoolkit.googleapis.com/v1");\nreturn { a };\n})();\nconst b = 1;</script>';
  assert.deepEqual(networkProblems(html, { allowedHosts: [AUTH_HOST, TOKEN_HOST] }), []);
  assert.equal(networkProblems(html.replace("const b = 1;", "fetch(u);"), { allowedHosts: [AUTH_HOST] }).length, 1);
  assert.equal(networkProblems(html, { allowedHosts: [TOKEN_HOST] }).length, 1, "identitytoolkit must be on the list to be used");
});
