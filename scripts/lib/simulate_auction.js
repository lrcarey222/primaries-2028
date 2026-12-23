/* ============================================================================
   SIMULATE AUCTION — the bot managers' nomination auction (design sections 5, 19).
   ----------------------------------------------------------------------------
   Shared by scripts/05_calibrate.mjs and scripts/90_rehearse_season.mjs.
   Ported from the Chair's 2026-12-07 auction-draft strategy study (its
   league.mjs runSeason draft), with every LEGALITY question answered by the
   league's own lib/auction_draft.js: the snake nomination order
   (nominationSeat), who is skipped (skipReason), a team's maximum bid with the
   party reserve, roster space and party scarcity rules (maxBid), and the
   absent-manager nomination (autoNomination). The auction this produces is
   written as league/draft.yml and replayed by lib/auction_draft.js
   replayDraft, which must find nothing wrong with it.

   THE FIVE STRATEGIES (config/scoring.yml calibration.simulation.bots), each a
   draft plan in fractions of the budget (PLAN) and a waiver habit
   (scripts/lib/simulate.js botClaims):
     stars     0.88 of the budget on up to four of the favourites (a party's
               top three by price), split in proportion to price; $1 long
               shots in spare places
     depth     0.40 on long shots (0.002 to 0.05), a 0.60 reserve for waivers
     balanced  0.45 on one mid-priced candidate per party (ranks 3 to 6),
               0.25 on long shots (0.005 to 0.04)
     hedger    0.60 on two of the top four of one party (the party whose top
               two sum higher), 0.08 on the other party's best it can
               afford, 0.12 on long shots
     idle      drafts like balanced, then never claims, trades or accepts
   A bot's CEILING on a candidate is the most it will pay: its tier's money
   split over the candidates it plans to buy. The rest of its budget is FAAB.

   THE ROOM. In the study, how the room prices the favourites decided which
   strategy led. ROOMS.contested (the default): every bot, whatever its plan,
   bids up to `multiple` x the minimum bid for a party's top `ranks`
   candidates, keeping enough for the minimum bids of the rest of its plan.
   ROOMS.ignored: only the plans bid (the study's original bots, where the
   favourites sold near 1.5 x their minimum).

   THE AUCTION. On its turn the nominator names the candidate its plan values
   most (ceiling, then price) that it may legally buy at the minimum bid,
   opening at that minimum; a team with nothing to buy passes, unless it still
   lacks a party, when it nominates the absent-manager choice (marked auto).
   Every team then bids up to min(its ceiling, its lib maxBid): the highest
   ceiling wins at one dollar over the second (never below the opening), and
   equal top ceilings go to the nominator if it is among them, else to a
   seeded coin. This is an open ascending auction played to the end.
   ============================================================================ */
import { nominationSeat, maxBid as legalMaxBid, skipReason, autoNomination, lacking } from "../../lib/auction_draft.js";
import { rngFor } from "./simulate.js";

/** The study's five draft strategies, in its order. */
export const STRATEGIES = Object.freeze(["stars", "depth", "balanced", "hedger", "idle"]);

/** Draft plans: budget fractions per tier (the rest of the budget is the waiver reserve). */
export const PLAN = Object.freeze({
  stars: Object.freeze({ star: 0.88 }), // literal: bot temperament (the study's plan)
  hedger: Object.freeze({ hedge: 0.60, other: 0.08, long: 0.12 }), // literal: bot temperament
  balanced: Object.freeze({ mid: 0.45, long: 0.25 }), // literal: bot temperament
  idle: Object.freeze({ mid: 0.45, long: 0.25 }), // literal: drafts like balanced
  depth: Object.freeze({ long: 0.40 }), // literal: bot temperament
});
/** The price range a strategy's long shots come from: [low, high). */
export const LONG_RANGE = Object.freeze({ depth: [0.002, 0.05], balanced: [0.005, 0.04], idle: [0.005, 0.04], hedger: [0.005, 0.04] }); // literal: bot temperament

/** How the room bids on the favourites (module header). */
export const ROOMS = Object.freeze({
  ignored: null,
  contested: Object.freeze({ multiple: 3, ranks: 3 }), // literal: the study's "favourites contested" room
});
export const DEFAULT_ROOM = "contested";

const FAV_RANKS = 3; // literal: a party's top three by price are its favourites
const MID_RANKS = [2, 5]; // literal: balanced's mid-priced candidates are a party's 3rd to 6th
const STARS_MAX = 4; // literal: stars plans at most four favourites
const STARS_MIN_HELD = 2; // literal: below two favourites stars goes all-in on one
const STARS_MARGIN = 1.25; // literal: each planned favourite's share must clear 1.25 x its minimum
const HEDGE_PAIR = 2; // literal: hedger buys two of one party's top four
const HEDGE_POOL = 4; // literal
const HEDGE_MARGIN = 1.1; // literal
const EPS = 1e-9; // literal: float tolerance on budget fractions

const byId = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Balanced line-ups (the study's run.mjs): floor(M/S) seats of each of the S
 * strategies, and the M mod S extra seats rotating over every subset of
 * strategies by season index, then shuffled over the teams with a seeded coin.
 * Over a multiple of patternCount(M) seasons every strategy holds exactly
 * M/S seats a season on average.
 * @returns {string[]} the strategy of team i (m1, m2, ...)
 */
export function lineup({ teams, index, strategies = STRATEGIES, seed = "" }) {
  const pats = patterns(teams, strategies);
  const p = [...pats[index % pats.length]];
  const rng = rngFor(`${seed}:seats:${teams}:${index}`);
  for (let i = p.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [p[i], p[j]] = [p[j], p[i]];
  }
  return p;
}

/** How many line-up patterns rotate at M teams (C(S, M mod S)). */
export const patternCount = (teams, strategies = STRATEGIES) => patterns(teams, strategies).length;

function patterns(M, strategies) {
  const S = strategies.length;
  const base = Math.floor(M / S);
  const extra = M % S;
  const subsets = [];
  const rec = (start, cur) => {
    if (cur.length === extra) { subsets.push([...cur]); return; }
    for (let i = start; i < S; i++) { cur.push(i); rec(i + 1, cur); cur.pop(); }
  };
  rec(0, []);
  return subsets.map((sub) => {
    const out = [];
    strategies.forEach((s, i) => { for (let j = 0; j < base + (sub.includes(i) ? 1 : 0); j++) out.push(s); });
    return out;
  });
}

/**
 * Play the auction.
 * @param {object} args {
 *   pool:    lib/auction_draft.js auctionPool() of the draft-pool lock [{id, party, p, min_bid}]
 *   order:   the nomination order (lib/auction_draft.js nominationOrder)
 *   styles:  {team: strategy}
 *   rules:   lib/rosters.js rosterRules()
 *   budget:  draft.budget
 *   seed:    string (the tie coins)
 *   room:    a ROOMS key (default DEFAULT_ROOM) }
 * @returns {{nominations: object[], teams: {[team]: {cash, roster, tiers, hedge_party, spend}}, forced: number, passes: number}}
 *   nominations  league/draft.yml entries, in order
 */
export function runAuction({ pool, order, styles, rules, budget, seed, room = DEFAULT_ROOM }) {
  if (!(room in ROOMS)) throw new RangeError(`unknown room ${room}: ${Object.keys(ROOMS).join(" or ")}`);
  const contest = ROOMS[room];
  const rng = rngFor(`${seed}:auction`);
  const M = order.length;
  const byPrice = [...pool].sort((a, b) => (b.p ?? 0) - (a.p ?? 0) || byId(a.id, b.id));
  const info = new Map(byPrice.map((c) => [c.id, c]));
  const rank = new Map();
  for (const party of rules.parties) byPrice.filter((c) => c.party === party).forEach((c, r) => rank.set(c.id, r));
  const p0 = (g) => info.get(g).p ?? 0;
  const m0 = (g) => info.get(g).min_bid;
  const party = (g) => info.get(g).party;
  const isFav = (g) => rank.get(g) < FAV_RANKS;
  const isMid = (g) => rank.get(g) >= MID_RANKS[0] && rank.get(g) <= MID_RANKS[1];

  const bots = new Map(order.map((t) => {
    if (!PLAN[styles[t]]) throw new RangeError(`team ${t}: unknown strategy ${styles[t]} (${STRATEGIES.join(", ")})`);
    return [t, { team: t, strat: styles[t], cash: budget, roster: [], tier: new Map(), spent: {}, hedgeParty: null }];
  }));
  let avail = byPrice.map((c) => c.id);
  const availObjs = () => avail.map((g) => info.get(g));
  const rosters = () => order.map((t) => bots.get(t).roster);
  const ctx = (t) => ({ roster: t.roster, cash: t.cash, available: availObjs(), rosters: rosters(), rules });
  const legal = (t, g) => legalMaxBid({ ...ctx(t), c: info.get(g) }).max;
  const has = (t, pa) => t.roster.some((g) => party(g) === pa);
  const tierMoney = (t, tier) => Math.min(t.cash, Math.floor(PLAN[t.strat][tier] * budget + EPS) - (t.spent[tier] ?? 0));
  const ownedIn = (t, tier) => [...t.tier.values()].filter((v) => v === tier).length;

  /* Long shots: the top n available in the strategy's range, the tier's money split by price. */
  function longPlan(t, list, n, money, out) {
    if (n <= 0 || money <= 0) return;
    const [lo, hi] = LONG_RANGE[t.strat];
    const inRange = (g) => p0(g) >= lo && p0(g) < hi;
    const plan = list.filter(inRange).slice(0, n);
    for (const pa of rules.parties) { // the plan covers a party the team lacks
      if (!has(t, pa) && plan.length && !plan.some((g) => party(g) === pa)) {
        const alt = list.find((g) => party(g) === pa && inRange(g) && !plan.includes(g));
        if (alt !== undefined) plan[plan.length - 1] = alt;
      }
    }
    const S = plan.reduce((a, g) => a + p0(g), 0);
    for (const g of plan) {
      if (m0(g) > money - (plan.length - 1)) continue;
      out.set(g, [Math.max(m0(g), Math.floor((money * p0(g)) / S)), "long"]);
    }
  }

  /** g -> [ceiling, tier] for every available candidate the bot would buy now. */
  function ceilings(t) {
    const out = new Map();
    const s = t.strat;
    const open = rules.max - t.roster.length;
    if (s === "stars") {
      const money = tierMoney(t, "star");
      const k = ownedIn(t, "star");
      let planned = 0;
      if (k < STARS_MAX) {
        const favs = avail.filter(isFav);
        for (let n = Math.min(STARS_MAX - k, favs.length); n >= 1; n--) {
          const P = favs.slice(0, n);
          const S = P.reduce((a, g) => a + p0(g), 0);
          if (P.every((g) => (money * p0(g)) / S >= STARS_MARGIN * m0(g))) {
            P.forEach((g) => out.set(g, [Math.floor((money * p0(g)) / S), "star"]));
            planned = n;
            break;
          }
        }
        if (!planned && k < STARS_MIN_HELD) {
          const g = favs.find((x) => m0(x) <= money);
          if (g !== undefined) { out.set(g, [money, "star"]); planned = 1; }
        }
      }
      // $1 lottery tickets in spare places (one kept open for a waiver favourite).
      const reserved = [...out.keys()].reduce((a, g) => a + m0(g), 0);
      if (t.roster.length + planned < rules.max - 1 && t.cash - 1 >= reserved)
        for (const g of avail) if (!isFav(g) && m0(g) === 1 && !out.has(g)) out.set(g, [1, "fill"]);
    } else if (s === "hedger") {
      const k = ownedIn(t, "hedge");
      let H = t.hedgeParty;
      if (k === 0) {
        const top2 = (pa) => avail.filter((g) => party(g) === pa).slice(0, HEDGE_PAIR).reduce((a, g) => a + p0(g), 0);
        H = [...rules.parties].sort((a, b) => top2(b) - top2(a) || byId(a, b))[0];
      }
      const money = tierMoney(t, "hedge");
      const A = avail.filter((g) => party(g) === H).slice(0, HEDGE_POOL);
      if (k === 0) {
        let done = false;
        for (let i = 0; i < A.length && !done; i++) {
          for (let j = i + 1; j < A.length && !done; j++) {
            const S = p0(A[i]) + p0(A[j]);
            if ([A[i], A[j]].every((g) => (money * p0(g)) / S >= HEDGE_MARGIN * m0(g))) {
              out.set(A[i], [Math.floor((money * p0(A[i])) / S), "hedge"]);
              out.set(A[j], [Math.floor((money * p0(A[j])) / S), "hedge"]);
              done = true;
            }
          }
        }
        if (!done) {
          const g = A.find((x) => HEDGE_PAIR * m0(x) <= money);
          if (g !== undefined) out.set(g, [Math.floor(money / HEDGE_PAIR), "hedge"]);
        }
      } else if (k === 1) {
        const g = A.find((x) => m0(x) <= money && legal(t, x) >= m0(x));
        if (g !== undefined) out.set(g, [money, "hedge"]);
      }
      if (!ownedIn(t, "other")) {
        const mo = tierMoney(t, "other");
        const g = avail.find((x) => party(x) !== H && m0(x) <= mo);
        if (g !== undefined && !out.has(g)) out.set(g, [mo, "other"]);
      }
      const planned = [...out.values()].filter((v) => v[1] === "hedge" || v[1] === "other").length;
      const lp = new Map();
      longPlan(t, avail.filter((g) => !out.has(g)), open - 1 - planned, tierMoney(t, "long"), lp);
      for (const [g, v] of lp) out.set(g, v);
    } else if (s === "balanced" || s === "idle") {
      const money = tierMoney(t, "mid");
      const plan = [];
      for (const pa of rules.parties) {
        if (t.roster.some((g) => party(g) === pa && t.tier.get(g) === "mid")) continue;
        const g = avail.find((x) => party(x) === pa && isMid(x) && m0(x) <= money);
        if (g !== undefined) plan.push(g);
      }
      const S = plan.reduce((a, g) => a + p0(g), 0);
      for (const g of plan) out.set(g, [Math.max(m0(g), Math.floor((money * p0(g)) / S)), "mid"]);
      const lp = new Map();
      longPlan(t, avail.filter((g) => !out.has(g)), open - 1 - plan.length, tierMoney(t, "long"), lp);
      for (const [g, v] of lp) out.set(g, v);
    } else if (s === "depth") {
      longPlan(t, avail, open, tierMoney(t, "long"), out);
    }
    return out;
  }

  /** A team's bid on g: [dollars, tier], 0 when it will not bid the minimum. */
  function bidOf(t, g, plan) {
    let v = plan.get(g);
    if (contest && rank.get(g) < contest.ranks) {
      let reserve = 0;
      for (const [x] of plan) if (x !== g) reserve += m0(x);
      const ec = Math.min(Math.floor(contest.multiple * m0(g)), t.cash - reserve);
      if (!v || ec > v[0]) v = [ec, "contest"];
    }
    if (!v) return [0, null];
    const e = Math.min(v[0], legal(t, g));
    return e >= m0(g) ? [e, v[1]] : [0, null];
  }

  function buy(t, g, price, tier) {
    t.cash -= price;
    t.roster.push(g);
    t.tier.set(g, tier);
    t.spent[tier] = (t.spent[tier] ?? 0) + price;
    if (tier === "hedge") t.hedgeParty = party(g);
    avail = avail.filter((x) => x !== g);
  }

  const nominations = [];
  const idle = new Set();
  let turn = 0;
  let forced = 0;
  let passes = 0;
  const limit = (pool.length + 2) * M * 2 + M; // literal: a generous bound on turns (each sale or idle turn)
  while (idle.size < M) {
    if (turn > limit) throw new Error("the simulated auction did not end");
    const team = order[nominationSeat(turn, M)];
    turn++;
    const t = bots.get(team);
    if (skipReason(ctx(t)) !== null) { idle.add(team); continue; }
    const n = nominations.length + 1;
    const plan = ceilings(t);
    let best = null;
    let bestC = 0;
    for (const [g, [c]] of plan) {
      if (Math.min(c, legal(t, g)) < m0(g)) continue;
      if (best === null || c > bestC || (c === bestC && p0(g) > p0(best))) { best = g; bestC = c; }
    }
    let auto = false;
    if (best === null) {
      if (!lacking(t.roster, rules).length) {
        nominations.push({ n, nominator: team, pass: true });
        idle.add(team);
        passes++;
        continue;
      }
      // A team still lacking a party may not pass: the absent-manager choice.
      const a = autoNomination(ctx(t));
      if (a) { best = a.candidate; auto = true; } else best = avail.find((g) => legal(t, g) >= m0(g));
      forced++;
    }
    const g = best;
    const m = m0(g);
    const bids = order.map((u) => {
      const b = bots.get(u);
      const own = u === team ? plan : ceilings(b);
      const out = bidOf(b, g, own);
      return u === team && out[0] < m ? [m, "forced"] : out;
    });
    const top = Math.max(...bids.map((b) => b[0]));
    const tops = order.filter((u, i) => bids[i][0] === top);
    let winner;
    let price;
    if (tops.length > 1) {
      winner = tops.includes(team) ? team : tops[Math.floor(rng() * tops.length)];
      price = top;
    } else {
      winner = tops[0];
      const second = Math.max(0, ...order.filter((u) => u !== winner).map((u) => bids[order.indexOf(u)][0]));
      price = Math.max(m, Math.min(top, second + 1));
    }
    buy(bots.get(winner), g, price, bids[order.indexOf(winner)][1]);
    nominations.push({ n, nominator: team, candidate: g, opening: m, team: winner, price, ...(auto ? { auto: true } : {}) });
    idle.clear();
  }
  const teams = Object.fromEntries(order.map((t) => {
    const b = bots.get(t);
    return [t, {
      cash: b.cash, roster: [...b.roster], tiers: Object.fromEntries(b.tier), hedge_party: b.hedgeParty,
      spend: budget - b.cash, strategy: b.strat,
    }];
  }));
  return { nominations, teams, forced, passes };
}
