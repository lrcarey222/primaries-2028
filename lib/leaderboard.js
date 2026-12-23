/* ============================================================================
   LEADERBOARD — The Floor's standings, with the design's tiebreaks.
   ----------------------------------------------------------------------------
   docs/design.md section 12. Teams are ranked by SEASON TOTAL (moves +
   delegate dividends + head-to-head bonuses, lib/season.js). Ties break, in
   order, on:

     1. more head-to-head wins            (a tied matchup counts half a win)
     2. more dividend points              (dividend + dividend_adjustment rows)
     3. a seeded coin flip per team       (reproducible; nobody controls it)

   Every team gets a distinct rank; `decided_by` says which rule separated a
   team from the one directly above. A team whose total is NA (awaiting a
   ruling) is listed after the ranked teams with rank null, never ranked as 0.

   The same ranking, as published after week k-1, is "lower in the standings"
   for lock k's waiver tiebreak (lib/waivers.js), which also uses coinFlip().

   Pure. The coin flip is seeded (lib/draft.js), never Math.random.
   ============================================================================ */
import { isMissing } from "./na.js";
import { seedFrom, makeRng } from "./draft.js";

/** The coin flip for one team: a number in [0, 1), from the seed and the id alone. */
export function coinFlip(seed, teamId) {
  return makeRng(seedFrom(`${seed}:${teamId}`))();
}

const EPSILON = 1e-9; // literal-ok: floating-point tolerance when comparing points

const RULES = [
  { id: "total", cmp: (a, b) => b.total - a.total },
  { id: "h2h_wins", cmp: (a, b) => (b.h2h_wins ?? 0) - (a.h2h_wins ?? 0) },
  { id: "dividends", cmp: (a, b) => (b.dividends ?? 0) - (a.dividends ?? 0) },
  { id: "coin_flip", cmp: (a, b) => a.coin - b.coin },
];

function decide(a, b) {
  for (const rule of RULES) {
    const c = rule.cmp(a, b);
    if (Math.abs(c) > EPSILON) return { c, rule: rule.id };
  }
  return { c: a.id < b.id ? -1 : 1, rule: "team_id" };
}

/**
 * Rank teams.
 * @param {object[]} entries [{id, name, total, h2h_wins, dividends, ...}]
 *   h2h_wins counts a tie as half a win (W + T/2)
 * @param {object} opts { seed } — scoring.endgame.tiebreak_seed plus the season
 * @returns {object[]} entries in order, each with rank, decided_by and coin_flip
 */
export function rankTeams(entries, { seed }) {
  const scored = entries.filter((e) => !isMissing(e.total)).map((e) => ({ ...e, coin: coinFlip(seed, e.id) }));
  const unscored = entries.filter((e) => isMissing(e.total));
  scored.sort((a, b) => decide(a, b).c);
  const ranked = scored.map((e, i) => {
    const { coin, ...rest } = e;
    return { ...rest, rank: i + 1, decided_by: i === 0 ? null : decide(scored[i - 1], e).rule, coin_flip: coin };
  });
  const tail = [...unscored].sort((a, b) => (a.id < b.id ? -1 : 1)).map((e) => ({
    ...e, rank: null, decided_by: null, needs_adjudication: true,
  }));
  return [...ranked, ...tail];
}

/**
 * The standings as lib/waivers.js reads them: team ids first to last, with
 * the unranked (NA) teams level with each other at the bottom (a nested list
 * when there are two or more of them).
 */
export function standingsOrder(ranked) {
  const out = ranked.filter((e) => e.rank !== null).map((e) => e.id);
  const tail = ranked.filter((e) => e.rank === null).map((e) => e.id);
  if (tail.length === 1) out.push(tail[0]);
  else if (tail.length > 1) out.push(tail);
  return out;
}
