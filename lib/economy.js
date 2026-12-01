/* ============================================================================
   ECONOMY — the ledger that turns auctions and lock prices into wealth.
   ----------------------------------------------------------------------------
   docs/design.md sections 6 and 7. For delegate m entering ballot k with W(k):

       cash(k)   = W(k) - sum of prices paid at ballot k
       W(k+1)    = cash(k) x cash_carry_rate
                   + sum over lots held of lot_contracts x P(k+1)
                   + stipend

   Every component is its own ledger row, so every number is auditable:

       bNN:<manager>:<candidate|_>:<kind>

       mark        lot_contracts x (P(NN) - p_lock(NN-1))
       premium     -(price - reserve), bought at NN-1, realised at NN
       cash_carry  cash x (cash_carry_rate - 1)        (0 at the default)
       stipend     the stipend
       settlement  at the Roll Call: payout - reserve for a lot held to settlement
       dividend    delegate dividends (lib/dividends.js): lot_contracts x
                   delegate_payout x delegates won / pledged delegates, per
                   contest, to the lot held over the contest's date; plus, on
                   an early contest, the early-state bonus lot_contracts x
                   early_state_bonus x delegates won / contest_delegates
       dividend_adjustment   a later revision of that contest: new value minus
                   what was already credited. Never below the wealth floor.

   A dividend row's id carries the contest: bNN:<manager>:<candidate>:dividend:<contest-id>.

   NN in a row id is the STEP that realises the row: the ballot whose price lock
   scores it (ledger file league/ledger/ballot-NN.yml). A ruling on a ledger row
   names that step as target.ballot. The Roll Call is the step after the season's
   final ballot (final ballot + 1); its rows live in league/ledger/roll-call.yml.

   THE IDENTITY. The rows of a step sum to the change in a delegate's net worth,
   where net worth = liquid wealth + escrow, and escrow is the reserve value of
   lots held to settlement (design section 7: a party's final-ballot lots are not
   cashed out at the next lock). Liquid wealth is exactly the design formula
   above; escrow is spendable by nobody until the Roll Call pays it out.

   NA (GUARDRAIL 2). A missing lock price makes the `mark` NA with
   needs_adjudication, and the delegate's wealth NA until the Chair rules in
   league/overrides.yml. Rulings are inputs applied after the automated value
   (lib/overrides.js), so recomputing the season from scratch replays them
   (GUARDRAIL 4). A voided row does not count at all; an NA row poisons the sum.

   Ported from the midterms ledger: makeRow's stable ids, NA handling and
   scoring_version stamping; the "one winner implies siblings lost" rule lives in
   lib/settlement.js.

   Pure. No clock, no IO, no config imports: config arrives as an argument.
   ============================================================================ */
import { NA, isNA, isMissing, sum, decode } from "./na.js";
import { applyOverrides } from "./overrides.js";
import { lastBallotByParty, ballotTag, compareCivil, parseCivil } from "./calendar.js";
import { resolveNominees } from "./settlement.js";
import { DIVIDEND_KINDS, prepareContests, dividendValue, earlyBonusValue, inForce, creditKey } from "./dividends.js";

export const ROW_KINDS = Object.freeze(["mark", "premium", "cash_carry", "stipend", "settlement", ...DIVIDEND_KINDS]);
export const NO_CANDIDATE = "_";

const DP = 2; // literal-ok: decimal places kept on a Favors value
const EPSILON = 1e-6; // literal-ok: floating-point tolerance on a Favors identity check

/** Round a Favors value; NA stays NA; -0 becomes 0. */
export function roundFavors(n) {
  if (isMissing(n)) return NA;
  const r = Number(n.toFixed(DP));
  return r === 0 ? 0 : r;
}

/* --------------------------------------------------------------------------
   Row identity
   -------------------------------------------------------------------------- */

/**
 * `b04:m3:D-ZZALPHA:mark`. Deterministic from (step, manager, candidate, kind)
 * and nothing else, so a re-score lands on the row a ruling already names.
 * A `discriminator` (a dividend's contest id) is appended when one step can
 * hold several rows of one kind for one candidate:
 * `b07:m3:D-ZZALPHA:dividend:dem-2028-zz-first`.
 */
export function rowId({ ballot, manager, candidate = NO_CANDIDATE, kind, discriminator }) {
  const base = `b${ballotTag(ballot)}:${manager}:${candidate ?? NO_CANDIDATE}:${kind}`;
  return discriminator === undefined || discriminator === null ? base : `${base}:${discriminator}`;
}

/** A league-wide lock-price row: `b04:price:D-ZZALPHA`. */
export function priceRowId({ ballot, candidate }) {
  return `b${ballotTag(ballot)}:price:${candidate}`;
}

/**
 * One ledger row. `value` NA marks the row needs_adjudication unless it is
 * merely awaiting a result that has not happened yet (a Roll Call row before the
 * convention), which is a pending fact rather than a gap.
 */
export function makeRow({ ballot, manager, candidate = NO_CANDIDATE, kind, value, inputs = {}, scoringVersion, awaitingResult = false, lotBallot, discriminator }) {
  const v = isMissing(value) ? NA : roundFavors(value);
  const row = {
    id: rowId({ ballot, manager, candidate, kind, discriminator }),
    ballot,
    manager,
    candidate,
    kind,
    value: v,
    needs_adjudication: isNA(v) && !awaitingResult,
    inputs,
    scoring_version: scoringVersion,
  };
  if (awaitingResult) row.awaiting_result = true;
  if (lotBallot !== undefined) row.lot_ballot = lotBallot;
  return row;
}

/** What a row adds to a delegate's net worth: nothing if voided, NA if unknown. */
export function contribution(row) {
  if (row.voided) return 0;
  return isMissing(row.value) ? NA : row.value;
}

/* --------------------------------------------------------------------------
   Lock files (league/prices/ballot-NN.yml, written by scripts/10_price_lock.mjs)
   -------------------------------------------------------------------------- */

const LIST_KEYS = ["candidates", "pool", "prices", "rows"];
const PRICE_KEYS = ["p", "p_lock", "price", "reference_price"];

export function partyOf(candidate) {
  const i = String(candidate).indexOf("-");
  return i > 0 ? String(candidate).slice(0, i) : null;
}

/**
 * Normalise a price-lock document into { ballot, parties, candidates:
 * [{candidate, party, p, eligible, lots, reserve, needs_review, name}] }.
 * scripts/10_price_lock.mjs writes `candidates` as a mapping keyed by id
 * ({party, label, p, eligible, lots, reserve, flags}) and `meta.parties` as
 * {D: {status: open|final|closed}}; a list under candidates | pool | prices |
 * rows and the price keys p | p_lock | price | reference_price are accepted too.
 * A missing or null price is NA, never 0.
 */
export function normaliseLock(doc, ballot) {
  const out = { ballot: doc?.meta?.ballot ?? doc?.ballot ?? ballot, candidates: [], parties: doc?.meta?.parties ?? doc?.parties ?? null };
  if (!doc || typeof doc !== "object") return out;
  // What the lock saw of league/results.yml (lib/dividends.js contestSnapshot);
  // null on a lock written before the field existed.
  out.contest_revisions = Array.isArray(doc.meta?.contest_revisions) ? doc.meta.contest_revisions : null;
  let key = LIST_KEYS.find((k) => Array.isArray(doc[k]));
  let entries;
  if (key) entries = doc[key];
  else {
    key = LIST_KEYS.find((k) => doc[k] && typeof doc[k] === "object");
    entries = key ? Object.entries(doc[key]).map(([id, v]) => ({ id, ...(typeof v === "object" ? v : { p: v }) })) : [];
  }
  for (const e of entries) {
    const candidate = e.candidate ?? e.id;
    if (!candidate) continue;
    const priceKey = PRICE_KEYS.find((k) => k in e);
    const raw = priceKey ? decode(e[priceKey]) : undefined;
    out.candidates.push({
      candidate,
      party: e.party ?? partyOf(candidate),
      p: isMissing(raw) ? NA : raw,
      eligible: e.eligible ?? e.in_pool ?? (key === "pool" ? true : null),
      lots: e.lots ?? null,
      reserve: isMissing(decode(e.reserve)) ? null : decode(e.reserve),
      needs_review: e.needs_review ?? (Array.isArray(e.flags) && e.flags.includes("needs_review")),
      name: e.name ?? e.label ?? null,
    });
  }
  return out;
}

/** League-wide price rows for one lock, so the Chair's price rulings apply. */
export function priceRows({ ballot, lock, scoringVersion }) {
  return lock.candidates.map((c) => ({
    id: priceRowId({ ballot, candidate: c.candidate }),
    ballot,
    candidate: c.candidate,
    party: c.party,
    kind: "price",
    value: c.p,
    needs_adjudication: isNA(c.p),
    scoring_version: scoringVersion,
  }));
}

/* --------------------------------------------------------------------------
   Party close (design section 7)
   -------------------------------------------------------------------------- */

/**
 * The ballot at which each party closes: the first lock where some candidate of
 * that party has P >= presumptive_threshold, else the party's last ballot in the
 * calendar. That ballot is the party's FINAL ballot; its lots are held to
 * settlement.
 *
 * @param {object} args
 *   calendar   buildBallots() output
 *   prices     { [ballot]: Map<candidate, {p, party}> } effective lock prices
 *   parties    ["D", "R"]
 *   threshold  scoring.endgame.presumptive_threshold
 *   lockParties { [ballot]: {D: {status}} } as recorded in each lock's meta.parties;
 *              a party recorded "final" at a lock closes there (the price lock
 *              is the authority on what that lock decided)
 * @returns {{[party]: {ballot, reason: "presumptive"|"last_ballot"|"lock_record", candidate, p, provisional}}}
 *   `provisional` is true while the close rests on the calendar and some lock up
 *   to it has not happened yet (a later lock could still close the party early).
 */
export function partyCloses({ calendar, prices, parties, threshold, lockParties = {} }) {
  const last = lastBallotByParty(calendar, parties);
  const out = {};
  for (const party of parties) {
    const lastBallot = last[party];
    let found = null;
    let missingLock = false;
    for (const b of calendar) {
      if (b.ballot > lastBallot) break;
      const map = prices[b.ballot];
      if (!map) { missingLock = true; continue; }
      let best = null;
      for (const [candidate, row] of map) {
        if ((row.party ?? partyOf(candidate)) !== party || isMissing(row.p)) continue;
        if (row.p >= threshold && (!best || row.p > best.p)) best = { candidate, p: row.p };
      }
      if (best) { found = { ballot: b.ballot, reason: "presumptive", ...best, provisional: missingLock }; break; }
      const recorded = lockParties[b.ballot]?.[party]?.status;
      if (recorded === "final" && b.ballot < lastBallot) {
        found = { ballot: b.ballot, reason: "lock_record", candidate: null, p: null, provisional: missingLock };
        break;
      }
    }
    out[party] = found ?? { ballot: lastBallot, reason: "last_ballot", candidate: null, p: null, provisional: missingLock };
  }
  return out;
}

/* --------------------------------------------------------------------------
   One closing window: ballot k's lots, scored at lock k+1
   -------------------------------------------------------------------------- */

/**
 * The rows that close ballot k's holding window at lock `ballot` (= k+1).
 *
 * @param {object} args
 *   ballot       the step being scored (k+1); rows are tagged with it
 *   lotBallot    k, the ballot whose lots these are
 *   managers     manager ids, in order
 *   lots         ballot k's lots [{lot_id, candidate, party, reserve, p_lock, winner, price}]
 *   opening      { [manager]: wealth entering ballot k (number or NA) }
 *   prices       Map<candidate, {p}> at lock k+1 (rulings applied)
 *   heldParties  parties whose final ballot is k: their lots are held to settlement
 *   scoring      config/scoring.yml
 * @returns {{rows, cash, held, formula}}
 *   cash     { [manager]: cash(k) }
 *   held     { [manager]: lots moved into escrow }
 *   formula  { [manager]: W(k+1) by the design formula, before rulings }
 */
export function closingRows({ ballot, lotBallot, managers, lots, opening, prices, heldParties = [], scoring }) {
  const lot = scoring.auction.lot_contracts;
  const { stipend, cash_carry_rate: carry } = scoring.economy;
  const version = scoring.meta.version;
  const heldSet = new Set(heldParties);
  const rows = [];
  const cash = {};
  const held = {};
  const formula = {};

  for (const m of managers) {
    const won = lots.filter((l) => l.winner === m);
    const spent = sum(won.map((l) => l.price));
    const c = isMissing(opening[m]) ? NA : roundFavors(opening[m] - spent);
    cash[m] = c;
    held[m] = [];
    const values = [];

    for (const l of won) {
      const party = l.party ?? partyOf(l.candidate);
      const lotInputs = { lot_id: l.lot_id ?? null, price: l.price, reserve: l.reserve, p_lock: l.p_lock };
      if (heldSet.has(party)) {
        held[m].push({ ...l, party, ballot: lotBallot });
      } else {
        const pNext = prices.get(l.candidate)?.p;
        const missing = isMissing(pNext) || isMissing(l.p_lock);
        const markValue = missing ? NA : lot * (pNext - l.p_lock);
        rows.push(makeRow({
          ballot, manager: m, candidate: l.candidate, kind: "mark", value: markValue, scoringVersion: version, lotBallot,
          inputs: {
            ...lotInputs,
            p_next: isMissing(pNext) ? null : pNext,
            lot_contracts: lot,
            gap: isMissing(pNext) ? `no lock price for ${l.candidate} at ballot ${ballot}` : isMissing(l.p_lock) ? "no p_lock on the ballot record" : null,
          },
        }));
        values.push(missing ? NA : lot * pNext);
      }
      rows.push(makeRow({
        ballot, manager: m, candidate: l.candidate, kind: "premium", value: -(l.price - l.reserve),
        scoringVersion: version, lotBallot, inputs: lotInputs,
      }));
    }

    const carryValue = carry === 1 ? 0 : isMissing(c) ? NA : c * (carry - 1);
    rows.push(makeRow({
      ballot, manager: m, kind: "cash_carry", value: carryValue, scoringVersion: version,
      inputs: { cash: isMissing(c) ? null : c, cash_carry_rate: carry, gap: isMissing(carryValue) ? "cash is unknown" : null },
    }));
    rows.push(makeRow({ ballot, manager: m, kind: "stipend", value: stipend, scoringVersion: version, inputs: { stipend } }));

    const liquid = sum([isMissing(c) ? NA : c * carry, ...values, stipend]);
    formula[m] = roundFavors(liquid);
  }
  return { rows, cash, held, formula };
}

/* --------------------------------------------------------------------------
   The Roll Call step
   -------------------------------------------------------------------------- */

/**
 * The Roll Call rows: the final ballot's premiums (realised now), and one
 * settlement row per lot held to settlement, worth payout - reserve where payout
 * is lot_contracts x settlement_payout for the nominee and 0 for every sibling.
 * A party with no recorded nominee leaves its rows NA and awaiting_result: an
 * unrecorded result is unknown, not a loss. No stipend, no cash carry.
 */
export function rollCallRows({ ballot, lotBallot, managers, lots, held, outcomes, scoring }) {
  const lot = scoring.auction.lot_contracts;
  const payoutPerLot = lot * scoring.endgame.settlement_payout;
  const version = scoring.meta.version;
  const rows = [];
  const newlyHeld = {};
  const payouts = {};

  for (const m of managers) {
    const won = lots.filter((l) => l.winner === m);
    newlyHeld[m] = won.map((l) => ({ ...l, party: l.party ?? partyOf(l.candidate), ballot: lotBallot }));
    for (const l of won) {
      rows.push(makeRow({
        ballot, manager: m, candidate: l.candidate, kind: "premium", value: -(l.price - l.reserve),
        scoringVersion: version, lotBallot,
        inputs: { lot_id: l.lot_id ?? null, price: l.price, reserve: l.reserve, p_lock: l.p_lock },
      }));
    }
    const all = [...(held[m] ?? []), ...newlyHeld[m]];
    const paid = [];
    for (const h of all) {
      const result = outcomes[h.candidate];
      const known = result !== undefined;
      const payout = known ? (result.won ? payoutPerLot : 0) : NA;
      paid.push(payout);
      rows.push(makeRow({
        ballot, manager: m, candidate: h.candidate, kind: "settlement",
        value: known ? payout - h.reserve : NA, awaitingResult: !known, scoringVersion: version, lotBallot: h.ballot,
        inputs: {
          lot_id: h.lot_id ?? null, reserve: h.reserve, price: h.price, payout: known ? payout : null,
          won: known ? result.won : null, source: known ? result.source : null,
          gap: known ? null : `no nominee recorded for party ${h.party}`,
        },
      }));
    }
    payouts[m] = roundFavors(sum(paid));
  }
  return { rows, held: newlyHeld, payouts };
}

/* --------------------------------------------------------------------------
   Delegate dividends (lib/dividends.js)
   -------------------------------------------------------------------------- */

/**
 * The dividend rows credited at step `ballot`. For every contest with a
 * revision credited there, the latest such revision is in force, and every lot
 * of the contest's holding ballot on a candidate of that party gets
 *
 *   value = delegate_component + early_component
 *   delegate_component = lot_contracts x delegate_payout x delegates won / pledged
 *   early_component    = lot_contracts x early_state_bonus x delegates won / contest_delegates
 *                        on an early contest (lib/dividends.js contestLink), else 0;
 *                        also 0 on a superseded early revision that broke a
 *                        contest_delegates rule (inputs.early_withheld says why)
 *
 * (each component rounded to the cent; both are in the row's inputs) as a `dividend` row the first time anything is credited for that lot and
 * contest, and as a `dividend_adjustment` (value - credited so far) after. A
 * row worth exactly 0 is not written (a candidate who won nothing, or a
 * revision that did not change this lot's value).
 *
 * @param {object} args
 *   ballot    the step being scored (the row's NN)
 *   contests  prepareContests().contests
 *   lotsOf    (n) => ballot n's won lots, or null when ballot n has no record
 *   credited  Map<creditKey, Favors> already credited at earlier steps
 *   scoring   config/scoring.yml
 * @returns {{rows, issues, touched}}
 *   touched  { [manager]: ["contest <id> revision <i> (recorded_at ...)"] }: every
 *            delegate holding a stake of the contest's party in its holding
 *            ballot, whether or not a row was written (a revision that takes a
 *            candidate to 0 writes none), for the sealed-ballot guard
 */
export function dividendRows({ ballot, contests, lotsOf, credited, scoring }) {
  const rows = [];
  const issues = [];
  const touched = {};
  for (const c of contests) {
    const now = c.revisions.filter((r) => r.credit === ballot);
    if (!now.length || c.holding_ballot === null) continue;
    const rev = now[now.length - 1];
    const k = c.holding_ballot;
    const lots = lotsOf(k);
    if (!lots) {
      issues.push({ level: "error", message: `contest ${c.id}: ballot ${k} has no resolved record (league/ballots/ballot-${ballotTag(k)}.yml), so the stakes held over it cannot be paid` });
      continue;
    }
    const lot = scoring.auction.lot_contracts;
    const payout = scoring.results.delegate_payout;
    // The early-state bonus: only on an early contest. prepareContests has
    // already refused one whose LATEST revision lacks contest_delegates (or
    // hands out more than it); an earlier such revision, superseded by a
    // corrected one, is withheld: no early component while it is in force, and
    // the corrected revision credits the bonus as an ordinary adjustment.
    const withheld = c.early ? rev.early_withheld ?? null : null;
    const bonus = c.early ? scoring.results.early_state_bonus : null;
    if (c.early && !(typeof bonus === "number" && bonus >= 0)) {
      issues.push({ level: "error", message: `contest ${c.id} is an early contest, but config/scoring.yml has no results.early_state_bonus` });
      continue;
    }
    for (const l of lots) {
      if ((l.party ?? partyOf(l.candidate)) !== c.party) continue;
      const label = `contest ${c.id} revision ${rev.index} (recorded_at ${rev.recorded_at})`;
      if (!(touched[l.winner] ?? []).includes(label)) touched[l.winner] = [...(touched[l.winner] ?? []), label];
      const won = rev.delegates[l.candidate] ?? 0;
      // Two components, each rounded to the cent, so the inputs sum to the value.
      const delegateComponent = roundFavors(dividendValue({ lotContracts: lot, payout, won, pledged: c.pledged }));
      const earlyComponent = c.early && withheld === null
        ? roundFavors(earlyBonusValue({ lotContracts: lot, bonus, won, contestDelegates: rev.contest_delegates }))
        : 0;
      const value = roundFavors(delegateComponent + earlyComponent);
      const key = creditKey({ contest: c.id, lotBallot: k, lotId: l.lot_id, candidate: l.candidate, manager: l.winner });
      const before = credited.get(key);
      const amount = before === undefined ? value : roundFavors(value - before);
      if (amount === 0) continue;
      rows.push(makeRow({
        ballot, manager: l.winner, candidate: l.candidate, kind: before === undefined ? "dividend" : "dividend_adjustment",
        discriminator: c.id, value: amount, scoringVersion: scoring.meta.version, lotBallot: k,
        inputs: {
          contest: c.id, contest_date: c.date, party: c.party, revision: rev.index, recorded_at: rev.recorded_at,
          delegates_won: won, pledged: c.pledged, delegate_payout: payout, lot_contracts: lot,
          event: c.event, early: c.early, contest_delegates: rev.contest_delegates,
          early_state_bonus: c.early ? bonus : 0, delegate_component: delegateComponent, early_component: earlyComponent,
          // Only on a withheld revision: why its early component is 0.
          ...(withheld === null ? {} : { early_withheld: `revision ${rev.index}: ${withheld}; superseded by a later revision` }),
          lot_id: l.lot_id ?? null, lot_ballot: k, value, credited_before: before ?? 0, source: rev.source,
        },
      }));
    }
  }
  return { rows, issues, touched };
}

const isDividend = (r) => DIVIDEND_KINDS.includes(r.kind);

/**
 * What a resolved ballot record seals about the dividends in its opening
 * wealth: ledger L's dividend rows, as meta.dividends_in (scripts/30 writes it
 * from league/ledger/ballot-NN.yml). The sealed-ballot guard in scoreSeason()
 * compares the ledger against it exactly. `rows` may come from a parsed ledger
 * file, so values are decoded.
 */
export function dividendsIn(rows = []) {
  return (rows ?? []).filter((r) => isDividend(r) && !r.voided).map((r) => {
    const entry = {
      id: r.id, manager: r.manager, contest: r.inputs?.contest ?? null, revision: r.inputs?.revision ?? null,
      recorded_at: r.inputs?.recorded_at ?? null, value: decode(r.value),
    };
    if (r.inputs?.uncapped !== undefined && r.inputs?.uncapped !== null) entry.uncapped = decode(r.inputs.uncapped);
    return entry;
  });
}

/* --------------------------------------------------------------------------
   The season, recomputed from scratch
   -------------------------------------------------------------------------- */

/**
 * Score the season from its inputs. Nothing is read from a previous run: every
 * call recomputes from the sealed ballot and price records plus the rulings, so
 * a ruling added today re-flows through every later wealth (GUARDRAIL 4).
 *
 * @param {object} args
 *   scoring, league   parsed configs
 *   calendar          buildBallots(league.calendar)
 *   managers          [{id, name}] from the First Ballot's resolved file
 *   ballots           { [n]: resolved ballot document } (league/ballots/ballot-NN.yml)
 *   locks             { [n]: normaliseLock() output }
 *   overrides         league/overrides.yml `overrides`
 *   through           score every step up to and including lock `through`
 *   rollCall          also score the Roll Call (needs the final ballot's record)
 *   results           league/results.yml `nominees`, for the Roll Call
 *   contests          league/results.yml `contests`, for delegate dividends
 * @returns {object} { steps, prices, closes, final_ballot, roll_call_ballot,
 *   opening, held, final, dividends, issues }
 */
export function scoreSeason({
  scoring, league, calendar, managers, ballots = {}, locks = {}, overrides = [], through = 1, rollCall = false, results = [],
  contests = [],
}) {
  const version = scoring.meta.version;
  const ids = managers.map((m) => m.id);
  const known = new Set(ids);
  const issues = [];
  const error = (message) => issues.push({ level: "error", message });
  const warn = (message) => issues.push({ level: "warning", message });

  /* --- lock prices, with the Chair's price rulings applied --- */
  const priceOverrides = overrides.filter((o) => o.target?.kind === "price");
  const rowOverrides = overrides.filter((o) => o.target?.kind !== "price");
  const prices = {};
  const effective = {};
  for (const [n, lock] of Object.entries(locks)) {
    const b = Number(n);
    const r = applyOverrides(priceRows({ ballot: b, lock, scoringVersion: version }), priceOverrides, { ballot: b });
    prices[b] = r;
    effective[b] = new Map(r.rows.map((row) => [row.candidate, { p: row.value, party: row.party, row: row.id }]));
    for (const u of r.unmatched) warn(`price ruling ${u.override}: ${u.reason}`);
  }
  for (const o of priceOverrides) {
    if (!(o.target.ballot in locks)) warn(`price ruling ${o.id} targets ballot ${o.target.ballot}, which has no price lock yet`);
  }

  const lockParties = Object.fromEntries(Object.entries(locks).map(([n, l]) => [n, l.parties ?? {}]));
  const closes = partyCloses({
    calendar, prices: effective, parties: league.parties, threshold: scoring.endgame.presumptive_threshold, lockParties,
  });
  const finalBallot = Math.max(...league.parties.map((p) => closes[p].ballot));
  const rollCallBallot = finalBallot + 1;

  /* --- delegate dividends: each contest placed on the calendar --- */
  const snapshots = Object.fromEntries(Object.entries(locks).map(([n, l]) => [n, l.contest_revisions ?? null]));
  const prepared = prepareContests({
    contests, calendar, closes, finalBallot, delegates: league.delegates, snapshots, events: league.calendar?.events ?? null,
  });
  issues.push(...prepared.issues);
  const credited = new Map();
  const touchedAt = new Map(); // step -> dividendRows().touched, for the sealed-ballot guard
  const remember = (rows) => {
    for (const r of rows) {
      if (!isDividend(r) || r.voided || isMissing(r.value)) continue;
      const key = creditKey({ contest: r.inputs.contest, lotBallot: r.lot_ballot, lotId: r.inputs.lot_id, candidate: r.candidate, manager: r.manager });
      credited.set(key, roundFavors((credited.get(key) ?? 0) + r.value));
    }
  };

  /* --- per-delegate running state --- */
  const st = Object.fromEntries(ids.map((id) => [id, { wealth: scoring.economy.starting_wealth, escrow: 0, held: [] }]));
  const steps = [];

  const lastStep = rollCall ? finalBallot : Math.min(through, finalBallot);
  if (!rollCall && through > finalBallot)
    error(`ballot ${through} is after the season's final ballot (${finalBallot}); the next step is the Roll Call`);

  const lotsMemo = new Map();
  const lotsOf = (n) => {
    if (lotsMemo.has(n)) return lotsMemo.get(n);
    const doc = ballots[n];
    const lots = (doc?.lots ?? []).filter((l) => l.winner !== null && l.winner !== undefined).map((l) => ({
      ...l, price: decode(l.price), reserve: decode(l.reserve), p_lock: decode(l.p_lock),
    }));
    for (const l of lots) if (!known.has(l.winner)) error(`ballot ${n}: lot ${l.lot_id ?? l.candidate} was won by "${l.winner}", who is not a delegate from the First Ballot`);
    const out = lots.filter((l) => known.has(l.winner));
    lotsMemo.set(n, out);
    return out;
  };
  const recordedLots = (n) => (ballots[n] ? lotsOf(n) : null);
  const dividendsAt = (ballot) => {
    const out = dividendRows({ ballot, contests: prepared.contests, lotsOf: recordedLots, credited, scoring });
    issues.push(...out.issues);
    touchedAt.set(ballot, out.touched);
    return out.rows;
  };

  const checkBallotRecord = (n) => {
    const doc = ballots[n];
    for (const m of doc?.managers ?? []) {
      if (!known.has(m.id)) { error(`ballot ${n}: manager "${m.id}" is not a delegate from the First Ballot`); continue; }
      const w = decode(m.wealth_in);
      const mine = st[m.id].wealth;
      if (!isMissing(w) && !isMissing(mine) && Math.abs(w - mine) > EPSILON)
        warn(`ballot ${n}: ${m.id} entered with wealth_in ${w} on the ballot record, but the ledger says ${mine}`);
    }
  };

  const stipendFloor = scoring.economy.stipend;
  const settle = (step, rows, extras) => {
    const ruled = applyOverrides(rows, rowOverrides, { ballot: step.ballot });
    for (const u of ruled.unmatched) warn(`ruling ${u.override}: ${u.reason}`);
    const ruledManagers = new Set(ruled.rows.filter((r) => r.overridden_by?.length).map((r) => r.manager));
    const delegates = {};
    for (const m of ids) {
      const s = st[m];
      const wealthIn = s.wealth;
      const before = isMissing(s.wealth) ? NA : s.wealth + s.escrow;
      const mine = ruled.rows.filter((r) => r.manager === m);
      let delta = sum(mine.map(contribution));
      const newly = extras.held[m] ?? [];
      const escrowAfter = roundFavors(s.escrow + newly.reduce((a, l) => a + l.reserve, 0));
      // THE WEALTH FLOOR (design section 6: wealth never falls below the
      // stipend). Every other row respects it by construction; a negative
      // dividend_adjustment could break it once the dividend has been spent,
      // so it is reduced until liquid wealth (net worth at the Roll Call) is
      // back at the floor. The amount forgiven is recorded on the row; a later
      // revision of the same contest is measured against what was actually
      // credited.
      if (!isMissing(before) && !isMissing(delta)) {
        const liquid = before + delta - (step.kind === "roll_call" ? 0 : escrowAfter);
        let shortfall = roundFavors(stipendFloor - liquid);
        for (const r of mine) {
          if (shortfall <= 0) break;
          if (r.kind !== "dividend_adjustment" || r.voided || r.overridden_by?.length || isMissing(r.value) || r.value >= 0) continue;
          const lift = Math.min(shortfall, -r.value);
          r.inputs = { ...r.inputs, uncapped: r.value, wealth_floor: stipendFloor, forgiven: roundFavors(lift) };
          r.value = roundFavors(r.value + lift);
          shortfall = roundFavors(shortfall - lift);
        }
        delta = sum(mine.map(contribution));
      }
      const netWorth = isMissing(before) || isMissing(delta) ? NA : roundFavors(before + delta);
      s.held = [...s.held, ...newly];
      s.escrow = escrowAfter;
      s.wealth = isMissing(netWorth) ? NA : roundFavors(netWorth - s.escrow);
      delegates[m] = {
        wealth_in: wealthIn,
        cash: extras.cash?.[m] ?? null,
        wealth: s.wealth,
        escrow: s.escrow,
        net_worth: netWorth,
        needs_adjudication: mine.some((r) => r.needs_adjudication && !r.voided),
        ruled: ruledManagers.has(m),
      };
      // Dividends are paid in cash, on top of the design formula.
      const paid = sum(mine.filter(isDividend).map(contribution));
      const f = extras.formula?.[m] === undefined || isMissing(paid) || isMissing(extras.formula[m]) ? extras.formula?.[m] : roundFavors(extras.formula[m] + paid);
      if (f !== undefined && !ruledManagers.has(m) && !isMissing(f) && !isMissing(s.wealth) && Math.abs(f - s.wealth) > EPSILON)
        error(`step ${step.ballot}: ${m}'s ledger rows give wealth ${s.wealth} but the design formula gives ${f}`);
    }
    steps.push({ ...step, rows: ruled.rows, applied: ruled.applied, unmatched: ruled.unmatched, delegates });
  };

  for (let k = 1; k < lastStep; k++) {
    const next = k + 1;
    if (!ballots[k]) { error(`ballot ${k} has no resolved record (league/ballots/ballot-${ballotTag(k)}.yml); cannot score lock ${next}`); break; }
    if (!effective[next]) { error(`lock ${next} has no price record (league/prices/ballot-${ballotTag(next)}.yml)`); break; }
    checkBallotRecord(k);
    const heldParties = league.parties.filter((p) => closes[p].ballot === k);
    const opening = Object.fromEntries(ids.map((m) => [m, st[m].wealth]));
    const out = closingRows({
      ballot: next, lotBallot: k, managers: ids, lots: lotsOf(k), opening, prices: effective[next], heldParties, scoring,
    });
    settle({ ballot: next, kind: "ballot", lots_ballot: k, held_parties: heldParties }, [...out.rows, ...dividendsAt(next)], out);
    remember(steps[steps.length - 1].rows);
  }

  let final = null;
  if (rollCall && !issues.some((i) => i.level === "error")) {
    if (!ballots[finalBallot]) {
      error(`the Roll Call needs the final ballot's record (league/ballots/ballot-${ballotTag(finalBallot)}.yml)`);
    } else {
      checkBallotRecord(finalBallot);
      const pool = candidatePool({ ballots, locks });
      const resolved = resolveNominees({ calls: results, pool });
      for (const u of resolved.unmatched) error(`results: ${u}`);
      const lots = lotsOf(finalBallot);
      const opening = Object.fromEntries(ids.map((m) => [m, st[m].wealth]));
      const cash = Object.fromEntries(ids.map((m) => [m, isMissing(opening[m]) ? NA
        : roundFavors(opening[m] - lots.filter((l) => l.winner === m).reduce((a, l) => a + l.price, 0))]));
      const heldBefore = Object.fromEntries(ids.map((m) => [m, st[m].held]));
      const out = rollCallRows({ ballot: rollCallBallot, lotBallot: finalBallot, managers: ids, lots, held: heldBefore, outcomes: resolved.results, scoring });
      // At the Roll Call every escrowed lot pays out: escrow returns to zero and
      // the delegate's final score is cash + payouts.
      settle({ ballot: rollCallBallot, kind: "roll_call", lots_ballot: finalBallot, held_parties: [] }, [...out.rows, ...dividendsAt(rollCallBallot)], { held: out.held, cash });
      const step = steps[steps.length - 1];
      remember(step.rows);
      const settledParties = league.parties.filter((p) => Object.values(resolved.results).some((r) => r.party === p && r.won));
      final = { complete: settledParties.length === league.parties.length, settled_parties: settledParties, scores: {} };
      for (const m of ids) {
        const nw = step.delegates[m].net_worth;
        const awaiting = step.rows.some((r) => r.manager === m && r.awaiting_result);
        st[m].wealth = nw;
        st[m].escrow = 0;
        step.delegates[m].wealth = nw;
        step.delegates[m].escrow = 0;
        // score = cash + payouts + dividends_at_roll_call. `cash` already holds
        // every dividend credited at a lock (it is wealth after the final
        // ballot's prices); `dividends` is the season total, for display.
        const atRollCall = roundFavors(sum(step.rows.filter((r) => r.manager === m && isDividend(r) && !r.voided).map((r) => r.value)));
        final.scores[m] = {
          cash: cash[m],
          payouts: out.payouts[m],
          dividends_at_roll_call: atRollCall,
          dividends: dividendTotal(steps, m),
          score: awaiting ? NA : nw,
          awaiting_result: awaiting,
        };
        const parts = [cash[m], out.payouts[m], atRollCall, nw];
        if (!awaiting && !step.delegates[m].ruled && !parts.some(isMissing) &&
          Math.abs(cash[m] + out.payouts[m] + atRollCall - nw) > EPSILON)
          error(`The Roll Call: ${m}'s cash ${cash[m]} + payouts ${out.payouts[m]} + dividends at the Roll Call ${atRollCall} ` +
            `does not equal the final score ${nw}`);
      }
    }
  }

  const opening = Object.fromEntries(ids.map((m) => [m, {
    wealth: st[m].wealth,
    escrow: st[m].escrow,
    net_worth: isMissing(st[m].wealth) ? NA : roundFavors(st[m].wealth + st[m].escrow),
  }]));
  const held = Object.fromEntries(ids.map((m) => [m, st[m].held]));
  const scoredThrough = steps.length ? steps[steps.length - 1].ballot : 1;

  /* --- THE SEALED-BALLOT GUARD. A dividend credited at lock L is part of the
     wealth delegates entered ballot L with. Once ballot L is resolved its
     auction is sealed, so the dividend rows at L must stay exactly as they
     were when it resolved. Locks that snapshot league/results.yml
     (meta.contest_revisions) already make a late or back-dated revision land
     at the next lock, and an edited or deleted revision an error
     (lib/dividends.js prepareContests); this is the backstop.

     EXACT: scripts/30 copies ledger L's dividend rows into the sealed record
     (meta.dividends_in). Every row now at L must be there with the same
     amount, and every row there must still be at L.
     FALLBACK, for a record without that field: attribute the wealth_in gap.
     The change in step L's own rows since the auction is
     cash_carry_rate x gap(L-1) - gap(L), where gap = wealth_in - ledger wealth;
     a gap merely carried forward from an earlier ruling is not blamed on L. A
     change with no ruling at L to explain it, for a delegate a dividend at L
     touches, is an error; with a ruling it stays a warning. --- */
  const carry = scoring.economy.cash_carry_rate;
  const ledgerWealthAt = (n, m) => (n === 1 ? scoring.economy.starting_wealth
    : steps.find((s) => s.kind === "ballot" && s.ballot === n)?.delegates[m]?.wealth);
  const priceRuledBy = (n) => priceOverrides.some((o) => o.target.ballot <= n);
  const amountOf = (r) => (isMissing(r.inputs?.uncapped) || r.inputs?.uncapped === undefined ? r.value : r.inputs.uncapped);
  const describe = (r) => `contest ${r.contest ?? r.inputs?.contest} revision ${r.revision ?? r.inputs?.revision}` +
    `${(r.recorded_at ?? r.inputs?.recorded_at) ? ` (recorded_at ${r.recorded_at ?? r.inputs?.recorded_at})` : ""}`;
  const sealedNote = "Past auctions are sealed: a result is credited at the first lock that saw it and whose lock moment is at or after its recorded_at, " +
    "so a revision recorded after this ballot's lock belongs at the next lock. Check the revision's recorded_at is when it was actually recorded.";
  const appendOnly = "Revisions are append-only: restore the revision as it was and record the correction as a new revision (it is credited at the next lock).";
  for (const step of steps) {
    if (step.kind !== "ballot" || !ballots[step.ballot]) continue;
    const L = step.ballot;
    const rec = ballots[L];
    const where = `ballot ${L} is already resolved (league/ballots/ballot-${ballotTag(L)}.yml)`;
    const nowRows = step.rows.filter((r) => isDividend(r) && !r.voided);
    const sealedIn = rec.meta?.dividends_in;
    if (Array.isArray(sealedIn)) {
      const then = new Map(sealedIn.map((e) => [e.id, e]));
      for (const r of nowRows) {
        const e = then.get(r.id);
        if (!e) {
          error(`${where}, but the ledger now credits ${r.manager} with ${r.id} (ƒ${r.value}) from ${describe(r)}, ` +
            `which was not in the wealth that auction used. ${sealedNote}`);
        } else if (!isMissing(amountOf(r)) && Math.abs(amountOf(r) - (e.uncapped ?? e.value)) > EPSILON) {
          error(`${where} with ${r.id} worth ƒ${e.uncapped ?? e.value}, but the ledger now makes it ƒ${amountOf(r)} (${describe(r)}). ${appendOnly}`);
        }
      }
      const now = new Set(nowRows.map((r) => r.id));
      for (const e of sealedIn) {
        if (!now.has(e.id))
          error(`${where} with ${e.manager} credited ${e.id} (ƒ${e.value}) from ${describe(e)}, but that credit is gone from the ledger: ` +
            `the revision was edited or deleted in league/results.yml. ${appendOnly}`);
      }
      continue;
    }
    for (const m of rec.managers ?? []) {
      const w = decode(m.wealth_in);
      const ledger = step.delegates[m.id]?.wealth;
      if (isMissing(w) || isMissing(ledger) || Math.abs(w - ledger) <= EPSILON) continue;
      const prev = (ballots[L - 1]?.managers ?? []).find((x) => x.id === m.id);
      const wPrev = decode(prev?.wealth_in);
      const lPrev = ledgerWealthAt(L - 1, m.id);
      const gapPrev = isMissing(wPrev) || isMissing(lPrev) || wPrev === undefined || lPrev === undefined ? 0 : wPrev - lPrev;
      const changed = carry * gapPrev - (w - ledger);
      if (Math.abs(changed) <= EPSILON) continue; // carried forward from an earlier step
      const mine = nowRows.filter((r) => r.manager === m.id);
      const touched = touchedAt.get(L)?.[m.id] ?? [];
      if (!mine.length && !touched.length) continue; // no dividend involved: the wealth_in warning covers it
      const what = [...new Set([...mine.map(describe), ...touched])].join(", ");
      if (step.delegates[m.id]?.ruled || priceRuledBy(L)) {
        warn(`ballot ${L}: ${m.id} entered with wealth_in ${w} but the ledger says ${ledger}; a ruling at lock ${L} explains at least part ` +
          `of the change, and the dividends from ${what} may too. The Chair should confirm those revisions were recorded before this ballot's lock.`);
        continue;
      }
      error(mine.length
        ? `${where} with ${m.id} entering at wealth_in ${w}, but the ledger now credits ${m.id} with dividends at lock ${L} from ${what}, ` +
          `giving ${ledger}. ${sealedNote}`
        : `${where} with ${m.id} entering at wealth_in ${w}, but the ledger now gives ${ledger}, and no ruling explains it: ` +
          `${what} no longer pays what that auction used. ${appendOnly}`);
    }
  }

  /* A credited delegate id that no price lock or ballot record ever offered
     pays nobody. That is legitimate (a candidate outside the pool) but is also
     what a typo looks like, so say it while the next auction can still wait. */
  const poolIds = new Set(candidatePool({ ballots, locks }).map((c) => c.id));
  if (poolIds.size) {
    for (const c of prepared.contests) {
      const named = new Set(c.revisions.filter((r) => r.credit <= scoredThrough)
        .flatMap((r) => Object.keys(r.delegates).filter((id) => r.delegates[id] > 0)));
      for (const id of named) {
        if (!poolIds.has(id))
          warn(`contest ${c.id}: ${id} won delegates but no price lock or ballot record offers that id, so they pay nobody — a typo in league/results.yml?`);
      }
    }
  }

  const dividends = dividendSummary({ prepared: prepared.contests, steps, ids, lotsOf: recordedLots, scoredThrough });

  return {
    steps, prices, closes, final_ballot: finalBallot, roll_call_ballot: rollCallBallot,
    scored_through: scoredThrough, opening, held, final, dividends, issues,
  };
}

/** A delegate's dividend and dividend_adjustment rows over the season (voided rows excluded). */
function dividendTotal(steps, manager) {
  return roundFavors(sum(steps.flatMap((s) => s.rows).filter((r) => r.manager === manager && isDividend(r) && !r.voided).map((r) => r.value)));
}

/**
 * Delegate dividends as the site shows them:
 *   totals    { [manager]: Favors credited over the season so far }
 *   contests  one record per contest: where it sits on the calendar, which
 *             revision is in force at the last scored step, who was paid what
 *             per lot, and which candidates' delegates were paid to nobody.
 *             {id, party, label, date, source, pledged, event, early,
 *              contest_delegates (the in-force revision's, or null),
 *              holding_ballot, pays_nobody,
 *              revisions: [{index, recorded_at, recorded_by, source, contest_delegates, credited_at}],
 *              in_force, delegates,
 *              payouts: [{manager, candidate, lot_id, lot_ballot, value,
 *                         delegate_component, early_component, rows}],
 *              unheld}
 *             A payout's components split the value in force (the latest
 *             row's inputs); early_component is 0 off an early contest.
 */
function dividendSummary({ prepared, steps, ids, lotsOf, scoredThrough }) {
  const rows = steps.flatMap((s) => s.rows).filter((r) => isDividend(r) && !r.voided);
  const totals = Object.fromEntries(ids.map((m) => [m, dividendTotal(steps, m)]));
  const contests = prepared.map((c) => {
    const force = inForce(c, scoredThrough);
    const byLot = new Map();
    for (const r of rows.filter((x) => x.inputs.contest === c.id)) {
      const key = creditKey({ contest: c.id, lotBallot: r.lot_ballot, lotId: r.inputs.lot_id, candidate: r.candidate, manager: r.manager });
      const p = byLot.get(key) ?? {
        manager: r.manager, candidate: r.candidate, lot_id: r.inputs.lot_id, lot_ballot: r.lot_ballot, value: 0,
        delegate_component: 0, early_component: 0, rows: [],
      };
      p.value = roundFavors(p.value + r.value);
      // The components of the value now in force: the latest row's (rows are in
      // step order, and each row's inputs carry the whole value's split).
      p.delegate_component = r.inputs.delegate_component ?? r.inputs.value ?? p.value;
      p.early_component = r.inputs.early_component ?? 0;
      p.rows.push(r.id);
      byLot.set(key, p);
    }
    const held = new Set(c.holding_ballot === null ? [] : (lotsOf(c.holding_ballot) ?? []).map((l) => l.candidate));
    const allocation = force?.delegates ?? {};
    return {
      id: c.id, party: c.party, label: c.label, date: c.date, source: c.source, pledged: c.pledged,
      event: c.event, early: c.early, contest_delegates: force?.contest_delegates ?? null,
      holding_ballot: c.holding_ballot,
      pays_nobody: c.holding_ballot === null ? "on or before the First Ballot's lock" : null,
      revisions: c.revisions.map((r) => ({
        index: r.index, recorded_at: r.recorded_at, recorded_by: r.recorded_by, source: r.source,
        contest_delegates: r.contest_delegates, credited_at: r.credit <= scoredThrough ? r.credit : null,
      })),
      in_force: force ? force.index : null,
      delegates: allocation,
      payouts: [...byLot.values()],
      unheld: Object.keys(allocation).filter((cand) => allocation[cand] > 0 && !held.has(cand)),
    };
  });
  return { totals, contests };
}

/** Every candidate that appears in any lock or ballot record, for the Roll Call. */
export function candidatePool({ ballots = {}, locks = {} }) {
  const byId = new Map();
  for (const lock of Object.values(locks)) {
    for (const c of lock.candidates) byId.set(c.candidate, { id: c.candidate, party: c.party ?? partyOf(c.candidate) });
  }
  for (const doc of Object.values(ballots)) {
    for (const l of doc?.lots ?? []) {
      if (!byId.has(l.candidate)) byId.set(l.candidate, { id: l.candidate, party: l.party ?? partyOf(l.candidate) });
    }
  }
  return [...byId.values()];
}

/* --------------------------------------------------------------------------
   Derived views: per-lot outcomes and per-delegate metrics
   -------------------------------------------------------------------------- */

/**
 * One entry per lot won, gathered across steps: its premium (realised at the next
 * step) and its gain (the mark, or the settlement for a lot held to the Roll
 * Call), plus the delegate dividends it was paid. `net` = gain + dividends -
 * premium: what the delegate made on the lot, measured from the price paid. A
 * gain still awaiting a result, or NA, leaves net NA.
 */
export function lotOutcomes(season) {
  const byKey = new Map();
  for (const step of season.steps) {
    for (const r of step.rows) {
      if (!["mark", "premium", "settlement", ...DIVIDEND_KINDS].includes(r.kind)) continue;
      const lotBallot = r.lot_ballot;
      const key = `${lotBallot}:${r.manager}:${r.candidate}`;
      const o = byKey.get(key) ?? {
        ballot: lotBallot, manager: r.manager, candidate: r.candidate, lot_id: null,
        reserve: null, price: null, premium: NA, gain: NA, dividends: 0, net: NA, rows: [], voided: false, held: false,
      };
      o.rows.push(r.id);
      if (isDividend(r)) {
        if (!r.voided && !isMissing(r.value)) o.dividends = roundFavors(o.dividends + r.value);
        byKey.set(key, o);
        continue;
      }
      o.lot_id = o.lot_id ?? r.inputs?.lot_id ?? null;
      if (r.inputs?.reserve !== undefined) o.reserve = r.inputs.reserve;
      if (r.inputs?.price !== undefined) o.price = r.inputs.price;
      if (r.voided) o.voided = true;
      if (r.kind === "premium") o.premium = isMissing(r.value) ? NA : roundFavors(-r.value);
      else {
        o.gain = isMissing(r.value) ? NA : r.value;
        if (r.kind === "settlement") o.held = true;
      }
      byKey.set(key, o);
    }
  }
  const out = [...byKey.values()];
  for (const o of out) o.net = isMissing(o.gain) || isMissing(o.premium) ? NA : roundFavors(o.gain + o.dividends - o.premium);
  return out;
}

/**
 * Per-delegate figures the leaderboard ranks on:
 *   score             final score after the Roll Call, else current net worth
 *   premiums_paid     total premiums realised in the ledger (positive)
 *   best_ballot_gain  the best single step's sum of mark + premium + settlement
 *                     + dividend rows (gain net of premiums; stipends excluded)
 *   dividends         delegate dividends credited in the steps this season view
 *                     holds (so a past ledger shows only what its own lock had)
 */
export function delegateMetrics(season, managers) {
  return managers.map((m) => {
    const id = m.id;
    let premiums = 0;
    let best = null;
    for (const step of season.steps) {
      const mine = step.rows.filter((r) => r.manager === id && !r.voided);
      for (const r of mine) if (r.kind === "premium" && !isMissing(r.value)) premiums -= r.value;
      const gain = sum(mine.filter((r) => ["mark", "premium", "settlement", ...DIVIDEND_KINDS].includes(r.kind)).map((r) => r.value));
      if (!isMissing(gain) && (best === null || gain > best.value)) best = { value: roundFavors(gain), ballot: step.ballot };
    }
    const score = season.final ? season.final.scores[id].score : season.opening[id].net_worth;
    return {
      id,
      name: m.name ?? id,
      score,
      wealth: season.opening[id].wealth,
      escrow: season.opening[id].escrow,
      premiums_paid: roundFavors(premiums),
      best_ballot_gain: best ? best.value : null,
      best_ballot: best ? best.ballot : null,
      dividends: dividendTotal(season.steps, id),
    };
  });
}

/* --------------------------------------------------------------------------
   The browser state (generated/state.js)
   -------------------------------------------------------------------------- */

/**
 * The state the Pledge Card page and the site read for ballot `ballot`:
 *   { ballot, managers: [{id, name, wealth, holdings: [{candidate, price_paid, p_lock, ...}]}],
 *     pool_ref, as_of, pool, parties, dividends }
 * `wealth` is what the delegate enters ballot `ballot` with (NA stays NA).
 * Each manager carries `dividends`: the delegate dividends credited to them
 * so far. `dividends` = { totals: {[manager]: Favors}, contests: [...] } is
 * scoreSeason()'s dividend summary (per contest: party, label, date, source,
 * pledged, holding_ballot, pays_nobody, revisions [{index, recorded_at,
 * recorded_by, source, credited_at}], in_force, delegates, payouts [{manager,
 * candidate, lot_id, lot_ballot, value, rows}], unheld).
 * Holdings are lots held to settlement plus, once ballot `ballot` is resolved,
 * the lots won in it (with `cash` = what is left).
 */
export function buildState({ ballot, season, managers, lock = null, poolRef = null, resolved = null, asOf = null, scoring }) {
  const lot = scoring.auction.lot_contracts;
  const closedBefore = new Set(Object.entries(season.closes).filter(([, c]) => c.ballot < ballot).map(([p]) => p));
  const resolvedLots = (resolved?.lots ?? []).filter((l) => l.winner);
  const out = {
    ballot,
    managers: managers.map((m) => {
      const o = season.opening[m.id];
      const holdings = season.held[m.id].map((h) => ({
        candidate: h.candidate, party: h.party, price_paid: h.price, p_lock: h.p_lock, ballot: h.ballot, status: "held_to_settlement",
      }));
      // After The Roll Call step, season.held already carries the lots won on a
      // party's final ballot; listing this ballot's resolved lots again would
      // show every final-ballot stake twice. A lot is one (ballot, lot) pair.
      const lotKey = (b, x) => `${b}|${x.lot_id ?? x.candidate}`;
      const already = new Set(season.held[m.id].map((h) => lotKey(h.ballot, h)));
      for (const l of resolvedLots.filter((x) => x.winner === m.id && !already.has(lotKey(ballot, x)))) {
        const party = l.party ?? partyOf(l.candidate);
        holdings.push({
          candidate: l.candidate, party, price_paid: decode(l.price), p_lock: decode(l.p_lock), ballot,
          status: season.closes[party]?.ballot === ballot ? "held_to_settlement" : "open",
        });
      }
      const entry = { id: m.id, name: m.name ?? m.id, wealth: o.wealth, escrow: o.escrow, holdings, dividends: season.dividends?.totals?.[m.id] ?? 0 };
      const rec = (resolved?.managers ?? []).find((x) => x.id === m.id);
      if (rec && rec.cash_left !== undefined) entry.cash = decode(rec.cash_left);
      return entry;
    }),
    pool_ref: poolRef,
    as_of: asOf,
    pool: (lock?.candidates ?? [])
      .filter((c) => c.eligible !== false && !closedBefore.has(c.party))
      .map((c) => ({
        candidate: c.candidate, party: c.party, name: c.name, p_lock: c.p,
        reserve: c.reserve ?? (isMissing(c.p) ? NA : roundFavors(lot * c.p)), lots: c.lots, needs_review: c.needs_review,
      })),
    parties: Object.fromEntries(Object.entries(season.closes).map(([p, c]) => [p, {
      open: c.ballot >= ballot, final_ballot: c.ballot, reason: c.reason, provisional: c.provisional,
    }])),
    dividends: season.dividends ?? { totals: {}, contests: [] },
  };
  return out;
}

/* --------------------------------------------------------------------------
   The Chair's price rulings on a sealed lock document
   -------------------------------------------------------------------------- */

const encodeNA = () => ({ __na: true }); // the lock files' NA encoding (lib/na.js decode)

/**
 * The Chair's PRICE rulings for this ballot (league/overrides.yml, target.kind
 * "price", e.g. after a needs_review cross-check flag), applied to the sealed
 * lock document before the auction, so the reserve and p_lock in the sealed
 * result agree with the price the economy scores (lib/economy.js applies the
 * same rulings with the same lib/overrides.js replay; scripts/30 calls this). The lock file itself is
 * never edited.
 *
 * A ruling moves the RESERVE delegates bid against, so it binds the auction
 * only when it was recorded (ruled_at) BEFORE the commit deadline: after that,
 * cards are sealed and cannot follow it. A later ruling is returned in `late`
 * and left out of the auction; it still corrects the mark of stakes cashed at
 * this lock (lib/economy.js). The SAME function feeds generated/pool.js
 * (scripts/03_export_pool.mjs), the ingest check (scripts/32) and generated/state.js, so the
 * Pledge Card shows the reserve the resolver will use.
 *
 * @param {object} [opts] { commitDeadline: civil "YYYY-MM-DDTHH:MM" }; omitted = every ruling binds
 * @returns {{doc, applied: [{candidate, from, to, ruling}], late: object[]}}
 */
export function applyPriceRulings(priceDoc, overrides, n, scoring, { commitDeadline } = {}) {
  const forBallot = (overrides ?? []).filter((o) => o.target?.kind === "price" && o.target?.ballot === n);
  const inTime = (o) => !commitDeadline || (typeof o.ruled_at === "string" &&
    compareCivil(parseCivil(o.ruled_at), parseCivil(commitDeadline)) < 0);
  const priced = forBallot.filter(inTime);
  const late = forBallot.filter((o) => !inTime(o)).map((o) => ({ id: o.id, candidate: o.target?.candidate ?? null, ruled_at: o.ruled_at ?? null }));
  if (!priced.length) return { doc: priceDoc, applied: [], late };
  const lock = normaliseLock(priceDoc, n);
  const { rows } = applyOverrides(priceRows({ ballot: n, lock, scoringVersion: scoring.meta.version }), priced, { ballot: n });
  const doc = structuredClone(priceDoc);
  const applied = [];
  const lot = scoring.auction.lot_contracts;
  for (const row of rows) {
    if (!row.overridden_by?.length) continue;
    const entry = Array.isArray(doc.candidates) ? doc.candidates.find((c) => (c.candidate ?? c.id) === row.candidate) : doc.candidates?.[row.candidate];
    if (!entry) continue;
    const to = row.value;
    applied.push({ candidate: row.candidate, from: decode(entry.p), to, ruling: row.overridden_by.join(", ") });
    entry.p = isMissing(to) ? encodeNA() : to;
    entry.reserve = isMissing(to) ? encodeNA() : roundFavors(lot * to);
  }
  return { doc, applied, late };
}
