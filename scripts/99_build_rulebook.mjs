#!/usr/bin/env node
/* ============================================================================
   99 — generate docs/rulebook.md from the configs.
   ----------------------------------------------------------------------------
   GUARDRAIL 10 (docs/design.md section 18.10): the rules can never drift from
   the scoring code, because nobody writes the rules. Every rule number below is
   read from config/*.yml at generation time, and every worked example is
   COMPUTED with the scorer's own functions (lib/points.js, lib/season.js,
   lib/auction_draft.js, lib/waivers.js, lib/schedule.js, lib/dividends.js). To
   change a rule, change the config; the rulebook follows.

   SHAPE. The rulebook is two parts:
     1. THE RULES — one page a casual player reads in two minutes: the pitch,
        the auction draft (the budget, the minimum bid, the nomination order,
        the draft-sheet note), your roster (up to roster.max, each party at
        least roster.min_per_party) and the house rule, points, waivers,
        trades, the head-to-head bonus, dividends, the end of the season and
        the key dates. tests/unit/rulebook.test.mjs fails if it runs over
        scoring.rulebook.max_words (countWords below).
     2. THE APPENDIX — details for the curious, with the worked examples.
   Everything before APPENDIX_HEADING is the one-page sheet.

   tests/unit/generated-fresh.test.mjs regenerates this and fails if the committed
   copy differs, so a config change that was never re-documented cannot merge.
   ============================================================================ */
import { loadConfigs, writeTextAtomic, paths, sha256, relative, log } from "./lib/io.js";
import { validateAll } from "./00_validate_config.mjs";
import {
  buildWeeks, buildEvents, draftWindow, tradeDeadlineLock, parseCivil, addDays, formatCivil, compareCivil, weekdayOf, weekAt,
} from "../lib/calendar.js";
import { prepareContests, creditKey, sweepPayout, earlySweepPayout } from "../lib/dividends.js";
import { moveRows, dividendRows, weekScores } from "../lib/season.js";
import { movePoints, roundPoints, formatPoints, opponentPrecision } from "../lib/points.js";
import { processWaivers, FAIL_REASONS } from "../lib/waivers.js";
import { TRADE_FAIL_REASONS } from "../lib/trades.js";
import { bidRules, minBid, maxBid, partyOf, fractionText } from "../lib/auction_draft.js";
import { rosterRules } from "../lib/rosters.js";
import { h2hRows, roundsPerCycle } from "../lib/schedule.js";
import { decimalsOf } from "../lib/market.js";

/** The heading that ends the one-page sheet and starts the appendix. */
export const APPENDIX_HEADING = "## Appendix: details for the curious";

/* Illustrative inputs for the worked examples. These are NOT rules and NOT
   measurements: fictional ZZ candidates and teams, made-up prices, made-up
   contests. Every rule applied to them comes from config. */
export const EXAMPLE = Object.freeze({
  // The pitch and the points rule: one candidate up, one down.
  up: { id: "D-ZZALPHA", name: "Zara Alpha", from: 0.22, to: 0.254 },
  down: { id: "D-ZZCHARLIE", name: "Zoe Charlie", from: 0.254, to: 0.231 },
  // Minimum bids at three prices: one on a whole dollar (the Chair's own
  // example of 2026-12-08: a 20% candidate), one rounded up, and a long shot
  // at the floor.
  min_bids: [0.2, 0.216, 0.004],
  // A whole week for one roster (team m3): each candidate's open and close
  // prices. Foxtrot is a long shot.
  week: {
    team: "m3",
    k: 12,
    roster: [
      { candidate: "D-ZZALPHA", open: 0.22, close: 0.254 },
      { candidate: "R-ZZECHO", open: 0.31, close: 0.342 },
      { candidate: "D-ZZCHARLIE", open: 0.081, close: 0.077 },
      { candidate: "R-ZZFOXTROT", open: 0.004, close: 0.006 },
    ],
  },
  // A team's maximum bid in the draft: m3 holds two Democrats and `cash`
  // dollars; `others` are the other teams' rosters (one more team, m5, has
  // no Republican either); the unsold candidates and their draft-pool prices.
  // It bids on each candidate in `bids`: a Democrat (with two teams lacking a
  // Republican, it keeps back the second-cheapest Republican's minimum bid)
  // and a Republican (which fills its need).
  max_bid: {
    team: "m3",
    roster: ["D-ZZALPHA", "D-ZZCHARLIE"],
    others: { m5: ["D-ZZBRAVO"] },
    cash: 50,
    available: { "D-ZZDELTA": 0.087, "R-ZZECHO": 0.31, "R-ZZSIERRA": 0.052, "R-ZZOSCAR": 0.004 },
    bids: ["D-ZZDELTA", "R-ZZECHO"],
  },
  // A head-to-head week with five teams: two pairs and a bye. m3's score is
  // the computed week above; the others are made up (points).
  matchups: {
    pairs: [["m1", "m2"], ["m3", "m5"]],
    bye: "m7",
    others: { m5: 290, m1: 40, m2: 40, m7: 200 },
  },
  // A waiver run at lock `k`: standings first to last, rosters (m4 is full),
  // FAAB (each team's unspent draft money), the free agents with their prices
  // at that lock (so their minimum bids), and the claims.
  waivers: {
    k: 12,
    standings: ["m1", "m2", "m3", "m4", "m5"],
    rosters: {
      m1: ["D-ZZAMBER", "R-ZZCEDAR", "R-ZZDAHLIA", "D-ZZBASIL"],
      m2: ["D-ZZJULIET", "R-ZZLIMA", "D-ZZKILO", "R-ZZNOVEMBER"],
      m3: ["D-ZZALPHA", "R-ZZECHO", "D-ZZCHARLIE", "R-ZZFOXTROT"],
      m4: ["D-ZZUNIFORM", "R-ZZVICTOR", "D-ZZINDIA", "R-ZZWHISKEY", "D-ZZHOTEL", "R-ZZMIKE", "D-ZZQUEBEC", "R-ZZYANKEE"],
      m5: ["D-ZZPAPA", "R-ZZROMEO"],
    },
    faab: { m1: 40, m2: 61, m3: 88, m4: 40, m5: 12 },
    free_agents: { "D-ZZDELTA": 0.087, "D-ZZGOLF": 0.031, "R-ZZSIERRA": 0.052, "R-ZZOSCAR": 0.004, "D-ZZXRAY": 0.002 },
    claims: [
      { team: "m4", claims: [
        { add: "D-ZZDELTA", drop: "D-ZZUNIFORM", bid: 14, priority: 1 },
        { add: "D-ZZGOLF", drop: "D-ZZUNIFORM", bid: 6, priority: 2 },
        { add: "R-ZZOSCAR", drop: null, bid: 2, priority: 3 },
      ] },
      { team: "m2", claims: [
        { add: "D-ZZDELTA", drop: "R-ZZNOVEMBER", bid: 9, priority: 1 },
        { add: "D-ZZGOLF", drop: null, bid: 6, priority: 2 },
      ] },
      { team: "m5", claims: [
        { add: "D-ZZGOLF", drop: "R-ZZROMEO", bid: 8, priority: 1 },
      ] },
      { team: "m1", claims: [
        { add: "R-ZZSIERRA", drop: "D-ZZBASIL", bid: 3, priority: 1 },
        { add: "D-ZZXRAY", drop: null, bid: 1, priority: 2 },
      ] },
      { team: "m3", claims: [
        { add: "R-ZZOSCAR", drop: null, bid: 1, priority: 1 },
      ] },
    ],
  },
  // The end of the season: a nominee and a rival, at their last market prices.
  settlement: { nominee: 0.62, rival: 0.3 },
  // Delegate dividends: team m3 rosters Alpha in week `week`; a fictional
  // contest is held `contest_days_after_lock` days after lock week-1, recorded
  // the next morning (credited at lock `week`), and revised
  // `revised_days_after_lock` days after lock `week` (credited a lock later).
  // Charlie is on no roster. The week is pulled back if the calendar is shorter.
  dividend: {
    team: "m3",
    week: 62,
    contest: "dem-2028-zz-first-state",
    label: "Democratic primary, First State (fictional)",
    source: "State party release (fictional)",
    revised_source: "Certified results (fictional)",
    contest_days_after_lock: 3,
    recorded_days_after_contest: 1,
    revised_days_after_lock: 2,
    recorded_time: "10:00",
    first: { "D-ZZALPHA": 240, "D-ZZCHARLIE": 160 },
    revised: { "D-ZZALPHA": 256, "D-ZZCHARLIE": 144 },
  },
  // The early-state bonus: team m3 rosters Alpha in week `week`; a fictional
  // EARLY contest (linked to a fictional calendar event marked early, so the
  // example never puts made-up counts on a real state) awards
  // `contest_delegates` pledged delegates, and Alpha wins half.
  early: {
    team: "m3",
    week: 57,
    event: "zz_early_state",
    contest: "dem-2028-zz-early-state",
    label: "Democratic primary, Early State (fictional)",
    source: "State party release (fictional)",
    contest_days_after_lock: 3,
    recorded_days_after_contest: 1,
    recorded_time: "10:00",
    contest_delegates: 24,
    delegates: { "D-ZZALPHA": 12, "D-ZZCHARLIE": 12 },
  },
});

/** The points rounding grid in words: "the whole point" at precision 1, else "the nearest 0.1". */
export const precisionWords = (pr) => (pr === 1 ? "the whole point" : `the nearest ${pr}`);

/** The text the word limit counts: comments, markup and table rules removed. */
export function countWords(markdown) {
  const text = String(markdown ?? "")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/^\|?[\s|:-]+\|?$/gm, " ") // table separator rows
    .replace(/[|*`#>_]/g, " ");
  return text.split(/\s+/).filter((t) => /[A-Za-z0-9]/.test(t)).length;
}

/** The one-page sheet: everything before the appendix heading. */
export function rulesSheet(markdown) {
  const at = markdown.indexOf(APPENDIX_HEADING);
  return at < 0 ? markdown : markdown.slice(0, at);
}

/** A one-team week-k roster document, as league/rosters/week-NN.yml holds it. */
function rosterDoc(team, candidates, since) {
  return {
    teams: [{
      team, faab: 0,
      candidates: candidates.map((candidate) => ({ candidate, party: partyOf(candidate), since_week: since, via: "draft" })),
    }],
  };
}

/** The move rows and week score of EXAMPLE.week, from lib/season.js. */
export function moveExample(cfg) {
  const { scoring } = cfg;
  const X = EXAMPLE.week;
  const doc = rosterDoc(X.team, X.roster.map((r) => r.candidate), 1);
  const open = new Map(X.roster.map((r) => [r.candidate, { p: r.open }]));
  const close = new Map(X.roster.map((r) => [r.candidate, { p: r.close }]));
  const rows = moveRows({ k: X.k, rosters: doc, open, close, scoring });
  const score = weekScores(rows, [X.team], scoring.points.precision)[X.team];
  return { rows, score, team: X.team, k: X.k };
}

/** The head-to-head rows of EXAMPLE.matchups, from lib/schedule.js. */
export function matchupExample(cfg) {
  const { scoring } = cfg;
  const X = EXAMPLE.matchups;
  const mv = moveExample(cfg);
  const scores = { ...X.others, [mv.team]: mv.score };
  const rows = h2hRows({
    k: mv.k, matchups: { pairs: X.pairs, bye: X.bye }, scores,
    winBonus: scoring.h2h.win_bonus, precision: scoring.points.precision, scoringVersion: scoring.meta.version,
  });
  return { rows, scores, k: mv.k };
}

/** EXAMPLE.min_bids as [{p, min_bid}], from lib/auction_draft.js minBid. */
export function minBidExample(cfg) {
  const rules = bidRules(cfg.scoring);
  return EXAMPLE.min_bids.map((p) => ({ p, min_bid: minBid(p, rules) }));
}

/** EXAMPLE.max_bid's maximum bids, from lib/auction_draft.js maxBid. */
export function maxBidExample(cfg) {
  const X = EXAMPLE.max_bid;
  const rules = rosterRules(cfg.league);
  const bid = bidRules(cfg.scoring);
  const available = Object.entries(X.available).map(([id, p]) => ({ id, party: partyOf(id), p, min_bid: minBid(p, bid) }));
  const rows = X.bids.map((id) => {
    const c = available.find((x) => x.id === id);
    return { candidate: id, party: c.party, min_bid: c.min_bid, ...maxBid({ roster: X.roster, cash: X.cash, c, available, rosters: [X.roster, ...Object.values(X.others)], rules }) };
  });
  return { team: X.team, roster: X.roster, others: X.others, cash: X.cash, available, rows };
}

/** EXAMPLE.waivers' lock: the eligible ids and each free agent's minimum bid there. */
export function waiverLock(cfg) {
  const X = EXAMPLE.waivers;
  const bid = bidRules(cfg.scoring);
  const eligible = [...Object.values(X.rosters).flat(), ...Object.keys(X.free_agents)];
  const minBids = Object.fromEntries(Object.entries(X.free_agents).map(([id, p]) => [id, minBid(p, bid)]));
  return { k: X.k, rosters: structuredClone(X.rosters), eligible, minBids };
}

/** The waiver run of EXAMPLE.waivers, from lib/waivers.js processWaivers. */
export function waiverExample(cfg) {
  const { scoring, league } = cfg;
  const X = EXAMPLE.waivers;
  const { k, rosters, eligible, minBids } = waiverLock(cfg);
  return {
    k, minBids,
    ...processWaivers({
      k, claims: X.claims, rosters, faab: X.faab, eligible, minBids,
      standings: X.standings, seed: scoring.waivers.tiebreak_seed, rules: rosterRules(league),
    }),
  };
}

/** The settlement-week moves: the nominee's price becomes the nominee price, a rival's the others price. */
export function settlementExample(scoring) {
  const { nominee, others } = scoring.endgame.settlement_prices;
  return {
    nominee: movePoints(EXAMPLE.settlement.nominee, nominee, scoring.points),
    rival: movePoints(EXAMPLE.settlement.rival, others, scoring.points),
  };
}

/** The lock date `days` after lock k's day, clamped to the next lock's day. */
function dayInWeek(weeks, k, days) {
  const lock = parseCivil(weekAt(weeks, k - 1).lock_date);
  const next = parseCivil(weekAt(weeks, k).lock_date);
  let day = addDays(lock, days);
  if (compareCivil(day, next) > 0) day = next;
  return day;
}

/**
 * Credit a one-contest example the way scoreSeason does: prepareContests, then
 * dividendRows at every lock that credits a revision, carrying what was already
 * credited forward. `team` rosters Alpha in the contest's week. Throws if the
 * scorer reports any issue, so a config change that breaks an example fails
 * the build instead of printing a wrong one.
 */
function creditExample({ cfg, weeks, contests, team, events = null, what }) {
  const { league, scoring } = cfg;
  const prepared = prepareContests({ contests, weeks, delegates: league.delegates, events });
  const errors = prepared.issues.filter((i) => i.level === "error");
  if (errors.length) throw new Error(`the rulebook's ${what} is invalid: ${errors.map((i) => i.message).join("; ")}`);
  const contest = prepared.contests[0];
  if (contest.roster_week === null) throw new Error(`the rulebook's ${what} pays nobody: its date is outside the season`);
  const doc = rosterDoc(team, [EXAMPLE.up.id], contest.roster_week);
  const credited = new Map();
  const steps = [...new Set(contest.revisions.map((r) => r.credit))].filter((n) => n !== null).sort((a, b) => a - b);
  const rows = [];
  for (const k of steps) {
    const out = dividendRows({ k, contests: prepared.contests, rostersFor: (w) => (w === contest.roster_week ? doc : null), credited, scoring });
    if (out.issues.length) throw new Error(`the rulebook's ${what} is invalid: ${out.issues.map((i) => i.message).join("; ")}`);
    for (const r of out.rows) {
      const key = creditKey({ contest: contest.id, week: r.inputs.roster_week, candidate: r.candidate, team: r.team });
      credited.set(key, roundPoints((credited.get(key) ?? 0) + r.value, scoring.points.precision));
      rows.push(r);
    }
  }
  return { contest, rows };
}

/** The week for an example, pulled back so the locks it needs exist. */
function exampleWeek(weeks, wanted, spare) {
  const last = weeks[weeks.length - 1].k;
  return Math.max(1, Math.min(wanted, last - spare));
}

/**
 * The delegate-dividend worked example: a dividend and a correction, computed
 * with the scorer's own functions. Exported for tests/unit/rulebook-dividends.test.mjs.
 */
export function dividendExample(cfg) {
  const { league, scoring } = cfg;
  const X = EXAMPLE.dividend;
  const party = partyOf(EXAMPLE.up.id);
  const weeks = buildWeeks(league.calendar);
  const k = exampleWeek(weeks, X.week, 1);
  const contestDay = dayInWeek(weeks, k, X.contest_days_after_lock);
  const date = formatCivil(contestDay, { withTime: false });
  const [hh, mm] = X.recorded_time.split(":").map(Number);
  const firstAt = formatCivil({ ...addDays(contestDay, X.recorded_days_after_contest), hh, mm });
  const revisedAt = formatCivil({ ...addDays(parseCivil(weekAt(weeks, k).lock_date), X.revised_days_after_lock), hh, mm });
  const contests = [{
    id: X.contest, party, label: X.label, date, source: X.source,
    revisions: [
      { recorded_at: firstAt, recorded_by: "the-chair", delegates: { ...X.first } },
      { recorded_at: revisedAt, recorded_by: "the-chair", delegates: { ...X.revised }, source: X.revised_source },
    ],
  }];
  const { contest, rows } = creditExample({ cfg, weeks, contests, team: X.team, what: "dividend example" });
  return {
    party, contest, rows, weeks, team: X.team,
    pledged: contest.pledged,
    scale: scoring.points.scale,
    payout: scoring.results.delegate_payout,
    total: roundPoints(rows.reduce((s, r) => s + r.value, 0), scoring.points.precision),
    sweep: sweepPayout(scoring),
  };
}

/**
 * The early-state bonus worked example: one fictional early contest (linked to
 * a fictional calendar event marked early). Exported for
 * tests/unit/rulebook-dividends.test.mjs.
 */
export function earlyBonusExample(cfg) {
  const { league, scoring } = cfg;
  const X = EXAMPLE.early;
  const party = partyOf(EXAMPLE.up.id);
  const weeks = buildWeeks(league.calendar);
  const k = exampleWeek(weeks, X.week, 0);
  const contestDay = dayInWeek(weeks, k, X.contest_days_after_lock);
  const date = formatCivil(contestDay, { withTime: false });
  const [hh, mm] = X.recorded_time.split(":").map(Number);
  const recordedAt = formatCivil({ ...addDays(contestDay, X.recorded_days_after_contest), hh, mm });
  const events = [{ id: X.event, label: X.label, kind: "contest", party, date, status: "confirmed", early: true }];
  const contests = [{
    id: X.contest, party, label: X.label, date, source: X.source, event: X.event,
    revisions: [{ recorded_at: recordedAt, recorded_by: "the-chair", delegates: { ...X.delegates }, contest_delegates: X.contest_delegates }],
  }];
  const { contest, rows } = creditExample({ cfg, weeks, contests, team: X.team, events, what: "early-state bonus example" });
  return {
    party, contest, rows, weeks, team: X.team,
    pledged: contest.pledged,
    scale: scoring.points.scale,
    payout: scoring.results.delegate_payout,
    bonus: scoring.results.early_state_bonus,
    contest_delegates: X.contest_delegates,
    won: X.delegates[EXAMPLE.up.id],
    total: roundPoints(rows.reduce((s, r) => s + r.value, 0), scoring.points.precision),
    sweep: sweepPayout(scoring),
    early_sweep: earlySweepPayout(scoring),
  };
}

/* ------------------------------------------------------------------ text */

const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
const dayName = (date) => cap(weekdayOf(parseCivil(date))).slice(0, 3); // literal-ok: three-letter weekday ("Fri")
const at = (moment) => moment.replace("T", " ");
const span = (e) => (e.date ? `${e.date}${e.date_end ? ` – ${e.date_end}` : ""}` : "TBD");

/** "Democrat" / "Republicans" for a party code; the code itself for any other party. */
function partyName(party, n) {
  const name = { D: "Democrat", R: "Republican" }[party]; // literal-ok: display names of the two party codes
  return name ? `${name}${n === 1 ? "" : "s"}` : party;
}

/** "1 Democrat and 1 Republican": what every roster must hold. */
function eachParty(parties, n) {
  return parties.map((p) => `${n} ${partyName(p, n)}`).join(" and ");
}

export function renderRulebook(cfg) {
  const { league, scoring, sources } = cfg;
  const weeks = buildWeeks(league.calendar);
  const events = buildEvents(league.calendar);
  const draft = draftWindow(league.calendar);
  const deadline = tradeDeadlineLock(weeks);
  const pr = scoring.points.precision;
  const pts = (n) => formatPoints(n, pr);
  const num = (n) => formatPoints(n, pr, { sign: false });
  const p = (x) => x.toFixed(decimalsOf(scoring.market.price_precision));
  const usd = (n) => `$${n}`;
  const thousands = (n) => n.toLocaleString("en-US");
  const chair = league.league.commissioner_title;
  const Chair = cap(chair);
  const rules = rosterRules(league);
  const size = rules.max;
  const perParty = rules.min_per_party;
  const both = eachParty(league.parties, perParty);
  const dr = scoring.draft;
  const budget = usd(dr.budget);
  const floor = usd(dr.min_bid_floor);
  const mins = minBidExample(cfg);
  const [contender] = mins;
  const longShot = mins[mins.length - 1];
  const mk = scoring.market;
  const { scale } = scoring.points;
  const bonus = scoring.h2h.win_bonus;
  const half = roundPoints(bonus / 2, pr); // literal-ok: a tie splits the bonus in two
  const fa = scoring.waivers;
  const lock0 = weeks[0];
  const lock1 = weeks[1];
  const claimTime = league.calendar.weeks.claim_time;
  const tz = league.calendar.timezone;
  const lockDay = cap(league.calendar.lock_weekday);
  const early = events.filter((e) => e.kind === "contest" && e.early);
  const conventions = events.filter((e) => e.kind === "convention");
  const settle = settlementExample(scoring);
  const sp = scoring.endgame.settlement_prices;
  const { up, down } = EXAMPLE;
  const upPts = movePoints(up.from, up.to, scoring.points);
  const downPts = movePoints(down.from, down.to, scoring.points);
  const L = [];
  const w = (s = "") => L.push(s);


  /* ================================================================ THE RULES */
  w(`# ${league.league.name} — Rules`);
  w();
  w(`<!-- GENERATED FILE — DO NOT EDIT. Written by scripts/99_build_rulebook.mjs from config/*.yml.`);
  w(`     Change a rule by changing the config, then run \`npm run rulebook\`. -->`);
  w();
  w(`*The whole game on one page; details in the appendix.*` +
    (scoring.meta.tuned ? "" : ` Scoring version ${scoring.meta.version} is **provisional** until calibrated.`));
  w();
  w(`## The pitch`);
  w();
  w(`- A fantasy league for the ${league.league.season} presidential nominations, both parties: ` +
    `${league.teams.min}–${league.teams.max} teams, planned around ${league.teams.expected}.`);
  w(`- Buy **up to ${size} candidates** in a **${budget}** auction and keep them all season.`);
  w(`- Every ${lockDay} each candidate's Polymarket price is locked. A price from ${p(up.from)} to ${p(up.to)} scores **${pts(upPts)} points**.`);
  w(`- Primaries pay bonus points for delegates won; the early states pay extra.`);
  w(`- Each week you face one team: outscore them for **${pts(bonus)}**.`);
  w(`- Spare draft money buys free agents; trades too. Most points wins. Virtual points only.`);
  w();
  w(`## The draft: an auction`);
  w();
  w(`Every team has **${budget}**. On a live call, teams take turns to **nominate** a candidate; ` +
    `anyone bids up in whole dollars and the highest bid buys. ` +
    `The nomination order is random and snakes: first to last, then back.`);
  w();
  w(`- **Minimum bid:** ${fractionText(dr.min_bid_fraction)} of the price × ${budget}, rounded up, at least **${floor}** (${p(contender.p)} opens at ${usd(contender.min_bid)}).`);
  w(`- Keep enough to buy one of each party; the board shows your maximum bid.`);
  w(`- Once you hold both parties you may pass; when every team passes in turn, the draft ends.`);
  w(`- **Unspent money is your season's waiver budget.**`);
  w();
  w(`**Draft-sheet note:** *${dr.note}*`);
  w();
  w(`## Your roster`);
  w();
  w(`- **Up to ${size} candidates**; every one scores every week.`);
  w(`- **At least ${both}** at all times.`);
  w();
  w(`**House rule:** don't trade on Polymarket to move your own candidates' prices; the ${mk.window_days}-day trimmed mean blunts one-day spikes.`);
  w();
  w(`## Points`);
  w();
  w(`Every candidate on your roster scores ${thousands(scale)} × its weekly price change, in whole points: ` +
    `${p(up.from)} → ${p(up.to)} is **${pts(upPts)}**, ${p(down.from)} → ${p(down.to)} is **${pts(downPts)}**. ` +
    `Points stay with whoever had the candidate that week.`);
  w();
  w(`## Waivers (FAAB)`);
  w();
  w(`Add a free agent with a blind claim on My Team (whole dollars) by ${lockDay} ${claimTime}, ` +
    `bidding at least its **minimum bid at that lock**. Highest bid wins (ties: the team lower in the standings); ` +
    `you pay your bid; the add scores from the next week. A full roster must name a drop.`);
  w();
  w(`## Trades`);
  w();
  w(`Trade candidates (up to ${scoring.trades.max_per_side} a side, uneven counts allowed) and waiver dollars with any team, ` +
    `keeping both rosters legal; a candidate for dollars alone is fine. Accepted on My Team by ${lockDay} ${claimTime}, it happens at that lock. ` +
    `${Chair} vetoes only collusion. Trade deadline: the ${deadline ? deadline.lock_date : "(none set)"} lock.`);
  w();
  w(`## Head-to-head bonus`);
  w();
  w(`Each week you play one team on a fixed round robin; the higher week score earns ` +
    `**${pts(bonus)}** (a tie: ${pts(half)} each). A team on a bye plays the league median.`);
  w();
  w(`## Delegate dividends and the early-state bonus`);
  w();
  w(`Each primary or caucus pays the team holding a candidate that week ${thousands(scale)} × ${scoring.results.delegate_payout} × ` +
    `delegates won ÷ the party's pledged total: sweeping every delegate all season is worth ${num(sweepPayout(scoring))} points. ` +
    `Early contests also pay ${thousands(scale)} × ${scoring.results.early_state_bonus} × delegates won ÷ that contest's delegates, ` +
    `so sweeping one is worth **${pts(earlySweepPayout(scoring))}**.`);
  w();
  w(`## End of the season`);
  w();
  w(`When ${chair} records a party's nominee, at the next lock the nominee's price becomes ${p(sp.nominee)} and every rival's ` +
    `${p(sp.others)}, and that last move scores. ` +
    `Once both parties settle, the most total points wins **The Gavel**.`);
  w();
  w(`## Key dates`);
  w();
  w(`All ${tz} and **proposed** until ${chair} confirms them.`);
  w();
  w(`| When | What |`);
  w(`|---|---|`);
  if (draft) {
    w(`| ${dayName(draft.signup_deadline)} ${at(draft.signup_deadline)} | Team signups close |`);
    w(`| ${dayName(draft.pool_lock_date)} ${draft.pool_lock_date} | Draft pool locked |`);
    w(`| by ${dayName(draft.held_by)} ${at(draft.held_by)} | The auction draft |`);
  }
  w(`| ${dayName(lock0.lock_date)} ${lock0.lock_date} | Opening prices (lock 0) |`);
  if (lock1) w(`| ${dayName(lock1.lock_date)} ${lock1.lock_date} | Week 1 scored; first waivers and trades |`);
  w(`| Every ${lockDay} | Claims close ${claimTime}; prices lock ${lock0.price_lock.slice("YYYY-MM-DDT".length)} |`);
  const earlyDated = early.filter((e) => e.date);
  if (earlyDated.length) w(`| ${earlyDated[0].date} – ${earlyDated[earlyDated.length - 1].date} | Early contests |`);
  if (deadline) w(`| ${dayName(deadline.lock_date)} ${deadline.lock_date} | Trade deadline |`);
  for (const e of conventions) w(`| ${span(e)} | ${e.label} |`);
  w();

  /* ================================================================ APPENDIX */
  w(APPENDIX_HEADING);
  w();
  w(`Every number here is read from the configs when this file is generated, and every example is computed by the ` +
    `scorer's own code, so there is no second copy of the rules to fall out of date. Examples use fictional candidates ` +
    `(\`D-ZZALPHA\`, …) and made-up prices.`);
  w();

  /* ---------------------------------------------------------------- week */
  w(`### The week`);
  w();
  w(`Lock \`k\` is ${lockDay} 23:59:59 ${tz}. Week \`k\` runs from just after lock \`k−1\` to the end of lock \`k\`'s day; ` +
    `the rosters for week \`k\` are fixed at lock \`k−1\`. Lock 0 (${lock0.lock_date}) only sets opening prices.`);
  w();
  w(`| When | What |`);
  w(`|---|---|`);
  w(`| Just after lock \`k−1\` | Week \`k\` starts. Claims and trade offers for lock \`k\` open. |`);
  w(`| ${lockDay} ${claimTime} | **Claim deadline.** Claims freeze; a trade not accepted by now lapses; everyone's claims become readable. |`);
  w(`| ${lockDay} 23:59:59 | **Lock \`k\`.** Every candidate's price and minimum bid for the week are fixed. |`);
  w(`| The weekly run (early Saturday) | Seal the prices; score week \`k\`; process **trades, then waivers**; publish the week \`k+1\` rosters and the site. |`);
  w();
  w(`Nothing between locks scores. The daily refresh of prices on The Floor is a live projection only.`);
  w();

  /* ---------------------------------------------------------------- price */
  const scoringSource = sources.sources[mk.scoring_source];
  const crossSource = sources.sources[mk.crosscheck_source];
  w(`### The price`);
  w();
  w(`Prices are probabilities between 0 and 1, from ${scoringSource?.label ?? mk.scoring_source}. At each lock:`);
  w();
  w(`- take the daily prices for the **${mk.window_days} days** ending on the lock day, carrying the last price over days with no data;`);
  w(`- at least **${mk.min_valid_days}** must be real prices, or the price is **NA** (unknown), never zero;`);
  w(`- drop the **${mk.trim}** highest and **${mk.trim}** lowest, average the rest, round to **${mk.price_precision}**.`);
  w();
  w(`Because it averages a week, the locked price lags the live one: a candidate surging just before a lock tends to score ` +
    `again the next week. That is public information, and waiver bids can price it.`);
  w();
  w(`**House rule.** Do not trade on Polymarket to move your own candidates' prices, or a free agent's minimum bid, before ` +
    `a lock. The code cannot detect it; it is a rule between friends. Dropping the highest and lowest days of the ` +
    `${mk.window_days} blunts a one-day spike, and a complaint goes to ${chair} as an appeal.`);
  w();
  w(`Cross-check: ${crossSource?.label ?? mk.crosscheck_source}. A gap larger than **${mk.crosscheck_abs}** or ` +
    `**${mk.crosscheck_rel} × the price** (whichever is larger) flags the candidate for ${chair}; a flag never changes a price by itself.` +
    (crossSource && crossSource.status !== "verified" ? ` *(Not running yet: this source's terms are still being checked.)*` : ""));
  w();

  /* ---------------------------------------------------------------- pool */
  const pool = scoring.pool;
  w(`### Free agents, eligibility and the minimum bid`);
  w();
  w(`A candidate is **eligible** at a lock if their market passes every quality check: a valid price (not NA); the market ` +
    `at least **${pool.min_listing_age_days} days** old and active, with a spread of at most **${pool.spread_abs}** or ` +
    `**${pool.spread_rel} × the midpoint** (whichever is larger) and at least **${thousands(pool.min_volume)}** USD traded; ` +
    `and their party not settled. There is **no price floor**: an eligible long shot can be bought for ${floor}.`);
  w();
  w(`Every candidate with a price has a **minimum bid** at each lock:`);
  w();
  w("```");
  w(`minimum bid = max(${floor}, ceil(${dr.min_bid_fraction} × price × ${budget})), the price first rounded to ${mk.price_precision}`);
  w("```");
  w();
  w(`| Price | Minimum bid |`);
  w(`|---|---|`);
  for (const m of mins) w(`| ${p(m.p)} | ${usd(m.min_bid)} |`);
  w();
  w(`The draft uses the draft-pool lock's minimum bids; a waiver claim uses the minimum bid at the lock that processes it. ` +
    `A candidate whose price is NA has none and cannot be bought or claimed. Each lock record seals every candidate's ` +
    `eligibility and minimum bid, and every move at that lock reads them.`);
  w();
  w(`A **free agent** is an eligible candidate on no roster. New candidates join the pool at the first lock they pass. ` +
    `The auction board and The Floor list the pool by price with each candidate's minimum bid. Eligibility gates only ` +
    `**joining a roster** (a draft sale or a waiver add): a rostered candidate who stops being eligible stays and keeps scoring.`);
  w();
  w(`The draft-pool lock refuses to seal unless every team could hold ${both}: at least teams × ${perParty} eligible ` +
    `candidates of each party. Fewer than teams × ${size} eligible in all is only a warning (rosters need not be full). ` +
    `At weekly locks a thin pool is only reported.`);
  w();

  /* ---------------------------------------------------------------- draft */
  const mb = maxBidExample(cfg);
  w(`### The auction draft`);
  w();
  w(`- **Teams** are the ones in the team register (\`league/roster.yml\`) when the draft starts, ${league.teams.min} to ` +
    `${league.teams.max}; signups close ${draft ? at(draft.signup_deadline) : "before the draft"}.`);
  w(`- **Pool and prices.** The draft-pool lock${draft ? ` (${draft.pool_lock_date})` : ""} fixes who can be bought, the ` +
    `board's prices and every minimum bid. It scores nothing: week 1 starts from lock 0's prices.`);
  w(`- **Budget.** Every team has **${budget}**, in whole dollars. What it does not spend is its season FAAB: there is no other waiver money.`);
  w(`- **Order.** ${Chair} sets an order the league agrees, or the sorted team ids are shuffled with a seed nobody controls ` +
    `(by default the hash of the draft-pool lock file). Nomination turns **snake** through it: first to last, then last to first, and so on.`);
  w(`- **A nomination.** The team whose turn it is names any unsold candidate in the pool and an opening bid of at least ` +
    `that candidate's minimum bid (and no more than its own maximum bid). Bidding is open and ascending in whole dollars; ` +
    `the highest bid wins, and the first to bid an amount wins a tie. ${Chair} records the sale: candidate, team, price.`);
  w(`- **Rosters.** At most **${size}** candidates, and each team must finish with ${both}.`);
  w(`- **Maximum bid.** A team's cash, less what it must keep back for each party it would still lack after buying the ` +
    `candidate on the block. Every team still lacking that party competes for the same cheap candidates: if, after the ` +
    `purchase, those teams need W of the party between them (this team included), the team keeps back the dearest of ` +
    `the party's W cheapest minimum bids, not merely the cheapest, which another team may buy first. A full team cannot bid. A team may not buy a ` +
    `candidate that would leave it too few places for the parties it still lacks, and a team that already holds a party ` +
    `may not buy one of that party's cheapest candidates while teams still lacking the party need them (with W teams ` +
    `lacking it, its W cheapest minimum bids stay for them, candidates at the same price counted together).`);
  w(`- **Skips and passes.** A team that is full, or whose maximum bid is below every available minimum bid, is skipped. ` +
    `Any other team nominates or passes; a team still lacking a party may not pass. **The draft ends** when every team ` +
    `has passed or been skipped since the last sale. Unsold candidates are free agents.`);
  w(`- **Absent manager:** ${chair} nominates the highest-priced available candidate of a party the team lacks that it ` +
    `can afford, at its minimum bid; a team lacking nothing passes.`);
  w(`- Sales are recorded in \`league/draft.yml\`, exported by the auction board. Lock 0 seals its hash; a mistaken sale is ` +
    `fixed by a trade or a ruling, never by editing the record.`);
  w();
  const lackParty = league.parties.find((x) => !mb.roster.some((c) => partyOf(c) === x)) ?? league.parties[0];
  const alsoLack = Object.entries(mb.others).filter(([, r]) => !r.some((c) => partyOf(c) === lackParty)).map(([t]) => `\`${t}\``);
  const needing = alsoLack.length + 1;
  w(`**Worked example: a maximum bid.** \`${mb.team}\` holds ${mb.roster.map((c) => `\`${c}\``).join(" and ")} (no ` +
    `${partyName(lackParty, 1)}) and ${usd(mb.cash)}` +
    `${alsoLack.length ? `; ${alsoLack.join(" and ")} also ${alsoLack.length === 1 ? "lacks" : "lack"} one` : ""}. ` +
    `Unsold: ${mb.available.map((c) => `\`${c.id}\` (${p(c.p)}, ${usd(c.min_bid)})`).join(", ")}.`);
  w();
  w(`| On the block | Minimum bid | Kept back | Maximum bid |`);
  w(`|---|---|---|---|`);
  for (const r of mb.rows) w(`| \`${r.candidate}\` | ${usd(r.min_bid)} | ${usd(r.set_aside)} | ${usd(r.max)} |`);
  w();
  const keep = mb.rows.find((r) => r.set_aside > 0);
  const fill = mb.rows.find((r) => r.set_aside === 0);
  w([
    keep ? `Bidding on \`${keep.candidate}\`, \`${mb.team}\` keeps back ${usd(keep.set_aside)}: ${needing === 1
      ? `the cheapest way to buy the party it would still lack`
      : `${needing} teams each need a ${partyName(lackParty, 1)}, so it keeps back the dearest of that party's ${needing} cheapest minimum bids`}.` : "",
    fill ? `\`${fill.candidate}\` fills the party it lacks, so it may bid all ${usd(fill.max)}.` : "",
  ].filter(Boolean).join(" "));
  w();
  w(`**Draft-sheet note** (on the board too): *${dr.note}*`);
  w();

  /* ---------------------------------------------------------------- rosters */
  w(`### Rosters`);
  w();
  w(`A roster holds **up to ${size}** candidates and, at every moment after the draft, **at least ${both}**. That is the ` +
    `only rule: there are no positions, no lineup and no bench, and every rostered candidate scores every week. Rosters ` +
    `need not be full or the same size. A candidate is on at most one roster.`);
  w();
  w(`Rosters change only through trades and waiver claims at a weekly lock, trades first. A move that would leave a ` +
    `roster with more than ${size} candidates or without ${both} fails.`);
  w();

  /* ---------------------------------------------------------------- points */
  const mv = moveExample(cfg);
  w(`### Points`);
  w();
  w("```");
  w(`move       = ${thousands(scale)} × (price at lock k − price at lock k−1), rounded to ${precisionWords(pr)}`);
  w(`week score = moves + delegate dividends credited at lock k`);
  w(`season     = moves + dividends + head-to-head bonuses`);
  w("```");
  w();
  w(`A candidate added at lock \`k\` scores for the new team from lock \`k\`'s price onward; the old team keeps every point ` +
    `scored before. If a price is NA, the move, that team's week and its season total are NA until ${chair} records a ` +
    `price ruling; an NA team is listed after the ranked teams, never as 0.`);
  w();
  w(`**Worked example: one roster, one week.**`);
  w();
  w(`| Candidate | Lock ${mv.k - 1} | Lock ${mv.k} | Move |`);
  w(`|---|---|---|---|`);
  for (const r of mv.rows) w(`| \`${r.candidate}\` | ${p(r.inputs.p_open)} | ${p(r.inputs.p_close)} | ${pts(r.value)} |`);
  w(`| **Week score** (\`${mv.team}\`) | | | **${pts(mv.score)}** |`);
  w();

  /* ---------------------------------------------------------------- waivers */
  const wv = waiverExample(cfg);
  const WX = EXAMPLE.waivers;
  w(`### Waivers and FAAB`);
  w();
  w(`A team's FAAB is the draft money it did not spend, plus or minus dollars moved in trades. FAAB earns nothing, can be ` +
    `traded, and is worth nothing at the end.`);
  w();
  w(`A claim is \`{add, drop, bid, priority}\`; a team may file up to **${fa.max_claims}** a week, and the last version ` +
    `filed by the claim deadline counts. \`drop\` may be empty while the roster has room; with ${size} on it, a claim must ` +
    `name a drop. Every add is a claim: there is no first-come pickup. At the lock, after trades, every claim of every ` +
    `team is put in one order:`);
  w();
  w(`1. bid, highest first;`);
  w(`2. the team **lower** in the standings published after the previous week (week 1: the nomination order, the last seat lowest);`);
  w(`3. a seeded coin flip per team;`);
  w(`4. the team's own priority (so priority only orders your own equal bids).`);
  w();
  w(`Claims are then tried **once each**, in that order. The bid must be at least the add's **minimum bid at that lock** ` +
    `(max(${floor}, ceil(${dr.min_bid_fraction} × price × ${budget})) on the lock's price), and the roster after the claim must keep ${both}. A claim ` +
    `fails with the first reason that applies: ${FAIL_REASONS.map((r) => `\`${r}\``).join(", ")}. On success the bid is ` +
    `paid (pay what you bid), \`add\` joins, and \`drop\` becomes a free agent from the **next** week's run.`);
  w();
  w(`**Claims after a contest gain nothing from it.** A claim processed at lock \`k\` rosters the candidate from week ` +
    `\`k+1\`, and every contest you could know about by the claim deadline falls in week \`k\` or earlier, so it pays the old roster.`);
  w();
  w(`**Worked example: a waiver run** (standings ${WX.standings.join(", ")}, first to last; free agents at this lock: ` +
    `${Object.entries(WX.free_agents).map(([id, x]) => `\`${id}\` ${p(x)}`).join(", ")}; ` +
    `\`${Object.keys(WX.rosters).find((t) => WX.rosters[t].length >= size) ?? "—"}\` holds ${size}).`);
  w();
  w(`| Order | Team | Add | Drop | Bid | Minimum | Outcome |`);
  w(`|---|---|---|---|---|---|---|`);
  for (const r of wv.results)
    w(`| ${r.rank} | ${r.team} | \`${r.add}\` | ${r.drop ? `\`${r.drop}\`` : "—"} | ${usd(r.bid)} | ${r.min_bid === null ? "—" : usd(r.min_bid)} | ` +
      `${r.status === "won" ? "**won**" : `failed: \`${r.reason}\``} |`);
  w();
  w(waiverNotes(wv, { usd, both, size }));
  w();

  /* ---------------------------------------------------------------- trades */
  w(`### Trades`);
  w();
  w(`- **Terms:** candidates and whole FAAB dollars either way, at most **${scoring.trades.max_per_side}** candidates a side; ` +
    `the counts may differ (two for one, one for three). A side may give dollars only (a candidate for cash), but at least ` +
    `one candidate must move, and a side that gives no candidate gives at least $1: dollars for dollars is not a trade.`);
  w(`- **Rosters:** after the trade both teams must hold at most ${size} candidates and at least ${both}.`);
  w(`- **Propose** on My Team during the week. The proposer may **withdraw** and the other team may **decline** until it is accepted.`);
  w(`- **Accept** by the claim deadline, or the offer lapses. An accepted trade is public at once and binding.`);
  w(`- **Veto:** ${chair} may veto for collusion only, before the lock, recorded in \`league/vetoes.yml\`; never a trade ${chair}'s own team is in.`);
  w(`- **Processed** at the lock, before waivers, in order of acceptance. It fails (${TRADE_FAIL_REASONS.map((r) => `\`${r}\``).join(", ")}) ` +
    `if the lock is past the deadline, a candidate has left the team giving it, a side cannot cover its dollars, a side ` +
    `would hold more than ${size}, or a side would be left without a party.`);
  w(`- **Deadline:** the last lock that processes trades is ${deadline ? `${deadline.lock_date} (lock ${deadline.k})` : "not set"}. Waivers run all season.`);
  w();

  /* ---------------------------------------------------------------- h2h */
  const mx = matchupExample(cfg);
  const R = roundsPerCycle(league.teams.expected);
  w(`### Head-to-head matchups`);
  w();
  w(`The schedule is a round robin by the circle method: everyone meets everyone once a cycle (${R} weeks with ` +
    `${league.teams.expected} teams), then the order is reshuffled with a seed and it starts again. The whole schedule ` +
    `follows from the config and the team register, so The Floor shows the coming matchups in advance.`);
  w();
  w(`A matchup compares the two **week scores** (moves plus dividends credited that week). The higher one earns ` +
    `**${pts(bonus)}**; a tie (equal to ${precisionWords(pr)}) splits it (${pts(half)} each); the lower earns 0. With an odd number of teams ` +
    `the team on the bye is compared with the median of the others' week scores, exactly (with an even number of others it can fall ` +
    `halfway, on a multiple of ${pr / 2}, so it is never rounded into a tie). Every team gets a result every week, ` +
    `and The Floor shows each team's W–L–T. Matchups run until the season ends.`);
  w();
  w(`**Worked example: one week of matchups.**`);
  w();
  w(`| Team | Week score | Against | Their score | Result | Bonus |`);
  w(`|---|---|---|---|---|---|`);
  for (const r of mx.rows)
    w(`| ${r.team} | ${pts(r.inputs.score)} | ${r.inputs.opponent === "median" ? "the median (bye)" : r.inputs.opponent} | ` +
      `${formatPoints(r.inputs.opponent_score, opponentPrecision(r.inputs.opponent_score, pr))} | ${r.inputs.result} | ${pts(r.value)} |`);
  w();
  if (!scoring.meta.tuned)
    w(`The bonus is provisional: it is set so head-to-head points are a meaningful but minority share of the gap between teams, and the calibrator re-checks it.`);
  w();

  /* ---------------------------------------------------------------- dividends */
  const dv = divText(cfg);
  dv.forEach((line) => w(line));

  /* ---------------------------------------------------------------- end */
  w(`### Settlement, standings and awards`);
  w();
  w(`**Settlement.** A party settles at the first lock after ${chair} records its nominee (in \`league/results.yml\`, with a ` +
    `source). At that lock the nominee's price is **${p(sp.nominee)}** and every other candidate's of that party ` +
    `**${p(sp.others)}**, instead of the market's, and the move scores like any week: a nominee at ` +
    `${p(EXAMPLE.settlement.nominee)} scores **${pts(settle.nominee)}**, a rival at ${p(EXAMPLE.settlement.rival)} ` +
    `**${pts(settle.rival)}**. After that the party's candidates score nothing more and cannot be claimed; they stay on ` +
    `rosters until dropped (a drop must still leave ${both}), and their dividends for earlier weeks still pay.`);
  w();
  w(`**Season end.** The season ends at the lock where the second party settles. That week is scored, and the standings are final.`);
  w();
  w(`**Standings** (The Floor) rank teams by season total. Ties: more head-to-head wins (a tie counts half), then more ` +
    `dividend points, then a seeded coin flip.`);
  w();
  w(`**Awards** (bragging rights, never points): **High Score** each week; for the season, **The Gavel** (the champion), ` +
    `**Best Pickup** (most points from a waiver add for the team that added it) and **Best Draft Pick** (most points from a ` +
    `candidate bought in the draft for the team that bought it).`);
  w();

  /* ---------------------------------------------------------------- calendar */
  const last = weeks[weeks.length - 1];
  const moved = weeks.filter((x) => x.moved);
  w(`### Calendar`);
  w();
  w(`Locks every ${league.calendar.weeks.every_days} days from lock 0 on ${lock0.lock_date} to ${last.lock_date} ` +
    `(lock ${last.k}, a guard that runs past both conventions; ${chair} extends it if a party is still open). ` +
    (moved.length ? `Moved locks: ${moved.map((x) => `lock ${x.k} to ${x.lock_date}`).join(", ")}. ` : "") +
    `Claim deadline: ${claimTime} on each lock day.`);
  w();
  w(`Scheduled contests and conventions (the schedule only: a contest scores once ${chair} records its result). An ` +
    `**early** contest also pays the early-state bonus.`);
  w();
  w(`| Date | Event | Status |`);
  w(`|---|---|---|`);
  for (const e of events) w(`| ${span(e)} | ${e.label}${e.early ? " (**early**)" : ""}${e.note ? ` — ${e.note}` : ""} | ${e.status} |`);
  w();

  /* ---------------------------------------------------------------- news */
  const news = scoring.news;
  w(`### The Wire and the Floor Report (never scored)`);
  w();
  w(`The market already prices the news, so news never scores. **The Wire** collects coverage of every rostered and ` +
    `free-agent candidate, merges republished stories, and tags each with one of: ${news.tags.map((t) => `\`${t}\``).join(", ")}. ` +
    `When a rostered candidate moves by **${news.why_moved_threshold}** or more over ${news.why_moved_window_days} days, ` +
    `the top ${news.why_moved_top_clusters} stories are shown as context, not cause.`);
  w();
  w(`**Contest results are not news.** Delegates won are a recorded fact, entered by ${chair} with a source, and score only ` +
    `as delegate dividends.`);
  w();
  w(`**The Floor Report** is a weekly note (${scoring.briefing.weekly_words.min}–${scoring.briefing.weekly_words.max} ` +
    `words) about the managers' decisions: waiver overbids, drops that then surged, lopsided trades, blowouts. Every figure ` +
    `cites a ledger or transaction row; if it cannot, there is no report that week.`);
  w();

  /* ---------------------------------------------------------------- sources */
  w(`### Sources`);
  w();
  w(`| Source | Used for | Status |`);
  w(`|---|---|---|`);
  // Blocked sources are not listed: they are never used, and are not advertised.
  for (const [, s] of Object.entries(sources.sources).filter(([, x]) => x.status !== "blocked")) {
    w(`| ${s.label} | ${s.role} | ${s.status.replace("_", " ")} |`);
  }
  w();
  w(`A source is fetched live only once someone has read its terms. Blocked sources are never used.`);
  w();

  /* ---------------------------------------------------------------- rulings */
  w(`### Rulings, sealed records and appeals`);
  w();
  w(`Price locks and each week's transactions are **sealed** when written: each has a hash beside it, and any later edit ` +
    `fails the league's checks. A correction is never an edit. ${Chair} records a **ruling** in \`league/overrides.yml\`, ` +
    `keyed by week and citing a source, and the scorer applies it every time it runs, so re-scoring never reverses a ruling. ` +
    `A ruling never re-runs a sealed waiver run or trade.`);
  w();
  w(`To **appeal**, open the Appeal form and cite the row: \`wNN:<team>:<candidate or _>:<kind>\` (for example ` +
    `\`${mv.rows[0].id}\`), \`wNN:waiver:<team>:<priority>\` or \`wNN:trade:<id>\`. A wrong delegate count is not a ` +
    `ruling: ${chair} records a new revision of the contest, and the next lock pays the difference.`);
  w();

  /* ---------------------------------------------------------------- where */
  w(`### Where things are`);
  w();
  w(`- **The Floor**: standings, this week's matchups and last week's results, every roster with its FAAB, pending trades, ` +
    `the free agents by price with each one's minimum bid, the house rule and the calendar.`);
  w(`- **The auction board** (draft night): the order and whose nomination it is, each team's cash, roster and maximum bid, ` +
    `the candidates still available by price with their minimum bids, the sales so far and the draft-sheet note.`);
  w(`- **The Record**: every week's ledger rows, every sealed transaction with its audit line, every contest and ruling.`);
  w(`- **The Wire** (news, context only) and **The Floor Report** (the weekly archive).`);
  w(`- **My Team**: sign in with an email link, see your roster, FAAB and matchup, file waiver claims, and propose, accept, ` +
    `decline or withdraw trades. If the league server is switched off or unreachable, send the block the page shows to ` +
    `${chair}, who files it for you; the last submission counts.`);
  w();

  return L.join("\n");
}

/** The sentences under the waiver example, each from an outcome in the run. */
function waiverNotes(wv, { usd, both, size }) {
  const R = wv.results;
  const notes = [];
  const outbid = R.find((r) => r.status === "failed" && r.reason === "taken" && R.some((x) => x.status === "won" && x.add === r.add && x.rank < r.rank && x.bid > r.bid));
  if (outbid) {
    const winner = R.find((x) => x.status === "won" && x.add === outbid.add);
    notes.push(`${winner.team}'s ${usd(winner.bid)} beats ${outbid.team}'s ${usd(outbid.bid)} for \`${outbid.add}\`.`);
  }
  const tie = R.find((r, i) => i > 0 && R[i - 1].bid === r.bid && R[i - 1].team !== r.team && R[i - 1].add === r.add);
  if (tie) {
    const first = R[R.indexOf(tie) - 1];
    notes.push(`The two ${usd(tie.bid)} bids on \`${tie.add}\` tie, so ${first.team}, lower in the standings, goes first` +
      (first.status === "failed" ? `, but its drop \`${first.drop}\` is already gone, so ${tie.team} ${tie.status === "won" ? "wins" : "is next"}.` : "."));
  }
  const below = R.find((r) => r.reason === "below_minimum");
  if (below) notes.push(`\`${below.add}\`'s minimum bid at this lock is ${usd(below.min_bid)}, so ${below.team}'s ${usd(below.bid)} fails.`);
  const short = R.find((r) => r.reason === "party_minimum");
  if (short) notes.push(`${short.team}'s claim would leave it without ${both}, so it fails.`);
  const full = R.find((r) => r.reason === "roster_full");
  if (full) notes.push(`${full.team} holds ${size} and named no drop.`);
  const cheap = R.find((r) => r.status === "won" && r.bid === r.min_bid && r.drop === null);
  if (cheap) notes.push(`A long shot's minimum is ${usd(cheap.min_bid)}, and ${usd(cheap.bid)} won \`${cheap.add}\`.`);
  notes.push(`FAAB after: ${Object.entries(wv.faab).map(([t, n]) => `${t} ${usd(n)}`).join(", ")}.`);
  return notes.join(" ");
}

/** The delegate-dividend appendix section, with its two worked examples. */
function divText(cfg) {
  const { league, scoring } = cfg;
  const L = [];
  const w = (s = "") => L.push(s);
  const pr = scoring.points.precision;
  const pts = (n) => formatPoints(n, pr);
  const num = (n) => formatPoints(n, pr, { sign: false });
  const thousands = (n) => n.toLocaleString("en-US");
  const chair = league.league.commissioner_title;
  const Chair = cap(chair);
  const { scale } = scoring.points;
  const payout = scoring.results.delegate_payout;
  const bonus = scoring.results.early_state_bonus;
  const events = buildEvents(league.calendar);
  const early = events.filter((e) => e.kind === "contest" && e.early);
  const per = 100; // literal-ok: the table quotes points per 100 delegates won
  const dv = dividendExample(cfg);
  const eb = earlyBonusExample(cfg);
  const lockOf = (k) => `lock ${k} (${weekAt(dv.weeks, k).lock_date})`;

  w(`### Delegate dividends`);
  w();
  w(`After each contest ${chair} records the **pledged delegates** each candidate won there, citing a source. Every ` +
    `candidate is paid to the team that rostered it in the **week containing the contest date**:`);
  w();
  w("```");
  w(`dividend = ${thousands(scale)} × ${payout} × delegates won ÷ the party's pledged delegates, rounded to ${precisionWords(pr)}`);
  w("```");
  w();
  w(`| Party | Pledged delegates | Points per ${per} won | Status |`);
  w(`|---|---|---|---|`);
  for (const party of league.parties) {
    const d = league.delegates[party];
    w(`| ${party} | ${thousands(d.pledged)} | ${num((scale * payout * per) / d.pledged)} | ${d.status}${d.note ? ` — ${d.note}` : ""} |`);
  }
  w();
  w(`A candidate who won **every** pledged delegate of their party would earn **${num(dv.sweep)}** points across the ` +
    `season. Only pledged delegates count; delegates won by anyone outside the league's candidates pay nobody, and a ` +
    `candidate on no roster that week pays nobody.`);
  w();
  w(`**The early-state bonus.** Each **early** contest also pays, split by that contest's **own** delegates:`);
  w();
  w("```");
  w(`early-state bonus = ${thousands(scale)} × ${bonus} × delegates won there ÷ the delegates that contest awards, rounded to ${precisionWords(pr)}`);
  w("```");
  w();
  w(`It goes in the same dividend row, whose details show both parts. Sweeping one early contest is worth ` +
    `**${pts(eb.early_sweep)}**, however small the state, by design. **So dividends pay at most ${num(eb.sweep)} points ` +
    `per candidate across the season, plus ${num(eb.early_sweep)} for each early contest swept.** A result pays the bonus ` +
    `only when ${chair} links it to its early contest in the calendar and records how many delegates the contest awards.`);
  w();
  if (early.length) {
    w(`| Date | Early contest | Party |`);
    w(`|---|---|---|`);
    for (const e of early) w(`| ${e.date ?? "TBD"} | ${e.label} | ${e.party} |`);
    w();
  }
  w(`**Who is paid.** Week \`k\` holds the contests dated after lock \`k−1\`'s day, up to and including lock \`k\`'s day ` +
    `(a lock is the end of its day, after the polls close). A contest on or before lock 0's day, or after the season's ` +
    `last lock, pays nobody.`);
  w();
  w(`**When it is paid.** At the first lock at or after the moment ${chair} records the result **that has seen it** (each ` +
    `lock seals the results recorded by then), and never before the lock that ends the contest's week. It counts in the ` +
    `week score of the lock that credits it, and so in that week's matchup, while the team paid is the contest week's roster. ` +
    `A result recorded after the season's last lock is never paid.`);
  w();
  w(`**Corrections.** Counts change as states certify. ${Chair} records a new **revision**, never an edit. The next lock ` +
    `writes a \`dividend_adjustment\` row worth the new value minus what was already paid, to the **same** team, even if ` +
    `it has since dropped or traded the candidate. Adjustments can be negative. Editing or deleting a revision a lock has ` +
    `seen is a scoring error: put it back and add a new revision.`);
  w();
  w(`Rows are \`wNN:<team>:<candidate>:dividend:<contest id>\` (and \`…:dividend_adjustment:…\`), where \`NN\` is the ` +
    `lock that credited it.`);
  w();
  const [first, revised] = dv.contest.revisions;
  const a = EXAMPLE.up.id;
  w(`**Worked example: a dividend and a correction.** \`${dv.team}\` rosters \`${a}\` in week ${dv.contest.roster_week}. ` +
    `The *${dv.contest.label}* is held on **${dv.contest.date}**. \`${a}\` wins **${first.delegates[a]}** of the party's ` +
    `${thousands(dv.pledged)} pledged delegates; \`${EXAMPLE.down.id}\` wins ${first.delegates[EXAMPLE.down.id]} but is on ` +
    `no roster, so pays nobody.`);
  w();
  w(`- Recorded ${at(first.recorded_at)}, credited at ${lockOf(first.credit)}: ${thousands(scale)} × ${payout} × ${first.delegates[a]} ÷ ` +
    `${thousands(dv.pledged)} = **${num(dv.rows[0].inputs.value)}**.`);
  w(`- Certified as ${revised.delegates[a]}, recorded ${at(revised.recorded_at)}, after that lock, so credited at ` +
    `${lockOf(revised.credit)}: ${num(dv.rows.at(-1).inputs.value)} minus the ${num(dv.rows.at(-1).inputs.credited_before)} ` +
    `already paid = **${pts(dv.rows.at(-1).value)}**.`);
  w();
  w(`| Ledger row | Points |`);
  w(`|---|---|`);
  for (const r of dv.rows) w(`| \`${r.id}\` | ${pts(r.value)} |`);
  w(`| **Total** for this candidate and contest | **${num(dv.total)}** |`);
  w();
  const [row] = eb.rows;
  const rev = eb.contest.revisions[0];
  w(`**Worked example: the early-state bonus.** \`${eb.team}\` rosters \`${a}\` in week ${eb.contest.roster_week}. The ` +
    `*${eb.contest.label}*, an early contest held on **${eb.contest.date}**, awards **${eb.contest_delegates}** delegates; ` +
    `\`${a}\` wins **${eb.won}**. Recorded ${at(rev.recorded_at)}, credited at ${lockOf(rev.credit)}:`);
  w();
  w(`- Delegate part: ${thousands(scale)} × ${payout} × ${eb.won} ÷ ${thousands(eb.pledged)} = **${num(row.inputs.delegate_component)}**.`);
  w(`- Early-state bonus: ${thousands(scale)} × ${bonus} × ${eb.won} ÷ ${eb.contest_delegates} = **${num(row.inputs.early_component)}**.`);
  w();
  w(`| Ledger row | Delegate part | Early-state bonus | Points |`);
  w(`|---|---|---|---|`);
  for (const r of eb.rows) w(`| \`${r.id}\` | ${num(r.inputs.delegate_component)} | ${num(r.inputs.early_component)} | ${pts(r.value)} |`);
  w();
  return L;
}

function main() {
  const cfg = loadConfigs();
  const { errors } = validateAll(cfg);
  if (errors.length) {
    log.error("refusing to generate a rulebook from invalid configs:");
    errors.forEach((e) => log.error(e));
    process.exit(1);
  }

  const md = renderRulebook(cfg);
  const out = paths.docs("rulebook.md");
  writeTextAtomic(out, md);

  const words = countWords(rulesSheet(md));
  const limit = cfg.scoring.rulebook?.max_words;
  log.heading("Rulebook");
  log.ok(`${relative(out)} (${md.split("\n").length} lines, ${sha256(md).slice(0, 12)}); the one-page rules: ${words} words` +
    (limit ? ` of ${limit}` : ""));
  if (limit && words > limit) {
    log.error(`the one-page rules run to ${words} words, over scoring.rulebook.max_words (${limit}): shorten them, or move detail to the appendix`);
    process.exit(1);
  }
}

if (process.argv[1]?.endsWith("99_build_rulebook.mjs")) {
  main();
}
