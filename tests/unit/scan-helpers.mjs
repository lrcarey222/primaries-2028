/* Shared source scanner for the static-analysis guardrail tests.
   Not a test file — the name deliberately does not match node --test's patterns.

   Blanks out comments, string literals, template literals and regex literals,
   preserving newlines so line numbers survive. Without this, `\d{4}` inside a
   date regex reads as the magic numbers 4 and 2, and the guardrail-3 test becomes
   noise everyone learns to ignore. */

const REGEX_CAN_FOLLOW = new Set([..."=(,:[!&|?{};+-*%~^<>", "\n"]);

/**
 * @param {string} src
 * @param {{keepStrings?: boolean}} opts
 *   keepStrings leaves string and template TEXT in place and blanks only comments
 *   and regexes. The import check needs it, because a module specifier is a string
 *   literal and blanking it makes the check vacuous — which it silently was, until
 *   lib/ratings.js became the first lib module with an import.
 */
export function stripNonCode(src, { keepStrings = false } = {}) {
  let out = "";
  let i = 0;
  let lastSignificant = "\n";

  const peek = (n = 1) => src.slice(i, i + n);
  // Comments and regexes always go. String CONTENT goes only when asked.
  const blank = (text) => text.replace(/[^\n]/g, " ");
  const blankText = (text) => (keepStrings ? text : blank(text));

  while (i < src.length) {
    const two = peek(2);
    const ch = src[i];

    if (two === "//") {
      const end = src.indexOf("\n", i);
      const stop = end === -1 ? src.length : end;
      out += blank(src.slice(i, stop));
      i = stop;
      continue;
    }
    if (two === "/*") {
      const end = src.indexOf("*/", i + 2);
      const stop = end === -1 ? src.length : end + 2;
      out += blank(src.slice(i, stop));
      i = stop;
      continue;
    }
    /* A TEMPLATE LITERAL IS NOT JUST A STRING WITH DIFFERENT QUOTES.
       Its ${...} holes contain real code, and that code can contain further
       template literals:

           `<ul>${items.length ? `<li>${x}</li>` : ``}</ul>`

       Scanning naively to the next backtick closes the outer literal at the
       INNER one and desyncs everything after it. That is not a cosmetic bug: it
       made the guardrail-3 scanner silently under-report, because half of
       lib/site.js was being read as code with its markup treated as expressions.
       lib/site.js was the first file here with nested templates, which is how it
       surfaced.

       So template literals get their own walk: blank the literal text, but leave
       the ${...} holes intact as code to be scanned. */
    if (ch === "`") {
      let j = i + 1;
      let depth = 0;
      out += "`";
      while (j < src.length) {
        if (src[j] === "\\") { out += blankText(src.slice(j, j + 2)); j += 2; continue; }
        if (depth === 0 && src[j] === "`") { out += "`"; j++; break; }
        if (depth === 0 && src[j] === "$" && src[j + 1] === "{") {
          out += "${";
          depth = 1;
          j += 2;
          continue;
        }
        if (depth > 0) {
          // Inside a hole: hand the rest back to the main scanner by recursing on
          // the balanced slice, so nested templates and strings are handled once.
          const start = j;
          let d = 1;
          while (j < src.length && d > 0) {
            if (src[j] === "{") d++;
            else if (src[j] === "}") d--;
            else if (src[j] === "`") {
              // Skip a nested template wholesale; the recursion handles it.
              let k = j + 1;
              let nd = 0;
              while (k < src.length) {
                if (src[k] === "\\") { k += 2; continue; }
                if (nd === 0 && src[k] === "`") break;
                if (src[k] === "$" && src[k + 1] === "{") nd++;
                else if (nd > 0 && src[k] === "}") nd--;
                k++;
              }
              j = k;
            }
            if (d === 0) break;
            j++;
          }
          out += stripNonCode(src.slice(start, j), { keepStrings });
          out += "}";
          j++;
          depth = 0;
          continue;
        }
        out += src[j] === "\n" ? "\n" : blankText(src[j]);
        j++;
      }
      i = j;
      lastSignificant = "`";
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      let j = i + 1;
      while (j < src.length) {
        if (src[j] === "\\") { j += 2; continue; }
        if (src[j] === quote) { j++; break; }
        j++;
      }
      out += quote + blankText(src.slice(i + 1, j - 1)) + (src[j - 1] ?? "");
      i = j;
      lastSignificant = quote;
      continue;
    }
    if (ch === "/" && REGEX_CAN_FOLLOW.has(lastSignificant)) {
      let j = i + 1;
      let inClass = false;
      while (j < src.length) {
        if (src[j] === "\\") { j += 2; continue; }
        if (src[j] === "[") inClass = true;
        else if (src[j] === "]") inClass = false;
        else if (src[j] === "/" && !inClass) { j++; break; }
        else if (src[j] === "\n") break; // unterminated: not a regex after all
        j++;
      }
      while (j < src.length && /[gimsuyd]/.test(src[j])) j++;
      out += blank(src.slice(i, j));
      i = j;
      lastSignificant = "/";
      continue;
    }

    out += ch;
    if (!/\s/.test(ch)) lastSignificant = ch;
    else if (ch === "\n") lastSignificant = "\n";
    i++;
  }
  return out;
}

/**
 * Blank out comments only, preserving string literals. The import check needs the
 * actual module specifiers, which stripNonCode blanks along with every other string.
 *
 * THIS DELEGATES RATHER THAN WALKING THE SOURCE ITSELF. It used to be a separate,
 * simpler loop that treated a backtick as an ordinary quote — so a nested template
 * closed the outer literal at the inner backtick and everything after it desynced.
 * That is exactly the bug stripNonCode was fixed for, sitting undetected in the
 * function next to it, and it surfaced when lib/site.js grew a nested template:
 * the import scanner reported the prose "not called yet" as a module specifier.
 * One walker, one set of nesting rules, one place to get it right.
 */
export function stripComments(src) {
  return stripNonCode(src, { keepStrings: true });
}

export function linesWith(src, marker) {
  const set = new Set();
  src.split("\n").forEach((line, idx) => {
    if (line.includes(marker)) set.add(idx + 1);
  });
  return set;
}

/* Every JS numeric literal form: hex / octal / binary (0x3e8, 0o17, 0b101),
   numeric separators (1_000), a leading dot (.25), exponents, BigInt (10n).
   Matching only \d+(\.\d+)? let 0x3e8 through as "0", 1_000 as "1" and .25 as
   nothing — all three allowed values — so a magic number could hide in them. */
export const NUMBER_LITERAL =
  /(?<![\w$.])(?:0[xXoObB][0-9a-fA-F_]+n?|\.\d[\d_]*(?:[eE][+-]?\d[\d_]*)?|\d[\d_]*(?:\.[\d_]*)?(?:[eE][+-]?\d[\d_]*)?n?)/g;

/** The value of a literal NUMBER_LITERAL matched. */
export function literalValue(text) {
  const t = text.replace(/_/g, "").replace(/n$/, "");
  return /^0[oObB]/.test(t) ? Number(t.toLowerCase()) : Number(t);
}

/** Numeric literals in stripped code, with 1-based line numbers. */
export function findNumbers(strippedSrc) {
  const found = [];
  const lines = strippedSrc.split("\n");
  lines.forEach((line, idx) => {
    for (const m of line.matchAll(NUMBER_LITERAL)) found.push({ value: literalValue(m[0]), text: m[0], line: idx + 1 });
  });
  return found;
}

/* --------------------------------------------------------------------------
   GUARDRAIL 1 scanners (docs/design.md section 10.1)
   -------------------------------------------------------------------------- */

/* A candidate id is `<party>-<SURNAME-SLUG>`, e.g. D-ABCDE. The fixture prefix
   ZZ is reserved for fictional candidates (D-ZZALPHA) and is the only exemption.
   The lookarounds stop a match inside a longer token (`XD-ABC`, `D-ABCdef`). */
export const CANDIDATE_ID = /(?<![A-Za-z0-9_])[DR]-[A-Z]{3,}(?![A-Za-z0-9_])/g;
export const FIXTURE_PREFIX = "ZZ";

/** Candidate-id-shaped tokens in `text` that are NOT fixture ids, with 1-based lines. */
export function findCandidateIds(text) {
  const found = [];
  text.split("\n").forEach((line, idx) => {
    for (const m of line.matchAll(CANDIDATE_ID)) {
      const slug = m[0].slice(2); // literal-ok: skip the "D-" / "R-" party prefix
      if (slug.startsWith(FIXTURE_PREFIX)) continue;
      found.push({ text: m[0], line: idx + 1 });
    }
  });
  return found;
}

/* A percent-like literal: digits immediately followed by %, e.g. "22%" or
   "0.5 %". A probability written as a percentage in code or config is either a
   race fact (a hardcoded price) or a unit bug (x100). */
export const PERCENT_LITERAL = /(?<![\w.$])\d+(?:\.\d+)?\s?%/g;

export function findPercentLiterals(text) {
  const found = [];
  text.split("\n").forEach((line, idx) => {
    for (const m of line.matchAll(PERCENT_LITERAL)) found.push({ text: m[0], line: idx + 1 });
  });
  return found;
}

/** Blank YAML comments (from an unquoted # to end of line), preserving lines. */
export function stripYamlComments(text) {
  return text
    .split("\n")
    .map((line) => {
      let inS = false;
      let inD = false;
      for (let i = 0; i < line.length; i++) {
        const c = line[i];
        if (c === "'" && !inD) inS = !inS;
        else if (c === '"' && !inS) inD = !inD;
        else if (c === "#" && !inS && !inD && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i);
      }
      return line;
    })
    .join("\n");
}

/** A file written by a generator says so near the top, and is exempt from hand-written-code scans. */
export function isGenerated(text) {
  return /GENERATED FILE/.test(text.split("\n").slice(0, 5).join("\n")); // literal-ok: header window
}
