/* ============================================================================
   FIREBASE RULES — the Realtime Database layout and its security rules. Pure.
   ----------------------------------------------------------------------------
   docs/design.md section 5 (Transport and identity) and docs/firebase-setup.md.
   Firebase carries only IDENTITY (who is posting) and TRANSPORT (where the
   commitment and the reveal wait until the Chair pulls them into league/). The
   sealed bids, the commit-reveal scheme and the resolver are unchanged, and git
   (league/) stays the source of truth for scoring.

   Layout, under /<root> (config/firebase.yml `root`):

     claimed_ids/<id>                = <uid>                  write-once
     claims/<uid>                    = {id, name, at}         write-once, by <uid>
     ballots/bNN/commits/<uid>       = {manager, commitment, at}
     ballots/bNN/reveals/<uid>       = {manager, card, salt, at}

   A delegate claims an id (m1, m4, ...) and a display name ONCE, before the First
   Ballot's commit deadline, writing claimed_ids/<id> and claims/<uid> together in
   one multi-path update. Each rule checks the other half of that update, so an id
   is unique and a sign-in holds at most one id, with no Chair write to Firebase.
   The Chair then binds id <-> uid in league/roster.yml (lib/roster.js), which is
   what scripts/33_pull_pledges.mjs trusts.

   Deadlines in the rules are epoch milliseconds compared with the server's `now`.
   They are GENERATED from the civil America/New_York deadlines in
   config/league.yml through lib/calendar.js (DST-correct), by
   scripts/40_firebase_rules.mjs into firebase/database.rules.json; a calendar edit
   that was not regenerated fails tests/unit/generated-fresh.test.mjs.

   VERIFIED SIGN-INS ONLY. Email-link sign-in needs the Email/Password provider
   switched on, and with it on anyone holding the public apiKey can create a
   password account for any address (accounts:signUp) without receiving a single
   email. Such a token has auth.token.email_verified == false; an email-link
   sign-in proves the mailbox and has it true. Every read and write below except
   the public commitments therefore requires a VERIFIED sign-in, so nobody can
   mass-create accounts and squat delegate ids. (Anyone who controls a real
   mailbox can still sign in and claim an id; the Chair's roster, committed to
   git, is what binds identities, and docs/firebase-setup.md says how to remove a
   stray claim.)

   Only rule features documented for the Realtime Database are used: auth, now,
   root, data, newData, $variables, hasChildren, isString, length, matches with a
   simple regex (no {n,m} counts: lengths are checked with .length instead).
   ============================================================================ */
import { ballotTag, civilToEpochMs } from "./calendar.js";

/* Format bounds the rules enforce. Structural, not tunable: they mirror
   lib/pledge.js (MANAGER_ID, COMMITMENT, SALT) and the canonical card text. */
export const ID_RULE_REGEX = "/^[A-Za-z][A-Za-z0-9_-]*$/";
export const ID_MAX_LENGTH = 32; // literal-ok: lib/pledge.js MANAGER_ID allows 1 + 31 characters
export const HEX_RULE_REGEX = "/^[0-9a-f]+$/";
export const COMMITMENT_LENGTH = 64; // literal-ok: a sha256 digest is 64 hex characters (lib/pledge.js COMMITMENT)
export const SALT_LENGTH = 32; // literal-ok: 16 random bytes as 32 hex characters (lib/pledge.js SALT)
export const NAME_MAX_LENGTH = 40; // literal-ok: a display name is a label, not prose
const CARD_HEADER_CHARS = 96; // literal-ok: "ballot: NN", "manager: <32>", "bids:" lines with room to spare
const CARD_CHARS_PER_BID = 128; // literal-ok: one canonical bid (candidate id + amount) is far shorter

/** The longest canonical card text the rules accept, for a card of at most `maxBids` bids. */
export function cardMaxLength(maxBids) {
  return CARD_HEADER_CHARS + maxBids * CARD_CHARS_PER_BID;
}

/** "b03": a ballot's key in the database. */
export function ballotKey(n) {
  return `b${ballotTag(n)}`;
}

/** Database paths (no leading or trailing slash), for the browser client and the pull scripts. */
export function dbPaths(root) {
  return {
    root,
    claimedId: (id) => `${root}/claimed_ids/${id}`,
    claimedIds: () => `${root}/claimed_ids`,
    claim: (uid) => `${root}/claims/${uid}`,
    claims: () => `${root}/claims`,
    commits: (ballot) => `${root}/ballots/${ballotKey(ballot)}/commits`,
    commit: (ballot, uid) => `${root}/ballots/${ballotKey(ballot)}/commits/${uid}`,
    reveals: (ballot) => `${root}/ballots/${ballotKey(ballot)}/reveals`,
    reveal: (ballot, uid) => `${root}/ballots/${ballotKey(ballot)}/reveals/${uid}`,
  };
}

/** A signed-in user whose sign-in proved their email address (an email link). */
export const VERIFIED_SIGN_IN = "auth != null && auth.token.email_verified === true";

/** The value a client writes for a server-side timestamp. */
export const SERVER_TIMESTAMP = Object.freeze({ ".sv": "timestamp" });

/** The deadlines of one ballot as epoch ms. */
export function ballotInstants(ballot, timeZone) {
  return {
    ballot: ballot.ballot,
    key: ballotKey(ballot.ballot),
    locks_at: civilToEpochMs(ballot.locks_at, timeZone),
    commit_deadline: civilToEpochMs(ballot.commit_deadline, timeZone),
    reveal_deadline: civilToEpochMs(ballot.reveal_deadline, timeZone),
  };
}

const DENY = Object.freeze({ ".read": false, ".write": false });
const REJECT_UNKNOWN = Object.freeze({ ".validate": false });
const and = (...xs) => xs.join(" && ");

/**
 * Build the Realtime Database security rules.
 *
 * @param {object} args
 *   root      config/firebase.yml root (e.g. "superdelegates")
 *   ballots   lib/calendar.js buildBallots() output
 *   timeZone  config/league.yml calendar.timezone
 *   maxBids   config/league.yml cards.max_bids
 * @returns {object}  the rules document ({rules: {...}}), ready for JSON.stringify
 */
export function buildDatabaseRules({ root, ballots, timeZone, maxBids }) {
  if (!/^[A-Za-z][A-Za-z0-9_-]*$/.test(String(root))) throw new TypeError(`firebase root must be a plain key, got ${JSON.stringify(root)}`);
  if (!Array.isArray(ballots) || ballots.length === 0) throw new TypeError("the rules need at least one ballot");
  const instants = ballots.map((b) => ballotInstants(b, timeZone));
  const first = instants[0];
  const R = `root.child('${root}')`;
  const claimIdOf = (uidExpr) => `${R}.child('claims').child(${uidExpr}).child('id').val()`;
  const validId = (expr) => `${expr}.matches(${ID_RULE_REGEX}) && ${expr}.length <= ${ID_MAX_LENGTH}`;
  const serverNow = { ".validate": "newData.val() === now" };
  const owner = `${VERIFIED_SIGN_IN} && auth.uid === $uid`;

  const claimedIds = {
    ".read": VERIFIED_SIGN_IN,
    $id: {
      // Write-once, only by a signed-in user, only before the First Ballot's
      // commit deadline, and only as half of a claim of the same id by the same uid.
      ".write": and(VERIFIED_SIGN_IN, "!data.exists()", "newData.exists()", `now < ${first.commit_deadline}`),
      ".validate": and(
        "newData.isString()", "newData.val() === auth.uid", validId("$id"),
        "newData.parent().parent().child('claims').child(auth.uid).child('id').val() === $id",
      ),
    },
  };

  const claims = {
    ".read": VERIFIED_SIGN_IN,
    $uid: {
      ".write": and(owner, "!data.exists()", "newData.exists()", `now < ${first.commit_deadline}`),
      ".validate": and(
        "newData.hasChildren(['id', 'name', 'at'])",
        "newData.parent().parent().child('claimed_ids').child(newData.child('id').val()).val() === $uid",
      ),
      id: { ".validate": and("newData.isString()", validId("newData.val()")) },
      name: { ".validate": and("newData.isString()", "newData.val().length >= 1", `newData.val().length <= ${NAME_MAX_LENGTH}`) },
      at: serverNow,
      $other: REJECT_UNKNOWN,
    },
  };

  const ballotRules = {};
  for (const b of instants) {
    const commitsPath = `${R}.child('ballots').child('${b.key}').child('commits')`;
    ballotRules[b.key] = {
      commits: {
        ".read": true,
        $uid: {
          // From the price lock until the commit deadline. Overwrites allowed: the
          // last commitment before the deadline counts. No deletes.
          ".write": and(owner, "newData.exists()", `now >= ${b.locks_at}`, `now < ${b.commit_deadline}`),
          ".validate": and(
            "newData.hasChildren(['manager', 'commitment', 'at'])",
            `newData.child('manager').val() === ${claimIdOf("$uid")}`,
          ),
          manager: { ".validate": "newData.isString()" },
          commitment: {
            ".validate": and("newData.isString()", `newData.val().length === ${COMMITMENT_LENGTH}`, `newData.val().matches(${HEX_RULE_REGEX})`),
          },
          at: serverNow,
          $other: REJECT_UNKNOWN,
        },
      },
      reveals: {
        // Everyone may read the reveals once the reveal window has closed; before
        // that, each delegate reads only their own.
        ".read": `now >= ${b.reveal_deadline}`,
        $uid: {
          ".read": owner,
          ".write": and(owner, "newData.exists()", `now >= ${b.commit_deadline}`, `now < ${b.reveal_deadline}`),
          ".validate": and(
            "newData.hasChildren(['manager', 'card', 'salt', 'at'])",
            `newData.child('manager').val() === ${claimIdOf("$uid")}`,
            `${commitsPath}.child($uid).exists()`,
          ),
          manager: { ".validate": "newData.isString()" },
          card: { ".validate": and("newData.isString()", "newData.val().length >= 1", `newData.val().length <= ${cardMaxLength(maxBids)}`) },
          salt: {
            ".validate": and("newData.isString()", `newData.val().length === ${SALT_LENGTH}`, `newData.val().matches(${HEX_RULE_REGEX})`),
          },
          at: serverNow,
          $other: REJECT_UNKNOWN,
        },
      },
      $other: DENY,
    };
  }
  ballotRules.$other = DENY;

  return {
    rules: {
      ".read": false,
      ".write": false,
      [root]: {
        claimed_ids: claimedIds,
        claims,
        ballots: ballotRules,
        $other: DENY,
      },
      $other: DENY,
    },
  };
}

/** The rules file text: stable two-space JSON with a trailing newline. */
export function renderDatabaseRules(rules) {
  return `${JSON.stringify(rules, null, 2)}\n`; // literal-ok: two-space indent
}
