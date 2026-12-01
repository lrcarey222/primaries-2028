/* ============================================================================
   SCHEMA — config/league.yml
   ----------------------------------------------------------------------------
   Shape first (unknown keys are errors), then the cross-field rules that compare
   distant parts of the file. Pure: anything about league/ artefacts arrives in a
   `context` argument read by scripts/00_validate_config.mjs.
   ============================================================================ */
import { S } from "../../lib/schema.js";
import { buildBallots, checkBallots, parseCivil, formatCivil } from "../../lib/calendar.js";
import { decidedBeforeSealing } from "../../lib/dividends.js";

/* Season lifecycle. Documented in config/league.yml:
     setup -> active -> settling -> settled
   Per-ballot phase (pledging / revealing / holding) is derived from the calendar
   by lib/calendar.js currentBallot(), never stored. */
export const LEAGUE_STATUSES = Object.freeze(["setup", "active", "settling", "settled"]);
export const PARTIES = Object.freeze(["D", "R"]);
export const BALLOT_STATUSES = Object.freeze(["proposed", "confirmed"]);
export const EVENT_STATUSES = Object.freeze(["proposed", "confirmed", "tbd"]);
export const DELEGATE_STATUSES = Object.freeze(["proposed", "confirmed"]);
export const EVENT_KINDS = Object.freeze(["contest", "convention", "filing", "other"]);
export const WEEKDAYS = Object.freeze([
  "sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday",
]);

const party = S.enum([...PARTIES]);
const time = S.string({ pattern: /^\d{2}:\d{2}$/ });
const count = (min = 0) => S.number({ integer: true, min });

const ballot = S.object(
  {
    label: S.string({ minLength: 1 }),
    // A civil date (end of that day ET) or a civil datetime.
    price_lock: S.date(),
    commit_deadline: S.date({ withTime: true }),
    reveal_deadline: S.date({ withTime: true }),
    status: S.enum([...BALLOT_STATUSES]),
    // Marks this as the LAST scheduled ballot for these parties.
    parties: S.array(party, { min: 1, unique: true }),
  },
  { optional: ["commit_deadline", "reveal_deadline", "parties"] },
);

const event = S.object(
  {
    id: S.string({ pattern: /^[a-z0-9_]+$/ }),
    label: S.string({ minLength: 1 }),
    kind: S.enum([...EVENT_KINDS]),
    party: S.nullable(party),
    date: S.nullable(S.date()),
    date_end: S.date(),
    status: S.enum([...EVENT_STATUSES]),
    // An early contest: league/results.yml contests linked to it (their `event`)
    // also pay the early-state bonus (lib/dividends.js). Only on a contest of
    // one party (crossChecks).
    early: S.boolean(),
    note: S.string({ minLength: 1 }),
  },
  { optional: ["date_end", "early", "note"] },
);

export const schema = S.object({
  league: S.object({
    name: S.string({ minLength: 1 }),
    season: count(1),
    status: S.enum([...LEAGUE_STATUSES]),
    commissioner_title: S.string({ minLength: 1 }),
    commissioner: S.nullable(S.string({ minLength: 1 })),
  }),

  // A shape, not a roll call.
  managers: S.object({
    min: count(2),
    max: count(2),
    expected: count(2),
  }),

  parties: S.array(party, { min: 1, unique: true }),

  // Pledged delegates per party: the denominator of a delegate dividend
  // (lib/dividends.js). Confirmed by the Chair once the party's rules are final.
  delegates: S.record(
    S.object(
      {
        pledged: count(1),
        status: S.enum([...DELEGATE_STATUSES]),
        note: S.string({ minLength: 1 }),
      },
      { optional: ["note"] },
    ),
    { keyPattern: /^[DR]$/ },
  ),

  holdings: S.object({
    min: count(1),
    max: count(1),
    party_min: count(0),
  }),

  cards: S.object({
    max_bids: count(1),
  }),

  calendar: S.object({
    timezone: S.string({ minLength: 1 }),
    lock_weekday: S.enum([...WEEKDAYS]),
    defaults: S.object({
      commit_after_lock_days: count(0),
      commit_time: time,
      reveal_after_commit_days: count(0),
      reveal_time: time,
    }),
    ballots: S.array(ballot, { min: 1 }),
    events: S.array(event),
  }),
});

/**
 * Lots the pool must offer at a price lock for `managerCount` delegates
 * (docs/design.md section 4). A RUNTIME check for scripts/10_price_lock.mjs,
 * because supply depends on live prices; exported here so the rule has one home.
 *
 * @param {object} cfg            parsed league.yml
 * @param {number} managerCount   delegates actually seated
 * @param {string[]} openParties  parties still open at this lock
 * @returns {{ total: number, per_party: Record<string, number>, max_demand: number }}
 *   total       lots the pool MUST offer (managers x holdings.min) — fail the lock below this
 *   per_party   lots each open party MUST offer: managers x party_min while
 *               both parties are open; managers x holdings.min once only one is
 *               (lib/market.js partyNeed — the same rule)
 *   max_demand  lots that could be bought if everyone filled holdings.max
 *               (managers x holdings.max) — supply below this is legal, but means
 *               not every delegate can reach the maximum; report it
 */
export function requiredLots(cfg, managerCount, openParties = cfg.parties) {
  const h = cfg.holdings;
  const need = Math.max(h.party_min, h.min - h.party_min * Math.max(0, openParties.length - 1));
  const perParty = Object.fromEntries(openParties.map((p) => [p, managerCount * need]));
  return {
    total: managerCount * cfg.holdings.min,
    per_party: perParty,
    max_demand: managerCount * cfg.holdings.max,
  };
}

/**
 * @param {object} cfg      parsed league.yml
 * @param {object} context  { hasPriceLocks, hasResults } — which league artefacts
 *                          exist. Passed in rather than read, so this stays pure.
 */
export function crossChecks(cfg, context = {}) {
  const errors = [];
  const warnings = [];
  const E = (m) => errors.push(m);
  const W = (m) => warnings.push(m);

  /* --- seat range --- */
  const m = cfg.managers;
  if (m.min > m.max) E(`managers.min (${m.min}) exceeds managers.max (${m.max})`);
  if (m.expected < m.min || m.expected > m.max)
    E(`managers.expected (${m.expected}) falls outside the ${m.min}–${m.max} seat range`);

  /* --- pledged delegates: every party needs a total, or its dividends cannot be sized --- */
  for (const p of cfg.parties) {
    if (!cfg.delegates?.[p]) E(`delegates has no entry for party ${p} — its delegate dividends could never be sized`);
  }
  for (const p of Object.keys(cfg.delegates ?? {})) {
    if (!cfg.parties.includes(p)) E(`delegates.${p} names a party that is not one of the league's parties`);
  }

  /* --- holdings --- */
  const h = cfg.holdings;
  if (h.min > h.max) E(`holdings.min (${h.min}) exceeds holdings.max (${h.max})`);
  const partyFloor = h.party_min * cfg.parties.length;
  if (partyFloor > h.max)
    E(`holdings.party_min (${h.party_min}) x ${cfg.parties.length} parties = ${partyFloor} exceeds ` +
      `holdings.max (${h.max}) — no legal holding would exist while every party is open`);
  else if (partyFloor > h.min)
    W(`holdings.party_min x parties (${partyFloor}) is above holdings.min (${h.min}); while both parties are ` +
      `open the effective minimum is ${partyFloor}`);

  /* --- cards --- */
  if (cfg.cards.max_bids < h.max)
    E(`cards.max_bids (${cfg.cards.max_bids}) is below holdings.max (${h.max}) — a delegate could never ` +
      `list enough bids to fill their holdings`);

  /* --- calendar --- */
  let ballots = [];
  try {
    ballots = buildBallots(cfg.calendar);
  } catch (e) {
    E(`calendar.ballots could not be derived: ${e.message}`);
  }
  if (ballots.length) {
    const check = checkBallots(ballots, { parties: cfg.parties, lockWeekday: cfg.calendar.lock_weekday });
    check.errors.forEach((x) => E(`calendar: ${x}`));
    check.warnings.forEach((x) => W(`calendar: ${x}`));
  }

  const ids = cfg.calendar.events.map((e) => e.id);
  const dup = ids.filter((x, i) => ids.indexOf(x) !== i);
  if (dup.length) E(`calendar.events has duplicate ids: ${[...new Set(dup)].join(", ")}`);
  for (const e of cfg.calendar.events) {
    if (e.date === null && e.status !== "tbd")
      E(`calendar.events ${e.id} has no date but status "${e.status}" — an undated event is "tbd"`);
    if (e.date !== null && e.status === "tbd")
      W(`calendar.events ${e.id} has a date but status "tbd" — mark it proposed or confirmed`);
    if (e.party !== null && !cfg.parties.includes(e.party))
      E(`calendar.events ${e.id} names party "${e.party}", which is not one of the league's parties`);
    if (e.date_end !== undefined && e.date === null)
      E(`calendar.events ${e.id} has a date_end but no date`);
    // The early-state bonus flag: a contest's, and one party's (a joint day such
    // as Super Tuesday is many states, not one early contest).
    if (e.early !== undefined && e.kind !== "contest")
      E(`calendar.events ${e.id} is a ${e.kind}; only a contest can be marked early`);
    else if (e.early === true && (e.party === null || e.party === undefined))
      E(`calendar.events ${e.id} is marked early but has no party (party null) — an early contest belongs to one party`);
    // A contest decided between a lock and that ballot's commit deadline is
    // public while the ballot is bid, at a reserve that ignores it.
    const ended = e.date_end ?? e.date;
    if (e.kind === "contest" && ended !== null && ended !== undefined) {
      for (const b of ballots.filter((x) => decidedBeforeSealing({ date: ended, ballot: x })))
        W(`calendar.events ${e.id} on ${formatCivil(parseCivil(ended), { withTime: false })} falls between ${b.label}'s price lock ` +
          `(${b.price_lock}) and its commit deadline (${b.commit_deadline}): its result is public while that ballot is bid, ` +
          `and it pays that ballot's stakes. Consider moving the lock.`);
    }
  }

  /* --- status gates ---
     Gated on ARTEFACTS in league/, which the validator reads and passes in. */
  const status = cfg.league.status;
  if ((status === "active" || status === "settling" || status === "settled") && context.hasPriceLocks === false)
    E(`league.status is "${status}" but no league/prices/ballot-NN.yml exists. The season becomes active ` +
      `at the First Ballot's price lock.`);
  if (status === "settled" && context.hasResults === false)
    E(`league.status is "settled" but league/results.yml does not exist. The Roll Call records each ` +
      `party's nominee there before the season can settle.`);
  if (status === "setup" && context.hasPriceLocks === true)
    W(`league.status is "setup" but a price lock has already been sealed — advance the status to "active".`);

  return { errors, warnings };
}
