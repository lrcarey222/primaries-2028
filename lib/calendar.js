/* ============================================================================
   CALENDAR — civil dates, and the season's ballots derived from config.
   ----------------------------------------------------------------------------
   Pure. Takes the parsed `calendar` block of config/league.yml and returns the
   ballots with every window derived. No clock is read here: "which ballot is it
   now" takes the current civil time as an ARGUMENT (currentBallot), and the
   caller in scripts/ supplies it.

   WHY CIVIL DATES, NOT TIMESTAMPS
   -------------------------------
   Deadlines are "Sunday 21:00 Eastern". That is a CIVIL time, and civil days are
   not all 24 hours long: daylight saving starts and ends inside this season.
   Adding 48 hours to a Friday lock across a DST change lands an hour off. So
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
   Ballots
   -------------------------------------------------------------------------- */

const BALLOT_TAG_WIDTH = 2; // literal-ok: ballot files are named ballot-NN, two digits

/** 3 -> "03". The NN in league/prices/ballot-NN.yml and friends. */
export function ballotTag(n) {
  return String(n).padStart(BALLOT_TAG_WIDTH, "0");
}

/**
 * Build the season's ballots from config/league.yml `calendar`.
 *
 * Each ballot:
 *   {
 *     ballot: 1,                          1-based position in calendar.ballots
 *     tag: "01",                          zero-padded, for file names
 *     label: "First Ballot",
 *     status: "proposed" | "confirmed",
 *     lock_date: "2026-12-11",            the civil day whose prices count
 *     price_lock: "2026-12-11T23:59",     display form of the lock moment
 *     locks_at: "2026-12-12T00:00",       the instant the lock is in effect
 *                                         (end of lock_date when no time given)
 *     commit_deadline: "2026-12-13T21:00",
 *     reveal_deadline: "2026-12-14T21:00",
 *     last_for: ["D", "R"],               parties whose LAST scheduled ballot
 *                                         this is (from the entry's `parties`)
 *     derived: { commit_deadline: bool, reveal_deadline: bool }
 *   }
 *
 * Strings, not tuples, so the result serialises straight into generated/*.js
 * for the browser. Use parseCivil() on any of them to compare.
 *
 * Throws TypeError on an unparseable date. Ordering problems are NOT thrown —
 * see checkBallots(), which reports every one of them at once.
 */
export function buildBallots(calendarCfg) {
  const cfg = calendarCfg ?? {};
  const defaults = cfg.defaults ?? {};
  const entries = cfg.ballots ?? [];

  return entries.map((entry, i) => {
    const lockInput = entry.price_lock;
    const lock = parseCivil(lockInput);
    const lockHasTime = hasTime(lockInput);
    // A date-only lock is the END of that civil day: in effect from midnight.
    const locksAt = lockHasTime ? lock : startOfDay(addDays(lock, 1));
    const lastMinute = { hh: 23, mm: 59 }; // literal-ok: display the end of the lock day as 23:59
    const priceLock = lockHasTime ? lock : atTime(lock, lastMinute);

    const commitDerived = entry.commit_deadline === undefined || entry.commit_deadline === null;
    const commit = commitDerived
      ? atTime(addDays(lock, defaults.commit_after_lock_days), parseTime(defaults.commit_time))
      : parseCivil(entry.commit_deadline);

    const revealDerived = entry.reveal_deadline === undefined || entry.reveal_deadline === null;
    const reveal = revealDerived
      ? atTime(addDays(commit, defaults.reveal_after_commit_days), parseTime(defaults.reveal_time))
      : parseCivil(entry.reveal_deadline);

    const n = i + 1;
    return {
      ballot: n,
      tag: ballotTag(n),
      label: entry.label,
      status: entry.status,
      lock_date: formatCivil(lock, { withTime: false }),
      price_lock: formatCivil(priceLock),
      locks_at: formatCivil(locksAt),
      commit_deadline: formatCivil(commit),
      reveal_deadline: formatCivil(reveal),
      last_for: [...(entry.parties ?? [])],
      derived: { commit_deadline: commitDerived, reveal_deadline: revealDerived },
    };
  });
}

/**
 * Validate built ballots. Returns { errors, warnings }; never throws.
 *
 * Errors:   windows out of order (locks_at < commit < reveal < next locks_at,
 *           strictly), a party marked last on two ballots, an unknown party.
 * Warnings: a lock on the wrong weekday, a party never marked last (it closes at
 *           the final ballot).
 */
export function checkBallots(ballots, { parties = [], lockWeekday } = {}) {
  const errors = [];
  const warnings = [];

  if (ballots.length === 0) errors.push("calendar.ballots is empty — a season needs at least one ballot");

  for (let i = 0; i < ballots.length; i++) {
    const b = ballots[i];
    const lock = parseCivil(b.locks_at);
    const commit = parseCivil(b.commit_deadline);
    const reveal = parseCivil(b.reveal_deadline);
    const where = `ballot ${b.ballot} (${b.label})`;

    if (compareCivil(commit, lock) <= 0)
      errors.push(`${where}: commit_deadline ${b.commit_deadline} must be after the price lock (${b.locks_at})`);
    if (compareCivil(reveal, commit) <= 0)
      errors.push(`${where}: reveal_deadline ${b.reveal_deadline} must be after commit_deadline ${b.commit_deadline}`);

    const next = ballots[i + 1];
    if (next) {
      const nextLock = parseCivil(next.locks_at);
      if (compareCivil(nextLock, reveal) <= 0)
        errors.push(`${where}: reveal_deadline ${b.reveal_deadline} must be before the next ballot's price lock ` +
          `(ballot ${next.ballot}, ${next.locks_at}) — ballots may not overlap`);
    }

    if (lockWeekday && weekdayOf(parseCivil(b.lock_date)) !== lockWeekday)
      warnings.push(`${where}: price lock ${b.lock_date} is a ${weekdayOf(parseCivil(b.lock_date))}, ` +
        `not a ${lockWeekday}`);

    for (const p of b.last_for) {
      if (!parties.includes(p))
        errors.push(`${where}: parties lists "${p}", which is not one of the league's parties (${parties.join(", ")})`);
    }
  }

  for (const p of parties) {
    const marked = ballots.filter((b) => b.last_for.includes(p));
    if (marked.length > 1)
      errors.push(`party ${p} is marked as closing on ${marked.length} ballots ` +
        `(${marked.map((b) => b.ballot).join(", ")}); a party has one last ballot`);
    if (marked.length === 0 && ballots.length)
      warnings.push(`party ${p} has no ballot marked as its last; it will close at the final ballot ` +
        `(${ballots[ballots.length - 1].ballot})`);
  }

  return { errors, warnings };
}

/**
 * Each party's last scheduled ballot number: the ballot marking it in `parties`,
 * else the final ballot. { D: 10, R: 10 }. (A party may close EARLIER on the
 * presumptive threshold; that is decided at a price lock, not here.)
 */
export function lastBallotByParty(ballots, parties) {
  const out = {};
  for (const p of parties) {
    const marked = ballots.find((b) => b.last_for.includes(p));
    out[p] = marked ? marked.ballot : ballots.length ? ballots[ballots.length - 1].ballot : null;
  }
  return out;
}

/**
 * Where the season stands at civil time `now` (a tuple or a string).
 *
 * Returns { phase, ballot, next } where `ballot` is the most recent ballot whose
 * lock is in effect (or null) and `next` is the next ballot still to lock (or null).
 *
 * phase:
 *   pre_season  no lock has happened yet          ballot null, next = First Ballot
 *   pledging    locks_at   <= now < commit         commitments are accepted
 *   revealing   commit     <= now < reveal         reveals are accepted
 *   holding     reveal     <= now < next locks_at  (or forever after the last ballot)
 *
 * Whether a ballot has actually been RESOLVED is a fact about league/ballots/,
 * not about the clock, so it is not a phase here.
 */
export function currentBallot(ballots, now) {
  const t = typeof now === "string" || now instanceof Date ? parseCivil(now) : now;
  let current = null;
  for (const b of ballots) {
    if (compareCivil(t, parseCivil(b.locks_at)) >= 0) current = b;
  }
  const next = current
    ? ballots.find((b) => b.ballot === current.ballot + 1) ?? null
    : ballots[0] ?? null;

  if (!current) return { phase: "pre_season", ballot: null, next };
  let phase = "holding";
  if (compareCivil(t, parseCivil(current.commit_deadline)) < 0) phase = "pledging";
  else if (compareCivil(t, parseCivil(current.reveal_deadline)) < 0) phase = "revealing";
  return { phase, ballot: current, next };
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
