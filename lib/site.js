/* ============================================================================
   SITE — pure page rendering for Superdelegates.
   ----------------------------------------------------------------------------
   Takes league data, returns HTML strings. No IO, no clock, no framework.
   scripts/21_build_site.mjs reads league/ and generated/, calls buildPages(),
   and writes site/*.html. Pure so the pages can be tested against fixtures: a
   gap rendered as a zero, or a leaderboard that disagrees with the ledger, is a
   lie told in HTML.

   Pages (docs/design.md section 1):
     index.html          The Floor — leaderboard + delegate count + price board + calendar strip
     the-wire.html       The Wire — per-candidate news clusters (never scored)
     floor-report.html   The Floor Report archive
     the-record.html     The Record — ballot results, audit lines, ledger, rulings
     rules.html          The rulebook (docs/rulebook.md, generated from config)
   plus a link to the Pledge Card (pledge/index.html).

   NA renders as an em dash with a gap note, never as 0 (GUARDRAIL 2).
   Candidate names and ids arrive only as data (GUARDRAIL 1).
   ============================================================================ */
import { decode, isMissing } from "./na.js";
import { decimalsOf } from "./pledge.js";
import { currentBallot, ballotTag, buildEvents } from "./calendar.js";
import { DIVIDEND_KINDS, contestLink, civilDay as contestDay, civilMoment as contestMoment } from "./dividends.js";
import { sweepLine, groupThousands } from "./hold_window.js";
import { EARLY_STATE_LABEL, EARLY_BONUS_NAME, earlyBonusLine, dividendCapLine } from "./early_state.js";

export const NA_TEXT = "—";
const CENTS = 100; // literal-ok: a probability shown in cents (0.224 -> 22.4¢)
// Ledger rows keep Favors to the cent (lib/economy.js roundFavors). A delegate
// dividend is often well under the bid tick, so dividends are shown to the cent.
const LEDGER_TICK = 0.01; // literal-ok: roundFavors keeps 2 decimal places
const PARTY_NAMES = Object.freeze({ D: "Democratic", R: "Republican" });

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

/** An em dash with a hover note, recording the gap for the page footer. */
export function naCell(note, gaps) {
  if (gaps && note) gaps.push(note);
  return `<span class="na" title="${esc(note ?? "missing data")}">${NA_TEXT}</span>`;
}

const MINUS = "−";

/** ƒ22.0, −ƒ3.4. Places follow the bid tick. */
export function favors(v, { tick, signed = false, note, gaps } = {}) {
  const n = num(v);
  if (n === null) return naCell(note ?? "a Favors amount is NA", gaps);
  const places = decimalsOf(tick ?? 1);
  const abs = Math.abs(n).toFixed(places);
  const zero = Number(abs) === 0;
  const sign = n < 0 && !zero ? MINUS : signed && !zero ? "+" : "";
  return `${sign}ƒ${abs}`;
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

const shortHash = (h, n = 12) => (h ? `${esc(String(h).slice(0, n))}…` : NA_TEXT); // literal-ok: hash prefix length
const partyName = (p) => PARTY_NAMES[p] ?? p;
const civilDay = (s) => (s ? String(s).slice(0, 10) : ""); // literal-ok: "YYYY-MM-DD"
const civilTime = (s) => (s ? String(s).replace("T", " ") : "");

/* --------------------------------------------------------------------------
   Chrome
   -------------------------------------------------------------------------- */

export const PLEDGE_HREF = "../pledge/index.html";

/** The stylesheets every page loads, in order: the shared CONVENTION theme
    (also inlined by the Pledge Card), then the site's own layout. */
export const STYLESHEETS = Object.freeze(["theme.css", "site.css"]);

export const NAV = Object.freeze([
  { href: "index.html", label: "The Floor" },
  { href: "the-wire.html", label: "The Wire" },
  { href: "floor-report.html", label: "The Floor Report" },
  { href: "the-record.html", label: "The Record" },
  { href: "rules.html", label: "Rules" },
]);

const GENERATED_MARK = "<!-- GENERATED FILE — written by scripts/21_build_site.mjs from league/ and generated/. Do not edit; re-run `npm run site`. -->";

export function layout({ title, active, body, model }) {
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
    `<a href="${n.href}"${n.href === active ? ' aria-current="page"' : ""}>${esc(n.label)}</a>`).join("")}<a class="pledge-link" href="${PLEDGE_HREF}">Pledge Card</a></nav>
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
  <p class="fineprint">A private league played in Favors (ƒ), a virtual currency. Nothing here is money,
  a forecast, or a statement about any real person beyond what the cited sources report.
  Every figure traces to a sealed record or a ledger row on The Record.</p>
</footer>
</body>
</html>
`;
}

export const REHEARSAL_TEXT = "REHEARSAL — fictional delegates, candidates and prices. Nothing on this page is a league record.";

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
  pledging: "Pledge window open",
  revealing: "Reveal window open",
  holding: "Holding until the next lock",
});

/**
 * Next lock / commit / reveal deadlines from buildBallots() at civil time `now`.
 * @returns {{phase, label, current, next, deadlines: [{what, when, ballot}]}}
 */
export function calendarStatus(ballots, now) {
  const where = currentBallot(ballots, now);
  const deadlines = [];
  const cur = where.ballot;
  if (cur && where.phase === "pledging") {
    deadlines.push({ what: "Commit by", when: cur.commit_deadline, ballot: cur.label });
    deadlines.push({ what: "Reveal by", when: cur.reveal_deadline, ballot: cur.label });
  } else if (cur && where.phase === "revealing") {
    deadlines.push({ what: "Reveal by", when: cur.reveal_deadline, ballot: cur.label });
  }
  if (where.next) deadlines.push({ what: "Next price lock", when: where.next.price_lock, ballot: where.next.label });
  return { phase: where.phase, label: PHASE_LABEL[where.phase], current: cur, next: where.next, deadlines };
}

export function calendarStrip(ballots, now) {
  if (!ballots?.length || !now) return "";
  const s = calendarStatus(ballots, now);
  const curN = s.current?.ballot ?? 0;
  const dots = ballots.map((b) => {
    const state = b.ballot < curN ? "past" : b.ballot === curN ? "current" : "upcoming";
    const last = b.last_for?.length ? ` · last for ${b.last_for.join(", ")}` : "";
    return `<li class="${state}" title="${esc(`${b.label}: lock ${civilTime(b.price_lock)} ET${last}`)}"><span class="n">${b.ballot}</span><span class="d">${esc(civilDay(b.lock_date ?? b.price_lock))}</span></li>`;
  }).join("");
  const dl = s.deadlines.map((d) =>
    `<div class="deadline"><dt>${esc(d.what)}</dt><dd><time>${esc(civilTime(d.when))}</time> ET <span class="muted">${esc(d.ballot)}</span></dd></div>`).join("");
  return `<section class="strip" aria-label="Season calendar">
  <p class="phase"><span class="dot" aria-hidden="true"></span>${esc(s.label)}${s.current ? ` <span class="muted">· ${esc(s.current.label)}</span>` : ""}</p>
  <dl class="deadlines">${dl || `<div class="deadline"><dt>Season</dt><dd>Every ballot has run.</dd></div>`}</dl>
  <ol class="ballots">${dots}</ol>
</section>`;
}

/* --------------------------------------------------------------------------
   Model — everything the pages need, from the loaded records.
   -------------------------------------------------------------------------- */

const byNumberDesc = (a, b) => b - a;

/**
 * @param {object} input
 *   cfg         {league, scoring}
 *   ballots     lib/calendar.js buildBallots()
 *   now         civil "YYYY-MM-DDTHH:MM" (America/New_York), from the script
 *   ledgers     [{name, doc}] league/ledger/*.yml (ballot-NN and roll-call)
 *   records     {n: doc} league/ballots/ballot-NN.yml
 *   locks       {n: doc} league/prices/ballot-NN.yml
 *   snapshot    latest league/snapshots/daily/*.yml doc, or null
 *   state       generated/state.js STATE, or null
 *   wire        generated/wire.js WIRE, or null
 *   briefings   [{name, markdown}] league/briefings/*.md
 *   overrides   league/overrides.yml overrides[]
 *   results     league/results.yml doc, or null
 *   rulebook    docs/rulebook.md text
 *   builtAt     civil string for the footer
 *   rehearsal   true when built from a rehearsal league
 */
export function siteModel(input) {
  const { cfg } = input;
  const ledgers = [...(input.ledgers ?? [])].sort((a, b) => (a.doc?.meta?.ballot ?? 0) - (b.doc?.meta?.ballot ?? 0));
  const latestLedger = ledgers[ledgers.length - 1]?.doc ?? null;
  const lockNos = Object.keys(input.locks ?? {}).map(Number).sort(byNumberDesc);
  const lockNo = lockNos[0] ?? null;
  const recordNos = Object.keys(input.records ?? {}).map(Number).sort(byNumberDesc);
  // Candidate labels from every lock, the latest winning: a contest can name a
  // candidate who has since left the pool.
  const names = new Map();
  for (const n of [...lockNos].reverse()) {
    for (const [id, c] of Object.entries(input.locks[n]?.candidates ?? {})) if (c?.label) names.set(id, c.label);
  }
  return {
    cfg,
    tick: cfg.scoring.auction.bid_tick,
    precision: cfg.scoring.market.price_precision,
    lot: cfg.scoring.auction.lot_contracts,
    season: cfg.league.league.season,
    ballots: input.ballots ?? [],
    now: input.now ?? null,
    ledgers,
    latestLedger,
    lockNo,
    lock: lockNo === null ? null : input.locks[lockNo],
    records: input.records ?? {},
    recordNos,
    snapshot: input.snapshot ?? null,
    state: input.state ?? null,
    wire: input.wire ?? null,
    briefings: [...(input.briefings ?? [])].sort((a, b) => (a.name < b.name ? 1 : -1)),
    overrides: input.overrides ?? [],
    results: input.results ?? null,
    names,
    dividends: input.state?.dividends ?? null,
    events: buildEvents(cfg.league.calendar),
    rulebook: input.rulebook ?? "",
    rehearsal: Boolean(input.rehearsal),
    builtLine: `Built ${civilTime(input.builtAt)} ET from the committed league records. Scoring version ${cfg.scoring.meta.version}${cfg.scoring.meta.tuned ? "" : " (provisional)"}.`,
    strip: calendarStrip(input.ballots ?? [], input.now),
  };
}

/* --------------------------------------------------------------------------
   The Floor — leaderboard
   -------------------------------------------------------------------------- */

/** Holdings by delegate and owners by candidate, from generated/state.js. */
export function holdingsIndex(state) {
  const byManager = new Map();
  const owners = new Map();
  for (const m of state?.managers ?? []) {
    const list = (m.holdings ?? []).map((h) => ({ ...h, price_paid: decode(h.price_paid), p_lock: decode(h.p_lock) }));
    byManager.set(m.id, list);
    for (const h of list) {
      const o = owners.get(h.candidate) ?? [];
      o.push({ manager: m.id, status: h.status });
      owners.set(h.candidate, o);
    }
  }
  return { byManager, owners };
}

/**
 * Leaderboard rows: the latest ledger's ranked board when one exists, else the
 * delegates in generated/state.js at their opening wealth (unranked).
 */
export function leaderboardRows(model) {
  const led = model.latestLedger;
  const { byManager } = holdingsIndex(model.state);
  if (led?.leaderboard?.length) {
    const paid = dividendTotals(model);
    return led.leaderboard.map((e) => ({
      rank: e.rank ?? null,
      id: e.id,
      name: e.name ?? e.id,
      wealth: decode(e.wealth),
      escrow: decode(e.escrow),
      score: decode(e.score),
      premiums: decode(e.premiums_paid),
      decided_by: e.decided_by ?? null,
      dividends: paid.get(e.id) ?? 0,
      holdings: byManager.get(e.id) ?? [],
      final: led.meta?.kind === "roll_call",
    }));
  }
  return (model.state?.managers ?? []).map((m) => ({
    rank: null,
    id: m.id,
    name: m.name ?? m.id,
    wealth: decode(m.wealth),
    escrow: decode(m.escrow),
    score: missing(m.wealth) ? decode(m.wealth) : decode(m.wealth) + (num(m.escrow) ?? 0),
    premiums: null,
    decided_by: null,
    dividends: null,
    holdings: byManager.get(m.id) ?? [],
    final: false,
  }));
}

function leaderboardSection(model, gaps) {
  const rows = leaderboardRows(model);
  const led = model.latestLedger;
  const stage = led?.meta?.kind === "roll_call" ? "Final — The Roll Call" : led ? `After the ${esc(led.meta?.label ?? "latest lock")}` : model.state?.ballot ? "Opening wealth" : null;
  if (rows.length === 0) {
    const first = model.ballots[0];
    return `<section class="board" aria-labelledby="lb-h"><h2 id="lb-h">The delegates</h2>
<p class="empty">No delegates yet. The roll is taken from the First Ballot's Pledge Cards${first ? ` (lock ${esc(civilDay(first.lock_date))})` : ""}.</p></section>`;
  }
  const t = model.tick;
  const body = rows.map((r) => {
    const note = (what) => `${r.id}: ${what} is NA until the Chair rules (see The Record)`;
    const chips = r.holdings.map((h) =>
      `<span class="chip placard party-${esc(h.party)}${h.status === "held_to_settlement" ? " held" : ""}" title="${esc(`${h.candidate}${h.status === "held_to_settlement" ? " · held to settlement" : ""}`)}">${esc(h.candidate)}</span>`).join(" ");
    return `<tr>
<td class="rank">${r.rank ?? NA_TEXT}</td>
<th scope="row">${esc(r.name)}${r.name !== r.id ? ` <span class="muted">${esc(r.id)}</span>` : ""}${r.rank === 1 && r.final ? ` <span class="badge placard gavel" title="The Gavel">The Gavel</span>` : ""}</th>
<td class="num">${favors(r.wealth, { tick: t, note: note("wealth"), gaps })}</td>
<td class="num">${favors(r.escrow ?? 0, { tick: t, note: note("held stakes"), gaps })}</td>
<td class="num strong">${favors(r.score, { tick: t, note: note("score"), gaps })}</td>
<td class="num">${r.premiums === null ? `<span class="muted">${NA_TEXT}</span>` : favors(r.premiums, { tick: t, note: note("premiums"), gaps })}</td>
<td class="num">${r.dividends === null ? `<span class="muted">${NA_TEXT}</span>` : favors(r.dividends, { tick: LEDGER_TICK, note: note("dividends"), gaps })}</td>
<td class="stakes">${chips || `<span class="muted">none</span>`}</td>
</tr>`;
  }).join("\n");
  return `<section class="board" aria-labelledby="lb-h">
<h2 id="lb-h">The delegates</h2>
${stage ? `<p class="kicker">${stage}</p>` : ""}
<div class="table-wrap"><table class="leaderboard">
<thead><tr><th scope="col">#</th><th scope="col">Delegate</th><th scope="col" class="num">Wealth</th><th scope="col" class="num" title="Stakes held to settlement, at reserve">Held</th><th scope="col" class="num">Score</th><th scope="col" class="num" title="Premiums paid above reserve: destroyed">Premiums</th><th scope="col" class="num" title="Delegate dividends credited so far: paid in cash, already in wealth">Dividends</th><th scope="col">Stakes</th></tr></thead>
<tbody>
${body}
</tbody></table></div>
<p class="note">Wealth is spendable at the next ballot. Score is wealth plus stakes held to settlement; after The Roll Call it is cash plus settled stakes plus every delegate dividend. Dividends are paid in cash, so wealth already includes them. Ties: smaller premiums, then best single ballot, then a seeded coin flip.</p>
</section>`;
}

/* --------------------------------------------------------------------------
   The Floor — price board
   -------------------------------------------------------------------------- */

/**
 * Price board rows: every candidate in the latest lock's pool, plus any held
 * candidate outside it. Display mark from the latest daily snapshot on or after
 * the lock; otherwise NA.
 */
export function priceBoardRows(model) {
  const lock = model.lock;
  if (!lock) return [];
  const { owners } = holdingsIndex(model.state);
  const lockDate = lock.meta?.lock_date ?? null;
  const snap = model.snapshot && (!lockDate || String(model.snapshot.date) >= lockDate) ? model.snapshot : null;
  const marks = snap?.marks ?? {};
  const wireCands = model.wire?.candidates ?? {};
  const rows = [];
  for (const [id, c] of Object.entries(lock.candidates ?? {})) {
    const held = owners.get(id) ?? [];
    if (!c.eligible && held.length === 0) continue;
    const pLock = decode(c.p);
    const markRaw = marks[id]?.mid;
    const mark = markRaw === undefined ? null : decode(markRaw);
    const change = missing(mark) || missing(pLock) ? null : Number((mark - pLock).toFixed(decimalsOf(model.precision)));
    const badges = [];
    const fec = wireCands[id]?.badges;
    if (fec?.declared) badges.push({ cls: "declared", text: "Declared", title: `FEC Form 2, ${fec.declared.date}` });
    if (fec?.out) badges.push({ cls: "out", text: "Out", title: `FEC committee terminated, ${fec.out.date}` });
    for (const f of c.flags ?? []) {
      if (f === "needs_review") badges.push({ cls: "review", text: "Under review", title: "Prices disagree across venues; the Chair is checking" });
      if (f === "presumptive") badges.push({ cls: "presumptive", text: "Presumptive", title: "At or above the presumptive threshold at this lock" });
    }
    if (!c.eligible) badges.push({ cls: "out-of-pool", text: "Not in pool", title: (c.reasons ?? []).join(", ") });
    rows.push({
      id, party: c.party, label: c.label ?? id, p_lock: pLock, mark, change, eligible: Boolean(c.eligible),
      lots: c.lots ?? 0, reserve: decode(c.reserve), owners: held, badges, markDate: snap?.date ?? null,
    });
  }
  rows.sort((a, b) => (a.party < b.party ? -1 : a.party > b.party ? 1 : 0) || (num(b.p_lock) ?? -1) - (num(a.p_lock) ?? -1) || (a.id < b.id ? -1 : 1));
  return rows;
}

function priceBoardSection(model, gaps) {
  const lock = model.lock;
  if (!lock) {
    const first = model.ballots[0];
    return `<section class="prices" aria-labelledby="pb-h"><h2 id="pb-h">The price board</h2>
<p class="empty">No price lock yet.${first ? ` The ${esc(first.label)} locks ${esc(civilTime(first.price_lock))} ET.` : ""}</p></section>`;
  }
  const rows = priceBoardRows(model);
  const P = model.precision;
  const parties = [...new Set(rows.map((r) => r.party))];
  const partyStatus = lock.meta?.parties ?? {};
  const tables = parties.map((p) => {
    const st = partyStatus[p]?.status;
    const body = rows.filter((r) => r.party === p).map((r) => {
      const noMark = r.markDate ? `no display mark for ${r.id} on ${r.markDate}` : `no daily snapshot since the ${lock.meta?.label ?? "lock"}`;
      const counts = new Map();
      for (const o of r.owners) {
        const k = `${o.manager}|${o.status}`;
        counts.set(k, { ...o, n: (counts.get(k)?.n ?? 0) + 1 });
      }
      const owners = [...counts.values()].map((o) => `<span class="owner placard${o.status === "held_to_settlement" ? " held" : ""}"${o.status === "held_to_settlement" ? ' title="held to settlement"' : ""}>${esc(o.manager)}${o.n > 1 ? ` ×${o.n}` : ""}</span>`).join(" ");
      const ch = num(r.change);
      const dir = ch === null ? "" : ch > 0 ? " up" : ch < 0 ? " down" : "";
      return `<tr${r.eligible ? "" : ' class="dim"'}>
<th scope="row"><span class="cand">${esc(r.label)}</span> <span class="muted id">${esc(r.id)}</span></th>
<td class="num">${cents(r.mark, { precision: P, note: noMark, gaps })}</td>
<td class="num">${cents(r.p_lock, { precision: P, note: `${r.id}: no reference price at the lock`, gaps })}</td>
<td class="num change${dir}">${r.change === null ? naCell(missing(r.mark) ? noMark : `${r.id}: no reference price at the lock`, gaps) : cents(r.change, { precision: P, signed: true })}</td>
<td class="num">${r.eligible ? `${r.lots} × ${favors(r.reserve, { tick: model.tick, note: `${r.id}: reserve is NA`, gaps })}` : `<span class="muted">${NA_TEXT}</span>`}</td>
<td>${owners || `<span class="muted">unowned</span>`}</td>
<td>${r.badges.map((b) => `<span class="badge placard ${b.cls}" title="${esc(b.title)}">${esc(b.text)}</span>`).join(" ")}</td>
</tr>`;
    }).join("\n");
    return `<h3 class="party-h party-${esc(p)}"><span class="placard party-${esc(p)}" aria-hidden="true">${esc(p)}</span> ${esc(partyName(p))} <span class="muted">${esc(st ?? "")}</span></h3>
<div class="table-wrap"><table class="priceboard">
<thead><tr><th scope="col">Candidate</th><th scope="col" class="num">Mark now</th><th scope="col" class="num">At lock</th><th scope="col" class="num">Change</th><th scope="col" class="num">Stakes × reserve</th><th scope="col">Owner</th><th scope="col">Badges</th></tr></thead>
<tbody>
${body}
</tbody></table></div>`;
  }).join("\n");
  const snapLine = model.snapshot ? `Display marks from the daily snapshot of ${esc(model.snapshot.date)} (display only; nothing between locks scores).` : "No daily snapshot yet: display marks are blank.";
  return `<section class="prices" aria-labelledby="pb-h">
<h2 id="pb-h">The price board</h2>
<p class="kicker">${esc(lock.meta?.label ?? "")} · locked ${esc(civilTime(lock.meta?.lock_at ?? ""))} ET</p>
${tables || `<p class="empty">The pool is empty.</p>`}
<p class="note">${snapLine} A stake is ${model.lot} contracts; its reserve is ${model.lot} × the lock price.</p>
</section>`;
}

/* --------------------------------------------------------------------------
   The Floor — delegate count (delegate dividends)
   -------------------------------------------------------------------------- */

const isDividendRow = (r) => DIVIDEND_KINDS.includes(r?.kind);
const DIVIDEND_LABEL = Object.freeze({ dividend: "Delegate dividend", dividend_adjustment: "Dividend adjustment" });

/**
 * Every delegate dividend row in the ledgers (voided rows left out), oldest
 * step first, each with the step it was credited at.
 */
export function dividendLedgerRows(model) {
  const out = [];
  for (const { doc } of model.ledgers ?? []) {
    for (const r of doc?.rows ?? []) {
      if (!isDividendRow(r) || r.voided) continue;
      out.push({ ...r, step: doc.meta?.ballot ?? null, step_label: doc.meta?.label ?? null, step_kind: doc.meta?.kind ?? null });
    }
  }
  return out;
}

/** Map<manager, Favors | NA> of the dividends credited in the ledgers. */
export function dividendTotals(model) {
  const totals = new Map();
  for (const r of dividendLedgerRows(model)) {
    const prev = totals.get(r.manager) ?? 0;
    const v = decode(r.value);
    totals.set(r.manager, missing(prev) || missing(v) ? v : Number((prev + Number(v)).toFixed(decimalsOf(LEDGER_TICK))));
  }
  return totals;
}

/** {candidate: n} with only the candidates who won delegates, most first. */
function allocation(delegates) {
  return Object.entries(delegates ?? {})
    .map(([c, n]) => [c, Number(n)])
    .filter(([, n]) => Number.isFinite(n) && n > 0)
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
}

/**
 * The contests the Chair has recorded, merged with what the scorer made of them.
 * league/results.yml `contests` is the record (dates, labels, every revision and
 * its note); generated/state.js `dividends.contests` adds which revision is in
 * force and which have been credited; the ledger rows say who was paid.
 *
 * An early contest (its calendar event has `early: true`; the scorer's
 * `early` when state.js has it, else lib/dividends.js contestLink() on the
 * calendar) also pays the early-state bonus. Each payout carries the split of
 * the value in force, from its latest row's inputs: delegate_component and
 * early_component (0 off an early contest; NA-free rows only).
 *
 * @returns {object[]} [{id, party, label, date, source, pledged, event, early,
 *   contest_delegates, latest, revisions, corrected, pending, holding_ballot,
 *   pays_nobody, payouts, unheld}] in date order
 */
export function contestRows(model) {
  const recorded = model.results?.contests ?? [];
  const scored = new Map((model.dividends?.contests ?? []).map((c) => [c.id, c]));
  const base = recorded.length ? recorded : [...scored.values()];
  const rows = dividendLedgerRows(model);
  const firstLock = model.ballots[0]?.lock_date ?? null;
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
      credited_at: s?.revisions?.find((x) => x.index === index)?.credited_at ?? null,
    }));
    const latest = revisions[revisions.length - 1] ?? (s ? { index: s.in_force, delegates: s.delegates ?? {}, note: null, recorded_at: null, credited_at: null, contest_delegates: s.contest_delegates ?? null } : null);
    // Whether the contest is early: the scorer's word when state.js has it, else
    // the same rule the scorer uses, on the configured calendar.
    const link = s && Object.hasOwn(s, "early") ? { early: s.early === true, event: s.event ?? null } : contestLink({ contest: c, events: model.events });
    const byLot = new Map();
    for (const r of rows.filter((x) => x.inputs?.contest === c.id)) {
      const key = `${r.manager}|${r.candidate}|${r.lot_ballot ?? r.inputs?.lot_ballot}|${r.inputs?.lot_id ?? r.candidate}`;
      const p = byLot.get(key) ?? { manager: r.manager, candidate: r.candidate, lot_ballot: r.lot_ballot ?? r.inputs?.lot_ballot ?? null, value: 0, delegate_component: null, early_component: null, in_force: null, rows: [] };
      const v = decode(r.value);
      p.value = missing(p.value) || missing(v) ? v : Number((p.value + Number(v)).toFixed(decimalsOf(LEDGER_TICK)));
      // The split of the value in force: the latest row's inputs (rows are in
      // step order, and each row's inputs carry the whole value's split). A row
      // from before the early-state bonus has no split: all of it is delegate.
      const inForce = num(r.inputs?.value);
      p.in_force = inForce;
      p.delegate_component = num(r.inputs?.delegate_component) ?? inForce;
      p.early_component = num(r.inputs?.early_component) ?? (inForce === null ? null : 0);
      p.rows.push(r.id);
      byLot.set(key, p);
    }
    const beforeFirstLock = Boolean(date && firstLock && date <= firstLock);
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
      // Only the scorer knows whether a revision has been credited yet.
      pending: Boolean(s && latest && revisions.length && latest.credited_at === null),
      holding_ballot: s?.holding_ballot ?? null,
      pays_nobody: s?.pays_nobody ?? (beforeFirstLock ? "on or before the First Ballot's lock" : null),
      payouts: [...byLot.values()],
      unheld: s?.unheld ?? [],
    };
  });
  out.sort((a, b) => ((a.date ?? "") < (b.date ?? "") ? -1 : (a.date ?? "") > (b.date ?? "") ? 1 : a.id < b.id ? -1 : 1));
  return out;
}

const ballotLabel = (model, n) => model.ballots.find((b) => b.ballot === n)?.label ?? `Ballot ${n}`;
const candName = (model, id) => model.names?.get(id) ?? id;

function allocationCell(model, c) {
  const a = allocation(c.latest?.delegates);
  const list = a.length
    ? `<ul class="alloc">${a.map(([id, n]) => `<li>${candName(model, id) === id ? "" : `<span class="cand">${esc(candName(model, id))}</span> `}<span class="muted id">${esc(id)}</span> <strong class="num">${esc(groupThousands(n))}</strong></li>`).join("")}</ul>`
    : `<span class="muted">No pledged delegates to a candidate in the pool.</span>`;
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

function paidCell(model, c) {
  if (c.pays_nobody) return `<span class="muted">Nobody: ${esc(c.pays_nobody)}.</span>`;
  const t = LEDGER_TICK;
  const paid = c.payouts.map((p) => `<li><a href="the-record.html#${esc(p.rows[p.rows.length - 1])}">${esc(p.manager)}</a> <strong class="num">${favors(p.value, { tick: t, signed: true })}</strong> <span class="muted small">${esc(p.candidate)}, ${esc(ballotLabel(model, p.lot_ballot))} stake${p.rows.length > 1 ? `, ${p.rows.length} rows` : ""}</span>${c.early ? payoutSplit(p) : ""}</li>`).join("");
  const unheld = c.unheld.length ? `<p class="small muted">Paid to nobody (no stake held): ${c.unheld.map((id) => `<span class="id">${esc(id)}</span>`).join(", ")}.</p>` : "";
  if (paid) return `<ul class="paid">${paid}</ul>${unheld}`;
  if (c.pending || !model.ledgers.length) return `<span class="muted">Credited at the next lock.</span>`;
  return `<span class="muted">Nobody: no stake on these candidates was held over this date.</span>${unheld}`;
}

/**
 * An early contest's payout, split: "delegate dividend ƒ0.06 + early-state
 * bonus ƒ0.10". The split is of the value in force; when the payout differs
 * from it (the wealth floor forgave part of a cut) the value in force is named.
 */
function payoutSplit(p) {
  if (p.delegate_component === null || p.early_component === null) return "";
  const t = LEDGER_TICK;
  const places = decimalsOf(t);
  const sum = Number((p.delegate_component + p.early_component).toFixed(places));
  const paid = num(p.value);
  const ofForce = paid !== null && paid !== sum ? ` = ${favors(sum, { tick: t })} in force` : "";
  return `<span class="split small">delegate dividend <span class="num">${favors(p.delegate_component, { tick: t })}</span> + ${esc(EARLY_BONUS_NAME.toLowerCase())} <span class="num">${favors(p.early_component, { tick: t })}</span>${ofForce}</span>`;
}

/** The placard on an early contest (a label, so colour is never the only cue). */
const earlyPlacard = (mini = false) => `<span class="badge placard early${mini ? " mini" : ""}">${esc(EARLY_STATE_LABEL)}</span>`;

function nextScheduled(model, party) {
  const today = model.now ? civilDay(model.now) : "";
  return model.events.find((e) => e.kind === "contest" && e.date && (e.party === null || e.party === party) && e.date >= today) ?? null;
}

/** Each delegate's dividends, contest by contest, from the ledger rows. */
export function dividendsByDelegate(model) {
  const contests = new Map(contestRows(model).map((c) => [c.id, c]));
  const by = new Map();
  for (const r of dividendLedgerRows(model)) {
    const d = by.get(r.manager) ?? { manager: r.manager, total: 0, items: new Map() };
    const v = decode(r.value);
    const places = decimalsOf(LEDGER_TICK);
    d.total = missing(d.total) || missing(v) ? v : Number((d.total + Number(v)).toFixed(places));
    const id = r.inputs?.contest ?? "?";
    const it = d.items.get(id) ?? { contest: id, label: contests.get(id)?.label ?? id, party: contests.get(id)?.party ?? r.inputs?.party ?? null, early: contests.get(id)?.early === true, value: 0, rows: [] };
    it.value = missing(it.value) || missing(v) ? v : Number((it.value + Number(v)).toFixed(places));
    it.rows.push(r.id);
    d.items.set(id, it);
    by.set(r.manager, d);
  }
  return [...by.values()]
    .map((d) => ({ ...d, items: [...d.items.values()] }))
    .sort((a, b) => (num(b.total) ?? -Infinity) - (num(a.total) ?? -Infinity) || (a.manager < b.manager ? -1 : 1));
}

/** The early-state bonus sentence, with its placard, or "" when config pays none. */
function earlyNote(cfg) {
  const line = earlyBonusLine(cfg);
  return line ? ` ${esc(line)} Early contests are marked ${earlyPlacard(true)}.` : "";
}

function delegateCountSection(model, gaps) {
  const t = LEDGER_TICK;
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
  const people = dividendsByDelegate(model);
  const byDelegate = people.length
    ? `<h3>Dividends by delegate</h3>
<div class="table-wrap"><table class="dividends-by">
<thead><tr><th scope="col">Delegate</th><th scope="col" class="num">Dividends</th><th scope="col">By contest</th></tr></thead>
<tbody>
${people.map((d) => `<tr><th scope="row">${esc(d.manager)}</th>
<td class="num strong">${favors(d.total, { tick: t, signed: true, note: `${d.manager}: a dividend row is NA`, gaps })}</td>
<td><ul class="paid">${d.items.map((it) => `<li>${it.party ? `<span class="placard party-${esc(it.party)} mini">${esc(it.party)}</span> ` : ""}${it.early ? `${earlyPlacard(true)} ` : ""}<a href="#contest-${esc(it.contest)}">${esc(it.label)}</a> <strong class="num">${favors(it.value, { tick: t, signed: true })}</strong>${it.rows.length > 1 ? ` <span class="muted small">(${it.rows.length} rows)</span>` : ""}</li>`).join("")}</ul></td></tr>`).join("\n")}
</tbody></table></div>`
    : "";
  return `<section class="delegate-count" aria-labelledby="dc-h">
<h2 id="dc-h">Delegate count</h2>
<p class="kicker">Delegate dividends</p>
<p class="note">After each primary or caucus, every stake held over its date is paid its candidate's share of the party's pledged delegates: stake contracts × payout rate × delegates won ÷ pledged. ${esc(sweepLine(model.cfg))}${earlyNote(model.cfg)} ${esc(dividendCapLine(model.cfg))} Stakes bought at a ballot are held from its lock to the next; a party's final-ballot stakes are held to The Roll Call. Contest results are recorded facts with a cited source, not news.</p>
${tables}
${byDelegate}
</section>`;
}

/** One award winner as text: a delegate (and their stake), or a contested candidate. */
function awardWinner(w) {
  if (w.manager) return `${esc(w.manager)}${w.candidate ? ` <span class="muted">(${esc(w.candidate)}${w.ballot ? `, ballot ${esc(w.ballot)}` : ""})</span>` : ""}`;
  return `${esc(w.candidate ?? "")}${w.ballot ? ` <span class="muted">(ballot ${esc(w.ballot)}${w.value !== undefined ? `, ${esc(w.value)} bids` : ""})</span>` : ""}`;
}

function awardsSection(model) {
  const led = model.latestLedger;
  const final = led?.meta?.kind === "roll_call";
  const awards = (final ? led?.season_awards ?? [] : led?.awards ?? []).filter((a) => !a.empty);
  if (!awards.length) return "";
  return `<section class="awards" aria-labelledby="aw-h"><h2 id="aw-h">${final ? "Season awards" : "This ballot's awards"}</h2>
<ul>${awards.map((a) => `<li><strong>${esc(a.title)}</strong>: ${a.winners.map(awardWinner).join(", ")}${a.why ? ` <span class="muted">— ${esc(a.why)}</span>` : ""}</li>`).join("")}</ul></section>`;
}

export function floorPage(model) {
  const gaps = [];
  const lb = leaderboardSection(model, gaps);
  const pb = priceBoardSection(model, gaps);
  const body = `<section class="hero"><h2>The Floor</h2>
<p class="lede">Sealed bids on the nominations. Delegates buy stakes at the price lock, the market marks them to the next lock, every primary and caucus pays delegate dividends to the stakes held over it, and The Roll Call settles the rest.</p>
<p><a class="button" href="${PLEDGE_HREF}">Open the Pledge Card</a></p></section>
${lb}
${awardsSection(model)}
${delegateCountSection(model, gaps)}
${pb}
${gapPanel(gaps)}`;
  return layout({ title: "The Floor", active: "index.html", body, model });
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

export function wirePage(model) {
  const wire = model.wire;
  const names = new Map(priceBoardRows(model).map((r) => [r.id, r.label]));
  let body;
  if (!wire || Object.keys(wire.candidates ?? {}).length === 0) {
    body = `<section class="hero"><h2>The Wire</h2><p class="lede">Clustered news for every candidate in the pool. Context only: news never scores.</p></section>
<p class="empty">No news yet. The Wire fills in once the First Ballot's pool is locked and the daily job has run.</p>
${attribution(wire)}`;
  } else {
    const order = [...names.keys(), ...Object.keys(wire.candidates).filter((id) => !names.has(id)).sort()];
    const ids = order.filter((id) => wire.candidates[id]);
    const sections = ids.map((id) => {
      const c = wire.candidates[id];
      const name = c.name ?? names.get(id) ?? id;
      const b = c.badges ?? {};
      const badges = [
        b.declared ? `<span class="badge placard declared" title="FEC Form 2, ${esc(b.declared.date)}">Declared</span>` : "",
        b.out ? `<span class="badge placard out" title="FEC termination, ${esc(b.out.date)}">Out</span>` : "",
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
<p class="lede">Clustered news for every candidate in the pool, ranked by how many outlets carried it. Context only: news never scores.</p>
${attribution(wire)}
<p class="muted small">As of ${esc(wire.meta?.as_of ?? "")}. Tags are a classifier's reading of each story, not a judgement of anyone.</p></section>
<nav class="jump" aria-label="Candidates">${ids.map((id) => `<a href="#${esc(id)}">${esc(wire.candidates[id].name ?? names.get(id) ?? id)}</a>`).join("")}</nav>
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
  const body = list.length === 0
    ? `<section class="hero"><h2>The Floor Report</h2><p class="lede">Weekly gossip about the delegates' decisions. Every figure cites a ledger or ballot row.</p></section>
<p class="empty">No Floor Report yet. The first one follows the First Ballot.</p>`
    : `<section class="hero"><h2>The Floor Report</h2><p class="lede">Weekly gossip about the delegates' decisions. Every figure cites a ledger or ballot row on The Record.</p></section>
<nav class="jump" aria-label="Reports">${list.map((b) => `<a href="#${esc(b.name)}">${esc(reportTitle(b.markdown, b.name).replace(/^The Floor Report:\s*/, ""))}</a>`).join("")}</nav>
${list.map((b) => `<article class="report" id="${esc(b.name)}"><h3>${esc(reportTitle(b.markdown, b.name))}</h3>
${briefingHtml(b.markdown)}</article>`).join("\n")}`;
  return layout({ title: "The Floor Report", active: "floor-report.html", body, model });
}

/* --------------------------------------------------------------------------
   The Record
   -------------------------------------------------------------------------- */

function ballotRecordSection(n, doc, model, gaps) {
  const t = model.tick;
  const meta = doc.meta ?? {};
  const mgrs = (doc.managers ?? []).map((m) => `<tr><th scope="row">${esc(m.id)}</th>
<td class="num">${favors(m.wealth_in, { tick: t, gaps, note: `ballot ${n} ${m.id}: wealth in is NA` })}</td>
<td class="num">${favors(m.spent, { tick: t })}</td>
<td class="num">${favors(m.cash_left, { tick: t })}</td>
<td><span class="status ${esc(m.card_status)}">${esc(m.card_status)}</span>${m.shortfall ? ` <span class="muted">short ${m.shortfall}</span>` : ""}</td>
<td>${esc((m.holdings ?? []).join(", "))}</td></tr>`).join("\n");
  const sold = (doc.lots ?? []).filter((l) => l.winner);
  const unsold = (doc.lots ?? []).length - sold.length;
  const lots = sold.map((l) => `<tr><th scope="row">${esc(l.lot_id)}</th>
<td class="num">${cents(l.p_lock, { precision: model.precision })}</td>
<td class="num">${favors(l.reserve, { tick: t })}</td>
<td>${esc(l.winner)}</td>
<td class="num">${favors(l.price, { tick: t })}</td>
<td class="num">${num(l.second_bid) === null ? `<span class="muted">${NA_TEXT}</span>` : favors(l.second_bid, { tick: t })}</td>
<td class="num">${favors(num(l.price) - num(l.reserve), { tick: t })}</td>
<td>${l.pass === 2 ? "fill" : "bid"}</td></tr>`).join("\n"); // literal-ok: pass 2 is the minimum fill
  return `<section class="record" id="ballot-${esc(ballotTag(n))}" aria-labelledby="rec-${n}-h">
<h3 id="rec-${n}-h">${esc(meta.label ?? `Ballot ${n}`)}</h3>
<p class="muted small">Resolved ${esc(civilTime(meta.resolved_at))} ET · seed <code>${shortHash(meta.seed)}</code> · price lock <code>${shortHash(meta.price_lock_sha256)}</code></p>
<div class="table-wrap"><table><caption>Delegates</caption>
<thead><tr><th scope="col">Delegate</th><th scope="col" class="num">Wealth in</th><th scope="col" class="num">Spent</th><th scope="col" class="num">Cash left</th><th scope="col">Card</th><th scope="col">Won</th></tr></thead>
<tbody>${mgrs}</tbody></table></div>
<div class="table-wrap"><table><caption>Stakes sold${unsold ? ` (${unsold} unsold)` : ""}</caption>
<thead><tr><th scope="col">Stake</th><th scope="col" class="num">Lock price</th><th scope="col" class="num">Reserve</th><th scope="col">Winner</th><th scope="col" class="num">Price</th><th scope="col" class="num">Second bid</th><th scope="col" class="num">Premium</th><th scope="col">How</th></tr></thead>
<tbody>${lots || `<tr><td colspan="8" class="empty">Nothing sold.</td></tr>`}</tbody></table></div>
<details><summary>Audit (${(doc.audit ?? []).length} lines)</summary><ol class="audit">${(doc.audit ?? []).map((a) => `<li>${esc(a)}</li>`).join("")}</ol></details>
</section>`;
}

function ledgerSection({ doc }, model, gaps) {
  const meta = doc.meta ?? {};
  const t = model.tick;
  const rows = (doc.rows ?? []).map((r) => {
    const flags = [
      r.needs_adjudication ? `<span class="badge placard review">needs a ruling</span>` : "",
      r.overridden_by?.length ? `<span class="badge placard ruled" title="${esc(r.override_reason ?? "")}">ruled: ${esc(r.overridden_by.join(", "))}</span>` : "",
      r.awaiting_result ? `<span class="badge placard">awaiting result</span>` : "",
      r.voided ? `<span class="badge placard">void</span>` : "",
      isDividendRow(r) ? dividendNote(r) : "",
    ].join(" ");
    return `<tr id="${esc(r.id)}"><th scope="row"><code>${esc(r.id)}</code></th><td>${isDividendRow(r) ? `<span title="${esc(DIVIDEND_LABEL[r.kind])}">${esc(r.kind)}</span>` : esc(r.kind)}</td><td class="num">${favors(r.value, { tick: isDividendRow(r) ? LEDGER_TICK : t, signed: true, gaps, note: `${r.id} is NA${r.inputs?.gap ? `: ${typeof r.inputs.gap === "string" ? r.inputs.gap : r.inputs.gap.reason ?? ""}` : ""}` })}</td><td>${flags}</td></tr>`;
  }).join("\n");
  const paid = (doc.rows ?? []).filter(isDividendRow).length;
  const scores = `${meta.kind === "roll_call" ? "settles the held stakes" : `marks the ${meta.lots_ballot ? `ballot ${meta.lots_ballot}` : "previous"} stakes`}${paid ? `, credits ${paid} delegate dividend row${paid === 1 ? "" : "s"}` : ""}`;
  return `<details class="ledger" id="ledger-${esc(meta.kind === "roll_call" ? "roll-call" : ballotTag(meta.ballot))}"><summary>${esc(meta.label ?? "Ledger")} — ${esc(scores)} (${(doc.rows ?? []).length} rows)</summary>
<div class="table-wrap"><table class="ledger-rows"><thead><tr><th scope="col">Row</th><th scope="col">Kind</th><th scope="col" class="num">Value</th><th scope="col">Notes</th></tr></thead>
<tbody>${rows}</tbody></table></div></details>`;
}

/** What a dividend row paid for: the contest, the revision, delegates won of pledged, the early-state bonus on an early contest, and any floor cut. */
function dividendNote(r) {
  const i = r.inputs ?? {};
  const t = LEDGER_TICK;
  const parts = [
    `${esc(i.contest ?? "")} revision ${Number.isInteger(i.revision) ? i.revision + 1 : NA_TEXT}: ${esc(i.delegates_won ?? "")} of ${esc(groupThousands(i.pledged ?? ""))} pledged × ${esc(i.lot_contracts ?? "")} contracts × ${esc(i.delegate_payout ?? "")}`,
  ];
  if (i.early === true) {
    parts.push(`${esc(EARLY_BONUS_NAME.toLowerCase())}: ${esc(i.delegates_won ?? "")} of ${esc(groupThousands(i.contest_delegates ?? ""))} contest delegates × ${esc(i.lot_contracts ?? "")} contracts × ${esc(i.early_state_bonus ?? "")}`);
    parts.push(`delegate dividend ${favors(i.delegate_component, { tick: t })} + ${esc(EARLY_BONUS_NAME.toLowerCase())} ${favors(i.early_component, { tick: t })}`);
  }
  if (r.kind === "dividend_adjustment") parts.push(`was ${favors(i.credited_before, { tick: t })}, now ${favors(i.value, { tick: t })}`);
  if (i.forgiven) parts.push(`wealth floor forgave ${favors(i.forgiven, { tick: t })}`);
  return `<span class="small muted">${DIVIDEND_LABEL[r.kind]} · ${parts.join(" · ")}${i.lot_ballot ? ` · ballot ${esc(i.lot_ballot)} stake` : ""}</span>`;
}

/** Every recorded contest with its full revision history (league/results.yml). */
function contestRecordSection(model) {
  const contests = contestRows(model).filter((c) => c.revisions.length);
  if (!contests.length) return "";
  const t = (c) => c.revisions.map((r) => `<tr><th scope="row">${r.index + 1}</th>
<td>${esc(civilTime(r.recorded_at))}</td><td>${esc(r.recorded_by ?? "")}</td>
<td>${allocation(r.delegates).map(([id, n]) => `<span class="id">${esc(id)}</span> ${esc(groupThousands(n))}`).join(", ") || `<span class="muted">none</span>`}${r.contest_delegates === null ? "" : ` <span class="muted">of ${esc(groupThousands(r.contest_delegates))}</span>`}</td>
<td>${r.credited_at === null ? `<span class="muted">${model.dividends ? "not yet" : NA_TEXT}</span>` : esc(r.credited_at > (model.ballots[model.ballots.length - 1]?.ballot ?? 0) ? "The Roll Call" : ballotLabel(model, r.credited_at))}</td>
<td>${esc(r.source ?? c.source ?? "")}${r.note ? ` <span class="muted">— ${esc(r.note)}</span>` : ""}</td></tr>`).join("");
  return `<section aria-labelledby="cr-h"><h2 id="cr-h">Contest results</h2>
<p class="note">Pledged delegates won, as the Chair recorded them. A correction is a new revision: it is credited as an adjustment at the first lock after it was recorded, and an earlier ballot is never rewritten.</p>
${contests.map((c) => `<details class="contest-record" id="record-${esc(c.id)}"><summary><span class="placard party-${esc(c.party)} mini">${esc(c.party)}</span>${c.early ? ` ${earlyPlacard(true)}` : ""} ${esc(c.date ?? "")} ${esc(c.label)} (${c.revisions.length} revision${c.revisions.length === 1 ? "" : "s"})</summary>
<div class="table-wrap"><table><thead><tr><th scope="col">Rev</th><th scope="col">Recorded (ET)</th><th scope="col">By</th><th scope="col">Delegates</th><th scope="col">Credited</th><th scope="col">Source</th></tr></thead>
<tbody>${t(c)}</tbody></table></div></details>`).join("\n")}
</section>`;
}

function overridesSection(overrides) {
  if (!overrides.length) return `<p class="empty">No rulings recorded.</p>`;
  return `<div class="table-wrap"><table><thead><tr><th scope="col">Ruling</th><th scope="col">Target</th><th scope="col">Kind</th><th scope="col" class="num">Value</th><th scope="col">Reason</th><th scope="col">By</th></tr></thead>
<tbody>${overrides.map((o) => `<tr><th scope="row"><code>${esc(o.id)}</code></th><td><code>${esc(o.target?.ledger_row ?? `b${o.target?.ballot ? ballotTag(o.target.ballot) : "??"}:${o.target?.manager ?? "_"}:${o.target?.candidate ?? "_"}:${o.target?.kind ?? ""}`)}</code></td><td>${esc(o.kind)}</td><td class="num">${o.value === null || o.value === undefined ? NA_TEXT : esc(o.value)}</td><td>${esc(o.reason)}${o.source ? ` <span class="muted">(${esc(o.source)})</span>` : ""}</td><td>${esc(o.ruled_by)} ${esc(civilDay(o.ruled_at))}</td></tr>`).join("")}</tbody></table></div>`;
}

export function recordPage(model) {
  const gaps = [];
  const ballots = model.recordNos.map((n) => ballotRecordSection(n, model.records[n], model, gaps)).join("\n");
  const ledgers = [...model.ledgers].reverse().map((l) => ledgerSection(l, model, gaps)).join("\n");
  const adj = (model.latestLedger?.adjudication ?? []);
  const nominees = model.results?.nominees ?? [];
  const body = `<section class="hero"><h2>The Record</h2>
<p class="lede">Every sealed ballot result with its audit trail, every contest result, every ledger row, and every ruling by the Chair. Sealed files carry a SHA-256 sidecar and cannot be edited.</p></section>
${nominees.length ? `<section aria-labelledby="rc-h"><h2 id="rc-h">The Roll Call</h2><ul>${nominees.map((n) => `<li><strong>${esc(partyName(n.party))}</strong>: ${esc(n.winner)} <span class="muted">— ${esc(n.source)}</span></li>`).join("")}</ul></section>` : ""}
${contestRecordSection(model)}
<section aria-labelledby="bal-h"><h2 id="bal-h">Ballot results</h2>
${ballots || `<p class="empty">No ballot has been resolved yet.</p>`}</section>
<section aria-labelledby="led-h"><h2 id="led-h">The ledger</h2>
${adj.length ? `<p class="warn">${adj.length} row(s) await a ruling by the Chair.</p>` : ""}
${ledgers || `<p class="empty">No ledger yet. The first ledger is written at the Second Ballot's lock.</p>`}</section>
<section aria-labelledby="ov-h"><h2 id="ov-h">Rulings</h2>
${overridesSection(model.overrides)}
<p class="note">Appeal a row with the Appeal form, citing its id (<code>bNN:delegate:candidate:kind</code>, plus <code>:contest</code> on a delegate dividend row). A wrong delegate count is not a ruling: the Chair records a new revision of the contest in the contest results, and the next lock pays the difference.</p></section>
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
    "the-wire.html": wirePage(model),
    "floor-report.html": reportPage(model),
    "the-record.html": recordPage(model),
    "rules.html": rulesPage(model),
  };
}
