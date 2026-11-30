/* ============================================================================
   STATE — generated/state.js, the browser's view of the league right now.
   ----------------------------------------------------------------------------
   The Pledge Card page and the site never parse YAML (AGENTS.md). They import
   generated/state.js, an ES module with no dependencies, written here from
   lib/economy.js buildState():

     export const STATE = {
       ballot,                       the ballot being pledged / held (null pre-season)
       managers: [{ id, name, wealth, escrow, cash?, holdings: [
                    { candidate, party, price_paid, p_lock, ballot, status } ] }],
       pool_ref,                     repo path of the price lock the pool came from
       pool_sha256,                  its content hash
       as_of,                        the lock's locks_at (civil, league timezone)
       pool: [{ candidate, party, name, p_lock, reserve, lots, needs_review }],
       parties: { D: { open, final_ballot, reason, provisional }, ... },
     };

   NA (GUARDRAIL 2) is written as { "__na": true } — the same encoding as the
   league/ files (lib/na.js encode) — never as 0 or null.
   ============================================================================ */
import { paths, writeTextAtomic, readTextIfExists } from "./io.js";
import { encode, isNA } from "../../lib/na.js";

export const STATE_PATH = () => paths.generated("state.js");

/** Deep-encode NA so the value survives JSON. */
export function encodeDeep(v) {
  if (isNA(v)) return encode(v);
  if (Array.isArray(v)) return v.map(encodeDeep);
  if (v instanceof Map) return encodeDeep(Object.fromEntries(v));
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, encodeDeep(x)]));
  return v;
}

export function renderStateModule(state, { source = "scripts/11_score_ballot.mjs" } = {}) {
  return `/* GENERATED FILE — DO NOT EDIT.
   Written by ${source} from league/ (ballots, prices, ledger, overrides).
   Re-run \`npm run score\` to refresh. Any edit here is overwritten.
   NA is written as {"__na": true}: a missing value, never zero.
*/
export const STATE = ${JSON.stringify(encodeDeep(state), null, 2)};
`;
}

/** Write generated/state.js (or `path`) if its content changed. Returns { path, changed }. */
export function writeState(state, { path = STATE_PATH(), source } = {}) {
  const text = renderStateModule(state, { source });
  const changed = readTextIfExists(path) !== text;
  if (changed) writeTextAtomic(path, text);
  return { path, changed };
}
