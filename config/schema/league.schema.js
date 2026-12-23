/* ============================================================================
   SCHEMA — config/league.yml
   ----------------------------------------------------------------------------
   Shape first (unknown keys are errors), then the cross-field rules that compare
   distant parts of the file. Pure: anything about league/ artefacts arrives in a
   `context` argument read by scripts/00_validate_config.mjs.
   ============================================================================ */
import { S } from "../../lib/schema.js";
import { buildWeeks, checkWeeks, draftWindow, buildEvents } from "../../lib/calendar.js";

/* Season lifecycle. Documented in config/league.yml:
     setup -> drafting -> active -> settled
   Where a week stands (claiming / locked) is derived from the calendar by
   lib/calendar.js currentWeek(), never stored. */
export const LEAGUE_STATUSES = Object.freeze(["setup", "drafting", "active", "settled"]);
export const PARTIES = Object.freeze(["D", "R"]);
export const CALENDAR_STATUSES = Object.freeze(["proposed", "confirmed"]);
export const EVENT_STATUSES = Object.freeze(["proposed", "confirmed", "tbd"]);
export const DELEGATE_STATUSES = Object.freeze(["proposed", "confirmed"]);
export const EVENT_KINDS = Object.freeze(["contest", "convention", "filing", "other"]);
export const WEEKDAYS = Object.freeze([
  "sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday",
]);

const party = S.enum([...PARTIES]);
const time = S.string({ pattern: /^([01]\d|2[0-3]):[0-5]\d$/ });
const count = (min = 0) => S.number({ integer: true, min });

const move = S.object(
  {
    // The lock index k that moves; it keeps its index.
    lock: count(0),
    // Its new day (end of that day ET) or a civil datetime.
    price_lock: S.date(),
    // Optional: an explicit claim deadline; else calendar.weeks.claim_time on the new day.
    claim_deadline: S.date({ withTime: true }),
    note: S.string({ minLength: 1 }),
  },
  { optional: ["claim_deadline", "note"] },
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

  // A shape, not a list: teams are registered in league/roster.yml.
  teams: S.object({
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

  // Up to max candidates, at least min_per_party of each party (design section 6).
  roster: S.object({
    max: count(1),
    min_per_party: count(1),
  }),

  calendar: S.object({
    timezone: S.string({ minLength: 1 }),
    lock_weekday: S.enum([...WEEKDAYS]),
    draft: S.object({
      pool_lock: S.date(),
      signup_deadline: S.date({ withTime: true }),
      held_by: S.date({ withTime: true }),
      status: S.enum([...CALENDAR_STATUSES]),
    }),
    weeks: S.object({
      first_lock: S.date(),
      every_days: count(1),
      claim_time: time,
      last_lock: S.date(),
      moves: S.array(move),
      status: S.enum([...CALENDAR_STATUSES]),
    }),
    trade_deadline: S.date(),
    events: S.array(event),
  }),
});

/**
 * @param {object} cfg      parsed league.yml
 * @param {object} context  { hasPriceLocks (a weekly lock is sealed), hasDraftPool
 *                          (league/prices/draft.yml is sealed), hasResults } —
 *                          which league artefacts exist. Passed in rather than read,
 *                          so this stays pure. A key left undefined skips its gate.
 */
export function crossChecks(cfg, context = {}) {
  const errors = [];
  const warnings = [];
  const E = (m) => errors.push(m);
  const W = (m) => warnings.push(m);

  /* --- team range --- */
  const t = cfg.teams;
  if (t.min > t.max) E(`teams.min (${t.min}) exceeds teams.max (${t.max})`);
  if (t.expected < t.min || t.expected > t.max)
    E(`teams.expected (${t.expected}) falls outside the ${t.min}–${t.max} range`);

  /* --- pledged delegates: every party needs a total, or its dividends cannot be sized --- */
  for (const p of cfg.parties) {
    if (!cfg.delegates?.[p]) E(`delegates has no entry for party ${p} — its delegate dividends could never be sized`);
  }
  for (const p of Object.keys(cfg.delegates ?? {})) {
    if (!cfg.parties.includes(p)) E(`delegates.${p} names a party that is not one of the league's parties`);
  }

  /* --- rosters: room for one of each party --- */
  const r = cfg.roster;
  if (r.max < r.min_per_party * cfg.parties.length)
    E(`roster.max (${r.max}) cannot hold roster.min_per_party (${r.min_per_party}) of each of the ${cfg.parties.length} parties`);

  /* --- calendar --- */
  let weeks = [];
  let draft = null;
  let derived = false;
  try {
    weeks = buildWeeks(cfg.calendar);
    draft = draftWindow(cfg.calendar);
    derived = true;
  } catch (e) {
    E(`calendar could not be derived: ${e.message}`);
  }
  if (derived) {
    let events = [];
    try { events = buildEvents(cfg.calendar); } catch (e) { E(`calendar.events could not be derived: ${e.message}`); }
    const check = checkWeeks(weeks, { lockWeekday: cfg.calendar.lock_weekday, tradeDeadline: cfg.calendar.trade_deadline, draft, events });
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
  }

  /* --- status gates ---
     Gated on ARTEFACTS in league/, which the validator reads and passes in. */
  const status = cfg.league.status;
  if (status === "drafting" && context.hasDraftPool === false)
    E(`league.status is "drafting" but league/prices/draft.yml does not exist. The draft starts once the ` +
      `draft-pool lock is sealed.`);
  if ((status === "active" || status === "settled") && context.hasPriceLocks === false)
    E(`league.status is "${status}" but no league/prices/week-NN.yml exists. The season becomes active ` +
      `at lock 0.`);
  if (status === "settled" && context.hasResults === false)
    E(`league.status is "settled" but league/results.yml does not exist. Each party's nominee is recorded ` +
      `there before the season can settle.`);
  if (status === "setup" && context.hasDraftPool === true)
    W(`league.status is "setup" but the draft-pool lock has been sealed — advance the status to "drafting".`);
  if ((status === "setup" || status === "drafting") && context.hasPriceLocks === true)
    W(`league.status is "${status}" but a weekly lock has been sealed — advance the status to "active".`);

  return { errors, warnings, derived: { weeks, draft, roster_max: r.max, min_per_party: r.min_per_party } };
}
