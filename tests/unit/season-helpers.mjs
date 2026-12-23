/* Shared builders for the points-engine tests (not a test file itself).

   A synthetic four-team season on the real calendar (lock 0 is 2027-01-08,
   lock k is seven days later each week), with fictional ZZ candidates only.
   Week-1 rosters:

     m1  D-ZZALPHA   D-ZZBRAVO   R-ZZALPHA   R-ZZBRAVO   D-ZZINDIA
     m2  D-ZZCHARLIE D-ZZDELTA   R-ZZCHARLIE R-ZZDELTA   R-ZZINDIA
     m3  D-ZZECHO    D-ZZFOXTROT R-ZZECHO    R-ZZFOXTROT D-ZZJULIET
     m4  D-ZZGOLF    D-ZZHOTEL   R-ZZGOLF    R-ZZHOTEL   R-ZZJULIET
     free agents: D-ZZKILO, R-ZZKILO

   Every candidate is priced 0.100 at every lock unless a test says otherwise. */
import { loadConfigs } from "../../scripts/lib/io.js";
import { buildWeeks, weekTag } from "../../lib/calendar.js";
import { normaliseLock, scoreSeason } from "../../lib/season.js";
import { rostersDocument, partyOf } from "../../lib/rosters.js";
import { minBid, bidRules } from "../../lib/auction_draft.js";

export const CFG = loadConfigs();
export const TEAMS = ["m1", "m2", "m3", "m4"].map((id) => ({ id, name: `Team ${id}` }));
export const WEEKS = buildWeeks(CFG.league.calendar);

const NAMES = ["ALPHA", "BRAVO", "CHARLIE", "DELTA", "ECHO", "FOXTROT", "GOLF", "HOTEL", "INDIA", "JULIET", "KILO"];
export const ALL = [...NAMES.map((n) => `D-ZZ${n}`), ...NAMES.map((n) => `R-ZZ${n}`)];

export const BASE = {
  m1: ["D-ZZALPHA", "D-ZZBRAVO", "R-ZZALPHA", "R-ZZBRAVO", "D-ZZINDIA"],
  m2: ["D-ZZCHARLIE", "D-ZZDELTA", "R-ZZCHARLIE", "R-ZZDELTA", "R-ZZINDIA"],
  m3: ["D-ZZECHO", "D-ZZFOXTROT", "R-ZZECHO", "R-ZZFOXTROT", "D-ZZJULIET"],
  m4: ["D-ZZGOLF", "D-ZZHOTEL", "R-ZZGOLF", "R-ZZHOTEL", "R-ZZJULIET"],
};

/**
 * A roster document for week k. `map` is {team: [ids]}; `since` optionally
 * {candidate: [since_week, via]} for candidates that arrived later.
 */
export function rosters(k, map = BASE, since = {}, faab = {}) {
  return rostersDocument(k, Object.entries(map).map(([team, ids]) => ({
    team,
    faab: faab[team] ?? CFG.scoring.draft.budget,
    candidates: ids.map((c) => ({ candidate: c, since_week: since[c]?.[0] ?? 1, via: since[c]?.[1] ?? "draft" })),
  })));
}

/** The same rosters for weeks 1..n. */
export function sameRosters(n, map = BASE) {
  return Object.fromEntries(Array.from({ length: n }, (_, i) => [i + 1, rosters(i + 1, map)]));
}

/**
 * A lock record as scripts/10_price_lock.mjs writes it (the fields the scorer
 * reads), normalised. `prices` overrides the default 0.1 per candidate; a value
 * of null is NA. `settle` = {party: {nominee, market: {id: p}}} settles a party
 * at this lock; `settledBefore` = {party: k} marks one settled earlier.
 */
export function lockDoc(k, prices = {}, { settle = {}, settledBefore = {}, contest_revisions = null, nominees = null } = {}) {
  const w = WEEKS.find((x) => x.k === k);
  const candidates = {};
  for (const id of ALL) {
    const p = Object.hasOwn(prices, id) ? prices[id] : 0.1;
    candidates[id] = {
      party: partyOf(id), label: id, p: p === null ? { __na: true } : p, eligible: true,
      min_bid: p === null ? { __na: true } : minBid(p, bidRules(CFG.scoring)), reasons: [], flags: [],
    };
  }
  const parties = {};
  for (const party of ["D", "R"]) {
    if (settledBefore[party] !== undefined) parties[party] = { status: "settled", settled_at: settledBefore[party], nominee: null };
    else if (settle[party]) parties[party] = { status: "settled", settled_at: k, nominee: settle[party].nominee };
    else parties[party] = { status: "open", settled_at: null, nominee: null };
  }
  for (const [party, s] of Object.entries(settle)) {
    for (const id of ALL.filter((x) => partyOf(x) === party)) {
      const c = candidates[id];
      c.market_p = c.p;
      c.p = id === s.nominee ? CFG.scoring.endgame.settlement_prices.nominee : CFG.scoring.endgame.settlement_prices.others;
      c.settled = true;
      c.eligible = false;
    }
  }
  const doc = {
    meta: { k, tag: weekTag(k), kind: "week", lock_date: w.lock_date, locks_at: w.locks_at, parties, contest_revisions, nominees },
    candidates,
  };
  return { doc, lock: normaliseLock(doc, k) };
}

/** Locks 0..n, all at the default price, with per-lock price overrides {k: {id: p}}. */
export function locks(n, overrides = {}, opts = {}) {
  return Object.fromEntries(Array.from({ length: n + 1 }, (_, k) => [k, lockDoc(k, overrides[k] ?? {}, opts[k] ?? {}).lock]));
}

/** Score a synthetic season. */
export function score({ n = 2, prices = {}, lockOpts = {}, rosterDocs, contests = [], nominees = [], overrides = [], league = CFG.league, scoring = CFG.scoring, through = null, locksIn } = {}) {
  return scoreSeason({
    scoring, league, weeks: buildWeeks(league.calendar), teams: TEAMS,
    locks: locksIn ?? locks(n, prices, lockOpts), rosters: rosterDocs ?? sameRosters(n),
    contests, nominees, overrides, through,
  });
}

/** Every row of every scored week. */
export const allRows = (s) => s.weeks.flatMap((w) => w.rows);
export const rowById = (s, id) => allRows(s).find((r) => r.id === id);
export const errorsOf = (s) => s.issues.filter((i) => i.level === "error").map((i) => i.message);

export const contest = (id, party, date, revisions, extra = {}) => ({ id, party, label: `fixture contest ${id}`, date, source: "fixture: state party release", revisions, ...extra });
export const rev = (recorded_at, delegates, extra = {}) => ({ recorded_at, recorded_by: "the-chair", delegates, ...extra });

/** A league config with fictional calendar events (zz_*) and round delegate totals. */
export function leagueWith({ events = [], delegates = { D: { pledged: 1000, status: "proposed" }, R: { pledged: 400, status: "proposed" } } } = {}) {
  return { ...CFG.league, delegates, calendar: { ...CFG.league.calendar, events } };
}
