/* ============================================================================
   POINTS — the unit of the season (docs/design.md section 7).
   ----------------------------------------------------------------------------
   Points are hundredths of a percentage point of price movement:
   points.scale (10000) x the change in a candidate's reference price, rounded
   to points.precision (1, whole points), so a move from 0.200 to 0.203 earns
   30 points (the Chair's decision of 2026-12-08 moved points up two decimal
   places from 0.3). Delegate dividends and head-to-head bonuses are counted in
   the same unit. FAAB is whole dollars of waiver budget and is never points.

   Shared by lib/season.js, lib/dividends.js, lib/early_state.js and the site,
   so every page writes a number the same way. Pure.
   ============================================================================ */
import { isMissing, NA } from "./na.js";
import { decimalsOf } from "./market.js";
import { weekTag } from "./calendar.js";

const HALF_STEP = 2; // literal-ok: a median of two grid scores lands on the half-precision grid
const SIGNIFICANT = 12; // literal-ok: significant digits kept before rounding, to shed binary float dust
const GROUPING_LOCALE = "en-US"; // thousands separated by commas (1,230), whatever the reader's locale

/**
 * Round a points value to the configured precision, half away from zero
 * (0.75 -> 0.8 at precision 0.1; 2.5 -> 3 and -2.5 -> -3 at 1); NA stays NA;
 * -0 becomes 0. The quotient is
 * first cleaned to 12 significant digits, so 0.75 / 0.1 (7.4999... in binary)
 * rounds as the 7.5 it means.
 */
export function roundPoints(value, precision) {
  if (isMissing(value)) return NA;
  const q = Number((value / precision).toPrecision(SIGNIFICANT));
  const n = Math.sign(q) * Math.round(Math.abs(q));
  const r = Number((n * precision).toFixed(decimalsOf(precision)));
  return r === 0 ? 0 : r;
}

/** points.scale x (close - open), rounded: the move of design section 7. NA if either price is. */
export function movePoints(open, close, { scale, precision }) {
  if (isMissing(open) || isMissing(close)) return NA;
  return roundPoints(scale * (close - open), precision);
}

/**
 * "+340", "-1,230", "0" (sign: true), or "340" (sign: false). NA -> "NA".
 * Always shows the precision's decimals (none at whole points), so a column of
 * points lines up, with a comma between thousands.
 */
export function formatPoints(value, precision, { sign = true } = {}) {
  if (isMissing(value)) return "NA";
  const r = roundPoints(value, precision);
  const places = decimalsOf(precision);
  const text = Math.abs(r).toLocaleString(GROUPING_LOCALE, { minimumFractionDigits: places, maximumFractionDigits: places, useGrouping: true });
  if (!sign) return r < 0 ? `-${text}` : text;
  return r > 0 ? `+${text}` : r < 0 ? `-${text}` : text;
}

/**
 * The precision to SHOW a head-to-head opponent score at. A team-vs-team
 * score sits on the points.precision grid; the league median a bye team meets
 * is the mean of two such scores, so it may sit halfway (105.5). Showing it at
 * points.precision would print "106 v 106: win"; this returns precision / 2
 * when (and only when) the value is off the precision grid.
 */
export function opponentPrecision(value, precision) {
  if (isMissing(value)) return precision;
  return roundPoints(value, precision) === roundPoints(value, precision / HALF_STEP) ? precision : precision / HALF_STEP;
}

/** "$14": whole FAAB dollars. */
export const formatFaab = (n) => `$${n}`;

/** The wNN prefix of a ledger or transaction row id. */
export function rowWeek(k) {
  return `w${weekTag(k).slice("week-".length)}`;
}

/** wNN:<team>:<candidate|_>:<kind>[:<discriminator>] (design section 14). */
export function rowId({ week, team, candidate = "_", kind, discriminator }) {
  const base = `${rowWeek(week)}:${team}:${candidate ?? "_"}:${kind}`;
  return discriminator === undefined || discriminator === null ? base : `${base}:${discriminator}`;
}
