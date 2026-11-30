/* ============================================================================
   ANTHROPIC — the two model calls, and nothing else.
   ----------------------------------------------------------------------------
   IO, so it lives in scripts/. The prompts, schemas and validators are pure and
   live in lib/classify.js (news tags) and lib/briefing.js (the Floor Report),
   so they are tested without a key and without a network. This file is the thin
   part.

   WHY A SECOND DEPENDENCY. @anthropic-ai/sdk is the official client: typed
   errors, retries with backoff, and request timeouts. Hand-rolling those over
   fetch is the sort of code that looks fine and then mis-handles a 429 on the
   night a report is due.

   Every request setting comes from config/scoring.yml `briefing.llm` (passed in
   as `llmConfig`). Nothing about the request is decided here.
   ============================================================================ */
import Anthropic from "@anthropic-ai/sdk";
import { anthropicKey } from "./env.js";
import {
  SYSTEM_PROMPT, buildPrompt, responseSchema, matchVerdicts, keywordClassify, tagOptions,
} from "../../lib/classify.js";

export function makeClient() {
  const key = anthropicKey();
  if (!key) return null;
  return new Anthropic({ apiKey: key });
}

export function isAvailable() {
  return anthropicKey() !== null;
}

/**
 * Tag a batch of clusters (each passed as its representative item).
 *
 * @param {object} args
 *   items          [{subject, title, description?, date}]
 *   llmConfig      config/scoring.yml briefing.llm
 *   labels         the allowed tags (config/scoring.yml news.tags)
 *   subjectLabels  {candidateId: display name} for the prompt
 *   client         optional injected client (tests); null forces the fallback
 * @returns {{verdicts, mode: "llm"|"keywords"|"skipped", reason?, usage?}}
 *
 * NEVER throws for an API failure: a failed call falls back to keyword rules
 * (or skips, per llmConfig.fallback_when_unavailable) and says why. It does not
 * invent: the fallback abstains far more often, and every abstention is a gap.
 */
export async function classifyBatch({ items, llmConfig, labels, subjectLabels, client }) {
  const tags = tagOptions(labels);
  const opts = { tagIds: tags.map((t) => t.id), minConfidence: llmConfig.min_confidence };

  const fallback = (reason) =>
    llmConfig.fallback_when_unavailable === "skip"
      ? { verdicts: items.map((item) => ({ item, ok: false, untagged: true, reason })), mode: "skipped", reason }
      : { verdicts: keywordClassify(items, opts), mode: "keywords", reason };

  const api = client === undefined ? makeClient() : client;
  if (!api) return fallback("ANTHROPIC_API_KEY is not set");

  try {
    const response = await api.messages.create({
      model: llmConfig.model,
      max_tokens: llmConfig.max_tokens,
      // No `temperature`: the pinned model rejects sampling parameters.
      // Determinism comes from caching each verdict on disk, not the request.
      output_config: { effort: llmConfig.effort, format: responseSchema(tags) },
      system: SYSTEM_PROMPT,
      messages: [{ role: "user", content: buildPrompt({ items, tags, subjectLabels }) }],
    });

    if (response.stop_reason === "refusal")
      return fallback(`the model declined this batch (${response.stop_details?.category ?? "unspecified"})`);
    if (response.stop_reason === "max_tokens")
      return fallback("the response hit max_tokens before the verdicts were complete");

    const text = response.content.find((b) => b.type === "text")?.text ?? "";
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      return fallback("the model returned unparseable JSON despite the response schema");
    }

    return { verdicts: matchVerdicts(items, parsed.verdicts, opts), mode: "llm", usage: usageOf(response) };
  } catch (error) {
    return fallback(describeError(error));
  }
}

/**
 * Free text for the Floor Report. Returns {ok, text?, reason?, usage?}; never
 * throws. The caller validates every figure before anything is written.
 */
export async function writeText({ llmConfig, system, user, maxTokens, client }) {
  const api = client === undefined ? makeClient() : client;
  if (!api) return { ok: false, reason: "ANTHROPIC_API_KEY is not set" };
  try {
    const response = await api.messages.create({
      model: llmConfig.model,
      max_tokens: maxTokens ?? llmConfig.max_tokens,
      output_config: { effort: llmConfig.effort },
      system,
      messages: [{ role: "user", content: user }],
    });
    if (response.stop_reason === "refusal")
      return { ok: false, reason: `the model declined (${response.stop_details?.category ?? "unspecified"})` };
    if (response.stop_reason === "max_tokens")
      return { ok: false, reason: "the response hit max_tokens; the report would be truncated" };
    const text = response.content.filter((b) => b.type === "text").map((b) => b.text).join("\n").trim();
    if (!text) return { ok: false, reason: "the model returned no text" };
    return { ok: true, text, usage: usageOf(response) };
  } catch (error) {
    return { ok: false, reason: describeError(error) };
  }
}

function usageOf(response) {
  return {
    input_tokens: response.usage?.input_tokens ?? null,
    output_tokens: response.usage?.output_tokens ?? null,
    cache_read_input_tokens: response.usage?.cache_read_input_tokens ?? null,
  };
}

/* Typed errors, not string matching. Distinguishes retryable from terminal so a
   caller can decide whether re-running is worth it. */
export function describeError(error) {
  if (error instanceof Anthropic.AuthenticationError) return "authentication failed: check ANTHROPIC_API_KEY";
  if (error instanceof Anthropic.RateLimitError) return "rate limited: retryable, re-run later";
  if (error instanceof Anthropic.BadRequestError) return `bad request: ${error.message}`;
  if (error instanceof Anthropic.APIConnectionError) return "could not reach the API: retryable";
  if (error instanceof Anthropic.APIError) return `API error ${error.status}: ${error.message}`;
  return `unexpected error: ${error?.message ?? error}`;
}
