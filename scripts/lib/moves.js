/* ============================================================================
   MOVES — filing waiver claims and accepted trades into league/ (design 14, 15).
   ----------------------------------------------------------------------------
   Shared by scripts/32_file_move.mjs (the Chair files by hand) and
   scripts/33_pull_moves.mjs (copied from Firebase), so both paths apply the
   SAME rules and write the SAME files:

     league/claims/week-NN/<team>.yml       {week, team, claims, submitted_at,
                                             server_at, source, note?}
     league/trades/week-NN/<trade-id>.yml   {id, week, from, to, from_gives, to_gives,
                                             proposed_at, accepted_at, server_at,
                                             source, note?}

   Rules (planFile):
     - the shape is lib/waivers.js parseClaims / lib/trades.js parseTerms
       (the same functions My Team uses), and the file shape
       config/schema/moves.schema.js;
     - the roster-independent limits (lib/intake.js intakeProblems): at most
       waivers.max_claims claims with distinct priorities, no repeated
       add/drop pair, add != drop, bids >= draft.min_bid_floor (the add's
       own minimum bid and the balance are checked at the lock); at most
       trades.max_per_side candidates a side, at least one candidate moving
       and a side with no candidate giving at least $1 of FAAB, none on
       both sides (the counts each way may differ). What depends on rosters
       or prices (ownership, balance, the roster limits, the minimum bid) is
       decided at the lock;
     - the team (the claimant, or both sides of a trade) must be in the team
       register once it lists anyone (lib/roster.js checkSubmitter; a Firebase
       record must come from the uid bound to the team that submitted it);
     - the WINDOW: submitted (or accepted) after lock k-1's moment and at or
       before lock k's claim deadline; a trade also needs lock k on or before
       the trade deadline (buildWeeks trades_open);
     - THE LAST SUBMISSION COUNTS, whichever path it took: Firebase server time
       to the millisecond, otherwise the civil minute; on a tie the file on disk
       stands. An accepted trade is binding: a second, different file for the
       same trade id is refused;
     - NEVER AFTER THE RUN: once lock k's league/transactions/week-NN.yml is
       sealed, nothing more is filed for lock k (it would change the inputs
       the sealed run hashed into meta.inputs_sha256).
   Idempotent: filing the same thing twice changes nothing.
   ============================================================================ */
import yaml from "js-yaml";
import { join } from "node:path";
import { readTextIfExists } from "./io.js";
import { claimsDir, tradesDir, transactionsPath } from "./league.js";
import { weekAt, weekTag, parseCivil, compareCivil, civilToEpochMs, formatCivil } from "../../lib/calendar.js";
import { parseClaims, canonicalClaims } from "../../lib/waivers.js";
import { parseTerms, canonicalTerms } from "../../lib/trades.js";
import { checkSubmitter, rosterIndex } from "../../lib/roster.js";
import { validate } from "../../lib/schema.js";
import { intakeProblems } from "../../lib/intake.js";
import { claimsFileSchema, tradeFileSchema, termsOf } from "../../config/schema/moves.schema.js";

const civil = (v) => formatCivil(parseCivil(v));

/** Is civil `at` inside lock k's claim window (after opens_at, at or before the claim deadline)? */
export function inClaimWindow(lock, at) {
  if (!lock || lock.k < 1 || !lock.claim_deadline) return false;
  const t = parseCivil(at);
  return compareCivil(t, parseCivil(lock.opens_at)) >= 0 && compareCivil(t, parseCivil(lock.claim_deadline)) <= 0;
}

/** The moment a filed record was made, for "the last submission counts": server ms, else the civil minute. */
export function filedMoment(file, timeZone) {
  if (Number.isFinite(file?.server_at)) return file.server_at;
  const at = file?.submitted_at ?? file?.accepted_at;
  return at ? civilToEpochMs(civil(at), timeZone) : Number.NEGATIVE_INFINITY;
}

/** The YAML text of a claims or trade file (canonical lists, then the filing fields). */
export function renderMoveFile(file) {
  return yaml.dump(file, { lineWidth: 120, noRefs: true, sortKeys: false, flowLevel: 3 });
}

/* The roster-independent checks (lib/intake.js), re-exported for the callers
   and tests that import them from here. scripts/lib/league.js runInputs
   applies the count caps (limitProblems) to hand-committed files too. */
export { intakeProblems };

/**
 * Plan one filing.
 *
 * @param {object} args {
 *   kind: "claims" | "trade",
 *   raw: the claim list {week, team, claims} or trade terms {id, week, from, to, from_gives, to_gives},
 *   at: civil time it was submitted (claims) or accepted (trade), league timezone,
 *   proposedAt: civil time a trade was proposed (defaults to `at`),
 *   serverAt: Firebase server time (epoch ms) or null for a hand-filed record,
 *   source: "firebase" | "chair", uid: the Firebase uid it came from (omit by hand),
 *   note, register: league/roster.yml, weeks: buildWeeks(), timeZone, dir,
 *   limits: { waivers, trades, draft } from config/scoring.yml (optional; intakeProblems) }
 * @returns {{ok: boolean, action: "write"|"keep"|"refuse", path: string|null, file: object|null,
 *   text: string|null, errors: string[], warnings: string[]}}
 */
export function planFile({ kind, raw, at, proposedAt, serverAt = null, source, uid, note, register, weeks, timeZone, dir, limits }) {
  const errors = [];
  const warnings = [];
  const refuse = () => ({ ok: false, action: "refuse", path: null, file: null, text: null, errors, warnings });
  const parsed = kind === "claims" ? parseClaims(raw) : parseTerms(raw);
  if (!parsed.ok) { errors.push(...parsed.errors); return refuse(); }
  const body = kind === "claims" ? parsed.doc : parsed.terms;
  const k = body.week;
  const lock = weekAt(weeks, k);
  if (!lock || k < 1) { errors.push(`lock ${k} is not a weekly lock that processes moves`); return refuse(); }
  if (readTextIfExists(transactionsPath(k, { dir })) !== undefined) {
    errors.push(`lock ${k}'s run is already sealed (league/transactions/${weekTag(k)}.yml): nothing more can be filed for it`);
    return refuse();
  }
  const index = rosterIndex(register);
  const teams = kind === "claims" ? [body.team] : [body.from, body.to];
  if (kind === "trade" && body.from === body.to) errors.push(`trade ${body.id}: a team cannot trade with itself`);
  errors.push(...intakeProblems(kind, body, limits));
  // The submitter: the claimant, or for an accepted trade the receiving team (who accepted it).
  const submitter = kind === "claims" ? body.team : body.to;
  for (const t of teams) {
    const ok = checkSubmitter({ roster: index, team: t, uid: t === submitter ? uid : undefined });
    if (!ok.ok) errors.push(ok.reason);
  }
  const when = civil(at);
  if (!inClaimWindow(lock, when))
    errors.push(`${kind === "claims" ? "submitted" : "accepted"} at ${when}, outside lock ${k}'s window (${lock.opens_at} to ${lock.claim_deadline})`);
  if (kind === "trade" && !lock.trades_open)
    errors.push(`lock ${k} is after the trade deadline (${lock.lock_date}): it processes no trades`);
  if (errors.length) return refuse();

  const file = kind === "claims"
    ? { week: k, team: body.team, claims: body.claims, submitted_at: when, server_at: serverAt, source }
    : {
      ...body, proposed_at: civil(proposedAt ?? at), accepted_at: when, server_at: serverAt, source,
    };
  if (note) file.note = note;
  const shape = validate(kind === "claims" ? claimsFileSchema : tradeFileSchema, file, { label: kind });
  if (!shape.ok) { errors.push(...shape.errors.map((e) => `${e.path || "(root)"} ${e.message}`)); return refuse(); }

  const path = kind === "claims" ? join(claimsDir(k, { dir }), `${body.team}.yml`) : join(tradesDir(k, { dir }), `${body.id}.yml`);
  const text = renderMoveFile(file);
  const existingText = readTextIfExists(path);
  if (existingText === undefined) return { ok: true, action: "write", path, file, text, errors, warnings };
  if (existingText === text) return { ok: true, action: "keep", path, file, text, errors, warnings };
  const existing = yaml.load(existingText);
  if (kind === "trade") {
    if (canonicalTerms(termsOf(existing)) !== canonicalTerms(body)) {
      errors.push(`trade ${body.id} is already on file with different terms: an accepted trade is binding`);
      return refuse();
    }
    return { ok: true, action: "keep", path, file: existing, text: existingText, errors, warnings };
  }
  const mine = filedMoment(file, timeZone);
  const theirs = filedMoment(existing, timeZone);
  if (mine > theirs) {
    warnings.push(`${body.team}'s claim list for lock ${k} replaces the one on file (submitted ${existing.submitted_at}): the last submission counts`);
    return { ok: true, action: "write", path, file, text, errors, warnings };
  }
  if (canonicalClaims(parseClaims(existing).doc ?? {}) !== canonicalClaims(body))
    warnings.push(`${body.team}'s claim list submitted ${when} is not newer than the one on file (${existing.submitted_at}); the file on disk stands`);
  return { ok: true, action: "keep", path, file: existing, text: existingText, errors, warnings };
}

