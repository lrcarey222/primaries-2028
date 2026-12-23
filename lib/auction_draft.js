/* ============================================================================
   AUCTION DRAFT — the pre-season nomination auction (docs/design.md section 5).
   ----------------------------------------------------------------------------
   Pure and browser-safe: the Chair's auction board (site/draft.html) imports
   it to validate each sale as it is entered and to export league/draft.yml;
   scripts/06_draft.mjs, 00 and 10 import it to check and seal the same file.

   THE AUCTION. Every team has draft.budget dollars (config/scoring.yml). The
   Chair runs the room. Nomination rotates as a SNAKE through the order
   (1..M, M..1, 1..M, ...): the nominator names any candidate in the draft
   pool nobody owns and an opening bid at or above that candidate's MINIMUM
   BID; bidding is open and ascending in whole dollars; the highest bid wins
   (the first to bid an amount wins a tie). The Chair records the sale.

     version: 2
     format: auction
     pool_ref: league/prices/draft.yml   the sealed draft-pool lock
     order_seed: null                    null: the sha256 of the pool lock
     order: null                         or [m3, m1, m7, ...] set by the Chair
     held_on: 2027-01-05T20:00
     nominations:
       - {n: 1, nominator: m3, candidate: D-ZZALPHA, opening: 12, team: m5, price: 31}
       - {n: 2, nominator: m7, pass: true}
       - {n: 3, nominator: m1, candidate: R-ZZBRAVO, opening: 1, team: m1, price: 1, auto: true}

   MINIMUM BID (minBid). max(draft.min_bid_floor,
   ceil(draft.min_bid_fraction x P x draft.budget)) on the reference price P
   on the price grid (market.price_precision), computed in whole grid ticks so
   float error never adds a dollar. The Chair's decision of 2026-12-08 set the
   fraction to 0.75: with a $100 budget a candidate at 0.200 opens at $15 or
   more, one at 0.216 at $17 and one at 0.004 at the $1 floor. At the draft it
   is the draft-pool lock's price; for a waiver claim the price at the lock
   that processes it (lib/waivers.js): the same function. Each lock record
   seals it per candidate (`min_bid`).

   ROSTERS. Up to roster.max candidates (config/league.yml), no slots. At all
   times after the draft a roster holds at least roster.min_per_party of each
   party. In the draft a team's MAXIMUM BID on the candidate on the block
   (maxBid) is its cash less the SET-ASIDE. The set-aside counts LEAGUE-WIDE
   DEMAND: if, after this purchase, the teams still lacking a party want W
   places of it between them (this team's included), every one of them
   competes for the same W cheapest candidates of that party, so the team keeps
   back the dearest of those W minimum bids (for each place it still needs),
   not merely the cheapest one, which another team may buy first. The
   candidate on the block counts towards a party it fills, and is excluded
   from the cheapest set otherwise. A full team cannot bid; a team cannot bid on a
   candidate that would leave it too few open places for the parties it still
   lacks; and a team that already holds a party may not buy one of that
   party's cheapest candidates the teams still lacking it need (with W teams
   lacking the party, the W cheapest minimum bids of the party stay available
   to them, ties at the same price counted together). Together these let every
   team finish with each party.

   NOMINATIONS. A team that is full, or whose maximum bid is below the minimum
   bid of every available candidate, is SKIPPED (no entry is recorded). Any
   other team nominates or PASSES (recorded); a team still lacking a party may
   not pass. THE DRAFT ENDS when, since the last sale, every team has passed
   or been skipped at least once (a full rotation with no sale). Unsold
   candidates are free agents. Each team's unspent draft dollars are its season
   FAAB.

   Absent manager: autoNomination() names the highest-priced available
   candidate of a party the team lacks that it can afford, opening at its
   minimum bid (recorded with auto: true); a team lacking nothing passes.
   ============================================================================ */
import { seedFrom, seededShuffle } from "./draft.js";
import { yamlScalar, NL } from "./yaml.js";
import { isMissing } from "./na.js";

export const DRAFT_FORMAT = "auction";
export const DRAFT_VERSION = 2; // literal-ok: the auction draft file's format version
export const POOL_REF = "league/prices/draft.yml";

const FLOAT_TOLERANCE = 1e-9; // literal-ok: floating-point tolerance when the price grid times the budget is whole
const SNAKE_TURN = 2; // literal-ok: the nomination order reverses every second rotation
const SIGNIFICANT = 12; // literal-ok: significant digits kept, to shed binary float dust (0.07 x 100)
const PERCENT = 100; // literal-ok: a fraction shown as a percentage (0.75 -> 75%)
const byId = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** "D-ZZALPHA" -> "D". */
export function partyOf(candidate) {
  const s = String(candidate);
  const i = s.indexOf("-");
  if (i < 1) throw new TypeError(`not a candidate id: ${candidate}`);
  return s.slice(0, i);
}

/* --------------------------------------------------------------------------
   Minimum bids
   -------------------------------------------------------------------------- */

/** The bid parameters from config/scoring.yml: { budget, floor, fraction, precision }. */
export function bidRules(scoring) {
  return {
    budget: scoring.draft.budget,
    floor: scoring.draft.min_bid_floor,
    fraction: scoring.draft.min_bid_fraction,
    precision: scoring.market.price_precision,
  };
}

/**
 * A candidate's minimum bid at a price: max(floor, ceil(fraction x P x
 * budget)). P is first put on the price grid as a whole number of ticks
 * (0.200 -> 200 at a 0.001 grid) and fraction x budget cleaned of binary dust,
 * so 0.200 x 0.75 x $100 is exactly $15, never $16. NA (or a missing price)
 * gives null: nobody can bid on a candidate with no price. The ONE minimum-bid
 * function: the draft, every lock record and every waiver claim use it.
 * @param {number|NA|null} p  a probability
 * @param {{budget: number, floor: number, fraction: number, precision: number}} rules  bidRules()
 * @returns {number|null}
 */
export function minBid(p, { budget, floor, fraction, precision }) {
  if (p === null || p === undefined || isMissing(p) || !Number.isFinite(p)) return null;
  if (!(fraction > 0)) throw new RangeError(`the minimum-bid fraction (draft.min_bid_fraction) must be above 0, got ${fraction}`);
  const ticks = Math.round(1 / precision);
  const onGrid = Math.round(p * ticks);
  const perPrice = Number((fraction * budget).toPrecision(SIGNIFICANT));
  return Math.max(floor, Math.ceil((onGrid * perPrice) / ticks - FLOAT_TOLERANCE));
}

/** "75%" from draft.min_bid_fraction 0.75, for the words on the site, My Team and the rulebook. */
export function fractionText(fraction) {
  return `${Number((fraction * PERCENT).toPrecision(SIGNIFICANT))}%`;
}

/**
 * The minimum bid in words, every number from config:
 * "75% of its price × $100, rounded up to a whole dollar, and never below $1".
 */
export function minBidWords({ budget, floor, fraction }) {
  return `${fractionText(fraction)} of its price × $${budget}, rounded up to a whole dollar, and never below $${floor}`;
}

/**
 * The draft's rules AS SEALED by the draft-pool lock (meta.recipe), which are
 * the source of truth for replaying the draft: an edit to config after the
 * pool lock must not shift every team's cash (and so its week-1 FAAB) or make
 * recorded sales illegal. Each value falls back to config when the lock
 * predates it; any value that differs from config is reported in `drift`.
 * @param {object|null} lockDoc  the parsed draft-pool lock
 * @param {object} args { bid: bidRules(scoring), rules: lib/rosters.js rosterRules(league) }
 * @returns {{bid: {budget, floor, fraction, precision}, budget: number, floor: number, fraction: number,
 *   rules: {max, min_per_party, parties}, drift: string[]}}
 */
export function draftRulesOf(lockDoc, { bid, rules }) {
  const recipe = lockDoc?.meta?.recipe ?? {};
  const drift = [];
  const sealed = (key, live, label, file, money) => {
    const v = recipe[key];
    if (v === undefined || v === null || typeof v !== "number") return live;
    if (v !== live) {
      const show = (x) => (money ? `$${x}` : String(x));
      drift.push(`${file} ${label} is ${show(live)} but the draft-pool lock (league/prices/draft.yml) sealed ${show(v)}; the draft is replayed with the sealed value`);
    }
    return v;
  };
  const budget = sealed("draft_budget", bid.budget, "draft.budget", "config/scoring.yml", true);
  const floor = sealed("min_bid_floor", bid.floor, "draft.min_bid_floor", "config/scoring.yml", true);
  const fraction = sealed("min_bid_fraction", bid.fraction, "draft.min_bid_fraction", "config/scoring.yml", false);
  const precision = typeof recipe.price_precision === "number" ? recipe.price_precision : bid.precision;
  const max = sealed("roster_max", rules.max, "roster.max", "config/league.yml", false);
  const minPer = sealed("min_per_party", rules.min_per_party, "roster.min_per_party", "config/league.yml", false);
  return { bid: { budget, floor, fraction, precision }, budget, floor, fraction, rules: { ...rules, max, min_per_party: minPer }, drift };
}

/* --------------------------------------------------------------------------
   Order
   -------------------------------------------------------------------------- */

/**
 * The nomination order: the Chair's explicit list, or the sorted team ids
 * shuffled with seedFrom(seed) (lib/draft.js), where seed is the draft's
 * order_seed or, by default, the sha256 of the sealed draft-pool lock.
 * @throws RangeError for an explicit order that is not exactly the teams,
 *         TypeError when neither an order nor a seed is given
 */
export function nominationOrder({ teams, order = null, seed = null }) {
  const sorted = [...teams].sort(byId);
  if (order !== null && order !== undefined) {
    if ([...order].sort(byId).join(",") !== sorted.join(",") || new Set(order).size !== order.length)
      throw new RangeError(`nomination order [${order.join(", ")}] must list every registered team exactly once [${sorted.join(", ")}]`);
    return [...order];
  }
  if (seed === null || seed === undefined || String(seed) === "")
    throw new TypeError("the nomination order needs either an explicit order or a seed (order_seed, else the sha256 of league/prices/draft.yml)");
  return seededShuffle(sorted, seedFrom(String(seed)));
}

/** The seat (0-based index into the order) of nomination turn i (0-based), snaking: 0..M-1, M-1..0, ... */
export function nominationSeat(i, teamCount) {
  if (!Number.isInteger(i) || i < 0) throw new TypeError(`a nomination turn is a whole number >= 0, got ${i}`);
  const pos = i % teamCount;
  return Math.floor(i / teamCount) % SNAKE_TURN === 0 ? pos : teamCount - 1 - pos;
}

/* --------------------------------------------------------------------------
   The pool
   -------------------------------------------------------------------------- */

/**
 * The draft pool from the sealed draft-pool lock (league/prices/draft.yml):
 * its eligible candidates (the market-quality checks; no price floor), each
 * with its price, label and minimum bid (the lock's sealed min_bid, else
 * computed from its price).
 * @param {object} lock  the parsed lock record
 * @param {object} bid   bidRules()
 * @returns {{id, party, p, label, min_bid}[]} by candidate id
 */
export function auctionPool(lock, bid) {
  return Object.entries(lock?.candidates ?? {})
    .filter(([, c]) => c.eligible === true)
    .map(([id, c]) => {
      const p = typeof c.p === "number" ? c.p : null;
      const sealed = Number.isInteger(c.min_bid) ? c.min_bid : null;
      return { id, party: c.party ?? partyOf(id), p, label: c.label ?? null, min_bid: sealed ?? minBid(p, bid) };
    })
    .filter((c) => c.min_bid !== null)
    .sort((a, b) => byId(a.id, b.id));
}

/** Highest price first; ties by candidate id. */
const byPriceDesc = (a, b) => (b.p ?? -Infinity) - (a.p ?? -Infinity) || byId(a.id, b.id);

/* --------------------------------------------------------------------------
   Bidding limits
   -------------------------------------------------------------------------- */

const countParty = (roster, party) => roster.reduce((n, c) => n + (partyOf(c) === party ? 1 : 0), 0);

/** How many more of `party` a roster needs to reach roster.min_per_party. */
export function partyNeed(roster, party, rules) {
  return Math.max(0, rules.min_per_party - countParty(roster, party));
}

/** The parties a roster still lacks (below roster.min_per_party), in config order. */
export function lacking(roster, rules) {
  return rules.parties.filter((p) => partyNeed(roster, p, rules) > 0);
}

/**
 * A team's maximum bid on candidate `c` now.
 *
 * @param {object} args {
 *   roster: the team's candidate ids, cash: its dollars,
 *   c: {id, party, min_bid} the candidate on the block,
 *   available: [{id, party, min_bid}] every unsold pool candidate (c included),
 *   rosters: [[ids]] every team's roster (this one included), for the scarcity
 *            rule and the league-wide demand in the set-aside,
 *   rules: {max, min_per_party, parties} (lib/rosters.js rosterRules) }
 * @returns {{max: number, set_aside: number, reason: null|"full"|"roster_space"|"party_scarce"}}
 *   reason says why max is 0 regardless of cash; set_aside is the money kept
 *   for the parties the team would still lack after buying c: for each, the
 *   dearest of the W cheapest available minimum bids of that party, where W is
 *   the places of it every team still lacking it wants after this purchase.
 */
export function maxBid({ roster, cash, c, available, rosters = [], rules }) {
  const open = rules.max - roster.length;
  if (open <= 0) return { max: 0, set_aside: 0, reason: "full" };
  const party = c.party ?? partyOf(c.id);
  const stillNeed = Object.fromEntries(rules.parties.map((p) => [p, Math.max(0, partyNeed(roster, p, rules) - (p === party ? 1 : 0))]));
  const needAfter = Object.values(stillNeed).reduce((a, b) => a + b, 0);
  if (open - 1 < needAfter) return { max: 0, set_aside: 0, reason: "roster_space" };
  if (partyNeed(roster, party, rules) === 0) {
    const wanted = rosters.reduce((n, r) => n + partyNeed(r, party, rules), 0);
    if (wanted > 0) {
      const same = available.filter((x) => (x.party ?? partyOf(x.id)) === party);
      const threshold = same.map((x) => x.min_bid).sort((a, b) => a - b)[wanted - 1] ?? -Infinity;
      const left = same.filter((x) => x.id !== c.id && x.min_bid <= threshold).length;
      if (left < wanted) return { max: 0, set_aside: 0, reason: "party_scarce" };
    }
  }
  let setAside = 0;
  for (const p of rules.parties) {
    if (!stillNeed[p]) continue;
    // Every team still lacking p competes for the same cheap p candidates:
    // `demand` is the places of p wanted league-wide after this purchase
    // (this team's included). Keep back the dearest stillNeed[p] of the
    // `demand` cheapest available p minimum bids. (With no `rosters` given,
    // demand is this team's own need.)
    const others = rosters.reduce((n, r) => n + partyNeed(r, p, rules), 0) - partyNeed(roster, p, rules);
    const demand = stillNeed[p] + Math.max(0, rosters.length ? others : 0);
    const prices = available
      .filter((x) => x.id !== c.id && (x.party ?? partyOf(x.id)) === p)
      .map((x) => x.min_bid)
      .sort((a, b) => a - b)
      .slice(0, demand);
    setAside += prices.slice(-stillNeed[p]).reduce((a, b) => a + b, 0);
  }
  return { max: Math.max(0, cash - setAside), set_aside: setAside, reason: null };
}

/** May the team buy `c` at its minimum bid now? */
export function canAfford(args) {
  return maxBid(args).max >= args.c.min_bid;
}

/**
 * Why a team is skipped at its nomination turn: "full" (roster.max
 * candidates), "cannot_afford" (its maximum bid is below the minimum bid of
 * every available candidate), or null when it nominates or passes.
 */
export function skipReason({ roster, cash, available, rosters, rules }) {
  if (roster.length >= rules.max) return "full";
  if (!available.some((c) => canAfford({ roster, cash, c, available, rosters, rules }))) return "cannot_afford";
  return null;
}

/**
 * The nomination for an absent manager: the highest-priced available
 * candidate (ties: id) of a party the team lacks that it can afford, opening
 * at its minimum bid; null when the team lacks nothing (it passes) or can
 * afford none.
 */
export function autoNomination({ roster, cash, available, rosters, rules }) {
  const need = new Set(lacking(roster, rules));
  if (!need.size) return null;
  const c = [...available].sort(byPriceDesc).find((x) => need.has(x.party ?? partyOf(x.id)) && canAfford({ roster, cash, c: x, available, rosters, rules }));
  return c ? { candidate: c.id, opening: c.min_bid } : null;
}

/* --------------------------------------------------------------------------
   Replay and validation
   -------------------------------------------------------------------------- */

const SALE_KEYS = ["candidate", "team", "price"];

/**
 * Replay a recorded draft (league/draft.yml, shape-checked by
 * config/schema/draft.schema.js) against the register and the draft pool:
 * every turn's nominator (skips derived), every sale's legality, the end.
 *
 * Errors: a team count outside teams.min..max; an order that is not the
 * register; an entry out of sequence or naming the wrong nominator; an entry
 * after the draft ended; a pass by a team still lacking a party; a sale of a
 * candidate not in the pool or already sold, to a team not in the register,
 * below the minimum bid, below its opening bid (or, bought by a team other
 * than the nominator, not above it: the opening is the nominator's own bid,
 * the first at that amount), above the buyer's maximum bid
 * (or to a full team); an opening bid below the minimum or above the
 * nominator's maximum bid; and, when `requireComplete` (from lock 0 on), a
 * draft that has not ended or a team that ended it lacking a party.
 * An illegal sale is reported and not applied.
 * Warnings: an auto entry that is not autoNomination's choice.
 *
 * @param {object} args { draft, pool: auctionPool(), teams: register ids,
 *   rules: {max, min_per_party, parties}, budget: draft.budget,
 *   defaultSeed: the pool lock's sha256, limits: {min, max} (optional), requireComplete }
 * @returns {{errors: string[], warnings: string[], order: string[]|null,
 *   log: object[], teams: object[], rosters: Record<string,string[]>, cash: Record<string,number>,
 *   sales: object[], available: object[], next: object|null, ended: boolean, complete: boolean}}
 *   log        each entry as replayed: {n, nominator, pass, candidate, party, team, price,
 *              opening, min_bid, auto, skipped: [teams skipped just before it], ok}
 *   teams      in order: {team, cash, spent, roster: [{candidate, party, price, n}], lacks, full}
 *   sales      the applied sales [{n, nominator, candidate, party, team, price, min_bid}]
 *   available  unsold pool candidates, highest price first
 *   next       {n, nominator, skipped, must_nominate, auto} or null once the draft has ended
 *   ended      every team passed or was skipped since the last sale
 *   complete   ended, no errors, and every team holds each party
 */
export function replayDraft({ draft, pool, teams, rules, budget, defaultSeed = null, limits = null, requireComplete = false }) {
  const errors = [];
  const warnings = [];
  const M = teams.length;
  const empty = { errors, warnings, order: null, log: [], teams: [], rosters: {}, cash: {}, sales: [], available: [], next: null, ended: false, complete: false };
  if (limits && (M < limits.min || M > limits.max))
    errors.push(`the register has ${M} teams; the league takes ${limits.min}–${limits.max} (config/league.yml teams)`);
  let order = null;
  try {
    order = nominationOrder({ teams, order: draft?.order ?? null, seed: draft?.order_seed ?? defaultSeed });
  } catch (e) {
    errors.push(e.message);
  }
  if (!order || M === 0) return { ...empty, order };

  const poolById = new Map(pool.map((c) => [c.id, c]));
  const state = new Map(order.map((t) => [t, { team: t, cash: budget, spent: 0, roster: [] }]));
  const ids = (t) => state.get(t).roster.map((x) => x.candidate);
  const allRosters = () => order.map(ids);
  let available = [...pool];
  const ctx = (t) => ({ roster: ids(t), cash: state.get(t).cash, available, rosters: allRosters(), rules });

  let turn = 0; // the nomination turn (0-based), skipped turns included
  const idle = new Set(); // teams that passed or were skipped since the last sale
  /** Advance over skipped teams to the next nominator; null once the draft has ended. */
  const advance = () => {
    const skipped = [];
    while (idle.size < M) {
      const t = order[nominationSeat(turn, M)];
      if (skipReason(ctx(t)) === null) return { team: t, skipped };
      skipped.push(t);
      idle.add(t);
      turn++;
    }
    return { team: null, skipped };
  };

  const log = [];
  const sales = [];
  const entries = draft?.nominations ?? [];
  let endedAt = null;
  entries.forEach((e, i) => {
    const where = `nomination ${e?.n ?? i + 1}`;
    if (e?.n !== i + 1) errors.push(`${where} is listed in position ${i + 1}: nominations run 1, 2, 3, ... in order`);
    const { team: due, skipped } = advance();
    if (due === null) {
      if (endedAt === null) {
        endedAt = i;
        errors.push(`${where}: the draft had already ended (every team passed or was skipped since the last sale); nothing more can be recorded`);
      }
      return;
    }
    if (e.nominator !== due)
      errors.push(`${where}: it is ${due}'s turn to nominate${skipped.length ? ` (${skipped.join(", ")} skipped)` : ""}, not ${e.nominator}'s`);
    const row = { n: e.n, nominator: due, pass: e.pass === true, candidate: e.candidate ?? null, party: null, team: e.team ?? null, price: e.price ?? null, opening: e.opening ?? null, min_bid: null, auto: e.auto === true, skipped, ok: true };
    const nominatorCtx = ctx(due);
    if (e.pass === true) {
      if (SALE_KEYS.some((k) => e[k] !== undefined)) errors.push(`${where}: a pass records no candidate, team or price`);
      const lacks = lacking(nominatorCtx.roster, rules);
      if (lacks.length) { errors.push(`${where}: ${due} may not pass while it lacks ${lacks.join(" and ")}: it must nominate`); row.ok = false; }
      if (e.auto === true && autoNomination(nominatorCtx) !== null)
        warnings.push(`${where} is marked auto, but the absent-manager rule nominates ${autoNomination(nominatorCtx).candidate}, not a pass`);
      idle.add(due);
      turn++;
      log.push(row);
      return;
    }
    const problems = [];
    const c = poolById.get(e.candidate);
    if (typeof e.candidate !== "string" || !Number.isInteger(e.price) || typeof e.team !== "string")
      problems.push("a sale records candidate, team and price (or pass: true)");
    else if (!c) problems.push(`${e.candidate} is not in the draft pool (league/prices/draft.yml)`);
    else if (!available.some((x) => x.id === c.id)) problems.push(`${e.candidate} has already been sold`);
    else {
      row.party = c.party;
      row.min_bid = c.min_bid;
      const nom = maxBid({ ...nominatorCtx, c });
      if (nom.max < c.min_bid) problems.push(`${due} cannot nominate ${c.id}: its maximum bid is $${nom.max}${nom.reason ? ` (${nom.reason})` : ` ($${nominatorCtx.cash} less $${nom.set_aside} set aside)`}, below the minimum bid $${c.min_bid}`);
      if (e.opening !== undefined && e.opening < c.min_bid) problems.push(`the opening bid $${e.opening} is below ${c.id}'s minimum bid $${c.min_bid}`);
      if (e.opening !== undefined && e.opening > nom.max) problems.push(`the opening bid $${e.opening} is above ${due}'s maximum bid $${nom.max}`);
      if (!state.has(e.team)) problems.push(`${e.team} is not in the register (league/roster.yml)`);
      else {
        if (e.price < c.min_bid) problems.push(`the price $${e.price} is below ${c.id}'s minimum bid $${c.min_bid}`);
        if (e.opening !== undefined && e.price < e.opening) problems.push(`the price $${e.price} is below the opening bid $${e.opening}`);
        else if (e.opening !== undefined && e.team !== due && e.price <= e.opening)
          problems.push(`the opening bid $${e.opening} is ${due}'s own bid and the first at that amount: ${e.team} must bid more than $${e.opening} to buy ${c.id}`);
        const buyer = maxBid({ ...ctx(e.team), c });
        if (e.price > buyer.max)
          problems.push(buyer.reason === "full"
            ? `${e.team} already holds ${rules.max} candidates and cannot bid`
            : `${e.team}'s maximum bid on ${c.id} is $${buyer.max}${buyer.reason ? ` (${buyer.reason})` : ` ($${state.get(e.team).cash} less $${buyer.set_aside} set aside for the parties it still lacks)`}, below the price $${e.price}`);
      }
    }
    if (e.auto === true && c) {
      const rule = autoNomination(nominatorCtx);
      if (!rule || rule.candidate !== c.id) warnings.push(`${where} is marked auto, but the absent-manager rule nominates ${rule ? rule.candidate : "nobody (a pass)"}, not ${c.id}`);
    }
    if (problems.length) {
      errors.push(...problems.map((p) => `${where}: ${p}`));
      row.ok = false;
      idle.add(due);
    } else {
      const buyer = state.get(e.team);
      buyer.cash -= e.price;
      buyer.spent += e.price;
      buyer.roster.push({ candidate: c.id, party: c.party, price: e.price, n: e.n });
      available = available.filter((x) => x.id !== c.id);
      sales.push({ n: e.n, nominator: due, candidate: c.id, party: c.party, team: e.team, price: e.price, min_bid: c.min_bid });
      idle.clear();
    }
    turn++;
    log.push(row);
  });

  const after = endedAt === null ? advance() : { team: null, skipped: [] };
  const ended = after.team === null;
  let next = null;
  if (!ended) {
    const cx = ctx(after.team);
    next = { n: entries.length + 1, nominator: after.team, skipped: after.skipped, must_nominate: lacking(cx.roster, rules).length > 0, auto: autoNomination(cx) };
  }
  const teamsOut = order.map((t) => {
    const s = state.get(t);
    return { team: t, cash: s.cash, spent: s.spent, roster: s.roster.map((x) => ({ ...x })), lacks: lacking(ids(t), rules), full: s.roster.length >= rules.max };
  });
  if (ended) for (const t of teamsOut) if (t.lacks.length) errors.push(`${t.team} ended the draft without ${t.lacks.join(" or ")}: every roster holds at least ${rules.min_per_party} of each party`);
  if (requireComplete && !ended)
    errors.push(`the draft has not ended: ${next.nominator} is due to nominate (nomination ${next.n}); it ends once every team has passed or been skipped since the last sale — lock 0 needs a complete draft`);
  return {
    errors,
    warnings,
    order,
    log,
    teams: teamsOut,
    rosters: Object.fromEntries(teamsOut.map((t) => [t.team, t.roster.map((x) => x.candidate)])),
    cash: Object.fromEntries(teamsOut.map((t) => [t.team, t.cash])),
    sales,
    available: [...available].sort(byPriceDesc),
    next,
    ended,
    complete: ended && errors.length === 0,
  };
}

/**
 * The auction board model (site/draft.html, scripts/06_draft.mjs --next).
 * replayDraft() plus, for each team, its maximum bid on the best available
 * candidate of each party, and the configured draft-sheet note.
 * @param {object} args  replayDraft's arguments, plus names: {team: display name}, note: draft.note
 * @returns {object} replayDraft's result with teams[i].name, teams[i].max_bid
 *   ({party: {candidate, max, min_bid}} for the best available of each party),
 *   budget, rules and note
 */
export function draftBoard(args) {
  const r = replayDraft(args);
  const rosters = r.teams.map((t) => t.roster.map((x) => x.candidate));
  const teams = r.teams.map((t) => {
    const roster = t.roster.map((x) => x.candidate);
    const best = {};
    for (const p of args.rules.parties) {
      const c = r.available.find((x) => x.party === p);
      if (!c) { best[p] = null; continue; }
      const m = maxBid({ roster, cash: t.cash, c, available: r.available, rosters, rules: args.rules });
      best[p] = { candidate: c.id, max: m.max, set_aside: m.set_aside, reason: m.reason, min_bid: c.min_bid };
    }
    return { ...t, name: args.names?.[t.team] ?? null, max_bid: best };
  });
  return { ...r, teams, budget: args.budget, rules: args.rules, note: args.note ?? null };
}

/* --------------------------------------------------------------------------
   The file
   -------------------------------------------------------------------------- */

/** A new, empty draft record. */
export function emptyDraft() {
  return { version: DRAFT_VERSION, format: DRAFT_FORMAT, pool_ref: POOL_REF, order_seed: null, order: null, held_on: null, nominations: [] };
}

const ENTRY_KEYS = ["n", "nominator", "candidate", "opening", "team", "price", "pass", "auto", "note"];

/**
 * The canonical text of league/draft.yml (the board exports exactly this):
 * the header keys in order, then one flow mapping per nomination with its keys
 * in the order n, nominator, candidate, opening, team, price, pass, auto, note
 * (absent keys omitted). LF endings, a trailing newline.
 */
export function renderDraftLog(doc) {
  const d = { ...emptyDraft(), ...doc };
  const lines = [
    `version: ${yamlScalar(d.version)}`,
    `format: ${yamlScalar(d.format)}`,
    `pool_ref: ${yamlScalar(d.pool_ref)}`,
    `order_seed: ${yamlScalar(d.order_seed)}`,
    `order: ${Array.isArray(d.order) ? `[${d.order.map(yamlScalar).join(", ")}]` : "null"}`,
    `held_on: ${yamlScalar(d.held_on)}`,
  ];
  const list = d.nominations ?? [];
  if (!list.length) lines.push("nominations: []");
  else {
    lines.push("nominations:");
    for (const e of list) {
      const parts = ENTRY_KEYS.filter((k) => e[k] !== undefined && e[k] !== null && !(k === "pass" && e[k] !== true) && !(k === "auto" && e[k] !== true))
        .map((k) => `${k}: ${yamlScalar(e[k])}`);
      lines.push(`  - {${parts.join(", ")}}`);
    }
  }
  return lines.join(NL) + NL;
}
