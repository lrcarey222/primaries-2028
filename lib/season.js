/* ============================================================================
   SEASON — the points engine (docs/design.md sections 7, 10, 11, 12).
   ----------------------------------------------------------------------------
   Every run recomputes the whole season from its inputs: the sealed weekly
   price locks, the rosters in force each week (derived from the draft and the
   sealed transaction records), league/results.yml and the Chair's rulings.
   Nothing is read from a previous run, so a ruling added today re-flows
   through every later week (GUARDRAIL 4).

   FOR EACH SCORED WEEK k (lock k, k >= 1):

     move      for candidate c on team t's roster for week k:
                 round_to(points.scale x (P_c(k) - P_c(k-1)), points.precision)
               (whole points: 0.200 -> 0.203 is +30) up is plus, down is minus; points stay with whoever rostered c
               that week. A party settled at an EARLIER lock is frozen: its
               candidates score no more moves.
     dividend, dividend_adjustment
               delegate dividends and the early-state bonus CREDITED at lock k
               (lib/dividends.js), paid to the team that rostered the candidate
               in the week containing the contest.
     h2h       the head-to-head bonus (lib/schedule.js): whoever has the higher
               WEEK SCORE (moves + dividends credited at k) earns
               h2h.win_bonus; a tie splits it; a bye is compared with the median.
     manual_award  a ruling's award (lib/overrides.js), counted in the total.

   Row ids: wNN:<team>:<candidate|_>:<kind>[:<contest-id>] (lib/points.js rowId).

   SEASON TOTAL = moves + dividends + h2h (+ manual awards). The Floor ranks on
   it (lib/leaderboard.js rankTeams: H2H wins, then dividend points, then a
   seeded coin flip).

   SETTLEMENT (lib/settlement.js). A party settles at the lock whose sealed
   record marks it settled (meta.parties.<p>.status settled, settled_at k): the
   lock priced its candidates at the settlement prices (nominee 1.0, others
   0.0), so the settlement week scores like any other. The season's final lock
   is the second party's settlement lock; nothing scores after it.

   NA (GUARDRAIL 2). A missing price makes the move NA with needs_adjudication,
   and that team's week score and total NA (listed after the ranked teams)
   until the Chair records a ruling. A voided row does not count at all.

   LEDGER DRIFT (design section 11). Only rulings may change a published
   week: ledgerDrift() compares the recomputed rows with the published ledger
   files and reports every other change.

   Pure. No clock, no IO, no config imports: config arrives as an argument.
   ============================================================================ */
import { NA, isNA, isMissing, sum, decode } from "./na.js";
import { applyOverrides } from "./overrides.js";
import { weekTag } from "./calendar.js";
import { DIVIDEND_KINDS, prepareContests, dividendValue, earlyBonusValue, inForce, creditKey } from "./dividends.js";
import { settlementLocks, nomineeSnapshotIssues } from "./settlement.js";
import { matchupsForWeek, h2hRows, scheduleFor, MEDIAN, MIN_TEAMS } from "./schedule.js";
import { rankTeams, standingsOrder } from "./leaderboard.js";
import { roundPoints, movePoints, rowId, rowWeek } from "./points.js";
import { partyOf, rosterMap } from "./rosters.js";

export const ROW_KINDS = Object.freeze(["move", ...DIVIDEND_KINDS, "h2h", "manual_award"]);
export const NO_CANDIDATE = "_";
const SCORE_KINDS = Object.freeze(["move", ...DIVIDEND_KINDS]);
const byId = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const isDividend = (r) => DIVIDEND_KINDS.includes(r.kind);

/* --------------------------------------------------------------------------
   Rows
   -------------------------------------------------------------------------- */

/**
 * One ledger row. An NA value marks the row needs_adjudication.
 * @param {object} args { week, team, candidate, kind, value, inputs, scoringVersion, precision, discriminator }
 */
export function makeRow({ week, team, candidate = NO_CANDIDATE, kind, value, inputs = {}, scoringVersion, precision, discriminator }) {
  const v = isMissing(value) ? NA : roundPoints(value, precision);
  return {
    id: rowId({ week, team, candidate, kind, discriminator }),
    week,
    team,
    candidate,
    kind,
    value: v,
    needs_adjudication: isNA(v),
    inputs,
    scoring_version: scoringVersion,
  };
}

/** What a row adds to a total: nothing if voided, NA if unknown. */
export function contribution(row) {
  if (row.voided) return 0;
  return isMissing(row.value) ? NA : row.value;
}

/** A league-wide lock-price row: `w04:price:D-ZZALPHA`. */
export function priceRowId({ week, candidate }) {
  return `${rowWeek(week)}:price:${candidate}`;
}

/* --------------------------------------------------------------------------
   Lock files (league/prices/week-NN.yml, written by scripts/10_price_lock.mjs)
   -------------------------------------------------------------------------- */

/**
 * Normalise a price-lock document into
 *   { k, candidates: [{candidate, party, p, market_p, settled, eligible, min_bid, name, needs_review}],
 *     parties, contest_revisions, nominees, lock_date, locks_at }
 * `p` is the SCORING price (the settlement price on a party's settlement
 * lock); `market_p` the market reference price; `min_bid` the sealed minimum
 * bid at the lock (null when the lock has none). A missing price is NA, never 0.
 */
export function normaliseLock(doc, k) {
  const meta = doc?.meta ?? {};
  const out = {
    k: meta.k ?? k,
    candidates: [],
    parties: meta.parties ?? null,
    contest_revisions: Array.isArray(meta.contest_revisions) ? meta.contest_revisions : null,
    nominees: Array.isArray(meta.nominees) ? meta.nominees : null,
    lock_date: meta.lock_date ?? null,
    locks_at: meta.locks_at ?? null,
  };
  const entries = Array.isArray(doc?.candidates)
    ? doc.candidates
    : Object.entries(doc?.candidates ?? {}).map(([id, v]) => ({ id, ...(v && typeof v === "object" ? v : { p: v }) }));
  for (const e of entries) {
    const candidate = e.candidate ?? e.id;
    if (!candidate) continue;
    const p = decode(e.p);
    const market = e.market_p === undefined ? p : decode(e.market_p);
    out.candidates.push({
      candidate,
      party: e.party ?? partyOf(candidate),
      p: isMissing(p) ? NA : p,
      market_p: isMissing(market) ? NA : market,
      settled: e.settled === true,
      eligible: e.eligible === true,
      // The least a team may bid for the candidate at this lock (lib/auction_draft.js minBid).
      min_bid: Number.isInteger(e.min_bid) ? e.min_bid : null,
      name: e.name ?? e.label ?? null,
      needs_review: Array.isArray(e.flags) && e.flags.includes("needs_review"),
    });
  }
  out.candidates.sort((a, b) => byId(a.candidate, b.candidate));
  return out;
}

/** League-wide price rows for one lock, so the Chair's price rulings apply. */
export function priceRows({ week, lock, scoringVersion }) {
  return lock.candidates.map((c) => ({
    id: priceRowId({ week, candidate: c.candidate }),
    week,
    candidate: c.candidate,
    party: c.party,
    kind: "price",
    value: c.p,
    needs_adjudication: isNA(c.p),
    scoring_version: scoringVersion,
  }));
}

/** Every candidate in any lock, for the nominee and contest checks. */
export function candidatePool(locks = {}) {
  const byCand = new Map();
  for (const lock of Object.values(locks)) {
    for (const c of lock?.candidates ?? []) byCand.set(c.candidate, { id: c.candidate, party: c.party ?? partyOf(c.candidate) });
  }
  return [...byCand.values()].sort((a, b) => byId(a.id, b.id));
}

/* --------------------------------------------------------------------------
   Moves and dividends for one week
   -------------------------------------------------------------------------- */

/**
 * The move rows of week k: one per rostered candidate whose party was not
 * settled before lock k.
 * @param {object} args {
 *   k, rosters: the week-k roster document, open / close: Map<candidate, {p, ruled, settled}>
 *   at locks k-1 and k, frozen: Set of parties settled before lock k, scoring }
 */
export function moveRows({ k, rosters, open, close, frozen = new Set(), scoring }) {
  const rows = [];
  const { scale, precision } = scoring.points;
  for (const t of rosters.teams) {
    for (const c of t.candidates) {
      if (frozen.has(c.party ?? partyOf(c.candidate))) continue;
      const o = open.get(c.candidate);
      const cl = close.get(c.candidate);
      const pOpen = o?.p ?? NA;
      const pClose = cl?.p ?? NA;
      const value = movePoints(pOpen, pClose, { scale, precision });
      const gap = isMissing(pOpen)
        ? `no price for ${c.candidate} at lock ${k - 1}`
        : isMissing(pClose) ? `no price for ${c.candidate} at lock ${k}` : null;
      rows.push(makeRow({
        week: k, team: t.team, candidate: c.candidate, kind: "move", value, precision, scoringVersion: scoring.meta.version,
        inputs: {
          p_open: isMissing(pOpen) ? null : pOpen,
          p_close: isMissing(pClose) ? null : pClose,
          roster_week: k,
          settled: cl?.settled === true,
          since_week: c.since_week,
          via: c.via,
          price_ruled: Boolean(o?.ruled || cl?.ruled),
          gap,
        },
      }));
    }
  }
  return rows;
}

/**
 * The dividend rows credited at lock k. For every contest with a revision
 * credited at k, the latest such revision is in force, and every candidate of
 * the contest's party on a roster in the contest's week gets
 *   value = delegate_component + early_component
 * as a `dividend` row the first time anything non-zero is credited for it, and
 * as a `dividend_adjustment` (value - credited so far) after. A row worth
 * exactly 0 is not written.
 * @param {object} args { k, contests: prepareContests().contests, rostersFor: (week) => doc | null,
 *   credited: Map<creditKey, points>, scoring }
 * @returns {{rows, issues}}
 */
export function dividendRows({ k, contests, rostersFor, credited, scoring }) {
  const rows = [];
  const issues = [];
  const { scale, precision } = scoring.points;
  const payout = scoring.results.delegate_payout;
  for (const c of contests) {
    const now = c.revisions.filter((r) => r.credit === k);
    if (!now.length || c.roster_week === null) continue;
    const rev = now[now.length - 1];
    const w = c.roster_week;
    const doc = rostersFor(w);
    if (!doc) {
      issues.push({ level: "error", message: `contest ${c.id}: there are no rosters for week ${w} (league/rosters/${weekTag(w)}.yml), so its dividends cannot be paid` });
      continue;
    }
    const withheld = c.early ? rev.early_withheld ?? null : null;
    const bonus = c.early ? scoring.results.early_state_bonus : null;
    if (c.early && !(typeof bonus === "number" && bonus >= 0)) {
      issues.push({ level: "error", message: `contest ${c.id} is an early contest, but config/scoring.yml has no results.early_state_bonus` });
      continue;
    }
    for (const t of doc.teams) {
      for (const entry of t.candidates) {
        const cand = entry.candidate;
        if ((entry.party ?? partyOf(cand)) !== c.party) continue;
        const won = Number(rev.delegates[cand] ?? 0);
        const delegateComponent = roundPoints(dividendValue({ scale, payout, won, pledged: c.pledged }), precision);
        const earlyComponent = c.early && withheld === null
          ? roundPoints(earlyBonusValue({ scale, bonus, won, contestDelegates: rev.contest_delegates }), precision)
          : 0;
        const value = roundPoints(delegateComponent + earlyComponent, precision);
        const key = creditKey({ contest: c.id, week: w, candidate: cand, team: t.team });
        const before = credited.get(key);
        const amount = before === undefined ? value : roundPoints(value - before, precision);
        if (amount === 0) continue;
        rows.push(makeRow({
          week: k, team: t.team, candidate: cand, kind: before === undefined ? "dividend" : "dividend_adjustment",
          discriminator: c.id, value: amount, precision, scoringVersion: scoring.meta.version,
          inputs: {
            contest: c.id, contest_date: c.date, party: c.party, revision: rev.index, recorded_at: rev.recorded_at,
            delegates_won: won, pledged: c.pledged, delegate_payout: payout, scale,
            event: c.event, early: c.early, contest_delegates: rev.contest_delegates,
            early_state_bonus: c.early ? bonus : 0, delegate_component: delegateComponent, early_component: earlyComponent,
            ...(withheld === null ? {} : { early_withheld: `revision ${rev.index}: ${withheld}; superseded by a later revision` }),
            roster_week: w, since_week: entry.since_week, via: entry.via,
            value, credited_before: before ?? 0, source: rev.source,
          },
        }));
      }
    }
  }
  return { rows, issues };
}

/** Each team's week score: its move and dividend rows (voided rows excluded; NA poisons). */
export function weekScores(rows, teams, precision) {
  const out = {};
  for (const t of teams) {
    const mine = rows.filter((r) => r.team === t && SCORE_KINDS.includes(r.kind));
    const s = sum(mine.map(contribution));
    out[t] = isMissing(s) ? NA : roundPoints(s, precision);
  }
  return out;
}

/* --------------------------------------------------------------------------
   The season, recomputed from scratch
   -------------------------------------------------------------------------- */

const emptyTotals = () => ({ moves: 0, dividends: 0, h2h: 0, manual: 0, total: 0 });
const BUCKET = { move: "moves", dividend: "dividends", dividend_adjustment: "dividends", h2h: "h2h", manual_award: "manual" };

/**
 * Score the season.
 *
 * @param {object} args
 *   scoring, league  parsed configs
 *   weeks            buildWeeks(league.calendar)
 *   teams            [{id, name}] from the team register (league/roster.yml)
 *   locks            { [k]: normaliseLock() } sealed weekly price locks, k >= 0
 *   rosters          { [k]: roster document in force for week k } (k >= 1)
 *   contests         league/results.yml `contests`
 *   nominees         league/results.yml `nominees` (append-only checks)
 *   overrides        league/overrides.yml `overrides`
 *   through          score weeks 1..through (default: every week with its locks and rosters)
 * @returns {object} { weeks: [{k, rows, scores, matchups, h2h, totals, records, standings,
 *   applied, unmatched}], totals, records, standings, settlements, final_lock, complete,
 *   scored_through, prices, dividends, issues }
 */
export function scoreSeason({
  scoring, league, weeks, teams, locks = {}, rosters = {}, contests = [], nominees = [], overrides = [], through = null,
}) {
  const version = scoring.meta.version;
  const { precision } = scoring.points;
  const ids = teams.map((t) => t.id).sort(byId);
  const issues = [];
  const error = (message) => issues.push({ level: "error", message });
  const warn = (message) => issues.push({ level: "warning", message });

  /* --- prices, with the Chair's price rulings applied --- */
  const priceRulings = overrides.filter((o) => o.target?.kind === "price");
  const h2hRulings = overrides.filter((o) => o.target?.kind === "h2h");
  const refused = overrides.filter((o) => DIVIDEND_KINDS.includes(o.target?.kind));
  for (const o of refused) error(`ruling ${o.id} targets a ${o.target.kind} row: rulings never change delegate dividends; record a new contest revision instead`);
  const rowRulings = overrides.filter((o) => !["price", "h2h", ...DIVIDEND_KINDS].includes(o.target?.kind));
  const prices = {};
  const effective = {};
  for (const [n, lock] of Object.entries(locks)) {
    const k = Number(n);
    const r = applyOverrides(priceRows({ week: k, lock, scoringVersion: version }), priceRulings, { week: k });
    prices[k] = r;
    const settledBy = new Map(lock.candidates.map((c) => [c.candidate, c.settled]));
    effective[k] = new Map(r.rows.map((row) => [row.candidate, {
      p: row.voided ? NA : row.value, party: row.party, ruled: Boolean(row.overridden_by?.length), settled: settledBy.get(row.candidate) === true,
    }]));
    for (const u of r.unmatched) warn(`price ruling ${u.override}: ${u.reason}`);
  }
  for (const o of priceRulings) {
    if (!(o.target.week in locks)) warn(`price ruling ${o.id} targets lock ${o.target.week}, which has no price lock yet`);
  }

  /* --- settlement: each party's settlement lock; the season's final lock --- */
  const settlements = settlementLocks(locks);
  for (const m of nomineeSnapshotIssues({ nominees, snapshots: Object.fromEntries(Object.entries(locks).map(([k, l]) => [k, l.nominees])) })) error(m);
  const parties = league.parties;
  const complete = parties.every((p) => settlements[p]);
  const finalLock = complete ? Math.max(...parties.map((p) => settlements[p].k)) : null;

  /* --- delegate dividends --- */
  const lastCalendar = weeks.length ? weeks[weeks.length - 1].k : 0;
  const prepared = prepareContests({
    contests, weeks, finalLock: finalLock ?? lastCalendar, delegates: league.delegates,
    snapshots: Object.fromEntries(Object.entries(locks).map(([k, l]) => [k, l.contest_revisions ?? null])),
    events: league.calendar?.events ?? null,
  });
  issues.push(...prepared.issues);
  const credited = new Map();

  /* --- which weeks to score --- */
  let last = 0;
  while (locks[last + 1] && locks[last] && rosters[last + 1]) last++;
  if (through !== null && through !== undefined) {
    if (through > last) {
      const k = last + 1;
      const missing = !locks[k] ? `league/prices/${weekTag(k)}.yml` : !locks[k - 1] ? `league/prices/${weekTag(k - 1)}.yml` : `the week-${k} rosters`;
      error(`cannot score through week ${through}: week ${k} needs ${missing}`);
    }
    last = Math.min(last, through);
  }
  if (finalLock !== null && last > finalLock) {
    warn(`the season ended at lock ${finalLock} (both parties settled); later locks score nothing`);
    last = finalLock;
  }

  /* --- running state --- */
  const totals = Object.fromEntries(ids.map((t) => [t, emptyTotals()]));
  const records = Object.fromEntries(ids.map((t) => [t, { w: 0, l: 0, t: 0 }]));
  const seed = `${scoring.endgame.tiebreak_seed}:${league.league.season}`;
  const out = [];

  for (let k = 1; k <= last; k++) {
    const doc = rosters[k];
    const rosterTeams = doc.teams.map((t) => t.team).sort(byId);
    if (rosterTeams.join(",") !== ids.join(","))
      error(`week ${k}: the rosters list teams [${rosterTeams.join(", ")}], not the registered teams [${ids.join(", ")}]`);
    const frozen = new Set(parties.filter((p) => settlements[p] && settlements[p].k < k));
    const moves = moveRows({ k, rosters: doc, open: effective[k - 1], close: effective[k], frozen, scoring });
    const div = dividendRows({ k, contests: prepared.contests, rostersFor: (w) => rosters[w] ?? null, credited, scoring });
    issues.push(...div.issues);
    for (const r of div.rows) {
      const key = creditKey({ contest: r.inputs.contest, week: r.inputs.roster_week, candidate: r.candidate, team: r.team });
      credited.set(key, roundPoints((credited.get(key) ?? 0) + r.value, precision));
    }
    const ruled = applyOverrides([...moves, ...div.rows], rowRulings, { week: k });
    const scores = weekScores(ruled.rows, ids, precision);
    const matchups = matchupsForWeek(k, { teams: ids, seed: scoring.h2h.seed });
    const h2h = applyOverrides(
      h2hRows({ k, matchups, scores, winBonus: scoring.h2h.win_bonus, precision, scoringVersion: version }),
      h2hRulings, { week: k },
    );
    const rows = [...ruled.rows, ...h2h.rows];
    const unmatched = [...ruled.unmatched, ...h2h.unmatched];
    for (const u of unmatched) warn(`ruling ${u.override}: ${u.reason}`);

    for (const t of ids) {
      for (const r of rows.filter((x) => x.team === t)) {
        const b = BUCKET[r.kind];
        if (!b) continue;
        const v = contribution(r);
        totals[t][b] = isMissing(totals[t][b]) || isMissing(v) ? NA : roundPoints(totals[t][b] + v, precision);
      }
      const parts = ["moves", "dividends", "h2h", "manual"].map((b) => totals[t][b]);
      totals[t].total = parts.some(isMissing) ? NA : roundPoints(parts.reduce((a, x) => a + x, 0), precision);
      const mine = h2h.rows.find((r) => r.team === t && !r.voided);
      const result = mine?.inputs?.result;
      if (result === "win") records[t].w++;
      else if (result === "loss") records[t].l++;
      else if (result === "tie") records[t].t++;
    }
    const standings = standingsFrom({ ids, teams, totals, records, seed });
    out.push({
      k,
      rows,
      scores,
      matchups,
      h2h: h2h.rows,
      applied: [...ruled.applied, ...h2h.applied],
      unmatched,
      totals: structuredCloneTotals(totals),
      records: Object.fromEntries(ids.map((t) => [t, { ...records[t] }])),
      standings,
      frozen: [...frozen],
    });
  }

  for (const o of [...rowRulings, ...h2hRulings]) {
    if (o.target?.week > last) warn(`ruling ${o.id} targets week ${o.target.week}, which has not been scored yet`);
  }

  /* A credited id no price lock ever listed pays nobody: legitimate, but also
     what a typo looks like. */
  const poolIds = new Set(candidatePool(locks).map((c) => c.id));
  if (poolIds.size) {
    for (const c of prepared.contests) {
      const named = new Set(c.revisions.filter((r) => r.credit !== null && r.credit <= last)
        .flatMap((r) => Object.keys(r.delegates).filter((id) => Number(r.delegates[id]) > 0)));
      for (const id of named) {
        if (!poolIds.has(id))
          warn(`contest ${c.id}: ${id} won delegates but no price lock lists that id, so they pay nobody — a typo in league/results.yml?`);
      }
    }
  }

  const standings = out.length ? out[out.length - 1].standings : standingsFrom({ ids, teams, totals, records, seed });
  return {
    weeks: out,
    totals,
    records,
    standings,
    settlements,
    final_lock: finalLock,
    complete: complete && last === finalLock,
    scored_through: last,
    prices: effective,
    dividends: dividendSummary({ prepared: prepared.contests, weeks: out, ids, rosters, through: last, precision }),
    issues,
  };
}

function structuredCloneTotals(totals) {
  return Object.fromEntries(Object.entries(totals).map(([t, v]) => [t, { ...v }]));
}

/** The standings from running totals and records (lib/leaderboard.js rankTeams). */
function standingsFrom({ ids, teams, totals, records, seed }) {
  const nameOf = new Map(teams.map((t) => [t.id, t.name ?? t.id]));
  const HALF = 2; // literal-ok: a tied matchup counts half a win
  return rankTeams(ids.map((id) => ({
    id,
    name: nameOf.get(id) ?? id,
    total: totals[id].total,
    moves: totals[id].moves,
    dividends: totals[id].dividends,
    h2h: totals[id].h2h,
    h2h_wins: records[id].w + records[id].t / HALF,
    record: { ...records[id] },
  })), { seed });
}

/**
 * Delegate dividends as the site shows them:
 *   totals    { [team]: points credited over the season so far }
 *   contests  [{id, party, label, date, source, pledged, event, early, contest_delegates,
 *              roster_week, pays_nobody, revisions: [{index, recorded_at, recorded_by, source,
 *              contest_delegates, credited_at}], in_force, delegates,
 *              payouts: [{team, candidate, value, delegate_component, early_component, rows}],
 *              unrostered}]
 */
function dividendSummary({ prepared, weeks, ids, rosters, through, precision }) {
  const rows = weeks.flatMap((w) => w.rows).filter((r) => isDividend(r) && !r.voided);
  const totals = Object.fromEntries(ids.map((t) => [t, roundPoints(sum(rows.filter((r) => r.team === t).map((r) => r.value)), precision)]));
  const contests = prepared.map((c) => {
    const force = inForce(c, through);
    const byKey = new Map();
    for (const r of rows.filter((x) => x.inputs.contest === c.id)) {
      const key = `${r.team}|${r.candidate}`;
      const p = byKey.get(key) ?? { team: r.team, candidate: r.candidate, value: 0, delegate_component: 0, early_component: 0, rows: [] };
      p.value = roundPoints(p.value + r.value, precision);
      p.delegate_component = r.inputs.delegate_component;
      p.early_component = r.inputs.early_component ?? 0;
      p.rows.push(r.id);
      byKey.set(key, p);
    }
    const rostered = new Set(c.roster_week === null ? [] : Object.values(rosterMap(rosters[c.roster_week])).flat());
    const allocation = force?.delegates ?? {};
    return {
      id: c.id, party: c.party, label: c.label, date: c.date, source: c.source, pledged: c.pledged,
      event: c.event, early: c.early, contest_delegates: force?.contest_delegates ?? null,
      roster_week: c.roster_week,
      pays_nobody: c.roster_week === null ? "outside the season's weeks (on or before lock 0, or after the final lock)" : null,
      revisions: c.revisions.map((r) => ({
        index: r.index, recorded_at: r.recorded_at, recorded_by: r.recorded_by, source: r.source,
        contest_delegates: r.contest_delegates, credited_at: r.credit !== null && r.credit <= through ? r.credit : null,
      })),
      in_force: force ? force.index : null,
      delegates: allocation,
      payouts: [...byKey.values()],
      unrostered: Object.keys(allocation).filter((cand) => Number(allocation[cand]) > 0 && !rostered.has(cand)),
    };
  });
  return { totals, contests };
}

/* --------------------------------------------------------------------------
   Ledger drift: only rulings may change a published week
   -------------------------------------------------------------------------- */

/**
 * Compare the recomputed season with the published ledger files.
 * @param {object} args { season: scoreSeason(), published: {[k]: parsed league/ledger/week-NN.yml} }
 * @returns {string[]} one message per row that changed, appeared or vanished other than through a ruling
 */
export function ledgerDrift({ season, published = {} }) {
  const out = [];
  for (const [n, doc] of Object.entries(published)) {
    const k = Number(n);
    const week = season.weeks.find((w) => w.k === k);
    const where = `league/ledger/${weekTag(k)}.yml`;
    if (!week) { out.push(`${where} is published, but the season now scores only through week ${season.scored_through}`); continue; }
    const ruledWeek = week.applied.length > 0 || week.rows.some((r) => r.inputs?.price_ruled);
    const now = new Map(week.rows.map((r) => [r.id, r]));
    const then = new Map((doc?.rows ?? []).map((r) => [r.id, r]));
    const ruled = (r) => Boolean(r?.overridden_by?.length) || Boolean(r?.inputs?.price_ruled) || (r?.kind === "h2h" && ruledWeek);
    for (const [id, r] of now) {
      const old = then.get(id);
      if (ruled(r) || ruled(old)) continue;
      if (!old) { out.push(`${where}: row ${id} (${fmt(r.value)}) is new since the ledger was published`); continue; }
      if (fmt(decode(old.value)) !== fmt(r.value)) out.push(`${where}: row ${id} was ${fmt(decode(old.value))} when published and is now ${fmt(r.value)}`);
    }
    for (const [id, old] of then) {
      if (old.manual || now.has(id) || ruled(old)) continue;
      out.push(`${where}: row ${id} (${fmt(decode(old.value))}) has vanished since the ledger was published`);
    }
  }
  return out;
}

const fmt = (v) => (isMissing(v) ? "NA" : String(v));

/* --------------------------------------------------------------------------
   The browser state (generated/state.js)
   -------------------------------------------------------------------------- */

/**
 * The state My Team and the site read:
 *   { week, phase, deadlines, teams: [{id, name, faab, roster: [{candidate, party, since_week, via,
 *     price, min_bid, week_points}], totals: {total, moves, dividends, h2h}, record: {w, l, t}, rank}],
 *     matchups: {current, last}, schedule, trades_pending, dividends, settlements, pool_ref, as_of }
 *
 * @param {object} args {
 *   season: scoreSeason(), teams: [{id, name}], rosters: the roster document in force
 *   for the current week (or null before the draft), lock: the latest normaliseLock(),
 *   week: the current week k, phase, deadlines, scheduleWeeks: [k...] to list,
 *   tradesPending, poolRef, asOf, scoring }
 */
export function buildState({
  season, teams, rosters = null, lock = null, week = null, phase = null, deadlines = {}, scheduleWeeks = [],
  tradesPending = [], poolRef = null, asOf = null, scoring,
}) {
  const ids = teams.map((t) => t.id).sort(byId);
  const lastWeek = season.weeks[season.weeks.length - 1] ?? null;
  const priceOf = new Map((lock?.candidates ?? []).map((c) => [c.candidate, c.p]));
  const minBidOf = new Map((lock?.candidates ?? []).map((c) => [c.candidate, c.min_bid ?? null]));
  const rankOf = new Map(season.standings.map((e) => [e.id, e.rank]));
  const pointsOf = (team, cand) => {
    if (!lastWeek) return null;
    const mine = lastWeek.rows.filter((r) => r.team === team && r.candidate === cand && SCORE_KINDS.includes(r.kind));
    if (!mine.length) return null;
    const s = sum(mine.map(contribution));
    return isMissing(s) ? NA : roundPoints(s, scoring.points.precision);
  };
  const teamOut = ids.map((id) => {
    const t = teams.find((x) => x.id === id);
    const r = rosters?.teams.find((x) => x.team === id) ?? null;
    const tot = season.totals[id] ?? emptyTotals();
    return {
      id,
      name: t?.name ?? id,
      faab: r ? r.faab : null,
      roster: (r?.candidates ?? []).map((c) => ({
        candidate: c.candidate, party: c.party, since_week: c.since_week, via: c.via,
        price: priceOf.has(c.candidate) ? priceOf.get(c.candidate) : NA,
        // What a claim for this candidate would have to bid at the latest lock (display only).
        min_bid: minBidOf.get(c.candidate) ?? null,
        week_points: pointsOf(id, c.candidate),
      })),
      totals: { total: tot.total, moves: tot.moves, dividends: tot.dividends, h2h: tot.h2h },
      record: { ...(season.records[id] ?? { w: 0, l: 0, t: 0 }) },
      rank: rankOf.get(id) ?? null,
    };
  });
  const current = week !== null && week >= 1 && ids.length >= MIN_TEAMS ? matchupsForWeek(week, { teams: ids, seed: scoring.h2h.seed }) : null;
  const last = lastWeek ? {
    k: lastWeek.k,
    results: lastWeek.h2h.map((r) => ({
      team: r.team, opponent: r.inputs.opponent, score: r.inputs.score, opponent_score: r.inputs.opponent_score,
      result: r.inputs.result, bonus: r.value,
    })),
  } : null;
  return {
    week,
    phase,
    deadlines,
    teams: teamOut,
    standings: season.standings.map((e) => ({ id: e.id, rank: e.rank, total: e.total, decided_by: e.decided_by })),
    standings_order: standingsOrder(season.standings),
    matchups: { current, last, median: MEDIAN },
    schedule: ids.length >= MIN_TEAMS && scheduleWeeks.length
      ? scheduleFor({ teams: ids, seed: scoring.h2h.seed, from: Math.min(...scheduleWeeks), to: Math.max(...scheduleWeeks) })
      : [],
    trades_pending: tradesPending,
    dividends: season.dividends ?? { totals: {}, contests: [] },
    settlements: season.settlements,
    final_lock: season.final_lock,
    complete: season.complete,
    scored_through: season.scored_through,
    pool_ref: poolRef,
    as_of: asOf,
  };
}
