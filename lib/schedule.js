/* ============================================================================
   SCHEDULE — the weekly head-to-head matchups (docs/design.md section 10).
   ----------------------------------------------------------------------------
   Every week each team is paired with one opponent. Whoever has the higher
   WEEK SCORE (moves plus the dividends credited that week, lib/season.js) earns
   h2h.win_bonus points on top of their season total; a tie (equal to the
   points precision) splits it; losing earns nothing.

   THE SCHEDULE is a deterministic round robin, computable by anyone from the
   config and the team register:

     - teams sorted by id, then for cycle c (0-based) shuffled with
       seededShuffle(teams, seedFrom("<h2h.seed>:cycle-<c>")) (lib/draft.js);
     - CIRCLE METHOD: with M even there are R = M - 1 rounds per cycle; with M
       odd a BYE placeholder is added and R = M. Positions 0..N-1 (N = M or
       M + 1): round j fixes position 0 and rotates the rest by j; position i
       plays position N - 1 - i;
     - week k uses cycle floor((k - 1) / R), round (k - 1) mod R. Every pair
       meets once per cycle; cycles reshuffle.

   THE BYE (odd M): the team drawn against BYE is compared with the LEAGUE
   MEDIAN that week, the median of the other M - 1 teams' week scores (the mean
   of the middle two). The median is compared EXACTLY: the mean of two scores
   on the points.precision grid lands on the half-precision grid (105.5), so it
   is kept at precision / 2 rather than rounded to 106, which would turn a
   106 bye score (above the median) into a tie. Team-vs-team scores are
   compared at points.precision.

   NA (GUARDRAIL 2): if either side's week score, or any score in a bye
   median, is NA, that matchup's bonus rows are NA until the Chair's ruling
   arrives.

   Pure. The only randomness is the seeded shuffle.
   ============================================================================ */
import { NA, isMissing } from "./na.js";
import { seedFrom, seededShuffle } from "./draft.js";
import { roundPoints as roundTo } from "./points.js";
import { weekTag } from "./calendar.js";

/** The placeholder opponent of the team with the bye. */
export const BYE = "_bye";
/** The opponent recorded on a bye team's row: the league median. */
export const MEDIAN = "median";
export const H2H_RESULTS = Object.freeze(["win", "tie", "loss"]);

const byId = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const HALF = 2; // literal-ok: a tie splits the bonus in two
/** A round robin needs at least two teams. */
export const MIN_TEAMS = 2; // literal-ok: a matchup is between two teams

/** Rounds per cycle for M teams: M - 1 when M is even, M when odd (one bye a round). */
export function roundsPerCycle(teamCount) {
  if (!Number.isInteger(teamCount) || teamCount < MIN_TEAMS) throw new RangeError(`a schedule needs at least two teams, got ${teamCount}`);
  return teamCount % HALF === 0 ? teamCount - 1 : teamCount;
}

/**
 * One cycle of the round robin.
 * @param {object} args { teams: team ids, seed: h2h.seed, cycle: 0-based }
 * @returns {[string, string][][]} rounds; each round a list of pairs. A pair
 *   holding BYE is the bye (the team is compared with the median).
 */
export function roundRobin({ teams, seed, cycle }) {
  const sorted = [...new Set(teams)].sort(byId);
  if (sorted.length !== teams.length) throw new RangeError("a team appears twice in the schedule's team list");
  const R = roundsPerCycle(sorted.length);
  const shuffled = seededShuffle(sorted, seedFrom(`${seed}:cycle-${cycle}`));
  const ring = sorted.length % HALF === 0 ? shuffled : [...shuffled, BYE];
  const N = ring.length;
  const rounds = [];
  for (let j = 0; j < R; j++) {
    const at = (i) => (i === 0 ? ring[0] : ring[1 + ((i - 1 + j) % (N - 1))]);
    const pairs = [];
    for (let i = 0; i < N / HALF; i++) pairs.push([at(i), at(N - 1 - i)]);
    rounds.push(pairs);
  }
  return rounds;
}

/**
 * The matchups of week k (k >= 1).
 * @param {number} k
 * @param {object} args { teams, seed }
 * @returns {{k, cycle, round, pairs: [string, string][], bye: string|null}}
 *   pairs exclude the bye; `bye` is the team on it (odd M), else null
 */
export function matchupsForWeek(k, { teams, seed }) {
  if (!Number.isInteger(k) || k < 1) throw new RangeError(`matchups start at week 1, got week ${k}`);
  const R = roundsPerCycle(teams.length);
  const cycle = Math.floor((k - 1) / R);
  const round = (k - 1) % R;
  const all = roundRobin({ teams, seed, cycle })[round];
  const pairs = [];
  let bye = null;
  for (const [a, b] of all) {
    if (a === BYE) bye = b;
    else if (b === BYE) bye = a;
    else pairs.push([a, b].sort(byId));
  }
  pairs.sort((x, y) => byId(x[0], y[0]));
  return { k, cycle, round, pairs, bye };
}

/** The schedule for weeks from..to, for The Floor's coming matchups. */
export function scheduleFor({ teams, seed, from, to }) {
  const out = [];
  for (let k = from; k <= to; k++) out.push(matchupsForWeek(k, { teams, seed }));
  return out;
}

/**
 * The median of a list of numbers (the mean of the middle two for an even
 * count). NA if the list is empty or holds an NA.
 */
export function median(values) {
  if (!values.length || values.some(isMissing)) return NA;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / HALF);
  return s.length % HALF === 1 ? s[mid] : (s[mid - 1] + s[mid]) / HALF;
}

/**
 * win | tie | loss for a score against an opponent's, compared at the points
 * precision. `otherPrecision` is the opponent's grid: precision / 2 for the
 * bye's league median (rounding there only strips float dust, never the side).
 */
export function compareScores(score, other, precision, otherPrecision = precision) {
  const a = roundTo(score, precision);
  const b = roundTo(other, otherPrecision);
  return a > b ? "win" : a < b ? "loss" : "tie";
}

/**
 * The head-to-head ledger rows of week k: one per team, zero rows included,
 * so every team has a W-L-T record every week.
 *
 * @param {object} args {
 *   k, matchups: matchupsForWeek(), scores: {team: week score | NA},
 *   winBonus: h2h.win_bonus, precision: points.precision, scoringVersion }
 * @returns {object[]} rows {id: wNN:<team>:_:h2h, week, team, candidate: "_", kind: "h2h",
 *   value, needs_adjudication, inputs: {opponent, score, opponent_score, result}}
 */
export function h2hRows({ k, matchups, scores, winBonus, precision, scoringVersion }) {
  const rows = [];
  const bonusFor = (result) => (result === "win" ? winBonus : result === "tie" ? roundTo(winBonus / HALF, precision) : 0);
  const row = (team, opponent, score, opponentScore, opponentPrecision = precision) => {
    const known = !isMissing(score) && !isMissing(opponentScore);
    const result = known ? compareScores(score, opponentScore, precision, opponentPrecision) : null;
    const value = known ? bonusFor(result) : NA;
    return {
      id: `w${weekTag(k).slice("week-".length)}:${team}:_:h2h`,
      week: k,
      team,
      candidate: "_",
      kind: "h2h",
      value,
      needs_adjudication: !known,
      inputs: {
        opponent,
        score: known || !isMissing(score) ? roundTo(score, precision) : null,
        opponent_score: isMissing(opponentScore) ? null : roundTo(opponentScore, opponentPrecision),
        result,
        win_bonus: winBonus,
        gap: known ? null : "a week score in this matchup is NA: the bonus waits for a ruling",
      },
      scoring_version: scoringVersion,
    };
  };
  for (const [a, b] of matchups.pairs) {
    rows.push(row(a, b, scores[a], scores[b]));
    rows.push(row(b, a, scores[b], scores[a]));
  }
  if (matchups.bye) {
    const others = Object.keys(scores).filter((t) => t !== matchups.bye).map((t) => scores[t]);
    rows.push(row(matchups.bye, MEDIAN, scores[matchups.bye], median(others), precision / HALF));
  }
  return rows.sort((x, y) => byId(x.team, y.team));
}
