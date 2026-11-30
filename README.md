# Superdelegates

A private fantasy league for the **2028 US presidential nominations**, both
parties. Six to nine delegates, about ten sealed-bid auctions between December
2026 and the summer 2028 conventions, every stake priced off live
prediction-market odds. Virtual currency (Favors, `ƒ`) only.

Unpledged delegates selling their support to the highest bidder. The humour
points at the delegates' decisions, never at real candidates; real-world events
are described factually and neutrally.

**[`docs/design.md`](docs/design.md) is the specification.** Where any other
document disagrees with it, the design wins. **[`docs/rulebook.md`](docs/rulebook.md)**
is the rules for players, generated from the configs so it cannot drift from the
scorer.

> **Status: built, pre-season.** The whole pipeline exists and rehearses end to
> end on fictional data (`npm run rehearse`). The economy is **provisional**
> (`scoring.yml meta.tuned: false`) until the Chair signs off on
> `npm run calibrate`. PredictIt and Wikimedia pageviews stay fixtures-only until
> a human reads their terms.

## Quick start

```bash
npm install
npm run check          # validate every config and league record, then run the whole suite
npm run build          # validate, bundle generated/config.js, regenerate docs/rulebook.md and the Firebase rules
npm run rehearse       # a whole fictional season in a temp dir: locks, pledges, auctions, Roll Call
npm run calibrate      # thousands of synthetic seasons against calibration.targets
npm run site           # build site/*.html from league/
npm run bundle:site    # dist/superdelegates-site.html, one self-contained file
npm run bundle:pledge  # dist/pledge-card.html (DEMO until the First Ballot's pool exists)
```

Open `site/index.html` (The Floor) and `pledge/index.html?demo` (the Pledge Card
with fictional candidates) through a local static server rooted at the repo, so
the Pledge Card can import `../lib/` and `../generated/`.

Everything runs on fixtures by default (`SKIP_LIVE_DATA=true`): no network, no
keys, no accounts.

**Pledges travel through Firebase** (approved by the Chair on 2026-11-30): a
delegate signs in on the Pledge Card with an email link, claims a delegate id
once, and submits the commitment and later the reveal from the page; the Chair
pulls them into `league/pledges/`. It ships disabled (`config/firebase.yml`);
[`docs/firebase-setup.md`](docs/firebase-setup.md) has the console steps. With
Firebase off or unreachable, delegates send the Chair the blocks the page shows
and the Chair files them by hand.

## How a season runs

Each **ballot** (`calendar.ballots` in [`config/league.yml`](config/league.yml)):

1. **Price lock** — the reference price of every candidate is fixed from
   Polymarket (trimmed mean of the last 7 daily prices), the pool is frozen, and
   `league/prices/ballot-NN.yml` is sealed write-once.
2. **Score** — last ballot's stakes are cashed out at the new lock price into
   `league/ledger/ballot-NN.yml`; each delegate's wealth for this ballot follows.
3. **Pledge window** — delegates build a Pledge Card in the browser, submit its
   commitment hash before the commit deadline, then reveal it.
4. **Resolve** — reveals are checked against commitments, the sealed-bid
   second-price auction runs, and `league/ballots/ballot-NN.yml` is sealed.
5. **Hold** until the next lock. A daily job refreshes display-only marks, the
   PredictIt cross-check and The Wire. Nothing between locks scores.

The season ends at **The Roll Call**: each nominee's stakes pay `ƒ100`, every
other candidate in that party pays nothing. The winner takes **The Gavel**.

## How it is put together

| Directory | What lives there |
|---|---|
| `config/` | Every rule and every number, in YAML, with schemas in `config/schema/` |
| `lib/` | Pure functions. No IO, no clock, no randomness — enforced by a test |
| `scripts/` | All IO: ingesters, the pipeline steps, generation |
| `league/` | The database: prices, pledges, auction results, ledger, rulings. Git is the store — see [`league/README.md`](league/README.md) |
| `site/` | The site, rendered to static HTML by `21_build_site.mjs` with `lib/site.js` (pure). No script, no external request. `theme.css` is the red, white and blue Convention theme the Pledge Card shares |
| `pledge/` | The Pledge Card: browser ES modules importing `lib/pledge.js`, so the browser and the resolver hash the same bytes, plus `pledge/firebase.js`, the REST client for sign-in and submission. Zero dependencies, no build step |
| `firebase/` | `database.rules.json`, the Realtime Database security rules, generated from the calendar. Never edited by hand |
| `generated/` | Compiled bundles for the browser. Never edited by hand |
| `tests/` | `node --test`, with fictional fixtures under `tests/fixtures/` |

Rules that make the rest work:

- **`lib/` is pure and `scripts/` does the IO.** `tests/unit/guardrails.test.mjs`
  fails on a `process.env`, a `Date.now()`, a `Math.random()` or a node builtin
  import inside `lib/`. Path resolution and every filesystem touch live in
  [`scripts/lib/io.js`](scripts/lib/io.js).
- **The browser never parses YAML.** `scripts/01_build_config_bundle.mjs` compiles
  the configs (with the calendar pre-derived) into `generated/config.js`.
- **No numbers in code.** Every value lives in
  [`config/scoring.yml`](config/scoring.yml) or `config/league.yml`; a numeric
  literal in `lib/` without a `// literal-ok: <reason>` comment fails the suite.
- **Missing data is `NA`, never 0.** [`lib/na.js`](lib/na.js) gives an `NA`
  sentinel that throws if used as a number. A failed live fetch never falls back
  to a fixture.
- **Sealed records are write-once.** [`lib/locks.js`](lib/locks.js) hashes every
  price lock and ballot result; the suite verifies every one it finds.
- **Rulings are inputs.** The Chair's corrections live in `league/overrides.yml`
  and are replayed on every run, so a re-score never reverses one.

Two runtime dependencies, both used only in `scripts/`: `js-yaml`, and
`@anthropic-ai/sdk` for news tagging and the Floor Report. No server of our own.
The one account-based service is Firebase (Auth email link and Realtime
Database), approved by the Chair for identity and pledge transport, called over
REST with no SDK.

## Pipeline

| Command | Script | Does |
|---|---|---|
| `npm run validate` | `00_validate_config.mjs` | Validate configs, `league/overrides.yml`, `results.yml`, `aliases.yml` |
| `npm run bundle` | `01_build_config_bundle.mjs` | Write `generated/config.js` |
| `npm run pool` | `03_export_pool.mjs` | Write `generated/pool.js` (the Pledge Card's pool) from the latest sealed lock |
| `npm run calibrate` | `05_calibrate.mjs` | Simulate seasons through the real lock, auction and economy; report `calibration.targets` |
| `npm run price-lock` | `10_price_lock.mjs` | Reference prices, pool, lots; sealed `league/prices/` |
| `npm run score` | `11_score_ballot.mjs` | Ledger rows and wealth, `generated/state.js` |
| `npm run wire` | `12_news_wire.mjs` | The Wire: GDELT, clustering, tags, FEC badges, `generated/wire.js` |
| `npm run daily` | `13_daily_snapshot.mjs` | Display marks, PredictIt snapshot |
| `npm run briefing` | `20_write_briefing.mjs` | The Floor Report (no key or a failed citation check: no report) |
| `npm run site` | `21_build_site.mjs` | The Floor, The Wire, The Floor Report, The Record, Rules: `site/*.html` |
| `npm run current` | `22_current_ballot.mjs` | Which ballot and phase it is now |
| `npm run bundle:site` | `24_bundle_site.mjs` | The site as one offline HTML file |
| `npm run bundle:pledge` | `25_bundle_pledge.mjs` | The Pledge Card as one offline HTML file |
| `npm run resolve` | `30_resolve_ballot.mjs` | Verify reveals, run the auction, sealed `league/ballots/` |
| `npm run rollcall` | `31_roll_call.mjs` | Settlement once nominees are recorded in `league/results.yml` |
| `npm run pledge-ingest` | `32_ingest_pledge.mjs` | The Chair files a block a delegate handed over into `league/pledges/` (the fallback) |
| `npm run pull-pledges` | `33_pull_pledges.mjs` | Firebase commitments (any time) and reveals (after the reveal deadline) into `league/pledges/`, roster-bound uids only |
| `npm run pull-claims` | `34_pull_claims.mjs` | Propose `league/roster.yml` entries from the delegates' Firebase claims |
| `npm run firebase-rules` | `40_firebase_rules.mjs` | Write `firebase/database.rules.json` from the calendar (paste into the console) |
| `npm run rehearse` | `90_rehearse_season.mjs` | A whole fictional season end to end, audited |
| `npm run rulebook` | `99_build_rulebook.mjs` | Regenerate `docs/rulebook.md` |

### GitHub Actions

| Workflow | Trigger | Runs |
|---|---|---|
| `ci.yml` | push, pull request | validate, tests, generated freshness, rehearsal, bundles |
| `ballot.yml` | the Saturday after a lock, or by hand with a ballot number | 10, 11, 03, 21; commit |
| `resolve.yml` | by hand after the reveal deadline | 33 (pull pledges from Firebase), 30, 11, 20, 21; commit |
| `daily.yml` | daily | 13, 12, 20, 21; commit. A source gap never stops the rest |
| `pages.yml` | by hand | publish site/, pledge/, lib/, generated/ to GitHub Pages (public: a deliberate choice) |

Issue Forms: Result (the Chair records a nominee with a source) and Appeal
(cites a row id `bNN:<delegate>:<candidate or _>:<kind>`). The labels `result`
and `appeal` must exist in the repo. Pledges no longer go through issues: they
go through Firebase, or to the Chair by hand.

## Data sources

[`config/sources.yml`](config/sources.yml) is the registry. Polymarket (the
scoring source) is `verified` on the Chair's sign-off of 2026-11-29; PredictIt
(cross-check only) and Wikimedia pageviews are `needs_verification`, so live
fetches are refused and fixtures are used; GDELT and the FEC API are `verified`.
A `blocked` source stops the run. The midterms-era terms review is kept as
history in [`docs/tos-review.md`](docs/tos-review.md).

## Environment

| Variable | Default | Purpose |
|---|---|---|
| `SKIP_LIVE_DATA` | `true` | Run the whole pipeline on fixtures |
| `ANTHROPIC_API_KEY` | — | News tagging (context only) and the Floor Report |
| `FEC_API_KEY` | — | FEC Declared / Out badges (context only) |
| `FIREBASE_ID_TOKEN` | — | Read the Firebase claims live for `npm run pull-claims` (or pass `--file=<console export>`) |
| `CI` | `false` | Louder logs, no interactive prompts |

Every environment read happens in [`scripts/lib/env.js`](scripts/lib/env.js).

---

Rebuilt from the repository's 2026 midterms league; its history is in git.
