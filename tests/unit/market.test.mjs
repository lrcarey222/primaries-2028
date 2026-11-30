/* lib/market.js — the reference-price recipe, eligibility, lots, supply,
   party state and the PredictIt cross-check (docs/design.md sections 3, 4, 7).
   Every expected number below is derived from config/scoring.yml, so a config
   change moves the expectation rather than breaking the test silently. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { loadConfigs } from "../../scripts/lib/io.js";
import { NA, isNA, decode } from "../../lib/na.js";
import { buildBallots, lastBallotByParty } from "../../lib/calendar.js";
import {
  decimalsOf, roundTo, dailySeries, trimmedMean, referencePrice, activeFilter, bookTop, spreadCheck,
  listingAge, eligibility, lotsPerParty, partyNeed, supplyCheck, partyStates, inPool, predictitMid, windowMean,
  crossCheck, windowDates, daysBefore, buildLockRecord, REASONS,
} from "../../lib/market.js";

const cfg = loadConfigs();
const { market: MK, pool: POOL, auction: AUCTION, endgame: END } = cfg.scoring;
const LOCK = "2026-12-11";
const days = (vals, from = "2026-12-05") =>
  vals.map((p, i) => ({ date: daysBefore(from, -i), p })).filter((x) => x.p !== null);

/* ------------------------------------------------------------ helpers */

test("decimalsOf and roundTo work at the configured precision without float dust", () => {
  assert.equal(decimalsOf(0.001), 3);
  assert.equal(decimalsOf(0.1), 1);
  assert.equal(decimalsOf(1), 0);
  assert.equal(roundTo(0.0528, MK.price_precision), 0.053);
  assert.equal(roundTo(0.1 + 0.2, MK.price_precision), 0.3);
  assert.ok(isNA(roundTo(NA, MK.price_precision)));
  assert.throws(() => decimalsOf(0));
});

/* ------------------------------------------------------------ the recipe */

test("a full week: the trimmed mean drops one high and one low day", () => {
  const pts = days([0.215, 0.22, 0.218, 0.4, 0.221, 0.219, 0.222]);
  const r = referencePrice(pts, { lockDate: LOCK, market: MK });
  assert.equal(r.valid_days, MK.window_days);
  assert.equal(r.p, 0.22, "the 0.4 spike and the 0.215 low are trimmed");
  assert.equal(r.reason, null);
});

test("sparse history carries the last value forward, and carried days count in the trim", () => {
  const pts = days([0.05, null, 0.054, 0.052, null, 0.056, 0.058]);
  const s = dailySeries(pts, { lockDate: LOCK, windowDays: MK.window_days });
  assert.deepEqual(s.days.map((d) => d.carried), [false, true, false, false, true, false, false]);
  assert.equal(s.days[1].p, 0.05);
  assert.equal(s.days[4].p, 0.052);
  const r = referencePrice(pts, { lockDate: LOCK, market: MK });
  assert.equal(r.valid_days, 5);
  assert.equal(r.p, 0.053); // (.05 + .052 + .052 + .054 + .056) / 5 = .0528
});

test("a value from before the window seeds the carry into its first days", () => {
  const pts = [{ date: "2026-12-01", p: 0.3 }, ...days([null, null, 0.31, 0.32, 0.3, 0.33, 0.31])];
  const s = dailySeries(pts, { lockDate: LOCK, windowDays: MK.window_days });
  assert.equal(s.days[0].p, 0.3);
  assert.equal(s.days[0].carried, true);
  assert.equal(s.valid_days, 5);
});

test(`fewer than min_valid_days (${MK.min_valid_days}) real points: the price is NA, never 0`, () => {
  const pts = days([0.02, null, null, 0.02, null, null, 0.02]);
  const r = referencePrice(pts, { lockDate: LOCK, market: MK });
  assert.ok(isNA(r.p));
  assert.match(r.reason, /insufficient_history/);
});

test("no history at all is NA", () => {
  assert.ok(isNA(referencePrice([], { lockDate: LOCK, market: MK }).p));
});

test("a percentage where a probability belongs is rejected, not rescaled", () => {
  const pts = days([0.2, 22, 0.2, 0.2, 0.2, 0.2, 0.2]);
  const s = dailySeries(pts, { lockDate: LOCK, windowDays: MK.window_days });
  assert.equal(s.rejected.length, 1);
  assert.equal(s.rejected[0].reason, "not_a_probability");
  assert.equal(s.days[1].carried, true);
});

test("points dated after the lock day never count", () => {
  const pts = [...days([0.2, 0.2, 0.2, 0.2, 0.2, 0.2, 0.2]), { date: "2026-12-12", p: 0.9 }];
  const r = referencePrice(pts, { lockDate: LOCK, market: MK });
  assert.equal(r.p, 0.2);
  assert.equal(r.rejected[0].reason, "after_lock");
});

test("several points on one day: the latest (by t) wins", () => {
  const pts = [{ t: 2, date: "2026-12-11", p: 0.3 }, { t: 1, date: "2026-12-11", p: 0.1 }];
  const s = dailySeries(pts, { lockDate: LOCK, windowDays: 1 });
  assert.equal(s.days[0].p, 0.3);
});

test("trimmedMean returns NA when the trim would leave nothing", () => {
  assert.ok(isNA(trimmedMean([0.1, 0.2], 1)));
  assert.equal(trimmedMean([0.1, 0.2, 0.9], 1), 0.2);
});

/* ------------------------------------------------------------ active filter + quote */

test("the active filter treats an OMITTED bestBid (the live shape) as null", () => {
  assert.deepEqual(activeFilter({ active: true, acceptingOrders: true, bestBid: 0.1 }), []);
  assert.deepEqual(activeFilter({ active: true, acceptingOrders: true }), ["no_best_bid"]);
  assert.deepEqual(activeFilter({ active: false, acceptingOrders: true, bestBid: 0 }), ["not_active"]);
  assert.deepEqual(activeFilter({ active: true, acceptingOrders: false, bestBid: null }), ["not_accepting_orders", "no_best_bid"]);
});

test("bookTop takes max bid and min ask whatever the sort order, from string prices", () => {
  const book = { bids: [{ price: "0.001" }, { price: "0.015" }], asks: [{ price: "0.999" }, { price: "0.016" }] };
  assert.deepEqual(bookTop(book), { best_bid: 0.015, best_ask: 0.016 });
  const empty = bookTop({ bids: [], asks: [] });
  assert.ok(isNA(empty.best_bid) && isNA(empty.best_ask));
});

test("spread test: max(spread_abs, spread_rel x mid), compared at the price precision", () => {
  const tight = spreadCheck({ mid: 0.222, best_bid: 0.221, best_ask: 0.223 }, { pool: POOL, market: MK });
  assert.equal(tight.ok, true);
  assert.equal(tight.limit, roundTo(Math.max(POOL.spread_abs, POOL.spread_rel * 0.222), MK.price_precision));
  const wide = spreadCheck({ mid: 0.04, best_bid: 0.02, best_ask: 0.06 }, { pool: POOL, market: MK });
  assert.equal(wide.ok, false);
  // exactly at the absolute floor passes despite float dust
  const edge = spreadCheck({ mid: 0.015, best_bid: 0.01, best_ask: 0.02 }, { pool: POOL, market: MK });
  assert.equal(edge.spread, POOL.spread_abs);
  assert.equal(edge.ok, true);
  assert.ok(isNA(spreadCheck({ mid: NA, best_bid: 0.1, best_ask: 0.2 }, { pool: POOL, market: MK }).ok));
});

/* ------------------------------------------------------------ eligibility */

test("listing age needs both the start date and a first price point old enough", () => {
  const old = listingAge({ startDate: "2025-07-11", firstPointDate: "2026-11-15", lockDate: LOCK, minDays: POOL.min_listing_age_days });
  assert.equal(old.ok, true);
  assert.equal(old.age_days, 26);
  const renamed = listingAge({ startDate: "2025-07-11", firstPointDate: "2026-12-03", lockDate: LOCK, minDays: POOL.min_listing_age_days });
  assert.equal(renamed.ok, false, "a placeholder renamed into a newcomer keeps an old start date");
  assert.equal(renamed.age_days, 8);
  assert.ok(isNA(listingAge({ startDate: null, firstPointDate: "2026-11-01", lockDate: LOCK, minDays: 14 }).ok));
});

const good = () => ({
  p: 0.2, active_reasons: [], listing: { ok: true }, spread: { ok: true }, volume: POOL.min_volume, party_open: true, duplicate: false,
});

test("a candidate passing every rule is eligible with no reasons", () => {
  assert.deepEqual(eligibility(good(), { pool: POOL }), { eligible: true, reasons: [] });
});

test("every failing rule is listed, not just the first", () => {
  const c = { ...good(), p: POOL.pool_floor / 2, volume: POOL.min_volume - 1, party_open: false, listing: { ok: false } };
  const r = eligibility(c, { pool: POOL });
  assert.equal(r.eligible, false);
  assert.deepEqual(r.reasons, [REASONS.belowFloor, REASONS.tooNew, REASONS.lowVolume, REASONS.partyClosed]);
});

test("NA price is its own reason (price_na), distinct from below the floor", () => {
  const r = eligibility({ ...good(), p: NA }, { pool: POOL });
  assert.deepEqual(r.reasons, [REASONS.priceNA]);
});

test("the floor is inclusive: P = pool_floor is eligible", () => {
  assert.equal(eligibility({ ...good(), p: POOL.pool_floor }, { pool: POOL }).eligible, true);
});

test("failed active filter and wide spread are reasons", () => {
  const r = eligibility({ ...good(), active_reasons: ["no_best_bid"], spread: { ok: false } }, { pool: POOL });
  assert.deepEqual(r.reasons, [REASONS.inactive, "no_best_bid", REASONS.spreadWide]);
  const na = eligibility({ ...good(), spread: { ok: NA }, volume: NA }, { pool: POOL });
  assert.deepEqual(na.reasons, [REASONS.spreadNA, REASONS.volumeNA]);
});

/* ------------------------------------------------------------ lots + supply */

const H = cfg.league.holdings;

test("L = max(1, ceil(M x party_min / E_party))", () => {
  const L = lotsPerParty({ managers: 9, holdings: H, eligibleByParty: { D: 2, R: 12 }, openParties: ["D", "R"] });
  assert.equal(L.D, Math.ceil((9 * H.party_min) / 2));
  assert.equal(L.R, 1, "a wide field offers exclusive single lots");
  assert.equal(lotsPerParty({ managers: 8, holdings: H, eligibleByParty: { D: 0 }, openParties: ["D"] }).D, 0);
});

test("supply check passes when both open parties cover M x party_min and the total covers M x holdings.min", () => {
  const L = lotsPerParty({ managers: 8, holdings: H, eligibleByParty: { D: 10, R: 10 }, openParties: ["D", "R"] });
  const s = supplyCheck({ managers: 8, holdings: H, lotsByParty: L, eligibleByParty: { D: 10, R: 10 }, openParties: ["D", "R"] });
  assert.equal(s.ok, true);
  assert.equal(s.total, 20);
  assert.equal(s.required.total, 8 * H.min);
  assert.deepEqual(s.errors, []);
});

test("supply check FAILS when a party has no eligible candidate", () => {
  const s = supplyCheck({ managers: 8, holdings: H, lotsByParty: { D: 1, R: 0 }, eligibleByParty: { D: 30, R: 0 }, openParties: ["D", "R"] });
  assert.equal(s.ok, false);
  assert.ok(s.errors.some((e) => /party R supplies 0/.test(e)));
});

test("supply check fails when the total falls short of M x holdings.min", () => {
  const s = supplyCheck({ managers: 8, holdings: H, lotsByParty: { D: 3 }, eligibleByParty: { D: 3 }, openParties: ["D"] });
  assert.equal(s.total, 9);
  assert.equal(s.ok, H.min * 8 <= 9);
  assert.ok(s.warnings.length > 0, "below max demand is reported");
});

test("once one party has closed, the open party is rationed to cover holdings.min, so the lock still passes", () => {
  // Integration fix: rationing by party_min alone gave M lots against 2M required.
  assert.equal(partyNeed(H, 2), H.party_min);
  assert.equal(partyNeed(H, 1), Math.max(H.party_min, H.min));
  const L = lotsPerParty({ managers: 8, holdings: H, eligibleByParty: { D: 3 }, openParties: ["D"] });
  assert.equal(L.D, Math.ceil((8 * H.min) / 3));
  const s = supplyCheck({ managers: 8, holdings: H, lotsByParty: L, eligibleByParty: { D: 3 }, openParties: ["D"] });
  assert.equal(s.ok, true);
  assert.ok(s.total >= 8 * H.min);
});

test("too few distinct candidates for holdings.min is reported", () => {
  const s = supplyCheck({ managers: 8, holdings: H, lotsByParty: { D: 16 }, eligibleByParty: { D: 1 }, openParties: ["D"] });
  assert.ok(s.warnings.some((w) => /one lot per candidate/.test(w)));
});

test("no open party is a supply error", () => {
  assert.equal(supplyCheck({ managers: 8, holdings: H, lotsByParty: {}, eligibleByParty: {}, openParties: [] }).ok, false);
});

/* ------------------------------------------------------------ party state */

const ballots = buildBallots(cfg.league.calendar);
const LAST = lastBallotByParty(ballots, cfg.league.parties);

test("both parties open at the First Ballot", () => {
  const s = partyStates({ ballot: 1, parties: ["D", "R"], lastBallot: LAST, current: [{ party: "D", p: 0.3 }], threshold: END.presumptive_threshold });
  assert.equal(s.D.status, "open");
  assert.equal(s.R.status, "open");
  assert.ok(inPool(s.D));
});

test("a candidate at the presumptive threshold makes THIS ballot the party's final one (still in the pool)", () => {
  const s = partyStates({ ballot: 7, parties: ["D", "R"], lastBallot: LAST, current: [{ party: "R", p: END.presumptive_threshold }], threshold: END.presumptive_threshold });
  assert.equal(s.R.status, "final");
  assert.equal(s.R.reason, "presumptive_threshold");
  assert.ok(inPool(s.R));
  assert.equal(s.D.status, "open");
});

test("after its final ballot a party is closed and leaves the pool", () => {
  const prior = [{ ballot: 7, candidates: { "R-ZZBRAVO": { party: "R", p: 0.93 } } }];
  const s = partyStates({ ballot: 8, parties: ["D", "R"], lastBallot: LAST, priorLocks: prior, current: [], threshold: END.presumptive_threshold });
  assert.equal(s.R.status, "closed");
  assert.equal(s.R.closed_at, 7);
  assert.equal(inPool(s.R), false);
  assert.equal(s.D.status, "open");
});

test("a recorded party status in a prior lock is honoured, and NA prices never trigger a close", () => {
  const prior = [{ ballot: 5, parties: { D: { status: "final" } }, candidates: { "D-ZZALPHA": { party: "D", p: { __na: true } } } }];
  const s = partyStates({ ballot: 6, parties: ["D", "R"], lastBallot: LAST, priorLocks: prior, threshold: END.presumptive_threshold });
  assert.equal(s.D.status, "closed");
  assert.equal(s.R.status, "open");
});

test("the last scheduled ballot is final for its party", () => {
  const s = partyStates({ ballot: LAST.D, parties: ["D"], lastBallot: LAST, threshold: END.presumptive_threshold });
  assert.equal(s.D.status, "final");
  assert.equal(s.D.reason, "last_scheduled_ballot");
});

/* ------------------------------------------------------------ cross-check */

test("PredictIt mid needs both quotes and never uses lastTradePrice", () => {
  assert.ok(Math.abs(predictitMid({ bestBuyYesCost: 0.24, bestSellYesCost: 0.22 }) - 0.23) < 1e-12);
  assert.ok(isNA(predictitMid({ bestBuyYesCost: 0.24, bestSellYesCost: null, lastTradePrice: 0.2 })));
});

test("window mean skips missing days and says how many it used", () => {
  assert.deepEqual(windowMean([0.2, null, 0.4]), { mean: 0.30000000000000004, days: 2 });
  const none = windowMean([null]);
  assert.ok(isNA(none.mean));
  assert.equal(none.days, 0);
});

test(`cross-check flags |P_pm - P_pi| > max(${MK.crosscheck_abs}, ${MK.crosscheck_rel} x P_pm)`, () => {
  assert.equal(crossCheck(0.22, 0.23, MK).needs_review, false);
  const far = crossCheck(0.053, 0.12, MK);
  assert.equal(far.needs_review, true);
  assert.equal(far.threshold, MK.crosscheck_abs);
  // relative band for a big price: 0.6 -> 0.15
  assert.equal(crossCheck(0.6, 0.5, MK).needs_review, false);
  assert.equal(crossCheck(0.6, 0.4, MK).needs_review, true);
  assert.equal(crossCheck(0.2, NA, MK).checked, false);
});

test("windowDates lists the window oldest first, ending at the lock day", () => {
  const w = windowDates(LOCK, MK.window_days);
  assert.equal(w.length, MK.window_days);
  assert.equal(w[w.length - 1], LOCK);
  assert.equal(w[0], "2026-12-05");
});

/* ------------------------------------------------------------ the lock record */

function miniLock(overrides = {}) {
  const ballot = ballots[0];
  const mk = (id, party, title, extra = {}) => ({
    market_id: id, party, title, active: true, acceptingOrders: true, bestBid: 0.1, volume: 1e6,
    startDate: "2025-07-11", token_id: `zz-token-${id}`, event_slug: "zz-event", ...extra,
  });
  const markets = [
    mk("1", "D", "Zara Zzalpha"),
    mk("2", "R", "Zane Zzbravo"),
    mk("3", "R", "Zane Zzbravo", { volume: 10 }), // an ACTIVE duplicate
    mk("9", "D", "Person AC", { active: false, bestBid: 0 }),
  ];
  const ids = new Map([["1", "D-ZZALPHA"], ["2", "R-ZZBRAVO"], ["3", "R-ZZBRAVO-2"]]);
  const flat = (p) => [{ date: "2026-11-15", p }, ...days([p, p, p, p, p, p, p])];
  const histories = { "zz-token-1": flat(0.2), "zz-token-2": flat(0.3), "zz-token-3": flat(0.31) };
  const q = (mid) => ({ mid, best_bid: mid - 0.001, best_ask: mid + 0.001, fetched_at: "2026-12-12T00:05" });
  const quotes = { "zz-token-1": q(0.2), "zz-token-2": q(0.3), "zz-token-3": q(0.31) };
  return buildLockRecord({
    ballot, scoring: cfg.scoring, league: cfg.league, managers: { count: 2, basis: "test" },
    markets, ids, histories, quotes, lastBallot: LAST,
    predictit: { status: "run", reason: "test", by_candidate: { "D-ZZALPHA": { mean: 0.5, days: 3, confirmed: false } } },
    ...overrides,
  });
}

test("buildLockRecord: placeholders excluded, active duplicate flagged and dropped, NA encoded", () => {
  const { record, errors } = miniLock();
  assert.deepEqual(errors, []);
  assert.equal(record.meta.excluded.inactive_markets, 1);
  assert.equal(record.meta.excluded.duplicates.length, 1);
  assert.equal(record.meta.excluded.duplicates[0].kept, "2", "the higher-volume duplicate is kept");
  assert.deepEqual(Object.keys(record.candidates), ["D-ZZALPHA", "R-ZZBRAVO", "R-ZZBRAVO-2"]);
  const dup = record.candidates["R-ZZBRAVO-2"];
  assert.equal(dup.eligible, false);
  assert.ok(dup.reasons.includes(REASONS.duplicate));
  assert.ok(dup.flags.includes("duplicate_title"));
});

test("buildLockRecord: reserve = lot_contracts x P, lots from the rationing rule, cross-check flags", () => {
  const { record } = miniLock();
  const a = record.candidates["D-ZZALPHA"];
  assert.equal(a.p, 0.2);
  assert.equal(a.reserve, AUCTION.lot_contracts * 0.2);
  assert.equal(a.lots, Math.max(1, Math.ceil((2 * H.party_min) / 1)));
  assert.ok(a.flags.includes("needs_review"), "0.2 vs 0.5 is far outside the band");
  assert.ok(a.flags.includes("crosscheck_unconfirmed_alias"));
  assert.equal(a.source_refs.crosscheck.status, "checked");
  assert.equal(record.candidates["R-ZZBRAVO"].source_refs.crosscheck.status, "no_predictit_data");
  assert.equal(record.meta.crosscheck_status, "run");
  assert.equal(record.meta.recipe.window_days, MK.window_days);
});

test("buildLockRecord: a missing history is NA with a reason, and an NA price has an NA reserve", () => {
  const { record } = miniLock({ histories: {} });
  const a = record.candidates["D-ZZALPHA"];
  assert.deepEqual(a.p, { __na: true });
  assert.ok(isNA(decode(a.reserve)));
  assert.equal(a.eligible, false);
  assert.equal(a.source_refs.polymarket.price_note, "history_unavailable");
});

test("buildLockRecord: supply errors surface when nothing is eligible", () => {
  const { errors, record } = miniLock({ quotes: {} });
  assert.ok(errors.length > 0);
  assert.equal(record.meta.supply.ok, false);
});

test("buildLockRecord: a not_run cross-check never flags", () => {
  const { record } = miniLock({ predictit: { status: "not_run", reason: "unverified", by_candidate: {} } });
  assert.equal(record.meta.crosscheck_status, "not_run");
  assert.ok(Object.values(record.candidates).every((c) => !c.flags.includes("needs_review")));
});

/* ------------------------------------------------------------ the market/pool config blocks */

test("scoring.yml market block: every league party has a Polymarket event and a PredictIt pattern", async () => {
  const { schema, crossChecks } = await import("../../config/schema/scoring.schema.js");
  const { validate } = await import("../../lib/schema.js");
  assert.ok(validate(schema, cfg.scoring).ok);
  assert.deepEqual(crossChecks(cfg.scoring, { league: cfg.league }).errors, []);
  const broken = structuredClone(cfg.scoring);
  delete broken.market.polymarket_events.R;
  broken.market.history_max_range_days = 30;
  const errs = crossChecks(broken, { league: cfg.league }).errors;
  assert.ok(errs.some((e) => /no event for party R/.test(e)));
  assert.ok(errs.some((e) => /history_max_range_days/.test(e)));
  const unknown = structuredClone(cfg.scoring);
  unknown.market.kalshi_events = {};
  assert.equal(validate(schema, unknown).ok, false);
});

/* ------------------------------------------------------------ review findings */

test("A HELD CANDIDATE IS PRICED AT THE NEXT LOCK EVEN WHEN ITS MARKET FAILS THE ACTIVE FILTER (a withdrawal)", () => {
  // D-ZZECHO was won on the previous ballot; its market has since closed
  // (active: false) or stopped taking orders. Its stake must still be marked,
  // or the holder's wealth is NA and the next auction stalls for everyone.
  const flat = (p) => [{ date: "2026-11-15", p }, ...days([p, p, p, p, p, p, p])];
  const base = (extra) => {
    const r = miniLock({
      markets: [
        { market_id: "1", party: "D", title: "Zara Zzalpha", active: true, acceptingOrders: true, bestBid: 0.1, volume: 1e6, startDate: "2025-07-11", token_id: "zz-token-1" },
        { market_id: "2", party: "R", title: "Zane Zzbravo", active: true, acceptingOrders: true, bestBid: 0.1, volume: 1e6, startDate: "2025-07-11", token_id: "zz-token-2" },
        { market_id: "5", party: "D", title: "Zoe Zzecho", startDate: "2025-07-11", token_id: "zz-token-5", volume: 1e6, ...extra },
      ],
      ids: new Map([["1", "D-ZZALPHA"], ["2", "R-ZZBRAVO"], ["5", "D-ZZECHO"]]),
      histories: { "zz-token-1": flat(0.2), "zz-token-2": flat(0.3), "zz-token-5": flat(0.002) },
      held: ["D-ZZECHO"],
    });
    return r.record.candidates["D-ZZECHO"];
  };
  for (const extra of [{ active: false, acceptingOrders: false }, { active: true, acceptingOrders: false, bestBid: null }]) {
    const c = base(extra);
    assert.ok(c, `held candidate kept in the lock (${JSON.stringify(extra)})`);
    assert.equal(c.p, 0.002, "priced from its history");
    assert.equal(c.eligible, false, "the active filter still keeps it out of the pool");
    assert.equal(c.lots, 0);
    assert.ok(c.flags.includes("held"));
  }
  // Not held: an inactive market is still dropped, an active-but-closed one is NA as before.
  const notHeld = miniLock({
    markets: [{ market_id: "5", party: "D", title: "Zoe Zzecho", active: false, startDate: "2025-07-11", token_id: "zz-token-5" }],
    ids: new Map([["5", "D-ZZECHO"]]), histories: {},
  });
  assert.equal(notHeld.record.candidates["D-ZZECHO"], undefined);
});

test("LISTING AGE USES THE EARLIEST POINT OVER THE LONGER LOOKBACK, so sparse history does not make an old market look new", () => {
  // Sparse: no point in the 21 days before the lock except the last 10.
  const sparse = days([0.2, 0.2, 0.2, 0.2, 0.2, 0.2, 0.2]);
  const run = (firstPoints) => miniLock({
    markets: [{ market_id: "1", party: "D", title: "Zara Zzalpha", active: true, acceptingOrders: true, bestBid: 0.1, volume: 1e6, startDate: "2026-06-01", token_id: "zz-token-1" }],
    ids: new Map([["1", "D-ZZALPHA"]]), histories: { "zz-token-1": sparse }, firstPoints,
  }).record.candidates["D-ZZALPHA"];
  assert.ok(run({}).reasons.includes(REASONS.tooNew), "the old behaviour, from the window alone");
  const fixed = run({ "zz-token-1": "2026-07-01" });
  assert.ok(!fixed.reasons.includes(REASONS.tooNew), fixed.reasons.join(", "));
  assert.equal(fixed.source_refs.polymarket.first_point, "2026-07-01");
});

test("the listing lookback must reach past the age cutoff and the window", async () => {
  const { crossChecks } = await import("../../config/schema/scoring.schema.js");
  const bad = structuredClone(cfg.scoring);
  bad.pool.listing_lookback_days = bad.pool.min_listing_age_days + bad.market.window_days - 1;
  assert.ok(crossChecks(bad, {}).errors.some((e) => /listing_lookback_days/.test(e)));
  assert.ok(!crossChecks(cfg.scoring, {}).errors.some((e) => /listing_lookback_days/.test(e)));
});
