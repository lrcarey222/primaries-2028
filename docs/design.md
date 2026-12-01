# Superdelegates — design spec

A private fantasy league for the **2028 US presidential nominations** (both parties).
6–9 managers, about ten sealed-bid auctions from December 2026 to the summer 2028
conventions, prices set by live prediction-market odds. Virtual currency only.

This file is the source of truth for the build. Where it conflicts with an older
document inherited from the Bartlet Cup (`midterms-2026`), this file wins. Every
number below is a **default that lives in config** (guardrail 3), never in code.

Decided by the commissioner on 2026-11-29:

| Question | Decision |
|---|---|
| Repo | New repo `primaries-2028`, cloned from `midterms-2026` with history. The midterms repo stays frozen. |
| Price source | **Polymarket** public API (automated), **PredictIt** public feed as a cross-check. Kalshi stays `blocked` (Developer Agreement §3, §3.1, §6.4). |
| Polymarket ToS | Commissioner sign-off 2026-11-29: a private, non-commercial friends' league is neither a "Capital Market Client" nor a "market data distributor" under Polymarket ToS §4.2. Status `verified`. |
| Auction format | **Sealed bids**, asynchronous, commit–reveal. No live room. |
| Name / theme | **Superdelegates** |
| Identity and pledge transport | **Firebase** (Auth email-link sign-in + Realtime Database), approved by the Chair on **2026-11-30** under guardrail 7. Replaces GitHub accounts and the pledge Issue Forms. Sealed bids and commit–reveal are unchanged; git stays the source of truth (§5). |
| Primary results | **Delegate dividends**, decided by the Chair: after each primary or caucus, the stakes held over its date are paid by the pledged delegates their candidate won there (§7a). Contest results are recorded facts, not news; the news layer still never scores (§9). |
| Early contests | **Early-state bonus**, decided by the Chair: each early contest (a `calendar.events` entry marked `early: true`) also pays the stakes held over it by their share of that contest's **own** pledged delegates, `lot_contracts × early_state_bonus (0.05) × won ÷ contest_delegates`, so a small early state matters in the game: ƒ5 per stake for a sweep, whatever the state's size (§7a). |

---

## 1. Theme and vocabulary

Unpledged delegates selling their support to the highest bidder. Humour targets the
managers' decisions, never real candidates; real-world events are described
factually and neutrally (guardrail 8, unchanged).

| Concept | In code | On the site |
|---|---|---|
| League | `league` | **Superdelegates** |
| Manager | `manager` | a **delegate** |
| Commissioner | `commissioner` | **the Chair** |
| One auction cycle | `ballot` (index `NN`, 1-based) | **First Ballot**, **Second Ballot**, … |
| Sealed bid sheet | `pledge card` / `card` | **Pledge Card** |
| Currency | `favors` | **Favors**, written `ƒ` (e.g. `ƒ22.0`) |
| A purchased lot of 100 contracts on one candidate | `lot` | a **stake** |
| Leaderboard + price board | — | **The Floor** |
| Per-candidate news feed | — | **The Wire** |
| Weekly manager-gossip sheet | `briefing` | **The Floor Report** |
| A primary or caucus, with its recorded result | `contest` | a **contest** |
| Payment to a stake for the pledged delegates its candidate won | `dividend` (a later correction: `dividend_adjustment`) | **Delegate dividends** |
| A primary or caucus marked early in the calendar | `early: true` on a `calendar.events` contest; a result linked to it by `event` | an **early contest** |
| The extra payment an early contest makes, split by its own delegates | `results.early_state_bonus`; inside the same `dividend` row as `early_component` (the rest is `delegate_component`) | **Early-state bonus** |
| Final settlement at the conventions | `settlement` | **The Roll Call** |
| Season trophy | — | **The Gavel** |

The old West Wing vocabulary (Bartlet, Chief of Staff, Situation Room, Senior Staff,
Vinick, Big Block of Cheese, Decision '26, blocs) must be gone from code, config, site
and docs, except `docs/` history notes that explicitly say they are inherited.

**Look: the Convention theme.** The site and the Pledge Card share one red, white and
blue theme, `site/theme.css` (one token set; the site loads it before `site/site.css`,
the Pledge Card before `pledge/styles.css`, and both single-file bundles inline it). A
national-convention floor: white paper, Old Glory Blue `#0A3161` and Old Glory Red
`#B31942`, bunting along the masthead, ★ as section ornaments, and delegation placards
(white card, coloured top band, bold condensed uppercase label) for party chips and
status badges; a party placard always shows its D or R, never colour alone. System
fonts only. Light is the default; dark (deep navy, white text, red accents) follows
`prefers-color-scheme`. Text meets WCAG AA in both, checked by
`tests/unit/theme.test.mjs`. The REHEARSAL and DEMO banners stay off-theme (caution
yellow, hazard stripes) so they always read as warnings.

---

## 2. The season loop

Each ballot `NN`:

1. **Price lock** at `price_lock` (a civil datetime in America/New_York, normally
   Friday 23:59:59 → treat as the end of that calendar day ET). `scripts/10_price_lock.mjs`
   computes the reference price of every candidate (§3), applies the eligibility
   rules (§4), and writes `league/prices/ballot-NN.yml`, sealed write-once with a
   `.sha256` sidecar (`lib/locks.js`, parametrised).
2. **Score the closing window** (`scripts/11_score_ballot.mjs`): ballot `NN-1`'s
   stakes are cashed out at the ballot-`NN` lock price, and every contest result
   recorded since the previous lock is credited as delegate dividends (§7a) →
   ledger rows in `league/ledger/ballot-NN.yml` → each delegate's opening wealth
   for ballot `NN` (§6). Writes `generated/state.js` for the browser (pool,
   wealth, holdings, dividends).
3. **Pledge window.** Delegates build a Pledge Card on the site, which produces a
   commitment hash and a reveal block. Commit before `commit_deadline`
   (default lock + 2 days, 21:00 ET); reveal between `commit_deadline` and
   `reveal_deadline` (default + 1 day).
4. **Resolution** (`scripts/30_resolve_ballot.mjs`): verifies every reveal against
   its commitment, runs the sealed-bid resolver (§5), writes
   `league/ballots/ballot-NN.yml`, sealed write-once.
5. **Hold** until the next lock. A daily job refreshes display-only marks, the
   PredictIt cross-check, and The Wire. Nothing between locks affects scoring:
   a contest result the Chair records between locks is credited at the next
   lock (§7a).

The season ends at **The Roll Call** (§7).

---

## 3. Reference price `P_c`

All prices are probabilities in [0, 1] (`S.probability`; a raw `22` is rejected).

**Polymarket (the scoring source).**
- Events: Gamma API `https://gamma-api.polymarket.com/events?slug=democratic-presidential-nominee-2028`
  and `…republican-presidential-nominee-2028` (negRisk events, ~128 slots each).
- Filter markets to `active && acceptingOrders && bestBid != null`. Many slots are
  inactive placeholders ("Person AC") and there is at least one phantom duplicate.
- Candidate name: the market's `groupItemTitle`. Token: the YES `clobTokenIds[0]`.
- History: CLOB `https://clob.polymarket.com/prices-history?market={tokenId}&startTs=&endTs=&fidelity=1440`
  (explicit ranges are limited to ~15 days per request). Points are `{t, p}`.
  Whether `p` is always the midpoint is **unverified**; record it as the source's
  price and note the assumption in `config/sources.yml`.
- Live quote at lock: `/midpoint?token_id=` and `/book?token_id=` for the spread.

**Recipe** (`lib/market.js`, pure):
- Take daily points over the `window_days = 7` days ending at the lock. Carry the
  last value forward over missing days (history is sparse).
- Need `min_valid_days = 4` real (non-carried) points, else the source yields `NA`.
- **Trimmed mean**: drop the single highest and lowest day, average the rest.
- Round to `price_precision = 0.001` (the venue tick below 10¢).

**PredictIt (cross-check only, never scored).**
- `https://www.predictit.org/api/marketdata/all/`; nomination markets are the ones
  whose name matches the 2028 party nomination. Price = midpoint of
  `bestBuyYesCost` and `bestSellYesCost` when both exist, else `NA` (never
  `lastTradePrice`).
- PredictIt has no public history endpoint, so the daily job stores a snapshot in
  `league/snapshots/daily/YYYY-MM-DD.yml`; at lock the cross-check compares the
  Polymarket reference price with the mean of the PredictIt daily mids in the window.
- If `|P_pm − P_pi| > max(crosscheck_abs = 0.02, crosscheck_rel = 0.25 × P_pm)`, the
  candidate is flagged `needs_review` in the lock file. The Chair either confirms or
  records an override. A flag never changes a price by itself.
- PredictIt's terms have **not** been read by a human. Until they are, its source
  entry is `needs_verification`, the ingest gate refuses live fetches (fixtures
  only), and the cross-check reports "not run" rather than passing silently.

**Kalshi**: `blocked`. No ingester. No Kalshi branding anywhere.

**Missing data is `NA`, never 0** (guardrail 2). A failed live fetch never falls back
to a fixture (unchanged ingest rule).

**Identity.** Candidate id = `<party>-<SURNAME-SLUG>` (port `nomineeSlug`), e.g.
`D-OSSOFF`. Cross-venue mapping and per-candidate news-query overrides live in
`league/aliases.yml` (commissioner-confirmed). An automatic normalised-name match
is proposed but marked `confirmed: false` until the Chair confirms it. Candidate names
never appear in hand-written `config/` or `lib/` (guardrail 1, see §10).

---

## 4. Eligibility (the pool)

A candidate is in ballot `NN`'s pool only if, at the lock:
- `P_c ≥ pool_floor` (0.01),
- the Polymarket market has existed for at least `min_listing_age_days` (14),
- the market passes the active filter, and its live spread is at most
  `max(spread_abs = 0.01, spread_rel = 0.5 × mid)`,
- per-market volume is at least `min_volume` (config; pick a defensible default from
  live data and document it),
- the candidate's party is still **open** (§7).

The pool is frozen at the lock. New listings join at the next lock that passes.

**Lots per candidate.** Ownership is exclusive by default: one lot per candidate.
When a party's field narrows, each candidate in that party offers
`L = max(1, ceil(M × party_min / E_party))` identical lots (M managers, E eligible
candidates in the party), each resolved as its own item. The validator checks
`Σ lots ≥ M × holdings.min` overall and `≥ M × party_min` per open party, or fails.

---

## 5. Sealed-bid auction (Pledge Cards)

**Lot.** `lot_contracts = 100` contracts on one candidate. Reserve
`r_c = lot_contracts × P_c` Favors (a 22% candidate → ƒ22.0). Bids are multiples
of `bid_tick = 0.1` and must be `≥ r_c`.

**Holdings per delegate per ballot:** `holdings.min = 2`, `holdings.max = 3`, with at
least `party_min = 1` from each **open** party.

**Pledge Card** (YAML, canonical form defined in `lib/pledge.js`):
```yaml
ballot: 3
manager: m4
bids:            # ordered by preference, at most cards.max_bids (8)
  - {candidate: D-ZZALPHA, max: 24.5}
  - {candidate: R-ZZBRAVO, max: 9.0}
```
- The total of `max` may exceed wealth; affordability is enforced at award time.
- **Commitment** = `sha256(canonicalYaml(card) + "\n" + salt)`, salt = 32 random hex
  chars generated in the browser (Web Crypto). The site shows two blocks: the
  commitment (post before the deadline) and the reveal (card + salt; keep private,
  post after the deadline). The page keeps the reveal in `localStorage` as a
  convenience only (wrapped in try/catch).
- A missing or non-matching reveal = an empty card (no bids). Not an error.

**Identity and transport: Firebase** (Chair's approval, 2026-11-30, guardrail 7).
Only *who is submitting* and *how the blocks travel* use Firebase. The card, the
salt, the commitment hash, the windows and the resolver are exactly as above, and
`league/` in git stays the only thing the scorer reads. Setup is in
[`docs/firebase-setup.md`](firebase-setup.md).

- **Config.** `config/firebase.yml` (schema `config/schema/firebase.schema.js`,
  unknown keys rejected), bundled into `generated/config.js`:
  `{enabled, root, web: null | {apiKey, authDomain, databaseURL, projectId, appId},
  auth: {method: email_link, continue_url}}`. Shipped `enabled: false` with nulls;
  the validator errors only when enabled with a field missing. The web `apiKey` is
  a public identifier, not a secret: the database rules are the security. Use a
  **new** Firebase project for the league, never one whose database is in open
  test mode.
- **Sign-in.** Firebase Auth passwordless **email link**, called over REST only
  (no SDK, no dependency): `identitytoolkit.googleapis.com/v1/accounts:sendOobCode`
  (`requestType: EMAIL_SIGNIN`, `continueUrl` = the hosted Pledge Card),
  `accounts:signInWithEmailLink`, and `securetoken.googleapis.com/v1/token` to
  refresh. The email asked with and the refresh token live in `localStorage`
  (try/catch); the ID token stays in memory. Client: `pledge/firebase.js`
  (fetch injectable for tests).
- **Delegate id.** A delegate's identity is their Firebase **uid**. Before the
  First Ballot's commit deadline each delegate claims an id (`MANAGER_ID`) and a
  display name, once. The Chair confirms the bindings in `league/roster.yml`
  (`lib/roster.js`; `scripts/34_pull_claims.mjs` proposes them from the claims) by
  committing it. Only roster-bound uids count.
- **Database layout**, under `/<root>` (REST `<databaseURL>/<path>.json?auth=<idToken>`):

  | Path | Value | Write | Read |
  |---|---|---|---|
  | `claimed_ids/<id>` | `<uid>` | write-once, verified sign-in, with the matching claim in the same multi-path update, before Ballot 1's commit deadline | verified sign-ins |
  | `claims/<uid>` | `{id, name, at}` | write-once by `<uid>`, needs `claimed_ids/<id> == <uid>` in the same update, before Ballot 1's commit deadline | verified sign-ins |
  | `ballots/bNN/commits/<uid>` | `{manager, commitment, at}` | `<uid>` only; `manager` = the claimed id; `commitment` 64 hex; `at` = server time; from the lock until the commit deadline; overwrites allowed (the last counts) | public |
  | `ballots/bNN/reveals/<uid>` | `{manager, card, salt, at}` (`card` = `canonicalYaml`) | `<uid>` only, with a commitment on file; from the commit deadline until the reveal deadline | the owner; everyone once the reveal deadline has passed |
  | anything else | — | denied | denied |

  Every write, and every read except the public commitments, needs a **verified**
  sign-in (`auth.token.email_verified === true`, which an email link sets).
  Email-link sign-in needs the Email/Password provider on, and with it on anyone
  holding the public `apiKey` can create an unverified password account without
  receiving an email; those accounts can do nothing here, so nobody can
  mass-squat delegate ids. `34_pull_claims` proposes the earliest
  `managers.max` claims (by server time) and lists the rest, so one stray claim
  never blocks the roster proposal.

  The rules are **generated** (`lib/firebase_rules.js`, `scripts/40_firebase_rules.mjs`
  → `firebase/database.rules.json`, part of `npm run build` and the freshness
  test): every deadline is the civil America/New_York time converted to epoch
  milliseconds by `lib/calendar.js civilToEpochMs` (DST-correct) and compared
  with the server's `now`. After a calendar change the Chair re-publishes them.
- **Pledge Card.** With Firebase enabled: step 0 *Sign in* (email → "Email me a
  sign-in link" → completes when the link is opened on the same device), then
  claim a seat (First Ballot) or load the existing claim; after sealing, *Submit
  commitment* writes it and shows the server-confirmed time; a status panel says
  whether the commitment on file matches the card sealed on this device; after
  the commit deadline, *Submit reveal*. With Firebase disabled or unreachable,
  the copy-and-paste blocks are the fallback: the delegate sends them to the
  Chair, who files them by hand (`scripts/32_ingest_pledge.mjs`).
- **Into git.** `scripts/33_pull_pledges.mjs --ballot=N` reads the commitments
  (any time) and the reveals (only after the reveal deadline; earlier it refuses)
  with unauthenticated GETs, keeps only roster-bound uids (others are logged and
  set aside), and writes `league/pledges/ballot-NN/<id>.commit.yml` / `.reveal.yml`
  through the same rules as a hand-filed block (`planIngest`), recording
  `source: firebase:<uid>` and the server timestamp (`server_at`). Idempotent.
  `resolve.yml` runs it before `30_resolve_ballot`. A reveal received before
  `commit_deadline` is rejected (it would leak the card); a commitment after the
  deadline is rejected, both by the rules and again on the way into git.
  **The last submission counts, whichever path it took:** an older submission
  never replaces a later one on file (`laterOnFile` in `32_ingest_pledge`). So
  when a delegate re-seals after their Firebase commitment and the Chair files
  the new block by hand, every later pull refuses the older Firebase record
  instead of reverting the file. Two Firebase records compare by server time to
  the millisecond; otherwise by civil minute, and on a tie between a Firebase
  record and a hand-filed block the file on disk stands. A matching reveal still
  always replaces a non-matching one, and never the other way round.
- **Trust in the Chair (stated, not enforced).** The Chair owns the Firebase
  project, and the console bypasses the rules: it can read every reveal during
  the reveal window and write a record with any `at`. The Chair also plays, so
  with console access they could read the other cards before deciding whether to
  reveal their own (a missing reveal is an empty card, so abstaining keeps the
  cash). Hand-delivered reveals give the Chair the same early sight. Owner-only
  reads protect delegates from **each other**, not from the Chair. The league
  accepts this as a trust assumption; to reduce it, the Chair submits their own
  reveal as soon as the reveal window opens and does not open the console's Data
  tab between the deadlines (`server_at` in git shows when each reveal landed),
  or a non-playing delegate owns the Firebase project.
- **Single-file Pledge Card.** `scripts/25_bundle_pledge.mjs` allows network calls
  only from `pledge/firebase.js`, and only to `identitytoolkit.googleapis.com`,
  `securetoken.googleapis.com` and the configured database host.
- GitHub Issue Forms remain for **results** (a nominee for The Roll Call, and
  a contest result for delegate dividends) and **appeals** only.

**Resolver** (`lib/auction.js`, pure; `resolveBallot({pool, cards, wealth, cfg, seed})`):

Tie-break seed = `sha256` of all commitment hashes sorted and concatenated, so no
single person controls it. Use the existing `seedFrom/makeRng` from `lib/draft.js`.

Pass 1, highest-bid-first second-price:
1. A bid is **valid** for delegate `m` on lot `x` if: `x` unsold; `m` holds fewer than
   `holdings.max`; `m` does not already hold this candidate; and
   `bid ≤ maxBid(m)` where
   `maxBid(m) = cash(m) − cheapestCompletion(m)` and `cheapestCompletion` is the
   minimum total reserve of unsold lots that would satisfy `m`'s remaining
   `party_min` and `holdings.min` requirements *after* winning `x` (reuse the
   bipartite matching in `lib/feasibility.js`).
   If `maxBid` would make the bid unaffordable, the bid is invalid **for this
   iteration only** (re-evaluated later as state changes).
2. Among all valid bids on all unsold lots, take the highest. Ties: earlier card
   rank first, then the seeded RNG.
3. Award that lot to that bidder at price
   `max(r_x, second-highest valid bid on x from a different delegate)`, rounded up
   to `bid_tick`. The winner never pays more than their bid.
4. Repeat until no valid bids remain.

Pass 2, minimum fill at reserve: for each delegate still below `holdings.min` or
`party_min` (in seeded order), award their highest-ranked **remaining card entry**
that is still unsold and affordable, at reserve. If none of their entries can be
used, they stay short. That is the delegate's choice, and the cash carries over.
No assignment is ever made to a candidate the delegate did not list.

Output `league/ballots/ballot-NN.yml`:
`meta {ballot, price_lock_sha256, seed, commit_hashes, resolved_at, dividends_in}` (`dividends_in`: the delegate dividend rows inside the opening wealth, §7a),
`managers [{id, wealth_in, spent, cash_left, card_status: revealed|missing|mismatch}]`,
`lots [{lot_id, candidate, party, reserve, p_lock, winner, price, second_bid, pass}]`,
plus an `audit` list explaining each award in one line ("m4 won D-ZZALPHA at ƒ21.0 =
second bid from m2; m4 bid ƒ24.5"). Sealed with `lib/locks.js`.

Premium `π = price − reserve ≥ 0`. Premiums are destroyed. They are the only money
sink in the economy.

---

## 6. Economy

For delegate `m` entering ballot `k` with wealth `W_m(k)`:
```
cash_m(k)   = W_m(k) − Σ price paid at ballot k
W_m(k+1)    = cash_m(k) × cash_carry_rate
              + Σ_{lots held} lot_contracts × P_c(k+1)
              + stipend
              + Σ delegate dividends credited at lock k+1   (§7a)
```
- `starting_wealth = 100` (raised from 60 by the Chair, 2026-11-30), `stipend = 5`, `cash_carry_rate = 1.0`. All three are
  provisional until the calibrator signs off (`scoring.yml meta.tuned: true`).
- Validator: `stipend ≥ 2 × (cheapest plausible reserve + bid_tick)` so nobody can be
  frozen out. Wealth can never fall below the stipend. Every row kind keeps it
  there by construction except a negative `dividend_adjustment`, which
  `scoreSeason` cuts back to the floor (§7a, *the wealth floor*).
- Dividends are paid in **cash**, even on stakes held to settlement, so they can
  be spent at the next auction.
- No percentage returns, no compounding of lot size. A lot's gain is bounded by
  `lot_contracts × (1 − p)`. A 0.1¢ → 0.3¢ noise jump is worth ƒ0.2, not "+200%".

**Ledger rows** (one row per component, so every number is auditable), ids
`bNN:<manager>:<candidate|_>:<kind>`:
- `mark` = `lot_contracts × (P_c(k+1) − p_lock(k))`
- `premium` = `−(price − reserve)` (recorded at ballot `k`, realised at `k+1`)
- `cash_carry` = `cash × (cash_carry_rate − 1)` (0 at the default)
- `stipend`
- `settlement` (§7)
- `dividend` and `dividend_adjustment` (§7a). One step can credit several
  contests for the same stake, so these ids carry the contest id as a
  discriminator: `bNN:<manager>:<candidate>:<kind>:<contest-id>`
  (`rowId`/`makeRow` take an optional `discriminator`).

Port `lib/ledger_a.js`'s `makeRow`, NA handling, `scoring_version` stamping and the
override replay. If `P_c(k+1)` is `NA` the `mark` row is `NA` with
`needs_adjudication`, and that delegate's wealth is `NA` until the Chair records a
ruling in `league/overrides.yml` (`set_value`, with a cited source). Overrides are
applied as inputs and survive recomputation (guardrail 4, unchanged, `target.week`
becomes `target.ballot`).

**Withdrawals:** no rule needed. The market drifts toward 0.1¢ and the lot is
valued there. The candidate drops below the floor and leaves later pools.

---

## 7. Endgame: party close and The Roll Call

- A party **closes** at the first lock where some candidate has
  `P ≥ presumptive_threshold` (0.90), or at that party's `last_ballot` in the
  calendar, whichever comes first. The ballot run at that lock is the party's
  **final ballot**: its lots are **held to settlement**, not cashed out at the
  next lock. After a party closes, `party_min` applies only to the open party.
  Final-ballot lots keep earning delegate dividends from every later contest of
  their party (§7a).
- **The Roll Call:** the Chair records each party's nominee in `league/results.yml`
  (Result form, citing a source) when the nominee is formally nominated and accepts.
  The nominee's lots pay `lot_contracts × 1.0`, every other candidate in that
  party pays 0 (port the "one winner implies siblings lost" logic from
  `lib/ledger_c.js`).
- Contest results recorded after the season's final lock are credited at The
  Roll Call (`scripts/31_roll_call.mjs`, `league/ledger/roll-call.yml`), §7a.
- **Final score** = cash + settled lots + all delegate dividends, after both
  parties settle. Dividends credited at a lock are already in that delegate's
  cash; the ones credited at The Roll Call are added there:
  `final.scores[m] = {cash, payouts, dividends_at_roll_call, dividends, score}`,
  where `score = cash + payouts + dividends_at_roll_call` (checked on every
  run) and `dividends` is the season total, shown for information: its
  lock-credited part is already inside `cash`. No stipend after the
  final ballot. Tiebreaks: smaller total premiums paid, then best single-ballot
  gain (which counts dividend rows), then seeded coin flip by manager id.

---

## 7a. Delegate dividends (primary and caucus results)

Decided by the Chair: **primary and caucus results score directly.** After each
contest, every stake on a candidate held over the contest's date is paid by the
pledged delegates that candidate won there; an **early contest** also pays the
**early-state bonus** (*The early-state bonus* below), folded into the same
dividend. Pure code in `lib/dividends.js` (calendar, arithmetic and
`contestLink`, which decides which contests are early) and `lib/economy.js`
(`dividendRows`, and the rows, floor and guard inside `scoreSeason`).

**Recording.** The Chair records each contest in `league/results.yml` under
`contests:`, next to `nominees:` (the *Record a contest result* Issue Form
renders the block; shape in `config/schema/results.schema.js`):

```yaml
contests:
  - id: dem-2028-zz-first-state      # slug, unique
    party: D
    label: "Democratic primary, First State (fictional)"
    date: 2028-03-07                  # civil day voting ended (ET)
    event: zz_first_state             # optional: its calendar.events id
    source: "State party release, 2028-03-08"
    revisions:                        # oldest first, by recorded_at
      - recorded_at: 2028-03-08T10:00 # ET civil: when the Chair recorded it
        recorded_by: the-chair
        contest_delegates: 200        # pledged delegates the contest awards
        delegates: { D-ZZALPHA: 120, D-ZZCHARLIE: 80 }
      - recorded_at: 2028-03-25T10:00
        recorded_by: the-chair
        contest_delegates: 200
        delegates: { D-ZZALPHA: 118, D-ZZCHARLIE: 82 }
        source: "Certified results, Secretary of State, 2028-03-24"
        note: two delegates re-allocated on certification
```

A revision is the whole allocation as its source reports it: a candidate it does
not list won no delegates there. Delegates won by anyone outside the league's
pool (uncommitted, unlisted candidates) are left out, or listed and paid to
nobody. Allocations change as states certify, so a contest is a list of
**revisions**; the latest revision credited by a lock is the one in force there.
`contests` is optional, so a results file written before dividends stays valid.
`event` (optional) links the contest to its `config/league.yml calendar.events`
entry; it belongs to the whole contest, not to a revision. `contest_delegates`
(optional on a revision, an integer ≥ 1) is the total pledged delegates the
contest awards, whoever won them; it is **required on every revision of an
early contest** (it splits the bonus) and shown on the site otherwise.

**Size.** `config/league.yml delegates` holds each party's pledged total
(`{D: {pledged: 3949, status: proposed}, R: {pledged: 2429, status: proposed}}`,
the 2024 figures, bound delegates for R, until the Chair confirms 2028's) and
`config/scoring.yml results.delegate_payout = 0.5`. Per contest `e` and lot on
candidate `c`:

```
dividend = roundFavors( lot_contracts × delegate_payout × delegates_c(e) / pledged(party) )
```

A candidate who swept every pledged delegate pays `lot_contracts ×
delegate_payout` = **ƒ50 per stake across the whole primary season**, half of
the Roll Call's ƒ100. The validator types `delegate_payout` as a probability (a
raw `50` is rejected) and warns if it exceeds `endgame.settlement_payout`.

**The early-state bonus** (decided by the Chair). By that formula a small early
state pays pennies (12 delegates of 3,949 pay ƒ0.15 a stake), so the early
contests, which shape the race, would barely register in the game. Each
**early** contest therefore also pays, per stake held over it,

```
early_component = roundFavors( lot_contracts × early_state_bonus × delegates_c(e) / contest_delegates(e) )
dividend        = delegate_component + early_component
```

where `delegate_component` is the dividend above (rounded on its own, so the two
components in a row's inputs always add up exactly to its value) and
`contest_delegates(e)` is the in-force revision's. `config/scoring.yml
results.early_state_bonus = 0.05`, typed as a proportion: sweeping every
delegate in one early contest pays `lot_contracts × early_state_bonus` = **ƒ5
per stake**, whatever the state's size. That it does not scale with size is by
design: the early states matter in the game because they matter in the race.
The validator warns if `early_state_bonus` exceeds `delegate_payout` (sweeping
one early contest would then pay more than sweeping the whole season). **Cap:
delegate dividends pay at most ƒ50 per stake across the season, plus ƒ5 for each
early contest swept.**

*Which contests are early.* `config/league.yml calendar.events` contest entries
take an optional `early: true`: the six Democratic early-window events
(`dem_south_carolina`, `dem_nevada`, `dem_new_hampshire`, `dem_new_mexico`,
`dem_michigan`, `dem_virginia`) and `gop_iowa`. Super Tuesday (party null) is
not early, and the schema rejects `early` on a non-contest event or on one whose
party is null. A recorded contest is early when its `event` names an event
marked early (`contestLink`, shared by the validator and the scorer so the two
always agree). A contest with no `event` gets no bonus. On a contest that is
not early the bonus is 0 and the dividend is exactly the delegate dividend.

*One pipeline.* The bonus is part of the same dividend value for that stake and
contest: the same `dividend` / `dividend_adjustment` rows, hold window,
crediting, revisions, adjustments, lock snapshot, sealed-ballot guard and wealth
floor. A revision that changes `contest_delegates` (or the delegates) changes
the value and writes an adjustment like any other change. A contest whose event
link, or whose **latest** revision's `contest_delegates`, breaks a rule
(*Validation* below) is a scoring error and is left out, never paid without its
bonus.

*A broken revision a lock has sealed* is fixed by appending a corrected
revision, never by editing it (the append-only rule below). The rules on
`contest_delegates` therefore bind only the latest revision: an earlier
revision of an early contest that lacks `contest_delegates`, or hands out more
delegates than it, is a warning and is **withheld**: while it is in force its
rows pay the delegate component only (`early_component` 0, and the row's inputs
carry `early_withheld`, the reason), and the corrected revision credits the
missing bonus as an ordinary `dividend_adjustment`. Off an early contest
`contest_delegates` only shows, so an earlier overflow withholds nothing. So a
lock that seals a broken record never stops the season for good: scoring stops
on the error, the Chair appends the fix, and scoring resumes.
`scripts/10_price_lock.mjs` runs the contest checks on what it seals and prints
any error loudly (a GitHub annotation in the ballot workflow, after a
non-blocking `npm run validate` step), but seals anyway: a lock never misses its
time.

**Who is paid.** The delegate holding a lot on `c` whose **hold window** contains
the contest date (civil dates only; the time of day never matters here). The
holdings are the ballot records' lots, the same stakes the ledger marks; there is
no second notion of holdings (`holdingBallot`).

| Contest date `d` (party `p`) | Paid to |
|---|---|
| `d ≤ lock_date(1)` | nobody (a validation warning) |
| `lock_date(k) < d ≤ lock_date(k+1)`, `k` before `p`'s final ballot | the lots bought at ballot `k` |
| `d > lock_date(final(p))` | `p`'s final-ballot lots (held to settlement, §7) |

A contest **on** a lock day belongs to the window ending that day: locks are
23:59:59 ET, after the polls close. Each lot is paid separately
(`lot_contracts` per lot), so a candidate with two lots pays two delegates. A
candidate nobody holds pays nobody (the summary lists it as `unheld`).

**When credited (forward only).** A revision is credited in the ledger of the
first ballot lock `L` whose lock moment (`price_lock`: 23:59 on a date-only
lock, the exact time on a timed one) is at or after its `recorded_at` **and
whose sealed price lock saw it**, and never before lock `k+1` for the lots of
ballot `k`. `scripts/10_price_lock.mjs` seals every revision in
`league/results.yml` at the moment of the lock into the lock record
(`meta.contest_revisions`: contest, revision index, `recorded_at`, delegates,
the contest's `event` and the revision's `contest_delegates`, null when absent).
So a result committed after a lock is credited at the next lock whatever its
`recorded_at` says, and ledger `L` changes only through inputs sealed at lock
`L` (plus rulings). A lock record without the field (written before it
existed, or a test fixture) is judged by `recorded_at` alone. A credit after the **season's**
final lock (the later of the two parties' final ballots) lands at The Roll Call
(`league/ledger/roll-call.yml`). A credit after one party's final lock but
before the other's lands in an ordinary ballot ledger, paid to that party's
final-ballot holders. When several revisions of a contest are credited at the
same lock, only the latest of them is in force there.

- The first non-zero credit for a lot and a contest is a **`dividend`** row; each
  later revision writes a **`dividend_adjustment`** row worth (new value − value
  already credited). An earlier ballot is never rewritten. A row worth exactly 0
  is not written (a candidate who won nothing; a revision that did not change
  this lot's value).
- Ids: `bNN:<manager>:<candidate>:<kind>:<contest-id>`, e.g.
  `b10:m3:D-ZZALPHA:dividend_adjustment:dem-2028-zz-first-state`. `ballot` is
  the crediting step, `lot_ballot` the ballot whose stake was paid. `inputs`
  record `contest, contest_date, party, revision, recorded_at, delegates_won,
  pledged, delegate_payout, lot_contracts, event, early, contest_delegates,
  early_state_bonus` (0 when not early), `delegate_component, early_component,
  lot_id, lot_ballot, value` (the new total for this stake and contest,
  `delegate_component + early_component`), `credited_before` and `source`, plus
  `early_withheld` (why `early_component` is 0) on a withheld revision's rows only.
- The rows count toward the receiving delegate's wealth at `L` exactly like
  `mark` and `stipend` rows. Because the season is recomputed from scratch
  every run, every credit lands on the same step with the same value.
- **The wealth floor.** A negative `dividend_adjustment` (a clawback after the
  dividend was spent) is cut back so that liquid wealth (net worth at The Roll
  Call) stays at or above `economy.stipend`; already below it, the adjustment is
  cut to 0. The row records `uncapped`, `wealth_floor` and `forgiven`. The
  forgiven part is not carried forward: a later revision is measured against
  what was actually credited. Skipped while wealth is `NA` or the row has a
  ruling.

**Revisions are append-only.** A revision a sealed lock saw must read exactly
as the lock's `meta.contest_revisions` recorded it (`recorded_at`, delegates,
`contest_delegates` and its contest's `event`; a zero entry added or dropped is
no change). Editing it, deleting it or deleting its contest is a scoring error
naming the contest, revision and lock: restore it and record the correction as
a new revision. The `event` link belongs to the whole contest, so a new
revision cannot change it: adding, changing or removing it after a lock saw the
contest is an error whose only remedy is to restore it as the lock saw it.
Rulings cannot target dividend rows, so a bonus missed (or paid in error)
through a link is made good only by a `manual_award` ruling in
`league/overrides.yml`, outside the contest. A lock
entry written before the early-state bonus has no `event` or
`contest_delegates` key and is compared on `recorded_at` and delegates only.
The `early` flag itself is config, not snapshotted: flipping it after a credit
is caught by the sealed-ballot guard below, not by this check.

**The sealed-ballot guard** (the backstop). Past auctions are sealed (§5), so a
credit must never change the wealth a resolved ballot was run with.
`scripts/30_resolve_ballot.mjs` copies ledger `L`'s dividend rows into the
sealed record as `meta.dividends_in` (`id, manager, contest, revision,
recorded_at, value`, and `uncapped` when the floor cut it), and scoring errors
on any dividend row at `L` that is new, gone or changed in amount against it,
naming that row's own contest and revision. A record without the field (written
before it existed, or a fixture) falls back to the `wealth_in` gap, attributed
per step: the change in step `L`'s own rows since the auction is
`cash_carry_rate × gap(L−1) − gap(L)` (gap = `wealth_in` − ledger wealth), so a
gap carried forward from an earlier ruling is never blamed on an honest
contest at `L`. A change at `L` for a delegate a dividend at `L` touches
(including one whose stake a revision took to 0, which writes no row) is an
error with no ruling at `L` to explain it, and a warning with one. A
`wealth_in` mismatch from rulings alone stays the existing warning, so a
routine ruling never blocks scoring.

**Before sealing a ballot**, `scripts/30_resolve_ballot.mjs` recomputes the
season through lock `NN` and refuses to resolve when it has errors or its
wealth differs from `league/ledger/ballot-NN.yml` (`ledgerDrift`): an auction
never runs on a stale budget, and a sealed record never fails the guard
right after it is pushed.

**A contest decided while a ballot is bid.** A contest dated after ballot
`k`'s lock but on or before its commit deadline (a Saturday contest after a
Friday lock) still pays ballot `k`'s stakes, but its result is public while
ballot `k` is bid, at a reserve that ignores it. The validator warns on such a
scheduled (`calendar.events`) or recorded contest, and the Pledge Card marks it
"already decided"; the Chair avoids lock weekends with contests on them.

**Validation** (`contestChecks`, run by `npm run validate` and again by the
scorer). Errors: duplicate ids; a candidate id from the other party; revisions
not strictly ordered by `recorded_at`; a revision recorded before the contest
date; a party's latest revisions handing out more than its pledged total; no
pledged total for the party; a revision a lock saw that has since been edited
or deleted (scoring); an `event` that is not in `calendar.events`, is not a
contest, is the other party's (a party-null event matches either), or whose
`date..date_end` does not contain the record's date; a revision of an early
contest whose latest revision has no `contest_delegates`; a latest revision whose
delegates add up to more than its `contest_delegates` (on an earlier revision
both are warnings: see *A broken revision a lock has sealed*); two contests
linking one `event` that is early or belongs to one party (one calendar event
is one contest, and an early one pays its bonus once: a copied `event:` line;
a party-null event such as Super Tuesday is shared). Warnings: a contest dated
on or before the First Ballot's lock pays nobody; an `event` whose date is null
or `tbd` (nothing to check against; louder for an early event, which then pays
its bonus on a date the calendar cannot check); a record with no `event` dated
on an early event of its own party, or dated on no scheduled contest of its
party while an early event of its party has no date yet (the Chair probably
forgot to link it, so it pays no bonus; link it before a lock seals it); and the
plausibility checks (`config/scoring.yml
results.plausibility`), which catch the typos that would otherwise pay, or
fail to pay, silently once a lock seals them: a delegate id in no price lock or
ballot record (also warned by the scorer); a contest dated on no scheduled
contest of its party in `calendar.events` (a year typo); a revision recorded
more than `max_record_lag_days` after the contest or the previous revision; a
revision handing out more than `max_contest_share` of the party's pledged
delegates, or whose `contest_delegates` is more than that share (no single
contest awards that many, so it is a typo; `max_contest_share` stays a share of
the party total and is unrelated to the bonus, which uses `contest_delegates`
only as its divisor); two contests of one party on one day; a contest decided
between a lock and its commit deadline.

**Corrections** are new revisions, never edits of an old one and never a ruling
(`league/overrides.yml` does not target dividend rows; an appeal on a dividend
row is answered with a new revision, and only a lost event link needs a
`manual_award`). A new revision is credited at the next
lock that sees it, which is what keeps every past ballot intact.

**Elsewhere.** A lot's `net` (Kingmaker, Dark Horse) is gain + dividends −
premium; best single-ballot gain counts dividend rows; `generated/state.js`
carries `managers[].dividends` and `dividends = {totals, contests}` for the
site; each contest there carries `event`, `early` and `contest_delegates`, and
each payout its `delegate_component` and `early_component` (from its latest
row, so they split the value in force). For the Pledge Card,
`scheduledContests` flags each scheduled contest in a stake's hold window as
`early`, and `earlySweepPayout` gives the bonus for a sweep. Contest
results are recorded facts, not news (§9).

---

## 8. Calendar

`config/league.yml calendar.ballots` is an explicit list. Each entry has
`{label, price_lock, commit_deadline, reveal_deadline, status: proposed|confirmed}`
and optional `parties: [D, R]` (to mark a party's last ballot). Contest dates go
under `calendar.events`, each with a `status`. A rogue New Hampshire or Iowa date is a
config edit, not a code change. `calendar.events` is the **schedule** only and
never scores; a contest scores once the Chair records its **result** (the
pledged delegates each candidate won, with a cited source) under `contests:` in
`league/results.yml` (§7a). The two are kept apart on purpose: a scheduled date
can move, a recorded result is a fact with a source. Which stakes a result pays
is decided by its recorded `date` against the lock dates here (§7a, *Who is
paid*), so moving a ballot's lock moves the hold windows with it. The one
event field that bears on scoring is `early: true` on a contest event (never
one with party null): a recorded result linked to it by `event` also pays the
early-state bonus (§7a). `buildEvents` carries it as `early`.
`lib/calendar.js` keeps its civil-date primitives and
gains `buildBallots(calendarCfg)` → ordered ballots with derived windows, plus
`currentBallot(ballots, nowCivil)`. Lock times are computed from civil ET time, not
from cron.

Default schedule (all `status: proposed`; locks on Fridays):

| Ballot | Price lock | Why there |
|---|---|---|
| 1 | 2026-12-11 | Season opener, before Newsom's announced early-January decision |
| 2 | 2027-02-12 | After year-end FEC reports (Jan 31) |
| 3 | 2027-04-23 | After Q1 FEC (Apr 15) |
| 4 | 2027-07-23 | After Q2 FEC (Jul 15); around the likely first debates |
| 5 | 2027-10-22 | After Q3 FEC (Oct 15); first dropouts |
| 6 | 2028-01-07 | Before GOP Iowa (Jan, date TBD) and Dem South Carolina (Jan 22) |
| 7 | 2028-02-04 | After IA (R), SC (D) and NV (D, Feb 1) |
| 8 | 2028-03-03 | Super Tuesday eve (Mar 7) |
| 9 | 2028-03-24 | After the March contests |
| 10 | 2028-05-19 | Last scheduled ballot for both parties |
| Roll Call | after each convention | DNC Aug 7–10 2028; RNC Houston, dates TBD |

Known events (status in brackets): Dem SC 2028-01-22, NV 02-01, NH 02-08, NM 02-15,
MI 02-22, VA 02-29 [confirmed by DNC vote 2026-08-15]; GOP Iowa first, date TBD
[order confirmed]; Super Tuesday 2028-03-07 [date confirmed, states proposed];
DNC convention 2028-08-07 to 08-10 [confirmed, city TBD]; RNC convention Houston
[city confirmed, dates TBD].

---

## 9. The news layer (never scores)

The market already prices the news, so scoring it would count it twice and bring
back LLM-judgement appeals. News is context.

**Contest results are not news.** The pledged delegates a candidate won at a
primary or caucus are a **recorded fact**, entered by the Chair with a cited
source, like a Roll Call nominee. They score as delegate dividends (§7a) and
never pass through this layer: nothing here (The Wire, tags, badges, attention,
"why did it move?", The Floor Report) creates, changes or delays a dividend, and
`news.scored` stays `false`. A story *about* a contest is news like any other
and is tagged, not scored.

- **The Wire.** One GDELT DOC 2.0 `artlist` query per pooled candidate (about 30, not
  the full ~140): name AND (2028 OR president OR presidential OR primary), with
  per-candidate overrides in `league/aliases.yml`. At least 5 seconds between
  requests. Accumulate daily (GDELT caps a query at 75 records) into
  `league/news/YYYY-MM.yml`. Collapse republications with `lib/cluster.js`. Rank by
  outlet count. GDELT attribution and link are required on every page that shows it.
- **Tags, not points.** `lib/classify.js` is re-prompted to tag each cluster with
  one of `news.tags` (launch, exploratory, endorsement, poll, fundraising, debate,
  early_state_travel, staff, legal, withdrawal, other) and to say whether the story
  is actually about the 2028 race. Keyword fallback when there is no API key. The
  existing factual-about-real-people guardrail stays in the system prompt.
- **Badges** from FEC (`FEC_API_KEY`, verified source): *Declared* (Form 2 statement
  of candidacy for a mapped candidate) and *Out* (termination). Mapping to FEC
  candidate ids lives in `league/aliases.yml`.
- **Attention.** Wikipedia pageviews (daily, one call per candidate, descriptive
  User-Agent, no personal details), shown as a sparkline. Flavour only. Source
  starts as `needs_verification` until a human reads the Wikimedia API policy;
  fixtures until then.
- **"Why did it move?"** For any held candidate whose display mark moved by at least
  `why_moved_threshold` (0.03) in 7 days, show the top three clusters from that week,
  labelled as context, not cause.
- **The Floor Report.** Weekly, written by `20_write_briefing` re-keyed by ballot
  window. Gossip about the delegates' decisions (overbidding, hoarding cash,
  missed reveals). Every figure cites a ledger or ballot row id; generalise the
  citation validator from `points` to `value`. No API key or failed validation →
  no report that week, nothing else affected.

---

## 10. Guardrails (all ten carry over; changes noted)

1. **No hardcoded race facts.** Candidates, prices and results arrive through
   ingesters or Chair-confirmed `league/` files. New scanner: candidate-id patterns
   (`\b[DR]-[A-Z]{3,}\b`, except the fixture prefix `ZZ`) and percent-like literals are
   banned in `lib/`, hand-written `config/*.yml` and site/browser code. Fixtures
   use fictional names with the reserved `ZZ` prefix (`D-ZZALPHA`).
2. **Never fabricate data.** `NA` plus a logged gap. Unchanged.
3. **All numbers in config.** `config/scoring.yml` keeps its filename and gains
   `market`, `pool`, `auction`, `economy`, `endgame`, `news`, `briefing`,
   `calibration` blocks. The `// literal-ok:` rule is unchanged.
4. **Overrides survive recomputation.** Unchanged, keyed by ballot.
5. **Write-once records.** `lib/locks.js` parametrised. Every
   `league/prices/ballot-NN.yml` and `league/ballots/ballot-NN.yml` has a `.sha256`
   sidecar, and the test loops over all of them.
6. **ToS before scrapers.** Registry unchanged. Polymarket `verified` (Chair sign-off
   above), PredictIt `needs_verification`, Kalshi `blocked`, GDELT `verified`, FEC
   `verified`, Wikipedia pageviews `needs_verification`.
7. **Ask before paid dependencies or accounts.** Unchanged as a rule. **Firebase**
   (Auth email link + Realtime Database, free Spark plan) was approved by the
   Chair on 2026-11-30 for identity and pledge transport only (§5). Nothing else
   account-based without asking.
8. **Factual about real people.** Unchanged.
9. **Pure, unit-tested scoring.** Unchanged.
10. **Generated rulebook.** `docs/rulebook.md` is rendered from config, including a
    worked example computed from the configured numbers.

---

## 11. What is dropped from the Bartlet Cup

Blocs (`config/blocs.yml`, `lib/blocs.js`), ratings and raters, the Wikipedia ratings
and races ingesters, `lib/states.js`, Ledger B news *scoring*, Ledger C election-night
settlement and props, head-to-head matchups, playoffs, weekly lineups, waivers,
transactions, the snake draft and its live room, the Situation Room. Keep a generic
helper only where a new module imports it.

## 12. Out of scope for v1

Trades between delegates, side wagers, props, live multi-device bidding, keepers.
Leave config room to add them later, but do not build them.
