/* ============================================================================
   SITE — pure page rendering for Superdelegates (docs/design.md section 16).
   ----------------------------------------------------------------------------
   Takes league data, returns HTML strings. No IO, no clock, no framework.
   scripts/21_build_site.mjs reads league/ and generated/, calls buildPages(),
   and writes site/*.html. Pure so the pages can be tested against fixtures: a
   gap rendered as a zero, or standings that disagree with the ledger, is a lie
   told in HTML.

   Pages:
     index.html          The Floor — standings, this week's matchups and last
                         week's results, every roster, pending trades, the
                         latest transactions, the free-agent board (with each
                         candidate's minimum bid), the delegate count, the
                         calendar strip
     draft.html          The auction board — the Chair's draft-night page
                         (design section 5): the nomination order and whose
                         turn it is, each team's cash, roster and maximum bid,
                         the unsold candidates by price with their minimum
                         bids, the sales, the draft-sheet note. Its first view
                         is rendered here (lib/auction_board.js); its one
                         script (site/auction.js, inlined by 21 with the
                         board's data) records sales, passes and undos with
                         live checks and exports league/draft.yml. Also
                         written by scripts/06_draft.mjs --board through
                         renderDraftBoard (read-only: no script)
     the-wire.html       The Wire — per-candidate news clusters (never scored)
     floor-report.html   The Floor Report archive
     the-record.html     The Record — every sealed transaction run with its
                         audit lines, every ledger row, contests, rulings
     rules.html          The rulebook (docs/rulebook.md, generated from config)
   plus a link to My Team (team/index.html).

   Every figure in UI text (the draft budget, roster.max, roster.min_per_party,
   the minimum-bid floor, the points scale, the head-to-head bonus, deadlines)
   comes from config or the records, never from this file. Rosters have no
   slots: up to roster.max candidates, at least roster.min_per_party of each
   party. NA renders as an em dash with a gap note, never as 0 (GUARDRAIL 2).
   Candidate names and ids arrive only as data (GUARDRAIL 1).
   ============================================================================ */
import { decode, isMissing } from "./na.js";
import { decimalsOf } from "./market.js";
import { formatPoints, roundPoints, formatFaab, opponentPrecision } from "./points.js";
import { buildWeeks, currentWeek, buildEvents, draftWindow, weekTag, tradeDeadlineLock } from "./calendar.js";
import {
  DIVIDEND_KINDS, contestLink, rosterWeek, civilDay as contestDay, civilMoment as contestMoment,
  sweepLine, groupThousands, scheduledContests,
} from "./dividends.js";
import { EARLY_STATE_LABEL, EARLY_BONUS_NAME, earlyBonusLine, dividendCapLine } from "./early_state.js";
import { matchupsForWeek, MIN_TEAMS, MEDIAN } from "./schedule.js";
import { rosterRules, rosterMap } from "./rosters.js";
import { tradeRosterProblem } from "./trades.js";
import { auctionPool, bidRules, draftRulesOf, minBid, minBidWords, emptyDraft } from "./auction_draft.js";
import {
  boardFor, statusHtml, orderHtml, teamsHtml, salesHtml, availableHtml, problemsHtml,
} from "./auction_board.js";

export const NA_TEXT = "—";
const CENTS = 100; // literal-ok: a probability shown in cents (0.224 -> 22.4¢)
const PARTY_NAMES = Object.freeze({ D: "Democratic", R: "Republican" });
const STRIP_WEEKS = 6; // literal-ok: how many weekly locks the calendar strip shows
const RECENT_TRANSACTION_WEEKS = 3; // literal-ok: The Floor shows the last few runs that did something; The Record keeps them all
const HASH_PREFIX = 12; // literal-ok: hash prefix length shown on The Record

export const esc = (s) =>
  String(s ?? "")
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");

/* --------------------------------------------------------------------------
   Formatting. Every formatter takes a possibly-missing value and a gap list;
   a missing value is rendered "—" and its reason is recorded for the page's
   gap panel.
   -------------------------------------------------------------------------- */

const missing = (v) => v === undefined || v === null || isMissing(decode(v));
const num = (v) => (missing(v) ? null : Number(decode(v)));
const MINUS = "−";

/** An em dash with a hover note, recording the gap for the page footer. */
export function naCell(note, gaps) {
  if (gaps && note) gaps.push(note);
  return `<span class="na" title="${esc(note ?? "missing data")}">${NA_TEXT}</span>`;
}

/** A blank that is not missing data (nothing has happened yet): a muted dash, no gap note. */
const blank = (title) => `<span class="muted"${title ? ` title="${esc(title)}"` : ""}>${NA_TEXT}</span>`;

/** +340, −1,230, 0 — points to the configured precision, with a real minus. */
export function points(v, { precision, signed = true, note, gaps } = {}) {
  const n = num(v);
  if (n === null) return naCell(note ?? "a points value is NA", gaps);
  return formatPoints(n, precision, { sign: signed }).replace("-", MINUS);
}

/** $14 — whole FAAB dollars. */
export function faab(v, { note, gaps } = {}) {
  const n = num(v);
  if (n === null) return naCell(note ?? "a FAAB balance is NA", gaps);
  return formatFaab(n);
}

/** 22.4¢ from 0.224. Places follow price_precision (0.001 -> 1 place of cents). */
export function cents(p, { precision, signed = false, note, gaps } = {}) {
  const n = num(p);
  if (n === null) return naCell(note ?? "a price is NA", gaps);
  const places = Math.max(0, decimalsOf(precision ?? 1) - decimalsOf(1 / CENTS));
  const v = (Math.abs(n) * CENTS).toFixed(places);
  const zero = Number(v) === 0;
  const sign = n < 0 && !zero ? MINUS : signed && !zero ? "+" : "";
  return `${sign}${v}¢`;
}

const shortHash = (h, n = HASH_PREFIX) => (h ? `${esc(String(h).slice(0, n))}…` : NA_TEXT);
const partyName = (p) => PARTY_NAMES[p] ?? p;
const civilDay = (s) => (s ? String(s).slice(0, "YYYY-MM-DD".length) : "");
const civilTime = (s) => (s ? String(s).replace("T", " ") : "");
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const byId = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** A party placard: always its D or R letter, never colour alone. */
export const partyPlacard = (p, { mini = true } = {}) =>
  p ? `<span class="placard party-${esc(p)}${mini ? " mini" : ""}" title="${esc(partyName(p))}">${esc(p)}</span>` : "";

/** The placard on an early contest (a label, so colour is never the only cue). */
const earlyPlacard = (mini = false) => `<span class="badge placard early${mini ? " mini" : ""}">${esc(EARLY_STATE_LABEL)}</span>`;

/* --------------------------------------------------------------------------
   Words from config (GUARDRAIL 3: never a number typed into the page)
   -------------------------------------------------------------------------- */

const PARTY_MEMBER = Object.freeze({ D: "Democrat", R: "Republican" });
const listText = (names) => (names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}` : names[0] ?? "");

/** "up to 8 candidates, with at least 1 Democrat and 1 Republican" from config.league.roster. */
export function rosterRuleText(cfg) {
  const { max, min_per_party: min } = cfg.league.roster;
  const each = (cfg.league.parties ?? []).map((p) => plural(min, PARTY_MEMBER[p] ?? p));
  return `up to ${max} candidates, with at least ${listText(each)}`;
}

/** The minimum bid in words, from config.scoring.draft (design section 4). */
export function minBidText(cfg) {
  return `A candidate's minimum bid is ${minBidWords(bidRules(cfg.scoring))}.`;
}

/** The house rule (design section 7), with the reference-price window from config. */
export function houseRuleText(cfg) {
  const m = cfg.scoring.market ?? {};
  const window = Number.isInteger(m.window_days) ? `a ${m.window_days}-day trimmed mean` : "a trimmed mean";
  return "House rule: do not trade on Polymarket to move your own candidates' prices, or a free agent's minimum bid, before a lock. " +
    `Each lock's reference price is ${window}, which blunts a one-day spike; take a complaint to the Chair as an appeal.`;
}

/** The one-paragraph format summary, every number from config. */
export function formatLine(cfg) {
  const { scale, precision } = cfg.scoring.points;
  const perCent = formatPoints(scale / CENTS, precision, { sign: false });
  return `Each team has ${formatFaab(cfg.scoring.draft.budget)} to spend in a pre-season auction and buys ${rosterRuleText(cfg)}, ` +
    "then keeps them all season (a roster never drops below one of each party). " +
    `Every week, each candidate on your roster scores points as its nomination price moves: ` +
    `every cent the price moves is ${perCent} point${perCent === formatPoints(1, precision, { sign: false }) ? "" : "s"}, up or down. ` +
    "Delegate dividends pay for primary and caucus results, and the team that outscores its weekly opponent earns " +
    `${formatPoints(cfg.scoring.h2h.win_bonus, precision, { sign: false })} bonus points. ` +
    "Free agents come through blind FAAB waivers, paid from the draft money a team did not spend; a bid must reach the candidate's minimum bid at the lock. Teams can trade. " +
    "The most points once both parties have a nominee wins.";
}

const VIA_TEXT = Object.freeze({ draft: "drafted", waiver: "waiver", trade: "trade" });

/** "drafted", "waiver, week 3", "trade, week 5". */
export function viaText(via, sinceWeek) {
  if (via === "draft" || !via) return VIA_TEXT.draft;
  return `${VIA_TEXT[via] ?? via}, week ${sinceWeek}`;
}

/* --------------------------------------------------------------------------
   Chrome
   -------------------------------------------------------------------------- */

export const TEAM_HREF = "../team/index.html";

/** The stylesheets every page loads, in order: the shared CONVENTION theme
    (also inlined by My Team), then the site's own layout. */
export const STYLESHEETS = Object.freeze(["theme.css", "site.css"]);

export const NAV = Object.freeze([
  { href: "index.html", label: "The Floor" },
  { href: "draft.html", label: "Draft" },
  { href: "the-wire.html", label: "The Wire" },
  { href: "floor-report.html", label: "The Floor Report" },
  { href: "the-record.html", label: "The Record" },
  { href: "rules.html", label: "Rules" },
]);

const GENERATED_MARK = "<!-- GENERATED FILE — written by scripts/21_build_site.mjs from league/ and generated/. Do not edit; re-run `npm run site`. -->";

export function layout({ title, active, body, model, scripts = "" }) {
  const m = model ?? {};
  const rehearsal = Boolean(m.rehearsal);
  return `<!doctype html>
${GENERATED_MARK}
<html lang="en"${rehearsal ? ' data-rehearsal="true"' : ""}>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>${esc(title)} · Superdelegates</title>
${STYLESHEETS.map((s) => `<link rel="stylesheet" href="${s}">`).join("\n")}
</head>
<body>
<a class="skip" href="#main">Skip to content</a>
${rehearsal ? rehearsalBanner() : ""}
<header class="masthead">
  <div class="brand">
    <p class="kicker">${esc(m.season ? `${m.season} nominations` : "The nominations")}</p>
    <h1><a href="index.html">Superdelegates</a></h1>
  </div>
  <nav aria-label="Site">${NAV.map((n) =>
    `<a href="${n.href}"${n.href === active ? ' aria-current="page"' : ""}>${esc(n.label)}</a>`).join("")}<a class="team-link" href="${TEAM_HREF}">My Team</a></nav>
</header>
${m.strip ?? ""}
<main id="main">
${body}
</main>
<footer class="colophon">
  <p>${esc(m.builtLine ?? "")}</p>
  <p class="attribution">Prices: Polymarket public API (scoring), PredictIt (cross-check, when run).
  News via <a href="https://www.gdeltproject.org/">the GDELT Project</a>.
  Filings via the <a href="https://api.open.fec.gov/developers/">FEC</a>.</p>
  <p class="fineprint">A private fantasy league played for points. Nothing here is money, a forecast,
  or a statement about any real person beyond what the cited sources report.
  Every figure traces to a sealed record or a ledger row on The Record.</p>
</footer>
${scripts ? `${scripts}\n` : ""}</body>
</html>
`;
}

export const REHEARSAL_TEXT = "REHEARSAL — fictional teams, candidates and prices. Nothing on this page is a league record.";

export function rehearsalBanner() {
  return `<div class="rehearsal-banner" role="note">${esc(REHEARSAL_TEXT)}</div>`;
}

/** The "Data gaps" panel: every NA on the page, with its reason, deduplicated. */
export function gapPanel(gaps) {
  const unique = [...new Set(gaps)];
  if (unique.length === 0) return "";
  return `<section class="gaps" aria-labelledby="gaps-h"><h2 id="gaps-h">Data gaps</h2>
<p>A dash (${NA_TEXT}) is missing data, never zero.</p>
<ul>${unique.map((g) => `<li>${esc(g)}</li>`).join("")}</ul></section>`;
}

/* --------------------------------------------------------------------------
   The calendar strip
   -------------------------------------------------------------------------- */

const PHASE_LABEL = Object.freeze({
  pre_season: "Pre-season",
  drafting: "Draft week",
  claiming: "Claims open",
  locked: "Claims closed: waiting for the lock",
  over: "The calendar is over",
});

/**
 * Where the season stands at civil time `now`, with the deadlines that matter.
 * @param {object[]} weeks  lib/calendar.js buildWeeks()
 * @param {string} now      civil "YYYY-MM-DDTHH:MM"
 * @param {object} opts     { draft: draftWindow(), tradeDeadline: "YYYY-MM-DD" | null }
 * @returns {{phase, label, k, lock, deadlines: [{what, when, note}]}}
 */
export function calendarStatus(weeks, now, { draft = null, tradeDeadline = null } = {}) {
  const where = currentWeek(weeks, now, { draft });
  const deadlines = [];
  const lock = where.lock;
  const deadlineLock = tradeDeadlineLock(weeks);
  if (where.phase === "pre_season") {
    if (draft) {
      deadlines.push({ what: "Team sign-up closes", when: draft.signup_deadline, note: null });
      deadlines.push({ what: "Draft pool locks", when: draft.pool_lock, note: null });
      deadlines.push({ what: "Draft recorded by", when: draft.held_by, note: null });
    }
    if (lock) deadlines.push({ what: "Opening prices", when: lock.price_lock, note: `lock ${lock.k}` });
  } else if (where.phase === "drafting") {
    if (draft) deadlines.push({ what: "Draft recorded by", when: draft.held_by, note: null });
    if (lock) deadlines.push({ what: "Opening prices", when: lock.price_lock, note: `lock ${lock.k}` });
  } else if (where.phase === "claiming" || where.phase === "locked") {
    if (where.phase === "claiming") deadlines.push({ what: "Claims close", when: lock.claim_deadline, note: `week ${lock.k}` });
    deadlines.push({ what: "Weekly lock", when: lock.price_lock, note: `week ${lock.k}` });
    if (deadlineLock && lock.trades_open) deadlines.push({ what: "Trade deadline", when: deadlineLock.claim_deadline, note: `lock ${deadlineLock.k}` });
    else if (!lock.trades_open && tradeDeadline) deadlines.push({ what: "Trades", when: null, note: `closed after ${tradeDeadline}` });
  }
  const label = where.phase === "claiming" || where.phase === "locked"
    ? `Week ${lock.k} · ${PHASE_LABEL[where.phase]}`
    : PHASE_LABEL[where.phase];
  return { phase: where.phase, label, k: where.k, lock, deadlines };
}

export function calendarStrip(model) {
  const { weeks, now } = model;
  if (!weeks?.length || !now) return "";
  const s = calendarStatus(weeks, now, { draft: model.draftWindow, tradeDeadline: model.cfg.league.calendar.trade_deadline ?? null });
  const from = s.k === null ? weeks.length : Math.max(0, weeks.findIndex((w) => w.k === s.k));
  const shown = weeks.slice(from, from + STRIP_WEEKS);
  const dots = shown.map((w) => {
    const state = w.k === s.k ? "current" : "upcoming";
    const contests = w.k >= 1
      ? (model.cfg.league.parties ?? []).flatMap((p) => scheduledContests({ k: w.k, weeks, events: model.events, party: p }).contests)
      : [];
    const unique = [...new Map(contests.map((c) => [c.id, c])).values()];
    const title = `${w.k === 0 ? "Lock 0: opening prices" : `Week ${w.k}`}: lock ${civilTime(w.price_lock)} ET${unique.length ? ` · ${unique.map((c) => c.label).join(", ")}` : ""}`;
    return `<li class="${state}${unique.some((c) => c.early) ? " early" : ""}" title="${esc(title)}"><span class="n">${w.k === 0 ? "Lock 0" : `Wk ${w.k}`}</span><span class="d">${esc(civilDay(w.lock_date))}</span>${unique.length ? `<span class="c">${esc(plural(unique.length, "contest"))}</span>` : ""}</li>`;
  }).join("");
  const dl = s.deadlines.map((d) =>
    `<div class="deadline"><dt>${esc(d.what)}</dt><dd>${d.when ? `<time>${esc(civilTime(d.when))}</time> ET` : ""}${d.note ? ` <span class="muted">${esc(d.note)}</span>` : ""}</dd></div>`).join("");
  return `<section class="strip" aria-label="Season calendar">
  <p class="phase"><span class="dot" aria-hidden="true"></span>${esc(s.label)}</p>
  <dl class="deadlines">${dl || `<div class="deadline"><dt>Season</dt><dd>Every weekly lock has run.</dd></div>`}</dl>
  ${dots ? `<ol class="weeks">${dots}</ol>` : ""}
</section>`;
}

/* --------------------------------------------------------------------------
   Model — everything the pages need, from the loaded records.
   -------------------------------------------------------------------------- */

const numericKeys = (o) => Object.keys(o ?? {}).map(Number).filter(Number.isInteger).sort((a, b) => a - b);

/**
 * @param {object} input
 *   cfg           {league, scoring}
 *   now           civil "YYYY-MM-DDTHH:MM" (America/New_York), from the script
 *   builtAt       civil string for the footer
 *   weeks         lib/calendar.js buildWeeks() (computed from cfg when absent)
 *   teams         [{id, name}] the team register (league/roster.yml)
 *   draft         league/draft.yml, or null
 *   draftBoard    lib/auction_draft.js draftBoard(), or null: computed here from
 *                 draftLock, draftLockSha and draft when they are given
 *   draftLock     league/prices/draft.yml (raw), or null
 *   draftLockSha  its sha256, or null
 *   locks         {k: league/prices/week-NN.yml (raw)}
 *   rosters       {k: roster document in force for week k}
 *   transactions  {k: league/transactions/week-NN.yml}
 *   ledgers       {k: league/ledger/week-NN.yml}
 *   pending       accepted trades waiting for the next lock [{terms, accepted_at, ...}]
 *   vetoes        league/vetoes.yml vetoes[]
 *   snapshot      latest league/snapshots/daily/*.yml doc, or null
 *   state         generated/state.js STATE, or null
 *   wire          generated/wire.js WIRE, or null
 *   briefings     [{name, markdown}] league/briefings/*.md
 *   overrides     league/overrides.yml overrides[]
 *   results       league/results.yml doc, or null
 *   rulebook      docs/rulebook.md text
 *   rehearsal     true when built from a rehearsal league
 *   auctionScript the auction board's script (site/auction.js and the lib/
 *                 modules it imports, inlined by scripts/21_build_site.mjs), or
 *                 null: the board is then read-only
 */
export function siteModel(input) {
  const { cfg } = input;
  const weeks = input.weeks ?? buildWeeks(cfg.league.calendar);
  const ledgers = input.ledgers ?? {};
  const ledgerKs = numericKeys(ledgers).filter((k) => ledgers[k]);
  const scored = ledgerKs.length ? ledgerKs[ledgerKs.length - 1] : 0;
  const locks = input.locks ?? {};
  const lockKs = numericKeys(locks).filter((k) => locks[k]);
  const latestK = lockKs.length ? lockKs[lockKs.length - 1] : null;
  const rosters = input.rosters ?? {};
  const rosterKs = numericKeys(rosters).filter((k) => rosters[k]);
  const lastWeekK = weeks.length ? weeks[weeks.length - 1].k : 0;
  const complete = Boolean(input.state?.complete) || Boolean(ledgers[scored]?.meta?.final_week);
  // The week being played: the one after the last scored week (its rosters are
  // the ones in force now), or the final week once the season is over.
  const week = complete ? scored : Math.min(scored + 1, Math.max(1, lastWeekK));
  const rosterWeek = rosters[week] ? week : rosterKs.filter((k) => k <= week).pop() ?? rosterKs[rosterKs.length - 1] ?? null;
  const teams = [...(input.teams ?? [])];
  const teamNames = new Map(teams.map((t) => [t.id, t.name ?? t.id]));
  // Candidate labels from every lock, the latest winning: a contest or an old
  // transaction can name a candidate who has since left the pool.
  const names = new Map();
  const addNames = (doc) => {
    for (const [id, c] of Object.entries(doc?.candidates ?? {})) if (c?.label) names.set(id, c.label);
  };
  addNames(input.draftLock);
  for (const k of lockKs) addNames(locks[k]);
  const transactions = input.transactions ?? {};
  const draftLock = input.draftLock ?? null;
  const model = {
    cfg,
    precision: cfg.scoring.market.price_precision,
    pointsPrecision: cfg.scoring.points.precision,
    season: cfg.league.league.season,
    weeks,
    now: input.now ?? null,
    teams,
    teamNames,
    draft: input.draft ?? null,
    board: input.draftBoard ?? null,
    draftLock,
    draftLockSha: input.draftLockSha ?? null,
    draftWindow: draftWindow(cfg.league.calendar),
    locks,
    lockKs,
    latestK,
    // The latest sealed price record: a weekly lock, else the draft-pool lock.
    lock: latestK === null ? draftLock : locks[latestK],
    prevLock: latestK === null ? null : latestK === 0 ? null : locks[latestK - 1] ?? null,
    rosters,
    rosterWeek,
    rosterDoc: rosterWeek === null ? null : rosters[rosterWeek],
    transactions,
    transactionKs: numericKeys(transactions).filter((k) => transactions[k]),
    ledgers,
    ledgerKs,
    scored,
    lastLedger: scored ? ledgers[scored] : null,
    week,
    complete,
    pending: input.pending ?? [],
    vetoes: input.vetoes ?? [],
    snapshot: input.snapshot ?? null,
    state: input.state ?? null,
    wire: input.wire ?? null,
    briefings: [...(input.briefings ?? [])].sort((a, b) => (a.name < b.name ? 1 : -1)),
    overrides: input.overrides ?? [],
    results: input.results ?? null,
    names,
    events: buildEvents(cfg.league.calendar),
    rulebook: input.rulebook ?? "",
    rehearsal: Boolean(input.rehearsal),
    auctionScript: input.auctionScript ?? null,
    builtLine: `Built ${civilTime(input.builtAt)} ET from the committed league records. Scoring version ${cfg.scoring.meta.version}${cfg.scoring.meta.tuned ? "" : " (provisional)"}.`,
  };
  if (!model.board) {
    // The auction board from the sealed draft-pool lock and league/draft.yml
    // (the same replay the board's script and scripts/06_draft.mjs run).
    const data = auctionData(model);
    if (data && model.teams.length) model.board = boardFor(data, data.draft);
  }
  model.strip = calendarStrip(model);
  return model;
}

const teamName = (model, id) => model.teamNames?.get(id) ?? id;
const candName = (model, id) => model.names?.get(id) ?? id;

/** A team as text: its name, with the id beside it when they differ. */
function teamCell(model, id) {
  const name = teamName(model, id);
  return `${esc(name)}${name !== id ? ` <span class="muted id">${esc(id)}</span>` : ""}`;
}

/** A candidate as text: party placard, name, id. */
function candCell(model, id, party) {
  const name = candName(model, id);
  const p = party ?? (/^([A-Z]{1,3})-/.exec(id ?? "")?.[1] ?? null);
  return `${partyPlacard(p)} ${name === id ? "" : `<span class="cand">${esc(name)}</span> `}<span class="muted id">${esc(id)}</span>`;
}

/** Ledger rows of week k (voided rows left out). */
const ledgerRows = (model, k) => (model.ledgers[k]?.rows ?? []).filter((r) => !r.voided);

/** The points a candidate scored for a team in week k (move + dividend rows), or null if none. */
function candidateWeekPoints(model, k, team, cand) {
  const rows = ledgerRows(model, k).filter((r) => r.team === team && r.candidate === cand && (r.kind === "move" || DIVIDEND_KINDS.includes(r.kind)));
  if (!rows.length) return null;
  let total = 0;
  for (const r of rows) {
    const v = decode(r.value);
    if (missing(v)) return decode(r.value);
    total += Number(v);
  }
  return roundPoints(total, model.pointsPrecision);
}

/** The points a candidate has scored for a team since it joined (this stint), or null. */
function stintPoints(model, team, cand, sinceWeek) {
  let total = null;
  for (const k of model.ledgerKs) {
    if (k < sinceWeek) continue;
    const v = candidateWeekPoints(model, k, team, cand);
    if (v === null) continue;
    if (missing(v)) return v;
    total = (total ?? 0) + Number(v);
  }
  return total === null ? null : roundPoints(total, model.pointsPrecision);
}

/* --------------------------------------------------------------------------
   The Floor — standings
   -------------------------------------------------------------------------- */

const DECIDED_BY = Object.freeze({
  total: "ahead on season points",
  h2h_wins: "level on points; ahead on head-to-head wins",
  dividends: "level on points and head-to-head wins; ahead on dividend points",
  coin_flip: "level on points, head-to-head wins and dividend points; a seeded coin flip",
  team_id: "level on everything; by team id",
});

/**
 * The standings: the latest ledger's when a week has been scored, else every
 * registered team, unranked (draft order when known).
 * @returns {object[]} [{rank, id, name, total, moves, dividends, h2h, manual, record, week, decided_by, scored}]
 */
export function standingsRows(model) {
  const led = model.lastLedger;
  if (led?.standings?.length) {
    return led.standings.map((e) => {
      const t = led.totals?.[e.id] ?? {};
      return {
        rank: e.rank ?? null,
        id: e.id,
        name: teamName(model, e.id),
        total: decode(t.total ?? e.total),
        moves: decode(t.moves),
        dividends: decode(t.dividends),
        h2h: decode(t.h2h),
        manual: decode(t.manual ?? 0),
        record: led.records?.[e.id] ?? null,
        week: decode(led.scores?.[e.id]),
        decided_by: e.decided_by ?? null,
        scored: true,
      };
    });
  }
  const order = model.board?.order?.length ? model.board.order : model.teams.map((t) => t.id).sort(byId);
  return order.map((id) => ({
    rank: null, id, name: teamName(model, id), total: null, moves: null, dividends: null, h2h: null, manual: null,
    record: null, week: null, decided_by: null, scored: false,
  }));
}

function standingsSection(model, gaps) {
  const rows = standingsRows(model);
  const P = model.pointsPrecision;
  if (!rows.length) {
    return `<section class="board" aria-labelledby="st-h"><h2 id="st-h">Standings</h2>
<p class="empty">No teams yet. Managers sign up on My Team${model.draftWindow ? ` before ${esc(civilTime(model.draftWindow.signup_deadline))} ET` : ""}; the Chair confirms the team register.</p></section>`;
  }
  const led = model.lastLedger;
  const stage = led ? (led.meta?.final_week ? `Final — after week ${model.scored}` : `After week ${model.scored}`) : "Before week 1";
  const body = rows.map((r) => {
    const note = (what) => `${r.id}: ${what} is NA until the Chair rules (see The Record)`;
    const cell = (v, what, opts = {}) => (r.scored ? points(v, { precision: P, note: note(what), gaps, ...opts }) : blank("no week scored yet"));
    const rec = r.record ? `${r.record.w}–${r.record.l}–${r.record.t}` : blank("no week scored yet");
    const gavel = r.rank === 1 && model.complete ? ` <span class="badge placard gavel" title="The Gavel">The Gavel</span>` : "";
    return `<tr>
<td class="rank"${r.decided_by && DECIDED_BY[r.decided_by] ? ` title="${esc(DECIDED_BY[r.decided_by])}"` : ""}>${r.rank ?? NA_TEXT}</td>
<th scope="row"><a href="#team-${esc(r.id)}">${teamCell(model, r.id)}</a>${gavel}</th>
<td class="num strong">${cell(r.total, "the season total", { signed: false })}</td>
<td class="num">${cell(r.moves, "moves")}</td>
<td class="num">${cell(r.dividends, "dividends")}</td>
<td class="num">${cell(r.h2h, "head-to-head bonuses", { signed: false })}</td>
<td class="num">${rec}</td>
<td class="num">${r.scored ? points(r.week, { precision: P, note: note(`week ${model.scored}'s score`), gaps }) : blank("no week scored yet")}</td>
</tr>`;
  }).join("\n");
  const anyManual = rows.some((r) => r.scored && num(r.manual));
  return `<section class="board" aria-labelledby="st-h">
<h2 id="st-h">Standings</h2>
<p class="kicker">${esc(stage)}</p>
<div class="table-wrap"><table class="standings">
<thead><tr><th scope="col">#</th><th scope="col">Team</th><th scope="col" class="num">Total</th><th scope="col" class="num" title="Weekly price moves of rostered candidates">Moves</th><th scope="col" class="num" title="Delegate dividends and early-state bonuses">Dividends</th><th scope="col" class="num" title="Weekly head-to-head bonuses">H2H</th><th scope="col" class="num" title="Head-to-head wins, losses and ties">W–L–T</th><th scope="col" class="num">${led ? `Week ${model.scored}` : "Last week"}</th></tr></thead>
<tbody>
${body}
</tbody></table></div>
<p class="note">Total = moves + dividends + head-to-head bonuses${anyManual ? " + the Chair's manual awards" : ""}. The most points when both parties have settled wins; ties go to more head-to-head wins, then more dividend points, then a seeded coin flip.</p>
</section>`;
}

/* --------------------------------------------------------------------------
   The Floor — matchups
   -------------------------------------------------------------------------- */

/** Week k's matchups from the schedule, or null (fewer than two teams, or outside the season). */
export function matchupsFor(model, k) {
  const ids = model.teams.map((t) => t.id);
  if (ids.length < MIN_TEAMS || !Number.isInteger(k) || k < 1 || !model.weeks.some((w) => w.k === k)) return null;
  return matchupsForWeek(k, { teams: ids, seed: model.cfg.scoring.h2h.seed });
}

/**
 * Each team's live projection for week k: scale x (display mark now - the
 * lock k-1 price) over its week-k roster, from the latest daily snapshot.
 * DISPLAY ONLY — nothing between locks scores. null when there is no snapshot
 * after lock k-1; NA for a team with a candidate missing a price or a mark.
 * @returns {Map<team, number|NA>|null}
 */
export function projections(model, k) {
  const snap = model.snapshot;
  const open = model.locks[k - 1];
  const doc = model.rosters[k] ?? (model.rosterWeek === k - 1 ? model.rosterDoc : null);
  const w = model.weeks.find((x) => x.k === k - 1);
  if (!snap || !open || !doc || !w || String(snap.date) <= String(w.lock_date)) return null;
  const { scale, precision } = model.cfg.scoring.points;
  const out = new Map();
  for (const t of doc.teams ?? []) {
    let total = 0;
    let na = false;
    for (const c of t.candidates ?? []) {
      const p = num(open.candidates?.[c.candidate]?.p);
      const mark = num(snap.marks?.[c.candidate]?.mid);
      if (p === null || mark === null) { na = true; break; }
      total += scale * (mark - p);
    }
    out.set(t.team, na ? null : roundPoints(total, precision));
  }
  return out;
}

function matchupsSection(model, gaps) {
  const k = model.week;
  const P = model.pointsPrecision;
  const bonus = formatPoints(model.cfg.scoring.h2h.win_bonus, P, { sign: false });
  const parts = [];
  const current = model.complete ? null : matchupsFor(model, k);
  if (current) {
    const proj = projections(model, k);
    const projCell = (team) => {
      if (!proj) return blank("no daily snapshot since the last lock");
      const v = proj.get(team);
      return v === null || v === undefined ? naCell(`${team}: no live projection (a rostered candidate has no lock price or display mark)`, gaps) : points(v, { precision: P });
    };
    const rows = current.pairs.map(([a, b]) => `<tr><th scope="row">${teamCell(model, a)}</th><td class="num">${projCell(a)}</td><td class="vs" aria-label="versus">v</td><td class="num">${projCell(b)}</td><th scope="row">${teamCell(model, b)}</th></tr>`);
    if (current.bye) rows.push(`<tr><th scope="row">${teamCell(model, current.bye)}</th><td class="num">${projCell(current.bye)}</td><td class="vs" aria-label="versus">v</td><td class="num">${blank("the median of the other teams' week scores")}</td><th scope="row"><span class="muted">League median</span></th></tr>`);
    const w = model.weeks.find((x) => x.k === k);
    parts.push(`<h3>Week ${k}${w ? ` <span class="muted small">scores at the lock ${esc(civilTime(w.price_lock))} ET</span>` : ""}</h3>
<div class="table-wrap"><table class="matchups">
<caption class="visually-hidden">Week ${k} matchups</caption>
<thead><tr><th scope="col">Team</th><th scope="col" class="num" title="Display only: today's marks against the last lock">Live</th><th scope="col"><span class="visually-hidden">versus</span></th><th scope="col" class="num" title="Display only: today's marks against the last lock">Live</th><th scope="col">Opponent</th></tr></thead>
<tbody>${rows.join("\n")}</tbody></table></div>
${proj ? `<p class="note">Live = ${esc(groupThousands(model.cfg.scoring.points.scale))} × (today's display mark − the lock ${k - 1} price), from the daily snapshot of ${esc(model.snapshot.date)}. Display only: only the lock scores.</p>` : ""}`);
  }
  const led = model.lastLedger;
  if (led) {
    const h2h = new Map(ledgerRows(model, model.scored).filter((r) => r.kind === "h2h").map((r) => [r.team, r]));
    const score = (team) => points(led.scores?.[team], { precision: P, note: `${team}: week ${model.scored}'s score is NA until the Chair rules`, gaps });
    const won = (team) => {
      const r = h2h.get(team);
      if (!r) return "";
      const res = r.inputs?.result;
      const v = num(r.value);
      return res === "win" ? `<span class="badge placard won">Win +${esc(formatPoints(v, P, { sign: false }))}</span>`
        : res === "tie" ? `<span class="badge placard tied">Tie +${esc(formatPoints(v, P, { sign: false }))}</span>`
          : res === "loss" ? `<span class="muted small">loss</span>` : naCell(`${team}: the week ${model.scored} matchup awaits a ruling`, gaps);
    };
    const pairs = led.matchups?.pairs ?? [];
    const rows = pairs.map(([a, b]) => `<tr><th scope="row">${teamCell(model, a)} ${won(a)}</th><td class="num">${score(a)}</td><td class="vs" aria-label="versus">v</td><td class="num">${score(b)}</td><th scope="row">${teamCell(model, b)} ${won(b)}</th></tr>`);
    const bye = led.matchups?.bye;
    if (bye) {
      const r = h2h.get(bye);
      rows.push(`<tr><th scope="row">${teamCell(model, bye)} ${won(bye)}</th><td class="num">${score(bye)}</td><td class="vs" aria-label="versus">v</td><td class="num">${points(r?.inputs?.opponent_score, { precision: opponentPrecision(num(r?.inputs?.opponent_score), P), note: `week ${model.scored}: the league median is NA`, gaps })}</td><th scope="row"><span class="muted">League median</span></th></tr>`);
    }
    parts.push(`<h3>Week ${model.scored} results</h3>
<div class="table-wrap"><table class="matchups results">
<caption class="visually-hidden">Week ${model.scored} results</caption>
<thead><tr><th scope="col">Team</th><th scope="col" class="num">Week score</th><th scope="col"><span class="visually-hidden">versus</span></th><th scope="col" class="num">Week score</th><th scope="col">Opponent</th></tr></thead>
<tbody>${rows.join("\n")}</tbody></table></div>`);
  }
  if (!parts.length) {
    const first = model.weeks.find((w) => w.k === 1);
    return `<section class="matchups-panel" aria-labelledby="mu-h"><h2 id="mu-h">Matchups</h2>
<p class="empty">${model.teams.length < MIN_TEAMS ? "The schedule is drawn once the team register lists the teams." : `Week 1 starts after the opening prices${first ? ` and scores at the lock ${esc(civilTime(first.price_lock))} ET` : ""}.`}</p></section>`;
  }
  return `<section class="matchups-panel" aria-labelledby="mu-h"><h2 id="mu-h">Matchups</h2>
<p class="note">Every week each team meets one opponent on a fixed round-robin schedule. The higher week score (moves plus the dividends credited that week) earns ${esc(bonus)} bonus points; a tie splits it. With an odd number of teams, the team with the bye meets the league median.</p>
${parts.join("\n")}
</section>`;
}

/* --------------------------------------------------------------------------
   The Floor — rosters
   -------------------------------------------------------------------------- */

/**
 * Every roster in force for the week being played, with prices and points.
 * Candidates in roster order (the order they joined: the draft's sales, then
 * each later arrival). No slots: every rostered candidate scores every week.
 * @returns {object[]} [{team, name, faab, record, rank, candidates: [{candidate, party,
 *   since_week, via, label, price, eligible, settled, last_week, stint}]}] in standings order
 */
export function rosterCards(model) {
  const doc = model.rosterDoc;
  if (!doc) return [];
  const order = standingsRows(model).map((r) => r.id);
  const lockCands = model.lock?.candidates ?? {};
  const led = model.lastLedger;
  const teams = [...(doc.teams ?? [])].sort((a, b) => {
    const ia = order.indexOf(a.team);
    const ib = order.indexOf(b.team);
    return (ia === -1 ? Infinity : ia) - (ib === -1 ? Infinity : ib) || byId(a.team, b.team);
  });
  return teams.map((t) => ({
    team: t.team,
    name: teamName(model, t.team),
    faab: t.faab,
    record: led?.records?.[t.team] ?? null,
    rank: led?.standings?.find((e) => e.id === t.team)?.rank ?? null,
    candidates: (t.candidates ?? []).map((c) => {
      const l = lockCands[c.candidate];
      return {
        candidate: c.candidate,
        party: c.party,
        since_week: c.since_week,
        via: c.via,
        label: candName(model, c.candidate),
        price: l ? decode(l.p) : undefined,
        eligible: l ? l.eligible !== false : null,
        settled: l?.settled === true,
        last_week: model.scored ? candidateWeekPoints(model, model.scored, t.team, c.candidate) : null,
        stint: stintPoints(model, t.team, c.candidate, c.since_week ?? 1),
      };
    }),
  }));
}

function rostersSection(model, gaps) {
  const cards = rosterCards(model);
  const P = model.pointsPrecision;
  const { max } = model.cfg.league.roster;
  if (!cards.length) {
    return `<section class="rosters" aria-labelledby="ro-h"><h2 id="ro-h">Rosters</h2>
<p class="empty">No rosters yet. Rosters come from the pre-season auction (see the <a href="draft.html">auction board</a>); week 1's are fixed at lock 0.</p></section>`;
  }
  const priceLabel = model.latestK === null ? "the draft-pool lock" : `lock ${model.latestK}`;
  const html = cards.map((c) => {
    const rows = c.candidates.map((x) => {
      const priceCell = x.price === undefined
        ? naCell(`${x.candidate}: not priced at ${priceLabel}`, gaps)
        : cents(x.price, { precision: model.precision, note: `${x.candidate}: no reference price at ${priceLabel}`, gaps });
      const flags = [
        x.settled ? `<span class="badge placard settled" title="Its party has settled: it no longer scores">Settled</span>` : "",
        x.eligible === false && !x.settled ? `<span class="badge placard out-of-pool" title="No longer eligible: it still scores, but cannot be added by another team">Ineligible</span>` : "",
      ].join(" ").trim();
      const lastCell = x.last_week === null
        ? blank(x.since_week > model.scored ? "joined after the last scored week" : "no points recorded")
        : points(x.last_week, { precision: P, note: `${c.team} ${x.candidate}: week ${model.scored} is NA until the Chair rules`, gaps });
      const ch = num(x.last_week);
      const dir = ch === null ? "" : ch > 0 ? " up" : ch < 0 ? " down" : "";
      return `<tr><th scope="row">${candCell(model, x.candidate, x.party)}${flags ? ` ${flags}` : ""}</th>
<td class="num">${priceCell}</td>
<td class="num change${dir}">${lastCell}</td>
<td class="num">${x.stint === null ? blank("nothing scored yet") : points(x.stint, { precision: P, note: `${c.team} ${x.candidate}: a stint row is NA`, gaps })}</td>
<td class="small muted">${esc(viaText(x.via, x.since_week))}</td></tr>`;
    }).join("\n");
    const rec = c.record ? ` · ${c.record.w}–${c.record.l}–${c.record.t}` : "";
    return `<article class="roster-card" id="team-${esc(c.team)}" aria-labelledby="team-${esc(c.team)}-h">
<h3 id="team-${esc(c.team)}-h">${c.rank ? `<span class="rank">${c.rank}</span> ` : ""}${teamCell(model, c.team)}</h3>
<p class="meta"><span class="faab" title="FAAB left this season: the draft money not spent, plus or minus waivers and trades">FAAB ${faab(c.faab, { note: `${c.team}: FAAB is NA`, gaps })}</span> · <span class="count" title="Candidates on the roster, of the most allowed">${esc(`${c.candidates.length}/${max}`)}</span>${esc(rec)}</p>
<div class="table-wrap"><table class="roster">
<caption class="visually-hidden">${esc(c.name)}'s roster</caption>
<thead><tr><th scope="col">Candidate</th><th scope="col" class="num" title="Reference price at ${esc(priceLabel)}">Price</th><th scope="col" class="num">${model.scored ? `Week ${model.scored}` : "Last week"}</th><th scope="col" class="num" title="Points this candidate has scored for this team since it joined">For team</th><th scope="col">How</th></tr></thead>
<tbody>${rows}</tbody></table></div>
</article>`;
  }).join("\n");
  return `<section class="rosters" aria-labelledby="ro-h">
<h2 id="ro-h">Rosters</h2>
<p class="kicker">In force for week ${model.rosterWeek}${model.rosterWeek !== model.week ? ` (the week ${model.week} rosters follow the next weekly run)` : ""} · prices at ${esc(priceLabel)}</p>
<div class="roster-grid">
${html}
</div>
<p class="note">Every roster holds ${esc(rosterRuleText(model.cfg))}, at every moment. There are no slots: every rostered candidate scores every week. A waiver claim at a full roster must drop someone; a trade may move different numbers each way if both rosters stay within those limits.</p>
<p class="note">Rosters persist all season. Waiver claims and trades take effect at the weekly lock: the new team scores from that lock's price onward, and points already earned stay with the team that rostered the candidate that week.</p>
</section>`;
}

/* --------------------------------------------------------------------------
   The Floor — trades waiting for the lock, and the latest transactions
   -------------------------------------------------------------------------- */

function sideText(model, side) {
  const list = (side?.candidates ?? []).map((c) => candCell(model, c)).join(", ");
  const money = side?.faab ? esc(formatFaab(side.faab)) : "";
  if (!list) return money || `<span class="muted">nothing</span>`;
  return money ? `${list} + ${money}` : list;
}

/** "m1 gives X (+ $5) · m2 gives Y". */
function termsText(model, terms) {
  return `${teamCell(model, terms.from)} gives ${sideText(model, terms.from_gives)} · ${teamCell(model, terms.to)} gives ${sideText(model, terms.to_gives)}`;
}

const TRADE_ROSTER_TEXT = Object.freeze({
  roster_full: "a side would hold more than the roster limit",
  party_minimum: "a side would be left without one of the parties",
});

function pendingSection(model) {
  const list = (model.pending ?? []).filter((p) => p?.terms);
  if (!list.length) return "";
  const vetoed = new Set((model.vetoes ?? []).map((v) => v.trade));
  const w = model.weeks.find((x) => x.k === model.week);
  const rosters = model.rosterDoc ? rosterMap(model.rosterDoc) : null;
  const rules = rosterRules(model.cfg.league);
  // Would the trade break a roster rule on the rosters in force now? (Display only: the lock decides.)
  const check = (terms) => {
    if (!rosters || !(terms.from in rosters) || !(terms.to in rosters)) return "";
    const problem = tradeRosterProblem({ terms, rosters, rules });
    return problem ? `<br><span class="small muted">On the rosters in force now ${esc(TRADE_ROSTER_TEXT[problem] ?? problem)}; it fails at the lock unless that changes first.</span>` : "";
  };
  return `<section class="pending" aria-labelledby="pt-h"><h2 id="pt-h">Accepted trades</h2>
<p class="kicker">Take effect at the week ${model.week} lock${w ? ` (${esc(civilTime(w.price_lock))} ET)` : ""}, before waivers</p>
<ul class="trades">${list.map((p) => `<li id="pending-${esc(p.terms.id)}">${termsText(model, p.terms)} <span class="muted small">accepted ${esc(civilTime(p.accepted_at))} ET</span>${vetoed.has(p.terms.id) ? ` <span class="badge placard vetoed">Vetoed by the Chair</span>` : ""}${check(p.terms)}</li>`).join("")}</ul>
<p class="note">An accepted trade is binding. The Chair may veto one for collusion only, before the lock. It still fails at the lock if a candidate has gone, a side cannot cover its FAAB, or a roster would end up over ${esc(String(rules.max))} or without one of the parties.</p>
</section>`;
}

const WAIVER_REASON = Object.freeze({
  not_eligible: "not eligible at the lock",
  taken: "already taken",
  dropped_this_run: "dropped earlier in this run",
  below_minimum: "the bid was below the candidate's minimum bid at the lock",
  drop_gone: "the drop was no longer on the roster",
  roster_full: "the roster was full and the claim named no drop",
  insufficient_faab: "not enough FAAB",
  party_minimum: "it would have left the roster without one of the parties",
});
const TRADE_REASON = Object.freeze({
  after_deadline: "after the trade deadline",
  asset_gone: "a candidate was no longer on the team giving it",
  insufficient_faab: "a side could not cover its FAAB",
  roster_full: "a side would have held more than the roster limit",
  party_minimum: "a side would have been left without one of the parties",
});

const waiverRowId = (k, w) => w.id ?? `w${weekTag(k).slice("week-".length)}:waiver:${w.team}:${w.priority}`;
const tradeRowAnchor = (k, t) => `w${weekTag(k).slice("week-".length)}:trade:${t.id}`;

/** "drops X", or nothing for a claim that named no drop. */
const dropText = (model, drop) => (drop ? `, drops ${candCell(model, drop)}` : "");

function latestTransactionsSection(model) {
  // The latest runs that did something (the latest run even when it did nothing).
  const active = (k) => ["trades", "waivers"].some((key) => (model.transactions[k]?.[key] ?? []).length > 0);
  const recent = model.transactionKs.slice(-RECENT_TRANSACTION_WEEKS);
  const ks = recent.filter(active).length ? recent.filter(active) : recent.slice(-1);
  if (!ks.length) {
    return `<section class="transactions" aria-labelledby="tx-h"><h2 id="tx-h">Transactions</h2>
<p class="empty">No waiver run yet. The first trades and waiver claims are processed at the week 1 lock.</p></section>`;
  }
  const blocks = ks.reverse().map((k) => {
    const rec = model.transactions[k];
    const trades = (rec.trades ?? []).map((t) => `<li><a href="the-record.html#${esc(tradeRowAnchor(k, t))}">Trade</a> ${termsText(model, { ...t.terms, from: t.from, to: t.to })} — ${t.status === "done" ? "<strong>done</strong>" : t.status === "vetoed" ? `<span class="badge placard vetoed">Vetoed</span>` : `failed: ${esc(TRADE_REASON[t.reason] ?? t.reason ?? "")}`}</li>`);
    const won = (rec.waivers ?? []).filter((w) => w.status === "won");
    const failed = (rec.waivers ?? []).length - won.length;
    const claims = won.map((w) => `<li><a href="the-record.html#${esc(waiverRowId(k, w))}">${teamCell(model, w.team)}</a> adds ${candCell(model, w.add)} for <strong>${esc(formatFaab(w.bid))}</strong>${Number.isInteger(w.min_bid) ? ` <span class="muted small">(minimum ${esc(formatFaab(w.min_bid))})</span>` : ""}${dropText(model, w.drop)}</li>`);
    return `<h3>Week ${k} lock</h3>
${trades.length ? `<ul class="trades">${trades.join("")}</ul>` : ""}
${claims.length ? `<ul class="claims">${claims.join("")}</ul>` : `<p class="empty">No waiver claim won.</p>`}
${failed ? `<p class="small muted">${esc(plural(failed, "claim"))} failed; every claim, bid and reason is on <a href="the-record.html#transactions-${esc(weekTag(k))}">The Record</a>.</p>` : ""}`;
  }).join("\n");
  return `<section class="transactions" aria-labelledby="tx-h"><h2 id="tx-h">Transactions</h2>
${blocks}
<p class="note">Trades run first, in order of acceptance; then waiver claims in FAAB order (highest bid first, ties to the team lower in the standings, then a seeded coin flip). A claim needs a bid of at least the candidate's minimum bid at that lock; winners pay what they bid.</p>
</section>`;
}

/* --------------------------------------------------------------------------
   The Floor — free agents
   -------------------------------------------------------------------------- */

/** Every candidate on a roster in force for the week being played. */
function rosteredSet(model) {
  return new Set((model.rosterDoc?.teams ?? []).flatMap((t) => (t.candidates ?? []).map((c) => c.candidate)));
}

/**
 * The free-agent board: every eligible candidate at the latest lock who is on
 * no roster, with the lock price, the move since the previous lock (in
 * points), today's display mark, badges, and its MINIMUM BID at that lock
 * (sealed per candidate as min_bid; computed from the price when an older
 * record lacks it). By party, highest price first.
 */
export function freeAgentRows(model) {
  const lock = model.lock;
  if (!lock) return [];
  const taken = rosteredSet(model);
  const prev = model.prevLock?.candidates ?? {};
  const lockDate = lock.meta?.lock_date ?? null;
  const snap = model.snapshot && (!lockDate || String(model.snapshot.date) >= lockDate) ? model.snapshot : null;
  const marks = snap?.marks ?? {};
  const wireCands = model.wire?.candidates ?? {};
  const { scale, precision } = model.cfg.scoring.points;
  const bid = bidRules(model.cfg.scoring);
  const rows = [];
  for (const [id, c] of Object.entries(lock.candidates ?? {})) {
    if (!c.eligible || taken.has(id)) continue;
    const p = decode(c.p);
    const before = prev[id] ? decode(prev[id].p) : undefined;
    const move = before === undefined ? undefined : missing(p) || missing(before) ? null : roundPoints(scale * (Number(p) - Number(before)), precision);
    const markRaw = marks[id]?.mid;
    const mark = markRaw === undefined ? null : decode(markRaw);
    const badges = [];
    const fec = wireCands[id]?.badges;
    if (fec?.declared) badges.push({ cls: "declared", text: "Declared", title: `FEC Form 2, ${fec.declared.date}` });
    if (fec?.out) badges.push({ cls: "out", text: "Out", title: `FEC committee terminated, ${fec.out.date}` });
    for (const f of c.flags ?? []) {
      if (f === "needs_review") badges.push({ cls: "review", text: "Under review", title: "Prices disagree across venues; the Chair is checking" });
    }
    const sealed = decode(c.min_bid);
    const min = Number.isInteger(sealed) ? sealed : missing(p) ? null : minBid(Number(p), bid);
    rows.push({ id, party: c.party, label: c.label ?? id, p, move, mark, markDate: snap?.date ?? null, badges, min_bid: min });
  }
  rows.sort((a, b) => byId(a.party, b.party) || (num(b.p) ?? -1) - (num(a.p) ?? -1) || byId(a.id, b.id));
  return rows;
}

/**
 * The supply check sealed in the lock (lib/rosters.js supplyCheck): eligible
 * candidates in all and by party, against what the rosters need (at least
 * roster.min_per_party of each party per team; roster.max per team to fill
 * every roster), and how many teams the pool could give each party.
 */
function supplyNote(model) {
  const s = model.lock?.meta?.supply;
  if (!s?.required || !s?.eligible) return "";
  const per = (o) => Object.entries(o ?? {}).map(([p, n]) => `${p} ${n}`).join(", ");
  const teams = model.lock.meta?.teams?.count ?? null;
  const line = [
    `The pool has ${s.eligible.total} eligible candidates${s.eligible.by_party ? ` (${per(s.eligible.by_party)})` : ""}.`,
    ` ${teams === null ? "The teams" : `${teams} teams`} need at least ${per(s.required.per_party)} to hold each party, and ${s.required.total} to fill every roster.`,
    Number.isInteger(s.max_teams) ? ` The pool could give each party to ${plural(s.max_teams, "team")}.` : "",
  ].join("");
  if (s.ok) return `<p class="note">${esc(line)}${s.warnings?.length ? ` ${esc(s.warnings.join("; "))}.` : ""}</p>`;
  return `<p class="warn">Thin pool: ${esc(line)} ${esc((s.errors ?? []).join("; "))}</p>`;
}

function freeAgentSection(model, gaps) {
  const lock = model.lock;
  if (!lock) {
    const d = model.draftWindow;
    return `<section class="free-agents" aria-labelledby="fa-h"><h2 id="fa-h">Free agents</h2>
<p class="empty">No price lock yet.${d ? ` The draft pool locks ${esc(civilTime(d.pool_lock))} ET.` : ""}</p></section>`;
  }
  const rows = freeAgentRows(model);
  const P = model.precision;
  const label = model.latestK === null ? "the draft-pool lock" : `lock ${model.latestK}`;
  const parties = [...new Set(rows.map((r) => r.party))].sort(byId);
  const tables = parties.map((p) => {
    const body = rows.filter((r) => r.party === p).map((r) => {
      const noMark = r.markDate ? `no display mark for ${r.id} on ${r.markDate}` : `no daily snapshot since ${label}`;
      const mv = num(r.move);
      const dir = mv === null ? "" : mv > 0 ? " up" : mv < 0 ? " down" : "";
      return `<tr>
<th scope="row">${candCell(model, r.id, r.party)}</th>
<td class="num">${cents(r.p, { precision: P, note: `${r.id}: no reference price at ${label}`, gaps })}</td>
<td class="num change${dir}">${r.move === undefined ? blank("not priced at the previous lock") : points(r.move, { precision: model.pointsPrecision, note: `${r.id}: no price at one of the last two locks`, gaps })}</td>
<td class="num">${cents(r.mark, { precision: P, note: noMark, gaps })}</td>
<td class="num strong">${r.min_bid === null ? naCell(`${r.id}: no minimum bid at ${label} (no price)`, gaps) : esc(formatFaab(r.min_bid))}</td>
<td>${r.badges.map((b) => `<span class="badge placard ${b.cls}" title="${esc(b.title)}">${esc(b.text)}</span>`).join(" ")}</td>
</tr>`;
    }).join("\n");
    return `<h3 class="party-h party-${esc(p)}"><span class="placard party-${esc(p)}" aria-hidden="true">${esc(p)}</span> ${esc(partyName(p))} <span class="muted small">${esc(lock.meta?.parties?.[p]?.status === "settled" ? "settled" : "")}</span></h3>
<div class="table-wrap"><table class="free-agent-board">
<caption class="visually-hidden">${esc(partyName(p))} free agents (${esc(p)})</caption>
<thead><tr><th scope="col">Candidate</th><th scope="col" class="num">At lock</th><th scope="col" class="num" title="Points a rostered candidate scored for the move between the last two locks">Last move</th><th scope="col" class="num" title="Display only">Mark now</th><th scope="col" class="num" title="The least a waiver claim processed at this lock could bid">Min bid</th><th scope="col">Badges</th></tr></thead>
<tbody>
${body}
</tbody></table></div>`;
  }).join("\n");
  const snapLine = model.snapshot ? `Marks now from the daily snapshot of ${esc(model.snapshot.date)} (display only; only the weekly lock scores).` : "No daily snapshot yet: the marks are blank.";
  return `<section class="free-agents" aria-labelledby="fa-h">
<h2 id="fa-h">Free agents</h2>
<p class="kicker">Eligible and on no roster · highest price first · prices and minimum bids at ${esc(label)}${lock.meta?.lock_at ? `, locked ${esc(civilTime(lock.meta.lock_at))} ET` : ""}</p>
${tables || `<p class="empty">Every eligible candidate is on a roster.</p>`}
${supplyNote(model)}
<p class="note">${snapLine} Add a free agent with a blind FAAB waiver claim on My Team before the claim deadline. ${esc(minBidText(model.cfg))} A claim must bid at least the candidate's minimum bid at the lock where it runs (it moves with the price), and a full roster must name a drop.</p>
</section>`;
}

/* --------------------------------------------------------------------------
   The Floor — delegate count (delegate dividends)
   -------------------------------------------------------------------------- */

const isDividendRow = (r) => DIVIDEND_KINDS.includes(r?.kind);
const DIVIDEND_LABEL = Object.freeze({ dividend: "Delegate dividend", dividend_adjustment: "Dividend adjustment" });

/** Every delegate dividend row in the ledgers (voided rows left out), oldest week first, each with the week it was credited in. */
export function dividendLedgerRows(model) {
  const out = [];
  for (const k of model.ledgerKs ?? []) {
    for (const r of model.ledgers[k]?.rows ?? []) {
      if (!isDividendRow(r) || r.voided) continue;
      out.push({ ...r, credited_week: k });
    }
  }
  return out;
}

/** Map<team, points | NA> of the dividends credited in the ledgers. */
export function dividendTotals(model) {
  const totals = new Map();
  for (const r of dividendLedgerRows(model)) {
    const prev = totals.get(r.team) ?? 0;
    const v = decode(r.value);
    totals.set(r.team, missing(prev) || missing(v) ? v : roundPoints(prev + Number(v), model.pointsPrecision));
  }
  return totals;
}

/** {candidate: n} with only the candidates who won delegates, most first. */
function allocation(delegates) {
  return Object.entries(delegates ?? {})
    .map(([c, n]) => [c, Number(n)])
    .filter(([, n]) => Number.isFinite(n) && n > 0)
    .sort((a, b) => b[1] - a[1] || byId(a[0], b[0]));
}

/**
 * The contests the Chair has recorded, merged with what the scorer made of them.
 * league/results.yml `contests` is the record; generated/state.js
 * `dividends.contests` adds which revision is in force and which have been
 * credited; the ledger rows say which team was paid for which candidate.
 *
 * @returns {object[]} [{id, party, label, date, source, pledged, event, early,
 *   contest_delegates, latest, revisions, corrected, pending, roster_week,
 *   pays_nobody, payouts: [{team, candidate, value, delegate_component,
 *   early_component, rows}], unrostered}] in date order
 */
export function contestRows(model) {
  const recorded = model.results?.contests ?? [];
  const scored = new Map((model.state?.dividends?.contests ?? []).map((c) => [c.id, c]));
  const base = recorded.length ? recorded : [...scored.values()];
  const rows = dividendLedgerRows(model);
  const P = model.pointsPrecision;
  const out = base.map((c) => {
    const s = scored.get(c.id) ?? null;
    const date = c.date ? contestDay(c.date) : s?.date ?? null;
    const revisions = (c.revisions ?? []).map((r, index) => ({
      index,
      recorded_at: r.recorded_at ? contestMoment(r.recorded_at) : null,
      recorded_by: r.recorded_by ?? null,
      delegates: r.delegates ?? {},
      source: r.source ?? null,
      note: r.note ?? null,
      contest_delegates: Number.isInteger(r.contest_delegates) ? r.contest_delegates : null,
      credited_at: s?.revisions?.find((x) => x.index === index)?.credited_at ?? rows.find((x) => x.inputs?.contest === c.id && x.inputs?.revision === index)?.credited_week ?? null,
    }));
    const latest = revisions[revisions.length - 1] ?? (s ? { index: s.in_force, delegates: s.delegates ?? {}, note: null, recorded_at: null, credited_at: null, contest_delegates: s.contest_delegates ?? null } : null);
    const link = s && Object.hasOwn(s, "early") ? { early: s.early === true, event: s.event ?? null } : contestLink({ contest: c, events: model.events });
    const week = s ? s.roster_week ?? null : date ? rosterWeek({ date, weeks: model.weeks }) : null;
    const byKey = new Map();
    for (const r of rows.filter((x) => x.inputs?.contest === c.id)) {
      const key = `${r.team}|${r.candidate}`;
      const p = byKey.get(key) ?? { team: r.team, candidate: r.candidate, value: 0, delegate_component: null, early_component: null, in_force: null, rows: [] };
      const v = decode(r.value);
      p.value = missing(p.value) || missing(v) ? v : roundPoints(p.value + Number(v), P);
      // The split of the value in force: the latest row's inputs carry the whole value's split.
      const inForce = num(r.inputs?.value);
      p.in_force = inForce;
      p.delegate_component = num(r.inputs?.delegate_component) ?? inForce;
      p.early_component = num(r.inputs?.early_component) ?? (inForce === null ? null : 0);
      p.rows.push(r.id);
      byKey.set(key, p);
    }
    const credited = revisions.length ? latest?.credited_at ?? null : null;
    return {
      id: c.id,
      party: c.party,
      label: c.label ?? c.id,
      date,
      source: c.source ?? s?.source ?? null,
      pledged: s?.pledged ?? model.cfg.league.delegates?.[c.party]?.pledged ?? null,
      event: link.event ?? null,
      early: link.early === true,
      contest_delegates: latest?.contest_delegates ?? s?.contest_delegates ?? null,
      latest,
      revisions,
      corrected: revisions.length > 1,
      pending: Boolean(latest && revisions.length && credited === null && (s || model.ledgerKs.length)),
      roster_week: week === 0 ? null : week,
      pays_nobody: s?.pays_nobody ?? (week === 0 || week === null ? "outside the season's weeks (on or before the opening lock, or after the final lock)" : null),
      payouts: [...byKey.values()],
      unrostered: s?.unrostered ?? [],
    };
  });
  out.sort((a, b) => byId(a.date ?? "", b.date ?? "") || byId(a.id, b.id));
  return out;
}

function allocationCell(model, c) {
  const a = allocation(c.latest?.delegates);
  const list = a.length
    ? `<ul class="alloc">${a.map(([id, n]) => `<li>${candName(model, id) === id ? "" : `<span class="cand">${esc(candName(model, id))}</span> `}<span class="muted id">${esc(id)}</span> <strong class="num">${esc(groupThousands(n))}</strong></li>`).join("")}</ul>`
    : `<span class="muted">No pledged delegates to a listed candidate.</span>`;
  const notes = [];
  if (c.contest_delegates !== null) {
    notes.push(`${esc(groupThousands(c.contest_delegates))} pledged delegate${c.contest_delegates === 1 ? "" : "s"} in this contest${c.early ? `: the ${esc(EARLY_BONUS_NAME.toLowerCase())} is split by them` : ""}.`);
  } else if (c.early) {
    notes.push(`The contest's own delegate total is not recorded, so its ${esc(EARLY_BONUS_NAME.toLowerCase())} cannot be paid yet.`);
  }
  if (c.corrected) {
    const note = c.latest?.note ? `: ${esc(c.latest.note)}` : "";
    notes.push(`<span class="badge placard corrected">Corrected</span> revision ${c.latest.index + 1} of ${c.revisions.length}${c.latest.recorded_at ? `, recorded ${esc(civilTime(c.latest.recorded_at))} ET` : ""}${note}`);
  } else if (c.latest?.note) {
    notes.push(esc(c.latest.note));
  }
  if (c.pending) notes.push("Recorded after the last lock: credited at the next lock.");
  return `${list}${notes.map((n) => `<p class="small muted">${n}</p>`).join("")}`;
}

function payoutSplit(model, p) {
  if (p.delegate_component === null || p.early_component === null) return "";
  const P = model.pointsPrecision;
  return `<span class="split small">delegate dividend <span class="num">${points(p.delegate_component, { precision: P, signed: false })}</span> + ${esc(EARLY_BONUS_NAME.toLowerCase())} <span class="num">${points(p.early_component, { precision: P, signed: false })}</span></span>`;
}

function paidCell(model, c) {
  if (c.pays_nobody) return `<span class="muted">Nobody: ${esc(c.pays_nobody)}.</span>`;
  const P = model.pointsPrecision;
  const paid = c.payouts.map((p) => `<li><a href="the-record.html#${esc(p.rows[p.rows.length - 1])}">${teamCell(model, p.team)}</a> <strong class="num">${points(p.value, { precision: P })}</strong> <span class="muted small">${esc(p.candidate)}${p.rows.length > 1 ? `, ${p.rows.length} rows` : ""}</span>${c.early ? payoutSplit(model, p) : ""}</li>`).join("");
  const unrostered = c.unrostered.length ? `<p class="small muted">Paid to nobody (on no roster in week ${esc(c.roster_week)}): ${c.unrostered.map((id) => `<span class="id">${esc(id)}</span>`).join(", ")}.</p>` : "";
  const weekNote = c.roster_week ? `<p class="small muted">Pays the week ${esc(c.roster_week)} rosters.</p>` : "";
  if (paid) return `<ul class="paid">${paid}</ul>${weekNote}${unrostered}`;
  if (c.pending || !model.ledgerKs.length) return `<span class="muted">Credited at the next lock${c.roster_week ? ` to the week ${esc(c.roster_week)} rosters` : ""}.</span>`;
  return `<span class="muted">Nobody: no team rostered these candidates in week ${esc(c.roster_week ?? NA_TEXT)}.</span>${unrostered}`;
}

function nextScheduled(model, party) {
  const today = model.now ? civilDay(model.now) : "";
  return model.events.find((e) => e.kind === "contest" && e.date && (e.party === null || e.party === party) && e.date >= today) ?? null;
}

/** Each team's dividends, contest by contest, from the ledger rows. */
export function dividendsByTeam(model) {
  const contests = new Map(contestRows(model).map((c) => [c.id, c]));
  const by = new Map();
  const P = model.pointsPrecision;
  for (const r of dividendLedgerRows(model)) {
    const d = by.get(r.team) ?? { team: r.team, total: 0, items: new Map() };
    const v = decode(r.value);
    d.total = missing(d.total) || missing(v) ? v : roundPoints(d.total + Number(v), P);
    const id = r.inputs?.contest ?? "?";
    const it = d.items.get(id) ?? { contest: id, label: contests.get(id)?.label ?? id, party: contests.get(id)?.party ?? r.inputs?.party ?? null, early: contests.get(id)?.early === true, value: 0, rows: [] };
    it.value = missing(it.value) || missing(v) ? v : roundPoints(it.value + Number(v), P);
    it.rows.push(r.id);
    d.items.set(id, it);
    by.set(r.team, d);
  }
  return [...by.values()]
    .map((d) => ({ ...d, items: [...d.items.values()] }))
    .sort((a, b) => (num(b.total) ?? -Infinity) - (num(a.total) ?? -Infinity) || byId(a.team, b.team));
}

function earlyNote(cfg) {
  const line = earlyBonusLine(cfg);
  return line ? ` ${esc(line)} Early contests are marked ${earlyPlacard(true)}.` : "";
}

function delegateCountSection(model, gaps) {
  const P = model.pointsPrecision;
  const contests = contestRows(model);
  const parties = model.cfg.league.parties ?? [];
  const tables = parties.map((p) => {
    const d = model.cfg.league.delegates?.[p];
    const mine = contests.filter((c) => c.party === p);
    const head = `<h3 class="party-h party-${esc(p)}"><span class="placard party-${esc(p)}" aria-hidden="true">${esc(p)}</span> ${esc(partyName(p))} <span class="muted small">${d?.pledged ? `${esc(groupThousands(d.pledged))} pledged delegates${d.status === "proposed" ? " (proposed)" : ""}` : "pledged total not set"}</span></h3>`;
    if (!mine.length) {
      const next = nextScheduled(model, p);
      return `${head}<p class="empty">No ${esc(partyName(p))} contest recorded yet.${next ? ` Next scheduled: ${next.early === true ? `${earlyPlacard(true)} ` : ""}${esc(next.label)}, ${esc(next.date)}.` : ""}</p>`;
    }
    const body = mine.map((c) => `<tr id="contest-${esc(c.id)}">
<td class="num">${c.date ? `<time>${esc(c.date)}</time>` : naCell(`${c.id}: no date recorded`, gaps)}</td>
<th scope="row">${c.early ? `${earlyPlacard()} ` : ""}${esc(c.label)}${c.source ? `<span class="small muted src">${esc(c.source)}</span>` : ""}</th>
<td>${allocationCell(model, c)}</td>
<td>${paidCell(model, c)}</td>
</tr>`).join("\n");
    return `${head}
<div class="table-wrap"><table class="contests">
<caption class="visually-hidden">${esc(partyName(p))} contests (${esc(p)})</caption>
<thead><tr><th scope="col" class="num">Date</th><th scope="col">Contest</th><th scope="col">Pledged delegates won</th><th scope="col">Dividends paid</th></tr></thead>
<tbody>
${body}
</tbody></table></div>`;
  }).join("\n");
  const people = dividendsByTeam(model);
  const byTeam = people.length
    ? `<h3>Dividends by team</h3>
<div class="table-wrap"><table class="dividends-by">
<thead><tr><th scope="col">Team</th><th scope="col" class="num">Dividends</th><th scope="col">By contest</th></tr></thead>
<tbody>
${people.map((d) => `<tr><th scope="row">${teamCell(model, d.team)}</th>
<td class="num strong">${points(d.total, { precision: P, note: `${d.team}: a dividend row is NA`, gaps })}</td>
<td><ul class="paid">${d.items.map((it) => `<li>${partyPlacard(it.party)} ${it.early ? `${earlyPlacard(true)} ` : ""}<a href="#contest-${esc(it.contest)}">${esc(it.label)}</a> <strong class="num">${points(it.value, { precision: P })}</strong>${it.rows.length > 1 ? ` <span class="muted small">(${it.rows.length} rows)</span>` : ""}</li>`).join("")}</ul></td></tr>`).join("\n")}
</tbody></table></div>`
    : "";
  return `<section class="delegate-count" aria-labelledby="dc-h">
<h2 id="dc-h">Delegate count</h2>
<p class="kicker">Delegate dividends</p>
<p class="note">After each primary or caucus, the team that rostered a candidate in the week of the contest earns ${esc(groupThousands(model.cfg.scoring.points.scale))} × payout rate × delegates won ÷ the party's pledged delegates, as bonus points. ${esc(sweepLine(model.cfg))}${earlyNote(model.cfg)} ${esc(dividendCapLine(model.cfg))} Contest results are recorded facts with a cited source, not news.</p>
${tables}
${byTeam}
</section>`;
}

/* --------------------------------------------------------------------------
   The Floor — awards, and the page
   -------------------------------------------------------------------------- */

function awardWinner(model, w) {
  const P = model.pointsPrecision;
  const what = w.candidate ? ` <span class="muted">(${esc(w.candidate)}${w.since_week ? `, from week ${esc(w.since_week)}` : ""})</span>` : "";
  return `${teamCell(model, w.team)}${what}${w.value !== undefined && w.value !== null ? ` <strong class="num">${points(w.value, { precision: P, signed: false })}</strong>` : ""}`;
}

function awardsSection(model) {
  const led = model.lastLedger;
  const final = Boolean(led?.meta?.final_week);
  const awards = [...(final ? led?.season_awards ?? [] : []), ...(led?.awards ?? [])].filter((a) => !a.empty);
  if (!awards.length) return "";
  return `<section class="awards" aria-labelledby="aw-h"><h2 id="aw-h">${final ? "Season awards" : `Week ${model.scored} awards`}</h2>
<ul>${awards.map((a) => `<li><strong>${esc(a.title)}</strong>: ${(a.winners ?? []).map((w) => awardWinner(model, w)).join(", ")}${a.why ? ` <span class="muted">— ${esc(a.why)}</span>` : ""}</li>`).join("")}</ul></section>`;
}

export function floorPage(model) {
  const gaps = [];
  const body = `<section class="hero"><h2>The Floor</h2>
<p class="lede">${esc(formatLine(model.cfg))}</p>
<p class="note house-rule">${esc(houseRuleText(model.cfg))}</p>
<p class="actions"><a class="button" href="${TEAM_HREF}">Open My Team</a> <a class="button secondary" href="draft.html">The auction board</a></p></section>
${standingsSection(model, gaps)}
${matchupsSection(model, gaps)}
${awardsSection(model)}
${pendingSection(model)}
${latestTransactionsSection(model)}
${rostersSection(model, gaps)}
${freeAgentSection(model, gaps)}
${delegateCountSection(model, gaps)}
${gapPanel(gaps)}`;
  return layout({ title: "The Floor", active: "index.html", body, model });
}

/* --------------------------------------------------------------------------
   The auction board (design section 5)
   -------------------------------------------------------------------------- */

function orderNote(model) {
  const d = model.draft;
  if (d?.order?.length) return "Nomination order set by the Chair.";
  if (d?.order_seed) return `Nomination order shuffled with the published seed “${esc(d.order_seed)}”.`;
  if (model.draftLockSha) return `Nomination order shuffled with the SHA-256 of the sealed draft-pool lock (<code>${shortHash(model.draftLockSha)}</code>), a value nobody could know in advance.`;
  return "";
}

/**
 * Everything the auction board's script needs, JSON-ready (lib/auction_board.js
 * describes the shape): the draft pool from the sealed draft-pool lock with
 * each candidate's minimum bid, the register, the roster rules, the budget, the
 * committed league/draft.yml. null before the draft-pool lock is sealed.
 */
export function auctionData(model) {
  if (!model.draftLock) return null;
  // The rules the draft-pool lock sealed (lib/auction_draft.js draftRulesOf), as the validator and lock 0 use.
  const { bid, rules } = draftPageRules(model);
  const { min, max } = model.cfg.league.teams ?? {};
  return {
    pool: auctionPool(model.draftLock, bid).map((c) => ({ ...c, label: c.label ?? candName(model, c.id) })),
    teams: model.teams.map((t) => ({ id: t.id, name: t.name ?? t.id })),
    rules,
    budget: bid.budget,
    floor: bid.floor,
    fraction: bid.fraction,
    precision: bid.precision,
    defaultSeed: model.draftLockSha ?? null,
    limits: Number.isInteger(min) && Number.isInteger(max) ? { min, max } : null,
    note: model.cfg.scoring.draft.note ?? null,
    draft: model.draft ?? emptyDraft(),
    frozen: Boolean(model.locks?.[0]),
    storageKey: `superdelegates.auction.${String(model.draftLockSha ?? "unsealed").slice(0, HASH_PREFIX)}`,
  };
}

/** The renderers' data when only a board model is at hand (scripts/06_draft.mjs --board). */
function boardOnlyData(model) {
  const b = model.board;
  const bid = bidRules(model.cfg.scoring);
  const sold = (b.sales ?? []).map((x) => ({ id: x.candidate, party: x.party, p: null, label: candName(model, x.candidate), min_bid: x.min_bid }));
  return {
    pool: [...(b.available ?? []), ...sold],
    teams: (b.teams ?? []).map((t) => ({ id: t.team, name: t.name ?? teamName(model, t.team) })),
    rules: b.rules ?? rosterRules(model.cfg.league),
    budget: b.budget ?? bid.budget,
    floor: bid.floor,
    fraction: bid.fraction,
    precision: bid.precision,
    note: b.note ?? model.cfg.scoring.draft.note ?? null,
  };
}

/**
 * The draft's rules for the draft page: as the draft-pool lock sealed them once
 * it exists (lib/auction_draft.js draftRulesOf, with any drift from config),
 * else config. The board and the words above it read this one source.
 */
function draftPageRules(model) {
  const live = { bid: bidRules(model.cfg.scoring), rules: rosterRules(model.cfg.league) };
  return model.draftLock ? draftRulesOf(model.draftLock, live) : { ...live, budget: live.bid.budget, drift: [] };
}

/** The auction's rules in words: every figure as sealed by the draft-pool lock, else from config. */
function auctionIntro(model) {
  const cfg = model.cfg;
  const { note } = cfg.scoring.draft;
  const { bid, rules, drift } = draftPageRules(model);
  const budget = bid.budget;
  const rosterCfg = { ...cfg, league: { ...cfg.league, roster: { ...cfg.league.roster, max: rules.max, min_per_party: rules.min_per_party } } };
  const driftHtml = drift.length ? `<p class="warn">Config has changed since the draft-pool lock; the draft uses the sealed rules: ${esc(drift.join("; "))}.</p>` : "";
  return `<p class="lede">Before the season the Chair runs one live auction on a call. Every team has ${esc(formatFaab(budget))} to spend and buys ${esc(rosterRuleText(rosterCfg))}. Nominations go round the teams as a snake (first seat to last, then last to first): the team whose turn it is names any unsold candidate and an opening bid, bidding rises in whole dollars, and the highest bid wins (the first to bid an amount wins a tie). Whatever a team does not spend is its FAAB for the season's waiver claims.</p>
<details class="auction-rules"><summary>The auction's rules in full</summary><p class="note">${esc(`A candidate's minimum bid is ${minBidWords(bid)}.`)} A team's maximum bid is its cash less what it keeps back for each party it would still lack after the purchase: every team lacking that party competes for the same cheap candidates, so with W places of the party wanted between them it keeps back the dearest of the party's W cheapest minimum bids. That way every team can complete a legal roster. A full team cannot bid; a team may not buy a candidate that leaves it no room for a party it lacks, nor one of the cheapest candidates of a party that the teams still lacking that party need. A team whose maximum bid is below every minimum bid is skipped; a team still lacking a party may not pass. The draft ends when every team has passed or been skipped since the last sale; unsold candidates are free agents.</p></details>
${driftHtml}
${note ? `<p class="draft-note"><strong>Draft sheet:</strong> ${esc(note)}</p>` : ""}
<p class="note house-rule">${esc(houseRuleText(cfg))}</p>`;
}

/** The Chair's controls: hidden until the board's script runs (with no script the board is read-only). */
const AUCTION_CONTROLS = `<form id="ab-form" class="auction-form" hidden>
<div class="row">
<label class="field"><span>Candidate</span><select id="ab-candidate"></select></label>
<label class="field narrow"><span>Opening bid ($)</span><input id="ab-opening" inputmode="numeric" autocomplete="off"></label>
<label class="field"><span>Sold to</span><select id="ab-team"></select></label>
<label class="field narrow"><span>Price ($)</span><input id="ab-price" inputmode="numeric" autocomplete="off"></label>
</div>
<label class="check"><input type="checkbox" id="ab-auto"> Recorded for an absent manager (auto)</label>
<ul id="ab-check" class="hints" aria-live="polite"></ul>
<div class="row buttons">
<button type="submit" id="ab-sell" class="primary">Record the sale</button>
<button type="button" id="ab-pass">Record a pass</button>
<button type="button" id="ab-auto-fill">Fill in the absent-manager nomination</button>
<button type="button" id="ab-undo">Undo the last entry</button>
</div>
</form>`;

const AUCTION_EXPORT = `<section id="ab-export" class="auction-export" aria-labelledby="ax-h" hidden><h2 id="ax-h">Export league/draft.yml</h2>
<p class="note">Everything entered on this board stays in this browser (it survives a reload) until you export it. Save the file, check it with <code>npm run draft -- --import &lt;file&gt;</code> (which writes league/draft.yml), and commit it before lock 0, which freezes it.</p>
<div class="row">
<label class="field"><span>Held on (ET)</span><input id="ab-held" type="datetime-local"></label>
<a id="ab-download" class="button" href="#" download="draft.yml">Download draft.yml</a>
<button type="button" id="ab-copy">Copy the text</button>
<button type="button" id="ab-discard">Discard this browser's entries</button>
</div>
<p id="ab-storage" class="small muted" role="status"></p>
<pre id="ab-yaml" tabindex="0"></pre>
</section>`;

/** JSON for a <script type="application/json"> block: nothing in it can close the tag. */
const scriptJson = (v) => JSON.stringify(v).replace(/</g, "\\u003c");

function draftBoardBody(model) {
  const cfg = model.cfg;
  const d = model.draftWindow;
  const intro = auctionIntro(model);
  const b = model.board;
  if (!b) {
    const teams = model.teams;
    return `<section class="hero"><h2>The auction board</h2>${intro}</section>
<section aria-labelledby="db-h"><h2 id="db-h">Before the draft</h2>
<p class="empty">The draft pool is fixed by the sealed draft-pool lock${d ? `, ${esc(civilTime(d.pool_lock))} ET` : ""}, which sets every candidate's minimum bid. The board appears here once it has run.${d ? ` The draft must be recorded by ${esc(civilTime(d.held_by))} ET.` : ""}</p>
${teams.length ? `<p>${esc(plural(teams.length, "team"))} registered: ${teams.map((t) => teamCell(model, t.id)).join(", ")}.</p>` : `<p class="empty">No teams registered yet.</p>`}
</section>`;
  }
  const full = auctionData(model);
  const data = full ?? boardOnlyData(model);
  const live = Boolean(full && model.auctionScript && !full.frozen);
  const state = full?.frozen
    ? "Lock 0 has frozen the draft: this is the record."
    : live
      ? "The Chair records each nomination here as it happens; the board checks every entry with the league's own rules and exports league/draft.yml."
      : "Read-only: the Chair records the auction on the live board and commits league/draft.yml.";
  return `<section class="hero"><h2>The auction board</h2>${intro}
<p class="muted small">${orderNote(model)}${model.draft?.held_on ? ` Held ${esc(civilTime(model.draft.held_on))}.` : ""} ${esc(state)}</p></section>
<div id="ab-problems">${problemsHtml(b)}</div>
<section class="auction-block" aria-labelledby="ab-h"><h2 id="ab-h">On the block</h2>
<div id="ab-status">${statusHtml(b, data)}</div>
${live ? AUCTION_CONTROLS : ""}
</section>
<section aria-labelledby="ao-h"><h2 id="ao-h">Nomination order</h2>
<div id="ab-order">${orderHtml(b)}</div>
<p class="note">Turns snake: first seat to last, then last to first, and so on; a skipped team's turn passes to the next seat.</p></section>
<section aria-labelledby="at-h"><h2 id="at-h">Teams</h2>
<div id="ab-teams">${teamsHtml(b, data)}</div>
<p class="note">Cash is what a team has left; after the draft it is the team's FAAB. A maximum bid with a reason in brackets means the rules stop that team buying, whatever its cash.</p></section>
<section aria-labelledby="as-h"><h2 id="as-h">Sales</h2>
<div id="ab-sales">${salesHtml(b, data)}</div></section>
<section aria-labelledby="aa-h"><h2 id="aa-h">Available</h2>
<div id="ab-available">${availableHtml(b, data)}</div></section>
${live ? AUCTION_EXPORT : ""}`;
}

/** The auction board's data block and script, when the board is live. */
function draftScripts(model) {
  const data = auctionData(model);
  if (!model.board || !data || data.frozen || !model.auctionScript) return "";
  return `<script type="application/json" id="auction-data">${scriptJson(data)}</script>
<script type="module">
${model.auctionScript}
</script>`;
}

export function draftPage(model) {
  const gaps = [];
  const body = `${draftBoardBody(model)}
${gapPanel(gaps)}`;
  return layout({ title: "Auction board", active: "draft.html", body, model, scripts: draftScripts(model) });
}

/**
 * The auction board page on its own (scripts/06_draft.mjs --board): read-only,
 * no script.
 * @param {object} args { board: lib/auction_draft.js draftBoard(), league, scoring, now?, builtAt?, teams?, draft?, draftLockSha? }
 */
export function renderDraftBoard({ board, league, scoring, now = null, builtAt = null, teams = null, draft = null, draftLockSha = null }) {
  const model = siteModel({
    cfg: { league, scoring },
    now,
    builtAt,
    teams: teams ?? (board?.teams ?? []).map((t) => ({ id: t.team, name: t.name ?? t.team })),
    draft,
    draftBoard: board,
    draftLockSha,
  });
  return draftPage(model);
}

/* --------------------------------------------------------------------------
   The Wire
   -------------------------------------------------------------------------- */

const SPARK = Object.freeze({ w: 120, h: 28, pad: 2 }); // literal-ok: sparkline box in CSS pixels

/** An inline SVG sparkline; NA days break the line instead of dropping to 0. */
export function sparkline(series) {
  const pts = (series ?? []).map((p) => ({ date: p.date, v: num(p.views) }));
  const vals = pts.map((p) => p.v).filter((v) => v !== null);
  if (vals.length === 0) return `<span class="na" title="no attention data">${NA_TEXT}</span>`;
  const max = Math.max(...vals);
  const min = Math.min(...vals);
  const span = max - min || 1;
  const step = pts.length > 1 ? (SPARK.w - SPARK.pad * 2) / (pts.length - 1) : 0; // literal-ok: two paddings
  const segs = [];
  let cur = [];
  pts.forEach((p, i) => {
    if (p.v === null) { if (cur.length) segs.push(cur); cur = []; return; }
    const x = SPARK.pad + i * step;
    const y = SPARK.h - SPARK.pad - ((p.v - min) / span) * (SPARK.h - SPARK.pad * 2); // literal-ok: two paddings
    cur.push(`${x.toFixed(1)},${y.toFixed(1)}`);
  });
  if (cur.length) segs.push(cur);
  const missingDays = pts.length - vals.length;
  return `<svg class="spark" viewBox="0 0 ${SPARK.w} ${SPARK.h}" width="${SPARK.w}" height="${SPARK.h}" role="img" aria-label="${esc(`Daily page views, ${pts[0].date} to ${pts[pts.length - 1].date}${missingDays ? `; ${missingDays} day(s) missing` : ""}`)}">${segs.map((s) => (s.length === 1 ? `<circle cx="${s[0].split(",")[0]}" cy="${s[0].split(",")[1]}" r="1.5"/>` : `<polyline points="${s.join(" ")}"/>`)).join("")}</svg>`;
}

function clusterItem(c) {
  const when = civilDay(c.first_seen);
  return `<li class="cluster">
<a href="${esc(c.url ?? "#")}" rel="noopener noreferrer">${esc(c.title)}</a>
<span class="meta">${c.tag ? `<span class="tag placard">${esc(String(c.tag).replace(/_/g, " "))}</span>` : `<span class="tag placard untagged">untagged</span>`} ${esc(when)} · ${c.outlet_count} outlet${c.outlet_count === 1 ? "" : "s"}${c.domain ? ` · ${esc(c.domain)}` : ""}</span>
</li>`;
}

function whyMovedPanel(w, model) {
  if (!w) return "";
  if (w.status === "na") return `<p class="why na-note">Why did it move? ${NA_TEXT} ${esc(w.reason ?? "no display mark at one end of the week")}.</p>`;
  if (w.status !== "moved") return "";
  const P = model.precision;
  return `<aside class="why" aria-label="Why did it move?"><h4>Why did it move? ${cents(w.change, { precision: P, signed: true })} in a week <span class="muted">(${cents(w.from?.value, { precision: P })} → ${cents(w.to?.value, { precision: P })})</span></h4>
<p class="muted">${esc(w.label)}</p>
${w.clusters?.length ? `<ul>${w.clusters.map(clusterItem).join("")}</ul>` : `<p class="empty">No stories that week.</p>`}</aside>`;
}

function attribution(wire) {
  const a = wire?.meta?.attribution ?? { text: "News via the GDELT Project", url: "https://www.gdeltproject.org/" };
  return `<p class="gdelt">${esc(a.text)} — <a href="${esc(a.url)}">${esc(a.url)}</a></p>`;
}

/** Wire order: rostered candidates by team, then free agents by price. */
function wireOrder(model) {
  const out = [];
  for (const c of rosterCards(model)) for (const x of c.candidates) out.push(x.candidate);
  for (const r of freeAgentRows(model)) out.push(r.id);
  return [...new Set(out)];
}

export function wirePage(model) {
  const wire = model.wire;
  let body;
  if (!wire || Object.keys(wire.candidates ?? {}).length === 0) {
    body = `<section class="hero"><h2>The Wire</h2><p class="lede">Clustered news for every rostered candidate and free agent. Context only: news never scores.</p></section>
<p class="empty">No news yet. The Wire fills in once the draft pool is locked and the daily job has run.</p>
${attribution(wire)}`;
  } else {
    const order = wireOrder(model);
    const ids = [...order.filter((id) => wire.candidates[id]), ...Object.keys(wire.candidates).filter((id) => !order.includes(id)).sort()];
    const owner = new Map((model.rosterDoc?.teams ?? []).flatMap((t) => (t.candidates ?? []).map((c) => [c.candidate, t.team])));
    const sections = ids.map((id) => {
      const c = wire.candidates[id];
      const name = c.name ?? candName(model, id);
      const b = c.badges ?? {};
      const badges = [
        b.declared ? `<span class="badge placard declared" title="FEC Form 2, ${esc(b.declared.date)}">Declared</span>` : "",
        b.out ? `<span class="badge placard out" title="FEC termination, ${esc(b.out.date)}">Out</span>` : "",
        owner.has(id) ? `<span class="badge placard owner" title="On this team's roster">${esc(teamName(model, owner.get(id)))}</span>` : "",
      ].join(" ");
      const feed = c.feed?.length ? `<ol class="feed">${c.feed.map(clusterItem).join("")}</ol>` : `<p class="empty">No clustered stories in the last ${esc(wire.meta?.window_days ?? "")} days.</p>`;
      const hidden = c.off_topic_hidden ? `<p class="muted small">${c.off_topic_hidden} stor${c.off_topic_hidden === 1 ? "y" : "ies"} about something other than the race hidden.</p>` : "";
      return `<section class="wire-cand" id="${esc(id)}" aria-labelledby="${esc(id)}-h">
<header><h3 id="${esc(id)}-h">${esc(name)} <span class="muted id">${esc(id)}</span></h3><div class="badges">${badges}</div>
<div class="attention" title="Wikipedia page views (flavour only)">${c.attention ? sparkline(c.attention) : `<span class="na" title="no attention data">${NA_TEXT}</span>`}</div></header>
${whyMovedPanel(c.why_moved, model)}
${feed}
${hidden}
</section>`;
    }).join("\n");
    body = `<section class="hero"><h2>The Wire</h2>
<p class="lede">Clustered news for every rostered candidate and free agent, ranked by how many outlets carried it. Context only: news never scores.</p>
${attribution(wire)}
<p class="muted small">As of ${esc(wire.meta?.as_of ?? "")}. Tags are a classifier's reading of each story, not a judgement of anyone.</p></section>
<nav class="jump" aria-label="Candidates">${ids.map((id) => `<a href="#${esc(id)}">${esc(wire.candidates[id].name ?? candName(model, id))}</a>`).join("")}</nav>
${sections}
${attribution(wire)}`;
  }
  return layout({ title: "The Wire", active: "the-wire.html", body, model });
}

/* --------------------------------------------------------------------------
   The Floor Report
   -------------------------------------------------------------------------- */

/**
 * Markdown -> HTML for a Floor Report: headings dropped (the page supplies
 * one), HTML comments (the citation list) dropped, paragraphs kept.
 */
export function briefingHtml(markdown) {
  return String(markdown ?? "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/^#.*$/gm, "")
    .trim()
    .split(/\n\s*\n/)
    .filter((p) => p.trim())
    .map((para) => `<p>${inline(esc(para.trim().replace(/\n/g, " ")))}</p>`)
    .join("\n");
}

const reportTitle = (md, fallback) => /^#\s+(.+)$/m.exec(md ?? "")?.[1]?.trim() ?? fallback;

export function reportPage(model) {
  const list = model.briefings;
  const lede = "Weekly gossip about the managers' decisions: waiver overbids, drops that then surged, lopsided trades, matchup blowouts. Every figure cites a ledger or transaction row on The Record.";
  const body = list.length === 0
    ? `<section class="hero"><h2>The Floor Report</h2><p class="lede">${esc(lede)}</p></section>
<p class="empty">No Floor Report yet. The first one follows week 1.</p>`
    : `<section class="hero"><h2>The Floor Report</h2><p class="lede">${esc(lede)}</p></section>
<nav class="jump" aria-label="Reports">${list.map((b) => `<a href="#${esc(b.name)}">${esc(reportTitle(b.markdown, b.name).replace(/^The Floor Report:\s*/, ""))}</a>`).join("")}</nav>
${list.map((b) => `<article class="report" id="${esc(b.name)}"><h3>${esc(reportTitle(b.markdown, b.name))}</h3>
${briefingHtml(b.markdown)}</article>`).join("\n")}`;
  return layout({ title: "The Floor Report", active: "floor-report.html", body, model });
}

/* --------------------------------------------------------------------------
   The Record
   -------------------------------------------------------------------------- */

function transactionRecordSection(k, rec, model, gaps) {
  const meta = rec.meta ?? {};
  const trades = (rec.trades ?? []).map((t) => `<tr id="${esc(tradeRowAnchor(k, t))}"><th scope="row"><code>${esc(t.id)}</code></th>
<td>${termsText(model, { ...t.terms, from: t.from, to: t.to })}</td>
<td>${esc(civilTime(t.accepted_at))}</td>
<td>${t.status === "done" ? "done" : t.status === "vetoed" ? `<span class="badge placard vetoed">vetoed</span>` : `<span class="status failed">failed</span> <span class="muted small">${esc(TRADE_REASON[t.reason] ?? t.reason ?? "")}</span>`}</td></tr>`).join("\n");
  const waivers = (rec.waivers ?? []).map((w) => `<tr id="${esc(waiverRowId(k, w))}"><td class="num">${esc(w.rank ?? "")}</td><th scope="row">${teamCell(model, w.team)}</th>
<td>${candCell(model, w.add)}</td><td>${w.drop ? candCell(model, w.drop) : blank("no drop: the roster had room")}</td>
<td class="num">${esc(formatFaab(w.bid))}</td><td class="num">${Number.isInteger(w.min_bid) ? esc(formatFaab(w.min_bid)) : blank("no minimum bid: not priced at the lock")}</td><td class="num">${esc(w.priority)}</td>
<td>${w.status === "won" ? "<strong>won</strong>" : `<span class="status failed">failed</span> <span class="muted small">${esc(WAIVER_REASON[w.reason] ?? w.reason ?? "")}</span>`}</td></tr>`).join("\n");
  const faabAfter = Object.entries(rec.faab_after ?? {}).sort(([a], [b]) => byId(a, b))
    .map(([t, v]) => `<li>${teamCell(model, t)} ${faab(v, { note: `week ${k}: ${t}'s FAAB after the run is NA`, gaps })}</li>`).join("");
  const standings = (meta.standings ?? []).map((s) => (Array.isArray(s) ? `(${s.map(esc).join(" = ")})` : esc(s))).join(" → ");
  return `<section class="record" id="transactions-${esc(weekTag(k))}" aria-labelledby="tx-${k}-h">
<h3 id="tx-${k}-h">Week ${k} lock</h3>
<p class="muted small">Claims closed ${esc(civilTime(meta.claim_deadline))} ET · price lock <code>${shortHash(meta.prices_sha256)}</code> · inputs <code>${shortHash(meta.inputs_sha256)}</code>${standings ? ` · standings for tied bids, first to last (the lower team wins the tie): ${standings}` : ""}</p>
<div class="table-wrap"><table><caption>Trades</caption>
<thead><tr><th scope="col">Trade</th><th scope="col">Terms</th><th scope="col">Accepted (ET)</th><th scope="col">Result</th></tr></thead>
<tbody>${trades || `<tr><td colspan="4" class="empty">No accepted trades.</td></tr>`}</tbody></table></div>
<div class="table-wrap"><table><caption>Waiver claims, in processing order</caption>
<thead><tr><th scope="col" class="num">#</th><th scope="col">Team</th><th scope="col">Add</th><th scope="col">Drop</th><th scope="col" class="num">Bid</th><th scope="col" class="num" title="The add's minimum bid at this lock: a lower bid fails">Min bid</th><th scope="col" class="num">Priority</th><th scope="col">Result</th></tr></thead>
<tbody>${waivers || `<tr><td colspan="8" class="empty">No claims.</td></tr>`}</tbody></table></div>
${faabAfter ? `<p class="small">FAAB after the run:</p><ul class="faab-after">${faabAfter}</ul>` : ""}
<details><summary>Audit (${(rec.audit ?? []).length} lines)</summary><ol class="audit">${(rec.audit ?? []).map((a) => `<li>${esc(a)}</li>`).join("")}</ol></details>
</section>`;
}

/** What a row was computed from, in words. */
function rowNote(model, r) {
  const i = r.inputs ?? {};
  if (r.kind === "move") {
    const P = model.precision;
    const parts = [`${cents(i.p_open, { precision: P, note: null })} → ${cents(i.p_close, { precision: P, note: null })}`];
    if (i.settled) parts.push("settlement price");
    if (i.via && i.via !== "draft") parts.push(viaText(i.via, i.since_week));
    return `<span class="small muted">${parts.join(" · ")}</span>`;
  }
  if (r.kind === "h2h") {
    const P = model.pointsPrecision;
    const opp = i.opponent === MEDIAN ? "the league median" : teamName(model, i.opponent);
    return `<span class="small muted">${esc(i.result ?? "awaiting a ruling")} against ${esc(opp)}: ${points(i.score, { precision: P, note: null })} v ${points(i.opponent_score, { precision: opponentPrecision(num(i.opponent_score), P), note: null })}</span>`;
  }
  if (isDividendRow(r)) return dividendNote(model, r);
  return "";
}

/** What a dividend row paid for: the contest, the revision, delegates won of pledged, the early-state bonus on an early contest. */
function dividendNote(model, r) {
  const i = r.inputs ?? {};
  const P = model.pointsPrecision;
  const parts = [
    `${esc(i.contest ?? "")} revision ${Number.isInteger(i.revision) ? i.revision + 1 : NA_TEXT}: ${esc(groupThousands(i.scale ?? ""))} × ${esc(i.delegate_payout ?? "")} × ${esc(i.delegates_won ?? "")} of ${esc(groupThousands(i.pledged ?? ""))} pledged`,
  ];
  if (i.early === true) {
    parts.push(`${esc(EARLY_BONUS_NAME.toLowerCase())}: ${esc(groupThousands(i.scale ?? ""))} × ${esc(i.early_state_bonus ?? "")} × ${esc(i.delegates_won ?? "")} of ${esc(groupThousands(i.contest_delegates ?? ""))} contest delegates`);
    parts.push(`delegate dividend ${points(i.delegate_component, { precision: P, signed: false, note: null })} + ${esc(EARLY_BONUS_NAME.toLowerCase())} ${points(i.early_component, { precision: P, signed: false, note: null })}`);
  }
  if (r.kind === "dividend_adjustment") parts.push(`was ${points(i.credited_before, { precision: P, signed: false, note: null })}, now ${points(i.value, { precision: P, signed: false, note: null })}`);
  if (i.roster_week) parts.push(`rostered in week ${esc(i.roster_week)}`);
  return `<span class="small muted">${DIVIDEND_LABEL[r.kind]} · ${parts.join(" · ")}</span>`;
}

const KIND_LABEL = Object.freeze({ move: "move", dividend: "dividend", dividend_adjustment: "dividend adjustment", h2h: "head-to-head", manual_award: "manual award" });

function ledgerSection(k, doc, model, gaps) {
  const P = model.pointsPrecision;
  const rows = (doc.rows ?? []).map((r) => {
    const flags = [
      r.needs_adjudication ? `<span class="badge placard review">needs a ruling</span>` : "",
      r.overridden_by?.length ? `<span class="badge placard ruled" title="${esc(r.override_reason ?? "")}">ruled: ${esc(r.overridden_by.join(", "))}</span>` : "",
      r.voided ? `<span class="badge placard">void</span>` : "",
    ].join(" ").trim();
    const gapNote = `${r.id} is NA${r.inputs?.gap ? `: ${typeof r.inputs.gap === "string" ? r.inputs.gap : r.inputs.gap.reason ?? ""}` : ""}`;
    return `<tr id="${esc(r.id)}"><th scope="row"><code>${esc(r.id)}</code></th><td>${esc(KIND_LABEL[r.kind] ?? r.kind)}</td><td class="num">${points(r.value, { precision: P, gaps, note: gapNote })}</td><td>${rowNote(model, r)}${flags ? ` ${flags}` : ""}</td></tr>`;
  }).join("\n");
  const counts = ["move", "dividend", "h2h"].map((kind) => [kind, (doc.rows ?? []).filter((r) => (kind === "dividend" ? isDividendRow(r) : r.kind === kind)).length]);
  const summary = counts.filter(([, n]) => n).map(([kind, n]) => plural(n, kind === "h2h" ? "head-to-head row" : `${kind} row`)).join(", ");
  return `<details class="ledger" id="ledger-${esc(weekTag(k))}"><summary>Week ${k}${doc.meta?.final_week ? " (final)" : ""} — ${esc(summary || "no rows")}</summary>
<div class="table-wrap"><table class="ledger-rows"><thead><tr><th scope="col">Row</th><th scope="col">Kind</th><th scope="col" class="num">Points</th><th scope="col">From</th></tr></thead>
<tbody>${rows}</tbody></table></div></details>`;
}

/** Every recorded contest with its full revision history (league/results.yml). */
function contestRecordSection(model) {
  const contests = contestRows(model).filter((c) => c.revisions.length);
  if (!contests.length) return "";
  const t = (c) => c.revisions.map((r) => `<tr><th scope="row">${r.index + 1}</th>
<td>${esc(civilTime(r.recorded_at))}</td><td>${esc(r.recorded_by ?? "")}</td>
<td>${allocation(r.delegates).map(([id, n]) => `<span class="id">${esc(id)}</span> ${esc(groupThousands(n))}`).join(", ") || `<span class="muted">none</span>`}${r.contest_delegates === null ? "" : ` <span class="muted">of ${esc(groupThousands(r.contest_delegates))}</span>`}</td>
<td>${r.credited_at === null ? `<span class="muted">not yet</span>` : `at the week ${esc(r.credited_at)} lock`}</td>
<td>${esc(r.source ?? c.source ?? "")}${r.note ? ` <span class="muted">— ${esc(r.note)}</span>` : ""}</td></tr>`).join("");
  return `<section aria-labelledby="cr-h"><h2 id="cr-h">Contest results</h2>
<p class="note">Pledged delegates won, as the Chair recorded them. A correction is a new revision: it is credited as an adjustment at the first lock after it was recorded, to the same team, and an earlier week is never rewritten.</p>
${contests.map((c) => `<details class="contest-record" id="record-${esc(c.id)}"><summary>${partyPlacard(c.party)}${c.early ? ` ${earlyPlacard(true)}` : ""} ${esc(c.date ?? "")} ${esc(c.label)} (${plural(c.revisions.length, "revision")})</summary>
<div class="table-wrap"><table><thead><tr><th scope="col">Rev</th><th scope="col">Recorded (ET)</th><th scope="col">By</th><th scope="col">Delegates</th><th scope="col">Credited</th><th scope="col">Source</th></tr></thead>
<tbody>${t(c)}</tbody></table></div></details>`).join("\n")}
</section>`;
}

function overridesSection(overrides) {
  if (!overrides.length) return `<p class="empty">No rulings recorded.</p>`;
  return `<div class="table-wrap"><table><thead><tr><th scope="col">Ruling</th><th scope="col">Target</th><th scope="col">Kind</th><th scope="col" class="num">Value</th><th scope="col">Reason</th><th scope="col">By</th></tr></thead>
<tbody>${overrides.map((o) => `<tr><th scope="row"><code>${esc(o.id)}</code></th><td><code>${esc(o.target?.ledger_row ?? `w${Number.isInteger(o.target?.week) ? weekTag(o.target.week).slice("week-".length) : "??"}:${o.target?.team ?? "_"}:${o.target?.candidate ?? "_"}:${o.target?.kind ?? ""}`)}</code></td><td>${esc(o.kind)}</td><td class="num">${o.value === null || o.value === undefined ? NA_TEXT : esc(o.value)}</td><td>${esc(o.reason)}${o.source ? ` <span class="muted">(${esc(o.source)})</span>` : ""}</td><td>${esc(o.ruled_by)} ${esc(civilDay(o.ruled_at))}</td></tr>`).join("")}</tbody></table></div>`;
}

function settlementSection(model) {
  const nominees = model.results?.nominees ?? [];
  const settledAt = new Map();
  for (const k of model.lockKs) {
    for (const [p, s] of Object.entries(model.locks[k]?.meta?.parties ?? {})) {
      if (s?.status === "settled" && !settledAt.has(p)) settledAt.set(p, s.settled_at ?? k);
    }
  }
  if (!nominees.length && !settledAt.size) return "";
  const { nominee, others } = model.cfg.scoring.endgame.settlement_prices;
  return `<section aria-labelledby="se-h"><h2 id="se-h">Settlement</h2>
<p class="note">When the Chair records a party's nominee, the next weekly lock prices the nominee at ${cents(nominee, { precision: model.precision })} and every other candidate in that party at ${cents(others, { precision: model.precision })}. That last move scores like any other week; the party's candidates score nothing after it.</p>
<ul>${nominees.map((n) => `<li>${partyPlacard(n.party)} <strong>${esc(partyName(n.party))}</strong>: ${candCell(model, n.winner)} <span class="muted">— ${esc(n.source ?? "")}${settledAt.has(n.party) ? `; settled at the week ${esc(settledAt.get(n.party))} lock` : "; settles at the next lock"}</span></li>`).join("")}</ul>
</section>`;
}

function draftRecordSection(model) {
  const b = model.board;
  const sales = b?.sales ?? [];
  if (!sales.length) return "";
  const P = model.precision;
  const spent = (b.teams ?? []).map((t) => `<li>${teamCell(model, t.team)} spent ${esc(formatFaab(t.spent))}, kept ${esc(formatFaab(t.cash))} as FAAB</li>`).join("");
  return `<section aria-labelledby="dr-h"><h2 id="dr-h">The draft</h2>
<details><summary>${esc(plural(sales.length, "sale"))} at the auction (see the <a href="draft.html">auction board</a>)</summary>
<div class="table-wrap"><table class="draft-sales"><thead><tr><th scope="col" class="num">#</th><th scope="col">Candidate</th><th scope="col">Sold to</th><th scope="col" class="num">Price</th><th scope="col" class="num">Min bid</th><th scope="col" class="num">Draft-pool price</th></tr></thead>
<tbody>${sales.map((x) => {
    const c = (model.draftLock?.candidates ?? {})[x.candidate];
    return `<tr><td class="num">${esc(x.n)}</td><th scope="row">${candCell(model, x.candidate, x.party)}</th><td>${teamCell(model, x.team)}</td><td class="num strong">${esc(formatFaab(x.price))}</td><td class="num">${esc(formatFaab(x.min_bid))}</td><td class="num">${c ? cents(c.p, { precision: P, note: null }) : blank("not in the draft-pool lock")}</td></tr>`;
  }).join("\n")}</tbody></table></div>
<ul class="faab-after">${spent}</ul></details></section>`;
}

export function recordPage(model) {
  const gaps = [];
  const tx = [...model.transactionKs].reverse().map((k) => transactionRecordSection(k, model.transactions[k], model, gaps)).join("\n");
  const ledgers = [...model.ledgerKs].reverse().map((k) => ledgerSection(k, model.ledgers[k], model, gaps)).join("\n");
  const adj = model.lastLedger?.adjudication ?? [];
  const body = `<section class="hero"><h2>The Record</h2>
<p class="lede">Every sealed waiver and trade run with its audit trail, every ledger row, every contest result, and every ruling by the Chair. Sealed files carry a SHA-256 sidecar and cannot be edited.</p></section>
${settlementSection(model)}
<section aria-labelledby="txr-h"><h2 id="txr-h">Transactions</h2>
${tx || `<p class="empty">No waiver run yet. The first is at the week 1 lock.</p>`}</section>
${contestRecordSection(model)}
<section aria-labelledby="led-h"><h2 id="led-h">The ledger</h2>
${adj.length ? `<p class="warn">${esc(plural(adj.length, "row"))} await a ruling by the Chair.</p>` : ""}
${ledgers || `<p class="empty">No ledger yet. The first is written when week 1 is scored.</p>`}</section>
${draftRecordSection(model)}
<section aria-labelledby="ov-h"><h2 id="ov-h">Rulings</h2>
${overridesSection(model.overrides)}
<p class="note">Appeal a row with the Appeal form, citing its id (<code>wNN:team:candidate:kind</code>, plus <code>:contest</code> on a delegate dividend row). A wrong delegate count is not a ruling: the Chair records a new revision of the contest, and the next lock pays the difference.</p></section>
${gapPanel(gaps)}`;
  return layout({ title: "The Record", active: "the-record.html", body, model });
}

/* --------------------------------------------------------------------------
   Rules — docs/rulebook.md rendered (a tiny Markdown subset)
   -------------------------------------------------------------------------- */

function inline(escaped) {
  return escaped
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[^*\w])\*([^*\s][^*]*)\*/g, "$1<em>$2</em>")
    .replace(/\[([^\]]+)\]\((https?:[^)\s]+|[\w./#-]+)\)/g, '<a href="$2">$1</a>');
}

const isRow = (l) => /^\s*\|.*\|\s*$/.test(l);
const cells = (l) => l.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());

/** Markdown -> HTML for the subset the generated rulebook uses. */
export function markdownHtml(md) {
  const lines = String(md ?? "").replace(/<!--[\s\S]*?-->/g, "").split("\n");
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const l = lines[i];
    if (/^```/.test(l)) {
      const buf = [];
      i++;
      while (i < lines.length && !/^```/.test(lines[i])) buf.push(lines[i++]);
      i++;
      out.push(`<pre><code>${esc(buf.join("\n"))}</code></pre>`);
      continue;
    }
    const h = /^(#{1,4})\s+(.*)$/.exec(l);
    if (h) {
      const [, hashes, text] = h;
      const level = Math.min(hashes.length + 1, 4); // literal-ok: page h1 is the site; rulebook h1 becomes h2, capped at h4
      const id = text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
      out.push(`<h${level} id="${esc(id)}">${inline(esc(text))}</h${level}>`);
      i++;
      continue;
    }
    if (isRow(l)) {
      const rows = [];
      while (i < lines.length && isRow(lines[i])) rows.push(lines[i++]);
      const [head, sep, ...rest] = rows;
      const body = sep && /^[\s|:-]+$/.test(sep) ? rest : [sep, ...rest].filter(Boolean);
      out.push(`<div class="table-wrap"><table><thead><tr>${cells(head).map((c) => `<th scope="col">${inline(esc(c))}</th>`).join("")}</tr></thead><tbody>${body.map((r) => `<tr>${cells(r).map((c) => `<td>${inline(esc(c))}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`);
      continue;
    }
    if (/^\s*[-*]\s+/.test(l) || /^\s*\d+\.\s+/.test(l)) {
      const ordered = /^\s*\d+\.\s+/.test(l);
      const items = [];
      while (i < lines.length && (/^\s*[-*]\s+/.test(lines[i]) || /^\s*\d+\.\s+/.test(lines[i]) || (/^\s{2,}\S/.test(lines[i]) && items.length))) {
        const m = /^\s*(?:[-*]|\d+\.)\s+(.*)$/.exec(lines[i]);
        if (m && !/^\s{2,}/.test(lines[i])) items.push(m[1]);
        else items[items.length - 1] += ` ${lines[i].trim()}`;
        i++;
      }
      const tag = ordered ? "ol" : "ul";
      out.push(`<${tag}>${items.map((it) => `<li>${inline(esc(it))}</li>`).join("")}</${tag}>`);
      continue;
    }
    if (!l.trim()) { i++; continue; }
    const para = [];
    while (i < lines.length && lines[i].trim() && !/^(#{1,4}\s|```|\s*[-*]\s|\s*\d+\.\s)/.test(lines[i]) && !isRow(lines[i])) para.push(lines[i++].trim());
    out.push(`<p>${inline(esc(para.join(" ")))}</p>`);
  }
  return out.join("\n");
}

export function rulesPage(model) {
  const body = `<article class="rulebook">
${model.rulebook ? markdownHtml(model.rulebook) : `<p class="empty">The rulebook has not been generated. Run <code>npm run rulebook</code>.</p>`}
</article>`;
  return layout({ title: "Rules", active: "rules.html", body, model });
}

/* --------------------------------------------------------------------------
   Everything
   -------------------------------------------------------------------------- */

/** {filename: html} for every page. */
export function buildPages(input) {
  const model = siteModel(input);
  return {
    "index.html": floorPage(model),
    "draft.html": draftPage(model),
    "the-wire.html": wirePage(model),
    "floor-report.html": reportPage(model),
    "the-record.html": recordPage(model),
    "rules.html": rulesPage(model),
  };
}
