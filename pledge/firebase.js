/* ============================================================================
   The Pledge Card's Firebase client — REST only, no SDK. docs/design.md
   section 5 and docs/firebase-setup.md.
   ----------------------------------------------------------------------------
   Identity: Firebase Auth passwordless EMAIL LINK sign-in.
     accounts:sendOobCode          (requestType EMAIL_SIGNIN, continueUrl)
     accounts:signInWithEmailLink  (email + the oobCode from the link)
     the secure token endpoint     (refresh_token -> a fresh ID token)
   Transport: the Realtime Database REST API, <databaseURL>/<path>.json?auth=<id token>,
   laid out and protected as lib/firebase_rules.js describes.

   This module is the ONLY place in the Pledge Card that touches the network,
   and every request goes through request(), which refuses any host other than
   the two Google auth hosts and the configured database host
   (scripts/25_bundle_pledge.mjs asserts the same of the single-file bundle).

   Kept in localStorage (inside try/catch, so blocked storage only means the
   page forgets): the email used to ask for a link, the refresh token and the
   uid. The short-lived ID token stays in memory.

   `fetch`, `storage` and `now` are injectable so tests run with fakes and never
   make a live request.
   ============================================================================ */
import { dbPaths, SERVER_TIMESTAMP, NAME_MAX_LENGTH } from "../lib/firebase_rules.js";
import { MANAGER_ID, COMMITMENT, SALT } from "../lib/pledge.js";

export const AUTH_HOST = "identitytoolkit.googleapis.com";
export const TOKEN_HOST = "securetoken.googleapis.com";
const AUTH_BASE = `https://${AUTH_HOST}/v1/accounts`;
const TOKEN_URL = `https://${TOKEN_HOST}/v1/token`;

export const STORAGE_KEYS = Object.freeze({
  email: "superdelegates.firebase.email",
  refresh: "superdelegates.firebase.refresh",
  uid: "superdelegates.firebase.uid",
});

/* The token endpoint's answers that mean the refresh token itself is dead, so
   the device is signed out. ANY other failure (a 5xx, a 429, an unknown code)
   leaves the sign-in in place: a brief Google-side outage near a deadline must
   not force every delegate back through the email link. */
export const DEAD_SESSION_CODES = Object.freeze(["TOKEN_EXPIRED", "INVALID_REFRESH_TOKEN", "USER_DISABLED", "USER_NOT_FOUND"]);

/* A response status at or above this is the server's fault, not the request's:
   treated like a network failure (the fallback path), never as a refusal. */
const SERVER_ERROR_STATUS = 500;

/* Refresh the ID token this long before Firebase says it expires. */
const EXPIRY_MARGIN_MS = 60 * 1000;
const SECONDS = 1000;

/** An error with a stable code the page can branch on, and a message a delegate can act on. */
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
  PERMISSION_DENIED: "The league server refused this. The window may be closed, or this sign-in has no delegate seat.",
  ID_TAKEN: "Someone has already claimed that delegate id. Choose another.",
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

/** Every host the Pledge Card may call, and nothing else. */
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
  const P = dbPaths(config.root);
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

  const getClaim = async () => (await db("GET", P.claim(uid()))) ?? null;
  const getCommit = async (ballot) => (await db("GET", P.commit(ballot, uid()))) ?? null;
  const getReveal = async (ballot) => (await db("GET", P.reveal(ballot, uid()))) ?? null;

  const uid = () => {
    const u = store.get(STORAGE_KEYS.uid);
    if (!u || !store.get(STORAGE_KEYS.refresh)) throw new FirebaseError("SIGNED_OUT", friendly("SIGNED_OUT"));
    return u;
  };

  return {
    enabled: true,
    hosts: [...allowed],

    /** {uid, email} when a sign-in is remembered on this device, else null. */
    currentUser() {
      const u = store.get(STORAGE_KEYS.uid);
      return u && store.get(STORAGE_KEYS.refresh) ? { uid: u, email: store.get(STORAGE_KEYS.email) } : null;
    },

    /** The email remembered from the last "email me a link". */
    rememberedEmail: () => store.get(STORAGE_KEYS.email),

    /** Step 1: email the delegate a sign-in link that returns to `continueUrl`. */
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

    /** Step 2: finish signing in from the link the delegate opened. */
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

    /** This sign-in's claim {id, name, at}, or null. */
    getClaim,

    /**
     * Claim a delegate id and display name, once (First Ballot only). Writes
     * claimed_ids/<id> and claims/<uid> in ONE multi-path update, as the rules
     * require. Resolves to the stored claim with its server time.
     */
    async claimSeat({ id, name }) {
      const me = uid();
      const cleanId = String(id ?? "").trim();
      const cleanName = String(name ?? "").trim();
      if (!MANAGER_ID.test(cleanId)) throw new FirebaseError("BAD_ID", "A delegate id starts with a letter: letters, digits, - and _ only (m4, say).");
      if (!cleanName || cleanName.length > NAME_MAX_LENGTH) throw new FirebaseError("BAD_NAME", `Give a display name of 1 to ${NAME_MAX_LENGTH} characters.`);
      const update = {
        [`claimed_ids/${cleanId}`]: me,
        [`claims/${me}`]: { id: cleanId, name: cleanName, at: SERVER_TIMESTAMP },
      };
      try {
        await db("PATCH", P.root, update);
      } catch (e) {
        if (e.code === "PERMISSION_DENIED") {
          const holder = await db("GET", P.claimedId(cleanId)).catch(() => null);
          if (holder && holder !== me) throw new FirebaseError("ID_TAKEN", friendly("ID_TAKEN"), { status: e.status });
        }
        throw e;
      }
      return getClaim();
    },

    /** The commitment on file for this sign-in, or null. */
    getCommit,

    /** Write (or overwrite) the commitment; resolves to the stored record with the server's time. */
    async submitCommit(ballot, { manager, commitment }) {
      if (!COMMITMENT.test(String(commitment))) throw new FirebaseError("BAD_COMMITMENT", "That is not a sealed commitment.");
      await db("PUT", P.commit(ballot, uid()), { manager, commitment, at: SERVER_TIMESTAMP });
      return getCommit(ballot);
    },

    /** The reveal on file for this sign-in, or null. */
    getReveal,

    /** Write the reveal (canonical card text + salt); resolves to the stored record. */
    async submitReveal(ballot, { manager, card, salt }) {
      if (!SALT.test(String(salt)) || typeof card !== "string" || !card) throw new FirebaseError("BAD_REVEAL", "That is not a sealed card and salt.");
      await db("PUT", P.reveal(ballot, uid()), { manager, card, salt, at: SERVER_TIMESTAMP });
      return getReveal(ballot);
    },
  };
}
