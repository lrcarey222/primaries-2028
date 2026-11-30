/* scripts/32_ingest_pledge.mjs and scripts/30_resolve_ballot.mjs, offline, on
   the fixtures in tests/fixtures/pledges/. Nothing here writes to league/: the
   scripts' decision functions are pure and the tests hand them an in-memory
   league. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import yaml from "js-yaml";
import { loadConfigs, readYaml, paths } from "../../scripts/lib/io.js";
import { buildBallots } from "../../lib/calendar.js";
import {
  commitBlock, revealBlock, commitmentPreimage, canonicalYaml, submissionWindow, normalisePool,
} from "../../lib/pledge.js";
import {
  extractBlock, toCivil, planIngest, pledgePath, looksLikeReveal, parseArgs,
} from "../../scripts/32_ingest_pledge.mjs";
import {
  computeSeed, poolFromPriceLock, verifyReveals, openingWealth, buildBallotRecord, firstBallotParticipants,
} from "../../scripts/30_resolve_ballot.mjs";
import { rosterSchema, checkRoster, rosterIndex, checkSubmitter } from "../../lib/roster.js";
import { validate } from "../../lib/schema.js";
import { seedFrom, seededShuffle } from "../../lib/draft.js";

const CFG = loadConfigs();
const BALLOTS = buildBallots(CFG.league.calendar);
const B1 = BALLOTS[0]; // lock 2026-12-12T00:00, commit 2026-12-13T21:00, reveal 2026-12-14T21:00
const sha = (s) => createHash("sha256").update(s, "utf8").digest("hex");

const PRICE_LOCK = readYaml(paths.fixtures("pledges", "price_lock.yml"));
const CARDS = readYaml(paths.fixtures("pledges", "cards.yml")).cards;
const cardOf = (id) => ({ ballot: 1, manager: id, bids: CARDS[id].bids });
const commitmentOf = (id) => sha(commitmentPreimage(cardOf(id), CARDS[id].salt));

/* ============================================================ blocks the Chair files by hand */

test("the YAML block is pulled out of a pasted message, fenced or not", () => {
  const block = commitBlock({ ballot: 1, manager: "m1", commitment: commitmentOf("m1") });
  assert.equal(extractBlock(`Here is mine:\n\n\`\`\`yaml\n${block}\`\`\`\nthanks`), block.trim());
  assert.equal(extractBlock(block), block.trim(), "a bare pasted block is taken whole");
  assert.equal(extractBlock(""), "");
  assert.equal(extractBlock("\`\`\`\na: 1\n\`\`\`\n".replace(/\n/g, "\r\n")), "a: 1");
});

test("arguments take --key value and --key=value", () => {
  assert.deepEqual(parseArgs(["--ballot=3", "--dry-run", "--at", "2026-12-12T10:00"]), { ballot: "3", "dry-run": true, at: "2026-12-12T10:00" });
});

test("a UTC instant becomes civil time in the league timezone", () => {
  assert.equal(toCivil("2026-12-14T02:30:00Z", "America/New_York"), "2026-12-13T21:30");
  assert.equal(toCivil("2026-12-13T20:59", "America/New_York"), "2026-12-13T20:59");
  assert.equal(toCivil("2027-07-25T00:59:00Z", "America/New_York"), "2027-07-24T20:59", "daylight time is UTC-4");
  assert.throws(() => toCivil("yesterday", "America/New_York"), /cannot read/);
});

/* ============================================================ ingest rules */

function memoryLeague(initial = {}) {
  const files = { ...initial };
  return {
    files,
    readFile: (p) => files[p],
    listCommits: () => Object.keys(files).filter((p) => p.endsWith(".commit.yml")).map((p) => p.split("/").pop().replace(".commit.yml", "")),
    apply(plan) {
      if (plan.content !== undefined) files[plan.path] = plan.content;
      return plan;
    },
  };
}
const ingest = (league, kind, blockText, at) => league.apply(planIngest({
  kind, blockText, at, ballots: BALLOTS, readFile: league.readFile, listCommits: league.listCommits,
  maxManagers: CFG.league.managers.max, source: "test", hash: sha,
}));
const commitText = (id) => commitBlock({ ballot: 1, manager: id, commitment: commitmentOf(id) });
const revealText = (id, salt = CARDS[id].salt) => revealBlock(cardOf(id), salt);

test("a commitment inside the window is written to league/pledges/ballot-NN/<manager>.commit.yml", () => {
  const L = memoryLeague();
  const plan = ingest(L, "commit", commitText("m1"), "2026-12-12T10:00");
  assert.equal(plan.ok, true);
  assert.equal(plan.action, "written");
  assert.equal(plan.path, "league/pledges/ballot-01/m1.commit.yml");
  const file = yaml.load(L.files[plan.path]);
  assert.equal(file.commitment, commitmentOf("m1"));
  assert.equal(file.committed_at, "2026-12-12T10:00");
});

test("A LATE COMMITMENT IS REJECTED, and so is one before the lock", () => {
  const L = memoryLeague();
  const late = ingest(L, "commit", commitText("m1"), B1.commit_deadline);
  assert.equal(late.ok, false);
  assert.match(late.messages[0], /late/);
  assert.equal(ingest(L, "commit", commitText("m1"), "2026-12-11T18:00").ok, false);
  assert.deepEqual(L.files, {}, "nothing was written");
});

test("AN EARLY REVEAL IS REJECTED — it would leak the card", () => {
  const L = memoryLeague();
  ingest(L, "commit", commitText("m1"), "2026-12-12T10:00");
  const early = ingest(L, "reveal", revealText("m1"), "2026-12-13T20:00");
  assert.equal(early.ok, false);
  assert.match(early.messages[0], /keep it private/);
  assert.equal(L.files[pledgePath(1, "m1", "reveal")], undefined);
});

test("a reveal in the window is written and checked against the commitment", () => {
  const L = memoryLeague();
  ingest(L, "commit", commitText("m1"), "2026-12-12T10:00");
  const ok = ingest(L, "reveal", revealText("m1"), "2026-12-14T08:00");
  assert.equal(ok.ok, true);
  assert.equal(ok.matches, true);
  const file = yaml.load(L.files[pledgePath(1, "m1", "reveal")]);
  assert.equal(file.salt, CARDS.m1.salt);
  assert.equal(file.revealed_at, "2026-12-14T08:00");
});

test("a non-matching reveal is recorded with a loud warning; a late one is rejected", () => {
  const L = memoryLeague();
  ingest(L, "commit", commitText("m8"), "2026-12-12T10:00");
  const bad = ingest(L, "reveal", revealText("m8", CARDS.m8.wrong_salt), "2026-12-14T08:00");
  assert.equal(bad.ok, true);
  assert.equal(bad.matches, false);
  assert.match(bad.messages[0], /does NOT match/);
  assert.equal(ingest(L, "reveal", revealText("m8"), B1.reveal_deadline).ok, false);
});

test("a reveal with no commitment on file is rejected", () => {
  const plan = ingest(memoryLeague(), "reveal", revealText("m2"), "2026-12-14T08:00");
  assert.equal(plan.ok, false);
  assert.match(plan.messages[0], /No commitment/);
});

test("INGEST IS IDEMPOTENT; a changed commitment inside the window replaces the old one", () => {
  const L = memoryLeague();
  ingest(L, "commit", commitText("m1"), "2026-12-12T10:00");
  const before = { ...L.files };
  const again = ingest(L, "commit", commitText("m1"), "2026-12-12T11:00");
  assert.equal(again.action, "unchanged");
  assert.deepEqual(L.files, before, "the original timestamp is kept");
  const other = commitBlock({ ballot: 1, manager: "m1", commitment: commitmentOf("m2") });
  assert.equal(ingest(L, "commit", other, "2026-12-12T12:00").action, "replaced");

  ingest(L, "commit", commitText("m1"), "2026-12-12T13:00");
  ingest(L, "reveal", revealText("m1"), "2026-12-14T08:00");
  assert.equal(ingest(L, "reveal", revealText("m1"), "2026-12-14T09:00").action, "unchanged");
});

test("garbage, unknown ballots and a full league are rejected with a reason", () => {
  const L = memoryLeague();
  assert.match(ingest(L, "commit", "", "2026-12-12T10:00").messages[0], /empty/);
  assert.match(ingest(L, "commit", "ballot: [", "2026-12-12T10:00").messages[0], /not readable YAML/);
  assert.match(ingest(L, "commit", "ballot: 1\nmanager: m1\ncommitment: abc\n", "2026-12-12T10:00").messages[0], /64 hex/);
  const far = commitBlock({ ballot: 99, manager: "m1", commitment: commitmentOf("m1") });
  assert.match(ingest(L, "commit", far, "2026-12-12T10:00").messages[0], /no ballot 99/);

  const full = memoryLeague();
  for (let i = 1; i <= CFG.league.managers.max; i++) {
    assert.equal(ingest(full, "commit", commitBlock({ ballot: 1, manager: `d${i}`, commitment: commitmentOf("m1") }), "2026-12-12T10:00").ok, true);
  }
  const extra = ingest(full, "commit", commitBlock({ ballot: 1, manager: "late", commitment: commitmentOf("m1") }), "2026-12-12T10:00");
  assert.match(extra.messages[0], /league maximum/);
});

/* ============================================================ resolution */

test("the seed is sha256 of the sorted commitment hashes, then the sorted revealed salts", () => {
  const hs = ["b".repeat(64), "a".repeat(64)];
  assert.equal(computeSeed(hs), sha("a".repeat(64) + "b".repeat(64)), "no reveals: commitments alone");
  assert.equal(computeSeed([...hs].reverse()), computeSeed(hs), "order of arrival does not matter");
  const salts = ["f".repeat(32), "0".repeat(32)];
  assert.equal(computeSeed(hs, salts), sha("a".repeat(64) + "b".repeat(64) + "|" + "0".repeat(32) + "f".repeat(32)));
  assert.equal(computeSeed(hs, [...salts].reverse()), computeSeed(hs, salts));
});

test("THE LAST COMMITTER CANNOT GRIND THE TIE ORDER: the seed depends on salts nobody else knows at commit time", () => {
  // The attack: with every rival commitment public, try salts until the seeded
  // order puts you first. With the commitments-only seed this works in a handful
  // of tries; with the reveal salts in the seed, the attacker's offline guess of
  // the final seed is wrong, so the order they ground for is not the order used.
  const rivals = ["m1", "m2", "m3", "m4", "m5", "m6", "m7"];
  const rivalHash = (id) => sha(`commit:${id}`);
  const rivalSalt = (id) => sha(`secret:${id}`).slice(0, 32);
  const ids = [...rivals, "m8"].sort();
  const firstUnder = (seed) => seededShuffle(ids, seedFrom(seed))[0];
  let ground = null;
  for (let i = 0; i < 200 && !ground; i++) {
    const mine = sha(`attempt:${i}`);
    const guess = computeSeed([...rivals.map(rivalHash), mine]); // all the attacker can compute
    if (firstUnder(guess) === "m8") ground = { mine, salt: sha(`salt:${i}`).slice(0, 32) };
  }
  assert.ok(ground, "grinding the commitments-only seed is easy, which is why it is not the seed");
  const actual = computeSeed([...rivals.map(rivalHash), ground.mine], [...rivals.map(rivalSalt), ground.salt]);
  assert.notEqual(actual, computeSeed([...rivals.map(rivalHash), ground.mine]), "the real seed is not the one the attacker ground");
});

test("the price lock's pool is read in each shape it may take", () => {
  const pool = poolFromPriceLock(PRICE_LOCK, CFG);
  assert.equal(pool.candidates.length, 13);
  assert.deepEqual(pool.open_parties, ["D", "R"]);
  const byIds = poolFromPriceLock({ pool: ["D-ZZALPHA"], candidates: { "D-ZZALPHA": { p_lock: 0.2 }, "R-ZZBRAVO": { p_lock: 0.3 } } }, CFG);
  assert.deepEqual(byIds.candidates.map((c) => c.candidate), ["D-ZZALPHA"]);
  assert.equal(poolFromPriceLock({ pool: [{ candidate: "R-ZZBRAVO", p: 0.3 }] }, CFG).candidates.length, 1);
});

test("the price lock's id-keyed candidates and meta.parties status set the pool and open parties", () => {
  // The shape scripts/10_price_lock.mjs writes: candidates keyed by id, NA as
  // {__na: true}, party status open | final | closed under meta.parties.
  const doc = {
    meta: { ballot: 7, parties: { D: { status: "closed" }, R: { status: "final" } } },
    candidates: {
      "R-ZZBRAVO": { party: "R", label: "Zeke Bravo", p: 0.42, reserve: 42, eligible: true, lots: 2 },
      "R-ZZDELTA": { party: "R", label: "Zelda Delta", p: { __na: true }, reserve: { __na: true }, eligible: false, lots: 0 },
      "D-ZZALPHA": { party: "D", label: "Zara Alpha", p: 0.95, reserve: 95, eligible: false, lots: 0 },
    },
  };
  const pool = normalisePool(poolFromPriceLock(doc, CFG), CFG);
  assert.deepEqual(pool.openParties, ["R"], "a party at its final ballot is in the auction; a closed one is not");
  assert.deepEqual(pool.lots.map((l) => l.lot_id), ["R-ZZBRAVO#1", "R-ZZBRAVO#2"]);
  assert.equal(pool.candidates[0].name, "Zeke Bravo");
  // generated/state.js marks parties with open: true|false instead.
  assert.deepEqual(normalisePool({ parties: { D: { open: false }, R: { open: true } }, pool: [{ candidate: "R-ZZBRAVO", p_lock: 0.4 }] }, CFG).openParties, ["R"]);
});

test("the economy fixture's sealed price lock resolves too", () => {
  const doc = readYaml(paths.fixtures("league", "season-basic", "prices", "ballot-01.yml"));
  const record = buildBallotRecord({
    ballot: B1, priceDoc: doc, priceSha: "f".repeat(64), commits: {}, reveals: {},
    wealth: { m1: 60, m2: 60 }, cfg: CFG, resolvedAt: B1.reveal_deadline,
  });
  assert.deepEqual(record.problems, []);
  assert.equal(record.record.lots.length, 7);
  assert.ok(record.record.lots.every((l) => l.winner === null && l.bid_count === 0));
});

test("AN NA WEALTH IN THE LEDGER STOPS THE RESOLUTION; an unknown later delegate is set aside", () => {
  const { wealth } = openingWealth({ ballot: 2, ledgerDoc: { wealth: { m1: 61, m2: { __na: true } } }, participants: [], scoring: CFG.scoring });
  assert.throws(() => buildBallotRecord({
    ballot: BALLOTS[1], priceDoc: PRICE_LOCK, priceSha: "f".repeat(64), commits: {}, reveals: {}, wealth, cfg: CFG, resolvedAt: "x",
  }), /m2's opening wealth for ballot 2 is NA/);

  const commits = { m1: yaml.load(commitText("m1")), m9: yaml.load(commitText("m1")) };
  const { record } = buildBallotRecord({
    ballot: BALLOTS[1], priceDoc: PRICE_LOCK, priceSha: "f".repeat(64), commits, reveals: {}, wealth: { m1: 61 }, cfg: CFG, resolvedAt: "x",
  });
  assert.deepEqual(record.managers.map((m) => m.id), ["m1"]);
  assert.deepEqual(record.meta.set_aside, [{ id: "m9", reason: "not a delegate in this ballot's ledger" }]);
});

test("reveals are verified: matching, missing, unrevealed and mismatched", () => {
  const commits = { m1: yaml.load(commitText("m1")), m7: yaml.load(commitText("m7")), m8: yaml.load(commitText("m8")) };
  const reveals = {
    m1: yaml.load(revealText("m1")),
    m8: yaml.load(revealText("m8", CARDS.m8.wrong_salt)),
    m9: yaml.load(revealText("m1")),
  };
  const { cards, commitHashes } = verifyReveals({ commits, reveals, managers: ["m1", "m7", "m8", "m9", "m0"] });
  assert.equal(cards.m1.status, "revealed");
  assert.equal(canonicalYaml(cards.m1.card), canonicalYaml(cardOf("m1")));
  assert.deepEqual([cards.m7.status, cards.m7.reason], ["missing", "committed but did not reveal"]);
  assert.equal(cards.m8.status, "mismatch");
  assert.equal(cards.m9.status, "missing", "a reveal without a commitment cannot count");
  assert.equal(cards.m0.status, "missing");
  assert.deepEqual(Object.keys(commitHashes).sort(), ["m1", "m7", "m8"]);
});

test("opening wealth: explicit, then ledger, then starting_wealth on the First Ballot only", () => {
  const base = { participants: ["m1", "m2"], scoring: CFG.scoring };
  const w0 = CFG.scoring.economy.starting_wealth;
  assert.deepEqual(openingWealth({ ...base, ballot: 1 }).wealth, { m1: w0, m2: w0 });
  assert.deepEqual(openingWealth({ ...base, ballot: 2, ledgerDoc: { wealth: { m1: 61.5 } } }).wealth, { m1: 61.5 });
  assert.deepEqual(openingWealth({ ...base, ballot: 2, ledgerDoc: { managers: [{ id: "m1", wealth: 7 }] } }).wealth, { m1: 7 });
  assert.deepEqual(openingWealth({ ...base, ballot: 2, explicit: { m3: 9 } }).wealth, { m3: 9 });
  assert.throws(() => openingWealth({ ...base, ballot: 2 }), /no opening wealth for ballot 2/);
});

/* The full First Ballot: eight delegates, every one's commitment and reveal
   going through the ingest rules, then the resolver. */
function fullBallot() {
  const L = memoryLeague();
  const ids = Object.keys(CARDS).sort();
  for (const id of ids) assert.equal(ingest(L, "commit", commitText(id), "2026-12-12T09:00").ok, true, id);
  for (const id of ids) {
    if (CARDS[id].reveal === false) continue;
    const salt = CARDS[id].wrong_salt ?? CARDS[id].salt;
    assert.equal(ingest(L, "reveal", revealText(id, salt), "2026-12-14T09:00").ok, true, id);
  }
  const read = (suffix) => Object.fromEntries(Object.entries(L.files)
    .filter(([p]) => p.endsWith(suffix)).map(([p, t]) => [p.split("/").pop().replace(suffix, ""), yaml.load(t)]));
  const commits = read(".commit.yml");
  const reveals = read(".reveal.yml");
  // The fixture cards were written for a First Ballot at ƒ60 (before the Chair
  // raised economy.starting_wealth to 100), and pin it so their outcomes hold.
  const scoring = { ...CFG.scoring, economy: { ...CFG.scoring.economy, starting_wealth: 60 } };
  const { wealth } = openingWealth({ ballot: 1, participants: Object.keys(commits), scoring });
  return buildBallotRecord({
    ballot: B1, priceDoc: PRICE_LOCK, priceSha: "f".repeat(64), commits, reveals, wealth, cfg: CFG,
    resolvedAt: B1.reveal_deadline,
  });
}

test("A FULL FIXTURE AUCTION with eight delegates resolves soundly and reproducibly", () => {
  const { record, text, problems } = fullBallot();
  assert.deepEqual(problems, []);
  assert.deepEqual(yaml.load(text), record, "the sealed text is the record");
  assert.match(text, /^# First Ballot \(ballot 1\)/);

  const { meta, managers, lots, audit } = record;
  assert.equal(meta.ballot, 1);
  const revealedSalts = Object.keys(CARDS).filter((id) => CARDS[id].reveal !== false && !CARDS[id].wrong_salt).map((id) => CARDS[id].salt);
  assert.equal(meta.seed, computeSeed(Object.keys(CARDS).map(commitmentOf), revealedSalts),
    "commitments plus the salts of the verified reveals (m7 never revealed, m8's salt did not verify)");
  assert.deepEqual(Object.keys(meta.commit_hashes), ["m1", "m2", "m3", "m4", "m5", "m6", "m7", "m8"]);
  assert.equal(meta.resolved_at, B1.reveal_deadline);
  assert.equal(lots.length, 24, "12 eligible candidates x 2 lots; the ineligible one is out");

  const m = Object.fromEntries(managers.map((x) => [x.id, x]));
  assert.equal(m.m7.card_status, "missing");
  assert.equal(m.m8.card_status, "mismatch");
  for (const id of ["m7", "m8"]) assert.deepEqual([m[id].holdings, m[id].cash_left], [[], 60]);
  assert.deepEqual(m.m5.dropped_bids.map((d) => d.candidate), ["D-ZZCHARLIE", "R-ZZINDIA"],
    "14.0 is below the 15.0 reserve; 9.25 is off the tick");
  assert.ok(audit.every((l) => !l.includes("\n")));
  assert.ok(text.split("\n").some((l) => l.includes("m6 stays short by 1") && l.includes("cash carries over")),
    "one audit entry per line");
  assert.equal(m.m6.shortfall, 1, "m6 listed no R candidate");
  assert.ok(audit.some((l) => /^m6 stays short by 1: .*none in R/.test(l)));

  // Every revealed delegate with a sensible card ends compliant.
  for (const id of ["m1", "m2", "m3", "m4", "m5"]) assert.equal(m[id].shortfall, 0, `${id} should be compliant`);

  // Spot checks the fixture was built to produce. m6 bid 30 on ALPHA and m1 26:
  // m6 takes lot 1 at 26; m1 takes lot 2 at the next valid bid, 24 (a tie
  // between m2 and m3, both of whom then miss out on ALPHA).
  const alpha = lots.filter((l) => l.candidate === "D-ZZALPHA");
  assert.deepEqual(alpha.map((l) => [l.winner, l.price]), [["m6", 26], ["m1", 24]]);
  // m2 bid 38 on BRAVO, m3 36: m2 pays 36; m3 takes the second BRAVO lot at reserve.
  const bravo = lots.filter((l) => l.candidate === "R-ZZBRAVO");
  assert.deepEqual(bravo.map((l) => [l.winner, l.price]), [["m2", 36], ["m3", 35]]);

  for (const x of managers) assert.ok(x.cash_left >= 0);
  // Bid counts come from accepted cards only (m7 and m8's are empty): ALPHA is on
  // m1, m2, m3 and m6's cards.
  assert.ok(alpha.every((l) => l.bid_count === 4));
  // Determinism: the same files give the same sealed text, byte for byte.
  assert.equal(fullBallot().text, text);
});

/* ---------------------------------------------------------- price rulings */

test("30 applies the Chair's price rulings for this ballot to the pool before the auction", async () => {
  const { applyPriceRulings } = await import("../../scripts/30_resolve_ballot.mjs");
  const yamlMod = (await import("js-yaml")).default;
  const { readFileSync } = await import("node:fs");
  const { loadConfigs, paths } = await import("../../scripts/lib/io.js");
  const scoring = loadConfigs().scoring;
  const doc = yamlMod.load(readFileSync(paths.fixtures("league", "season-basic", "prices", "ballot-01.yml"), "utf8"));
  const cand = doc.candidates[0].id; // this fixture uses the list form
  const entry = (d) => d.candidates.find((c) => c.id === cand);
  const ruling = {
    id: "ovr-zz-price", kind: "set_value", target: { ballot: 1, candidate: cand, kind: "price" }, value: 0.123,
    source: "fictional venue page", reason: "cross-check flag", ruled_by: "the-chair", ruled_at: "2026-12-12T10:00",
  };
  const other = { ...ruling, id: "ovr-zz-other", target: { ...ruling.target, ballot: 2 } };
  const { doc: out, applied } = applyPriceRulings(doc, [ruling, other], 1, scoring);
  assert.equal(applied.length, 1);
  assert.equal(entry(out).p, 0.123);
  assert.equal(entry(out).reserve, 12.3);
  assert.notEqual(entry(doc).p, 0.123, "the sealed lock document is not mutated");
  assert.equal(applyPriceRulings(doc, [other], 1, scoring).applied.length, 0);
});

/* ============================================================ identity: the roster binds ids to Firebase uids */

const UID = { m1: "zzUidOne0000000000000000001", m4: "zzUidFour000000000000000004", m8: "zzUidEight00000000000000008" };
const ROSTER = {
  version: 1,
  delegates: [
    { id: "m1", uid: UID.m1, name: "Zara Alpha" },
    { id: "m4", uid: UID.m4 },
    { id: "m8", uid: UID.m8 },
  ],
};
const ingestAs = (league, kind, blockText, at, uid, roster = ROSTER) => league.apply(planIngest({
  kind, blockText, at, ballots: BALLOTS, readFile: league.readFile, listCommits: league.listCommits,
  maxManagers: CFG.league.managers.max, source: "test", hash: sha, roster, uid,
}));

test("the roster file shape and its cross-checks", () => {
  assert.equal(validate(rosterSchema, ROSTER).ok, true);
  assert.equal(validate(rosterSchema, { version: 1, delegates: [] }).ok, true);
  assert.equal(validate(rosterSchema, { version: 1, delegates: [{ id: "m1", uid: null }] }).ok, true, "a delegate may have no sign-in");
  assert.equal(validate(rosterSchema, { version: 1, delegates: [{ id: "m1", uid: "has/slash" }] }).ok, false);
  assert.equal(validate(rosterSchema, { version: 1, delegates: [{ id: "m1", github: "zz-octo" }] }).ok, false, "the GitHub binding is retired");
  const dup = { version: 1, delegates: [{ id: "m1", uid: "zzA" }, { id: "m1", uid: "zzB" }, { id: "m2", uid: "zzA" }] };
  const c = checkRoster(dup, { maxManagers: 9 });
  assert.ok(c.errors.some((e) => /listed twice/.test(e)));
  assert.ok(c.errors.some((e) => /bound to both/.test(e)));
  assert.ok(checkRoster({ version: 1, delegates: [{ id: "m1", uid: null }] }).warnings.some((w) => /only through the Chair/.test(w)));
  const many = { version: 1, delegates: Array.from({ length: 10 }, (_, i) => ({ id: `m${i}`, uid: `zzU${i}` })) };
  assert.ok(checkRoster(many, { maxManagers: 9 }).errors.some((e) => /more than managers.max/.test(e)));
  assert.equal(rosterIndex({ version: 1, delegates: [] }), null);
  const idx = rosterIndex(ROSTER);
  assert.deepEqual(idx.ids, ["m1", "m4", "m8"]);
  assert.equal(idx.idOfUid(UID.m4), "m4");
  assert.equal(idx.idOfUid("zzStranger"), undefined);
  assert.equal(idx.uidOf("m1"), UID.m1);
  assert.equal(idx.nameOf("m1"), "Zara Alpha");
});

test("checkSubmitter: a Firebase pledge must come from the uid bound to its id; the Chair's hand carries none", () => {
  const idx = rosterIndex(ROSTER);
  assert.equal(checkSubmitter({ roster: null, manager: "m1" }).ok, true, "the Chair by hand, no roster");
  assert.equal(checkSubmitter({ roster: null, manager: "m1", uid: UID.m1 }).ok, false, "no roster: Firebase pledges are set aside");
  assert.equal(checkSubmitter({ roster: idx, manager: "m1", uid: UID.m1 }).ok, true);
  assert.match(checkSubmitter({ roster: idx, manager: "m4", uid: UID.m1 }).reason, /not the one bound to m4/);
  assert.match(checkSubmitter({ roster: idx, manager: "zz99" }).reason, /not on the Chair's roster/);
  const unbound = rosterIndex({ version: 1, delegates: [{ id: "m2", uid: null }] });
  assert.equal(checkSubmitter({ roster: unbound, manager: "m2" }).ok, true, "an unbound delegate files through the Chair");
  assert.equal(checkSubmitter({ roster: unbound, manager: "m2", uid: "zzAnyone" }).ok, false, "nobody can claim an unbound id through Firebase");
});

test("SOMEONE ELSE CANNOT FILE A COMMITMENT OR A REVEAL FOR m4", () => {
  const L = memoryLeague();
  assert.equal(ingestAs(L, "commit", commitText("m4"), "2026-12-12T10:00", UID.m4).action, "written");
  // Another delegate's sign-in, writing a commitment that names m4.
  const fake = commitBlock({ ballot: 1, manager: "m4", commitment: commitmentOf("m1") });
  const attack = ingestAs(L, "commit", fake, "2026-12-12T11:00", UID.m1);
  assert.equal(attack.ok, false);
  assert.match(attack.messages[0], /not the one bound to m4/);
  assert.equal(yaml.load(L.files[pledgePath(1, "m4", "commit")]).commitment, commitmentOf("m4"), "m4's commitment stands");
  assert.equal(ingestAs(L, "reveal", revealText("m4"), "2026-12-14T10:00", UID.m4).matches, true);
  const junk = revealBlock({ ballot: 1, manager: "m4", bids: [] }, "b2".repeat(16));
  const junkPlan = ingestAs(L, "reveal", junk, "2026-12-14T20:59", UID.m1);
  assert.equal(junkPlan.ok, false);
  assert.match(junkPlan.messages[0], /not the one bound to m4/);
});

test("A NON-MATCHING REVEAL NEVER REPLACES A MATCHING ONE, not even the delegate's own stale paste", () => {
  const L = memoryLeague();
  ingestAs(L, "commit", commitText("m4"), "2026-12-12T10:00", UID.m4);
  ingestAs(L, "reveal", revealText("m4"), "2026-12-14T10:00", UID.m4);
  const good = L.files[pledgePath(1, "m4", "reveal")];
  const stale = revealBlock({ ballot: 1, manager: "m4", bids: [{ candidate: "R-ZZBRAVO", max: 35 }] }, "a1".repeat(16));
  const plan = ingestAs(L, "reveal", stale, "2026-12-14T20:59", UID.m4);
  assert.equal(plan.ok, false);
  assert.match(plan.messages[0], /already on file/);
  assert.equal(L.files[pledgePath(1, "m4", "reveal")], good, "the matching reveal is untouched");
  // The Chair by hand is held to the same rule.
  assert.equal(ingest(L, "reveal", stale, "2026-12-14T20:59").ok, false);

  // The other way round is fine: a matching reveal replaces a non-matching one.
  const M = memoryLeague();
  ingestAs(M, "commit", commitText("m8"), "2026-12-12T10:00", UID.m8);
  assert.equal(ingestAs(M, "reveal", revealText("m8", CARDS.m8.wrong_salt), "2026-12-14T08:00", UID.m8).matches, false);
  const fixed = ingestAs(M, "reveal", revealText("m8"), "2026-12-14T09:00", UID.m8);
  assert.deepEqual([fixed.action, fixed.matches], ["replaced", true]);
});

test("NO PHANTOM SEATS: with a roster, an id off it is refused; with none, Firebase pledges are set aside", () => {
  const L = memoryLeague();
  const ghost = commitBlock({ ballot: 1, manager: "zz99", commitment: commitmentOf("m1") });
  assert.match(ingestAs(L, "commit", ghost, "2026-12-12T10:00", UID.m1).messages[0], /not on the Chair's roster/);
  assert.equal(ingest(L, "commit", ghost, "2026-12-12T10:00").ok, true, "with no roster the Chair may still file by hand");
  const R = memoryLeague();
  assert.equal(ingestAs(R, "commit", ghost, "2026-12-12T10:00", undefined, ROSTER).ok, false, "by hand, the roster still binds the id");
  assert.match(ingestAs(R, "commit", commitText("m1"), "2026-12-12T10:00", UID.m1, null).messages[0], /set aside until the Chair confirms/);
});

test("THE FIRST BALLOT SEATS THE CHAIR'S ROSTER, never whoever committed", () => {
  const commits = { m1: {}, zz99: {}, M4: {} };
  const seated = firstBallotParticipants({ rosterDoc: ROSTER, commits });
  assert.deepEqual(seated.participants, ["m1", "m4", "m8"]);
  assert.match(seated.notes[0], /M4, zz99/);
  assert.throws(() => firstBallotParticipants({ rosterDoc: { version: 1, delegates: [] }, commits }), /lists no delegates.*M4, m1, zz99/);
  assert.deepEqual(firstBallotParticipants({ rosterDoc: undefined, commits, dryRun: true }).participants, ["M4", "m1", "zz99"]);

  const { wealth } = openingWealth({ ballot: 1, participants: seated.participants, scoring: CFG.scoring });
  const { record } = buildBallotRecord({
    ballot: B1, priceDoc: PRICE_LOCK, priceSha: "f".repeat(64),
    commits: { m1: yaml.load(commitText("m1")), zz99: yaml.load(commitText("m2")) }, reveals: {},
    wealth, cfg: CFG, resolvedAt: B1.reveal_deadline,
  });
  assert.deepEqual(record.managers.map((m) => m.id), ["m1", "m4", "m8"]);
  assert.deepEqual(record.meta.set_aside, [{ id: "zz99", reason: "not on the First Ballot roster" }]);
});

test("AN EARLY REVEAL, OR A REVEAL HANDED OVER AS A COMMITMENT, IS FLAGGED AS A LEAK", () => {
  const L = memoryLeague();
  ingestAs(L, "commit", commitText("m1"), "2026-12-12T10:00", UID.m1);
  const early = ingestAs(L, "reveal", revealText("m1"), "2026-12-13T20:00", UID.m1);
  assert.deepEqual([early.ok, early.leak], [false, true]);
  assert.ok(early.messages.some((m) => /as seen/.test(m) && /NEW card/.test(m)));
  const wrongForm = ingestAs(L, "commit", revealText("m1"), "2026-12-12T11:00", UID.m1);
  assert.deepEqual([wrongForm.ok, wrongForm.leak], [false, true]);
  const stranger = ingestAs(L, "reveal", revealText("m1"), "2026-12-13T20:00", UID.m4);
  assert.equal(stranger.leak, true, "a rejected identity still leaked the card");
  // After the commit deadline a rejected reveal leaks nothing that matters.
  const late = ingestAs(L, "reveal", revealText("m1"), B1.reveal_deadline, UID.m1);
  assert.equal(late.ok, false);
  assert.equal(late.leak, undefined);
  assert.equal(looksLikeReveal(yaml.load(commitText("m1"))), false);
});
