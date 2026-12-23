/* ============================================================================
   FIREBASE RULES — the Realtime Database layout, the records My Team writes,
   and the security rules that protect them. Pure and browser-safe.
   ----------------------------------------------------------------------------
   docs/design.md section 15 and docs/firebase-setup.md. Firebase carries only
   IDENTITY (who is posting) and TRANSPORT (where waiver claims, trade offers
   and acceptances wait until scripts/33_pull_moves.mjs copies them into
   league/). Git stays the only thing the scorer reads.

   Layout, under /<root> (config/firebase.yml `root`); NN is the lock index:

     team_ids/<team>                 = <uid>                       write-once
     signups/<uid>                   = {team, name, at}            write-once, by <uid>
     waivers/wNN/<uid>               = {team, claims, at}          by <uid>; the last counts
     offers/wNN/<to>/<trade-id>      = {from, to, terms, by, at}   write-once, by from's uid
       .../withdrawn_at              = server time                 by from's uid
       .../declined_at               = server time                 by to's uid
     sent/wNN/<from>/<trade-id>      = <to>                        with its offer
     accepted/wNN/<trade-id>         = {to, terms, by, at}         write-once, by to's uid
     vetoes/wNN/<trade-id>           = {reason, by, at}            the Chair only (chair_team)

   "Bound to T" means team_ids/T === auth.uid. A manager claims a team id ONCE,
   before calendar.draft.signup_deadline, writing team_ids/<team> and
   signups/<uid> together in one multi-path update (signupUpdate); each rule
   checks the other half, so an id is unique and a sign-in holds at most one.
   The Chair then confirms the binding in league/roster.yml (lib/roster.js),
   which is what the pull script trusts: `by` on offers and acceptances names
   the uid that wrote them, so the pull can check it against the register.

   WINDOWS. For lock k (k >= 1) the window OPENS at lock k-1's moment and
   CLOSES at lock k's claim deadline (lib/calendar.js buildWeeks opens_at,
   claim_deadline). Waiver claims may be written in every week's window; offers,
   withdrawals, declines and acceptances only in the windows of locks on or
   before the trade deadline (trades_open). A veto runs from the window's
   opening to lock k's moment (locks_at). Claims, offers and their sent/
   pointers become readable by everyone at EVERY week's claim deadline (a week
   after the trade deadline holds no offers, but its node must read as empty,
   never as a 401 that would stop the weekly pull); acceptances and vetoes are
   public at once.

   THE CHAIR'S VETO (optional). With config/firebase.yml chair_team set, the
   sign-in bound to that team may veto an accepted trade before the lock that
   would process it, never a trade that team is in. The Chair is named by team
   id, not by uid, so no uid leaves league/roster.yml and Firebase Auth.

   Every instant in the rules is epoch milliseconds compared with the server's
   `now`, GENERATED from the civil America/New_York times by lib/calendar.js
   (DST-correct), by scripts/40_firebase_rules.mjs into
   firebase/database.rules.json. A calendar edit that was not regenerated fails
   tests/unit/generated-fresh.test.mjs.

   SIZE. The season has about ninety weekly windows. Rather than one block of
   rules per week (which would pass the database's rules size limit), each
   path has ONE block under a `$week` wildcard, and the window test is a
   disjunction over the calendar: ($week === 'w01' && now >= A && now < B) ||
   ... A week key outside the calendar matches no term and is denied.

   VERIFIED SIGN-INS ONLY. Email-link sign-in needs the Email/Password provider
   switched on, and with it anyone holding the public apiKey can create a
   password account for any address without receiving an email. Such a token
   has auth.token.email_verified == false; an email-link sign-in proves the
   mailbox and has it true. Every write, and every read that is not public,
   therefore requires a VERIFIED sign-in.

   Only rule features documented for the Realtime Database are used: auth, now,
   root, data, newData, $variables, child, parent, exists, hasChildren, val,
   isString, length, beginsWith, matches with a simple regex (no {n,m} counts:
   lengths are checked with .length instead), === and !==, &&, ||, !, +.
   ============================================================================ */
import { civilToEpochMs } from "./calendar.js";
import { canonicalClaims } from "./waivers.js";
import { canonicalTerms } from "./trades.js";

/* Format bounds the rules enforce. Structural, not tunable: they mirror
   lib/rosters.js TEAM_ID, lib/trades.js TRADE_ID and the canonical texts. */
export const ID_RULE_REGEX = "/^[A-Za-z][A-Za-z0-9_-]*$/";
export const ID_MAX_LENGTH = 32; // literal-ok: lib/rosters.js TEAM_ID allows 1 + 31 characters
export const TRADE_SUFFIX_REGEX = "/-[0-9a-f]+$/";
export const TRADE_SUFFIX_LENGTH = 9; // literal-ok: "-" and 8 hex characters (lib/trades.js TRADE_ID)
export const NAME_MAX_LENGTH = 40; // literal-ok: a display name is a label, not prose
export const REASON_MAX_LENGTH = 500; // literal-ok: a veto reason is a sentence or two
/* The longest candidate id the length caps allow for; ids are <party>-<SLUG>. */
const CANDIDATE_MAX_CHARS = 48; // literal-ok: a surname slug is far shorter
const CLAIMS_HEADER_CHARS = 64; // literal-ok: "week: NN", "team: <32>", "claims:" lines
const CLAIM_EXTRA_CHARS = 48; // literal-ok: "  - {add: , drop: , bid: NNN, priority: NN}" around the two ids
const TERMS_HEADER_CHARS = 160; // literal-ok: "id: <41>", "week: NN", "from: <32>", "to: <32>" lines
const SIDE_EXTRA_CHARS = 64; // literal-ok: "from_gives: {candidates: [], faab: NNN}" around the ids (a FAAB-only side lists none)
const LIST_SEPARATOR_CHARS = 2; // literal-ok: ", " between candidate ids

/**
 * The longest canonical claim list the rules accept (lib/waivers.js
 * canonicalClaims): at most `maxClaims` claims, each with an add and a drop
 * (or `drop: null`, shorter than any id).
 */
export function claimsMaxLength(maxClaims) {
  return CLAIMS_HEADER_CHARS + maxClaims * (CLAIM_EXTRA_CHARS + 2 * CANDIDATE_MAX_CHARS); // literal-ok: add and drop
}

/** The longest canonical trade terms the rules accept, for at most `maxPerSide` candidates a side. */
export function termsMaxLength(maxPerSide) {
  return TERMS_HEADER_CHARS + 2 * (SIDE_EXTRA_CHARS + maxPerSide * (CANDIDATE_MAX_CHARS + LIST_SEPARATOR_CHARS)); // literal-ok: two sides
}

/** The Realtime Database's limit on the size of the rules file, in bytes. */
export const RULES_MAX_BYTES = 256 * 1024; // literal-ok: Firebase documents a 256 KB rules limit

/** "w03": a lock's key in the database. */
export function weekKey(k) {
  return `w${String(k).padStart(2, "0")}`; // literal-ok: two-digit tag, as lib/calendar.js weekTag
}

/** Database paths (no leading or trailing slash), for My Team and the pull scripts. */
export function dbPaths(root) {
  const w = (k) => weekKey(k);
  return {
    root,
    teamIds: () => `${root}/team_ids`,
    teamId: (team) => `${root}/team_ids/${team}`,
    signups: () => `${root}/signups`,
    signup: (uid) => `${root}/signups/${uid}`,
    waivers: (k) => `${root}/waivers/${w(k)}`,
    waiver: (k, uid) => `${root}/waivers/${w(k)}/${uid}`,
    offers: (k) => `${root}/offers/${w(k)}`,
    inbox: (k, to) => `${root}/offers/${w(k)}/${to}`,
    offer: (k, to, id) => `${root}/offers/${w(k)}/${to}/${id}`,
    withdrawn: (k, to, id) => `${root}/offers/${w(k)}/${to}/${id}/withdrawn_at`,
    declined: (k, to, id) => `${root}/offers/${w(k)}/${to}/${id}/declined_at`,
    sent: (k, from) => `${root}/sent/${w(k)}/${from}`,
    sentOffer: (k, from, id) => `${root}/sent/${w(k)}/${from}/${id}`,
    accepted: (k) => `${root}/accepted/${w(k)}`,
    acceptance: (k, id) => `${root}/accepted/${w(k)}/${id}`,
    vetoes: (k) => `${root}/vetoes/${w(k)}`,
    veto: (k, id) => `${root}/vetoes/${w(k)}/${id}`,
  };
}

/** A signed-in user whose sign-in proved their email address (an email link). */
export const VERIFIED_SIGN_IN = "auth != null && auth.token.email_verified === true";

/** The value a client writes for a server-side timestamp. */
export const SERVER_TIMESTAMP = Object.freeze({ ".sv": "timestamp" });

/* --------------------------------------------------------------------------
   The records My Team writes. Each builder returns exactly what the rules
   accept, so the client never assembles a record by hand.
   -------------------------------------------------------------------------- */

/**
 * Claiming a team id: ONE multi-path update (PATCH at the database root).
 * @returns {object} {path: value}
 */
export function signupUpdate({ root, uid, team, name }) {
  const p = dbPaths(root);
  return { [p.teamId(team)]: uid, [p.signup(uid)]: { team, name, at: SERVER_TIMESTAMP } };
}

/**
 * A team's claim list for lock k, PUT at dbPaths(root).waiver(k, uid).
 * @param {object} doc lib/waivers.js parseClaims().doc ({week, team, claims}); [] withdraws every claim
 */
export function waiverRecord(doc) {
  return { team: doc.team, claims: canonicalClaims(doc), at: SERVER_TIMESTAMP };
}

/**
 * Proposing a trade: the offer in the receiver's inbox and the proposer's sent/
 * pointer, in ONE multi-path update (PATCH at the database root).
 * @param {object} args { root, terms: lib/trades.js parseTerms().terms, uid: the proposer's sign-in }
 */
export function offerUpdate({ root, terms, uid }) {
  const p = dbPaths(root);
  return {
    [p.offer(terms.week, terms.to, terms.id)]: { from: terms.from, to: terms.to, terms: canonicalTerms(terms), by: uid, at: SERVER_TIMESTAMP },
    [p.sentOffer(terms.week, terms.from, terms.id)]: terms.to,
  };
}

/** Accepting a trade, PUT at dbPaths(root).acceptance(terms.week, terms.id). */
export function acceptRecord({ terms, uid }) {
  return { to: terms.to, terms: canonicalTerms(terms), by: uid, at: SERVER_TIMESTAMP };
}

/** The Chair's veto, PUT at dbPaths(root).veto(k, tradeId). */
export function vetoRecord({ reason, uid }) {
  return { reason, by: uid, at: SERVER_TIMESTAMP };
}

/* --------------------------------------------------------------------------
   Instants
   -------------------------------------------------------------------------- */

/**
 * The window of lock k as epoch ms (null for lock 0, which has no window).
 * @param {object} lock a buildWeeks() entry
 */
export function weekInstants(lock, timeZone) {
  if (!lock?.claim_deadline || !lock.opens_at) return null;
  return {
    k: lock.k,
    key: weekKey(lock.k),
    opens: civilToEpochMs(lock.opens_at, timeZone),
    deadline: civilToEpochMs(lock.claim_deadline, timeZone),
    locks_at: civilToEpochMs(lock.locks_at, timeZone),
    trades_open: lock.trades_open === true,
  };
}

const DENY = Object.freeze({ ".read": false, ".write": false });
const REJECT_UNKNOWN = Object.freeze({ ".validate": false });
const and = (...xs) => xs.join(" && ");
const anyOf = (terms) => (terms.length ? (terms.length === 1 ? terms[0] : terms.map((t) => `(${t})`).join(" || ")) : "false");
const isWeek = (key) => `$week === '${key}'`;
const TEAM = /^[A-Za-z][A-Za-z0-9_-]*$/; // lib/rosters.js TEAM_ID (the length is checked apart)

/**
 * Build the Realtime Database security rules.
 *
 * @param {object} args
 *   root      config/firebase.yml root (e.g. "superdelegates")
 *   weeks     lib/calendar.js buildWeeks() output
 *   draft     lib/calendar.js draftWindow() output (signup_deadline)
 *   timeZone  config/league.yml calendar.timezone
 *   waivers   config/scoring.yml waivers (max_claims)
 *   trades    config/scoring.yml trades (max_per_side)
 *   chairTeam config/firebase.yml chair_team: the Chair's team id, whose bound sign-in may
 *             veto; null = no veto path in Firebase (the Chair records vetoes in
 *             league/vetoes.yml by hand)
 * @returns {object}  the rules document ({rules: {...}}), ready for JSON.stringify
 */
export function buildDatabaseRules({ root, weeks, draft, timeZone, waivers, trades, chairTeam = null }) {
  if (!/^[A-Za-z][A-Za-z0-9_-]*$/.test(String(root))) throw new TypeError(`firebase root must be a plain key, got ${JSON.stringify(root)}`);
  const windows = (weeks ?? []).map((w) => weekInstants(w, timeZone)).filter(Boolean);
  if (!windows.length) throw new TypeError("the rules need at least one weekly window (a lock >= 1)");
  if (!draft?.signup_deadline) throw new TypeError("the rules need calendar.draft.signup_deadline");
  if (!Number.isInteger(waivers?.max_claims) || !Number.isInteger(trades?.max_per_side))
    throw new TypeError("the rules need waivers.max_claims and trades.max_per_side");
  if (chairTeam !== null && (!TEAM.test(String(chairTeam)) || String(chairTeam).length > ID_MAX_LENGTH)) throw new TypeError(`chair_team must be a team id, got ${JSON.stringify(chairTeam)}`);
  const signupDeadline = civilToEpochMs(draft.signup_deadline, timeZone);
  const tradeWeeks = windows.filter((w) => w.trades_open);

  // Window tests over the calendar (see SIZE above).
  const claimWindow = anyOf(windows.map((w) => and(isWeek(w.key), `now >= ${w.opens}`, `now < ${w.deadline}`)));
  const tradeWindow = anyOf(tradeWeeks.map((w) => and(isWeek(w.key), `now >= ${w.opens}`, `now < ${w.deadline}`)));
  const vetoWindow = anyOf(tradeWeeks.map((w) => and(isWeek(w.key), `now >= ${w.opens}`, `now < ${w.locks_at}`)));
  const claimsPublic = anyOf(windows.map((w) => and(isWeek(w.key), `now >= ${w.deadline}`)));
  // Public from every week's deadline, trade week or not: a week after the
  // trade deadline holds no offers, but an empty node must still read as empty
  // (a denied read is a 401, which would stop the weekly pull).
  const offersPublic = anyOf(windows.map((w) => and(isWeek(w.key), `now >= ${w.deadline}`)));

  const R = `root.child('${root}')`;
  const boundTo = (teamExpr) => `${R}.child('team_ids').child(${teamExpr}).val() === auth.uid`;
  const teamIdOk = (expr) => and(`${expr}.matches(${ID_RULE_REGEX})`, `${expr}.length <= ${ID_MAX_LENGTH}`);
  const serverNow = { ".validate": "newData.val() === now" };
  const byMe = { ".validate": "newData.val() === auth.uid" };
  const teamField = { ".validate": and("newData.isString()", teamIdOk("newData.val()")) };
  const text = (max) => ({ ".validate": and("newData.isString()", "newData.val().length >= 1", `newData.val().length <= ${max}`) });
  const owner = and(VERIFIED_SIGN_IN, "auth.uid === $uid");
  const createOnce = and("!data.exists()", "newData.exists()");
  // newData's /<root> seen from a node `depth` levels below it.
  const newRoot = (depth) => `newData${".parent()".repeat(depth)}`;
  const UNDER_KIND = 2; // literal-ok: /<root>/<kind>/<key> is two levels below /<root>
  const UNDER_WEEK = 4; // literal-ok: /<root>/<kind>/wNN/<team>/<key> is four levels below /<root>
  const acceptedNode = `${R}.child('accepted').child($week).child($id)`;

  const teamIds = {
    ".read": VERIFIED_SIGN_IN,
    $team: {
      // Write-once, before the signup deadline, only as half of a signup of the
      // same team by the same uid.
      ".write": and(VERIFIED_SIGN_IN, createOnce, `now < ${signupDeadline}`),
      ".validate": and(
        "newData.isString()", "newData.val() === auth.uid", teamIdOk("$team"),
        `${newRoot(UNDER_KIND)}.child('signups').child(auth.uid).child('team').val() === $team`,
      ),
    },
  };

  const signups = {
    ".read": VERIFIED_SIGN_IN,
    $uid: {
      ".write": and(owner, createOnce, `now < ${signupDeadline}`),
      ".validate": and(
        "newData.hasChildren(['team', 'name', 'at'])",
        `${newRoot(UNDER_KIND)}.child('team_ids').child(newData.child('team').val()).val() === $uid`,
      ),
      team: teamField,
      name: text(NAME_MAX_LENGTH),
      at: serverNow,
      $other: REJECT_UNKNOWN,
    },
  };

  const waiverRules = {
    $week: {
      // Blind until the claim deadline: each team reads only its own claims.
      ".read": claimsPublic,
      $uid: {
        ".read": owner,
        // Overwrites allowed (the last submission counts); no deletes: an empty
        // claim list withdraws every claim and leaves a record.
        ".write": and(owner, "newData.exists()", `(${claimWindow})`),
        ".validate": and("newData.hasChildren(['team', 'claims', 'at'])", `${R}.child('team_ids').child(newData.child('team').val()).val() === $uid`),
        team: teamField,
        claims: text(claimsMaxLength(waivers.max_claims)),
        at: serverNow,
        $other: REJECT_UNKNOWN,
      },
    },
  };

  const offerRules = {
    $week: {
      ".read": offersPublic,
      $to: {
        // The receiving team reads its whole inbox.
        ".read": and(VERIFIED_SIGN_IN, boundTo("$to")),
        $id: {
          // The proposing team reads its own offer.
          ".read": and(VERIFIED_SIGN_IN, boundTo("data.child('from').val()")),
          ".write": and(VERIFIED_SIGN_IN, createOnce, `(${tradeWindow})`, boundTo("newData.child('from').val()")),
          ".validate": and(
            "newData.hasChildren(['from', 'to', 'terms', 'by', 'at'])",
            "newData.child('to').val() === $to",
            "newData.child('from').val() !== $to",
            "$id.beginsWith(newData.child('from').val() + '-')",
            `$id.matches(${TRADE_SUFFIX_REGEX})`,
            `$id.length === newData.child('from').val().length + ${TRADE_SUFFIX_LENGTH}`,
            `${newRoot(UNDER_WEEK)}.child('sent').child($week).child(newData.child('from').val()).child($id).val() === $to`,
          ),
          from: teamField,
          to: teamField,
          terms: text(termsMaxLength(trades.max_per_side)),
          by: byMe,
          at: serverNow,
          // Only before acceptance, and only on an offer that already exists.
          withdrawn_at: {
            ".write": and(
              VERIFIED_SIGN_IN, createOnce, "data.parent().exists()", `(${tradeWindow})`,
              boundTo("data.parent().child('from').val()"), `!${acceptedNode}.exists()`,
            ),
            ".validate": and("newData.val() === now", "data.parent().exists()"),
          },
          declined_at: {
            ".write": and(VERIFIED_SIGN_IN, createOnce, "data.parent().exists()", `(${tradeWindow})`, boundTo("$to"), `!${acceptedNode}.exists()`),
            ".validate": and("newData.val() === now", "data.parent().exists()"),
          },
          $other: REJECT_UNKNOWN,
        },
      },
    },
  };

  const sentRules = {
    $week: {
      ".read": offersPublic,
      $from: {
        ".read": and(VERIFIED_SIGN_IN, boundTo("$from")),
        $id: {
          ".write": and(VERIFIED_SIGN_IN, createOnce, `(${tradeWindow})`, boundTo("$from")),
          ".validate": and(
            "newData.isString()",
            `${newRoot(UNDER_WEEK)}.child('offers').child($week).child(newData.val()).child($id).child('from').val() === $from`,
          ),
        },
      },
    },
  };

  const offerAt = (to) => `${R}.child('offers').child($week).child(${to}).child($id)`;
  const acceptedRules = {
    // Public at once: an accepted trade is binding, and The Floor lists it.
    ".read": true,
    $week: {
      $id: {
        ".write": and(VERIFIED_SIGN_IN, createOnce, `(${tradeWindow})`, boundTo("newData.child('to').val()")),
        ".validate": and(
          "newData.hasChildren(['to', 'terms', 'by', 'at'])",
          `${offerAt("newData.child('to').val()")}.child('terms').val() === newData.child('terms').val()`,
          `!${offerAt("newData.child('to').val()")}.child('withdrawn_at').exists()`,
          `!${offerAt("newData.child('to').val()")}.child('declined_at').exists()`,
        ),
        to: teamField,
        terms: text(termsMaxLength(trades.max_per_side)),
        by: byMe,
        at: serverNow,
        $other: REJECT_UNKNOWN,
      },
    },
  };

  const rootRules = {
    team_ids: teamIds,
    signups,
    waivers: waiverRules,
    offers: offerRules,
    sent: sentRules,
    accepted: acceptedRules,
  };

  if (chairTeam !== null) {
    // The Chair may not veto a trade its own team is in.
    rootRules.vetoes = {
      ".read": true,
      $week: {
        $id: {
          ".write": and(VERIFIED_SIGN_IN, boundTo(`'${chairTeam}'`), createOnce, `(${vetoWindow})`, `${acceptedNode}.exists()`),
          ".validate": and(
            "newData.hasChildren(['reason', 'by', 'at'])",
            `${acceptedNode}.child('to').val() !== '${chairTeam}'`,
            `${offerAt(`${acceptedNode}.child('to').val()`)}.child('from').val() !== '${chairTeam}'`,
          ),
          reason: text(REASON_MAX_LENGTH),
          by: byMe,
          at: serverNow,
          $other: REJECT_UNKNOWN,
        },
      },
    };
  }
  rootRules.$other = DENY;

  return {
    rules: {
      ".read": false,
      ".write": false,
      [root]: rootRules,
      $other: DENY,
    },
  };
}

/** The rules file text: stable two-space JSON with a trailing newline. */
export function renderDatabaseRules(rules) {
  return `${JSON.stringify(rules, null, 2)}\n`; // literal-ok: two-space indent
}
