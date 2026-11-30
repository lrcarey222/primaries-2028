/* ============================================================================
   INGEST — the common interface every data source sits behind.
   ----------------------------------------------------------------------------
   Every ingester in scripts/ingesters/ is built with defineIngester(). None of
   them call fetch() directly, none of them read config, and none of them decide
   whether they are allowed to run. That is all here, once.

   THE ONE RULE WORTH READING TWICE
   --------------------------------
   In fixtures mode, a missing fixture is a gap.
   In live mode, a failed fetch is a gap.
   A failed LIVE fetch NEVER falls back to a fixture.

   That last line is the difference between a fixture and a lie. Fixtures are
   plausible-looking numbers written by us. If a live run quietly substituted one
   when an API timed out, the ledger would contain an invented probability that
   looks exactly like a real one, it would be scored, and nobody would ever know.
   So: live failure returns NA, records a gap, and the site shows a hole. A hole
   is recoverable. A fabricated number is not.
   ============================================================================ */
import { NA, gap } from "../../lib/na.js";
import { readYamlIfExists, paths, relative, log } from "./io.js";
import { skipLiveData, apiKeyFor } from "./env.js";

/* --------------------------------------------------------------------------
   Gap log
   -------------------------------------------------------------------------- */

export class GapLog {
  constructor() {
    this.entries = [];
  }
  record(entry) {
    this.entries.push(gap(entry));
    return NA;
  }
  get count() {
    return this.entries.length;
  }
  bySource() {
    const out = {};
    for (const e of this.entries) (out[e.source] ??= []).push(e);
    return out;
  }
  summary() {
    if (this.entries.length === 0) return "no data gaps";
    const by = this.bySource();
    return Object.entries(by)
      .map(([source, es]) => `  ${source}: ${es.length} gap(s) — ${[...new Set(es.map((e) => e.reason))].join(", ")}`)
      .join("\n");
  }
  toJSON() {
    return this.entries.map((e) => ({ ...e }));
  }
}

/* --------------------------------------------------------------------------
   Source gating
   -------------------------------------------------------------------------- */

export class BlockedSourceError extends Error {
  constructor(sourceId) {
    super(
      `source "${sourceId}" is marked BLOCKED in config/sources.yml. The pipeline refuses to run ` +
        `while any enabled ingester points at a blocked source. Disable the ingester or resolve the block.`,
    );
    this.name = "BlockedSourceError";
    this.sourceId = sourceId;
  }
}

/**
 * May this source be fetched live?
 * Returns { allowed: boolean, reason: string|null }.
 */
export function liveFetchPermitted(source, sourceId) {
  if (!source) return { allowed: false, reason: `source "${sourceId}" is not in config/sources.yml` };
  if (source.status === "blocked") throw new BlockedSourceError(sourceId);
  if (source.status !== "verified")
    return {
      allowed: false,
      reason:
        `source_not_verified: "${sourceId}" is "${source.status}". GUARDRAIL 6 — terms have not been ` +
        `read and dated, so no live request is made.`,
    };
  if (source.key_env && !apiKeyFor(source.key_env))
    return { allowed: false, reason: `missing_key: ${source.key_env} is not set in the environment` };
  return { allowed: true, reason: null };
}

/* --------------------------------------------------------------------------
   Fixtures
   -------------------------------------------------------------------------- */

function loadFixture(fixturePath) {
  const full = paths.fixtures(fixturePath);
  const data = readYamlIfExists(full);
  return { data, path: full, found: data !== undefined };
}

/* --------------------------------------------------------------------------
   defineIngester
   -------------------------------------------------------------------------- */

/**
 * @param {object} spec
 * @param {string} spec.id        ingester id, e.g. "gdelt_news"
 * @param {string} spec.sourceId  key in config/sources.yml
 * @param {string} spec.kind      probability | news | fundamentals | attention | results
 * @param {string} spec.fixture   path under tests/fixtures/
 * @param {(ctx: object) => Promise<any>} spec.fetchLive
 *        Performs the live request and returns parsed data. It may throw freely;
 *        the wrapper turns a throw into a gap. It must NEVER return invented data.
 * @param {(raw: any) => any} [spec.normalise]
 *        Shapes raw source output into the project's internal form. Applied to
 *        BOTH live and fixture data, so a fixture exercises the same code path a
 *        live response does — that is what makes SKIP_LIVE_DATA a real test.
 */
export function defineIngester(spec) {
  const { id, sourceId, kind, fixture, fetchLive, normalise = (x) => x } = spec;

  return {
    id,
    sourceId,
    kind,
    fixture,

    async run(ctx = {}) {
      const gaps = ctx.gaps ?? new GapLog();
      const sources = ctx.sources ?? readYamlIfExists(paths.config("sources.yml"))?.sources ?? {};
      const source = sources[sourceId];
      const subject = ctx.subject ?? null;

      // Throws for a blocked source, by design. A blocked source is not a gap to
      // be logged and walked past — it stops the run.
      const permission = liveFetchPermitted(source, sourceId);

      /* ---------- fixtures mode ---------- */
      if (skipLiveData()) {
        const fx = loadFixture(fixture);
        if (!fx.found) {
          gaps.record({
            source: sourceId,
            subject,
            field: id,
            reason: `missing_fixture: ${relative(fx.path)} does not exist`,
            at: ctx.now ?? null,
          });
          return { data: NA, provenance: { mode: "fixture", source: sourceId, path: relative(fx.path), ok: false }, gaps };
        }
        return {
          data: normalise(fx.data),
          provenance: { mode: "fixture", source: sourceId, path: relative(fx.path), ok: true },
          gaps,
        };
      }

      /* ---------- live mode ---------- */
      if (!permission.allowed) {
        log.warn(`${id}: live fetch refused — ${permission.reason}`);
        gaps.record({ source: sourceId, subject, field: id, reason: permission.reason, at: ctx.now ?? null });
        return { data: NA, provenance: { mode: "live", source: sourceId, ok: false, refused: true }, gaps };
      }

      const retries = source.retries ?? ctx.defaults?.retries ?? 0;
      let lastError = null;
      for (let attempt = 0; attempt <= retries; attempt++) {
        try {
          const raw = await fetchLive({ ...ctx, source, attempt });
          return {
            data: normalise(raw),
            provenance: { mode: "live", source: sourceId, ok: true, attempt, endpoint: source.endpoint },
            gaps,
          };
        } catch (e) {
          lastError = e;
        }
      }

      // Deliberately NOT falling back to the fixture. See the header.
      gaps.record({
        source: sourceId,
        subject,
        field: id,
        reason: `fetch_failed: ${lastError?.message ?? "unknown error"}`,
        at: ctx.now ?? null,
      });
      log.warn(`${id}: live fetch failed after ${retries + 1} attempt(s) — recorded as a gap, NOT filled from fixtures`);
      return { data: NA, provenance: { mode: "live", source: sourceId, ok: false, error: String(lastError?.message ?? lastError) }, gaps };
    },
  };
}

/**
 * Run several ingesters, sharing one gap log. Blocked sources still throw — the
 * pipeline stops rather than continuing with a hole where a forbidden source was.
 */
export async function runAll(ingesters, ctx = {}) {
  const gaps = ctx.gaps ?? new GapLog();
  const results = {};
  for (const ing of ingesters) {
    results[ing.id] = await ing.run({ ...ctx, gaps });
  }
  return { results, gaps };
}
