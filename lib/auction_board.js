/* ============================================================================
   AUCTION BOARD — what the Chair's auction board shows, and the checks behind
   each button (docs/design.md section 5).
   ----------------------------------------------------------------------------
   Pure and browser-safe. lib/site.js renders the board's first view into
   site/draft.html with these functions; site/auction.js (the board's one
   script, inlined into the page by scripts/21_build_site.mjs) re-renders the
   same regions after every entry. Every rule comes from lib/auction_draft.js
   (replayDraft, maxBid): this file only words and lays it out, so the board
   can never disagree with scripts/06_draft.mjs or lock 0.

   THE DATA a page embeds (lib/site.js auctionData):
     { pool: auctionPool() [{id, party, p, label, min_bid}], teams: [{id, name}],
       rules: {max, min_per_party, parties}, budget, floor (draft.min_bid_floor),
       fraction (draft.min_bid_fraction), precision (market.price_precision), defaultSeed (the pool lock's sha256),
       limits: {min, max}, note (draft.note), draft (league/draft.yml as
       committed, or an empty draft), frozen (lock 0 is sealed), storageKey }

   Every figure on the board (budget, roster size, minimum bids, maximum bids,
   cash) is read from that data, never typed here.
   ============================================================================ */
import { draftBoard, maxBid, renderDraftLog, partyOf } from "./auction_draft.js";

const CENTS = 100; // literal-ok: a probability shown in cents (0.224 -> 22.4¢)
export const NA_TEXT = "—";
export const PARTY_NAMES = Object.freeze({ D: "Democratic", R: "Republican" });

/** Why a team's maximum bid is $0 whatever its cash (lib/auction_draft.js maxBid reasons). */
export const MAX_BID_REASON = Object.freeze({
  full: "roster full",
  roster_space: "no room left for a party it lacks",
  party_scarce: "kept for the teams still lacking this party",
});

export const esc = (s) =>
  String(s ?? "")
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");

const decimalsOf = (x) => /\.(\d+)$/.exec(String(x))?.[1].length ?? 0;
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** 22.4¢ from 0.224, with as many places as the price grid needs; a dash for no price. */
export function centsText(p, precision) {
  if (typeof p !== "number" || !Number.isFinite(p)) return NA_TEXT;
  const places = Math.max(0, decimalsOf(precision) - decimalsOf(1 / CENTS));
  return `${(p * CENTS).toFixed(places)}¢`;
}

/** $14 */
export const dollars = (n) => (Number.isInteger(n) ? `$${n}` : NA_TEXT);

const placard = (p) => (p ? `<span class="placard party-${esc(p)} mini" title="${esc(PARTY_NAMES[p] ?? p)}">${esc(p)}</span>` : "");

/* --------------------------------------------------------------------------
   The model
   -------------------------------------------------------------------------- */

/** The board model (lib/auction_draft.js draftBoard) for the embedded data and a draft document. */
export function boardFor(data, draft) {
  return draftBoard({
    draft,
    pool: data.pool,
    teams: data.teams.map((t) => t.id),
    rules: data.rules,
    budget: data.budget,
    defaultSeed: data.defaultSeed ?? null,
    limits: data.limits ?? null,
    requireComplete: data.frozen === true,
    names: Object.fromEntries(data.teams.map((t) => [t.id, t.name ?? t.id])),
    note: data.note ?? null,
  });
}

/** The draft document with one more entry. */
export function appendEntry(draft, entry) {
  return { ...draft, nominations: [...(draft.nominations ?? []), entry] };
}

/** The draft document without its last entry (unchanged when there is none). */
export function undoEntry(draft) {
  return { ...draft, nominations: (draft.nominations ?? []).slice(0, -1) };
}

/** A typed whole-dollar amount ("12", "$12", 12) as a number; null when blank; the text itself when it is not whole dollars. */
export function wholeDollars(v) {
  if (typeof v === "number") return v;
  const s = String(v ?? "").trim().replace(/^\$/, "");
  if (s === "") return null;
  return /^\d+$/.test(s) ? Number(s) : s;
}

/**
 * The entry for the next nomination: a sale, or a pass.
 * @param {object} board  boardFor()
 * @param {object} form   { pass, candidate, opening, team, price, auto, note } as typed
 * @returns {object|null} the draft entry, or null once the draft has ended
 */
export function nextEntry(board, form) {
  if (!board.next) return null;
  const { n, nominator } = board.next;
  const auto = form.auto === true ? { auto: true } : {};
  const note = typeof form.note === "string" && form.note.trim() ? { note: form.note.trim() } : {};
  if (form.pass === true) return { n, nominator, pass: true, ...auto, ...note };
  const opening = wholeDollars(form.opening);
  return {
    n,
    nominator,
    candidate: form.candidate || null,
    ...(opening === null ? {} : { opening }),
    team: form.team || null,
    price: wholeDollars(form.price),
    ...auto,
    ...note,
  };
}

const typed = (v) => (typeof v === "string" ? `"${v}"` : String(v));

/**
 * Is this entry legal as the next one? Replays the draft with it appended
 * (lib/auction_draft.js replayDraft, the same check as scripts/06_draft.mjs and
 * lock 0): `problems` are the entry's own errors (it would not be applied, so
 * it is refused); `after` notes anything else the entry would set off (a team
 * ending the draft without a party) and its warnings (an auto entry that is not
 * the absent-manager rule's choice).
 * @returns {{ok: boolean, problems: string[], after: string[], board: object}}
 */
export function checkEntry(data, draft, entry) {
  const before = boardFor(data, draft);
  if (!entry) return { ok: false, problems: ["the draft has ended: nothing more can be recorded"], after: [], board: before };
  const shape = [];
  if (entry.pass !== true) {
    if (!entry.candidate) shape.push("choose the candidate sold");
    if (!entry.team) shape.push("choose the team that won the bidding");
    if (entry.price === null || entry.price === undefined) shape.push("enter the winning bid");
    else if (!Number.isInteger(entry.price)) shape.push(`the price ${typed(entry.price)} is not a whole number of dollars`);
    if (entry.opening !== undefined && !Number.isInteger(entry.opening)) shape.push(`the opening bid ${typed(entry.opening)} is not a whole number of dollars`);
  }
  if (shape.length) return { ok: false, problems: shape, after: [], board: before };
  const board = boardFor(data, appendEntry(draft, entry));
  const prefix = `nomination ${entry.n}: `;
  const fresh = (list, old) => list.filter((e) => !old.includes(e));
  const newErrors = fresh(board.errors, before.errors);
  const problems = newErrors.filter((e) => e.startsWith(prefix)).map((e) => e.slice(prefix.length));
  const after = [...newErrors.filter((e) => !e.startsWith(prefix)), ...fresh(board.warnings, before.warnings)];
  return { ok: problems.length === 0, problems, after, board };
}

/**
 * Every team's maximum bid on one available candidate now (lib/auction_draft.js
 * maxBid), in nomination order.
 * @returns {{team, max, set_aside, reason}[]} empty when the candidate is not available
 */
export function bidsOn(board, rules, candidate) {
  const c = board.available.find((x) => x.id === candidate);
  if (!c) return [];
  const rosters = board.teams.map((t) => t.roster.map((x) => x.candidate));
  return board.teams.map((t) => {
    const m = maxBid({ roster: t.roster.map((x) => x.candidate), cash: t.cash, c, available: board.available, rosters, rules });
    return { team: t.team, max: m.max, set_aside: m.set_aside, reason: m.reason };
  });
}

/** The canonical league/draft.yml text to export (lib/auction_draft.js renderDraftLog). */
export function exportText(draft, { heldOn = undefined } = {}) {
  return renderDraftLog(heldOn === undefined ? draft : { ...draft, held_on: heldOn || null });
}

/* --------------------------------------------------------------------------
   The regions of the board (HTML strings)
   -------------------------------------------------------------------------- */

const teamLabel = (board, id) => {
  const t = board.teams.find((x) => x.team === id);
  const name = t?.name ?? id;
  return `${esc(name)}${name !== id ? ` <span class="muted id">${esc(id)}</span>` : ""}`;
};

const candLabel = (data, id) => {
  const c = data.pool.find((x) => x.id === id);
  const name = c?.label ?? id;
  return `${placard(c?.party ?? partyOf(id))} ${name === id ? "" : `<span class="cand">${esc(name)}</span> `}<span class="muted id">${esc(id)}</span>`;
};

const maxText = (m) => (m.reason ? `<span title="${esc(MAX_BID_REASON[m.reason] ?? m.reason)}">${dollars(m.max)} <span class="muted small">(${esc(MAX_BID_REASON[m.reason] ?? m.reason)})</span></span>` : dollars(m.max));

/** Whose nomination it is, who was skipped, the absent-manager rule; or the end of the draft. */
export function statusHtml(board, data) {
  if (!board.order) return `<p class="empty">The nomination order is not known yet.</p>`;
  if (!board.next) {
    const lacking = board.teams.filter((t) => t.lacks.length);
    return `<p class="turn"><strong>The draft has ended</strong>: every team passed or was skipped since the last sale.</p>
<p>${esc(plural(board.sales.length, "sale"))}; ${esc(plural(board.available.length, "unsold candidate"))}, now free agents. Each team's unspent cash is its season FAAB.</p>
${lacking.length ? `<p class="warn">${lacking.map((t) => `${teamLabel(board, t.team)} has no ${esc(t.lacks.join(" or "))}`).join("; ")}: lock 0 will refuse this draft.</p>` : ""}`;
  }
  const nx = board.next;
  const me = board.teams.find((t) => t.team === nx.nominator);
  const lacks = me?.lacks ?? [];
  const auto = nx.auto
    ? `${candLabel(data, nx.auto.candidate)} opening at its minimum bid, ${dollars(nx.auto.opening)}`
    : "a pass";
  return `<p class="kicker">Nomination ${esc(nx.n)}</p>
<p class="turn"><strong>${teamLabel(board, nx.nominator)}</strong> ${nx.must_nominate ? `must nominate: it has no ${esc(lacks.join(" or "))} yet, so it may not pass` : "nominates a candidate, or passes"}.</p>
${nx.skipped.length ? `<p class="small">Skipped this turn (full, or cannot afford any minimum bid): ${nx.skipped.map((t) => teamLabel(board, t)).join(", ")}.</p>` : ""}
<p class="small muted">For an absent manager the rule nominates ${auto}.</p>`;
}

/** The nomination order, the current seat marked. */
export function orderHtml(board) {
  if (!board.order) return "";
  const now = board.next?.nominator ?? null;
  return `<ol class="nom-order">${board.order.map((t) => `<li${t === now ? ' class="current" aria-current="step"' : ""}>${teamLabel(board, t)}${t === now ? ` <span class="badge placard clock">To nominate</span>` : ""}</li>`).join("")}</ol>`;
}

/**
 * Each team: cash, spent, roster count, the party it lacks, its maximum bid.
 * With `block` (a candidate id) the maximum bid is on that candidate; without,
 * on the best available candidate of each party.
 */
export function teamsHtml(board, data, { block = null } = {}) {
  if (!board.order) return "";
  const { rules } = data;
  const onBlock = block ? board.available.find((c) => c.id === block) ?? null : null;
  const bids = onBlock ? new Map(bidsOn(board, rules, onBlock.id).map((b) => [b.team, b])) : null;
  const head = onBlock
    ? `<th scope="col" class="num" title="Cash less what it keeps back for each party it would still lack: the dearest of the W cheapest minimum bids of that party, W being the places of it every team still lacking it needs">Max bid on ${esc(onBlock.label ?? onBlock.id)}</th>`
    : rules.parties.map((p) => `<th scope="col" class="num" title="On the best available ${esc(PARTY_NAMES[p] ?? p)} candidate: cash less what it keeps back for each party it would still lack: the dearest of the W cheapest minimum bids of that party, W being the places of it every team still lacking it needs">Max bid · best ${esc(p)}</th>`).join("");
  const rows = board.teams.map((t, i) => {
    const lacks = t.lacks.length ? t.lacks.map((p) => placard(p)).join(" ") : `<span class="muted" title="Holds each party">${NA_TEXT}</span>`;
    const max = onBlock
      ? `<td class="num">${maxText(bids.get(t.team))}</td>`
      : rules.parties.map((p) => `<td class="num">${t.max_bid?.[p] ? maxText(t.max_bid[p]) : `<span class="muted" title="None of this party is left">${NA_TEXT}</span>`}</td>`).join("");
    const roster = t.roster.length
      ? `<ul class="bought">${t.roster.map((x) => `<li>${candLabel(data, x.candidate)} <span class="num">${dollars(x.price)}</span></li>`).join("")}</ul>`
      : `<span class="muted">nothing yet</span>`;
    return `<tr${t.team === board.next?.nominator ? ' class="current"' : ""}><td class="num">${i + 1}</td><th scope="row">${teamLabel(board, t.team)}</th>
<td class="num strong">${dollars(t.cash)}</td><td class="num">${dollars(t.spent)}</td><td class="num">${esc(`${t.roster.length}/${rules.max}`)}</td><td>${lacks}</td>${max}<td>${roster}</td></tr>`;
  }).join("\n");
  return `<div class="table-wrap"><table class="auction-teams">
<caption class="visually-hidden">Teams in nomination order</caption>
<thead><tr><th scope="col" class="num">Seat</th><th scope="col">Team</th><th scope="col" class="num" title="Unspent: after the draft, the team's season FAAB">Cash</th><th scope="col" class="num">Spent</th><th scope="col" class="num">Roster</th><th scope="col" title="The parties it holds none of yet">Needs</th>${head}<th scope="col">Bought</th></tr></thead>
<tbody>
${rows}
</tbody></table></div>`;
}

/** Every entry so far: sales and passes, with the teams skipped before each. */
export function salesHtml(board, data) {
  if (!board.log.length) return `<p class="empty">No nomination recorded yet.</p>`;
  const rows = board.log.map((e) => {
    const flags = [
      e.auto ? `<span class="badge placard auto" title="Recorded for an absent manager">auto</span>` : "",
      e.ok ? "" : `<span class="status failed">not applied</span>`,
      e.skipped.length ? `<span class="small muted">skipped before: ${e.skipped.map((t) => esc(t)).join(", ")}</span>` : "",
    ].filter(Boolean).join(" ");
    if (e.pass) {
      return `<tr class="pass"><td class="num">${esc(e.n)}</td><td>${teamLabel(board, e.nominator)}</td><td colspan="5" class="muted">passed</td><td>${flags}</td></tr>`;
    }
    return `<tr><td class="num">${esc(e.n)}</td><td>${teamLabel(board, e.nominator)}</td><th scope="row">${e.candidate ? candLabel(data, e.candidate) : NA_TEXT}</th>
<td class="num">${e.opening === null ? `<span class="muted">${NA_TEXT}</span>` : dollars(e.opening)}</td><td>${e.team ? teamLabel(board, e.team) : NA_TEXT}</td><td class="num strong">${dollars(e.price)}</td><td class="num">${dollars(e.min_bid)}</td><td>${flags}</td></tr>`;
  }).reverse().join("\n");
  return `<div class="table-wrap"><table class="auction-log">
<caption class="visually-hidden">Nominations, latest first</caption>
<thead><tr><th scope="col" class="num">#</th><th scope="col">Nominated by</th><th scope="col">Candidate</th><th scope="col" class="num">Opening</th><th scope="col">Sold to</th><th scope="col" class="num">Price</th><th scope="col" class="num">Min bid</th><th scope="col"><span class="visually-hidden">Notes</span></th></tr></thead>
<tbody>
${rows}
</tbody></table></div>`;
}

/**
 * The unsold candidates, highest draft-pool price first, each with its minimum
 * bid. `interactive` adds a button per row that puts the candidate on the block.
 */
export function availableHtml(board, data, { interactive = false, block = null } = {}) {
  if (!board.available.length) return `<p class="empty">Every candidate in the draft pool has been sold.</p>`;
  const counts = data.rules.parties.map((p) => `${esc(p)} ${board.available.filter((c) => c.party === p).length}`).join(", ");
  const rows = board.available.map((c, i) => `<tr${c.id === block ? ' class="current"' : ""}><td class="num">${i + 1}</td><th scope="row">${candLabel(data, c.id)}</th><td class="num">${esc(centsText(c.p, data.precision))}</td><td class="num strong">${dollars(c.min_bid)}</td>${interactive && board.next ? `<td><button type="button" class="pick-c" data-candidate="${esc(c.id)}"${c.id === block ? " disabled" : ""}>On the block</button></td>` : ""}</tr>`).join("\n");
  return `<p class="kicker">${esc(plural(board.available.length, "candidate"))} unsold (${counts}) · by draft-pool price</p>
<div class="table-wrap"><table class="available">
<caption class="visually-hidden">Unsold candidates by draft-pool price</caption>
<thead><tr><th scope="col" class="num">#</th><th scope="col">Candidate</th><th scope="col" class="num">Draft-pool price</th><th scope="col" class="num" title="The least a nominator may open at and a buyer may pay">Min bid</th>${interactive && board.next ? `<th scope="col"><span class="visually-hidden">Nominate</span></th>` : ""}</tr></thead>
<tbody>
${rows}
</tbody></table></div>`;
}

/** The draft record's errors and warnings (empty when there are none). */
export function problemsHtml(board) {
  const items = [...board.errors.map((e) => `<li>${esc(e)}</li>`), ...board.warnings.map((w) => `<li>${esc(w)}</li>`)];
  return items.length ? `<div class="warn"><p>The draft record has problems:</p><ul>${items.join("")}</ul></div>` : "";
}

/** <option>s for the candidate on the block: every unsold candidate by price, with its minimum bid. */
export function candidateOptions(board, data, selected = "") {
  return [`<option value="">Candidate…</option>`, ...board.available.map((c) =>
    `<option value="${esc(c.id)}"${c.id === selected ? " selected" : ""}>${esc(c.label ?? c.id)} (${esc(c.party)}) ${esc(centsText(c.p, data.precision))} · min ${dollars(c.min_bid)}</option>`)].join("");
}

/** <option>s for the buyer: every team, with its maximum bid on the candidate on the block. */
export function teamOptions(board, data, { candidate = "", selected = "" } = {}) {
  const bids = candidate ? new Map(bidsOn(board, data.rules, candidate).map((b) => [b.team, b])) : null;
  return [`<option value="">Sold to…</option>`, ...board.teams.map((t) => {
    const b = bids?.get(t.team);
    const tail = b ? ` · max ${dollars(b.max)}${b.reason ? ` (${MAX_BID_REASON[b.reason] ?? b.reason})` : ""}` : ` · cash ${dollars(t.cash)}`;
    return `<option value="${esc(t.team)}"${t.team === selected ? " selected" : ""}>${esc(t.name ?? t.team)} (${esc(t.team)})${esc(tail)}</option>`;
  })].join("");
}
