/* lib/calendar.js: civil-time primitives, the draft window and the weekly
   locks (docs/design.md sections 2 and 13). */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  parseCivil, parseTime, addDays, weekdayOf, formatCivil, compareCivil, isBetween, daysBetween, hasTime,
  weekTag, parseWeekTag, MAX_WEEK, buildWeeks, checkWeeks, currentWeek, weekOfDate, weekAt, tradeDeadlineLock,
  draftWindow, buildEvents,
} from "../../lib/calendar.js";
import { loadConfigs } from "../../scripts/lib/io.js";

/* ===================================================== civil primitives */

test("parses civil dates from strings and from js-yaml Date objects", () => {
  assert.deepEqual(parseCivil("2026-12-13T21:00"), { y: 2026, m: 12, d: 13, hh: 21, mm: 0 });
  assert.deepEqual(parseCivil("2026-12-11"), { y: 2026, m: 12, d: 11, hh: 0, mm: 0 });
  // js-yaml turns a bare ISO date into a Date at UTC midnight
  assert.deepEqual(parseCivil(new Date(Date.UTC(2026, 11, 11))), { y: 2026, m: 12, d: 11, hh: 0, mm: 0 });
  assert.throws(() => parseCivil("2026-12-11T21:00:00Z"), /not a civil date/);
  assert.deepEqual(parseTime("21:00"), { hh: 21, mm: 0 });
  assert.throws(() => parseTime("9pm"), /not a time of day/);
});

test("hasTime distinguishes a date from a datetime", () => {
  assert.equal(hasTime("2026-12-11"), false);
  assert.equal(hasTime("2026-12-11T18:00"), true);
  assert.equal(hasTime(new Date(Date.UTC(2026, 11, 11))), false);
});

test("THE DST TEST — two calendar days across a DST change keep the wall-clock time", () => {
  // US daylight saving starts Sunday 2027-03-14. A Friday 21:00 plus 48 hours of
  // elapsed time would land at 22:00; plus two CALENDAR days stays at 21:00.
  const friday = parseCivil("2027-03-12T21:00");
  const sunday = addDays(friday, 2);
  assert.equal(formatCivil(sunday), "2027-03-14T21:00");
  assert.equal(weekdayOf(sunday), "sunday");
});

test("addDays rolls over months, years and leap days", () => {
  assert.equal(formatCivil(addDays(parseCivil("2026-12-31T21:00"), 1), { withTime: false }), "2027-01-01");
  assert.equal(formatCivil(addDays(parseCivil("2028-02-28"), 1), { withTime: false }), "2028-02-29", "2028 is a leap year");
  assert.equal(formatCivil(addDays(parseCivil("2027-02-28"), 1), { withTime: false }), "2027-03-01");
});

test("weekday lookup agrees with the known calendar", () => {
  assert.equal(weekdayOf(parseCivil("2026-11-29")), "sunday");
  assert.equal(weekdayOf(parseCivil("2026-12-11")), "friday");
  assert.equal(weekdayOf(parseCivil("2028-03-07")), "tuesday", "Super Tuesday is a Tuesday");
});

test("ordering, containment and day counts", () => {
  const a = parseCivil("2026-12-12T00:00");
  const b = parseCivil("2026-12-13T21:00");
  assert.ok(compareCivil(a, b) < 0);
  assert.equal(isBetween(parseCivil("2026-12-12T12:00"), a, b), true);
  assert.equal(isBetween(b, a, b), false, "windows are half-open");
  assert.equal(daysBetween(parseCivil("2026-12-11T23:59"), parseCivil("2026-12-25T00:01")), 14);
  assert.equal(daysBetween(parseCivil("2026-12-25"), parseCivil("2026-12-11")), -14);
});

/* ===================================================== weekly locks */

const CAL = {
  timezone: "America/New_York",
  lock_weekday: "friday",
  draft: { pool_lock: "2027-01-01", signup_deadline: "2027-01-01T21:00", held_by: "2027-01-07T21:00", status: "proposed" },
  weeks: { first_lock: new Date(Date.UTC(2027, 0, 8)), every_days: 7, claim_time: "21:00", last_lock: "2027-03-05", moves: [], status: "proposed" },
  trade_deadline: "2027-02-19",
  events: [],
};

test("weekTag names the two-digit file tag, and parseWeekTag reads it back", () => {
  assert.equal(weekTag(0), "week-00");
  assert.equal(weekTag(7), "week-07");
  assert.equal(weekTag(83), "week-83");
  assert.equal(parseWeekTag("week-07"), 7);
  assert.equal(parseWeekTag("ballot-07"), null);
  assert.throws(() => weekTag(-1), /whole number/);
  assert.equal(MAX_WEEK, 99);
});

test("lock 0 fixes the opening prices: no claim window, no trades", () => {
  const [w0] = buildWeeks(CAL);
  assert.deepEqual(w0, {
    k: 0, tag: "week-00", lock_date: "2027-01-08", price_lock: "2027-01-08T23:59", locks_at: "2027-01-09T00:00",
    claim_deadline: null, opens_at: null, trades_open: false, status: "proposed", moved: false,
  });
});

test("every later lock is a week on: the claim window runs from the previous lock to Friday 21:00", () => {
  const weeks = buildWeeks(CAL);
  assert.equal(weeks.length, 9, "2027-01-08 to 2027-03-05 inclusive, weekly");
  const w1 = weeks[1];
  assert.equal(w1.lock_date, "2027-01-15");
  assert.equal(w1.opens_at, "2027-01-09T00:00", "opens at lock 0's moment");
  assert.equal(w1.claim_deadline, "2027-01-15T21:00");
  assert.equal(w1.locks_at, "2027-01-16T00:00");
  for (const w of weeks) assert.equal(weekdayOf(parseCivil(w.lock_date)), "friday", w.tag);
  for (let i = 1; i < weeks.length; i++) assert.equal(weeks[i].opens_at, weeks[i - 1].locks_at);
});

test("THE DST TEST — the claim deadline stays 21:00 across the spring change", () => {
  // US daylight saving starts Sunday 2027-03-14; the lock after it is Friday 03-19.
  const weeks = buildWeeks({ ...CAL, weeks: { ...CAL.weeks, last_lock: "2027-03-26" } });
  const w = weeks.find((x) => x.lock_date === "2027-03-19");
  assert.equal(w.claim_deadline, "2027-03-19T21:00");
  assert.equal(w.price_lock, "2027-03-19T23:59");
});

test("trades are open from lock 1 through the trade-deadline lock, and closed after", () => {
  const weeks = buildWeeks(CAL);
  assert.deepEqual(weeks.filter((w) => w.trades_open).map((w) => w.k), [1, 2, 3, 4, 5, 6]);
  assert.equal(tradeDeadlineLock(weeks).lock_date, "2027-02-19");
  assert.equal(weekAt(weeks, 7).trades_open, false);
  assert.equal(tradeDeadlineLock(buildWeeks({ ...CAL, trade_deadline: null })), null);
});

test("a moved lock keeps its index; its claim deadline moves with it unless set", () => {
  const moved = buildWeeks({ ...CAL, weeks: { ...CAL.weeks, moves: [
    { lock: 3, price_lock: "2027-01-28" },
    { lock: 5, price_lock: "2027-02-12", claim_deadline: "2027-02-12T18:00" },
  ] } });
  assert.equal(moved[3].lock_date, "2027-01-28");
  assert.equal(moved[3].claim_deadline, "2027-01-28T21:00");
  assert.equal(moved[3].moved, true);
  assert.equal(moved[4].opens_at, "2027-01-29T00:00", "the next window opens at the moved lock");
  assert.equal(moved[5].claim_deadline, "2027-02-12T18:00");
  assert.throws(() => buildWeeks({ ...CAL, weeks: { ...CAL.weeks, moves: [{ lock: 40, price_lock: "2027-12-30" }] } }), /not one of the 9 scheduled locks/);
  const { warnings } = checkWeeks(moved, { lockWeekday: "friday" });
  assert.ok(warnings.some((w) => /lock 3 .* is a thursday, not a friday \(moved\)/.test(w)), warnings.join("\n"));
});

test("checkWeeks: the configured shape checks clean", () => {
  const weeks = buildWeeks(CAL);
  const { errors, warnings } = checkWeeks(weeks, { lockWeekday: "friday", tradeDeadline: CAL.trade_deadline, draft: draftWindow(CAL) });
  assert.deepEqual(errors, []);
  assert.deepEqual(warnings, []);
});

test("checkWeeks: a claim deadline after its lock is an error (a claim could buy a decided contest)", () => {
  const weeks = buildWeeks({ ...CAL, weeks: { ...CAL.weeks, moves: [{ lock: 2, price_lock: "2027-01-22", claim_deadline: "2027-01-23T09:00" }] } });
  const { errors } = checkWeeks(weeks, {});
  assert.ok(errors.some((e) => /lock 2 .* claim deadline 2027-01-23T09:00 is after the lock/.test(e)), errors.join("\n"));
});

test("checkWeeks: locks out of order, or a claim deadline before the window opens, are errors", () => {
  const weeks = buildWeeks({ ...CAL, weeks: { ...CAL.weeks, moves: [{ lock: 2, price_lock: "2027-01-14" }] } });
  const { errors } = checkWeeks(weeks, {});
  assert.ok(errors.some((e) => /lock 2 .* is not after lock 1/.test(e)), errors.join("\n"));
  assert.ok(errors.some((e) => /lock 2 .* claim deadline 2027-01-14T21:00 is not after the window opens/.test(e)), errors.join("\n"));
});

test("checkWeeks: more than 99 locks, a trade deadline off the calendar, or on lock 0, are errors", () => {
  const long = buildWeeks({ ...CAL, weeks: { ...CAL.weeks, every_days: 1, last_lock: "2027-05-01" } });
  assert.ok(checkWeeks(long, {}).errors.some((e) => /file tags hold at most lock 99/.test(e)));
  const weeks = buildWeeks(CAL);
  assert.ok(checkWeeks(weeks, { tradeDeadline: "2027-02-20" }).errors.some((e) => /trade_deadline 2027-02-20 is not a lock day/.test(e)));
  assert.ok(checkWeeks(weeks, { tradeDeadline: "2027-01-08" }).errors.some((e) => /is lock 0, which runs no transactions/.test(e)));
  assert.ok(checkWeeks([], {}).errors.some((e) => /yields no locks/.test(e)));
});

test("checkWeeks: the draft window must run signup, pool lock, draft, all before lock 0", () => {
  const weeks = buildWeeks(CAL);
  const bad = (draft) => checkWeeks(weeks, { draft: draftWindow({ draft: { ...CAL.draft, ...draft } }) }).errors;
  assert.ok(bad({ signup_deadline: "2027-01-02T09:00" }).some((e) => /signup_deadline .* is after the draft-pool lock/.test(e)));
  assert.ok(bad({ pool_lock: "2027-01-08" }).some((e) => /pool_lock 2027-01-08 is not before lock 0/.test(e)));
  assert.ok(bad({ held_by: "2027-01-01T12:00" }).some((e) => /held_by .* is before the draft-pool lock/.test(e)));
  assert.ok(bad({ held_by: "2027-01-09T09:00" }).some((e) => /held_by .* is not before lock 0/.test(e)));
});

test("checkWeeks: a convention on or after the last lock, or undated, warns", () => {
  const weeks = buildWeeks(CAL);
  const events = buildEvents({ events: [
    { id: "conv_d", label: "D convention", kind: "convention", party: "D", date: "2027-03-01", date_end: "2027-03-05", status: "confirmed" },
    { id: "conv_r", label: "R convention", kind: "convention", party: "R", date: null, status: "tbd" },
    { id: "early", label: "Early", kind: "contest", party: "D", date: "2027-02-01", status: "confirmed" },
  ] });
  const { errors, warnings } = checkWeeks(weeks, { events });
  assert.deepEqual(errors, []);
  assert.ok(warnings.some((w) => /conv_d ends 2027-03-05, on or after the last lock/.test(w)));
  assert.ok(warnings.some((w) => /conv_r has no date yet/.test(w)));
  assert.equal(warnings.length, 2);
});

test("weekOfDate: a contest ON a lock day belongs to the week ending that day", () => {
  const weeks = buildWeeks(CAL);
  assert.equal(weekOfDate("2027-01-08", weeks), 0, "on or before lock 0: before the season scores");
  assert.equal(weekOfDate("2026-12-25", weeks), 0);
  assert.equal(weekOfDate("2027-01-09", weeks), 1);
  assert.equal(weekOfDate("2027-01-15", weeks), 1);
  assert.equal(weekOfDate("2027-01-15T23:00", weeks), 1, "the time of day never matters");
  assert.equal(weekOfDate("2027-01-16", weeks), 2);
  assert.equal(weekOfDate("2027-03-06", weeks), null, "after the last lock");
});

test("currentWeek walks pre-season, drafting, claiming, locked and over", () => {
  const weeks = buildWeeks(CAL);
  const draft = draftWindow(CAL);
  const at = (t) => {
    const c = currentWeek(weeks, t, { draft });
    return [c.phase, c.k, c.last?.k ?? null];
  };
  assert.deepEqual(at("2026-12-31T12:00"), ["pre_season", 0, null]);
  assert.deepEqual(at("2027-01-01T23:59"), ["pre_season", 0, null], "the pool lock is in effect from midnight");
  assert.deepEqual(at("2027-01-02T00:00"), ["drafting", 0, null]);
  assert.deepEqual(at("2027-01-08T23:59"), ["drafting", 0, null]);
  assert.deepEqual(at("2027-01-09T00:00"), ["claiming", 1, 0]);
  assert.deepEqual(at("2027-01-15T20:59"), ["claiming", 1, 0]);
  assert.deepEqual(at("2027-01-15T21:00"), ["locked", 1, 0]);
  assert.deepEqual(at("2027-01-16T00:00"), ["claiming", 2, 1]);
  assert.deepEqual(at("2027-03-06T00:00"), ["over", null, 8]);
  assert.equal(currentWeek(weeks, "2027-01-03T00:00").phase, "pre_season", "without a draft window, pre-season until lock 0");
});

test("draftWindow derives the pool lock moment", () => {
  assert.deepEqual(draftWindow(CAL), {
    pool_lock_date: "2027-01-01", pool_lock: "2027-01-01T23:59", pool_locks_at: "2027-01-02T00:00",
    signup_deadline: "2027-01-01T21:00", held_by: "2027-01-07T21:00", status: "proposed",
  });
  assert.equal(draftWindow({}), null);
});

/* ===================================================== events */

test("events sort dated-first by date, undated after in config order", () => {
  const events = buildEvents({
    events: [
      { id: "late", label: "Late", kind: "contest", party: "D", date: "2028-03-01", status: "confirmed" },
      { id: "tbd1", label: "TBD one", kind: "contest", party: "R", date: null, status: "tbd" },
      { id: "early", label: "Early", kind: "contest", party: null, date: new Date(Date.UTC(2028, 0, 22)), status: "proposed" },
      { id: "conv", label: "Convention", kind: "convention", party: "D", date: "2028-08-07", date_end: "2028-08-10", status: "confirmed", note: "x" },
    ],
  });
  assert.deepEqual(events.map((e) => e.id), ["early", "late", "conv", "tbd1"]);
  assert.equal(events[0].date, "2028-01-22");
  assert.equal(events[2].date_end, "2028-08-10");
  assert.equal(events[3].date, null);
});


/* ===================================================== the real calendar */

const cfg = loadConfigs();

test("the configured season: lock 0 on 2027-01-08, week 1 scored 2027-01-15, the design's key dates", () => {
  const weeks = buildWeeks(cfg.league.calendar);
  assert.equal(weeks[0].lock_date, "2027-01-08");
  assert.equal(weeks[1].lock_date, "2027-01-15");
  assert.equal(weekAt(weeks, 52).lock_date, "2028-01-07");
  assert.equal(tradeDeadlineLock(weeks).k, 60);
  assert.equal(weekAt(weeks, 60).lock_date, "2028-03-03");
  assert.equal(weekOfDate("2028-03-07", weeks), 61, "Super Tuesday falls in week 61");
  assert.equal(weekAt(weeks, 83).lock_date, "2028-08-11", "the first lock after the DNC");
  assert.ok(weeks[weeks.length - 1].k <= MAX_WEEK);
  for (const w of weeks) assert.equal(weekdayOf(parseCivil(w.lock_date)), "friday", w.tag);
  const { errors } = checkWeeks(weeks, {
    lockWeekday: cfg.league.calendar.lock_weekday, tradeDeadline: cfg.league.calendar.trade_deadline,
    draft: draftWindow(cfg.league.calendar), events: buildEvents(cfg.league.calendar),
  });
  assert.deepEqual(errors, []);
});

test("the configured draft window: pool lock New Year's Day, recorded before lock 0", () => {
  const d = draftWindow(cfg.league.calendar);
  assert.equal(d.pool_lock_date, "2027-01-01");
  assert.equal(d.held_by, "2027-01-07T21:00");
  assert.equal(d.status, "proposed");
});
