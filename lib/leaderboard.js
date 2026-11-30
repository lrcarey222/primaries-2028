/* ============================================================================
   LEADERBOARD — The Floor's ranking, with the design's tiebreaks.
   ----------------------------------------------------------------------------
   docs/design.md section 7. Final score = cash + settled lots after both parties
   settle; during the season the board ranks on net worth (liquid wealth plus
   lots held to settlement at their reserve). Ties break, in order, on:

     1. smaller total premiums paid         (the auction's only money sink)
     2. best single-ballot gain              (larger first)
     3. a seeded coin flip by manager id     (reproducible; nobody controls it)

   Every delegate gets a distinct rank; `decided_by` says which rule separated a
   delegate from the one directly above. A delegate whose score is NA (awaiting a
   ruling) is listed after the ranked delegates with rank null, never ranked as 0.

   Pure. The coin flip is seeded (lib/draft.js), never Math.random.
   ============================================================================ */
import { isMissing } from "./na.js";
import { seedFrom, makeRng } from "./draft.js";

/** The coin flip for one delegate: a number in [0, 1), from the seed and the id alone. */
export function coinFlip(seed, managerId) {
  return makeRng(seedFrom(`${seed}:${managerId}`))();
}

const EPSILON = 1e-9; // literal-ok: floating-point tolerance when comparing Favors

const RULES = [
  { id: "score", cmp: (a, b) => b.score - a.score },
  { id: "premiums", cmp: (a, b) => a.premiums_paid - b.premiums_paid },
  {
    id: "best_gain",
    cmp: (a, b) => {
      const x = a.best_ballot_gain ?? null;
      const y = b.best_ballot_gain ?? null;
      if (x === null && y === null) return 0;
      if (x === null) return 1;
      if (y === null) return -1;
      return y - x;
    },
  },
  { id: "coin_flip", cmp: (a, b) => a.coin - b.coin },
];

function decide(a, b) {
  for (const rule of RULES) {
    const c = rule.cmp(a, b);
    if (Math.abs(c) > EPSILON) return { c, rule: rule.id };
  }
  return { c: a.id < b.id ? -1 : 1, rule: "manager_id" };
}

/**
 * Rank delegates.
 * @param {object[]} entries [{id, name, score, premiums_paid, best_ballot_gain, ...}]
 * @param {object} opts { seed } — scoring.endgame.tiebreak_seed plus the season
 * @returns {object[]} entries in order, each with rank and decided_by
 */
export function rankDelegates(entries, { seed }) {
  const scored = entries.filter((e) => !isMissing(e.score)).map((e) => ({ ...e, coin: coinFlip(seed, e.id) }));
  const unscored = entries.filter((e) => isMissing(e.score));
  scored.sort((a, b) => decide(a, b).c);
  const ranked = scored.map((e, i) => {
    const { coin, ...rest } = e;
    return {
      ...rest,
      rank: i + 1,
      decided_by: i === 0 ? null : decide(scored[i - 1], e).rule,
      coin_flip: coin,
    };
  });
  const tail = [...unscored].sort((a, b) => (a.id < b.id ? -1 : 1)).map((e) => ({
    ...e, rank: null, decided_by: null, needs_adjudication: true,
  }));
  return [...ranked, ...tail];
}
