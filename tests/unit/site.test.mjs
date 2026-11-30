/* lib/site.js — the pure page renderers, on fictional ZZ data. */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildPages, siteModel, calendarStatus, favors, cents, NAV, PLEDGE_HREF, markdownHtml, briefingHtml,
  priceBoardRows, leaderboardRows, sparkline, REHEARSAL_TEXT, NA_TEXT,
} from "../../lib/site.js";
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
