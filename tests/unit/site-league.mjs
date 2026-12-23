/* A small fictional league, played through the real weekly scripts, for the
   site and My Team tests (not a test file itself).

   Seven teams (inside teams.min..max, and an odd number, so every week has a
   bye against the league median), fifteen ZZ candidates per party (the two
   cheapest of each party long shots at the minimum-bid floor), and two scored
   weeks:

     draft-pool lock (sealed, each candidate's min_bid) -> the AUCTION
     (league/draft.yml: nominations snake through the order seeded by the pool
     lock's sha256; teams buy different numbers of candidates, some sales go to
     a team other than the nominator, some at more than the minimum bid, some
     recorded for an absent manager; then everyone passes) -> lock 0 (sealed,
     freezes the draft) -> 30 --week=0 (week-1 rosters, FAAB = unspent cash) ->
     lock 1 -> 11 scores week 1 (a contest recorded in week 1 pays dividends)
     -> claims and an uneven trade filed for lock 1 (32: a claim with no drop,
     a claim outbid, a claim below the minimum bid) -> 30 --week=1 (trades,
     then waivers; sealed) -> lock 2 -> 11 scores week 2 -> a trade accepted
     for lock 3 (pending) -> a daily snapshot after lock 2.

   Everything is written under a temporary directory; nothing touches league/
   or generated/. Fictional ZZ ids only. */
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, copyFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import yaml from "js-yaml";
import { loadConfigs, paths, writeSealedFile, sha256 } from "../../scripts/lib/io.js";
import { buildWeeks, weekTag } from "../../lib/calendar.js";
import { replayDraft, auctionPool, bidRules, minBid, maxBid, emptyDraft, renderDraftLog } from "../../lib/auction_draft.js";
import { partyOf, rosterMap, faabMap, rosterRules, supplyCheck } from "../../lib/rosters.js";
import { tradeRosterProblem } from "../../lib/trades.js";
import { contestSnapshot } from "../../lib/dividends.js";
import { run as score } from "../../scripts/11_score_week.mjs";
import { run as processWeek } from "../../scripts/30_process_week.mjs";
import { fileMove } from "../../scripts/32_file_move.mjs";
import { loadSeason } from "../../scripts/lib/league.js";

export const CFG = loadConfigs();
export const WEEKS = buildWeeks(CFG.league.calendar);
export const BID = bidRules(CFG.scoring);
export const RULES = rosterRules(CFG.league);
export const TEAMS = ["m1", "m2", "m3", "m4", "m5", "m6", "m7"];
export const TEAM_NAMES = Object.fromEntries(TEAMS.map((id, i) => [id, `Team ${["Alpha", "Bravo", "Charlie", "Delta", "Echo", "Foxtrot", "Golf"][i]}`]));
const NAMES = ["ALPHA", "BRAVO", "CHARLIE", "DELTA", "ECHO", "FOXTROT", "GOLF", "HOTEL", "INDIA", "JULIET", "KILO", "LIMA", "MIKE", "NOVEMBER", "OSCAR"];
export const ALL = [...NAMES.map((n) => `D-ZZ${n}`), ...NAMES.map((n) => `R-ZZ${n}`)];
const title = (n) => n.charAt(0) + n.slice(1).toLowerCase();
export const LABEL = Object.fromEntries(ALL.map((id) => [id, `Zz ${title(id.slice("D-ZZ".length))}`]));
/** The two cheapest of each party: long shots whose minimum bid is the floor. */
export const LONG_SHOTS = ["NOVEMBER", "OSCAR"];
/** Draft-pool prices: distinct, highest first in NAMES order, R a little below D; long shots at the bottom tick. */
export const DRAFT_PRICE = Object.fromEntries(ALL.map((id, i) => {
  const n = id.slice("D-ZZ".length);
  const shot = LONG_SHOTS.indexOf(n);
  const p = shot === -1 ? 0.36 - (i % NAMES.length) * 0.022 - (id.startsWith("R") ? 0.005 : 0) : 0.004 - shot * 0.002;
  return [id, Number(p.toFixed(3))];
}));
/** How many candidates each team buys at the auction: rosters differ in size. */
export const TARGET = { m1: 3, m2: 2, m3: 4, m4: 2, m5: 3, m6: 2, m7: 2 };
export const NOW = "2027-01-25T12:00";

export const CONTEST = {
  id: "zz-first-contest",
  party: "D",
  label: "Fixture contest (fictional)",
  date: "2027-01-12",
  source: "fixture: a fictional state party release",
  revisions: [{ recorded_at: "2027-01-13T09:00", recorded_by: "the-chair", delegates: { "D-ZZALPHA": 30, "D-ZZBRAVO": 10 }, source: "fixture: a fictional state party release" }],
};

function lockDoc(which, prices, extra = {}) {
  const w = which === "draft"
    ? { k: null, tag: "draft", lock_date: "2027-01-01", locks_at: "2027-01-02T00:00", claim_deadline: null, price_lock: "2027-01-01T23:59" }
    : WEEKS.find((x) => x.k === which);
  const candidates = {};
  for (const id of ALL) {
    const p = prices[id] ?? DRAFT_PRICE[id];
    candidates[id] = { party: partyOf(id), label: LABEL[id], p, eligible: true, min_bid: minBid(p, BID), reasons: [], flags: [] };
  }
  const supply = supplyCheck({ teams: TEAMS.length, rules: RULES, pool: Object.keys(candidates) });
  return {
    meta: {
      k: w.k, tag: w.tag ?? "draft", kind: which === "draft" ? "draft" : "week", lock_date: w.lock_date, lock_at: w.price_lock,
      locks_at: w.locks_at, claim_deadline: w.claim_deadline ?? null,
      parties: { D: { status: "open", settled_at: null, nominee: null }, R: { status: "open", settled_at: null, nominee: null } },
      contest_revisions: [], nominees: [],
      recipe: { budget: BID.budget, min_bid_floor: BID.floor },
      supply,
      teams: { count: TEAMS.length, basis: "register" },
      ...extra,
    },
    candidates,
  };
}

const must = (r, what) => {
  if (r.errors?.length) throw new Error(`${what}: ${r.errors.join("; ")}`);
  return r;
};

/**
 * The auction, recorded as the Chair would: each nominator lacking a party
 * puts up the absent-manager rule's candidate (every third such sale is marked
 * auto and bought by the nominator at the opening bid; the others go for a few
 * dollars more, every fourth to another team that lacks that party); a team
 * below its TARGET puts up the priciest candidate it can afford at its
 * minimum bid and buys it; anyone else passes. Returns {draft, replay}.
 */
export function runAuction({ pool, seed }) {
  const draft = { ...emptyDraft(), held_on: "2027-01-05T20:00", nominations: [] };
  let lacking = 0;
  for (;;) {
    const r = replayDraft({ draft, pool, teams: TEAMS, rules: RULES, budget: BID.budget, defaultSeed: seed, limits: CFG.league.teams });
    must(r, "the auction");
    if (!r.next) return { draft, replay: r };
    const { n, nominator, auto } = r.next;
    const rosters = r.teams.map((t) => t.roster.map((x) => x.candidate));
    const stateOf = (team) => r.teams.find((t) => t.team === team);
    const maxOf = (team, c) => maxBid({ roster: stateOf(team).roster.map((x) => x.candidate), cash: stateOf(team).cash, c, available: r.available, rosters, rules: RULES }).max;
    const me = stateOf(nominator);
    if (auto) {
      lacking += 1;
      const c = r.available.find((x) => x.id === auto.candidate);
      if (lacking % 3 === 0) {
        draft.nominations.push({ n, nominator, candidate: c.id, opening: auto.opening, team: nominator, price: auto.opening, auto: true });
        continue;
      }
      const rival = lacking % 4 === 0
        ? r.teams.find((t) => t.team !== nominator && t.lacks.includes(c.party) && maxOf(t.team, c) >= c.min_bid + 1)?.team ?? null
        : null;
      const buyer = rival ?? nominator;
      // A rival must bid above the nominator's opening (the first bid at that amount).
      const price = Math.min(c.min_bid + (buyer === nominator ? 0 : 1) + (n % 3), maxOf(buyer, c));
      draft.nominations.push({ n, nominator, candidate: c.id, opening: c.min_bid, team: buyer, price });
      continue;
    }
    if (me.roster.length < TARGET[nominator]) {
      const c = r.available.find((x) => maxOf(nominator, x) >= x.min_bid);
      if (c) {
        draft.nominations.push({ n, nominator, candidate: c.id, opening: c.min_bid, team: nominator, price: c.min_bid });
        continue;
      }
    }
    draft.nominations.push({ n, nominator, pass: true });
  }
}

/**
 * Draft night: the register, the sealed draft-pool lock and a league/draft.yml
 * holding the first `upTo` entries of the fixture auction (all of them with
 * upTo null); no lock 0, so the auction board is live. Returns
 * { root, dir, auction (the whole auction), draftLock, poolSha, cleanup }.
 */
export function buildDraftNight({ upTo = null, labels = {} } = {}) {
  const root = mkdtempSync(join(tmpdir(), "sd-draft-night-"));
  const dir = join(root, "league");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "roster.yml"), yaml.dump({ version: 1, teams: TEAMS.map((id) => ({ id, uid: null, name: TEAM_NAMES[id] })) }));
  copyFileSync(paths.league("overrides.yml"), join(dir, "overrides.yml"));
  writeFileSync(join(dir, "results.yml"), yaml.dump({ meta: { version: "1.0.0" }, nominees: [], contests: [] }));
  const draftLock = lockDoc("draft", {});
  for (const [id, label] of Object.entries(labels)) draftLock.candidates[id].label = label;
  const text = yaml.dump(draftLock);
  const sealed = writeSealedFile(join(dir, "prices", "draft.yml"), text, "2027-01-01T00:00");
  const poolSha = sealed?.sha256 ?? sha256(text);
  const auction = runAuction({ pool: auctionPool(draftLock, BID), seed: poolSha });
  const nominations = upTo === null ? auction.draft.nominations : auction.draft.nominations.slice(0, upTo);
  writeFileSync(join(dir, "draft.yml"), renderDraftLog({ ...auction.draft, nominations }));
  return { root, dir, auction, draftLock, poolSha, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

/**
 * Build the league. Returns { root, dir, statePath, auction, rosters1, record1, claims1, trade1, trade3, cleanup }.
 */
export function buildLeague() {
  const root = mkdtempSync(join(tmpdir(), "sd-site-"));
  const dir = join(root, "league");
  const statePath = join(root, "state.js");
  mkdirSync(dir, { recursive: true });
  const seal = (which, doc) => writeSealedFile(join(dir, "prices", `${which === "draft" ? "draft" : weekTag(which)}.yml`), yaml.dump(doc), "2027-01-01T00:00");
  writeFileSync(join(dir, "roster.yml"), yaml.dump({ version: 1, teams: TEAMS.map((id) => ({ id, uid: null, name: TEAM_NAMES[id] })) }));
  copyFileSync(paths.league("overrides.yml"), join(dir, "overrides.yml"));
  const results = { meta: { version: "1.0.0" }, nominees: [], contests: [CONTEST] };
  writeFileSync(join(dir, "results.yml"), yaml.dump(results));

  // The auction, from the sealed draft-pool lock.
  const draftLock = lockDoc("draft", {});
  const sealed = seal("draft", draftLock);
  const poolSha = sealed?.sha256 ?? sha256(yaml.dump(draftLock));
  const auction = runAuction({ pool: auctionPool(draftLock, BID), seed: poolSha });
  const draftText = renderDraftLog(auction.draft);
  writeFileSync(join(dir, "draft.yml"), draftText);

  // Lock 0 freezes the draft; 30 --week=0 writes the week-1 rosters.
  seal(0, lockDoc(0, {}, { draft_sha256: sha256(draftText) }));
  must(processWeek({ cfg: CFG, dir, week: 0 }), "30 --week=0");
  const week1 = loadSeason(CFG, { dir }).rosters[1];
  const rosters1 = rosterMap(week1);
  const faab1 = faabMap(week1);

  // Lock 1: the contest's revision is in the snapshot; prices move.
  const p1 = { "D-ZZALPHA": 0.384, "D-ZZBRAVO": 0.31, "R-ZZALPHA": 0.32, "R-ZZCHARLIE": 0.33 };
  const lock1 = lockDoc(1, p1, { contest_revisions: contestSnapshot(results.contests) });
  seal(1, lock1);
  must(score({ cfg: CFG, dir, now: "2027-01-16T08:00", statePath }), "11 week 1");

  // Claims and a trade for lock 1 (filed by hand, inside lock 1's window).
  const owned = new Set(Object.values(rosters1).flat());
  const fa = ALL.filter((c) => !owned.has(c));
  const min1 = (id) => lock1.candidates[id].min_bid;
  const faD = fa.find((c) => c.startsWith("D-") && min1(c) >= 2);
  const faR = fa.find((c) => c.startsWith("R-") && min1(c) >= 2);
  const rich = [...TEAMS].sort((a, b) => faab1[b] - faab1[a] || (a < b ? -1 : 1));
  const [first, second] = rich;
  const at = "2027-01-12T10:00";
  const claims1 = {
    [first]: [{ add: faD, drop: null, bid: min1(faD) + 2, priority: 1 }],
    [second]: [{ add: faD, drop: null, bid: min1(faD) + 1, priority: 1 }, { add: faR, drop: null, bid: min1(faR) - 1, priority: 2 }],
  };
  for (const [team, claims] of Object.entries(claims1)) must(fileMove({ cfg: CFG, dir, kind: "claims", raw: { week: 1, team, claims }, at }), `${team} claims`);
  // An uneven trade (two for one) between two teams outside the claims, legal on the week-1 rosters.
  const others = TEAMS.filter((t) => t !== first && t !== second);
  let trade1 = null;
  for (const from of others) {
    for (const to of others) {
      if (trade1 || from === to) continue;
      for (let i = 0; i < rosters1[from].length && !trade1; i++) {
        for (let j = i + 1; j < rosters1[from].length && !trade1; j++) {
          for (const got of rosters1[to]) {
            const terms = { id: `${from}-0a0b0c0d`, week: 1, from, to, from_gives: { candidates: [rosters1[from][i], rosters1[from][j]], faab: 0 }, to_gives: { candidates: [got], faab: 0 } };
            if (!tradeRosterProblem({ terms, rosters: rosters1, rules: RULES })) { trade1 = terms; break; }
          }
        }
      }
    }
  }
  if (!trade1) throw new Error("the fixture auction left no legal two-for-one trade");
  must(fileMove({ cfg: CFG, dir, kind: "trade", raw: trade1, at: "2027-01-13T10:00", proposedAt: "2027-01-12T09:00" }), "trade 1");
  const processed = must(processWeek({ cfg: CFG, dir, week: 1 }), "30 --week=1");

  // Lock 2 and week 2.
  const added = processed.record.waivers.find((w) => w.status === "won")?.add;
  seal(2, lockDoc(2, { ...p1, ...(added ? { [added]: 0.25 } : {}), "D-ZZALPHA": 0.37, "R-ZZBRAVO": 0.27 }, { contest_revisions: contestSnapshot(results.contests) }));
  must(score({ cfg: CFG, dir, now: "2027-01-23T08:00", statePath }), "11 week 2");
  must(processWeek({ cfg: CFG, dir, week: 2, statePath }), "30 --week=2");

  // A trade accepted for lock 3 (one Democrat for another): pending on The Floor.
  const rosters3 = rosterMap(loadSeason(CFG, { dir }).rosters[3]);
  const withD = TEAMS.filter((t) => rosters3[t].some((c) => c.startsWith("D-")));
  const [a, b] = [withD[withD.length - 1], withD[0]];
  const dOf = (team) => rosters3[team].find((c) => c.startsWith("D-"));
  const trade3 = { id: `${a}-1a2b3c4d`, week: 3, from: a, to: b, from_gives: { candidates: [dOf(a)], faab: 2 }, to_gives: { candidates: [dOf(b)], faab: 0 } };
  must(fileMove({ cfg: CFG, dir, kind: "trade", raw: trade3, at: "2027-01-25T10:00", proposedAt: "2027-01-24T18:00" }), "trade 3");

  // A daily snapshot after lock 2 (display marks).
  mkdirSync(join(dir, "snapshots", "daily"), { recursive: true });
  const marks = Object.fromEntries(ALL.map((id) => [id, { party: partyOf(id), label: LABEL[id], mid: Number((DRAFT_PRICE[id] + 0.01).toFixed(3)) }]));
  writeFileSync(join(dir, "snapshots", "daily", "2027-01-25.yml"), yaml.dump({ date: "2027-01-25", display_only: true, marks }));

  // A Floor Report for week 2.
  mkdirSync(join(dir, "briefings"), { recursive: true });
  writeFileSync(join(dir, "briefings", "week-02.md"), "# The Floor Report: Week 2\n\n<!-- w02:m1:_:h2h -->\n\nTeam Alpha paid **$12** for nothing at all.\n");

  return { root, dir, statePath, auction, rosters1, faab1, record1: processed.record, claims1, trade1, trade3, poolSha, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}
