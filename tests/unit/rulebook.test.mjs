/* GUARDRAIL 10 — the generated rulebook (docs/design.md section 18.10).
   docs/rulebook.md is a ONE-PAGE rules sheet a casual player reads in two
   minutes, followed by an appendix for the curious. Every number is read from
   config and every worked example is computed by the scorer's own code; these
   tests check the page length, the numbers it quotes, and the examples against
   independent recomputations. The delegate-dividend examples are checked in
   rulebook-dividends.test.mjs; freshness in generated-fresh.test.mjs. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { loadConfigs, readTextIfExists, paths } from "../../scripts/lib/io.js";
import {
  renderRulebook, rulesSheet, countWords, APPENDIX_HEADING, EXAMPLE, precisionWords,
  moveExample, matchupExample, minBidExample, maxBidExample, waiverExample, waiverLock, settlementExample,
} from "../../scripts/99_build_rulebook.mjs";
import { rosterLegal } from "../../lib/rosters.js";
import { FAIL_REASONS } from "../../lib/waivers.js";
import { TRADE_FAIL_REASONS } from "../../lib/trades.js";
import { buildWeeks, buildEvents, draftWindow, tradeDeadlineLock } from "../../lib/calendar.js";
import { movePoints, roundPoints, formatPoints, opponentPrecision } from "../../lib/points.js";

const cfg = loadConfigs();
const md = renderRulebook(cfg);
const sheet = rulesSheet(md);
const pr = cfg.scoring.points.precision;
const pts = (n) => formatPoints(n, pr);
const section = (text, name) => text.split(`## ${name}\n`)[1].split("\n## ")[0];
const rulesOf = (c) => ({ max: c.league.roster.max, min_per_party: c.league.roster.min_per_party, parties: [...c.league.parties] });

/** The minimum bid, recomputed here from the decisions' formula (not lib/auction_draft.js):
    max(floor, ceil(fraction x P x budget)), in whole price-grid ticks (2026-12-08). */
function expectedMinBid(p, c = cfg) {
  const { budget, min_bid_floor: floor, min_bid_fraction: fraction } = c.scoring.draft;
  const ticks = Math.round(1 / c.scoring.market.price_precision);
  return Math.max(floor, Math.ceil((Math.round(p * ticks) * Math.round(fraction * budget * ticks)) / (ticks * ticks) - 1e-9));
}
const grouped = (n) => n.toLocaleString("en-US");
const percent = (f) => `${Math.round(f * 100)}%`;

/* ------------------------------------------------------------ one page */

test("the rules fit on one page: the sheet before the appendix is within rulebook.max_words", () => {
  const limit = cfg.scoring.rulebook.max_words;
  assert.ok(Number.isInteger(limit) && limit > 0, "config/scoring.yml rulebook.max_words");
  const words = countWords(sheet);
  assert.ok(words <= limit, `the one-page rules run to ${words} words, over ${limit}`);
  assert.ok(words > limit / 4, `suspiciously short (${words} words): did the sheet lose its sections?`); // a real sheet, not a stub
  assert.ok(md.includes(APPENDIX_HEADING), "the appendix follows the sheet");
  assert.ok(md.length > sheet.length * 2, "the detail lives in the appendix, not on the page");
});

test("the one-page sheet has every section a player needs, in order", () => {
  const sections = ["The pitch", "The draft: an auction", "Your roster", "Points", "Waivers (FAAB)", "Trades", "Head-to-head bonus",
    "Delegate dividends and the early-state bonus", "End of the season", "Key dates"];
  let from = 0;
  for (const s of sections) {
    const at = sheet.indexOf(`## ${s}\n`, from);
    assert.ok(at >= 0, `section "${s}" missing or out of order`);
    from = at;
  }
  // The pitch is six lines.
  const pitch = section(sheet, "The pitch");
  assert.equal(pitch.split("\n").filter((l) => l.startsWith("- ")).length, 6, "a six-line pitch");
});

test("countWords counts words, not markup, comments or table rules", () => {
  assert.equal(countWords("# Title\n\n<!-- not counted at all -->\n\n**Bold** `code` text."), 4);
  assert.equal(countWords("| a | b |\n|---|---|\n| 1 | 2 |"), 4);
  assert.equal(countWords("100 × 0.5 ÷ 3,949 — +2.4"), 4, "symbols alone are not words");
  assert.equal(rulesSheet(`one\n${APPENDIX_HEADING}\ntwo`), "one\n");
});

/* ------------------------------------------------------------ numbers from config */

test("the sheet quotes the configured numbers", () => {
  const { scoring, league } = cfg;
  const has = (s, what) => assert.ok(sheet.includes(s), `${what}: expected "${s}" on the one-page sheet`);
  has(`**$${scoring.draft.budget}**`, "the draft budget");
  has(`at least **$${scoring.draft.min_bid_floor}**`, "the minimum-bid floor");
  has(`**Up to ${league.roster.max} candidates**`, "the roster size");
  has(`**At least ${league.roster.min_per_party} Democrat and ${league.roster.min_per_party} Republican** at all times`, "one of each party");
  has(`up to ${scoring.trades.max_per_side} a side`, "the trade cap");
  has(`**${pts(scoring.h2h.win_bonus)}**`, "the head-to-head bonus");
  has(`a tie: ${pts(roundPoints(scoring.h2h.win_bonus / 2, pr))} each`, "the tie split");
  has(`${league.teams.min}–${league.teams.max} teams, planned around ${league.teams.expected}`, "the league size");
  has(`${grouped(scoring.points.scale)} × its weekly price change, in whole points`, "the points scale");
  has(`${grouped(scoring.points.scale)} × ${scoring.results.delegate_payout} × delegates won`, "the dividend formula");
  has(`${grouped(scoring.points.scale)} × ${scoring.results.early_state_bonus} × delegates won`, "the early-state bonus formula");
  has("a candidate for dollars alone is fine", "a FAAB-only trade side (2026-12-08)");
  has(`by ${league.calendar.lock_weekday.charAt(0).toUpperCase()}${league.calendar.lock_weekday.slice(1)} ${league.calendar.weeks.claim_time}`, "the claim deadline");
  has(`${scoring.market.window_days}-day trimmed mean`, "the price window");
  const weeks = buildWeeks(league.calendar);
  has(weeks[0].lock_date, "lock 0");
  has(weeks[1].lock_date, "the week 1 lock");
  has(`Trade deadline: the ${tradeDeadlineLock(weeks).lock_date} lock`, "the trade deadline");
  const draft = draftWindow(league.calendar);
  for (const d of [draft.pool_lock_date, draft.signup_deadline.replace("T", " "), draft.held_by.replace("T", " ")]) has(d, "a draft date");
  for (const e of buildEvents(league.calendar).filter((x) => x.kind === "convention")) has(e.label, "a convention");
  const { nominee, others } = scoring.endgame.settlement_prices;
  has(`price becomes ${nominee.toFixed(3)} and every rival's ${others.toFixed(3)}`, "the settlement prices");
});

test("the sheet explains the auction in a few lines: budget, minimum bid, nomination order, passing, leftover money", () => {
  const draft = section(sheet, "The draft: an auction");
  assert.match(draft, /teams take turns to \*\*nominate\*\* a candidate/);
  assert.match(draft, /bids up in whole dollars and the highest bid buys/);
  assert.match(draft, /nomination order is random and snakes: first to last, then back/);
  const [contender] = EXAMPLE.min_bids;
  assert.ok(draft.includes(`${percent(cfg.scoring.draft.min_bid_fraction)} of the price × $${cfg.scoring.draft.budget}, rounded up, at least **$${cfg.scoring.draft.min_bid_floor}** ` +
    `(${contender.toFixed(3)} opens at $${expectedMinBid(contender)})`), "the minimum bid, with an example");
  assert.match(draft, /Keep enough to buy one of each party; the board shows your maximum bid/);
  assert.match(draft, /Once you hold both parties you may pass; when every team passes in turn, the draft ends/);
  assert.match(draft, /\*\*Unspent money is your season's waiver budget\.\*\*/);
  const bullets = draft.split("\n").filter((l) => l.startsWith("- "));
  assert.equal(bullets.length, 4, "four short lines under the auction");
  // The waiver bid floor is on the page too.
  assert.match(section(sheet, "Waivers (FAAB)"), /bidding at least its \*\*minimum bid at that lock\*\*/);
  assert.match(section(sheet, "Waivers (FAAB)"), /A full roster must name a drop/);
});

test("the draft-sheet note is on the sheet and in the appendix, word for word from config", () => {
  const note = cfg.scoring.draft.note;
  assert.ok(typeof note === "string" && note.length > 0, "config/scoring.yml draft.note");
  assert.ok(section(sheet, "The draft: an auction").includes(`**Draft-sheet note:** *${note}*`), "on the one-page sheet");
  assert.ok(md.slice(sheet.length).includes(`*${note}*`), "and in the appendix");
  const changed = structuredClone(cfg);
  changed.scoring.draft.note = "A neutral note (fictional).";
  assert.ok(rulesSheet(renderRulebook(changed)).includes("*A neutral note (fictional).*"));
});

test("the roster section: up to roster.max, each party at least roster.min_per_party, and the house rule", () => {
  const roster = section(sheet, "Your roster");
  const bullets = roster.split("\n").filter((l) => l.startsWith("- "));
  assert.equal(bullets.length, 2, "two lines: the size, then the party rule");
  assert.ok(bullets[0].includes(`**Up to ${cfg.league.roster.max} candidates**; every one scores every week`));
  assert.ok(bullets[1].includes("1 Democrat and 1 Republican"));
  const house = roster.split("\n").find((l) => l.startsWith("**House rule:**"));
  assert.ok(house, "the house rule is on the one-page sheet");
  assert.match(house, /don't trade on Polymarket to move your own candidates' prices/);
  assert.ok(house.includes(`${cfg.scoring.market.window_days}-day trimmed mean blunts one-day spikes`), "the window from config");
  assert.match(md, /\*\*House rule\.\*\* Do not trade on Polymarket to move your own candidates' prices, or a free agent's minimum bid/,
    "and spelled out in the appendix");
});

test("changing a config value changes the rulebook", () => {
  const bumped = structuredClone(cfg);
  bumped.scoring.h2h.win_bonus = 300;
  bumped.scoring.draft.min_bid_fraction = 0.5;
  bumped.scoring.draft.budget = 200;
  bumped.scoring.draft.min_bid_floor = 2;
  bumped.league.roster.max = 6;
  bumped.league.roster.min_per_party = 2;
  bumped.scoring.trades.max_per_side = 3;
  const out = rulesSheet(renderRulebook(bumped));
  assert.ok(out.includes("**+300**") && out.includes("a tie: +150 each"), "the new bonus and its split");
  assert.ok(out.includes("50% of the price × $200"), "the new minimum-bid fraction");
  assert.ok(out.includes("**$200**"), "the new budget");
  assert.ok(out.includes(`at least **$2** (${EXAMPLE.min_bids[0].toFixed(3)} opens at $${expectedMinBid(EXAMPLE.min_bids[0], bumped)})`), "the new minimum bid");
  assert.ok(out.includes("**Up to 6 candidates**"), "the new roster size");
  assert.ok(out.includes("**At least 2 Democrats and 2 Republicans**"), "the new party minimum");
  assert.ok(out.includes("up to 3 a side"), "the new trade cap");
  const rescaled = structuredClone(cfg);
  rescaled.scoring.points.scale = 1000;
  assert.equal(moveExample(rescaled).rows[0].value, movePoints(EXAMPLE.week.roster[0].open, EXAMPLE.week.roster[0].close, rescaled.scoring.points));
  assert.notEqual(renderRulebook(rescaled), md);
});

/* ------------------------------------------------------------ vocabulary and fixtures */

test("the redraft vocabulary is gone from the rules (design section 1)", () => {
  const retired = /Favors|ƒ|Pledge Card|\bballots?\b|\bstakes?\b|\breserves?\b|\bpremiums?\b|\bstipends?\b|Roll Call|\bwealth\b|\bcommit(ment)?s?\b|\breveals?\b|\blots?\b/i;
  const offenders = md.split("\n").filter((l) => retired.test(l.replace(/<!--[\s\S]*?-->/g, "")));
  assert.deepEqual(offenders, []);
});

test("the snake draft and the roster slots are gone from the rules (the 2026-12-07 decision)", () => {
  const gone = /\bslots?\b|\bFLEX\b|\bswaps?\b|party-slot|party_slot|\bautopick\b|snake draft|\brounds\b|faab_budget|\$0 allowed/i;
  const offenders = md.split("\n").filter((l) => gone.test(l));
  assert.deepEqual(offenders, []);
  assert.ok(!/1%\+/.test(md), "no entry price floor");
});

test("the rulebook names no blocked source and uses fictional candidates only", () => {
  for (const [id, src] of Object.entries(cfg.sources.sources)) {
    if (src.status === "blocked") assert.ok(!md.includes(src.label), `rulebook advertises blocked source ${id}`);
  }
  const ids = md.match(/\b[DR]-[A-Z]{3,}\b/g) ?? [];
  assert.ok(ids.length > 0);
  for (const id of ids) assert.match(id, /^[DR]-ZZ/, `${id} is not a fictional ZZ id`);
});

/* ------------------------------------------------------------ worked examples */

test("the move example: each row is points.scale (10,000) x the price change, and the week score is their sum", () => {
  const mv = moveExample(cfg);
  assert.equal(mv.rows.length, EXAMPLE.week.roster.length);
  let total = 0;
  for (const [i, r] of mv.rows.entries()) {
    const x = EXAMPLE.week.roster[i];
    const expected = roundPoints(cfg.scoring.points.scale * (x.close - x.open), pr);
    assert.equal(r.value, expected, x.candidate);
    assert.equal(r.kind, "move");
    total += expected;
    assert.ok(md.includes(`| \`${x.candidate}\` | ${x.open.toFixed(3)} | ${x.close.toFixed(3)} | ${pts(expected)} |`), `${x.candidate} row`);
  }
  assert.equal(mv.score, roundPoints(total, pr));
  assert.ok(md.includes(`**${pts(mv.score)}**`), "the week score");
  // The pitch's example is the same arithmetic.
  assert.equal(movePoints(EXAMPLE.up.from, EXAMPLE.up.to, cfg.scoring.points), mv.rows[0].value);
  assert.ok(sheet.includes(`scores **${pts(mv.rows[0].value)} points**`));
});

test("the minimum-bid examples match the decision's formula: max($1, ceil(0.75 x price x $100))", () => {
  const rows = minBidExample(cfg);
  assert.deepEqual(rows.map((r) => r.min_bid), EXAMPLE.min_bids.map((p) => expectedMinBid(p)));
  // The Chair's own figures at the defaults (2026-12-08; design section 4): a 20% candidate opens at $15.
  assert.deepEqual(rows.map((r) => [r.p, r.min_bid]), [[0.2, 15], [0.216, 17], [0.004, 1]]);
  for (const r of rows) assert.ok(md.includes(`| ${r.p.toFixed(3)} | $${r.min_bid} |`), `${r.p} in the table`);
  assert.ok(md.includes(`minimum bid = max($${cfg.scoring.draft.min_bid_floor}, ceil(${cfg.scoring.draft.min_bid_fraction} × price × $${cfg.scoring.draft.budget}))`), "the formula");
  assert.ok(sheet.includes("(0.200 opens at $15)"), "the sheet's example is the Chair's");
});

test("the maximum-bid example: with W teams lacking the party, a team keeps back the dearest of its W cheapest minimum bids", () => {
  const mb = maxBidExample(cfg);
  const X = EXAMPLE.max_bid;
  const rules = rulesOf(cfg);
  const lacks = rules.parties.filter((p) => !X.roster.some((c) => c.startsWith(`${p}-`)));
  assert.deepEqual(lacks, ["R"], "the example team has no Republican");
  const W = 1 + Object.values(X.others).filter((r) => !r.some((c) => c.startsWith("R-"))).length;
  assert.equal(W, 2, "one other team lacks a Republican too");
  for (const r of mb.rows) {
    const fills = lacks.includes(r.party);
    const others = Object.entries(X.available).filter(([id]) => id !== r.candidate && lacks.includes(id.split("-")[0]) && id.split("-")[0] !== r.party);
    const keep = fills ? 0 : others.map(([, p]) => expectedMinBid(p)).sort((a, b) => a - b)[W - 1];
    assert.equal(r.set_aside, keep, `${r.candidate}: kept back`);
    assert.equal(r.max, X.cash - keep, `${r.candidate}: maximum bid`);
    assert.equal(r.reason, null);
    assert.ok(md.includes(`| \`${r.candidate}\` | $${expectedMinBid(X.available[r.candidate])} | $${keep} | $${X.cash - keep} |`), `${r.candidate} row`);
  }
  assert.ok(mb.rows.some((r) => r.set_aside > 0) && mb.rows.some((r) => r.set_aside === 0), "one bid keeps money back, one does not");
});

test("the appendix states the draft's legality rules, the end and the absent-manager rule", () => {
  const draft = md.split("### The auction draft\n")[1].split("\n### ")[0];
  assert.match(draft, /\*\*snake\*\* through it: first to last, then last to first/);
  assert.match(draft, /first to bid an amount wins a tie/);
  assert.match(draft, /A full team cannot bid/);
  assert.match(draft, /too few places for the parties it still lacks/);
  assert.match(draft, /W cheapest minimum bids stay for them, candidates at the same price counted together/);
  assert.match(draft, /those teams need W of the party between them \(this team included\), the team keeps back the dearest of the party's W cheapest minimum bids/,
    "the set-aside counts every team still lacking the party (2026-12-08)");
  assert.match(draft, /a team still lacking a party may not pass/);
  assert.match(draft, /\*\*The draft ends\*\* when every team has passed or been skipped since the last sale/);
  assert.match(draft, /\*\*Absent manager:\*\*/);
  assert.match(draft, /What it does not spend is its season FAAB/);
  assert.match(draft, /`league\/draft.yml`, exported by the auction board/);
});

test("the matchup example: the higher score earns the bonus, a tie splits it, the bye plays the median", () => {
  const mx = matchupExample(cfg);
  const bonus = cfg.scoring.h2h.win_bonus;
  const by = Object.fromEntries(mx.rows.map((r) => [r.team, r]));
  const teams = [...EXAMPLE.matchups.pairs.flat(), EXAMPLE.matchups.bye];
  assert.deepEqual(Object.keys(by).sort(), [...teams].sort(), "one row per team, every week");
  for (const [a, b] of EXAMPLE.matchups.pairs) {
    const sa = mx.scores[a];
    const sb = mx.scores[b];
    if (sa === sb) {
      assert.equal(by[a].value, roundPoints(bonus / 2, pr));
      assert.equal(by[b].value, roundPoints(bonus / 2, pr));
    } else {
      const [win, lose] = sa > sb ? [a, b] : [b, a];
      assert.equal(by[win].value, bonus);
      assert.equal(by[lose].value, 0);
    }
  }
  const results = new Set(mx.rows.map((r) => r.inputs.result));
  for (const r of ["win", "tie", "loss"]) assert.ok(results.has(r), `the example shows a ${r}`);
  const bye = by[EXAMPLE.matchups.bye];
  assert.equal(bye.inputs.opponent, "median");
  const others = teams.filter((t) => t !== EXAMPLE.matchups.bye).map((t) => mx.scores[t]).sort((x, y) => x - y);
  const median = (others[others.length / 2 - 1] + others[others.length / 2]) / 2;
  // The median is compared (and shown) exactly, on the half-precision grid: never rounded into a tie.
  assert.equal(bye.inputs.opponent_score, roundPoints(median, pr / 2));
  assert.ok(md.includes(`| ${formatPoints(median, opponentPrecision(median, pr))} | ${bye.inputs.result} |`), "the median shows unrounded");
  for (const r of mx.rows) assert.ok(md.includes(`| ${r.team} | ${pts(r.inputs.score)} |`), `${r.team} row`);
});

test("the rounding grid reads as words: 'a tie (equal to the whole point)' at precision 1, never 'equal to the 1'", () => {
  assert.equal(precisionWords(1), "the whole point");
  assert.equal(precisionWords(0.1), "the nearest 0.1");
  const bonus = cfg.scoring.h2h.win_bonus;
  assert.ok(md.includes(`**${pts(bonus)}**; a tie (equal to ${precisionWords(pr)}) splits it (${pts(roundPoints(bonus / 2, pr))} each)`));
  assert.doesNotMatch(md, /equal to the 1\b|rounded to 1\b/);
  const tenth = structuredClone(cfg);
  tenth.scoring.points.precision = 0.1;
  tenth.scoring.h2h.win_bonus = 2.6;
  assert.match(renderRulebook(tenth), /a tie \(equal to the nearest 0\.1\) splits it/);
});

test("the waiver example: FAAB order, the minimum bid, every outcome explained, and FAAB conserved", () => {
  const wv = waiverExample(cfg);
  const X = EXAMPLE.waivers;
  const flat = X.claims.flatMap((d) => d.claims.map((c) => ({ team: d.team, ...c })));
  assert.equal(wv.results.length, flat.length, "every claim is tried once");
  // Bids never increase down the order; equal bids go to the team lower in the standings.
  for (let i = 1; i < wv.results.length; i++) {
    const [a, b] = [wv.results[i - 1], wv.results[i]];
    assert.ok(a.bid >= b.bid, "highest bid first");
    if (a.bid === b.bid && a.team !== b.team) assert.ok(X.standings.indexOf(a.team) > X.standings.indexOf(b.team), "lower in the standings first");
  }
  // Each claim's minimum is the add's price at the lock through the formula; no bid below it wins.
  for (const r of wv.results) {
    assert.equal(r.min_bid, expectedMinBid(X.free_agents[r.add]), `${r.id}: the add's minimum bid`);
    if (r.status === "won") assert.ok(r.bid >= r.min_bid, `${r.id} won at or above the minimum`);
    if (r.bid < r.min_bid) assert.equal(r.reason, "below_minimum");
  }
  const reasons = new Set(wv.results.filter((r) => r.status === "failed").map((r) => r.reason));
  for (const r of ["taken", "drop_gone", "below_minimum", "party_minimum", "roster_full"])
    assert.ok(reasons.has(r), `the example shows a claim failing ${r}`);
  for (const r of reasons) assert.ok(FAIL_REASONS.includes(r));
  const full = wv.results.find((r) => r.reason === "roster_full");
  assert.equal(X.rosters[full.team].length, cfg.league.roster.max, "roster_full: a full team named no drop");
  assert.equal(full.drop, null);
  assert.ok(wv.results.some((r) => r.status === "won" && r.drop === null), "a team with room adds without a drop");
  const paid = wv.results.filter((r) => r.status === "won").reduce((s, r) => s + r.bid, 0);
  const before = Object.values(X.faab).reduce((s, n) => s + n, 0);
  const after = Object.values(wv.faab).reduce((s, n) => s + n, 0);
  assert.equal(before - paid, after, "pay what you bid");
  const rules = rulesOf(cfg);
  for (const [team, list] of Object.entries(wv.rosters)) assert.ok(rosterLegal(list, rules).ok, `${team} legal after the run`);
  for (const r of wv.results)
    assert.ok(md.includes(`| ${r.rank} | ${r.team} | \`${r.add}\` | ${r.drop ? `\`${r.drop}\`` : "—"} | $${r.bid} | $${r.min_bid} |`), `claim ${r.id} in the table`);
  assert.ok(md.includes(`FAAB after: ${Object.entries(wv.faab).map(([t, n]) => `${t} $${n}`).join(", ")}.`));
  // waiverLock gives every free agent its minimum bid, and nothing else.
  assert.deepEqual(Object.keys(waiverLock(cfg).minBids).sort(), Object.keys(X.free_agents).sort());
});

test("the appendix lists every waiver and trade failure reason, and uneven trades", () => {
  for (const r of FAIL_REASONS) assert.ok(md.includes(`\`${r}\``), `waiver reason ${r}`);
  for (const r of TRADE_FAIL_REASONS) assert.ok(md.includes(`\`${r}\``), `trade reason ${r}`);
  assert.match(md, /the counts may differ \(two for one, one for three\)/);
  assert.match(md, /A side may give dollars only \(a candidate for cash\), but at least one candidate must move, and a side that gives no candidate gives at least \$1: dollars for dollars is not a trade/,
    "FAAB-only trade sides (the Chair, 2026-12-08)");
  assert.match(md, /week 1: the nomination order, the last seat lowest/);
});

test("the settlement example: nominee to the nominee price, rivals to the others price", () => {
  const s = settlementExample(cfg.scoring);
  const { nominee, others } = cfg.scoring.endgame.settlement_prices;
  assert.equal(s.nominee, roundPoints(cfg.scoring.points.scale * (nominee - EXAMPLE.settlement.nominee), pr));
  assert.equal(s.rival, roundPoints(cfg.scoring.points.scale * (others - EXAMPLE.settlement.rival), pr));
  assert.ok(md.includes(`scores **${pts(s.nominee)}**`));
  assert.ok(md.includes(`**${pts(s.rival)}**`));
});

test("the committed docs/rulebook.md is the one-page format (regenerate with npm run rulebook)", () => {
  const committed = readTextIfExists(paths.docs("rulebook.md"));
  assert.ok(committed !== undefined, "docs/rulebook.md is missing — run `npm run rulebook`");
  assert.ok(countWords(rulesSheet(committed)) <= cfg.scoring.rulebook.max_words);
  assert.ok(committed.includes(APPENDIX_HEADING));
});
