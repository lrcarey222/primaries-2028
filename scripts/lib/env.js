/* ============================================================================
   ENV — SKIP_LIVE_DATA and friends.
   ----------------------------------------------------------------------------
   "SKIP_LIVE_DATA=true must let the entire pipeline run end-to-end on fixtures.
    I need to develop and test without hammering anyone's API."

   Every environment read in the project happens here, so `grep process.env` has
   exactly one answer and nothing reads an undeclared variable.
   ============================================================================ */

const TRUTHY = new Set(["1", "true", "yes", "on"]);
const FALSY = new Set(["0", "false", "no", "off", ""]);

function readFlag(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const v = String(raw).trim().toLowerCase();
  if (TRUTHY.has(v)) return true;
  if (FALSY.has(v)) return false;
  throw new Error(
    `${name} is set to "${raw}", which is neither true nor false. ` +
      `Use one of: ${[...TRUTHY].join(", ")} / ${[...FALSY].filter(Boolean).join(", ")}.`,
  );
}

/* The whole point of the flag. Default is TRUE — fixtures — not false.

   This is deliberate and worth defending: the safe default is the one that does
   not touch anyone else's servers. A developer who forgets to set the flag gets
   fixtures and a clear log line, not a surprise burst of live requests against a
   source whose terms have not been read. Going live is the explicit act. */
export function skipLiveData() {
  return readFlag("SKIP_LIVE_DATA", true);
}

/* Set by GitHub Actions. Used to make the log output a little louder in CI, and
   to refuse interactive prompts. */
export function isCI() {
  return readFlag("CI", false);
}

/* The news tagger and the Floor Report. Absent is a legal state: tagging falls
   back to keyword rules per scoring.yml and flags what it could not tag, and the
   Floor Report is skipped that week. Nothing is invented because the key was
   missing. */
export function anthropicKey() {
  const k = process.env.ANTHROPIC_API_KEY;
  return k && k.trim() ? k.trim() : null;
}

export function apiKeyFor(envName) {
  if (!envName) return null;
  const k = process.env[envName];
  return k && k.trim() ? k.trim() : null;
}

/* A Firebase ID token for scripts/34_pull_claims.mjs, which reads the claims
   node (readable by verified, email-link sign-ins only). Optional: the Chair can pass a
   console export with --file instead. Short-lived (an hour) and never stored. */
export function firebaseIdToken() {
  const k = process.env.FIREBASE_ID_TOKEN;
  return k && k.trim() ? k.trim() : null;
}

/* A one-line banner every entry-point script prints, so an Actions log always
   says which mode produced its numbers. */
export function modeBanner() {
  const mode = skipLiveData() ? "FIXTURES (SKIP_LIVE_DATA)" : "LIVE";
  const llm = anthropicKey() ? "LLM available" : "LLM absent — keyword fallback";
  return `mode: ${mode} | ${llm}`;
}

export const ENV_VARS_USED = Object.freeze([
  { name: "SKIP_LIVE_DATA", default: "true", purpose: "run the whole pipeline on fixtures" },
  { name: "CI", default: "false", purpose: "louder logs, no interactive prompts" },
  { name: "ANTHROPIC_API_KEY", default: null, purpose: "news tagging (context only) and the Floor Report" },
  { name: "FEC_API_KEY", default: null, purpose: "FEC Declared / Out badges (context only)" },
  { name: "FIREBASE_ID_TOKEN", default: null, purpose: "read Firebase claims for npm run pull-claims (or use --file)" },
]);
