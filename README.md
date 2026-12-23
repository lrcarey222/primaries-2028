# Superdelegates

A private fantasy league for the **2028 US presidential nominations**, both
parties, run like a season-long fantasy football league. Six to eight teams
(planned around eight) buy their rosters in a live **auction draft** in January
2027: every team has $100, teams take turns to nominate a candidate, and the
highest bid buys; a candidate's minimum bid is 75% of its price in dollars
(0.75 × price × $100, rounded up: a 20% candidate opens at $15), at least $1. A roster holds up to eight candidates, with at
least one Democrat and one Republican at all times, and is kept all season.
Every Friday each candidate's Polymarket nomination price is locked, and a
rostered candidate scores 10,000 × the week's change in price, in whole
points (a move from 0.200 to 0.203 earns 30). Primaries pay
delegate dividends, the early states pay a bonus, and every week each team
plays one head-to-head matchup for bonus points. The money a team does not
spend in the draft is its budget for blind FAAB waiver claims (a claim must
bid at least the candidate's minimum bid at that week's lock); teams can trade
candidates and FAAB dollars, including a candidate for dollars alone.
Most total points when both nominees are known wins The Gavel. Virtual points
only: nothing here is money and nothing here is a forecast.

The humour points at the managers' decisions, never at real candidates;
real-world events are described factually and neutrally.

**[`docs/design.md`](docs/design.md) is the specification.** Where any other
document disagrees with it, the design wins. **[`docs/rulebook.md`](docs/rulebook.md)**
is the rules for players: one page, then an appendix, generated from the
configs so it cannot drift from the scorer. **[`league/README.md`](league/README.md)**
is the Chair's handbook: the database, the draft-night checklist and the weekly
checklist.

> **Status: pre-season, format just changed.** On 2026-12-04 the Chair replaced
> the redraft auction format (ballots, Favors, Pledge Cards) with this
> season-long format (`docs/design.md`, section 20 lists what was removed). On
> 2026-12-07, after a strategy simulation, the snake draft and the four roster
> slots were replaced by an **auction draft** and slot-free rosters of up to
> eight (at least one of each party), and the league became 6–8 teams. The
> scoring defaults were calibrated on the auction format on 2026-12-08 (`npm run
> calibrate`, 2,000 seasons at 8 teams; `scoring.yml meta.tuned: true`), and
> every date is **proposed** until confirmed. PredictIt and Wikimedia pageviews stay fixtures-only until a
> human reads their terms.

## Quick start

```bash
npm install
npm run check          # validate every config and league record, then run the whole suite
npm run build          # validate, bundle generated/config.js, regenerate docs/rulebook.md, the Firebase rules and site/
npm run rehearse       # a whole fictional season in a temp dir: auction, weekly locks, waivers, trades, settlement
npm run calibrate      # thousands of synthetic seasons against calibration.targets
npm run site           # build site/*.html from league/
npm run bundle:site    # dist/superdelegates-site.html, one self-contained file
npm run bundle:team    # dist/my-team.html, My Team as one file (the site bundle links to it)
```

Open `site/index.html` (The Floor) through a local static server rooted at the
repo. Everything runs on fixtures by default (`SKIP_LIVE_DATA=true`): no
network, no keys, no accounts.

**Waiver claims and trade offers travel through Firebase** (approved by the
Chair on 2026-11-30): a manager signs in on My Team with an email link, claims a
team id once, and submits claims and trades from the page; the Chair pulls them
into `league/claims/` and `league/trades/` after each claim deadline. It ships
disabled (`config/firebase.yml`); [`docs/firebase-setup.md`](docs/firebase-setup.md)
has the console steps. With Firebase off or unreachable, managers send the
Chair the block the page shows and the Chair files it by hand.

## How a season runs

1. **Signups and the draft-pool lock** (proposed Friday 2027-01-01). Teams are
   confirmed in `league/roster.yml`; the draft-pool lock seals who can be
   bought (every candidate whose market passes the quality checks, no price
   floor), the auction board's prices and each candidate's **minimum bid**,
   `max($1, ceil(0.75 × price × $100))`.
2. **The auction draft** (by 2027-01-07), live on a call, run by the Chair on
   the auction board (`site/draft.html`). Every team has `draft.budget`
   ($100). Nomination turns snake through the order (first to last, then back);
   the nominator names an unsold candidate and an opening bid at least its
   minimum, bidding is open in whole dollars, and the highest bid buys. A
   team's maximum bid keeps back enough to buy one of each party it still
   lacks. Rosters hold up to `roster.max` (8) candidates and at least
   `roster.min_per_party` (1) of each party. The draft ends when every team
   has passed or been skipped since the last sale; unsold candidates are free
   agents, and each team's unspent money is its season FAAB. The board exports
   `league/draft.yml`, which `npm run draft -- --import` checks and writes.
3. **Lock 0** (Friday 2027-01-08) fixes the opening prices. Week 1 scores at the
   2027-01-15 lock.
4. **Every week** (Friday to Friday): claims and trade acceptances close Friday
   21:00 ET; at 23:59 each candidate's reference price is locked (trimmed mean
   of the last 7 daily Polymarket prices) and sealed; the Saturday run scores
   the week (moves, delegate dividends, head-to-head bonuses), then processes
   trades, then waivers into a sealed transaction record and next week's
   rosters. A waiver claim must bid at least the add's minimum bid at that
   lock, a full roster must name a drop, and no claim or trade may leave a
   roster over eight or without a Democrat and a Republican (trades need not
   be even, and a side may give FAAB dollars only). **House rule:** nobody trades on Polymarket to move their own
   candidates' prices.
5. **Settlement.** When the Chair records a party's nominee, that party's prices
   become 1.0 and 0.0 at the next lock and that last move scores. The season
   ends when both parties have settled.

## How it is put together

| Directory | What lives there |
|---|---|
| `config/` | Every rule and every number, in YAML, with schemas in `config/schema/` |
| `lib/` | Pure functions. No IO, no clock, no randomness except the seeded generator in `lib/draft.js`, enforced by a test |
| `scripts/` | All IO: ingesters, the pipeline steps, generation |
| `league/` | The database: register, draft, price locks, claims, trades, transactions, rosters, ledger, rulings. Git is the store; see [`league/README.md`](league/README.md) |
| `site/` | The site, rendered to static HTML by `21_build_site.mjs` with `lib/site.js` (pure). No external request, and no script except the auction board (`draft.html`), which inlines the hand-written `auction.js` while the draft is open. `theme.css` is the red, white and blue Convention theme |
| `team/` | My Team: browser ES modules importing `lib/waivers.js`, `lib/trades.js` and `lib/rosters.js`, so the browser and the weekly run check claims and trades with the same code, plus a REST client for sign-in and submission. Zero dependencies, no build step |
| `firebase/` | `database.rules.json`, the Realtime Database security rules, generated from the calendar. Never edited by hand |
| `generated/` | Compiled modules for the browser (`config.js`, `state.js`, `pool.js`). Never edited by hand |
| `media/` | The explainer video (`media/explainer/`, untracked, kept out of the repo because it shows real candidates): teaches the auction-draft format |
| `tests/` | `node --test`, with fictional `ZZ` fixtures under `tests/fixtures/` |

Rules that make the rest work:

- **`lib/` is pure and `scripts/` does the IO.** `tests/unit/guardrails.test.mjs`
  fails on a `process.env`, a `Date.now()`, a `Math.random()` or a node builtin
  import inside `lib/`. Path resolution and every filesystem touch live in
  [`scripts/lib/io.js`](scripts/lib/io.js).
- **The browser never parses YAML.** `scripts/01_build_config_bundle.mjs`
  compiles the configs (with the weekly calendar pre-derived) into
  `generated/config.js`.
- **No numbers in code.** Every value lives in
  [`config/scoring.yml`](config/scoring.yml) or `config/league.yml`; a numeric
  literal in `lib/` without a `// literal-ok: <reason>` comment fails the suite,
  and no UI text hard-codes a figure.
- **Missing data is `NA`, never 0.** [`lib/na.js`](lib/na.js) gives an `NA`
  sentinel that throws if used as a number. A failed live fetch never falls back
  to a fixture.
- **Sealed records are write-once.** [`lib/locks.js`](lib/locks.js) hashes every
  price lock and transaction record; the suite verifies every one it finds.
- **Rulings are inputs.** The Chair's corrections live in `league/overrides.yml`
  and are replayed on every run, so a re-score never reverses one.

Two runtime dependencies, both used only in `scripts/`: `js-yaml`, and
`@anthropic-ai/sdk` for news tagging and the Floor Report. No server of our own.
The one account-based service is Firebase (Auth email link and Realtime
Database), approved by the Chair for identity and claim and trade transport,
called over REST with no SDK.

## Pipeline

| Command | Script | Does |
|---|---|---|
| `npm run validate` | `00_validate_config.mjs` | Validate configs and every league record |
| `npm run bundle` | `01_build_config_bundle.mjs` | Write `generated/config.js` |
| `npm run pool` | `03_export_pool.mjs` | Write `generated/pool.js` (prices and free agents) from the latest sealed lock |
| `npm run calibrate` | `05_calibrate.mjs` | Simulate seasons through the real lock, draft, waivers, trades and scorer; report `calibration.targets` |
| `npm run draft` | `06_draft.mjs` | The nomination order, the sales and cash left; `--next` (who nominates, each team's maximum bid, the absent-manager nomination), `--check`, `--import <file>` (check the auction board's export and write `league/draft.yml`), `--board` (`site/draft.html`), `--json` |
| `npm run price-lock` | `10_price_lock.mjs` | `--draft` or `--week=N`: reference prices, eligibility, each candidate's minimum bid, the supply check (per party and in total, with the largest league the pool can give each party), settlement; sealed `league/prices/` |
| `npm run score` | `11_score_week.mjs` | Recompute the season: `league/ledger/week-NN.yml` and `generated/state.js` |
| `npm run wire` | `12_news_wire.mjs` | The Wire: GDELT, clustering, tags, FEC badges, `generated/wire.js` |
| `npm run daily` | `13_daily_snapshot.mjs` | Display prices, PredictIt snapshot |
| `npm run briefing` | `20_write_briefing.mjs` | The Floor Report (no key or a failed citation check: no report) |
| `npm run site` | `21_build_site.mjs` | The Floor, the auction board, The Wire, The Floor Report, The Record, Rules: `site/*.html` |
| `npm run current` | `22_current_week.mjs` | Which week and phase it is now, and whether a lock is due |
| `npm run bundle:site` | `24_bundle_site.mjs` | The site as one offline HTML file |
| `npm run bundle:team` | `25_bundle_team.mjs` | My Team as one offline HTML file (`dist/my-team.html`; `bundle:pledge` is an old alias) |
| | `23_week_plan.mjs` | What the weekly run should do now: the draft-pool lock, a weekly lock to seal, the lock to process (an earlier unfinished one first), or nothing once the season has ended (JSON) |
| `npm run process` | `30_process_week.mjs` | `--week=N`: trades, then waivers; sealed `league/transactions/`, next week's `league/rosters/` (`--week=0` writes week 1 from the draft) |
| `npm run file-move` | `32_file_move.mjs` | The Chair files a claim list or an accepted trade handed over by a manager |
| `npm run pull-moves` | `33_pull_moves.mjs` | `--week=N`: Firebase claims and accepted trades into `league/claims/` and `league/trades/`, after the claim deadline |
| `npm run pull-teams` | `34_pull_teams.mjs` | Propose `league/roster.yml` entries from the managers' Firebase signups |
| `npm run firebase-rules` | `40_firebase_rules.mjs` | Write `firebase/database.rules.json` from the calendar (paste into the console) |
| `npm run rehearse` | `90_rehearse_season.mjs` | A whole fictional season end to end, audited |
| `npm run rulebook` | `99_build_rulebook.mjs` | Regenerate `docs/rulebook.md` (fails if the one-page rules exceed `rulebook.max_words`) |

### GitHub Actions

| Workflow | Trigger | Runs |
|---|---|---|
| `ci.yml` | push, pull request | validate, tests, generated freshness, rehearsal, bundles |
| `week.yml` | Saturday 01:15/02:15 ET just after a Friday lock, a Saturday-afternoon catch-up run, or by hand (a lock number, or `draft`) | 23 (what is due?), then for the draft-pool lock: 10 `--draft`; for a weekly lock: 10 (sealed and pushed first; needs no Firebase), 33, 11, 30, 20 (not week 0; never blocks, pushed on its own); then 03, 21; each seal is pushed on its own, then the derived files are committed |
| `daily.yml` | daily | 13, 12, 20, 21; commit. A source gap never stops the rest |
| `pages.yml` | by hand | publish the site and My Team to GitHub Pages (public: a deliberate choice) |

Issue Forms: Record a contest result, Record a nominee (both with a source),
and Appeal (cites a row id such as `wNN:<team>:<candidate or _>:<kind>`). The
labels `result` and `appeal` must exist in the repo. Claims and trades never go
through issues: they go through Firebase, or to the Chair by hand.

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
| `FIREBASE_ID_TOKEN` | — | Read the Firebase signups live for `npm run pull-teams` (or pass `--file=<console export>`) |
| `CI` | `false` | Louder logs, no interactive prompts |

Every environment read happens in [`scripts/lib/env.js`](scripts/lib/env.js).

---

Rebuilt from the repository's 2026 midterms league; its history is in git.
