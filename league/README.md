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
| `prices/ballot-NN.yml` + `.sha256` | `scripts/10_price_lock.mjs` | once, at ballot NN's price lock | Every candidate's reference price, eligibility, lots on offer and cross-check flags, plus `meta.contest_revisions`: every contest revision in `results.yml` at the lock (delegate dividends are credited only at a lock that saw the revision). **Sealed, write-once.** |
| `ballots/ballot-NN.yml` + `.sha256` | `scripts/30_resolve_ballot.mjs` | once, after the reveal deadline | The auction result: every lot, winner, price, second bid, pass, and a one-line audit per award, plus `meta.dividends_in`: the delegate dividend rows inside the opening wealth (from `ledger/ballot-NN.yml`), which scoring holds the ledger to for ever. Refused if the ledger file is not what the season gives now (run `npm run score` first). **Sealed, write-once.** |
| `pledges/ballot-NN/<manager>.commit.yml` | `33_pull_pledges.mjs` (from Firebase), or the Chair (`32_ingest_pledge.mjs`, or by hand) | before `commit_deadline` | A delegate's commitment hash, `committed_at` (league time), `server_at` (Firebase server time, when pulled) and `source`. A commitment after the deadline is rejected; an older one never replaces a later one on file. |
| `pledges/ballot-NN/<manager>.reveal.yml` | `33_pull_pledges.mjs` (after the reveal deadline), or the Chair | between `commit_deadline` and `reveal_deadline` | The Pledge Card and its salt. A reveal before the commit deadline is rejected (it would leak the card). |
| `ledger/ballot-NN.yml` | `scripts/11_score_ballot.mjs` | at ballot NN's lock, after the price lock | Ledger rows `bNN:<manager>:<candidate\|_>:<kind>` (`mark`, `premium`, `cash_carry`, `stipend`, `settlement`), plus `bNN:<manager>:<candidate>:<kind>:<contest-id>` for delegate dividends (`dividend`, `dividend_adjustment`), each with a `value`, plus each delegate's opening `wealth`, the leaderboard and the ballot's awards. Recomputed from the sealed records and rulings on every run. |
| `ledger/roll-call.yml` | `scripts/31_roll_call.mjs` | once nominees are recorded | Settlement rows, delegate dividends for contest results recorded after the season's last lock, final scores (cash + settled lots + all dividends), season awards and The Gavel. Marked `partial` while only one party has a nominee. |
| `snapshots/daily/YYYY-MM-DD.yml` | `scripts/13_daily_snapshot.mjs` | daily | Display-only marks and the PredictIt cross-check snapshot (PredictIt has no history endpoint). Never scores. |
| `news/YYYY-MM.yml` | `scripts/12_news_wire.mjs` | daily | The Wire: GDELT articles per pooled candidate, accumulated. Never scores. |
| `news/badges.yml`, `news/attention.yml` | `scripts/12_news_wire.mjs` | daily | FEC Declared / Out badges and Wikipedia attention series. Never score. |
| `classifications/YYYY-MM.yml` | `scripts/12_news_wire.mjs` | daily | The tag cache, keyed by cluster id: a model verdict is replayed, never re-asked. |
| `briefings/ballot-NN-wK.md` | `scripts/20_write_briefing.mjs` | weekly | The Floor Report, with every figure citing a ledger or ballot row. No key or a failed citation check: no report that week. |
| `roster.yml` | the Chair (`34_pull_claims.mjs` proposes it) | before the First Ballot | The delegates: each id (`m1`, …) bound to the one Firebase sign-in (`uid`) allowed to submit for it, or `uid: null` for a delegate who submits only through the Chair (`lib/roster.js`). Firebase pledges are set aside while it is empty, and the First Ballot seats exactly these delegates. |
| `aliases.yml` | the Chair | as candidates appear | Candidate id ↔ market, PredictIt contract, FEC id, news-query overrides. Automatic name matches are proposed with `confirmed: false` until the Chair confirms them. |
| `results.yml` | the Chair (Contest form; Result form) | after each contest; at each convention | `contests:` every primary and caucus result (the pledged delegates each candidate won, with a revision each time states certify a change), paid as **delegate dividends** (plus the **early-state bonus** on a contest linked by `event` to an early calendar event, split by each revision's `contest_delegates`); `nominees:` **The Roll Call**, each party's nominee. Every record cites a source. Shape: `config/schema/results.schema.js`. Starts as an empty template. See *Recording a contest result* below. |
| `overrides.yml` | the Chair | on a ruling | Rulings keyed by `target.ballot`, replayed on every run (GUARDRAIL 4). Shape: `config/schema/overrides.schema.js`. A **price** ruling (`target.kind: price`, no manager) also sets the reserve for that ballot's auction (`30_resolve_ballot`, and the Pledge Card via `03_export_pool`) — but only when recorded (`ruled_at`) before the **commit deadline**; a later ruling corrects the mark at that lock and never moves the reserves cards were sealed against. Re-run `npm run pool` after a ruling. |

`aliases.yml` (schema in `lib/aliases.js`) and `results.yml` are validated by
`npm run validate` along with `overrides.yml`.

## Recording a contest result (delegate dividends)

Primary and caucus results score directly (`docs/design.md` section 7a): every
stake on a candidate held over a contest's date is paid
`lot_contracts × results.delegate_payout × delegates won ÷ pledged`, with the
pledged totals in `config/league.yml delegates`. Contest results are recorded
facts, not news: nothing in `news/` ever creates or changes one.

**Early contests also pay the early-state bonus**: every stake held over one is
also paid `lot_contracts × results.early_state_bonus × delegates won ÷
contest_delegates`, split by the contest's **own** pledged delegates (sweeping
one early contest pays ƒ5 per stake at the defaults, whatever the state's size),
in the same dividend row. The early contests are the `calendar.events` entries
marked `early: true` in `config/league.yml` (`npm run validate` lists them). A
result pays the bonus only when its record names that event (`event:`) and
every revision records `contest_delegates`, so for an early contest those two
fields are part of the job.

1. **After the contest**, once a source reports the pledged delegate allocation
   (the state party, the Secretary of State, or the national party), open the
   **Record a contest result** Issue Form (or skip the form and edit the file
   directly; the form only renders the block). Use the candidates' league ids
   (`<party>-<SURNAME-SLUG>`, as on The Floor). List every candidate in the
   pool who won pledged delegates; a candidate left out won none there, and
   delegates won by anyone outside the pool (uncommitted, say) are simply left
   out.
   - **Link the event.** If the contest has an entry in `config/league.yml
     calendar.events`, put its id in `event`. It must be a contest of this
     party (or of both), dated on the record's date. For an early contest this
     link is what pays the bonus; leave `event` out only when the calendar has
     no entry for the contest.
   - **Record `contest_delegates`**: the total pledged delegates the contest
     awards, whoever won them (uncommitted included). Required on every
     revision of an early contest; recommended on every contest (the site
     shows it).
2. **Paste the block** under `contests:` in `results.yml`:

   ```yaml
   contests:
     - id: dem-2028-zz-first-state       # unique slug, e.g. dem-2028-<state>
       party: D
       label: "Democratic primary, First State (fictional)"
       date: 2028-02-07                   # the civil day voting ended (ET)
       event: zz_first_state              # its calendar.events id, or leave the line out
       source: "State party release, 2028-02-08"
       revisions:
         - recorded_at: 2028-02-08T10:00  # NOW, in ET: when you record it
           recorded_by: the-chair
           contest_delegates: 200         # pledged delegates the contest awards in all
           delegates: { D-ZZALPHA: 120, D-ZZCHARLIE: 80 }
   ```

3. **Run `npm run validate`.** It errors on a duplicate id, a candidate id from
   the other party, revisions out of order, a revision recorded before the
   contest's date, or a party whose latest revisions hand out more than its
   pledged total. It also errors on an `event` that is not in the calendar, is
   not a contest, belongs to the other party or is dated on another day; on an
   early contest whose latest revision is missing `contest_delegates`; on a
   latest revision whose delegates add up to more than its `contest_delegates`;
   and on two contests linking the same `event` (one calendar event is one
   contest: a copied `event:` line; only a party-null day such as Super Tuesday
   is shared). It warns on a contest dated on or before the First Ballot's lock
   (it pays nobody), on an `event` whose date is still TBD (nothing to check the
   date against; for an early event, the warning says the bonus is paid on a date
   nobody checked, so make sure it is that contest), and on a record with no
   `event` dated on the day of an early contest of its party, or on no scheduled
   contest of its party while one of its party's early events has no date yet
   (you probably forgot to link it, so it pays no bonus). It also warns on
   what is probably a typo (`config/scoring.yml results.plausibility`): a
   candidate id that no price lock offers, a date that matches no scheduled
   contest of the party (check the year), a `recorded_at` long after the
   contest or the previous revision, a count (or a `contest_delegates`) above
   `max_contest_share` of the party's pledged total, two contests of one party
   on one day, and a contest decided between a lock and that ballot's commit
   deadline. Read every warning before the next lock seals it. Commit the file. The next lock's `11_score_ballot`
   run credits it (`dividend` rows in `ledger/ballot-NN.yml`); nothing moves
   between locks.
4. **When the count changes** (certification, a recount, a delegate
   re-allocated), do **not** edit the old revision. Append a new one at the end
   of `revisions:` with the **whole** new allocation, its own `recorded_at`
   (now), its `contest_delegates` again (required on an early contest, even if
   unchanged) and, ideally, its own `source` and a short `note`:

   ```yaml
         - recorded_at: 2028-03-05T10:00
           recorded_by: the-chair
           contest_delegates: 200
           delegates: { D-ZZALPHA: 118, D-ZZCHARLIE: 82 }
           source: "Certified results, Secretary of State, 2028-03-04"
           note: two delegates re-allocated on certification
   ```

   The next lock writes a `dividend_adjustment` row (new value minus what was
   already paid) to whoever held the stake on the contest's date. A revision
   that changes `contest_delegates` changes an early contest's bonus and is
   adjusted the same way. A negative adjustment never takes a delegate below
   the stipend; the part forgiven is on the row. Contest corrections are revisions, never rulings in
   `overrides.yml`.

   **A broken revision a lock has already sealed** (an early contest's revision
   without `contest_delegates`, or one handing out more delegates than its
   `contest_delegates`) stops scoring until it is fixed, and you fix it the same
   way: append a corrected revision. The broken one then only warns, and pays no
   early-state bonus while it was in force (its rows say so in
   `early_withheld`); the corrected revision credits the bonus at the next lock
   as a `dividend_adjustment`. The price lock prints these errors loudly when it
   seals them (it never refuses: a lock never misses its time); fix them before
   re-running the ballot workflow for that ballot.

**Stamp `recorded_at` with the real time, and never edit a revision a lock has
seen.** A revision is credited at the first lock (23:59 ET on the lock day) at
or after its `recorded_at` **that saw it**: each price lock seals the revisions
`results.yml` held at that moment (`meta.contest_revisions`). So a result you
commit after a lock waits for the next lock even if its stamp is earlier; a late
commit never reaches back into a ballot already being bid. Because locks seal
what they saw, editing or deleting a revision a lock saw (its delegates, its
`recorded_at` or its `contest_delegates`) is a scoring error naming the
contest, revision and lock: put it back and append a new revision instead.
**Link the event before the next lock.** A lock also seals each contest's
`event`, and the link belongs to the whole contest, so a new revision cannot
change it: adding, changing or removing it after a lock saw the contest is a
scoring error. Restore the link as the lock saw it. A bonus missed that way can
then be made good only by a ruling in `overrides.yml` (a `manual_award`, since
rulings cannot target dividend rows), so link every early contest in the same
commit that records it. Locks sealed
before the early-state bonus existed recorded neither `event` nor
`contest_delegates`; against those, only the delegates and `recorded_at` are
compared. As a backstop, each resolved ballot
record seals the dividends in its opening wealth (`meta.dividends_in`), and
scoring errors if those rows ever change. A revision recorded after the
season's last lock is credited at The Roll Call (`31_roll_call`,
`ledger/roll-call.yml`).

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
