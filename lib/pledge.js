/* ============================================================================
   PLEDGE — the Pledge Card: canonical form, commitment preimage, validation.
   ----------------------------------------------------------------------------
   docs/design.md section 5. A Pledge Card is a delegate's sealed bid sheet for
   one ballot:

     ballot: 3
     manager: m4
     bids:            # ordered by preference, at most cards.max_bids
       - candidate: D-ZZALPHA
         max: 24.5
       - candidate: R-ZZBRAVO
         max: 9.0

   Commitment = sha256(canonicalYaml(card) + "\n" + salt). The browser computes
   it with Web Crypto when the delegate seals the card; scripts/30 recomputes it
   with node:crypto from the reveal. Both MUST hash the same bytes, so both use
   THIS module to produce them, and the canonical form is defined here once:

     - keys in the fixed order ballot, manager, bids; inside a bid, candidate, max
     - bids keep the delegate's order (it is their preference ranking)
     - block style, two-space indent, `  - ` list items, LF line endings
     - `bids: []` for an empty card
     - numbers: ballot as an integer; max rounded to CANON_DECIMALS places, then
       the shortest decimal JavaScript prints, with at least one decimal digit
       (9 -> "9.0", 24.5 -> "24.5")
     - strings bare when safe, double-quoted otherwise (lib/yaml.js yamlScalar)
     - NO trailing newline: the preimage is canonicalYaml + "\n" + salt, so the
       salt sits on the line after the last bid

   Hashing itself happens outside lib/ (it needs node:crypto or Web Crypto).
   Pure, browser-safe: pledge/pledge.js imports this file directly.
   ============================================================================ */
import { yamlScalar, NL } from "./yaml.js";
import { isMissing } from "./na.js";
import { cheapestCompletion } from "./feasibility.js";
import { parseCivil, compareCivil } from "./calendar.js";

/* --------------------------------------------------------------------------
   Identifiers and fixed-point money
   -------------------------------------------------------------------------- */

/** A delegate id: m1, m2, ... Letters first so YAML never reads it as a number. */
export const MANAGER_ID = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/;
/** A candidate id: <party>-<SURNAME-SLUG>, e.g. D-ZZALPHA. */
export const CANDIDATE_ID = /^[A-Z]{1,3}-[A-Z0-9]+(?:-[A-Z0-9]+)*$/;
/** 32 lowercase hex characters (16 random bytes), generated in the browser. */
export const SALT = /^[0-9a-f]{32}$/;
/** A sha256 digest in lowercase hex. */
export const COMMITMENT = /^[0-9a-f]{64}$/;

/* Money is handled internally in integer micro-Favors so that a tick of 0.1
   never accumulates float drift (0.1 + 0.2 !== 0.3). */
export const MICRO = 1000000; // literal-ok: fixed-point unit, one millionth of a Favor
const CANON_DECIMALS = 6; // literal-ok: canonical card amounts keep at most six decimals, matching MICRO
const MAX_AMOUNT = 1000000000; // literal-ok: sanity bound on a bid, far above any reachable wealth

export const toMicro = (x) => Math.round(x * MICRO);
export const fromMicro = (m) => m / MICRO;

/** Decimal places in a tick: 0.1 -> 1, 0.05 -> 2, 1 -> 0. */
export function decimalsOf(x) {
  const s = String(x);
  if (s.includes("e-")) return Number(s.split("e-")[1]);
  const i = s.indexOf(".");
  return i === -1 ? 0 : s.length - i - 1;
}

/** ƒ22.0 — at least the tick's decimals, more if the amount has them. */
export function formatFavors(amount, tick) {
  const rounded = Math.round(amount * MICRO) / MICRO;
  const places = Math.max(decimalsOf(tick ?? 1), decimalsOf(rounded));
  return `ƒ${rounded.toFixed(places)}`;
}

/** The canonical text of a bid amount: 9 -> "9.0", 24.5 -> "24.5". */
export function canonicalNumber(x) {
  const factor = Math.pow(10, CANON_DECIMALS); // literal-ok: base-10 rounding to CANON_DECIMALS places
  const n = Math.round(x * factor) / factor;
  const s = String(Object.is(n, -0) ? 0 : n);
  return /[.e]/.test(s) ? s : `${s}.0`;
}

/* --------------------------------------------------------------------------
   Shape: normalising a raw card (from js-yaml or the browser form)
   -------------------------------------------------------------------------- */

const CARD_KEYS = ["ballot", "manager", "bids"];
const BID_KEYS = ["candidate", "max"];

/**
 * Check a raw card's SHAPE and return it in normal form. Does not look at the
 * pool or the calendar — validateCard() does that.
 *
 * @param {object} raw  {ballot, manager, bids: [{candidate, max}]}
 * @returns {{ok: boolean, card?: object, errors: string[]}}
 */
export function normaliseCard(raw) {
  const errors = [];
  if (raw === null || typeof raw !== "object" || Array.isArray(raw))
    return { ok: false, errors: ["a Pledge Card must be a mapping with ballot, manager and bids"] };

  for (const k of Object.keys(raw)) {
    if (!CARD_KEYS.includes(k)) errors.push(`unknown key "${k}" (a card has only ${CARD_KEYS.join(", ")})`);
  }
  const ballot = raw.ballot;
  if (!Number.isInteger(ballot) || ballot < 1) errors.push(`ballot must be a positive whole number, got ${JSON.stringify(ballot)}`);
  const manager = raw.manager;
  if (typeof manager !== "string" || !MANAGER_ID.test(manager))
    errors.push(`manager must be a delegate id like m4, got ${JSON.stringify(manager)}`);

  const rawBids = raw.bids === undefined || raw.bids === null ? [] : raw.bids;
  const bids = [];
  if (!Array.isArray(rawBids)) {
    errors.push("bids must be a list");
  } else {
    rawBids.forEach((b, i) => {
      const where = `bids[${i}]`;
      if (b === null || typeof b !== "object" || Array.isArray(b)) {
        errors.push(`${where} must be a mapping {candidate, max}`);
        return;
      }
      for (const k of Object.keys(b)) {
        if (!BID_KEYS.includes(k)) errors.push(`${where}: unknown key "${k}" (a bid has only candidate and max)`);
      }
      if (typeof b.candidate !== "string" || !CANDIDATE_ID.test(b.candidate))
        errors.push(`${where}: candidate must be an id like D-ZZALPHA, got ${JSON.stringify(b.candidate)}`);
      if (typeof b.max !== "number" || !Number.isFinite(b.max) || b.max <= 0 || b.max > MAX_AMOUNT)
        errors.push(`${where}: max must be a positive number of Favors, got ${JSON.stringify(b.max)}`);
      bids.push({ candidate: b.candidate, max: typeof b.max === "number" ? Number(canonicalNumber(b.max)) : b.max });
    });
  }
  if (errors.length) return { ok: false, errors };
  return { ok: true, card: { ballot, manager, bids }, errors: [] };
}

/* --------------------------------------------------------------------------
   Canonical form and the commitment preimage
   -------------------------------------------------------------------------- */

/**
 * The canonical YAML text of a card (no trailing newline). Throws on a card
 * whose shape is wrong: there is no canonical form of an invalid card.
 */
export function canonicalYaml(card) {
  const n = normaliseCard(card);
  if (!n.ok) throw new TypeError(`not a valid Pledge Card: ${n.errors.join("; ")}`);
  const c = n.card;
  const lines = [`ballot: ${c.ballot}`, `manager: ${yamlScalar(c.manager)}`];
  if (c.bids.length === 0) {
    lines.push("bids: []");
  } else {
    lines.push("bids:");
    for (const b of c.bids) {
      lines.push(`  - candidate: ${yamlScalar(b.candidate)}`);
      lines.push(`    max: ${canonicalNumber(b.max)}`);
    }
  }
  return lines.join(NL);
}

/** The exact text whose sha256 is the commitment. */
export function commitmentPreimage(card, salt) {
  if (typeof salt !== "string" || !SALT.test(salt)) throw new TypeError("salt must be 32 lowercase hex characters");
  return `${canonicalYaml(card)}${NL}${salt}`;
}

/** Lowercase hex of a byte array (Uint8Array or ArrayBuffer). For both runtimes. */
export function toHex(bytes) {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const HEX = 16; // literal-ok: hexadecimal radix
  const WIDTH = 2; // literal-ok: two hex digits per byte
  return Array.from(view, (b) => b.toString(HEX).padStart(WIDTH, "0")).join("");
}

/* --------------------------------------------------------------------------
   The two blocks the delegate posts
   -------------------------------------------------------------------------- */

/**
 * The commitment block (submit before the commit deadline). YAML, so the Chair's
 * manual ingest script reads it with the same parser as everything else.
 */
export function commitBlock({ ballot, manager, commitment, note }) {
  if (!COMMITMENT.test(commitment ?? "")) throw new TypeError("commitment must be 64 lowercase hex characters");
  const head = note ? [`# ${note}`] : [];
  return [...head, `ballot: ${ballot}`, `manager: ${yamlScalar(manager)}`, `commitment: ${commitment}`].join(NL) + NL;
}

/** The reveal block (keep private; submit between the deadlines): the card plus its salt. */
export function revealBlock(card, salt, note) {
  commitmentPreimage(card, salt); // validates both
  const head = note ? [`# ${note}`] : [];
  return [...head, canonicalYaml(card), `salt: ${salt}`].join(NL) + NL;
}

/* Metadata keys the ingest and pull scripts add to the files they write. They are
   not part of the card and are ignored when the card is rebuilt. server_at is the
   Firebase server timestamp (an ISO instant) of a pledge pulled from Firebase. */
const FILE_META_KEYS = ["committed_at", "revealed_at", "source", "server_at"];

/**
 * Split a parsed reveal (block or file) into the card and the salt.
 * @returns {{ok: boolean, card?: object, salt?: string, errors: string[]}}
 */
export function parseRevealObject(obj) {
  if (obj === null || typeof obj !== "object" || Array.isArray(obj))
    return { ok: false, errors: ["a reveal must be a mapping: the card's ballot, manager and bids, plus salt"] };
  const { salt, ...rest } = obj;
  for (const k of FILE_META_KEYS) delete rest[k];
  const errors = [];
  if (typeof salt !== "string" || !SALT.test(salt)) errors.push("salt must be the 32 hex characters shown with your reveal");
  const n = normaliseCard(rest);
  errors.push(...n.errors);
  if (errors.length) return { ok: false, errors };
  return { ok: true, card: n.card, salt, errors: [] };
}

/**
 * Read a parsed commitment (block or file).
 * @returns {{ok: boolean, ballot?: number, manager?: string, commitment?: string, errors: string[]}}
 */
export function parseCommitObject(obj) {
  if (obj === null || typeof obj !== "object" || Array.isArray(obj))
    return { ok: false, errors: ["a commitment must be a mapping with ballot, manager and commitment"] };
  const errors = [];
  for (const k of Object.keys(obj)) {
    if (![...["ballot", "manager", "commitment"], ...FILE_META_KEYS].includes(k)) errors.push(`unknown key "${k}"`);
  }
  if (!Number.isInteger(obj.ballot) || obj.ballot < 1) errors.push("ballot must be a positive whole number");
  if (typeof obj.manager !== "string" || !MANAGER_ID.test(obj.manager)) errors.push("manager must be a delegate id like m4");
  const commitment = typeof obj.commitment === "string" ? obj.commitment.trim().toLowerCase() : obj.commitment;
  if (typeof commitment !== "string" || !COMMITMENT.test(commitment))
    errors.push("commitment must be the 64 hex characters shown on your Pledge Card");
  if (errors.length) return { ok: false, errors };
  return { ok: true, ballot: obj.ballot, manager: obj.manager, commitment, errors: [] };
}

/* --------------------------------------------------------------------------
   The pool, normalised
   -------------------------------------------------------------------------- */

const priceOf = (e) => [e.p_lock, e.p, e.price, e.reference_price].find((v) => v !== undefined);

/* Party status as the price lock writes it (meta.parties: {D: {status: open |
   final | closed}}) or as generated/state.js does (parties: {D: {open: bool}}).
   A party at its FINAL ballot is still in this auction, so party_min applies. */
const PARTY_IN_AUCTION = ["open", "final"];
function openFromParties(parties) {
  if (!parties || typeof parties !== "object" || Array.isArray(parties)) return undefined;
  return Object.entries(parties)
    .filter(([, s]) => s && (s.open === true || PARTY_IN_AUCTION.includes(s.status)))
    .map(([p]) => p);
}

/**
 * Normalise a ballot's pool into candidates and individual lots.
 *
 * Accepts the shapes a price lock or generated/*.js may carry:
 *   - an array of candidate entries
 *   - { candidates: [...] | {id: entry}, open_parties?: [...] }   (also `pool:`)
 * Each entry: { candidate | id, party?, p_lock | p | price | reference_price,
 *   reserve?, lots? (default 1), name? | label?, eligible? }. An entry with
 *   eligible: false is not in the pool. party defaults to the id's prefix.
 *
 * A pooled candidate with no price is an error, never a free lot (GUARDRAIL 2).
 *
 * @returns {{candidates: object[], lots: object[], openParties: string[]}}
 *   candidates: {candidate, party, name, p_lock, reserve, reserve_micro, lots}
 *   lots:       {lot_id, candidate, party, p_lock, reserve, reserve_micro, index, of}
 */
export function normalisePool(pool, { league, scoring }) {
  let entries = pool;
  let openParties;
  if (pool && !Array.isArray(pool) && typeof pool === "object") {
    openParties = pool.open_parties ?? openFromParties(pool.parties ?? pool.meta?.parties);
    entries = pool.candidates ?? pool.pool ?? [];
    if (!Array.isArray(entries)) entries = Object.entries(entries).map(([id, e]) => ({ candidate: id, ...e }));
  }
  if (!Array.isArray(entries)) throw new TypeError("pool must be a list of candidates");

  const lotContracts = scoring.auction.lot_contracts;
  const candidates = [];
  const seen = new Set();
  for (const e of entries) {
    if (e.eligible === false || e.in_pool === false) continue;
    const id = e.candidate ?? e.id;
    if (typeof id !== "string" || !CANDIDATE_ID.test(id)) throw new TypeError(`pool entry has no valid candidate id: ${JSON.stringify(id)}`);
    if (seen.has(id)) throw new TypeError(`${id} appears twice in the pool`);
    seen.add(id);
    const party = e.party ?? id.split("-")[0];
    const p = priceOf(e);
    if (isMissing(p) || typeof p !== "number") throw new TypeError(`${id} is in the pool with no lock price`);
    const reserveMicro = typeof e.reserve === "number" && Number.isFinite(e.reserve) ? toMicro(e.reserve) : toMicro(lotContracts * p);
    const lots = e.lots === undefined || e.lots === null ? 1 : e.lots;
    if (!Number.isInteger(lots) || lots < 1) throw new TypeError(`${id}: lots must be a positive whole number`);
    candidates.push({
      candidate: id, party, name: e.name ?? e.label ?? id, p_lock: p,
      reserve: fromMicro(reserveMicro), reserve_micro: reserveMicro, lots,
    });
  }

  const lots = [];
  for (const c of candidates) {
    for (let i = 1; i <= c.lots; i++) {
      lots.push({
        lot_id: c.lots === 1 ? c.candidate : `${c.candidate}#${i}`,
        candidate: c.candidate, party: c.party, p_lock: c.p_lock,
        reserve: c.reserve, reserve_micro: c.reserve_micro, index: i, of: c.lots,
      });
    }
  }

  const parties = league.parties ?? [];
  const open = Array.isArray(openParties)
    ? parties.filter((p) => openParties.includes(p))
    : parties.filter((p) => candidates.some((c) => c.party === p));
  return { candidates, lots, openParties: open };
}

/* --------------------------------------------------------------------------
   Validation against the ballot, the delegate and the pool
   -------------------------------------------------------------------------- */

/**
 * Validate a (shape-valid) card for one ballot and delegate.
 *
 * Card-level errors (wrong ballot, wrong delegate) make the whole card unusable.
 * Bid-level problems drop that bid only, with a reason; the rest still count. A
 * card longer than cards.max_bids keeps its first max_bids entries (they are the
 * delegate's top preferences) and drops the rest.
 *
 * @param {object} card
 * @param {{pool: object, ballot: number, manager: string, league: object, scoring: object}} ctx
 *   pool is normalisePool() output or anything it accepts
 * @returns {{ok: boolean, errors: string[], bids: {rank, candidate, party, max, max_micro, reserve_micro}[],
 *            dropped: {rank, candidate, reason}[]}}
 */
export function validateCard(card, { pool, ballot, manager, league, scoring }) {
  const norm = pool && pool.lots && pool.candidates ? pool : normalisePool(pool, { league, scoring });
  const byId = new Map(norm.candidates.map((c) => [c.candidate, c]));
  const errors = [];
  if (card.ballot !== ballot) errors.push(`this card is for ballot ${card.ballot}, not ballot ${ballot}`);
  if (card.manager !== manager) errors.push(`this card belongs to ${card.manager}, not ${manager}`);
  if (errors.length) return { ok: false, errors, bids: [], dropped: [] };

  const tick = scoring.auction.bid_tick;
  const tickMicro = toMicro(tick);
  const maxBids = league.cards.max_bids;
  const bids = [];
  const dropped = [];
  const seen = new Set();
  card.bids.forEach((b, i) => {
    const rank = i + 1;
    const drop = (reason) => dropped.push({ rank, candidate: b.candidate, reason });
    if (i >= maxBids) return drop(`beyond the first ${maxBids} entries a card may hold`);
    if (seen.has(b.candidate)) return drop("a repeat of an earlier entry");
    seen.add(b.candidate);
    const c = byId.get(b.candidate);
    if (!c) return drop("not in this ballot's pool");
    const m = toMicro(b.max);
    if (m % tickMicro !== 0) return drop(`${formatFavors(b.max, tick)} is not a multiple of the ${formatFavors(tick, tick)} tick`);
    if (m < c.reserve_micro) return drop(`${formatFavors(b.max, tick)} is below the reserve ${formatFavors(c.reserve, tick)}`);
    bids.push({ rank, candidate: b.candidate, party: c.party, max: fromMicro(m), max_micro: m, reserve_micro: c.reserve_micro });
  });
  return { ok: true, errors: [], bids, dropped };
}

/**
 * Advice for the delegate while they build a card. Never blocks anything —
 * the resolver enforces the rules — but says where the card will leave them
 * short. Returns a list of { level: "warn" | "info", message }.
 *
 * @param {object} card
 * @param {{pool, wealth: number|undefined, league, scoring}} ctx
 */
export function cardHints(card, { pool, wealth, league, scoring }) {
  const norm = pool && pool.lots && pool.candidates ? pool : normalisePool(pool, { league, scoring });
  const tick = scoring.auction.bid_tick;
  const { min, max, party_min: partyMin } = league.holdings;
  const hints = [];
  const byId = new Map(norm.candidates.map((c) => [c.candidate, c]));
  const listed = [...new Set(card.bids.map((b) => b.candidate))].filter((id) => byId.has(id)).map((id) => byId.get(id));

  if (card.bids.length === 0) {
    hints.push({ level: "warn", message: "An empty card wins nothing. Your cash carries over to the next ballot." });
    return hints;
  }
  if (card.bids.length > league.cards.max_bids)
    hints.push({ level: "warn", message: `Only the first ${league.cards.max_bids} entries count.` });
  for (const p of norm.openParties) {
    const n = listed.filter((c) => c.party === p).length;
    if (n < partyMin)
      hints.push({ level: "warn", message: `List at least ${partyMin} ${p} candidate${partyMin === 1 ? "" : "s"}: you must hold ${partyMin} from each open party, and you can only be filled from your own card.` });
  }
  if (listed.length < min)
    hints.push({ level: "warn", message: `List at least ${min} candidates: you must hold ${min} to ${max} stakes.` });

  if (!isMissing(wealth) && typeof wealth === "number") {
    const wealthMicro = toMicro(wealth);
    const slots = [];
    for (const p of norm.openParties) for (let i = 0; i < partyMin; i++) slots.push({ id: `${p}${i}`, classes: [p] });
    for (let i = slots.length; i < min; i++) slots.push({ id: `any${i}`, classes: norm.openParties });
    const assets = listed.map((c) => ({ id: c.candidate, class: c.party, cost: c.reserve_micro }));
    const cheapest = cheapestCompletion({ slots, assets });
    if (cheapest.feasible && cheapest.cost > wealthMicro)
      hints.push({ level: "warn", message: `Even at reserve, the cheapest legal set from your card costs ${formatFavors(fromMicro(cheapest.cost), tick)}, more than your ${formatFavors(wealth, tick)}. You would end up short.` });
    for (const b of card.bids) {
      if (toMicro(b.max) > wealthMicro)
        hints.push({ level: "info", message: `Your ${b.candidate} bid is above your wealth, so it can never be valid; you could still be filled at reserve.` });
    }
  }
  return hints;
}

/* --------------------------------------------------------------------------
   Submission windows (docs/design.md sections 2 and 5)
   -------------------------------------------------------------------------- */

/**
 * May a commitment or a reveal be accepted at civil time `at`?
 *
 *   commit  from the price lock (locks_at) until commit_deadline, exclusive.
 *           Before the lock the pool is unknown; after the deadline it is late.
 *   reveal  from commit_deadline until reveal_deadline, exclusive. Earlier would
 *           leak the card while others can still commit; later is too late and
 *           the card counts as missing.
 *
 * @param {"commit"|"reveal"} kind
 * @param {object} ballot  one entry of lib/calendar.js buildBallots()
 * @param {string|object} at  civil datetime in the league timezone
 * @returns {{ok: boolean, reason: string|null}}
 */
export function submissionWindow(kind, ballot, at) {
  const t = typeof at === "string" ? parseCivil(at) : at;
  const lock = parseCivil(ballot.locks_at);
  const commit = parseCivil(ballot.commit_deadline);
  const reveal = parseCivil(ballot.reveal_deadline);
  const name = `${ballot.label} (ballot ${ballot.ballot})`;
  if (kind === "commit") {
    if (compareCivil(t, lock) < 0)
      return { ok: false, reason: `${name} has not locked yet: commitments open at ${ballot.locks_at}, once the pool is set` };
    if (compareCivil(t, commit) >= 0)
      return { ok: false, reason: `the commit deadline for ${name} was ${ballot.commit_deadline}: this commitment is late` };
    return { ok: true, reason: null };
  }
  if (kind === "reveal") {
    if (compareCivil(t, commit) < 0)
      return { ok: false, reason: `reveals for ${name} open at the commit deadline, ${ballot.commit_deadline}. Posting now would show your card to delegates who can still commit — keep it private until then` };
    if (compareCivil(t, reveal) >= 0)
      return { ok: false, reason: `the reveal deadline for ${name} was ${ballot.reveal_deadline}: this reveal is late and the card counts as missing` };
    return { ok: true, reason: null };
  }
  throw new TypeError(`unknown submission kind "${kind}"`);
}
