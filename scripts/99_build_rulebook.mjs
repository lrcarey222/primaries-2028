#!/usr/bin/env node
/* ============================================================================
   99 — generate docs/rulebook.md from the configs.
   ----------------------------------------------------------------------------
   GUARDRAIL 10: the rules can never drift from the scoring code, because nobody
   writes the rules. Every rule number below is read from config/*.yml at
   generation time, and the worked example is COMPUTED from those numbers.
   To change a rule, change the config; the rulebook follows.

   tests/unit/generated-fresh.test.mjs regenerates this and fails if the committed
   copy differs, so a config change that was never re-documented cannot merge.
   ============================================================================ */
import { loadConfigs, writeTextAtomic, paths, sha256, relative, log } from "./lib/io.js";
import { validateAll } from "./00_validate_config.mjs";
import { buildBallots, buildEvents, lastBallotByParty, parseCivil, addDays, formatCivil, compareCivil, ballotTag } from "../lib/calendar.js";
import { prepareContests, creditKey } from "../lib/dividends.js";
import { dividendRows, roundFavors } from "../lib/economy.js";
import { earlySweepPayout } from "../lib/hold_window.js";

/* Illustrative inputs for the worked example. These are NOT rules and NOT
   measurements — fictional candidates, Zara Alpha (D-ZZALPHA), Zeke Bravo
   (R-ZZBRAVO) and Zoe Charlie (D-ZZCHARLIE), with made-up prices and a made-up
   contest. Every rule applied to them comes from config. */
export const EXAMPLE = Object.freeze({
  alpha: { id: "D-ZZALPHA", name: "Zara Alpha", p_lock: 0.22, p_next: 0.25 },
  bravo: { id: "R-ZZBRAVO", name: "Zeke Bravo", p_lock: 0.09, p_next: 0.06 },
  charlie: { id: "D-ZZCHARLIE", name: "Zoe Charlie" },
  // Alpha is won in pass 1 against a rival bid this many ticks above reserve,
  // with a winning bid further above; Bravo is filled at reserve in pass 2.
  second_bid_ticks: 15,
  winning_bid_ticks: 25,
  noise: { from: 0.001, to: 0.003 },
  // The pledged-total table quotes what a stake earns per this many delegates won.
  per_delegates: 100,
  // Delegate dividends: you hold Alpha from `ballot`; a fictional contest is
  // held `contest_days_after_lock` days after that lock and recorded the next
  // morning; on certification it is revised, recorded `revised_days_after_lock`
  // days after the following lock (so it lands one lock later). Charlie is held
  // by nobody. The ballot is pulled back if the calendar is shorter.
  dividend: {
    holder: "m3",
    ballot: 7,
    contest: "dem-2028-zz-first-state",
    label: "Democratic primary, First State (fictional)",
    source: "State party release (fictional)",
    revised_source: "Certified results (fictional)",
    contest_days_after_lock: 3,
    recorded_days_after_contest: 1,
    revised_days_after_lock: 2,
    recorded_time: "10:00",
    first: { "D-ZZALPHA": 120, "D-ZZCHARLIE": 80 },
    revised: { "D-ZZALPHA": 118, "D-ZZCHARLIE": 82 },
  },
  // The early-state bonus: you hold Alpha from `ballot`; a fictional EARLY
  // contest (linked to a fictional calendar event marked early, so the example
  // never puts made-up counts on a real state) is held `contest_days_after_lock`
  // days after that lock, awards `contest_delegates` pledged delegates in all,
  // and Alpha wins half of them. Recorded the next morning, credited at the next
  // lock. The ballot is pulled back if the calendar is shorter.
  early: {
    holder: "m3",
    ballot: 6,
    event: "zz_early_state",
    contest: "dem-2028-zz-early-state",
    label: "Democratic primary, Early State (fictional)",
    source: "State party release (fictional)",
    contest_days_after_lock: 10,
    recorded_days_after_contest: 1,
    recorded_time: "10:00",
    contest_delegates: 24,
    delegates: { "D-ZZALPHA": 12, "D-ZZCHARLIE": 12 },
  },
});

/** Round to the bid tick's precision, avoiding binary float noise. */
function decimalsOf(step) {
  const s = String(step);
  return s.includes(".") ? s.split(".")[1].length : 0;
}

/**
 * The worked example, as numbers. Exported so the freshness test can check the
 * rulebook against an independent recomputation.
 */
export function workedExample(scoring) {
  const { lot_contracts: lot, bid_tick: tick } = scoring.auction;
  const { starting_wealth: w0, stipend, cash_carry_rate: carry } = scoring.economy;
  // Display precision: the finer of the bid tick and one price tick on a stake.
  const priceTickOnLot = Number((lot * scoring.market.price_precision).toPrecision(12));
  const dp = Math.max(decimalsOf(tick), decimalsOf(priceTickOnLot), 1);
  const r = (n) => Number(n.toFixed(dp));
  const { alpha, bravo } = EXAMPLE;

  const reserveA = r(lot * alpha.p_lock);
  const reserveB = r(lot * bravo.p_lock);
  const secondBid = r(reserveA + EXAMPLE.second_bid_ticks * tick);
  const winningBid = r(reserveA + EXAMPLE.winning_bid_ticks * tick);
  const priceA = r(Math.max(reserveA, secondBid));
  const premiumA = r(priceA - reserveA);
  const priceB = reserveB;
  const cash = r(w0 - priceA - priceB);
  const markA = r(lot * (alpha.p_next - alpha.p_lock));
  const markB = r(lot * (bravo.p_next - bravo.p_lock));
  const valueA = r(lot * alpha.p_next);
  const valueB = r(lot * bravo.p_next);
  const cashCarry = r(cash * (carry - 1));
  const w1 = r(cash * carry + valueA + valueB + stipend);
  const rowsSum = r(markA + markB - premiumA + cashCarry + stipend);
  const noiseGain = r(lot * (EXAMPLE.noise.to - EXAMPLE.noise.from));
  const settlement = r(lot * scoring.endgame.settlement_payout);
  const floorReserve = r(scoring.pool.pool_floor * lot);
  const stipendFloor = r(2 * (floorReserve + tick));
  return {
    lot, tick, w0, stipend, carry, dp,
    reserveA, reserveB, secondBid, winningBid, priceA, premiumA, priceB, cash,
    markA, markB, valueA, valueB, cashCarry, w1, rowsSum, noiseGain, settlement, floorReserve, stipendFloor,
  };
}

/** Decimal places a Favors value keeps in the ledger (lib/economy.js roundFavors). */
export const FAVORS_DP = decimalsOf(roundFavors(1 / 3)); // a repeating decimal shows every kept place

/**
 * The hold window of every ballot's stakes, in civil dates (lib/dividends.js
 * holdingBallot, read the other way round): stakes bought at ballot k hold the
 * contests dated after lock k, up to and including lock k+1's day; a party's
 * last scheduled ballot holds every later contest of that party.
 */
export function holdWindows(ballots, lastBallot) {
  return ballots.map((b, i) => {
    const next = ballots[i + 1] ?? null;
    const from = formatCivil(addDays(parseCivil(b.lock_date), 1), { withTime: false });
    const finalFor = Object.keys(lastBallot).filter((party) => lastBallot[party] === b.ballot);
    return { ballot: b.ballot, label: b.label, lock_date: b.lock_date, from, to: next ? next.lock_date : null, final_for: finalFor };
  });
}

/**
 * Credit a one-contest example the way scoreSeason does: prepareContests, then
 * dividendRows at every step a revision is credited, carrying what was already
 * credited forward. `holder` holds one stake on Alpha from the contest's
 * holding ballot. Throws if the scorer reports any issue, so a config change
 * that breaks an example fails the build instead of printing a wrong one.
 */
function creditExample({ cfg, contests, calendar, closes, finalBallot, party, holder, events = null, what }) {
  const { league, scoring } = cfg;
  const prepared = prepareContests({ contests, calendar, closes, finalBallot, delegates: league.delegates, events });
  if (prepared.issues.length) throw new Error(`the rulebook's ${what} is invalid: ${prepared.issues.map((i) => i.message).join("; ")}`);
  const contest = prepared.contests[0];
  const lots = [{ lot_id: `b${ballotTag(contest.holding_ballot)}-${EXAMPLE.alpha.id}-1`, candidate: EXAMPLE.alpha.id, party, winner: holder }];
  const credited = new Map();
  const steps = [...new Set(contest.revisions.map((r) => r.credit))].sort((a, b) => a - b);
  const rows = [];
  for (const step of steps) {
    const out = dividendRows({ ballot: step, contests: prepared.contests, lotsOf: (n) => (n === contest.holding_ballot ? lots : null), credited, scoring });
    if (out.issues.length) throw new Error(`the rulebook's ${what} is invalid: ${out.issues.map((i) => i.message).join("; ")}`);
    for (const r of out.rows) {
      const key = creditKey({ contest: contest.id, lotBallot: r.lot_ballot, lotId: r.inputs.lot_id, candidate: r.candidate, manager: r.manager });
      credited.set(key, roundFavors((credited.get(key) ?? 0) + r.value));
      rows.push(r);
    }
  }
  return { contest, rows };
}

/**
 * The early-state bonus worked example: one fictional early contest (linked to
 * a fictional calendar event marked early), credited with the scorer's own
 * functions, so the row shown, and its two components, are the ones the ledger
 * would carry. Exported for tests/unit/rulebook-dividends.test.mjs.
 */
export function earlyBonusExample(cfg) {
  const { league, scoring } = cfg;
  const X = EXAMPLE.early;
  const party = EXAMPLE.alpha.id.slice(0, 1);
  const calendar = buildBallots(league.calendar);
  const last = lastBallotByParty(calendar, league.parties);
  const closes = Object.fromEntries(league.parties.map((p) => [p, { ballot: last[p] }]));
  const finalBallot = Math.max(...Object.values(last));
  // Leave room for the lock that pays, where the calendar allows.
  const k = Math.max(1, Math.min(X.ballot, last[party] - 1));
  const lockK = parseCivil(calendar[k - 1].lock_date);
  const nextLock = calendar[k] ? parseCivil(calendar[k].lock_date) : null;
  let contestDay = addDays(lockK, X.contest_days_after_lock);
  if (nextLock && compareCivil(contestDay, nextLock) > 0) contestDay = nextLock;
  const date = formatCivil(contestDay, { withTime: false });
  const [hh, mm] = X.recorded_time.split(":").map(Number);
  const recordedAt = formatCivil({ ...addDays(contestDay, X.recorded_days_after_contest), hh, mm });
  const events = [{ id: X.event, label: X.label, kind: "contest", party, date, status: "confirmed", early: true }];
  const contests = [{
    id: X.contest, party, label: X.label, date, source: X.source, event: X.event,
    revisions: [{ recorded_at: recordedAt, recorded_by: "the-chair", delegates: { ...X.delegates }, contest_delegates: X.contest_delegates }],
  }];
  const { contest, rows } = creditExample({ cfg, contests, calendar, closes, finalBallot, party, holder: X.holder, events, what: "early-state bonus example" });
  const lot = scoring.auction.lot_contracts;
  return {
    party, contest, rows, finalBallot, holder: X.holder,
    pledged: contest.pledged, lot,
    payout: scoring.results.delegate_payout,
    bonus: scoring.results.early_state_bonus,
    contest_delegates: X.contest_delegates,
    won: X.delegates[EXAMPLE.alpha.id],
    total: roundFavors(rows.reduce((s, r) => s + r.value, 0)),
    sweep: roundFavors(lot * scoring.results.delegate_payout),
    early_sweep: roundFavors(earlySweepPayout(scoring)),
  };
}

/**
 * The delegate-dividend worked example, computed with the scorer's own
 * functions (prepareContests, dividendRows), so the rows shown are the rows the
 * ledger would carry. Exported for the freshness test.
 */
export function dividendExample(cfg) {
  const { league, scoring } = cfg;
  const X = EXAMPLE.dividend;
  const party = EXAMPLE.alpha.id.slice(0, 1);
  const calendar = buildBallots(league.calendar);
  const last = lastBallotByParty(calendar, league.parties);
  const closes = Object.fromEntries(league.parties.map((p) => [p, { ballot: last[p] }]));
  const finalBallot = Math.max(...Object.values(last));
  // Leave room for the lock that pays and the lock that adjusts, where the calendar allows.
  const k = Math.max(1, Math.min(X.ballot, last[party] - 2));
  const lockK = parseCivil(calendar[k - 1].lock_date);
  const nextLock = calendar[k] ? parseCivil(calendar[k].lock_date) : null;
  let contestDay = addDays(lockK, X.contest_days_after_lock);
  if (nextLock && compareCivil(contestDay, nextLock) > 0) contestDay = nextLock;
  const date = formatCivil(contestDay, { withTime: false });
  const [hh, mm] = X.recorded_time.split(":").map(Number);
  const at = (day) => formatCivil({ ...day, hh, mm });
  const firstAt = at(addDays(contestDay, X.recorded_days_after_contest));
  const revisedAt = at(addDays(nextLock ?? contestDay, X.revised_days_after_lock));
  const contests = [{
    id: X.contest, party, label: X.label, date, source: X.source,
    revisions: [
      { recorded_at: firstAt, recorded_by: "the-chair", delegates: { ...X.first } },
      { recorded_at: revisedAt, recorded_by: "the-chair", delegates: { ...X.revised }, source: X.revised_source },
    ],
  }];
  const { contest, rows } = creditExample({ cfg, contests, calendar, closes, finalBallot, party, holder: X.holder, what: "dividend example" });
  const pledged = contest.pledged;
  const lot = scoring.auction.lot_contracts;
  const payout = scoring.results.delegate_payout;
  return {
    party, pledged, lot, payout, contest, rows, finalBallot, calendar,
    holder: X.holder,
    total: roundFavors(rows.reduce((s, r) => s + r.value, 0)),
    sweep: roundFavors(lot * payout),
    settlement: roundFavors(lot * scoring.endgame.settlement_payout),
  };
}

export function renderRulebook(cfg) {
  const { league, scoring, sources } = cfg;
  const ballots = buildBallots(league.calendar);
  const events = buildEvents(league.calendar);
  const lastBallot = lastBallotByParty(ballots, league.parties);
  const ex = workedExample(scoring);
  const f = (n) => `${n < 0 ? "−" : ""}ƒ${Math.abs(n).toFixed(ex.dp)}`;
  const signed = (n) => (n > 0 ? `+${f(n)}` : n < 0 ? f(n) : f(0));
  const p = (x) => x.toFixed(decimalsOf(scoring.market.price_precision));
  const chair = league.league.commissioner_title;
  const Chair = chair.charAt(0).toUpperCase() + chair.slice(1);
  const L = [];
  const w = (s = "") => L.push(s);
  const { alpha, bravo } = EXAMPLE;

  /* ---------------------------------------------------------------- header */
  w(`# ${league.league.name} — Rulebook`);
  w();
  w(`<!-- GENERATED FILE — DO NOT EDIT. Written by scripts/99_build_rulebook.mjs from config/*.yml.`);
  w(`     Change a rule by changing the config, then run \`npm run rulebook\`. -->`);
  w();
  w(`A private fantasy league for the ${league.league.season} US presidential nominations, both parties ` +
    `(${league.parties.join(" and ")}). ${league.managers.min}–${league.managers.max} delegates ` +
    `(planned around ${league.managers.expected}). All times ${league.calendar.timezone}.`);
  w();
  w(`You are a **delegate**. ${Chair} runs the league. The currency is **Favors**, written ƒ. ` +
    `Virtual only: nothing here is money and nothing here is a forecast.`);
  w();
  w(`Every number in this document is read from the configs at generation time, and the worked ` +
    `example is computed from them. There is no second copy of the rules to fall out of date.`);
  w();
  w(`Scoring version **${scoring.meta.version}**` +
    (scoring.meta.tuned ? "." : ` — **provisional**: the economy has not been calibrated yet, so these values may change before the First Ballot.`));
  w();

  /* ---------------------------------------------------------------- loop */
  w(`## How a ballot works`);
  w();
  w(`The season is a series of **ballots**. Each one:`);
  w();
  w(`1. **Price lock.** At the end of the lock day, every candidate's reference price is fixed from the ` +
    `prediction market and the pool of candidates on offer is frozen. The lock file is sealed: it cannot be ` +
    `edited afterwards.`);
  w(`2. **Cash-out.** Stakes bought at the previous ballot are valued at the new lock price, and every primary ` +
    `or caucus result recorded since the last lock pays its **delegate dividends**. Your wealth for this ballot ` +
    `is your cash, plus your stakes at the new prices, plus the stipend, plus your dividends.`);
  w(`3. **Pledge window.** You fill in a **Pledge Card**: up to **${league.cards.max_bids}** bids, in order of ` +
    `preference. You post its commitment hash before the commit deadline, then reveal the card after it.`);
  w(`4. **Resolution.** Every reveal is checked against its commitment, and the sealed-bid auction is run. ` +
    `The result is sealed too.`);
  w(`5. **Hold** until the next lock. Prices shown between locks are for display; nothing between locks scores. ` +
    `A contest held while you hold a stake pays that stake, at the next lock after ${chair} records the result.`);
  w();

  /* ---------------------------------------------------------------- calendar */
  w(`## The calendar`);
  w();
  w(`A lock dated a day takes that day's prices: the lock is the end of that day. ` +
    `Every ballot is *proposed* until ${chair} confirms it.`);
  w();
  w(`| # | Ballot | Price lock | Commit by | Reveal by | Status |`);
  w(`|---|---|---|---|---|---|`);
  for (const b of ballots) {
    const closes = b.last_for.length ? ` (last for ${b.last_for.join(", ")})` : "";
    w(`| ${b.ballot} | ${b.label}${closes} | ${b.lock_date} | ${b.commit_deadline.replace("T", " ")} | ` +
      `${b.reveal_deadline.replace("T", " ")} | ${b.status} |`);
  }
  w();
  w(`Each party's last scheduled ballot: ${league.parties.map((x) => `${x} ballot ${lastBallot[x]}`).join(", ")}. ` +
    `A party can close earlier (see *The endgame*).`);
  w();
  w(`Scheduled contests. This is the schedule only: a contest scores once ${chair} records its result ` +
    `(see *Delegate dividends*). A contest marked **early** also pays the **early-state bonus**.`);
  w();
  w(`| Date | Event | Status |`);
  w(`|---|---|---|`);
  for (const e of events) {
    const when = e.date ? `${e.date}${e.date_end ? ` – ${e.date_end}` : ""}` : "TBD";
    w(`| ${when} | ${e.label}${e.early ? " (**early**)" : ""}${e.note ? ` — ${e.note}` : ""} | ${e.status} |`);
  }
  w();

  /* ---------------------------------------------------------------- price */
  const mk = scoring.market;
  const scoringSource = sources.sources[mk.scoring_source];
  const crossSource = sources.sources[mk.crosscheck_source];
  w(`## The reference price`);
  w();
  w(`Prices are probabilities between 0 and 1, from ${scoringSource?.label ?? mk.scoring_source}.`);
  w();
  w(`- Take the daily prices for the **${mk.window_days} days** ending on the lock day, carrying the last ` +
    `price forward over days with no data.`);
  w(`- At least **${mk.min_valid_days}** of those days must have a real price, or the candidate's price is ` +
    `**NA** (unknown) — never zero.`);
  w(`- Drop the **${mk.trim}** highest and **${mk.trim}** lowest day${mk.trim === 1 ? "" : "s"}, average the rest, ` +
    `and round to **${mk.price_precision}**.`);
  w(`- Cross-check: ${crossSource?.label ?? mk.crosscheck_source}. If the two disagree by more than ` +
    `the larger of **${mk.crosscheck_abs}** and **${mk.crosscheck_rel} × the price**, the candidate is flagged ` +
    `for ${chair} to review. A flag never changes a price by itself; a correction is a recorded ruling.` +
    (crossSource && crossSource.status !== "verified" ? ` *(Not yet running: this source's terms are still being checked.)*` : ""));
  w();

  /* ---------------------------------------------------------------- pool */
  const pool = scoring.pool;
  w(`## The pool`);
  w();
  w(`A candidate is on offer at a ballot only if, at the lock:`);
  w();
  w(`- the reference price is at least **${pool.pool_floor}**;`);
  w(`- the market has been listed for at least **${pool.min_listing_age_days} days**;`);
  w(`- the market is active and its spread is at most the larger of **${pool.spread_abs}** and ` +
    `**${pool.spread_rel} × the midpoint**;`);
  w(`- the market has traded at least **${pool.min_volume.toLocaleString("en-US")}** (USD) in lifetime volume;`);
  w(`- the candidate's party is still open.`);
  w();
  w(`Normally one stake is offered per candidate. When a party's field narrows, each of its candidates offers ` +
    `\`max(1, ceil(delegates × ${league.holdings.party_min} ÷ eligible candidates))\` identical stakes, so that ` +
    `every delegate can always meet the holding rules.`);
  w();

  /* ---------------------------------------------------------------- auction */
  const h = league.holdings;
  w(`## Pledge Cards and the auction`);
  w();
  w(`A **stake** is **${ex.lot} contracts** on one candidate. Its **reserve** is ${ex.lot} × the lock price ` +
    `(a ${p(alpha.p_lock)} candidate's reserve is ${f(ex.reserveA)}). Bids are multiples of **${f(ex.tick)}** ` +
    `and must be at least the reserve.`);
  w();
  w(`Each ballot you must end up holding **${h.min}–${h.max} stakes**, with at least **${h.party_min}** from each ` +
    `open party. Your card lists at most **${league.cards.max_bids}** bids in order of preference; the total may ` +
    `exceed your wealth — affordability is checked as stakes are awarded.`);
  w();
  w(`**Sealed bids.** Your card is hashed with a secret salt in your browser. Post the hash (the commitment) ` +
    `before the commit deadline; post the card and salt (the reveal) after it and before the reveal deadline. ` +
    `A reveal posted early is rejected — it would show everyone your card. A missing or non-matching reveal ` +
    `counts as an empty card, and your cash carries over.`);
  w();
  w(`**Resolution.**`);
  w();
  w(`1. *Highest bid first, second price.* Among all valid bids on all unsold stakes, the highest wins. ` +
    `You pay the larger of the reserve and the best bid on that stake from a different delegate, rounded up ` +
    `to the tick — never more than you bid. A bid is valid only if you could still afford the cheapest way to ` +
    `complete your holdings after winning it. Ties go to the bid ranked higher on its card, then to a seeded ` +
    `draw whose seed is built from every commitment and every revealed salt, so no one can steer it. Repeat until no valid bids remain.`);
  w(`2. *Minimum fill at reserve.* A delegate still short of the holding rules is given their highest-ranked ` +
    `remaining card entry that is unsold and affordable, at reserve. Nobody is ever given a candidate they ` +
    `did not list.`);
  w();
  w(`The amount paid above the reserve is the **premium**. Premiums are destroyed — the only money that ` +
    `leaves the league.`);
  w();

  /* ---------------------------------------------------------------- economy */
  const eco = scoring.economy;
  w(`## Wealth`);
  w();
  w(`Everyone starts with **${f(eco.starting_wealth)}**. After each ballot:`);
  w();
  w("```");
  w(`cash        = wealth − prices paid`);
  w(`next wealth = cash × ${eco.cash_carry_rate}`);
  w(`            + Σ ${ex.lot} × (each stake's price at the next lock)`);
  w(`            + ${f(eco.stipend)} stipend`);
  w(`            + delegate dividends credited at the next lock`);
  w("```");
  w();
  w(`A stake's gain is bounded: it can never be worth more than ${f(ex.lot)}. There are no percentage ` +
    `returns: a candidate moving from ${p(EXAMPLE.noise.from)} to ${p(EXAMPLE.noise.to)} is worth ` +
    `${f(ex.noiseGain)}, not "+200%".`);
  w();
  w(`The stipend (${f(eco.stipend)}) is at least twice the price of the cheapest possible stake plus a tick ` +
    `(${f(ex.stipendFloor)}), so nobody can be frozen out.`);
  w();
  w(`Every change to your wealth is a ledger row you can check: \`mark\` (price movement of a stake), ` +
    `\`premium\`, \`cash_carry\`, \`stipend\`, \`dividend\` and \`dividend_adjustment\` (see *Delegate dividends*; ` +
    `an early contest's early-state bonus is part of the same row) ` +
    `and, at the end, \`settlement\`. If a price is NA, your row and your wealth are NA until ${chair} records a ruling.`);
  w();

  /* ---------------------------------------------------------------- example */
  w(`### Worked example`);
  w();
  w(`Fictional candidates, made-up prices; every rule is the configured one.`);
  w();
  w(`You enter a ballot with **${f(ex.w0)}**. At the lock, ${alpha.name} (\`${alpha.id}\`) is ${p(alpha.p_lock)} ` +
    `(reserve ${f(ex.reserveA)}) and ${bravo.name} (\`${bravo.id}\`) is ${p(bravo.p_lock)} (reserve ${f(ex.reserveB)}).`);
  w();
  w(`- You bid ${f(ex.winningBid)} on ${alpha.name}; the best rival bid is ${f(ex.secondBid)}. You win and pay ` +
    `**${f(ex.priceA)}** — a premium of **${f(ex.premiumA)}**.`);
  w(`- You win ${bravo.name} in the minimum fill at reserve: **${f(ex.priceB)}**, no premium.`);
  w(`- Cash left: ${f(ex.w0)} − ${f(ex.priceA)} − ${f(ex.priceB)} = **${f(ex.cash)}**.`);
  w();
  w(`At the next lock ${alpha.name} is ${p(alpha.p_next)} and ${bravo.name} is ${p(bravo.p_next)}:`);
  w();
  w(`- Next wealth = ${f(ex.cash)} × ${eco.cash_carry_rate} + ${f(ex.valueA)} + ${f(ex.valueB)} + ${f(ex.stipend)} ` +
    `= **${f(ex.w1)}**.`);
  w();
  w(`| Ledger row | Value |`);
  w(`|---|---|`);
  w(`| \`mark\` ${alpha.id}: ${ex.lot} × (${p(alpha.p_next)} − ${p(alpha.p_lock)}) | ${signed(ex.markA)} |`);
  w(`| \`mark\` ${bravo.id}: ${ex.lot} × (${p(bravo.p_next)} − ${p(bravo.p_lock)}) | ${signed(ex.markB)} |`);
  w(`| \`premium\` | ${signed(-ex.premiumA)} |`);
  w(`| \`cash_carry\` | ${signed(ex.cashCarry)} |`);
  w(`| \`stipend\` | ${signed(ex.stipend)} |`);
  w(`| **Change** (${f(ex.w1)} − ${f(ex.w0)}) | **${signed(ex.rowsSum)}** |`);
  w();

  /* ---------------------------------------------------------------- dividends */
  const dv = dividendExample(cfg);
  const fd = (n) => `${n < 0 ? "−" : ""}ƒ${Math.abs(n).toFixed(FAVORS_DP)}`;
  const signedD = (n) => (n > 0 ? `+${fd(n)}` : fd(n));
  const num = (n) => n.toLocaleString("en-US");
  const per = (pledged) => roundFavors((dv.lot * dv.payout * EXAMPLE.per_delegates) / pledged);
  const stepName = (n) => (n > dv.finalBallot ? "The Roll Call" : `the ${ballots[n - 1].label} (lock ${ballots[n - 1].lock_date})`);
  const delegates = league.delegates;
  w(`## Delegate dividends`);
  w();
  w(`Primary and caucus results score directly. After each contest ${chair} records the **pledged delegates** ` +
    `each candidate won there, citing a source, and every stake on a candidate held over the contest's date is paid:`);
  w();
  w("```");
  w(`dividend = ${dv.lot} × ${dv.payout} × delegates the candidate won ÷ the party's pledged delegates`);
  w("```");
  w();
  w(`rounded to ${fd(Number(`1e-${FAVORS_DP}`))}. The pledged totals:`);
  w();
  w(`| Party | Pledged delegates | A stake earns per ${EXAMPLE.per_delegates} won | Status |`);
  w(`|---|---|---|---|`);
  for (const party of league.parties) {
    const d = delegates[party];
    w(`| ${party} | ${num(d.pledged)} | ${fd(per(d.pledged))} | ${d.status}${d.note ? ` — ${d.note}` : ""} |`);
  }
  w();
  w(`A candidate who won **every** pledged delegate of their party would pay **${f(dv.sweep)}** per stake across ` +
    `the whole primary season (${dv.lot} × ${dv.payout}), against ${f(dv.settlement)} for the nominee at The Roll Call. ` +
    `Only pledged delegates count; delegates won by anyone outside the pool (uncommitted, say) pay nobody.`);
  w();
  const eb = earlyBonusExample(cfg);
  const earlyEvents = events.filter((e) => e.kind === "contest" && e.early);
  w(`**The early-state bonus.** By that formula a small early state pays pennies, yet the early contests shape the ` +
    `race. So each **early** contest also pays every stake held over it an **early-state bonus**, split by that ` +
    `contest's **own** pledged delegates rather than the party's total:`);
  w();
  w("```");
  w(`early-state bonus = ${eb.lot} × ${eb.bonus} × delegates the candidate won there ÷ the delegates that contest awards`);
  w("```");
  w();
  w(`rounded to ${fd(Number(`1e-${FAVORS_DP}`))} and added to the same dividend: one row per stake and contest, ` +
    `whose details show both parts (the delegate part and the early-state bonus). Sweeping every delegate in one early ` +
    `contest pays **${f(eb.early_sweep)}** per stake (${eb.lot} × ${eb.bonus}), however few delegates the state ` +
    `awards: the bonus does not grow with a state's size, by design. ` +
    `**So delegate dividends pay at most ${f(eb.sweep)} per stake across the season, plus ${f(eb.early_sweep)} for each ` +
    `early contest swept.**`);
  w();
  if (earlyEvents.length) {
    w(`The early contests (marked in the calendar above):`);
    w();
    w(`| Date | Early contest | Party |`);
    w(`|---|---|---|`);
    for (const e of earlyEvents) {
      const when = e.date ? `${e.date}${e.date_end ? ` – ${e.date_end}` : ""}` : "TBD";
      w(`| ${when} | ${e.label} | ${e.party} |`);
    }
    w();
  }
  w(`A result pays the bonus only when ${chair} links it to its early contest in the calendar and records how many ` +
    `pledged delegates the contest awards in all. A result linked to no early contest pays the delegate part only.`);
  w();
  w(`**Who is paid: the stake held on the contest's date.** A lock is the end of its day, after the polls close, so ` +
    `a contest held **on** a lock day belongs to the stakes that lock cashes out. Each stake is paid separately ` +
    `(when a candidate offers two stakes, both holders are paid), and a candidate nobody holds pays nobody.`);
  w();
  w(`| Stakes bought at | Hold the contests dated |`);
  w(`|---|---|`);
  for (const h of holdWindows(ballots, lastBallot)) {
    const open = league.parties.filter((x) => !h.final_for.includes(x));
    const toRollCall = `${h.from} onward, until The Roll Call (held to settlement)`;
    let span;
    if (!h.to) span = toRollCall;
    else if (!h.final_for.length) span = `${h.from} – ${h.to}`;
    else span = `${h.final_for.join(", ")}: ${toRollCall}; ${open.join(", ")}: ${h.from} – ${h.to}`;
    w(`| ${h.label} (lock ${h.lock_date}) | ${span} |`);
  }
  w();
  w(`A contest on or before the ${ballots[0].label}'s lock (${ballots[0].lock_date}) pays nobody: no stakes were ` +
    `held yet. If a party closes early (see *The endgame*), the stakes bought at its final ballot hold every later ` +
    `contest of that party.`);
  w();
  w(`**When it is paid: at the next lock.** A result is credited at the first lock at or after the moment ` +
    `${chair} records it that has seen it (each price lock seals the results recorded by then), and is in your ` +
    `wealth for that ballot's auction. Dividends are paid in **cash**, even on ` +
    `stakes held to The Roll Call, so you can spend them at the next ballot. A result recorded after the season's ` +
    `last lock is credited at The Roll Call. A result committed after a lock waits for the next one, whatever its ` +
    `time stamp, and a result a lock has seen is never edited: an auction that has already run is sealed, and so ` +
    `are the dividends in the wealth it used.`);
  w();
  w(`**A contest decided while a ballot is bid.** A contest after a lock but on or before that ballot's commit ` +
    `deadline (a Saturday after a Friday lock) still pays that ballot's stakes, but its result is known while you ` +
    `bid, at a reserve set before it. The Pledge Card marks it *already decided*, and ${chair} avoids lock weekends ` +
    `with contests on them. Results that look like typos (an unknown candidate id, a date on no scheduled contest, ` +
    `an oversized count) are flagged before the next lock seals them.`);
  w();
  w(`**Corrections.** Delegate counts change as states certify. ${Chair} records a new **revision** of the contest, ` +
    `never an edit of the old one. At the next lock it writes a \`dividend_adjustment\` row worth the new value minus ` +
    `what the stake was already paid. A past ballot is never rewritten, and the adjustment goes to whoever held the ` +
    `stake on the contest's date, even if they no longer hold the candidate. A revision of an early contest that ` +
    `changes how many delegates the contest awards changes the bonus too, and is adjusted the same way. A revision ` +
    `of an early contest recorded without that number (or with more delegates won than it) is corrected the same ` +
    `way: until the corrected revision is credited it pays the delegate dividend only, and the correction adds the ` +
    `early-state bonus at the next lock. Each calendar event is one contest, so its bonus is paid once. A clawback ` +
    `never takes your wealth below the stipend (${f(eco.stipend)}); the part that would is forgiven, and the row says how much.`);
  w();
  w(`Rows are \`bNN:<delegate>:<candidate>:dividend:<contest id>\` (and \`…:dividend_adjustment:…\`), where \`NN\` is ` +
    `the lock that credited it.`);
  w();
  const dvFirst = dv.rows[0];
  const dvRev = dv.contest.revisions;
  w(`### Worked example: a dividend and a correction`);
  w();
  w(`A fictional contest with made-up delegate counts; every rule is the configured one, and the rows below are ` +
    `produced by the scorer's own code.`);
  w();
  w(`You (\`${dv.holder}\`) won a stake on ${alpha.name} (\`${alpha.id}\`) at ${stepName(dv.contest.holding_ballot)}. ` +
    `The *${dv.contest.label}* is held on **${dv.contest.date}**, inside that stake's hold window. ${alpha.name} wins ` +
    `**${dvRev[0].delegates[alpha.id]}** of the party's ${num(dv.pledged)} pledged delegates and ${EXAMPLE.charlie.name} ` +
    `(\`${EXAMPLE.charlie.id}\`) wins ${dvRev[0].delegates[EXAMPLE.charlie.id]}; nobody holds ${EXAMPLE.charlie.name}, ` +
    `so those delegates pay nobody.`);
  w();
  w(`- ${Chair} records the result at ${dvRev[0].recorded_at.replace("T", " ")}. It is credited at ` +
    `${stepName(dvRev[0].credit)}: ${dv.lot} × ${dv.payout} × ${dvRev[0].delegates[alpha.id]} ÷ ${num(dv.pledged)} = ` +
    `**${fd(dvFirst.inputs.value)}**.`);
  w(`- On certification ${alpha.name}'s count becomes ${dvRev[1].delegates[alpha.id]}. ${Chair} records a revision at ` +
    `${dvRev[1].recorded_at.replace("T", " ")}, after that lock, so it is credited at ${stepName(dvRev[1].credit)}: ` +
    `${dv.lot} × ${dv.payout} × ${dvRev[1].delegates[alpha.id]} ÷ ${num(dv.pledged)} = ${fd(dv.rows.at(-1).inputs.value)}, ` +
    `minus the ${fd(dv.rows.at(-1).inputs.credited_before)} already paid = **${signedD(dv.rows.at(-1).value)}**.`);
  w();
  w(`| Ledger row | Value |`);
  w(`|---|---|`);
  for (const r of dv.rows) w(`| \`${r.id}\` | ${signedD(r.value)} |`);
  w(`| **Total** for this stake and contest | **${fd(dv.total)}** |`);
  w();
  const ebRow = eb.rows[0];
  const ebRev = eb.contest.revisions[0];
  const ebStep = (n) => (n > eb.finalBallot ? "The Roll Call" : `the ${ballots[n - 1].label} (lock ${ballots[n - 1].lock_date})`);
  w(`### Worked example: the early-state bonus`);
  w();
  w(`A fictional early contest with made-up delegate counts; every rule is the configured one, and the row below is ` +
    `produced by the scorer's own code.`);
  w();
  w(`You (\`${eb.holder}\`) won a stake on ${alpha.name} (\`${alpha.id}\`) at ${ebStep(eb.contest.holding_ballot)}. ` +
    `The *${eb.contest.label}*, an early contest, is held on **${eb.contest.date}** and awards **${eb.contest_delegates}** ` +
    `pledged delegates. ${alpha.name} wins **${eb.won}** of them, and ${chair} records the result at ` +
    `${ebRev.recorded_at.replace("T", " ")}, with the contest's ${eb.contest_delegates} delegates. It is credited at ` +
    `${ebStep(ebRev.credit)}:`);
  w();
  w(`- Delegate part: ${eb.lot} × ${eb.payout} × ${eb.won} ÷ ${num(eb.pledged)} = **${fd(ebRow.inputs.delegate_component)}**.`);
  w(`- Early-state bonus: ${eb.lot} × ${eb.bonus} × ${eb.won} ÷ ${eb.contest_delegates} = **${fd(ebRow.inputs.early_component)}**.`);
  w();
  w(`| Ledger row | Delegate part | Early-state bonus | Value |`);
  w(`|---|---|---|---|`);
  for (const r of eb.rows)
    w(`| \`${r.id}\` | ${fd(r.inputs.delegate_component)} | ${fd(r.inputs.early_component)} | ${signedD(r.value)} |`);
  w(`| **Total** for this stake and contest | | | **${fd(eb.total)}** |`);
  w();
  w(`Without the bonus the same result would pay only ${fd(ebRow.inputs.delegate_component)}. Had ${alpha.name} swept ` +
    `all ${eb.contest_delegates} delegates, the bonus would have been ${f(eb.early_sweep)}, its most for one contest.`);
  w();

  /* ---------------------------------------------------------------- endgame */
  const end = scoring.endgame;
  w(`## The endgame`);
  w();
  w(`A party **closes** at the first lock where any candidate is at **${end.presumptive_threshold}** or above, ` +
    `or at its last scheduled ballot, whichever comes first. Stakes bought at a party's final ballot are not ` +
    `cashed out: they are **held to The Roll Call**, and they keep earning delegate dividends from every later contest ` +
    `of their party. After a party closes, only the open party's minimum applies.`);
  w();
  w(`**The Roll Call.** When each nominee is formally nominated and accepts, ${chair} records it, citing a ` +
    `source. The nominee's stakes pay **${f(ex.settlement)}** each (${ex.lot} × ${end.settlement_payout}); every ` +
    `other candidate in that party pays ${f(0)}. No stipend after the final ballot.`);
  w();
  w(`**Final score** = cash + settled stakes + all delegate dividends, once both parties have settled. Dividends ` +
    `credited at a lock are already in your cash; those credited at The Roll Call are added there. The winner takes ` +
    `**The Gavel**. Tiebreaks: smaller total premiums paid, then the best single-ballot gain (dividends included), ` +
    `then a seeded draw by delegate id.`);
  w();

  /* ---------------------------------------------------------------- awards */
  const aw = scoring.awards;
  w(`## Awards`);
  w();
  w(`Awarded after every ballot and again for the season, each citing the ledger rows behind it. Ties share an award; ` +
    `an award nobody earned is left empty.`);
  w();
  w(`- **Kingmaker**: the biggest gain on a single stake (its value at the next lock, or at The Roll Call, plus its delegate ` +
    `dividends, minus the price paid).`);
  w(`- **Buyer's Remorse**: the largest premium paid on a stake whose price then fell.`);
  w(`- **Dark Horse**: the best gain (dividends included) on a stake whose reserve was under ${f(scoring.auction.lot_contracts * aw.dark_horse_reserve_share)} ` +
    `(${aw.dark_horse_reserve_share} of a full stake).`);
  w(`- **Floor Fight**: the candidate with the most competing bids, if at least ${aw.floor_fight_min_bids}.`);
  w(`- **The Gavel**: the season's winner, after The Roll Call.`);
  w();

  /* ---------------------------------------------------------------- news */
  const news = scoring.news;
  w(`## The Wire and the Floor Report (never scored)`);
  w();
  w(`The market already prices the news, so news never scores. **The Wire** collects coverage of each pooled ` +
    `candidate, collapses republished stories into one, and tags each with one of: ${news.tags.map((t) => `\`${t}\``).join(", ")}. ` +
    `When a held candidate moves by **${news.why_moved_threshold}** or more over ${news.why_moved_window_days} days, ` +
    `the top ${news.why_moved_top_clusters} stories from that window are shown as context, not cause.`);
  w();
  w(`**Contest results are not news.** The pledged delegates a candidate won are a recorded fact, entered by ` +
    `${chair} with a cited source, and they score only as delegate dividends. Nothing on The Wire or in the Floor ` +
    `Report creates, changes or delays a dividend.`);
  w();
  w(`**The Floor Report** is a weekly note (${scoring.briefing.weekly_words.min}–${scoring.briefing.weekly_words.max} ` +
    `words) about the delegates' decisions, never about real people beyond what the sources report. Every figure ` +
    `in it cites a ledger or ballot row; if it cannot, it is not published that week.`);
  w();

  /* ---------------------------------------------------------------- sources */
  w(`## Sources`);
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
  w(`## Rulings and sealed records`);
  w();
  w(`Price locks and ballot results are **sealed** when written: each has a hash beside it, and any later ` +
    `edit fails the league's checks. A correction is never an edit. ${Chair} records a **ruling** in ` +
    `\`league/overrides.yml\`, keyed by ballot and citing a source, and the scorer applies it on top every ` +
    `time it runs — so re-scoring a ballot never silently reverses a ruling.`);
  w();
  w(`A ruling on a **lock price** (for example after a cross-check flag) also sets that candidate's reserve ` +
    `for that ballot's auction, but only if it is recorded before the **commit deadline**: the Pledge Card shows the ruled ` +
    `reserve, and a ruling made after cards are sealed corrects the mark at that lock but never moves the auction's reserves.`);
  w();
  w(`To **appeal**, open the Appeal form and cite the ledger row: \`bNN:<delegate>:<candidate or _>:<kind>\` ` +
    `(for example \`b03:m4:${alpha.id}:mark\`); a dividend row also carries its contest id. Every row is listed on ` +
    `The Record. A wrong delegate count (including how many delegates an early contest awards) is not a ruling: ` +
    `${chair} records a new revision of the contest, and the next lock pays the difference.`);
  w();

  /* ---------------------------------------------------------------- where */
  w(`## Where things are`);
  w();
  w(`- **The Floor**: the leaderboard, the price board (mark now, mark at the lock, change, owners, badges) and the calendar.`);
  w(`- **The Wire**: news by candidate, for context only.`);
  w(`- **The Floor Report**: the weekly archive.`);
  w(`- **The Record**: every sealed ballot result with its audit lines, every ledger row, every ruling.`);
  w(`- **The Pledge Card**: build and seal your card, sign in with an email link, and submit the commitment (before the ` +
    `commit deadline) and later the reveal (between the deadlines) to the league. If the league server is switched off ` +
    `or unreachable, send the blocks the page shows to the Chair, who files them for you; the last submission counts.`);
  w();

  return L.join("\n");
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

  log.heading("Rulebook");
  log.ok(`${relative(out)} (${md.split("\n").length} lines, ${sha256(md).slice(0, 12)})`);
}

if (process.argv[1]?.endsWith("99_build_rulebook.mjs")) {
  main();
}
