/* ============================================================================
   AWARDS — per-ballot honours and The Gavel.
   ----------------------------------------------------------------------------
   Humour targets the delegates' decisions, never the candidates (design
   section 1). Every award cites the ledger rows (and ballot lots) it rests on,
   so The Floor Report can quote it and anyone can check it.

   AN AWARD THAT NOBODY EARNED IS EMPTY, not given to the least-bad entry. A
   Kingmaker on a ballot where every lot lost money would be a lie with a trophy.

   Per ballot k (the lots bought at ballot k, measured when they are realised):
     kingmaker       biggest single-lot gain (net of premium), if positive
     buyers_remorse  largest premium paid on a lot whose price then fell
     dark_horse      best gain on a lot reserved under
                     awards.dark_horse_reserve_share x lot_contracts, if positive
     floor_fight     the lot with the most competing bids (at least
                     awards.floor_fight_min_bids)

   Season: the same four across all ballots, and The Gavel (the season's winner,
   awarded only once the Roll Call has settled both parties).

   Ties share the award. Pure.
   ============================================================================ */
import { isMissing } from "./na.js";

export const BALLOT_AWARDS = Object.freeze([
  { id: "kingmaker", title: "Kingmaker" },
  { id: "buyers_remorse", title: "Buyer's Remorse" },
  { id: "dark_horse", title: "Dark Horse" },
  { id: "floor_fight", title: "Floor Fight" },
]);

const EPSILON = 1e-9; // literal-ok: floating-point tolerance when comparing Favors

/** All entries tied for the maximum of `score`, among those passing `eligible`. */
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

const lotWinner = (o, value) => ({
  manager: o.manager, candidate: o.candidate, ballot: o.ballot, value, rows: [...o.rows], lots: o.lot_id ? [o.lot_id] : [],
});

function award(id, scope, winners, value, why) {
  const meta = BALLOT_AWARDS.find((a) => a.id === id) ?? { id, title: id };
  return { award: id, title: meta.title, scope, empty: false, value, winners, why };
}

function empty(id, scope, why) {
  const meta = BALLOT_AWARDS.find((a) => a.id === id) ?? { id, title: id };
  return { award: id, title: meta.title, scope, empty: true, value: null, winners: [], why };
}

const settled = (o) => !o.voided && !isMissing(o.net) && !isMissing(o.gain);

function kingmaker(outcomes, scope) {
  const pool = outcomes.filter((o) => settled(o) && o.net > EPSILON);
  if (!pool.length) return empty("kingmaker", scope, "no lot made money net of its premium");
  const { top, winners } = best(pool, (o) => o.net);
  return award("kingmaker", scope, winners.map((o) => lotWinner(o, o.net)), top,
    "biggest single-lot gain: value at realisation minus the price paid");
}

function buyersRemorse(outcomes, scope) {
  const pool = outcomes.filter((o) => !o.voided && !isMissing(o.premium) && o.premium > EPSILON && !isMissing(o.gain) && o.gain < -EPSILON);
  if (!pool.length) return empty("buyers_remorse", scope, "nobody paid a premium on a lot that then fell");
  const { top, winners } = best(pool, (o) => o.premium);
  return award("buyers_remorse", scope, winners.map((o) => lotWinner(o, o.premium)), top,
    "largest premium paid on a lot whose price then fell");
}

function darkHorse(outcomes, scope, { lotContracts, share }) {
  const cutoff = share * lotContracts;
  const pool = outcomes.filter((o) => settled(o) && o.reserve !== null && o.reserve < cutoff && o.net > EPSILON);
  if (!pool.length) return empty("dark_horse", scope, `no lot reserved under ƒ${cutoff} made money`);
  const { top, winners } = best(pool, (o) => o.net);
  return award("dark_horse", scope, winners.map((o) => lotWinner(o, o.net)), top,
    `best gain on a lot reserved under ƒ${cutoff}`);
}

/**
 * @param {object[]} contests [{ballot, candidate, lots: [lot ids], bids: count, bidders: [ids]}]
 */
function floorFight(contests, scope, { minBids }) {
  const pool = contests.filter((c) => Number.isFinite(c.bids) && c.bids >= minBids);
  if (!pool.length) return empty("floor_fight", scope, `no lot drew ${minBids} or more competing bids`);
  const { top, winners } = best(pool, (c) => c.bids);
  return award("floor_fight", scope, winners.map((c) => ({
    candidate: c.candidate, ballot: c.ballot, value: c.bids, bidders: [...(c.bidders ?? [])], rows: [], lots: [...(c.lots ?? [])],
  })), top, "the lot with the most competing bids");
}

/**
 * The four awards for ballot `ballot`.
 * @param {object} args
 *   ballot    the ballot whose LOTS are judged (bought at that ballot)
 *   outcomes  lib/economy.js lotOutcomes()
 *   contests  per-lot bid counts for that ballot (see floorFight)
 *   scoring   config/scoring.yml (auction.lot_contracts, awards.*)
 */
export function ballotAwards({ ballot, outcomes, contests = [], scoring }) {
  const mine = outcomes.filter((o) => o.ballot === ballot);
  const scope = { ballot };
  const opts = {
    lotContracts: scoring.auction.lot_contracts,
    share: scoring.awards.dark_horse_reserve_share,
    minBids: scoring.awards.floor_fight_min_bids,
  };
  return [
    kingmaker(mine, scope),
    buyersRemorse(mine, scope),
    darkHorse(mine, scope, opts),
    floorFight(contests.filter((c) => c.ballot === ballot), scope, opts),
  ];
}

/**
 * Season awards: the four across every ballot, then The Gavel.
 * @param {object} args
 *   outcomes     lotOutcomes() over the whole season
 *   contests     every ballot's bid counts
 *   leaderboard  rankDelegates() output
 *   final        scoreSeason().final — The Gavel needs final.complete
 *   rows         { [manager]: row ids } the Gavel cites (the Roll Call rows)
 */
export function seasonAwards({ outcomes, contests = [], leaderboard = [], final = null, rows = {}, scoring }) {
  const scope = { season: true };
  const opts = {
    lotContracts: scoring.auction.lot_contracts,
    share: scoring.awards.dark_horse_reserve_share,
    minBids: scoring.awards.floor_fight_min_bids,
  };
  const out = [
    kingmaker(outcomes, scope),
    buyersRemorse(outcomes, scope),
    darkHorse(outcomes, scope, opts),
    floorFight(contests, scope, opts),
  ];
  const gavel = { award: "the_gavel", title: "The Gavel", scope };
  const top = leaderboard.find((e) => e.rank === 1);
  if (!final?.complete || !top || leaderboard.some((e) => e.rank === null)) {
    out.push({ ...gavel, empty: true, value: null, winners: [],
      why: "awarded at the Roll Call, once both parties have settled and every score is known" });
  } else {
    out.push({ ...gavel, empty: false, value: top.score,
      winners: [{ manager: top.id, value: top.score, rows: [...(rows[top.id] ?? [])], lots: [] }],
      why: "the season's winner: cash plus settled lots after the Roll Call" });
  }
  return out;
}
