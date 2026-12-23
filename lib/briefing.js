/* ============================================================================
   THE FLOOR REPORT — citation validation, and the contract the writer works to.
   ----------------------------------------------------------------------------
   Pure. The prompt, the citable rows, the derived facts and the validator. The
   API call is IO and lives in scripts/lib/anthropic.js; the weekly run is
   scripts/20_write_briefing.mjs (docs/design.md section 17).

   The Floor Report is weekly gossip about the MANAGERS' decisions in the week
   just scored: waiver overbids, drops that then surged, lopsided trades,
   matchup blowouts. It is written by a model, and a model writing prose
   around numbers will round them, add them up wrong, or invent a plausible one
   to make a sentence land. Any of those is a false claim published under the
   league's name. So EVERY FIGURE MUST BE PROVEN, mechanically:

     1. The writer tags each figure with the row it came from:
          {{w03:m4:D-ZZALPHA:move|-350}}           a ledger row (points)
          {{w03:waiver:m4:1|$14}}                  a waiver claim (its bid)
          {{w03:trade:m2-7f3a9c01:from_faab|$5}}   a trade's FAAB
          {{w03:faab:m4|$86}}                      a team's FAAB after the run
     2. The validator checks that the row EXISTS.
     3. It checks the quoted value MATCHES the row's `value`.
     4. Any number left in the prose untagged must be a derived fact: a week
        number, a year, a count of teams, claims or trades, a team's week
        total. Anything else fails, and a report that fails is not published.

   Rule 4 is the one that matters. Without it a model can simply stop tagging.
   ============================================================================ */
import { isMissing, decode } from "./na.js";
import { weekTag } from "./calendar.js";


/* --------------------------------------------------------------------------
   The citation format
   -------------------------------------------------------------------------- */

/** {{rowId|value}}, with the value as the writer stated it. */
export const CITATION_RE = /\{\{([^|{}]+)\|([^{}]*)\}\}/g;

/** Every number in the text, with where it sits. */
export function extractNumbers(text) {
  const out = [];
  // Signed decimals, ignoring anything glued to a letter, digit, hyphen or
  // colon, so "m4", "w03:m4" and an id like D-ZZALPHA contribute nothing. The
  // currency sign is not a word character, so "$21" is the number 21.
  const re = /(?<![\w.:-])([+−-]?\d+(?:,\d{3})*(?:\.\d+)?)(?![\w:-]|\.\d)/g;
  for (const m of String(text).matchAll(re)) {
    out.push({ raw: m[1], value: parseStated(m[1]), index: m.index });
  }
  return out;
}

export function extractCitations(text) {
  const out = [];
  for (const m of String(text).matchAll(CITATION_RE)) {
    out.push({
      rowId: m[1].trim(),
      stated: m[2].trim(), // literal-ok: second regex capture group
      index: m.index,
      length: m[0].length,
      raw: m[0],
    });
  }
  return out;
}

/** "$21", "+3.5", "−2", "1,200" -> a number (NaN if unreadable). */
export function parseStated(stated) {
  const s = String(stated).trim().replace(/−/g, "-").replace(/[$+,\s]/g, "");
  return s === "" ? NaN : Number(s);
}

/** Render citations away, leaving the prose a reader sees. */
export function renderProse(text) {
  return String(text).replace(CITATION_RE, (_, __, value) => value);
}

export function countWords(text) {
  return renderProse(text).trim().split(/\s+/).filter(Boolean).length;
}

/* --------------------------------------------------------------------------
   Citable rows
   --------------------------------------------------------------------------
   Ledger rows (league/ledger/week-NN.yml) are cited by their own id,
   wNN:<team>:<candidate|_>:<kind>[:<contest>], and carry `value` (points).

   Transaction records (league/transactions/week-NN.yml) are cited by:
     wNN:waiver:<team>:<priority>          the claim's own id; value = its bid ($)
     wNN:trade:<id>:from_faab | to_faab    the dollars each side of a trade gave
     wNN:faab:<team>                       the team's FAAB after the run ($)
   -------------------------------------------------------------------------- */

const wk = (k) => `w${weekTag(k).slice("week-".length)}`;

/** ids for transaction records, exported so the site and tests agree with the writer. */
export const transactionRowId = {
  waiver: (claim) => claim.id,
  tradeFaab: (k, id, side) => `${wk(k)}:trade:${id}:${side}_faab`,
  faab: (k, team) => `${wk(k)}:faab:${team}`,
};

/**
 * Every row the writer may cite: [{id, value, about}]. `value` is a number or
 * NA (a row that could not be measured, which may be mentioned but not quoted).
 * @param {object} a
 *   ledgerRows    ledger rows of the week(s) in the report
 *   transactions  parsed league/transactions/week-NN.yml records
 */
export function citableRows({ ledgerRows = [], transactions = [] }) {
  const rows = [];
  for (const r of ledgerRows) {
    if (!r?.id) continue;
    rows.push({ id: r.id, value: decode(r.value), about: `${r.team ?? "?"} ${r.candidate ?? "_"} ${r.kind ?? ""}`.trim() });
  }
  for (const rec of transactions) {
    const k = rec?.meta?.k;
    if (!Number.isInteger(k)) continue;
    for (const w of rec.waivers ?? []) {
      rows.push({ id: transactionRowId.waiver(w), value: w.bid, about: `${w.team} bid for ${w.add} (dropping ${w.drop}): ${w.status}${w.reason ? `, ${w.reason}` : ""}` });
    }
    for (const t of rec.trades ?? []) {
      for (const side of ["from", "to"]) {
        const gives = t.terms?.[`${side}_gives`];
        if (!gives?.faab) continue;
        rows.push({ id: transactionRowId.tradeFaab(k, t.id, side), value: gives.faab, about: `FAAB ${t[side]} gave in trade ${t.id} (${t.status})` });
      }
    }
    for (const [team, faab] of Object.entries(rec.faab_after ?? {})) {
      rows.push({ id: transactionRowId.faab(k, team), value: faab, about: `${team}'s FAAB after lock ${k}` });
    }
  }
  return rows;
}

/* --------------------------------------------------------------------------
   Derived facts
   --------------------------------------------------------------------------
   The short list of numbers the report may state without a citation, because
   they are properties of the season or simple counts of the cited records.
   Every entry is a number the writer can use unchecked, so it stays small.
   -------------------------------------------------------------------------- */

const DECIMALS = 6; // literal-ok: compare totals without float dust
const round = (n) => Number(Number(n).toFixed(DECIMALS));

/**
 * @param {object} a
 *   weeks         every week number in the season (1..N)
 *   years         calendar years the season spans
 *   teams         team ids in play
 *   transactions  parsed transaction records (claim and trade counts)
 *   ledgerRows    ledger rows (per-team, per-week totals)
 */
export function derivedFacts({ weeks = [], years = [], teams = [], transactions = [], ledgerRows = [] }) {
  const facts = [];
  for (const n of weeks) facts.push({ value: n, why: `week number ${n}` });
  for (const y of years) facts.push({ value: y, why: `the year ${y}` });
  facts.push({ value: teams.length, why: "the number of teams" });
  for (const rec of transactions) {
    const k = rec?.meta?.k;
    const waivers = rec?.waivers ?? [];
    facts.push({ value: waivers.length, why: `waiver claims at lock ${k}` });
    facts.push({ value: waivers.filter((w) => w.status === "won").length, why: `claims won at lock ${k}` });
    facts.push({ value: (rec?.trades ?? []).filter((t) => t.status === "done").length, why: `trades done at lock ${k}` });
  }
  // A team's total of cited ledger rows for one week is checkable arithmetic.
  const totals = new Map();
  for (const r of ledgerRows) {
    const v = decode(r.value);
    if (isMissing(v) || typeof v !== "number" || !r.team) continue;
    const key = `${r.team}|${r.week ?? String(r.id).split(":")[0]}`;
    totals.set(key, (totals.get(key) ?? 0) + v);
  }
  for (const [key, total] of totals) {
    const [team, week] = key.split("|");
    facts.push({ value: round(total), why: `${team}'s ledger total for week ${week}` });
  }
  return facts;
}

/* --------------------------------------------------------------------------
   Validation
   -------------------------------------------------------------------------- */

const TOLERANCE = 0.005; // literal-ok: a stated figure must match exactly (points and FAAB are whole numbers)

/**
 * @param {object} a
 *   text     the generated report, with {{rowId|value}} citations
 *   rows     citableRows() output
 *   derived  derivedFacts() output
 *   words    optional {min, max} (config/scoring.yml briefing.weekly_words)
 * @returns {{ok, violations, citations, prose, words}}
 * Violations are returned, not thrown, so every one can be printed at once.
 */
export function validateFloorReport({ text, rows, derived = [], words = null }) {
  const violations = [];
  const byId = new Map(rows.map((r) => [r.id, r]));
  const citations = extractCitations(text);

  for (const c of citations) {
    const row = byId.get(c.rowId);
    if (!row) {
      violations.push({ kind: "unknown_row", detail: `cites row "${c.rowId}", which does not exist`, citation: c.raw });
      continue;
    }
    const stated = parseStated(c.stated);
    if (!Number.isFinite(stated)) {
      violations.push({ kind: "unreadable_value", detail: `cites ${c.rowId} with "${c.stated}", which is not a number`, citation: c.raw });
      continue;
    }
    if (isMissing(row.value) || typeof row.value !== "number") {
      violations.push({ kind: "cited_na_row", detail: `cites ${c.rowId}, which is NA: there is no figure to quote`, citation: c.raw });
      continue;
    }
    if (Math.abs(stated - row.value) > TOLERANCE) {
      violations.push({ kind: "wrong_value", detail: `states ${c.stated} for ${c.rowId}, but that row's value is ${row.value}`, citation: c.raw });
    }
  }

  const covered = new Set();
  for (const c of citations) for (let i = c.index; i < c.index + c.length; i++) covered.add(i);
  const allowed = new Map(derived.map((d) => [round(d.value), d]));

  for (const n of extractNumbers(text)) {
    if (covered.has(n.index)) continue;
    if (Number.isFinite(n.value) && allowed.has(round(n.value))) continue;
    violations.push({
      kind: "uncited_figure",
      detail:
        `the figure ${n.raw} appears with no row citation and is not a derived fact. ` +
        `Every number must be {{rowId|value}} or one of: ${describeAllowed(derived)}`,
      context: contextAround(text, n.index),
    });
  }

  const count = countWords(text);
  if (words && (count < words.min || count > words.max)) {
    violations.push({ kind: "length", detail: `${count} words; the Floor Report is ${words.min} to ${words.max}` });
  }

  return { ok: violations.length === 0, violations, citations, prose: renderProse(text), words: count };
}

function describeAllowed(derived) {
  if (derived.length === 0) return "(no derived facts were supplied)";
  const shown = derived.slice(0, 8); // literal-ok: how many to name in an error
  return shown.map((d) => `${d.value} (${d.why})`).join(", ") + (derived.length > shown.length ? ", ..." : "");
}

function contextAround(text, index) {
  const PAD = 40; // literal-ok: characters of context either side
  return String(text).slice(Math.max(0, index - PAD), index + PAD).replace(/\s+/g, " ").trim();
}

/* --------------------------------------------------------------------------
   The prompt
   -------------------------------------------------------------------------- */

export const FLOOR_REPORT_SYSTEM = `You write The Floor Report, the weekly gossip sheet of Superdelegates, a
private season-long fantasy league about the 2028 US presidential
nominations. A handful of friends each manage a team: they drafted a roster
of candidates, and each week a candidate scores points when its
prediction-market price rises and loses them when it falls. Teams add free
agents through blind FAAB waiver bids (whole dollars, written $), trade with
each other, and meet one opponent a week for a head-to-head bonus.

The report is floor gossip about the MANAGERS' DECISIONS: who overbid on a
waiver claim, who dropped a candidate the week before it surged, who won a
lopsided trade, which matchup was a blowout. Dry, knowing, a little catty about
the managers. Short paragraphs.

THE TWO RULES THAT MATTER MORE THAN THE WRITING:

1. EVERY NUMBER YOU WRITE MUST BE TAGGED WITH THE ROW IT CAME FROM, like
   {{w03:m4:D-ZZALPHA:move|-350}} or {{w03:waiver:m4:1|$14}}.
   The tag renders as just the value to the reader. Use only figures from the
   rows you are given, quoted exactly: not rounded, not summed, not adjusted for
   the sentence. A number you cannot tag is a number you must not write. The
   report is checked mechanically and a report with an untagged or wrong figure
   is thrown away, so if in doubt describe it in words instead.
   A short list of derived facts (week numbers, years, counts, a team's week
   total) may be written untagged; you will be told exactly which.

2. THE HUMOUR POINTS AT THE MANAGERS, NEVER AT REAL PEOPLE. Managers are fair
   game: their bids, their drops, their trades, their matchups. Candidates are
   real people: name them only factually and neutrally, as the thing a team
   rosters. No jokes about candidates, no invented quotes from real people, no
   speculation about anyone's motives or private life, no predictions about the
   race.

Do not invent league events that are not in the data. If the week was quiet,
the report is short and says so.`;

/**
 * @param {object} a
 *   week     the week just scored (k)
 *   rows     citableRows() output
 *   notes    plain facts without figures (matchups, claims, trades)
 *   derived  derivedFacts() output
 *   words    {min, max}
 *   gaps     data gaps worth mentioning ([{source, reason}])
 *   maxGaps  how many gaps to list
 */
export function buildReportPrompt({ week, rows, notes = [], derived, words, gaps = [], maxGaps }) {
  const quotable = rows
    .filter((r) => typeof r.value === "number" && !isMissing(r.value))
    .map((r) => `  ${r.id}  ${r.value}  (${r.about})`)
    .join("\n");
  const na = rows.filter((r) => isMissing(r.value) || typeof r.value !== "number");
  const shownGaps = gaps.slice(0, maxGaps ?? gaps.length);

  return `Week ${week}, just scored.

ROWS YOU MAY QUOTE (each figure must be tagged with its row id):
${quotable || "  (no figures this week)"}
${na.length ? `
ROWS THAT ARE NA (could not be measured; you may say so, but quote no figure):
${na.map((r) => `  ${r.id}  (${r.about})`).join("\n")}
` : ""}
WHAT HAPPENED (no figures):
${notes.length ? notes.map((n) => `  - ${n}`).join("\n") : "  (nothing notable)"}
${shownGaps.length ? `
DATA GAPS:
${shownGaps.map((g) => `  ${g.source}: ${g.reason}`).join("\n")}
` : ""}
FIGURES YOU MAY WRITE WITHOUT A TAG:
${derived.map((d) => `  ${d.value}: ${d.why}`).join("\n")}

Write the Floor Report: ${words.min} to ${words.max} words, plain paragraphs, no headings.`;
}

/**
 * Plain-language notes for the prompt from the week's ledger and transaction
 * records. No figures.
 * @param {object} a { ledger: the parsed league/ledger/week-NN.yml, transactions: records }
 */
export function weekNotes({ ledger = null, transactions = [] }) {
  const notes = [];
  for (const r of (ledger?.rows ?? []).filter((x) => x.kind === "h2h")) {
    const res = r.inputs?.result;
    if (res === "win") notes.push(`week ${r.week}: ${r.team} beat ${r.inputs.opponent === "median" ? "the league median (a bye week)" : r.inputs.opponent}`);
    else if (res === "tie") notes.push(`week ${r.week}: ${r.team} tied ${r.inputs.opponent === "median" ? "the league median" : r.inputs.opponent}`);
  }
  for (const rec of transactions) {
    const k = rec?.meta?.k;
    for (const t of rec.trades ?? []) {
      const give = (s) => [...s.candidates, ...(s.faab ? [`$${s.faab} of FAAB`] : [])].join(" and ") || "nothing";
      if (t.status === "done") notes.push(`lock ${k}: ${t.from} traded ${give(t.terms.from_gives)} to ${t.to} for ${give(t.terms.to_gives)}`);
      else notes.push(`lock ${k}: a trade between ${t.from} and ${t.to} was ${t.status}${t.reason ? ` (${t.reason})` : ""}`);
    }
    for (const w of rec.waivers ?? []) {
      if (w.status === "won") notes.push(`lock ${k}: ${w.team} added ${w.add}, dropping ${w.drop}`);
      else notes.push(`lock ${k}: ${w.team}'s claim for ${w.add} failed (${w.reason})`);
    }
  }
  return notes;
}

/* --------------------------------------------------------------------------
   The published file
   -------------------------------------------------------------------------- */

/**
 * Markdown for league/briefings/week-NN.md. The reader sees the rendered
 * prose; the citations are kept underneath in an HTML comment so every figure
 * stays auditable against its row.
 */
export function renderReportMarkdown({ week, text, generatedAt, model }) {
  const citations = extractCitations(text);
  const audit = citations.map((c) => `  ${c.rowId} = ${c.stated}`).join("\n");
  return [
    `# The Floor Report: Week ${week}`,
    "",
    `<!-- generated ${generatedAt ?? "?"} by ${model ?? "?"}; every figure below cites a row:`,
    audit || "  (no figures)",
    "-->",
    "",
    renderProse(text).trim(),
    "",
  ].join("\n");
}


/* --------------------------------------------------------------------------
   A one-line daily note (optional), held to the same citation rule.
   -------------------------------------------------------------------------- */

export function dailyNoteMaxWords(scoring) {
  return scoring.briefing.daily_note_max_words;
}

export function validateDailyNote({ text, rows, derived = [], maxWords }) {
  return validateFloorReport({ text, rows, derived, words: { min: 1, max: maxWords } });
}
