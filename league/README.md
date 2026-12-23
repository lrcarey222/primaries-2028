# `league/` — the database

This directory **is** the league: the team register, the draft, the weekly
price locks, the waiver claims and trades, the sealed transaction records, the
rosters, the ledger and the Chair's rulings, all in git, with every change a
diff. `docs/design.md` is the specification for every file below (sections 5,
8, 9, 11, 12 and 14).

Managers submit **waiver claims** and **trade offers** from My Team through
**Firebase** (email-link sign-in and the Realtime Database; `docs/design.md`
section 15, `docs/firebase-setup.md`), and `scripts/33_pull_moves.mjs` copies
them in here after each claim deadline. When Firebase is disabled or
unreachable, a manager hands the Chair the block My Team shows and the Chair
files it (`scripts/32_file_move.mjs`). The files are the source of truth either
way, so the league works with Firebase off and with no GitHub remote at all.
GitHub Issue Forms remain only for **results** and **appeals**.

This is an **empty season**: nothing has been drafted, locked or scored yet.

`NN` is the two-digit lock index (`week-07`). Lock 0 fixes the opening prices;
lock `k` scores week `k`. All times are civil America/New_York.

| Path | Written by | When | Contents |
|---|---|---|---|
| `roster.yml` | the Chair (`npm run pull-teams` proposes) | before the signup deadline | **The team register**: each team id (`m1`, …) bound to the one Firebase `uid` allowed to submit for it, or `uid: null` for a team that files only through the Chair, plus a display name. Top-level key `teams:`. The only uid binding (`lib/roster.js`). The draft and every weekly run use exactly these teams. |
| `prices/draft.yml` + `.sha256` | `10_price_lock.mjs --draft` | at the draft-pool lock | Prices and eligibility of every candidate: the draft pool (`eligible`, the market-quality checks; no price floor), each candidate's **minimum bid** in the auction (`min_bid` = max($1, ceil(0.75 × price × $100)), e.g. a 0.200 candidate opens at $15; in config terms max(`draft.min_bid_floor`, ceil(`draft.min_bid_fraction` × price × `draft.budget`))) and the auction board's prices, with the supply check (per party and in total) and the most teams the pool can give each party. Scores nothing. **Sealed, write-once.** |
| `draft.yml` | the Chair (exported by the auction board) | during the draft call | The auction: `version`, `format: auction`, `pool_ref`, `order_seed`, `order`, `held_on`, `nominations: [{n, nominator, candidate, opening, team, price, auto?} or {n, nominator, pass: true}]`. Validated by `npm run draft -- --check`; `npm run draft -- --import <file>` checks the board's export and writes it here. Frozen at lock 0, which seals its sha256. |
| `prices/week-NN.yml` + `.sha256` | `10_price_lock.mjs --week=N` | at lock NN (Friday 23:59) | Every listed or rostered candidate's reference price, eligibility with reasons, `min_bid` (the least a waiver claim processed at this lock may bid), cross-check flags, the supply report, settlement prices when a party settles (`settled: true`, the market price beside it), and `meta.contest_revisions` / `meta.nominees`: what `results.yml` held at the lock. **Sealed, write-once.** |
| `claims/week-NN/<team>.yml` | `33_pull_moves.mjs` (Firebase) or `32_file_move.mjs` (by hand) | after lock NN's claim deadline | The team's waiver claims `{add, drop, bid, priority}` (`drop: null` when the roster has room) as last submitted, `submitted_at`, `server_at`, `source`. Inputs to the run; the transaction record seals them. |
| `trades/week-NN/<trade-id>.yml` | same | after the claim deadline | Accepted trades only: canonical terms (the counts each way may differ; a side may give FAAB only), `proposed_at`, `accepted_at`, `server_at`, `source`. |
| `vetoes.yml` | the Chair | before the lock | `{version: 1, vetoes: [{trade, week, reason, recorded_by, recorded_at}]}`. Collusion only, never a trade the Chair's own team is in. Create it the first time you need it. |
| `transactions/week-NN.yml` + `.sha256` | `30_process_week.mjs` | the weekly run, NN ≥ 01 | Every trade and waiver claim (with the add's `min_bid` at the lock), each with its outcome and reason, FAAB after, one audit line each, the standings the waiver order used and the inputs' sha256. **Sealed, write-once.** |
| `rosters/week-NN.yml` | `30_process_week.mjs` (`--week=0` writes week 01 from the draft) | at lock NN−1 | The rosters (up to 8 candidates, at least one of each party) and FAAB in force for week NN; week 01's FAAB is each team's unspent draft money. Derived from the draft and the sealed transactions; recomputed and checked on every run. |
| `ledger/week-NN.yml` | `11_score_week.mjs` | the weekly run, NN ≥ 01 | Rows `wNN:<team>:<candidate\|_>:<kind>` (`move`, `h2h`, ruling rows) and `wNN:<team>:<candidate>:<kind>:<contest-id>` (`dividend`, `dividend_adjustment`), each team's week score, the matchups, season totals, W–L–T, standings, the week's awards and an `adjudication` list. Recomputed from the sealed records and rulings on every run. |
| `results.yml` | the Chair (Contest and Result forms, or by hand) | after each contest; at each convention | `contests:` every primary and caucus result, paid as **delegate dividends** (plus the **early-state bonus** for an early contest); `nominees:` each party's nominee, which **settles** that party. Every record cites a source. Shape: `config/schema/results.schema.js`. |
| `overrides.yml` | the Chair | on a ruling | Rulings keyed by `target.week`, replayed on every run (GUARDRAIL 4). Shape: `config/schema/overrides.schema.js`. |
| `aliases.yml` | the Chair | as candidates appear | Candidate id ↔ market, PredictIt contract, FEC id, news-query overrides. Automatic matches are proposed with `confirmed: false` until the Chair confirms them. |
| `snapshots/daily/YYYY-MM-DD.yml` | `13_daily_snapshot.mjs` | daily | Display-only prices and the PredictIt cross-check snapshot. Never scores. |
| `news/`, `classifications/` | `12_news_wire.mjs` | daily | The Wire and its tag cache. Never scores. |
| `briefings/week-NN.md` | `20_write_briefing.mjs` | weekly | The Floor Report. Every figure cites a ledger or transaction row; no key or a failed check means no report that week. |

The directories `ballots/` and `pledges/` belong to the replaced redraft format
and stay empty.

---

## Draft-night checklist

The proposed dates are in `config/league.yml calendar.draft` (signup deadline
and draft-pool lock Friday 2027-01-01, draft recorded by Thursday 2027-01-07
21:00, lock 0 Friday 2027-01-08). `docs/rulebook.md` lists them as the league
sees them. The rules are `docs/design.md` section 5.

**Before the draft**

1. **Teams.** Each manager signs in on My Team with an email link and claims a
   team id and name before the signup deadline. Run `npm run pull-teams` (it
   proposes register entries from the signups, earliest first, up to
   `teams.max`, and warns below `teams.min`), then
   `npm run pull-teams -- --write`, review `league/roster.yml` and commit it. A
   manager without an email gets `uid: null` and files through you. The league
   needs `teams.min` to `teams.max` teams (6 to 8); the team set is fixed at the
   draft.
2. **Order.** Either leave `order: null` and `order_seed: null` in
   `league/draft.yml` (the order is then shuffled with the sha256 of the
   draft-pool lock, a value nobody knows in advance), publish a seed text
   before the pool lock, or agree an explicit order with the league. The
   nomination turns snake through it: first to last, then last to first.
3. **Draft-pool lock** (after 23:59 on the pool-lock day):
   `SKIP_LIVE_DATA=false npm run price-lock -- --draft`. Read the supply line:
   the pool must hold at least one eligible candidate of each party per team
   (if not, nothing is written: confirm a smaller league, re-run
   `npm run validate`, then the lock); fewer than teams × 8 eligible in all is
   only a warning. Commit `prices/draft.yml` and its `.sha256`.
4. **Draft file.** Start `league/draft.yml` (the auction board writes the same
   header when it exports):

   ```yaml
   version: 2
   format: auction
   pool_ref: league/prices/draft.yml
   order_seed: null
   order: null
   held_on: "2027-01-05T20:00"
   nominations: []
   ```

   `npm run draft` prints the order. Build the site so the auction board
   (`site/draft.html`) has the sealed pool, and send the order, the one-page
   rules (`docs/rulebook.md`: the auction, the minimum bid, the roster rule and
   the house rule) and the draft-sheet note (`config/scoring.yml draft.note`,
   shown on the board too) round before the call.

**On the call**

5. Run the auction on the board, screen-shared. Each turn the board shows who
   nominates (teams that are full, or cannot afford any minimum bid, are
   skipped), each team's cash, roster and maximum bid, and the available
   candidates with their minimum bids. The nominator names a candidate and an
   opening bid at least its minimum; bidding is open, in whole dollars; the
   highest bid wins, and the first to bid an amount wins a tie. Enter the sale
   (candidate, team, price) or the pass; the board refuses an illegal one (a
   price below the minimum or the opening, above the buyer's maximum bid, a
   full team, a candidate already sold). A team that still lacks a party may
   not pass.
6. For an absent manager, nominate the board's absent-manager choice (the
   priciest candidate of a party the team lacks that it can afford, at its
   minimum bid) and mark it `auto`.
7. `npm run draft -- --next` prints the same state from the committed file if
   the board is unavailable; `npm run draft -- --check` re-checks it.

**After the call**

8. Export `league/draft.yml` from the board and run
   `npm run draft -- --import <the exported file>` (or `--check` on the file in
   place). It must report that the draft has **ended**: every team passed or
   was skipped since the last sale, and every team holds a Democrat and a
   Republican. Commit `league/draft.yml` before the `held_by` time. Each team's
   unspent draft money is its season FAAB.
9. **Lock 0** (Friday after 23:59, normally the weekly workflow):
   `SKIP_LIVE_DATA=false npm run price-lock -- --week=0`. It refuses while the
   draft is invalid or has not ended, and seals the draft's sha256: from now
   on `league/draft.yml` is never edited (a mistaken sale is fixed by a trade
   or a ruling). Then `npm run process -- --week=0` writes
   `rosters/week-01.yml`, and `npm run score`, `npm run pool` and
   `npm run site` publish the pre-season Floor. Commit everything.
10. Set `league.status` in `config/league.yml` to `active` and commit it. The
    claim window for lock 1 is already open.

---

## The Chair's weekly checklist

Week `k` runs from just after lock `k−1` to Friday 23:59 (lock `k`). The weekly
run happens early on Saturday, normally in GitHub Actions; every step below can
also be run by hand.

**During the week**

- **Record contest results** as soon as a source reports them (see *Recording a
  contest result* below), then `npm run validate` and commit. A result
  committed before Friday's lock is credited at that lock; one committed after
  waits for the next.
- **Record a nominee** when a party formally nominates (see *Recording a
  nominee*). The party settles at the next lock that sees it.
- **File hand-delivered moves** for `uid: null` teams, or when Firebase is off:
  `npm run file-move -- --claims=<file.yml> --at=<when it was handed over>` or
  `npm run file-move -- --trade=<file.yml> --at=... --proposed-at=...`. The same
  windows apply: after lock `k−1`, by Friday 21:00.
- **Watch accepted trades** (The Floor lists them as pending). Veto only for
  collusion, before the lock, by adding an entry to `league/vetoes.yml`:
  `{trade: m2-7f3a9c01, week: 12, reason: "...", recorded_by: the-chair, recorded_at: 2027-03-26T18:00}`.
  You may not veto a trade your own team is in.
- **File your own claims early** in the week. You own the Firebase project and
  could read blind claims in the console, so do not open its Data tab during a
  claim window; `server_at` in git shows when each claim landed.

**Friday**

- 21:00: the claim deadline. Claims freeze, unaccepted offers lapse, and
  everyone's claims become readable.
- 23:59: lock `k`.

**The weekly run (Saturday early hours)**

The `week.yml` workflow does this on its own (`scripts/23_week_plan.mjs`
decides what is due: it seals the earliest unsealed lock and processes the
earliest sealed lock whose run did not finish, so one failed run never wedges
the season; after the final lock it does nothing). By hand:

1. `npm run current`: confirms lock `k` is due.
2. `SKIP_LIVE_DATA=false npm run price-lock -- --week=k`: seals
   `prices/week-NN.yml`. Read its output: the supply report, `needs_review`
   cross-check flags, any contest-record errors it printed (it seals anyway: a
   lock never misses its time), and any settlement it applied. It needs nothing
   from Firebase, so it comes first.
3. `npm run pull-moves -- --week=k`: copies the claims and accepted trades
   from Firebase into `claims/week-NN/` and `trades/week-NN/` (only after the
   claim deadline; register-bound uids only; lapsed, withdrawn and declined
   offers are logged; after the trade deadline only claims are read).
4. `npm run score`: writes `ledger/week-NN.yml` and `generated/state.js`. It
   refuses to write if a published week changed other than through a ruling
   (ledger drift). An NA price is not an error: it is listed under
   `adjudication` for a ruling.
5. `npm run process -- --week=k`: trades first, then waivers; seals
   `transactions/week-NN.yml` and writes `rosters/week-(NN+1).yml`. It refuses
   while the price lock is unsealed, the previous ledger is stale, or an earlier
   sealed run's claim, trade or veto files no longer match the hash it recorded
   (`meta.inputs_sha256`). Once a lock's run is sealed nothing more can be filed
   for it. At and after the season's final lock it processes nothing.
6. `npm run pool`, `npm run site`, and optionally `npm run briefing`.
7. Commit and push.

**After the run**

- Read the transaction audit lines and the ledger's `adjudication` list.
- **NA or flagged prices**: record a price ruling in `overrides.yml`
  (`kind: set_value`, `target: {week: k, kind: price, candidate: D-ZZALPHA}`,
  `value`, `source`, `reason`, `ruled_by`, `ruled_at`), then `npm run score`.
  A ruling never re-runs a sealed waiver run or trade.
- **Appeals** cite a row id (`wNN:<team>:<candidate or _>:<kind>`,
  `wNN:waiver:<team>:<priority>`, `wNN:trade:<id>`).
  Answer with a ruling, or for a wrong delegate count with a new contest
  revision. A complaint under the **house rule** (a manager trading on
  Polymarket to move their own candidates' prices, or a free agent's minimum
  bid, before a lock) arrives as an appeal like any other; the
  code cannot detect it, and the trimmed mean over `market.window_days` days
  already blunts a one-day spike.
- **Failed claims.** `below_minimum` means the bid was under the add's minimum
  bid at that lock (max($1, ceil(0.75 × price × $100)) on the lock's price, in the
  claim's `min_bid`); `roster_full` a team at 8 named no drop; `party_minimum`
  the claim would have left the team without a Democrat or a Republican. That
  is the rules working, not an error.
- **Calendar.** A holiday that moves a lock goes in `calendar.weeks.moves`;
  after any calendar change run `npm run build` and re-publish the Firebase
  rules (`docs/firebase-setup.md`).

---

## Recording a contest result (delegate dividends)

Primary and caucus results score directly (`docs/design.md` section 11). For
each contest, every candidate is paid to the team that rostered it in the
**week containing the contest date**:
`points.scale × results.delegate_payout × delegates won ÷ the party's pledged
total`, rounded to `points.precision`, with the pledged totals in
`config/league.yml delegates`. **Early contests also pay the early-state
bonus**: `points.scale × results.early_state_bonus × delegates won ÷
contest_delegates`, split by the contest's **own** delegates (sweeping one is
worth 500 points at the defaults, whatever the state's size), in the same row.
The early contests are the `calendar.events` entries marked `early: true`.
Contest results are recorded facts, not news: nothing in `news/` ever creates
or changes one.

1. **After the contest**, once a source reports the pledged delegate allocation
   (the state party, the Secretary of State, or the national party), open the
   **Record a contest result** Issue Form (or edit the file directly; the form
   only renders the block). Use the league's candidate ids
   (`<party>-<SURNAME-SLUG>`, as on The Floor). List every candidate who won
   pledged delegates; a candidate left out won none there, and delegates won by
   anyone outside the league's candidates (uncommitted, say) are left out.
   - **Link the event.** If the contest has an entry in `calendar.events`, put
     its id in `event`. For an early contest this link is what pays the bonus.
   - **Record `contest_delegates`**: the total pledged delegates the contest
     awards, whoever won them. Required on every revision of an early contest.
2. **Paste the block** under `contests:` in `results.yml`:

   ```yaml
   contests:
     - id: dem-2028-zz-first-state       # unique slug, e.g. dem-2028-<state>
       party: D
       label: "Democratic primary, First State (fictional)"
       date: 2028-03-07                   # the civil day voting ended (ET)
       event: zz_first_state              # its calendar.events id, or leave the line out
       source: "State party release, 2028-03-08"
       revisions:
         - recorded_at: 2028-03-08T10:00  # NOW, in ET: when you record it
           recorded_by: the-chair
           contest_delegates: 200         # pledged delegates the contest awards in all
           delegates: { D-ZZALPHA: 120, D-ZZCHARLIE: 80 }
   ```

3. **Run `npm run validate`.** It errors on a duplicate id, a candidate id from
   the other party, revisions out of order or recorded before the contest, a
   party whose latest revisions hand out more than its pledged total, an
   `event` that is not in the calendar (or is another party's, or another
   day's), an early contest whose latest revision lacks `contest_delegates`,
   delegates above `contest_delegates`, and two contests linking one event. It
   warns on a contest dated on or before lock 0 or after the season's final
   lock (it pays nobody), on an `event` whose date is TBD, on a record with no
   `event` dated on an early contest of its party, and on probable typos
   (`results.plausibility`: an unknown candidate id, a date on no scheduled
   contest, a late `recorded_at`, an oversized count, two contests of one party
   on one day). Read every warning, then commit. The next lock's
   `11_score_week` run credits it (`dividend` rows in `ledger/week-NN.yml`).
4. **When the count changes** (certification, a recount), do **not** edit the
   old revision. Append a new one with the **whole** new allocation, its own
   `recorded_at` (now), its `contest_delegates` again and, ideally, its own
   `source` and a short `note`:

   ```yaml
         - recorded_at: 2028-03-25T10:00
           recorded_by: the-chair
           contest_delegates: 200
           delegates: { D-ZZALPHA: 118, D-ZZCHARLIE: 82 }
           source: "Certified results, Secretary of State, 2028-03-24"
           note: two delegates re-allocated on certification
   ```

   The next lock writes a `dividend_adjustment` row (new value minus what was
   already paid) to the same team, even if it has since dropped or traded the
   candidate. Adjustments may be negative. Contest corrections are revisions,
   never rulings in `overrides.yml`.

**Stamp `recorded_at` with the real time, and never edit a revision a lock has
seen.** A revision is credited at the first lock at or after its `recorded_at`
**that saw it** (each price lock seals the revisions `results.yml` held at that
moment), and never before the lock that ends the contest's week. Editing or
deleting a revision a lock saw is a scoring error naming the contest, revision
and lock: put it back and append a new revision. **Link the event before the
next lock**: the link belongs to the whole contest and a lock seals it, so
changing it later is an error whose only remedy is restoring it (a bonus missed
that way can be made good only by a `manual_award` ruling). A revision recorded
after the season's final lock is never credited.

A claim or trade can never buy a decided contest: anything added at lock `k`
is rostered from week `k+1`, and every contest known by the claim deadline
falls in week `k` or earlier.

## Recording a nominee (settlement)

When a party formally nominates and the nominee accepts, record it under
`nominees:` in `results.yml` (the **Record a nominee** Issue Form renders it):
`{party, winner, source, recorded_by, recorded_at, nominated_on}`, one per
party. At the next lock that sees it, the nominee's price becomes
`endgame.settlement_prices.nominee` (1.0) and every other candidate of the
party `others` (0.0); that move scores like any other week, and the party's
candidates score nothing after it. The season ends at the lock where the second
party settles. A nominee record a lock has seen is never edited; a wrong one is
corrected by restoring the record and ruling on that lock's prices.

## Write-once records

`prices/` and `transactions/` files are sealed: each has a `.sha256` sidecar
holding a content hash, written by `writeSealedRecord()` in
`scripts/lib/io.js`, which refuses to overwrite. `draft.yml` is frozen by the
hash lock 0 records. `tests/unit/locks-write-once.test.mjs` verifies every
sealed file it finds, so any later edit fails `npm test`. There is no
`--force`. A correction is a ruling in `overrides.yml`, never an edit. To
genuinely unseal (a lock run against the wrong day, say), delete both files by
hand in a commit that says why, before anything downstream has used them.

## Teams and identity

`config/league.yml` declares only the league size (`teams.min`, `teams.max`,
`teams.expected`). The teams are those in `roster.yml`, each id bound to a
Firebase `uid` (`npm run pull-teams` proposes the entries from the managers'
signups; the Chair confirms them by committing the file). A Firebase claim or
offer for team `m4` counts only when it was stored under the `uid` that
`roster.yml` binds to `m4`; anything from another sign-in is logged and set
aside. A move the Chair files by hand carries no uid, but its team must be in
the register. The last submission counts, whichever way it arrived.
