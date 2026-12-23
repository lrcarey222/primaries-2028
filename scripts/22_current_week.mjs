#!/usr/bin/env node
/* ============================================================================
   22 — which week is it, and what phase is it in?
   ----------------------------------------------------------------------------
   usage: node scripts/22_current_week.mjs [YYYY-MM-DDTHH:MM]

   Prints the current week and phase as JSON for Actions to branch on
   (lib/calendar.js currentWeek: pre_season | drafting | claiming | locked |
   over), plus `due`: the lock whose moment has passed but whose price record
   is not sealed yet (the weekly run's job), or null. Lock times are computed
   from civil time in the league's timezone (config/league.yml), never from
   cron: the Saturday job asks this script whether a lock is due.

   With no argument, "now" is the wall clock in the league's timezone.
   ============================================================================ */
import { loadConfigs } from "./lib/io.js";
import { buildWeeks, currentWeek, draftWindow, formatCivil } from "../lib/calendar.js";
import { recordedWeeks, civilNow } from "./lib/league.js";

export { civilNow };

/**
 * The phase report.
 * @param {object} args { league: config/league.yml, now: civil string, sealed: lock indexes already sealed }
 */
export function report({ league, now, sealed = [] }) {
  const weeks = buildWeeks(league.calendar);
  const draft = draftWindow(league.calendar);
  const w = currentWeek(weeks, now, { draft });
  const done = new Set(sealed);
  const passed = weeks.filter((x) => x.locks_at <= now && !done.has(x.k));
  const due = passed.length ? passed[0] : null;
  return {
    now,
    timezone: league.calendar.timezone,
    phase: w.phase,
    week: w.k,
    claim_deadline: w.lock?.claim_deadline ?? null,
    next_lock: w.lock?.locks_at ?? null,
    last_lock: w.last?.k ?? null,
    due: due ? due.k : null,
    due_tag: due ? due.tag : null,
  };
}

function main() {
  const { league } = loadConfigs();
  const now = process.argv[2] ?? formatCivil(civilNow(league.calendar.timezone));
  console.log(JSON.stringify(report({ league, now, sealed: recordedWeeks("prices") }), null, 2));
}

if (process.argv[1]?.endsWith("22_current_week.mjs")) {
  main();
}
