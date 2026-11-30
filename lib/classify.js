/* ============================================================================
   CLASSIFY — the news-tagging contract for The Wire.
   ----------------------------------------------------------------------------
   Pure. Builds the prompt, defines the response schema, validates what comes
   back, and provides the keyword fallback used when no model is available. The
   API call lives in scripts/lib/anthropic.js, because that is IO.

   TAGS, NOT POINTS. News never scores (docs/design.md section 9): the market
   already prices it. A tag is a label on a cluster of articles so a delegate can
   scan The Wire ("endorsement", "poll", "withdrawal"), and the model also says
   whether the story is actually about the 2028 nomination race at all, so a
   namesake or an unrelated story about the same person can be dimmed.

   GUARDRAIL 8 IS ENFORCED IN THREE PLACES, not one:
     1. The system prompt tells the model to label factually and never to
        characterise, judge or speculate about a real person.
     2. The response schema has no free-text field except `reasoning`, which is
        kept for the Chair's record and never reaches the site.
     3. validateVerdict rejects a tag outside config/scoring.yml news.tags, so the
        model cannot invent a category, and an unconfident verdict is recorded
        untagged rather than forced into the nearest label.
   ============================================================================ */

/* --------------------------------------------------------------------------
   The prompt
   -------------------------------------------------------------------------- */

export const SYSTEM_PROMPT = `You label news stories for a private fantasy league about the 2028 US
presidential nominations. The league's prices come from prediction markets;
these labels are context on a news feed and never score anything.

Your only job is to give each story ONE tag from a fixed list, and to say whether
the story is actually about the 2028 presidential nomination race. You are a
classifier, not a commentator.

RULES, in order of importance:

1. Be factual and neutral about real people. Do not characterise, judge, mock,
   speculate about motive, or editorialise. A person in the news for something
   grim is labelled flatly and nothing more is said about it. Your reasoning
   field is read by the league's chair; write it as a clerk would, not as a
   columnist.

2. Only use a tag from the list you are given. If no specific tag fits, use
   "other". Do not stretch a label to make a story fit.

3. is_2028_race is true only when the story concerns the 2028 presidential
   nomination contest: a run, a decision about running, the campaign, its
   money, staff, endorsements, debates, polls or primaries. A story about the
   same person's current job, or about someone else with the same name, is
   false.

4. Report your genuine confidence. A story that is ambiguous, or that you are
   not sure concerns the named subject at all, should carry low confidence. Low
   confidence stories are left untagged, which is the correct outcome and costs
   nothing.

5. Judge only what the headline and description actually say. Do not infer
   events that are not stated, and do not use anything you may recall about
   these people or this race from training. The league's data comes from
   ingesters, not from your memory, and the field changes weekly.`;

/* Plain-language meaning of each tag, for the prompt. Keyed by the ids in
   config/schema/scoring.schema.js NEWS_TAGS; a tag with no entry here is
   described by its id, so a new tag never needs a parallel edit to work. */
export const TAG_HINTS = Object.freeze({
  launch: "formally announces a campaign or files to run",
  exploratory: "forms an exploratory committee, or publicly weighs or rules out a run",
  endorsement: "gives or receives an endorsement",
  poll: "a poll result or polling analysis",
  fundraising: "money raised or spent, FEC reports, donors, super PACs",
  debate: "a debate, forum, or debate qualification",
  early_state_travel: "travel or events in an early primary or caucus state",
  staff: "campaign hires, departures, or advisers",
  legal: "lawsuits, investigations, indictments, or ballot-access rulings",
  withdrawal: "ends or suspends a campaign",
  other: "anything else about the subject",
});

/** The configured tags as labelled options for the prompt and schema. */
export function tagOptions(tags) {
  return tags.map((id) => ({ id, description: TAG_HINTS[id] ?? id.replace(/_/g, " ") }));
}

/**
 * The user-facing part of the prompt for one batch.
 * Items are numbered so the response can be matched back positionally without
 * relying on the model echoing ids correctly.
 */
export function buildPrompt({ items, tags, subjectLabels }) {
  const list = tags.map((t) => `  - ${t.id}: ${t.description}`).join("\n");
  const rendered = items
    .map((item, i) => {
      const subject = subjectLabels?.[item.subject] ?? item.subject;
      return [
        `${i + 1}. subject: ${subject}`,
        `   headline: ${item.title}`,
        item.description ? `   description: ${item.description}` : null,
        `   date: ${item.date}`,
      ].filter(Boolean).join("\n");
    })
    .join("\n\n");

  return `Tags:
${list}

Tag each of the following ${items.length} stor${items.length === 1 ? "y" : "ies"}. Return one verdict per story, in the same order.

${rendered}`;
}

/** JSON schema for output_config.format; the model cannot return anything else. */
export function responseSchema(tags) {
  return {
    type: "json_schema",
    schema: {
      type: "object",
      additionalProperties: false,
      required: ["verdicts"],
      properties: {
        verdicts: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["index", "tag", "is_2028_race", "confidence", "reasoning"],
            properties: {
              index: { type: "integer", description: "1-based index of the story this verdict is for" },
              tag: { type: "string", enum: tags.map((t) => t.id), description: "Exactly one tag from the list" },
              is_2028_race: {
                type: "boolean",
                description: "True only if the story is about the 2028 presidential nomination race",
              },
              confidence: { type: "number", minimum: 0, maximum: 1 },
              reasoning: { type: "string", description: "One neutral sentence for the chair's record" },
            },
          },
        },
      },
    },
  };
}

/* --------------------------------------------------------------------------
   Validation
   -------------------------------------------------------------------------- */

/**
 * Validate one verdict against the configured tags.
 * Returns { ok, verdict } or { ok: false, reason, untagged }. A rejected verdict
 * is recorded untagged; it never falls back to a guess.
 */
export function validateVerdict(raw, { tagIds, minConfidence }) {
  if (!raw || typeof raw !== "object") return { ok: false, untagged: true, reason: "verdict is not an object" };

  const { tag, confidence, is_2028_race: race, reasoning } = raw;

  if (typeof tag !== "string" || !tagIds.includes(tag))
    return { ok: false, untagged: true, reason: `tag "${tag}" is not in the configured list` };

  if (typeof confidence !== "number" || Number.isNaN(confidence) || confidence < 0 || confidence > 1)
    return { ok: false, untagged: true, reason: `confidence ${confidence} is not a probability` };

  if (typeof race !== "boolean")
    return { ok: false, untagged: true, reason: "is_2028_race is not a boolean" };

  if (confidence < minConfidence)
    return {
      ok: false,
      untagged: true,
      reason: `confidence ${confidence} is below the ${minConfidence} threshold`,
      confidence,
    };

  return {
    ok: true,
    verdict: {
      tag,
      is_2028_race: race,
      confidence,
      reasoning: typeof reasoning === "string" ? reasoning : null,
    },
  };
}

/** Match a batch of verdicts back onto the items they describe. */
export function matchVerdicts(items, verdicts, opts) {
  const byIndex = new Map();
  for (const v of verdicts ?? []) {
    if (Number.isInteger(v?.index)) byIndex.set(v.index, v);
  }

  return items.map((item, i) => {
    const raw = byIndex.get(i + 1);
    if (!raw) return { item, ok: false, untagged: true, reason: "the model returned no verdict for this story" };
    return { item, ...validateVerdict(raw, opts) };
  });
}

/* --------------------------------------------------------------------------
   Keyword fallback
   --------------------------------------------------------------------------
   Used when no API key is present or the call fails. Deliberately CONSERVATIVE:
   it tags only what an unambiguous phrase makes obvious and abstains otherwise.
   A keyword guess dressed up as a tag would be worse than a gap, because the gap
   is visible on the site and the guess is not.

   Patterns live here rather than in config because they are a parsing detail,
   not a rule of the game: nothing is scored, only which label applies.
   -------------------------------------------------------------------------- */

export const KEYWORD_RULES = Object.freeze([
  { tag: "withdrawal", pattern: /\b(drops? out|dropped out|ends (?:his |her |their )?(?:presidential )?(?:campaign|bid)|suspends? (?:his |her |their )?(?:presidential )?(?:campaign|bid)|withdraws? from the (?:race|primary))\b/i },
  { tag: "launch", pattern: /\b(announces? (?:a |her |his |their )?(?:presidential )?(?:run|bid|candidacy|campaign)|launch(?:es|ed)? (?:a |her |his |their )?(?:presidential )?(?:campaign|bid)|enters? the (?:presidential )?race|statement of candidacy)\b/i },
  { tag: "exploratory", pattern: /\b(exploratory committee|weighs? (?:a )?(?:presidential )?(?:run|bid)|considering a (?:presidential )?(?:run|bid)|rules? out (?:a )?(?:presidential )?(?:run|bid)|won't run|will not run)\b/i },
  { tag: "endorsement", pattern: /\b(endorse[sd]?|endorsement|backed by)\b/i },
  { tag: "poll", pattern: /\b(poll|polls|polling|survey finds)\b/i },
  { tag: "fundraising", pattern: /\b(fundrais\w*|cash on hand|raised \$|outraised|war chest|super ?pac|donors?|fec (?:report|filing))\b/i },
  { tag: "debate", pattern: /\b(debates?|candidate forum)\b/i },
  { tag: "early_state_travel", pattern: /\b(iowa|new hampshire|south carolina|nevada|caucus(?:es)?)\b/i },
  { tag: "staff", pattern: /\b(campaign manager|hires?|hired|adviser|advisor|chief strategist|staffer)\b/i },
  { tag: "legal", pattern: /\b(indict\w*|lawsuit|sued|grand jury|arraign\w*|charged with|investigation|ballot access)\b/i },
]);

/* Words that make a story plausibly about the presidential race. A keyword hit
   says only "plausibly"; without one the fallback says it cannot tell (null),
   rather than claiming the story is unrelated. */
export const RACE_PATTERN = /\b(2028|president(?:ial)?|white house|primar(?:y|ies)|nominat(?:ion|ee)|caucus(?:es)?)\b/i;

const FALLBACK_CONFIDENCE = 0.75; // literal-ok: fixed confidence for an unambiguous keyword hit

/**
 * Tag without a model. Returns the same shape as matchVerdicts, and abstains far
 * more often, which is the intended behaviour, not a deficiency.
 * `is_2028_race` is true on a race keyword and null (unknown) otherwise.
 */
export function keywordClassify(items, { tagIds, minConfidence }) {
  return items.map((item) => {
    const haystack = `${item.title ?? ""} ${item.description ?? ""}`;
    const hits = KEYWORD_RULES.filter((r) => tagIds.includes(r.tag) && r.pattern.test(haystack));

    // More than one rule matching means the story is ambiguous, and an ambiguous
    // story is exactly the kind a keyword rule should refuse to call.
    if (hits.length !== 1) {
      return {
        item,
        ok: false,
        untagged: true,
        fallback: true,
        reason: hits.length === 0
          ? "no keyword rule matched"
          : `${hits.length} keyword rules matched (${hits.map((h) => h.tag).join(", ")}): ambiguous`,
      };
    }

    if (FALLBACK_CONFIDENCE < minConfidence) {
      return { item, ok: false, untagged: true, fallback: true, reason: "keyword confidence is below the configured threshold" };
    }

    return {
      item,
      ok: true,
      fallback: true,
      verdict: {
        tag: hits[0].tag,
        is_2028_race: RACE_PATTERN.test(haystack) ? true : null,
        confidence: FALLBACK_CONFIDENCE,
        reasoning: `Keyword rule matched: ${hits[0].pattern}. No model was available.`,
      },
    };
  });
}
