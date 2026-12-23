/* ============================================================================
   My Team's Firebase client — REST only, no SDK. docs/design.md section 15 and
   docs/firebase-setup.md.
   ----------------------------------------------------------------------------
   Identity: Firebase Auth passwordless EMAIL LINK sign-in.
     accounts:sendOobCode          (requestType EMAIL_SIGNIN, continueUrl)
     accounts:signInWithEmailLink  (email + the oobCode from the link)
     the secure token endpoint     (refresh_token -> a fresh ID token)
   Transport: the Realtime Database REST API, <databaseURL>/<path>.json?auth=<id token>,
   laid out as design section 15 says (the same paths scripts/lib/firebase.js
   movePaths() reads and lib/firebase_rules.js protects):

     team_ids/<team>                  = <uid>                    write-once, with the signup
     signups/<uid>                    = {team, name, at}         write-once
     waivers/wNN/<uid>                = {team, claims, at}       the last write counts
     offers/wNN/<to>/<trade-id>       = {from, to, terms, at}    write-once, with its sent/ pointer
       .../withdrawn_at | declined_at = server time
     sent/wNN/<from>/<trade-id>       = <to>
     accepted/wNN/<trade-id>          = {to, terms, at}          write-once

   `claims` and `terms` are the canonical strings of lib/waivers.js
   canonicalClaims() and lib/trades.js canonicalTerms(), so what My Team shows,
   what the server holds and what scripts/33_pull_moves.mjs writes into git are
   the same bytes. Every `at` is the server's own time ({".sv": "timestamp"}).

   This module is the ONLY place in My Team that touches the network, and every
   request goes through request(), which refuses any host other than the two
   Google auth hosts and the configured database host
   (scripts/25_bundle_team.mjs asserts the same of the single-file bundle).

   Kept in localStorage (inside try/catch, so blocked storage only means the
   page forgets): the email used to ask for a link, the refresh token and the
   uid. The short-lived ID token stays in memory.

   `fetch`, `storage` and `now` are injectable so tests run with fakes and never
   make a live request.
   ============================================================================ */
import { TEAM_ID } from "../lib/rosters.js";
import { TRADE_ID } from "../lib/trades.js";

export const AUTH_HOST = "identitytoolkit.googleapis.com";
export const TOKEN_HOST = "securetoken.googleapis.com";
const AUTH_BASE = `https://${AUTH_HOST}/v1/accounts`;
const TOKEN_URL = `https://${TOKEN_HOST}/v1/token`;

/** The server-time placeholder the rules require for every `at`. */
export const SERVER_TIMESTAMP = Object.freeze({ ".sv": "timestamp" });
/** A display name is a label, not prose. */
export const NAME_MAX_LENGTH = 40;

export const STORAGE_KEYS = Object.freeze({
  email: "superdelegates.firebase.email",
  refresh: "superdelegates.firebase.refresh",
  uid: "superdelegates.firebase.uid",
});

/* The token endpoint's answers that mean the refresh token itself is dead, so
   the device is signed out. ANY other failure (a 5xx, a 429, an unknown code)
   leaves the sign-in in place: a brief Google-side outage near a deadline must
   not force every manager back through the email link. */
export const DEAD_SESSION_CODES = Object.freeze(["TOKEN_EXPIRED", "INVALID_REFRESH_TOKEN", "USER_DISABLED", "USER_NOT_FOUND"]);

/* A response status at or above this is the server's fault, not the request's:
   treated like a network failure (the fallback path), never as a refusal. */
const SERVER_ERROR_STATUS = 500;

/* Refresh the ID token this long before Firebase says it expires. */
const EXPIRY_MARGIN_MS = 60 * 1000;
const SECONDS = 1000;

/** wNN: a week's key under waivers/, offers/, sent/ and accepted/. */
export const weekKey = (k) => `w${String(k).padStart(2, "0")}`;

/** Database paths under /<root> (no leading or trailing slash). */
export function teamPaths(root) {
  return {
    root,
    teamId: (team) => `${root}/team_ids/${team}`,
    signup: (uid) => `${root}/signups/${uid}`,
    waiver: (k, uid) => `${root}/waivers/${weekKey(k)}/${uid}`,
    inbox: (k, to) => `${root}/offers/${weekKey(k)}/${to}`,
    offer: (k, to, id) => `${root}/offers/${weekKey(k)}/${to}/${id}`,
    sent: (k, from) => `${root}/sent/${weekKey(k)}/${from}`,
    accepted: (k, id) => `${root}/accepted/${weekKey(k)}/${id}`,
  };
}

/** An error with a stable code the page can branch on, and a message a manager can act on. */
export class FirebaseError extends Error {
  constructor(code, message, { status, network = false } = {}) {
    super(message);
    this.name = "FirebaseError";
    this.code = code;
    this.status = status;
    this.network = network;
  }
}

const FRIENDLY = {
  INVALID_EMAIL: "That email address does not look right.",
  MISSING_EMAIL: "Enter your email address.",
  EMAIL_NEEDED: "Enter the email address you asked for the link with, to finish signing in.",
  INVALID_OOB_CODE: "That sign-in link has expired or was already used. Ask for a new one.",
  EXPIRED_OOB_CODE: "That sign-in link has expired. Ask for a new one.",
  OPERATION_NOT_ALLOWED: "Email-link sign-in is not switched on for this league yet. Tell the Chair.",
  TOO_MANY_ATTEMPTS_TRY_LATER: "Too many attempts. Wait a few minutes and try again.",
  UNAUTHORIZED_DOMAIN: "This page's address is not authorised for sign-in yet. Tell the Chair.",
  USER_DISABLED: "This sign-in has been disabled. Tell the Chair.",
  USER_NOT_FOUND: "This sign-in no longer exists. Sign in again, or tell the Chair.",
  TOKEN_EXPIRED: "Your sign-in has expired. Sign in again.",
  INVALID_REFRESH_TOKEN: "Your sign-in has expired. Sign in again.",
  SIGNED_OUT: "You are not signed in.",
  PERMISSION_DENIED: "The league server refused this. The window may be closed, or this sign-in is not bound to that team.",
  ID_TAKEN: "Someone has already claimed that team id. Choose another.",
  NETWORK: "Could not reach the league server.",
  UNAVAILABLE: "The league server is not answering properly right now. Try again in a minute.",
  NOT_CONFIGURED: "Firebase is not set up for this league.",
};
const friendly = (code, fallback) => FRIENDLY[code] ?? fallback ?? `The league server said: ${code}`;

/** localStorage, wrapped so a private window or blocked storage degrades to "not remembered". */
export function browserStorage() {
  return {
    get(key) {
      try { return globalThis.localStorage?.getItem(key) ?? null; } catch { return null; }
    },
    set(key, value) {
      try { globalThis.localStorage?.setItem(key, value); return true; } catch { return false; }
    },
    remove(key) {
      try { globalThis.localStorage?.removeItem(key); } catch { /* nothing to forget */ }
    },
  };
}

/** An in-memory storage with the same interface (tests, or when localStorage is absent). */
export function memoryStorage(initial = {}) {
  const m = new Map(Object.entries(initial));
  return { get: (k) => (m.has(k) ? m.get(k) : null), set: (k, v) => { m.set(k, String(v)); return true; }, remove: (k) => m.delete(k), dump: () => Object.fromEntries(m) };
}

/** The database host from a databaseURL, or null. */
export function databaseHost(fb) {
  const url = fb?.web?.databaseURL;
  if (!url) return null;
  try { return new URL(url).host; } catch { return null; }
}

/** Every host My Team may call, and nothing else. */
export function allowedHosts(fb) {
  const db = databaseHost(fb);
  return [AUTH_HOST, TOKEN_HOST, ...(db ? [db] : [])];
}

/**
 * The oobCode of an email sign-in link that landed on this page, or null.
 * Firebase appends apiKey, oobCode and mode=signIn to the continue URL; some
 * mail clients wrap the original link in a `link` parameter instead.
 */
export function signInLinkCode(href) {
  let url;
  try { url = new URL(href); } catch { return null; }
  const direct = url.searchParams;
  if (direct.get("mode") === "signIn" && direct.get("oobCode")) return direct.get("oobCode");
  const nested = direct.get("link");
  if (nested) return signInLinkCode(nested);
  return null;
}

/** The page address with the sign-in parameters removed (for history.replaceState). */
export function withoutSignInParams(href) {
  const url = new URL(href);
  for (const k of ["apiKey", "oobCode", "mode", "lang", "continueUrl", "link", "tenantId"]) url.searchParams.delete(k);
  return url.toString();
}

/** {id: value} of a node's children, or {} for an empty node. */
const children = (v) => (v && typeof v === "object" ? v : {});

/**
 * The client. With Firebase disabled or unconfigured it is inert:
 * { enabled: false } and nothing else.
 *
 * @param {object} opts
 *   config   CONFIG.firebase from generated/config.js
 *   fetch    a fetch implementation (default: the browser's)
 *   storage  {get, set, remove} (default: localStorage, wrapped)
 *   now      () => epoch ms (default: the clock)
 */
export function createFirebaseClient({ config, fetch: fetchImpl, storage, now } = {}) {
  if (!config?.enabled || !config.web?.apiKey || !config.web?.databaseURL) return { enabled: false };
  const web = config.web;
  const doFetch = fetchImpl ?? ((...a) => globalThis.fetch(...a));
  const store = storage ?? browserStorage();
  const clock = now ?? (() => Date.now());
  const allowed = new Set(allowedHosts(config));
  const dbOrigin = String(web.databaseURL).replace(/\/+$/, "");
  const P = teamPaths(config.root);
  const session = { idToken: null, expiresAt: 0 };

  async function request(url, init, { kind }) {
    const host = new URL(url).host;
    if (!allowed.has(host)) throw new FirebaseError("BLOCKED_HOST", `refusing to contact ${host}: not one of the league's Firebase hosts`);
    let res;
    try {
      res = await doFetch(url, init);
    } catch {
      throw new FirebaseError("NETWORK", friendly("NETWORK"), { network: true });
    }
    const text = await res.text();
    let body = null;
    try { body = text ? JSON.parse(text) : null; } catch { body = text; }
    if (res.ok) return body;
    if (res.status >= SERVER_ERROR_STATUS)
      throw new FirebaseError("UNAVAILABLE", `${friendly("UNAVAILABLE")} (HTTP ${res.status})`, { status: res.status, network: true });
    if (kind === "auth") {
      // Identity Toolkit: {error: {code, message: "INVALID_OOB_CODE" | "TOO_MANY_ATTEMPTS_TRY_LATER : ..."}}
      const raw = String(body?.error?.message ?? body?.error ?? `HTTP ${res.status}`);
      const code = raw.split(/[\s:]/)[0];
      throw new FirebaseError(code, friendly(code, raw), { status: res.status });
    }
    // Realtime Database: {error: "Permission denied"}
    const raw = String(body?.error ?? `HTTP ${res.status}`);
    const code = /permission denied/i.test(raw) || res.status === 401 || res.status === 403 ? "PERMISSION_DENIED" : `HTTP_${res.status}`;
    throw new FirebaseError(code, friendly(code, raw), { status: res.status });
  }

  const authPost = (endpoint, payload) => request(`${AUTH_BASE}:${endpoint}?key=${encodeURIComponent(web.apiKey)}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload),
  }, { kind: "auth" });

  function remember({ idToken, refreshToken, expiresIn, uid, email }) {
    session.idToken = idToken;
    session.expiresAt = clock() + Number(expiresIn) * SECONDS - EXPIRY_MARGIN_MS;
    if (refreshToken) store.set(STORAGE_KEYS.refresh, refreshToken);
    if (uid) store.set(STORAGE_KEYS.uid, uid);
    if (email) store.set(STORAGE_KEYS.email, email);
  }

  function signOut() {
    session.idToken = null;
    session.expiresAt = 0;
    store.remove(STORAGE_KEYS.refresh);
    store.remove(STORAGE_KEYS.uid);
  }

  /** A valid ID token, refreshing it with the stored refresh token when needed. */
  async function idToken() {
    if (session.idToken && clock() < session.expiresAt) return session.idToken;
    const refresh = store.get(STORAGE_KEYS.refresh);
    if (!refresh) throw new FirebaseError("SIGNED_OUT", friendly("SIGNED_OUT"));
    let r;
    try {
      r = await request(`${TOKEN_URL}?key=${encodeURIComponent(web.apiKey)}`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: `grant_type=refresh_token&refresh_token=${encodeURIComponent(refresh)}`,
      }, { kind: "auth" });
    } catch (e) {
      // Only a refresh token the server declares dead signs the device out; a
      // network blip, a 5xx or any other refusal does not.
      if (DEAD_SESSION_CODES.includes(e.code)) signOut();
      throw e;
    }
    remember({ idToken: r.id_token, refreshToken: r.refresh_token, expiresIn: r.expires_in, uid: r.user_id });
    return session.idToken;
  }

  async function db(method, path, body) {
    const token = await idToken();
    const url = `${dbOrigin}/${path}.json?auth=${encodeURIComponent(token)}`;
    return request(url, {
      method,
      headers: body === undefined ? {} : { "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }, { kind: "db" });
  }

  const uid = () => {
    const u = store.get(STORAGE_KEYS.uid);
    if (!u || !store.get(STORAGE_KEYS.refresh)) throw new FirebaseError("SIGNED_OUT", friendly("SIGNED_OUT"));
    return u;
  };
  const checkTeam = (team) => {
    if (!TEAM_ID.test(String(team ?? ""))) throw new FirebaseError("BAD_TEAM", "A team id starts with a letter: letters, digits, - and _ only (m4, say).");
  };
  const checkTrade = (id) => {
    if (!TRADE_ID.test(String(id ?? ""))) throw new FirebaseError("BAD_TRADE", "That is not a trade id (<team>-<8 hex>).");
  };

  const getSignup = async () => (await db("GET", P.signup(uid()))) ?? null;
  const getClaims = async (k) => (await db("GET", P.waiver(k, uid()))) ?? null;
  const getOffer = async (k, to, id) => (await db("GET", P.offer(k, to, id))) ?? null;
  const getAccepted = async (k, id) => (await db("GET", P.accepted(k, id))) ?? null;

  return {
    enabled: true,
    hosts: [...allowed],
    paths: P,

    /** {uid, email} when a sign-in is remembered on this device, else null. */
    currentUser() {
      const u = store.get(STORAGE_KEYS.uid);
      return u && store.get(STORAGE_KEYS.refresh) ? { uid: u, email: store.get(STORAGE_KEYS.email) } : null;
    },

    /** The email remembered from the last "email me a link". */
    rememberedEmail: () => store.get(STORAGE_KEYS.email),

    /** Step 1: email the manager a sign-in link that returns to `continueUrl`. */
    async sendSignInLink(email, continueUrl) {
      const e = String(email ?? "").trim();
      if (!e) throw new FirebaseError("MISSING_EMAIL", friendly("MISSING_EMAIL"));
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) throw new FirebaseError("INVALID_EMAIL", friendly("INVALID_EMAIL"));
      await authPost("sendOobCode", { requestType: "EMAIL_SIGNIN", email: e, continueUrl, canHandleCodeInApp: true });
      store.set(STORAGE_KEYS.email, e);
      return { email: e };
    },

    /** True when `href` is a sign-in link landing. */
    isSignInLink: (href) => signInLinkCode(href) !== null,

    /** Step 2: finish signing in from the link the manager opened. */
    async completeSignIn(href, email) {
      const oobCode = signInLinkCode(href);
      if (!oobCode) throw new FirebaseError("INVALID_OOB_CODE", friendly("INVALID_OOB_CODE"));
      const e = String(email ?? store.get(STORAGE_KEYS.email) ?? "").trim();
      if (!e) throw new FirebaseError("EMAIL_NEEDED", friendly("EMAIL_NEEDED"));
      const r = await authPost("signInWithEmailLink", { email: e, oobCode });
      remember({ idToken: r.idToken, refreshToken: r.refreshToken, expiresIn: r.expiresIn, uid: r.localId, email: r.email ?? e });
      return { uid: r.localId, email: r.email ?? e };
    },

    signOut,
    idToken,

    /** This sign-in's signup {team, name, at}, or null. */
    getSignup,

    /**
     * Claim a team id and display name, once, before the signup deadline.
     * Writes team_ids/<team> and signups/<uid> in ONE multi-path update, as the
     * rules require. Resolves to the stored signup with its server time.
     */
    async claimTeam({ team, name }) {
      const me = uid();
      const cleanTeam = String(team ?? "").trim();
      const cleanName = String(name ?? "").trim();
      checkTeam(cleanTeam);
      if (!cleanName || cleanName.length > NAME_MAX_LENGTH) throw new FirebaseError("BAD_NAME", `Give a display name of 1 to ${NAME_MAX_LENGTH} characters.`);
      const update = {
        [`team_ids/${cleanTeam}`]: me,
        [`signups/${me}`]: { team: cleanTeam, name: cleanName, at: SERVER_TIMESTAMP },
      };
      try {
        await db("PATCH", P.root, update);
      } catch (e) {
        if (e.code === "PERMISSION_DENIED") {
          const holder = await db("GET", P.teamId(cleanTeam)).catch(() => null);
          if (holder && holder !== me) throw new FirebaseError("ID_TAKEN", friendly("ID_TAKEN"), { status: e.status });
        }
        throw e;
      }
      return getSignup();
    },

    /** The waiver claims on file for this sign-in at lock k ({team, claims, at}), or null. */
    getClaims,

    /** Write (or overwrite) this week's claim list; resolves to the stored record with the server's time. */
    async submitClaims(k, { team, claims }) {
      checkTeam(team);
      if (typeof claims !== "string" || !claims.startsWith(`week: ${k}\n`)) throw new FirebaseError("BAD_CLAIMS", "That is not a claim list for this week.");
      await db("PUT", P.waiver(k, uid()), { team, claims, at: SERVER_TIMESTAMP });
      return getClaims(k);
    },

    /** Offers made to `team` at lock k: {trade-id: {from, to, terms, by, at, withdrawn_at?, declined_at?}}. */
    async getInbox(k, team) {
      checkTeam(team);
      return children(await db("GET", P.inbox(k, team)));
    },

    /** The offers `team` has made at lock k: {trade-id: {to, offer}} (each offer read from the receiver's inbox). */
    async getSent(k, team) {
      checkTeam(team);
      const pointers = children(await db("GET", P.sent(k, team)));
      const out = {};
      for (const [id, to] of Object.entries(pointers)) out[id] = { to, offer: await getOffer(k, to, id).catch(() => null) };
      return out;
    },

    getOffer,
    getAccepted,

    /** Propose a trade: the offer and its sent/ pointer in ONE multi-path update. Resolves to the stored offer. */
    async proposeTrade(k, { id, from, to, terms }) {
      checkTrade(id);
      checkTeam(from);
      checkTeam(to);
      if (from === to) throw new FirebaseError("BAD_TRADE", "A team cannot trade with itself.");
      if (typeof terms !== "string" || !terms.startsWith(`id: ${id}\n`)) throw new FirebaseError("BAD_TRADE", "Those are not the terms of this trade.");
      // `by` is the writer's uid: the rules require it to equal auth.uid, and the
      // pull script checks it against the team register's binding for `from`.
      const by = uid();
      await db("PATCH", P.root, {
        [`offers/${weekKey(k)}/${to}/${id}`]: { from, to, terms, by, at: SERVER_TIMESTAMP },
        [`sent/${weekKey(k)}/${from}/${id}`]: to,
      });
      return getOffer(k, to, id);
    },

    /** The proposer withdraws an offer that has not been accepted. */
    async withdrawOffer(k, { to, id }) {
      checkTrade(id);
      await db("PUT", `${P.offer(k, to, id)}/withdrawn_at`, SERVER_TIMESTAMP);
      return getOffer(k, to, id);
    },

    /** The receiver declines an offer that has not been accepted. */
    async declineOffer(k, { to, id }) {
      checkTrade(id);
      await db("PUT", `${P.offer(k, to, id)}/declined_at`, SERVER_TIMESTAMP);
      return getOffer(k, to, id);
    },

    /** The receiver accepts: the same canonical terms, byte for byte. Binding and public. */
    async acceptOffer(k, { to, id, terms }) {
      checkTrade(id);
      checkTeam(to);
      if (typeof terms !== "string" || !terms.startsWith(`id: ${id}\n`)) throw new FirebaseError("BAD_TRADE", "Those are not the terms of this trade.");
      // `by` is the receiver's uid (the rules require auth.uid; 33 checks the binding for `to`).
      await db("PUT", P.accepted(k, id), { to, terms, by: uid(), at: SERVER_TIMESTAMP });
      return getAccepted(k, id);
    },
  };
}
