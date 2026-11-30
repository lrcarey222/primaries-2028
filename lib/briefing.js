/* ============================================================================
   THE FLOOR REPORT — citation validation, and the contract the writer works to.
   ----------------------------------------------------------------------------
   Pure. The prompt, the citable rows, the derived facts and the validator. The
   API call is IO and lives in scripts/lib/anthropic.js; the weekly run is
   scripts/20_write_briefing.mjs.

   The Floor Report is weekly gossip about the DELEGATES' decisions inside the
   current ballot window: who overbid (premiums), who sat on a pile of Favors,
   who missed a reveal. It is written by a model, and a model writing prose
   around numbers will round them, add them up wrong, or invent a plausible one
   to make a sentence land. Any of those is a false claim published under the
   league's name. So EVERY FIGURE MUST BE PROVEN, mechanically:

     1. The writer tags each figure with the row it came from:
          {{b03:m4:D-ZZALPHA:premium|-3.5}}        a ledger row
          {{b03:lot:L07:price|ƒ21.0}}              a ballot (auction) row
     2. The validator checks that the row EXISTS.
     3. It checks the quoted value MATCHES the row's `value`, to the tick.
     4. Any number left in the prose untagged must be a derived fact: a ballot
        number, a year, a count of delegates or lots, a delegate's ballot total.
        Anything else fails, and a report that fails is not published.

   Rule 4 is the one that matters. Without it a model can simply stop tagging.
   ============================================================================ */
import { isMissing, decode } from "./na.js";

/* --------------------------------------------------------------------------
   The citation format
   -------------------------------------------------------------------------- */

/** {{rowId|value}}, with the value as the writer stated it. */
export const CITATION_RE = /\{\{([^|{}]+)\|([^{}]*)\}\}/g;

/** Every number in the text, with where it sits. */
export function extractNumbers(text) {
  const out = [];
  // Signed decimals, ignoring anything glued to a letter, digit, hyphen or
  // colon, so "m4", "b03:m4" and an id like D-ZZALPHA contribute nothing. The
  // currency sign is not a word character, so "ƒ21.0" is the number 21.0.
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

/** "ƒ21.0", "+3.5", "−2", "1,200" -> a number (NaN if unreadable). */
export function parseStated(stated) {
  const s = String(stated).trim().replace(/−/g, "-").replace(/[ƒ+,\s]/g, "");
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
   Ledger rows (league/ledger/ballot-NN.yml) are cited by their own id,
   bNN:<manager>:<candidate|_>:<kind>, and carry `value`.

   Ballot records (league/ballots/ballot-NN.yml) have no row ids of their own,
   so the report cites them by a derived id:
     bNN:lot:<lot_id>:<price|reserve|second_bid|p_lock>
     bNN:mgr:<manager>:<wealth_in|spent|cash_left>
   -------------------------------------------------------------------------- */

const LOT_FIELDS = Object.freeze(["price", "reserve", "second_bid", "p_lock"]);
const MANAGER_FIELDS = Object.freeze(["wealth_in", "spent", "cash_left"]);

const tagOf = (n) => String(n).padStart(2, "0"); // literal-ok: ballot ids are two digits (bNN)

/** ids for ballot records, exported so the site and tests agree with the writer. */
export const ballotRowId = {
  lot: (ballot, lotId, field) => `b${tagOf(ballot)}:lot:${lotId}:${field}`,
  manager: (ballot, manager, field) => `b${tagOf(ballot)}:mgr:${manager}:${field}`,
};

/**
 * Every row the writer may cite: [{id, value, about}]. `value` is a number or
 * NA (a row that could not be measured, which may be mentioned but not quoted).
 * @param {object} a
 *   ledgerRows  ledger rows across the window's ballots ({id, manager, candidate, kind, value})
 *   ballots     parsed league/ballots/ballot-NN.yml documents
 */
export function citableRows({ ledgerRows = [], ballots = [] }) {
  const rows = [];
  for (const r of ledgerRows) {
    if (!r?.id) continue;
    rows.push({ id: r.id, value: decode(r.value), about: `${r.manager ?? "?"} ${r.candidate ?? "_"} ${r.kind ?? ""}`.trim() });
  }
  for (const doc of ballots) {
    const n = doc?.meta?.ballot;
    if (!Number.isInteger(n)) continue;
    for (const lot of doc.lots ?? []) {
      for (const f of LOT_FIELDS) {
        if (!(f in lot) || lot[f] === null || lot[f] === undefined) continue;
        rows.push({
          id: ballotRowId.lot(n, lot.lot_id, f),
          value: decode(lot[f]),
          about: `${lot.candidate} ${f}${lot.winner ? `, won by ${lot.winner}` : ", unsold"}`,
        });
      }
    }
    for (const m of doc.managers ?? []) {
      for (const f of MANAGER_FIELDS) {
        if (!(f in m) || m[f] === null || m[f] === undefined) continue;
        rows.push({ id: ballotRowId.manager(n, m.id, f), value: decode(m[f]), about: `${m.id} ${f}` });
      }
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

const round = (n) => Number(Number(n).toFixed(2)); // literal-ok: match to the cent of a Favor

/**
 * @param {object} a
 *   ballotNumbers  every ballot number in the season (1..N)
 *   years          calendar years the season spans
 *   week           the week number inside the current ballot window
 *   managers       delegate ids in play
 *   ballots        parsed ballot documents (lot and card-status counts)
 *   ledgerRows     ledger rows (per-delegate, per-ballot totals)
 */
export function derivedFacts({ ballotNumbers = [], years = [], week = null, managers = [], ballots = [], ledgerRows = [] }) {
  const facts = [];
  for (const n of ballotNumbers) facts.push({ value: n, why: `ballot number ${n}` });
  for (const y of years) facts.push({ value: y, why: `the year ${y}` });
  if (Number.isInteger(week)) facts.push({ value: week, why: "the week of this ballot window" });
  facts.push({ value: managers.length, why: "the number of delegates" });

  for (const doc of ballots) {
    const n = doc?.meta?.ballot;
    const lots = doc?.lots ?? [];
    facts.push({ value: lots.length, why: `lots offered at ballot ${n}` });
    facts.push({ value: lots.filter((l) => l.winner).length, why: `lots sold at ballot ${n}` });
    const statuses = {};
    for (const m of doc?.managers ?? []) statuses[m.card_status] = (statuses[m.card_status] ?? 0) + 1;
    for (const [status, count] of Object.entries(statuses)) {
      facts.push({ value: count, why: `cards ${status} at ballot ${n}` });
    }
  }

  // A delegate's total of cited ledger rows for one ballot is checkable
  // arithmetic, not a free number.
  const totals = new Map();
  for (const r of ledgerRows) {
    const v = decode(r.value);
    if (isMissing(v) || typeof v !== "number") continue;
    const key = `${r.manager}|${r.ballot ?? String(r.id).split(":")[0]}`;
    totals.set(key, (totals.get(key) ?? 0) + v);
  }
  for (const [key, total] of totals) {
    const [manager, ballot] = key.split("|");
    facts.push({ value: round(total), why: `${manager}'s ledger total for ${ballot}` });
  }
  return facts;
}

/* --------------------------------------------------------------------------
   Validation
   -------------------------------------------------------------------------- */

const TOLERANCE = 0.005; // literal-ok: a stated figure must match to the cent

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
private fantasy league about the 2028 US presidential nominations. A handful of
friends play unpledged delegates: each ballot they submit sealed Pledge Cards to
buy stakes in candidates with a play currency called Favors (written ƒ), and
the stakes are valued at prediction-market prices.

The report is floor gossip about the DELEGATES' DECISIONS: who overbid and paid
a fat premium, who hoarded Favors and bought nothing, who missed a reveal and
sat the ballot out, who won a stake on a second price that stung the runner-up.
Dry, knowing, a little catty about the delegates. Short paragraphs.

THE TWO RULES THAT MATTER MORE THAN THE WRITING:

1. EVERY NUMBER YOU WRITE MUST BE TAGGED WITH THE ROW IT CAME FROM, like
   {{b03:m4:D-ZZALPHA:premium|-3.5}} or {{b03:lot:L07:price|ƒ21.0}}.
   The tag renders as just the value to the reader. Use only figures from the
   rows you are given, quoted exactly: not rounded, not summed, not adjusted for
   the sentence. A number you cannot tag is a number you must not write. The
   report is checked mechanically and a report with an untagged or wrong figure
   is thrown away, so if in doubt describe it in words instead.
   A short list of derived facts (ballot numbers, years, counts, a delegate's
   ballot total) may be written untagged; you will be told exactly which.

2. THE HUMOUR POINTS AT THE DELEGATES, NEVER AT REAL PEOPLE. Delegates are fair
   game: their bids, their premiums, their cash piles, their missed reveals.
   Candidates are real people: name them only factually and neutrally, as the
   thing a delegate bought. No jokes about candidates, no invented quotes from
   real people, no speculation about anyone's motives or private life, no
   predictions about the race.

Do not invent league events that are not in the data. If the week was quiet,
the report is short and says so.`;

/**
 * @param {object} a
 *   ballot   the current ballot ({ballot, label})
 *   week     week number inside the ballot window
 *   rows     citableRows() output
 *   notes    plain facts without figures (card statuses, who won what)
 *   derived  derivedFacts() output
 *   words    {min, max}
 *   gaps     data gaps worth mentioning ([{source, reason}])
 *   maxGaps  how many gaps to list
 */
export function buildReportPrompt({ ballot, week, rows, notes = [], derived, words, gaps = [], maxGaps }) {
  const quotable = rows
    .filter((r) => typeof r.value === "number" && !isMissing(r.value))
    .map((r) => `  ${r.id}  ${r.value}  (${r.about})`)
    .join("\n");
  const na = rows.filter((r) => isMissing(r.value) || typeof r.value !== "number");
  const shownGaps = gaps.slice(0, maxGaps ?? gaps.length);

  return `${ballot.label ?? `Ballot ${ballot.ballot}`}, week ${week} of the window.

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

/** Plain-language notes for the prompt from ballot records. No figures. */
export function ballotNotes(ballots) {
  const notes = [];
  for (const doc of ballots) {
    const n = doc?.meta?.ballot;
    for (const m of doc?.managers ?? []) {
      if (m.card_status && m.card_status !== "revealed") notes.push(`ballot ${n}: ${m.id}'s card was ${m.card_status} (an empty card)`);
    }
    for (const lot of doc?.lots ?? []) {
      if (lot.winner) notes.push(`ballot ${n}: ${lot.winner} won ${lot.candidate} (lot ${lot.lot_id}, pass ${lot.pass ?? "?"})`);
    }
    const unsold = (doc?.lots ?? []).filter((l) => !l.winner).map((l) => l.candidate);
    if (unsold.length) notes.push(`ballot ${n}: unsold: ${unsold.join(", ")}`);
  }
  return notes;
}

/* --------------------------------------------------------------------------
   The published file
   -------------------------------------------------------------------------- */

/**
 * Markdown for league/briefings/. The reader sees the rendered prose; the
 * citations are kept underneath in an HTML comment so every figure stays
 * auditable against its row.
 */
export function renderReportMarkdown({ ballot, week, text, generatedAt, model }) {
  const citations = extractCitations(text);
  const audit = citations.map((c) => `  ${c.rowId} = ${c.stated}`).join("\n");
  return [
    `# The Floor Report: ${ballot.label ?? `Ballot ${ballot.ballot}`}, week ${week}`,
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
