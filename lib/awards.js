/* ============================================================================
   AWARDS — weekly and season honours (docs/design.md section 12).
   ----------------------------------------------------------------------------
   Flavour only: an award is never points. Humour targets the managers'
   decisions, never the candidates (design section 1). Every award cites the
   ledger rows it rests on, so The Floor Report can quote it and anyone can
   check it.

   AN AWARD NOBODY EARNED IS EMPTY, not given to the least-bad entry.

   Weekly:
     high_score       the week's highest week score (moves + dividends credited)
   Season:
     the_gavel        the champion: first in the standings once both parties have
                      settled and the final week is scored, with every total known
     best_pickup      the most points a candidate scored for the team that added
                      them by waiver, from the add (one stint), if positive
     best_draft_pick  the most points a drafted candidate scored for its drafting
                      team (one stint), if positive

   Ties share an award. Pure.
   ============================================================================ */
import { isMissing } from "./na.js";
import { DIVIDEND_KINDS } from "./dividends.js";
import { roundPoints } from "./points.js";

export const AWARDS = Object.freeze([
  { id: "high_score", title: "High Score", scope: "week" },
  { id: "the_gavel", title: "The Gavel", scope: "season" },
  { id: "best_pickup", title: "Best Pickup", scope: "season" },
  { id: "best_draft_pick", title: "Best Draft Pick", scope: "season" },
]);

const EPSILON = 1e-9; // literal-ok: floating-point tolerance when comparing points
const STINT_KINDS = Object.freeze(["move", ...DIVIDEND_KINDS]);

function meta(id) {
  return AWARDS.find((a) => a.id === id) ?? { id, title: id };
}

function award(id, scope, winners, value, why) {
  return { award: id, title: meta(id).title, scope, empty: false, value, winners, why };
}

function empty(id, scope, why) {
  return { award: id, title: meta(id).title, scope, empty: true, value: null, winners: [], why };
}

/** All entries tied for the maximum of `score`. */
function best(entries, score) {
  let top = null;
  let winners = [];
  for (const e of entries) {
    const s = score(e);
    if (top === null || s > top + EPSILON) { top = s; winners = [e]; }
    else if (Math.abs(s - top) <= EPSILON) winners.push(e);
  }
  return { top, winners };
}

/**
 * The week's High Score.
 * @param {object} args { week: one entry of scoreSeason().weeks }
 */
export function weeklyAwards({ week }) {
  const scope = { week: week.k };
  const known = Object.entries(week.scores).filter(([, s]) => !isMissing(s)).map(([team, s]) => ({ team, s }));
  if (!known.length) return [empty("high_score", scope, "no team's week score is known yet")];
  const { top, winners } = best(known, (e) => e.s);
  return [award("high_score", scope, winners.map((e) => ({
    team: e.team, value: e.s,
    rows: week.rows.filter((r) => r.team === e.team && STINT_KINDS.includes(r.kind)).map((r) => r.id),
  })), top, "the highest week score: moves plus the dividends credited this week")];
}

/**
 * One entry per stint: a team holding a candidate from `since_week`, with the
 * points the candidate scored for that team over the stint (move and
 * dividend rows; voided rows skipped; an NA row leaves the stint NA).
 */
export function stints(season, { precision }) {
  const by = new Map();
  for (const w of season.weeks) {
    for (const r of w.rows) {
      if (!STINT_KINDS.includes(r.kind) || r.voided) continue;
      const since = r.inputs?.since_week;
      const via = r.inputs?.via;
      if (since === undefined || via === undefined) continue;
      const key = `${r.team}|${r.candidate}|${since}`;
      const s = by.get(key) ?? { team: r.team, candidate: r.candidate, since_week: since, via, points: 0, rows: [] };
      s.points = Number.isNaN(s.points) || isMissing(r.value) ? Number.NaN : roundPoints(s.points + r.value, precision);
      s.rows.push(r.id);
      by.set(key, s);
    }
  }
  return [...by.values()].map((s) => ({ ...s, points: Number.isNaN(s.points) ? null : s.points }));
}

function bestStint(list, id, via, why, none) {
  const scope = { season: true };
  const pool = list.filter((s) => s.via === via && s.points !== null && s.points > EPSILON);
  if (!pool.length) return empty(id, scope, none);
  const { top, winners } = best(pool, (s) => s.points);
  return award(id, scope, winners.map((s) => ({
    team: s.team, candidate: s.candidate, since_week: s.since_week, value: s.points, rows: [...s.rows],
  })), top, why);
}

/**
 * Season awards: The Gavel, Best Pickup, Best Draft Pick.
 * @param {object} args { season: scoreSeason(), scoring }
 */
export function seasonAwards({ season, scoring }) {
  const scope = { season: true };
  const list = stints(season, { precision: scoring.points.precision });
  const out = [];
  const top = season.standings.find((e) => e.rank === 1);
  if (!season.complete || !top || season.standings.some((e) => e.rank === null)) {
    out.push(empty("the_gavel", scope, "awarded once both parties have settled, the final week is scored and every total is known"));
  } else {
    out.push(award("the_gavel", scope, [{ team: top.id, value: top.total, rows: [] }], top.total,
      "the champion: the most season points (moves, dividends and head-to-head bonuses)"));
  }
  out.push(bestStint(list, "best_pickup", "waiver",
    "the most points a candidate scored for the team that added them by waiver, from the add",
    "no candidate added by waiver has scored points for the team that added them"));
  out.push(bestStint(list, "best_draft_pick", "draft",
    "the most points a drafted candidate scored for the team that drafted them",
    "no drafted candidate has scored points for the team that drafted them"));
  return out;
}
