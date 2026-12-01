/* ============================================================================
   The Pledge Card — browser side. docs/design.md section 5.
   ----------------------------------------------------------------------------
   Zero dependencies, no build step. Loads generated/config.js (always),
   generated/pool.js and generated/state.js (when the price lock and the scorer
   have written them), lets a delegate build a ranked card, then seals it:
   a 16-byte salt from crypto.getRandomValues and a commitment from
   crypto.subtle SHA-256 over lib/pledge.js commitmentPreimage() — the SAME
   function scripts/30_resolve_ballot.mjs uses with node:crypto.

   Submitting. With Firebase enabled (config/firebase.yml), the delegate signs
   in with an email link, claims a delegate id once (First Ballot), and the
   "Submit commitment" / "Submit reveal" buttons write to the league's Realtime
   Database through ./firebase.js — the only module here that touches the
   network. The Chair pulls those into league/ (scripts/33_pull_pledges.mjs).
   With Firebase disabled or unreachable, the copy-and-paste blocks are the
   fallback: the delegate sends them to the Chair, who files them by hand
   (scripts/32_ingest_pledge.mjs). Bids never leave the page before the reveal.

   The sealed card and salt are kept in localStorage purely as a convenience,
   inside try/catch: a private window or blocked storage just means they are not
   remembered, and the page says so.

   Delegate dividends. Above the pool, each open party's hold window for a stake
   bought at this ballot, (lock_date(k), lock_date(k+1)] or "held to The Roll
   Call" on the party's final ballot, with the scheduled contests from
   CONFIG.season.events that fall in it (lib/hold_window.js, which uses the
   scorer's own lib/dividends.js holdingBallot()), and one line sizing a
   dividend from config (a sweep of every pledged delegate pays
   lot_contracts x results.delegate_payout per stake). An early contest in the
   window (calendar event `early: true`) carries an "Early state" placard, and
   the panel states the early-state bonus from config (lib/early_state.js:
   sweeping an early state pays lot_contracts x results.early_state_bonus per
   stake) and the season's cap. A contest decided before this ballot's cards
   are sealed keeps its "already decided" note, early or not.

   ?demo loads fictional ZZ candidates from demo-data.js and says so. A demo page
   never signs in or submits.
   ============================================================================ */
import {
  canonicalYaml, commitmentPreimage, commitBlock, revealBlock, validateCard, cardHints, normalisePool,
  formatFavors, toHex, MANAGER_ID,
} from "../lib/pledge.js";
import { currentBallot, formatCivil, parseCivil, compareCivil } from "../lib/calendar.js";
import { createFirebaseClient, withoutSignInParams, DEAD_SESSION_CODES } from "./firebase.js";
import { dividendWindows, sweepLine, votingEnded } from "../lib/hold_window.js";
import { EARLY_STATE_LABEL, earlyBonusOn, earlyBonusLine, dividendCapLine } from "../lib/early_state.js";

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
const DEMO_MODE = params.has("demo");
const SEALED_HISTORY = 10; // cards remembered per ballot, so an older commitment can still be revealed
const PARTY_NAMES = { D: "Democratic", R: "Republican" };
const partyName = (p) => PARTY_NAMES[p] ?? p;

/* ------------------------------------------------------------ loading */

async function optionalImport(path) {
  try {
    return await import(path);
  } catch {
    return null;
  }
}

const pick = (mod, names) => {
  if (!mod) return undefined;
  for (const n of names) if (mod[n] !== undefined) return mod[n];
  return mod.default;
};

/** Opening wealth by delegate from whatever generated/state.js carries. */
function wealthFrom(state) {
  if (!state) return {};
  const asNumber = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
  if (state.wealth && typeof state.wealth === "object") {
    return Object.fromEntries(Object.entries(state.wealth).map(([k, v]) => [k, asNumber(typeof v === "object" && v ? v.wealth ?? v.opening : v)]));
  }
  const list = state.managers ?? state.delegates;
  if (Array.isArray(list)) {
    return Object.fromEntries(list.map((m) => [m.id, asNumber(m.wealth ?? m.opening_wealth ?? m.wealth_in)]));
  }
  return {};
}

function civilNowIn(timeZone) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", {
    timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
  }).formatToParts(new Date()).map((p) => [p.type, p.value]));
  return { y: +parts.year, m: +parts.month, d: +parts.day, hh: +parts.hour, mm: +parts.minute };
}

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
};
const revealKey = (ballot, manager) => `superdelegates.reveal.b${ballot}.${manager}`;
const draftKey = (ballot) => `superdelegates.draft.b${ballot}`;

/* ------------------------------------------------------------ dom helper */

function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === "class") el.className = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (v === true) el.setAttribute(k, "");
    else el.setAttribute(k, String(v));
  }
  for (const c of children.flat()) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

/* ------------------------------------------------------------ app */

const app = {
  CONFIG: null,
  cfg: null,
  pool: null, // normalisePool output
  windows: {}, // lib/hold_window.js dividendWindows(): per party, the contests this ballot's stakes are held over
  names: new Map(),
  ballot: null, // buildBallots entry
  phase: null,
  wealth: {},
  manager: "",
  bids: [], // [{candidate, max}] — max kept as the typed string until sealed
  filter: "",
  // Firebase (identity and transport)
  fb: { enabled: false },
  user: null, // {uid, email}
  claim: null, // {id, name, at}
  onFile: { commit: null, reveal: null },
  fbDown: false,
  busy: false,
};

async function boot() {
  const configMod = await optionalImport("../generated/config.js");
  if (!configMod?.CONFIG) return fatal("generated/config.js is missing. Run `npm run bundle`.");
  app.CONFIG = configMod.CONFIG;
  app.cfg = { league: app.CONFIG.league, scoring: app.CONFIG.scoring };
  const { season } = app.CONFIG;

  let poolSrc;
  let state;
  if (DEMO_MODE) {
    const demo = await optionalImport("./demo-data.js");
    poolSrc = demo?.DEMO;
    // Demo delegates start a season, so their wealth is the configured
    // starting wealth rather than a number frozen into the demo file.
    state = demo?.DEMO && {
      ...demo.DEMO,
      wealth: Object.fromEntries(
        Object.keys(demo.DEMO.wealth).map((id) => [id, app.CONFIG.scoring.economy.starting_wealth]),
      ),
    };
  } else {
    const poolMod = await optionalImport("../generated/pool.js");
    const stateMod = await optionalImport("../generated/state.js");
    state = pick(stateMod, ["STATE", "state"]);
    poolSrc = pick(poolMod, ["POOL", "pool"]) ?? state?.pool;
  }

  const now = civilNowIn(season.timezone);
  const where = currentBallot(season.ballots, now);
  const ballotNo = poolSrc?.ballot ?? state?.ballot ?? where.ballot?.ballot ?? null;
  app.ballot = season.ballots.find((b) => b.ballot === ballotNo) ?? null;
  app.phase = DEMO_MODE ? "pledging" : where.ballot && app.ballot && where.ballot.ballot === app.ballot.ballot ? where.phase : null;
  app.wealth = wealthFrom(state);

  $("lot-size").textContent = String(app.cfg.scoring.auction.lot_contracts);
  $("tick").textContent = formatFavors(app.cfg.scoring.auction.bid_tick, app.cfg.scoring.auction.bid_tick);

  if (DEMO_MODE) banner("DEMO — fictional candidates and prices. Nothing you seal here is a real pledge.", "demo");

  // Sign-in works before the pool exists: delegates claim their seats pre-season.
  app.fb = DEMO_MODE ? { enabled: false } : createFirebaseClient({ config: app.CONFIG.firebase });
  if (app.fb.enabled) await initFirebase();

  if (!poolSrc || !app.ballot) {
    const next = where.next;
    $("ballot-line").textContent = next
      ? `No pool yet. The ${next.label} locks ${friendly(next.price_lock)} ET.`
      : "No ballot is open.";
    if (!app.fbDown) banner("The pool appears here once the price lock has run. Add ?demo to the address to try the page with fictional candidates.", "info");
    for (const id of ["who", "pool-panel", "card-panel", "seal-panel"]) $(id).hidden = true;
    return;
  }

  try {
    app.pool = normalisePool(poolSrc, app.cfg);
  } catch (e) {
    return fatal(`The pool could not be read: ${e.message}`);
  }
  for (const c of app.pool.candidates) app.names.set(c.candidate, c.name);

  const b = app.ballot;
  app.windows = dividendWindows({
    ballot: b.ballot, ballots: season.ballots, events: season.events, parties: app.pool.openParties,
    lastBallot: season.last_ballot, partyStatus: poolSrc.parties ?? poolSrc.meta?.parties ?? {},
  });
  renderDividends();
  $("ballot-line").textContent = `${b.label} · commit by ${friendly(b.commit_deadline)} · reveal ${friendly(b.commit_deadline)} to ${friendly(b.reveal_deadline)} (ET)`;
  if (!DEMO_MODE && app.phase === "revealing") banner(`Commitments for the ${b.label} are closed. If you committed, submit your reveal before ${friendly(b.reveal_deadline)} ET.`, "warn");
  if (!DEMO_MODE && app.phase === "holding") banner(`The ${b.label} is closed. The next Pledge Card opens at the next price lock.`, "warn");

  const draft = store.get(draftKey(b.ballot));
  if (draft && Array.isArray(draft.bids)) {
    app.manager = draft.manager ?? "";
    app.bids = draft.bids.filter((x) => app.names.has(x.candidate)).slice(0, app.cfg.league.cards.max_bids);
  }

  setupManager();
  $("search").addEventListener("input", (e) => { app.filter = e.target.value.trim().toLowerCase(); renderPool(); });
  $("seal").addEventListener("click", seal);
  document.querySelectorAll(".copy").forEach((btn) => btn.addEventListener("click", () => copy(btn)));
  $("submit-commit").addEventListener("click", submitCommit);
  $("submit-reveal").addEventListener("click", submitReveal);
  $("refresh-status").addEventListener("click", refreshStatus);
  render();
  if (app.fb.enabled && app.claim) refreshStatus();
}

/* ------------------------------------------------------------ sign-in (Firebase) */

const claimOpen = () => {
  const first = app.CONFIG.season.ballots[0];
  return Boolean(first) && compareCivil(civilNowIn(app.CONFIG.season.timezone), parseCivil(first.commit_deadline)) < 0;
};

async function initFirebase() {
  $("signin-panel").hidden = false;
  $("send-link").addEventListener("click", sendLink);
  $("finish-signin").addEventListener("click", () => finishSignIn($("confirm-email").value));
  $("sign-out").addEventListener("click", signOut);
  $("claim-btn").addEventListener("click", claimSeat);
  $("email").value = app.fb.rememberedEmail() ?? "";

  if (app.fb.isSignInLink(location.href) && app.fb.rememberedEmail()) await finishSignIn(app.fb.rememberedEmail());
  app.user = app.fb.currentUser();
  if (app.user && !app.claim) await loadClaim();
  renderSignIn();
}

async function sendLink() {
  signinError(null);
  const continueUrl = app.CONFIG.firebase.auth?.continue_url ?? withoutSignInParams(location.href);
  $("send-link").disabled = true;
  try {
    const { email } = await app.fb.sendSignInLink($("email").value, continueUrl);
    $("signin-sent").textContent = `Sent. Open the link in the email to ${email} on this device to finish signing in. ` +
      "It may take a minute, and may land in spam.";
    $("signin-sent").hidden = false;
  } catch (e) {
    handleFirebaseError(e, signinError);
  } finally {
    $("send-link").disabled = false;
  }
}

async function finishSignIn(email) {
  signinError(null);
  try {
    await app.fb.completeSignIn(location.href, email);
    history.replaceState(null, "", withoutSignInParams(location.href));
    app.user = app.fb.currentUser();
    await loadClaim();
  } catch (e) {
    if (e.code === "INVALID_OOB_CODE" || e.code === "EXPIRED_OOB_CODE") history.replaceState(null, "", withoutSignInParams(location.href));
    handleFirebaseError(e, signinError);
  }
  renderSignIn();
  if (app.pool) {
    setupManager();
    render();
    if (app.claim) refreshStatus();
  }
}

function signOut() {
  app.fb.signOut();
  app.user = null;
  app.claim = null;
  app.onFile = { commit: null, reveal: null };
  renderSignIn();
  if (app.pool) {
    setupManager();
    render();
  }
}

async function loadClaim() {
  try {
    app.claim = await app.fb.getClaim();
    app.fbDown = false;
  } catch (e) {
    handleFirebaseError(e, signinError);
  }
}

async function claimSeat() {
  signinError(null);
  $("claim-btn").disabled = true;
  try {
    app.claim = await app.fb.claimSeat({ id: $("claim-id").value, name: $("claim-name").value });
  } catch (e) {
    handleFirebaseError(e, signinError);
  } finally {
    $("claim-btn").disabled = false;
  }
  renderSignIn();
  if (app.pool) {
    setupManager();
    render();
    if (app.claim) refreshStatus();
  }
}

function renderSignIn() {
  if (!app.fb.enabled) return;
  const signedIn = Boolean(app.user);
  const awaitingEmail = !signedIn && app.fb.isSignInLink(location.href) && !app.fb.rememberedEmail();
  $("signin-out").hidden = signedIn || awaitingEmail;
  $("signin-confirm").hidden = signedIn || !awaitingEmail;
  $("signin-in").hidden = !signedIn;
  if (signedIn) $("signed-email").textContent = app.user.email ?? "this device";
  $("claim").hidden = !(signedIn && !app.claim && claimOpen() && !app.fbDown);
  let seat = "";
  if (signedIn && app.claim) seat = `Your seat: ${app.claim.id} (${app.claim.name}), claimed ${serverTime(app.claim.at)}.`;
  else if (signedIn && app.fbDown) seat = "Your seat could not be loaded: the league server is unreachable.";
  else if (signedIn && claimOpen()) seat = "No seat claimed yet. Claim one below.";
  else if (signedIn) seat = "This sign-in has no delegate seat, and seats can only be claimed before the First Ballot's commit deadline. Ask the Chair.";
  $("seat").textContent = seat;
}

/** Route a client error: unreachable -> fallback banner; signed out -> show sign-in; else show the message. */
function handleFirebaseError(e, show) {
  if (e?.network) {
    app.fbDown = true;
    banner("Could not reach the league server. Your card still seals on this device: copy the blocks below and send them to the Chair, who files them by hand.", "warn");
    return;
  }
  if (e?.code === "SIGNED_OUT" || DEAD_SESSION_CODES.includes(e?.code)) {
    app.user = null;
    app.claim = null;
  }
  show(e?.message ?? String(e));
}

function signinError(message) {
  $("signin-error").textContent = message ?? "";
  $("signin-error").hidden = !message;
}

function submitError(message) {
  $("submit-error").textContent = message ?? "";
  $("submit-error").hidden = !message;
}

/** A Firebase server timestamp in league time. */
function serverTime(ms) {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return "at an unknown time";
  const text = new Intl.DateTimeFormat("en-US", {
    timeZone: app.CONFIG.season.timezone, weekday: "short", month: "short", day: "numeric",
    hour: "numeric", minute: "2-digit", second: "2-digit",
  }).format(new Date(ms));
  return `${text} ET`;
}

/* ------------------------------------------------------------ manager */

let managerWired = false;

function setupManager() {
  const sel = $("manager");
  const sync = () => {
    if (app.claim) return;
    const isNew = sel.value === "__new";
    $("new-id-field").hidden = !isNew;
    app.manager = isNew ? $("new-id").value.trim() : sel.value;
    render();
  };
  if (!managerWired) {
    sel.addEventListener("change", sync);
    $("new-id").addEventListener("input", sync);
    managerWired = true;
  }

  // Signed in with a seat: the delegate id is the claimed one, and fixed.
  if (app.claim) {
    sel.replaceChildren(h("option", { value: app.claim.id }, `${app.claim.id} (${app.claim.name})`));
    sel.value = app.claim.id;
    sel.disabled = true;
    $("new-id-field").hidden = true;
    app.manager = app.claim.id;
    return;
  }
  sel.disabled = false;
  const ids = Object.keys(app.wealth).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  sel.replaceChildren(
    h("option", { value: "" }, "Choose your delegate id"),
    ...ids.map((id) => h("option", { value: id }, id)),
    h("option", { value: "__new" }, ids.length ? "Someone else (new delegate)" : "Enter your delegate id"),
  );
  if (app.manager && ids.includes(app.manager)) sel.value = app.manager;
  else if (app.manager) {
    sel.value = "__new";
    $("new-id").value = app.manager;
  }
  const isNew = sel.value === "__new";
  $("new-id-field").hidden = !isNew;
  app.manager = isNew ? $("new-id").value.trim() : sel.value;
}

function wealthOf(id) {
  if (!id) return undefined;
  if (Object.prototype.hasOwnProperty.call(app.wealth, id)) return app.wealth[id];
  // A new delegate on the First Ballot starts with the starting wealth.
  return app.ballot.ballot === 1 ? app.cfg.scoring.economy.starting_wealth : undefined;
}

/* ------------------------------------------------------------ rendering */

const tick = () => app.cfg.scoring.auction.bid_tick;
const fav = (x) => formatFavors(x, tick());
const cents = (p) => `${(Math.round(p * 1000) / 10).toFixed(1)}¢`;

function render() {
  const w = wealthOf(app.manager);
  $("wealth").textContent = typeof w === "number" ? fav(w) : app.manager ? "not known yet" : "—";
  renderPool();
  renderCard();
  renderSaved();
  renderSubmit();
  store.set(draftKey(app.ballot.ballot), { manager: app.manager, bids: app.bids });
}

function renderPool() {
  const onCard = new Set(app.bids.map((b) => b.candidate));
  const full = app.bids.length >= app.cfg.league.cards.max_bids;
  const rows = app.pool.candidates
    .filter((c) => !app.filter || c.candidate.toLowerCase().includes(app.filter) || String(c.name).toLowerCase().includes(app.filter))
    .sort((a, b) => (a.party === b.party ? b.p_lock - a.p_lock : app.pool.openParties.indexOf(a.party) - app.pool.openParties.indexOf(b.party)));
  $("pool").replaceChildren(...rows.map((c) => h("li", { class: "pool-row" },
    h("span", { class: `placard party party-${c.party}` }, c.party),
    h("span", { class: "who" }, h("strong", {}, c.name), h("small", {}, `${c.candidate} · ${dividendHint(c.party)}`)),
    h("span", { class: "num", title: "Lock price per contract" }, cents(c.p_lock)),
    h("span", { class: "num reserve", title: "Reserve: the lowest bid allowed" }, fav(c.reserve)),
    c.lots > 1 ? h("span", { class: "lots", title: `${c.lots} identical stakes on offer; you may win one` }, `×${c.lots}`) : h("span", { class: "lots" }),
    h("button", {
      type: "button", class: "add", disabled: onCard.has(c.candidate) || full,
      "aria-label": `Add ${c.name} to your card`,
      onclick: () => {
        app.bids.push({ candidate: c.candidate, max: c.reserve.toFixed(decimals()) });
        render();
      },
    }, onCard.has(c.candidate) ? "On card" : "Add"),
  )));
}

/* ------------------------------------------------------------ delegate dividends */

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

/** An early contest pays the early-state bonus (when config pays one). */
const isEarly = (e) => e.early === true && earlyBonusOn(app.cfg.scoring);

/** The pool row's short note: how many scheduled contests still to come this ballot's stake is held over. */
function dividendHint(party) {
  const w = app.windows[party];
  if (!w?.window) return "";
  // A contest decided before this ballot's cards are sealed is not still to come.
  const ahead = w.contests.filter((e) => !e.decided);
  const early = ahead.filter(isEarly).length;
  const n = ahead.length ? `${plural(ahead.length, "contest", "contests")}${early ? `, ${early} early` : ""}` : "no contest";
  return w.window.to_roll_call ? `held to The Roll Call · ${n}` : `${n} this window`;
}

/** Per party: the hold window of a stake bought now, and the scheduled contests that pay it. */
function renderDividends() {
  const parties = Object.keys(app.windows);
  $("dividends").hidden = parties.length === 0;
  if (!parties.length) return;
  $("sweep-line").textContent = `Every primary and caucus pays the stakes held over it. ${sweepLine(app.cfg)}`;
  // The early-state bonus, from config, when an early contest is in a window
  // (or, undated, may fall in one).
  const early = parties.some((p) => app.windows[p].contests.some(isEarly) || app.windows[p].undated.some(isEarly));
  $("early-line").hidden = !early;
  $("early-line").textContent = early ? `${earlyBonusLine(app.cfg)} ${dividendCapLine(app.cfg)}` : "";
  $("windows").replaceChildren(...parties.map((p) => {
    const w = app.windows[p];
    const span = !w.window ? "This ballot is not on the calendar."
      : w.window.to_roll_call
        ? `${partyName(p)} stakes from this ballot are held to The Roll Call: every ${partyName(p)} contest after the lock on ${friendly(w.window.from)} pays them.`
        : `${partyName(p)} stakes from this ballot are held from the lock on ${friendly(w.window.from)} through the lock on ${friendly(w.window.to)}.`;
    const list = w.contests.length
      ? h("ul", { class: "contests" }, ...w.contests.map((e) => h("li", {},
        h("time", { datetime: votingEnded(e) }, friendly(votingEnded(e))), " ",
        isEarly(e) ? h("span", { class: "placard early" }, EARLY_STATE_LABEL) : null, isEarly(e) ? " " : null, e.label,
        e.party === null ? h("span", { class: "muted" }, " (both parties)") : null,
        e.status && e.status !== "confirmed" ? h("span", { class: "muted" }, ` (date ${e.status})`) : null,
        e.decided ? h("span", { class: "muted" }, " (already decided: results before this ballot closed)") : null)))
      : h("p", { class: "none" }, `No scheduled ${partyName(p)} contest falls in this window.`);
    // An undated early contest (a tbd date) keeps its placard too.
    const undated = w.undated.length
      ? h("p", { class: "none" }, "Date not set yet, so it may fall here: ",
        ...w.undated.flatMap((e, i) => [i ? "; " : null, isEarly(e) ? h("span", { class: "placard early" }, EARLY_STATE_LABEL) : null, isEarly(e) ? " " : null, e.label]), ".")
      : null;
    return h("li", { class: "window" },
      h("span", { class: `placard party party-${p}` }, p),
      h("div", {}, h("p", { class: "span" }, span), list, undated));
  }));
}

const decimals = () => {
  const s = String(tick());
  return s.includes(".") ? s.length - s.indexOf(".") - 1 : 0;
};

/** The card as lib/pledge.js sees it; unparseable amounts become NaN and fail shape checks. */
function currentCard() {
  return {
    ballot: app.ballot.ballot,
    manager: app.manager,
    bids: app.bids.map((b) => ({ candidate: b.candidate, max: Number(b.max) })),
  };
}

function bidProblems() {
  const card = currentCard();
  const bad = new Map();
  card.bids.forEach((b, i) => {
    if (!Number.isFinite(b.max) || b.max <= 0) bad.set(i + 1, "enter an amount in Favors");
  });
  const v = validateCard({ ...card, bids: card.bids.map((b) => ({ ...b, max: Number.isFinite(b.max) && b.max > 0 ? b.max : 0 })) },
    { pool: app.pool, ballot: card.ballot, manager: card.manager, ...app.cfg });
  for (const d of v.dropped) if (!bad.has(d.rank)) bad.set(d.rank, d.reason);
  return bad;
}

function renderCard() {
  const n = app.bids.length;
  const max = app.cfg.league.cards.max_bids;
  $("count").textContent = `${n} of ${max}`;
  $("card-empty").hidden = n > 0;
  const problems = bidProblems();
  const step = tick();

  $("card").replaceChildren(...app.bids.map((b, i) => {
    const c = app.pool.candidates.find((x) => x.candidate === b.candidate);
    const problem = problems.get(i + 1);
    const input = h("input", {
      type: "number", inputmode: "decimal", step, min: c.reserve, value: b.max, class: problem ? "bad" : "",
      "aria-label": `Your maximum bid for ${c.name}, in Favors`,
    });
    input.addEventListener("input", () => { app.bids[i].max = input.value; renderCardStatus(); });
    input.addEventListener("change", () => render());
    const move = (d) => {
      const j = i + d;
      if (j < 0 || j >= app.bids.length) return;
      [app.bids[i], app.bids[j]] = [app.bids[j], app.bids[i]];
      render();
    };
    return h("li", { class: "entry" },
      h("span", { class: "rank" }, String(i + 1)),
      h("span", { class: `placard party party-${c.party}` }, c.party),
      h("span", { class: "who" }, h("strong", {}, c.name), h("small", {}, `reserve ${fav(c.reserve)}`)),
      h("label", { class: "amount" }, h("span", { class: "f" }, "ƒ"), input),
      h("span", { class: "moves" },
        h("button", { type: "button", "aria-label": "Move up", disabled: i === 0, onclick: () => move(-1) }, "↑"),
        h("button", { type: "button", "aria-label": "Move down", disabled: i === n - 1, onclick: () => move(1) }, "↓"),
        h("button", { type: "button", "aria-label": `Remove ${c.name}`, onclick: () => { app.bids.splice(i, 1); render(); } }, "✕")),
      h("p", { class: "problem", hidden: !problem }, problem ?? ""),
    );
  }));
  renderCardStatus();
}

/** Problems and hints, refreshed on every keystroke without rebuilding the inputs. */
function renderCardStatus() {
  const problems = bidProblems();
  document.querySelectorAll("#card .entry").forEach((li, i) => {
    const p = problems.get(i + 1);
    li.querySelector(".problem").hidden = !p;
    li.querySelector(".problem").textContent = p ?? "";
    li.querySelector("input").classList.toggle("bad", Boolean(p));
  });
  const card = currentCard();
  const usable = { ...card, bids: card.bids.filter((b, i) => !problems.has(i + 1)) };
  const hints = MANAGER_ID.test(app.manager)
    ? cardHints(usable, { pool: app.pool, wealth: wealthOf(app.manager), ...app.cfg })
    : [{ level: "warn", message: "Choose your delegate id first." }];
  $("hints").replaceChildren(...hints.map((x) => h("li", { class: x.level }, x.message)));

  const sealable = MANAGER_ID.test(app.manager) && problems.size === 0 && app.bids.length <= app.cfg.league.cards.max_bids;
  $("seal").disabled = !sealable;
}

/* ------------------------------------------------------------ sealing */

/** What this device remembers for (ballot, manager): the latest sealed card plus a short history. */
function sealedRecord(manager = app.manager) {
  if (!app.ballot || !MANAGER_ID.test(manager ?? "") || DEMO_MODE) return null;
  return store.get(revealKey(app.ballot.ballot, manager));
}

/** The remembered card behind `commitment`, latest first. */
function findSealed(commitment, manager = app.manager) {
  const s = sealedRecord(manager);
  if (!s || !commitment) return null;
  return [s, ...(s.history ?? [])].find((x) => x.commitment === commitment && x.card && x.salt) ?? null;
}

async function seal() {
  $("seal-error").hidden = true;
  try {
    if (!globalThis.crypto?.subtle || !globalThis.crypto?.getRandomValues)
      throw new Error("This browser cannot seal a card here: Web Crypto needs a secure (https) page.");
    const card = currentCard();
    const canonical = canonicalYaml(card); // throws with a readable message if anything is off
    const salt = toHex(crypto.getRandomValues(new Uint8Array(16)));
    const preimage = commitmentPreimage(card, salt);
    const commitment = toHex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(preimage)));
    const b = app.ballot;
    const commitText = commitBlock({
      ballot: b.ballot, manager: card.manager, commitment,
      note: `Superdelegates Pledge Card commitment. Submit before ${b.commit_deadline} ET.`,
    });
    const revealText = revealBlock(card, salt, `Superdelegates Pledge Card reveal. KEEP PRIVATE until ${b.commit_deadline} ET; submit before ${b.reveal_deadline} ET.`);
    $("commit-text").textContent = commitText;
    $("reveal-text").textContent = revealText;
    const online = app.fb.enabled && app.claim && !app.fbDown;
    $("commit-where").textContent = online
      ? `Press “Submit commitment” above. If the league server cannot be reached, send this block to the Chair before ${friendly(b.commit_deadline)} ET.`
      : `Send this block to the Chair before ${friendly(b.commit_deadline)} ET; the Chair files it for you.`;
    $("reveal-where").textContent = online
      ? `After ${friendly(b.commit_deadline)} ET, press “Submit reveal” above (before ${friendly(b.reveal_deadline)} ET). Never share it earlier.`
      : `Send it to the Chair between ${friendly(b.commit_deadline)} and ${friendly(b.reveal_deadline)} ET. Never earlier: an early reveal is rejected.`;
    $("blocks").hidden = false;
    let saved = false;
    if (!DEMO_MODE) {
      const prev = store.get(revealKey(b.ballot, card.manager));
      const entry = { commitment, card: canonical, salt, sealed_at: formatCivil(civilNowIn(app.CONFIG.season.timezone)) };
      const history = prev ? [{ commitment: prev.commitment, card: prev.card, salt: prev.salt, sealed_at: prev.sealed_at }, ...(prev.history ?? [])]
        .filter((x) => x.card && x.salt).slice(0, SEALED_HISTORY) : [];
      saved = store.set(revealKey(b.ballot, card.manager), { reveal: revealText, ...entry, history });
      if (!saved) banner("This browser would not save the reveal. Copy it somewhere safe now — without it your card counts as empty.", "warn");
    }
    renderSaved();
    renderSubmit();
    $("blocks").scrollIntoView({ behavior: "smooth", block: "start" });
  } catch (e) {
    $("seal-error").textContent = e.message;
    $("seal-error").hidden = false;
  }
}

function renderSaved() {
  const s = sealedRecord();
  $("saved").hidden = !s;
  if (!s) return;
  $("saved-text").textContent = s.reveal;
  $("saved-note").textContent = `Sealed ${s.sealed_at ?? ""} ET, commitment ${String(s.commitment).slice(0, 12)}…. ` +
    "This is the reveal for the LAST card you sealed on this device. Submit the one that matches the commitment on file.";
}

/* ------------------------------------------------------------ submitting (Firebase) */

function renderSubmit() {
  const on = Boolean(app.fb.enabled && app.user && app.claim && app.ballot && !DEMO_MODE);
  $("submit").hidden = !on;
  if (!on) return;
  const b = app.ballot;
  const latest = sealedRecord();
  const commit = app.onFile.commit;
  const reveal = app.onFile.reveal;
  const behind = commit ? findSealed(commit.commitment) : null;

  $("submit-commit").hidden = app.phase !== "pledging";
  $("submit-commit").disabled = app.busy || !latest || app.fbDown || (commit && latest && commit.commitment === latest.commitment);
  $("submit-reveal").hidden = app.phase !== "revealing";
  $("submit-reveal").disabled = app.busy || !behind || app.fbDown;

  const lines = [];
  const add = (level, message) => lines.push(h("li", { class: level }, message));
  if (app.fbDown) add("warn", "The league server is unreachable right now. Use the blocks below and send them to the Chair, or try again later.");
  if (commit) {
    add("info", `Commitment on file: ${String(commit.commitment).slice(0, 12)}…, received ${serverTime(commit.at)} (server time).`);
    if (latest && latest.commitment === commit.commitment) add("info", "It matches the card you last sealed on this device.");
    else if (behind) add("warn", "It matches an EARLIER card sealed on this device, not your latest. Submit again to replace it, or leave it to keep the earlier card.");
    else add("warn", "It does not match any card sealed on this device. If you sealed it elsewhere, reveal from that device; otherwise seal and submit again before the deadline.");
  } else if (app.phase === "pledging") {
    add("warn", latest ? "Your sealed card has not been submitted yet. Press “Submit commitment”." : `No commitment on file yet. Build and seal your card, then submit it before ${friendly(b.commit_deadline)} ET.`);
  } else {
    add("warn", "No commitment on file for this ballot: it counts as an empty card.");
  }
  if (app.phase === "pledging" && commit) add("info", `Reveals open at ${friendly(b.commit_deadline)} ET. Come back then and press “Submit reveal”.`);
  if (app.phase !== "pledging") {
    if (reveal) add("info", `Reveal on file, received ${serverTime(reveal.at)} (server time).`);
    else if (app.phase === "revealing" && commit) {
      add("warn", behind
        ? `No reveal on file yet. Press “Submit reveal” before ${friendly(b.reveal_deadline)} ET, or your card counts as empty.`
        : "This device does not hold the card behind your commitment. Reveal from the device you sealed it on, or send its reveal block to the Chair.");
    }
  }
  $("status").replaceChildren(...lines);
}

async function refreshStatus() {
  if (!app.fb.enabled || !app.claim || !app.ballot) return;
  submitError(null);
  try {
    app.onFile.commit = await app.fb.getCommit(app.ballot.ballot);
    app.onFile.reveal = app.phase === "pledging" ? null : await app.fb.getReveal(app.ballot.ballot);
    app.fbDown = false;
  } catch (e) {
    handleFirebaseError(e, submitError);
  }
  renderSubmit();
}

async function submitCommit() {
  const s = sealedRecord();
  if (!s) return;
  submitError(null);
  app.busy = true;
  renderSubmit();
  try {
    app.onFile.commit = await app.fb.submitCommit(app.ballot.ballot, { manager: app.claim.id, commitment: s.commitment });
    app.fbDown = false;
  } catch (e) {
    handleFirebaseError(e, submitError);
  } finally {
    app.busy = false;
    renderSubmit();
  }
}

async function submitReveal() {
  const s = findSealed(app.onFile.commit?.commitment);
  if (!s) return;
  submitError(null);
  app.busy = true;
  renderSubmit();
  try {
    app.onFile.reveal = await app.fb.submitReveal(app.ballot.ballot, { manager: app.claim.id, card: s.card, salt: s.salt });
    app.fbDown = false;
  } catch (e) {
    handleFirebaseError(e, submitError);
  } finally {
    app.busy = false;
    renderSubmit();
  }
}

/* ------------------------------------------------------------ bits */

async function copy(btn) {
  const text = $(btn.dataset.copy).textContent;
  try {
    await navigator.clipboard.writeText(text);
    btn.textContent = "Copied";
  } catch {
    const range = document.createRange();
    range.selectNodeContents($(btn.dataset.copy));
    getSelection().removeAllRanges();
    getSelection().addRange(range);
    btn.textContent = "Selected — copy it";
  }
  setTimeout(() => { btn.textContent = "Copy"; }, 2000);
}

function friendly(civil) {
  const [d, t] = String(civil).split("T");
  const [y, m, day] = d.split("-").map(Number);
  const date = new Date(Date.UTC(y, m - 1, day));
  const label = date.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" });
  return t ? `${label} ${t}` : label;
}

function banner(text, kind) {
  const el = $("banner");
  el.textContent = text;
  el.className = `banner ${kind}`;
  el.hidden = false;
}

function fatal(message) {
  $("ballot-line").textContent = "The Pledge Card could not load.";
  banner(message, "warn");
  for (const id of ["who", "pool-panel", "card-panel", "seal-panel"]) $(id).hidden = true;
}

boot();
