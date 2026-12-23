/* Static analysis — guardrails 1, 3 and 9, plus the vocabulary rule.
   These are the tests that stop the discipline eroding six months into a season.

   GUARDRAIL 1 (docs/design.md section 10.1): no candidate-id-shaped token
   (D-ABC..., R-ABC...) except the fixture prefix ZZ, and no percent-like literal,
   in lib/, hand-written config/*.yml, or browser code (site/, team/). Fixtures
   may only use ZZ candidate ids. Generated files are exempt: they are written
   from ingested data, which is where real names belong. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, existsSync, statSync } from "node:fs";
import { join, extname } from "node:path";
import { readText, paths, relative } from "../../scripts/lib/io.js";
import {
  stripNonCode, stripComments, linesWith, findNumbers,
  findCandidateIds, findPercentLiterals, stripYamlComments, isGenerated,
} from "./scan-helpers.mjs";

const LIB = paths.from("lib");
const libFiles = readdirSync(LIB).filter((f) => f.endsWith(".js")).map((f) => paths.from("lib", f));

/* Structural identities only. Anything else in lib/ is either a point value that
   belongs in config/scoring.yml, or needs a one-line justification. */
const ALLOWED = new Set([0, 1]);
const MARKER = "literal-ok:";

test("lib/ is not empty — the scan would otherwise pass vacuously", () => {
  assert.ok(libFiles.length >= 4, `expected several modules in lib/, found ${libFiles.length}`);
});

test("GUARDRAIL 3 — no unjustified numeric literals in lib/", () => {
  const offenders = [];
  for (const file of libFiles) {
    const src = readText(file);
    const excused = linesWith(src, MARKER);
    for (const n of findNumbers(stripNonCode(src))) {
      if (ALLOWED.has(n.value)) continue;
      if (excused.has(n.line)) continue;
      offenders.push(`${relative(file)}:${n.line} — ${n.text}`);
    }
  }
  assert.deepEqual(
    offenders,
    [],
    `Numeric literals in lib/ without a "// ${MARKER} <reason>" comment on the same line.\n` +
      `Point values belong in config/scoring.yml (GUARDRAIL 3). Structural constants need a reason.\n` +
      offenders.map((o) => `  ${o}`).join("\n"),
  );
});

test("the literal scanner is not fooled by regexes, strings or comments", () => {
  const src = [
    'const re = /^\\d{4}-\\d{2}$/;',
    'const msg = "pays 300 points";',
    "// a comment mentioning 42",
    "/* block mentioning 99 */",
    "const t = `template with 77`;",
    "const real = 60;",
  ].join("\n");
  const numbers = findNumbers(stripNonCode(src)).map((n) => n.value);
  assert.deepEqual(numbers, [60], "only the genuine code literal should be found");
});

test("THE SCANNER SURVIVES NESTED TEMPLATE LITERALS", () => {
  // It did not. A template hole containing another template desynced it: the
  // outer literal was closed at the INNER backtick and everything after was read
  // as code. That made guardrail 3 silently UNDER-report — lib/site.js was the
  // first file here with nested templates, and fixing the scanner revealed six
  // more literals it had been walking past.
  const src = [
    'const a = `<ul class="x">${n ? `<li>${v}</li>` : ``}</ul>`;',
    "const real = 60;",
    "const b = `Tuesday November 3`;",
  ].join("\n");
  const numbers = findNumbers(stripNonCode(src));
  assert.deepEqual(numbers.map((n) => n.value), [60],
    "only the genuine code literal should be found; markup inside templates is not code");
});

test("code inside a template hole is still scanned", () => {
  // Blanking the whole literal would be the other failure: a magic number in an
  // interpolated expression would hide inside the markup.
  const numbers = findNumbers(stripNonCode("const a = `width:${w * 37}%`;"));
  assert.deepEqual(numbers.map((n) => n.value), [37]);
});

test("STRIPCOMMENTS SURVIVES NESTED TEMPLATES TOO", () => {
  // It did not, and it is the scanner the import check runs on. Treating a
  // backtick as an ordinary quote closed the outer literal at the inner one, and
  // afterwards an apostrophe in prose opened a phantom string that swallowed the
  // next comment. lib/site.js's Decision '26 page made it visible: the import
  // check reported the words "not called yet" as a module specifier.
  const src = [
    'const a = `${x ? `Decision \'26` : ``}`;',
    "/* a comment mentioning ./nope.js */",
    'import { y } from "./real.js";',
  ].join("\n");
  const specs = [...stripComments(src).matchAll(/from\s+["']([^"']+)["']/g)].map((m) => m[1]);
  assert.deepEqual(specs, ["./real.js"]);
});

test("stripComments keeps string content that stripNonCode blanks", () => {
  const src = 'import { a } from "./x.js"; const n = 42;';
  assert.match(stripComments(src), /"\.\/x\.js"/);
  assert.doesNotMatch(stripNonCode(src), /x\.js/);
  // Both still remove comments and both still see real code.
  assert.deepEqual(findNumbers(stripComments(src)).map((n) => n.value), [42]);
});

test("REGRESSION: the number scanner sees hex, octal, binary, separators, leading dots, exponents and BigInt", () => {
  const src = "const a = 0x3e8; const b = 1_000; const c = .25; const d = 0b101; const e = 0o17; const f = 1e3; const g = 10n; const h = 2.5e-3;";
  const got = findNumbers(stripNonCode(src)).map((n) => [n.text, n.value]);
  assert.deepEqual(got, [["0x3e8", 1000], ["1_000", 1000], [".25", 0.25], ["0b101", 5], ["0o17", 15], ["1e3", 1000], ["10n", 10], ["2.5e-3", 0.0025]]);
  assert.deepEqual(findNumbers(stripNonCode("const x1_000 = a.b25; f(x.y);")), [], "identifiers and member names are not numbers");
});

test("REGRESSION: the purity rules catch dynamic imports, bare new Date, Web Crypto randomness and computed globals", () => {
  const impure = (line) => IMPURITIES.some((r) => r.pattern.test(stripNonCode(line)));
  for (const line of [
    'const fs = await import("node:fs");',
    "const t = new Date;",
    "const t = new Date();",
    "crypto.getRandomValues(buf);",
    "const id = crypto.randomUUID();",
    'const env = globalThis["process"].env;',
    "const t0 = performance.now();",
  ]) assert.ok(impure(line), line);
  for (const line of ["const d = new Date(Date.UTC(y, m, day));", "const d = new Date(iso);", "const imported = 1;"])
    assert.ok(!impure(line), line);
});

test("the literal scanner honours the justification marker on the right line only", () => {
  const src = ["const a = 86400000; // literal-ok: ms per day", "const b = 86400000;"].join("\n");
  const excused = linesWith(src, MARKER);
  const flagged = findNumbers(stripNonCode(src)).filter((n) => !excused.has(n.line));
  assert.equal(flagged.length, 1);
  assert.equal(flagged[0].line, 2);
});

/* -------------------------------------------------------------------------- */

export const IMPURITIES = [
  { pattern: /\bprocess\.env\b/, why: "reads the environment — that belongs in scripts/lib/env.js" },
  { pattern: /\bprocess\s*\[/, why: "reads process state by a computed key — that belongs in scripts/" },
  { pattern: /\b(globalThis|global|self|window)\s*\[/, why: "reaches a global by a computed key, which hides what it reads" },
  { pattern: /\bDate\.now\s*\(/, why: "reads the clock — pass the time in as an argument" },
  // `new Date()`, `new Date` (no parens is also now) — but not new Date(x).
  { pattern: /\bnew\s+Date\b(?!\s*\(\s*[^)\s])/, why: "reads the clock — pass the time in as an argument" },
  { pattern: /\bperformance\.now\b/, why: "reads the clock — pass the time in as an argument" },
  { pattern: /\bMath\.random\s*\(/, why: "is nondeterministic — seed it in scripts/ and pass the values in" },
  { pattern: /\b(getRandomValues|randomUUID|randomBytes)\b/, why: "is nondeterministic — seed it in scripts/ and pass the values in" },
  { pattern: /\bimport\s*\(/, why: "imports dynamically — lib/ imports statically, from lib/ only" },
  { pattern: /\bfetch\s*\(/, why: "performs IO — that belongs in scripts/ingesters/" },
  { pattern: /\b(readFileSync|writeFileSync|readdirSync|existsSync)\b/, why: "performs IO — that belongs in scripts/lib/io.js" },
  { pattern: /from\s+["']node:/, why: "imports a node builtin — lib/ must stay runnable in the browser" },
  { pattern: /\brequire\s*\(/, why: "uses CommonJS — the project is ESM throughout" },
];

test("GUARDRAIL 9 / AGENTS.md — lib/ is pure: no IO, no clock, no randomness", () => {
  const offenders = [];
  for (const file of libFiles) {
    const code = stripNonCode(readText(file));
    code.split("\n").forEach((line, idx) => {
      for (const rule of IMPURITIES) {
        if (rule.pattern.test(line)) offenders.push(`${relative(file)}:${idx + 1} ${rule.why}`);
      }
    });
  }
  assert.deepEqual(offenders, [], `lib/ must be pure.\n${offenders.map((o) => `  ${o}`).join("\n")}`);
});

test("lib/ imports only from lib/", () => {
  const offenders = [];
  for (const file of libFiles) {
    // stripComments, NOT stripNonCode: the latter blanks string literals, which is
    // exactly where the module specifier lives. That bug made this check vacuous
    // until lib/ratings.js became the first lib module with an import.
    const code = stripComments(readText(file));
    // Static `from "x"`, side-effect `import "x"`, and dynamic `import("x")`.
    for (const m of code.matchAll(/(?:\bfrom\s+|\bimport\s*\(\s*|^\s*import\s+)["']([^"']+)["']/gm)) {
      const spec = m[1];
      if (spec.startsWith("./")) continue;
      offenders.push(`${relative(file)} imports "${spec}"`);
    }
  }
  assert.deepEqual(offenders, [], `lib/ must not depend on scripts/, config/, or any package.\n${offenders.join("\n")}`);
});

/* ========================================================== GUARDRAIL 1 */

/** Every file under `dir` (recursive) with one of `exts`. Missing dir -> []. */
function walk(dir, exts) {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === ".git") continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...walk(full, exts));
    else if (exts.includes(extname(name))) out.push(full);
  }
  return out.sort();
}

const CONFIG_YML = readdirSync(paths.config()).filter((f) => f.endsWith(".yml")).map((f) => paths.config(f));
const BROWSER_DIRS = ["site", "team"].map((d) => paths.from(d));

test("every browser dir the guardrails scan exists (a renamed folder cannot drop out of the scan)", () => {
  for (const d of BROWSER_DIRS) assert.ok(existsSync(d), d);
});
const BROWSER_CODE = BROWSER_DIRS.flatMap((d) => walk(d, [".js", ".mjs", ".html"]))
  .filter((f) => !isGenerated(readText(f)));
const FIXTURES = walk(paths.fixtures(), [".yml", ".yaml", ".json"]);

test("the candidate-id scanner matches ids, exempts ZZ, and ignores lookalikes", () => {
  const hits = (t) => findCandidateIds(t).map((h) => h.text);
  assert.deepEqual(hits("D-ABCDE and R-XYZ-JR win"), ["D-ABCDE", "R-XYZ"]);
  assert.deepEqual(hits("D-ZZALPHA, R-ZZBRAVO"), [], "the fixture prefix is exempt");
  assert.deepEqual(hits("D-AB (too short), XD-ABCD (inside a word), D-Abcd (not upper), D-ABCdef"), []);
  assert.deepEqual(hits("SEN-ZZ-D-ALPHA"), ["D-ALPHA"], "a ZZ elsewhere in the token does not exempt the candidate");
  assert.equal(findCandidateIds("a\nb D-QWERTY")[0].line, 2);
});

test("the percent scanner finds percentage literals and nothing else", () => {
  const hits = (t) => findPercentLiterals(t).map((h) => h.text);
  assert.deepEqual(hits('const p = "22%"; const q = "0.5 %";'), ["22%", "0.5 %"]);
  assert.deepEqual(hits("width: ${w}%; ratio = a % b; v2%"), []);
});

test("YAML comments are stripped, but a # inside a quoted value is kept", () => {
  assert.equal(stripYamlComments("a: 1 # 22%"), "a: 1 ");
  assert.equal(stripYamlComments('a: "x # y"'), 'a: "x # y"');
  assert.equal(stripYamlComments("# whole line"), "");
});

test("generated files are recognised by their header", () => {
  assert.equal(isGenerated("/* GENERATED FILE — DO NOT EDIT. */\nexport const X = 1;"), true);
  assert.equal(isGenerated("export const X = 1;"), false);
});

test("GUARDRAIL 1 — no candidate ids in lib/, hand-written config/*.yml or browser code", () => {
  const offenders = [];
  for (const file of [...libFiles, ...CONFIG_YML, ...BROWSER_CODE]) {
    for (const h of findCandidateIds(readText(file))) offenders.push(`${relative(file)}:${h.line} — ${h.text}`);
  }
  assert.deepEqual(
    offenders,
    [],
    `Candidate ids are race facts. They arrive through ingesters into league/ and generated/, never into ` +
      `code or hand-written config. Fixtures and examples use the ZZ prefix (D-ZZALPHA).\n${offenders.join("\n")}`,
  );
});

test("GUARDRAIL 1 — no percent-like literals in lib/ code, config values or browser scripts", () => {
  const offenders = [];
  const scan = (file, text) => {
    for (const h of findPercentLiterals(text)) offenders.push(`${relative(file)}:${h.line} — ${h.text}`);
  };
  // Comments may explain in percentages; code, strings and config values may not.
  for (const file of libFiles) scan(file, stripComments(readText(file)));
  for (const file of CONFIG_YML) scan(file, stripYamlComments(readText(file)));
  for (const file of BROWSER_CODE.filter((f) => /\.m?js$/.test(f))) scan(file, stripComments(readText(file)));
  assert.deepEqual(offenders, [], `Prices are probabilities in [0, 1], never percentages.\n${offenders.join("\n")}`);
});

test("fixtures use only fictional ZZ candidate ids, so they can never be mistaken for measurements", () => {
  assert.ok(FIXTURES.length > 0, "the fixture scan would otherwise pass vacuously");
  const offenders = [];
  for (const file of FIXTURES) {
    for (const h of findCandidateIds(readText(file))) offenders.push(`${relative(file)}:${h.line} — ${h.text}`);
  }
  assert.deepEqual(offenders, [], `Fixture candidates must use the ZZ prefix (D-ZZALPHA, "Zara Alpha").\n${offenders.join("\n")}`);
});

/* ========================================================== vocabulary */

/* docs/design.md section 1: the midterms league's West Wing vocabulary must be
   gone from code, config, site and docs. Docs that say on their first lines that
   they are inherited history are exempt. */
const RETIRED_TERMS = /\b(bartlet|chief of staff|situation room|senior staff|vinick|big block of cheese|decision '?26|blocs?|walk and talk|mr\. willis|bullpen|horse trading)\b/i;

/* LEGACY MODULES awaiting a rewrite. Every inherited file has been rewritten,
   so the list is empty; it stays as the mechanism, and must not grow. */
const LEGACY_VOCABULARY_ALLOWLIST = new Map([]);

const SELF = "tests/unit/guardrails.test.mjs";
const HEADER_LINES = 8;
const VOCAB_FILES = [
  ...walk(paths.from("lib"), [".js"]),
  ...walk(paths.from("config"), [".js", ".yml"]),
  ...walk(paths.from("scripts"), [".js", ".mjs"]),
  ...walk(paths.from("tests"), [".js", ".mjs", ".yml", ".md"]),
  ...walk(paths.from("league"), [".yml", ".md"]),
  ...walk(paths.from("docs"), [".md"]),
  ...walk(paths.from(".github"), [".yml"]),
  ...walk(paths.from(".claude"), [".json"]),
  ...BROWSER_DIRS.flatMap((d) => walk(d, [".js", ".mjs", ".html", ".css"])),
  paths.from("README.md"),
  paths.from("AGENTS.md"),
  paths.from("package.json"),
].filter((f) => existsSync(f));

test("the legacy vocabulary allowlist names only files that still exist", () => {
  const stale = [...LEGACY_VOCABULARY_ALLOWLIST.keys()].filter((f) => !existsSync(paths.from(f)));
  assert.deepEqual(stale, [], `remove these from LEGACY_VOCABULARY_ALLOWLIST: ${stale.join(", ")}`);
});

test("the midterms league's West Wing vocabulary is gone", () => {
  const offenders = [];
  for (const file of VOCAB_FILES) {
    const rel = relative(file);
    if (rel === SELF || rel === "docs/design.md" || LEGACY_VOCABULARY_ALLOWLIST.has(rel)) continue;
    const text = readText(file);
    if (rel.startsWith("docs/") && /inherited/i.test(text.split("\n").slice(0, HEADER_LINES).join("\n"))) continue;
    text.split("\n").forEach((line, idx) => {
      if (RETIRED_TERMS.test(line)) offenders.push(`${rel}:${idx + 1} — ${line.trim().slice(0, 90)}`);
    });
  }
  assert.deepEqual(offenders, [], `Retired vocabulary (docs/design.md section 1):\n${offenders.join("\n")}`);
});
