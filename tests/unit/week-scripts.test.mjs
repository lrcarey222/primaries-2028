/* The weekly run end to end, on a temporary league (nothing is written into
   league/ or the fixtures): the auction draft (06), lock 0 seals it, 30
   --week=0 writes the week-1 rosters (leftover draft money as FAAB), 11
   scores week 1, claims and a trade are filed by hand (32), 30 processes lock
   1 (trades, then waivers at each add's minimum bid; sealed), 11 scores week
   2, and the refusals around them (write-once, stale ledger, ledger drift, a
   tampered seal, a hand-edited roster file). Offline; fictional ZZ ids only. */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, mkdirSync, copyFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import yaml from "js-yaml";
import { loadConfigs, paths, writeSealedFile, sha256 } from "../../scripts/lib/io.js";
import { buildWeeks, weekTag } from "../../lib/calendar.js";
import { replayDraft, auctionPool, bidRules, minBid, emptyDraft, renderDraftLog } from "../../lib/auction_draft.js";
import { partyOf, rosterMap, rosterRules } from "../../lib/rosters.js";
import { run as score, parseArgs as scoreArgs } from "../../scripts/11_score_week.mjs";
import { run as processWeek, parseArgs as processArgs } from "../../scripts/30_process_week.mjs";
import { fileMove, parseArgs as fileArgs } from "../../scripts/32_file_move.mjs";
import { draftState } from "../../scripts/06_draft.mjs";
import { draftCheckAtLock0 } from "../../scripts/10_price_lock.mjs";
import { report } from "../../scripts/22_current_week.mjs";
import { planMoves } from "../../scripts/33_pull_moves.mjs";
import { ledgerPath, rostersPath, transactionsPath, loadSeason, scoreLeague, sealedInputIssues, runInputs, claimsDir, tradesDir, vetoesPath } from "../../scripts/lib/league.js";
import { weekAt } from "../../lib/calendar.js";
import { renderStateModule } from "../../scripts/lib/state.js";
import { NA } from "../../lib/na.js";

const CFG = loadConfigs();
const WEEKS = buildWeeks(CFG.league.calendar);
const BID = bidRules(CFG.scoring);
const RULES = rosterRules(CFG.league);
const TEAMS = ["m1", "m2", "m3", "m4", "m5", "m6"]; // teams.min
const NAMES = ["ALPHA", "BRAVO", "CHARLIE", "DELTA", "ECHO", "FOXTROT", "GOLF", "HOTEL", "INDIA", "JULIET", "KILO"];
const ALL = [...NAMES.map((n) => `D-ZZ${n}`), ...NAMES.map((n) => `R-ZZ${n}`)];
// Draft-pool prices: distinct, highest first by the order above (D and R
// interleaved); the last three names of each party are $1 long shots.
const LONG_SHOTS = 3;
const DRAFT_PRICE = Object.fromEntries(ALL.map((id, i) => [id, i % NAMES.length >= NAMES.length - LONG_SHOTS
  ? 0.004
  : Number((0.5 - (i % NAMES.length) * 0.03 - (id.startsWith("R") ? 0.01 : 0)).toFixed(3))]));

let ROOT;
let DIR;
let STATE;
const NOW = "2027-01-16T08:00";

function lockDoc(which, prices, extra = {}) {
  const w = which === "draft" ? { k: null, tag: "draft", lock_date: "2027-01-01", locks_at: "2027-01-02T00:00", claim_deadline: null } : WEEKS.find((x) => x.k === which);
  const candidates = {};
  for (const id of ALL) {
    const p = prices[id] ?? 0.1;
    candidates[id] = { party: partyOf(id), label: id, p, eligible: true, min_bid: minBid(p, BID), reasons: [], flags: [] };
  }
  return {
    meta: {
      k: w.k, tag: w.tag ?? "draft", kind: which === "draft" ? "draft" : "week", lock_date: w.lock_date, locks_at: w.locks_at,
      claim_deadline: w.claim_deadline ?? null,
      parties: { D: { status: "open", settled_at: null, nominee: null }, R: { status: "open", settled_at: null, nominee: null } },
      contest_revisions: [], nominees: [],
      // The draft rules a real lock seals (lib/market.js buildLockRecord meta.recipe).
      recipe: { draft_budget: BID.budget, min_bid_floor: BID.floor, price_precision: BID.precision, roster_max: RULES.max, min_per_party: RULES.min_per_party },
      ...extra,
    },
    candidates,
  };
}
const seal = (which, doc) => {
  const rel = which === "draft" ? "draft" : weekTag(which);
  return writeSealedFile(join(DIR, "prices", `${rel}.yml`), yaml.dump(doc), "2027-01-01T00:00");
};
const ledger = (k) => yaml.load(readFileSync(ledgerPath(k, { dir: DIR }), "utf8"));
const rowsOf = (k) => ledger(k).rows;
const quietRun = (fn) => fn();

before(() => {
  ROOT = mkdtempSync(join(tmpdir(), "sd-week-"));
  DIR = join(ROOT, "league");
  STATE = join(ROOT, "state.js");
  mkdirSync(DIR, { recursive: true });
  writeFileSync(join(DIR, "roster.yml"), yaml.dump({ version: 1, teams: TEAMS.map((id) => ({ id, uid: null, name: `Team ${id}` })) }));
  copyFileSync(paths.league("overrides.yml"), join(DIR, "overrides.yml"));
  writeFileSync(join(DIR, "results.yml"), yaml.dump({ meta: { version: "1.0.0" }, nominees: [], contests: [] }));
});
after(() => rmSync(ROOT, { recursive: true, force: true }));

/* The steps run in order; each test builds on the league the previous ones left. */

test("argument parsing for the weekly scripts", () => {
  assert.deepEqual(scoreArgs(["--week=3", "--dry-run"]), { week: 3, dryRun: true });
  assert.throws(() => scoreArgs(["--week=0"]));
  assert.deepEqual(processArgs(["--week=0"]), { week: 0, dryRun: false });
  assert.throws(() => processArgs([]), /--week=N/);
  assert.throws(() => fileArgs(["--claims=a.yml", "--trade=b.yml"]), /exactly one/);
});

test("22: the phase report says which lock is due", () => {
  const r = report({ league: CFG.league, now: "2027-01-09T06:15", sealed: [] });
  assert.deepEqual([r.phase, r.week, r.due, r.due_tag], ["claiming", 1, 0, "week-00"]);
  assert.equal(report({ league: CFG.league, now: "2027-01-09T06:15", sealed: [0] }).due, null);
  assert.equal(report({ league: CFG.league, now: "2027-01-03T12:00", sealed: [] }).phase, "drafting");
});

/* The auction: each team in turn nominates the priciest candidate of a party it
   lacks (the absent-manager rule) and buys it at its minimum bid, except m1,
   which pays $10 over the minimum for the first lot; once every team holds a
   Democrat and a Republican, everyone passes (each can still afford a $1 long
   shot, so nobody is skipped). */
function runAuction() {
  const pool = auctionPool(lockDoc("draft", DRAFT_PRICE), BID);
  const draft = { ...emptyDraft(), order: TEAMS, held_on: "2027-01-05T20:00", nominations: [] };
  for (;;) {
    const r = replayDraft({ draft, pool, teams: TEAMS, rules: RULES, budget: BID.budget });
    assert.deepEqual(r.errors, []);
    if (!r.next) return { draft, replay: r };
    const { n, nominator, auto } = r.next;
    draft.nominations.push(auto
      ? { n, nominator, candidate: auto.candidate, opening: auto.opening, team: nominator, price: auto.opening + (n === 1 ? 10 : 0), auto: true }
      : { n, nominator, pass: true, auto: true });
  }
}
let AUCTION;

test("06: the auction board from the sealed draft-pool lock; the Chair records nominations and sales", () => {
  seal("draft", lockDoc("draft", DRAFT_PRICE));
  AUCTION = runAuction();
  writeFileSync(join(DIR, "draft.yml"), renderDraftLog(AUCTION.draft));
  const st = draftState({ cfg: CFG, dir: DIR });
  assert.deepEqual(st.errors, []);
  assert.equal(st.board.ended, true);
  assert.equal(st.board.complete, true);
  assert.deepEqual(st.board.order, TEAMS);
  assert.equal(st.board.sales.length, 2 * TEAMS.length, "one of each party per team");
  assert.equal(st.board.available.length, ALL.length - 2 * TEAMS.length, "the unsold are free agents");
  assert.deepEqual(st.board.sales.slice(0, 7).map((x) => x.nominator), ["m1", "m2", "m3", "m4", "m5", "m6", "m6"], "the nomination order snakes");
  assert.deepEqual(st.board.sales[0], { n: 1, nominator: "m1", candidate: "D-ZZALPHA", party: "D", team: "m1", price: 48, min_bid: 38 }, "0.500 x 0.75 x $100 = $37.50: $38");
  assert.equal(st.board.log.length, 2 * TEAMS.length + TEAMS.length, "then one pass each ends it");
  assert.ok(st.board.log.slice(-TEAMS.length).every((e) => e.pass), "six passes in a row, one per team");
  assert.equal(st.board.note, CFG.scoring.draft.note, "the draft-sheet note is on the board");
  assert.deepEqual(st.board.cash, { m1: 26, m2: 36, m3: 36, m4: 36, m5: 37, m6: 36 });
  // An illegal sale in a file is reported, not applied.
  const bad = structuredClone(AUCTION.draft);
  bad.nominations[0].price = 100; // six teams lack a Republican: m1 keeps back the sixth-cheapest one's minimum bid
  const b = draftState({ cfg: CFG, dir: DIR, draft: bad });
  assert.match(b.errors.join("\n"), /nomination 1: m1's maximum bid on D-ZZALPHA is \$74 \(\$100 less \$26 set aside for the parties it still lacks\), below the price \$100/);
  // A register below teams.min cannot hold the draft.
  const small = draftState({ cfg: { ...CFG, league: { ...CFG.league, teams: { ...CFG.league.teams, min: 7 } } }, dir: DIR });
  assert.match(small.errors.join("\n"), /the register has 6 teams; the league takes 7–8/);
});

test("10: lock 0 refuses an unfinished draft and accepts the finished one", () => {
  const path = join(DIR, "draft.yml");
  const text = readFileSync(path, "utf8");
  writeFileSync(path, renderDraftLog({ ...AUCTION.draft, nominations: AUCTION.draft.nominations.slice(0, -1) }));
  try {
    assert.match(draftCheckAtLock0({ cfg: CFG, dir: DIR }).errors.join("\n"), /the draft has not ended: m6 is due to nominate/);
  } finally {
    writeFileSync(path, text);
  }
  const ok = draftCheckAtLock0({ cfg: CFG, dir: DIR });
  assert.deepEqual(ok.errors, []);
  assert.equal(ok.sha, sha256(text));
});

test("30 --week=0 refuses before lock 0 is sealed, then writes the week-1 rosters from the draft, LEFTOVER DRAFT MONEY AS FAAB", () => {
  const early = processWeek({ cfg: CFG, dir: DIR, week: 0 });
  assert.equal(early.ok, false);
  assert.match(early.errors.join("\n"), /lock 0 .* is not sealed yet/);
  const draftText = readFileSync(join(DIR, "draft.yml"), "utf8");
  seal(0, lockDoc(0, {}, { draft_sha256: sha256(draftText) }));
  const r = processWeek({ cfg: CFG, dir: DIR, week: 0 });
  assert.deepEqual(r.errors, []);
  const doc = yaml.load(readFileSync(rostersPath(1, { dir: DIR }), "utf8"));
  assert.equal(doc.week, 1);
  assert.deepEqual(Object.fromEntries(doc.teams.map((t) => [t.team, t.faab])), AUCTION.replay.cash, "no separate FAAB grant");
  assert.ok(doc.teams.every((t) => t.candidates.map((c) => c.party).sort().join(",") === "D,R"), "each team one Democrat and one Republican");
  assert.ok(doc.teams.every((t) => t.candidates.every((c) => c.via === "draft" && c.since_week === 1)));
  assert.ok(doc.teams.every((t) => t.candidates.every((c) => !("slot" in c))), "no slots");
});

test("A CONFIG EDIT AFTER THE POOL LOCK DOES NOT MOVE THE DRAFT: it is replayed under the sealed budget and roster rules, and the drift is named", () => {
  const B = CFG.scoring.draft.budget;
  const edited = {
    ...CFG,
    scoring: { ...CFG.scoring, draft: { ...CFG.scoring.draft, budget: B - 10 } },
    league: { ...CFG.league, roster: { ...CFG.league.roster, max: 1 } },
  };
  const st = draftState({ cfg: edited, dir: DIR });
  assert.deepEqual(st.board.cash, AUCTION.replay.cash, "every team's cash (its week-1 FAAB) is the sealed budget's");
  assert.equal(st.board.complete, true, "the two-candidate rosters are legal under the sealed roster.max");
  const drift = st.errors.join("\n");
  assert.ok(drift.includes(`config/scoring.yml draft.budget is $${B - 10} but the draft-pool lock (league/prices/draft.yml) sealed $${B}; the draft is replayed with the sealed value`), drift);
  assert.ok(drift.includes(`config/league.yml roster.max is 1 but the draft-pool lock (league/prices/draft.yml) sealed ${CFG.league.roster.max}`), drift);
  assert.match(draftCheckAtLock0({ cfg: edited, dir: DIR }).errors.join("\n"), /draft\.budget is .* sealed/, "lock 0 and the validator name the drift too");
  const week1 = loadSeason(edited, { dir: DIR }).rosters[1];
  assert.deepEqual(Object.fromEntries(week1.teams.map((t) => [t.team, t.faab])), AUCTION.replay.cash, "the derived rosters keep the sealed FAAB");
});

test("11 before lock 1: no week scored, a pre-season state with the rosters", async () => {
  const r = score({ cfg: CFG, dir: DIR, now: "2027-01-10T10:00", statePath: STATE });
  assert.deepEqual(r.errors, []);
  assert.equal(r.files.length, 0);
  assert.equal(r.state.week, 1);
  assert.equal(r.state.phase, "claiming");
  assert.equal(r.state.teams.find((t) => t.id === "m1").roster.length, 2);
});

test("11 scores week 1 from lock 0 to lock 1: moves, H2H, standings; a re-run changes nothing", async () => {
  const m1 = rosterMap(loadSeason(CFG, { dir: DIR }).rosters[1]).m1;
  seal(1, lockDoc(1, { [m1[0]]: 0.134 }));
  const r = score({ cfg: CFG, dir: DIR, now: NOW, statePath: STATE });
  assert.deepEqual(r.errors, []);
  assert.equal(r.week, 1);
  const rows = rowsOf(1);
  assert.equal(rows.find((x) => x.id === `w01:m1:${m1[0]}:move`).value, 340, "0.100 -> 0.134: 340 whole points");
  assert.equal(rows.filter((x) => x.kind === "move").length, 2 * TEAMS.length);
  assert.equal(rows.filter((x) => x.kind === "h2h").length, TEAMS.length);
  const l1 = ledger(1);
  assert.equal(l1.meta.week, 1);
  assert.match(l1.meta.price_lock_sha256, /^[0-9a-f]{64}$/);
  assert.equal(l1.standings[0].id, "m1");
  assert.equal(l1.awards[0].award, "high_score");
  assert.deepEqual(l1.standings_order[0], "m1");
  const again = score({ cfg: CFG, dir: DIR, now: NOW, statePath: STATE });
  assert.ok(again.files.every((f) => !f.changed), "a re-run with the same inputs changes nothing");
  const mod = await import(`file:///${STATE.replaceAll("\\", "/")}?t=${Date.now()}`);
  assert.equal(mod.STATE.week, 2);
  assert.equal(mod.STATE.teams.find((t) => t.id === "m1").totals.moves, 340);
});

test("32 files claims and an accepted trade by hand, with the windows and the register checked", () => {
  const loaded = loadSeason(CFG, { dir: DIR });
  const r1 = rosterMap(loaded.rosters[1]);
  const fa = ALL.filter((c) => !Object.values(r1).flat().includes(c));
  const [faD, faD2] = fa.filter((c) => c.startsWith("D-"));
  const faR = fa.find((c) => c.startsWith("R-"));
  const dropOf = (team) => r1[team].find((c) => c.startsWith("D-"));
  const claims = (team, list) => ({ week: 1, team, claims: list.map(([add, drop, bid], i) => ({ add, drop, bid, priority: i + 1 })) });
  const at = "2027-01-12T10:00";
  const lists = {
    m3: [[faD, dropOf("m3"), 12]],
    m4: [[faD, dropOf("m4"), 12]],
    m1: [[faD, dropOf("m1"), 11]],
    m5: [[faD2, null, 7]],   // below faD2's $8 minimum at lock 1 (0.75 x 0.100 x $100 = $7.50): fails
    m6: [[faR, null, 10]],   // room on the roster: no drop needed
  };
  for (const [team, list] of Object.entries(lists)) {
    const p = fileMove({ cfg: CFG, dir: DIR, kind: "claims", raw: claims(team, list), at });
    assert.deepEqual(p.errors, [], team);
    assert.equal(p.action, "write");
  }
  assert.equal(fileMove({ cfg: CFG, dir: DIR, kind: "claims", raw: claims("m3", lists.m3), at }).action, "keep", "idempotent");
  const zero = fileMove({ cfg: CFG, dir: DIR, kind: "claims", raw: claims("m2", [[faD, null, 0]]), at, write: false });
  assert.match(zero.errors.join("\n"), /bid 0 is below the lowest minimum bid, 1/);
  const swaps = fileMove({ cfg: CFG, dir: DIR, kind: "claims", raw: { ...claims("m2", []), swaps: [{ a: faD, b: faR }] }, at, write: false });
  assert.match(swaps.errors.join("\n"), /unknown key "swaps"/, "there are no slot swaps");
  const late = fileMove({ cfg: CFG, dir: DIR, kind: "claims", raw: claims("m2", [[faD, null, 10]]), at: "2027-01-15T21:01" });
  assert.equal(late.ok, false);
  assert.match(late.errors.join("\n"), /outside lock 1's window/);
  const stranger = fileMove({ cfg: CFG, dir: DIR, kind: "claims", raw: { week: 1, team: "m9", claims: [{ add: faD, drop: null, bid: 10, priority: 1 }] }, at });
  assert.match(stranger.errors.join("\n"), /m9 is not in the team register/);
  // A trade: m1's Republican for m2's Republican, plus $5 from m2.
  const rOf = (team) => r1[team].find((c) => c.startsWith("R-"));
  const terms = { id: "m1-0a0b0c0d", week: 1, from: "m1", to: "m2", from_gives: { candidates: [rOf("m1")], faab: 0 }, to_gives: { candidates: [rOf("m2")], faab: 5 } };
  const uneven = fileMove({ cfg: CFG, dir: DIR, kind: "trade", raw: { ...terms, id: "m1-0a0b0c0e", to_gives: { candidates: [rOf("m2"), dropOf("m2")], faab: 0 } }, at: "2027-01-13T10:00", write: false });
  assert.deepEqual(uneven.errors, [], "uneven counts are filed; the roster rules are judged at the lock");
  const t = fileMove({ cfg: CFG, dir: DIR, kind: "trade", raw: terms, at: "2027-01-13T10:00", proposedAt: "2027-01-12T09:00" });
  assert.deepEqual(t.errors, []);
  assert.equal(t.action, "write");
  const changed = fileMove({ cfg: CFG, dir: DIR, kind: "trade", raw: { ...terms, to_gives: { ...terms.to_gives, faab: 6 } }, at: "2027-01-13T11:00" });
  assert.match(changed.errors.join("\n"), /already on file with different terms: an accepted trade is binding/);
});

test("30 processes lock 1: trades first, then waivers in FAAB order (tied bids: the lower seat in the nomination order wins at lock 1), each at least the add's minimum bid; sealed", () => {
  const before = loadSeason(CFG, { dir: DIR }).rosters[1];
  const r = processWeek({ cfg: CFG, dir: DIR, week: 1 });
  assert.deepEqual(r.errors, []);
  const rec = r.record;
  assert.deepEqual(rec.trades.map((t) => [t.id, t.status]), [["m1-0a0b0c0d", "done"]]);
  assert.deepEqual(rec.waivers.map((w) => [w.team, w.bid, w.min_bid, w.status, w.reason]), [
    ["m4", 12, 8, "won", null], ["m3", 12, 8, "failed", "taken"], ["m1", 11, 8, "failed", "taken"],
    ["m6", 10, 8, "won", null], ["m5", 7, 8, "failed", "below_minimum"],
  ], "m4 sits lower in the nomination order than m3, so it wins the tie; m5's bid is below the $8 minimum (75% of 0.100 x $100, rounded up)");
  assert.deepEqual(rec.meta.standings, TEAMS, "the nomination order, sealed into the record");
  assert.equal("swaps" in rec, false);
  assert.match(rec.meta.inputs_sha256, /^[0-9a-f]{64}$/);
  assert.deepEqual(rec.faab_after, { m1: 31, m2: 31, m3: 36, m4: 24, m5: 37, m6: 26 }, "$5 moved in the trade; m4 and m6 paid their bids");
  assert.ok(existsSync(transactionsPath(1, { dir: DIR }).replace(/\.yml$/, ".sha256")), "sealed with a sidecar");
  const next = yaml.load(readFileSync(rostersPath(2, { dir: DIR }), "utf8"));
  assert.equal(next.week, 2);
  const m4 = next.teams.find((t) => t.team === "m4").candidates;
  assert.equal(m4.find((c) => c.via === "waiver").since_week, 2);
  assert.equal(next.teams.find((t) => t.team === "m1").candidates.filter((c) => c.via === "trade").length, 1);
  assert.equal(next.teams.find((t) => t.team === "m6").candidates.length, 3, "a claim with no drop grows the roster");
  assert.notDeepEqual(rosterMap(before).m1, rosterMap(next).m1);
  const again = processWeek({ cfg: CFG, dir: DIR, week: 1 });
  assert.match(again.errors.join("\n"), /already sealed: a sealed run is never re-run/);
});

test("11 scores week 2: the traded and claimed candidates score for their new teams from the lock-1 price", () => {
  const rec = yaml.load(readFileSync(transactionsPath(1, { dir: DIR }), "utf8"));
  const added = rec.waivers.find((w) => w.status === "won").add;
  const traded = rec.trades[0].terms.from_gives.candidates[0];
  seal(2, lockDoc(2, { [added]: 0.15, [traded]: 0.08 }));
  const r = score({ cfg: CFG, dir: DIR, now: "2027-01-23T08:00", statePath: STATE });
  assert.deepEqual(r.errors, []);
  const rows = rowsOf(2);
  assert.equal(rows.find((x) => x.id === `w02:m4:${added}:move`).value, 500, "0.10 at lock 1 -> 0.15 at lock 2, for the claiming team");
  assert.equal(rows.find((x) => x.id === `w02:m2:${traded}:move`).value, -200, "the traded candidate scores for its new team");
  assert.equal(rows.find((x) => x.id === `w02:m1:${traded}:move`), undefined);
  assert.equal(rowsOf(1).find((x) => x.id === `w01:m1:${traded}:move`).value, 0, "week 1 stays with the old team");
  assert.equal(r.state.teams.find((t) => t.id === "m4").faab, 24);
});

test("30 refuses a lock whose price record is not sealed, and a run whose previous week's ledger is stale", () => {
  const ahead = processWeek({ cfg: CFG, dir: DIR, week: 3 });
  assert.equal(ahead.ok, false);
  assert.match(ahead.errors.join("\n"), /lock 3's price record .* is not sealed yet/);
  const path = ledgerPath(1, { dir: DIR });
  const text = readFileSync(path, "utf8");
  writeFileSync(path, `${text}# stale\n`);
  const stale = processWeek({ cfg: CFG, dir: DIR, week: 2 });
  assert.equal(stale.ok, false);
  assert.match(stale.errors.join("\n"), /league\/ledger\/week-01\.yml is stale: run scripts\/11_score_week\.mjs first/);
  assert.equal(existsSync(transactionsPath(2, { dir: DIR })), false, "nothing sealed");
  writeFileSync(path, text);
});

test("LEDGER DRIFT: a published row changed by anything but a ruling stops the run", () => {
  const path = ledgerPath(1, { dir: DIR });
  const text = readFileSync(path, "utf8");
  const doc = yaml.load(text);
  const row = doc.rows.find((x) => x.kind === "move" && x.value !== 0);
  row.value = 99;
  writeFileSync(path, yaml.dump(doc));
  const r = score({ cfg: CFG, dir: DIR, now: "2027-01-23T08:00", statePath: STATE, write: false });
  assert.equal(r.ok, false);
  assert.match(r.errors.join("\n"), new RegExp(`ledger drift: league/ledger/week-01\\.yml: row ${row.id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} was 99`));
  writeFileSync(path, text);
});

test("a tampered sealed record, or a hand-edited roster file, is an error", () => {
  const lockPath = join(DIR, "prices", "week-02.yml");
  const text = readFileSync(lockPath, "utf8");
  writeFileSync(lockPath, text.replace("p: 0.15", "p: 0.16"));
  const t = score({ cfg: CFG, dir: DIR, now: "2027-01-23T08:00", statePath: STATE, write: false });
  assert.match(t.errors.join("\n"), /week-02\.yml: modified/);
  writeFileSync(lockPath, text);
  const rp = rostersPath(2, { dir: DIR });
  const rtext = readFileSync(rp, "utf8");
  assert.match(rtext, /faab: 24\n/);
  writeFileSync(rp, rtext.replace(/faab: 24\n/, "faab: 99\n"));
  const e = score({ cfg: CFG, dir: DIR, now: "2027-01-23T08:00", statePath: STATE, write: false });
  assert.match(e.errors.join("\n"), /league\/rosters\/week-02\.yml: m4 FAAB is \$99, derived \$24/);
  writeFileSync(rp, rtext);
  assert.equal(score({ cfg: CFG, dir: DIR, now: "2027-01-23T08:00", statePath: STATE, write: false }).ok, true);
});

test("SEALED INPUTS: a claim file edited after its sealed run is an error; 32 and 33 file nothing more for a sealed lock", () => {
  const ctx = () => scoreLeague({ cfg: CFG, dir: DIR, through: null });
  assert.deepEqual(sealedInputIssues({ cfg: CFG, ctx: ctx() }), [], "lock 1's inputs match its record");
  const path = join(claimsDir(1, { dir: DIR }), "m1.yml");
  const text = readFileSync(path, "utf8");
  assert.match(text, /bid: 11/);
  writeFileSync(path, text.replace("bid: 11", "bid: 12"));
  assert.match(sealedInputIssues({ cfg: CFG, ctx: ctx() }).join("\n"), /league\/claims\/week-01, league\/trades\/week-01 or league\/vetoes\.yml \(lock 1\) changed after the sealed run/);
  const blocked = processWeek({ cfg: CFG, dir: DIR, week: 2, write: false });
  assert.match(blocked.errors.join("\n"), /changed after the sealed run/, "30 refuses to run on top of a changed history");
  writeFileSync(path, text);
  assert.deepEqual(sealedInputIssues({ cfg: CFG, ctx: ctx() }), []);
  // 32: nothing more is filed for lock 1 once its run is sealed (even inside its window).
  const r1 = rosterMap(loadSeason(CFG, { dir: DIR }).rosters[1]);
  const late = fileMove({ cfg: CFG, dir: DIR, kind: "claims", raw: { week: 1, team: "m2", claims: [{ add: "D-ZZKILO", drop: r1.m2.find((c) => c.startsWith("D-")), bid: 10, priority: 1 }] }, at: "2027-01-12T10:00" });
  assert.equal(late.ok, false);
  assert.match(late.errors.join("\n"), /lock 1's run is already sealed/);
  assert.equal(existsSync(join(claimsDir(1, { dir: DIR }), "m2.yml")), false);
  // 33: a re-dispatch for a sealed lock is a no-op, not a failure.
  const pulled = planMoves({ cfg: CFG, dir: DIR, k: 1, moves: { waivers: { x: { team: "m2", claims: "x", at: 0 } }, offers: {}, accepted: {} }, register: yaml.load(readFileSync(join(DIR, "roster.yml"), "utf8")) });
  assert.deepEqual([pulled.plans, pulled.setAside], [[], []]);
  assert.match(pulled.log.join("\n"), /lock 1's run is already sealed: nothing to pull/);
});

test("CHAIR VETOES BY HAND: a veto of a trade the chair_team is in is refused; with no chair_team it warns", () => {
  const r2 = rosterMap(loadSeason(CFG, { dir: DIR }).rosters[2]);
  const d = (team) => r2[team].find((c) => c.startsWith("D-"));
  const terms = { id: "m1-0e0e0e0e", week: 2, from: "m1", to: "m3", from_gives: { candidates: [d("m1")], faab: 0 }, to_gives: { candidates: [d("m3")], faab: 0 } };
  const filed = fileMove({ cfg: CFG, dir: DIR, kind: "trade", raw: terms, at: "2027-01-19T10:00" });
  assert.deepEqual(filed.errors, []);
  const vpath = vetoesPath({ dir: DIR });
  writeFileSync(vpath, yaml.dump({ version: 1, vetoes: [{ trade: terms.id, week: 2, reason: "collusion", recorded_by: "the-chair", recorded_at: "2027-01-21T09:00" }] }));
  try {
    const ctx = scoreLeague({ cfg: CFG, dir: DIR, through: null });
    const lock = weekAt(ctx.weeks, 2);
    const chairIn = runInputs({ cfg: { ...CFG, firebase: { ...CFG.firebase, chair_team: "m1" } }, ctx, k: 2, lock });
    assert.match(chairIn.errors.join("\n"), /league\/vetoes\.yml: .*the Chair's own team \(m1\) is in this trade/);
    const chairOut = runInputs({ cfg: { ...CFG, firebase: { ...CFG.firebase, chair_team: "m4" } }, ctx, k: 2, lock });
    assert.deepEqual(chairOut.errors, [], "the Chair (m4) may veto a trade between two other teams");
    assert.deepEqual(chairOut.vetoes.map((v) => v.trade), [terms.id]);
    const typo = runInputs({ cfg: { ...CFG, firebase: { ...CFG.firebase, chair_team: "m9" } }, ctx, k: 2, lock });
    assert.match(typo.errors.join("\n"), /chair_team m9 is not a team in league\/roster\.yml/);
    const unset = runInputs({ cfg: { ...CFG, firebase: { ...CFG.firebase, chair_team: null } }, ctx, k: 2, lock });
    assert.match(unset.warnings.join("\n"), /chair_team is not set/);
    // 30 reads the same key.
    const run30 = processWeek({ cfg: { ...CFG, firebase: { ...CFG.firebase, chair_team: "m3" } }, dir: DIR, week: 2, write: false });
    assert.match(run30.errors.join("\n"), /the Chair's own team \(m3\) is in this trade/);
  } finally {
    unlinkSync(vpath);
    unlinkSync(join(tradesDir(2, { dir: DIR }), `${terms.id}.yml`));
  }
});

test("COUNT CAPS AT THE RUN: a hand-committed file over max_claims or max_per_side stops 30", () => {
  const W = CFG.scoring.waivers;
  const T = CFG.scoring.trades;
  const r2 = rosterMap(loadSeason(CFG, { dir: DIR }).rosters[2]);
  const filed = fileMove({ cfg: CFG, dir: DIR, kind: "claims", raw: { week: 2, team: "m3", claims: [{ add: "D-ZZKILO", drop: r2.m3.find((c) => c.startsWith("D-")), bid: 10, priority: 1 }] }, at: "2027-01-19T10:00" });
  assert.deepEqual(filed.errors, []);
  const path = join(claimsDir(2, { dir: DIR }), "m3.yml");
  const text = readFileSync(path, "utf8");
  const ctx = () => scoreLeague({ cfg: CFG, dir: DIR, through: null });
  const inputs = () => { const c = ctx(); return runInputs({ cfg: CFG, ctx: c, k: 2, lock: weekAt(c.weeks, 2) }); };
  try {
    assert.deepEqual(inputs().errors, [], "the filed list is within the caps");
    // max_claims + 1 claims, committed straight into league/ (not through 32/33).
    const doc = yaml.load(text);
    writeFileSync(path, yaml.dump({ ...doc, claims: Array.from({ length: W.max_claims + 1 }, (_, i) => ({ add: "D-ZZKILO", drop: r2.m3[0], bid: 10, priority: i + 1 })) }));
    const over = inputs();
    assert.match(over.errors.join("\n"), new RegExp(`league/claims/week-02/m3\\.yml: ${W.max_claims + 1} claims; at most ${W.max_claims} per week`));
    assert.equal(over.claims.length, 0, "the over-cap list is not run");
    const run30 = processWeek({ cfg: CFG, dir: DIR, week: 2, write: false });
    assert.equal(run30.ok, false, "30 refuses to run");
    assert.match(run30.errors.join("\n"), /claims; at most/);
    writeFileSync(path, text);
    assert.deepEqual(inputs().errors, []);
    // An accepted trade with max_per_side + 1 candidates a side.
    const extra = (p, n) => Array.from({ length: n }, (_, i) => `${p}-ZZX${String.fromCharCode(65 + i)}`); // fictional
    const big = { id: "m1-0f0f0f0f", week: 2, from: "m1", to: "m2",
      from_gives: { candidates: extra("D", T.max_per_side + 1), faab: 0 }, to_gives: { candidates: extra("R", T.max_per_side + 1), faab: 0 } };
    const tpath = join(tradesDir(2, { dir: DIR }), `${big.id}.yml`);
    mkdirSync(tradesDir(2, { dir: DIR }), { recursive: true });
    writeFileSync(tpath, yaml.dump({ ...big, proposed_at: "2027-01-19T09:00", accepted_at: "2027-01-19T10:00", server_at: null, source: "chair" }));
    try {
      assert.match(inputs().errors.join("\n"), new RegExp(`from_gives lists ${T.max_per_side + 1} candidates; at most ${T.max_per_side} per side`));
    } finally { unlinkSync(tpath); }
  } finally {
    unlinkSync(path);
  }
  assert.deepEqual(inputs().errors, []);
});

test("33 plans filings from Firebase records: register-bound uids only, accepted terms must equal the offer", () => {
  writeFileSync(join(DIR, "roster.yml"), yaml.dump({ version: 1, teams: TEAMS.map((id) => ({ id, uid: `zzUid${id}`, name: `Team ${id}` })) }));
  const register = yaml.load(readFileSync(join(DIR, "roster.yml"), "utf8"));
  const k = 2;
  const ms = Date.parse("2027-01-20T15:00:00Z"); // 10:00 ET
  const rosters = rosterMap(loadSeason(CFG, { dir: DIR }).rosters[2]);
  const d = rosters.m2.find((c) => c.startsWith("D-"));
  const claimText = `week: 2\nteam: m2\nclaims:\n  - {add: D-ZZKILO, drop: ${d}, bid: 1, priority: 1}`;
  const terms = `id: m3-00000001\nweek: 2\nfrom: m3\nto: m1\nfrom_gives: {candidates: [${rosters.m3[0]}], faab: 0}\nto_gives: {candidates: [${rosters.m1.find((c) => partyOf(c) === partyOf(rosters.m3[0]))}], faab: 0}`;
  const moves = {
    waivers: { zzUidm2: { team: "m2", claims: claimText, at: ms }, zzUidstranger: { team: "m3", claims: claimText.replace("m2", "m3"), at: ms } },
    offers: { m1: { "m3-00000001": { from: "m3", to: "m1", terms, by: "zzUidm3", at: ms - 1000 }, "m3-00000002": { from: "m3", to: "m1", terms: "x", at: ms, withdrawn_at: ms + 1 } } },
    accepted: { "m3-00000001": { to: "m1", terms, by: "zzUidm1", at: ms + 1000 } },
  };
  const plan = planMoves({ cfg: CFG, dir: DIR, k, moves, register });
  assert.match(plan.setAside.join("\n"), /waivers\/zzUidstranger: this sign-in is not bound to m3/);
  assert.deepEqual(plan.plans.map((p) => [p.ok, p.action, p.file?.source]), [[true, "write", "firebase"], [true, "write", "firebase"]]);
  assert.equal(plan.plans[0].file.server_at, ms);
  assert.equal(plan.plans[0].file.submitted_at, "2027-01-20T10:00", "server time, in league time");
  assert.match(plan.log.join("\n"), /offer m3-00000002 \(m3 to m1\) was withdrawn/);
  const tampered = planMoves({ cfg: CFG, dir: DIR, k, moves: { ...moves, accepted: { "m3-00000001": { to: "m1", terms: `${terms} `, by: "zzUidm1", at: ms } } }, register });
  assert.match(tampered.setAside.join("\n"), /accepted terms differ from the offer/);
});

test("THE SEASON'S END: at and after the final lock (every party settled) 30 processes no trades or waivers", () => {
  const p2 = processWeek({ cfg: CFG, dir: DIR, week: 2 });
  assert.deepEqual(p2.errors, []);
  const settled = (nominee) => ({ status: "settled", settled_at: 3, nominee });
  const prices = Object.fromEntries(ALL.map((id) => [id, id === "D-ZZALPHA" || id === "R-ZZALPHA" ? 1 : 0]));
  seal(3, lockDoc(3, prices, { parties: { D: settled("D-ZZALPHA"), R: settled("R-ZZALPHA") } }));
  for (const k of [3, 4]) {
    const r = processWeek({ cfg: CFG, dir: DIR, week: k, write: false });
    if (k === 4) { assert.equal(r.ok, false, "lock 4 is not sealed"); continue; }
    assert.deepEqual(r.errors, []);
    assert.equal(r.record, null);
    assert.deepEqual(r.files, []);
    assert.match(r.warnings.join("\n"), /the season ended at lock 3 \(every party has settled\): no trades or waivers are processed at lock 3/);
  }
});

test("the state module encodes NA and says it is generated", () => {
  const text = renderStateModule({ week: 1, teams: [{ id: "m1", totals: { total: NA } }] });
  assert.match(text, /^\/\* GENERATED FILE/);
  assert.match(text, /"__na": true/);
  assert.match(text, /scripts\/11_score_week\.mjs/);
});
