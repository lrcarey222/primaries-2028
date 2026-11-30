/* SKIP_LIVE_DATA plumbing, and the guardrails around it.
   The load-bearing test in this file is "a failed live fetch does NOT fall back to
   fixtures" — that is the line between a fixture and a fabrication. */
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { defineIngester, runAll, GapLog, BlockedSourceError, liveFetchPermitted } from "../../scripts/lib/ingest.js";
import { skipLiveData } from "../../scripts/lib/env.js";
import { isNA } from "../../lib/na.js";

const SOURCES = {
  fixture_source: { label: "Fixture", kind: "probability", status: "verified", access: "free", retries: 0 },
  unverified_source: { label: "Unverified", kind: "probability", status: "needs_verification", access: "free" },
  blocked_source: { label: "Blocked", kind: "probability", status: "blocked", access: "free" },
  keyed_source: { label: "Keyed", kind: "fundamentals", status: "verified", access: "account", key_env: "TEST_ONLY_KEY", retries: 0 },
};

const saved = {};
beforeEach(() => {
  saved.skip = process.env.SKIP_LIVE_DATA;
  saved.key = process.env.TEST_ONLY_KEY;
});
afterEach(() => {
  if (saved.skip === undefined) delete process.env.SKIP_LIVE_DATA;
  else process.env.SKIP_LIVE_DATA = saved.skip;
  if (saved.key === undefined) delete process.env.TEST_ONLY_KEY;
  else process.env.TEST_ONLY_KEY = saved.key;
});

const probabilities = (overrides = {}) =>
  defineIngester({
    id: "test_probabilities",
    sourceId: "fixture_source",
    kind: "probability",
    fixture: "probabilities/sample_probabilities.yml",
    fetchLive: async () => {
      throw new Error("live fetch should not have been called");
    },
    ...overrides,
  });

/* ---------------------------------------------------------------- the flag */

test("SKIP_LIVE_DATA defaults to true — the safe default is the one that touches nobody's API", () => {
  delete process.env.SKIP_LIVE_DATA;
  assert.equal(skipLiveData(), true);
});

test("SKIP_LIVE_DATA accepts the usual spellings and rejects nonsense", () => {
  for (const v of ["1", "true", "TRUE", "yes", "on"]) {
    process.env.SKIP_LIVE_DATA = v;
    assert.equal(skipLiveData(), true, v);
  }
  for (const v of ["0", "false", "no", "off"]) {
    process.env.SKIP_LIVE_DATA = v;
    assert.equal(skipLiveData(), false, v);
  }
  process.env.SKIP_LIVE_DATA = "maybe";
  assert.throws(() => skipLiveData(), /neither true nor false/);
});

/* ------------------------------------------------------------ fixtures mode */

test("in fixtures mode the ingester reads the fixture and reports its provenance", async () => {
  process.env.SKIP_LIVE_DATA = "true";
  const { data, provenance } = await probabilities().run({ sources: SOURCES });
  assert.equal(provenance.mode, "fixture");
  assert.equal(provenance.ok, true);
  assert.match(provenance.path, /sample_probabilities\.yml$/);
  assert.equal(data.races.length, 3);
});

test("a missing fixture is a gap, not a crash and not a zero", async () => {
  process.env.SKIP_LIVE_DATA = "true";
  const ing = probabilities({ fixture: "probabilities/does_not_exist.yml" });
  const { data, gaps } = await ing.run({ sources: SOURCES });
  assert.equal(isNA(data), true);
  assert.equal(gaps.count, 1);
  assert.match(gaps.entries[0].reason, /missing_fixture/);
});

test("normalise runs on fixture data too, so fixtures exercise the live code path", async () => {
  process.env.SKIP_LIVE_DATA = "true";
  const ing = probabilities({ normalise: (raw) => raw.races.map((r) => r.id) });
  const { data } = await ing.run({ sources: SOURCES });
  assert.deepEqual(data, ["SEN-ZZ", "SEN-QQ", "GOV-ZZ"]);
});

/* ---------------------------------------------------------------- live mode */

test("THE LOAD-BEARING TEST — a failed live fetch returns NA and does NOT fall back to the fixture", async () => {
  process.env.SKIP_LIVE_DATA = "false";
  const ing = defineIngester({
    id: "test_probabilities",
    sourceId: "fixture_source",
    kind: "probability",
    fixture: "probabilities/sample_probabilities.yml", // exists, and must NOT be used
    fetchLive: async () => {
      throw new Error("upstream timed out");
    },
  });
  const { data, provenance, gaps } = await ing.run({ sources: SOURCES });

  assert.equal(isNA(data), true, "a failed live fetch must yield NA");
  assert.equal(provenance.ok, false);
  assert.equal(provenance.mode, "live");
  assert.match(gaps.entries[0].reason, /fetch_failed: upstream timed out/);
  // If this ever returns the fixture's 0.52, the ledger would contain an invented
  // probability indistinguishable from a measured one.
  assert.notEqual(data?.races?.[0]?.p, 0.52);
});

test("a successful live fetch is used and marked live", async () => {
  process.env.SKIP_LIVE_DATA = "false";
  const ing = probabilities({ fetchLive: async () => ({ races: [{ id: "SEN-ZZ", p: 0.61 }] }) });
  const { data, provenance } = await ing.run({ sources: SOURCES });
  assert.equal(provenance.mode, "live");
  assert.equal(provenance.ok, true);
  assert.equal(data.races[0].p, 0.61);
});

test("live fetches retry up to the source's retry count, then gap", async () => {
  process.env.SKIP_LIVE_DATA = "false";
  let attempts = 0;
  const sources = { ...SOURCES, fixture_source: { ...SOURCES.fixture_source, retries: 2 } };
  const ing = probabilities({
    fetchLive: async () => {
      attempts++;
      throw new Error("flaky");
    },
  });
  const { data } = await ing.run({ sources });
  assert.equal(attempts, 3, "one initial attempt plus two retries");
  assert.equal(isNA(data), true);
});

test("a retry that eventually succeeds is used", async () => {
  process.env.SKIP_LIVE_DATA = "false";
  let attempts = 0;
  const sources = { ...SOURCES, fixture_source: { ...SOURCES.fixture_source, retries: 2 } };
  const ing = probabilities({
    fetchLive: async () => {
      if (++attempts < 3) throw new Error("flaky");
      return { races: [] };
    },
  });
  const { provenance } = await ing.run({ sources });
  assert.equal(provenance.ok, true);
  assert.equal(provenance.attempt, 2);
});

/* -------------------------------------------------------- GUARDRAILS 6 & 7 */

test("GUARDRAIL 6 — an unverified source is never fetched live", async () => {
  process.env.SKIP_LIVE_DATA = "false";
  let called = false;
  const ing = probabilities({
    sourceId: "unverified_source",
    fetchLive: async () => {
      called = true;
      return {};
    },
  });
  const { data, provenance, gaps } = await ing.run({ sources: SOURCES });
  assert.equal(called, false, "no request may be made against a source whose terms are unread");
  assert.equal(isNA(data), true);
  assert.equal(provenance.refused, true);
  assert.match(gaps.entries[0].reason, /source_not_verified/);
});

test("GUARDRAIL 6 — a BLOCKED source stops the run, it is not merely skipped", async () => {
  process.env.SKIP_LIVE_DATA = "false";
  const ing = probabilities({ sourceId: "blocked_source" });
  await assert.rejects(() => ing.run({ sources: SOURCES }), BlockedSourceError);
});

test("a blocked source stops the run in fixtures mode too", async () => {
  process.env.SKIP_LIVE_DATA = "true";
  const ing = probabilities({ sourceId: "blocked_source" });
  await assert.rejects(() => ing.run({ sources: SOURCES }), BlockedSourceError);
});

test("GUARDRAIL 7 — a keyed source with no key in the environment is refused, not attempted", async () => {
  process.env.SKIP_LIVE_DATA = "false";
  delete process.env.TEST_ONLY_KEY;
  const ing = probabilities({ sourceId: "keyed_source" });
  const { gaps } = await ing.run({ sources: SOURCES });
  assert.match(gaps.entries[0].reason, /missing_key: TEST_ONLY_KEY/);
});

test("liveFetchPermitted reports the reason rather than just a boolean", () => {
  assert.equal(liveFetchPermitted(SOURCES.fixture_source, "fixture_source").allowed, true);
  assert.match(liveFetchPermitted(SOURCES.unverified_source, "unverified_source").reason, /GUARDRAIL 6/);
  assert.match(liveFetchPermitted(undefined, "nope").reason, /not in config\/sources\.yml/);
});

/* -------------------------------------------------------------------- misc */

test("runAll shares one gap log across ingesters", async () => {
  process.env.SKIP_LIVE_DATA = "true";
  const { results, gaps } = await runAll(
    [probabilities({ id: "a", fixture: "nope_a.yml" }), probabilities({ id: "b", fixture: "nope_b.yml" })],
    { sources: SOURCES },
  );
  assert.equal(gaps.count, 2);
  assert.equal(isNA(results.a.data), true);
  assert.equal(isNA(results.b.data), true);
});

test("the gap log summarises by source for the Actions log", () => {
  const g = new GapLog();
  g.record({ source: "fixture_source", subject: "D-ZZALPHA", field: "p", reason: "fetch_failed: 503", at: null });
  g.record({ source: "fixture_source", subject: "R-ZZBRAVO", field: "p", reason: "fetch_failed: 503", at: null });
  assert.match(g.summary(), /fixture_source: 2 gap\(s\)/);
});

test("blocked sources are documented with a reason", async () => {
  // Blocked entries in sources.yml are correct and expected — the terms review put
  // them there. What must never happen is an ingester pointing at one, or a scoring
  // weight depending on one. The first is checked when ingesters exist (Phase 2);
  // the second is checked here and by the sources cross-check.
  const { readYaml, paths } = await import("../../scripts/lib/io.js");
  const sources = readYaml(paths.config("sources.yml")).sources;
  const blocked = Object.entries(sources).filter(([, s]) => s.status === "blocked");
  assert.ok(blocked.length > 0, "the terms review found blocked sources; this test should be exercising something");

  for (const [id, s] of blocked) {
    assert.match(s.tos_note, /BLOCKED/, `${id} is blocked but its note does not say why`);
    assert.ok(s.tos_checked, `${id} is blocked without a dated terms check`);
  }

  // Nothing may point an ingester at a blocked source; that is checked below.
});

test("no ingester may be built against a blocked source", async () => {
  // There are no ingesters yet. When scripts/ingesters/ is populated in Phase 2,
  // this test starts biting automatically rather than needing to be remembered.
  const { readYaml, paths, listFiles } = await import("../../scripts/lib/io.js");
  const sources = readYaml(paths.config("sources.yml")).sources;
  const blockedIds = Object.entries(sources).filter(([, s]) => s.status === "blocked").map(([id]) => id);

  const files = listFiles(paths.from("scripts", "ingesters"), { extension: ".mjs" });
  for (const f of files) {
    const { readText } = await import("../../scripts/lib/io.js");
    const src = readText(paths.from("scripts", "ingesters", f));
    for (const id of blockedIds)
      assert.doesNotMatch(src, new RegExp(`sourceId:\\s*["']${id}["']`), `${f} targets blocked source ${id}`);
  }
});
