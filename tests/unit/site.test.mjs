/* lib/site.js — the pure page renderers, on fictional ZZ data. */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildPages, siteModel, calendarStatus, favors, cents, NAV, PLEDGE_HREF, markdownHtml, briefingHtml,
  priceBoardRows, leaderboardRows, sparkline, REHEARSAL_TEXT, NA_TEXT,
  contestRows, dividendsByDelegate, dividendTotals, dividendLedgerRows, esc,
} from "../../lib/site.js";
import { earlyBonusLine, dividendCapLine } from "../../lib/early_state.js";
import { earlySweepPayout } from "../../lib/hold_window.js";
import { formatFavors } from "../../lib/pledge.js";
import { buildBallots } from "../../lib/calendar.js";
import { loadConfigs, readText, paths } from "../../scripts/lib/io.js";
import { readGeneratedModule } from "../../scripts/21_build_site.mjs";

const cfg = loadConfigs();
const ballots = buildBallots(cfg.league.calendar);
const NA = { __na: true };

const lock = {
  meta: { ballot: 1, label: "First Ballot", lock_at: "2026-12-11T23:59", lock_date: "2026-12-11", parties: { D: { status: "open" }, R: { status: "open" } } },
  candidates: {
    "D-ZZALPHA": { party: "D", label: "Zara Zzalpha", p: 0.224, eligible: true, lots: 1, reserve: 22.4, flags: ["needs_review"], reasons: [] },
    "R-ZZBRAVO": { party: "R", label: "Bram Zzbravo", p: 0.31, eligible: true, lots: 1, reserve: 31, flags: [], reasons: [] },
    "R-ZZCHARLIE": { party: "R", label: "Cal Zzcharlie", p: NA, eligible: false, lots: 0, reserve: NA, flags: [], reasons: ["price_na"] },
    "D-ZZDELTA": { party: "D", label: "Dee Zzdelta", p: 0.004, eligible: false, lots: 0, reserve: 0.4, flags: [], reasons: ["below_floor"] },
  },
};
const snapshot = { date: "2026-12-20", marks: { "D-ZZALPHA": { mid: 0.25 }, "R-ZZBRAVO": { mid: NA } } };
const state = {
  ballot: 1,
  managers: [
    { id: "m1", name: "m1", wealth: 60, escrow: 0, holdings: [{ candidate: "D-ZZALPHA", party: "D", price_paid: 24.5, p_lock: 0.224, ballot: 1, status: "open" }] },
    { id: "m2", name: "m2", wealth: NA, escrow: 0, holdings: [] },
  ],
};
const ledger = {
  meta: { ballot: 2, label: "Second Ballot", kind: "ballot", lots_ballot: 1 },
  leaderboard: [
    { id: "m1", name: "m1", rank: 1, score: 63.1, wealth: 63.1, escrow: 0, premiums_paid: 2.1, decided_by: "score" },
    { id: "m2", name: "m2", rank: null, score: NA, wealth: NA, escrow: 0, premiums_paid: 0, decided_by: null },
  ],
  rows: [
    { id: "b02:m1:D-ZZALPHA:mark", kind: "mark", value: 2.6, manager: "m1", candidate: "D-ZZALPHA" },
    { id: "b02:m2:R-ZZCHARLIE:mark", kind: "mark", value: NA, needs_adjudication: true, inputs: { gap: "no price at the Second Ballot lock" } },
  ],
  adjudication: [{ id: "b02:m2:R-ZZCHARLIE:mark" }],
  awards: [],
};
const record = {
  meta: { ballot: 1, label: "First Ballot", seed: "ab".repeat(32), price_lock_sha256: "cd".repeat(32), resolved_at: "2026-12-14T21:00" },
  managers: [{ id: "m1", wealth_in: 60, spent: 24.5, cash_left: 35.5, card_status: "revealed", holdings: ["D-ZZALPHA"] }],
  lots: [{ lot_id: "D-ZZALPHA", candidate: "D-ZZALPHA", party: "D", reserve: 22.4, p_lock: 0.224, winner: "m1", price: 24.5, second_bid: 24.5, pass: 1 }],
  audit: ["m1 won D-ZZALPHA at ƒ24.5 = second bid from m2; m1 bid ƒ30.0"],
};
const wire = {
  meta: { as_of: "2026-12-20", attribution: { text: "News via the GDELT Project", url: "https://www.gdeltproject.org/" }, window_days: 30 },
  candidates: {
    "D-ZZALPHA": {
      id: "D-ZZALPHA", name: null, off_topic_hidden: 2,
      feed: [{ id: "c1", title: "Zara Zzalpha <b>launches</b> a fictional tour", url: "https://a.example/x", domain: "a.example", first_seen: "2026-12-18T10:00:00Z", outlet_count: 3, tag: "early_state_travel" }],
      badges: { declared: { date: "2026-11-20" }, out: null },
      attention: [{ date: "2026-12-18", views: 10 }, { date: "2026-12-19", views: NA }, { date: "2026-12-20", views: 30 }],
      why_moved: { status: "moved", change: 0.04, from: { value: 0.21 }, to: { value: 0.25 }, label: "Context, not cause.", clusters: [] },
    },
  },
};

const full = () => buildPages({
  cfg, ballots, now: "2026-12-20T12:00", builtAt: "2026-12-20T12:00",
  ledgers: [{ name: "ballot-02.yml", doc: ledger }], records: { 1: record }, locks: { 1: lock },
  snapshot, state, wire, briefings: [{ name: "ballot-01-w1", markdown: "# The Floor Report: First Ballot\n\n<!-- b01:x = 1 -->\n\nm1 paid **ƒ24.5**." }],
  overrides: [], results: null, rulebook: "# Rules\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n- one\n- two\n",
});

test("pre-season: every page renders an empty state, with the next lock and no invented numbers", () => {
  const pages = buildPages({ cfg, ballots, now: "2026-11-29T12:00", builtAt: "2026-11-29T12:00" });
  assert.deepEqual(Object.keys(pages).sort(), ["floor-report.html", "index.html", "rules.html", "the-record.html", "the-wire.html"]);
  assert.match(pages["index.html"], /Pre-season/);
  assert.match(pages["index.html"], /Next price lock/);
  assert.match(pages["index.html"], /2026-12-11 23:59/);
  assert.match(pages["index.html"], /No delegates yet/);
  assert.match(pages["the-wire.html"], /gdeltproject\.org/);
  assert.doesNotMatch(pages["index.html"], /ƒ0\.0/);
});

test("every page has the nav, the Pledge Card link, the GENERATED marker and no external request", () => {
  for (const [name, html] of Object.entries(full())) {
    for (const n of NAV) assert.ok(html.includes(`href="${n.href}"`), `${name} links ${n.href}`);
    assert.ok(html.includes(PLEDGE_HREF), `${name} links the Pledge Card`);
    assert.match(html.split("\n").slice(0, 5).join("\n"), /GENERATED FILE/);
    assert.doesNotMatch(html, /<(?:script|img|iframe)[^>]+src=["']https?:/i, `${name}: no external script/image`);
    assert.doesNotMatch(html, /<link[^>]+href=["']https?:/i, `${name}: no external stylesheet or font`);
  }
});

test("calendarStatus: commit and reveal deadlines while pledging, then the next lock", () => {
  const s = calendarStatus(ballots, "2026-12-12T09:00");
  assert.equal(s.phase, "pledging");
  assert.deepEqual(s.deadlines.map((d) => d.what), ["Commit by", "Reveal by", "Next price lock"]);
  assert.equal(s.deadlines[0].when, ballots[0].commit_deadline);
  assert.equal(calendarStatus(ballots, "2026-12-14T09:00").phase, "revealing");
});

test("NA renders as a dash with a gap note — never as zero", () => {
  const html = full()["index.html"];
  const m2 = /<tr>\s*<td class="rank">—<\/td>\s*<th scope="row">m2[\s\S]*?<\/tr>/.exec(html)?.[0];
  assert.ok(m2, "m2 is listed, unranked");
  assert.match(m2, /<th scope="row">m2<\/th>\s*<td class="num"><span class="na"/, "wealth is a dash");
  assert.match(m2, /<td class="num strong"><span class="na"/, "score is a dash");
  assert.match(html, /Data gaps/);
  assert.match(html, /m2: wealth is NA until the Chair rules/);
  assert.equal(favors(NA), `<span class="na" title="a Favors amount is NA">${NA_TEXT}</span>`);
  assert.match(cents(undefined), /class="na"/);
});

test("formatters: Favors to the tick, prices in cents, signs with a real minus", () => {
  assert.equal(favors(22.4, { tick: 0.1 }), "ƒ22.4");
  assert.equal(favors(-3.44, { tick: 0.1 }), "−ƒ3.4");
  assert.equal(favors(2.6, { tick: 0.1, signed: true }), "+ƒ2.6");
  assert.equal(cents(0.224, { precision: 0.001 }), "22.4¢");
  assert.equal(cents(0.026, { precision: 0.001, signed: true }), "+2.6¢");
});

test("the price board: pool plus held candidates, mark now vs at lock, owner and badges", () => {
  const model = siteModel({ cfg, ballots, now: "2026-12-20T12:00", locks: { 1: lock }, snapshot, state, wire });
  const rows = priceBoardRows(model);
  assert.deepEqual(rows.map((r) => r.id), ["D-ZZALPHA", "R-ZZBRAVO"], "ineligible, unheld candidates are left out");
  const a = rows[0];
  assert.equal(a.change, 0.026);
  assert.deepEqual(a.owners.map((o) => o.manager), ["m1"]);
  assert.deepEqual(a.badges.map((b) => b.text), ["Declared", "Under review"]);
  assert.equal(rows[1].change, null, "a missing mark is no change, not zero change");
  const html = full()["index.html"];
  assert.match(html, /\+2\.6¢/);
  assert.match(html, /no display mark for R-ZZBRAVO/);
});

test("a snapshot older than the lock is not a current mark", () => {
  const model = siteModel({ cfg, ballots, locks: { 1: lock }, snapshot: { ...snapshot, date: "2026-12-01" }, state });
  assert.ok(priceBoardRows(model).every((r) => r.mark === null));
});

test("the leaderboard falls back to state.js opening wealth before the first ledger", () => {
  const rows = leaderboardRows(siteModel({ cfg, ballots, state }));
  assert.deepEqual(rows.map((r) => [r.id, r.rank]), [["m1", null], ["m2", null]]);
  assert.equal(rows[0].holdings.length, 1);
});

test("The Wire: attribution and link, tags, why-moved labelled as context, escaped titles, NA sparkline gaps", () => {
  const html = full()["the-wire.html"];
  assert.match(html, /News via the GDELT Project — <a href="https:\/\/www\.gdeltproject\.org\/">/);
  assert.match(html, /early state travel/);
  assert.match(html, /Why did it move\?/);
  assert.match(html, /Context, not cause\./);
  assert.match(html, /&lt;b&gt;launches&lt;\/b&gt;/);
  assert.match(html, /2 stories about something other than the race hidden/);
  const svg = sparkline(wire.candidates["D-ZZALPHA"].attention);
  assert.equal((svg.match(/<circle/g) ?? []).length, 2, "the NA day breaks the line");
  assert.match(svg, /1 day\(s\) missing/);
});

test("The Record: ballot results with audit lines, ledger rows with NA, the adjudication count", () => {
  const html = full()["the-record.html"];
  assert.match(html, /m1 won D-ZZALPHA at ƒ24\.5 = second bid from m2/);
  assert.match(html, /id="b02:m1:D-ZZALPHA:mark"/);
  assert.match(html, /needs a ruling/);
  assert.match(html, /1 row\(s\) await a ruling/);
  assert.match(html, /no price at the Second Ballot lock/);
});

test("The Floor Report and Rules: Markdown rendered, citation comments dropped", () => {
  const pages = full();
  assert.match(pages["floor-report.html"], /<strong>ƒ24\.5<\/strong>/);
  assert.doesNotMatch(pages["floor-report.html"], /b01:x = 1/);
  assert.match(pages["rules.html"], /<table>/);
  assert.match(markdownHtml("```\nx < y\n```"), /<pre><code>x &lt; y<\/code><\/pre>/);
  assert.equal(briefingHtml("# T\n\nA <i>b</i>."), "<p>A &lt;i&gt;b&lt;/i&gt;.</p>");
});

test("a rehearsal build says so on every page", () => {
  const pages = buildPages({ cfg, ballots, now: "2026-12-20T12:00", rehearsal: true });
  for (const html of Object.values(pages)) {
    assert.ok(html.includes(REHEARSAL_TEXT));
    assert.match(html, /data-rehearsal="true"/);
  }
});

test("the real rulebook renders, and readGeneratedModule reads generated/config.js-style modules", () => {
  const html = buildPages({ cfg, ballots, now: "2026-12-20T12:00", rulebook: readText(paths.docs("rulebook.md")) })["rules.html"];
  assert.match(html, /<h2 id="superdelegates-rulebook">/);
  assert.ok((html.match(/<table>/g) ?? []).length >= 2);
  const state = readGeneratedModule(paths.generated("state.js"), "STATE");
  assert.ok(Array.isArray(state.managers));
});

/* ------------------------------------------------------------ delegate dividends */

const FIRST_STATE = "dem-zz-first-state";
const divResults = {
  nominees: [],
  contests: [
    {
      id: FIRST_STATE, party: "D", label: "Democratic primary, First State (fictional)",
      date: new Date(Date.UTC(2028, 0, 22)), // js-yaml reads a bare date as a Date
      source: "State party release (fictional)",
      revisions: [
        { recorded_at: "2028-01-23T10:00", recorded_by: "the-chair", delegates: { "D-ZZALPHA": 14, "D-ZZCHARLIE": 9, "D-ZZDELTA": 0 } },
        { recorded_at: "2028-02-10T18:00", recorded_by: "the-chair", delegates: { "D-ZZALPHA": 13, "D-ZZCHARLIE": 10 }, source: "Certified results (fictional)", note: "one district re-allocated on certification" },
      ],
    },
    {
      id: "rep-zz-early", party: "R", label: "Republican caucuses, Early (fictional)", date: "2026-12-05", source: "County returns (fictional)",
      revisions: [{ recorded_at: "2026-12-06T09:00", recorded_by: "the-chair", delegates: { "R-ZZBRAVO": 20 } }],
    },
  ],
};
const divInputs = (rev, won, value, before) => ({
  contest: FIRST_STATE, contest_date: "2028-01-22", party: "D", revision: rev, recorded_at: rev ? "2028-02-10T18:00" : "2028-01-23T10:00",
  delegates_won: won, pledged: 3949, delegate_payout: 0.5, lot_contracts: 100, lot_id: "D-ZZALPHA", lot_ballot: 6, value, credited_before: before, source: "x",
});
const lb = (wealth) => [{ id: "m1", name: "m1", rank: 1, score: wealth, wealth, escrow: 0, premiums_paid: 0, decided_by: "score" }];
const divLedgers = [
  { name: "ballot-07.yml", doc: { meta: { ballot: 7, label: "Seventh Ballot", kind: "ballot", lots_ballot: 6 }, leaderboard: lb(70.18), awards: [], rows: [
    { id: `b07:m1:D-ZZALPHA:dividend:${FIRST_STATE}`, kind: "dividend", manager: "m1", candidate: "D-ZZALPHA", value: 0.18, lot_ballot: 6, inputs: divInputs(0, 14, 0.18, 0) },
  ] } },
  { name: "ballot-08.yml", doc: { meta: { ballot: 8, label: "Eighth Ballot", kind: "ballot", lots_ballot: 7 }, leaderboard: lb(71.16), awards: [], rows: [
    { id: `b08:m1:D-ZZALPHA:dividend_adjustment:${FIRST_STATE}`, kind: "dividend_adjustment", manager: "m1", candidate: "D-ZZALPHA", value: -0.02, lot_ballot: 6, inputs: divInputs(1, 13, 0.16, 0.18) },
    { id: "b08:m1:D-ZZALPHA:mark", kind: "mark", manager: "m1", candidate: "D-ZZALPHA", value: 1 },
  ] } },
];
const divState = (credited = [7, 8]) => ({
  ballot: 8,
  managers: [{ id: "m1", name: "m1", wealth: 71.16, escrow: 0, holdings: [], dividends: 0.16 }],
  dividends: {
    totals: { m1: 0.16 },
    contests: [
      { id: FIRST_STATE, party: "D", label: "Democratic primary, First State (fictional)", date: "2028-01-22", source: "x", pledged: 3949, holding_ballot: 6, pays_nobody: null,
        revisions: credited.map((c, index) => ({ index, recorded_at: "", recorded_by: "the-chair", source: "x", credited_at: c })),
        in_force: 1, delegates: { "D-ZZALPHA": 13, "D-ZZCHARLIE": 10 }, payouts: [], unheld: ["D-ZZCHARLIE"] },
      { id: "rep-zz-early", party: "R", label: "Republican caucuses, Early (fictional)", date: "2026-12-05", source: "x", pledged: 2429, holding_ballot: null,
        pays_nobody: "on or before the First Ballot's lock", revisions: [{ index: 0, credited_at: 2 }], in_force: 0, delegates: { "R-ZZBRAVO": 20 }, payouts: [], unheld: [] },
    ],
  },
});
const divPages = (over = {}) => buildPages({
  cfg, ballots, now: "2028-03-04T12:00", builtAt: "2028-03-04T12:00", locks: { 1: lock },
  ledgers: divLedgers, state: divState(), results: divResults, ...over,
});

test("delegate dividends: ledger rows are gathered and summed per delegate and per lot", () => {
  const model = siteModel({ cfg, ballots, ledgers: divLedgers, state: divState(), results: divResults, locks: { 1: lock } });
  assert.deepEqual(dividendLedgerRows(model).map((r) => r.kind), ["dividend", "dividend_adjustment"]);
  assert.equal(dividendTotals(model).get("m1"), 0.16);
  const [early, first] = contestRows(model);
  assert.equal(early.id, "rep-zz-early", "in date order");
  assert.equal(first.id, FIRST_STATE);
  assert.equal(first.date, "2028-01-22", "a js-yaml Date becomes a civil day");
  assert.equal(first.corrected, true);
  assert.equal(first.latest.index, 1);
  assert.equal(first.pending, false);
  assert.deepEqual(first.payouts.map((p) => [p.manager, p.candidate, p.lot_ballot, p.value, p.rows.length]), [["m1", "D-ZZALPHA", 6, 0.16, 2]]);
  assert.equal(early.pays_nobody, "on or before the First Ballot's lock");
  assert.deepEqual(dividendsByDelegate(model).map((d) => [d.manager, d.total, d.items.length]), [["m1", 0.16, 1]]);
});

test("The Floor: a Delegate count panel per party, with D/R letters, corrections, payouts and the sweep line from config", () => {
  const html = divPages()["index.html"];
  assert.match(html, /<h2 id="dc-h">Delegate count<\/h2>/);
  assert.match(html, /<span class="placard party-D" aria-hidden="true">D<\/span> Democratic <span class="muted small">3,949 pledged delegates \(proposed\)/);
  assert.match(html, /<span class="placard party-R" aria-hidden="true">R<\/span> Republican/);
  const row = /<tr id="contest-dem-zz-first-state">[\s\S]*?<\/tr>/.exec(html)?.[0];
  assert.ok(row, "the contest has a row");
  assert.match(row, /2028-01-22/);
  assert.match(row, /Zara Zzalpha<\/span> <span class="muted id">D-ZZALPHA<\/span> <strong class="num">13<\/strong>/, "the latest revision, with the candidate's label");
  assert.doesNotMatch(row, /D-ZZDELTA/, "a candidate who won nothing is not listed");
  assert.match(row, /Corrected<\/span> revision 2 of 2, recorded 2028-02-10 18:00 ET: one district re-allocated on certification/);
  assert.match(row, /href="the-record\.html#b08:m1:D-ZZALPHA:dividend_adjustment:dem-zz-first-state">m1<\/a> <strong class="num">\+ƒ0\.16<\/strong>/);
  assert.match(row, /D-ZZALPHA, Sixth Ballot stake, 2 rows/);
  assert.match(row, /Paid to nobody \(no stake held\): <span class="id">D-ZZCHARLIE<\/span>/);
  assert.match(row, /<li><span class="muted id">D-ZZCHARLIE<\/span> <strong class="num">10<\/strong>/, "no label: the id once");
  assert.match(html, /<tr id="contest-rep-zz-early">[\s\S]*?Nobody: on or before the First Ballot&#39;s lock/);
  const sweep = formatFavors(cfg.scoring.auction.lot_contracts * cfg.scoring.results.delegate_payout, cfg.scoring.auction.bid_tick);
  assert.ok(html.includes(`A sweep of every pledged delegate pays ${sweep} per stake`));
  assert.match(html, /Dividends by delegate/);
  assert.match(html, /Contest results are recorded facts with a cited source, not news/);
  assert.doesNotMatch(row, /Early state|early-state bonus/, "a contest that is not early has no placard and no split");
});

test("the leaderboard shows each delegate's dividends, and the final score counts them", () => {
  const html = divPages()["index.html"];
  assert.match(html, /<th scope="col" class="num" title="Delegate dividends credited so far[^"]*">Dividends<\/th>/);
  const m1 = /<tr>\s*<td class="rank">1<\/td>[\s\S]*?<\/tr>/.exec(html)?.[0];
  assert.match(m1, /<td class="num">ƒ0\.16<\/td>/);
  assert.match(html, /cash plus settled stakes plus every delegate dividend/);
  assert.equal(leaderboardRows(siteModel({ cfg, ballots, state })).every((r) => r.dividends === null), true, "before any ledger: a dash, not a zero");
});

test("a revision recorded after the last lock is shown as credited at the next lock", () => {
  const html = divPages({ state: divState([7, null]) })["index.html"];
  assert.match(html, /Recorded after the last lock: credited at the next lock\./);
});

test("a stale state.js without dividends still lists the recorded contests and the ledger payouts", () => {
  const html = divPages({ state })["index.html"];
  assert.match(html, /Democratic primary, First State \(fictional\)/);
  assert.match(html, /\+ƒ0\.16/);
  assert.match(html, /Nobody: on or before the First Ballot&#39;s lock/, "worked out from the calendar");
});

test("pre-season: the Delegate count panel explains itself and names the next scheduled contest", () => {
  const html = buildPages({ cfg, ballots, now: "2026-11-29T12:00", builtAt: "2026-11-29T12:00" })["index.html"];
  assert.match(html, /Delegate count/);
  assert.match(html, /No Democratic contest recorded yet\./);
  assert.match(html, /No Republican contest recorded yet\./);
  assert.doesNotMatch(html, /Dividends by delegate/);
  // The next scheduled contest carries the Early state placard when its
  // calendar event is early (read from config, not assumed).
  const next = siteModel({ cfg, ballots, now: "2026-11-29T12:00" }).events
    .find((e) => e.kind === "contest" && e.date && e.party === "D" && e.date >= "2026-11-29");
  assert.ok(next, "a dated Democratic contest is configured");
  const said = `Next scheduled: ${next.early ? `<span class="badge placard early mini">Early state</span> ` : ""}${esc(next.label)}, ${next.date}.`;
  assert.ok(html.includes(said), `the panel names ${next.id}${next.early ? " with its placard" : ""}`);
});

test("The Record: dividend rows say what they paid for, and every contest revision is listed", () => {
  const html = divPages()["the-record.html"];
  assert.match(html, /<tr id="b07:m1:D-ZZALPHA:dividend:dem-zz-first-state">/);
  assert.match(html, /Delegate dividend · dem-zz-first-state revision 1: 14 of 3,949 pledged × 100 contracts × 0\.5/);
  assert.match(html, /Dividend adjustment · dem-zz-first-state revision 2: 13 of 3,949 pledged[^<]*was ƒ0\.18, now ƒ0\.16 · ballot 6 stake/);
  assert.match(html, /credits 1 delegate dividend row\b/);
  assert.match(html, /<h2 id="cr-h">Contest results<\/h2>/);
  assert.match(html, /\(2 revisions\)/);
  assert.match(html, /Certified results \(fictional\) <span class="muted">— one district re-allocated on certification/);
  assert.match(html, /<td>Eighth Ballot<\/td>/, "the revision's crediting lock");
});

/* ------------------------------------------------------------ the early-state bonus */

// A fictional early contest linked to a configured early event (dem_new_hampshire,
// 2028-02-08): held over by the Seventh Ballot's stakes, credited at the Eighth.
const EARLY = "dem-zz-second-state";
const earlyRecord = (rev = {}) => ({
  id: EARLY, party: "D", label: "Democratic primary, Second State (fictional)", date: "2028-02-08", event: "dem_new_hampshire",
  source: "Secretary of state (fictional)",
  revisions: [{ recorded_at: "2028-02-09T10:00", recorded_by: "the-chair", delegates: { "D-ZZALPHA": 15, "D-ZZCHARLIE": 5 }, contest_delegates: 25, ...rev }],
});
// 100 x 0.5 x 15 / 3949 = 0.19 (delegate); 100 x 0.05 x 15 / 25 = 3.00 (early).
const earlyInputs = {
  contest: EARLY, contest_date: "2028-02-08", party: "D", revision: 0, recorded_at: "2028-02-09T10:00",
  delegates_won: 15, pledged: 3949, delegate_payout: 0.5, lot_contracts: 100,
  event: "dem_new_hampshire", early: true, contest_delegates: 25, early_state_bonus: 0.05,
  delegate_component: 0.19, early_component: 3, lot_id: "D-ZZALPHA", lot_ballot: 7, value: 3.19, credited_before: 0, source: "x",
};
const earlyLedgers = [
  { name: "ballot-08.yml", doc: { meta: { ballot: 8, label: "Eighth Ballot", kind: "ballot", lots_ballot: 7 }, leaderboard: lb(73.19), awards: [], rows: [
    { id: `b08:m1:D-ZZALPHA:dividend:${EARLY}`, kind: "dividend", manager: "m1", candidate: "D-ZZALPHA", value: 3.19, lot_ballot: 7, inputs: earlyInputs },
  ] } },
];
const earlyState = {
  ballot: 8,
  managers: [{ id: "m1", name: "m1", wealth: 73.19, escrow: 0, holdings: [], dividends: 3.19 }],
  dividends: {
    totals: { m1: 3.19 },
    contests: [{
      id: EARLY, party: "D", label: "Democratic primary, Second State (fictional)", date: "2028-02-08", source: "x", pledged: 3949,
      event: "dem_new_hampshire", early: true, contest_delegates: 25, holding_ballot: 7, pays_nobody: null,
      revisions: [{ index: 0, recorded_at: "2028-02-09T10:00", recorded_by: "the-chair", source: "x", contest_delegates: 25, credited_at: 8 }],
      in_force: 0, delegates: { "D-ZZALPHA": 15, "D-ZZCHARLIE": 5 },
      payouts: [{ manager: "m1", candidate: "D-ZZALPHA", lot_id: "D-ZZALPHA", lot_ballot: 7, value: 3.19, delegate_component: 0.19, early_component: 3, rows: [`b08:m1:D-ZZALPHA:dividend:${EARLY}`] }],
      unheld: ["D-ZZCHARLIE"],
    }],
  },
};
const earlyInput = (over = {}) => ({
  cfg, ballots, now: "2028-03-04T12:00", builtAt: "2028-03-04T12:00", locks: { 1: lock },
  ledgers: earlyLedgers, state: earlyState, results: { nominees: [], contests: [earlyRecord()] }, ...over,
});
const earlyRow = (html) => /<tr id="contest-dem-zz-second-state">[\s\S]*?<\/tr>/.exec(html)?.[0];

test("early-state bonus: an early contest carries its event, its own delegates and each payout's two components", () => {
  const [c] = contestRows(siteModel(earlyInput()));
  assert.equal(c.early, true);
  assert.equal(c.event, "dem_new_hampshire");
  assert.equal(c.contest_delegates, 25);
  assert.deepEqual(c.payouts.map((p) => [p.manager, p.value, p.delegate_component, p.early_component]), [["m1", 3.19, 0.19, 3]]);
  assert.equal(dividendsByDelegate(siteModel(earlyInput()))[0].items[0].early, true);
});

test("The Floor: an early contest has an Early state placard, its own delegate total and the split of each payout", () => {
  const html = buildPages(earlyInput())["index.html"];
  const row = earlyRow(html);
  assert.ok(row, "the contest has a row");
  assert.match(row, /<th scope="row"><span class="badge placard early">Early state<\/span> Democratic primary, Second State/, "a label, not colour alone");
  assert.match(row, /25 pledged delegates in this contest: the early-state bonus is split by them\./);
  assert.match(row, /<strong class="num">\+ƒ3\.19<\/strong>/);
  assert.match(row, /delegate dividend <span class="num">ƒ0\.19<\/span> \+ early-state bonus <span class="num">ƒ3\.00<\/span><\/span>/);
  assert.doesNotMatch(row, /in force/, "the components add up to the payout");
  // The panel states the bonus and the cap from config.
  assert.ok(html.includes(esc(earlyBonusLine(cfg))), "the early-state bonus sentence");
  assert.ok(html.includes(esc(dividendCapLine(cfg))), "the cap sentence");
  const per = formatFavors(earlySweepPayout(cfg.scoring), cfg.scoring.auction.bid_tick);
  assert.ok(html.includes(`plus ${per} per early contest swept`));
  assert.ok(html.includes(`sweeping an early state pays ${per} per stake`));
  // Dividends by delegate marks the early contest too.
  assert.match(html, /<span class="badge placard early mini">Early state<\/span> <a href="#contest-dem-zz-second-state">/);
});

test("early-state bonus: with a stale state.js the calendar link still marks the contest early", () => {
  const html = buildPages(earlyInput({ state }))["index.html"];
  assert.match(html, /<span class="badge placard early">Early state<\/span> Democratic primary, Second State/);
  const { event, ...noEvent } = earlyRecord();
  const row = earlyRow(buildPages(earlyInput({ state, results: { nominees: [], contests: [noEvent] } }))["index.html"]);
  assert.equal(event, "dem_new_hampshire");
  assert.doesNotMatch(row, /Early state/, "a record with no event pays no bonus, so it is not marked");
  assert.match(row, /25 pledged delegates in this contest\./, "contest_delegates is still shown for display");
});

test("early-state bonus: an early contest with no contest_delegates says its bonus cannot be paid yet", () => {
  const html = buildPages(earlyInput({ state, ledgers: [], results: { nominees: [], contests: [earlyRecord({ contest_delegates: undefined })] } }))["index.html"];
  assert.match(html, /The contest's own delegate total is not recorded, so its early-state bonus cannot be paid yet\./);
});

test("early-state bonus: a payout cut by the wealth floor names the value in force beside its split", () => {
  const ledgers = [earlyLedgers[0], { name: "ballot-09.yml", doc: { meta: { ballot: 9, label: "Ninth Ballot", kind: "ballot", lots_ballot: 8 }, leaderboard: lb(72), awards: [], rows: [
    { id: `b09:m1:D-ZZALPHA:dividend_adjustment:${EARLY}`, kind: "dividend_adjustment", manager: "m1", candidate: "D-ZZALPHA", value: -1, lot_ballot: 7,
      inputs: { ...earlyInputs, revision: 1, delegates_won: 10, delegate_component: 0.13, early_component: 2, value: 2.13, credited_before: 3.19, uncapped: -1.06, forgiven: 0.06 } },
  ] } }];
  const [c] = contestRows(siteModel(earlyInput({ ledgers })));
  assert.deepEqual([c.payouts[0].value, c.payouts[0].delegate_component, c.payouts[0].early_component], [2.19, 0.13, 2]);
  const html = buildPages(earlyInput({ ledgers }))["index.html"];
  assert.match(html, /early-state bonus <span class="num">ƒ2\.00<\/span> = ƒ2\.13 in force/);
});

test("The Record: an early dividend row shows both components, and the contest's revisions show its own delegate total", () => {
  const html = buildPages(earlyInput())["the-record.html"];
  assert.match(html, /Delegate dividend · dem-zz-second-state revision 1: 15 of 3,949 pledged × 100 contracts × 0\.5 · early-state bonus: 15 of 25 contest delegates × 100 contracts × 0\.05 · delegate dividend ƒ0\.19 \+ early-state bonus ƒ3\.00/);
  assert.match(html, /<summary><span class="placard party-D mini">D<\/span> <span class="badge placard early mini">Early state<\/span> 2028-02-08/);
  assert.match(html, /<span class="id">D-ZZCHARLIE<\/span> 5 <span class="muted">of 25<\/span>/);
});
