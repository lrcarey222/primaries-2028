#!/usr/bin/env node
/* ============================================================================
   01 — compile the YAML configs into a browser bundle.
   ----------------------------------------------------------------------------
   The site and My Team never parse YAML. They import
   generated/config.js, an ES module with no dependencies. That is what lets the
   browser side stay dependency-free with no build step.

   The bundle records a digest of the source configs, and
   tests/unit/generated-fresh.test.mjs fails if the bundle is stale, so a config
   edit that was never re-bundled cannot reach a claim window with the page
   running on yesterday's rules.

   config/sources.yml is included in REDACTED form — labels, kinds, roles and
   statuses only. The browser has no business holding endpoints, key names or
   terms notes; it only needs to show which sources are live and which are gaps.

   The calendar is included PRE-DERIVED (lib/calendar.js buildWeeks and
   draftWindow), so the browser never re-implements date arithmetic.

   config/firebase.yml is included whole. Its web apiKey is a public identifier
   that every visitor's browser receives anyway; the database rules, not the
   key, protect the data (docs/firebase-setup.md).
   ============================================================================ */
import { loadConfigs, writeTextAtomic, paths, sha256, relative, log, readText, CONFIG_FILES } from "./lib/io.js";
import { validateAll } from "./00_validate_config.mjs";
import { buildWeeks, buildEvents, draftWindow, tradeDeadlineLock } from "../lib/calendar.js";

export const BUNDLE_PATH = () => paths.generated("config.js");

function redactSources(sources) {
  return {
    meta: sources.meta,
    sources: Object.fromEntries(
      Object.entries(sources.sources).map(([id, s]) => [
        id,
        { label: s.label, kind: s.kind, role: s.role, status: s.status, access: s.access, cadence: s.cadence },
      ]),
    ),
  };
}

/* Deterministic serialisation. Key order follows the object, and js-yaml already
   preserved the file's order, so the bundle diff mirrors the config diff. Dates
   parsed by js-yaml become Date objects, which JSON.stringify would render as
   UTC-suffixed strings — they are flattened back to plain civil strings so the
   browser never sees a timezone the league does not use. */
function toPlain(v) {
  if (v instanceof Date) {
    const p = (n) => String(n).padStart(2, "0");
    const date = `${v.getUTCFullYear()}-${p(v.getUTCMonth() + 1)}-${p(v.getUTCDate())}`;
    const time = `${p(v.getUTCHours())}:${p(v.getUTCMinutes())}`;
    return time === "00:00" ? date : `${date}T${time}`;
  }
  if (Array.isArray(v)) return v.map(toPlain);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, toPlain(x)]));
  return v;
}

export function buildBundle(cfg) {
  const weeks = buildWeeks(cfg.league.calendar);
  return toPlain({
    league: cfg.league,
    scoring: cfg.scoring,
    sources: redactSources(cfg.sources),
    firebase: cfg.firebase ?? null,
    season: {
      timezone: cfg.league.calendar.timezone,
      draft: draftWindow(cfg.league.calendar),
      weeks,
      trade_deadline_lock: tradeDeadlineLock(weeks)?.k ?? null,
      events: buildEvents(cfg.league.calendar),
    },
  });
}

export function renderBundle(payload, digest) {
  return `/* GENERATED FILE — DO NOT EDIT.
   Written by scripts/01_build_config_bundle.mjs from config/*.yml.
   Edit the YAML and re-run \`npm run bundle\`. Any edit here is overwritten.

   config digest: ${digest}
*/
export const CONFIG = ${JSON.stringify(payload, null, 2)};

export const CONFIG_DIGEST = ${JSON.stringify(digest)};

export default CONFIG;
`;
}

/* The digest covers the raw YAML text of every config, so any edit at all —
   including a comment — invalidates the bundle. Comments in these files carry
   rulings and rationale, so they are part of the config. */
export function configDigest(rawTexts) {
  return sha256(rawTexts.join("\n \n"));
}

export function currentDigest() {
  return configDigest(CONFIG_FILES.map((n) => readText(paths.config(n))));
}

function main() {
  const cfg = loadConfigs();
  const { errors } = validateAll(cfg);
  if (errors.length) {
    log.error("refusing to bundle invalid configs:");
    errors.forEach((e) => log.error(e));
    process.exit(1);
  }

  const digest = currentDigest();
  const payload = buildBundle(cfg);
  const out = BUNDLE_PATH();
  writeTextAtomic(out, renderBundle(payload, digest));

  log.heading("Bundle");
  log.ok(`${relative(out)} (${payload.season.weeks.length} weekly locks, digest ${digest.slice(0, 12)})`);
}

if (process.argv[1]?.endsWith("01_build_config_bundle.mjs")) {
  main();
}
