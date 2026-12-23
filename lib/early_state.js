/* ============================================================================
   EARLY STATE — the words the site and My Team use for the early-state bonus
   (docs/design.md section 11), from config, never hardcoded.
   ----------------------------------------------------------------------------
   On top of the delegate dividend, each EARLY contest (config/league.yml
   calendar.events, `early: true`) earns the team that rostered a candidate in
   the contest's week

     points.scale x early_state_bonus x delegates won / contest_delegates

   split by that contest's OWN delegates, so a sweep earns the same in a small
   early state as in a large one (lib/dividends.js earlySweepPayout()).

   Shared by lib/site.js and team/ (My Team), so both say the same thing.
   Pure. No IO.
   ============================================================================ */
import { formatPoints } from "./points.js";
import { sweepPayout, earlySweepPayout } from "./dividends.js";

/** The placard on an early contest. */
export const EARLY_STATE_LABEL = "Early state";
/** The name of the bonus, everywhere it is shown. */
export const EARLY_BONUS_NAME = "Early-state bonus";

/** True when config pays an early-state bonus at all. */
export const earlyBonusOn = (scoring) => earlySweepPayout(scoring) > 0;

const pts = (v, scoring) => formatPoints(v, scoring.points.precision, { sign: false });

/** "sweeping an early state earns 500 points", or "" when no bonus is configured. */
export function earlySweepPhrase(scoring) {
  if (!earlyBonusOn(scoring)) return "";
  return `sweeping an early state earns ${pts(earlySweepPayout(scoring), scoring)} points`;
}

/**
 * The sentence sizing the bonus:
 * "Early-state bonus: each early contest also pays its share of that contest's
 *  own delegates (delegates won ÷ the contest's delegates), so sweeping an early
 *  state earns 500 points, whatever its size." — "" when no bonus is configured.
 */
export function earlyBonusLine({ scoring }) {
  const sweep = earlySweepPhrase(scoring);
  if (!sweep) return "";
  return `${EARLY_BONUS_NAME}: each early contest also pays its share of that contest's own delegates ` +
    `(delegates won ÷ the contest's delegates), so ${sweep}, whatever its size.`;
}

/**
 * The cap on delegate dividends:
 * "Delegate dividends pay at most 5,000 points per candidate over the season,
 *  plus 500 per early contest swept." (the second clause only when a bonus is configured)
 */
export function dividendCapLine({ scoring }) {
  const season = `Delegate dividends pay at most ${pts(sweepPayout(scoring), scoring)} points per candidate over the season`;
  return earlyBonusOn(scoring)
    ? `${season}, plus ${pts(earlySweepPayout(scoring), scoring)} per early contest swept.`
    : `${season}.`;
}
