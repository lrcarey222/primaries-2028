/* ============================================================================
   AUCTION — the sealed-bid resolver for one ballot.
   ----------------------------------------------------------------------------
   docs/design.md section 5. Pure: resolveBallot({pool, cards, wealth, cfg, seed})
   takes the frozen pool, every delegate's (verified, revealed) Pledge Card and
   opening wealth, and returns every lot's fate plus a one-line audit per award.

   PASS 1 — highest bid first, second price.
     A bid by delegate m on lot x is VALID, in this iteration, if
       - x is unsold, m holds fewer than holdings.max, m does not hold x's
         candidate already, and
       - bid <= maxBid(m, x) = cash(m) - cheapestCompletion(m after winning x),
         the cheapest set of OTHER unsold lots that would still meet m's
         remaining party_min and holdings.min (lib/feasibility.js).
     Winning x must also leave room: holdings after x, plus the completion,
     may not exceed holdings.max; and winning x may not leave m further from
     compliance than m already is (it may not strand them).
     AFFORDABLE COMPLETION. "Cheapest completion" is taken over what m can
     actually pay for: the largest set of requirement slots whose cheapest
     filling fits in the cash m would have left (for the base: m's cash now;
     after winning x: cash minus x's reserve). Requirements no affordable set
     can meet stay unfilled for the base and the candidate alike, so they
     neither block nor excuse a bid. Without this, a delegate who can afford
     each lot but not the whole legal set would be "stranded" by every bid and
     win nothing, and making a lot CHEAPER could strip them of every stake
     (docs/design.md section 5 states the literal cash - cheapestCompletion;
     this is the jointly-affordable reading, so validity is monotonic in
     reserves).
     Validity is re-evaluated every iteration — a bid invalid now can become
     valid later (and vice versa) as lots sell and cash is spent.
     The highest valid bid on any lot wins. Ties: earlier card rank, then the
     seeded order. Price = max(reserve, highest valid bid on that lot from a
     DIFFERENT delegate), rounded UP to bid_tick, and never more than the bid.

   PASS 2 — minimum fill at reserve.
     In seeded order, round-robin, each delegate still short of holdings.min or
     party_min gets their highest-ranked REMAINING card entry that is unsold,
     affordable at reserve under the same maxBid rule (with the affordable
     completion above, so a delegate who can pay for one listed lot but not a
     whole legal set still gets that lot), and actually reduces the
     shortfall — one award per delegate per round, until a round awards nothing.
     Nobody is ever assigned a candidate they did not list; a delegate whose
     entries are all used up stays short, and their cash carries over.

   MULTI-LOT CANDIDATES. A candidate offering L lots (design section 4) has L
   identical lots, each its own item: a bid on the candidate is a bid on its
   lowest-numbered unsold lot, and a delegate may hold at most one of them.

   MONEY is integer micro-Favors internally (lib/pledge.js MICRO), so a tick of
   0.1 never drifts. Output is in Favors.

   SEED. The tie-break seed is sha256 of all commitment hashes sorted and
   concatenated, then the salts of the verified reveals (computed in scripts/30
   computeSeed, which has node:crypto). The salts are secret until every
   commitment is fixed, so the last committer cannot grind for a good position. Here it is fed
   through lib/draft.js seedFrom -> seededShuffle to give ONE fixed order of the
   delegates, used for ties in pass 1 and for the order of pass 2. A fixed order
   (rather than a fresh random draw per tie) makes every tie reproducible and
   explicable in the audit.
   ============================================================================ */
import { seedFrom, seededShuffle } from "./draft.js";
import { cheapestCompletion } from "./feasibility.js";
import { normalisePool, validateCard, normaliseCard, toMicro, fromMicro, formatFavors } from "./pledge.js";
import { isMissing } from "./na.js";

export const CARD_STATUSES = Object.freeze(["revealed", "missing", "mismatch"]);

/** The `pass` recorded on each awarded lot. */
export const PASS = Object.freeze({ second_price: 1, minimum_fill: 2 }); // literal-ok: the design numbers its two passes 1 and 2

/**
 * Resolve one ballot.
 *
 * @param {object} args
 * @param {object} args.pool    the frozen pool (lib/pledge.js normalisePool accepts it)
 * @param {object} args.cards   {managerId: {status: revealed|missing|mismatch, card?, reason?}}.
 *                              A bare card ({ballot, manager, bids}) counts as revealed.
 * @param {object} args.wealth  {managerId: opening wealth in Favors}. Every delegate who
 *                              takes part must have one; a missing wealth throws (NA is never 0).
 * @param {{league: object, scoring: object}} args.cfg
 * @param {string} args.seed    the tie-break seed text (hex)
 * @param {number} [args.ballot] if given, cards for another ballot are rejected
 * @returns {{lots: object[], managers: object[], audit: string[], order: string[]}}
 */
export function resolveBallot({ pool, cards = {}, wealth = {}, cfg, seed, ballot }) {
  const { league, scoring } = cfg;
  const P = normalisePool(pool, { league, scoring });
  const { min: hMin, max: hMax, party_min: partyMin } = league.holdings;
  const tick = scoring.auction.bid_tick;
  const tickMicro = toMicro(tick);
  const fav = (micro) => formatFavors(fromMicro(micro), tick);

  /* ---------------- delegates ---------------- */
  const ids = [...new Set([...Object.keys(wealth), ...Object.keys(cards)])].sort();
  for (const id of ids) {
    if (!Object.prototype.hasOwnProperty.call(wealth, id) || isMissing(wealth[id]) || typeof wealth[id] !== "number")
      throw new TypeError(
        `${id} has no opening wealth for this ballot. Wealth is NA until the Chair rules ` +
          `(league/overrides.yml); the ballot cannot be resolved around a missing number.`,
      );
  }
  const order = seededShuffle(ids, seedFrom(String(seed ?? "")));
  const seedPos = new Map(order.map((id, i) => [id, i]));

  const state = new Map();
  for (const id of ids) {
    const entry = cardEntry(cards[id]);
    const s = {
      id, wealth_in: toMicro(wealth[id]), cash: toMicro(wealth[id]), spent: 0, held: [],
      status: entry.status, note: entry.reason ?? null, bids: [], dropped: [],
    };
    if (entry.status === "revealed") {
      const shape = normaliseCard(entry.card);
      const v = shape.ok
        ? validateCard(shape.card, { pool: P, ballot: ballot ?? shape.card.ballot, manager: id, league, scoring })
        : { ok: false, errors: shape.errors };
      if (!v.ok) {
        s.status = "mismatch";
        s.note = v.errors.join("; ");
      } else {
        s.bids = v.bids;
        s.dropped = v.dropped;
      }
    }
    state.set(id, s);
  }

  /* ---------------- lots ---------------- */
  const sold = new Map(); // lot_id -> award
  const lotsByCandidate = new Map();
  for (const lot of P.lots) {
    if (!lotsByCandidate.has(lot.candidate)) lotsByCandidate.set(lot.candidate, []);
    lotsByCandidate.get(lot.candidate).push(lot);
  }
  const unsoldLotOf = (candidate, exclude) =>
    (lotsByCandidate.get(candidate) ?? []).find((l) => !sold.has(l.lot_id) && l.lot_id !== exclude) ?? null;

  /* ---------------- requirements ---------------- */
  const shortfall = (held) => {
    let partyNeed = 0;
    for (const p of P.openParties) partyNeed += Math.max(0, partyMin - held.filter((l) => l.party === p).length);
    return Math.max(hMin - held.length, partyNeed, 0);
  };

  /* The cheapest unsold lots that would complete `held` AND fit, together, in
     `budget` (the most cash the delegate could have left), never using
     `exclude` (the lot being bid on) nor a candidate already in `held`.
     A set nobody could afford is not a completion anyone can reserve cash for:
     counting it would make every other bid invalid (a party whose only eligible
     candidate is a presumptive ƒ98 favourite would freeze the whole auction).
     The requirements it would have met simply stay unfilled, for the base and
     the candidate state alike, so they neither block nor excuse a bid.
     lib/feasibility.js cheapestCompletion is matroid greedy, so its picks in
     cost order are, prefix by prefix, the cheapest way to fill k slots: the
     longest prefix within budget is the best affordable completion. */
  const completion = (held, exclude, budget = Infinity) => {
    const slots = [];
    let partySlots = 0;
    for (const p of P.openParties) {
      const need = Math.max(0, partyMin - held.filter((l) => l.party === p).length);
      for (let i = 0; i < need; i++) slots.push({ id: `${p}:${i}`, classes: [p] });
      partySlots += need;
    }
    const extra = Math.max(0, hMin - held.length - partySlots);
    for (let i = 0; i < extra; i++) slots.push({ id: `any:${i}`, classes: P.openParties });
    if (slots.length === 0) return { feasible: true, filled: 0, unfilled: 0, cost: 0, picks: [] };

    const heldCandidates = new Set(held.map((l) => l.candidate));
    const assets = [];
    for (const c of P.candidates) {
      if (heldCandidates.has(c.candidate)) continue;
      const lot = unsoldLotOf(c.candidate, exclude);
      if (lot) assets.push({ id: c.candidate, class: c.party, cost: lot.reserve_micro });
    }
    const full = cheapestCompletion({ slots, assets });
    let cost = 0;
    let filled = 0;
    for (const a of full.picks) {
      if (cost + a.cost > budget) break;
      cost += a.cost;
      filled += 1;
    }
    return { feasible: filled === slots.length, filled, unfilled: slots.length - filled, cost, picks: full.picks.slice(0, filled) };
  };

  /* Can m take a lot of `candidate` now, and up to how much may they pay? */
  const evaluate = (s, candidate, baseCache) => {
    if (s.held.length >= hMax) return { valid: false, why: "holds the maximum" };
    if (s.held.some((l) => l.candidate === candidate)) return { valid: false, why: "already holds this candidate" };
    const lot = unsoldLotOf(candidate);
    if (!lot) return { valid: false, why: "sold out" };
    const after = [...s.held, lot];
    const done = completion(after, lot.lot_id, s.cash - lot.reserve_micro);
    if (after.length + done.filled > hMax) return { valid: false, why: "no room left to meet party_min" };
    const base = baseCache.get(s.id) ?? completion(s.held, null, s.cash);
    baseCache.set(s.id, base);
    if (done.unfilled > base.unfilled) return { valid: false, why: "would strand them" };
    return { valid: true, lot, maxBid: s.cash - done.cost, after };
  };

  const award = (s, lot, price, pass, second) => {
    sold.set(lot.lot_id, { winner: s.id, price, pass, second_bid: second?.amount ?? null, second_from: second?.id ?? null });
    s.held.push(lot);
    s.cash -= price;
    s.spent += price;
  };

  const lotLabel = (lot) => (lot.of > 1 ? `${lot.candidate} (lot ${lot.index} of ${lot.of})` : lot.candidate);
  const audit = [];

  /* ---------------- pass 1 ---------------- */
  for (;;) {
    const baseCache = new Map();
    const valid = [];
    for (const id of ids) {
      const s = state.get(id);
      for (const b of s.bids) {
        const ev = evaluate(s, b.candidate, baseCache);
        if (!ev.valid || b.max_micro > ev.maxBid) continue;
        valid.push({ id, rank: b.rank, candidate: b.candidate, lot: ev.lot, amount: b.max_micro });
      }
    }
    if (valid.length === 0) break;
    valid.sort((a, b) => b.amount - a.amount || a.rank - b.rank || seedPos.get(a.id) - seedPos.get(b.id));
    const top = valid[0];
    const second = valid.find((v) => v.candidate === top.candidate && v.id !== top.id) ?? null;
    const floor = Math.max(top.lot.reserve_micro, second ? second.amount : 0);
    const price = Math.min(top.amount, Math.ceil(floor / tickMicro) * tickMicro);
    award(state.get(top.id), top.lot, price, PASS.second_price, second);

    let why;
    if (second && second.amount === top.amount) {
      const by = second.rank !== top.rank
        ? `card rank ${top.rank} vs ${second.rank}`
        : "the seeded draw";
      why = `second bid from ${second.id} (tie at ${fav(top.amount)}, broken by ${by})`;
    } else if (second && second.amount >= top.lot.reserve_micro) {
      why = `second bid from ${second.id}`;
    } else {
      why = "reserve (no other valid bid)";
    }
    audit.push(`${top.id} won ${lotLabel(top.lot)} at ${fav(price)} = ${why}; ${top.id} bid ${fav(top.amount)}`);
  }

  /* ---------------- pass 2 ---------------- */
  for (let progress = true; progress;) {
    progress = false;
    for (const id of order) {
      const s = state.get(id);
      const need = shortfall(s.held);
      if (need === 0) continue;
      const baseCache = new Map();
      for (const b of s.bids) {
        const ev = evaluate(s, b.candidate, baseCache);
        if (!ev.valid || ev.lot.reserve_micro > ev.maxBid) continue;
        if (shortfall(ev.after) >= need) continue;
        award(s, ev.lot, ev.lot.reserve_micro, PASS.minimum_fill, null);
        audit.push(
          `${id} filled ${lotLabel(ev.lot)} at reserve ${fav(ev.lot.reserve_micro)} ` +
            `(pass 2, minimum fill from card rank ${b.rank}); ${id} bid ${fav(b.max_micro)}`,
        );
        progress = true;
        break;
      }
    }
  }

  /* ---------------- notes on who ended up where ---------------- */
  for (const id of order) {
    const s = state.get(id);
    if (s.status !== "revealed") {
      audit.push(`${id} has no usable card (${s.status}${s.note ? `: ${s.note}` : ""}); no stakes this ballot, cash carries over`);
      continue;
    }
    const need = shortfall(s.held);
    if (need > 0) {
      const missing = P.openParties.filter((p) => s.held.filter((l) => l.party === p).length < partyMin);
      audit.push(
        `${id} stays short by ${need}: holds ${s.held.length} of at least ${hMin}` +
          `${missing.length ? `, none in ${missing.join(", ")}` : ""}; no usable entry left on their card, cash carries over`,
      );
    }
  }

  /* ---------------- output ---------------- */
  // Delegates whose accepted card bid on each candidate (the Floor Report and
  // awards read this rather than re-opening the reveals).
  const bidCount = new Map();
  for (const s of state.values()) for (const b of s.bids) bidCount.set(b.candidate, (bidCount.get(b.candidate) ?? 0) + 1);
  const lots = P.lots.map((lot) => {
    const a = sold.get(lot.lot_id);
    return {
      lot_id: lot.lot_id,
      candidate: lot.candidate,
      party: lot.party,
      reserve: lot.reserve,
      p_lock: lot.p_lock,
      winner: a ? a.winner : null,
      price: a ? fromMicro(a.price) : null,
      second_bid: a && a.second_bid !== null ? fromMicro(a.second_bid) : null,
      pass: a ? a.pass : null,
      bid_count: bidCount.get(lot.candidate) ?? 0,
    };
  });
  const managers = ids.map((id) => {
    const s = state.get(id);
    return {
      id,
      wealth_in: fromMicro(s.wealth_in),
      spent: fromMicro(s.spent),
      cash_left: fromMicro(s.cash),
      card_status: s.status,
      ...(s.note ? { card_note: s.note } : {}),
      holdings: s.held.map((l) => l.lot_id),
      shortfall: shortfall(s.held),
      dropped_bids: s.dropped.map((d) => ({ rank: d.rank, candidate: d.candidate, reason: d.reason })),
    };
  });
  return { lots, managers, audit, order };
}

/** {status, card, reason} from whatever the caller passed for one delegate. */
function cardEntry(entry) {
  if (entry === undefined || entry === null) return { status: "missing", reason: "no reveal on file" };
  if (entry.status !== undefined) {
    if (!CARD_STATUSES.includes(entry.status)) throw new TypeError(`unknown card status "${entry.status}"`);
    if (entry.status === "revealed" && !entry.card) return { status: "missing", reason: "revealed with no card" };
    return entry;
  }
  return { status: "revealed", card: entry };
}

/**
 * Invariant check over a resolution — used by the tests and by scripts/30 as a
 * last guard before sealing. Returns a list of violations (empty when sound).
 */
export function checkResolution(result, { pool, cards = {}, wealth, cfg }) {
  const { league, scoring } = cfg;
  const P = normalisePool(pool, { league, scoring });
  const problems = [];
  const reserveOf = new Map(P.lots.map((l) => [l.lot_id, l.reserve_micro]));
  const bidsOf = (id) => {
    const e = cardEntry(cards[id]);
    return e.status === "revealed" ? normaliseCard(e.card).card?.bids ?? [] : [];
  };
  for (const m of result.managers) {
    const w = toMicro(wealth[m.id]);
    const spent = result.lots.filter((l) => l.winner === m.id).reduce((t, l) => t + toMicro(l.price), 0);
    if (spent !== toMicro(m.spent)) problems.push(`${m.id}: spent ${m.spent} but lots sum to ${fromMicro(spent)}`);
    if (w - spent !== toMicro(m.cash_left)) problems.push(`${m.id}: cash_left does not equal wealth_in - spent`);
    if (toMicro(m.cash_left) < 0) problems.push(`${m.id}: negative cash ${m.cash_left}`);
    if (m.holdings.length > league.holdings.max) problems.push(`${m.id}: holds ${m.holdings.length} > holdings.max`);
    const won = result.lots.filter((l) => l.winner === m.id);
    const cands = won.map((l) => l.candidate);
    if (new Set(cands).size !== cands.length) problems.push(`${m.id}: holds two lots of one candidate`);
    // First entry per candidate, within max_bids — the ones validateCard keeps.
    const listed = new Map();
    for (const b of bidsOf(m.id).slice(0, league.cards.max_bids)) {
      if (!listed.has(b.candidate)) listed.set(b.candidate, toMicro(b.max));
    }
    for (const l of won) {
      if (!listed.has(l.candidate)) problems.push(`${m.id}: assigned ${l.candidate}, which is not on their card`);
      else if (toMicro(l.price) > listed.get(l.candidate)) problems.push(`${m.id}: paid ${l.price} for ${l.candidate}, above their bid`);
      if (toMicro(l.price) < reserveOf.get(l.lot_id)) problems.push(`${m.id}: paid below reserve for ${l.lot_id}`);
    }
  }
  return problems;
}
