import { test } from "node:test";
import assert from "node:assert/strict";
import {
  parseCivil, parseTime, addDays, weekdayOf, formatCivil, compareCivil, isBetween, daysBetween, hasTime,
  ballotTag, buildBallots, checkBallots, lastBallotByParty, currentBallot, buildEvents,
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
  assert.equal(ballotTag(3), "03");
  assert.equal(ballotTag(10), "10");
});

/* ===================================================== buildBallots */

const CAL = {
  timezone: "America/New_York",
  lock_weekday: "friday",
  defaults: { commit_after_lock_days: 2, commit_time: "21:00", reveal_after_commit_days: 1, reveal_time: "21:00" },
  ballots: [
    { label: "First Ballot", price_lock: "2026-12-11", status: "proposed" },
    { label: "Second Ballot", price_lock: new Date(Date.UTC(2027, 1, 12)), commit_deadline: "2027-02-15T12:00", status: "confirmed" },
    { label: "Third Ballot", price_lock: "2027-04-23T18:00", reveal_deadline: "2027-04-27T09:00", status: "proposed", parties: ["D", "R"] },
  ],
  events: [],
};

test("a date-only lock is the END of that day; deadlines derive from defaults", () => {
  const [b1] = buildBallots(CAL);
  assert.deepEqual(b1, {
    ballot: 1,
    tag: "01",
    label: "First Ballot",
    status: "proposed",
    lock_date: "2026-12-11",
    price_lock: "2026-12-11T23:59",
    locks_at: "2026-12-12T00:00",
    commit_deadline: "2026-12-13T21:00",
    reveal_deadline: "2026-12-14T21:00",
    last_for: [],
    derived: { commit_deadline: true, reveal_deadline: true },
  });
});

test("explicit deadlines win, and a derived reveal follows an explicit commit", () => {
  const [, b2, b3] = buildBallots(CAL);
  assert.equal(b2.commit_deadline, "2027-02-15T12:00");
  assert.equal(b2.reveal_deadline, "2027-02-16T21:00", "reveal = explicit commit + 1 day at reveal_time");
  assert.deepEqual(b2.derived, { commit_deadline: false, reveal_deadline: true });
  assert.equal(b3.locks_at, "2027-04-23T18:00", "a lock with a time locks at that time");
  assert.equal(b3.price_lock, "2027-04-23T18:00");
  assert.equal(b3.reveal_deadline, "2027-04-27T09:00");
  assert.deepEqual(b3.last_for, ["D", "R"]);
});

test("a well-ordered calendar checks clean", () => {
  const { errors, warnings } = checkBallots(buildBallots(CAL), { parties: ["D", "R"], lockWeekday: "friday" });
  assert.deepEqual(errors, []);
  assert.deepEqual(warnings, []);
});

test("OVERLAPPING BALLOTS ARE AN ERROR — a reveal must land before the next lock", () => {
  const bent = structuredClone(CAL);
  bent.ballots[1].price_lock = "2026-12-13"; // in effect 12-14 00:00, before ballot 1's reveal at 21:00
  bent.ballots[1].commit_deadline = "2026-12-15T21:00";
  const { errors } = checkBallots(buildBallots(bent), { parties: ["D", "R"] });
  assert.ok(errors.some((e) => /must be before the next ballot's price lock/.test(e)), errors.join("\n"));
});

test("commit before lock, and reveal before commit, are errors", () => {
  const bent = structuredClone(CAL);
  bent.ballots[0].commit_deadline = "2026-12-11T21:00"; // inside the lock day: before the lock is in effect
  bent.ballots[0].reveal_deadline = "2026-12-11T20:00";
  const { errors } = checkBallots(buildBallots(bent), { parties: ["D", "R"] });
  assert.ok(errors.some((e) => /commit_deadline .* must be after the price lock/.test(e)), errors.join("\n"));
  assert.ok(errors.some((e) => /reveal_deadline .* must be after commit_deadline/.test(e)), errors.join("\n"));
});

test("a lock on the wrong weekday warns; an unknown or doubly-closed party errors", () => {
  const bent = structuredClone(CAL);
  bent.ballots[0].price_lock = "2026-12-10"; // Thursday
  bent.ballots[0].parties = ["D", "X"];
  const { errors, warnings } = checkBallots(buildBallots(bent), { parties: ["D", "R"], lockWeekday: "friday" });
  assert.ok(warnings.some((w) => /is a thursday, not a friday/.test(w)));
  assert.ok(errors.some((e) => /"X", which is not one of the league's parties/.test(e)));
  assert.ok(errors.some((e) => /party D is marked as closing on 2 ballots/.test(e)));
});

test("a party never marked closes at the final ballot, with a warning", () => {
  const cal = structuredClone(CAL);
  delete cal.ballots[2].parties;
  const ballots = buildBallots(cal);
  assert.deepEqual(lastBallotByParty(ballots, ["D", "R"]), { D: 3, R: 3 });
  const { warnings } = checkBallots(ballots, { parties: ["D", "R"] });
  assert.equal(warnings.filter((w) => /no ballot marked as its last/.test(w)).length, 2);
});

test("an empty calendar is an error, not a crash", () => {
  assert.deepEqual(buildBallots({ ballots: [] }), []);
  assert.match(checkBallots([], { parties: ["D"] }).errors[0], /empty/);
});

/* ===================================================== currentBallot */

test("currentBallot walks the phases of a ballot", () => {
  const ballots = buildBallots(CAL);
  const at = (t) => currentBallot(ballots, t);

  let s = at("2026-12-11T23:59");
  assert.equal(s.phase, "pre_season");
  assert.equal(s.ballot, null);
  assert.equal(s.next.ballot, 1);

  s = at("2026-12-12T00:00");
  assert.equal(s.phase, "pledging", "the lock is in effect from midnight after the lock day");
  assert.equal(s.ballot.ballot, 1);
  assert.equal(s.next.ballot, 2);

  assert.equal(at("2026-12-13T21:00").phase, "revealing", "commit deadline is exclusive for commits");
  assert.equal(at("2026-12-14T20:59").phase, "revealing");
  assert.equal(at("2026-12-14T21:00").phase, "holding");
  assert.equal(at("2027-02-12T23:00").ballot.ballot, 1, "still holding ballot 1 on ballot 2's lock day");
  assert.equal(at("2027-02-13T00:00").ballot.ballot, 2);
});

test("after the last ballot the season holds with no next ballot", () => {
  const s = currentBallot(buildBallots(CAL), parseCivil("2028-09-01T12:00"));
  assert.equal(s.phase, "holding");
  assert.equal(s.ballot.ballot, 3);
  assert.equal(s.next, null);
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

test("the configured season has ten ballots, in order, both parties closing on the last", () => {
  const ballots = buildBallots(cfg.league.calendar);
  assert.equal(ballots.length, 10);
  assert.equal(ballots[0].lock_date, "2026-12-11");
  assert.equal(ballots[9].lock_date, "2028-05-19");
  const { errors } = checkBallots(ballots, { parties: cfg.league.parties, lockWeekday: cfg.league.calendar.lock_weekday });
  assert.deepEqual(errors, []);
  assert.deepEqual(lastBallotByParty(ballots, cfg.league.parties), { D: 10, R: 10 });
});

test("every configured lock is a Friday and the written-out deadlines match the defaults", () => {
  // The deadlines are written out in league.yml for readability. If someone edits
  // one by hand, this says so; it is legal, but it should be on purpose.
  const derived = buildBallots({
    ...cfg.league.calendar,
    ballots: cfg.league.calendar.ballots.map(({ commit_deadline, reveal_deadline, ...rest }) => rest),
  });
  const real = buildBallots(cfg.league.calendar);
  for (let i = 0; i < real.length; i++) {
    assert.equal(weekdayOf(parseCivil(real[i].lock_date)), "friday", real[i].label);
    assert.equal(real[i].commit_deadline, derived[i].commit_deadline, `${real[i].label} commit`);
    assert.equal(real[i].reveal_deadline, derived[i].reveal_deadline, `${real[i].label} reveal`);
  }
});

/* ===================================================== scripts/22 clock */

test("civilNow reads the wall clock in the league's timezone, across DST", async () => {
  const { civilNow } = await import("../../scripts/22_current_ballot.mjs");
  assert.equal(formatCivil(civilNow("America/New_York", new Date("2027-07-01T12:00:00Z"))), "2027-07-01T08:00");
  assert.equal(formatCivil(civilNow("America/New_York", new Date("2027-01-15T12:00:00Z"))), "2027-01-15T07:00");
  assert.equal(formatCivil(civilNow("America/New_York", new Date("2026-12-12T04:59:00Z"))), "2026-12-11T23:59");
});
