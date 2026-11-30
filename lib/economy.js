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

export const ROW_KINDS = Object.freeze(["mark", "premium", "cash_carry", "stipend", "settlement"]);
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
 */
export function rowId({ ballot, manager, candidate = NO_CANDIDATE, kind }) {
  return `b${ballotTag(ballot)}:${manager}:${candidate ?? NO_CANDIDATE}:${kind}`;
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
export function makeRow({ ballot, manager, candidate = NO_CANDIDATE, kind, value, inputs = {}, scoringVersion, awaitingResult = false, lotBallot }) {
  const v = isMissing(value) ? NA : roundFavors(value);
  const row = {
    id: rowId({ ballot, manager, candidate, kind }),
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
 * @returns {object} { steps, prices, closes, final_ballot, roll_call_ballot,
 *   opening, held, final, issues }
 */
export function scoreSeason({
  scoring, league, calendar, managers, ballots = {}, locks = {}, overrides = [], through = 1, rollCall = false, results = [],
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

  /* --- per-delegate running state --- */
  const st = Object.fromEntries(ids.map((id) => [id, { wealth: scoring.economy.starting_wealth, escrow: 0, held: [] }]));
  const steps = [];

  const lastStep = rollCall ? finalBallot : Math.min(through, finalBallot);
  if (!rollCall && through > finalBallot)
    error(`ballot ${through} is after the season's final ballot (${finalBallot}); the next step is the Roll Call`);

  const lotsOf = (n) => {
    const doc = ballots[n];
    const lots = (doc?.lots ?? []).filter((l) => l.winner !== null && l.winner !== undefined).map((l) => ({
      ...l, price: decode(l.price), reserve: decode(l.reserve), p_lock: decode(l.p_lock),
    }));
    for (const l of lots) if (!known.has(l.winner)) error(`ballot ${n}: lot ${l.lot_id ?? l.candidate} was won by "${l.winner}", who is not a delegate from the First Ballot`);
    return lots.filter((l) => known.has(l.winner));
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
      const delta = sum(mine.map(contribution));
      const netWorth = isMissing(before) || isMissing(delta) ? NA : roundFavors(before + delta);
      const newly = extras.held[m] ?? [];
      s.held = [...s.held, ...newly];
      s.escrow = roundFavors(s.escrow + newly.reduce((a, l) => a + l.reserve, 0));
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
      const f = extras.formula?.[m];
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
    settle({ ballot: next, kind: "ballot", lots_ballot: k, held_parties: heldParties }, out.rows, out);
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
      settle({ ballot: rollCallBallot, kind: "roll_call", lots_ballot: finalBallot, held_parties: [] }, out.rows, { held: out.held, cash });
      const step = steps[steps.length - 1];
      const settledParties = league.parties.filter((p) => Object.values(resolved.results).some((r) => r.party === p && r.won));
      final = { complete: settledParties.length === league.parties.length, settled_parties: settledParties, scores: {} };
      for (const m of ids) {
        const nw = step.delegates[m].net_worth;
        const awaiting = step.rows.some((r) => r.manager === m && r.awaiting_result);
        st[m].wealth = nw;
        st[m].escrow = 0;
        step.delegates[m].wealth = nw;
        step.delegates[m].escrow = 0;
        final.scores[m] = {
          cash: cash[m],
          payouts: out.payouts[m],
          score: awaiting ? NA : nw,
          awaiting_result: awaiting,
        };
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

  return {
    steps, prices, closes, final_ballot: finalBallot, roll_call_ballot: rollCallBallot,
    scored_through: scoredThrough, opening, held, final, issues,
  };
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
 * Call). `net` = gain - premium: what the delegate made on the lot, measured from
 * the price paid. A gain still awaiting a result, or NA, leaves net NA.
 */
export function lotOutcomes(season) {
  const byKey = new Map();
  for (const step of season.steps) {
    for (const r of step.rows) {
      if (!["mark", "premium", "settlement"].includes(r.kind)) continue;
      const lotBallot = r.lot_ballot;
      const key = `${lotBallot}:${r.manager}:${r.candidate}`;
      const o = byKey.get(key) ?? {
        ballot: lotBallot, manager: r.manager, candidate: r.candidate, lot_id: null,
        reserve: null, price: null, premium: NA, gain: NA, net: NA, rows: [], voided: false, held: false,
      };
      o.rows.push(r.id);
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
  for (const o of out) o.net = isMissing(o.gain) || isMissing(o.premium) ? NA : roundFavors(o.gain - o.premium);
  return out;
}

/**
 * Per-delegate figures the leaderboard ranks on:
 *   score             final score after the Roll Call, else current net worth
 *   premiums_paid     total premiums realised in the ledger (positive)
 *   best_ballot_gain  the best single step's sum of mark + premium + settlement
 *                     rows (market gain net of premiums; stipends excluded)
 */
export function delegateMetrics(season, managers) {
  return managers.map((m) => {
    const id = m.id;
    let premiums = 0;
    let best = null;
    for (const step of season.steps) {
      const mine = step.rows.filter((r) => r.manager === id && !r.voided);
      for (const r of mine) if (r.kind === "premium" && !isMissing(r.value)) premiums -= r.value;
      const gain = sum(mine.filter((r) => ["mark", "premium", "settlement"].includes(r.kind)).map((r) => r.value));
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
    };
  });
}

/* --------------------------------------------------------------------------
   The browser state (generated/state.js)
   -------------------------------------------------------------------------- */

/**
 * The state the Pledge Card page and the site read for ballot `ballot`:
 *   { ballot, managers: [{id, name, wealth, holdings: [{candidate, price_paid, p_lock, ...}]}],
 *     pool_ref, as_of, pool, parties }
 * `wealth` is what the delegate enters ballot `ballot` with (NA stays NA).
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
      const entry = { id: m.id, name: m.name ?? m.id, wealth: o.wealth, escrow: o.escrow, holdings };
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
