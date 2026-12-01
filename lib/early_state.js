/* ============================================================================
   EARLY STATE — the words the site and the Pledge Card use for the early-state
   bonus (docs/design.md section 7a), from config, never hardcoded.
   ----------------------------------------------------------------------------
   On top of the delegate dividend, each EARLY contest (config/league.yml
   calendar.events, `early: true`) pays every stake held over it

     lot_contracts x early_state_bonus x delegates won / contest_delegates

   split by that contest's OWN delegates, so a sweep pays the same in a small
   early state as in a large one (lib/hold_window.js earlySweepPayout()).

   Shared by lib/site.js (The Floor's Delegate count panel) and
   pledge/pledge.js (the hold window), so both say the same thing.
   Pure. No IO.
   ============================================================================ */
import { formatFavors } from "./pledge.js";
import { sweepPayout, earlySweepPayout } from "./hold_window.js";

/** The placard on an early contest. */
export const EARLY_STATE_LABEL = "Early state";
/** The name of the bonus, everywhere it is shown. */
export const EARLY_BONUS_NAME = "Early-state bonus";

/** True when config pays an early-state bonus at all. */
export const earlyBonusOn = (scoring) => earlySweepPayout(scoring) > 0;

/**
 * "sweeping an early state pays ƒ5.0 per stake", or "" when no bonus is
 * configured.
 */
export function earlySweepPhrase(scoring) {
  if (!earlyBonusOn(scoring)) return "";
  return `sweeping an early state pays ${formatFavors(earlySweepPayout(scoring), scoring.auction.bid_tick)} per stake`;
}

/**
 * The sentence sizing the bonus:
 * "Early-state bonus: each early contest also pays its share of that contest's
 *  own delegates (delegates won ÷ the contest's delegates), so sweeping an early
 *  state pays ƒ5.0 per stake, whatever its size." — "" when no bonus is configured.
 */
export function earlyBonusLine({ scoring }) {
  const sweep = earlySweepPhrase(scoring);
  if (!sweep) return "";
  return `${EARLY_BONUS_NAME}: each early contest also pays its share of that contest's own delegates ` +
    `(delegates won ÷ the contest's delegates), so ${sweep}, whatever its size.`;
}

/**
 * The cap on delegate dividends:
 * "Delegate dividends pay at most ƒ50.0 per stake over the season, plus ƒ5.0
 *  per early contest swept." (the second clause only when a bonus is configured)
 */
export function dividendCapLine({ scoring }) {
  const tick = scoring.auction.bid_tick;
  const season = `Delegate dividends pay at most ${formatFavors(sweepPayout(scoring), tick)} per stake over the season`;
  return earlyBonusOn(scoring)
    ? `${season}, plus ${formatFavors(earlySweepPayout(scoring), tick)} per early contest swept.`
    : `${season}.`;
}
