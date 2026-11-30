# Fixtures

Synthetic data for running the pipeline with `SKIP_LIVE_DATA=true`.

## Every fixture uses fictional candidates — the `ZZ` prefix

Candidate ids in fixtures use the reserved **`ZZ` prefix**: `D-ZZALPHA`,
`R-ZZBRAVO`, `D-ZZCHARLIE`. Display names are equally fictional and start with Z:
`Zara Alpha`, `Zeke Bravo`. Market slugs, token ids and FEC ids in fixtures are
obviously made up (`zz-token-alpha`, `P00ZZ0001`). Nothing here names a real
candidate, a real market or a real person.

`tests/unit/guardrails.test.mjs` scans every fixture and fails on any
candidate-id-shaped token (`D-ABC…`, `R-ABC…`) that lacks the `ZZ` prefix.

This is deliberate, and it is guardrail 1 and guardrail 2 working together:

- **Guardrail 1** says no race facts are hardcoded anywhere. A fixture full of
  plausible-looking real candidates with plausible-looking prices is a hardcoded
  race fact, whatever directory it sits in.
- **Guardrail 2** says never fabricate data. Fixtures *are* fabricated — that is
  their job — so the one thing that must never happen is a fixture value being
  mistaken for a measurement. `D-ZZALPHA` cannot be mistaken for anything.

A fixture that mirrors a live response shape (a Polymarket Gamma event, a CLOB
`prices-history` payload, a GDELT `artlist`) keeps the real field names and
structure and replaces every value that could identify a real person or market.

## What fixtures are not

Fixtures are **never** a fallback for a failed live fetch. In live mode a failure
returns `NA` and records a gap. See the header of `scripts/lib/ingest.js`.

## Layout

| Directory | Contents |
|---|---|
| `probabilities/` | Generic probability fixture used by the ingest-gate tests |
| `news/` | `gdelt_articles.yml`: per-candidate GDELT DOC 2.0 artlist responses (live shape confirmed 2026-11-29) for clustering, tagging and The Wire, including a three-outlet republication, an off-topic story, and an undated and an untitled record that must be dropped (`news.test.mjs`, `wire.test.mjs`) |
| `markets/` | Polymarket Gamma events, CLOB prices-history pages and midpoint/book quotes (live shapes checked 2026-11-29), and a PredictIt marketdata payload (documented shape, not live-checked). Names are "Zara Zzalpha"-style so slugged ids come out as `D-ZZALPHA`. Exercises inactive placeholders, a phantom duplicate, an omitted `bestBid`, sparse history, a point after the lock, a renamed-placeholder newcomer, a wide spread and low volume, around ballot 1's lock (2026-12-11) (`market*.test.mjs`, `price-lock.test.mjs`). |
| `fec/` | `candidates.yml`: openFEC Form 2 filings and principal-committee records per fictional FEC id (`P00ZZ...`): one Declared, one Declared-then-terminated (Out), one old campaign that earns neither badge (`wire.test.mjs`) |
| `pageviews/` | `daily.yml`: Wikimedia per-article daily pageviews for two fictional articles, with one day missing on purpose (it must become NA, never 0) (`wire.test.mjs`) |
| `league/season-basic/` | A whole fictional season (3 delegates, 4 ballots) shaped like `league/`: sealed `prices/` and `ballots/` records with `.sha256` sidecars, one NA lock price ruled in `overrides.yml`, the D party closing on the presumptive threshold at ballot 3, and both nominees in `results.yml`. Economy, leaderboard, awards and Roll Call tests (`economy.test.mjs`, `score-scripts.test.mjs`). The expected numbers are worked by hand in `economy.test.mjs`. |
| `pledges/` | `price_lock.yml`: a First Ballot pool of 12 eligible fictional candidates (2 lots each, as `ceil(8 x 1 / 6)` gives for 8 delegates) plus one ineligible. `cards.yml`: eight delegates' Pledge Cards and salts, including one who never reveals, one whose reveal has the wrong salt, one with no R entry, and one with a below-reserve and an off-tick bid. The full fixture auction and the ingest rules (`pledge-scripts.test.mjs`). |

Build agents add their own directories here (for example `polymarket/`,
`predictit/`, `pledges/`, `fec/`, `pageviews/`) and a row to this table — edit
your own row only.
