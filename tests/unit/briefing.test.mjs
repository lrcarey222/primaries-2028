/* The Floor Report: citation validation (lib/briefing.js) and the weekly run
   (scripts/20_write_briefing.mjs).

   "An LLM inventing a stat here would be worse than no report at all." These
   tests are adversarial: each is a way a model could put a false number into
   published prose, and the assertion is that nothing is published. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import yaml from "js-yaml";
import {
  extractNumbers, extractCitations, parseStated, renderProse, countWords, citableRows, ballotRowId,
  derivedFacts, validateFloorReport, FLOOR_REPORT_SYSTEM, buildReportPrompt, ballotNotes,
  renderReportMarkdown, dailyNoteMaxWords, validateDailyNote,
} from "../../lib/briefing.js";
import { NA } from "../../lib/na.js";
import { planFloorReport, runFloorReport, ledgerRowsOf, seasonYears, reportPath } from "../../scripts/20_write_briefing.mjs";
import { loadConfigs } from "../../scripts/lib/io.js";
import { buildBallots } from "../../lib/calendar.js";

const CFG = loadConfigs();

/* Fictional ballot 1 (ZZ candidates), in the shapes docs/design.md section 5-6 define. */
const BALLOT_1 = {
  meta: { ballot: 1, seed: "zz", commit_hashes: [], resolved_at: "2026-12-15T09:00" },
  managers: [
    { id: "m1", wealth_in: 60, spent: 32.5, cash_left: 27.5, card_status: "revealed" },
    { id: "m2", wealth_in: 60, spent: 0, cash_left: 60, card_status: "missing" },
    { id: "m3", wealth_in: 60, spent: 21, cash_left: 39, card_status: "revealed" },
  ],
  lots: [
    { lot_id: "L01", candidate: "D-ZZALPHA", party: "D", reserve: 22, p_lock: 0.22, winner: "m1", price: 24.5, second_bid: 24.5, pass: 1 },
    { lot_id: "L02", candidate: "R-ZZBRAVO", party: "R", reserve: 8, p_lock: 0.08, winner: "m1", price: 8, second_bid: null, pass: 2 },
    { lot_id: "L03", candidate: "D-ZZCHARLIE", party: "D", reserve: 21, p_lock: 0.21, winner: "m3", price: 21, second_bid: null, pass: 1 },
    { lot_id: "L04", candidate: "R-ZZDELTA", party: "R", reserve: 3, p_lock: 0.03, winner: null, price: null, second_bid: null, pass: null },
  ],
  audit: [],
};
const LEDGER_1 = { rows: [
  { id: "b01:m1:D-ZZALPHA:premium", ballot: 1, manager: "m1", candidate: "D-ZZALPHA", kind: "premium", value: -2.5 },
  { id: "b01:m1:_:stipend", ballot: 1, manager: "m1", candidate: "_", kind: "stipend", value: 5 },
  { id: "b01:m3:D-ZZCHARLIE:mark", ballot: 1, manager: "m3", candidate: "D-ZZCHARLIE", kind: "mark", value: { __na: true } },
] };

const ROWS = citableRows({ ledgerRows: LEDGER_1.rows, ballots: [BALLOT_1] });
const DERIVED = derivedFacts({
  ballotNumbers: [1, 2, 3], years: [2026, 2027, 2028], week: 2, managers: ["m1", "m2", "m3"],
  ballots: [BALLOT_1], ledgerRows: LEDGER_1.rows,
});
const check = (text, words = null) => validateFloorReport({ text, rows: ROWS, derived: DERIVED, words });

/* ================================================================ mechanics */

test("citations are extracted with their row and stated value", () => {
  const [c] = extractCitations("m1 paid {{b01:lot:L01:price|ƒ24.5}} for it.");
  assert.equal(c.rowId, "b01:lot:L01:price");
  assert.equal(c.stated, "ƒ24.5");
  assert.equal(renderProse("m1 paid {{b01:lot:L01:price|ƒ24.5}} for it."), "m1 paid ƒ24.5 for it.");
});

test("stated values read Favors signs, plus and unicode minus, and thousands", () => {
  assert.equal(parseStated("ƒ24.5"), 24.5);
  assert.equal(parseStated("+5"), 5);
  assert.equal(parseStated("−2.5"), -2.5);
  assert.equal(parseStated("1,200"), 1200);
  assert.ok(Number.isNaN(parseStated("a lot")));
});

test("number extraction ignores ids, delegate names and row ids, and sees through ƒ", () => {
  const got = extractNumbers("m1 bought D-ZZALPHA (b01:m1:_:stipend) for ƒ24.5, and m2 sat on 60.");
  assert.deepEqual(got.map((n) => n.value), [24.5, 60]);
});

/* ================================================================ citable rows */

test("ledger rows are citable by their own id; ballot records by derived ids", () => {
  const ids = ROWS.map((r) => r.id);
  assert.ok(ids.includes("b01:m1:D-ZZALPHA:premium"));
  assert.ok(ids.includes(ballotRowId.lot(1, "L01", "price")));
  assert.equal(ballotRowId.lot(1, "L01", "price"), "b01:lot:L01:price");
  assert.equal(ballotRowId.manager(3, "m2", "cash_left"), "b03:mgr:m2:cash_left");
  assert.ok(!ids.includes("b01:lot:L04:price"), "an unsold lot has no price to cite");
  assert.ok(ids.includes("b01:lot:L04:reserve"));
});

test("an NA ledger row stays NA (citable as a gap, never as a figure)", () => {
  const na = ROWS.find((r) => r.id === "b01:m3:D-ZZCHARLIE:mark");
  assert.equal(na.value, NA);
});

/* ================================================================ the four ways to publish a lie */

test("A CITATION TO A ROW THAT DOES NOT EXIST FAILS", () => {
  const got = check("A big ballot: {{b01:m9:D-ZZALPHA:mark|+40}}.");
  assert.equal(got.ok, false);
  assert.equal(got.violations[0].kind, "unknown_row");
});

test("A CITATION WITH THE WRONG VALUE FAILS", () => {
  const got = check("m1 paid {{b01:lot:L01:price|ƒ25.0}} for it.");
  assert.equal(got.ok, false);
  assert.equal(got.violations[0].kind, "wrong_value");
  assert.match(got.violations[0].detail, /value is 24\.5/);
});

test("the value must match to the cent", () => {
  assert.equal(check("A premium of {{b01:m1:D-ZZALPHA:premium|-2.5}}.").ok, true);
  assert.equal(check("A premium of {{b01:m1:D-ZZALPHA:premium|-2.4}}.").ok, false);
  assert.equal(check("A premium of {{b01:m1:D-ZZALPHA:premium|-3}}.").ok, false);
});

test("AN UNTAGGED FIGURE FAILS, otherwise the writer just stops tagging", () => {
  const got = check("m1 splashed out ƒ32.5 on two stakes.");
  assert.equal(got.ok, false);
  assert.equal(got.violations[0].kind, "uncited_figure");
  assert.ok(got.violations[0].context.includes("32.5"));
});

test("QUOTING AN NA ROW AS A NUMBER FAILS, but describing the gap passes", () => {
  const got = check("m3's stake moved {{b01:m3:D-ZZCHARLIE:mark|0}}.");
  assert.equal(got.ok, false);
  assert.equal(got.violations[0].kind, "cited_na_row");
  assert.equal(check("Nobody could price m3's stake this week, which suits m3.").ok, true);
});

test("an unreadable stated value fails", () => {
  assert.equal(check("m1 paid {{b01:lot:L01:price|plenty}}.").violations[0].kind, "unreadable_value");
});

/* ================================================================ what passes */

test("a fully cited report passes", () => {
  const text = [
    "Ballot 1 is in the books, and m1 did not come to save.",
    "Paying {{b01:lot:L01:price|ƒ24.5}} for a stake reserved at {{b01:lot:L01:reserve|ƒ22}} is a premium of",
    "{{b01:m1:D-ZZALPHA:premium|−2.5}}, gone for good. m2 never revealed and is sitting on",
    "{{b01:mgr:m2:cash_left|ƒ60}}, like a dragon on a very small hoard.",
  ].join(" ");
  const got = check(text);
  assert.deepEqual(got.violations, []);
  assert.equal(got.citations.length, 4);
});

test("BALLOT NUMBERS, YEARS AND COUNTS ARE DERIVED FACTS, AND ONLY THOSE", () => {
  assert.equal(check("Ballot 2 lands in 2027, and all 3 delegates are on notice.").ok, true);
  assert.equal(check("Four lots were offered: 4 of them, and 3 sold.").ok, true);
  assert.equal(check("1 card went missing.").ok, true);
  assert.equal(check("Ballot 2 lands in 2031.").ok, false);
  assert.equal(check("All 9 delegates.").ok, false);
});

test("A DELEGATE'S BALLOT TOTAL IS DERIVED (a sum of cited rows), NA rows excluded", () => {
  const total = DERIVED.find((d) => d.why === "m1's ledger total for 1");
  assert.equal(total.value, 2.5, "-2.5 + 5");
  assert.ok(!DERIVED.some((d) => d.why.startsWith("m3's ledger total")), "an NA row is not summed as zero");
});

test("every violation is reported, not just the first", () => {
  const got = check("m1 paid {{b01:lot:L01:price|ƒ25}} and 40 elsewhere, plus {{b01:nope:x:y|3}}.");
  assert.deepEqual(new Set(got.violations.map((v) => v.kind)), new Set(["wrong_value", "uncited_figure", "unknown_row"]));
});

test("the configured word range is enforced", () => {
  const words = CFG.scoring.briefing.weekly_words;
  const got = check("Too short.", words);
  assert.equal(got.ok, false);
  assert.equal(got.violations[0].kind, "length");
  assert.equal(countWords("one {{b01:lot:L01:price|ƒ24.5}} three"), 3);
});

/* ================================================================ the prompt */

test("GUARDRAIL 8 IS IN THE FLOOR REPORT PROMPT, EXPLICITLY", () => {
  // The prompt wraps, so match across whitespace rather than assuming adjacency.
  assert.match(FLOOR_REPORT_SYSTEM, /humour points at the delegates,\s+never at real people/i);
  assert.match(FLOOR_REPORT_SYSTEM, /no invented quotes from\s+real people/i);
  assert.match(FLOOR_REPORT_SYSTEM, /name them only factually\s+and neutrally/i);
  assert.match(FLOOR_REPORT_SYSTEM, /2028 US presidential nominations/);
  assert.doesNotMatch(FLOOR_REPORT_SYSTEM, /midterm|standings|press secretary|week total/i);
});

test("the prompt lists quotable rows, NA rows apart, derived facts, notes and the word range", () => {
  const p = buildReportPrompt({
    ballot: { ballot: 1, label: "First Ballot" }, week: 2, rows: ROWS, notes: ballotNotes([BALLOT_1]),
    derived: DERIVED, words: { min: 300, max: 600 },
  });
  assert.match(p, /First Ballot, week 2/);
  assert.match(p, /b01:lot:L01:price {2}24\.5/);
  assert.match(p, /ROWS THAT ARE NA[\s\S]*b01:m3:D-ZZCHARLIE:mark/);
  assert.match(p, /m2's card was missing/);
  assert.match(p, /unsold: R-ZZDELTA/);
  assert.match(p, /300 to 600 words/);
});

test("the published markdown is the rendered prose, with every citation kept for audit", () => {
  const md = renderReportMarkdown({ ballot: { ballot: 1, label: "First Ballot" }, week: 2, text: "m1 paid {{b01:lot:L01:price|ƒ24.5}}.", generatedAt: "t", model: "x" });
  assert.match(md, /^# The Floor Report: First Ballot, week 2/);
  assert.match(md, /b01:lot:L01:price = ƒ24\.5/);
  assert.match(md, /\nm1 paid ƒ24\.5\.\n/);
});

test("a daily note obeys the configured word limit and the same citation rule", () => {
  const max = dailyNoteMaxWords(CFG.scoring);
  assert.equal(max, CFG.scoring.briefing.daily_note_max_words);
  assert.equal(validateDailyNote({ text: "m1 paid {{b01:lot:L01:price|ƒ24.5}}.", rows: ROWS, maxWords: max }).ok, true);
  assert.equal(validateDailyNote({ text: Array(max + 1).fill("word").join(" "), rows: ROWS, maxWords: max }).ok, false);
});

/* ================================================================ scripts/20_write_briefing.mjs */

const tmpLeague = () => {
  const dir = mkdtempSync(join(tmpdir(), "sd-floor-"));
  mkdirSync(join(dir, "ballots"), { recursive: true });
  mkdirSync(join(dir, "ledger"), { recursive: true });
  writeFileSync(join(dir, "ballots", "ballot-01.yml"), yaml.dump(BALLOT_1));
  writeFileSync(join(dir, "ledger", "ballot-01.yml"), yaml.dump(LEDGER_1));
  return dir;
};
// Ballot 1 locks at the end of its lock day; this is eight days later: week 2.
const BALLOTS = buildBallots(CFG.league.calendar);
const NOW = (() => {
  const [d] = BALLOTS[0].locks_at.split("T");
  const t = new Date(`${d}T12:00:00Z`);
  t.setUTCDate(t.getUTCDate() + 8);
  return `${t.toISOString().slice(0, 10)}T12:00`;
})();

const GOOD = [
  "Ballot 1 is in the books, and m1 did not come to save. Paying {{b01:lot:L01:price|ƒ24.5}} for a stake",
  "reserved at {{b01:lot:L01:reserve|ƒ22}} is a premium of {{b01:m1:D-ZZALPHA:premium|-2.5}}, gone for good.",
  "m2 never revealed and is sitting on {{b01:mgr:m2:cash_left|ƒ60}}.",
].join(" ");
const fakeClient = (text) => ({ messages: { create: async () => ({ stop_reason: "end_turn", content: [{ type: "text", text }], usage: {} }) } });
const loose = { ...CFG, scoring: { ...CFG.scoring, briefing: { ...CFG.scoring.briefing, weekly_words: { min: 1, max: 600 } } } };

test("before the first lock there is no report", () => {
  const plan = planFloorReport({ configs: CFG, now: "2026-11-29T12:00", leagueDir: tmpdir() });
  assert.equal(plan.status, "skipped");
  assert.match(plan.reason, /pre-season/);
});

test("a window with no resolved ballot or ledger yet has no report", () => {
  const empty = mkdtempSync(join(tmpdir(), "sd-floor-empty-"));
  try {
    assert.equal(planFloorReport({ configs: CFG, now: NOW, leagueDir: empty }).status, "skipped");
  } finally {
    rmSync(empty, { recursive: true, force: true });
  }
});

test("the plan is keyed by ballot window and week", () => {
  const dir = tmpLeague();
  try {
    const plan = planFloorReport({ configs: CFG, now: NOW, leagueDir: dir });
    assert.equal(plan.status, "ready");
    assert.equal(plan.ballot.ballot, 1);
    assert.equal(plan.week, 2);
    assert.equal(plan.path, reportPath(dir, 1, 2));
    assert.match(plan.path, /ballot-01-w2\.md$/);
    assert.ok(plan.derived.some((d) => d.value === CFG.league.league.season));
    assert.ok(plan.rows.some((r) => r.id === "b01:mgr:m2:cash_left"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("NO API KEY: NO REPORT, NOTHING WRITTEN", async () => {
  const dir = tmpLeague();
  try {
    const r = await runFloorReport({ configs: CFG, now: NOW, leagueDir: dir, client: null });
    assert.equal(r.status, "skipped");
    assert.match(r.reason, /ANTHROPIC_API_KEY/);
    assert.equal(existsSync(join(dir, "briefings")), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("A REPORT THAT FAILS VALIDATION IS NOT PUBLISHED", async () => {
  const dir = tmpLeague();
  try {
    const r = await runFloorReport({ configs: loose, now: NOW, leagueDir: dir, client: fakeClient("m1 spent ƒ32.5 and regrets nothing.") });
    assert.equal(r.status, "rejected");
    assert.equal(r.violations[0].kind, "uncited_figure");
    assert.equal(existsSync(join(dir, "briefings")), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a failed model call is a skipped week, not a crash", async () => {
  const dir = tmpLeague();
  try {
    const boom = { messages: { create: async () => { throw new Error("overloaded"); } } };
    const r = await runFloorReport({ configs: loose, now: NOW, leagueDir: dir, client: boom });
    assert.equal(r.status, "skipped");
    assert.match(r.reason, /overloaded/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a valid report is written once, and not overwritten without force", async () => {
  const dir = tmpLeague();
  try {
    const r = await runFloorReport({ configs: loose, now: NOW, leagueDir: dir, client: fakeClient(GOOD), generatedAt: NOW });
    assert.equal(r.status, "written");
    const md = readFileSync(r.path, "utf8");
    assert.match(md, /paying ƒ24\.5|Paying ƒ24\.5/);
    assert.match(md, /b01:mgr:m2:cash_left = ƒ60/);
    const again = await runFloorReport({ configs: loose, now: NOW, leagueDir: dir, client: fakeClient(GOOD) });
    assert.equal(again.status, "skipped");
    assert.match(again.reason, /already exists/);
    const forced = await runFloorReport({ configs: loose, now: NOW, leagueDir: dir, client: fakeClient(GOOD), force: true });
    assert.equal(forced.status, "written");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the request uses the configured model, effort and report token ceiling", async () => {
  const dir = tmpLeague();
  try {
    let req;
    const client = { messages: { create: async (r) => { req = r; return { stop_reason: "end_turn", content: [{ type: "text", text: GOOD }], usage: {} }; } } };
    await runFloorReport({ configs: loose, now: NOW, leagueDir: dir, client });
    assert.equal(req.model, CFG.scoring.briefing.llm.model);
    assert.equal(req.max_tokens, CFG.scoring.briefing.report_max_tokens);
    assert.equal(req.output_config.effort, CFG.scoring.briefing.llm.effort);
    assert.equal(req.system, FLOOR_REPORT_SYSTEM);
    assert.ok(!("temperature" in req));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("helpers: ledger files of any top-level key; season years include every lock year", () => {
  assert.equal(ledgerRowsOf({ rows: [1] }).length, 1);
  assert.equal(ledgerRowsOf([1, 2]).length, 2);
  assert.deepEqual(ledgerRowsOf(undefined), []);
  const years = seasonYears(CFG.league, BALLOTS);
  assert.ok(years.includes(CFG.league.league.season));
  assert.deepEqual(years, [...new Set(BALLOTS.map((b) => Number(b.lock_date.slice(0, 4))).concat(CFG.league.league.season))].sort());
});

test("citable rows work on a real resolver record (tests/fixtures/league/season-basic)", () => {
  const doc = yaml.load(readFileSync(join(import.meta.dirname, "..", "fixtures", "league", "season-basic", "ballots", "ballot-01.yml"), "utf8"));
  const rows = citableRows({ ballots: [doc] });
  const lot = doc.lots.find((l) => l.winner);
  const id = ballotRowId.lot(1, lot.lot_id, "price");
  assert.equal(rows.find((r) => r.id === id).value, lot.price);
  const text = `${lot.winner} paid {{${id}|ƒ${lot.price}}} on Ballot 1.`;
  const derived = derivedFacts({ ballotNumbers: [1], managers: doc.managers.map((m) => m.id), ballots: [doc] });
  assert.deepEqual(validateFloorReport({ text, rows, derived }).violations, []);
});
