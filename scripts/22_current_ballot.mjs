#!/usr/bin/env node
/* ============================================================================
   22 — which ballot is it, and what phase is it in?
   ----------------------------------------------------------------------------
   usage: node scripts/22_current_ballot.mjs [YYYY-MM-DDTHH:MM]

   Prints the current ballot and phase as JSON, for Actions to branch on
   (`pre_season`, `pledging`, `revealing`, `holding`). Lock times are computed
   from civil time in the league's timezone (config/league.yml), never from cron:
   a scheduled job asks this script whether it is time, rather than assuming.

   With no argument, "now" is the wall clock in the league's timezone. Pass a
   civil datetime to ask about any other moment.
   ============================================================================ */
import { loadConfigs } from "./lib/io.js";
import { buildBallots, currentBallot, formatCivil } from "../lib/calendar.js";

/** The current wall-clock time in `timeZone`, as a civil tuple. */
export function civilNow(timeZone, date = new Date()) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
    }).formatToParts(date).map((p) => [p.type, p.value]),
  );
  return { y: +parts.year, m: +parts.month, d: +parts.day, hh: +parts.hour, mm: +parts.minute };
}

function main() {
  const { league } = loadConfigs();
  const now = process.argv[2] ?? formatCivil(civilNow(league.calendar.timezone));
  const ballots = buildBallots(league.calendar);
  const { phase, ballot, next } = currentBallot(ballots, now);
  console.log(JSON.stringify({
    now,
    timezone: league.calendar.timezone,
    phase,
    ballot: ballot?.ballot ?? null,
    label: ballot?.label ?? null,
    next_ballot: next?.ballot ?? null,
    next_lock: next?.locks_at ?? null,
  }, null, 2));
}

if (process.argv[1]?.endsWith("22_current_ballot.mjs")) {
  main();
}
