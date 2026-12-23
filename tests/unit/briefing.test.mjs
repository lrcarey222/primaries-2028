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
  extractNumbers, extractCitations, parseStated, renderProse, countWords, citableRows, transactionRowId,
  derivedFacts, validateFloorReport, FLOOR_REPORT_SYSTEM, buildReportPrompt, weekNotes,
  renderReportMarkdown, dailyNoteMaxWords, validateDailyNote,
} from "../../lib/briefing.js";
import { NA } from "../../lib/na.js";
import { planFloorReport, runFloorReport, ledgerRowsOf, seasonYears, reportPath, latestScoredWeek } from "../../scripts/20_write_briefing.mjs";
import { loadConfigs } from "../../scripts/lib/io.js";
import { buildWeeks } from "../../lib/calendar.js";

const CFG = loadConfigs();

/* Fictional week 3 (ZZ candidates), in the shapes docs/design.md section 14 defines. */
const LEDGER_3 = { meta: { week: 3 }, rows: [
  { id: "w03:m1:D-ZZALPHA:move", week: 3, team: "m1", candidate: "D-ZZALPHA", kind: "move", value: 3.4 },
  { id: "w03:m1:R-ZZBRAVO:move", week: 3, team: "m1", candidate: "R-ZZBRAVO", kind: "move", value: -1.2 },
  { id: "w03:m2:D-ZZCHARLIE:move", week: 3, team: "m2", candidate: "D-ZZCHARLIE", kind: "move", value: { __na: true } },
  { id: "w03:m1:_:h2h", week: 3, team: "m1", candidate: "_", kind: "h2h", value: 2.4, inputs: { opponent: "m3", result: "win" } },
  { id: "w03:m3:_:h2h", week: 3, team: "m3", candidate: "_", kind: "h2h", value: 0, inputs: { opponent: "m1", result: "loss" } },
] };
const TX_3 = {
  meta: { k: 3, standings: ["m1", "m2", "m3"] },
  trades: [{ id: "m2-7f3a9c01", from: "m2", to: "m3", terms: { from_gives: { candidates: ["D-ZZCHARLIE"], faab: 0 }, to_gives: { candidates: ["D-ZZECHO"], faab: 5 } }, status: "done", reason: null }],
  waivers: [
    { id: "w03:waiver:m3:1", team: "m3", add: "R-ZZKILO", drop: "R-ZZGOLF", bid: 14, priority: 1, rank: 1, status: "won", reason: null },
    { id: "w03:waiver:m1:1", team: "m1", add: "R-ZZKILO", drop: "R-ZZBRAVO", bid: 9, priority: 1, rank: 2, status: "failed", reason: "taken" },
  ],
  faab_after: { m1: 100, m2: 105, m3: 81 },
  audit: [],
};

const ROWS = citableRows({ ledgerRows: LEDGER_3.rows, transactions: [TX_3] });
const DERIVED = derivedFacts({ weeks: [1, 2, 3, 4], years: [2027, 2028], teams: ["m1", "m2", "m3"], transactions: [TX_3], ledgerRows: LEDGER_3.rows });
const check = (text, words = null) => validateFloorReport({ text, rows: ROWS, derived: DERIVED, words });

/* ================================================================ mechanics */

test("citations are extracted with their row and stated value", () => {
  const [c] = extractCitations("m3 paid {{w03:waiver:m3:1|$14}} for it.");
  assert.equal(c.rowId, "w03:waiver:m3:1");
  assert.equal(c.stated, "$14");
  assert.equal(renderProse("m3 paid {{w03:waiver:m3:1|$14}} for it."), "m3 paid $14 for it.");
});

test("stated values read dollar signs, plus and unicode minus, and thousands", () => {
  assert.equal(parseStated("$14"), 14);
  assert.equal(parseStated("+3.4"), 3.4);
  assert.equal(parseStated("−1.2"), -1.2);
  assert.equal(parseStated("1,200"), 1200);
  assert.ok(Number.isNaN(parseStated("a lot")));
});

test("number extraction ignores ids, team names and row ids, and sees through $", () => {
  const got = extractNumbers("m3 claimed R-ZZKILO (w03:waiver:m3:1) for $14, and m1 scored 3.4.");
  assert.deepEqual(got.map((n) => n.value), [14, 3.4]);
});

/* ================================================================ citable rows */

test("ledger rows are citable by their own id; transactions by the claim id and derived FAAB ids", () => {
  const ids = ROWS.map((r) => r.id);
  assert.ok(ids.includes("w03:m1:D-ZZALPHA:move"));
  assert.ok(ids.includes("w03:waiver:m3:1"));
  assert.equal(ROWS.find((r) => r.id === "w03:waiver:m1:1").value, 9, "a failed claim's bid is citable too");
  assert.equal(transactionRowId.tradeFaab(3, "m2-7f3a9c01", "to"), "w03:trade:m2-7f3a9c01:to_faab");
  assert.ok(ids.includes("w03:trade:m2-7f3a9c01:to_faab"));
  assert.ok(!ids.includes("w03:trade:m2-7f3a9c01:from_faab"), "no dollars that way, nothing to cite");
  assert.equal(ROWS.find((r) => r.id === transactionRowId.faab(3, "m3")).value, 81);
});

test("an NA ledger row stays NA (citable as a gap, never as a figure)", () => {
  assert.equal(ROWS.find((r) => r.id === "w03:m2:D-ZZCHARLIE:move").value, NA);
});

/* ================================================================ the four ways to publish a lie */

test("A CITATION TO A ROW THAT DOES NOT EXIST FAILS", () => {
  const got = check("A big week: {{w03:m9:D-ZZALPHA:move|+40}}.");
  assert.equal(got.ok, false);
  assert.equal(got.violations[0].kind, "unknown_row");
});

test("A CITATION WITH THE WRONG VALUE FAILS", () => {
  const got = check("m3 paid {{w03:waiver:m3:1|$15}} for it.");
  assert.equal(got.ok, false);
  assert.equal(got.violations[0].kind, "wrong_value");
  assert.match(got.violations[0].detail, /value is 14/);
});

test("the value must match exactly", () => {
  assert.equal(check("D-ZZALPHA moved {{w03:m1:D-ZZALPHA:move|+3.4}}.").ok, true);
  assert.equal(check("D-ZZALPHA moved {{w03:m1:D-ZZALPHA:move|+3.5}}.").ok, false);
  assert.equal(check("D-ZZALPHA moved {{w03:m1:D-ZZALPHA:move|+3}}.").ok, false);
});

test("AN UNTAGGED FIGURE FAILS, otherwise the writer just stops tagging", () => {
  const got = check("m3 splashed out $23 on two claims.");
  assert.equal(got.ok, false);
  assert.equal(got.violations[0].kind, "uncited_figure");
  assert.ok(got.violations[0].context.includes("23"));
});

test("QUOTING AN NA ROW AS A NUMBER FAILS, but describing the gap passes", () => {
  const got = check("D-ZZCHARLIE moved {{w03:m2:D-ZZCHARLIE:move|0}}.");
  assert.equal(got.ok, false);
  assert.equal(got.violations[0].kind, "cited_na_row");
  assert.equal(check("Nobody could price m2's Democrat this week, which suits m2.").ok, true);
});

test("an unreadable stated value fails", () => {
  assert.equal(check("m3 paid {{w03:waiver:m3:1|plenty}}.").violations[0].kind, "unreadable_value");
});

/* ================================================================ what passes */

test("a fully cited report passes", () => {
  const text = [
    "Week 3 is in the books. m3 bid {{w03:waiver:m3:1|$14}} for a free agent and got it,",
    "outbidding m1's {{w03:waiver:m1:1|$9}}, and now sits on {{w03:faab:m3|$81}}.",
    "m1 took the matchup anyway, {{w03:m1:_:h2h|+2.4}}, behind a {{w03:m1:D-ZZALPHA:move|+3.4}} week from its Democrat.",
  ].join(" ");
  const got = check(text);
  assert.deepEqual(got.violations, []);
  assert.equal(got.citations.length, 5);
});

test("WEEK NUMBERS, YEARS AND COUNTS ARE DERIVED FACTS, AND ONLY THOSE", () => {
  assert.equal(check("Week 4 lands in 2028, and all 3 teams are on notice.").ok, true);
  assert.equal(check("2 claims went in and 1 won; 1 trade went through.").ok, true);
  assert.equal(check("Week 4 lands in 2031.").ok, false);
  assert.equal(check("All 9 teams.").ok, false);
});

test("A TEAM'S WEEK TOTAL IS DERIVED (a sum of cited rows), NA rows excluded", () => {
  const total = DERIVED.find((d) => d.why === "m1's ledger total for week 3");
  assert.equal(total.value, 4.6, "3.4 - 1.2 + 2.4");
  assert.ok(!DERIVED.some((d) => d.why.startsWith("m2's ledger total")), "an NA row is not summed as zero");
});

test("every violation is reported, not just the first", () => {
  const got = check("m3 paid {{w03:waiver:m3:1|$15}} and 40 elsewhere, plus {{w03:nope:x:y|3}}.");
  assert.deepEqual(new Set(got.violations.map((v) => v.kind)), new Set(["wrong_value", "uncited_figure", "unknown_row"]));
});

test("the configured word range is enforced", () => {
  const words = CFG.scoring.briefing.weekly_words;
  const got = check("Too short.", words);
  assert.equal(got.ok, false);
  assert.equal(got.violations[0].kind, "length");
  assert.equal(countWords("one {{w03:waiver:m3:1|$14}} three"), 3);
});

/* ================================================================ the prompt */

test("GUARDRAIL 8 IS IN THE FLOOR REPORT PROMPT, EXPLICITLY", () => {
  assert.match(FLOOR_REPORT_SYSTEM, /humour points at the managers,\s+never at real people/i);
  assert.match(FLOOR_REPORT_SYSTEM, /no invented quotes from\s+real people/i);
  assert.match(FLOOR_REPORT_SYSTEM, /name them only factually\s+and neutrally/i);
  assert.match(FLOOR_REPORT_SYSTEM, /2028 US presidential\s+nominations/);
  assert.doesNotMatch(FLOOR_REPORT_SYSTEM, /midterm|press secretary|Favors|Pledge Card|ballot/i);
});

test("the prompt lists quotable rows, NA rows apart, derived facts, notes and the word range", () => {
  const p = buildReportPrompt({ week: 3, rows: ROWS, notes: weekNotes({ ledger: LEDGER_3, transactions: [TX_3] }), derived: DERIVED, words: { min: 300, max: 600 } });
  assert.match(p, /Week 3, just scored/);
  assert.match(p, /w03:waiver:m3:1 {2}14/);
  assert.match(p, /ROWS THAT ARE NA[\s\S]*w03:m2:D-ZZCHARLIE:move/);
  assert.match(p, /m1 beat m3/);
  assert.match(p, /m3 added R-ZZKILO, dropping R-ZZGOLF/);
  assert.match(p, /m1's claim for R-ZZKILO failed \(taken\)/);
  assert.match(p, /m2 traded D-ZZCHARLIE to m3 for D-ZZECHO/);
  assert.match(p, /300 to 600 words/);
});

test("the published markdown is the rendered prose, with every citation kept for audit", () => {
  const md = renderReportMarkdown({ week: 3, text: "m3 paid {{w03:waiver:m3:1|$14}}.", generatedAt: "t", model: "x" });
  assert.match(md, /^# The Floor Report: Week 3/);
  assert.match(md, /w03:waiver:m3:1 = \$14/);
  assert.match(md, /\nm3 paid \$14\.\n/);
});

test("a daily note obeys the configured word limit and the same citation rule", () => {
  const max = dailyNoteMaxWords(CFG.scoring);
  assert.equal(max, CFG.scoring.briefing.daily_note_max_words);
  assert.equal(validateDailyNote({ text: "m3 paid {{w03:waiver:m3:1|$14}}.", rows: ROWS, maxWords: max }).ok, true);
  assert.equal(validateDailyNote({ text: Array(max + 1).fill("word").join(" "), rows: ROWS, maxWords: max }).ok, false);
});

/* ================================================================ scripts/20_write_briefing.mjs */

const tmpLeague = () => {
  const dir = mkdtempSync(join(tmpdir(), "sd-floor-"));
  mkdirSync(join(dir, "transactions"), { recursive: true });
  mkdirSync(join(dir, "ledger"), { recursive: true });
  writeFileSync(join(dir, "transactions", "week-03.yml"), yaml.dump(TX_3));
  writeFileSync(join(dir, "ledger", "week-03.yml"), yaml.dump(LEDGER_3));
  return dir;
};
const GOOD = [
  "Week 3 is in the books. m3 bid {{w03:waiver:m3:1|$14}} for a free agent and got it,",
  "outbidding m1's {{w03:waiver:m1:1|$9}}, and now sits on {{w03:faab:m3|$81}}.",
].join(" ");
const fakeClient = (text) => ({ messages: { create: async () => ({ stop_reason: "end_turn", content: [{ type: "text", text }], usage: {} }) } });
const loose = { ...CFG, scoring: { ...CFG.scoring, briefing: { ...CFG.scoring.briefing, weekly_words: { min: 1, max: 600 } } } };

test("before any week is scored there is no report", () => {
  const empty = mkdtempSync(join(tmpdir(), "sd-floor-empty-"));
  try {
    const plan = planFloorReport({ configs: CFG, leagueDir: empty });
    assert.equal(plan.status, "skipped");
    assert.match(plan.reason, /pre-season/);
    assert.equal(planFloorReport({ configs: CFG, week: 2, leagueDir: empty }).status, "skipped");
  } finally {
    rmSync(empty, { recursive: true, force: true });
  }
});

test("the plan is keyed by the week just scored", () => {
  const dir = tmpLeague();
  try {
    assert.equal(latestScoredWeek(dir), 3);
    const plan = planFloorReport({ configs: CFG, leagueDir: dir });
    assert.equal(plan.status, "ready");
    assert.equal(plan.week, 3);
    assert.equal(plan.path, reportPath(dir, 3));
    assert.match(plan.path, /week-03\.md$/);
    assert.ok(plan.derived.some((d) => d.value === CFG.league.league.season));
    assert.ok(plan.rows.some((r) => r.id === "w03:faab:m3"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("NO API KEY: NO REPORT, NOTHING WRITTEN", async () => {
  const dir = tmpLeague();
  try {
    const r = await runFloorReport({ configs: CFG, leagueDir: dir, client: null });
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
    const r = await runFloorReport({ configs: loose, leagueDir: dir, client: fakeClient("m3 spent $123 and regrets nothing.") });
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
    const r = await runFloorReport({ configs: loose, leagueDir: dir, client: boom });
    assert.equal(r.status, "skipped");
    assert.match(r.reason, /overloaded/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a valid report is written once, and not overwritten without force", async () => {
  const dir = tmpLeague();
  try {
    const r = await runFloorReport({ configs: loose, leagueDir: dir, client: fakeClient(GOOD), generatedAt: "t" });
    assert.equal(r.status, "written");
    const md = readFileSync(r.path, "utf8");
    assert.match(md, /bid \$14 for a free agent/);
    assert.match(md, /w03:faab:m3 = \$81/);
    const again = await runFloorReport({ configs: loose, leagueDir: dir, client: fakeClient(GOOD) });
    assert.equal(again.status, "skipped");
    assert.match(again.reason, /already exists/);
    const forced = await runFloorReport({ configs: loose, leagueDir: dir, client: fakeClient(GOOD), force: true });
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
    await runFloorReport({ configs: loose, leagueDir: dir, client });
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
  const weeks = buildWeeks(CFG.league.calendar);
  const years = seasonYears(CFG.league, weeks);
  assert.ok(years.includes(CFG.league.league.season));
  assert.deepEqual(years, [...new Set(weeks.map((w) => Number(w.lock_date.slice(0, 4))).concat(CFG.league.league.season))].sort());
});
