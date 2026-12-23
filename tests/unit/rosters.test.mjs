/* lib/rosters.js (composition, the supply check, roster documents and their
   replay), with lib/draft.js (the seeded generator) underneath.
   docs/design.md sections 4, 6 and 14. Fictional ZZ ids. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { seedFrom, makeRng, seededShuffle } from "../../lib/draft.js";
import {
  TEAM_ID, CANDIDATE_ID, ROSTER_PROBLEMS, partyOf, rosterRules, partyCounts, rosterProblem, rosterLegal,
  supplyCheck, supplyCapacity, rostersDocument, rosterMap, faabMap, ownerMap,
  checkRosterInvariants, applyTransactions, draftRosters, replayRosters, checkRosterFile,
} from "../../lib/rosters.js";
import { loadConfigs } from "../../scripts/lib/io.js";

const cfg = loadConfigs();
const RULES = { max: 8, min_per_party: 1, parties: ["D", "R"] };

/* ============================================================ seeded order */

test("the seeded shuffle is reproducible, depends on the seed, and loses nobody", () => {
  const ids = ["m1", "m2", "m3", "m4", "m5", "m6", "m7", "m8"];
  assert.deepEqual(seededShuffle(ids, seedFrom("alpha")), seededShuffle(ids, seedFrom("alpha")));
  assert.notDeepEqual(seededShuffle(ids, seedFrom("alpha")), seededShuffle(ids, seedFrom("bravo")));
  assert.deepEqual([...seededShuffle(ids, seedFrom("alpha"))].sort(), [...ids].sort());
});

test("the rng produces values in [0,1) and does not immediately repeat", () => {
  const rng = makeRng(seedFrom("x"));
  const vals = Array.from({ length: 50 }, () => rng());
  for (const v of vals) assert.ok(v >= 0 && v < 1);
  assert.ok(new Set(vals).size > 40);
});

/* ============================================================ ids and rules */

test("ids: team ids start with a letter; a candidate's party is its id prefix", () => {
  assert.ok(TEAM_ID.test("m4"));
  assert.ok(!TEAM_ID.test("4m"));
  assert.ok(CANDIDATE_ID.test("D-ZZALPHA"));
  assert.ok(!CANDIDATE_ID.test("d-zzalpha"));
  assert.equal(partyOf("R-ZZBRAVO-JR"), "R");
  assert.throws(() => partyOf("ZZALPHA"), /not a candidate id/);
});

test("the configured rules are the Chair's 2026-12-07 decision: up to 8, no slots, at least one of each party", () => {
  assert.deepEqual(rosterRules(cfg.league), RULES);
  assert.deepEqual(Object.keys(cfg.league.roster).sort(), ["max", "min_per_party"]);
});

/* ============================================================ composition */

const D = (n) => Array.from({ length: n }, (_, i) => `D-ZZD${String.fromCharCode(65 + i)}`);
const R = (n) => Array.from({ length: n }, (_, i) => `R-ZZR${String.fromCharCode(65 + i)}`);

test("COMPOSITION — up to roster.max, at least roster.min_per_party of each party, no candidate twice", () => {
  assert.deepEqual(ROSTER_PROBLEMS, ["duplicate", "roster_full", "party_minimum"]);
  assert.equal(rosterProblem([...D(1), ...R(1)], RULES), null, "one of each is the smallest legal roster");
  assert.equal(rosterProblem([...D(7), ...R(1)], RULES), null, "seven and one: any mix, no slots");
  assert.equal(rosterProblem([...D(1), ...R(7)], RULES), null);
  assert.deepEqual(rosterProblem([...D(4), ...R(5)], RULES), { reason: "roster_full", party: null }, "nine is one too many");
  assert.deepEqual(rosterProblem(D(3), RULES), { reason: "party_minimum", party: "R" }, "no Republican");
  assert.deepEqual(rosterProblem(R(3), RULES), { reason: "party_minimum", party: "D" }, "no Democrat");
  assert.deepEqual(rosterProblem([], RULES), { reason: "party_minimum", party: "D" });
  assert.deepEqual(rosterProblem([...D(1), ...D(1), ...R(1)], RULES), { reason: "duplicate", party: null });
  assert.deepEqual(rosterLegal([...D(2), ...R(1)], RULES), { ok: true, reason: null, party: null });
  assert.deepEqual(rosterLegal(D(2), RULES), { ok: false, reason: "party_minimum", party: "R" });
  assert.deepEqual(rosterLegal([{ candidate: "D-ZZA" }, { candidate: "R-ZZA" }], RULES).ok, true, "entries are accepted too");
  assert.deepEqual(partyCounts([...D(3), ...R(2)], RULES.parties), { D: 3, R: 2 });
  assert.deepEqual(partyCounts([], RULES.parties), { D: 0, R: 0 }, "every configured party present");
});

/* ============================================================ supply */

const ids = (party, n, tag = "") => Array.from({ length: n }, (_, i) => `${party}-ZZ${tag}${String.fromCharCode(65 + (i % 26))}${String.fromCharCode(65 + Math.floor(i / 26))}`);

test("SUPPLY — teams x roster.max in all (a WARNING: rosters need not be full) and teams x min_per_party of each party (an ERROR)", () => {
  const M = 8;
  // A field like the study's: 41 D and 38 R markets, 79 in all >= 8 x 8.
  const field = [...ids("D", 41), ...ids("R", 38)];
  let r = supplyCheck({ teams: M, rules: RULES, pool: field });
  assert.equal(r.ok, true);
  assert.equal(r.full_rosters, true);
  assert.deepEqual(r.required, { total: M * RULES.max, per_party: { D: M, R: M } });
  assert.deepEqual(r.eligible, { total: 79, by_party: { D: 41, R: 38 } });
  assert.deepEqual(r.headroom, { total: 79 - 64, per_party: { D: 41 - 8, R: 38 - 8 } });
  assert.deepEqual([r.errors, r.warnings], [[], []]);
  assert.equal(r.max_teams, 38, "the scarcer party caps how many teams can each hold one");

  // Too few in all to fill every roster: a warning, the pool still supports the league.
  r = supplyCheck({ teams: M, rules: RULES, pool: [...ids("D", 30), ...ids("R", 30)] });
  assert.equal(r.ok, true);
  assert.equal(r.full_rosters, false);
  assert.deepEqual(r.errors, []);
  assert.match(r.warnings[0], /60 eligible candidates; 8 full rosters of 8 would need 64/);

  // Fewer Republicans than teams: some team could never hold one: an error.
  r = supplyCheck({ teams: M, rules: RULES, pool: [...ids("D", 60), ...ids("R", 7)] });
  assert.equal(r.ok, false);
  assert.match(r.errors[0], /party R has 7 eligible candidates; 8 teams x 1 each need 8/);
  assert.equal(r.max_teams, 7);
  assert.equal(supplyCheck({ teams: 7, rules: RULES, pool: [...ids("D", 60), ...ids("R", 7)] }).ok, true, "exactly one each is enough");
});

test("SUPPLY — ineligible entries never count; bare ids count; supplyCapacity is the per-party cap", () => {
  const pool = [...ids("D", 6).map((id) => ({ id, eligible: true })), ...ids("R", 6).map((id, i) => ({ id, eligible: i < 2 }))];
  const r = supplyCheck({ teams: 3, rules: RULES, pool });
  assert.deepEqual(r.eligible.by_party, { D: 6, R: 2 });
  assert.equal(r.ok, false);
  assert.equal(supplyCapacity({ rules: RULES, pool }), 2);
  assert.equal(supplyCheck({ teams: 2, rules: RULES, pool: [...ids("D", 2), ...ids("R", 2)] }).ok, true, "bare ids clear the per-party check");
});

/* ============================================================ documents and replay */

const TEAMS = ["m1", "m2", "m3", "m4"];
// The auction draft's applied sales (lib/auction_draft.js replayDraft) and each team's unspent dollars.
const SALES = [
  ["m1", "D-ZZA", 40], ["m2", "R-ZZA", 35], ["m3", "D-ZZB", 22], ["m4", "R-ZZB", 18],
  ["m1", "R-ZZC", 5], ["m2", "D-ZZC", 4], ["m3", "R-ZZD", 3], ["m4", "D-ZZD", 2],
  ["m1", "D-ZZE", 1], ["m2", "R-ZZE", 1], ["m3", "D-ZZF", 1],
].map(([team, candidate, price], i) => ({ n: i + 1, team, candidate, price }));
const CASH = { m1: 54, m2: 60, m3: 74, m4: 80 };
const DRAFT = { sales: SALES, cash: CASH };

test("THE WEEK-1 ROSTERS come from the auction: each team's purchases in sale order, and its UNSPENT DRAFT MONEY IS ITS FAAB", () => {
  const doc = draftRosters({ teams: TEAMS, sales: SALES, cash: CASH });
  assert.equal(doc.week, 1);
  assert.deepEqual(doc.teams.map((t) => t.team), TEAMS);
  const m1 = doc.teams[0];
  assert.equal(m1.faab, 100 - 40 - 5 - 1, "carry-over: $100 less the $46 spent");
  assert.deepEqual(m1.candidates.map((c) => c.candidate), ["D-ZZA", "R-ZZC", "D-ZZE"]);
  assert.ok(m1.candidates.every((c) => c.since_week === 1 && c.via === "draft"));
  assert.deepEqual(m1.candidates[0], { candidate: "D-ZZA", party: "D", since_week: 1, via: "draft" });
  assert.equal(doc.teams[3].candidates.length, 2, "rosters need not be the same size");
  assert.deepEqual(checkRosterInvariants(doc, { rules: RULES, teams: TEAMS }), []);
  assert.deepEqual(rosterMap(doc).m2, ["R-ZZA", "D-ZZC", "R-ZZE"]);
  assert.deepEqual(faabMap(doc), CASH);
});

test("EXCLUSIVE OWNERSHIP — a candidate on two rosters is an error everywhere it can appear", () => {
  const doc = draftRosters({ teams: TEAMS, sales: SALES, cash: CASH });
  doc.teams[1].candidates[1].candidate = "D-ZZA"; // m2 now also holds m1's D-ZZA
  assert.ok(checkRosterInvariants(doc, { rules: RULES }).some((e) => /D-ZZA is on two rosters \(m1 and m2\)/.test(e)));
  assert.throws(() => ownerMap(rosterMap(doc)), /ownership is exclusive/);
});

test("roster invariants: no Democrat, no Republican, more than roster.max, negative FAAB or the wrong team set are errors", () => {
  const doc = draftRosters({ teams: TEAMS, sales: SALES, cash: CASH });
  doc.teams[0].faab = -1;
  doc.teams[0].candidates = doc.teams[0].candidates.filter((c) => c.party !== "R"); // m1 loses its only Republican
  doc.teams[1].candidates = doc.teams[1].candidates.filter((c) => c.party !== "D"); // m2 loses its only Democrat
  doc.teams[2].candidates.push(...ids("R", 6, "X").map((candidate) => ({ candidate, party: "R", since_week: 1, via: "draft" }))); // m3: 3 + 6 = 9
  const errors = checkRosterInvariants(doc, { rules: RULES, teams: [...TEAMS, "m5"] });
  assert.ok(errors.some((e) => /m1's roster .* is not legal \(party_minimum: no R\)/.test(e)), errors.join("\n"));
  assert.ok(errors.some((e) => /m2's roster .* is not legal \(party_minimum: no D\)/.test(e)));
  assert.ok(errors.some((e) => /m3's roster .* is not legal \(roster_full\)/.test(e)));
  assert.ok(errors.some((e) => /m1's FAAB -1/.test(e)));
  assert.ok(errors.some((e) => /are not the registered teams/.test(e)));
});

/** A sealed-record-shaped transaction for lock k. */
const record = (k, { trades = [], waivers = [], faab_after } = {}) => ({
  meta: { k, prices_sha256: null, claim_deadline: "2027-01-15T21:00", standings: TEAMS, tiebreak_seed: "zz", inputs_sha256: null },
  trades, waivers, faab_after, audit: [],
});

test("REPLAY — trades first (counts each way may differ), then waivers (with or without a drop)", () => {
  const w1 = draftRosters({ teams: TEAMS, sales: SALES, cash: CASH });
  const rec = record(1, {
    trades: [{ id: "m1-0000000a", from: "m1", to: "m4", status: "done", reason: null, accepted_at: "2027-01-14T10:00",
      terms: { from_gives: { candidates: ["D-ZZA", "D-ZZE"], faab: 0 }, to_gives: { candidates: ["D-ZZD"], faab: 5 } } }],
    waivers: [
      { id: "w01:waiver:m3:1", team: "m3", add: "D-ZZX", drop: "D-ZZF", bid: 12, priority: 1, rank: 1, min_bid: 2, status: "won", reason: null },
      { id: "w01:waiver:m2:1", team: "m2", add: "R-ZZY", drop: null, bid: 3, priority: 1, rank: 2, min_bid: 1, status: "won", reason: null },
      { id: "w01:waiver:m4:1", team: "m4", add: "D-ZZX", drop: null, bid: 9, priority: 1, rank: 3, min_bid: 2, status: "failed", reason: "taken" },
    ],
    faab_after: { m1: 59, m2: 57, m3: 62, m4: 75 },
  });
  const { doc, errors } = applyTransactions(w1, rec, { rules: RULES });
  assert.deepEqual(errors, []);
  assert.equal(doc.week, 2);
  const m1 = doc.teams.find((t) => t.team === "m1");
  assert.equal(m1.faab, 59);
  assert.deepEqual(m1.candidates.map((c) => c.candidate), ["R-ZZC", "D-ZZD"], "two out, one in");
  assert.deepEqual(m1.candidates.at(-1), { candidate: "D-ZZD", party: "D", since_week: 2, via: "trade" });
  const m4 = doc.teams.find((t) => t.team === "m4");
  assert.deepEqual(m4.candidates.map((c) => c.candidate), ["R-ZZB", "D-ZZA", "D-ZZE"], "one out, two in");
  assert.equal(m4.faab, 75);
  const m3 = doc.teams.find((t) => t.team === "m3");
  assert.deepEqual(m3.candidates.find((c) => c.candidate === "D-ZZX"), { candidate: "D-ZZX", party: "D", since_week: 2, via: "waiver" });
  assert.ok(!m3.candidates.some((c) => c.candidate === "D-ZZF"));
  const m2 = doc.teams.find((t) => t.team === "m2");
  assert.equal(m2.candidates.length, 4, "a claim with no drop grows the roster");
  assert.ok(!m4.candidates.some((c) => c.candidate === "D-ZZX"), "a failed claim changes nothing");
});

test("REPLAY — a recorded outcome that would leave a roster illegal is an error", () => {
  const w1 = draftRosters({ teams: TEAMS, sales: SALES, cash: CASH });
  const rec = record(1, {
    waivers: [{ id: "w01:waiver:m1:1", team: "m1", add: "D-ZZX", drop: "R-ZZC", bid: 0, priority: 1, rank: 1, min_bid: 1, status: "won", reason: null }],
  });
  assert.ok(applyTransactions(w1, rec, { rules: RULES }).errors.some((e) => /m1's roster .* is not legal \(party_minimum: no R\)/.test(e)));
});

test("REPLAY — a faab_after that does not match the replay, or a gap in the records, is an error", () => {
  const w1 = draftRosters({ teams: TEAMS, sales: SALES, cash: CASH });
  const bad = record(1, {
    waivers: [{ id: "w01:waiver:m3:1", team: "m3", add: "D-ZZX", drop: "D-ZZF", bid: 12, priority: 1, rank: 1, min_bid: 1, status: "won", reason: null }],
    faab_after: { m1: 54, m2: 60, m3: 70, m4: 80 },
  });
  assert.ok(applyTransactions(w1, bad, { rules: RULES }).errors.some((e) => /faab_after for m3 is \$70, but replaying the record gives \$62/.test(e)));
  const gap = replayRosters({ teams: TEAMS, draft: DRAFT, transactions: [record(2, { faab_after: {} })], rules: RULES });
  assert.ok(gap.errors.some((e) => /without a gap; found lock 2 where lock 1 belongs/.test(e)));
});

test("REPLAY — a won claim whose drop is not on the roster cannot be applied", () => {
  const w1 = draftRosters({ teams: TEAMS, sales: SALES, cash: CASH });
  const rec = record(1, { waivers: [{ id: "w01:waiver:m3:1", team: "m3", add: "D-ZZX", drop: "D-ZZA", bid: 0, priority: 1, rank: 1, min_bid: 1, status: "won", reason: null }] });
  assert.ok(applyTransactions(w1, rec, { rules: RULES }).errors.some((e) => /D-ZZA is not on m3's roster/.test(e)));
});

test("REPLAY — week by week from the draft, and the files on disk must match", () => {
  const r1 = record(1, { faab_after: CASH });
  const r2 = record(2, {
    waivers: [{ id: "w02:waiver:m2:1", team: "m2", add: "R-ZZX", drop: "R-ZZE", bid: 3, priority: 1, rank: 1, min_bid: 1, status: "won", reason: null }],
    faab_after: { ...CASH, m2: 57 },
  });
  const { weeks, errors } = replayRosters({ teams: TEAMS, draft: DRAFT, transactions: [r2, r1], rules: RULES });
  assert.deepEqual(errors, []);
  assert.deepEqual(weeks.map((w) => w.week), [1, 2, 3]);
  assert.deepEqual(weeks[1].teams, weeks[0].teams.map((t) => ({ ...t })), "an empty run changes nothing");
  assert.equal(weeks[2].teams.find((t) => t.team === "m2").faab, 57);
  assert.deepEqual(checkRosterFile(structuredClone(weeks[2]), weeks[2]), []);
  const edited = structuredClone(weeks[2]);
  edited.teams[1].faab = 60;
  edited.teams[0].candidates[0].via = "trade";
  const errs = checkRosterFile(edited, weeks[2]);
  assert.ok(errs.some((e) => /week-03\.yml: m2 FAAB is \$60, derived \$57/.test(e)), errs.join("\n"));
  assert.ok(errs.some((e) => /m1 roster is/.test(e)));
});

test("rostersDocument sorts teams by id and records each candidate's party", () => {
  const doc = rostersDocument(4, [
    { team: "m2", faab: 3, candidates: [{ candidate: "R-ZZA", since_week: 1, via: "draft" }, { candidate: "D-ZZB", since_week: 1, via: "draft" }] },
    { team: "m1", faab: 9, candidates: [{ candidate: "D-ZZA", since_week: 3, via: "waiver" }] },
  ]);
  assert.deepEqual(doc, {
    week: 4,
    teams: [
      { team: "m1", faab: 9, candidates: [{ candidate: "D-ZZA", party: "D", since_week: 3, via: "waiver" }] },
      { team: "m2", faab: 3, candidates: [
        { candidate: "R-ZZA", party: "R", since_week: 1, via: "draft" },
        { candidate: "D-ZZB", party: "D", since_week: 1, via: "draft" },
      ] },
    ],
  });
});
