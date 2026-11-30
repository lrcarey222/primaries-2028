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
import { buildBallots, buildEvents, lastBallotByParty } from "../lib/calendar.js";

/* Illustrative inputs for the worked example. These are NOT rules and NOT
   measurements — two fictional candidates, Zara Alpha (D-ZZALPHA) and Zeke Bravo
   (R-ZZBRAVO), with made-up prices. Every rule applied to them comes from config. */
export const EXAMPLE = Object.freeze({
  alpha: { id: "D-ZZALPHA", name: "Zara Alpha", p_lock: 0.22, p_next: 0.25 },
  bravo: { id: "R-ZZBRAVO", name: "Zeke Bravo", p_lock: 0.09, p_next: 0.06 },
  // Alpha is won in pass 1 against a rival bid this many ticks above reserve,
  // with a winning bid further above; Bravo is filled at reserve in pass 2.
  second_bid_ticks: 15,
  winning_bid_ticks: 25,
  noise: { from: 0.001, to: 0.003 },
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
  w(`2. **Cash-out.** Stakes bought at the previous ballot are valued at the new lock price. Your wealth for ` +
    `this ballot is your cash, plus your stakes at the new prices, plus the stipend.`);
  w(`3. **Pledge window.** You fill in a **Pledge Card**: up to **${league.cards.max_bids}** bids, in order of ` +
    `preference. You post its commitment hash before the commit deadline, then reveal the card after it.`);
  w(`4. **Resolution.** Every reveal is checked against its commitment, and the sealed-bid auction is run. ` +
    `The result is sealed too.`);
  w(`5. **Hold** until the next lock. Prices shown between locks are for display; nothing between locks scores.`);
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
  w(`Contests, for context only (they never score):`);
  w();
  w(`| Date | Event | Status |`);
  w(`|---|---|---|`);
  for (const e of events) {
    const when = e.date ? `${e.date}${e.date_end ? ` – ${e.date_end}` : ""}` : "TBD";
    w(`| ${when} | ${e.label}${e.note ? ` — ${e.note}` : ""} | ${e.status} |`);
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
    `\`premium\`, \`cash_carry\`, \`stipend\` and, at the end, \`settlement\`. If a price is NA, your row and ` +
    `your wealth are NA until ${chair} records a ruling.`);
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

  /* ---------------------------------------------------------------- endgame */
  const end = scoring.endgame;
  w(`## The endgame`);
  w();
  w(`A party **closes** at the first lock where any candidate is at **${end.presumptive_threshold}** or above, ` +
    `or at its last scheduled ballot, whichever comes first. Stakes bought at a party's final ballot are not ` +
    `cashed out: they are **held to The Roll Call**. After a party closes, only the open party's minimum applies.`);
  w();
  w(`**The Roll Call.** When each nominee is formally nominated and accepts, ${chair} records it, citing a ` +
    `source. The nominee's stakes pay **${f(ex.settlement)}** each (${ex.lot} × ${end.settlement_payout}); every ` +
    `other candidate in that party pays ${f(0)}. No stipend after the final ballot.`);
  w();
  w(`**Final score** = cash + settled stakes, once both parties have settled. The winner takes **The Gavel**. ` +
    `Tiebreaks: smaller total premiums paid, then the best single-ballot gain, then a seeded draw by delegate id.`);
  w();

  /* ---------------------------------------------------------------- awards */
  const aw = scoring.awards;
  w(`## Awards`);
  w();
  w(`Awarded after every ballot and again for the season, each citing the ledger rows behind it. Ties share an award; ` +
    `an award nobody earned is left empty.`);
  w();
  w(`- **Kingmaker**: the biggest gain on a single stake (its value at the next lock, or at The Roll Call, minus the price paid).`);
  w(`- **Buyer's Remorse**: the largest premium paid on a stake whose price then fell.`);
  w(`- **Dark Horse**: the best gain on a stake whose reserve was under ${f(scoring.auction.lot_contracts * aw.dark_horse_reserve_share)} ` +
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
    `(for example \`b03:m4:${alpha.id}:mark\`). Every row is listed on The Record.`);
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
