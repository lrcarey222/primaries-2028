/* lib/pledge.js — the Pledge Card's canonical form, commitment preimage and
   validation (docs/design.md section 5). The canonical form is the one thing the
   browser and scripts/30 must agree on byte for byte, so it is pinned exactly. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import yaml from "js-yaml";
import {
  canonicalYaml, canonicalNumber, normaliseCard, commitmentPreimage, commitBlock, revealBlock,
  parseRevealObject, parseCommitObject, validateCard, cardHints, normalisePool, submissionWindow,
  toHex, formatFavors, decimalsOf, toMicro,
} from "../../lib/pledge.js";
import { buildBallots } from "../../lib/calendar.js";
import { NA } from "../../lib/na.js";
import { loadConfigs } from "../../scripts/lib/io.js";

const CFG = loadConfigs();
const { league, scoring } = CFG;
const SALT = "0123456789abcdef0123456789abcdef";
const CARD = {
  ballot: 3,
  manager: "m4",
  bids: [{ candidate: "D-ZZALPHA", max: 24.5 }, { candidate: "R-ZZBRAVO", max: 9 }],
};
const nodeSha = (s) => createHash("sha256").update(s, "utf8").digest("hex");

/* ------------------------------------------------------------ canonical form */

test("the canonical form of the design's example card is pinned exactly", () => {
  assert.equal(
    canonicalYaml(CARD),
    [
      "ballot: 3",
      "manager: m4",
      "bids:",
      "  - candidate: D-ZZALPHA",
      "    max: 24.5",
      "  - candidate: R-ZZBRAVO",
      "    max: 9.0",
    ].join("\n"),
  );
});

test("canonicalisation round-trips through a YAML parser", () => {
  const text = canonicalYaml(CARD);
  const back = normaliseCard(yaml.load(text));
  assert.equal(back.ok, true);
  assert.equal(canonicalYaml(back.card), text);
});

test("the flow-style card in the design canonicalises to the same text", () => {
  const flow = "ballot: 3\nmanager: m4\nbids:\n  - {candidate: D-ZZALPHA, max: 24.5}\n  - {candidate: R-ZZBRAVO, max: 9.0}\n";
  assert.equal(canonicalYaml(yaml.load(flow)), canonicalYaml(CARD));
});

test("key order in the input does not matter; bid order does", () => {
  const shuffled = { bids: [{ max: 24.5, candidate: "D-ZZALPHA" }, { max: 9, candidate: "R-ZZBRAVO" }], manager: "m4", ballot: 3 };
  assert.equal(canonicalYaml(shuffled), canonicalYaml(CARD));
  const reordered = { ...CARD, bids: [...CARD.bids].reverse() };
  assert.notEqual(canonicalYaml(reordered), canonicalYaml(CARD));
});

test("numbers have one canonical spelling", () => {
  assert.equal(canonicalNumber(9), "9.0");
  assert.equal(canonicalNumber(24.5), "24.5");
  assert.equal(canonicalNumber(24.50), "24.5");
  assert.equal(canonicalNumber(0.1 + 0.2), "0.3", "float noise is rounded away");
  assert.equal(canonicalNumber(21.000000001), "21.0");
});

test("an empty card is `bids: []`, and a missing bids key means the same", () => {
  assert.equal(canonicalYaml({ ballot: 1, manager: "m2", bids: [] }), "ballot: 1\nmanager: m2\nbids: []");
  assert.equal(canonicalYaml({ ballot: 1, manager: "m2" }), "ballot: 1\nmanager: m2\nbids: []");
});

test("a delegate id YAML would misread is quoted and survives the round trip", () => {
  const text = canonicalYaml({ ballot: 1, manager: "no", bids: [] });
  assert.match(text, /manager: "no"/);
  assert.equal(yaml.load(text).manager, "no");
});

test("a card with the wrong shape has no canonical form", () => {
  assert.throws(() => canonicalYaml({ ballot: 0, manager: "m1", bids: [] }), /ballot/);
  assert.throws(() => canonicalYaml({ ballot: 1, manager: "1", bids: [] }), /manager/);
  assert.throws(() => canonicalYaml({ ballot: 1, manager: "m1", bids: [{ candidate: "zz", max: 3 }] }), /candidate/);
  assert.throws(() => canonicalYaml({ ballot: 1, manager: "m1", bids: [{ candidate: "D-ZZALPHA", max: -1 }] }), /max/);
  assert.throws(() => canonicalYaml({ ballot: 1, manager: "m1", bids: [], note: "x" }), /unknown key/);
  assert.throws(() => canonicalYaml({ ballot: 1, manager: "m1", bids: [{ candidate: "D-ZZALPHA", max: 3, rank: 1 }] }), /unknown key/);
});

/* ------------------------------------------------------------ commitment */

test("the preimage is canonicalYaml + newline + salt", () => {
  assert.equal(commitmentPreimage(CARD, SALT), `${canonicalYaml(CARD)}\n${SALT}`);
  assert.throws(() => commitmentPreimage(CARD, "short"), /salt/);
  assert.throws(() => commitmentPreimage(CARD, SALT.toUpperCase()), /salt/);
});

test("NODE CRYPTO AND WEB CRYPTO GIVE THE SAME COMMITMENT for the same preimage", async () => {
  const preimage = commitmentPreimage(CARD, SALT);
  const web = toHex(await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(preimage)));
  assert.equal(web, nodeSha(preimage));
  assert.match(web, /^[0-9a-f]{64}$/);
  // Non-ASCII safety: the Favor sign is not in a card, but UTF-8 must agree anyway.
  const odd = "ƒ22.0 ballot";
  assert.equal(toHex(await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(odd))), nodeSha(odd));
});

test("the reveal block parses back to the same card and salt, and hashes to the commitment", () => {
  const block = revealBlock(CARD, SALT, "keep private until the commit deadline");
  const parsed = parseRevealObject(yaml.load(block));
  assert.equal(parsed.ok, true);
  assert.equal(parsed.salt, SALT);
  assert.equal(canonicalYaml(parsed.card), canonicalYaml(CARD));
  assert.equal(nodeSha(commitmentPreimage(parsed.card, parsed.salt)), nodeSha(commitmentPreimage(CARD, SALT)));
});

test("the commitment block parses back", () => {
  const commitment = nodeSha(commitmentPreimage(CARD, SALT));
  const parsed = parseCommitObject(yaml.load(commitBlock({ ballot: 3, manager: "m4", commitment, note: "post me" })));
  assert.deepEqual(parsed, { ok: true, ballot: 3, manager: "m4", commitment, errors: [] });
  assert.throws(() => commitBlock({ ballot: 3, manager: "m4", commitment: "abc" }), /commitment/);
  assert.equal(parseCommitObject({ ballot: 3, manager: "m4", commitment: "xyz" }).ok, false);
});

test("file metadata is ignored when rebuilding the card, but unknown keys are not", () => {
  const file = { ...yaml.load(revealBlock(CARD, SALT)), revealed_at: "2026-12-14T09:00", source: "issue #3" };
  assert.equal(parseRevealObject(file).ok, true);
  assert.equal(parseRevealObject({ ...file, extra: 1 }).ok, false);
  assert.equal(parseRevealObject({ ...file, salt: undefined }).ok, false);
});

/* ------------------------------------------------------------ pool + validation */

const POOL = {
  open_parties: ["D", "R"],
  candidates: [
    { candidate: "D-ZZALPHA", p_lock: 0.221 },
    { candidate: "D-ZZCHARLIE", p_lock: 0.1, lots: 2 },
    { candidate: "R-ZZBRAVO", p_lock: 0.09 },
    { candidate: "R-ZZDELTA", p_lock: 0.3, eligible: false },
  ],
};

test("the pool normalises into candidates and lots, with reserves from lot_contracts x p", () => {
  const p = normalisePool(POOL, CFG);
  assert.deepEqual(p.candidates.map((c) => c.candidate), ["D-ZZALPHA", "D-ZZCHARLIE", "R-ZZBRAVO"]);
  assert.equal(p.candidates[0].reserve, 22.1);
  assert.deepEqual(p.lots.map((l) => l.lot_id), ["D-ZZALPHA", "D-ZZCHARLIE#1", "D-ZZCHARLIE#2", "R-ZZBRAVO"]);
  assert.deepEqual(p.openParties, ["D", "R"]);
  // Plain arrays and id-keyed maps are accepted too; open parties default to those present.
  assert.deepEqual(normalisePool([{ id: "R-ZZBRAVO", p: 0.5 }], CFG).openParties, ["R"]);
  assert.equal(normalisePool({ candidates: { "D-ZZALPHA": { price: 0.2 } } }, CFG).lots[0].reserve, 20);
});

test("A POOLED CANDIDATE WITH NO PRICE IS AN ERROR, never a free lot", () => {
  assert.throws(() => normalisePool([{ candidate: "D-ZZALPHA", p_lock: NA }], CFG), /no lock price/);
  assert.throws(() => normalisePool([{ candidate: "D-ZZALPHA" }], CFG), /no lock price/);
  assert.throws(() => normalisePool([{ candidate: "D-ZZALPHA", p: 0.1 }, { candidate: "D-ZZALPHA", p: 0.1 }], CFG), /twice/);
});

const ctx = { pool: POOL, ballot: 3, manager: "m4", league, scoring };

test("validation drops bad bids one by one and keeps the rest with their card rank", () => {
  const card = {
    ballot: 3, manager: "m4",
    bids: [
      { candidate: "D-ZZALPHA", max: 22.0 },   // below the 22.1 reserve
      { candidate: "D-ZZCHARLIE", max: 10.05 }, // off the 0.1 tick
      { candidate: "R-ZZDELTA", max: 40 },     // not in the pool (ineligible)
      { candidate: "R-ZZBRAVO", max: 9.0 },    // fine
      { candidate: "R-ZZBRAVO", max: 12 },     // repeat
      { candidate: "D-ZZCHARLIE", max: 11.0 }, // repeat of a dropped entry is still a repeat
    ],
  };
  const v = validateCard(card, ctx);
  assert.equal(v.ok, true);
  assert.deepEqual(v.bids.map((b) => [b.rank, b.candidate, b.max]), [[4, "R-ZZBRAVO", 9]]);
  assert.deepEqual(v.dropped.map((d) => d.rank), [1, 2, 3, 5, 6]);
  assert.match(v.dropped[0].reason, /below the reserve ƒ22\.1/);
  assert.match(v.dropped[1].reason, /tick/);
  assert.match(v.dropped[2].reason, /not in this ballot's pool/);
});

test("a bid exactly at reserve is valid", () => {
  const v = validateCard({ ballot: 3, manager: "m4", bids: [{ candidate: "D-ZZALPHA", max: 22.1 }] }, ctx);
  assert.equal(v.bids.length, 1);
});

test("a card for another ballot or another delegate is unusable as a whole", () => {
  assert.equal(validateCard({ ...CARD, ballot: 2 }, ctx).ok, false);
  assert.equal(validateCard({ ...CARD, manager: "m5" }, ctx).ok, false);
});

test("entries beyond cards.max_bids are dropped, keeping the top preferences", () => {
  const n = league.cards.max_bids;
  const bids = Array.from({ length: n + 2 }, () => ({ candidate: "R-ZZBRAVO", max: 9 }));
  bids[0] = { candidate: "D-ZZALPHA", max: 23 };
  const v = validateCard({ ballot: 3, manager: "m4", bids }, ctx);
  assert.equal(v.dropped.filter((d) => /beyond/.test(d.reason)).length, 2);
});

test("hints flag a missing party, too few entries and an unaffordable card", () => {
  const msgs = (card, wealth) => cardHints(card, { pool: POOL, wealth, league, scoring }).map((h) => h.message).join(" | ");
  const onlyD = { ballot: 3, manager: "m4", bids: [{ candidate: "D-ZZALPHA", max: 23 }] };
  assert.match(msgs(onlyD, 60), /List at least 1 R candidate/);
  assert.match(msgs(onlyD, 60), /List at least 2 candidates/);
  const both = { ballot: 3, manager: "m4", bids: [{ candidate: "D-ZZALPHA", max: 23 }, { candidate: "R-ZZBRAVO", max: 9 }] };
  assert.equal(msgs(both, 60), "");
  assert.match(msgs(both, 20), /cheapest legal set from your card costs ƒ31\.1/);
  assert.match(msgs(both, 20), /D-ZZALPHA bid is above your wealth/);
  assert.match(msgs({ ballot: 3, manager: "m4", bids: [] }, 60), /empty card/);
  assert.doesNotThrow(() => msgs(both, NA), "an NA wealth skips the affordability hints");
});

/* ------------------------------------------------------------ windows */

const ballots = buildBallots(league.calendar);
const b1 = ballots[0];

test("commitments are accepted from the lock until the commit deadline", () => {
  assert.equal(submissionWindow("commit", b1, b1.locks_at).ok, true);
  assert.equal(submissionWindow("commit", b1, "2026-12-13T20:59").ok, true);
  assert.match(submissionWindow("commit", b1, b1.commit_deadline).reason, /late/);
  assert.match(submissionWindow("commit", b1, "2026-12-11T12:00").reason, /not locked yet/);
});

test("reveals are accepted from the commit deadline until the reveal deadline, never early", () => {
  assert.match(submissionWindow("reveal", b1, "2026-12-13T20:59").reason, /keep it private/);
  assert.equal(submissionWindow("reveal", b1, b1.commit_deadline).ok, true);
  assert.equal(submissionWindow("reveal", b1, "2026-12-14T20:59").ok, true);
  assert.match(submissionWindow("reveal", b1, b1.reveal_deadline).reason, /late/);
  assert.throws(() => submissionWindow("bribe", b1, b1.locks_at), /unknown/);
});

/* ------------------------------------------------------------ money */

test("Favors format to the tick and money converts exactly", () => {
  assert.equal(formatFavors(22, 0.1), "ƒ22.0");
  assert.equal(formatFavors(20.05, 0.1), "ƒ20.05");
  assert.equal(decimalsOf(0.1), 1);
  assert.equal(decimalsOf(1), 0);
  assert.equal(toMicro(0.1) * 3, toMicro(0.3));
});

/* ------------------------------------------------------------ delegate dividends: the hold window */

import { holdWindow, scheduledContests, dividendWindows, finalBallots, sweepLine, sweepPayout, groupThousands, votingEnded } from "../../lib/hold_window.js";
import { holdingBallot } from "../../lib/dividends.js";

// A fictional four-ballot season and contest calendar (labels are made up).
const HW_BALLOTS = [
  { ballot: 1, lock_date: "2028-01-07" },
  { ballot: 2, lock_date: "2028-02-04" },
  { ballot: 3, lock_date: "2028-03-03" },
  { ballot: 4, lock_date: "2028-05-19" },
];
const HW_EVENTS = [
  { id: "zz_early", label: "Democratic primary, Zed State (fictional)", kind: "contest", party: "D", date: "2028-01-07" },
  { id: "zz_d1", label: "Democratic caucuses, Zed North (fictional)", kind: "contest", party: "D", date: "2028-01-22" },
  { id: "zz_r1", label: "Republican primary, Zed South (fictional)", kind: "contest", party: "R", date: "2028-02-04" },
  { id: "zz_both", label: "Zed Tuesday (fictional)", kind: "contest", party: null, date: "2028-03-07" },
  { id: "zz_multi", label: "Republican caucuses, Zed West (fictional)", kind: "contest", party: "R", date: "2028-02-03", date_end: "2028-02-05" },
  { id: "zz_late", label: "Democratic primary, Zed East (fictional)", kind: "contest", party: "D", date: "2028-06-02" },
  { id: "zz_tbd", label: "Republican caucuses, Zed Plains (fictional)", kind: "contest", party: "R", date: null },
  { id: "zz_conv", label: "Convention (fictional)", kind: "convention", party: "D", date: "2028-03-10" },
];
const ids = (list) => list.map((e) => e.id);

test("hold window: ballot k's stakes are held over (lock k, lock k+1]; a lock-day contest belongs to the window ending that day", () => {
  assert.deepEqual(holdWindow({ ballot: 1, ballots: HW_BALLOTS, finalBallot: 4 }), { ballot: 1, from: "2028-01-07", to: "2028-02-04", to_roll_call: false });
  const d1 = scheduledContests({ ballot: 1, ballots: HW_BALLOTS, events: HW_EVENTS, party: "D", finalBallot: 4 });
  assert.deepEqual(ids(d1.contests), ["zz_d1"], "on the First Ballot's lock day pays nobody; a convention is not a contest");
  const r1 = scheduledContests({ ballot: 1, ballots: HW_BALLOTS, events: HW_EVENTS, party: "R", finalBallot: 4 });
  assert.deepEqual(ids(r1.contests), ["zz_r1"], "2028-02-04 is lock 2's day: it belongs to ballot 1's window");
  assert.deepEqual(ids(r1.undated), ["zz_tbd"]);
  const r2 = scheduledContests({ ballot: 2, ballots: HW_BALLOTS, events: HW_EVENTS, party: "R", finalBallot: 4 });
  assert.deepEqual(ids(r2.contests), ["zz_multi"], "a multi-day contest counts on the day voting ended");
  for (const party of ["D", "R"]) {
    assert.deepEqual(ids(scheduledContests({ ballot: 3, ballots: HW_BALLOTS, events: HW_EVENTS, party, finalBallot: 4 }).contests), ["zz_both"], `party null is ${party}'s contest too`);
  }
  assert.equal(votingEnded(HW_EVENTS[4]), "2028-02-05");
});

test("hold window: a party's final ballot is held to The Roll Call, early close included", () => {
  const last = scheduledContests({ ballot: 4, ballots: HW_BALLOTS, events: HW_EVENTS, party: "D", finalBallot: 4 });
  assert.equal(last.window.to_roll_call, true);
  assert.equal(last.window.to, null);
  assert.deepEqual(ids(last.contests), ["zz_late"]);
  // The lock marked D final at ballot 2 (presumptive): every later D contest pays ballot 2's stakes.
  const finals = finalBallots({ ballot: 2, parties: ["D", "R"], lastBallot: { D: 4, R: 4 }, partyStatus: { D: { status: "final" }, R: { status: "open" } } });
  assert.deepEqual(finals, { D: 2, R: 4 });
  const w = dividendWindows({ ballot: 2, ballots: HW_BALLOTS, events: HW_EVENTS, parties: ["D", "R"], lastBallot: { D: 4, R: 4 }, partyStatus: { D: { status: "final" } } });
  assert.equal(w.D.window.to_roll_call, true);
  assert.deepEqual(ids(w.D.contests), ["zz_both", "zz_late"]);
  assert.equal(w.R.window.to_roll_call, false);
  assert.deepEqual(ids(w.R.contests), ["zz_multi"]);
});

test("hold window agrees with the scorer's holdingBallot for every dated contest and ballot", () => {
  for (const party of ["D", "R"]) {
    const closes = { [party]: { ballot: 4 } };
    for (const e of HW_EVENTS.filter((x) => x.kind === "contest" && votingEnded(x) && (x.party === null || x.party === party))) {
      const k = holdingBallot({ date: votingEnded(e), party, calendar: HW_BALLOTS, closes });
      for (const b of HW_BALLOTS) {
        const listed = ids(scheduledContests({ ballot: b.ballot, ballots: HW_BALLOTS, events: HW_EVENTS, party, finalBallot: 4 }).contests).includes(e.id);
        assert.equal(listed, k === b.ballot, `${e.id} ballot ${b.ballot}`);
      }
    }
  }
});

test("the sweep line is computed from config, never hardcoded", () => {
  const fake = (payout) => ({
    league: { parties: ["D", "R"], delegates: { D: { pledged: 1000 }, R: { pledged: 400 } } },
    scoring: { auction: { lot_contracts: 100, bid_tick: 0.1 }, results: { delegate_payout: payout } },
  });
  assert.equal(sweepLine(fake(0.5)), "A sweep of every pledged delegate pays ƒ50.0 per stake; each contest pays its share (delegates won ÷ pledged: D 1,000, R 400).");
  assert.match(sweepLine(fake(0.25)), /pays ƒ25\.0 per stake/);
  assert.equal(sweepPayout(scoring), scoring.auction.lot_contracts * scoring.results.delegate_payout);
  assert.ok(sweepLine(CFG).includes(formatFavors(sweepPayout(scoring), scoring.auction.bid_tick)));
  assert.equal(groupThousands(3949), "3,949");
  assert.equal(groupThousands(400), "400");
});

/* ------------------------------------------------------------ the early-state bonus on the Pledge Card */

import { EARLY_STATE_LABEL, EARLY_BONUS_NAME, earlyBonusOn, earlySweepPhrase, earlyBonusLine, dividendCapLine } from "../../lib/early_state.js";
import { earlySweepPayout } from "../../lib/hold_window.js";

test("the early-state bonus line is computed from config, never hardcoded", () => {
  const fake = (bonus, payout = 0.5) => ({
    league: { parties: ["D", "R"], delegates: { D: { pledged: 1000 }, R: { pledged: 400 } } },
    scoring: { auction: { lot_contracts: 100, bid_tick: 0.1 }, results: { delegate_payout: payout, ...(bonus === undefined ? {} : { early_state_bonus: bonus }) } },
  });
  assert.equal(EARLY_STATE_LABEL, "Early state");
  assert.equal(EARLY_BONUS_NAME, "Early-state bonus");
  assert.equal(earlySweepPhrase(fake(0.05).scoring), "sweeping an early state pays ƒ5.0 per stake");
  assert.equal(earlySweepPhrase(fake(0.1).scoring), "sweeping an early state pays ƒ10.0 per stake");
  assert.match(earlyBonusLine(fake(0.05)), /^Early-state bonus: .*that contest's own delegates .*sweeping an early state pays ƒ5\.0 per stake, whatever its size\.$/);
  assert.equal(dividendCapLine(fake(0.05)), "Delegate dividends pay at most ƒ50.0 per stake over the season, plus ƒ5.0 per early contest swept.");
  assert.equal(dividendCapLine(fake(0.02, 0.25)), "Delegate dividends pay at most ƒ25.0 per stake over the season, plus ƒ2.0 per early contest swept.");
  // No bonus configured (or zero): no bonus sentence, and the cap has no early clause.
  for (const off of [undefined, 0]) {
    assert.equal(earlyBonusOn(fake(off).scoring), false);
    assert.equal(earlyBonusLine(fake(off)), "");
    assert.equal(dividendCapLine(fake(off)), "Delegate dividends pay at most ƒ50.0 per stake over the season.");
  }
  // The real config.
  const sweep = formatFavors(earlySweepPayout(scoring), scoring.auction.bid_tick);
  assert.ok(earlyBonusLine(CFG).includes(`sweeping an early state pays ${sweep} per stake`));
  assert.ok(dividendCapLine(CFG).endsWith(`plus ${sweep} per early contest swept.`));
});

test("hold window: an early contest is marked, and one decided before sealing keeps its 'already decided' flag", () => {
  const events = [
    { id: "zz_first", label: "Democratic primary, Zed First (fictional)", kind: "contest", party: "D", date: "2028-02-05", early: true },
    { id: "zz_second", label: "Democratic primary, Zed Second (fictional)", kind: "contest", party: "D", date: "2028-02-20", early: true },
    { id: "zz_plain", label: "Democratic primary, Zed Plain (fictional)", kind: "contest", party: "D", date: "2028-02-25" },
  ];
  // Ballot 2 locks 2028-02-04 and its cards are sealed by 2028-02-06.
  const ballots = HW_BALLOTS.map((b) => (b.ballot === 2 ? { ...b, commit_deadline: "2028-02-06T21:00" } : b));
  const w = scheduledContests({ ballot: 2, ballots, events, party: "D", finalBallot: 4 });
  assert.deepEqual(w.contests.map((e) => [e.id, e.early, e.decided]), [
    ["zz_first", true, true],
    ["zz_second", true, false],
    ["zz_plain", false, false],
  ]);
});

test("the Pledge Card's demo ballot holds Democratic early states on the configured calendar", async () => {
  const { DEMO } = await import("../../pledge/demo-data.js");
  const { buildEvents, lastBallotByParty } = await import("../../lib/calendar.js");
  const ballots = buildBallots(league.calendar);
  const w = dividendWindows({ ballot: DEMO.ballot, ballots, events: buildEvents(league.calendar), parties: DEMO.open_parties, lastBallot: lastBallotByParty(ballots, DEMO.open_parties) });
  assert.ok(w.D.contests.some((e) => e.early), "the demo shows the Early state placard");
  assert.ok(earlyBonusOn(scoring), "and config pays the bonus, so the panel states it");
  // An early contest with no date yet is listed as undated and keeps its flag,
  // so the panel can still mark it (pledge.js renderDividends()).
  const configured = buildEvents(league.calendar).filter((e) => e.kind === "contest" && e.early === true && !e.date && DEMO.open_parties.includes(e.party));
  for (const e of configured) {
    assert.ok(w[e.party]?.undated.some((x) => x.id === e.id && x.early === true), `${e.id}: undated, still flagged early`);
  }
});
