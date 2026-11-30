# Agent Guidelines — Superdelegates

`docs/design.md` is the specification and wins over every other document,
including this one. Read it before changing anything.

## Layering

- Functions in `lib/` are **pure**: no IO, no `process.env`, no clock reads
  (`Date.now()`, `new Date()`), no network, no filesystem, no node builtin
  imports, no randomness except the seeded generator in `lib/draft.js`. A `lib/`
  function takes data and returns data. `lib/` imports only from `lib/`.
- IO happens **only** in `scripts/`. Ingesters, file writes, API calls and env
  reads all live there. Every filesystem path is resolved by `scripts/lib/io.js`
  (`paths.*`); every environment read is in `scripts/lib/env.js`.
- `site/` is static HTML rendered by `scripts/21_build_site.mjs` with the pure
  renderers in `lib/site.js`: no script, no web font, no external request (the
  single-file bundle asserts it). Pages carry a `GENERATED FILE` marker; only
  the stylesheets are hand-written: `site/theme.css` (the Convention theme's
  one token set, shared with the Pledge Card; every colour lives there) and
  `site/site.css` (design section 1, `tests/unit/theme.test.mjs`).
- `pledge/` is browser code. It never reads YAML and never calls the network
  for config — it loads generated ES modules (`generated/*.js`) written by
  scripts and imports `lib/pledge.js` directly, so the browser and the resolver
  hash the same bytes. Zero dependencies, no build step. Its ONE network module
  is `pledge/firebase.js` (Firebase Auth email link + Realtime Database, REST
  only, no SDK), which may call only `identitytoolkit.googleapis.com`,
  `securetoken.googleapis.com` and the configured database host; the
  single-file bundle asserts it.
- No secrets in the repo. `ANTHROPIC_API_KEY` and `FEC_API_KEY` arrive from the
  environment or GitHub Actions secrets. The Firebase web `apiKey` in
  `config/firebase.yml` is a public identifier, not a secret; the generated
  database rules are the security.

## The ten guardrails

Enforced by tests wherever a test is possible.

| # | Guardrail | Enforcement |
|---|---|---|
| 1 | **No hardcoded race facts.** Candidates, prices and results arrive through ingesters or Chair-confirmed `league/` files. | `tests/unit/guardrails.test.mjs` fails on any candidate-id-shaped token (`\b[DR]-[A-Z]{3,}\b`) without the fixture prefix `ZZ`, in `lib/`, hand-written `config/*.yml`, and browser code under `site/` and `pledge/` (generated files exempt), and on percent-like literals in `lib/` code, config values and browser scripts. Fixtures may only use `ZZ` ids (`D-ZZALPHA`, "Zara Alpha"). |
| 2 | **Never fabricate data.** `NA` plus a logged gap, always. | `lib/na.js` gives an `NA` sentinel that refuses arithmetic and serialisation. A failed live fetch returns `NA` and records a gap; it never falls back to a fixture (`scripts/lib/ingest.js`, `tests/unit/ingest.test.mjs`). |
| 3 | **All numbers in config.** `config/scoring.yml` (market, pool, auction, economy, endgame, news, briefing, calibration) and `config/league.yml`. | The guardrails test fails on any numeric literal in `lib/` without a `// literal-ok: <reason>` comment on the same line. Schemas reject unknown keys. |
| 4 | **Overrides survive recomputation.** | `lib/overrides.js` applies the Chair's rulings from `league/overrides.yml` (keyed by `target.ballot`) as inputs after the automated value is computed. `tests/unit/override-survival.test.mjs`. |
| 5 | **Write-once records.** Every `league/prices/ballot-NN.yml` and `league/ballots/ballot-NN.yml`. | `lib/locks.js` (pure sealing and verification) + `writeSealedRecord()` in `scripts/lib/io.js` (refuses to overwrite). `tests/unit/locks-write-once.test.mjs` verifies every sealed file it finds; zero files is a pass. |
| 6 | **Check terms before writing any scraper.** | `config/sources.yml` carries `status` and `tos_checked` per source. `scripts/lib/ingest.js` refuses to run against a `blocked` source and refuses live fetches for `needs_verification`. Polymarket `verified` (Chair sign-off 2026-11-29), PredictIt and Wikimedia pageviews `needs_verification`, Kalshi `blocked`, GDELT and FEC `verified`. |
| 7 | **Ask before adding a paid dependency or an account-based API.** | `config/sources.yml` `access:` field; the validator warns on any verified non-free source. **Firebase** (Auth email link + Realtime Database) was **approved by the Chair on 2026-11-30** for identity and pledge transport only (`config/firebase.yml`, `docs/firebase-setup.md`); nothing else account-based without asking. |
| 8 | **Factual about real people.** Humour targets the delegates only. | The classifier and Floor Report prompts forbid characterising real people; tags come from a fixed enum (`news.tags`). |
| 9 | **Pure, unit-tested scoring.** | Purity scan in the guardrails test; every `lib/` module has tests against fixtures. |
| 10 | **Generated rulebook.** | `scripts/99_build_rulebook.mjs` renders `docs/rulebook.md` from config, including a worked example computed from the configured numbers. `tests/unit/generated-fresh.test.mjs` fails if it, or `generated/config.js`, is stale. |

The midterms league's West Wing vocabulary is retired (design section 1): the
guardrails test fails on it anywhere outside `docs/` history notes marked
inherited. The legacy allowlist is empty; do not add to it.

## Conventions

- ES modules everywhere (`"type": "module"`). `.mjs` for scripts, `.js` for
  `lib/` and browser code.
- Tests are `node --test`. No test framework dependency.
- Two runtime dependencies, both used only in `scripts/`: `js-yaml`, and
  `@anthropic-ai/sdk`. Adding a third needs a reason and the Chair's approval.
- `SKIP_LIVE_DATA=true` (the default) must let the entire pipeline run end to end
  on fixtures. Tests never make a live request.
- Live requests use a generic User-Agent and never include personal or project
  details. Only the public endpoints named in `docs/design.md` are called.
- Numbered scripts run in order: `0x` validate/bundle/calibrate, `1x` lock and
  score, `2x` publish, `3x` pull pledges, resolve and settle, `4x` generated
  Firebase rules, `9x` rehearse and document.
- Candidate ids are `<party>-<SURNAME-SLUG>` and live only in `league/` and
  `generated/`. Fixtures use the `ZZ` prefix.

## League state lives in git

`league/` is the database (see `league/README.md`) and git is the source of
truth for scoring. Delegates submit Pledge Card commitments and reveals through
**Firebase** (approved by the Chair on 2026-11-30 under guardrail 7; design
section 5): the Pledge Card writes them to the Realtime Database and
`scripts/33_pull_pledges.mjs` copies them into `league/pledges/`. The Chair may
also file blocks by hand (`scripts/32_ingest_pledge.mjs`) or drop the files in,
so the league still runs with Firebase disabled and with no GitHub remote.
GitHub Issue Forms remain only for **results** and **appeals**.

**Identity is a Firebase uid.** `config/league.yml` declares only a seat range.
A delegate signs in with an email link and claims a delegate id once; the ONE
place a uid is bound to an id is `league/roster.yml` (`lib/roster.js`), which the
Chair confirms by committing it (`scripts/34_pull_claims.mjs` proposes entries
from the claims). Pledges from any uid not bound there are set aside. The
GitHub-login binding is retired; do not reintroduce GitHub handles, and do not
spread uids or email addresses anywhere else (emails never leave Firebase Auth).
The database rules are generated from the calendar
(`lib/firebase_rules.js` → `firebase/database.rules.json`, `npm run
firebase-rules`); never hand-edit them.
