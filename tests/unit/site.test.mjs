/* lib/site.js and scripts/21_build_site.mjs — the static site for the
   season-long auction format (docs/design.md sections 5 and 16), on
   fictional ZZ data: a pre-season build from config alone, and a seven-team
   league played through the auction and the real weekly scripts
   (tests/unit/site-league.mjs). The auction board's own behaviour is in
   tests/unit/auction-board.test.mjs. */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import yaml from "js-yaml";
import {
  buildPages, siteModel, calendarStatus, points, faab, cents, NAV, TEAM_HREF, markdownHtml, briefingHtml,
  standingsRows, rosterCards, freeAgentRows, matchupsFor, projections, contestRows, dividendsByTeam, renderDraftBoard,
  sparkline, REHEARSAL_TEXT, NA_TEXT, esc, formatLine, houseRuleText, rosterRuleText, minBidText, auctionData,
} from "../../lib/site.js";
import { buildWeeks, draftWindow } from "../../lib/calendar.js";
import { matchupsForWeek } from "../../lib/schedule.js";
import { rosterMap } from "../../lib/rosters.js";
import { minBid, bidRules } from "../../lib/auction_draft.js";
import { loadConfigs, readText, paths } from "../../scripts/lib/io.js";
import { buildSite, readGeneratedModule, loadSiteInputs } from "../../scripts/21_build_site.mjs";
import { EXTERNAL_REQUEST } from "../../scripts/24_bundle_site.mjs";
import { loadSeason } from "../../scripts/lib/league.js";
import { buildLeague, TEAMS, TEAM_NAMES, NOW, CONTEST, LONG_SHOTS } from "./site-league.mjs";

const cfg = loadConfigs();
const weeks = buildWeeks(cfg.league.calendar);
const NA = { __na: true };
const PAGES = ["index.html", "draft.html", "the-wire.html", "floor-report.html", "the-record.html", "rules.html"];
/** The redraft vocabulary retired by design section 1 (rules.html renders the rulebook, which has its own test). */
const RETIRED = /Favors|ƒ|Pledge Card|\bballots?\b|\bstakes?\b|\breserves?\b|\bpremiums?\b|\bstipends?\b|Roll Call|\bwealth\b/i;
/** The slot vocabulary retired by the 2026-12-07 decision. */
const SLOTS_GONE = /\bFLEX\b|party-slot floor|slot swap|\bsnake draft\b|\bpicks? \d|On the clock/;
const text = (html) => html.replace(/<script\b[\s\S]*?<\/script>/g, " ").replace(/<[^>]+>/g, " ").replace(/&[a-z]+;|&#\d+;/g, " ");

const preseason = () => buildPages({ cfg, now: "2026-12-04T12:00", builtAt: "2026-12-04T12:00" });

/* ------------------------------------------------------------ pre-season, from config alone */

test("pre-season: every page renders an empty state with the draft dates from config, and no invented numbers", () => {
  const pages = preseason();
  assert.deepEqual(Object.keys(pages).sort(), [...PAGES].sort());
  const floor = pages["index.html"];
  const d = draftWindow(cfg.league.calendar);
  assert.match(floor, /Pre-season/);
  assert.ok(floor.includes(d.signup_deadline.replace("T", " ")), "the sign-up deadline from config");
  assert.ok(floor.includes(d.pool_lock.replace("T", " ")), "the draft-pool lock from config");
  assert.ok(floor.includes(weeks[0].price_lock.replace("T", " ")), "lock 0 from config");
  assert.match(floor, /No rosters yet/);
  assert.match(floor, /No waiver run yet/);
  assert.match(pages["draft.html"], /The board appears here once it has run/);
  assert.match(pages["the-record.html"], /No ledger yet/);
  for (const [name, html] of Object.entries(pages)) {
    assert.doesNotMatch(html, /undefined|NaN|\[object Object\]/, name);
    if (name !== "rules.html") {
      assert.doesNotMatch(text(html), RETIRED, `${name} uses the redraft vocabulary`);
      assert.doesNotMatch(text(html), SLOTS_GONE, `${name} still talks about slots or the snake draft`);
    }
  }
});

test("every page has the nav (with the auction board), the My Team link, the GENERATED marker, and no script or external request before the draft pool locks", () => {
  for (const [name, html] of Object.entries(preseason())) {
    for (const n of NAV) assert.ok(html.includes(`href="${n.href}"`), `${name} links ${n.href}`);
    assert.ok(html.includes(`href="${TEAM_HREF}"`), `${name} links My Team`);
    assert.equal(TEAM_HREF, "../team/index.html");
    assert.match(html, /GENERATED FILE/);
    assert.doesNotMatch(html, /<script/i, `${name} is static`);
    assert.equal(EXTERNAL_REQUEST.exec(html), null, name);
  }
  assert.deepEqual(NAV.map((n) => n.href), PAGES);
});

test("calendarStatus: pre-season, draft week, claims open, claims closed, over", () => {
  const draft = draftWindow(cfg.league.calendar);
  const s = (now) => calendarStatus(weeks, now, { draft, tradeDeadline: cfg.league.calendar.trade_deadline });
  assert.equal(s("2026-12-04T12:00").phase, "pre_season");
  assert.deepEqual(s("2026-12-04T12:00").deadlines.map((x) => x.what), ["Team sign-up closes", "Draft pool locks", "Draft recorded by", "Opening prices"]);
  assert.equal(s("2027-01-03T12:00").phase, "drafting");
  const open = s("2027-01-12T12:00");
  assert.equal(open.phase, "claiming");
  assert.equal(open.k, 1);
  assert.equal(open.label, "Week 1 · Claims open");
  assert.deepEqual(open.deadlines.map((x) => [x.what, x.when]).slice(0, 2), [["Claims close", weeks[1].claim_deadline], ["Weekly lock", weeks[1].price_lock]]);
  assert.ok(open.deadlines.some((x) => x.what === "Trade deadline"));
  const shut = s("2027-01-15T22:00");
  assert.equal(shut.phase, "locked");
  assert.deepEqual(shut.deadlines.map((x) => x.what).slice(0, 1), ["Weekly lock"]);
  assert.equal(s(`${weeks[weeks.length - 1].locks_at.slice(0, "YYYY-MM-DD".length)}T12:00`).phase, "over");
});

test("formatters: points to the configured precision with a real minus, FAAB in dollars, prices in cents, NA never zero", () => {
  const P = cfg.scoring.points.precision;
  assert.equal(points(340, { precision: P }), "+340");
  assert.equal(points(-2.5, { precision: P }), "−3", "whole points, half away from zero");
  assert.equal(points(0, { precision: P }), "0");
  assert.equal(points(1200, { precision: P, signed: false }), "1,200", "thousands separated");
  assert.equal(points(-12345, { precision: P }), "−12,345");
  assert.equal(points(3.4, { precision: 0.1 }), "+3.4", "another precision keeps its decimals");
  const gaps = [];
  assert.match(points(NA, { precision: P, note: "m1: NA", gaps }), new RegExp(`class="na"[^>]*>${NA_TEXT}<`));
  assert.deepEqual(gaps, ["m1: NA"]);
  assert.equal(faab(14), "$14");
  assert.match(faab(null, { note: "x" }), /class="na"/);
  assert.equal(cents(0.224, { precision: cfg.scoring.market.price_precision }), "22.4¢");
  assert.equal(cents(-0.034, { precision: cfg.scoring.market.price_precision, signed: true }), "−3.4¢");
  assert.equal(esc(`<b a="1">'`), "&lt;b a=&quot;1&quot;&gt;&#39;");
});

test("every number in the format line comes from config: change the config and the page changes", () => {
  const line = formatLine(cfg);
  assert.ok(line.includes("every cent the price moves is 100 points"), "10,000 x the price change: 100 points a cent");
  assert.ok(line.includes(`$${cfg.scoring.draft.budget} to spend in a pre-season auction`));
  assert.ok(line.includes(rosterRuleText(cfg)));
  assert.match(line, /paid from the draft money a team did not spend/);
  const other = structuredClone(cfg);
  other.scoring.h2h.win_bonus = 360;
  other.scoring.draft.budget = 250;
  other.scoring.points.scale = 50;
  other.league.roster.max = 6;
  other.league.roster.min_per_party = 2;
  const floor = buildPages({ cfg: other, now: "2026-12-04T12:00" })["index.html"];
  assert.match(floor, /has \$250 to spend in a pre-season auction and buys up to 6 candidates, with at least 2 Democrats and 2 Republicans/);
  assert.match(floor, /earns 360 bonus points/);
  assert.match(floor, /scores points as its nomination price moves/);
  assert.match(floor, /every cent the price moves is 1 point,/, "50 x 0.01 = 0.5, shown at whole points");
  const finer = structuredClone(cfg);
  finer.scoring.points.scale = 50;
  finer.scoring.points.precision = 0.1;
  finer.scoring.h2h.win_bonus = 3.6;
  assert.match(formatLine(finer), /every cent the price moves is 0\.5 points/);
});

test("the roster rule, the minimum bid and the house rule are stated from config: change the config and the words change", () => {
  const { max, min_per_party: min } = cfg.league.roster;
  assert.equal(rosterRuleText(cfg), `up to ${max} candidates, with at least ${min} Democrat${min === 1 ? "" : "s"} and ${min} Republican${min === 1 ? "" : "s"}`);
  assert.equal(minBidText(cfg), `A candidate's minimum bid is ${Math.round(cfg.scoring.draft.min_bid_fraction * 100)}% of its price × $${cfg.scoring.draft.budget}, rounded up to a whole dollar, and never below $${cfg.scoring.draft.min_bid_floor}.`);
  assert.equal(minBidText(cfg), "A candidate's minimum bid is 75% of its price × $100, rounded up to a whole dollar, and never below $1.", "the Chair's 75% (2026-12-08)");
  assert.ok(houseRuleText(cfg).includes(`a ${cfg.scoring.market.window_days}-day trimmed mean`));
  assert.match(houseRuleText(cfg), /do not trade on Polymarket to move your own candidates' prices, or a free agent's minimum bid/);
  const other = structuredClone(cfg);
  other.scoring.draft.budget = 200;
  other.scoring.draft.min_bid_floor = 2;
  other.scoring.market.window_days = 5;
  other.scoring.draft.note = "A fictional note for the test.";
  other.scoring.draft.min_bid_fraction = 0.6;
  assert.match(minBidText(other), /60% of its price × \$200, rounded up to a whole dollar, and never below \$2\./);
  assert.match(houseRuleText(other), /a 5-day trimmed mean/);
  const pages = buildPages({ cfg: other, now: "2026-12-04T12:00" });
  assert.match(pages["index.html"], /House rule: do not trade on Polymarket/);
  assert.match(pages["draft.html"], /House rule: do not trade on Polymarket/);
  assert.match(pages["draft.html"], /Every team has \$200 to spend/);
  assert.match(pages["draft.html"], /never below \$2\./);
  assert.ok(pages["draft.html"].includes("<strong>Draft sheet:</strong> A fictional note for the test."), "the draft-sheet note comes from config");
  assert.ok(buildPages({ cfg, now: "2026-12-04T12:00" })["draft.html"].includes(esc(cfg.scoring.draft.note)), "the configured draft-sheet note is on the board");
});

/* ------------------------------------------------------------ a league played through the auction and the weekly scripts */

let L;
let OUT;
let pages;
let loaded;
before(() => {
  L = buildLeague();
  OUT = mkdtempSync(join(tmpdir(), "sd-site-out-"));
  buildSite({ cfg, leagueDir: L.dir, statePath: L.statePath, wirePath: join(L.root, "no-wire.js"), outDir: OUT, now: NOW });
  pages = Object.fromEntries(PAGES.map((p) => [p, readFileSync(join(OUT, p), "utf8")]));
  loaded = loadSeason(cfg, { dir: L.dir });
});
after(() => {
  L?.cleanup();
  if (OUT) rmSync(OUT, { recursive: true, force: true });
});

const model = () => siteModel({ ...loadSiteInputs({ cfg, leagueDir: L.dir, statePath: L.statePath, wirePath: join(L.root, "no-wire.js") }), now: NOW, builtAt: NOW });

test("THE COMMITTED site/ IS CURRENT: rebuilt at its own 'Built' minute from today's config and league, every page is byte-identical (run npm run site)", () => {
  // Each page carries "Built YYYY-MM-DD HH:MM ET"; rebuilding at that same
  // minute removes the clock, so any difference is a config, league or code
  // change the committed pages never picked up (e.g. a calibrated bonus).
  const index = readFileSync(paths.site("index.html"), "utf8");
  const m = index.match(/Built (\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}) ET/);
  assert.ok(m, "site/index.html has its Built line");
  const out = mkdtempSync(join(tmpdir(), "sd-site-fresh-"));
  try {
    const r = buildSite({ now: `${m[1]}T${m[2]}`, outDir: out });
    for (const page of r.pages) {
      const committed = readFileSync(paths.site(page), "utf8");
      assert.ok(committed === readFileSync(join(out, page), "utf8"), `site/${page} is stale: run npm run site`);
    }
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test("21 builds every page from a played league, with the stylesheets beside them", () => {
  for (const p of PAGES) assert.ok(pages[p].startsWith("<!doctype html>"), p);
  assert.ok(readFileSync(join(OUT, "theme.css"), "utf8").includes("--og-blue"));
  for (const [name, html] of Object.entries(pages)) {
    assert.doesNotMatch(html, /undefined|NaN|\[object Object\]/, name);
    if (name !== "rules.html") {
      assert.doesNotMatch(text(html), RETIRED, `${name} uses the redraft vocabulary`);
      assert.doesNotMatch(text(html), SLOTS_GONE, `${name} still talks about slots or the snake draft`);
    }
    assert.doesNotMatch(html, /<script/i, `${name}: lock 0 has frozen the draft, so even the auction board is static`);
  }
});

test("The Floor: standings straight from the latest ledger — totals, moves, dividends, H2H, W–L–T", () => {
  const led = yaml.load(readFileSync(join(L.dir, "ledger", "week-02.yml"), "utf8"));
  const rows = standingsRows(model());
  assert.deepEqual(rows.map((r) => r.id), led.standings.map((e) => e.id));
  for (const r of rows) {
    assert.equal(r.total, led.totals[r.id].total);
    assert.deepEqual(r.record, led.records[r.id]);
  }
  const floor = pages["index.html"];
  assert.match(floor, /After week 2/);
  const top = rows[0];
  assert.ok(floor.includes(`${top.record.w}–${top.record.l}–${top.record.t}`));
  for (const id of TEAMS) assert.ok(floor.includes(TEAM_NAMES[id]), id);
});

test("The Floor: week 3's matchups from the schedule (the bye meets the league median), with a live projection from the snapshot", () => {
  const m = model();
  assert.equal(m.week, 3);
  const mu = matchupsFor(m, 3);
  assert.deepEqual(mu, matchupsForWeek(3, { teams: TEAMS, seed: cfg.scoring.h2h.seed }));
  assert.ok(mu.bye, "seven teams: someone has the bye");
  const floor = pages["index.html"];
  assert.match(floor, /<h3>Week 3 /);
  assert.match(floor, /League median/);
  const proj = projections(m, 3);
  assert.ok(proj, "the snapshot is after lock 2");
  // Every mark is the draft-pool price + 0.010; the projection is scale x (mark - lock 2 price) per roster.
  const lock2 = loaded.lockRecords[2].doc.candidates;
  const snap = yaml.load(readFileSync(join(L.dir, "snapshots", "daily", "2027-01-25.yml"), "utf8")).marks;
  const team = TEAMS[0];
  const ids = rosterMap(loaded.rosters[3])[team];
  const expected = Math.round(ids.reduce((s, c) => s + cfg.scoring.points.scale * (snap[c].mid - lock2[c].p), 0) * 10) / 10;
  assert.equal(proj.get(team), expected);
  assert.match(floor, /Display only: only the lock scores/);
});

test("The Floor: last week's results and the High Score award", () => {
  const led = yaml.load(readFileSync(join(L.dir, "ledger", "week-02.yml"), "utf8"));
  const floor = pages["index.html"];
  assert.match(floor, /Week 2 results/);
  const wins = led.rows.filter((r) => r.kind === "h2h" && r.inputs.result === "win").length;
  assert.equal((floor.match(/class="badge placard won"/g) ?? []).length, wins);
  assert.match(floor, /Week 2 awards/);
  assert.match(floor, /High Score/);
});

test("The Floor: every roster in force for week 3 — no slots, different sizes, FAAB (leftover draft money, then waivers and trades), prices, points, how each candidate arrived", () => {
  const cards = rosterCards(model());
  const doc = loaded.rosters[3];
  assert.equal(cards.length, TEAMS.length);
  for (const c of cards) {
    const t = doc.teams.find((x) => x.team === c.team);
    assert.equal(c.faab, t.faab);
    assert.deepEqual(c.candidates.map((x) => x.candidate), t.candidates.map((x) => x.candidate), `${c.team}: roster order`);
    assert.ok(c.candidates.every((x) => !("slot" in x)), "no slots");
    assert.ok(c.candidates.length <= cfg.league.roster.max);
  }
  assert.ok(new Set(cards.map((c) => c.candidates.length)).size > 1, "rosters differ in size");
  // Week 1's FAAB is exactly the cash each team kept at the auction.
  assert.deepEqual(Object.fromEntries(loaded.rosters[1].teams.map((t) => [t.team, t.faab])), L.auction.replay.cash);
  const floor = pages["index.html"];
  const won = L.record1.waivers.find((w) => w.status === "won");
  assert.match(floor, /waiver, week 2/);
  assert.match(floor, /trade, week 2/);
  assert.ok(floor.includes(`id="team-${won.team}"`));
  assert.ok(floor.includes(`FAAB $${doc.teams.find((t) => t.team === won.team).faab}`));
  const sized = cards[0];
  assert.ok(floor.includes(`>${sized.candidates.length}/${cfg.league.roster.max}</span>`), "each card shows its count of the most allowed");
  assert.ok(floor.includes(`Every roster holds ${rosterRuleText(cfg)}, at every moment.`));
});

test("The Floor: the accepted trade waiting for the week 3 lock, and the latest transactions (an uneven trade, a claim with no drop, minimum bids)", () => {
  const floor = pages["index.html"];
  assert.match(floor, /Accepted trades/);
  assert.ok(floor.includes(`id="pending-${L.trade3.id}"`));
  assert.match(floor, /Take effect at the week 3 lock/);
  assert.doesNotMatch(floor.slice(floor.indexOf(`id="pending-${L.trade3.id}"`), floor.indexOf("</li>", floor.indexOf(`id="pending-${L.trade3.id}"`))), /fails at the lock unless/, "the pending trade is legal on the rosters in force");
  assert.match(floor, /<h3>Week 1 lock<\/h3>/, "the latest run that did something");
  const won = L.record1.waivers.find((w) => w.status === "won");
  assert.equal(won.drop, null, "the fixture's winning claim named no drop: the roster had room");
  assert.ok(floor.includes(`the-record.html#${won.id}`));
  assert.ok(floor.includes(`for <strong>$${won.bid}</strong> <span class="muted small">(minimum $${won.min_bid})</span></li>`), "a waiver add shows its bid and the minimum, and no drop");
  assert.ok(floor.includes(`the-record.html#w01:trade:${L.trade1.id}`));
  const trade = L.record1.trades.find((t) => t.id === L.trade1.id);
  assert.equal(trade.status, "done");
  assert.equal(trade.terms.from_gives.candidates.length, 2, "two for one");
  assert.equal(trade.terms.to_gives.candidates.length, 1);
  assert.match(floor, /2 claims failed; every claim, bid and reason is on/);
  assert.match(floor, /A claim needs a bid of at least the candidate's minimum bid at that lock/);
});

test("The Floor: the free-agent board lists exactly the eligible candidates on no week-3 roster, each with its minimum bid at the lock", () => {
  const rows = freeAgentRows(model());
  const rostered = new Set(Object.values(rosterMap(loaded.rosters[3])).flat());
  const lock2 = loaded.lockRecords[2].doc.candidates;
  const expected = Object.keys(lock2).filter((id) => lock2[id].eligible && !rostered.has(id)).sort();
  assert.deepEqual(rows.map((r) => r.id).sort(), expected);
  assert.ok(rows.every((r) => r.move !== undefined), "every free agent was priced at lock 1 too");
  for (const r of rows) assert.equal(r.min_bid, lock2[r.id].min_bid, `${r.id}: the sealed min_bid`);
  const shots = rows.filter((r) => LONG_SHOTS.includes(r.id.slice("D-ZZ".length)));
  assert.ok(shots.length && shots.every((r) => r.min_bid === cfg.scoring.draft.min_bid_floor), "long shots cost the floor");
  for (const p of cfg.league.parties) {
    const mine = rows.filter((r) => r.party === p).map((r) => r.p);
    assert.deepEqual(mine, [...mine].sort((a, b) => b - a), `${p}: highest price first`);
  }
  // An older lock record with no sealed min_bid: computed from the price.
  const m = model();
  const id = rows[0].id;
  delete m.lock.candidates[id].min_bid;
  assert.equal(freeAgentRows(m).find((r) => r.id === id).min_bid, minBid(lock2[id].p, bidRules(cfg.scoring)));
  const floor = pages["index.html"];
  assert.match(floor, /Free agents/);
  assert.match(floor, /title="The least a waiver claim processed at this lock could bid">Min bid</);
  assert.match(floor, /The pool has 30 eligible candidates \(D 15, R 15\)\. 7 teams need at least D 7, R 7 to hold each party, and 56 to fill every roster\./);
  assert.match(floor, /The pool could give each party to 15 teams/);
  assert.ok(floor.includes(esc(minBidText(cfg))));
  assert.match(floor, /House rule: do not trade on Polymarket/);
});

test("The Floor: the delegate count pays the team that rostered the candidate in the contest's week", () => {
  const c = contestRows(model()).find((x) => x.id === CONTEST.id);
  assert.equal(c.roster_week, 1);
  const owner = Object.entries(rosterMap(loaded.rosters[1])).find(([, ids]) => ids.includes("D-ZZALPHA"))[0];
  const p = c.payouts.find((x) => x.candidate === "D-ZZALPHA");
  assert.equal(p.team, owner);
  const row = yaml.load(readFileSync(join(L.dir, "ledger", "week-01.yml"), "utf8")).rows.find((r) => r.id === `w01:${owner}:D-ZZALPHA:dividend:${CONTEST.id}`);
  assert.equal(p.value, row.value);
  const by = dividendsByTeam(model());
  assert.equal(by.find((d) => d.team === owner).items[0].contest, CONTEST.id);
  const floor = pages["index.html"];
  assert.match(floor, /<h2 id="dc-h">Delegate count<\/h2>/);
  assert.ok(floor.includes(CONTEST.label));
  assert.match(floor, /Pays the week 1 rosters/);
});

test("the auction board after lock 0: the order, every sale and pass, each team's cash and roster, the unsold candidates with their minimum bids — read-only", () => {
  const draft = pages["draft.html"];
  const r = L.auction.replay;
  assert.match(draft, /<h2>The auction board<\/h2>/);
  assert.match(draft, /Lock 0 has frozen the draft: this is the record\./);
  assert.match(draft, /SHA-256 of the sealed draft-pool lock/);
  assert.match(draft, /<strong>The draft has ended<\/strong>/);
  assert.ok(draft.includes(`${r.sales.length} sales; ${r.available.length} unsold candidates, now free agents`));
  assert.doesNotMatch(draft, /id="ab-form"|id="ab-export"|<script/, "no controls and no script once frozen");
  // The order, seeded by the pool lock's sha256, as the replay has it.
  const order = [...draft.matchAll(/<ol class="nom-order">([\s\S]*?)<\/ol>/g)][0][1];
  assert.deepEqual([...order.matchAll(/<li[^>]*>([^<]+)/g)].map((m) => m[1].trim()), r.order.map((t) => TEAM_NAMES[t]));
  // Every entry is in the log, sales and passes.
  const log = draft.slice(draft.indexOf('class="auction-log"'));
  assert.equal((log.match(/<tr class="pass">/g) ?? []).length, r.log.filter((e) => e.pass).length);
  for (const s of r.sales) assert.ok(log.includes(`<td class="num strong">$${s.price}</td><td class="num">$${s.min_bid}</td>`), `sale ${s.n}`);
  assert.ok((log.match(/class="badge placard auto"/g) ?? []).length > 0, "absent-manager entries are marked");
  // Each team's cash (= its FAAB) and roster count.
  for (const t of r.teams) assert.ok(draft.includes(`<td class="num strong">$${t.cash}</td><td class="num">$${t.spent}</td><td class="num">${t.roster.length}/${cfg.league.roster.max}</td>`), t.team);
  // The unsold, by price, with their minimum bids.
  const avail = draft.slice(draft.indexOf('class="available"'));
  const firstFree = r.available[0];
  assert.ok(avail.includes(`<td class="num strong">$${firstFree.min_bid}</td>`));
  assert.ok(draft.includes(esc(cfg.scoring.draft.note)), "the draft-sheet note");
  // 06 --board renders the same board from the replay alone (read-only, no script).
  const alone = renderDraftBoard({ board: model().board, league: cfg.league, scoring: cfg.scoring });
  assert.match(alone, /<strong>The draft has ended<\/strong>/);
  assert.match(alone, /Read-only: the Chair records the auction on the live board/);
  assert.doesNotMatch(alone, /undefined|NaN|<script/);
});

test("The Record: every sealed run (trades, then waivers in processing order with each add's minimum bid, FAAB after, audit), every ledger row, and the auction's sales", () => {
  const rec = pages["the-record.html"];
  assert.ok(rec.includes(`id="transactions-week-01"`));
  assert.ok(rec.includes(`id="transactions-week-02"`));
  for (const w of L.record1.waivers) assert.ok(rec.includes(`id="${w.id}"`), w.id);
  assert.ok(rec.includes(`id="w01:trade:${L.trade1.id}"`));
  assert.match(rec, /already taken/, "a failed claim says why");
  assert.match(rec, /the bid was below the candidate&#39;s minimum bid at the lock/);
  assert.match(rec, /no drop: the roster had room/);
  assert.match(rec, /title="The add's minimum bid at this lock: a lower bid fails">Min bid</);
  assert.match(rec, /FAAB after the run/);
  assert.doesNotMatch(rec, /Slot swaps|title="The slot each arrival took"/);
  const owner = Object.entries(rosterMap(loaded.rosters[1])).find(([, ids]) => ids.includes("D-ZZALPHA"))[0];
  assert.ok(rec.includes(`id="w01:${owner}:D-ZZALPHA:dividend:${CONTEST.id}"`));
  assert.match(rec, /Delegate dividend · zz-first-contest revision 1/);
  assert.match(rec, /Contest results/);
  assert.match(rec, new RegExp(`${L.auction.replay.sales.length} sales at the auction`));
  for (const t of L.auction.replay.teams) assert.ok(rec.includes(`spent $${t.spent}, kept $${t.cash} as FAAB`), t.team);
});

test("The Floor Report renders the week's report with its citation comments dropped", () => {
  const r = pages["floor-report.html"];
  assert.match(r, /The Floor Report: Week 2/);
  assert.doesNotMatch(r, /w02:m1:_:h2h/);
  assert.match(r, /<strong>\$12<\/strong>/);
});

/* ------------------------------------------------------------ smaller pieces */

test("NA is a dash with a gap note on The Floor: a free agent with no lock price, a ledger row awaiting a ruling", () => {
  const lock = {
    meta: { k: 1, lock_date: "2027-01-15", lock_at: "2027-01-15T23:59", parties: { D: { status: "open" }, R: { status: "open" } } },
    candidates: { "D-ZZALPHA": { party: "D", label: "Zara Alpha", p: NA, eligible: true }, "R-ZZBRAVO": { party: "R", label: "Zeb Bravo", p: 0.31, eligible: true } },
  };
  const ledger = { meta: { week: 1 }, standings: [{ id: "m1", rank: null }], totals: { m1: { total: NA, moves: NA, dividends: 0, h2h: NA } }, records: { m1: { w: 0, l: 0, t: 0 } }, scores: { m1: NA }, rows: [{ id: "w01:m1:R-ZZBRAVO:move", kind: "move", team: "m1", candidate: "R-ZZBRAVO", value: NA, needs_adjudication: true, inputs: { gap: "no price for R-ZZBRAVO at lock 1" } }] };
  const p = buildPages({ cfg, now: "2027-01-20T12:00", teams: [{ id: "m1", name: "m1" }], locks: { 1: lock }, ledgers: { 1: ledger } });
  assert.match(p["index.html"], /Data gaps/);
  assert.match(p["index.html"], /D-ZZALPHA: no reference price at lock 1/);
  assert.match(p["index.html"], /m1: the season total is NA until the Chair rules/);
  assert.match(p["the-record.html"], /w01:m1:R-ZZBRAVO:move is NA: no price for R-ZZBRAVO at lock 1/);
  assert.match(p["the-record.html"], /needs a ruling/);
});

test("an early contest carries its placard, its own delegate total and each payout's two components", () => {
  const contest = { id: "zz-early", party: "D", label: "Early contest (fictional)", date: "2027-01-12", source: "x", event: "zz_early",
    revisions: [{ recorded_at: "2027-01-13T09:00", recorded_by: "the-chair", delegates: { "D-ZZALPHA": 10 }, contest_delegates: 20 }] };
  const row = { id: "w01:m1:D-ZZALPHA:dividend:zz-early", kind: "dividend", team: "m1", candidate: "D-ZZALPHA", value: 300,
    inputs: { contest: "zz-early", revision: 0, delegates_won: 10, pledged: 1000, delegate_payout: 0.5, scale: 10000, early: true, contest_delegates: 20, early_state_bonus: 0.05, delegate_component: 50, early_component: 250, value: 300, roster_week: 1 } };
  const state = { dividends: { contests: [{ id: "zz-early", early: true, event: "zz_early", roster_week: 1, revisions: [{ index: 0, credited_at: 1 }], payouts: [], unrostered: [] }] } };
  const p = buildPages({ cfg, now: "2027-01-20T12:00", teams: [{ id: "m1", name: "m1" }], ledgers: { 1: { rows: [row], standings: [], totals: {}, records: {} } }, results: { contests: [contest] }, state });
  assert.match(p["index.html"], /class="badge placard early"/);
  assert.match(p["index.html"], /20 pledged delegates in this contest: the early-state bonus is split by them/);
  assert.match(p["index.html"], /delegate dividend <span class="num">50<\/span> \+ early-state bonus <span class="num">250<\/span>/);
  assert.match(p["the-record.html"], /early-state bonus: 10,000 × 0\.05 × 10 of 20 contest delegates/);
});

test("The Wire: attribution, tags, why-moved as context, escaped titles, NA sparkline gaps, the owning team", () => {
  const wire = {
    meta: { as_of: "2027-01-25", window_days: 30, attribution: { text: "News via the GDELT Project", url: "https://www.gdeltproject.org/" } },
    candidates: { "D-ZZALPHA": {
      name: null, off_topic_hidden: 2,
      feed: [{ title: "Zara Alpha <b>launches</b> a fictional tour", url: "https://a.example/x", domain: "a.example", first_seen: "2027-01-24T10:00:00Z", outlet_count: 3, tag: "early_state_travel" }],
      badges: { declared: { date: "2026-11-20" }, out: null },
      attention: [{ date: "2027-01-23", views: 10 }, { date: "2027-01-24", views: NA }, { date: "2027-01-25", views: 30 }],
      why_moved: { status: "moved", change: 0.04, from: { value: 0.21 }, to: { value: 0.25 }, label: "Context, not cause.", clusters: [] },
    } },
  };
  const doc = { week: 1, teams: [{ team: "m1", faab: 100, candidates: [{ candidate: "D-ZZALPHA", party: "D", since_week: 1, via: "draft" }] }] };
  const html = buildPages({ cfg, now: "2027-01-25T12:00", teams: [{ id: "m1", name: "Team One" }], rosters: { 1: doc }, wire })["the-wire.html"];
  assert.match(html, /gdeltproject\.org/);
  assert.match(html, /&lt;b&gt;launches&lt;\/b&gt;/);
  assert.match(html, /early state travel/);
  assert.match(html, /Why did it move\? \+4\.0¢/);
  assert.match(html, /class="badge placard owner"[^>]*>Team One</);
  assert.match(sparkline(wire.candidates["D-ZZALPHA"].attention), /1 day\(s\) missing/);
});

test("a rehearsal build says so on every page", () => {
  for (const [name, html] of Object.entries(buildPages({ cfg, now: "2026-12-04T12:00", rehearsal: true }))) {
    assert.ok(html.includes(REHEARSAL_TEXT), name);
    assert.match(html, /data-rehearsal="true"/, name);
  }
});

test("Markdown: the rulebook subset and Floor Report paragraphs", () => {
  const html = markdownHtml("# Rules\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n- one\n- two\n\n```\ncode <x>\n```\n\nSome **bold** and `code`.");
  assert.match(html, /<h2 id="rules">Rules<\/h2>/);
  assert.match(html, /<td>1<\/td><td>2<\/td>/);
  assert.match(html, /<ul><li>one<\/li><li>two<\/li><\/ul>/);
  assert.match(html, /<pre><code>code &lt;x&gt;<\/code><\/pre>/);
  assert.match(html, /<strong>bold<\/strong> and <code>code<\/code>/);
  assert.equal(briefingHtml("# T\n\n<!-- cite -->\n\nA *b*."), "<p>A <em>b</em>.</p>");
});

test("the real rulebook renders, and readGeneratedModule reads the generated modules", () => {
  const html = buildPages({ cfg, now: "2026-12-04T12:00", rulebook: readText(paths.docs("rulebook.md")) })["rules.html"];
  assert.match(html, /<article class="rulebook">\n<h2 /);
  const state = readGeneratedModule(paths.generated("state.js"), "STATE");
  assert.ok(Array.isArray(state.teams));
  assert.equal(readGeneratedModule(join(tmpdir(), "sd-no-such-module.js"), "X"), undefined);
});
