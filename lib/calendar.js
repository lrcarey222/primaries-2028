/* ============================================================================
   CALENDAR — civil dates, the draft window and the season's weekly locks.
   ----------------------------------------------------------------------------
   Pure. Takes the parsed `calendar` block of config/league.yml and returns the
   weekly locks with every window derived (docs/design.md sections 2 and 13). No
   clock is read here: "which week is it now" takes the current civil time as an
   ARGUMENT (currentWeek), and the caller in scripts/ supplies it.

   WHY CIVIL DATES, NOT TIMESTAMPS
   -------------------------------
   Deadlines are "Friday 21:00 Eastern". That is a CIVIL time, and civil days are
   not all 24 hours long: daylight saving starts and ends inside this season.
   Adding 7 x 24 hours to a Friday lock across a DST change lands an hour off. So
   every date here is a calendar field tuple (year, month, day, hour, minute),
   advanced by CALENDAR DAYS. UTC is used purely as a proleptic calendar for the
   arithmetic — it has no DST, so month-end and leap-year rollover come free and
   no offset is ever applied. The values are wall-clock times in the league's
   timezone, which is declared once in config and never re-derived.
   ============================================================================ */

const WEEKDAYS = Object.freeze([
  "sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday",
]);

const MONTH_INDEX_OFFSET = 1; // Date.UTC takes months 0-11; ISO writes them 1-12
const PAD = 2; // literal-ok: ISO-8601 fixed-width date and time fields
const MS_PER_DAY = 86400000; // literal-ok: milliseconds in a 24-hour day, on the DST-free UTC calendar

/* --------------------------------------------------------------------------
   Civil date-time values
   -------------------------------------------------------------------------- */

/** True when the input carries an explicit time of day (not just a date). */
export function hasTime(input) {
  if (input instanceof Date) return input.getUTCHours() !== 0 || input.getUTCMinutes() !== 0;
  const timeSuffix = /T\d{2}:\d{2}$/;
  return timeSuffix.test(String(input));
}

export function parseCivil(input) {
  // js-yaml turns a bare `2026-12-11` into a Date at UTC midnight; a
  // `2026-12-13T21:00` (no seconds) stays a string. Both are accepted and both
  // mean a wall-clock reading in the league's declared timezone.
  if (input instanceof Date) {
    return {
      y: input.getUTCFullYear(),
      m: input.getUTCMonth() + MONTH_INDEX_OFFSET,
      d: input.getUTCDate(),
      hh: input.getUTCHours(),
      mm: input.getUTCMinutes(),
    };
  }
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}))?$/.exec(String(input));
  if (!match) throw new TypeError(`not a civil date: ${input}`);
  const [, y, m, d, hh, mm] = match;
  return { y: +y, m: +m, d: +d, hh: hh === undefined ? 0 : +hh, mm: mm === undefined ? 0 : +mm };
}

/** "HH:MM" -> { hh, mm }. */
export function parseTime(text) {
  const match = /^(\d{2}):(\d{2})$/.exec(String(text));
  if (!match) throw new TypeError(`not a time of day: ${text}`);
  const [, hh, mm] = match;
  return { hh: +hh, mm: +mm };
}

function toUTC(c) {
  return Date.UTC(c.y, c.m - MONTH_INDEX_OFFSET, c.d, c.hh, c.mm);
}

export function addDays(c, days) {
  const t = new Date(Date.UTC(c.y, c.m - MONTH_INDEX_OFFSET, c.d + days, c.hh, c.mm));
  return {
    y: t.getUTCFullYear(),
    m: t.getUTCMonth() + MONTH_INDEX_OFFSET,
    d: t.getUTCDate(),
    hh: t.getUTCHours(),
    mm: t.getUTCMinutes(),
  };
}

/** Same calendar day, at a given wall-clock time. */
export function atTime(c, { hh, mm }) {
  return { y: c.y, m: c.m, d: c.d, hh, mm };
}

/** Midnight at the start of the given civil day. */
export function startOfDay(c) {
  return atTime(c, { hh: 0, mm: 0 });
}

export function weekdayOf(c) {
  return WEEKDAYS[new Date(toUTC(c)).getUTCDay()];
}

export function formatCivil(c, { withTime = true } = {}) {
  const p = (n) => String(n).padStart(PAD, "0");
  const date = `${c.y}-${p(c.m)}-${p(c.d)}`;
  return withTime ? `${date}T${p(c.hh)}:${p(c.mm)}` : date;
}

/* Ordering only. Safe across DST because both operands are civil tuples compared
   on the same proleptic calendar — this is a sort key, not a duration. */
export function compareCivil(a, b) {
  return toUTC(a) - toUTC(b);
}

/** Half-open: start <= t < end. */
export function isBetween(t, start, end) {
  return compareCivil(t, start) >= 0 && compareCivil(t, end) < 0;
}

/** Whole calendar days from a to b (dates only; times ignored). Negative if b is earlier. */
export function daysBetween(a, b) {
  return Math.round((toUTC(startOfDay(b)) - toUTC(startOfDay(a))) / MS_PER_DAY);
}

/* --------------------------------------------------------------------------
   Civil time <-> instants (epoch milliseconds)
   --------------------------------------------------------------------------
   Everything above stays on the civil calendar. A few consumers need a real
   INSTANT: the Firebase security rules compare against the server's `now` in
   epoch milliseconds (lib/firebase_rules.js), and the pull script turns a server
   timestamp back into league time. The conversion uses the platform's time zone
   database through Intl (deterministic for a given zone and instant; no clock is
   read), so daylight saving is applied by the same tables every browser uses.
   -------------------------------------------------------------------------- */

const MS_PER_SECOND = 1000; // literal-ok: milliseconds in a second

function zoneParts(epochMs, timeZone) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit",
    }).formatToParts(new Date(epochMs)).map((p) => [p.type, p.value]),
  );
  return { y: +parts.year, m: +parts.month, d: +parts.day, hh: +parts.hour, mm: +parts.minute, ss: +parts.second };
}

/** The wall-clock reading in `timeZone` at the instant `epochMs`, as a civil tuple (minutes, seconds dropped). */
export function epochToCivil(epochMs, timeZone) {
  const { y, m, d, hh, mm } = zoneParts(epochMs, timeZone);
  return { y, m, d, hh, mm };
}

/** How far `timeZone`'s wall clock is ahead of UTC at `epochMs`, in ms (America/New_York in winter: -5 h). */
export function zoneOffsetMs(epochMs, timeZone) {
  const p = zoneParts(epochMs, timeZone);
  const wall = Date.UTC(p.y, p.m - MONTH_INDEX_OFFSET, p.d, p.hh, p.mm, p.ss);
  return wall - Math.floor(epochMs / MS_PER_SECOND) * MS_PER_SECOND;
}

/**
 * The instant (epoch ms) at which the wall clock in `timeZone` reads `civil`.
 *
 * DST-correct: the offset is looked up on both sides of the date, and the
 * candidate instants are kept only if they read back as `civil`. A wall-clock
 * time skipped by the spring-forward gap does not exist and throws RangeError;
 * a time repeated by the autumn fall-back resolves to its FIRST occurrence.
 * League deadlines (21:00) and locks (midnight) are never in either window.
 *
 * @param {string|object} civil  "YYYY-MM-DDTHH:MM" (or a date) or a civil tuple
 */
export function civilToEpochMs(civil, timeZone) {
  const c = typeof civil === "string" || civil instanceof Date ? parseCivil(civil) : civil;
  const wall = toUTC(c);
  const offsets = new Set([zoneOffsetMs(wall - MS_PER_DAY, timeZone), zoneOffsetMs(wall + MS_PER_DAY, timeZone)]);
  const hits = [...offsets].map((o) => wall - o).filter((t) => compareCivil(epochToCivil(t, timeZone), c) === 0);
  if (!hits.length) throw new RangeError(`${formatCivil(c)} does not exist in ${timeZone} (skipped by a daylight-saving change)`);
  return Math.min(...hits);
}

/* --------------------------------------------------------------------------
   The season: the draft window and the weekly locks (docs/design.md 2, 13)
   --------------------------------------------------------------------------
   Lock k is Friday 23:59:59 ET. On the civil-minute calendar used here the
   lock is displayed as `price_lock` (the lock day at 23:59) and is IN EFFECT
   from `locks_at`, midnight at the start of the next day. Week k (k >= 1) is
   (lock k-1, lock k]: on civil dates, d is in week k when
   lock_date(k-1) < d <= lock_date(k). Lock 0 fixes the opening prices and
   scores nothing; it has no claim window.
   -------------------------------------------------------------------------- */

const TAG_WIDTH = 2; // literal-ok: lock files are named week-NN, two digits
/** The largest lock index the two-digit file tag can carry. */
export const MAX_WEEK = 99; // literal-ok: two decimal digits in week-NN
const LAST_MINUTE = { hh: 23, mm: 59 }; // literal-ok: a lock day is displayed as ending at 23:59

/** 3 -> "week-03". The tag in league/prices/week-NN.yml and friends. */
export function weekTag(k) {
  if (!Number.isInteger(k) || k < 0) throw new TypeError(`a lock index is a whole number >= 0, got ${k}`);
  return `week-${String(k).padStart(TAG_WIDTH, "0")}`;
}

/** "week-03" -> 3; anything else -> null. */
export function parseWeekTag(tag) {
  const m = /^week-(\d{2})$/.exec(String(tag));
  return m ? Number(m[1]) : null;
}

/** A date-only lock is the END of that civil day: { price_lock, locks_at } as tuples. */
function lockMoments(input) {
  const lock = parseCivil(input);
  if (hasTime(input)) return { day: startOfDay(lock), price_lock: lock, locks_at: lock };
  return { day: lock, price_lock: atTime(lock, LAST_MINUTE), locks_at: startOfDay(addDays(lock, 1)) };
}

const asText = (c) => formatCivil(c);
const asDate = (c) => formatCivil(c, { withTime: false });

/**
 * The draft window from config/league.yml `calendar.draft`.
 * {
 *   pool_lock_date: "2027-01-01",        the draft-pool lock day (league/prices/draft.yml)
 *   pool_lock: "2027-01-01T23:59",       its display moment
 *   pool_locks_at: "2027-01-02T00:00",   in effect from
 *   signup_deadline: "2027-01-01T21:00", team-id claims close (Firebase)
 *   held_by: "2027-01-07T21:00",         the draft must be recorded by
 *   status
 * }
 */
export function draftWindow(calendarCfg) {
  const d = calendarCfg?.draft;
  if (!d) return null;
  const pool = lockMoments(d.pool_lock);
  return {
    pool_lock_date: asDate(pool.day),
    pool_lock: asText(pool.price_lock),
    pool_locks_at: asText(pool.locks_at),
    signup_deadline: asText(parseCivil(d.signup_deadline)),
    held_by: asText(parseCivil(d.held_by)),
    status: d.status,
  };
}

/**
 * The season's weekly locks from config/league.yml `calendar`.
 *
 * Lock k falls `k x weeks.every_days` days after `weeks.first_lock`, for every
 * date up to `weeks.last_lock`; `weeks.moves` then moves a lock to another day
 * (a holiday) while it keeps its index. Each lock:
 *   {
 *     k: 3, tag: "week-03",
 *     lock_date: "2027-01-29",          the civil day whose prices count
 *     price_lock: "2027-01-29T23:59",   display form of the lock moment
 *     locks_at: "2027-01-30T00:00",     the instant the lock is in effect
 *     claim_deadline: "2027-01-29T21:00", claims and trade acceptances close
 *                                         (null for lock 0: no transactions)
 *     opens_at: "2027-01-23T00:00",     the claim window opens: lock k-1's
 *                                         moment (null for lock 0)
 *     trades_open: true,                lock k processes trades (k >= 1 and
 *                                         on or before calendar.trade_deadline)
 *     status: "proposed" | "confirmed",
 *     moved: false,                     a weeks.moves entry applies
 *   }
 *
 * Strings, not tuples, so the result serialises into generated/*.js for the
 * browser. Throws TypeError on an unparseable date and RangeError on a move
 * naming a lock that does not exist. Ordering problems are not thrown: see
 * checkWeeks(), which reports every one of them at once.
 */
export function buildWeeks(calendarCfg) {
  const w = calendarCfg?.weeks;
  if (!w) return [];
  const first = parseCivil(w.first_lock);
  const last = parseCivil(w.last_lock);
  const every = w.every_days;
  if (!Number.isInteger(every) || every < 1) throw new TypeError(`calendar.weeks.every_days must be a whole number >= 1, got ${every}`);
  const claimTime = parseTime(w.claim_time);

  const days = [];
  for (let day = first; compareCivil(day, last) <= 0; day = addDays(day, every)) days.push({ input: asDate(day), moved: false });

  const moves = new Map();
  for (const mv of w.moves ?? []) {
    if (!Number.isInteger(mv.lock) || mv.lock < 0 || mv.lock >= days.length)
      throw new RangeError(`calendar.weeks.moves names lock ${mv.lock}, which is not one of the ${days.length} scheduled locks (0-${days.length - 1})`);
    if (moves.has(mv.lock)) throw new RangeError(`calendar.weeks.moves moves lock ${mv.lock} twice`);
    moves.set(mv.lock, mv);
  }

  const tradeDeadline = calendarCfg.trade_deadline === undefined || calendarCfg.trade_deadline === null
    ? null : parseCivil(calendarCfg.trade_deadline);

  const weeks = [];
  for (let k = 0; k < days.length; k++) {
    const mv = moves.get(k);
    const input = mv ? mv.price_lock : days[k].input;
    const m = lockMoments(input);
    const prev = weeks[k - 1];
    let claim = null;
    if (k > 0) claim = mv && mv.claim_deadline ? parseCivil(mv.claim_deadline) : atTime(m.day, claimTime);
    weeks.push({
      k,
      tag: weekTag(k),
      lock_date: asDate(m.day),
      price_lock: asText(m.price_lock),
      locks_at: asText(m.locks_at),
      claim_deadline: claim ? asText(claim) : null,
      opens_at: prev ? prev.locks_at : null,
      trades_open: k > 0 && tradeDeadline !== null && compareCivil(m.day, startOfDay(tradeDeadline)) <= 0,
      status: w.status,
      moved: Boolean(mv),
    });
  }
  return weeks;
}

/** The lock entry for index k, or null. */
export function weekAt(weeks, k) {
  return weeks.find((w) => w.k === k) ?? null;
}

/** The last lock that processes trades (calendar.trade_deadline), or null if none does. */
export function tradeDeadlineLock(weeks) {
  const open = weeks.filter((w) => w.trades_open);
  return open.length ? open[open.length - 1] : null;
}

/**
 * Validate built weeks against the rest of the calendar. Returns
 * { errors, warnings }; never throws.
 *
 * Errors:   no locks; locks not strictly increasing; a claim deadline not
 *           strictly inside its claim window (after opens_at, at or before the
 *           lock moment: the invariant that keeps a claim from buying a contest
 *           already decided, docs/design.md 8); more locks than the two-digit
 *           tag holds; a trade deadline that is not a lock day (or is lock 0);
 *           a draft window out of order (signup deadline, pool lock, draft
 *           recorded, all before lock 0).
 * Warnings: a lock on the wrong weekday; a convention ending on or after the
 *           last lock, or with no date yet (the season must reach past both).
 *
 * @param {object[]} weeks   buildWeeks()
 * @param {object} opts { lockWeekday, tradeDeadline (civil date), draft (draftWindow()), events (buildEvents()) }
 */
export function checkWeeks(weeks, { lockWeekday, tradeDeadline, draft, events = [] } = {}) {
  const errors = [];
  const warnings = [];
  if (!weeks.length) {
    errors.push("calendar.weeks yields no locks — first_lock must be on or before last_lock");
    return { errors, warnings };
  }
  const lastK = weeks[weeks.length - 1].k;
  if (lastK > MAX_WEEK)
    errors.push(`the calendar has ${weeks.length} locks (0-${lastK}); file tags hold at most lock ${MAX_WEEK} — shorten the season or move last_lock`);

  for (let i = 0; i < weeks.length; i++) {
    const w = weeks[i];
    const where = `lock ${w.k} (${w.lock_date})`;
    const prev = weeks[i - 1];
    if (prev && compareCivil(parseCivil(w.locks_at), parseCivil(prev.locks_at)) <= 0)
      errors.push(`${where} is not after lock ${prev.k} (${prev.lock_date}) — locks must be strictly increasing`);
    if (w.claim_deadline) {
      const claim = parseCivil(w.claim_deadline);
      if (compareCivil(claim, parseCivil(w.locks_at)) > 0)
        errors.push(`${where}: claim deadline ${w.claim_deadline} is after the lock (${w.price_lock}) — a claim could then buy a contest already decided`);
      if (w.opens_at && compareCivil(claim, parseCivil(w.opens_at)) <= 0)
        errors.push(`${where}: claim deadline ${w.claim_deadline} is not after the window opens (${w.opens_at}, lock ${w.k - 1})`);
    }
    if (lockWeekday && weekdayOf(parseCivil(w.lock_date)) !== lockWeekday)
      warnings.push(`${where} is a ${weekdayOf(parseCivil(w.lock_date))}, not a ${lockWeekday}${w.moved ? " (moved)" : ""}`);
  }

  if (tradeDeadline !== undefined && tradeDeadline !== null) {
    const day = asDate(parseCivil(tradeDeadline));
    const hit = weeks.find((w) => w.lock_date === day);
    if (!hit) errors.push(`calendar.trade_deadline ${day} is not a lock day — it names the last lock that processes trades`);
    else if (hit.k === 0) errors.push(`calendar.trade_deadline ${day} is lock 0, which runs no transactions`);
  }

  if (draft) {
    const lock0 = parseCivil(weeks[0].locks_at);
    const pool = parseCivil(draft.pool_locks_at);
    const signup = parseCivil(draft.signup_deadline);
    const held = parseCivil(draft.held_by);
    if (compareCivil(signup, pool) > 0)
      errors.push(`calendar.draft.signup_deadline ${draft.signup_deadline} is after the draft-pool lock (${draft.pool_lock}) — the team register closes before the draft order can be known`);
    if (compareCivil(pool, lock0) >= 0)
      errors.push(`calendar.draft.pool_lock ${draft.pool_lock_date} is not before lock 0 (${weeks[0].lock_date})`);
    if (compareCivil(held, pool) < 0)
      errors.push(`calendar.draft.held_by ${draft.held_by} is before the draft-pool lock (${draft.pool_lock}) — nobody can draft from a pool not yet sealed`);
    if (compareCivil(held, lock0) >= 0)
      errors.push(`calendar.draft.held_by ${draft.held_by} is not before lock 0 (${weeks[0].price_lock}) — the draft completes before the first weekly lock`);
  }

  const last = weeks[weeks.length - 1];
  for (const e of events.filter((x) => x.kind === "convention")) {
    const end = e.date_end ?? e.date;
    if (end === null || end === undefined) {
      warnings.push(`calendar.events ${e.id} has no date yet — check the weekly calendar (last lock ${last.lock_date}) reaches past it once it is set`);
      continue;
    }
    if (compareCivil(parseCivil(end), parseCivil(last.lock_date)) >= 0)
      warnings.push(`calendar.events ${e.id} ends ${asDate(parseCivil(end))}, on or after the last lock (${last.lock_date}) — ` +
        `extend calendar.weeks.last_lock so the party can settle`);
  }
  return { errors, warnings };
}

/**
 * The week containing civil date `date`: the k with lock_date(k-1) < date <=
 * lock_date(k) (the time of day never matters). 0 for a date on or before lock
 * 0's day (before the season scores), null after the last lock.
 */
export function weekOfDate(date, weeks) {
  if (!weeks.length) return null;
  const d = startOfDay(parseCivil(date));
  for (const w of weeks) {
    if (compareCivil(d, parseCivil(w.lock_date)) <= 0) return w.k;
  }
  return null;
}

/**
 * Where the season stands at civil time `now` (a tuple or a string).
 *
 * Returns { phase, k, lock, last }:
 *   lock  the next lock still to happen (null once the calendar is over)
 *   k     its index (null when over)
 *   last  the most recent lock in effect, or null
 *
 * phase:
 *   pre_season  before the draft-pool lock (or lock 0, without a draft window)
 *   drafting    draft-pool lock <= now < lock 0
 *   claiming    lock k-1 <= now < lock k's claim deadline: claims and trades for lock k
 *   locked      claim deadline <= now < lock k: claims frozen, waiting for the lock
 *   over        after the last scheduled lock
 *
 * Whether a lock has actually been SEALED, or a party settled, is a fact about
 * league/, not about the clock, so it is not a phase here.
 *
 * @param {object[]} weeks  buildWeeks()
 * @param {string|object} now
 * @param {object} [opts]  { draft: draftWindow() }
 */
export function currentWeek(weeks, now, { draft = null } = {}) {
  const t = typeof now === "string" || now instanceof Date ? parseCivil(now) : now;
  let last = null;
  for (const w of weeks) if (compareCivil(t, parseCivil(w.locks_at)) >= 0) last = w;
  const lock = last ? weeks.find((w) => w.k === last.k + 1) ?? null : weeks[0] ?? null;
  if (!lock) return { phase: "over", k: null, lock: null, last };
  if (!last) {
    const drafting = draft && compareCivil(t, parseCivil(draft.pool_locks_at)) >= 0;
    return { phase: drafting ? "drafting" : "pre_season", k: lock.k, lock, last };
  }
  const phase = compareCivil(t, parseCivil(lock.claim_deadline)) < 0 ? "claiming" : "locked";
  return { phase, k: lock.k, lock, last };
}

/**
 * Contest calendar from config/league.yml `calendar.events`, dated events first
 * in date order, undated (tbd) events after in config order. Dates as strings;
 * `early` is a boolean (true only on an event marked early: true).
 */
export function buildEvents(calendarCfg) {
  const events = (calendarCfg?.events ?? []).map((e, i) => ({
    id: e.id,
    label: e.label,
    kind: e.kind,
    party: e.party ?? null,
    date: e.date === null || e.date === undefined ? null : formatCivil(parseCivil(e.date), { withTime: false }),
    date_end: e.date_end ? formatCivil(parseCivil(e.date_end), { withTime: false }) : null,
    status: e.status,
    // An early contest pays the early-state bonus (lib/dividends.js contestLink).
    early: e.early === true,
    note: e.note ?? null,
    order: i,
  }));
  events.sort((a, b) => {
    if (a.date && b.date) return a.date < b.date ? -1 : a.date > b.date ? 1 : a.order - b.order;
    if (a.date) return -1;
    if (b.date) return 1;
    return a.order - b.order;
  });
  return events.map(({ order, ...rest }) => rest);
}
