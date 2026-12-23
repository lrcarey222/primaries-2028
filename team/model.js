/* ============================================================================
   My Team — the page's logic without the page. docs/design.md section 16.
   ----------------------------------------------------------------------------
   Pure and DOM-free, so the node tests run it exactly as the browser does.
   Everything that decides whether a claim list or a trade offer is valid, and
   the exact text that is stored, comes from the scorer's own modules:
   lib/waivers.js (parseClaims, canonicalClaims, validateClaims),
   lib/trades.js (parseTerms, canonicalTerms, validateOffer, tradeWindow),
   lib/rosters.js (the roster rules) and lib/auction_draft.js (minBid). Numbers
   come from generated/config.js (CONFIG), never from this file.

   ROSTERS (design section 6). Up to league.roster.max candidates, at least
   league.roster.min_per_party of each party at all times; no slots. FAAB is
   the draft money the team did not spend, plus or minus waivers and trades.

   WAIVER CLAIMS (design section 8). Each free agent has a MINIMUM BID at the
   latest lock: max(draft.min_bid_floor, ceil(draft.min_bid_fraction x price x
   draft.budget)) — the
   lock's sealed min_bid when generated/pool.js carries it, else computed from
   the pool's price with lib/auction_draft.js minBid. My Team WARNS (it does
   not refuse) about a claim bidding below it, a claim that names no drop when
   the roster is already full, and a drop that would leave the roster without
   a party: the weekly run decides each at the lock that processes the claim,
   on that lock's sealed min_bid and on the roster after that lock's trades
   (the price may fall; an accepted 2-for-1 trade may free a place). A bid
   below draft.min_bid_floor is an error: no minimum bid is ever lower.
   ============================================================================ */
import { decode, isMissing } from "../lib/na.js";
import { parseClaims, canonicalClaims, validateClaims } from "../lib/waivers.js";
import { parseTerms, canonicalTerms, validateOffer, tradeWindow, TRADE_ID } from "../lib/trades.js";
import { partyOf, rosterRules } from "../lib/rosters.js";
import { minBid, bidRules, minBidWords } from "../lib/auction_draft.js";
import { currentWeek, parseCivil, compareCivil } from "../lib/calendar.js";
import { formatPoints, formatFaab } from "../lib/points.js";

const byId = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const HEX = 16; // radix of a trade id's random part
const BYTE_HEX = 2; // hex digits per byte
export const TRADE_ID_BYTES = 4; // 8 hex digits
const PARTY_MEMBER = { D: "Democrat", R: "Republican" };
const CENTS = 100; // a probability shown in cents (0.224 -> 22.4¢)

/** A value from generated/*.js: numbers stay numbers, NA ({__na: true}) becomes null. */
export const val = (v) => {
  if (v === undefined || v === null) return null;
  const d = decode(v);
  return isMissing(d) ? null : d;
};

/* --------------------------------------------------------------------------
   The calendar
   -------------------------------------------------------------------------- */

/**
 * The claim and trade window at civil time `now`.
 * @param {object} season CONFIG.season ({weeks, draft, timezone, ...})
 * @param {string} now    civil "YYYY-MM-DDTHH:MM" in the league's time zone
 * @returns {{phase, k, lock, claimsOpen, tradesOpen, closesAt, signupOpen, tradeReason}}
 */
export function windowAt(season, now) {
  const where = currentWeek(season.weeks ?? [], now, { draft: season.draft ?? null });
  const lock = where.lock;
  const claimsOpen = where.phase === "claiming" && Boolean(lock) && lock.k >= 1;
  const tw = lock ? tradeWindow(lock) : { open: false, reason: null };
  const signupOpen = Boolean(season.draft?.signup_deadline) && compareCivil(parseCivil(now), parseCivil(season.draft.signup_deadline)) < 0;
  return {
    phase: where.phase,
    k: where.k,
    lock,
    claimsOpen,
    tradesOpen: claimsOpen && tw.open,
    tradeReason: tw.reason,
    closesAt: lock?.claim_deadline ?? null,
    signupOpen,
  };
}

/* --------------------------------------------------------------------------
   The league as My Team sees it (generated/state.js, generated/pool.js)
   -------------------------------------------------------------------------- */

/** {team: [candidate ids]} from STATE.teams, in roster order. */
export function rostersOf(state) {
  return Object.fromEntries((state?.teams ?? []).map((t) => [t.id, (t.roster ?? []).map((c) => c.candidate)]));
}

/** {team: FAAB dollars} from STATE.teams (teams without a balance left out). */
export function faabOf(state) {
  return Object.fromEntries((state?.teams ?? []).filter((t) => Number.isInteger(t.faab)).map((t) => [t.id, t.faab]));
}

/**
 * A candidate's minimum bid at the latest lock: the sealed min_bid when the
 * record carries it, else max(draft.min_bid_floor, ceil(fraction x p x budget))
 * from its price (lib/auction_draft.js minBid). null with no price.
 */
export function minBidOf(c, config) {
  const sealed = val(c?.min_bid);
  if (Number.isInteger(sealed)) return sealed;
  const p = val(c?.p);
  return typeof p === "number" ? minBid(p, bidRules(config.scoring)) : null;
}

/** {candidate: minimum bid} at the latest lock, for every priced candidate in the pool. */
export function minBidsOf(pool, config) {
  const out = {};
  for (const c of pool?.candidates ?? []) {
    const m = minBidOf(c, config);
    if (Number.isInteger(m)) out[c.id] = m;
  }
  return out;
}

/** Map<candidate, {id, party, label, p, min_bid, eligible, team}> from the pool and the rosters. */
export function candidateIndex(pool, state, config) {
  const out = new Map();
  for (const c of pool?.candidates ?? []) {
    out.set(c.id, { id: c.id, party: c.party ?? partyOf(c.id), label: c.label ?? c.id, p: val(c.p), min_bid: config ? minBidOf(c, config) : null, eligible: c.eligible !== false, team: c.team ?? null });
  }
  for (const t of state?.teams ?? []) {
    for (const r of t.roster ?? []) {
      const known = out.get(r.candidate);
      out.set(r.candidate, {
        ...(known ?? { id: r.candidate, label: r.candidate, eligible: true, min_bid: null }),
        party: r.party ?? partyOf(r.candidate),
        p: known?.p ?? val(r.price),
        team: t.id,
      });
    }
  }
  return out;
}

/**
 * The free agents: eligible candidates on no roster, by party, highest price
 * first, each with its minimum bid at the latest lock.
 * @returns {object[]} [{id, party, label, p, min_bid}]
 */
export function freeAgents(pool, state, config) {
  const taken = new Set(Object.values(rostersOf(state)).flat());
  return (pool?.candidates ?? [])
    .filter((c) => c.eligible !== false && !taken.has(c.id) && (c.free_agent === undefined || c.free_agent === true || c.team === null))
    .map((c) => ({ id: c.id, party: c.party ?? partyOf(c.id), label: c.label ?? c.id, p: val(c.p), min_bid: config ? minBidOf(c, config) : null }))
    .sort((a, b) => byId(a.party, b.party) || (b.p ?? -1) - (a.p ?? -1) || byId(a.id, b.id));
}

/**
 * One team as My Team shows it, roster in roster order (the order they joined).
 * @param {object} rules lib/rosters.js rosterRules() (optional: count, full and lacks)
 * @returns {{id, name, faab, total, record, rank, roster: [{candidate, party, label, price,
 *   week_points, since_week, via}], count, full, lacks, opponent: team id | "median" | null}}
 */
export function teamView(state, team, index = new Map(), rules = null) {
  const t = (state?.teams ?? []).find((x) => x.id === team);
  if (!t) return null;
  const cur = state?.matchups?.current;
  let opponent = null;
  if (cur) {
    if (cur.bye === team) opponent = state.matchups.median ?? "median";
    for (const [a, b] of cur.pairs ?? []) {
      if (a === team) opponent = b;
      if (b === team) opponent = a;
    }
  }
  const roster = (t.roster ?? []).map((r) => ({
    candidate: r.candidate,
    party: r.party ?? partyOf(r.candidate),
    label: index.get(r.candidate)?.label ?? r.candidate,
    price: val(r.price),
    week_points: val(r.week_points),
    since_week: r.since_week ?? null,
    via: r.via ?? null,
  }));
  const parties = rules?.parties ?? [];
  return {
    id: t.id,
    name: t.name ?? t.id,
    faab: Number.isInteger(t.faab) ? t.faab : null,
    total: val(t.totals?.total),
    record: t.record ?? null,
    rank: t.rank ?? null,
    roster,
    count: roster.length,
    full: rules ? roster.length >= rules.max : null,
    lacks: rules ? parties.filter((p) => roster.filter((r) => r.party === p).length < rules.min_per_party) : [],
    opponent,
  };
}

/* --------------------------------------------------------------------------
   Words, every number from config
   -------------------------------------------------------------------------- */

const plural = (n, one) => `${n} ${n === 1 ? one : `${one}s`}`;

/** "Each candidate on your roster scores points as its price moves...: every cent is 100 points..." */
export function scoringLine(config) {
  const { scale, precision } = config.scoring.points;
  const perCent = formatPoints(scale / CENTS, precision, { sign: false });
  return `Each candidate on your roster scores points as its price moves from one weekly lock to the next: every cent is ${perCent} points (up is plus, down is minus). ` +
    `Delegate dividends add points after each primary; beating your weekly opponent adds ${formatPoints(config.scoring.h2h.win_bonus, precision, { sign: false })}.`;
}

/** "up to 8 candidates, with at least 1 Democrat and 1 Republican" from config.league.roster. */
export function rosterRuleText(config) {
  const { max, min_per_party: min } = config.league.roster;
  const each = (config.league.parties ?? []).map((p) => plural(min, PARTY_MEMBER[p] ?? p));
  const list = each.length > 1 ? `${each.slice(0, -1).join(", ")} and ${each[each.length - 1]}` : each[0] ?? "";
  return `up to ${max} candidates, with at least ${list}`;
}

/** The roster rule in words (design section 6). */
export function rosterLine(config) {
  return `Your roster holds ${rosterRuleText(config)} at all times. There are no slots: every candidate on it scores every week.`;
}

/** The minimum bid in words, from config.scoring.draft. */
export function minBidLine(config) {
  return `A candidate's minimum bid is ${minBidWords(bidRules(config.scoring))} (on its price at the lock).`;
}

/** FAAB and waiver claims in words. */
export function waiverLine(config) {
  const w = config.scoring.waivers;
  return "FAAB is the draft money your team did not spend, plus or minus dollars moved in trades. " +
    `A claim bids whole dollars, at least the free agent's minimum bid at the lock that processes it. ${minBidLine(config)} ` +
    `At most ${w.max_claims} claims a week. Claims are blind until the deadline. At the lock, the highest bid wins (ties: the team lower in the standings, then a seeded coin flip); the winner pays its bid. ` +
    `A claim needs a drop only when your roster already holds ${config.league.roster.max}, and no drop may leave you without one of the parties.`;
}

/** The house rule (design section 7), with the reference-price window from config. */
export function houseRuleLine(config) {
  const m = config.scoring.market ?? {};
  const window = Number.isInteger(m.window_days) ? `a ${m.window_days}-day trimmed mean` : "a trimmed mean";
  return "House rule: do not trade on Polymarket to move your own candidates' prices, or a free agent's minimum bid, before a lock. " +
    `Each lock's reference price is ${window}, which blunts a one-day spike.`;
}

/* --------------------------------------------------------------------------
   Waiver claims
   -------------------------------------------------------------------------- */

/**
 * The claim list from the editor rows, in priority order (row 1 = priority 1).
 * @param {object} args { week, team, rows: [{add, drop ("" or null: none), bid (number | typed string)}],
 *   roster: the team's candidate ids, balance, config: CONFIG,
 *   minBids: {candidate: $} at the latest lock (minBidsOf; optional) }
 * @returns {{ok, doc, text, errors, warnings, mins}}
 *   text  the canonical string stored in Firebase
 *   mins  per editor row: the add's minimum bid at the latest lock (null when unknown)
 *   warnings include a bid below the add's minimum bid at the last lock, a full
 *          roster with no drop and a drop that leaves a party empty: the run
 *          decides them at the lock (its sealed min_bid, the roster after trades)
 */
export function buildClaims({ week, team, rows, roster, balance, config, minBids = null }) {
  const raw = {
    week,
    team,
    claims: rows.map((r, i) => ({ add: r.add || null, drop: r.drop || null, bid: toWhole(r.bid), priority: i + 1 })),
  };
  const mins = rows.map((r) => (r.add && Number.isInteger(minBids?.[r.add]) ? minBids[r.add] : null));
  const parsed = parseClaims(raw);
  if (!parsed.ok) return { ok: false, doc: null, text: null, errors: parsed.errors.map(plainClaimError), warnings: [], mins };
  const rules = rosterRules(config.league);
  const ids = (roster ?? []).map((e) => (typeof e === "string" ? e : e.candidate));
  const checks = validateClaims(parsed.doc, {
    roster: ids, waivers: config.scoring.waivers, floor: config.scoring.draft.min_bid_floor, rules, balance: balance ?? undefined,
    minBids: minBids ?? null,
  });
  return { ok: checks.errors.length === 0, doc: parsed.doc, text: canonicalClaims(parsed.doc), errors: [...checks.errors], warnings: [...checks.warnings], mins };
}

/** A typed bid as a whole number, or the raw value (parseClaims then says why it is not). */
function toWhole(v) {
  if (typeof v === "number") return v;
  const s = String(v ?? "").trim().replace(/^\$/, "");
  return /^\d+$/.test(s) ? Number(s) : s === "" ? null : s;
}

function plainClaimError(e) {
  return e.replace(/^claims\[(\d+)\]/, (_, i) => `claim ${Number(i) + 1}`);
}

const SCALAR = String.raw`("(?:[^"\\]|\\.)*"|[^,\]}\s]+)`;
const unquote = (s) => (s.startsWith('"') ? JSON.parse(s) : s);

/**
 * Read back a canonical claim list (lib/waivers.js canonicalClaims): the only
 * shape My Team ever stores. null if the text is not in that shape.
 */
export function readCanonicalClaims(text) {
  const lines = String(text ?? "").split("\n");
  const week = /^week: (\d+)$/.exec(lines[0] ?? "");
  const team = new RegExp(`^team: ${SCALAR}$`).exec(lines[1] ?? "");
  if (!week || !team) return null;
  const item = new RegExp(`^  - \\{add: ${SCALAR}, drop: ${SCALAR}, bid: (\\d+), priority: (\\d+)\\}$`);
  const claims = [];
  const rest = lines.slice(2);
  if (rest.length === 1 && rest[0] === "claims: []") return { week: Number(week[1]), team: unquote(team[1]), claims };
  if (rest[0] !== "claims:" || rest.length < 2) return null;
  for (const l of rest.slice(1)) {
    const m = item.exec(l);
    if (!m) return null;
    claims.push({ add: unquote(m[1]), drop: m[2] === "null" ? null : unquote(m[2]), bid: Number(m[3]), priority: Number(m[4]) });
  }
  return { week: Number(week[1]), team: unquote(team[1]), claims };
}

/**
 * What is on file against what is on screen.
 * @returns {"none"|"match"|"differs"}
 */
export function onFileStatus(record, screenText) {
  if (!record || typeof record.claims !== "string") return "none";
  return record.claims === screenText ? "match" : "differs";
}

/* --------------------------------------------------------------------------
   Trades
   -------------------------------------------------------------------------- */

/** A fresh trade id: <team>-<8 hex>, from random bytes the page supplies (crypto.getRandomValues). */
export function newTradeId(from, bytes) {
  const hex = [...bytes].slice(0, TRADE_ID_BYTES).map((b) => b.toString(HEX).padStart(BYTE_HEX, "0")).join("");
  const id = `${from}-${hex}`;
  if (!TRADE_ID.test(id)) throw new Error(`could not make a trade id for ${from}`);
  return id;
}

/**
 * An offer from the trade builder. The counts each way may differ, and a side
 * may give FAAB only (at least one candidate moves; a side with no candidate
 * gives at least $1); both rosters must stay within the roster rules
 * (lib/trades.js validateOffer).
 * @param {object} args { id, week, from, to, give: [ids], get: [ids], giveFaab, getFaab,
 *   rosters: {team: [ids]} (rostersOf), faab: {team: $}, config: CONFIG, lock: CONFIG.season.weeks entry }
 * @returns {{ok, terms, text, errors, warnings}}
 */
export function buildOffer({ id, week, from, to, give = [], get = [], giveFaab = 0, getFaab = 0, rosters, faab, config, lock }) {
  const raw = {
    id, week, from, to,
    from_gives: { candidates: [...give], faab: toWhole(giveFaab) ?? 0 },
    to_gives: { candidates: [...get], faab: toWhole(getFaab) ?? 0 },
  };
  const parsed = parseTerms(raw);
  if (!parsed.ok) return { ok: false, terms: null, text: null, errors: parsed.errors, warnings: [] };
  const checks = validateOffer(parsed.terms, { rosters, faab, trades: config.scoring.trades, rules: rosterRules(config.league), lock });
  return { ok: checks.errors.length === 0, terms: parsed.terms, text: canonicalTerms(parsed.terms), errors: checks.errors, warnings: checks.warnings };
}

/**
 * Read back canonical trade terms (lib/trades.js canonicalTerms). null if the
 * text is not in that shape.
 */
export function readCanonicalTerms(text) {
  const lines = String(text ?? "").split("\n");
  if (lines.length !== 6) return null; // literal-ok: canonical terms are exactly six lines
  const key = (i, name) => new RegExp(`^${name}: ${SCALAR}$`).exec(lines[i] ?? "")?.[1];
  const side = (i, name) => {
    const m = new RegExp(`^${name}: \\{candidates: \\[(.*)\\], faab: (\\d+)\\}$`).exec(lines[i] ?? "");
    if (!m) return null;
    return { candidates: m[1].trim() ? m[1].split(", ").map(unquote) : [], faab: Number(m[2]) };
  };
  const [id, week, from, to] = [key(0, "id"), key(1, "week"), key(2, "from"), key(3, "to")];
  const fg = side(4, "from_gives"); // literal-ok: line index
  const tg = side(5, "to_gives"); // literal-ok: line index
  if (!id || !week || !from || !to || !fg || !tg || !/^\d+$/.test(week)) return null;
  return { id: unquote(id), week: Number(week), from: unquote(from), to: unquote(to), from_gives: fg, to_gives: tg };
}

/** The life of an offer from its record: open | accepted | withdrawn | declined. */
export function offerState(offer, accepted) {
  if (accepted) return "accepted";
  if (offer?.withdrawn_at) return "withdrawn";
  if (offer?.declined_at) return "declined";
  return "open";
}

/** "Team Alpha gives Zz Echo (R) + $5 · Team Bravo gives Zz Bravo (R)". */
export function describeTerms(terms, { names = new Map(), teamName = (t) => t } = {}) {
  const side = (s) => {
    const list = (s.candidates ?? []).map((c) => `${names.get(c)?.label ?? c} (${partyOf(c)})`).join(", ");
    if (!list) return s.faab ? formatFaab(s.faab) : "nothing";
    return s.faab ? `${list} + ${formatFaab(s.faab)}` : list;
  };
  return `${teamName(terms.from)} gives ${side(terms.from_gives)} · ${teamName(terms.to)} gives ${side(terms.to_gives)}`;
}
