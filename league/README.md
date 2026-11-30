# `league/` — the database

This directory **is** the league: prices, pledges, auction results, the ledger
and the Chair's rulings, in git, with every change a diff. Delegates submit
Pledge Card commitments and reveals through **Firebase** (email-link sign-in and
the Realtime Database; `docs/design.md` section 5, `docs/firebase-setup.md`),
and `scripts/33_pull_pledges.mjs` copies them in here. When Firebase is disabled
or unreachable, a delegate hands the Chair the blocks their Pledge Card showed
and the Chair files them (`scripts/32_ingest_pledge.mjs`) or drops the files in.
The files are the source of truth either way, so the league works with Firebase
off and with no GitHub remote at all. GitHub Issue Forms remain only for
**results** and **appeals**.

This is an **empty season**: nothing has been locked, pledged or scored yet.
Each directory holds a `.gitkeep` until its first real file arrives.

`NN` is the two-digit ballot number (`ballot-03`), from `config/league.yml`
`calendar.ballots` (1-based). `docs/design.md` is the specification for every
file below.

| Path | Written by | When | Contents |
|---|---|---|---|
| `prices/ballot-NN.yml` + `.sha256` | `scripts/10_price_lock.mjs` | once, at ballot NN's price lock | Every candidate's reference price, eligibility, lots on offer and cross-check flags. **Sealed, write-once.** |
| `ballots/ballot-NN.yml` + `.sha256` | `scripts/30_resolve_ballot.mjs` | once, after the reveal deadline | The auction result: every lot, winner, price, second bid, pass, and a one-line audit per award. **Sealed, write-once.** |
| `pledges/ballot-NN/<manager>.commit.yml` | `33_pull_pledges.mjs` (from Firebase), or the Chair (`32_ingest_pledge.mjs`, or by hand) | before `commit_deadline` | A delegate's commitment hash, `committed_at` (league time), `server_at` (Firebase server time, when pulled) and `source`. A commitment after the deadline is rejected; an older one never replaces a later one on file. |
| `pledges/ballot-NN/<manager>.reveal.yml` | `33_pull_pledges.mjs` (after the reveal deadline), or the Chair | between `commit_deadline` and `reveal_deadline` | The Pledge Card and its salt. A reveal before the commit deadline is rejected (it would leak the card). |
| `ledger/ballot-NN.yml` | `scripts/11_score_ballot.mjs` | at ballot NN's lock, after the price lock | Ledger rows `bNN:<manager>:<candidate\|_>:<kind>` (`mark`, `premium`, `cash_carry`, `stipend`, `settlement`), each with a `value`, plus each delegate's opening `wealth`, the leaderboard and the ballot's awards. Recomputed from the sealed records and rulings on every run. |
| `ledger/roll-call.yml` | `scripts/31_roll_call.mjs` | once nominees are recorded | Settlement rows, final scores, season awards and The Gavel. Marked `partial` while only one party has a nominee. |
| `snapshots/daily/YYYY-MM-DD.yml` | `scripts/13_daily_snapshot.mjs` | daily | Display-only marks and the PredictIt cross-check snapshot (PredictIt has no history endpoint). Never scores. |
| `news/YYYY-MM.yml` | `scripts/12_news_wire.mjs` | daily | The Wire: GDELT articles per pooled candidate, accumulated. Never scores. |
| `news/badges.yml`, `news/attention.yml` | `scripts/12_news_wire.mjs` | daily | FEC Declared / Out badges and Wikipedia attention series. Never score. |
| `classifications/YYYY-MM.yml` | `scripts/12_news_wire.mjs` | daily | The tag cache, keyed by cluster id: a model verdict is replayed, never re-asked. |
| `briefings/ballot-NN-wK.md` | `scripts/20_write_briefing.mjs` | weekly | The Floor Report, with every figure citing a ledger or ballot row. No key or a failed citation check: no report that week. |
| `roster.yml` | the Chair (`34_pull_claims.mjs` proposes it) | before the First Ballot | The delegates: each id (`m1`, …) bound to the one Firebase sign-in (`uid`) allowed to submit for it, or `uid: null` for a delegate who submits only through the Chair (`lib/roster.js`). Firebase pledges are set aside while it is empty, and the First Ballot seats exactly these delegates. |
| `aliases.yml` | the Chair | as candidates appear | Candidate id ↔ market, PredictIt contract, FEC id, news-query overrides. Automatic name matches are proposed with `confirmed: false` until the Chair confirms them. |
| `results.yml` | the Chair (Result form) | at each convention | **The Roll Call**: each party's nominee, with a cited source. Shape: `config/schema/results.schema.js`. Starts as an empty template. |
| `overrides.yml` | the Chair | on a ruling | Rulings keyed by `target.ballot`, replayed on every run (GUARDRAIL 4). Shape: `config/schema/overrides.schema.js`. A **price** ruling (`target.kind: price`, no manager) also sets the reserve for that ballot's auction (`30_resolve_ballot`, and the Pledge Card via `03_export_pool`) — but only when recorded (`ruled_at`) before the **commit deadline**; a later ruling corrects the mark at that lock and never moves the reserves cards were sealed against. Re-run `npm run pool` after a ruling. |

`aliases.yml` (schema in `lib/aliases.js`) and `results.yml` are validated by
`npm run validate` along with `overrides.yml`.

## Write-once records

`prices/` and `ballots/` files are sealed: each has a `ballot-NN.sha256` sidecar
holding a content hash, written by `writeSealedRecord()` in `scripts/lib/io.js`,
which refuses to overwrite. `tests/unit/locks-write-once.test.mjs` verifies every
sealed file it finds, so any later edit fails `npm test`. There is no `--force`.
A correction is a ruling in `overrides.yml`, never an edit. To genuinely unseal
(a lock run against the wrong day, say), delete both files by hand in a commit
that says why.

## Delegates

`config/league.yml` declares a seat range only. Before the First Ballot the
Chair lists the delegates in `roster.yml`, each id bound to a Firebase `uid`
(`npm run pull-claims` proposes the entries from the delegates' claims; the
Chair confirms them by committing the file);
`30_resolve_ballot` seats exactly that list on the First Ballot (and refuses to
seal it while the list is empty; `--dry-run` shows who committed). The league's
roster is then minted from `ballots/ballot-01.yml` and read from there ever after
(the price lock sizes later pools for that roster; before the First Ballot it
sizes them for `managers.max`).
A Firebase pledge for delegate `m4` counts only when it was stored under the
`uid` that `roster.yml` binds to `m4`; pledges from any other sign-in are logged
and set aside. A block the Chair files by hand carries no uid, but its id must be
on the roster. The last submission counts, whichever way it arrived: an older one
never replaces a later one on file. A reveal that does not match the commitment
never replaces one that does. A reveal handed over before the commit deadline is
rejected and reported as a leak, so the delegate must seal a fresh card.
