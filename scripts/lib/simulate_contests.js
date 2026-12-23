/* ============================================================================
   SIMULATE CONTESTS — synthetic primaries and caucuses for a synthetic world.
   ----------------------------------------------------------------------------
   Shared by scripts/05_calibrate.mjs and scripts/90_rehearse_season.mjs, next
   to scripts/lib/simulate.js (the market world and the bot delegates). It
   writes CONTEST RECORDS in exactly the shape the Chair records them in
   league/results.yml `contests` (config/schema/results.schema.js), and nothing
   else: the dividend itself is paid by the real lib/season.js scoreSeason()
   from those records (lib/dividends.js), so there is no second implementation
   of the payout here.

   THE SCHEDULE (config/scoring.yml calibration.simulation.contests.schedule).
   Per party, a list of contests placed relative to the weekly locks:
   `after_lock: k, days: d` is lock_date(k) + d days (d = 0 is ON lock k's
   day, so it belongs to the week that lock closes), and `share` is the
   fraction of the party's pledged delegates (config/league.yml delegates) at
   stake there, floored to whole delegates (at least one). Shares sum to at
   most 1.

   EARLY CONTESTS AND THEIR EVENTS. The first N contests of each party, in date
   order, are EARLY, where N is that party's count of config/league.yml
   calendar.events contests marked `early: true` (earlyCounts), so the
   simulation models exactly as many early contests as the rule has: they pay
   the early-state bonus on top of the delegate dividend (config/scoring.yml
   results.early_state_bonus, split by the contest's own delegates). Every synthetic contest is one synthetic calendar
   event (contestEvents: kind contest, its party, its date, early or not), and
   its record names that event (`event`), exactly as the Chair links a real
   contest to config/league.yml calendar.events. withContestEvents() swaps
   those events in for the configured calendar, so the real scorer and the real
   results.yml cross-checks (lib/dividends.js contestLink) decide which
   contests are early, from the same link the league uses. Every revision
   records `contest_delegates` (the contest's whole total), which an early
   contest requires.

   THE ALLOCATION. Tied to the synthetic strength process, so eventual nominees
   tend to win delegates: on contest day each live candidate's vote is
   proportional to price^vote_power x exp(vote_noise_logit x N(0,1)), where the
   price is the world's nomination price that day (the world's last day for a
   contest after it). A candidate whose vote share is at or above the party's
   `winner_take_all` share takes every delegate; otherwise a candidate below the
   party's `viability` share wins nothing (the top candidate always qualifies)
   and the viable split the delegates in proportion to their vote, by largest
   remainder. Candidates not yet listed, or who have quit, win nothing.

   THE REVISIONS. The first allocation is recorded `recorded_after_days` after
   the contest at `recorded_time` (ET). With chance `revision_chance` a
   certification follows `revision_after_days` later that moves
   max(1, round(revision_shift x delegates)) delegates from one recipient to
   another live candidate, so dividend_adjustment rows (and the wealth floor on
   a negative adjustment) are exercised too.

   Everything is FICTIONAL (ZZ candidates, synthetic contest ids). Deterministic:
   every draw comes from rngFor(seed). Pure: no IO.
   ============================================================================ */
import { parseCivil, addDays, formatCivil, compareCivil, weekAt } from "../../lib/calendar.js";
import { rngFor } from "./simulate.js";

const PARTY_WORD = { D: "Democratic", R: "Republican" };
export const RECORDED_BY = "calibration (synthetic)";

const day = (c) => formatCivil(c, { withTime: false });
const byId = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** The contest knobs, or throw when the block is missing. */
function knobs(cfg) {
  const k = cfg.scoring.calibration.simulation.contests;
  if (!k) throw new Error("config/scoring.yml calibration.simulation.contests is missing");
  return k;
}

/**
 * Per party, how many config/league.yml calendar.events contests are marked
 * `early: true`: the number of early contests the simulation schedules. (On a
 * cfg already passed through withContestEvents the synthetic events carry the
 * same counts, so this is idempotent.)
 */
export function earlyCounts(cfg) {
  const out = {};
  for (const party of cfg.league.parties) {
    out[party] = (cfg.league.calendar?.events ?? []).filter((e) => e.kind === "contest" && e.party === party && e.early === true).length;
  }
  return out;
}

/**
 * The synthetic contest calendar: [{id, event, party, label, date, total,
 * early}], in date order within each party. The first earlyCounts(cfg)[party]
 * of a party are early. Throws on a schedule that cannot be placed.
 * @param {object} args {cfg, weeks: buildWeeks()}
 */
export function contestSchedule({ cfg, weeks }) {
  const { schedule } = knobs(cfg);
  const early = earlyCounts(cfg);
  const out = [];
  for (const party of cfg.league.parties) {
    const list = schedule[party] ?? [];
    const pledged = cfg.league.delegates?.[party]?.pledged;
    if (list.length && !(pledged > 0)) throw new Error(`no pledged-delegate total for party ${party} (config/league.yml delegates)`);
    const shares = list.reduce((a, e) => a + e.share, 0);
    if (shares > 1 + Number.EPSILON * list.length)
      throw new Error(`calibration.simulation.contests.schedule.${party}: shares sum to ${shares}, more than 1`);
    const placed = list.map((e) => {
      const b = weekAt(weeks, e.after_lock);
      if (!b) throw new Error(`calibration.simulation.contests.schedule.${party}: after_lock ${e.after_lock} is not a configured weekly lock`);
      const total = Math.floor(e.share * pledged);
      if (total < 1)
        throw new Error(`calibration.simulation.contests.schedule.${party}: share ${e.share} of ${pledged} is less than one whole delegate`);
      return { date: day(addDays(parseCivil(b.lock_date), e.days)), total };
    }).sort((a, b) => byId(a.date, b.date));
    const earlyCount = early[party] ?? 0;
    if (earlyCount > placed.length)
      throw new Error(`config/league.yml marks ${earlyCount} ${party} calendar.events early, more than the ${placed.length} ` +
        `contests calibration.simulation.contests.schedule.${party} schedules`);
    placed.forEach((c, i) => {
      const n = String(i + 1).padStart(2, "0"); // two-digit contest number in a slug
      out.push({
        id: `zz-${party.toLowerCase()}-contest-${n}`,
        // A calendar event id is snake_case (config/schema/results.schema.js).
        event: `zz_${party.toLowerCase()}_contest_${n}`,
        party,
        label: `${PARTY_WORD[party] ?? party} contest ${n} (synthetic)`,
        date: c.date,
        total: c.total,
        early: i < earlyCount,
      });
    });
  }
  return out;
}

/**
 * The synthetic schedule as config/league.yml `calendar.events` entries (kind
 * contest, one per synthetic contest, `early: true` on the early ones), in the
 * raw config shape buildEvents() reads.
 * @param {object} args {cfg, weeks: buildWeeks()}
 */
export function contestEvents({ cfg, weeks }) {
  return contestSchedule({ cfg, weeks }).map((s) => ({
    id: s.event, label: s.label, kind: "contest", party: s.party, date: s.date, status: "confirmed",
    ...(s.early ? { early: true } : {}),
  }));
}

/**
 * `cfg` with the synthetic contest events (contestEvents) IN PLACE OF the
 * configured contest events: the synthetic world has its own primaries, and the
 * scorer (lib/season.js reads league.calendar.events) and the results.yml
 * cross-checks (resultsContext) then resolve each simulated contest's `event`
 * link, and so its early-state bonus, from it. The configured events that are
 * not contests (the conventions, which date the nominations) are kept. The
 * weeks are untouched.
 * @param {object} args {cfg, weeks: buildWeeks(cfg.league.calendar)}
 */
export function withContestEvents({ cfg, weeks }) {
  const kept = (cfg.league.calendar.events ?? []).filter((e) => e.kind !== "contest");
  const events = [...contestEvents({ cfg, weeks }), ...kept];
  return { ...cfg, league: { ...cfg.league, calendar: { ...cfg.league.calendar, events } } };
}

/**
 * Split `total` whole delegates among `votes` ([[id, vote]]): winner-take-all
 * when the top vote share reaches `winnerTakeAll`, otherwise proportional among
 * the viable by largest remainder (ties by id). The top candidate always
 * qualifies. Returns {id: n} for every candidate in `votes`.
 */
export function allocate({ total, votes, viability = 0, winnerTakeAll = null }) {
  const out = Object.fromEntries(votes.map(([id]) => [id, 0]));
  if (!votes.length || total <= 0) return out;
  const sumAll = votes.reduce((a, [, v]) => a + v, 0) || 1;
  const ranked = [...votes].sort((a, b) => b[1] - a[1] || byId(a[0], b[0]));
  if (winnerTakeAll !== null && winnerTakeAll !== undefined && ranked[0][1] / sumAll >= winnerTakeAll) {
    out[ranked[0][0]] = total;
    return out;
  }
  const viable = ranked.filter(([, v], i) => i === 0 || v / sumAll >= viability);
  const sumViable = viable.reduce((a, [, v]) => a + v, 0) || 1;
  const quota = viable.map(([id, v]) => ({ id, q: (total * v) / sumViable }));
  let given = 0;
  for (const x of quota) { out[x.id] = Math.floor(x.q); given += out[x.id]; }
  const byRemainder = [...quota].sort((a, b) => (b.q - Math.floor(b.q)) - (a.q - Math.floor(a.q)) || byId(a.id, b.id));
  for (let i = 0; given < total; i++, given++) out[byRemainder[i % byRemainder.length].id]++;
  return out;
}

/** World index of a civil date, clamped to the world's last day. */
function worldIndex(world, date) {
  const t = world.days.indexOf(date);
  if (t >= 0) return t;
  return date > world.days[world.days.length - 1] ? world.days.length - 1 : -1;
}

/** Live candidates of `party` at world index t with their price. */
function liveField(world, party, t) {
  return world.candidates
    .filter((c) => c.party === party && c.enter <= t && (c.exit === null || c.exit > t))
    .map((c) => [c.id, world.prices.get(c.id)?.[t] ?? null])
    .filter(([, p]) => typeof p === "number" && p > 0);
}

/**
 * Every synthetic contest, as league/results.yml `contests` records.
 *
 * @param {object} args
 *   cfg       {league, scoring}
 *   weeks     buildWeeks(league.calendar)
 *   world     scripts/lib/simulate.js makeWorld() output
 *   seed      string
 *   scripted  optional {revise: [contest ids]}: these contests always get a
 *             certification revision (a rehearsal uses it to guarantee a
 *             dividend_adjustment)
 * @returns {object[]} [{id, party, label, date, event, source, revisions: [{recorded_at, recorded_by,
 *   contest_delegates, delegates, note?}]}]; `event` is the contest's
 *   contestEvents() id, and contest_delegates its whole total, on every revision
 */
export function simulateContests({ cfg, weeks, world, seed, scripted = {} }) {
  const k = knobs(cfg);
  const rng = rngFor(`${seed}:contests`);
  const revise = new Set(scripted.revise ?? []);
  const [hh, mm] = k.recorded_time.split(":").map(Number);
  const stamp = (date, days) => {
    const c = addDays(parseCivil(date), days);
    c.hh = hh;
    c.mm = mm;
    return formatCivil(c);
  };
  const keep = (alloc) => Object.fromEntries(Object.entries(alloc).filter(([, n]) => n > 0).sort(([a], [b]) => byId(a, b)));
  const out = [];
  for (const s of contestSchedule({ cfg, weeks })) {
    const t = worldIndex(world, s.date);
    const field = t < 0 ? [] : liveField(world, s.party, t);
    const votes = field.map(([id, p]) => [id, p ** k.vote_power * Math.exp(k.vote_noise_logit * rng.normal())]);
    const first = allocate({
      total: s.total, votes, viability: k.viability?.[s.party] ?? 0, winnerTakeAll: k.winner_take_all?.[s.party] ?? null,
    });
    const revisions = [{
      recorded_at: stamp(s.date, k.recorded_after_days), recorded_by: RECORDED_BY, contest_delegates: s.total, delegates: keep(first),
    }];
    const draw = rng();
    if ((draw < k.revision_chance || revise.has(s.id)) && field.length > 1) {
      const recipients = Object.entries(first).filter(([, n]) => n > 0);
      const won = recipients.reduce((a, [, n]) => a + n, 0);
      if (won > 0) {
        let pick = rng() * won;
        const donor = recipients.find(([, n]) => (pick -= n) < 0)?.[0] ?? recipients[0][0];
        const others = field.map(([id]) => id).filter((id) => id !== donor);
        const receiver = others[Math.floor(rng() * others.length)];
        const moved = Math.min(first[donor], Math.max(1, Math.round(k.revision_shift * s.total)));
        const second = { ...first, [donor]: first[donor] - moved, [receiver]: (first[receiver] ?? 0) + moved };
        revisions.push({
          recorded_at: stamp(s.date, k.recorded_after_days + k.revision_after_days),
          recorded_by: RECORDED_BY,
          contest_delegates: s.total,
          delegates: keep(second),
          note: `certification moved ${moved} from ${donor} to ${receiver}`,
        });
      }
    }
    out.push({
      id: s.id, party: s.party, label: s.label, date: s.date, event: s.event,
      source: "Synthetic contest (scripts/lib/simulate_contests.js); fictional",
      revisions,
    });
  }
  return out;
}

/**
 * The contests as the Chair would have recorded them by `moment` (an ET civil
 * datetime): only revisions recorded at or before it, and only contests with at
 * least one. Sealing this into each lock (meta.contest_revisions) keeps a
 * simulated season honest about what was known when each lock ran.
 */
export function contestsKnownAt(contests, moment) {
  const at = parseCivil(moment);
  return contests
    .map((c) => ({ ...c, revisions: c.revisions.filter((r) => compareCivil(parseCivil(r.recorded_at), at) <= 0) }))
    .filter((c) => c.revisions.length);
}

/**
 * The delegate midpoint: the first synthetic contest date by which every party
 * has had at least half of its scheduled delegate share allocated (the last
 * date of the schedule if none reaches half). The world's volatility peaks
 * there (scripts/lib/simulate.js makeWorld peakDay): by then the primaries
 * have usually picked the nominee.
 * @param {object} args {cfg, weeks}
 * @returns {string|null} a civil date
 */
export function peakDay({ cfg, weeks }) {
  const all = contestSchedule({ cfg, weeks });
  if (!all.length) return null;
  const HALF = 0.5;
  const dates = [...new Set(all.map((c) => c.date))].sort();
  const parties = [...new Set(all.map((c) => c.party))];
  const total = Object.fromEntries(parties.map((p) => [p, all.filter((c) => c.party === p).reduce((a, c) => a + c.total, 0)]));
  for (const d of dates) {
    const done = parties.every((p) => all.filter((c) => c.party === p && c.date <= d).reduce((a, c) => a + c.total, 0) >= HALF * total[p]);
    if (done) return d;
  }
  return dates[dates.length - 1];
}
