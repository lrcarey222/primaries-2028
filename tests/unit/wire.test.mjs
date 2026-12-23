/* The Wire: lib/wire.js (feeds, why-moved, badges, attention), the three
   ingesters (GDELT, FEC, Wikimedia pageviews) and scripts/12_news_wire.mjs.
   Offline: fixtures and fake fetch functions only. News never scores. */
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import yaml from "js-yaml";
import {
  GDELT_ATTRIBUTION, WHY_MOVED_LABEL, poolFromPriceLock, rosteredCandidates, aliasFor, queryForCandidate,
  mergeItems, monthKey, clusterItems, attachTags, feedFor, whyMoved, markOnOrBefore, fecBadges,
  attentionSeries, buildWireBundle,
} from "../../lib/wire.js";
import { isNA, NA } from "../../lib/na.js";
import {
  news as gdeltIngester, normaliseArticle, parseGdeltDate, buildQueryUrl, delayMs, fetchGdelt, normaliseGdelt,
} from "../../scripts/ingesters/gdelt.mjs";
import { fec as fecIngester, fetchFec, normaliseFec } from "../../scripts/ingesters/fec.mjs";
import { pageviews, normalisePageviews, apiStamp, parseStamp, articleUrl } from "../../scripts/ingesters/wikipedia_pageviews.mjs";
import { runWire, marksFromSnapshot, loadMarks, monthsBetween, latestWeekFile, renderWireModule } from "../../scripts/12_news_wire.mjs";
import { loadConfigs, paths } from "../../scripts/lib/io.js";

const CFG = loadConfigs();
const NEWS = CFG.scoring.news;
const SOURCES = CFG.sources.sources;

const saved = {};
beforeEach(() => {
  saved.skip = process.env.SKIP_LIVE_DATA;
  saved.fec = process.env.FEC_API_KEY;
  process.env.SKIP_LIVE_DATA = "true";
});
afterEach(() => {
  for (const [k, v] of [["SKIP_LIVE_DATA", saved.skip], ["FEC_API_KEY", saved.fec]]) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

/* ================================================================ candidates */

test("the pool is read from a price lock, list or record, and excludes ineligible rows", () => {
  const list = poolFromPriceLock({ candidates: [
    { candidate: "R-ZZBRAVO", name: "Zeke Bravo", eligible: true },
    { id: "D-ZZALPHA", name: "Zara Alpha" },
    { id: "D-ZZECHO", name: "Zed Echo", eligible: false },
  ] });
  assert.deepEqual(list.map((c) => c.id), ["D-ZZALPHA", "R-ZZBRAVO"]);
  assert.equal(list[0].party, "D");
  const record = poolFromPriceLock({ candidates: { "D-ZZALPHA": { name: "Zara Alpha", in_pool: true }, "R-ZZBRAVO": { in_pool: false } } });
  assert.deepEqual(record.map((c) => c.id), ["D-ZZALPHA"]);
  assert.deepEqual(poolFromPriceLock(null), []);
});

test("rostered candidates come from the latest roster file", () => {
  const doc = { week: 3, teams: [{ team: "m1", candidates: [{ candidate: "D-ZZALPHA" }] }, { team: "m2", candidates: [] }] };
  assert.deepEqual(rosteredCandidates(doc), ["D-ZZALPHA"]);
  assert.deepEqual(rosteredCandidates(null), []);
});

test("ONLY A CHAIR-CONFIRMED ALIAS SUPPLIES AN FEC ID, AN ARTICLE OR A QUERY OVERRIDE", () => {
  const aliases = { candidates: {
    "D-ZZALPHA": { name: "Zara Alpha", confirmed: true, fec_ids: ["P00ZZ0001"], wikipedia: "Zara_Alpha", news_query: '"Zara Q. Alpha"' },
    "R-ZZBRAVO": { name: "Zeke Bravo", confirmed: false, fec_id: "P00ZZ0002", wikipedia: "Zeke_Bravo", news_query: "x" },
  } };
  const a = aliasFor(aliases, "D-ZZALPHA");
  assert.deepEqual([a.fec_ids, a.wikipedia, a.news_query], [["P00ZZ0001"], "Zara_Alpha", '"Zara Q. Alpha"']);
  const b = aliasFor(aliases, "R-ZZBRAVO");
  assert.deepEqual([b.name, b.fec_ids, b.wikipedia, b.news_query], ["Zeke Bravo", [], null, null], "a proposed match gives a name only");
  assert.deepEqual(aliasFor(aliases, "D-ZZNONE").fec_ids, []);
  assert.deepEqual(aliasFor({ candidates: [{ id: "D-ZZALPHA", confirmed: true, fec_ids: ["P1"] }] }, "D-ZZALPHA").fec_ids, ["P1"]);
});

test("aliasFor reads the league/aliases.yml schema (lib/aliases.js): label, fec {candidate_id, confirmed}", () => {
  const doc = { version: 1, candidates: {
    "D-ZZALPHA": { party: "D", label: "Zara Alpha", confirmed: true, fec: { candidate_id: "P00ZZ0001", confirmed: true }, news_query: null },
    "R-ZZBRAVO": { party: "R", label: "Zeke Bravo", confirmed: true, fec: { candidate_id: "P00ZZ0002", confirmed: false } },
    "D-ZZCHARLIE": { party: "D", label: "Zoe Charlie", confirmed: false, fec: null },
  } };
  const a = aliasFor(doc, "D-ZZALPHA");
  assert.deepEqual([a.name, a.fec_ids, a.news_query, a.wikipedia], ["Zara Alpha", ["P00ZZ0001"], null, "Zara_Alpha"]);
  assert.deepEqual(aliasFor(doc, "R-ZZBRAVO").fec_ids, [], "an unconfirmed FEC proposal gives no badge");
  assert.equal(aliasFor(doc, "D-ZZCHARLIE").wikipedia, null, "an unconfirmed identity gives no article");
  assert.equal(aliasFor({ version: 1, candidates: null }, "D-ZZALPHA").confirmed, false, "an empty aliases file is fine");
});

test("the pool reads lib/market.js's lock record: candidates keyed by id with label and eligible", () => {
  const pool = poolFromPriceLock({ meta: { k: 1 }, candidates: {
    "D-ZZALPHA": { party: "D", label: "Zara Alpha", p: 0.22, eligible: true },
    "R-ZZBRAVO": { party: "R", label: "Zeke Bravo", p: { __na: true }, eligible: false },
  } });
  assert.deepEqual(pool, [{ id: "D-ZZALPHA", name: "Zara Alpha", party: "D" }]);
});

/* ================================================================ GDELT queries and accumulation */

test("the query is the quoted name AND the race terms, with the season from config", () => {
  assert.equal(
    queryForCandidate({ name: "Zara Alpha", season: CFG.league.league.season }),
    `"Zara Alpha" AND (${CFG.league.league.season} OR president OR presidential OR primary)`,
  );
  assert.equal(queryForCandidate({ name: "Zara", season: 2099 }), "Zara AND (2099 OR president OR presidential OR primary)");
  assert.equal(queryForCandidate({ name: "Zara Alpha", season: 2099, override: '"Z. Alpha" AND governor' }), '"Z. Alpha" AND governor');
  assert.equal(queryForCandidate({ name: "", season: 2099 }), null, "no name is a gap, not a guess");
});

test("daily accumulation merges by candidate and URL; the stored copy wins", () => {
  const old = [{ subject: "D-ZZALPHA", url: "u1", date: "2026-12-01T00:00:00Z", fetched_at: "first" }];
  const fresh = [
    { subject: "D-ZZALPHA", url: "u1", date: "2026-12-01T00:00:00Z", fetched_at: "second" },
    { subject: "R-ZZBRAVO", url: "u1", date: "2026-12-02T00:00:00Z" },
    { subject: "D-ZZALPHA", url: "u2", date: "2026-11-30T00:00:00Z" },
  ];
  const { items, added } = mergeItems(old, fresh);
  assert.equal(added, 2);
  assert.equal(items.length, 3);
  assert.equal(items.find((i) => i.url === "u1" && i.subject === "D-ZZALPHA").fetched_at, "first");
  assert.equal(items[0].url, "u2", "sorted by date");
  assert.equal(monthKey("2026-12-31T23:00:00Z"), "2026-12");
  assert.throws(() => monthKey(""), /not a dated item/);
});

/* ================================================================ the GDELT ingester */

test("GDELT dates parse to ISO, and an undated or untitled article is dropped", () => {
  assert.equal(parseGdeltDate("20261208T120000Z"), "2026-12-08T12:00:00Z");
  assert.equal(parseGdeltDate(""), null);
  assert.equal(normaliseArticle({ title: "x", seendate: "" }, "D-ZZALPHA"), null);
  assert.equal(normaliseArticle({ title: "", seendate: "20261208T120000Z" }, "D-ZZALPHA"), null);
  const it = normaliseArticle({ url: "https://a.example/1", title: " T ", seendate: "20261208T120000Z", domain: "A.example", language: "English", sourcecountry: "United States" }, "D-ZZALPHA", { query: "q", fetchedAt: "now" });
  assert.deepEqual(
    [it.id, it.title, it.domain, it.date, it.query, it.fetched_at],
    ["gdelt:https://a.example/1", "T", "a.example", "2026-12-08T12:00:00Z", "q", "now"],
  );
});

test("the fixture runs through the same normaliser as a live response", async () => {
  const run = await gdeltIngester.run({ sources: SOURCES });
  assert.equal(run.provenance.mode, "fixture");
  assert.equal(run.data.dropped_undated_or_untitled, 2);
  assert.equal(run.data.items.length, 7);
  assert.ok(run.data.items.every((i) => /^[DR]-ZZ/.test(i.subject)));
});

test("the artlist URL asks for JSON, the configured cap and the lookback", () => {
  const url = buildQueryUrl({ query: '"Zara Alpha"', maxRecords: NEWS.gdelt_max_records, timespan: `${NEWS.gdelt_lookback_days}d` });
  assert.equal(url.origin + url.pathname, "https://api.gdeltproject.org/api/v2/doc/doc");
  assert.equal(url.searchParams.get("mode"), "artlist");
  assert.equal(url.searchParams.get("format"), "json");
  assert.equal(url.searchParams.get("maxrecords"), String(NEWS.gdelt_max_records));
  assert.equal(url.searchParams.get("timespan"), `${NEWS.gdelt_lookback_days}d`);
});

test("THE DELAY BETWEEN GDELT REQUESTS IS AT LEAST 5 SECONDS, FROM CONFIG", () => {
  assert.equal(delayMs({ newsCfg: NEWS, source: SOURCES.gdelt }), Math.max(NEWS.gdelt_delay_ms, SOURCES.gdelt.min_seconds_between_requests * 1000));
  assert.ok(delayMs({ newsCfg: NEWS, source: SOURCES.gdelt }) >= 5000);
  assert.equal(delayMs({ newsCfg: { gdelt_delay_ms: 5000 }, source: { min_seconds_between_requests: 9 } }), 9000);
});

test("live GDELT: one request per candidate, spaced, generic UA, failures isolated", async () => {
  const seen = [];
  const sleeps = [];
  const fetchFn = async (url, init) => {
    seen.push({ q: url.searchParams.get("query"), ua: init.headers["user-agent"] });
    if (url.searchParams.get("query").includes("Bravo")) return { ok: true, text: async () => "<html>bad query</html>" };
    if (url.searchParams.get("query").includes("Charlie")) return { ok: false, status: 503, text: async () => "" };
    return { ok: true, text: async () => JSON.stringify({ articles: [{ url: "https://a.example/1", title: "Zara Alpha news", seendate: "20261208T120000Z", domain: "a.example" }] }) };
  };
  const raw = await fetchGdelt({
    queries: [{ subject: "D-ZZALPHA", query: '"Zara Alpha"' }, { subject: "D-ZZNONAME", query: null }, { subject: "R-ZZBRAVO", query: '"Zeke Bravo"' }, { subject: "D-ZZCHARLIE", query: '"Zoe Charlie"' }],
    newsCfg: NEWS, source: SOURCES.gdelt, userAgent: CFG.sources.defaults.user_agent, fetchFn, sleepFn: async (ms) => sleeps.push(ms), fetchedAt: "t",
  });
  assert.equal(seen.length, 3, "a candidate with no query is not fetched");
  assert.ok(seen.every((s) => s.ua === CFG.sources.defaults.user_agent));
  assert.doesNotMatch(CFG.sources.defaults.user_agent, /@|github|https?:/i, "the User-Agent carries no personal or project details");
  assert.deepEqual(sleeps, [delayMs({ newsCfg: NEWS, source: SOURCES.gdelt }), delayMs({ newsCfg: NEWS, source: SOURCES.gdelt })]);
  assert.equal(raw.results.length, 1);
  assert.deepEqual(raw.failures.map((f) => f.subject), ["R-ZZBRAVO", "D-ZZCHARLIE"]);
  assert.match(raw.failures[0].reason, /non-JSON/);
  assert.equal(normaliseGdelt(raw).items[0].fetched_at, "t");
});

/* ================================================================ clusters, tags and feeds */

const fixtureItems = async () => (await gdeltIngester.run({ sources: SOURCES })).data.items;

test("clustering the fixture collapses the republished endorsement into one cluster", async () => {
  const clusters = clusterItems(await fixtureItems(), NEWS);
  const alpha = clusters.filter((c) => c.subject === "D-ZZALPHA");
  assert.equal(alpha.length, 3, "endorsement (3 outlets), poll, bridge");
  assert.equal(Math.max(...alpha.map((c) => c.outlet_count)), 3);
});

test("tags attach by cluster id; an uncached cluster stays untagged", async () => {
  const clusters = clusterItems(await fixtureItems(), NEWS);
  const [first] = clusters;
  const tagged = attachTags(clusters, new Map([[first.id, { tag: "endorsement", is_2028_race: true, mode: "llm" }]]));
  assert.equal(tagged[0].tag, "endorsement");
  assert.equal(tagged[0].is_2028_race, true);
  assert.ok(tagged.slice(1).every((c) => c.tag === null && c.is_2028_race === null));
});

test("THE FEED RANKS BY OUTLET COUNT, RESPECTS THE WINDOW AND SIZE, AND HIDES OFF-TOPIC STORIES VISIBLY", async () => {
  const clusters = attachTags(clusterItems(await fixtureItems(), NEWS), {});
  const bridge = clusters.find((c) => /bridge/.test(c.representative.title));
  bridge.is_2028_race = false;
  const feed = feedFor("D-ZZALPHA", clusters, { asOf: "2026-12-10", windowDays: 30, size: 10 });
  assert.equal(feed.clusters[0].outlet_count, 3, "the widely carried story leads");
  assert.equal(feed.clusters.length, 2);
  assert.equal(feed.off_topic_hidden, 1);
  assert.ok(!("reasoning" in feed.clusters[0]), "model reasoning never reaches the site");
  assert.equal(feedFor("D-ZZALPHA", clusters, { asOf: "2026-12-10", windowDays: 30, size: 1 }).clusters.length, 1);
  assert.equal(feedFor("D-ZZALPHA", clusters, { asOf: "2027-03-01", windowDays: 30, size: 10 }).clusters.length, 0, "old stories age out");
  assert.equal(feedFor("D-ZZALPHA", clusters, { asOf: "2026-12-01", windowDays: 30, size: 10 }).clusters.length, 0, "future stories are not shown early");
});

/* ================================================================ why did it move? */

const MARKS = [
  { date: "2026-12-01", value: 0.2 },
  { date: "2026-12-03", value: 0.22 },
  { date: "2026-12-10", value: 0.25 },
];

test("the mark at a date is the latest on or before it", () => {
  assert.equal(markOnOrBefore(MARKS, "2026-12-02").value, 0.2);
  assert.equal(markOnOrBefore(MARKS, "2026-11-30"), null);
});

test("A MOVE AT THE THRESHOLD SHOWS THE TOP CLUSTERS OF THAT WEEK, LABELLED CONTEXT NOT CAUSE", async () => {
  const clusters = attachTags(clusterItems(await fixtureItems(), NEWS), {});
  const got = whyMoved({ candidate: "D-ZZALPHA", marks: MARKS, clusters, asOf: "2026-12-10", newsCfg: NEWS });
  assert.equal(got.status, "moved");
  assert.ok(Math.abs(got.change - 0.03) < 1e-9, "0.22 -> 0.25 is exactly the threshold");
  assert.equal(got.label, WHY_MOVED_LABEL);
  assert.match(got.label, /context, not cause/i);
  assert.ok(got.clusters.length <= NEWS.why_moved_top_clusters);
  assert.equal(got.clusters[0].outlet_count, 3);
});

test("a move below the threshold is steady; a falling price counts too", () => {
  const steady = whyMoved({ candidate: "X", marks: [{ date: "2026-12-03", value: 0.2 }, { date: "2026-12-10", value: 0.22 }], clusters: [], asOf: "2026-12-10", newsCfg: NEWS });
  assert.equal(steady.status, "steady");
  const fell = whyMoved({ candidate: "X", marks: [{ date: "2026-12-03", value: 0.3 }, { date: "2026-12-10", value: 0.2 }], clusters: [], asOf: "2026-12-10", newsCfg: NEWS });
  assert.equal(fell.status, "moved");
  assert.deepEqual(fell.clusters, []);
});

test("A MISSING MARK IS NA, NEVER A ZERO MOVE", () => {
  for (const marks of [[], [{ date: "2026-12-10", value: 0.3 }], [{ date: "2026-12-03", value: NA }, { date: "2026-12-10", value: 0.3 }], [{ date: "2026-12-03", value: 0.2 }, { date: "2026-12-10", value: null }]]) {
    const got = whyMoved({ candidate: "X", marks, clusters: [], asOf: "2026-12-10", newsCfg: NEWS });
    assert.equal(got.status, "na");
    assert.ok(!("change" in got));
  }
});

/* ================================================================ FEC badges */

test("the FEC fixture yields Declared, Out, and nothing for an old campaign", async () => {
  const run = await fecIngester.run({ sources: SOURCES });
  assert.equal(run.provenance.mode, "fixture");
  const recs = run.data.records;
  const alpha = fecBadges(recs["D-ZZALPHA"], { electionYear: 2028 });
  assert.deepEqual(alpha.declared, { date: "2026-11-20", fec_id: "P00ZZ0001", form_type: "F2" }, "the earliest Form 2 dates the badge");
  assert.equal(alpha.out, null, "an active committee is not Out");
  const bravo = fecBadges(recs["R-ZZBRAVO"], { electionYear: 2028 });
  assert.equal(bravo.declared.date, "2026-10-05");
  assert.deepEqual(bravo.out, { date: "2026-12-09", fec_id: "P00ZZ0002", committee_id: "C00ZZ0002" });
  assert.deepEqual(fecBadges(recs["D-ZZCHARLIE"], { electionYear: 2028 }), { declared: null, out: null });
  assert.deepEqual(fecBadges(undefined, { electionYear: 2028 }), { declared: null, out: null });
});

test("live FEC: needs the key, asks two endpoints per id, and never leaks the key in a failure", async () => {
  delete process.env.FEC_API_KEY;
  await assert.rejects(fetchFec({ source: SOURCES.fec, mapped: [{ subject: "D-ZZALPHA", fec_ids: ["P00ZZ0001"] }] }), /FEC_API_KEY/);
  process.env.FEC_API_KEY = "zz-test-key";
  const urls = [];
  const fetchFn = async (url) => {
    urls.push(url);
    if (String(url).includes("P00ZZ0002")) throw new Error("connect timeout");
    return { ok: true, json: async () => ({ results: String(url).includes("filings") ? [{ form_type: "F2", receipt_date: "2026-11-20T00:00:00", election_year: 2028 }] : [] }) };
  };
  const raw = await fetchFec({
    source: SOURCES.fec, mapped: [{ subject: "D-ZZALPHA", fec_ids: ["P00ZZ0001"] }, { subject: "R-ZZBRAVO", fec_ids: ["P00ZZ0002"] }],
    fetchFn, sleepFn: async () => {},
  });
  assert.equal(urls.filter((u) => String(u).includes("P00ZZ0001")).length, 2);
  assert.ok(urls.some((u) => String(u).includes("form_type=F2")));
  assert.ok(urls.some((u) => String(u).includes("/candidate/P00ZZ0001/committees/") && String(u).includes("designation=P")));
  assert.equal(raw.failures.length, 1);
  assert.doesNotMatch(JSON.stringify(raw.failures), /zz-test-key/);
  assert.equal(normaliseFec(raw).records["D-ZZALPHA"][0].filings[0].receipt_date, "2026-11-20");
});

test("live FEC with no key is refused by the ingest gate and recorded as a gap", async () => {
  process.env.SKIP_LIVE_DATA = "false";
  delete process.env.FEC_API_KEY;
  const run = await fecIngester.run({ sources: SOURCES, mapped: [] });
  assert.ok(isNA(run.data));
  assert.match(run.gaps.entries[0].reason, /missing_key: FEC_API_KEY/);
});

/* ================================================================ attention */

test("pageviews: the fixture normalises to a daily series and a missing day is NA, never 0", async () => {
  const run = await pageviews.run({ sources: SOURCES });
  assert.equal(run.provenance.mode, "fixture");
  const series = attentionSeries(run.data.series["D-ZZALPHA"], { endDate: "2026-11-29", days: NEWS.attention_days });
  assert.equal(series.length, NEWS.attention_days);
  assert.equal(series[series.length - 1].date, "2026-11-29");
  assert.ok(isNA(series.find((p) => p.date === "2026-11-25").views), "the dropped day is a gap");
  assert.ok(isNA(series[0].views), "days before the data begin are gaps too");
  assert.equal(typeof series.find((p) => p.date === "2026-11-24").views, "number");
});

test("PAGEVIEWS IS needs_verification: A LIVE FETCH IS REFUSED, NOT ATTEMPTED", async () => {
  process.env.SKIP_LIVE_DATA = "false";
  assert.equal(SOURCES.wikipedia_pageviews.status, "needs_verification");
  let called = false;
  const run = await pageviews.run({ sources: SOURCES, articles: [{ subject: "D-ZZALPHA", article: "Zara_Alpha" }], fetchFn: async () => { called = true; } });
  assert.ok(isNA(run.data));
  assert.equal(called, false);
  assert.match(run.gaps.entries[0].reason, /source_not_verified/);
});

test("pageviews helpers build the documented URL and parse its stamps", () => {
  assert.equal(apiStamp("2026-11-28"), "2026112800");
  assert.equal(parseStamp("2026112800"), "2026-11-28");
  const url = articleUrl(SOURCES.wikipedia_pageviews.endpoint, { article: "Zara Alpha", start: "2026-11-01", end: "2026-11-28" });
  assert.match(String(url), /per-article\/en\.wikipedia\/all-access\/user\/Zara_Alpha\/daily\/2026110100\/2026112800$/);
  assert.deepEqual(normalisePageviews({ results: [{ subject: "D-ZZALPHA", items: [{ timestamp: "2026112800", views: 5 }, { timestamp: "bad", views: 1 }] }] }).series["D-ZZALPHA"], [{ date: "2026-11-28", views: 5 }]);
});

/* ================================================================ the bundle */

test("THE BUNDLE CARRIES GDELT ATTRIBUTION, SAYS IT NEVER SCORES, AND SERIALISES NA SAFELY", async () => {
  const clusters = attachTags(clusterItems(await fixtureItems(), NEWS), {});
  const bundle = buildWireBundle({
    candidates: [{ id: "D-ZZALPHA", name: "Zara Alpha" }, { id: "R-ZZBRAVO", name: "Zeke Bravo" }],
    held: ["D-ZZALPHA"], clusters, badges: { "D-ZZALPHA": { declared: { date: "2026-11-20" }, out: null } },
    attention: { "D-ZZALPHA": [{ date: "2026-12-08", views: 10 }] }, marks: { "D-ZZALPHA": MARKS },
    asOf: "2026-12-10", newsCfg: NEWS, generatedAt: "2026-12-10T08:00",
  });
  assert.deepEqual(bundle.meta.attribution, GDELT_ATTRIBUTION);
  assert.equal(bundle.meta.attribution.url, "https://www.gdeltproject.org/");
  assert.equal(bundle.meta.scored, false);
  assert.equal(bundle.candidates["D-ZZALPHA"].why_moved.status, "moved");
  assert.equal(bundle.candidates["R-ZZBRAVO"].why_moved, null, "why-moved is for held candidates only");
  assert.deepEqual(bundle.candidates["R-ZZBRAVO"].badges, { declared: null, out: null });
  assert.equal(bundle.candidates["R-ZZBRAVO"].attention, null);
  const js = renderWireModule(bundle);
  assert.match(js.split("\n")[0], /GENERATED FILE/);
  assert.match(js, /gdeltproject\.org/);
  assert.match(js, /"__na": true/, "missing pageview days are encoded NA");
});

/* ================================================================ scripts/12_news_wire.mjs */

const tmp = () => mkdtempSync(join(tmpdir(), "sd-wire-"));
const put = (dir, rel, data) => {
  const full = join(dir, rel);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, typeof data === "string" ? data : yaml.dump(data));
};
function seedLeague(dir) {
  put(dir, "league/prices/week-01.yml", { meta: { k: 1 }, candidates: {
    "D-ZZALPHA": { party: "D", label: "Zara Alpha", eligible: true },
    "R-ZZBRAVO": { party: "R", label: "Zeke Bravo", eligible: true },
    "D-ZZCHARLIE": { party: "D", label: "Zoe Charlie", eligible: true },
    "D-ZZECHO": { party: "D", label: "Zed Echo", eligible: false },
  } });
  put(dir, "league/aliases.yml", { version: 1, candidates: {
    "D-ZZALPHA": { party: "D", label: "Zara Alpha", confirmed: true, fec: { candidate_id: "P00ZZ0001", confirmed: true } },
    "R-ZZBRAVO": { party: "R", label: "Zeke Bravo", confirmed: true, fec: { candidate_id: "P00ZZ0002", confirmed: true }, news_query: '"Zeke Bravo" AND president' },
    "D-ZZCHARLIE": { party: "D", label: "Zoe Charlie", confirmed: false, fec: { candidate_id: "P00ZZ0003", confirmed: false } },
  } });
  put(dir, "league/rosters/week-01.yml", { week: 1, teams: [{ team: "m1", faab: 100, candidates: [{ candidate: "D-ZZALPHA", party: "D", slot: "D", since_week: 1, via: "draft" }] }] });
  put(dir, "league/snapshots/daily/2026-12-03.yml", { date: "2026-12-03", marks: { "D-ZZALPHA": { mid: 0.22 }, "R-ZZBRAVO": { mid: 0.1 } } });
  put(dir, "league/snapshots/daily/2026-12-10.yml", { date: "2026-12-10", candidates: [{ id: "D-ZZALPHA", mark: 0.25 }, { candidate: "R-ZZBRAVO", mark: { __na: true } }] });
}

test("snapshot marks are read from either shape, and an NA mark stays missing", () => {
  assert.deepEqual(marksFromSnapshot({ marks: { "D-ZZALPHA": 0.2, "R-ZZBRAVO": { mark: 0.1 } } }, "2026-12-01"), { date: "2026-12-01", marks: { "D-ZZALPHA": 0.2, "R-ZZBRAVO": 0.1 } });
  assert.deepEqual(marksFromSnapshot({ date: "2026-12-02", candidates: [{ id: "D-ZZALPHA", display_mark: 0.3 }, { candidate: "R-ZZBRAVO", mark: { __na: true } }] }).marks, { "D-ZZALPHA": 0.3, "R-ZZBRAVO": null });
  assert.deepEqual(monthsBetween("2026-12-20", "2027-01-05"), ["2026-12", "2027-01"]);
  // The shape scripts/13_daily_snapshot.mjs writes: marks keyed by id with `mid`,
  // plus a candidates list that carries no mark (it must not blank the marks).
  const daily = marksFromSnapshot({
    date: "2026-12-04", display_only: true,
    marks: { "D-ZZALPHA": { party: "D", label: "Zara Alpha", mid: 0.215, best_bid: 0.21 }, "R-ZZBRAVO": { mid: { __na: true } } },
    candidates: [{ id: "D-ZZALPHA", party: "D", label: "Zara Alpha" }],
  });
  assert.deepEqual(daily.marks, { "D-ZZALPHA": 0.215, "R-ZZBRAVO": null });
});

test("runWire on fixtures: queries per pooled candidate, accumulates, tags, badges, bundle", async () => {
  const dir = tmp();
  try {
    seedLeague(dir);
    const queries = [];
    const spyGdelt = { run: async (ctx) => { queries.push(...ctx.queries); return gdeltIngester.run(ctx); } };
    const r = await runWire({
      configs: CFG, now: "2026-12-10T08:00", leagueDir: join(dir, "league"), generatedDir: join(dir, "generated"),
      client: null, ingesters: { gdelt: spyGdelt }, quiet: true,
    });
    assert.deepEqual(queries.map((q) => q.subject), ["D-ZZALPHA", "D-ZZCHARLIE", "R-ZZBRAVO"], "pooled only; the ineligible candidate is not queried");
    assert.equal(queries.find((q) => q.subject === "R-ZZBRAVO").query, '"Zeke Bravo" AND president', "the confirmed override wins");
    assert.match(queries.find((q) => q.subject === "D-ZZCHARLIE").query, /^"Zoe Charlie" AND \(2028 OR/);
    assert.equal(r.added, 7);

    const month = yaml.load(readFileSync(join(dir, "league/news/2026-12.yml"), "utf8"));
    assert.equal(month.items.length, 7);
    assert.deepEqual(month.meta.attribution, GDELT_ATTRIBUTION);
    const tags = yaml.load(readFileSync(join(dir, "league/classifications/2026-12.yml"), "utf8")).classifications;
    assert.equal(tags.length, r.clusters);
    assert.ok(tags.every((t) => t.mode === "keywords"));

    const badges = yaml.load(readFileSync(join(dir, "league/news/badges.yml"), "utf8")).badges;
    assert.equal(badges["D-ZZALPHA"].declared.date, "2026-11-20");

    const js = readFileSync(join(dir, "generated/wire.js"), "utf8");
    const { WIRE } = await import(`data:text/javascript,${encodeURIComponent(js)}`);
    assert.deepEqual(Object.keys(WIRE.candidates).sort(), ["D-ZZALPHA", "D-ZZCHARLIE", "R-ZZBRAVO"]);
    assert.equal(WIRE.candidates["D-ZZALPHA"].why_moved.status, "moved");
    assert.equal(WIRE.candidates["D-ZZALPHA"].feed[0].tag, "endorsement");
    assert.equal(WIRE.candidates["R-ZZBRAVO"].why_moved, null, "not held");

    // A second run adds nothing and replays every cached tag.
    const again = await runWire({ configs: CFG, now: "2026-12-10T09:00", leagueDir: join(dir, "league"), generatedDir: join(dir, "generated"), client: null, quiet: true });
    assert.equal(again.added, 0);
    assert.deepEqual(again.tagged, {}, "nothing re-tagged");
    assert.equal(yaml.load(readFileSync(join(dir, "league/news/2026-12.yml"), "utf8")).items.length, 7);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("A CACHED MODEL VERDICT IS REPLAYED; A KEYWORD TAG IS UPGRADED WHEN A MODEL IS AVAILABLE", async () => {
  const dir = tmp();
  try {
    seedLeague(dir);
    const L = join(dir, "league");
    await runWire({ configs: CFG, now: "2026-12-10T08:00", leagueDir: L, generatedDir: join(dir, "g"), client: null, quiet: true });
    let calls = 0;
    const client = { messages: { create: async (req) => {
      calls++;
      const n = (req.messages[0].content.match(/^\d+\. subject:/gm) ?? []).length;
      const verdicts = Array.from({ length: n }, (_, i) => ({ index: i + 1, tag: "other", is_2028_race: true, confidence: 0.9, reasoning: "Neutral." }));
      return { stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify({ verdicts }) }], usage: {} };
    } } };
    const up = await runWire({ configs: CFG, now: "2026-12-10T09:00", leagueDir: L, generatedDir: join(dir, "g"), client, quiet: true });
    assert.ok(calls >= 1);
    assert.equal(up.tagged.llm, up.clusters, "every keyword record was retried with the model");
    const tags = yaml.load(readFileSync(join(L, "classifications/2026-12.yml"), "utf8")).classifications;
    assert.ok(tags.every((t) => t.mode === "llm" && t.model === CFG.scoring.briefing.llm.model));
    calls = 0;
    const replay = await runWire({ configs: CFG, now: "2026-12-10T10:00", leagueDir: L, generatedDir: join(dir, "g"), client, quiet: true });
    assert.equal(calls, 0, "a model verdict is never re-asked");
    assert.deepEqual(replay.tagged, {});
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a dry run writes nothing", async () => {
  const dir = tmp();
  try {
    seedLeague(dir);
    const r = await runWire({ configs: CFG, now: "2026-12-10T08:00", leagueDir: join(dir, "league"), generatedDir: join(dir, "generated"), client: null, dryRun: true, quiet: true });
    assert.deepEqual(r.written, []);
    assert.equal(existsSync(join(dir, "league/news")), false);
    assert.equal(existsSync(join(dir, "generated")), false);
    assert.equal(latestWeekFile(join(dir, "league/prices")).name, "week-01.yml");
    assert.deepEqual(Object.keys(loadMarks(join(dir, "league/snapshots/daily"), "2026-12-01")).sort(), ["D-ZZALPHA", "R-ZZBRAVO"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("FIXTURES NEVER REACH league/: the script is a dry run in fixtures mode without --out", () => {
  const snapshot = () => ["news", "classifications"].map((d) => (existsSync(paths.league(d)) ? readdirSync(paths.league(d)).join(",") : "-")).join("|");
  const before = snapshot();
  const hadWire = existsSync(paths.generated("wire.js"));
  const env = { ...process.env, SKIP_LIVE_DATA: "true" };
  delete env.ANTHROPIC_API_KEY;
  const res = spawnSync(process.execPath, [paths.from("scripts/12_news_wire.mjs"), "--now=2026-12-10T08:00"], { env, encoding: "utf8" });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stderr + res.stdout, /nothing is written to league/);
  assert.equal(snapshot(), before);
  assert.equal(existsSync(paths.generated("wire.js")), hadWire);
});
