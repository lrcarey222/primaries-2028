/* ============================================================================
   HOLD WINDOW — which scheduled contests a stake bought at this ballot is held
   over, so a bidder can price its delegate dividends.
   ----------------------------------------------------------------------------
   Shared by the Pledge Card (pledge/pledge.js, in the browser) and the site
   (lib/site.js). The rule is lib/dividends.js holdingBallot(), the same one the
   scorer pays by, so the page can never promise a contest the ledger will not
   pay:

     stakes bought at ballot k are held over (lock_date(k), lock_date(k+1)]
     a party's FINAL ballot's stakes are held to the Roll Call: every later
     contest of that party pays them

   Contests come from config/league.yml calendar.events (kind: contest; a dated
   event of party null is both parties' contest). The scheduled calendar is
   context: what actually pays is the result the Chair records in
   league/results.yml `contests`.

   Pure. No IO, no clock. Dates are civil strings ("YYYY-MM-DD").
   ============================================================================ */
import { holdingBallot, decidedBeforeSealing } from "./dividends.js";
import { formatFavors } from "./pledge.js";

/** The day voting ended: a multi-day contest's last day, else its date. */
export const votingEnded = (e) => e?.date_end ?? e?.date ?? null;

/** 3949 -> "3,949", without a locale (the same text in every browser). */
export const groupThousands = (n) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ",");

/**
 * Each party's final ballot as known at ballot `ballot`: the ballot itself when
 * the price lock marked the party "final" there (a presumptive close), else the
 * party's last scheduled ballot (lib/calendar.js lastBallotByParty()).
 * @returns {{[party]: number|null}}
 */
export function finalBallots({ ballot, parties = [], lastBallot = {}, partyStatus = {} }) {
  return Object.fromEntries(parties.map((p) => [p, partyStatus?.[p]?.status === "final" ? ballot : lastBallot?.[p] ?? null]));
}

/**
 * Ballot `ballot`'s hold window for one party.
 * @returns {{ballot, from, to, to_roll_call}|null} `to` is null when the
 *   stakes are held to the Roll Call; null when the ballot is not on the calendar.
 */
export function holdWindow({ ballot, ballots, finalBallot = null }) {
  const here = (ballots ?? []).find((b) => b.ballot === ballot);
  if (!here) return null;
  const next = ballots.find((b) => b.ballot === ballot + 1);
  const toRollCall = !next || (finalBallot !== null && finalBallot !== undefined && ballot >= finalBallot);
  return { ballot, from: here.lock_date, to: toRollCall ? null : next.lock_date, to_roll_call: toRollCall };
}

/**
 * The scheduled contests of `party` whose stakes from ballot `ballot` hold.
 * @returns {{window, contests: object[], undated: object[]}}
 *   contests  dated calendar events in the window, in date order; `decided` is
 *             true on one decided after this ballot's lock but by its commit
 *             deadline (lib/dividends.js decidedBeforeSealing): it still pays
 *             these stakes, but its result is known while the ballot is bid;
 *             `early` is true on an early contest (it also pays the early-state
 *             bonus, earlySweepPayout() per stake for a sweep)
 *   undated   the party's contests with no date yet (they may land anywhere)
 */
export function scheduledContests({ ballot, ballots, events = [], party, finalBallot = null }) {
  const window = holdWindow({ ballot, ballots, finalBallot });
  const mine = (events ?? []).filter((e) => e.kind === "contest" && (e.party === null || e.party === undefined || e.party === party));
  const closes = { [party]: { ballot: finalBallot } };
  const here = (ballots ?? []).find((b) => b.ballot === ballot);
  const contests = window
    ? mine.filter((e) => votingEnded(e) && holdingBallot({ date: votingEnded(e), party, calendar: ballots, closes }) === ballot)
      .map((e) => ({ ...e, early: e.early === true, decided: decidedBeforeSealing({ date: votingEnded(e), ballot: here }) }))
    : [];
  contests.sort((a, b) => (votingEnded(a) < votingEnded(b) ? -1 : votingEnded(a) > votingEnded(b) ? 1 : 0));
  return { window, contests, undated: mine.filter((e) => !votingEnded(e)) };
}

/** Favors a stake earns if its candidate sweeps every pledged delegate: lot_contracts x delegate_payout. */
export function sweepPayout(scoring) {
  return scoring.auction.lot_contracts * scoring.results.delegate_payout;
}

/**
 * Favors of early-state bonus a stake earns if its candidate sweeps one early
 * contest: lot_contracts x early_state_bonus (the same for every early state,
 * whatever its size). 0 when the bonus is not configured.
 */
export function earlySweepPayout(scoring) {
  return scoring.auction.lot_contracts * (scoring.results.early_state_bonus ?? 0);
}

/**
 * The one line that sizes a dividend, from config (never hardcoded):
 * "A sweep of every pledged delegate pays ƒ50.0 per stake; each contest pays
 *  its share (delegates won ÷ pledged: D 3,949, R 2,429)."
 */
export function sweepLine({ league, scoring }) {
  const tick = scoring.auction.bid_tick;
  const pledged = (league.parties ?? [])
    .filter((p) => league.delegates?.[p]?.pledged)
    .map((p) => `${p} ${groupThousands(league.delegates[p].pledged)}`)
    .join(", ");
  return `A sweep of every pledged delegate pays ${formatFavors(sweepPayout(scoring), tick)} per stake; ` +
    `each contest pays its share (delegates won ÷ pledged${pledged ? `: ${pledged}` : ""}).`;
}

/**
 * Everything the Pledge Card shows about dividends for ballot `ballot`.
 * @param {object} args
 *   ballot       the ballot being bid
 *   ballots      buildBallots() (CONFIG.season.ballots)
 *   events       buildEvents() (CONFIG.season.events)
 *   parties      the parties in the pool
 *   lastBallot   lastBallotByParty() (CONFIG.season.last_ballot)
 *   partyStatus  the price lock's meta.parties ({D: {status}}), when known
 * @returns {{[party]: {window, contests, undated, final_ballot}}}
 */
export function dividendWindows({ ballot, ballots, events, parties = [], lastBallot = {}, partyStatus = {} }) {
  const finals = finalBallots({ ballot, parties, lastBallot, partyStatus });
  return Object.fromEntries(parties.map((p) => [p, {
    ...scheduledContests({ ballot, ballots, events, party: p, finalBallot: finals[p] }),
    final_ballot: finals[p],
  }]));
}
