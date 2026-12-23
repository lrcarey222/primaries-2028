/* ============================================================================
   STATE — generated/state.js, the browser's view of the league right now.
   ----------------------------------------------------------------------------
   My Team and the site never parse YAML (AGENTS.md). They import
   generated/state.js, an ES module with no dependencies, written here from
   lib/season.js buildState() (docs/design.md section 21):

     export const STATE = {
       week, phase, deadlines,       the current week (the next to be scored)
       teams: [{ id, name, faab, roster: [{ candidate, party, since_week, via,
                 price, min_bid, week_points }], totals: { total, moves, dividends, h2h },
                 record: { w, l, t }, rank }],
       standings, standings_order,
       matchups: { current, last }, schedule, trades_pending,
       dividends: { totals, contests }, settlements, final_lock, complete,
       scored_through, pool_ref, as_of,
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

export function renderStateModule(state, { source = "scripts/11_score_week.mjs" } = {}) {
  return `/* GENERATED FILE — DO NOT EDIT.
   Written by ${source} from league/ (prices, rosters, transactions, results, overrides).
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
