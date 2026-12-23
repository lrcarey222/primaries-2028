# Superdelegates — design spec

A private fantasy league for the **2028 US presidential nominations** (both parties),
run like a season-long fantasy football league. 6–8 teams (planned around 8) each buy a
roster of up to eight candidates (at least one Democrat and one Republican) in a
pre-season **nomination auction** with a $100 budget, keep it all season, and score
the weekly moves of each candidate's Polymarket nomination price, plus delegate
dividends from the primaries and caucuses, plus a weekly head-to-head bonus. Free
agents are added through blind FAAB waivers, paid with the draft money a team did not
spend; teams can trade. Virtual points only: nothing here is money and nothing here
is a forecast.

This file is the source of truth for the build. Where it conflicts with any other
document, this file wins. Every number below is a **default that lives in config**
(guardrail 3), never in code; §21 lists the config keys.

## Decisions

| Date | Question | Decision |
|---|---|---|
| 2026-11-29 | Repo | `primaries-2028`, cloned from the midterms league with history (inherited). The midterms repo stays frozen. |
| 2026-11-29 | Price source | **Polymarket** public API (automated); **PredictIt** public feed as a cross-check. Kalshi stays `blocked` (Developer Agreement §3, §3.1, §6.4). |
| 2026-11-29 | Polymarket ToS | A private, non-commercial friends' league is neither a "Capital Market Client" nor a "market data distributor" under Polymarket ToS §4.2. Status `verified`. |
| 2026-11-29 | Name | **Superdelegates** |
| 2026-11-30 | Identity and transport | **Firebase** (Auth email-link sign-in + Realtime Database), approved under guardrail 7. Git stays the source of truth (§15). |
| Chair | Primary results | **Delegate dividends** and the **early-state bonus** (§11). Contest results are recorded facts, not news (§17). |
| **2026-12-04** | **Format** | **Replaced the redraft auction format** (ten sealed-bid "ballots", Favors, Pledge Cards, commit–reveal) with a **regular fantasy league**: one **snake draft** before the season; **rosters persist**; **points = 100 × the weekly change in the Polymarket reference price**; **FAAB waivers** and **trades** every week; **season total points** decide the champion, plus **weekly head-to-head bonuses**; delegate dividends and the early-state bonus stay, re-pointed at rosters. Players found the auction too hard to follow. |
| 2026-12-04 | Draft | **Snake**, run live on a call; the Chair records the picks. *Superseded 2026-12-07 by the auction draft.* |
| 2026-12-04 | Dividends | **Kept**, as bonus points. |
| 2026-12-04 | Start | **The new year**: draft before the first weekly lock, Friday **2027-01-08**; week 1 scores at the 2027-01-15 lock. |
| 2026-12-05 | Calibration | `h2h.win_bonus` **2.6** (was 2.4), from the calibrator's sweep with waivers and trades (§10). `pool.pool_floor` **0.0025** (was 0.01), proposed: at 0.01 the 2026-12-01 field could not fill 8 Republican pairs (§4). *Superseded the same day by the 4-slot decision below: the pool-wide floor is gone.* |
| **2026-12-05** | **Roster slots** | **Four slots: one D, one R, two FLEX** (was D × 2, R × 2, FLEX). A **D or R slot** (a *party slot*) takes a candidate of its party whose reference price is **at least `pool.party_slot_floor` (1%) at the lock where they enter it**; a **FLEX** slot takes any candidate of either party with a real Polymarket market that passes the market-quality checks, with **no price floor**. The rule is checked **only when a candidate enters a slot** (draft pick, waiver add, trade arrival, slot swap): a party-slot holder who later falls below 1% keeps the slot. Every roster entry carries its slot; a draft pick names its slot; a waiver add takes the dropped candidate's slot; a trade's arrivals take the departing candidates' slots by an assignment found automatically; a team may file **slot swaps**, run after trades and waivers. The **pool-wide price floor is removed**: the free-agent pool is every candidate passing the quality checks. **`teams.max` 11**: on the 2026-11-30 field 16 Democrats and 11 Republicans were at or above 1%, so the R slot caps the league (§4). **House rule**: do not trade on Polymarket to move your own candidates' prices (§7). `h2h.win_bonus` is recalibrated for 4-slot rosters by the calibrator (§10, §19). *Superseded 2026-12-07: the slots, the party-slot floor, slot swaps and `teams.max` 11 are gone.* |
| 2026-12-05 | Calibration (4-slot) | `h2h.win_bonus` **stays 2.6** after the 4-slot sweep (§10: 0.181 / 0.196 / 0.207 at 4 / 8 / 11 teams). Full re-run at 8 teams (2,000 seasons, seed `superdelegates-calibration`, 0 unplayable): h2h_share_of_spread 0.196 PASS (0.15–0.25); dividend_share_of_spread 0.349 PASS (max 0.35, 0.001 inside); early_bonus_share_of_spread 0.112 PASS (0.02–0.15); draft_slot_fairness 0.023 PASS (max 0.04); last_at_midseason_wins 0.045 PASS (min 0.02); leader_at_midseason_wins 0.368 PASS (max 0.50); **idle_team_win_share 0.153 FAIL** (max 0.08); **supply_failure_share_at_max_teams 0.081 FAIL at 11 teams** (max 0.02; 0.018 at 8). `meta.tuned` stays false. **Open for the Chair:** keep `teams.max` 11 (the draft-pool lock refuses to seal on a thin field), lower it toward 8, or lower `pool.party_slot_floor`; and whether to accept the idle-team band or move the waiver economy (`waivers.faab_budget`). *Answered 2026-12-07 by the auction decision below.* |
| **2026-12-07** | **Auction draft, slot-free rosters** | From a strategy simulation (five draft strategies, two kinds of room, 6 / 8 / 10 teams; §19): the **snake draft and the roster slots are replaced by a nomination auction**. Every team has **$100** (`draft.budget`). The Chair runs a live **nomination auction** on the auction board; the nomination order **snakes** (1..M, M..1, …); open ascending whole-dollar bids, highest wins (the first to bid an amount wins a tie). A candidate's **minimum bid** is `max($1, ceil(P × budget))` on the lock's reference price (`draft.min_bid_floor` $1). **Rosters hold up to 8 candidates** (`roster.max`), **no slots, no FLEX, no slot swaps, no party-slot floor**; the only composition rule is **at least one Democrat and one Republican at all times** (`roster.min_per_party` 1), protected in the draft by a **reserve** on each team's maximum bid. **Unspent draft money is the season's FAAB** (no separate grant). A **waiver claim must bid at least the add's minimum bid at the lock that processes it**; a full roster must name a drop. **Trades** need not be even, as long as both rosters stay within 8 and keep each party. **Eligibility** is the market-quality checks alone (no price floor). **6–8 teams** (`teams.min` 6, `teams.max` 8): at 10 teams buying the favourites cheaply won 0.30 of seasons against a fair 0.20; 4 and 5 teams were not tested. A neutral **draft-sheet note** goes on the board and in the rulebook (`draft.note`). Calibration: `idle_team_win_share` becomes "below 1/teams" (`max_ratio_to_fair` 1.0; the study measured 0.107–0.118 per idle team at 8 teams against a fair 0.125, where the snake format gave 0.153); `draft_slot_fairness` becomes **nomination-seat fairness**; a **strategy worst-gap** metric (STARS, DEPTH, BALANCED, HEDGER, IDLE) is reported; `h2h.win_bonus` **stays 2.6** (the study's H2H share of spread: 0.17 / 0.18 / 0.19 at 6 / 8 / 10 teams, inside 0.15–0.25). Dates unchanged. |
| **2026-12-08** | **Calibration (auction)** | `npm run calibrate -- --teams=8` (2,000 seasons, favourites contested and ignored): every pass/fail target passed; **`meta.tuned` set true**. `h2h.win_bonus` **stays 2.6** (H2H share of spread 0.190 at 8 teams, inside 0.15–0.25); `idle_team_win_share` 0.100 / 0.091 against a fair 0.125; `nomination_seat_fairness` 0.008 / 0.010 (band ≤ 0.04, carried over from `draft_slot_fairness`, awaiting the Chair's confirmation); `strategy_worst_gap` 0.040 / 0.111, reported (§19). **Open:** 6 and 7 teams (and 4–5, outside `teams.min`) not yet run on the auction format. *Measured at a minimum bid of 100% of the price and in the old points units; re-run the same day under the Chair's 75% / ×100 decision (the Calibration re-run row below).* |
| **2026-12-08** | **Draft and waiver fixes from review** | (1) The draft **set-aside counts league-wide demand**: with `W` places of a party still wanted by the teams lacking it, a team keeps back the dearest of that party's `W` cheapest minimum bids, not just the cheapest (§5); the old rule let a run of legal sales leave a team unable to buy a party. (2) The **opening bid is the nominator's own bid**: another team buys only by bidding more than it. (3) The draft is **replayed under the rules the draft-pool lock sealed** (`draft_budget`, `min_bid_floor`, `roster_max`, `min_per_party` in `meta.recipe`), with any config drift reported by name. (4) **My Team warns, never refuses,** a claim below the last lock's minimum bid or with no drop at a full roster: the lock that runs it decides (§8). |
| **2026-12-08** | **Minimum bid 75%, FAAB-only trade sides, points ×100** | Three decisions by the Chair. (1) **The minimum bid is 75% of the price in dollars**: `max(draft.min_bid_floor, ceil(draft.min_bid_fraction × P × draft.budget))` with the new `draft.min_bid_fraction` **0.75** (above 0, at most 1), computed in whole price-grid ticks so 0.200 is exactly **$15** (0.216 → $17, 0.004 → $1). One function (`lib/auction_draft.js minBid`) for the draft and every waiver claim; the draft-pool lock seals the fraction in `meta.recipe` (`min_bid_fraction`) and the draft replays with the sealed value, reporting drift (§4, §5, §8). (2) **A trade side may give FAAB only**: a candidate one way, dollars the other. At least one candidate moves in total, and a side that gives no candidate gives at least $1; dollars for dollars is not a trade (`lib/trades.js sideProblem`; §9). Every other trade rule stands. (3) **Points ×100, whole points**: `points.scale` 100 → **10,000**, `points.precision` 0.1 → **1**, so a 0.3-point move in the price (0.200 → 0.203) earns **30 points**. Every points-denominated number moved with it so the balance is unchanged (dividend components now round to whole points, 10× finer than before; see §11): `h2h.win_bonus` 2.6 → **260** (tie 130 each); dividends and the early-state bonus already multiply by `points.scale` (a season sweep 5,000, an early sweep 500); settlement moves too. Spread-share calibration targets are scale-free and unchanged. FAAB stays whole dollars (§7, §10, §11, §12). |
| **2026-12-08** | **Calibration re-run (75% minimum bid, points ×100)** | `npm run calibrate` re-run after the decision above (2,000 seasons each, every season complete): 8 teams with the favourites contested and ignored, and **6 teams contested (now run)**. The simulators draft and claim at `draft.min_bid_fraction` 0.75 through the one `minBid` and score in whole points. **Every pass/fail target passed in all three runs**, so **`h2h.win_bonus` stays 260** and **`meta.tuned` stays true**. 8 teams (contested / ignored): `h2h_share_of_spread` 0.191 / 0.190; `dividend_share_of_spread` 0.329 / 0.332; `early_bonus_share_of_spread` 0.108 / 0.108; `idle_team_win_share` 0.104 / 0.088 (fair 0.125); `nomination_seat_fairness` 0.013 / 0.015; `last_at_midseason_wins` 0.030 / 0.031; `leader_at_midseason_wins` 0.359 / 0.367; `strategy_worst_gap` 0.054 / 0.101, reported. 6 teams contested: 0.181 / 0.328 / 0.109; idle 0.138 (ceiling 0.167); seat fairness 0.009; last at mid-season 0.046; leader 0.406; worst gap 0.034. H2H sweep 200 / 220 / 240 / **260** / 280 / 300: 0.152 / 0.166 / 0.178 / **0.191** / 0.203 / 0.215 at 8 contested; 0.145 (below the band) / 0.157 / 0.169 / **0.181** / 0.193 / 0.204 at 6. For the Chair: in the ignored room the hedger now wins 0.301 of seasons on 0.20 of the seats (stars was the outlier before, 0.311); the gap is reported, not pass/fail. 7 teams not run (§10, §19). |

---

## 1. Theme and vocabulary

Plain fantasy-sports words, Convention dressing. Humour targets the managers'
decisions, never real candidates; real-world events are described factually and
neutrally (guardrail 8).

| Concept | In code | On the site and in the rules |
|---|---|---|
| League | `league` | **Superdelegates** |
| A player's side | `team` (id `m1`, `m2`, … any `TEAM_ID`) | a **team** |
| The person running a team | — | a **manager** |
| Commissioner | `commissioner` | **the Chair** |
| The pre-season selection | `draft` (`lib/auction_draft.js`) | the **draft** (a nomination **auction**) |
| Draft money | `draft.budget` (whole dollars) | the **budget**, written `$` (e.g. `$100`) |
| Putting a candidate up for auction | `nomination` (the team: `nominator`) | a **nomination** |
| A candidate sold in the draft | `sale` (`{candidate, team, price}`) | a **sale** |
| The least a team may bid for a candidate | `min_bid` | the **minimum bid** |
| The most a team may bid now | `maxBid` (cash less the reserve) | the **maximum bid** |
| A team's candidates | `roster` (up to `roster.max`) | the **roster** |
| An unrostered eligible candidate | `free agent` | a **free agent** |
| Adding a free agent | `claim` (a waiver claim) | a **waiver claim** |
| Waiver budget | `faab` (whole dollars: the unspent draft money) | **FAAB**, written `$` (e.g. `$14`) |
| Candidates exchanged between teams | `trade` | a **trade** |
| Friday-to-Friday scoring period | `week` (index `k`, file tag `week-NN`) | **Week 1**, **Week 2**, … |
| The Friday price fix | `lock` (lock `k` ends week `k`) | the **weekly lock** |
| Score | `points` | **points**, whole numbers (e.g. `+340`, `+1,230`) |
| Weekly pairing | `matchup` | a **matchup** |
| Standings + price board | — | **The Floor** |
| Per-candidate news feed | — | **The Wire** |
| Weekly manager-gossip sheet | `briefing` | **The Floor Report** |
| A primary or caucus, with its recorded result | `contest` | a **contest** |
| Points for pledged delegates won | `dividend`, `dividend_adjustment` | **delegate dividends** |
| Extra dividend on an early contest | `early_component` | **early-state bonus** |
| A party's end-of-season price fix | `settlement` | **settlement** |
| Season trophy | — | **The Gavel** |
| The browser app for claims and trades | `team/` | **My Team** |

The redraft vocabulary is retired from rules, site, browser app, config comments and
code: **Favors (ƒ), Pledge Card, ballot, stake, lot, reserve, premium, stipend, wealth,
commit/reveal, Roll Call** (as a payout), **delegate** (meaning a manager). History notes
in `docs/` may mention them as replaced. The midterms vocabulary stays retired (the
guardrails test). "Delegate" survives only in its real meaning: a pledged convention
delegate (delegate dividends).

**Look: the Convention theme** (unchanged). The site and My Team share one red, white
and blue theme, `site/theme.css` (one token set; the site loads it before
`site/site.css`, My Team before `team/styles.css`, and both single-file bundles inline
it). White paper, Old Glory Blue `#0A3161` and Old Glory Red `#B31942`, bunting along the
masthead, ★ as section ornaments, delegation placards (white card, coloured top band,
bold condensed uppercase label) for party chips and status badges; a party
placard always shows its D or R, never colour alone. System fonts only. Light by
default; dark (deep navy, white text, red accents) follows `prefers-color-scheme`. WCAG
AA in both (`tests/unit/theme.test.mjs`). The REHEARSAL and DEMO banners stay off-theme
(caution yellow, hazard stripes).

---

## 2. The season at a glance

```
pool lock ─ auction (live call) ─ lock 0 ─ week 1 ─ lock 1 ─ week 2 ─ lock 2 ─ … ─ settlement ─ season over
2027-01-01   by 2027-01-07      01-08            01-15            01-22
```

- **Lock `k`** is Friday 23:59:59 America/New_York (§13). Lock 0 (2027-01-08) fixes the
  opening prices; it scores nothing.
- **Week `k`** (k ≥ 1) is the half-open interval **(lock `k−1`, lock `k`]**: from just
  after one Friday's lock to the end of the next Friday. On civil dates: a date `d` is in
  week `k` when `lock_date(k−1) < d ≤ lock_date(k)`. Week 1 is (2027-01-08, 2027-01-15].
- **Rosters for week `k`** are fixed at lock `k−1`: the draft for week 1, and for week
  `k+1` the week-`k` rosters after lock `k`'s trades and waivers.

### The weekly cycle (week `k`, ending at lock `k`)

| When (ET) | What |
|---|---|
| Sat 00:00, just after lock `k−1` | Week `k` starts with its rosters fixed. The **claim window** for lock `k` opens: teams submit waiver claims (blind, in one claim list) and propose / accept trades. |
| any time before Fri 21:00 | Claims may be changed or withdrawn; the last version counts. Trade offers may be withdrawn until accepted. The Chair may veto an accepted trade (collusion only) up to the lock. |
| **Fri 21:00 — claim deadline** | Claims freeze. A trade not accepted by now lapses. Claims become readable by everyone. |
| **Fri 23:59:59 — lock `k`** | Each candidate's reference price `P_k` is fixed (§3). Settlement prices apply to a party whose nominee the lock saw (§12). |
| The weekly run (Saturday early hours, GitHub Actions) | In order: **(1)** seal the price lock `league/prices/week-NN.yml` (it needs nothing from Firebase, so nothing there can delay it), then pull lock `k`'s claims and trades from Firebase into git; **(2)** score week `k` — moves for the week-`k` rosters, delegate dividends credited at lock `k`, head-to-head bonuses — into `league/ledger/week-NN.yml`, with standings; **(3)** process **trades first, then waivers**, into the sealed `league/transactions/week-NN.yml`; **(4)** write the week-`k+1` rosters and FAAB balances `league/rosters/week-(NN+1).yml`; **(5)** regenerate the browser state and the site. |

Step (3) uses the standings **published after week `k−1`** for its waiver tiebreak
(§8), the standings every manager could see when they bid, so the order of (2) and (3)
never changes an outcome; it is sealed into the transaction record.

The claim window opens at the lock moment, a little before the weekly run publishes the
new rosters (Saturday early hours). A claim or offer made against the old rosters is
simply judged at processing, like any other (a `drop` traded away fails `drop_gone`); My
Team shows when the rosters it displays were last updated.

Nothing between locks affects scoring. A daily job refreshes display-only marks (a
"live" projection of this week's points), the PredictIt cross-check and The Wire.

---

## 3. Reference price `P_c(k)` (unchanged recipe)

All prices are probabilities in [0, 1] (`S.probability`; a raw `22` is rejected).

**Polymarket (the scoring source).**
- Events: Gamma API `https://gamma-api.polymarket.com/events?slug=democratic-presidential-nominee-2028`
  and `…republican-presidential-nominee-2028` (negRisk events, ~128 slots each).
- Filter markets to `active && acceptingOrders && bestBid != null`. Many slots are
  inactive placeholders ("Person AC") and there is at least one phantom duplicate.
- Candidate name: the market's `groupItemTitle`. Token: the YES `clobTokenIds[0]`.
- History: CLOB `https://clob.polymarket.com/prices-history?market={tokenId}&startTs=&endTs=&fidelity=1440`
  (explicit ranges are limited to ~15 days per request). Points are `{t, p}`. Whether
  `p` is always the midpoint is **unverified**; recorded as the source's price, with the
  assumption noted in `config/sources.yml`.
- Live quote at lock: `/midpoint?token_id=` and `/book?token_id=` for the spread.

**Recipe** (`lib/market.js`, pure; unchanged):
- Daily points over the `market.window_days = 7` days ending at the lock; carry the last
  value forward over missing days.
- Need `market.min_valid_days = 4` real (non-carried) points, else `NA`.
- **Trimmed mean**: drop the `market.trim = 1` highest and lowest day, average the rest.
- Round to `market.price_precision = 0.001`.

**Every rostered candidate is priced at every lock**, eligible or not (a candidate who
fails a market-quality check (§4), or whose market went inactive, still scores for the
team that rosters them; eligibility only decides who may join a roster, §6). The lock
prices every listed candidate and every rostered one, and seals each one's **minimum
bid** at that price (§4).

**PredictIt (cross-check only, never scored).** `https://www.predictit.org/api/marketdata/all/`;
nomination markets are those whose name contains every word in `market.predictit_match`.
Price = midpoint of `bestBuyYesCost` and `bestSellYesCost` when both exist, else `NA`
(never `lastTradePrice`). The daily job stores snapshots in
`league/snapshots/daily/YYYY-MM-DD.yml`; at lock, the Polymarket price is compared with
the mean PredictIt daily mid in the window. If `|P_pm − P_pi| > max(crosscheck_abs =
0.02, crosscheck_rel = 0.25 × P_pm)` the candidate is flagged `needs_review`; the Chair
confirms or records a price ruling. A flag never changes a price. PredictIt stays
`needs_verification` (fixtures only; the cross-check reports "not run").

**Kalshi**: `blocked`. No ingester, no branding.

**Missing data is `NA`, never 0** (guardrail 2). A failed live fetch never falls back to
a fixture.

**Identity.** Candidate id = `<party>-<SURNAME-SLUG>` (e.g. `D-ZZALPHA` in fixtures).
Cross-venue mapping and news-query overrides live in `league/aliases.yml`
(Chair-confirmed; automatic matches `confirmed: false` until then). Candidate names
never appear in hand-written `config/`, `lib/`, browser code or tests (guardrail 1).

---

## 4. Eligibility, the minimum bid and the supply check

A candidate is **eligible** at lock `k` (and at the draft-pool lock) only if their market
passes every **market-quality check** at that lock:
- a valid reference price `P_c` (not `NA`: enough real daily points, §3);
- the market has existed for at least `pool.min_listing_age_days` (14), judged as today
  (start date and first price point, looking back `pool.listing_lookback_days`);
- the market passes the active filter, and its live spread is at most
  `max(pool.spread_abs = 0.01, pool.spread_rel = 0.5 × mid)`;
- lifetime volume is at least `pool.min_volume` (10,000 USD);
- the candidate's party has **not settled** (§12).

There is **no price floor** (the 2026-12-05 decision removed the pool-wide floor and the
2026-12-07 decision the party-slot floor): a bottom-tick candidate with a real, liquid
market is eligible, and a long shot costs the $1 floor.

Eligibility gates **joining a roster only** (a draft sale, a waiver add; a trade moves
candidates already rostered). A rostered candidate who stops being eligible stays
rostered and keeps scoring. The **free-agent pool** at lock `k` is the eligible
candidates on no roster after lock `k`'s trades, excluding candidates dropped in that
same run (they become free agents from the next run). New candidates entering the race
join the pool at the first lock they pass. The draft-pool lock's eligible candidates are
the **draft pool** (§5).

**The minimum bid** (`lib/auction_draft.js minBid`). At every lock each candidate with a
price has a minimum bid:

```
min_bid = max( draft.min_bid_floor, ceil( draft.min_bid_fraction × P × draft.budget ) )      ($1, 0.75, $100)
```

**75% of the price in dollars** (the Chair's decision of 2026-12-08; `draft.min_bid_fraction`,
above 0 and at most 1), with `P` first put on the price grid (`market.price_precision`)
and the product computed in whole grid ticks, so floating-point dust never adds a dollar:
a candidate at 0.200 opens at exactly **$15**, one at 0.216 at **$17** (16.2, rounded
up), one at 0.014 at **$2** (1.05), and one at 0.013 (0.975) or 0.004 at the **$1**
floor. The same function sets the minimum bid in the draft and on every waiver claim. A
candidate with no price (`NA`) has no minimum bid and
cannot be bought or claimed. Each lock record seals it per candidate (`min_bid`, `NA`
encoded) with `draft.budget`, `draft.min_bid_floor` and `draft.min_bid_fraction` in `meta.recipe`: the draft-pool
lock's is the draft's (§5), lock `k`'s is the least a waiver claim processed at lock `k`
may bid (§8).

**Supply check** (`lib/rosters.js supplyCheck`). With `M` teams, every lock checks two
things against the eligible candidates:
- **per party**: at least `M × roster.min_per_party` eligible candidates of each party,
  or some team could never hold that party. At the **draft-pool lock** this is an
  **error**: the lock refuses to seal and the Chair confirms a smaller league
  (`supplyCapacity` reports the most teams the pool can give each party);
- **in total**: at least `M × roster.max` eligible candidates, or not every roster could
  fill up. Only a **warning**: rosters need not be full.

At weekly locks both are only **reported** (a "thin pool" note on The Floor): a lock
never misses its time. `scripts/10_price_lock.mjs` prints the headroom in total and per
party.

**Why 6–8 teams** (`teams.min` 6, `teams.max` 8, `teams.expected` 8). The 2026-12-07
strategy study played whole seasons of the auction format with five draft strategies at
6, 8 and 10 teams. At 10 teams, when the room let the favourites sell cheaply, buying
them won 0.30 of seasons against a fair 0.20 (worst gap 9.7 points of share); at 6 and 8
the worst gap was 4–6 points with favourites cheap and 2–3 with favourites contested.
4 and 5 teams were not tested. The field the study used (Polymarket, 2026-12-06) listed
41 Democratic and 38 Republican markets: 79 in all, enough for 8 full rosters of 8 and
far more than 8 of each party; the quality checks will remove some, and the draft-pool
lock reports the real count.

---

## 5. The draft: a nomination auction

One **nomination auction**, run live on a call before the season by the Chair on the
**auction board** (`site/draft.html`), recorded in `league/draft.yml`.
`lib/auction_draft.js` (pure, browser-safe) holds every rule; the board uses it to
validate each sale as it is entered, and `scripts/06_draft.mjs`, the validator and lock
0 use it to re-check the recorded file.

**Teams.** The teams are exactly those in `league/roster.yml` (the team register, §15)
when the draft is recorded: `league.teams.min ≤ M ≤ league.teams.max` (6–8). The team
set is fixed for the season.

**Budget.** Every team has `draft.budget` (**$100**) to spend. Bids are whole dollars.
**Whatever a team does not spend is its season FAAB** (§8): there is no separate FAAB
grant, so cash kept back in the draft is cash for waivers.

**Draft pool.** The **draft-pool lock** (`calendar.draft.pool_lock`, proposed Friday
2027-01-01) runs the ordinary lock recipe and eligibility and is sealed as
`league/prices/draft.yml`. Its eligible candidates are the draft pool (no price floor),
each with its **minimum bid** at that lock's price (§4), and its prices are the board's.
They score nothing: week 1's baseline is lock 0.

**Order.** `league/draft.yml` carries either `order` (an explicit list of every team
id, set by the Chair with the league's agreement) or, when `order` is null, the order is
`seededShuffle(sortedTeamIds, seedFrom(order_seed))` (`lib/draft.js`), where
`order_seed` defaults to the sha256 of `league/prices/draft.yml` (a value nobody
controls or knows before the pool lock) and may instead be any text the Chair publishes
before the pool lock. The team register is closed before the pool lock (the signup
deadline, §13), so nobody can join after seeing the order. **Nomination turns snake**
through the order: 1..M, then M..1, then 1..M again (turn `i`, 0-based, is seat `i mod
M` in odd rotations and `M − 1 − (i mod M)` in even ones; `nominationSeat`). The study
found the last seats of a fixed rotation won slightly less often; the snake costs
nothing.

**A nomination.** The team whose turn it is names any candidate in the draft pool that
nobody has bought, and an **opening bid** at least that candidate's minimum bid (and no
more than its own maximum bid). Bidding is **open and ascending in whole dollars**; the
**highest bid wins**, and when two teams bid the same amount the **first** to bid it
wins. The Chair records the **sale** (candidate, team, price). The price is at least the
minimum bid and the opening bid; the opening is the nominator's own bid (the first at
that amount), so another team pays more than it.

**Rosters in the draft.** A team holds at most `roster.max` (**8**) candidates and must
end the draft with at least `roster.min_per_party` (**1**) of each party (§6). To make
that always possible, a team's **maximum bid** on the candidate being auctioned
(`maxBid`) is its cash less a **set-aside** that counts **league-wide demand**: for
each party it would still lack after buying this candidate, if the teams still lacking
that party want `W` places of it between them (this team's included), they all compete
for the same `W` cheapest candidates of the party, so the team keeps back the **dearest
of those `W` cheapest minimum bids** (one per place it still needs), not merely the
cheapest, which another team may buy first. The candidate on the block fills a need of
its own party, and is never counted in the set-aside. Example: a team with $50 and no
Republican, alone in lacking one, bidding on a Democrat, keeps back the cheapest
available Republican's minimum bid ($1 for a long shot); if six teams lack a Republican
it keeps back the sixth-cheapest Republican's minimum bid; bidding on a Republican that
fills its need, it may bid all $50. (2026-12-08: keeping back only the cheapest let two
teams lacking the same party both count on the one $1 candidate; when one bought it the
other could be left unable to afford the next and end the draft without that party. In
random legal auctions with bidders spending to their maximum this happened in about half
of drafts on realistic pools; with the demand-weighted set-aside, in none.) Also:
- a team holding `roster.max` candidates **cannot bid** (`full`);
- a team may not buy a candidate that would leave it too few open places for the
  parties it still lacks (`roster_space`);
- a team that already holds a party may not buy one of that party's cheapest
  candidates the teams still lacking it need: with `W` teams lacking the party, the `W`
  cheapest minimum bids of the party stay available to them, candidates at the same
  price counted together (`party_scarce`).

**Skips and passes.** At its turn a team is **skipped** (nothing recorded) when it is
full, or when its maximum bid is below the minimum bid of every available candidate. Any
other team **nominates or passes** (a pass is recorded); a team that still lacks a party
may not pass. **The draft ends** when, since the last sale, every team has passed or
been skipped at least once (one full rotation with no sale). Every team then holds each
party (the demand-weighted set-aside and the scarcity rule guarantee it; the validator
still reports any team that does not). **Unsold candidates are free agents.**

**Absent managers.** The Chair may nominate for an absent manager, recorded with
`auto: true`: the highest-priced available candidate of a party the team lacks that it
can afford, opening at its minimum bid; a team lacking nothing passes
(`autoNomination`). `scripts/06_draft.mjs --next` prints who nominates next (and who is
skipped), the absent-manager nomination, each team's cash, roster count and maximum bid
on the best available candidate of each party, and the best available.

**The draft-sheet note** (`draft.note`, neutral, from the strategy study; shown on the
board and in the rulebook): *"Favourites are usually worth bidding well above their
minimum. Cash saved for waivers buys little: after the draft the free-agent pool usually
holds only a few percent of each party's chances."*

**`league/draft.yml`** (exported by the auction board; `lib/auction_draft.js
renderDraftLog` is the canonical text; `npm run draft -- --import <file>` checks an
export and writes it):

```yaml
version: 2
format: auction
pool_ref: league/prices/draft.yml   # the sealed draft-pool lock
order_seed: null                    # null: the sha256 of the pool lock
order: null                         # or [m3, m1, m7, ...] set by the Chair
held_on: "2027-01-05T20:00"         # civil ET, informational
nominations:                        # in order; skipped teams are not listed
  - {n: 1, nominator: m3, candidate: D-ZZALPHA, opening: 12, team: m5, price: 31}
  - {n: 2, nominator: m7, pass: true}
  - {n: 3, nominator: m1, candidate: R-ZZBRAVO, opening: 1, team: m1, price: 1, auto: true}
```

The validator (`replayDraft`: the register, the sealed pool lock, the config) replays
the nominations in order and errors on: a register outside `teams.min..teams.max`; an
entry out of sequence or by the wrong nominator (the snake, with skips derived); a pass
by a team still lacking a party; a sale of a candidate not in the pool or already sold,
to a team not in the register, below the minimum bid or the opening bid (or, bought by a
team other than the nominator, not above the opening bid: the opening is the nominator's
own bid and the first at that amount), or above the buyer's maximum bid (a full team
included); an opening bid below the minimum or above
the nominator's maximum bid; anything recorded after the draft ended; and, from lock 0
on, a draft that has not ended or a team that ended it lacking a party. An illegal sale
is reported and not applied. An `auto: true` entry that is not the absent-manager rule's
choice is a warning. Lock 0 refuses to seal while the draft is invalid or has not ended,
and records its sha256 in `meta.draft_sha256`; any later edit to `league/draft.yml` is a
scoring error (restore it; a mistaken sale is fixed by trades or rulings, never by
editing the record). The replay gives each team's purchases (its week-1 roster, §6) and
its **unspent cash** (its starting FAAB, §8).

**The draft's rules are the sealed ones.** The draft-pool lock seals the budget, the
minimum-bid floor and fraction and the roster rules in `meta.recipe` (`draft_budget`,
`min_bid_floor`, `min_bid_fraction`, `roster_max`, `min_per_party`), and every replay of the draft (the
validator, `06_draft`, lock 0, the auction board, the week-1 rosters and FAAB) uses those
sealed values (`draftRulesOf`), never later config edits: an edit to `draft.budget` or
`roster.max` after the pool lock cannot shift every team's cash or make a recorded sale
illegal. A config value that differs from the sealed one is reported by name as an
error (a lock predating a key falls back to config).

**Auction board** (`site/draft.html`): the Chair's page for draft night, the one site
page with a script. `scripts/21_build_site.mjs` embeds the sealed pool with each
candidate's minimum bid, the register, the sealed roster rules and budget and the
committed `league/draft.yml`, and inlines the hand-written `site/auction.js` with the
`lib/` modules it imports (`lib/auction_draft.js`, `lib/auction_board.js`) into one
`<script type="module">`, so the page works opened straight from disk with no request.
Once lock 0 freezes the draft the board is static, with no controls and no script. It
shows the order and whose nomination it is, each team's cash,
roster and maximum bid, the available candidates by price with their minimum bids, the
sales so far and the draft-sheet note; it refuses an illegal sale as it is entered and
exports `league/draft.yml` for the Chair to commit. No number on it is hard-coded.

---

## 6. Rosters

**Composition** (`config/league.yml roster`; the Chair's decision of 2026-12-07): a roster
holds **up to `roster.max` (8) candidates**, and **at every moment after the draft at
least `roster.min_per_party` (1) of each party**. That is the only rule: there are **no
slots, no FLEX, no lineup and no bench**; every rostered candidate scores every week.
Rosters need not be full, and need not be the same size.

**Legality** (`lib/rosters.js rosterProblem`): no candidate twice (`duplicate`), at most
`roster.max` (`roster_full`), and at least `roster.min_per_party` of each party
(`party_minimum`). Legality reads no price.

**How rosters change.** Only at a weekly lock, in this order: accepted **trades** (§9),
then **waiver claims** (§8). A transaction that would leave a roster illegal fails: a
claim adding a ninth candidate without a drop (`roster_full`), a claim or trade leaving
a team with no Democrat or no Republican (`party_minimum`), a trade leaving a team with
nine (`roster_full`).

**Exclusive ownership.** A candidate is on at most one roster at a time.

**Rosters persist all season.** Every roster is legal at every moment.

**Settled candidates** (§12) stay on rosters and score nothing more; they are not
eligible, so they cannot be claimed, and they may be dropped. Settlement falls after the
trade deadline, so they are never traded.

---

## 7. Points

**Moves.** For candidate `c` on team `t`'s roster for week `k`:

```
move(c, k) = round_to( points.scale × (P_c(k) − P_c(k−1)), points.precision )
           = 10,000 × the change in price, in whole points   (hundredths of a percentage point)
```

Up is plus, down is minus. A candidate from 0.200 to 0.203 (a 0.3-point move in the
price) scores **+30**; from 0.220 to 0.254, **+340**; from 0.254 to 0.231, **−230**.
Prices sit on the 0.001 grid, so every move is a whole multiple of 10 points. (The
Chair's decision of 2026-12-08 moved points up two decimal places: `points.scale` 100 →
10,000 and `points.precision` 0.1 → 1. Every points-denominated number moved with it —
the head-to-head bonus, dividends, the early-state bonus, settlement. Price moves, the
head-to-head bonus, the sweep figures and settlement are exactly 100 × what they were.
Dividend and early-state components are still rounded each on its own, but now to a whole
point, which is 10× finer than the old 0.1 grid (10 of today's points): a small allocation
can now pay a point or two where it used to round to 0 (one D delegate: 1 point), so
dividend weeks are not always multiples of 10. The balance of the game is otherwise
unchanged.) Points earned stay with whoever rostered the candidate **that week**;
a candidate added at lock `k` scores for the new team from `P_c(k)` onward. Free agents
score for nobody. Ledger kind `move`, id `wNN:<team>:<candidate>:move`, inputs
`p_open, p_close, roster_week, settled`.

**Week score** `s_t(k)` = Σ move rows of week `k` + Σ dividend and dividend-adjustment
rows **credited** at lock `k` (§11, whichever week's roster they pay). Head-to-head
bonuses are not part of it.

**Season total** = Σ moves + Σ dividends + Σ head-to-head bonuses, over every scored
week. The Floor ranks teams by it (§12).

**`NA`.** If `P_c(k)` or `P_c(k−1)` is `NA` for a rostered candidate, the move row is
`NA` with `needs_adjudication`, and that team's week score and season total are `NA`
until the Chair records a price ruling (`league/overrides.yml`, `kind: set_value`,
`target: {week: k, kind: price, candidate}`, with a cited source). A team whose total is
`NA` is listed after the ranked teams, never ranked as 0. Rulings are inputs replayed on
every run and survive recomputation (guardrail 4). A ruling may also `void`, `adjust`
or `set_value` a `move` or `h2h` row, or add a `manual_award`; it may not target
dividend rows (§11) and never changes a sealed transaction or the eligibility a lock
sealed.

**Withdrawals** need no rule: the market drifts toward the bottom tick and the move
records it.

**Note (accepted, documented in the rules).** `P_k` is a 7-day trimmed mean, so it lags
the live price. A candidate surging in the days before a lock will tend to score again
the following week; that is public information, and FAAB bids price it.

**House rule (the rulebook and the site state it).** Do not trade on Polymarket to move
your own candidates' prices, or a free agent's minimum bid, before a lock. It is a rule of conduct between friends, not something the code can
detect; the 7-day trimmed mean (the highest and lowest daily points dropped, §3) blunts a
one-day spike, and a complaint goes to the Chair as an appeal like any other.

---

## 8. FAAB waivers

**Budget.** A team's FAAB is **the draft money it did not spend** (§5), plus or minus any
dollars moved in trades (§9); there is no separate grant. FAAB is not points, earns
nothing, and unspent FAAB is worth nothing at season end.

**Every add is a waiver claim.** There is no first-come free-agent pickup. A claim is
`{add, drop, bid, priority}`; `drop` is optional:

```yaml
week: 12             # the lock that processes it
team: m4
claims:              # at most waivers.max_claims (10)
  - {add: D-ZZALPHA,  drop: D-ZZCHARLIE, bid: 14, priority: 1}
  - {add: D-ZZDELTA,  drop: D-ZZCHARLIE, bid: 14, priority: 2}
  - {add: R-ZZECHO,   drop: null,        bid: 1,  priority: 3}
```

`drop` may be null when the roster has room; a team at `roster.max` must name one (the
claim fails `roster_full` otherwise). `priority` values are distinct positive integers.
Submission-time checks (My Team and `lib/waivers.js validateClaims`; `lib/intake.js` for
the filing paths): `add` is not on the team's roster, a named `drop` is, `add ≠ drop`,
the bid is a whole number of at least `draft.min_bid_floor` (every minimum bid is at
least that), no duplicate `(add, drop)` pair, at most `waivers.max_claims` claims. There
is no ceiling at filing: trades can raise a balance, and the balance is checked at
processing. My Team also warns when a bid is above the current balance, below the add's
minimum bid at the latest lock, when a full roster names no drop, and when a drop would
leave the team without a party. Anything that can change before the lock (eligibility,
the minimum bid, ownership, the roster after trades, the balance) is decided at
processing, on the lock's sealed record. The count caps (`waivers.max_claims`, and
`trades.max_per_side` for trade terms) are checked again when the run reads its inputs
(`lib/intake.js limitProblems`, `scripts/lib/league.js runInputs`), so a file committed
straight into `league/` cannot exceed them: an over-cap file is an error and 30 refuses
to run.

**Blind.** Claims are submitted through Firebase (§15) and readable only by their own
team until the claim deadline. After the deadline they are public; the sealed
transaction record publishes every claim and its outcome.

**Processing at lock `k`** (`lib/waivers.js processWaivers`, pure), after trades:

1. **Inputs:** the week-`k` claims on file at the claim deadline (the last submission
   per team), rosters and FAAB balances after lock `k`'s trades, lock `k`'s sealed
   `eligible` flags and **minimum bids** (`min_bid`, §4), and the **standings published
   after week `k−1`** (for lock 1: the nomination order as listed, so the team in the
   last seat counts as lowest).
2. **Order every claim of every team** by: (a) bid, highest first; (b) the team's
   standing, **lower in the standings first**; (c) a seeded coin flip per team,
   `coinFlip("<waivers.tiebreak_seed>:week-NN", team)` (`lib/leaderboard.js`), lower
   first; (d) the team's own `priority`, lowest number first. So priority only orders a
   team's own equal bids.
3. **One pass, in that order.** Each claim, when reached, **succeeds** if at that moment:
   - `add` is a free agent: eligible at lock `k` (with a minimum bid), on no roster, and
     not dropped earlier in this run;
   - the bid is **at least `add`'s minimum bid at lock `k`**,
     `max($1, ceil(0.75 × P_add(k) × draft.budget))` (§4: the same `minBid` as the
     draft; a free agent at 0.200 needs a bid of at least $15);
   - a named `drop` is still on the claiming team's roster, or, with no drop, the roster
     has fewer than `roster.max`;
   - `bid ≤` the team's current FAAB balance;
   - the roster after the claim keeps at least `roster.min_per_party` of each party.

   On success: `add` joins the roster, `drop` (if any) leaves it (and becomes a free
   agent from the **next** run), the bid is deducted. Otherwise the claim **fails** with
   the first reason that applies, in this order: `not_eligible`, `taken` (rostered, or
   claimed earlier this run), `dropped_this_run`, `below_minimum`, `drop_gone`,
   `roster_full`, `insufficient_faab`, `party_minimum` (e.g. dropping the team's only
   Republican for a Democrat). A failed claim is not retried.
4. **Output:** each claim with its rank, outcome, reason, the add's minimum bid at lock
   `k` (`min_bid`) and the price paid (the bid: FAAB is first-price), the FAAB balances
   after, and one audit line per claim ("m4 added D-ZZALPHA for $14 (minimum $9),
   dropping D-ZZCHARLIE; outbid m2's $11").

The new owner scores from `P_c(k)` (week `k+1` onward); the dropping team keeps every
point the dropped candidate scored through week `k`.

**Claims after a contest gain nothing from it.** A claim processed at lock `k` first
rosters the candidate for week `k+1` = (lock `k`, lock `k+1`]. A contest pays the team
that rostered the candidate in the week **containing** the contest date (§11). Any
contest a manager can know about before the claim deadline (Friday 21:00 of lock `k`'s
day) is dated on or before `lock_date(k)`, so it falls in week `k` or earlier and pays
the old roster. The same holds for trades. The validator enforces the one invariant this
needs: every claim deadline is at or before its lock moment.

---

## 9. Trades

**Terms.** Any two different teams may trade candidates and whole FAAB dollars, either
way: **the counts each way may differ** (two for one, one for three), at most
`trades.max_per_side` (4) candidates a side. **A side may give FAAB only** (the Chair's
decision of 2026-12-08): Team A may give $12 for Team B's candidate. The rule
(`lib/trades.js sideProblem`): **at least one candidate moves** in the trade in total,
and **a side that gives no candidate gives at least $1** of FAAB — no gift for nothing,
and dollars for dollars is not a trade. Everything else is unchanged: both rosters stay
within `roster.max` and keep `roster.min_per_party` of each party, FAAB must be covered
at the lock, the deadline, the collusion-only veto.

```yaml
id: m2-7f3a9c01              # <proposer>-<8 hex>, chosen by My Team
week: 12                     # the lock that processes it
from: m2                     # proposer
to: m5
from_gives: {candidates: [D-ZZALPHA], faab: 0}
to_gives:   {candidates: [D-ZZGOLF], faab: 5}
```

A candidate for dollars only:

```yaml
from_gives: {candidates: [], faab: 12}
to_gives:   {candidates: [R-ZZECHO], faab: 0}
```

Terms are serialised canonically (`lib/trades.js canonicalTerms`), so the offer and the
acceptance can be compared byte for byte.

**Life of a trade (week `k`).**
1. **Proposed** by the `from` team in the claim window (after lock `k−1`, before the
   claim deadline of lock `k`). Visible to the two teams only.
2. **Withdrawn** by the proposer or **declined** by the receiver at any time before
   acceptance. Not accepted by the claim deadline → **lapsed**.
3. **Accepted** by the `to` team before the claim deadline. An accepted trade is public
   at once (The Floor lists it as pending) and binding: neither side can cancel it.
4. **Vetoed**, only for collusion, by the Chair before lock `k`: an entry in
   `league/vetoes.yml` (`{trade, week, reason, recorded_by, recorded_at}`, `recorded_at`
   at or before the lock moment), written by hand or copied from Firebase (§15,
   `vetoes/wNN`). The Chair may not veto a trade their own team is in; the league
   handles that by appeal. The Chair's team is named by `config/firebase.yml
   chair_team` (a team id, never a uid); the weekly run checks every veto against it,
   hand-recorded ones included, and warns when vetoes are on file but `chair_team` is
   not set.
5. **Processed** at lock `k`, **before waivers**.

**Processing** (`lib/trades.js processTrades`, pure): accepted, unvetoed week-`k` trades
in order of acceptance time (server time, then trade id). Each **succeeds** if at that
moment: lock `k` is at or before the trade deadline lock; every candidate listed is still
on the team that gives it; each team's FAAB balance covers the dollars it gives; and
**both rosters stay legal** after it (§6): at most `roster.max` (8) candidates and at
least `roster.min_per_party` (1) of each party. Otherwise the trade **fails** with the
first of `after_deadline`, `asset_gone`, `insufficient_faab`, `roster_full` (a side would
hold nine), `party_minimum` (a side would be left with no Democrat or no Republican).
On success the candidates move (departures out, arrivals appended) and the dollars move.
Traded candidates score for their new teams from `P_c(k)` (week `k+1`); points already
earned stay where they were. My Team and `validateOffer` refuse at submission a trade
that would break the roster rules on the rosters as they stand; the lock judges it on
the rosters as they are then.

**Trade deadline** (`calendar.trade_deadline`, proposed **2028-03-03**, the lock before Super
Tuesday 2028-03-07): the last lock that processes trades. After its claim deadline, My
Team and the database rules refuse new offers and acceptances. Waivers continue all
season.

---

## 10. Head-to-head matchups

Every week each team is paired with one opponent. **Whoever scores more that week**
(the week score `s_t(k)` of §7: moves plus dividends credited that week) earns
`h2h.win_bonus` points, added to their season total. A tie (equal to the whole point) splits it,
`win_bonus / 2` each. There are no losses in points: losing scores 0 bonus.

**Default `h2h.win_bonus = 260`** (tie: +130 each; a multiple of `2 × points.precision`,
so a tie splits exactly; the validator checks it). It was **2.6** until the Chair's
decision of 2026-12-08 moved every points figure up two decimal places; the spread
shares below are scale-free, so the calibration (measured in the old units, where the
bonus was 2.6) carries over unchanged: **260 now is 2.6 then**. **`config/scoring.yml h2h.win_bonus`
is the authoritative value**; this paragraph records how it was chosen. History (the
2026-12-05 four-slot snake-draft sweep): the calibrator
(`scripts/05_calibrate.mjs`, whole ~85-week seasons with snake drafts, waivers, trades,
dividends and settlement at 1/0, on the 2026-12-05 four-slot rosters) measured the H2H
share of the points spread (SD of teams' H2H totals ÷ SD of their final totals) for each
bonus, with every pick, claim and trade held fixed:

| `win_bonus` (old units; × 100 today) | 4 teams | 8 teams | 11 teams |
|---|---|---|---|
| 2.0 | 0.145 | 0.157 | 0.166 |
| 2.2 | 0.157 | 0.170 | 0.180 |
| 2.4 | 0.169 | 0.183 | 0.194 |
| 2.6 | 0.181 | 0.196 | 0.207 |
| 2.8 | 0.193 | 0.208 | 0.221 |
| 3.0 | 0.204 | 0.220 | 0.233 |
| 3.2 | 0.215 | 0.232 | 0.246 |

2.6 kept every league size then allowed (teams 4–11) within 0.019 of the middle of the
Chair's 15–25% band (0.20). **Re-checked for the auction draft** (the 2026-12-07 strategy
study: rosters of up to 8, carry-over FAAB): **0.17 / 0.18 / 0.19 at 6 / 8 / 10 teams**,
inside the band, so 2.6 stays. **The calibrator on the auction format** (2026-12-08,
re-run under the 75% minimum bid and whole points, 2,000 seasons each; today's units):

| `win_bonus` | 8 teams, contested | 8 teams, ignored | 6 teams, contested |
|---|---|---|---|
| 200 | 0.152 | 0.152 | 0.145 (below the band) |
| 220 | 0.166 | 0.165 | 0.157 |
| 240 | 0.178 | 0.178 | 0.169 |
| **260** | **0.191** | **0.190** | **0.181** |
| 280 | 0.203 | 0.202 | 0.193 |
| 300 | 0.215 | 0.214 | 0.204 |

260 is inside the band in every run, so it stays; it is retuned only if a later
calibrator run leaves the band. 7 teams were not run (4 and 5 are outside `teams.min`).
(The first auction run that day, at a 100% minimum bid and in the old units, gave 0.190
at 2.6.) A typical
weekly move for a mid-priced candidate is a cent or two (a few hundred points), so a
matchup win is worth about one good week of one candidate. Calibrated (`meta.tuned: true`, 2026-12-08; §19).

**Schedule** (`lib/schedule.js`, pure, deterministic):
- Teams sorted by id, then for **cycle** `c` (0-based) shuffled with
  `seededShuffle(teams, seedFrom("<h2h.seed>:cycle-<c>"))`.
- **Circle method.** With `M` even, `R = M − 1` rounds per cycle; with `M` odd, add a
  `BYE` placeholder and `R = M` rounds. Positions `0 … N−1` (`N` = `M` or `M+1`): round
  `j` fixes position 0 and rotates the rest by `j`; position `i` plays position
  `N − 1 − i`.
- Week `k` uses cycle `c = floor((k − 1) / R)`, round `j = (k − 1) mod R`. Every pair
  meets once per cycle; cycles reshuffle.
- The whole schedule is computable from config and the team register, so The Floor
  shows the coming weeks' matchups in advance.

**The bye** (odd `M`): the team drawn against `BYE` is compared with the **league
median** that week: the median of the other `M − 1` teams' week scores (the mean of the
middle two). Above it: the bonus; equal: half; below: none. The median is compared
**exactly**, on the half-precision grid (0.5): the mean of two whole-point scores always
lands on it, so rounding to 0.5 only strips float dust. Rounding it to a whole point would turn
some wins and losses into ties (a bye score of 106 against a median of 105.5 is a win,
not a tie), so only team-against-team scores are compared at `points.precision`. The
median is stored and shown unrounded (`opponent_score` 105.5).

**`NA`.** If either side's week score (or any score in a bye median) is `NA`, the
matchup's bonus rows are `NA` until the ruling arrives.

**Ledger.** Kind `h2h`, id `wNN:<team>:_:h2h`, value `win_bonus`, `win_bonus/2` or 0
(zero rows are written for H2H, so every team has a record every week), inputs
`{opponent | "median", score, opponent_score, result: win|tie|loss}`. Each team's
record **W–L–T** is shown on The Floor; a tie counts half a win in tiebreaks.

**After a settlement.** Matchups continue while either party is unsettled.

---

## 11. Delegate dividends and the early-state bonus

Decided by the Chair, kept in the new format: **primary and caucus results score
directly**, as bonus points to the team that rostered the candidate when the contest
happened. The formulas, the records, the revisions and the crediting rules are the
redraft ones; what changed is **who is paid** (a roster-week instead of a stake) and the
unit (points instead of Favors; since the Chair's decision of 2026-12-08,
`points.scale = 10000`, so every figure is 100 × the redraft one, except that each
component now rounds to a whole point rather than to 10 of today's points (the old 0.1).
Sweep totals (5,000; 500) are exact, and small allocations differ by a few points).
Pure code: `lib/dividends.js` (calendar, arithmetic, `contestLink`, snapshots, crediting)
and `lib/season.js` (`dividendRows` inside `scoreSeason`).

### Recording

The Chair records each contest in `league/results.yml` under `contests:`, next to
`nominees:` (the *Record a contest result* Issue Form renders the block; shape in
`config/schema/results.schema.js`, unchanged):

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

A revision is the whole allocation as its source reports it: a candidate it does not
list won no delegates there. Delegates won by anyone outside the league's candidates
(uncommitted, unlisted) are left out, or listed and paid to nobody. Allocations change
as states certify, so a contest is a list of **revisions**; the latest revision credited
by a lock is the one in force there. `event` (optional) links the contest to its
`calendar.events` entry and belongs to the whole contest. `contest_delegates` (optional,
integer ≥ 1) is the contest's total pledged delegates; **required on every revision of
an early contest** (it splits the bonus), shown on the site otherwise.

### Size

`config/league.yml delegates` holds each party's pledged total (`{D: {pledged: 3949,
status: proposed}, R: {pledged: 2429, status: proposed}}`, the 2024 figures, bound
delegates for R, until the Chair confirms 2028's), and `results.delegate_payout = 0.5`.
Per contest `e` and candidate `c`:

```
delegate_component = round_to( points.scale × delegate_payout × won_c(e) / pledged(party), points.precision )
early_component    = round_to( points.scale × early_state_bonus × won_c(e) / contest_delegates(e), points.precision )
                     (early contests only; 0 otherwise)
dividend           = delegate_component + early_component
```

A candidate who swept every pledged delegate earns **5,000 points across the whole primary
season** (10,000 × 0.5; 50 before the Chair's ×100 decision of 2026-12-08, which left
`delegate_payout` and `early_state_bonus` alone: they multiply by `points.scale`).
`results.early_state_bonus = 0.05`: sweeping one early contest earns **+500
points**, whatever the state's size, by design (the early states matter in the game
because they matter in the race). Each component is rounded on its own, so the two in a
row's inputs add up exactly to its value. The validator types both as proportions (a raw
`50` is rejected) and warns if `early_state_bonus > delegate_payout`. **Cap: 5,000 points
per candidate across the season, plus 500 per early contest swept.**

*Which contests are early.* `calendar.events` contest entries take an optional
`early: true`: the six Democratic early-window events (`dem_south_carolina`,
`dem_nevada`, `dem_new_hampshire`, `dem_new_mexico`, `dem_michigan`, `dem_virginia`) and
`gop_iowa`. The schema rejects `early` on a non-contest event or one whose party is null
(Super Tuesday). A recorded contest is early when its `event` names an early event
(`contestLink`, shared by the validator and the scorer). No `event`, no bonus.

### Who is paid

The team whose roster held `c` in the **week containing the contest date** (civil dates;
the time of day never matters):

| Contest date `d` (party `p`) | Paid to |
|---|---|
| `d ≤ lock_date(0)` | nobody (a validation warning) |
| `lock_date(k−1) < d ≤ lock_date(k)` | the team rostering `c` in week `k` (`league/rosters/week-NN.yml`) |
| `d` after the season's final lock | nobody (the books are closed; a warning) |
| `c` on no roster in week `k` | nobody (listed as `unrostered` on the site) |

A contest **on** a lock day belongs to the week ending that day (locks are 23:59:59,
after the polls close). Past rosters never change, so the paid team for a contest is
fixed forever once its week has started (`lib/dividends.js rosterWeek`). Settled
candidates are still paid for contests in a week they were rostered.

### When credited (forward only)

A revision is credited in the ledger of the first weekly lock `L` whose lock moment is at
or after its `recorded_at` **and whose sealed price lock saw it**, and never before the
lock that ends the contest's week. `scripts/10_price_lock.mjs` seals every revision in
`league/results.yml` at the moment of the lock into the lock record
(`meta.contest_revisions`: contest, revision index, `recorded_at`, delegates, the
contest's `event` and the revision's `contest_delegates`, null when absent). So a result
committed after a lock is credited at the next lock whatever its `recorded_at` says, and
ledger `L` changes only through inputs sealed at lock `L` (plus rulings). A lock record
without the field (a test fixture) is judged by `recorded_at` alone. When several
revisions of a contest are credited at the same lock, only the latest is in force there.
A revision recorded after the season's final lock is never credited (a warning: the
season is over).

- The first non-zero credit for a contest and candidate is a **`dividend`** row; each
  later revision writes a **`dividend_adjustment`** row worth (new value − value already
  credited), to the **same** team. A row worth exactly 0 is not written. An earlier
  week's ledger is never rewritten. Adjustments may be negative; points have no floor.
- A credit counts in the **crediting** week's score (§7, and so in that week's matchup),
  while the paid team is the contest week's roster.
- Ids: `wNN:<team>:<candidate>:<kind>:<contest-id>`, e.g.
  `w62:m3:D-ZZALPHA:dividend_adjustment:dem-2028-zz-first-state`. `wNN` is the
  crediting lock. `inputs` record `contest, contest_date, party, revision, recorded_at,
  delegates_won, pledged, delegate_payout, scale, event, early, contest_delegates,
  early_state_bonus` (0 when not early), `delegate_component, early_component,
  roster_week, value` (the new total for this contest and candidate),
  `credited_before, source`, plus `early_withheld` on a withheld revision's rows only.
- The season is recomputed from scratch every run, so every credit lands on the same
  week with the same value.

### Revisions are append-only

A revision a sealed lock saw must read exactly as that lock's `meta.contest_revisions`
recorded it (`recorded_at`, delegates, `contest_delegates`, and its contest's `event`; a
zero entry added or dropped is no change). Editing it, deleting it or deleting its
contest is a scoring error naming the contest, revision and lock: restore it and record
the correction as a new revision. A new revision cannot change `event`; adding, changing
or removing an `event` after a lock saw the contest is an error whose only remedy is to
restore it. Rulings cannot target dividend rows, so a bonus missed or paid in error
through a link is made good only by a `manual_award` ruling. The `early` flag is config,
not snapshotted; flipping it after a credit is caught because the season recompute then
disagrees with an already-published ledger, which the weekly run reports as
`ledgerDrift` (below).

*A broken revision a lock has sealed* is fixed by appending a corrected revision. The
rules on `contest_delegates` bind only the latest revision: an earlier revision of an
early contest that lacks `contest_delegates`, or hands out more delegates than it, is a
warning and is **withheld** (its rows pay the delegate component only, `early_component`
0, inputs carry `early_withheld`), and the corrected revision credits the missing bonus
as an ordinary `dividend_adjustment`. A contest whose `event` link, or whose latest
revision's `contest_delegates`, breaks a rule is a scoring error and left out (never paid
without its bonus). `scripts/10_price_lock.mjs` runs the contest checks on what it seals
and prints any error loudly (a GitHub annotation), but seals anyway: a lock never misses
its time.

**Ledger drift** (replaces the redraft's sealed-ballot guard). Past auctions no longer
depend on wealth, but one sealed thing depends on points: the **waiver tiebreak**
standings. The transaction record seals the standings it used (`meta.standings`), and a
later ruling or credit never re-runs a sealed waiver run. The weekly run recomputes the
season and reports any published `league/ledger/week-NN.yml` whose rows changed other
than through a ruling (`ledgerDrift`): an error, because only rulings may change a past
week.

### Already-decided contests

The redraft's "decided while a ballot is bid" warning is **gone**: in this format a team
cannot acquire a candidate after a contest and be paid for it (§8, *Claims after a
contest gain nothing from it*). The plausibility warning on contests between a lock and
a commit deadline is removed with it.

### Validation

`contestChecks`, run by `npm run validate` and again by the scorer. **Errors:** duplicate
ids; a candidate id from the other party; revisions not strictly ordered by
`recorded_at`; a revision recorded before the contest date; a party's latest revisions
handing out more than its pledged total; no pledged total for the party; a revision a lock
saw that has since been edited or deleted (scoring); an `event` not in
`calendar.events`, not a contest, of the other party (party-null matches either), or
whose `date..date_end` does not contain the record's date; an early contest whose latest
revision has no `contest_delegates`; a latest revision whose delegates exceed its
`contest_delegates`; two contests linking one early or single-party `event`.
**Warnings:** a contest dated on or before lock 0, or after the season's final lock; an
`event` whose date is null or `tbd` (louder for an early event); a record with no `event`
dated on an early event of its party, or on no scheduled contest of its party while an
early event of its party has no date; and the plausibility checks
(`results.plausibility`): a candidate id in no price lock (also warned by the scorer); a
contest dated on no scheduled contest of its party (a year typo); a revision recorded
more than `max_record_lag_days` (30) after the contest or the previous revision; a
revision handing out more than `max_contest_share` (0.15) of the party's pledged
delegates, or whose `contest_delegates` exceeds that share; two contests of one party on
one day.

**Corrections** are new revisions, never edits and never rulings; an appeal on a dividend
row is answered with a new revision, and only a lost event link needs a `manual_award`.

**Elsewhere.** `generated/state.js` carries `dividends = {totals, contests}` and each
team's dividend total; each contest carries `event`, `early`, `contest_delegates`, the
paid team, and each payout its `delegate_component` and `early_component`. My Team marks
the scheduled contests in the coming week (`scheduledContests`), flagging early ones and
the sweep bonus (`earlySweepPayout`). Contest results are recorded facts, not news (§17).

---

## 12. Settlement, season end, standings

**Settlement.** When the Chair records a party's nominee in `league/results.yml
nominees:` (existing shape: `{party, winner, source, recorded_by, recorded_at,
nominated_on}`; one per party), that party **settles at the first weekly lock whose
moment is at or after `recorded_at` and whose sealed snapshot saw the record**
(`meta.nominees`, snapshotted like contest revisions). At that lock, the party's prices
are **settlement prices** instead of market prices: the nominee
`endgame.settlement_prices.nominee = 1.0`, every other candidate of the party
`endgame.settlement_prices.others = 0.0`. The lock file records both the market reference
price and the settlement price (`settled: true`). That final move scores like any other
week (a nominee rostered at 0.62 scores +3,800; a rival at 0.30, −3,000).

After its settlement lock a party's candidates are frozen: no more move rows, not
eligible, not claimable; they stay on rosters and may be dropped (settlement falls after
the trade deadline, so they are never traded). A drop still has to leave the team with
each party (§6). Delegate
dividends for contests in weeks they were rostered still pay (§11). A nominee record a
lock saw is append-only like a contest revision: editing it is a scoring error; a wrong
nominee is corrected by restoring the record and ruling on that lock's prices.

**Season end.** The season's **final lock** is the lock at which the second party
settles. That week is scored (moves, dividends credited, matchups) and the season is
over: `league.status` → `settled`, no further runs score anything. Lock `F` itself
processes no trades or waivers (no week follows it), and no lock after `F` is sealed or
planned: the weekly planner (`scripts/23_week_plan.mjs`) reads the settlement from the
sealed price records (`lib/settlement.js settlementLocks`, the rule the scorer uses) and
stops. The weekly calendar must reach past both conventions (§13); if it does not, the
validator warns and the Chair extends it.

**Standings (The Floor).** Ranked by **season total** (§7). Ties, in order:
1. more **H2H wins** (a tie counts half);
2. more **dividend points** (dividend + dividend_adjustment rows);
3. a seeded coin flip, `coinFlip(endgame.tiebreak_seed + season, team)`
   (`lib/leaderboard.js`), lower first.

A team whose total is `NA` is listed after the ranked teams with rank null. The same
ranking (as published after week `k−1`) gives "lower in the standings" for waivers. The
champion takes **The Gavel**.

**Awards** (`lib/awards.js`, flavour only, never points): weekly **High Score**; season
**The Gavel** (champion), **Best Pickup** (most points scored for the team that added a
candidate by waiver, from its add), **Best Draft Pick** (most points from a candidate
bought in the draft, for the team that bought it). An award nobody earned is left empty.

---

## 13. Calendar

`config/league.yml calendar` (all dates civil America/New_York; every entry
`status: proposed | confirmed`):

```yaml
calendar:
  timezone: America/New_York
  lock_weekday: friday            # a lock on another day is a warning (holiday moves)
  draft:
    pool_lock: 2027-01-01         # sealed as league/prices/draft.yml
    held_by: 2027-01-07T21:00     # the draft must be recorded before lock 0
    signup_deadline: 2027-01-01T21:00   # Firebase team-id claims (§15)
    status: proposed
  weeks:
    first_lock: 2027-01-08        # lock 0: opening prices, no scoring
    every_days: 7
    claim_time: "21:00"           # claim deadline, on the lock day
    last_lock: 2028-09-29         # guard: the calendar runs to here
    moves: []                     # e.g. [{lock: 51, price_lock: 2027-12-30}]
    status: proposed
  trade_deadline: 2028-03-03      # a lock date
  events: [...]                   # unchanged: the contest and convention schedule
```

`lib/calendar.js buildWeeks(calendarCfg)` → the ordered locks `{k, price_lock,
locks_at, claim_deadline, opens_at, trades_open, status}` with any `moves` applied (a
moved lock keeps its index; its claim deadline moves with it). `currentWeek(weeks, now)`
→ `{k, phase: pre_season | drafting | claiming | locked | over}`. Lock times are civil
ET, computed by the scripts, never from cron. Lock indexes fit the two-digit file tag
(the validator errors at `k > 99`). `calendar.events` is the schedule only and never
scores; `early: true` is its one scoring-relevant field (§11).

**Key dates (all proposed).**

| Lock | Date | What |
|---|---|---|
| draft pool | Fri 2027-01-01 | Signups close 21:00; the draft pool, its prices and minimum bids sealed |
| — | by Thu 2027-01-07 | The auction (live call), recorded in `league/draft.yml` |
| 0 | Fri 2027-01-08 | Opening prices; week-1 rosters = the auction's sales, FAAB = unspent draft money; claim window for lock 1 opens |
| 1 | Fri 2027-01-15 | **Week 1 scored**; first trades and waivers |
| 52 | Fri 2028-01-07 | First weekly lock of 2028 |
| 54–60 | 2028-01-21 … 03-03 | The early contests (Dem SC 01-22, NV 02-01, NH 02-08, NM 02-15, MI 02-22, VA 02-29; GOP Iowa TBD) |
| **60** | **Fri 2028-03-03** | **Trade deadline** (last lock processing trades) |
| 61 | Fri 2028-03-10 | Week containing Super Tuesday (2028-03-07) |
| 83 | Fri 2028-08-11 | First lock after the DNC (2028-08-07 to 08-10): Democrats settle if the nominee is recorded by then |
| ≤ 90 | Fri 2028-09-29 | Calendar guard (RNC, Houston, dates TBD); extended if a party is unsettled |

Known events (unchanged): Dem SC 2028-01-22, NV 02-01, NH 02-08, NM 02-15, MI 02-22,
VA 02-29 [confirmed by DNC vote 2026-08-15]; GOP Iowa first, date TBD; Super Tuesday
2028-03-07 [date confirmed, states proposed]; DNC 2028-08-07 to 08-10 [confirmed, city
TBD]; RNC Houston [city confirmed, dates TBD].

---

## 14. Data files (`league/`, git is the database)

`NN` is the two-digit lock index (`week-07`). Sealed records are write-once with a
`.sha256` sidecar (`lib/locks.js`, `writeSealedRecord` refuses to overwrite).

| Path | Written by | When | Contents |
|---|---|---|---|
| `roster.yml` | the Chair (`34_pull_teams.mjs` proposes) | before the draft | **The team register**: each team id bound to one Firebase uid (or `uid: null` for a team that files through the Chair), display name. Top-level key `teams:`. The only uid binding. |
| `prices/draft.yml` + `.sha256` | `10_price_lock.mjs --draft` | at the draft-pool lock | Prices, per-candidate `eligible` and `min_bid`, the supply check (per party and in total, with `max_teams`), `meta.contest_revisions`, `meta.nominees`. **Sealed.** |
| `draft.yml` | the Chair (exported by the auction board; `06_draft.mjs --import`) | during the draft call | Order or seed, the nominations: each a sale `{n, nominator, candidate, opening, team, price}` or a pass (§5). Frozen at lock 0 by `meta.draft_sha256`. |
| `prices/week-NN.yml` + `.sha256` | `10_price_lock.mjs` | at lock NN (NN ≥ 00) | Every listed or rostered candidate's reference price, `eligible` (with reasons) and `min_bid` (§4), settlement prices if any, cross-check flags, supply report, `meta {k, locks_at, claim_deadline, recipe (with draft_budget, min_bid_floor, min_bid_fraction), contest_revisions, nominees, draft_sha256 (lock 0), teams, parties {status, eligible}}`. **Sealed.** |
| `claims/week-NN/<team>.yml` | `33_pull_moves.mjs` (Firebase) or the Chair (`32_file_move.mjs`) | after the claim deadline, before lock NN's run | The team's waiver claims as last submitted, `submitted_at` (league time), `server_at`, `source`. Inputs to the run; not sealed themselves, but the transaction record hashes them (`meta.inputs_sha256`), every run re-checks the hash, and nothing more is filed for a lock once its run is sealed. |
| `trades/week-NN/<trade-id>.yml` | same | after the claim deadline | Accepted trades: canonical terms (the counts each way may differ; a side may give FAAB only), `proposed_at`, `accepted_at`, `server_at`, `source`. |
| `vetoes.yml` | the Chair (by hand, or `33_pull_moves.mjs` from Firebase `vetoes/wNN` when `config/firebase.yml chair_team` is set) | before the lock | `[{trade, week, reason, recorded_by, recorded_at}]`. Checked against `chair_team` (never the Chair's own trade). |
| `transactions/week-NN.yml` + `.sha256` | `30_process_week.mjs` | the weekly run, NN ≥ 01 | `meta {k, prices_sha256, claim_deadline, standings (the order used), tiebreak_seed, inputs_sha256}`; `trades [{id, from, to, terms, accepted_at, status: done|failed|vetoed, reason}]`; `waivers [{id: wNN:waiver:<team>:<priority>, team, add, drop (or null), bid, priority, rank, min_bid (the add's at lock NN), status: won|failed, reason}]`; `faab_after {team: $}`; `audit` lines. **Sealed.** |
| `rosters/week-NN.yml` | `30_process_week.mjs` (week 01 from the draft at lock 0) | at lock NN−1 | The rosters **in force for week NN** and FAAB at its start: `teams [{team, faab, candidates [{candidate, party, since_week, via: draft|waiver|trade}]}]`. Derived from the draft (week 1: each team's purchases in sale order, its unspent draft dollars as FAAB) and the sealed transactions; recomputed and checked every run (any mismatch is an error). |
| `ledger/week-NN.yml` | `11_score_week.mjs` | the weekly run, NN ≥ 01 | Rows (`move`, `dividend`, `dividend_adjustment`, `h2h`, ruling rows), each team's week score, matchups and results, season totals, W–L–T, standings, weekly awards, `scoring_version`. Recomputed from sealed records and rulings on every run. |
| `results.yml` | the Chair (Issue Forms) | after each contest; at each convention | `contests:` (§11), `nominees:` (§12). Every record cites a source. |
| `overrides.yml` | the Chair | on a ruling | Rulings keyed by `target.week` (§7). |
| `aliases.yml`, `snapshots/daily/`, `news/`, `classifications/` | unchanged | | |
| `briefings/week-NN.md` | `20_write_briefing.mjs` | weekly | The Floor Report for week NN. |

FAAB balances live in `rosters/week-NN.yml` (start of week) and
`transactions/week-NN.yml faab_after`; both derive from the draft's unspent cash and the
sealed transactions. Removed directories: `ballots/`, `pledges/`, `ledger/roll-call.yml`.

**Row ids.** `wNN:<team>:<candidate|_>:<kind>[:<discriminator>]` (ledger);
`wNN:waiver:<team>:<priority>` and `wNN:trade:<trade-id>` (transactions). The Floor
Report cites these.

---

## 15. Firebase: identity and transport

Approved by the Chair on 2026-11-30 (guardrail 7) for identity and **transport of waiver
claims and trade offers** only. Git stays the only thing the scorer reads; the league
runs with Firebase disabled (the Chair files claims and trades by hand). Setup:
`docs/firebase-setup.md`.

- **Config** `config/firebase.yml` (unchanged shape): `{enabled, root, web: null | {apiKey,
  authDomain, databaseURL, projectId, appId}, auth: {method: email_link, continue_url}}`.
  Shipped `enabled: false`. The web `apiKey` is a public identifier; the rules are the
  security. Use a new Firebase project.
- **Sign-in** (unchanged): Firebase Auth passwordless email link over REST only
  (`accounts:sendOobCode`, `accounts:signInWithEmailLink`, `securetoken…/v1/token`); the
  refresh token in `localStorage` (try/catch), the ID token in memory. Client
  `team/firebase.js`.
- **Team id.** Before `calendar.draft.signup_deadline` each manager claims a team id and
  a display name, once. The Chair confirms the bindings in `league/roster.yml` by
  committing it (`34_pull_teams.mjs` proposes them, earliest `teams.max` by server
  time). Only register-bound uids count.

**Database layout** under `/<root>` (REST `<databaseURL>/<path>.json?auth=<idToken>`).
Week windows: **opens** = lock `k−1`'s moment, **deadline** = lock `k`'s claim deadline,
both converted from civil ET to epoch ms by `lib/calendar.js civilToEpochMs`. "Bound to
`T`" means `root/<root>/team_ids/T === auth.uid`.

| Path | Value | Write | Read |
|---|---|---|---|
| `team_ids/<team>` | `<uid>` | write-once, verified sign-in, with the matching signup in the same multi-path update, before the signup deadline | verified sign-ins |
| `signups/<uid>` | `{team, name, at}` | write-once by `<uid>`, needs `team_ids/<team> == <uid>` in the same update, before the signup deadline | verified sign-ins |
| `waivers/wNN/<uid>` | `{team, claims, at}`, `claims` = canonical YAML string (`lib/waivers.js canonicalClaims`; length-capped from `waivers.max_claims`) | `<uid>` only, bound to `team`; `at` = server time; between opens and deadline; overwrites allowed (the last counts) | the owner until the deadline; everyone after |
| `offers/wNN/<to>/<trade-id>` | `{from, to, terms, by, at}`, `terms` = canonical string, `by` = the writer's uid | write-once by the uid bound to `from`, with `by === auth.uid`, in the same multi-path update as its `sent/` pointer; `from ≠ to`; between opens and deadline; only while lock `k` ≤ the trade-deadline lock | the uid bound to `<to>` (the whole inbox) and the uid bound to `from` (that offer) until the deadline; everyone after **every** week's deadline (a week after the trade deadline reads as empty, never as a refusal) |
| `sent/wNN/<from>/<trade-id>` | `<to>` | with its offer, same conditions | the uid bound to `<from>` until the deadline; everyone after |
| `offers/wNN/<to>/<trade-id>/withdrawn_at` | server time | the `from` uid, only while `accepted/wNN/<trade-id>` does not exist, before the deadline | as the offer |
| `offers/wNN/<to>/<trade-id>/declined_at` | server time | the `<to>` uid, same conditions | as the offer |
| `accepted/wNN/<trade-id>` | `{to, terms, by, at}`, `by` = the writer's uid | write-once by the uid bound to `to`, with `by === auth.uid`; `terms` equal to `offers/wNN/<to>/<trade-id>/terms`; offer neither withdrawn nor declined; before the deadline and the trade deadline | public |
| `vetoes/wNN/<trade-id>` | `{reason, by, at}` | **only when `config/firebase.yml chair_team` is set**: write-once by the uid bound to `chair_team`, with `by === auth.uid`, for an accepted trade of lock `k` that `chair_team` is not in, from the window's opening until lock `k`'s moment | public |
| anything else | — | denied | denied |

`by` lets the pull script check the binding in git: an offer counts only when its `by`
is the uid `league/roster.yml` binds to `from`, and an acceptance only when its `by` is
the uid bound to `to` (so a squatter holding `team_ids/T` in Firebase while git binds `T`
to someone else gets nothing filed). **`chair_team`** (null by default) names the Chair's
team by id. With it null there is no veto path in Firebase and the Chair writes
`league/vetoes.yml` by hand; with it set, the weekly pull copies Firebase vetoes into
`league/vetoes.yml` (a hand entry for the same trade stands). Either way the weekly run
refuses a veto of a trade `chair_team` is in, so the Chair should set it even when vetoing
by hand. Re-generate the rules (`npm run firebase-rules`) after changing it.

Offers are filed under the receiving team so a manager can list their inbox (the rules
cannot filter a list by a field), and the `sent/` pointer lets the proposer list their
own offers without reading anyone else's inbox.

Every write, and every non-public read, needs a **verified** sign-in
(`auth.token.email_verified === true`). The rules are **generated**
(`lib/firebase_rules.js buildDatabaseRules({root, weeks, draft, timeZone, waivers, trades,
chairTeam})` → `firebase/database.rules.json`, `npm run firebase-rules`, part of `npm run
build` and the freshness test). Each path has **one `$week` block** whose window test is
an OR over the calendar's weekly windows (about 90): one block per week would pass
Firebase's 256 KB rules limit, and the script refuses to write a file over it. After a
calendar change the Chair re-publishes them.
Nobody, the Chair included, writes a claim or acceptance with an `at` the server did not
set (the rules require `at == now`), except through the console.

**Into git.** `scripts/33_pull_moves.mjs --week=N` runs **only after the claim
deadline** (earlier it refuses), reads `waivers/wNN`, `offers/wNN` and `accepted/wNN`
(and `vetoes/wNN` when `chair_team` is set) with unauthenticated GETs, skipping the trade
nodes for a lock after the trade deadline (nothing can be there, and no read may be what
stops the weekly run), keeps only register-bound uids (others logged and set aside),
checks each record against the shapes and windows again (a claim or acceptance after the
deadline is rejected), and writes `league/claims/week-NN/<team>.yml` and
`league/trades/week-NN/<trade-id>.yml` (accepted trades only; lapsed, withdrawn and
declined offers are logged). Idempotent, and a no-op for a lock whose run is already
sealed. Hand-filed files (`32_file_move.mjs`) follow the same rules (refused once the
lock's run is sealed); **the last submission counts, whichever path it took** (Firebase server time
to the millisecond; otherwise civil minute; on a tie the file on disk stands).

**Trust in the Chair (stated, not enforced).** The Chair owns the Firebase project and
the console bypasses the rules: the Chair could read other teams' claims before the
deadline. Hand-filed claims give the Chair the same sight. Owner-only reads protect teams
from **each other**, not from the Chair. Mitigations: the Chair submits their own claims
early and does not open the console's Data tab during a claim window (`server_at` in git
shows when each claim landed), or a non-playing manager owns the project.

GitHub Issue Forms remain for **results** (contests, nominees) and **appeals** only.

---

## 16. The site and My Team

**Static site** (`site/`, rendered by `scripts/21_build_site.mjs` with `lib/site.js`; no
web font, no external request, and no script except the auction board (§5) while the
draft is open):
- **The Floor** (`index.html`): standings (rank, team, season total, moves, dividends,
  H2H, W–L–T), this week's matchups and last week's results, each roster with its
  candidates' week points and price, FAAB, pending accepted trades, the free-agent board
  (sorted by price; change; eligibility; each candidate's **minimum bid** at the latest
  lock), the thin-pool note, the house rule (§7), the calendar strip (next claim
  deadline, next lock, trade deadline).
- **Auction board** (`draft.html`, §5): the Chair's draft-night page.
- **The Record** (`the-record.html`): every week's ledger rows and every sealed
  transaction with its audit line; contests and dividend payouts.
- **The Wire**, **The Floor Report** (unchanged roles).
- **Rules** (`rules.html`): the generated rulebook.

**Numbers are never hard-coded in the UI.** Every figure in UI text (budget, roster
size, minimum-bid floor, bonus, deadlines, payout sizes) is read from
`generated/config.js` or computed from it.

**My Team** (`team/`, browser code; replaces `pledge/`). Imports `lib/waivers.js`,
`lib/trades.js`, `lib/rosters.js`, `lib/calendar.js` and the generated modules
(`generated/config.js`, `generated/state.js`, `generated/pool.js`), never YAML. Steps:
sign in → see your roster, FAAB and matchup → **Waiver claims**: pick add / drop (none
needed while the roster has room) / bid, order them, with live hints (the add's minimum
bid at the latest lock, the balance, a full roster with no drop, a drop that would leave
no Democrat or no Republican), *Submit* (shows the server-confirmed time and
whether what is on file matches the screen) → **Trades**: build an offer from your
roster and theirs plus dollars (a side may give dollars only: §9), *Propose*; see offers to you, *Accept* / *Decline*; see
your offers, *Withdraw*. With Firebase off, it shows the canonical YAML block to send to
the Chair. Its one network module is `team/firebase.js` (`identitytoolkit.googleapis.com`,
`securetoken.googleapis.com`, the configured database host only; the single-file bundle
asserts it).

---

## 17. The news layer (never scores)

Unchanged in substance; re-keyed by week. The market already prices the news, so scoring
it would count it twice. **Contest results are not news**: they are recorded facts that
score as dividends (§11) and never pass through this layer. `news.scored` stays `false`.

- **The Wire.** One GDELT DOC 2.0 `artlist` query per candidate that is rostered or in
  the free-agent pool, `news.gdelt_delay_ms` apart, accumulated daily into
  `league/news/YYYY-MM.yml`, collapsed with `lib/cluster.js`, ranked by outlet count,
  GDELT attribution on every page.
- **Tags, not points** (`lib/classify.js`, `news.tags`), keyword fallback without a key.
- **Badges** from FEC: *Declared*, *Out*.
- **Attention**: Wikipedia pageviews sparkline (`needs_verification`, fixtures until a
  human reads the policy).
- **"Why did it move?"** For any rostered candidate whose display mark moved by at least
  `news.why_moved_threshold` in the window: the top clusters, labelled context, not
  cause.
- **The Floor Report** (`league/briefings/week-NN.md`): weekly gossip about the managers'
  decisions (waiver overbids, drops that then surged, lopsided trades, matchup
  blowouts). Every figure cites a ledger or transaction row id. No key or failed
  validation → no report that week, nothing else affected.

---

## 18. Guardrails (all ten carry over; changes noted)

1. **No hardcoded race facts.** Candidates, prices and results arrive through ingesters
   or Chair-confirmed `league/` files. The scanner bans candidate-id patterns
   (`\b[DR]-[A-Z]{3,}\b` except the `ZZ` fixture prefix) and percent-like literals in
   `lib/`, hand-written `config/*.yml`, `site/` and `team/`. Tests and fixtures use `ZZ`
   ids only.
2. **Never fabricate data.** `NA` plus a logged gap (`lib/na.js`). Unchanged.
3. **All numbers in config.** `config/scoring.yml` blocks: `market, pool, points,
   draft, waivers, trades, h2h, results, endgame, awards, news, briefing, calibration`;
   `config/league.yml`: `league, teams, parties, delegates, roster, calendar`. The
   `// literal-ok:` rule is unchanged.
4. **Overrides survive recomputation.** Keyed by `target.week`.
5. **Write-once records.** `league/prices/draft.yml`, every `league/prices/week-NN.yml`
   and `league/transactions/week-NN.yml`, each with a `.sha256` sidecar; the test loops
   over all of them. `league/draft.yml` is frozen by its hash in lock 0.
6. **ToS before scrapers.** Unchanged registry.
7. **Ask before paid dependencies or accounts.** Firebase approved 2026-11-30, now for
   identity and claim / trade transport only. Nothing else account-based without asking.
8. **Factual about real people.** Unchanged.
9. **Pure, unit-tested scoring.** `lib/` pure (no IO, no clock, no env, no randomness
   except `lib/draft.js`); every module tested against `ZZ` fixtures.
10. **Generated rulebook.** `docs/rulebook.md` is rendered from config, with a worked
    example computed from the configured numbers (a move, a waiver run, a matchup, a
    dividend), and **fits on one page**: the test fails above `rulebook.max_words`
    (proposed 600). The full detail stays here.

---

## 19. Calibration and rehearsal

**Calibrator** (`scripts/05_calibrate.mjs`, re-targeted for the auction). Plays
`calibration.synthetic_seasons` whole seasons in memory on the existing synthetic world
(`scripts/lib/simulate.js`: ZZ candidates, a price martingale that keeps each party's
field summing to one, narrowing fields,
dropouts, late entrants; `simulate_contests.js` for contests), fed through the **real**
lock recipe, draft replay (`lib/auction_draft.js`), waiver and trade processors,
schedule and scorer. Bot managers (`calibration.simulation.bots`) are the strategy
study's five draft strategies:
- **STARS** spends most of its budget on the favourites;
- **DEPTH** buys long shots and keeps a large reserve for waivers;
- **BALANCED** spreads its money over mid-priced candidates and long shots;
- **HEDGER** buys a favourite of one party heavily and covers the other;
- **IDLE** drafts like BALANCED, then never claims, trades or accepts.

`config/scoring.yml calibration.targets` is authoritative; `meta.tuned` flips to true only
when every pass/fail target is inside its band. A target is a band on a proportion
(`min`, `max`), a ceiling relative to the fair share 1/teams (`max_ratio_to_fair`), or
`report_only` (printed, never pass/fail):

| Target | Band | Meaning |
|---|---|---|
| `h2h_share_of_spread` | 0.15–0.25 | SD across teams of season H2H bonus ÷ SD of season totals (mean over seasons); `h2h.win_bonus` is retuned only if it leaves the band |
| `dividend_share_of_spread` | 0.08–0.35 | same, for dividend points |
| `early_bonus_share_of_spread` | 0.02–0.15 | same, for early components |
| `idle_team_win_share` | below 1/teams (`max_ratio_to_fair: 1.0`) | an IDLE team wins less often than an average team (the study: 0.107–0.118 at 8 teams against a fair 0.125; no rule it tested reached the old 0.08) |
| `nomination_seat_fairness` | ≤ 0.04 | the largest gap between any nomination seat's win share and 1/M (replaces `draft_slot_fairness`) |
| `strategy_worst_gap` | reported | the largest gap between any of the five strategies' win share and 1/5 (the study: 2.4 points of share when favourites are contested, 6.1 when they sell cheaply, at 8 teams) |
| `last_at_midseason_wins` | ≥ 0.02 | the last-placed team at mid-season sometimes still wins |
| `leader_at_midseason_wins` | ≤ 0.50 | the mid-season leader does not have the title in hand |

No setting the study tried was fair to within sampling noise for every strategy: which
strategy leads depends on how the room prices the favourites, which no simulation can
know. That is why the strategy gap is reported rather than pass/fail, and why the board
carries the draft-sheet note (§5). The calibrator also reports, with no band:
`settlement_share_of_spread`, the win share by nomination seat, and draft-pool supply
failures at `teams.max`.

**Calibrator run (2026-12-08, re-run under the 75% minimum bid and points ×100).**
`npm run calibrate`: 2,000 seasons per run, every one complete, no unplayable world and no
failed draft. The simulators take every minimum bid (the auction pool, the opening bids,
the bots' waiver bids) from `lib/auction_draft.js minBid` at `draft.min_bid_fraction`
0.75, and score through the real scorer in whole points. Rooms: favourites contested (the
default: every bot bids up to 3× the minimum bid for a party's top three, which at the
75% minimum is 2.25× price × budget) and ignored (`--room=ignored`). Every pass/fail
target passed in every run. At 8 teams (contested / ignored): `h2h_share_of_spread`
0.191 / 0.190; `dividend_share_of_spread` 0.329 / 0.332; `early_bonus_share_of_spread`
0.108 / 0.108; `idle_team_win_share` 0.104 / 0.088 (fair 0.125);
`nomination_seat_fairness` 0.013 / 0.015; `last_at_midseason_wins` 0.030 / 0.031;
`leader_at_midseason_wins` 0.359 / 0.367. Reported: `strategy_worst_gap` 0.054 / 0.101
(win shares on 0.20 of the seats each, contested: hedger 0.254, stars 0.213, balanced
0.190, depth 0.177, idle 0.166; ignored: hedger 0.301, stars 0.285, balanced 0.165, idle
0.141, depth 0.106). At 6 teams, contested: `h2h_share_of_spread` 0.181;
`dividend_share_of_spread` 0.328; `early_bonus_share_of_spread` 0.109;
`idle_team_win_share` 0.138 (ceiling 0.167); `nomination_seat_fairness` 0.009;
`last_at_midseason_wins` 0.046; `leader_at_midseason_wins` 0.406; `strategy_worst_gap`
0.034 (stars 0.221, hedger 0.224, balanced 0.199, depth 0.191, idle 0.166). The season
winner owned an eventual nominee in every season; 0.970 of nominees were bought at the
draft (8 teams, contested). After the draft the free-agent pool held 0.026 (D) / 0.030 (R)
of each party's price at 8 teams contested (0.027 / 0.032 ignored; 0.068 / 0.072 at 6
teams). Average points per team 12,720 (SD across teams 7,544; H2H SD 1,431); about 13.9
trades a season. `meta.tuned` stays true. Only 6 and 8 teams were run (7 was not; 4 and 5
are outside `teams.min`). The first run that day, at a 100% minimum bid and in the old
units, also passed every target (8 teams: H2H 0.190 / 0.190, idle 0.100 / 0.091, seat
fairness 0.008 / 0.010, worst gap 0.040 / 0.111; free-agent pool 0.031 / 0.035).
Simulation assumptions, not league rules: trades are one-for-one with no FAAB (FAAB-only
trades are covered by the rules tests, not the simulation), and a bot trader gives away at
most 0.002 of spot price per trade.

**Strategy study (2026-12-07).** 12,000 seasons at 8 teams, 6,000 at 6 and 10, $100 budget, rosters of up to
8, carry-over FAAB, price-based waiver minimum: the season winner owned an eventual
nominee in every season; the free-agent pool after the draft held a few percent of each
party's chances; budget ($100 vs $200) and waiver minimum (price-based vs $0) made no
measurable difference; the H2H share of spread was 0.17 / 0.18 / 0.19 at 6 / 8 / 10 teams.
Figures are in the Decisions table (2026-12-07).

**Rehearsal** (`scripts/90_rehearse_season.mjs`): one full season, end to end, in a temp
`league/`: pool lock → a bot auction recorded in `draft.yml` → lock 0 → each week: bot
claims and trades filed through `32_file_move` planning → lock → transactions (sealed) →
score → rosters → site. Asserts every sealed file verifies, rosters stay legal (at most
`roster.max`, each party held), FAAB never goes negative, ownership is exclusive, and the
final standings reproduce from a cold recompute.

---

## 20. What was removed

Replaced on 2026-12-04 (history only; none of it is built any more):

- **Ballots** (ten sealed-bid auction cycles) and the **auction resolver**
  (`resolveBallot`, second-price pass, minimum-fill pass, lot rationing, auction seed).
- **Commit–reveal** (commitment hashes, salts, reveal windows) and the **Pledge Card**.
- The **Favors economy**: wealth, starting wealth, stipend, cash carry, premiums (the
  money sink), reserves, bid tick, `maxBid` / `cheapestCompletion` affordability, the
  wealth floor on dividend clawbacks, `lot_contracts` and multi-lot rationing.
- The **0.90 presumptive-close rule** and per-party "final ballots" held to settlement.
- **The Roll Call** as a Favors payout (`ledger/roll-call.yml`, `31_roll_call.mjs`);
  settlement is now a weekly-lock price fix (§12).
- The **sealed-ballot guard** and `meta.dividends_in` (nothing sealed depends on wealth;
  ledger drift replaces it, §11).
- The **"decided while a ballot is bid"** warning (§11).
- Redraft awards (Kingmaker, Dark Horse, Floor Fight) and their config.
- Firebase paths `ballots/bNN/commits|reveals`, `claims/`, `claimed_ids/` (renamed to
  `signups/`, `team_ids/`).

Kept: the Polymarket ingest and lock recipe, sealed write-once files, git as the
database, Firebase sign-in and the uid register, the site and theme, The Wire, The Floor
Report, GitHub Actions, the guardrails, the calibrator and the rehearsal.

Replaced on 2026-12-07 by the auction draft (history only):

- The **snake draft** (`lib/snake.js`: pick order by rounds, autopick, the draft
  look-ahead `draftCanFinish`, stranding picks) and `lib/feasibility.js` (bipartite
  matching of slots).
- **Roster slots**: the D and R party slots, the two FLEX slots, `roster.slots`, the
  **party-slot floor** (`pool.party_slot_floor`, the `party_slot` lock flag), the entry
  rule, trade slot assignment (`no_slot_assignment`), the waiver add taking the drop's
  slot (`illegal_roster`, `below_floor`).
- **Slot swaps** (`lib/swaps.js`, `waivers.max_swaps`, `swaps` in claim lists and
  transaction records).
- The separate FAAB grant (`waivers.faab_budget`) and the fixed waiver minimum
  (`waivers.min_bid`): FAAB is the unspent draft money; the minimum is the add's minimum
  bid at the lock (`minBid`, 75% of its price in dollars, §4).
- `teams` 4–11 (now 6–8) and the calibration targets `draft_slot_fairness` and
  `supply_failure_share_at_max_teams` under the party-slot floor.

---

## 21. Module plan

One plan for every implementer. "Rewrite" keeps the file name and its role; "new" files
are created; "delete" files are removed with their tests.

### `lib/` (pure)

| Module | Action | Contents |
|---|---|---|
| `market.js` | **rewrite (partly)** | Keep the recipe, eligibility (the quality checks only; no price floor), cross-check, `buildLockRecord` (prices every listed **or rostered** candidate, applies settlement prices, records `meta.nominees`, `meta.draft_sha256`, each candidate's `eligible` and `min_bid`, and the supply check). Party state is `open` / `settled`. |
| `calendar.js` | **rewrite** | Keep the civil-time primitives and `buildEvents`. Replace `buildBallots`, `checkBallots`, `currentBallot`, `lastBallotByParty`, `ballotTag` with `buildWeeks`, `checkWeeks`, `currentWeek`, `weekTag(k)` (`week-NN`), `weekOfDate(date, weeks)`, `draftWindow`. |
| `draft.js` | keep | `seedFrom`, `makeRng`, `seededShuffle` (the only randomness). |
| `auction_draft.js` | **new** (2026-12-07; replaces `snake.js`) | `minBid(p, bidRules(scoring))`, `nominationOrder({teams, order, seed})`, `nominationSeat(i, M)` (the snake), `auctionPool(lock, bid)`, `partyNeed`, `lacking`, `maxBid` (cash less the reserve; `full`, `roster_space`, `party_scarce`), `canAfford`, `skipReason`, `autoNomination`, `replayDraft` (every nominator, sale and the end → rosters, sales, leftover cash, next nominator, errors), `draftBoard`, `emptyDraft`, `renderDraftLog`. Browser-safe (the auction board imports it). |
| `rosters.js` | **rewrite** (2026-12-07) | Bare candidate ids; `rosterRules(league)`, `partyCounts`, `rosterProblem` / `rosterLegal` (`duplicate`, `roster_full`, `party_minimum`), `supplyCheck` / `supplyCapacity` (per party and in total), `draftRosters({teams, sales, cash})` (week 1, FAAB = unspent cash), `applyTransactions`, `replayRosters({teams, draft, transactions, rules})`, `checkRosterInvariants`, `checkRosterFile`. |
| `waivers.js` | **rewrite** | `TEAM_ID`, `CANDIDATE_ID`, `canonicalClaims`, `parseClaims` (drop optional), `validateClaims`, `orderClaims`, `waiverStandings`, `processWaivers` (`eligible` ids and `minBids` from the lock; the roster rules), `FAIL_REASONS`. Browser-safe. |
| `intake.js` | **new** | `intakeProblems` (every roster-independent filing check, used by `scripts/lib/moves.js` for 32 and 33; bids at least `draft.min_bid_floor`) and `limitProblems` (the count caps `waivers.max_claims` and `trades.max_per_side`, also applied by `scripts/lib/league.js runInputs` to files committed straight into `league/`). |
| `trades.js` | **rewrite** | `canonicalTerms`, `parseTerms`, `validateOffer` (the roster rules at submission), `tradeRosters`, `tradeRosterProblem`, `checkVetoes`, `orderTrades`, `processTrades`, `tradeWindow`. Browser-safe. |
| `transactions.js` | **rewrite** | `processWeek` (trades, then waivers, sealed record, next rosters), `inputsText`, `lockInputs` (a lock's eligible ids and minimum bids). |
| `snake.js`, `feasibility.js`, `swaps.js` | **delete** (2026-12-07) | Superseded by the auction draft and slot-free rosters. |
| `schedule.js` | **new** | `roundRobin({teams, seed, cycle})`, `matchupsForWeek(k, …)`, `median`, `h2hRows`. |
| `season.js` | **new** (replaces `economy.js`) | Port `makeRow`, `rowId`, `contribution`, `NA` handling, `scoring_version` stamping and override replay. `moveRows`, `dividendRows`, `weekScores`, `scoreSeason({weeks, locks, rosters, contests, nominees, rulings, config})` → rows per week, totals, records, standings, `ledgerDrift`, `buildState`. |
| `dividends.js` | **rewrite** | Keep `contestSnapshot`, `snapshotIssues`, `dividendValue`, `earlyBonusValue`, `contestLink`, `inForce`, `prepareContests`, `revisionKey`. Replace `holdingBallot` with `rosterWeek`, `creditBallot` with `creditWeek`; points instead of Favors; delete `decidedBeforeSealing`; fold in `scheduledContests`, `sweepPayout`, `earlySweepPayout` from `hold_window.js`. |
| `early_state.js` | rewrite (wording) | Labels and rule lines in points. |
| `settlement.js` | **rewrite** | `settlementLocks({nominees, locks})`, `settlementPrices`, nominee snapshot checks; keep `resolveNominees`, `adjudicationQueue`. |
| `leaderboard.js` | **rewrite** | `rankTeams(entries, {seed})`: total, H2H wins, dividend points, coin flip; `NA` last; `coinFlip` unchanged. |
| `awards.js` | **rewrite** | High Score, The Gavel, Best Pickup, Best Draft Pick (a candidate bought in the draft). |
| `firebase_rules.js` | **rewrite** | Week-windowed rules for `waivers/`, `offers/`, `sent/`, `accepted/`; `team_ids/`, `signups/`; `dbPaths`; length caps from config. |
| `roster.js` | rewrite (rename only) | The team register: `delegates:` → `teams:`, `checkSubmitter({roster, team, uid})`, `proposeRoster`. |
| `overrides.js` | rewrite (keys) | `target.week`; target kinds `move, dividend (refused), h2h, price, manual_award`. |
| `site.js` | **rewrite** | The Floor, the auction board, The Record, rules; matchup and roster renderers; no Favors formatting (`points()` replaces `favors()`). |
| `briefing.js` | rewrite (keys) | Week-keyed prompts and notes; citations of ledger and transaction row ids. |
| `wire.js` | rewrite (small) | `rosteredCandidates(rostersDoc)` replaces `heldCandidates(ballotDoc)`; pool from `week-NN` locks. |
| `locks.js` | rewrite (small) | `SEALED_KINDS = {prices, transactions}`; names `week-NN` and `draft`; `sealedRecordPath(kind, tag)`. |
| `aliases.js`, `classify.js`, `cluster.js`, `na.js`, `schema.js`, `yaml.js` | keep | |
| `auction.js`, `economy.js`, `pledge.js`, `hold_window.js` | **delete** | Superseded as above. |

### `scripts/`

| Script | Action | Role |
|---|---|---|
| `00_validate_config.mjs` | rewrite | All configs, `league/roster.yml`, `draft.yml` (replayed with `lib/auction_draft.js` against the sealed pool lock), `results.yml`, `overrides.yml`, `vetoes.yml`; cross-checks (the roster rules against the parties, the budget against the minimum-bid floor, `win_bonus` multiple of 2 × precision, claim deadline ≤ lock, trade deadline is a lock, calendar reaches past both conventions, `k ≤ 99`). |
| `01_build_config_bundle.mjs` | keep | |
| `03_export_pool.mjs` | rewrite | `generated/pool.js`: the latest lock's free-agent pool and prices. |
| `05_calibrate.mjs` | rewrite | §19. |
| `06_draft.mjs` | **rewrite** (2026-12-07) | `npm run draft`: the order, sales and cash; `--next` (who nominates, who is skipped, the absent-manager nomination, each team's maximum bids, the best available); `--check`; `--import <file>` (check the auction board's export and write `league/draft.yml`); `--board` (writes `site/draft.html` with `lib/site.js`); `--json`. |
| `10_price_lock.mjs` | rewrite | `--week=N` / `--draft`; writes `prices/week-NN.yml` / `prices/draft.yml` with each candidate's `min_bid`; settlement prices; supply report (the draft-pool lock refuses a party short for the teams); lock 0 refuses a draft that is invalid or has not ended. |
| `11_score_week.mjs` | **new** (replaces `11_score_ballot.mjs`) | Recompute the season; write `ledger/week-NN.yml` and `generated/state.js`; report `ledgerDrift`. |
| `12_news_wire.mjs`, `13_daily_snapshot.mjs` | keep (small) | Candidate set = rostered + pool. |
| `20_write_briefing.mjs` | rewrite (keys) | `briefings/week-NN.md`. |
| `21_build_site.mjs`, `24_bundle_site.mjs` | rewrite (small) | New pages. |
| `22_current_week.mjs` | **new** (replaces `22_current_ballot.mjs`) | Phase JSON for Actions. |
| `25_bundle_team.mjs` | **new** (replaces `25_bundle_pledge.mjs`) | Single-file My Team. |
| `30_process_week.mjs` | **new** (replaces `30_resolve_ballot.mjs`) | Trades, then waivers, on the lock's sealed `eligible` and `min_bid`; seals `transactions/week-NN.yml`; writes `rosters/week-(NN+1).yml`. Refuses before the lock is sealed or while the previous week's ledger is stale. |
| `32_file_move.mjs` | **new** (replaces `32_ingest_pledge.mjs`) | The Chair files a claim list or an accepted trade by hand (`planFile`, shared with 33). |
| `33_pull_moves.mjs` | **new** (replaces `33_pull_pledges.mjs`) | §15. |
| `34_pull_teams.mjs` | **new** (replaces `34_pull_claims.mjs`) | Proposes register entries from `signups/` (at most `teams.max`; warns below `teams.min`). |
| `40_firebase_rules.mjs` | keep (inputs change) | |
| `90_rehearse_season.mjs` | rewrite | §19. |
| `99_build_rulebook.mjs` | rewrite | One-page rulebook (§18.10). |
| `31_roll_call.mjs`, `11_score_ballot.mjs`, `22_current_ballot.mjs`, `25_bundle_pledge.mjs`, `30_resolve_ballot.mjs`, `32_ingest_pledge.mjs`, `33_pull_pledges.mjs`, `34_pull_claims.mjs` | **delete** | |
| `scripts/lib/league.js`, `state.js`, `simulate.js`, `firebase.js` | rewrite | Week-keyed loaders (teams from `league/roster.yml`, not a resolved ballot); state shape below; bot managers; read-only REST for the new paths. `io.js` gains the new `paths.*`. |

`package.json` scripts: `draft`, `price-lock`, `score`, `process`, `current`,
`file-move`, `pull-moves`, `pull-teams`, `bundle:team` replace the ballot, pledge and
roll-call entries.

### Browser, workflows, generated files

- `pledge/` → **`team/`** (`index.html`, `team.js`, `firebase.js`, `styles.css`,
  `demo-data.js`).
- `.github/workflows/ballot.yml` + `resolve.yml` → **`week.yml`**: Saturday crons
  (`15 6 * * 6`, and `15 18 * * 6` as a catch-up), asks `23_week_plan` what is due (the
  lock `N` to seal and the lock `P` to process: `N`, or an earlier sealed lock whose run
  never finished), then `10_price_lock --week=N` (pushed at once; needs no Firebase) →
  `33_pull_moves --week=P` → `11_score_week` → `30_process_week --week=P` (pushed) →
  `20_write_briefing` (pushed on its own) → `03_export_pool` → `21_build_site`, commit.
  Concurrency group `weekly-run`. `daily.yml`, `ci.yml` (`npm run bundle:team`),
  `pages.yml` keep their roles.
- `generated/state.js`: `{week, phase, deadlines, teams: [{id, name, faab, roster:
  [{candidate, party, price, min_bid, week_points}], totals: {total, moves, dividends, h2h},
  record: {w, l, t}, rank}], matchups: {current, last}, schedule, trades_pending,
  dividends, pool_ref, as_of}`. `generated/pool.js`: the free-agent pool.
- `media/explainer/` is re-cut for the new format by its own task.
- Docs that follow this file: `AGENTS.md` (layering: `team/` replaces `pledge/`;
  guardrail table; script numbering), `league/README.md` (§14 table),
  `docs/firebase-setup.md` (§15 paths), and the Issue Forms' wording (contests and
  nominees unchanged in shape).

### Config key map (implementers own the files; these are the names)

- `config/league.yml`: `league {name, season, status: setup|drafting|active|settled,
  commissioner_title, commissioner}`, `teams {min: 6, max: 8, expected: 8}`,
  `parties`, `delegates`, `roster {max: 8, min_per_party: 1}`, `calendar` (§13).
  Removed: `managers`, `holdings`, `cards`, `calendar.ballots`, `calendar.defaults`, and
  (2026-12-07) `roster.slots`.
- `config/scoring.yml`: `pool {min_listing_age_days, listing_lookback_days, spread_abs,
  spread_rel, min_volume}` (no price floor), `points {scale: 10000, precision: 1}`
  (2026-12-08; was 100 / 0.1),
  `draft {budget: 100, min_bid_floor: 1, min_bid_fraction: 0.75, note}`, `waivers {max_claims: 10,
  tiebreak_seed}`, `trades {max_per_side: 4}`, `h2h {win_bonus (calibrated), seed}`,
  `endgame {settlement_prices: {nominee: 1.0, others: 0.0}, tiebreak_seed}`, `results`
  (unchanged), `awards {}`, `rulebook {max_words: 600}`, `calibration` (§19: targets may
  carry `min`, `max`, `max_ratio_to_fair` or `report_only`), plus the unchanged `market`,
  `news`, `briefing`.
  Removed: `auction`, `economy`, `endgame.presumptive_threshold`,
  `endgame.settlement_payout`, redraft awards and calibration targets, (2026-12-05)
  `pool.pool_floor`, and (2026-12-07) `pool.party_slot_floor`, `waivers.faab_budget`,
  `waivers.min_bid`, `waivers.max_swaps`.

### Tests (`tests/unit/`)

Delete `auction`, `pledge`, `pledge-scripts`, `economy`, `draft-feasibility` (split),
and the ballot-keyed parts of the rest; (2026-12-07) `snake.test.mjs` and
`slots.test.mjs`. New or rewritten: `auction_draft.test.mjs` (the minimum bid with its
$1 floor and rounding, the snake nomination order with skips and passes, the maximum bid
and its demand-weighted set-aside, a full roster, the end of the draft, illegal sales, leftover cash as
FAAB, the file), `rosters.test.mjs` (composition, supply per party and in total, replay),
`waivers.test.mjs` (ordering, every failure reason, a bid below the lock's minimum, a
full roster needing a drop, a drop leaving a party empty, dropped-this-run, FAAB, the
contest-timing invariant), `trades.test.mjs` (canonical terms, processing order,
deadline, veto, FAAB, uneven trades, a trade leaving nine or no Republican),
`schedule.test.mjs` (circle method even and odd, bye median,
cycle reshuffle), `season.test.mjs` (moves, NA, rulings, settlement week, standings and
tiebreaks), `dividends.test.mjs` (roster-week payee, crediting, revisions, snapshots,
early bonus), `firebase.test.mjs` (generated rules), `price-lock.test.mjs`,
`week-scripts.test.mjs`, `rehearsal.test.mjs`, `rulebook.test.mjs` (one page), plus the
unchanged guardrails, theme, locks, NA, news and freshness tests. Fixtures use `ZZ` ids
only.

---

## 22. Out of scope

Keepers and next-season carry-over, playoffs, lineups / bench, IR, side wagers, props,
in-season team changes (a team leaving mid-season is the Chair's call: its roster stays
and scores), live multi-device bidding software (the auction is run by the Chair on one
board). Leave config room; do not build them.
