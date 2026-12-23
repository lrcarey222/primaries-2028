/* ============================================================================
   My Team — browser side. docs/design.md sections 6, 8, 9, 15 and 16.
   ----------------------------------------------------------------------------
   Zero dependencies, no build step. Loads generated/config.js (always),
   generated/state.js and generated/pool.js (when the scorer and the price lock
   have written them), and shows one team: its roster (up to
   league.roster.max candidates, at least league.roster.min_per_party of each
   party, no slots) with each candidate's price and last week's points, its
   FAAB balance (the draft money it did not spend, plus or minus waivers and
   trades), record and this week's matchup. During the claim window (from the
   weekly lock to the Friday claim deadline) the manager:

     - builds a blind FAAB waiver claim list (add, an optional drop, bid, in
       priority order) with live hints from lib/waivers.js; every free agent
       shows its MINIMUM BID at the latest lock, and the page warns about a
       bid below it and a claim with no drop when the roster is full (model.js
       buildClaims): the lock that runs the claim decides, on its own minimum
       bid and the roster after that lock's trades;
     - submits the list; the last submission before the deadline counts, and
       the page shows the server's time and whether what is on file matches
       the screen;
     - proposes trades (candidates and FAAB either way, up to
       trades.max_per_side candidates a side; a side may give FAAB only), accepts or declines offers
       made to the team, and withdraws its own, checked with lib/trades.js
       against the roster rules.

   Every figure comes from generated/config.js and the generated state.

   With Firebase enabled (config/firebase.yml) the manager signs in with an
   email link, claims a team id once (before the sign-up deadline), and
   everything is written to the league's Realtime Database through
   ./firebase.js, the only module here that touches the network. The Chair
   pulls it into league/ after the deadline (scripts/33_pull_moves.mjs). With
   Firebase disabled or unreachable, the page shows the canonical claim list or
   trade terms to send to the Chair, who files them by hand
   (scripts/32_file_move.mjs).

   ?demo loads fictional ZZ teams and candidates from demo-data.js and says so.
   A demo page never signs in or sends anything: its claims and trades stay in
   this browser tab.
   ============================================================================ */
import { createFirebaseClient, withoutSignInParams, DEAD_SESSION_CODES } from "./firebase.js";
import {
  windowAt, rostersOf, faabOf, minBidsOf, candidateIndex, freeAgents, teamView, scoringLine, rosterLine, waiverLine,
  houseRuleLine, buildClaims, readCanonicalClaims, onFileStatus, newTradeId, buildOffer, readCanonicalTerms,
  offerState, describeTerms, TRADE_ID_BYTES,
} from "./model.js";
import { rosterRules } from "../lib/rosters.js";
import { formatPoints, formatFaab } from "../lib/points.js";
import { decimalsOf } from "../lib/market.js";

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
const DEMO_MODE = params.has("demo");
const DEMO_TEXT = "DEMO — fictional teams, candidates and prices. Nothing you do here is sent to the league.";
const PARTY_NAMES = { D: "Democratic", R: "Republican" };
const CENTS = 100;
const COPIED_MS = 2000;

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

/** The league's civil time now, "YYYY-MM-DDTHH:MM". */
function civilNowIn(timeZone) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", {
    timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
  }).formatToParts(new Date()).map((p) => [p.type, p.value]));
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}`;
}

/* ------------------------------------------------------------ storage (drafts only) */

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
const draftKey = (k, team) => `superdelegates.claims.w${k}.${team}`;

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

const partyPlacard = (p) => h("span", { class: `placard party party-${p}`, title: PARTY_NAMES[p] ?? p }, p);

/* ------------------------------------------------------------ app */

const app = {
  CONFIG: null,
  state: null,
  pool: null,
  now: null, // civil "YYYY-MM-DDTHH:MM"
  win: null, // model.js windowAt()
  index: new Map(), // candidate -> {label, party, p, min_bid, team}
  minBids: {}, // candidate -> minimum bid at the latest lock (model.js minBidsOf)
  team: "",
  rows: [], // claim editor rows [{add, drop, bid}]
  filter: "",
  offerId: null,
  fb: { enabled: false },
  user: null,
  signup: null, // {team, name, at}
  onFile: null, // {team, claims, at}
  inbox: {},
  sent: {},
  accepted: {},
  fbDown: false,
};

async function boot() {
  const configMod = await optionalImport("../generated/config.js");
  if (!configMod?.CONFIG) return fatal("generated/config.js is missing. Run `npm run bundle`.");
  app.CONFIG = configMod.CONFIG;
  const { season } = app.CONFIG;

  let demo = null;
  if (DEMO_MODE) {
    demo = pick(await optionalImport("./demo-data.js"), ["DEMO"]);
    if (!demo) return fatal("The demo data could not be loaded.");
    app.state = demo.state;
    app.pool = demo.pool;
    app.now = demo.now;
    banner(DEMO_TEXT, "demo");
  } else {
    app.state = pick(await optionalImport("../generated/state.js"), ["STATE"]) ?? null;
    app.pool = pick(await optionalImport("../generated/pool.js"), ["POOL"]) ?? null;
    app.now = civilNowIn(season.timezone);
  }
  app.win = windowAt(season, app.now);
  app.index = candidateIndex(app.pool, app.state, app.CONFIG);
  app.minBids = minBidsOf(app.pool, app.CONFIG);
  $("week-line").textContent = weekLine();
  $("scoring-line").textContent = scoringLine(app.CONFIG);
  $("roster-line").textContent = rosterLine(app.CONFIG);
  $("house-rule").textContent = houseRuleLine(app.CONFIG);
  $("waiver-line").textContent = waiverLine(app.CONFIG);
  $("trade-line").textContent = tradeLine();

  app.fb = DEMO_MODE ? demoClient(demo) : createFirebaseClient({ config: app.CONFIG.firebase });
  if (app.fb.enabled && !app.fb.demo) await initFirebase();
  if (app.fb.demo) {
    app.user = app.fb.currentUser();
    app.signup = await app.fb.getSignup();
  }

  const teams = app.state?.teams ?? [];
  if (!teams.length) {
    const d = season.draft;
    const how = app.fb.enabled
      ? `Sign in and claim a team before ${friendly(d?.signup_deadline)} ET; the Chair confirms the team register before the draft.`
      : `The league server is switched off, so ask the Chair for a team before ${friendly(d?.signup_deadline)} ET.`;
    banner(`${app.win.signupOpen ? `No teams yet. ${how}` : "No teams are on file yet."} Add ?demo to the address to try the page with fictional teams.`, "info");
    for (const id of ["team-panel", "roster-panel", "claims-panel", "trades-panel"]) $(id).hidden = true;
    return;
  }
  if (!DEMO_MODE && app.state.week !== null && app.win.claimsOpen && app.state.week !== app.win.k) {
    banner(`The rosters below are the week ${app.state.week} rosters; the weekly run publishes the week ${app.win.k} rosters shortly after the lock. Claims are judged at the lock against the rosters then in force.`, "info");
  }

  setupTeam(demo?.team);
  $("search").addEventListener("input", (e) => { app.filter = e.target.value.trim().toLowerCase(); renderFreeAgents(); });
  $("submit-claims").addEventListener("click", submitClaims);
  $("refresh-claims").addEventListener("click", refreshClaims);
  $("partner").addEventListener("change", () => { renderBuilder(); });
  $("give-faab").addEventListener("input", renderOfferHints);
  $("get-faab").addEventListener("input", renderOfferHints);
  $("propose").addEventListener("click", propose);
  $("refresh-offers").addEventListener("click", refreshOffers);
  document.querySelectorAll(".copy").forEach((btn) => btn.addEventListener("click", () => copy(btn)));
  renderAll();
  if (canSend()) {
    await refreshClaims();
    await refreshOffers();
  }
}

/* ------------------------------------------------------------ words */

function weekLine() {
  const w = app.win;
  const d = app.CONFIG.season.draft;
  if (w.phase === "claiming") return `Week ${w.k} · claims close ${friendly(w.lock.claim_deadline)} ET · weekly lock ${friendly(w.lock.price_lock)} ET`;
  if (w.phase === "locked") return `Week ${w.k} · claims are closed · weekly lock ${friendly(w.lock.price_lock)} ET`;
  if (w.phase === "pre_season") return d ? `Pre-season · team sign-up closes ${friendly(d.signup_deadline)} ET · the draft pool locks ${friendly(d.pool_lock)} ET` : "Pre-season";
  if (w.phase === "drafting") return `Draft week · opening prices at ${friendly(w.lock.price_lock)} ET; week 1 claims open after that lock`;
  return "The season calendar is over.";
}

function tradeLine() {
  const t = app.CONFIG.scoring.trades;
  const deadline = app.CONFIG.season.trade_deadline_lock;
  const by = deadline ? ` The trade deadline is the week ${deadline.k ?? deadline} lock.` : "";
  return `Candidates and FAAB either way, at most ${t.max_per_side} candidates a side (the numbers may differ: two for one is fine). ` +
    "A side may give FAAB dollars only (a candidate for cash), but at least one candidate must move, and a side giving no candidate must give at least $1. " +
    `After the trade both rosters must hold at most ${app.CONFIG.league.roster.max} candidates and at least ${app.CONFIG.league.roster.min_per_party} of each party. ` +
    "An accepted trade is binding and public, and takes effect at the next weekly lock, before waivers. " +
    `Offers not accepted by the claim deadline lapse.${by}`;
}

/* ------------------------------------------------------------ sign-in (Firebase) */

async function initFirebase() {
  $("signin-panel").hidden = false;
  $("send-link").addEventListener("click", sendLink);
  $("finish-signin").addEventListener("click", () => finishSignIn($("confirm-email").value));
  $("sign-out").addEventListener("click", signOut);
  $("signup-btn").addEventListener("click", claimTeam);
  $("email").value = app.fb.rememberedEmail() ?? "";
  if (app.fb.isSignInLink(location.href) && app.fb.rememberedEmail()) await finishSignIn(app.fb.rememberedEmail(), { boot: true });
  app.user = app.fb.currentUser();
  if (app.user && !app.signup) await loadSignup();
  renderSignIn();
}

async function sendLink() {
  signinError(null);
  const continueUrl = app.CONFIG.firebase.auth?.continue_url ?? withoutSignInParams(location.href);
  $("send-link").disabled = true;
  try {
    const { email } = await app.fb.sendSignInLink($("email").value, continueUrl);
    $("signin-sent").textContent = `Sent. Open the link in the email to ${email} on this device to finish signing in. It may take a minute, and may land in spam.`;
    $("signin-sent").hidden = false;
  } catch (e) {
    handleFirebaseError(e, signinError);
  } finally {
    $("send-link").disabled = false;
  }
}

async function finishSignIn(email, { boot = false } = {}) {
  signinError(null);
  try {
    await app.fb.completeSignIn(location.href, email);
    history.replaceState(null, "", withoutSignInParams(location.href));
    app.user = app.fb.currentUser();
    await loadSignup();
  } catch (e) {
    if (e.code === "INVALID_OOB_CODE" || e.code === "EXPIRED_OOB_CODE") history.replaceState(null, "", withoutSignInParams(location.href));
    handleFirebaseError(e, signinError);
  }
  renderSignIn();
  if (!boot) await afterIdentityChange();
}

function signOut() {
  app.fb.signOut();
  app.user = null;
  app.signup = null;
  app.onFile = null;
  app.inbox = {};
  app.sent = {};
  renderSignIn();
  afterIdentityChange();
}

async function loadSignup() {
  try {
    app.signup = await app.fb.getSignup();
    app.fbDown = false;
  } catch (e) {
    handleFirebaseError(e, signinError);
  }
}

async function claimTeam() {
  signinError(null);
  $("signup-btn").disabled = true;
  try {
    app.signup = await app.fb.claimTeam({ team: $("signup-id").value, name: $("signup-name").value });
  } catch (e) {
    handleFirebaseError(e, signinError);
  } finally {
    $("signup-btn").disabled = false;
  }
  renderSignIn();
  await afterIdentityChange();
}

async function afterIdentityChange() {
  if (!app.state?.teams?.length) return;
  setupTeam();
  renderAll();
  if (canSend()) {
    await refreshClaims();
    await refreshOffers();
  }
}

function renderSignIn() {
  if (!app.fb.enabled || app.fb.demo) return;
  const signedIn = Boolean(app.user);
  const awaitingEmail = !signedIn && app.fb.isSignInLink(location.href) && !app.fb.rememberedEmail();
  $("signin-out").hidden = signedIn || awaitingEmail;
  $("signin-confirm").hidden = signedIn || !awaitingEmail;
  $("signin-in").hidden = !signedIn;
  if (signedIn) $("signed-email").textContent = app.user.email ?? "this device";
  $("signup").hidden = !(signedIn && !app.signup && app.win.signupOpen && !app.fbDown);
  let seat = "";
  if (signedIn && app.signup) seat = `Your team: ${app.signup.team} (${app.signup.name}), claimed ${serverTime(app.signup.at)}.`;
  else if (signedIn && app.fbDown) seat = "Your team could not be loaded: the league server is unreachable.";
  else if (signedIn && app.win.signupOpen) seat = "No team claimed yet. Claim one below.";
  else if (signedIn) seat = "This sign-in has no team, and teams can only be claimed before the sign-up deadline. Ask the Chair.";
  $("seat").textContent = seat;
}

/** Route a client error: unreachable -> fallback banner; signed out -> show sign-in; else show the message. */
function handleFirebaseError(e, show) {
  if (e?.network) {
    app.fbDown = true;
    banner("Could not reach the league server. You can still build your claims and offers here: copy the text blocks and send them to the Chair, who files them by hand.", "warn");
    renderBlocks();
    return;
  }
  if (e?.code === "SIGNED_OUT" || DEAD_SESSION_CODES.includes(e?.code)) {
    app.user = null;
    app.signup = null;
  }
  show(e?.message ?? String(e));
}

const showError = (id) => (message) => {
  $(id).textContent = message ?? "";
  $(id).hidden = !message;
};
const signinError = showError("signin-error");
const claimsError = showError("claims-error");
const tradesError = showError("trades-error");

/** True when this page can send for the selected team: signed in, bound to it, server reachable. */
function canSend() {
  return app.fb.enabled && Boolean(app.user) && app.signup?.team === app.team && !app.fbDown;
}

/* ------------------------------------------------------------ the team */

function setupTeam(preferred) {
  const sel = $("team");
  const teams = app.state.teams;
  const bound = app.signup?.team && teams.some((t) => t.id === app.signup.team) ? app.signup.team : null;
  sel.replaceChildren(...teams.map((t) => h("option", { value: t.id }, `${t.name ?? t.id} (${t.id})`)));
  app.team = bound ?? (teams.some((t) => t.id === app.team) ? app.team : preferred && teams.some((t) => t.id === preferred) ? preferred : teams[0].id);
  sel.value = app.team;
  sel.disabled = Boolean(bound);
  if (!sel.dataset.wired) {
    sel.addEventListener("change", () => {
      app.team = sel.value;
      loadDraft();
      app.offerId = null;
      renderAll();
    });
    sel.dataset.wired = "1";
  }
  loadDraft();
}

function loadDraft() {
  const k = app.win.k;
  const saved = k ? store.get(draftKey(k, app.team)) : null;
  // A saved draft is {rows}; an older one is the bare rows list.
  const rows = Array.isArray(saved) ? saved : Array.isArray(saved?.rows) ? saved.rows : [];
  app.rows = rows.filter((r) => r && typeof r === "object").map((r) => ({ add: r.add ?? "", drop: r.drop ?? "", bid: r.bid ?? "" }));
}

function saveDraft() {
  if (app.win.k) store.set(draftKey(app.win.k, app.team), { rows: app.rows });
}

const RULES = () => rosterRules(app.CONFIG.league);
const myView = () => teamView(app.state, app.team, app.index, RULES());
const myRoster = () => rostersOf(app.state)[app.team] ?? [];
const hasMoves = () => app.rows.length > 0;
const myBalance = () => faabOf(app.state)[app.team] ?? null;
const teamName = (id) => app.state.teams.find((t) => t.id === id)?.name ?? id;
const label = (id) => app.index.get(id)?.label ?? id;

function renderAll() {
  renderTeam();
  renderRoster();
  renderClaims();
  renderFreeAgents();
  renderBuilder();
  renderOffers();
  renderBlocks();
}

function renderTeam() {
  const v = myView();
  const P = app.CONFIG.scoring.points.precision;
  $("faab").textContent = v?.faab === null || v?.faab === undefined ? "—" : formatFaab(v.faab);
  $("total").textContent = v?.total === null || v?.total === undefined ? "—" : formatPoints(v.total, P, { sign: false });
  $("record").textContent = v?.record ? `${v.record.w}–${v.record.l}–${v.record.t}` : "—";
  $("rank").textContent = v?.rank ? String(v.rank) : "—";
  const k = app.state.matchups?.current?.k ?? app.state.week;
  const bonus = formatPoints(app.CONFIG.scoring.h2h.win_bonus, P, { sign: false });
  $("matchup").textContent = !v?.opponent
    ? ""
    : v.opponent === (app.state.matchups?.median ?? "median")
      ? `Week ${k}: a bye — you meet the league median. Beat it for ${bonus} bonus points.`
      : `Week ${k} matchup: ${teamName(v.opponent)} (${v.opponent}). The higher week score earns ${bonus} bonus points.`;
}

function cents(p) {
  if (p === null || p === undefined) return "—";
  const places = Math.max(0, decimalsOf(app.CONFIG.scoring.market.price_precision) - decimalsOf(1 / CENTS));
  return `${(p * CENTS).toFixed(places)}¢`;
}

const dollars = (n) => (Number.isInteger(n) ? formatFaab(n) : "—");

function viaText(via, since) {
  if (!via || via === "draft") return "drafted";
  return `${via}, week ${since}`;
}

function renderRoster() {
  const v = myView();
  const P = app.CONFIG.scoring.points.precision;
  const body = $("roster");
  $("roster-count").textContent = v ? `${v.count} of ${app.CONFIG.league.roster.max}` : "";
  if (!v || !v.roster.length) {
    body.replaceChildren(h("tr", {}, h("td", { colspan: "4", class: "empty" }, "No roster yet: rosters come from the pre-season auction.")));
    return;
  }
  body.replaceChildren(...v.roster.map((r) => {
    const pts = r.week_points;
    return h("tr", {},
      h("th", { scope: "row" }, partyPlacard(r.party), r.label, " ", h("span", { class: "id" }, r.candidate)),
      h("td", { class: "num" }, cents(r.price)),
      h("td", { class: `num ${pts > 0 ? "up" : pts < 0 ? "down" : ""}` }, pts === null ? "—" : formatPoints(pts, P)),
      h("td", { class: "muted" }, viaText(r.via, r.since_week)));
  }));
  $("week-points-h").textContent = app.state.scored_through ? `Week ${app.state.scored_through}` : "Last week";
  $("roster-note").textContent = [
    app.state.as_of ? `Prices at the lock in effect from ${friendly(app.state.as_of)} ET.` : "",
    v.full ? `Your roster is full (${app.CONFIG.league.roster.max}): every waiver claim must name a drop.` : "",
    v.lacks.length ? `Your roster has no ${v.lacks.join(" or ")}: a waiver claim or trade must bring one in.` : "",
  ].filter(Boolean).join(" ");
}

/* ------------------------------------------------------------ waiver claims */

function claimResult() {
  return buildClaims({ week: app.win.k ?? 1, team: app.team, rows: app.rows, roster: myRoster(), balance: myBalance(), config: app.CONFIG, minBids: app.minBids });
}

/** The empty claim list (no claims): what "Submit: no claims" stores. */
function emptyClaims() {
  return buildClaims({ week: app.win.k ?? 1, team: app.team, rows: [], roster: myRoster(), config: app.CONFIG }).text;
}

function renderClaims() {
  const list = $("claims");
  const open = app.win.claimsOpen;
  const fa = freeAgents(app.pool, app.state, app.CONFIG);
  const v = myView();
  const roster = v?.roster ?? [];
  const full = Boolean(v?.full);
  const max = app.CONFIG.scoring.waivers.max_claims;
  const result = claimResult();
  $("claims-count").textContent = `${app.rows.length} of ${max}`;
  $("claims-empty").hidden = app.rows.length > 0;
  list.replaceChildren(...app.rows.map((r, i) => {
    const addOptions = [h("option", { value: "" }, "Add…"), ...fa.map((c) => h("option", { value: c.id, selected: c.id === r.add }, `${c.label} (${c.party}) ${cents(c.p)} · min ${dollars(c.min_bid)}`))];
    if (r.add && !fa.some((c) => c.id === r.add)) addOptions.push(h("option", { value: r.add, selected: true }, `${label(r.add)} (not a free agent now)`));
    const dropOptions = [
      h("option", { value: "", selected: !r.drop }, full ? "Drop… (your roster is full)" : "No drop (there is room)"),
      ...roster.map((c) => h("option", { value: c.candidate, selected: c.candidate === r.drop }, `${c.label} (${c.party})`)),
    ];
    const min = result.mins?.[i] ?? null;
    const bid = typeof r.bid === "number" ? r.bid : /^\$?\d+$/.test(String(r.bid ?? "").trim()) ? Number(String(r.bid).trim().replace(/^\$/, "")) : null;
    const low = min !== null && bid !== null && bid < min;
    return h("li", { class: "claim" },
      h("span", { class: "rank", title: "Priority: on equal bids, your higher claim is tried first" }, String(i + 1)),
      h("label", { class: "field" }, h("span", {}, "Add"), h("select", { disabled: !open, onchange: (e) => { r.add = e.target.value; if (r.add && (r.bid === "" || r.bid === null)) r.bid = app.minBids[r.add] ?? ""; changed(); } }, addOptions)),
      h("label", { class: "field" }, h("span", {}, full ? "Drop (roster full)" : "Drop (optional)"), h("select", { disabled: !open, onchange: (e) => { r.drop = e.target.value; changed(); } }, dropOptions)),
      h("label", { class: "field bid" }, h("span", {}, "Bid ($)"), h("input", {
        inputmode: "numeric", value: String(r.bid ?? ""), disabled: !open, class: low ? "bad" : null,
        placeholder: min === null ? null : `min ${min}`, "aria-describedby": `min-${i}`,
        oninput: (e) => { r.bid = e.target.value; changedSoft(); },
      })),
      h("div", { class: "moves" },
        h("button", { type: "button", "aria-label": `Move claim ${i + 1} up`, disabled: !open || i === 0, onclick: () => move(i, -1) }, "↑"),
        h("button", { type: "button", "aria-label": `Move claim ${i + 1} down`, disabled: !open || i === app.rows.length - 1, onclick: () => move(i, 1) }, "↓"),
        h("button", { type: "button", "aria-label": `Remove claim ${i + 1}`, disabled: !open, onclick: () => { app.rows.splice(i, 1); changed(); } }, "✕")),
      r.add ? h("p", { class: low ? "problem" : "min-note", id: `min-${i}` },
        min === null
          ? `${label(r.add)} has no minimum bid at the last lock (no price): the claim fails unless they are priced at this lock.`
          : `${label(r.add)}'s minimum bid at the last lock: ${dollars(min)}. ${low ? "Your bid is below it: the claim fails unless the price falls by the lock." : "It moves with the price, and the lock that runs the claim decides."}`) : null);
  }));
  renderClaimHints();
  $("claims-submit").hidden = !(app.fb.enabled && (app.user || app.fb.demo));
  $("submit-claims").disabled = !open || !canSend() || (hasMoves() && !result.ok);
  $("submit-claims").textContent = hasMoves() ? "Submit claims" : "Submit: no claims this week";
}

function move(i, d) {
  const j = i + d;
  [app.rows[i], app.rows[j]] = [app.rows[j], app.rows[i]];
  changed();
}

/** A structural change: re-render the editor. */
function changed() {
  saveDraft();
  renderClaims();
  renderFreeAgents();
  renderBlocks();
  renderClaimStatus();
}

/** A keystroke in a bid: keep focus, refresh only the hints. */
function changedSoft() {
  saveDraft();
  renderClaimHints();
  renderBlocks();
  renderClaimStatus();
  const r = claimResult();
  $("submit-claims").disabled = !app.win.claimsOpen || !canSend() || (hasMoves() && !r.ok);
  // The minimum-bid note under each row follows the typed bid.
  app.rows.forEach((row, i) => {
    const note = $(`min-${i}`);
    const min = r.mins?.[i] ?? null;
    if (!note || min === null) return;
    const bid = /^\$?\d+$/.test(String(row.bid ?? "").trim()) ? Number(String(row.bid).trim().replace(/^\$/, "")) : null;
    const low = bid !== null && bid < min;
    note.className = low ? "problem" : "min-note";
    note.textContent = `${label(row.add)}'s minimum bid at the last lock: ${dollars(min)}. ${low ? "Your bid is below it: the claim fails unless the price falls by the lock." : "It moves with the price, and the lock that runs the claim decides."}`;
    note.parentElement?.querySelector(".bid input")?.classList.toggle("bad", low);
  });
}

function renderClaimHints() {
  const out = [];
  const w = app.win;
  if (!w.claimsOpen) {
    out.push(["info", w.phase === "locked" ? "Claims for this week are closed: they are processed at the lock." : "The claim window is closed. It opens at the weekly lock and closes at the Friday claim deadline."]);
  } else if (hasMoves()) {
    const r = claimResult();
    for (const e of r.errors) out.push(["bad", e]);
    for (const x of r.warnings) out.push(["warn", x]);
    const balance = myBalance();
    if (r.ok && balance !== null && r.doc.claims.length) {
      const top = Math.max(...r.doc.claims.map((c) => c.bid));
      out.push(["info", `Your balance is ${formatFaab(balance)}. Each claim is judged on its own in the run, so bids may add up to more than your balance; a claim whose bid exceeds what is left when it comes up fails. Highest bid: ${formatFaab(top)}.`]);
    }
  }
  $("claim-hints").replaceChildren(...out.map(([cls, text]) => h("li", { class: cls }, text)));
}

function renderFreeAgents() {
  const fa = freeAgents(app.pool, app.state, app.CONFIG).filter((c) => !app.filter || c.id.toLowerCase().includes(app.filter) || c.label.toLowerCase().includes(app.filter));
  const open = app.win.claimsOpen;
  const claimed = new Set(app.rows.map((r) => r.add));
  const full = app.rows.length >= app.CONFIG.scoring.waivers.max_claims;
  if (!fa.length) {
    $("free-agents").replaceChildren(h("li", { class: "pool-row empty" }, app.pool ? "No free agents match." : "No price lock yet: the free-agent list appears after the first lock."));
    return;
  }
  $("free-agents").replaceChildren(...fa.map((c) => h("li", { class: "pool-row" },
    partyPlacard(c.party),
    h("span", { class: "who" }, h("strong", {}, c.label), h("span", { class: "id" }, c.id)),
    h("span", { class: "num" }, cents(c.p)),
    h("span", { class: "num min-bid", title: "Minimum bid at the last lock: a claim must bid at least the minimum at the lock that runs it" }, `min ${dollars(c.min_bid)}`),
    h("button", {
      type: "button", disabled: !open || full || claimed.has(c.id) || c.min_bid === null,
      onclick: () => { app.rows.push({ add: c.id, drop: "", bid: c.min_bid ?? "" }); changed(); },
    }, claimed.has(c.id) ? "Claimed" : "Claim"))));
}

async function refreshClaims() {
  if (!canSend() || !app.win.k) return;
  claimsError(null);
  try {
    app.onFile = await app.fb.getClaims(app.win.k);
    const doc = app.onFile ? readCanonicalClaims(app.onFile.claims) : null;
    // A fresh device (no draft saved here) starts from what is on file.
    if (doc && doc.team === app.team && !store.get(draftKey(app.win.k, app.team))) {
      app.rows = doc.claims.map((c) => ({ add: c.add, drop: c.drop ?? "", bid: c.bid }));
      saveDraft();
      renderClaims();
      renderFreeAgents();
    }
  } catch (e) {
    handleFirebaseError(e, claimsError);
  }
  renderClaimStatus();
}

async function submitClaims() {
  claimsError(null);
  const r = claimResult();
  if (hasMoves() && !r.ok) return claimsError("Fix the problems above first.");
  const text = hasMoves() ? r.text : emptyClaims();
  $("submit-claims").disabled = true;
  try {
    app.onFile = await app.fb.submitClaims(app.win.k, { team: app.team, claims: text });
  } catch (e) {
    handleFirebaseError(e, claimsError);
  } finally {
    $("submit-claims").disabled = false;
  }
  renderClaimStatus();
}

function renderClaimStatus() {
  const out = [];
  if (canSend()) {
    const screen = hasMoves() ? claimResult().text : emptyClaims();
    const st = onFileStatus(app.onFile, screen);
    if (st === "none") out.push(["warn", "Nothing on file for this week yet."]);
    else if (st === "match") out.push(["info", `On file since ${serverTime(app.onFile.at)}, and it matches what is on screen.`]);
    else out.push(["warn", `On file since ${serverTime(app.onFile.at)}, but it is NOT what is on screen. Submit again to replace it; the last submission before the deadline counts.`]);
  }
  $("claims-status").replaceChildren(...out.map(([cls, text]) => h("li", { class: cls }, text)));
}

/* ------------------------------------------------------------ trades */

function renderBuilder() {
  const others = app.state.teams.filter((t) => t.id !== app.team);
  const sel = $("partner");
  const prev = sel.value;
  sel.replaceChildren(...others.map((t) => h("option", { value: t.id }, `${t.name ?? t.id} (${t.id})`)));
  if (others.some((t) => t.id === prev)) sel.value = prev;
  const partner = sel.value;
  const rosterOf = (team) => teamView(app.state, team, app.index, RULES())?.roster ?? [];
  const list = (id, team) => $(id).replaceChildren(...rosterOf(team).map((c) => h("li", {},
    h("label", {}, h("input", { type: "checkbox", value: c.candidate, onchange: renderOfferHints }), partyPlacard(c.party), c.label, h("span", { class: "id" }, c.candidate)))));
  list("give-list", app.team);
  list("get-list", partner);
  renderOfferHints();
}

const checked = (id) => [...$(id).querySelectorAll("input:checked")].map((x) => x.value);

function offerResult() {
  if (!app.offerId) app.offerId = newTradeId(app.team, crypto.getRandomValues(new Uint8Array(TRADE_ID_BYTES)));
  return buildOffer({
    id: app.offerId, week: app.win.k ?? 1, from: app.team, to: $("partner").value,
    give: checked("give-list"), get: checked("get-list"), giveFaab: $("give-faab").value, getFaab: $("get-faab").value,
    rosters: rostersOf(app.state), faab: faabOf(app.state), config: app.CONFIG, lock: app.win.lock?.k >= 1 ? app.win.lock : undefined,
  });
}

function renderOfferHints() {
  const out = [];
  if (!app.win.tradesOpen) {
    out.push(["info", app.win.claimsOpen ? `Trades are closed (${app.win.tradeReason ?? "after the trade deadline"}).` : "Trades open with the claim window, from the weekly lock to the Friday claim deadline."]);
  }
  // Anything entered (a candidate ticked, or a FAAB amount other than 0) is checked.
  const faabEntered = (id) => !/^\s*0*\s*$/.test($(id).value ?? "");
  const picked = checked("give-list").length + checked("get-list").length + (faabEntered("give-faab") ? 1 : 0) + (faabEntered("get-faab") ? 1 : 0);
  let r = null;
  if (picked) {
    r = offerResult();
    for (const e of r.errors) out.push(["bad", e]);
    for (const w of r.warnings) out.push(["warn", w]);
    if (r.ok) out.push(["info", describeTerms(r.terms, { names: app.index, teamName })]);
  }
  $("offer-hints").replaceChildren(...out.map(([cls, text]) => h("li", { class: cls }, text)));
  $("propose").disabled = !app.win.tradesOpen || !r?.ok || (app.fb.enabled && !canSend());
  $("propose").textContent = app.fb.enabled ? "Propose trade" : "Show the offer to send";
  renderBlocks(r);
}

async function propose() {
  tradesError(null);
  const r = offerResult();
  if (!r.ok) return tradesError("Fix the problems above first.");
  if (!app.fb.enabled || app.fbDown) {
    renderBlocks(r, { force: true });
    return;
  }
  $("propose").disabled = true;
  try {
    await app.fb.proposeTrade(app.win.k, { id: r.terms.id, from: r.terms.from, to: r.terms.to, terms: r.text });
    app.offerId = null;
    for (const box of document.querySelectorAll("#give-list input, #get-list input")) box.checked = false;
    $("give-faab").value = "0";
    $("get-faab").value = "0";
    await refreshOffers();
  } catch (e) {
    handleFirebaseError(e, tradesError);
  }
  renderOfferHints();
}

async function refreshOffers() {
  if (!canSend() || !app.win.k) return renderOffers();
  tradesError(null);
  try {
    app.inbox = await app.fb.getInbox(app.win.k, app.team);
    app.sent = await app.fb.getSent(app.win.k, app.team);
    app.accepted = {};
    for (const id of [...Object.keys(app.inbox), ...Object.keys(app.sent)]) app.accepted[id] = await app.fb.getAccepted(app.win.k, id);
  } catch (e) {
    handleFirebaseError(e, tradesError);
  }
  renderOffers();
}

function offerItem(id, offer, { mine }) {
  const terms = readCanonicalTerms(offer?.terms);
  const state = offerState(offer, app.accepted[id]);
  const text = terms ? describeTerms(terms, { names: app.index, teamName }) : "These terms could not be read.";
  const actions = [];
  const open = state === "open" && app.win.tradesOpen;
  let problems = null;
  if (open && !mine && terms) {
    const check = buildOffer({ ...terms, give: terms.from_gives.candidates, get: terms.to_gives.candidates, giveFaab: terms.from_gives.faab, getFaab: terms.to_gives.faab, rosters: rostersOf(app.state), faab: faabOf(app.state), config: app.CONFIG, lock: app.win.lock });
    if (!check.ok) problems = h("p", { class: "help problem" }, `On the rosters as they stand this trade cannot be accepted: ${check.errors.join("; ")}.`);
    actions.push(h("button", { type: "button", class: "accept", disabled: !check.ok, title: check.errors.join("; ") || null, onclick: () => respond("accept", id, offer) }, "Accept"));
    actions.push(h("button", { type: "button", onclick: () => respond("decline", id, offer) }, "Decline"));
  }
  if (open && mine) actions.push(h("button", { type: "button", onclick: () => respond("withdraw", id, offer) }, "Withdraw"));
  return h("li", {},
    h("p", { class: "terms" }, text, h("span", { class: "state" }, state === "open" ? (offer?.at ? `sent ${serverTime(offer.at)}` : "open") : state)),
    problems,
    actions.length ? h("div", { class: "actions" }, actions) : null);
}

async function respond(what, id, offer) {
  tradesError(null);
  try {
    if (what === "accept") await app.fb.acceptOffer(app.win.k, { to: offer.to, id, terms: offer.terms });
    if (what === "decline") await app.fb.declineOffer(app.win.k, { to: offer.to, id });
    if (what === "withdraw") await app.fb.withdrawOffer(app.win.k, { to: offer.to, id });
  } catch (e) {
    handleFirebaseError(e, tradesError);
  }
  await refreshOffers();
}

function renderOffers() {
  const show = canSend();
  $("offers").hidden = !show;
  if (!show) return;
  const inbox = Object.entries(app.inbox ?? {}).filter(([, o]) => o?.to === app.team);
  const sent = Object.entries(app.sent ?? {}).filter(([, s]) => s?.offer);
  $("inbox").replaceChildren(...(inbox.length ? inbox.map(([id, o]) => offerItem(id, o, { mine: false })) : [h("li", { class: "empty" }, "No offers to you this week.")]));
  $("sent").replaceChildren(...(sent.length ? sent.map(([id, s]) => offerItem(id, s.offer, { mine: true })) : [h("li", { class: "empty" }, "You have made no offers this week.")]));
}

/* ------------------------------------------------------------ fallback blocks (no Firebase) */

function renderBlocks(offer = undefined, { force = false } = {}) {
  const fallback = !app.fb.enabled || app.fbDown;
  const deadline = app.win.lock?.claim_deadline;
  const r = hasMoves() ? claimResult() : null;
  $("claims-block").hidden = !(fallback && app.win.claimsOpen && r?.ok);
  if (r?.ok) {
    $("claims-text").textContent = r.text;
    $("claims-where").textContent = `Send this to the Chair before ${deadline ? `${friendly(deadline)} ET` : "the claim deadline"}. The last list you send counts.`;
  }
  if (offer !== undefined) {
    const showOffer = fallback && offer?.ok && (force || !$("offer-block").hidden);
    $("offer-block").hidden = !showOffer;
    if (offer?.ok) $("offer-text").textContent = offer.text;
  }
}

/* ------------------------------------------------------------ demo: everything stays in this tab */

function demoClient(demo) {
  const k = demo.week;
  const mem = {
    claims: null,
    inbox: structuredClone(demo.inbox ?? {}),
    sent: structuredClone(demo.sent ?? {}),
    accepted: {},
  };
  const at = () => Date.now();
  return {
    enabled: true,
    demo: true,
    currentUser: () => ({ uid: "demo", email: "demo" }),
    getSignup: async () => ({ team: demo.team, name: demo.state.teams.find((t) => t.id === demo.team)?.name ?? demo.team, at: null }),
    getClaims: async () => mem.claims,
    submitClaims: async (week, { team, claims }) => { mem.claims = { team, claims, at: at() }; return mem.claims; },
    getInbox: async () => mem.inbox,
    getSent: async () => mem.sent,
    getAccepted: async (week, id) => mem.accepted[id] ?? null,
    proposeTrade: async (week, { id, from, to, terms }) => { mem.sent[id] = { to, offer: { from, to, terms, by: "demo", at: at() } }; return mem.sent[id].offer; },
    withdrawOffer: async (week, { id }) => { mem.sent[id].offer.withdrawn_at = at(); return mem.sent[id].offer; },
    declineOffer: async (week, { id }) => { mem.inbox[id].declined_at = at(); return mem.inbox[id]; },
    acceptOffer: async (week, { to, id, terms }) => { mem.accepted[id] = { to, terms, by: "demo", at: at() }; return mem.accepted[id]; },
    week: k,
  };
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
  setTimeout(() => { btn.textContent = "Copy"; }, COPIED_MS);
}

/** "Fri, Jan 15 21:00" from a civil "YYYY-MM-DDTHH:MM". */
function friendly(civil) {
  if (!civil) return "";
  const [d, t] = String(civil).split("T");
  const [y, m, day] = d.split("-").map(Number);
  const date = new Date(Date.UTC(y, m - 1, day));
  const text = date.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" });
  return t ? `${text} ${t}` : text;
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

function banner(text, kind) {
  const el = $("banner");
  el.textContent = text;
  el.className = `banner ${kind}`;
  el.hidden = false;
}

function fatal(message) {
  $("week-line").textContent = "My Team could not load.";
  banner(message, "warn");
  for (const id of ["team-panel", "roster-panel", "claims-panel", "trades-panel"]) $(id).hidden = true;
}

boot();
