/* scripts/11_score_ballot.mjs and scripts/31_roll_call.mjs, end to end, on a
   temporary copy of tests/fixtures/league/season-basic (so nothing is written
   into the fixture or the real league/). Offline; no network. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import yaml from "js-yaml";
import { loadConfigs, paths } from "../../scripts/lib/io.js";
import { run as score } from "../../scripts/11_score_ballot.mjs";
import { run as rollCall } from "../../scripts/31_roll_call.mjs";
import { ledgerPath, rollCallLedgerPath, loadManagers } from "../../scripts/lib/league.js";
import { renderStateModule } from "../../scripts/lib/state.js";
import { NA } from "../../lib/na.js";

/* The season-basic fixture was worked by hand at a starting wealth of ƒ60 (the
   value before the Chair raised economy.starting_wealth to 100 on 2026-11-30).
   The tests pin it, so its hand-worked numbers stay checkable. */
const LOADED = loadConfigs();
const CFG = { ...LOADED, scoring: { ...LOADED.scoring, economy: { ...LOADED.scoring.economy, starting_wealth: 60 } } };
const CFG4 = {
  ...CFG,
  league: {
    ...CFG.league,
    calendar: { ...CFG.league.calendar, ballots: CFG.league.calendar.ballots.slice(0, 4).map((b, i) => (i === 3 ? { ...b, parties: ["D", "R"] } : b)) },
  },
};

function sandbox() {
  const root = mkdtempSync(join(tmpdir(), "sd-economy-"));
  const dir = join(root, "league");
  cpSync(paths.fixtures("league", "season-basic"), dir, { recursive: true });
  return { root, dir, statePath: join(root, "state.js"), done: () => rmSync(root, { recursive: true, force: true }) };
}

async function importState(path) {
  const url = `file:///${path.replaceAll("\\", "/")}?t=${Date.now()}${Math.random()}`;
  return (await import(url)).STATE;
}

test("delegates are minted from the First Ballot's resolved record, never retyped", () => {
  assert.deepEqual(loadManagers({ dir: paths.fixtures("league", "season-basic") }).map((m) => m.id), ["m1", "m2", "m3"]);
  assert.deepEqual(loadManagers({ dir: join(tmpdir(), "sd-no-such-league") }), []);
});

test("11 scores through ballot 3: ledger files, rulings replayed, state for the browser", async () => {
  const sb = sandbox();
  try {
    const r = score({ cfg: CFG, dir: sb.dir, ballot: 3, statePath: sb.statePath });
    assert.deepEqual(r.errors, []);
    assert.equal(r.ok, true);
    assert.deepEqual(r.files.map((f) => f.path), [ledgerPath(2, { dir: sb.dir }), ledgerPath(3, { dir: sb.dir })]);

    const l2 = yaml.load(readFileSync(ledgerPath(2, { dir: sb.dir }), "utf8"));
    assert.equal(l2.meta.ballot, 2);
    assert.equal(l2.meta.lots_ballot, 1);
    assert.match(l2.meta.price_lock, /prices\/ballot-02\.yml$/);
    assert.match(l2.meta.price_lock_sha256, /^[0-9a-f]{64}$/);
    const fox = l2.rows.find((x) => x.id === "b02:m3:R-ZZFOXTROT:mark");
    assert.equal(fox.value, -1, "the Chair's ruling is applied");
    assert.deepEqual(fox.automated.value, { __na: true }, "and the automated NA is kept, encoded, never 0");
    assert.deepEqual(l2.delegates.map((d) => [d.id, d.wealth]), [["m1", 63.5], ["m2", 76], ["m3", 61]]);
    assert.deepEqual(l2.wealth, { m1: 63.5, m2: 76, m3: 61 }, "the opening-wealth map the resolver reads");
    assert.equal(l2.rulings.applied[0].override, "ovr-b02-m3-mark-r-zzfoxtrot");
    assert.deepEqual(l2.awards.map((a) => a.award), ["kingmaker", "buyers_remorse", "dark_horse", "floor_fight"]);
    assert.equal(l2.leaderboard[0].id, "m2");

    const state = await importState(sb.statePath);
    assert.equal(state.ballot, 3);
    assert.deepEqual(state.managers.map((m) => [m.id, m.wealth]), [["m1", 140.5], ["m2", 70], ["m3", 54]]);
    assert.match(state.pool_ref, /prices\/ballot-03\.yml$/);
    assert.equal(state.parties.D.final_ballot, 3);
    assert.ok(state.managers.find((m) => m.id === "m1").holdings.some((h) => h.candidate === "D-ZZALPHA" && h.status === "held_to_settlement"),
      "ballot 3 is D's final ballot, so its D lots are shown as held to settlement");

    const again = score({ cfg: CFG, dir: sb.dir, ballot: 3, statePath: sb.statePath });
    assert.ok(again.files.every((f) => !f.changed), "a re-run with the same inputs changes nothing");
  } finally {
    sb.done();
  }
});

test("11 without the ruling: wealth NA, listed for adjudication, written as {__na: true}", () => {
  const sb = sandbox();
  try {
    writeFileSync(join(sb.dir, "overrides.yml"), "meta:\n  version: 1.0.0\noverrides: []\n");
    const r = score({ cfg: CFG, dir: sb.dir, ballot: 2, statePath: sb.statePath });
    assert.equal(r.ok, true, r.errors.join("\n"));
    const l2 = yaml.load(readFileSync(ledgerPath(2, { dir: sb.dir }), "utf8"));
    assert.deepEqual(l2.delegates.find((d) => d.id === "m3").wealth, { __na: true });
    assert.deepEqual(l2.adjudication.map((q) => q.row), ["b02:m3:R-ZZFOXTROT:mark"]);
    assert.equal(l2.leaderboard.find((e) => e.id === "m3").rank, null);
    assert.match(readFileSync(sb.statePath, "utf8"), /"wealth": \{\s*"__na": true\s*\}/);
  } finally {
    sb.done();
  }
});

test("11 refuses a ballot whose price lock is not written, and a tampered sealed record", () => {
  const sb = sandbox();
  try {
    rmSync(join(sb.dir, "prices", "ballot-04.yml"));
    rmSync(join(sb.dir, "prices", "ballot-04.sha256"));
    const r = score({ cfg: CFG, dir: sb.dir, ballot: 4, write: false });
    assert.equal(r.ok, false);
    assert.ok(r.errors.some((e) => /price lock has not been written yet/.test(e)), r.errors.join("\n"));

    const p = join(sb.dir, "ballots", "ballot-02.yml");
    writeFileSync(p, readFileSync(p, "utf8").replace("price: 25.0", "price: 20.0"));
    const t = score({ cfg: CFG, dir: sb.dir, ballot: 3, write: false });
    assert.equal(t.ok, false);
    assert.ok(t.errors.some((e) => /ballot-02\.yml: modified/.test(e)), t.errors.join("\n"));
    assert.equal(existsSync(ledgerPath(3, { dir: sb.dir })), false, "nothing is written on error");
  } finally {
    sb.done();
  }
});

test("11 before the First Ballot's lock writes an empty state and no ledger", async () => {
  const sb = sandbox();
  try {
    const r = score({ cfg: CFG, dir: sb.dir, now: "2026-11-29T12:00", statePath: sb.statePath });
    assert.equal(r.ok, true, r.errors.join("\n"));
    assert.equal(r.ballot, null);
    const state = await importState(sb.statePath);
    assert.deepEqual([state.ballot, state.managers], [null, []]);
  } finally {
    sb.done();
  }
});

test("31 runs the Roll Call: final scores, final board, The Gavel", () => {
  const sb = sandbox();
  try {
    const r = rollCall({ cfg: CFG4, dir: sb.dir, statePath: sb.statePath, validateConfig: false });
    assert.deepEqual(r.errors, []);
    assert.equal(r.partial, false);
    const doc = yaml.load(readFileSync(rollCallLedgerPath({ dir: sb.dir }), "utf8"));
    assert.equal(doc.meta.kind, "roll_call");
    assert.equal(doc.meta.ballot, 5);
    assert.deepEqual(Object.entries(doc.final.scores).map(([m, s]) => [m, s.score]), [["m1", 139.5], ["m2", 111], ["m3", 53]]);
    assert.deepEqual(doc.leaderboard.map((e) => [e.rank, e.id]), [[1, "m1"], [2, "m2"], [3, "m3"]]);
    const gavel = doc.season_awards.find((a) => a.award === "the_gavel");
    assert.equal(gavel.winners[0].manager, "m1");
    assert.ok(gavel.winners[0].rows.includes("b05:m1:D-ZZALPHA:settlement"));
    assert.equal(r.state.roll_call.complete, true);
  } finally {
    sb.done();
  }
});

test("31 with one party recorded writes a PARTIAL Roll Call with NA scores", () => {
  const sb = sandbox();
  try {
    const p = join(sb.dir, "results.yml");
    const doc = yaml.load(readFileSync(p, "utf8"));
    doc.nominees = doc.nominees.filter((n) => n.party === "D");
    writeFileSync(p, yaml.dump(doc));
    const r = rollCall({ cfg: CFG4, dir: sb.dir, statePath: sb.statePath, validateConfig: false });
    assert.equal(r.ok, true, r.errors.join("\n"));
    assert.equal(r.partial, true);
    const out = yaml.load(readFileSync(rollCallLedgerPath({ dir: sb.dir }), "utf8"));
    assert.equal(out.meta.partial, true);
    assert.deepEqual(out.final.scores.m1.score, { __na: true });
    assert.equal(out.season_awards.find((a) => a.award === "the_gavel").empty, true);
  } finally {
    sb.done();
  }
});

test("31 refuses while a party has not yet run its final ballot", () => {
  const sb = sandbox();
  try {
    // The real calendar's R party runs to ballot 10; the fixture stops at 4.
    const r = rollCall({ cfg: CFG, dir: sb.dir, write: false });
    assert.equal(r.ok, false);
    assert.ok(r.errors.some((e) => /party R has not run its final ballot yet/.test(e)), r.errors.join("\n"));
  } finally {
    sb.done();
  }
});

test("the state module encodes NA and says it is generated", () => {
  const text = renderStateModule({ ballot: 2, managers: [{ id: "m1", wealth: NA, holdings: [] }] });
  assert.match(text.split("\n")[0], /GENERATED FILE/);
  assert.match(text, /"__na": true/);
});

/* ------------------------------------------------------------ delegate dividends */

/** Add `contests` to the sandbox's results.yml. */
function withContests(dir, contests) {
  const p = join(dir, "results.yml");
  const doc = yaml.load(readFileSync(p, "utf8"));
  doc.contests = contests;
  writeFileSync(p, yaml.dump(doc));
}
const fixtureContest = (id, party, date, recorded_at, delegates) => ({
  id, party, label: `fixture contest ${id}`, date, source: "fixture: state party release",
  revisions: [{ recorded_at, recorded_by: "the-chair", delegates }],
});

test("11 credits a delegate dividend in the ledger of the lock after it was recorded, and in the state", async () => {
  const sb = sandbox();
  try {
    // Ballot 4 is not resolved yet in this scenario: the contest lands at lock 4.
    rmSync(join(sb.dir, "ballots", "ballot-04.yml"));
    rmSync(join(sb.dir, "ballots", "ballot-04.sha256"));
    withContests(sb.dir, [fixtureContest("rep-zz-may", "R", "2027-05-01", "2027-05-02T10:00", { "R-ZZDELTA": 50, "R-ZZGOLF": 0 })]);
    const r = score({ cfg: CFG4, dir: sb.dir, ballot: 4, statePath: sb.statePath });
    assert.deepEqual(r.errors, []);
    const l4 = yaml.load(readFileSync(ledgerPath(4, { dir: sb.dir }), "utf8"));
    const div = l4.rows.find((x) => x.id === "b04:m2:R-ZZDELTA:dividend:rep-zz-may");
    // The configured R total: 100 x 0.5 x 50 / pledged, to the cent.
    const expected = Math.round((100 * CFG4.scoring.results.delegate_payout * 50 / CFG4.league.delegates.R.pledged) * 100) / 100;
    assert.equal(div.value, expected);
    assert.equal(div.lot_ballot, 3);
    assert.equal(div.inputs.contest, "rep-zz-may");
    assert.equal(l4.rows.filter((x) => x.kind === "dividend").length, 1, "a candidate who won 0 writes no row");
    assert.equal(l4.wealth.m2, 81 + expected, "the dividend counts toward wealth at the lock");
    const l3 = yaml.load(readFileSync(ledgerPath(3, { dir: sb.dir }), "utf8"));
    assert.equal(l3.rows.some((x) => /dividend/.test(x.kind)), false, "earlier ledgers carry nothing");
    const state = await importState(sb.statePath);
    assert.equal(state.managers.find((m) => m.id === "m2").dividends, expected);
    assert.deepEqual(state.dividends.totals, { m1: 0, m2: expected, m3: 0 });
    assert.equal(state.dividends.contests[0].id, "rep-zz-may");
    assert.equal(state.dividends.contests[0].payouts[0].manager, "m2");
  } finally {
    sb.done();
  }
});

test("11 refuses a revision that lands at a lock whose ballot is already resolved without it", () => {
  const sb = sandbox();
  try {
    withContests(sb.dir, [fixtureContest("dem-zz-mar", "D", "2027-03-01", "2027-03-02T10:00", { "D-ZZALPHA": 100 })]);
    const r = score({ cfg: CFG4, dir: sb.dir, ballot: 4, statePath: sb.statePath });
    assert.equal(r.ok, false);
    assert.ok(r.errors.some((e) => /ballot 3 is already resolved .*Past auctions are sealed.*recorded_at is when it was actually recorded/.test(e)), r.errors.join("\n"));
    assert.equal(existsSync(ledgerPath(3, { dir: sb.dir })), false, "nothing is written on error");
  } finally {
    sb.done();
  }
});

test("11 refuses a results file whose contests hand out more pledged delegates than the party has", () => {
  const sb = sandbox();
  try {
    withContests(sb.dir, [fixtureContest("rep-zz-may", "R", "2027-05-01", "2027-05-02T10:00", { "R-ZZDELTA": CFG4.league.delegates.R.pledged + 1 })]);
    const r = score({ cfg: CFG4, dir: sb.dir, ballot: 3, write: false });
    assert.equal(r.ok, false);
    assert.ok(r.errors.some((e) => /results\.yml: party R: the contests' latest revisions hand out/.test(e)), r.errors.join("\n"));
  } finally {
    sb.done();
  }
});

test("31 credits dividends recorded after the final lock in the Roll Call ledger; final score includes them", () => {
  const sb = sandbox();
  try {
    withContests(sb.dir, [
      fixtureContest("dem-zz-sept", "D", "2027-09-01", "2027-09-02T10:00", { "D-ZZALPHA": 200 }),
      fixtureContest("rep-zz-aug", "R", "2027-08-01", "2027-08-02T10:00", { "R-ZZDELTA": 100 }),
    ]);
    const r = rollCall({ cfg: CFG4, dir: sb.dir, statePath: sb.statePath, validateConfig: false });
    assert.deepEqual(r.errors, []);
    const doc = yaml.load(readFileSync(rollCallLedgerPath({ dir: sb.dir }), "utf8"));
    const lot = CFG4.scoring.auction.lot_contracts;
    const rate = CFG4.scoring.results.delegate_payout;
    const r2 = (n) => Math.round(n * 100) / 100;
    const dem = doc.rows.find((x) => x.id === "b05:m1:D-ZZALPHA:dividend:dem-zz-sept");
    const rep = doc.rows.find((x) => x.id === "b05:m2:R-ZZDELTA:dividend:rep-zz-aug");
    assert.equal(dem.value, r2(lot * rate * 200 / CFG4.league.delegates.D.pledged));
    assert.equal(dem.lot_ballot, 3, "D closed at ballot 3: its final-ballot stake is paid");
    assert.equal(rep.value, r2(lot * rate * 100 / CFG4.league.delegates.R.pledged));
    assert.equal(rep.lot_ballot, 4);
    assert.deepEqual(Object.entries(doc.final.scores).map(([m, s]) => [m, s.dividends, s.score]),
      [["m1", dem.value, r2(139.5 + dem.value)], ["m2", rep.value, r2(111 + rep.value)], ["m3", 0, 53]]);
    for (const n of [2, 3, 4]) assert.equal(existsSync(ledgerPath(n, { dir: sb.dir })), false, "31 writes only the Roll Call ledger");
  } finally {
    sb.done();
  }
});
