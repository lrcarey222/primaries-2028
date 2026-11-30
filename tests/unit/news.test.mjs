/* The news layer's collapse and tagging: lib/cluster.js (republications become
   one cluster) and lib/classify.js + scripts/lib/anthropic.js (one tag from
   config/scoring.yml news.tags, an is_2028_race flag, a keyword fallback).

   News never scores (docs/design.md section 9). These tests are about labels on
   a feed, and about the model never being able to invent a label. */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  normaliseHeadline, similarity, dedupe, clusterId, dedupeStats, rankClusters, fingerprint, outletOf,
} from "../../lib/cluster.js";
import {
  SYSTEM_PROMPT, TAG_HINTS, tagOptions, buildPrompt, responseSchema, validateVerdict, matchVerdicts,
  keywordClassify, KEYWORD_RULES, RACE_PATTERN,
} from "../../lib/classify.js";
import { classifyBatch, writeText, describeError } from "../../scripts/lib/anthropic.js";
import { NEWS_TAGS } from "../../config/schema/scoring.schema.js";
import { loadConfigs } from "../../scripts/lib/io.js";

const S = loadConfigs().scoring;
const NEWS = S.news;
const LLM = S.briefing.llm;
const TAGS = tagOptions(NEWS.tags);
const opts = { tagIds: NEWS.tags, minConfidence: LLM.min_confidence };

test("news is configured as context, never scored", () => {
  assert.equal(NEWS.scored, false);
  assert.ok(NEWS.tags.includes("other"));
  assert.ok(NEWS.gdelt_delay_ms >= 5000, "GDELT asks for at least 5 seconds between requests");
});

/* ================================================================ clustering */

const item = (id, title, date, domain = `${id}.example`, subject = "D-ZZALPHA") => ({ id, subject, title, date, domain });
const CLUSTER = { windowHours: NEWS.cluster_window_hours, threshold: NEWS.cluster_similarity };

test("headline normalisation strips the publisher suffix wire stories carry", () => {
  assert.equal(
    normaliseHeadline("Zara Alpha wins endorsement from state chair - Fixture Wire"),
    normaliseHeadline("Zara Alpha wins endorsement from state chair"),
  );
});

test("near-identical headlines are similar; unrelated ones are not", () => {
  assert.equal(similarity("Zara Alpha wins endorsement", "Zara Alpha wins endorsement"), 1);
  assert.ok(similarity("Zara Alpha wins new endorsement", "Zara Alpha wins endorsement") > 0.5);
  assert.ok(similarity("Zara Alpha wins endorsement", "Poll shows tight fictional primary") < 0.2);
});

test("ONE WIRE STORY REPUBLISHED THIRTY TIMES IS ONE CLUSTER CARRIED BY THIRTY OUTLETS", () => {
  const items = Array.from({ length: 30 }, (_, i) =>
    item(`i${i}`, "Zara Alpha wins endorsement from fictional state chair", "2026-12-08T12:00:00Z", `outlet${i}.example`));
  const groups = dedupe(items, CLUSTER);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].items.length, 30);
  assert.equal(groups[0].outlet_count, 30);
  assert.equal(groups[0].outlets.length, 30);
});

test("the same outlet twice is one outlet", () => {
  const items = [
    item("a", "Zara Alpha wins endorsement", "2026-12-08T12:00:00Z", "same.example"),
    item("b", "Zara Alpha wins endorsement", "2026-12-08T13:00:00Z", "SAME.example"),
  ];
  assert.equal(dedupe(items, CLUSTER)[0].outlet_count, 1);
  assert.equal(outletOf({ domain: "A.Example" }), "a.example");
});

test("single-link agglomeration catches a story rewritten down a chain", () => {
  const items = [
    item("a", "Zara Alpha adds staff in fictional state", "2026-12-01T00:00:00Z"),
    item("b", "Zara Alpha adds new staff in fictional state race", "2026-12-01T02:00:00Z"),
    item("c", "Zara Alpha adds new senior hires in the fictional state race", "2026-12-01T04:00:00Z"),
  ];
  assert.equal(dedupe(items, { windowHours: 72, threshold: 0.5 }).length, 1);
});

test("the same headline outside the window is a second cluster", () => {
  const items = [item("a", "Zara Alpha wins endorsement", "2026-12-01T00:00:00Z"), item("b", "Zara Alpha wins endorsement", "2026-12-08T00:00:00Z")];
  assert.equal(dedupe(items, CLUSTER).length, 2);
});

test("different candidates never merge, however similar the headline", () => {
  const items = [
    item("a", "Debate stage set for fictional forum", "2026-12-01T00:00:00Z", "a.example", "D-ZZALPHA"),
    item("b", "Debate stage set for fictional forum", "2026-12-01T01:00:00Z", "b.example", "R-ZZBRAVO"),
  ];
  assert.equal(dedupe(items, CLUSTER).length, 2);
});

test("a cluster is dated when the story broke, not when it was last republished", () => {
  const [g] = dedupe([item("late", "Same story", "2026-12-02T00:00:00Z"), item("early", "Same story", "2026-12-01T00:00:00Z")], CLUSTER);
  assert.equal(g.representative.id, "early");
  assert.equal(g.first_seen, "2026-12-01T00:00:00Z");
  assert.equal(g.last_seen, "2026-12-02T00:00:00Z");
});

test("CLUSTER IDS ARE STABLE: the tag cache is keyed by them", () => {
  const items = [item("a", "Same story", "2026-12-01T09:30:00Z"), item("b", "Same story", "2026-12-01T10:00:00Z")];
  const one = dedupe(items, CLUSTER)[0].id;
  const two = dedupe([...items].reverse(), CLUSTER)[0].id;
  assert.equal(one, two, "input order must not change the id");
  assert.match(one, /^d-zzalpha-202612010930-[0-9a-f]{8}$/);
  assert.notEqual(clusterId("D-ZZALPHA", "2026-12-01T09:30:00Z", "x"), clusterId("D-ZZALPHA", "2026-12-01T09:30:00Z", "y"));
  assert.equal(fingerprint("abc"), fingerprint("abc"));
  assert.notEqual(fingerprint("abc"), fingerprint("abd"));
});

test("clusters rank by outlet count, then recency, then id", () => {
  const ranked = rankClusters([
    { id: "a", outlet_count: 2, last_seen: "2026-12-01" },
    { id: "b", outlet_count: 5, last_seen: "2026-11-01" },
    { id: "c", outlet_count: 2, last_seen: "2026-12-03" },
    { id: "d", outlet_count: 2, last_seen: "2026-12-03" },
  ]);
  assert.deepEqual(ranked.map((c) => c.id), ["b", "c", "d", "a"]);
});

test("dedupe stats report the collapse ratio", () => {
  const items = Array.from({ length: 20 }, (_, i) => item(`i${i}`, "Same story", "2026-12-01T00:00:00Z"));
  const stats = dedupeStats(items, dedupe(items, CLUSTER));
  assert.deepEqual([stats.items, stats.groups, stats.ratio], [20, 1, 20]);
});

/* ================================================================ the prompt */

test("GUARDRAIL 8 IS IN THE SYSTEM PROMPT, EXPLICITLY", () => {
  assert.match(SYSTEM_PROMPT, /factual and neutral about real people/i);
  assert.match(SYSTEM_PROMPT, /do not characterise,\s+judge,\s+mock,\s+speculate/i);
  assert.match(SYSTEM_PROMPT, /classifier, not a commentator/i);
});

test("the prompt is about the 2028 nominations, says tags never score, and forbids training-data recall", () => {
  assert.match(SYSTEM_PROMPT, /2028 US\s+presidential nominations/);
  assert.match(SYSTEM_PROMPT, /never score/i);
  assert.match(SYSTEM_PROMPT, /do not use anything you may recall/i);
  assert.doesNotMatch(SYSTEM_PROMPT, /midterm|archetype/i);
});

test("every configured tag has a plain-language hint, and options follow the config", () => {
  for (const t of NEWS_TAGS) assert.ok(TAG_HINTS[t], `no hint for ${t}`);
  assert.deepEqual(TAGS.map((t) => t.id), NEWS.tags);
  assert.equal(tagOptions(["brand_new_tag"])[0].description, "brand new tag", "an unhinted tag is described by its id");
});

test("the response schema pins the tag enum to the config and requires the race flag", () => {
  const v = responseSchema(TAGS).schema.properties.verdicts.items;
  assert.deepEqual(v.properties.tag.enum, NEWS.tags);
  assert.ok(!v.properties.tag.enum.includes(null), "'other' exists, so declining is not a null tag");
  assert.equal(v.properties.is_2028_race.type, "boolean");
  assert.ok(v.required.includes("is_2028_race"));
  assert.equal(v.additionalProperties, false);
});

test("the prompt numbers stories so verdicts match positionally, and uses display names", () => {
  const prompt = buildPrompt({
    items: [{ subject: "D-ZZALPHA", title: "One", date: "2026-12-01" }, { subject: "R-ZZBRAVO", title: "Two", date: "2026-12-02" }],
    tags: TAGS,
    subjectLabels: { "D-ZZALPHA": "Zara Alpha" },
  });
  assert.match(prompt, /1\. subject: Zara Alpha/);
  assert.match(prompt, /2\. subject: R-ZZBRAVO/);
  assert.match(prompt, /early_state_travel:/);
});

/* ================================================================ validation */

const good = { tag: "endorsement", is_2028_race: true, confidence: 0.9, reasoning: "States an endorsement." };

test("a well-formed verdict passes", () => {
  const got = validateVerdict(good, opts);
  assert.equal(got.ok, true);
  assert.deepEqual(got.verdict, { tag: "endorsement", is_2028_race: true, confidence: 0.9, reasoning: "States an endorsement." });
});

test("AN INVENTED TAG IS REJECTED, AND SO IS A MISSING ONE", () => {
  for (const tag of ["seemed_tired", null, undefined, 3]) {
    const got = validateVerdict({ ...good, tag }, opts);
    assert.equal(got.ok, false);
    assert.equal(got.untagged, true);
    assert.match(got.reason, /not in the configured list/);
  }
});

test("A LOW-CONFIDENCE VERDICT IS LEFT UNTAGGED, NOT ROUNDED UP", () => {
  const got = validateVerdict({ ...good, confidence: 0.3 }, opts);
  assert.equal(got.ok, false);
  assert.equal(got.untagged, true);
  assert.match(got.reason, /below the/);
});

test("a malformed confidence or race flag is rejected", () => {
  for (const c of ["high", NaN, -1, 2, undefined]) assert.equal(validateVerdict({ ...good, confidence: c }, opts).ok, false);
  for (const r of ["yes", null, undefined, 1]) assert.equal(validateVerdict({ ...good, is_2028_race: r }, opts).ok, false);
});

test("A MISSING VERDICT IS UNTAGGED, NOT SILENTLY DROPPED", () => {
  const matched = matchVerdicts([{ title: "a" }, { title: "b" }], [{ index: 1, ...good }], opts);
  assert.equal(matched.length, 2);
  assert.equal(matched[0].ok, true);
  assert.equal(matched[1].ok, false);
  assert.match(matched[1].reason, /no verdict/);
});

/* ================================================================ keyword fallback */

test("the keyword fallback tags only the unambiguous", () => {
  const got = keywordClassify([{ title: "Zeke Bravo suspends his presidential campaign" }], opts);
  assert.equal(got[0].ok, true);
  assert.equal(got[0].verdict.tag, "withdrawal");
  assert.equal(got[0].verdict.is_2028_race, true);
  assert.equal(got[0].fallback, true);
});

test("THE FALLBACK ABSTAINS WHEN TWO RULES MATCH", () => {
  const got = keywordClassify([{ title: "New poll follows endorsement of Zara Alpha" }], opts);
  assert.equal(got[0].ok, false);
  assert.match(got[0].reason, /ambiguous/);
});

test("the fallback abstains on anything it does not recognise, and never guesses 'other'", () => {
  const got = keywordClassify([{ title: "Zara Alpha cuts ribbon on county bridge" }], opts);
  assert.equal(got[0].ok, false);
  assert.match(got[0].reason, /no keyword rule matched/);
});

test("without a race keyword the fallback says it cannot tell (null), not false", () => {
  const got = keywordClassify([{ title: "Zeke Bravo reports record fundraising haul" }], opts);
  assert.equal(got[0].verdict.tag, "fundraising");
  assert.equal(got[0].verdict.is_2028_race, null);
  assert.ok(RACE_PATTERN.test("the 2028 primary"));
});

test("every keyword rule names a configured tag, and 'other' has no rule", () => {
  for (const r of KEYWORD_RULES) assert.ok(NEWS.tags.includes(r.tag), `${r.tag} is not in news.tags`);
  assert.ok(!KEYWORD_RULES.some((r) => r.tag === "other"));
});

/* ================================================================ the API call (fake client) */

const fakeClient = (reply) => {
  const calls = [];
  return {
    calls,
    messages: {
      create: async (req) => {
        calls.push(req);
        if (reply instanceof Error) throw reply;
        return typeof reply === "function" ? reply(req) : reply;
      },
    },
  };
};
const textReply = (text, extra = {}) => ({ stop_reason: "end_turn", content: [{ type: "text", text }], usage: { input_tokens: 1, output_tokens: 2 }, ...extra });
const ITEMS = [{ subject: "D-ZZALPHA", title: "Zara Alpha wins endorsement", date: "2026-12-08" }, { subject: "D-ZZALPHA", title: "Bridge repair", date: "2026-12-09" }];

test("classifyBatch sends the configured model, effort and schema, and no temperature", async () => {
  const client = fakeClient(textReply(JSON.stringify({ verdicts: [{ index: 1, ...good }, { index: 2, tag: "other", is_2028_race: false, confidence: 0.8, reasoning: "x" }] })));
  const got = await classifyBatch({ items: ITEMS, llmConfig: LLM, labels: NEWS.tags, client });
  assert.equal(got.mode, "llm");
  assert.equal(got.verdicts[0].verdict.tag, "endorsement");
  assert.equal(got.verdicts[1].verdict.is_2028_race, false);
  const req = client.calls[0];
  assert.equal(req.model, LLM.model);
  assert.equal(req.max_tokens, LLM.max_tokens);
  assert.equal(req.output_config.effort, LLM.effort);
  assert.deepEqual(req.output_config.format.schema.properties.verdicts.items.properties.tag.enum, NEWS.tags);
  assert.ok(!("temperature" in req));
  assert.equal(req.system, SYSTEM_PROMPT);
});

test("no client falls back to keywords; 'skip' config skips instead", async () => {
  const kw = await classifyBatch({ items: ITEMS, llmConfig: LLM, labels: NEWS.tags, client: null });
  assert.equal(kw.mode, "keywords");
  assert.equal(kw.verdicts[0].verdict.tag, "endorsement");
  const skip = await classifyBatch({ items: ITEMS, llmConfig: { ...LLM, fallback_when_unavailable: "skip" }, labels: NEWS.tags, client: null });
  assert.equal(skip.mode, "skipped");
  assert.ok(skip.verdicts.every((v) => v.ok === false && v.untagged));
});

test("a refusal, a truncation, bad JSON or a thrown error falls back and says why", async () => {
  const cases = [
    [textReply("", { stop_reason: "refusal", stop_details: { category: "cyber" } }), /declined.*cyber/],
    [textReply("{", { stop_reason: "max_tokens" }), /max_tokens/],
    [textReply("not json"), /unparseable/],
    [new Error("socket hang up"), /unexpected error: socket hang up/],
  ];
  for (const [reply, why] of cases) {
    const got = await classifyBatch({ items: ITEMS, llmConfig: LLM, labels: NEWS.tags, client: fakeClient(reply) });
    assert.equal(got.mode, "keywords");
    assert.match(got.reason, why);
  }
  assert.match(describeError(new Error("x")), /unexpected error/);
});

test("writeText returns text, or a reason, never throws", async () => {
  const ok = await writeText({ llmConfig: LLM, system: "s", user: "u", maxTokens: 99, client: fakeClient(textReply("Hello floor.")) });
  assert.deepEqual([ok.ok, ok.text], [true, "Hello floor."]);
  const none = await writeText({ llmConfig: LLM, system: "s", user: "u", client: null });
  assert.equal(none.ok, false);
  const cut = await writeText({ llmConfig: LLM, system: "s", user: "u", client: fakeClient(textReply("Half", { stop_reason: "max_tokens" })) });
  assert.equal(cut.ok, false);
  const boom = await writeText({ llmConfig: LLM, system: "s", user: "u", client: fakeClient(new Error("down")) });
  assert.match(boom.reason, /down/);
});
