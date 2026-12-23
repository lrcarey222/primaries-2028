/* ============================================================================
   The auction board's script (site/draft.html) — docs/design.md section 5.
   ----------------------------------------------------------------------------
   The Chair runs the pre-season nomination auction on this page. It is the
   site's one script: scripts/21_build_site.mjs inlines it, with the lib/
   modules it imports, into site/draft.html together with the board's data
   (the sealed draft pool with each candidate's minimum bid, the team
   register, the roster rules and the budget from config, the committed
   league/draft.yml), so the page works opened straight from disk. It makes
   no request.

   What it does:
     - shows whose nomination it is (the snake order, skips derived), each
       team's cash, roster count, missing party and maximum bid, the unsold
       candidates by price with their minimum bids, and every entry so far;
     - records a SALE (candidate, opening bid, buyer, price), a PASS, or the
       absent-manager nomination, each checked live with lib/auction_draft.js
       replayDraft (through lib/auction_board.js checkEntry) before it is
       accepted: an illegal entry cannot be recorded;
     - UNDOES the last entry;
     - keeps the entries in this browser (localStorage) so a reload loses
       nothing, and EXPORTS league/draft.yml in its canonical text
       (lib/auction_draft.js renderDraftLog) for the Chair to check with
       `npm run draft -- --import <file>` and commit.
   Every figure comes from the embedded data; nothing is typed here.
   ============================================================================ */
import { emptyDraft } from "../lib/auction_draft.js";
import {
  boardFor, nextEntry, checkEntry, appendEntry, undoEntry, exportText, bidsOn, dollars, MAX_BID_REASON,
  statusHtml, orderHtml, teamsHtml, salesHtml, availableHtml, problemsHtml, candidateOptions, teamOptions,
} from "../lib/auction_board.js";

const $ = (id) => document.getElementById(id);
const COPIED_MS = 2000;

/* ------------------------------------------------------------ storage */

const store = {
  get(key) {
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  },
  set(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
      return true;
    } catch {
      return false;
    }
  },
  remove(key) {
    try {
      localStorage.removeItem(key);
    } catch {
      /* nothing stored */
    }
  },
};

/* ------------------------------------------------------------ state */

const DATA = JSON.parse($("auction-data").textContent);
const COMMITTED = DATA.draft ?? emptyDraft();
const committedEntries = () => COMMITTED.nominations ?? [];
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const app = {
  draft: COMMITTED,
  board: null,
  block: "", // the candidate on the block
  setAside: false, // a saved copy that does not extend the committed record
  saved: true,
  url: null, // the current download link's object URL
};

/**
 * Where the board starts: this browser's saved entries when they extend the
 * committed league/draft.yml (the Chair was mid-draft), else the committed
 * record itself.
 */
function startingDraft() {
  const saved = store.get(DATA.storageKey);
  const base = committedEntries();
  if (!saved || !Array.isArray(saved.nominations)) return { draft: COMMITTED, setAside: false };
  const extends_ = saved.nominations.length >= base.length && base.every((e, i) => same(e, saved.nominations[i]));
  if (!extends_) return { draft: COMMITTED, setAside: true };
  return { draft: { ...COMMITTED, nominations: saved.nominations, held_on: saved.held_on ?? COMMITTED.held_on ?? null }, setAside: false };
}

function save() {
  app.saved = store.set(DATA.storageKey, { nominations: app.draft.nominations ?? [], held_on: app.draft.held_on ?? null });
  app.setAside = false;
}

/* ------------------------------------------------------------ the form */

function form() {
  return {
    candidate: $("ab-candidate").value,
    opening: $("ab-opening").value,
    team: $("ab-team").value,
    price: $("ab-price").value,
    auto: $("ab-auto").checked,
  };
}

function clearForm() {
  app.block = "";
  $("ab-opening").value = "";
  $("ab-price").value = "";
  $("ab-team").value = "";
  $("ab-auto").checked = false;
}

const li = (cls, text) => {
  const el = document.createElement("li");
  el.className = cls;
  el.textContent = text;
  return el;
};

/** The live check under the form: what is wrong with the entry as typed, or that it is legal. */
function check() {
  const board = app.board;
  const out = [];
  const f = form();
  let ok = false;
  if (!board.next) {
    out.push(li("info", "The draft has ended. Export league/draft.yml below, or undo the last entry to reopen it."));
  } else if (!f.candidate && !f.price && !f.team) {
    out.push(li("info", `${nameOf(board.next.nominator)} names a candidate: choose one above or press "On the block" in Available.`));
  } else {
    const entry = nextEntry(board, { ...f, pass: false });
    const r = checkEntry(DATA, app.draft, entry);
    for (const p of r.problems) out.push(li("bad", p));
    for (const a of r.after) out.push(li("warn", a));
    ok = r.ok;
    if (ok) out.push(li("info", `Legal: ${labelOf(entry.candidate)} to ${nameOf(entry.team)} for ${dollars(entry.price)}.`));
  }
  if (board.next && f.candidate) {
    const c = board.available.find((x) => x.id === f.candidate);
    const bids = bidsOn(board, DATA.rules, f.candidate);
    const nominator = bids.find((b) => b.team === board.next.nominator);
    if (c && nominator) out.push(li("info", `Minimum bid ${dollars(c.min_bid)}. ${nameOf(nominator.team)} may open at up to ${dollars(nominator.max)}${nominator.reason ? ` (${MAX_BID_REASON[nominator.reason]})` : ""}.`));
    const buyer = bids.find((b) => b.team === f.team);
    if (buyer && buyer.team !== nominator?.team) {
      out.push(li("info", `${nameOf(buyer.team)} may bid up to ${dollars(buyer.max)}${buyer.reason ? ` (${MAX_BID_REASON[buyer.reason]})` : buyer.set_aside ? `: its cash less ${dollars(buyer.set_aside)} set aside for the party it would still lack` : ""}.`));
    }
  }
  $("ab-check").replaceChildren(...out);
  $("ab-sell").disabled = !ok;
}

const nameOf = (team) => app.board.teams.find((t) => t.team === team)?.name ?? team;
const labelOf = (id) => DATA.pool.find((c) => c.id === id)?.label ?? id;

/* ------------------------------------------------------------ rendering */

function render() {
  const board = boardFor(DATA, app.draft);
  app.board = board;
  if (app.block && !board.available.some((c) => c.id === app.block)) app.block = "";
  $("ab-problems").innerHTML = problemsHtml(board);
  $("ab-status").innerHTML = statusHtml(board, DATA);
  $("ab-order").innerHTML = orderHtml(board);
  $("ab-teams").innerHTML = teamsHtml(board, DATA, { block: app.block || null });
  $("ab-sales").innerHTML = salesHtml(board, DATA);
  $("ab-available").innerHTML = availableHtml(board, DATA, { interactive: true, block: app.block || null });
  $("ab-candidate").innerHTML = candidateOptions(board, DATA, app.block);
  const team = $("ab-team").value;
  $("ab-team").innerHTML = teamOptions(board, DATA, { candidate: app.block, selected: team });
  const c = board.available.find((x) => x.id === app.block);
  $("ab-opening").placeholder = c ? `min ${dollars(c.min_bid)}` : "";
  $("ab-price").placeholder = c ? `min ${dollars(c.min_bid)}` : "";
  const open = Boolean(board.next);
  for (const id of ["ab-candidate", "ab-opening", "ab-team", "ab-price", "ab-auto", "ab-auto-fill"]) $(id).disabled = !open;
  $("ab-pass").disabled = !open || board.next.must_nominate;
  $("ab-pass").title = open && board.next.must_nominate ? `${nameOf(board.next.nominator)} lacks a party and may not pass` : "";
  $("ab-undo").disabled = !(app.draft.nominations ?? []).length;
  check();
  renderExport();
}

function renderExport() {
  const text = exportText(app.draft);
  $("ab-yaml").textContent = text;
  if (app.url) URL.revokeObjectURL(app.url);
  app.url = URL.createObjectURL(new Blob([text], { type: "text/yaml" }));
  $("ab-download").href = app.url;
  $("ab-held").value = app.draft.held_on ?? "";
  const extra = (app.draft.nominations ?? []).length - committedEntries().length;
  const same_ = extra === 0 && same(app.draft.nominations ?? [], committedEntries());
  const parts = [];
  if (app.setAside) parts.push("This browser held entries that do not match the committed league/draft.yml; the board shows the committed record, and the first new entry replaces them.");
  parts.push(same_ ? "The board matches the committed league/draft.yml." : `This browser holds ${(app.draft.nominations ?? []).length} entries (the committed league/draft.yml has ${committedEntries().length}): export and commit them.`);
  if (!app.saved) parts.push("This browser would not store the entries: export them before you leave the page.");
  $("ab-storage").textContent = parts.join(" ");
}

/* ------------------------------------------------------------ actions */

function record(entry) {
  const r = checkEntry(DATA, app.draft, entry);
  if (!r.ok) {
    $("ab-check").replaceChildren(...r.problems.map((p) => li("bad", p)));
    return false;
  }
  app.draft = appendEntry(app.draft, entry);
  save();
  clearForm();
  render();
  $("ab-candidate").focus();
  return true;
}

function sell(e) {
  e.preventDefault();
  if (!app.board.next) return;
  record(nextEntry(app.board, { ...form(), pass: false }));
}

function pass() {
  if (!app.board.next) return;
  record(nextEntry(app.board, { pass: true, auto: $("ab-auto").checked }));
}

/** The absent-manager rule's nomination, filled in (it opens at the minimum bid and the nominator buys at it unless the room bids). */
function autoFill() {
  const nx = app.board.next;
  if (!nx) return;
  $("ab-auto").checked = true;
  if (!nx.auto) {
    $("ab-check").replaceChildren(li("info", `${nameOf(nx.nominator)} holds each party, so for an absent manager the rule passes: press "Record a pass".`));
    return;
  }
  app.block = nx.auto.candidate;
  render();
  $("ab-opening").value = String(nx.auto.opening);
  $("ab-team").value = nx.nominator;
  $("ab-price").value = String(nx.auto.opening);
  check();
}

function undo() {
  if (!(app.draft.nominations ?? []).length) return;
  app.draft = undoEntry(app.draft);
  save();
  render();
}

function discard() {
  if (!confirm("Discard every entry this browser holds and go back to the committed league/draft.yml?")) return;
  store.remove(DATA.storageKey);
  app.draft = COMMITTED;
  app.setAside = false;
  clearForm();
  render();
}

async function copy() {
  const btn = $("ab-copy");
  const label = btn.textContent;
  try {
    await navigator.clipboard.writeText($("ab-yaml").textContent);
    btn.textContent = "Copied";
  } catch {
    const range = document.createRange();
    range.selectNodeContents($("ab-yaml"));
    getSelection().removeAllRanges();
    getSelection().addRange(range);
    btn.textContent = "Selected: copy it";
  }
  setTimeout(() => { btn.textContent = label; }, COPIED_MS);
}

/* ------------------------------------------------------------ boot */

function boot() {
  if (DATA.frozen) return;
  const start = startingDraft();
  app.draft = start.draft;
  app.setAside = start.setAside;
  $("ab-form").hidden = false;
  $("ab-export").hidden = false;
  $("ab-form").addEventListener("submit", sell);
  $("ab-pass").addEventListener("click", pass);
  $("ab-auto-fill").addEventListener("click", autoFill);
  $("ab-undo").addEventListener("click", undo);
  $("ab-discard").addEventListener("click", discard);
  $("ab-copy").addEventListener("click", copy);
  $("ab-candidate").addEventListener("change", (e) => { app.block = e.target.value; render(); });
  for (const id of ["ab-opening", "ab-team", "ab-price", "ab-auto"]) $(id).addEventListener(id === "ab-team" || id === "ab-auto" ? "change" : "input", check);
  $("ab-held").addEventListener("change", (e) => {
    app.draft = { ...app.draft, held_on: e.target.value || null };
    save();
    renderExport();
  });
  $("ab-available").addEventListener("click", (e) => {
    const btn = e.target.closest("button.pick-c");
    if (!btn) return;
    app.block = btn.dataset.candidate;
    render();
    $("ab-opening").focus();
  });
  render();
}

boot();
