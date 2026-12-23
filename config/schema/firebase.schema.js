/* ============================================================================
   SCHEMA — config/firebase.yml (identity; transport of claims and trades)
   ----------------------------------------------------------------------------
   docs/design.md section 15. Approved by the Chair on 2026-11-30 under
   GUARDRAIL 7. Unknown keys are rejected at every level. The file ships
   disabled with nulls; crossChecks() errors only when `enabled: true` and a
   field My Team needs is still missing. `chair_team` (optional, null by
   default) is the team whose sign-in the rules let veto a trade.

   The web apiKey is a public identifier, not a secret: the rules
   (lib/firebase_rules.js) are what protect the data.
   ============================================================================ */
import { S } from "../../lib/schema.js";

const PLAIN_KEY = /^[A-Za-z][A-Za-z0-9_-]*$/;
const API_KEY = /^AIza[0-9A-Za-z_-]+$/;
const AUTH_DOMAIN = /^[a-z0-9][a-z0-9.-]*\.[a-z]{2,}$/;
const DATABASE_URL = /^https:\/\/[a-z0-9][a-z0-9.-]*\.(?:firebaseio\.com|firebasedatabase\.app)\/?$/;
const PROJECT_ID = /^[a-z][a-z0-9-]*[a-z0-9]$/;
const APP_ID = /^\d+:\d+:web:[0-9a-f]+$/;
const HTTPS_URL = /^https:\/\/[^\s/?#]+(?:[/?#]\S*)?$/;
const LOCAL_URL = /^http:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?(?:[/?#]\S*)?$/;
const TEAM_ID = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/; // lib/rosters.js TEAM_ID

export const METHODS = Object.freeze(["email_link"]);

export const webSchema = S.object({
  apiKey: S.string({ pattern: API_KEY }),
  authDomain: S.string({ pattern: AUTH_DOMAIN }),
  databaseURL: S.string({ pattern: DATABASE_URL }),
  projectId: S.string({ pattern: PROJECT_ID }),
  appId: S.string({ pattern: APP_ID }),
});

export const schema = S.object(
  {
    enabled: S.boolean(),
    root: S.string({ pattern: PLAIN_KEY }),
    web: S.nullable(webSchema),
    auth: S.object({
      method: S.enum(METHODS),
      continue_url: S.nullable(S.check(
        (v) => typeof v === "string" && (HTTPS_URL.test(v) || LOCAL_URL.test(v)),
        "must be an https:// URL (the hosted My Team page), or http://localhost for local testing",
      )),
    }),
    chair_team: S.nullable(S.string({ pattern: TEAM_ID })),
  },
  { optional: ["chair_team"] },
);

/**
 * @param {object} doc  parsed config/firebase.yml (shape already valid)
 * @returns {{errors: string[], warnings: string[]}}
 */
export function crossChecks(doc) {
  const errors = [];
  const warnings = [];
  if (doc.enabled) {
    if (!doc.web) errors.push("enabled is true but web is null: paste the web app config from the Firebase console (docs/firebase-setup.md)");
    if (!doc.auth?.continue_url)
      errors.push("enabled is true but auth.continue_url is null: set it to the hosted My Team URL (docs/firebase-setup.md)");
    if (doc.auth?.continue_url && LOCAL_URL.test(doc.auth.continue_url))
      warnings.push("auth.continue_url points at localhost: sign-in links will only work on the Chair's own machine");
  } else if (doc.web) {
    warnings.push("web is filled in but enabled is false: My Team will not use Firebase until enabled is true");
  }
  return { errors, warnings };
}

/** The database host My Team may call (null when not configured). */
export function databaseHost(doc) {
  const url = doc?.web?.databaseURL;
  if (!url) return null;
  return url.replace(/^https:\/\//, "").replace(/\/$/, "");
}
