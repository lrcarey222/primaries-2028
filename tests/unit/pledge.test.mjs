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
