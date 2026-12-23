/* My Team (team/, replacing the Pledge Card) — docs/design.md sections 6, 8,
   9, 15 and 16: its logic (team/model.js, on the scorer's own lib/waivers.js,
   lib/trades.js, lib/rosters.js and lib/auction_draft.js), the auction-format
   rules it shows (rosters of up to roster.max with each party and no slots,
   FAAB = the draft money not spent, each free agent's minimum bid, a claim
   below it refused, a drop required at a full roster, uneven trades), its
   Firebase client (team/firebase.js, against a fake fetch: no live request),
   its page, and its demo data. Fictional ZZ ids only. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import yaml from "js-yaml";
import { paths, loadConfigs } from "../../scripts/lib/io.js";
import { findCandidateIds, findPercentLiterals, stripComments } from "./scan-helpers.mjs";
import { buildWeeks, draftWindow } from "../../lib/calendar.js";
import { parseClaims, canonicalClaims } from "../../lib/waivers.js";
import { parseTerms, canonicalTerms } from "../../lib/trades.js";
import { rosterLegal, rosterRules } from "../../lib/rosters.js";
import { minBid, bidRules } from "../../lib/auction_draft.js";
import {
  windowAt, rostersOf, faabOf, minBidOf, minBidsOf, candidateIndex, freeAgents, teamView, scoringLine, rosterLine, rosterRuleText,
  minBidLine, waiverLine, houseRuleLine, buildClaims, readCanonicalClaims, onFileStatus, newTradeId, buildOffer,
  readCanonicalTerms, offerState, describeTerms, val,
} from "../../team/model.js";
import {
  createFirebaseClient, memoryStorage, teamPaths, weekKey, allowedHosts, signInLinkCode, withoutSignInParams,
  SERVER_TIMESTAMP, STORAGE_KEYS, AUTH_HOST, TOKEN_HOST, NAME_MAX_LENGTH,
} from "../../team/firebase.js";
import { movePaths } from "../../scripts/lib/firebase.js";
import * as rules from "../../lib/firebase_rules.js";
import { DEMO } from "../../team/demo-data.js";

const CFG = loadConfigs();
const CONFIG = { league: CFG.league, scoring: CFG.scoring, firebase: CFG.firebase, season: { timezone: CFG.league.calendar.timezone, weeks: buildWeeks(CFG.league.calendar), draft: draftWindow(CFG.league.calendar) } };
const read = (p) => readFileSync(join(paths.root, p), "utf8");
const TEAM_FILES = readdirSync(paths.from("team")).map((f) => `team/${f}`);
const RULES = rosterRules(CFG.league);
const MAX = RULES.max;
const BID = bidRules(CFG.scoring);

/* A small league in generated/state.js and generated/pool.js shapes. No
   slots; m1 has room, m2's roster is FULL (roster.max candidates), m3 has none
   yet. Free agents: D-ZZFOXTROT, D-ZZHOTEL (a long shot at the minimum-bid
   floor), R-ZZFOXTROT (with a sealed min_bid in the pool). */
const NAMES = ["ALPHA", "BRAVO", "CHARLIE", "DELTA", "ECHO", "FOXTROT", "GOLF", "HOTEL", "INDIA", "JULIET", "KILO", "LIMA", "MIKE", "NOVEMBER", "OSCAR", "PAPA"];
const FULL = [...NAMES.slice(0, MAX - 1).map((n) => `D-ZZ${n}2`), "R-ZZCHARLIE"];
const STATE = {
  week: 3,
  teams: [
    { id: "m1", name: "Team One", faab: 40, totals: { total: 5.2 }, record: { w: 1, l: 1, t: 0 }, rank: 1, roster: [
      { candidate: "D-ZZALPHA", party: "D", price: 0.3, week_points: 1.2, since_week: 1, via: "draft" },
      { candidate: "R-ZZALPHA", party: "R", price: 0.25, week_points: 0, since_week: 1, via: "draft" },
      { candidate: "D-ZZCHARLIE", party: "D", price: 0.05, week_points: 0.1, since_week: 1, via: "draft" },
      { candidate: "R-ZZBRAVO", party: "R", price: { __na: true }, week_points: null, since_week: 2, via: "waiver" },
    ] },
    { id: "m2", name: "Team Two", faab: 100, totals: { total: -1 }, record: { w: 1, l: 1, t: 0 }, rank: 2, roster: FULL.map((candidate) => ({ candidate, party: candidate.slice(0, 1), price: 0.01 })) },
    { id: "m3", name: "Team Three", faab: 7, roster: [] },
  ],
  matchups: { current: { k: 3, pairs: [["m1", "m2"]], bye: "m3" }, median: "median" },
};
const POOL = { week: 2, candidates: [
  { id: "D-ZZALPHA", party: "D", label: "Zara Alpha", p: 0.3, eligible: true, team: "m1", free_agent: false },
  { id: "D-ZZCHARLIE", party: "D", label: "Zoe Charlie", p: 0.05, eligible: true, team: "m1", free_agent: false },
  { id: "R-ZZALPHA", party: "R", label: "Zeke Alpha", p: 0.25, eligible: true, team: "m1", free_agent: false },
  ...FULL.map((id) => ({ id, party: id.slice(0, 1), label: id, p: 0.01, eligible: true, team: "m2", free_agent: false })),
  { id: "D-ZZFOXTROT", party: "D", label: "Zia Foxtrot", p: 0.123, eligible: true, team: null, free_agent: true },
  { id: "D-ZZHOTEL", party: "D", label: "Zed Hotel", p: 0.002, eligible: true, team: null, free_agent: true },
  { id: "R-ZZFOXTROT", party: "R", label: "Zeke Foxtrot", p: 0.09, min_bid: 11, eligible: true, team: null, free_agent: true },
  { id: "R-ZZGOLF", party: "R", label: "Zola Golf", p: null, eligible: false, team: null, free_agent: false },
] };
const MINS = minBidsOf(POOL, CONFIG);

/* ------------------------------------------------------------ the window */

test("windowAt: claims and trades open from the lock to the claim deadline; sign-up only before its deadline", () => {
  const w = windowAt(CONFIG.season, "2027-01-12T12:00");
  assert.equal(w.phase, "claiming");
  assert.equal(w.k, 1);
  assert.equal(w.claimsOpen, true);
  assert.equal(w.tradesOpen, true);
  assert.equal(w.closesAt, CONFIG.season.weeks[1].claim_deadline);
  assert.equal(w.signupOpen, false);
  const shut = windowAt(CONFIG.season, "2027-01-15T21:00");
  assert.equal(shut.phase, "locked");
  assert.equal(shut.claimsOpen, false);
  const pre = windowAt(CONFIG.season, "2026-12-04T12:00");
  assert.equal(pre.phase, "pre_season");
  assert.equal(pre.claimsOpen, false);
  assert.equal(pre.signupOpen, true);
  assert.equal(windowAt(CONFIG.season, "2027-01-03T12:00").claimsOpen, false, "draft week: lock 0 runs no transactions");
  const late = CONFIG.season.weeks.find((x) => x.k >= 1 && !x.trades_open);
  const after = windowAt(CONFIG.season, `${late.opens_at.slice(0, "YYYY-MM-DD".length)}T12:00`);
  assert.equal(after.claimsOpen, true);
  assert.equal(after.tradesOpen, false, "after the trade deadline claims go on, trades stop");
  assert.match(after.tradeReason, /trade deadline/);
});

/* ------------------------------------------------------------ the league as My Team sees it */

test("rosters, balances, the candidate index, free agents with their minimum bids, and one team's view (no slots)", () => {
  assert.deepEqual(rostersOf(STATE).m1, ["D-ZZALPHA", "R-ZZALPHA", "D-ZZCHARLIE", "R-ZZBRAVO"], "roster order as listed");
  assert.deepEqual(faabOf(STATE), { m1: 40, m2: 100, m3: 7 });
  const idx = candidateIndex(POOL, STATE, CONFIG);
  assert.equal(idx.get("D-ZZALPHA").label, "Zara Alpha");
  assert.equal(idx.get("R-ZZBRAVO").p, null, "NA stays missing, never 0");
  assert.deepEqual(freeAgents(POOL, STATE, CONFIG).map((c) => [c.id, c.min_bid]), [
    ["D-ZZFOXTROT", minBid(0.123, BID)], ["D-ZZHOTEL", CFG.scoring.draft.min_bid_floor], ["R-ZZFOXTROT", 11],
  ], "eligible and unrostered only, by party then price; the sealed min_bid wins over the price");
  const v = teamView(STATE, "m1", idx, RULES);
  assert.equal(v.faab, 40);
  assert.equal(v.opponent, "m2");
  assert.equal(v.count, 4);
  assert.equal(v.full, false);
  assert.deepEqual(v.lacks, []);
  assert.deepEqual(v.roster.map((r) => r.candidate), rostersOf(STATE).m1);
  assert.ok(v.roster.every((r) => !("slot" in r)), "no slots");
  assert.equal(v.roster[3].price, null);
  assert.equal(teamView(STATE, "m2", idx, RULES).full, true, `roster.max (${MAX}) candidates is full`);
  assert.deepEqual(teamView(STATE, "m3", idx, RULES).lacks, CFG.league.parties, "an empty roster lacks every party");
  assert.equal(teamView(STATE, "m3").opponent, "median", "the bye meets the league median");
  assert.equal(teamView(STATE, "m9"), null);
  assert.equal(val({ __na: true }), null);
  assert.equal(val(0), 0);
});

test("the minimum bid: the sealed min_bid, else max(floor, ceil(0.75 x price x budget)) from config; none without a price", () => {
  assert.equal(minBidOf({ p: 0.123 }, CONFIG), 10, "0.123 x 0.75 x $100 = $9.225, rounded up");
  assert.equal(minBidOf({ p: 0.2 }, CONFIG), 15, "a 20% free agent: $15 (the Chair, 2026-12-08)");
  assert.equal(minBidOf({ p: 0.216 }, CONFIG), 17);
  assert.equal(minBidOf({ p: 0.12 }, CONFIG), minBid(0.12, BID), "the price grid: no float dust adds a dollar");
  assert.equal(minBidOf({ p: 0.0001 }, CONFIG), CFG.scoring.draft.min_bid_floor);
  assert.equal(minBidOf({ p: 0.5, min_bid: 7 }, CONFIG), 7, "a sealed min_bid wins");
  assert.equal(minBidOf({ p: null }, CONFIG), null);
  assert.equal(minBidOf({ p: { __na: true } }, CONFIG), null);
  const other = structuredClone(CONFIG);
  other.scoring.draft.budget = 250;
  other.scoring.draft.min_bid_floor = 3;
  assert.equal(minBidOf({ p: 0.123 }, other), 24, "the budget comes from config: 0.123 x 0.75 x $250 = $23.06");
  other.scoring.draft.min_bid_fraction = 1;
  assert.equal(minBidOf({ p: 0.123 }, other), 31, "and the fraction: 0.123 x $250 = $30.75");
  assert.equal(minBidOf({ p: 0.001 }, other), 3, "the floor comes from config");
  assert.equal(MINS["R-ZZGOLF"], undefined, "no price, no minimum bid");
});

test("every number My Team states comes from config", () => {
  assert.ok(scoringLine(CONFIG).includes("every cent is 100 points"), "10,000 x the price change, in whole points");
  assert.ok(rosterLine(CONFIG).includes(`up to ${MAX} candidates`));
  assert.match(rosterLine(CONFIG), /no slots/);
  assert.ok(waiverLine(CONFIG).includes(`At most ${CFG.scoring.waivers.max_claims} claims`));
  assert.ok(waiverLine(CONFIG).includes(`already holds ${MAX}`));
  assert.match(waiverLine(CONFIG), /draft money your team did not spend/);
  assert.ok(minBidLine(CONFIG).includes(`75% of its price × $${CFG.scoring.draft.budget}`));
  assert.ok(minBidLine(CONFIG).includes(`never below $${CFG.scoring.draft.min_bid_floor}`));
  const other = structuredClone(CONFIG);
  other.scoring.waivers.max_claims = 3;
  other.scoring.h2h.win_bonus = 360;
  other.scoring.market.window_days = 5;
  other.scoring.draft.budget = 250;
  other.league.roster.max = 6;
  other.league.roster.min_per_party = 2;
  assert.match(waiverLine(other), /\$250, rounded up.*At most 3 claims.*already holds 6/);
  assert.match(scoringLine(other), /adds 360\./);
  assert.match(scoringLine(CONFIG), /adds 260\./, "the configured bonus, whole points");
  assert.equal(rosterRuleText(other), "up to 6 candidates, with at least 2 Democrats and 2 Republicans");
  assert.equal(rosterRuleText(CONFIG), `up to ${MAX} candidates, with at least ${RULES.min_per_party} Democrat${RULES.min_per_party === 1 ? "" : "s"} and ${RULES.min_per_party} Republican${RULES.min_per_party === 1 ? "" : "s"}`);
  assert.match(houseRuleLine(CONFIG), new RegExp(`do not trade on Polymarket.*a free agent's minimum bid.*a ${CFG.scoring.market.window_days}-day trimmed mean`));
  assert.match(houseRuleLine(other), /a 5-day trimmed mean/);
  assert.doesNotMatch([rosterLine(CONFIG), waiverLine(CONFIG), houseRuleLine(CONFIG)].join(" "), /FLEX|slot swap|party-slot floor/);
});

/* ------------------------------------------------------------ waiver claims */

test("buildClaims: the editor rows become the canonical claim list the scorer reads; a drop is optional while there is room", () => {
  const r = buildClaims({
    week: 3, team: "m1", roster: rostersOf(STATE).m1, balance: 40, config: CONFIG, minBids: MINS,
    rows: [{ add: "D-ZZFOXTROT", drop: "D-ZZCHARLIE", bid: String(MINS["D-ZZFOXTROT"]) }, { add: "R-ZZFOXTROT", drop: "", bid: 12 }],
  });
  assert.equal(r.ok, true, r.errors.join("; "));
  assert.deepEqual(r.warnings, []);
  assert.deepEqual(r.doc.claims.map((c) => [c.add, c.drop, c.bid, c.priority]), [["D-ZZFOXTROT", "D-ZZCHARLIE", MINS["D-ZZFOXTROT"], 1], ["R-ZZFOXTROT", null, 12, 2]]);
  assert.deepEqual(r.mins, [MINS["D-ZZFOXTROT"], 11], "each row's minimum bid at the last lock");
  assert.match(r.text, /drop: null, bid: 12/, "no drop is written as null");
  assert.equal(r.text, canonicalClaims(parseClaims(yaml.load(r.text)).doc), "the text round-trips through js-yaml and the scorer's parser");
  assert.deepEqual(readCanonicalClaims(r.text), { week: 3, team: "m1", claims: r.doc.claims }, "drop: null reads back as null");
  assert.equal(readCanonicalClaims("not: a claim list"), null);
  assert.equal(readCanonicalClaims("week: 3\nteam: m1\nclaims:"), null);
  assert.deepEqual(readCanonicalClaims(buildClaims({ week: 3, team: "m1", rows: [], roster: [], config: CONFIG }).text), { week: 3, team: "m1", claims: [] }, "no claims is a list too");
});

test("buildClaims WARNS (does not refuse) about a bid below the add's minimum bid at the last lock: the run decides on the processing lock's min_bid", () => {
  const base = { week: 3, team: "m1", roster: rostersOf(STATE).m1, balance: 40, config: CONFIG, minBids: MINS };
  const min = MINS["D-ZZFOXTROT"];
  const low = buildClaims({ ...base, rows: [{ add: "D-ZZFOXTROT", drop: "", bid: min - 1 }] });
  assert.equal(low.ok, true, "the price may fall by the lock that processes it");
  assert.deepEqual(low.errors, []);
  assert.match(low.warnings.join("\n"), new RegExp(`claim 1 \\(add D-ZZFOXTROT\\): bid \\$${min - 1} is below D-ZZFOXTROT's minimum bid at the last lock \\(\\$${min}\\); it fails unless their price falls by this lock`));
  assert.equal(low.warnings.filter((w) => /minimum bid at the last lock/.test(w)).length, 1, "said once");
  const at = buildClaims({ ...base, rows: [{ add: "D-ZZFOXTROT", drop: "", bid: min }] });
  assert.deepEqual([at.ok, at.warnings.filter((w) => /minimum bid/.test(w))], [true, []], "the minimum itself is fine");
  assert.match(buildClaims({ ...base, rows: [{ add: "R-ZZFOXTROT", drop: "", bid: 10 }] }).warnings.join(), /below R-ZZFOXTROT's minimum bid at the last lock \(\$11\)/, "the sealed min_bid (11) applies");
  assert.match(buildClaims({ ...base, minBids: null, rows: [{ add: "D-ZZFOXTROT", drop: "", bid: 0 }] }).errors.join(), /below the lowest minimum bid, \$1/, "without a lock the floor still applies");
  assert.equal(buildClaims({ ...base, minBids: null, rows: [{ add: "D-ZZFOXTROT", drop: "", bid: CFG.scoring.draft.min_bid_floor }] }).ok, true);
});

test("buildClaims WARNS about a claim with no drop when the roster is full (a trade processed first may free a place), and about a drop that leaves a party empty", () => {
  const full = { week: 3, team: "m2", roster: rostersOf(STATE).m2, balance: 100, config: CONFIG, minBids: MINS };
  const none = buildClaims({ ...full, rows: [{ add: "D-ZZHOTEL", drop: "", bid: 1 }] });
  assert.equal(none.ok, true, "an accepted 2-for-1 trade at the same lock would leave room: the run decides");
  assert.deepEqual(none.errors, []);
  assert.equal(none.warnings.filter((w) => new RegExp(`your roster holds ${MAX}, the most allowed; the claim fails unless it names a drop`).test(w)).length, 1, "said once, as a warning");
  assert.equal(buildClaims({ ...full, rows: [{ add: "D-ZZHOTEL", drop: FULL[0], bid: 1 }] }).ok, true, "with a drop it is fine");
  const party = buildClaims({ ...full, rows: [{ add: "D-ZZHOTEL", drop: "R-ZZCHARLIE", bid: 1 }] });
  assert.equal(party.ok, true, "a trade processed first could bring a Republican in, so it only warns");
  assert.match(party.warnings.join(), /dropping R-ZZCHARLIE would leave you without a R/);
});

test("buildClaims: other problems a manager can fix, and warnings about what will fail at the lock", () => {
  const base = { week: 3, team: "m1", roster: rostersOf(STATE).m1, balance: 40, config: CONFIG, minBids: MINS };
  const ok = MINS["D-ZZFOXTROT"];
  assert.match(buildClaims({ ...base, rows: [{ add: "D-ZZFOXTROT", drop: "", bid: "1.5" }] }).errors.join(), /bid must be a whole number/);
  assert.match(buildClaims({ ...base, rows: [{ add: "D-ZZFOXTROT", drop: "D-ZZDELTA", bid: ok }] }).errors.join(), /not on your roster/);
  assert.match(buildClaims({ ...base, rows: [{ add: "D-ZZALPHA", drop: "", bid: ok }] }).errors.join(), /already on your roster/);
  const rich = buildClaims({ ...base, rows: [{ add: "D-ZZFOXTROT", drop: "", bid: 41 }] });
  assert.equal(rich.ok, true, "a bid above the balance is allowed: trades can raise a balance");
  assert.match(rich.warnings.join(), /above your current balance \$40/);
  const many = Array.from({ length: CFG.scoring.waivers.max_claims + 1 }, (_, i) => ({ add: "D-ZZHOTEL", drop: i % 2 ? "D-ZZCHARLIE" : "", bid: 1 + i }));
  assert.match(buildClaims({ ...base, rows: many }).errors.join(), new RegExp(`at most ${CFG.scoring.waivers.max_claims} per week`));
});

test("onFileStatus: nothing on file, on file and matching, on file but different", () => {
  const r = buildClaims({ week: 3, team: "m1", roster: rostersOf(STATE).m1, config: CONFIG, rows: [{ add: "D-ZZFOXTROT", drop: "D-ZZCHARLIE", bid: 20 }] });
  assert.equal(onFileStatus(null, r.text), "none");
  assert.equal(onFileStatus({ team: "m1", claims: r.text, at: 1 }, r.text), "match");
  assert.equal(onFileStatus({ team: "m1", claims: r.text.replace("bid: 20", "bid: 21"), at: 1 }, r.text), "differs");
});

/* ------------------------------------------------------------ trades */

test("buildOffer: canonical terms the scorer reads; uneven counts are fine while both rosters stay legal", () => {
  const lock = CONFIG.season.weeks.find((w) => w.k === 3);
  const id = newTradeId("m1", new Uint8Array([0x0a, 0xb0, 0x0c, 0xd1]));
  assert.equal(id, "m1-0ab00cd1");
  const ctx = { id, week: 3, from: "m1", to: "m2", rosters: rostersOf(STATE), faab: faabOf(STATE), config: CONFIG, lock };
  const ok = buildOffer({ ...ctx, give: ["R-ZZBRAVO"], get: [FULL[0]], getFaab: "5" });
  assert.equal(ok.ok, true, ok.errors.join("; "));
  assert.equal(ok.text, canonicalTerms(parseTerms(yaml.load(ok.text)).terms), "round-trips through js-yaml and the scorer's parser");
  assert.deepEqual(readCanonicalTerms(ok.text), ok.terms);
  assert.match(describeTerms(ok.terms, { teamName: (t) => `Team ${t}` }), new RegExp(`^Team m1 gives R-ZZBRAVO \\(R\\) · Team m2 gives ${FULL[0]} \\(D\\) \\+ \\$5$`));
  const twoForOne = buildOffer({ ...ctx, give: ["R-ZZBRAVO"], get: [FULL[0], FULL[1]] });
  assert.equal(twoForOne.ok, true, `two for one: m1 goes to 5, m2 to ${MAX - 1}`);
  assert.match(buildOffer({ ...ctx, give: ["R-ZZBRAVO", "D-ZZCHARLIE"], get: [FULL[0]] }).errors.join(), new RegExp(`m2 would hold ${MAX + 1} candidates; a roster holds at most ${MAX}`));
  assert.match(buildOffer({ ...ctx, give: ["R-ZZALPHA", "R-ZZBRAVO"], get: [FULL[0], FULL[1]] }).errors.join(), /m1 would be left without a R/);
  assert.match(buildOffer({ ...ctx, give: ["R-ZZBRAVO"], get: [] }).errors.join(), /each side gives something/, "a candidate for nothing");
  // A candidate for FAAB only (the Chair, 2026-12-08): m1 pays $5 for m2's candidate.
  const cash = buildOffer({ ...ctx, give: [], get: [FULL[0]], giveFaab: "5" });
  assert.equal(cash.ok, true, cash.errors.join("; "));
  assert.deepEqual(cash.terms.from_gives, { candidates: [], faab: 5 });
  assert.deepEqual(readCanonicalTerms(cash.text), cash.terms, "an empty candidate list round-trips");
  assert.match(describeTerms(cash.terms, { teamName: (t) => `Team ${t}` }), new RegExp(`^Team m1 gives \\$5 · Team m2 gives ${FULL[0]} \\(D\\)$`));
  assert.match(buildOffer({ ...ctx, give: [], get: [], giveFaab: "5", getFaab: "3" }).errors.join(), /at least one candidate/, "FAAB for FAAB");
  // m2 is full: it cannot take a candidate for cash.
  assert.match(buildOffer({ ...ctx, give: ["R-ZZBRAVO"], get: [], getFaab: "5" }).errors.join(), new RegExp(`m2 would hold ${MAX + 1} candidates`));
  assert.match(buildOffer({ ...ctx, give: ["R-ZZBRAVO"], get: [FULL[0]], giveFaab: 41 }).warnings.join(), /m1 offers \$41 but has \$40/);
  assert.match(buildOffer({ ...ctx, to: "m1", give: ["R-ZZBRAVO"], get: ["R-ZZALPHA"] }).errors.join(), /cannot trade with itself/);
  assert.match(buildOffer({ ...ctx, week: 2, give: ["R-ZZBRAVO"], get: [FULL[0]] }).errors.join(), /window open is lock 3/);
  assert.equal(readCanonicalTerms("id: x"), null);
});

test("offerState: open until accepted, withdrawn or declined", () => {
  assert.equal(offerState({ terms: "x" }, null), "open");
  assert.equal(offerState({ withdrawn_at: 1 }, null), "withdrawn");
  assert.equal(offerState({ declined_at: 1 }, null), "declined");
  assert.equal(offerState({}, { to: "m2" }), "accepted");
});

/* ------------------------------------------------------------ the Firebase client */

const FB = { enabled: true, root: "superdelegates", web: { apiKey: "zz-public-key", authDomain: "zz.example", databaseURL: "https://zz-league-default-rtdb.firebaseio.com", projectId: "zz", appId: "zz" }, auth: { method: "email_link", continue_url: null } };
const UID = "zzUidOne000000000000000000a";

/** A fake fetch: records every request and answers from `db` (path -> value). */
function fakeFetch(db = {}) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    const u = new URL(url);
    let body;
    try { body = init.body ? JSON.parse(init.body) : undefined; } catch { body = init.body; }
    calls.push({ host: u.host, path: u.pathname, method: init.method ?? "GET", body });
    const ok = (v) => ({ ok: true, status: 200, text: async () => JSON.stringify(v) });
    if (u.host === TOKEN_HOST) return ok({ id_token: "tok", refresh_token: "ref", expires_in: "3600", user_id: UID });
    const path = decodeURIComponent(u.pathname).replace(/^\/|\.json$/g, "");
    if (init.method === "PUT") { db[path] = JSON.parse(init.body); return ok(db[path]); }
    if (init.method === "PATCH") { for (const [k, v] of Object.entries(JSON.parse(init.body))) db[`${path}/${k}`] = v; return ok({}); }
    const kids = Object.keys(db).filter((k) => k.startsWith(`${path}/`));
    if (db[path] !== undefined) return ok(db[path]);
    if (kids.length) return ok(Object.fromEntries(kids.map((k) => [k.slice(path.length + 1).split("/")[0], db[k]])));
    return ok(null);
  };
  return { fetch, calls, db };
}
const signedIn = () => memoryStorage({ [STORAGE_KEYS.refresh]: "ref", [STORAGE_KEYS.uid]: UID, [STORAGE_KEYS.email]: "zz@example.com" });

test("the client's paths are design section 15's, the same ones the pull scripts read", () => {
  const P = teamPaths("superdelegates");
  const M = movePaths("superdelegates");
  assert.equal(weekKey(3), "w03");
  assert.equal(P.teamId("m1"), M.teamId("m1"));
  assert.equal(P.signup(UID), M.signup(UID));
  assert.equal(P.waiver(3, UID), M.waiver(3, UID));
  assert.equal(P.inbox(3, "m2"), M.inbox(3, "m2"));
  assert.equal(P.offer(3, "m2", "m1-0ab00cd1"), M.offer(3, "m2", "m1-0ab00cd1"));
  assert.equal(P.sent(3, "m1"), M.sent(3, "m1"));
  assert.equal(P.accepted(3, "m1-0ab00cd1"), `${M.accepted(3)}/m1-0ab00cd1`);
});

test("the client writes what the generated rules accept: the same paths, name limit and server-time marker", () => {
  const P = teamPaths("superdelegates");
  const R = rules.dbPaths("superdelegates");
  for (const k of ["teamId", "signup"]) assert.equal(P[k]("m1"), R[k]("m1"), k);
  assert.equal(P.waiver(3, UID), R.waiver(3, UID));
  assert.equal(P.inbox(3, "m2"), R.inbox(3, "m2"));
  assert.equal(P.offer(3, "m2", "m1-0ab00cd1"), R.offer(3, "m2", "m1-0ab00cd1"));
  assert.equal(`${P.offer(3, "m2", "m1-0ab00cd1")}/withdrawn_at`, R.withdrawn(3, "m2", "m1-0ab00cd1"));
  assert.equal(`${P.offer(3, "m2", "m1-0ab00cd1")}/declined_at`, R.declined(3, "m2", "m1-0ab00cd1"));
  assert.equal(P.sent(3, "m1"), R.sent(3, "m1"));
  assert.equal(P.accepted(3, "m1-0ab00cd1"), R.acceptance(3, "m1-0ab00cd1"));
  assert.equal(NAME_MAX_LENGTH, rules.NAME_MAX_LENGTH);
  assert.deepEqual(SERVER_TIMESTAMP, rules.SERVER_TIMESTAMP);
});

test("inert when Firebase is off; only the auth hosts and the configured database host are ever called", () => {
  assert.deepEqual(createFirebaseClient({ config: CFG.firebase }), { enabled: false });
  assert.deepEqual(allowedHosts(FB), [AUTH_HOST, TOKEN_HOST, "zz-league-default-rtdb.firebaseio.com"]);
  assert.equal(signInLinkCode("https://x.example/team/?mode=signIn&oobCode=abc&apiKey=k"), "abc");
  assert.equal(withoutSignInParams("https://x.example/team/?mode=signIn&oobCode=abc&demo"), "https://x.example/team/?demo=");
});

test("claim a team: team_ids and signups in ONE multi-path update, with the server's time", async () => {
  const f = fakeFetch();
  const c = createFirebaseClient({ config: FB, fetch: f.fetch, storage: signedIn() });
  await c.claimTeam({ team: "m4", name: "Team Four" });
  const patch = f.calls.find((x) => x.method === "PATCH");
  assert.equal(patch.path, "/superdelegates.json");
  assert.deepEqual(patch.body, { "team_ids/m4": UID, [`signups/${UID}`]: { team: "m4", name: "Team Four", at: SERVER_TIMESTAMP } });
  await assert.rejects(c.claimTeam({ team: "4m", name: "x" }), /team id starts with a letter/);
  await assert.rejects(c.claimTeam({ team: "m5", name: "" }), /display name of 1 to/);
});

test("submit claims: the canonical text at waivers/wNN/<uid>, the last write wins; read back for the on-file check", async () => {
  const f = fakeFetch();
  const c = createFirebaseClient({ config: FB, fetch: f.fetch, storage: signedIn() });
  const text = buildClaims({ week: 3, team: "m1", roster: rostersOf(STATE).m1, config: CONFIG, rows: [{ add: "D-ZZFOXTROT", drop: "D-ZZCHARLIE", bid: 20 }] }).text;
  const rec = await c.submitClaims(3, { team: "m1", claims: text });
  const put = f.calls.find((x) => x.method === "PUT");
  assert.equal(put.path, `/superdelegates/waivers/w03/${UID}.json`);
  assert.deepEqual(put.body, { team: "m1", claims: text, at: SERVER_TIMESTAMP });
  assert.equal(rec.claims, text);
  assert.equal(onFileStatus(rec, text), "match");
  await assert.rejects(c.submitClaims(4, { team: "m1", claims: text }), /not a claim list for this week/);
  assert.ok(f.calls.every((x) => [TOKEN_HOST, "zz-league-default-rtdb.firebaseio.com"].includes(x.host)));
});

test("trades: propose (offer + sent pointer together), list inbox and sent, accept with the same bytes, decline, withdraw", async () => {
  const f = fakeFetch();
  const me = createFirebaseClient({ config: FB, fetch: f.fetch, storage: signedIn() });
  const lock = CONFIG.season.weeks.find((w) => w.k === 3);
  const offer = buildOffer({ id: "m1-0ab00cd1", week: 3, from: "m1", to: "m2", give: ["R-ZZBRAVO"], get: [FULL[0]], rosters: rostersOf(STATE), faab: faabOf(STATE), config: CONFIG, lock });
  await me.proposeTrade(3, { id: offer.terms.id, from: "m1", to: "m2", terms: offer.text });
  const patch = f.calls.find((x) => x.method === "PATCH");
  assert.deepEqual(patch.body, {
    "offers/w03/m2/m1-0ab00cd1": { from: "m1", to: "m2", terms: offer.text, by: UID, at: SERVER_TIMESTAMP },
    "sent/w03/m1/m1-0ab00cd1": "m2",
  });
  const inbox = await me.getInbox(3, "m2");
  assert.equal(inbox["m1-0ab00cd1"].terms, offer.text);
  const sent = await me.getSent(3, "m1");
  assert.equal(sent["m1-0ab00cd1"].to, "m2");
  assert.equal(sent["m1-0ab00cd1"].offer.terms, offer.text);
  await me.acceptOffer(3, { to: "m2", id: "m1-0ab00cd1", terms: offer.text });
  assert.deepEqual(f.db["superdelegates/accepted/w03/m1-0ab00cd1"], { to: "m2", terms: offer.text, by: UID, at: SERVER_TIMESTAMP });
  await me.declineOffer(3, { to: "m2", id: "m1-0ab00cd1" });
  assert.deepEqual(f.db["superdelegates/offers/w03/m2/m1-0ab00cd1/declined_at"], SERVER_TIMESTAMP);
  await me.withdrawOffer(3, { to: "m2", id: "m1-0ab00cd1" });
  assert.deepEqual(f.db["superdelegates/offers/w03/m2/m1-0ab00cd1/withdrawn_at"], SERVER_TIMESTAMP);
  await assert.rejects(me.proposeTrade(3, { id: "nope", from: "m1", to: "m2", terms: offer.text }), /not a trade id/);
  await assert.rejects(me.proposeTrade(3, { id: "m1-0ab00cd1", from: "m1", to: "m1", terms: offer.text }), /cannot trade with itself/);
  await assert.rejects(me.acceptOffer(3, { to: "m2", id: "m1-0ab00cd1", terms: "id: m1-ffffffff\n" }), /not the terms of this trade/);
});

test("a refused write is PERMISSION_DENIED; a 5xx is a network failure (the Chair fallback), never a refusal", async () => {
  const deny = async () => ({ ok: false, status: 401, text: async () => JSON.stringify({ error: "Permission denied" }) });
  const c = createFirebaseClient({ config: FB, fetch: async (url, init) => (new URL(url).host === TOKEN_HOST ? { ok: true, status: 200, text: async () => JSON.stringify({ id_token: "t", refresh_token: "r", expires_in: "3600", user_id: UID }) } : deny(url, init)), storage: signedIn() });
  await assert.rejects(c.getClaims(3), (e) => e.code === "PERMISSION_DENIED");
  const down = createFirebaseClient({ config: FB, fetch: async () => ({ ok: false, status: 503, text: async () => "" }), storage: signedIn() });
  await assert.rejects(down.getClaims(3), (e) => e.network === true && e.code === "UNAVAILABLE");
});

/* ------------------------------------------------------------ the page and its code */

test("every element team.js looks up exists in team/index.html, which loads the theme first and team.js last", () => {
  const html = read("team/index.html");
  const js = read("team/team.js");
  const ids = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
  const wanted = new Set([...js.matchAll(/\$\("([^"]+)"\)/g)].map((m) => m[1]));
  for (const copy of html.matchAll(/data-copy="([^"]+)"/g)) assert.ok(ids.has(copy[1]), `copy target ${copy[1]}`);
  const missing = [...wanted].filter((id) => !ids.has(id));
  assert.deepEqual(missing, []);
  assert.match(html, /<link rel="stylesheet" href="\.\.\/site\/theme\.css">\s*<link rel="stylesheet" href="styles\.css">/);
  assert.match(html, /<script type="module" src="team\.js"><\/script>\n<\/body>/);
  assert.ok(!existsSync(paths.from("pledge")), "the Pledge Card folder is gone");
});

test("no slots, slot swaps or party-slot floor left in My Team; it imports none of the deleted slot modules", () => {
  for (const f of TEAM_FILES) {
    const src = stripComments(read(f));
    assert.doesNotMatch(src, /\bFLEX\b/, f);
    assert.doesNotMatch(src, /slot swap|swaps-panel|party_slot|party-slot floor|entry_floor/i, f);
    assert.doesNotMatch(src, /lib\/(?:swaps|snake|feasibility)\.js/, f);
  }
  assert.match(read("team/index.html"), /id="roster-line"/);
  assert.match(read("team/team.js"), /min \$\{dollars\(c\.min_bid\)\}/, "every free agent shows its minimum bid");
});

test("only team/firebase.js touches the network, and My Team never reads YAML or the old Pledge Card code", () => {
  const NETWORK = /\bfetch\s*\(|\bXMLHttpRequest\b|\bWebSocket\b|\bEventSource\b|\bsendBeacon\b/;
  for (const f of TEAM_FILES.filter((x) => x.endsWith(".js") && x !== "team/firebase.js")) {
    assert.doesNotMatch(stripComments(read(f)), NETWORK, `${f} makes a network call`);
  }
  for (const f of TEAM_FILES.filter((x) => x.endsWith(".js"))) {
    const src = read(f);
    assert.doesNotMatch(src, /\.ya?ml["']|js-yaml/, `${f} reads YAML`);
    assert.doesNotMatch(src, /lib\/pledge\.js|hold_window|economy\.js/, `${f} imports retired code`);
  }
});

test("GUARDRAIL 1 in team/: no real candidate ids and no percent literals; the demo uses ZZ ids only", () => {
  const offenders = [];
  for (const f of TEAM_FILES.filter((x) => /\.(js|html)$/.test(x))) {
    for (const h of findCandidateIds(read(f))) offenders.push(`${f}:${h.line} ${h.text}`);
    if (f.endsWith(".js")) for (const h of findPercentLiterals(stripComments(read(f)))) offenders.push(`${f}:${h.line} ${h.text}`);
  }
  assert.deepEqual(offenders, []);
  const ids = DEMO.pool.candidates.map((c) => c.id);
  assert.ok(ids.length && ids.every((id) => /^[DR]-ZZ[A-Z]+$/.test(id)));
});

test("the redraft vocabulary is gone from My Team (design section 1)", () => {
  const RETIRED = /Favors|ƒ|Pledge Card|\bballots?\b|\bstakes?\b|\breserves?\b|\bpremiums?\b|\bstipends?\b|Roll Call|\bwealth\b|commit(?:ment)?s?\b|\breveal/i;
  for (const f of TEAM_FILES) {
    const lines = read(f).split("\n").filter((l) => RETIRED.test(l));
    assert.deepEqual(lines, [], f);
  }
});

test("the demo is a coherent league: legal rosters of different sizes (the demo team's full), FAAB within the budget, minimum bids, canonical offers, inside a claim window", () => {
  const w = windowAt(CONFIG.season, DEMO.now);
  assert.equal(w.claimsOpen, true);
  assert.equal(w.k, DEMO.week);
  assert.ok(DEMO.state.teams.some((t) => t.id === DEMO.team));
  const teams = DEMO.state.teams.length;
  assert.ok(teams >= CFG.league.teams.min && teams <= CFG.league.teams.max, `${teams} demo teams, within teams.min..max`);
  const rosters = rostersOf(DEMO.state);
  for (const [team, ids] of Object.entries(rosters)) {
    assert.deepEqual(rosterLegal(ids, RULES), { ok: true, reason: null, party: null }, team);
  }
  assert.ok(new Set(Object.values(rosters).map((r) => r.length)).size > 1, "rosters differ in size");
  assert.equal(rosters[DEMO.team].length, MAX, "the demo team is full: its claims need a drop");
  const ids = Object.values(rosters).flat();
  assert.equal(new Set(ids).size, ids.length, "a candidate is on one roster at most");
  for (const t of DEMO.state.teams) assert.ok(Number.isInteger(t.faab) && t.faab >= 0 && t.faab <= CFG.scoring.draft.budget, `${t.id}: FAAB is leftover draft money`);
  const fa = freeAgents(DEMO.pool, DEMO.state, CONFIG);
  assert.ok(fa.length && fa.every((c) => Number.isInteger(c.min_bid) && c.min_bid >= CFG.scoring.draft.min_bid_floor), "every free agent has a minimum bid");
  const mins = minBidsOf(DEMO.pool, CONFIG);
  const cheap = fa.find((c) => c.min_bid === CFG.scoring.draft.min_bid_floor) ?? fa[0];
  const noDrop = buildClaims({ week: DEMO.week, team: DEMO.team, rows: [{ add: cheap.id, drop: "", bid: cheap.min_bid }], roster: rosters[DEMO.team], balance: faabOf(DEMO.state)[DEMO.team], config: CONFIG, minBids: mins });
  assert.deepEqual([noDrop.ok, noDrop.errors], [true, []]);
  assert.match(noDrop.warnings.join(), /the most allowed; the claim fails unless it names a drop/, "the demo shows a full roster needing a drop");
  let uneven = false;
  for (const o of [...Object.values(DEMO.inbox), ...Object.values(DEMO.sent).map((x) => x.offer)]) {
    const t = readCanonicalTerms(o.terms);
    assert.ok(t, o.terms);
    assert.equal(canonicalTerms(t), o.terms);
    const check = buildOffer({ ...t, give: t.from_gives.candidates, get: t.to_gives.candidates, giveFaab: t.from_gives.faab, getFaab: t.to_gives.faab, rosters, faab: faabOf(DEMO.state), config: CONFIG, lock: w.lock });
    assert.deepEqual(check.errors, [], o.terms);
    if (t.from_gives.candidates.length !== t.to_gives.candidates.length) uneven = true;
  }
  assert.ok(uneven, "the demo has an uneven trade to accept");
});
