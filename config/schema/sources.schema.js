/* ============================================================================
   SCHEMA — config/sources.yml
   ----------------------------------------------------------------------------
   GUARDRAILS 6 and 7. The rule this enforces that matters most: a source cannot be
   marked `verified` without a `tos_checked` date AND a `tos_note` saying what was
   actually found. "Verified" with an empty note is how a scraper gets written
   against terms nobody read.
   ============================================================================ */
import { S } from "../../lib/schema.js";

export const STATUSES = Object.freeze(["verified", "needs_verification", "blocked"]);
export const ACCESS = Object.freeze(["free", "account", "paid"]);
export const KINDS = Object.freeze(["probability", "news", "fundamentals", "attention", "results"]);
export const ROLES = Object.freeze(["scoring", "crosscheck", "context", "results"]);
export const CADENCES = Object.freeze(["continuous", "daily", "weekly", "irregular", "at_lock"]);

export const schema = S.object({
  meta: S.object({
    version: S.string({ pattern: /^\d+\.\d+\.\d+$/ }),
    last_reviewed: S.date(),
    reviewed_by: S.nullable(S.string({ minLength: 1 })),
  }),

  defaults: S.object({
    status: S.enum([...STATUSES]),
    timeout_seconds: S.number({ min: 1 }),
    retries: S.number({ integer: true, min: 0 }),
    min_seconds_between_requests: S.number({ min: 0 }),
    user_agent: S.string({ minLength: 1 }),
  }),

  sources: S.record(
    S.object(
      {
        label: S.string({ minLength: 1 }),
        kind: S.enum([...KINDS]),
        role: S.enum([...ROLES]),
        status: S.enum([...STATUSES]),
        access: S.enum([...ACCESS]),
        tos_checked: S.nullable(S.date()),
        tos_note: S.string({ minLength: 1 }),
        endpoint: S.nullable(S.string({ minLength: 1 })),
        cadence: S.enum([...CADENCES]),
        key_env: S.string({ pattern: /^[A-Z][A-Z0-9_]*$/ }),
        // Per-source override of defaults.min_seconds_between_requests.
        min_seconds_between_requests: S.number({ min: 0 }),
        // A human typing into a form. Has no endpoint by nature, needs no terms
        // of service, and is exempt from the "verified but no endpoint" check.
        manual_entry: S.boolean(),
      },
      { optional: ["key_env", "min_seconds_between_requests", "manual_entry"] },
    ),
    { keyPattern: /^[a-z0-9_]+$/ },
  ),
});

/**
 * @param {object} cfg      parsed sources.yml
 * @param {object} context  { scoring } — parsed scoring.yml, for the market and
 *                          news cross-references, when available
 */
export function crossChecks(cfg, context = {}) {
  const errors = [];
  const warnings = [];
  const E = (m) => errors.push(m);
  const W = (m) => warnings.push(m);

  const entries = Object.entries(cfg.sources);

  for (const [id, s] of entries) {
    /* --- the rule that matters --- */
    if (s.status === "verified" && s.tos_checked === null)
      E(`source "${id}" is marked verified but tos_checked is null. A source is not verified until ` +
        `someone has read its terms and dated it.`);

    /* Word-bounded, and not preceded by an underscore: SHAPE_UNVERIFIED is a
       legitimate note about a response shape, not about unread terms. */
    if (s.status === "verified" && /(?<![A-Z_])UNVERIFIED\b/.test(s.tos_note))
      E(`source "${id}" is marked verified but its tos_note still says UNVERIFIED.`);

    if (s.status === "verified" && s.endpoint === null && !s.manual_entry)
      W(`source "${id}" is verified but has no endpoint recorded — the ingester will have nothing to call`);

    if (s.status === "blocked" && !/BLOCKED/.test(s.tos_note))
      E(`source "${id}" is blocked but its tos_note does not say BLOCKED and why`);

    if (s.access !== "free" && s.status === "verified")
      W(`source "${id}" is verified and access is "${s.access}". GUARDRAIL 7: confirm the ` +
        `${s.access === "paid" ? "cost" : "account requirement"} was approved before an ingester runs against it.`);

    if (s.key_env && s.access === "free")
      W(`source "${id}" declares key_env ${s.key_env} but access is "free" — if it needs a key, ` +
        `access is "account" at minimum`);

    if (s.manual_entry && s.endpoint !== null)
      E(`source "${id}" is manual_entry but declares an endpoint`);
  }

  /* --- at least one verified market source can set a price --- */
  const verifiedScoring = entries.filter(([, s]) => s.status === "verified" && s.kind === "probability" && s.role === "scoring");
  if (verifiedScoring.length === 0)
    E(`no verified probability source has role "scoring", so no reference price can be computed and no ` +
      `weekly price lock can be sealed.`);

  /* --- settlement (recording a party's nominee) needs a results source --- */
  const results = entries.filter(([, s]) => s.kind === "results" && s.status === "verified");
  if (results.length === 0)
    E(`no results source is verified. A party cannot settle (the Chair recording its nominee) without one — ` +
      `commissioner_manual is the always-available backstop and should stay verified.`);

  /* --- cross-references from scoring.yml --- */
  const scoring = context.scoring;
  if (scoring?.market) {
    const sc = cfg.sources[scoring.market.scoring_source];
    if (!sc) E(`scoring.market.scoring_source "${scoring.market.scoring_source}" is not in sources.yml`);
    else {
      if (sc.role !== "scoring") E(`scoring.market.scoring_source "${scoring.market.scoring_source}" has role "${sc.role}", not "scoring"`);
      if (sc.status !== "verified") E(`scoring.market.scoring_source "${scoring.market.scoring_source}" is ${sc.status}, not verified`);
    }
    const cc = cfg.sources[scoring.market.crosscheck_source];
    if (!cc) E(`scoring.market.crosscheck_source "${scoring.market.crosscheck_source}" is not in sources.yml`);
    else {
      if (cc.role !== "crosscheck") E(`scoring.market.crosscheck_source "${scoring.market.crosscheck_source}" has role "${cc.role}", not "crosscheck"`);
      if (cc.status === "blocked") E(`scoring.market.crosscheck_source "${scoring.market.crosscheck_source}" is blocked`);
      if (cc.status === "needs_verification")
        W(`the price cross-check source "${scoring.market.crosscheck_source}" is needs_verification: the ` +
          `cross-check will report "not run" at every lock until its terms are read`);
    }
  }
  if (scoring?.news && cfg.sources.gdelt) {
    const minMs = (cfg.sources.gdelt.min_seconds_between_requests ?? cfg.defaults.min_seconds_between_requests) * 1000; // literal-ok: seconds to milliseconds
    if (scoring.news.gdelt_delay_ms < minMs)
      E(`scoring.news.gdelt_delay_ms (${scoring.news.gdelt_delay_ms}) is below sources.gdelt's ` +
        `min_seconds_between_requests (${minMs} ms)`);
  }

  return { errors, warnings };
}
