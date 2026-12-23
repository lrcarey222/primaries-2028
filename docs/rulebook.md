# Superdelegates — Rules

<!-- GENERATED FILE — DO NOT EDIT. Written by scripts/99_build_rulebook.mjs from config/*.yml.
     Change a rule by changing the config, then run `npm run rulebook`. -->

*The whole game on one page; details in the appendix.*

## The pitch

- A fantasy league for the 2028 presidential nominations, both parties: 6–8 teams, planned around 8.
- Buy **up to 8 candidates** in a **$100** auction and keep them all season.
- Every Friday each candidate's Polymarket price is locked. A price from 0.220 to 0.254 scores **+340 points**.
- Primaries pay bonus points for delegates won; the early states pay extra.
- Each week you face one team: outscore them for **+260**.
- Spare draft money buys free agents; trades too. Most points wins. Virtual points only.

## The draft: an auction

Every team has **$100**. On a live call, teams take turns to **nominate** a candidate; anyone bids up in whole dollars and the highest bid buys. The nomination order is random and snakes: first to last, then back.

- **Minimum bid:** 75% of the price × $100, rounded up, at least **$1** (0.200 opens at $15).
- Keep enough to buy one of each party; the board shows your maximum bid.
- Once you hold both parties you may pass; when every team passes in turn, the draft ends.
- **Unspent money is your season's waiver budget.**

**Draft-sheet note:** *Favourites are usually worth bidding well above their minimum. Cash saved for waivers buys little: after the draft the free-agent pool usually holds only a few percent of each party's chances.*

## Your roster

- **Up to 8 candidates**; every one scores every week.
- **At least 1 Democrat and 1 Republican** at all times.

**House rule:** don't trade on Polymarket to move your own candidates' prices; the 7-day trimmed mean blunts one-day spikes.

## Points

Every candidate on your roster scores 10,000 × its weekly price change, in whole points: 0.220 → 0.254 is **+340**, 0.254 → 0.231 is **-230**. Points stay with whoever had the candidate that week.

## Waivers (FAAB)

Add a free agent with a blind claim on My Team (whole dollars) by Friday 21:00, bidding at least its **minimum bid at that lock**. Highest bid wins (ties: the team lower in the standings); you pay your bid; the add scores from the next week. A full roster must name a drop.

## Trades

Trade candidates (up to 4 a side, uneven counts allowed) and waiver dollars with any team, keeping both rosters legal; a candidate for dollars alone is fine. Accepted on My Team by Friday 21:00, it happens at that lock. The Chair vetoes only collusion. Trade deadline: the 2028-03-03 lock.

## Head-to-head bonus

Each week you play one team on a fixed round robin; the higher week score earns **+260** (a tie: +130 each). A team on a bye plays the league median.

## Delegate dividends and the early-state bonus

Each primary or caucus pays the team holding a candidate that week 10,000 × 0.5 × delegates won ÷ the party's pledged total: sweeping every delegate all season is worth 5,000 points. Early contests also pay 10,000 × 0.05 × delegates won ÷ that contest's delegates, so sweeping one is worth **+500**.

## End of the season

When the Chair records a party's nominee, at the next lock the nominee's price becomes 1.000 and every rival's 0.000, and that last move scores. Once both parties settle, the most total points wins **The Gavel**.

## Key dates

All America/New_York and **proposed** until the Chair confirms them.

| When | What |
|---|---|
| Fri 2027-01-01 21:00 | Team signups close |
| Fri 2027-01-01 | Draft pool locked |
| by Thu 2027-01-07 21:00 | The auction draft |
| Fri 2027-01-08 | Opening prices (lock 0) |
| Fri 2027-01-15 | Week 1 scored; first waivers and trades |
| Every Friday | Claims close 21:00; prices lock 23:59 |
| 2028-01-22 – 2028-02-29 | Early contests |
| Fri 2028-03-03 | Trade deadline |
| 2028-08-07 – 2028-08-10 | Democratic National Convention |
| TBD | Republican National Convention |

## Appendix: details for the curious

Every number here is read from the configs when this file is generated, and every example is computed by the scorer's own code, so there is no second copy of the rules to fall out of date. Examples use fictional candidates (`D-ZZALPHA`, …) and made-up prices.

### The week

Lock `k` is Friday 23:59:59 America/New_York. Week `k` runs from just after lock `k−1` to the end of lock `k`'s day; the rosters for week `k` are fixed at lock `k−1`. Lock 0 (2027-01-08) only sets opening prices.

| When | What |
|---|---|
| Just after lock `k−1` | Week `k` starts. Claims and trade offers for lock `k` open. |
| Friday 21:00 | **Claim deadline.** Claims freeze; a trade not accepted by now lapses; everyone's claims become readable. |
| Friday 23:59:59 | **Lock `k`.** Every candidate's price and minimum bid for the week are fixed. |
| The weekly run (early Saturday) | Seal the prices; score week `k`; process **trades, then waivers**; publish the week `k+1` rosters and the site. |

Nothing between locks scores. The daily refresh of prices on The Floor is a live projection only.

### The price

Prices are probabilities between 0 and 1, from Polymarket (CLOB API, price history and quotes). At each lock:

- take the daily prices for the **7 days** ending on the lock day, carrying the last price over days with no data;
- at least **4** must be real prices, or the price is **NA** (unknown), never zero;
- drop the **1** highest and **1** lowest, average the rest, round to **0.001**.

Because it averages a week, the locked price lags the live one: a candidate surging just before a lock tends to score again the next week. That is public information, and waiver bids can price it.

**House rule.** Do not trade on Polymarket to move your own candidates' prices, or a free agent's minimum bid, before a lock. The code cannot detect it; it is a rule between friends. Dropping the highest and lowest days of the 7 blunts a one-day spike, and a complaint goes to the Chair as an appeal.

Cross-check: PredictIt (public market data feed). A gap larger than **0.02** or **0.25 × the price** (whichever is larger) flags the candidate for the Chair; a flag never changes a price by itself. *(Not running yet: this source's terms are still being checked.)*

### Free agents, eligibility and the minimum bid

A candidate is **eligible** at a lock if their market passes every quality check: a valid price (not NA); the market at least **14 days** old and active, with a spread of at most **0.01** or **0.5 × the midpoint** (whichever is larger) and at least **10,000** USD traded; and their party not settled. There is **no price floor**: an eligible long shot can be bought for $1.

Every candidate with a price has a **minimum bid** at each lock:

```
minimum bid = max($1, ceil(0.75 × price × $100)), the price first rounded to 0.001
```

| Price | Minimum bid |
|---|---|
| 0.200 | $15 |
| 0.216 | $17 |
| 0.004 | $1 |

The draft uses the draft-pool lock's minimum bids; a waiver claim uses the minimum bid at the lock that processes it. A candidate whose price is NA has none and cannot be bought or claimed. Each lock record seals every candidate's eligibility and minimum bid, and every move at that lock reads them.

A **free agent** is an eligible candidate on no roster. New candidates join the pool at the first lock they pass. The auction board and The Floor list the pool by price with each candidate's minimum bid. Eligibility gates only **joining a roster** (a draft sale or a waiver add): a rostered candidate who stops being eligible stays and keeps scoring.

The draft-pool lock refuses to seal unless every team could hold 1 Democrat and 1 Republican: at least teams × 1 eligible candidates of each party. Fewer than teams × 8 eligible in all is only a warning (rosters need not be full). At weekly locks a thin pool is only reported.

### The auction draft

- **Teams** are the ones in the team register (`league/roster.yml`) when the draft starts, 6 to 8; signups close 2027-01-01 21:00.
- **Pool and prices.** The draft-pool lock (2027-01-01) fixes who can be bought, the board's prices and every minimum bid. It scores nothing: week 1 starts from lock 0's prices.
- **Budget.** Every team has **$100**, in whole dollars. What it does not spend is its season FAAB: there is no other waiver money.
- **Order.** The Chair sets an order the league agrees, or the sorted team ids are shuffled with a seed nobody controls (by default the hash of the draft-pool lock file). Nomination turns **snake** through it: first to last, then last to first, and so on.
- **A nomination.** The team whose turn it is names any unsold candidate in the pool and an opening bid of at least that candidate's minimum bid (and no more than its own maximum bid). Bidding is open and ascending in whole dollars; the highest bid wins, and the first to bid an amount wins a tie. The Chair records the sale: candidate, team, price.
- **Rosters.** At most **8** candidates, and each team must finish with 1 Democrat and 1 Republican.
- **Maximum bid.** A team's cash, less what it must keep back for each party it would still lack after buying the candidate on the block. Every team still lacking that party competes for the same cheap candidates: if, after the purchase, those teams need W of the party between them (this team included), the team keeps back the dearest of the party's W cheapest minimum bids, not merely the cheapest, which another team may buy first. A full team cannot bid. A team may not buy a candidate that would leave it too few places for the parties it still lacks, and a team that already holds a party may not buy one of that party's cheapest candidates while teams still lacking the party need them (with W teams lacking it, its W cheapest minimum bids stay for them, candidates at the same price counted together).
- **Skips and passes.** A team that is full, or whose maximum bid is below every available minimum bid, is skipped. Any other team nominates or passes; a team still lacking a party may not pass. **The draft ends** when every team has passed or been skipped since the last sale. Unsold candidates are free agents.
- **Absent manager:** the Chair nominates the highest-priced available candidate of a party the team lacks that it can afford, at its minimum bid; a team lacking nothing passes.
- Sales are recorded in `league/draft.yml`, exported by the auction board. Lock 0 seals its hash; a mistaken sale is fixed by a trade or a ruling, never by editing the record.

**Worked example: a maximum bid.** `m3` holds `D-ZZALPHA` and `D-ZZCHARLIE` (no Republican) and $50; `m5` also lacks one. Unsold: `D-ZZDELTA` (0.087, $7), `R-ZZECHO` (0.310, $24), `R-ZZSIERRA` (0.052, $4), `R-ZZOSCAR` (0.004, $1).

| On the block | Minimum bid | Kept back | Maximum bid |
|---|---|---|---|
| `D-ZZDELTA` | $7 | $4 | $46 |
| `R-ZZECHO` | $24 | $0 | $50 |

Bidding on `D-ZZDELTA`, `m3` keeps back $4: 2 teams each need a Republican, so it keeps back the dearest of that party's 2 cheapest minimum bids. `R-ZZECHO` fills the party it lacks, so it may bid all $50.

**Draft-sheet note** (on the board too): *Favourites are usually worth bidding well above their minimum. Cash saved for waivers buys little: after the draft the free-agent pool usually holds only a few percent of each party's chances.*

### Rosters

A roster holds **up to 8** candidates and, at every moment after the draft, **at least 1 Democrat and 1 Republican**. That is the only rule: there are no positions, no lineup and no bench, and every rostered candidate scores every week. Rosters need not be full or the same size. A candidate is on at most one roster.

Rosters change only through trades and waiver claims at a weekly lock, trades first. A move that would leave a roster with more than 8 candidates or without 1 Democrat and 1 Republican fails.

### Points

```
move       = 10,000 × (price at lock k − price at lock k−1), rounded to the whole point
week score = moves + delegate dividends credited at lock k
season     = moves + dividends + head-to-head bonuses
```

A candidate added at lock `k` scores for the new team from lock `k`'s price onward; the old team keeps every point scored before. If a price is NA, the move, that team's week and its season total are NA until the Chair records a price ruling; an NA team is listed after the ranked teams, never as 0.

**Worked example: one roster, one week.**

| Candidate | Lock 11 | Lock 12 | Move |
|---|---|---|---|
| `D-ZZALPHA` | 0.220 | 0.254 | +340 |
| `R-ZZECHO` | 0.310 | 0.342 | +320 |
| `D-ZZCHARLIE` | 0.081 | 0.077 | -40 |
| `R-ZZFOXTROT` | 0.004 | 0.006 | +20 |
| **Week score** (`m3`) | | | **+640** |

### Waivers and FAAB

A team's FAAB is the draft money it did not spend, plus or minus dollars moved in trades. FAAB earns nothing, can be traded, and is worth nothing at the end.

A claim is `{add, drop, bid, priority}`; a team may file up to **10** a week, and the last version filed by the claim deadline counts. `drop` may be empty while the roster has room; with 8 on it, a claim must name a drop. Every add is a claim: there is no first-come pickup. At the lock, after trades, every claim of every team is put in one order:

1. bid, highest first;
2. the team **lower** in the standings published after the previous week (week 1: the nomination order, the last seat lowest);
3. a seeded coin flip per team;
4. the team's own priority (so priority only orders your own equal bids).

Claims are then tried **once each**, in that order. The bid must be at least the add's **minimum bid at that lock** (max($1, ceil(0.75 × price × $100)) on the lock's price), and the roster after the claim must keep 1 Democrat and 1 Republican. A claim fails with the first reason that applies: `not_eligible`, `taken`, `dropped_this_run`, `below_minimum`, `drop_gone`, `roster_full`, `insufficient_faab`, `party_minimum`. On success the bid is paid (pay what you bid), `add` joins, and `drop` becomes a free agent from the **next** week's run.

**Claims after a contest gain nothing from it.** A claim processed at lock `k` rosters the candidate from week `k+1`, and every contest you could know about by the claim deadline falls in week `k` or earlier, so it pays the old roster.

**Worked example: a waiver run** (standings m1, m2, m3, m4, m5, first to last; free agents at this lock: `D-ZZDELTA` 0.087, `D-ZZGOLF` 0.031, `R-ZZSIERRA` 0.052, `R-ZZOSCAR` 0.004, `D-ZZXRAY` 0.002; `m4` holds 8).

| Order | Team | Add | Drop | Bid | Minimum | Outcome |
|---|---|---|---|---|---|---|
| 1 | m4 | `D-ZZDELTA` | `D-ZZUNIFORM` | $14 | $7 | **won** |
| 2 | m2 | `D-ZZDELTA` | `R-ZZNOVEMBER` | $9 | $7 | failed: `taken` |
| 3 | m5 | `D-ZZGOLF` | `R-ZZROMEO` | $8 | $3 | failed: `party_minimum` |
| 4 | m4 | `D-ZZGOLF` | `D-ZZUNIFORM` | $6 | $3 | failed: `drop_gone` |
| 5 | m2 | `D-ZZGOLF` | — | $6 | $3 | **won** |
| 6 | m1 | `R-ZZSIERRA` | `D-ZZBASIL` | $3 | $4 | failed: `below_minimum` |
| 7 | m4 | `R-ZZOSCAR` | — | $2 | $1 | failed: `roster_full` |
| 8 | m3 | `R-ZZOSCAR` | — | $1 | $1 | **won** |
| 9 | m1 | `D-ZZXRAY` | — | $1 | $1 | **won** |

m4's $14 beats m2's $9 for `D-ZZDELTA`. The two $6 bids on `D-ZZGOLF` tie, so m4, lower in the standings, goes first, but its drop `D-ZZUNIFORM` is already gone, so m2 wins. `R-ZZSIERRA`'s minimum bid at this lock is $4, so m1's $3 fails. m5's claim would leave it without 1 Democrat and 1 Republican, so it fails. m4 holds 8 and named no drop. A long shot's minimum is $1, and $1 won `R-ZZOSCAR`. FAAB after: m1 $39, m2 $55, m3 $87, m4 $26, m5 $12.

### Trades

- **Terms:** candidates and whole FAAB dollars either way, at most **4** candidates a side; the counts may differ (two for one, one for three). A side may give dollars only (a candidate for cash), but at least one candidate must move, and a side that gives no candidate gives at least $1: dollars for dollars is not a trade.
- **Rosters:** after the trade both teams must hold at most 8 candidates and at least 1 Democrat and 1 Republican.
- **Propose** on My Team during the week. The proposer may **withdraw** and the other team may **decline** until it is accepted.
- **Accept** by the claim deadline, or the offer lapses. An accepted trade is public at once and binding.
- **Veto:** the Chair may veto for collusion only, before the lock, recorded in `league/vetoes.yml`; never a trade the Chair's own team is in.
- **Processed** at the lock, before waivers, in order of acceptance. It fails (`after_deadline`, `asset_gone`, `insufficient_faab`, `roster_full`, `party_minimum`) if the lock is past the deadline, a candidate has left the team giving it, a side cannot cover its dollars, a side would hold more than 8, or a side would be left without a party.
- **Deadline:** the last lock that processes trades is 2028-03-03 (lock 60). Waivers run all season.

### Head-to-head matchups

The schedule is a round robin by the circle method: everyone meets everyone once a cycle (7 weeks with 8 teams), then the order is reshuffled with a seed and it starts again. The whole schedule follows from the config and the team register, so The Floor shows the coming matchups in advance.

A matchup compares the two **week scores** (moves plus dividends credited that week). The higher one earns **+260**; a tie (equal to the whole point) splits it (+130 each); the lower earns 0. With an odd number of teams the team on the bye is compared with the median of the others' week scores, exactly (with an even number of others it can fall halfway, on a multiple of 0.5, so it is never rounded into a tie). Every team gets a result every week, and The Floor shows each team's W–L–T. Matchups run until the season ends.

**Worked example: one week of matchups.**

| Team | Week score | Against | Their score | Result | Bonus |
|---|---|---|---|---|---|
| m1 | +40 | m2 | +40 | tie | +130 |
| m2 | +40 | m1 | +40 | tie | +130 |
| m3 | +640 | m5 | +290 | win | +260 |
| m5 | +290 | m3 | +640 | loss | 0 |
| m7 | +200 | the median (bye) | +165 | win | +260 |


### Delegate dividends

After each contest the Chair records the **pledged delegates** each candidate won there, citing a source. Every candidate is paid to the team that rostered it in the **week containing the contest date**:

```
dividend = 10,000 × 0.5 × delegates won ÷ the party's pledged delegates, rounded to the whole point
```

| Party | Pledged delegates | Points per 100 won | Status |
|---|---|---|---|
| D | 3,949 | 127 | proposed — 2024 figure; the Chair confirms once the 2028 delegate selection rules are final |
| R | 2,429 | 206 | proposed — bound delegates; 2024 figure; the Chair confirms once the 2028 rules and state allocations are final |

A candidate who won **every** pledged delegate of their party would earn **5,000** points across the season. Only pledged delegates count; delegates won by anyone outside the league's candidates pay nobody, and a candidate on no roster that week pays nobody.

**The early-state bonus.** Each **early** contest also pays, split by that contest's **own** delegates:

```
early-state bonus = 10,000 × 0.05 × delegates won there ÷ the delegates that contest awards, rounded to the whole point
```

It goes in the same dividend row, whose details show both parts. Sweeping one early contest is worth **+500**, however small the state, by design. **So dividends pay at most 5,000 points per candidate across the season, plus 500 for each early contest swept.** A result pays the bonus only when the Chair links it to its early contest in the calendar and records how many delegates the contest awards.

| Date | Early contest | Party |
|---|---|---|
| 2028-01-22 | Democratic primary, South Carolina | D |
| 2028-02-01 | Democratic caucuses, Nevada | D |
| 2028-02-08 | Democratic primary, New Hampshire | D |
| 2028-02-15 | Democratic primary, New Mexico | D |
| 2028-02-22 | Democratic primary, Michigan | D |
| 2028-02-29 | Democratic primary, Virginia | D |
| TBD | Republican caucuses, Iowa | R |

**Who is paid.** Week `k` holds the contests dated after lock `k−1`'s day, up to and including lock `k`'s day (a lock is the end of its day, after the polls close). A contest on or before lock 0's day, or after the season's last lock, pays nobody.

**When it is paid.** At the first lock at or after the moment the Chair records the result **that has seen it** (each lock seals the results recorded by then), and never before the lock that ends the contest's week. It counts in the week score of the lock that credits it, and so in that week's matchup, while the team paid is the contest week's roster. A result recorded after the season's last lock is never paid.

**Corrections.** Counts change as states certify. The Chair records a new **revision**, never an edit. The next lock writes a `dividend_adjustment` row worth the new value minus what was already paid, to the **same** team, even if it has since dropped or traded the candidate. Adjustments can be negative. Editing or deleting a revision a lock has seen is a scoring error: put it back and add a new revision.

Rows are `wNN:<team>:<candidate>:dividend:<contest id>` (and `…:dividend_adjustment:…`), where `NN` is the lock that credited it.

**Worked example: a dividend and a correction.** `m3` rosters `D-ZZALPHA` in week 62. The *Democratic primary, First State (fictional)* is held on **2028-03-13**. `D-ZZALPHA` wins **240** of the party's 3,949 pledged delegates; `D-ZZCHARLIE` wins 160 but is on no roster, so pays nobody.

- Recorded 2028-03-14 10:00, credited at lock 62 (2028-03-17): 10,000 × 0.5 × 240 ÷ 3,949 = **304**.
- Certified as 256, recorded 2028-03-19 10:00, after that lock, so credited at lock 63 (2028-03-24): 324 minus the 304 already paid = **+20**.

| Ledger row | Points |
|---|---|
| `w62:m3:D-ZZALPHA:dividend:dem-2028-zz-first-state` | +304 |
| `w63:m3:D-ZZALPHA:dividend_adjustment:dem-2028-zz-first-state` | +20 |
| **Total** for this candidate and contest | **324** |

**Worked example: the early-state bonus.** `m3` rosters `D-ZZALPHA` in week 57. The *Democratic primary, Early State (fictional)*, an early contest held on **2028-02-07**, awards **24** delegates; `D-ZZALPHA` wins **12**. Recorded 2028-02-08 10:00, credited at lock 57 (2028-02-11):

- Delegate part: 10,000 × 0.5 × 12 ÷ 3,949 = **15**.
- Early-state bonus: 10,000 × 0.05 × 12 ÷ 24 = **250**.

| Ledger row | Delegate part | Early-state bonus | Points |
|---|---|---|---|
| `w57:m3:D-ZZALPHA:dividend:dem-2028-zz-early-state` | 15 | 250 | +265 |

### Settlement, standings and awards

**Settlement.** A party settles at the first lock after the Chair records its nominee (in `league/results.yml`, with a source). At that lock the nominee's price is **1.000** and every other candidate's of that party **0.000**, instead of the market's, and the move scores like any week: a nominee at 0.620 scores **+3,800**, a rival at 0.300 **-3,000**. After that the party's candidates score nothing more and cannot be claimed; they stay on rosters until dropped (a drop must still leave 1 Democrat and 1 Republican), and their dividends for earlier weeks still pay.

**Season end.** The season ends at the lock where the second party settles. That week is scored, and the standings are final.

**Standings** (The Floor) rank teams by season total. Ties: more head-to-head wins (a tie counts half), then more dividend points, then a seeded coin flip.

**Awards** (bragging rights, never points): **High Score** each week; for the season, **The Gavel** (the champion), **Best Pickup** (most points from a waiver add for the team that added it) and **Best Draft Pick** (most points from a candidate bought in the draft for the team that bought it).

### Calendar

Locks every 7 days from lock 0 on 2027-01-08 to 2028-09-29 (lock 90, a guard that runs past both conventions; the Chair extends it if a party is still open). Claim deadline: 21:00 on each lock day.

Scheduled contests and conventions (the schedule only: a contest scores once the Chair records its result). An **early** contest also pays the early-state bonus.

| Date | Event | Status |
|---|---|---|
| 2028-01-22 | Democratic primary, South Carolina (**early**) — Early-state order confirmed by DNC vote, 2026-08-15. | confirmed |
| 2028-02-01 | Democratic caucuses, Nevada (**early**) — Early-state order confirmed by DNC vote, 2026-08-15. | confirmed |
| 2028-02-08 | Democratic primary, New Hampshire (**early**) — Early-state order confirmed by DNC vote, 2026-08-15. | confirmed |
| 2028-02-15 | Democratic primary, New Mexico (**early**) — Early-state order confirmed by DNC vote, 2026-08-15. | confirmed |
| 2028-02-22 | Democratic primary, Michigan (**early**) — Early-state order confirmed by DNC vote, 2026-08-15. | confirmed |
| 2028-02-29 | Democratic primary, Virginia (**early**) — Early-state order confirmed by DNC vote, 2026-08-15. | confirmed |
| 2028-03-07 | Super Tuesday — Date confirmed; the participating states are still proposed. | confirmed |
| 2028-08-07 – 2028-08-10 | Democratic National Convention — Dates confirmed; host city to be announced. | confirmed |
| TBD | Republican caucuses, Iowa (**early**) — First in the Republican order (order confirmed); date not yet set, expected January 2028. | tbd |
| TBD | Republican National Convention — Host city confirmed as Houston; dates to be announced. | tbd |

### The Wire and the Floor Report (never scored)

The market already prices the news, so news never scores. **The Wire** collects coverage of every rostered and free-agent candidate, merges republished stories, and tags each with one of: `launch`, `exploratory`, `endorsement`, `poll`, `fundraising`, `debate`, `early_state_travel`, `staff`, `legal`, `withdrawal`, `other`. When a rostered candidate moves by **0.03** or more over 7 days, the top 3 stories are shown as context, not cause.

**Contest results are not news.** Delegates won are a recorded fact, entered by the Chair with a source, and score only as delegate dividends.

**The Floor Report** is a weekly note (300–600 words) about the managers' decisions: waiver overbids, drops that then surged, lopsided trades, blowouts. Every figure cites a ledger or transaction row; if it cannot, there is no report that week.

### Sources

| Source | Used for | Status |
|---|---|---|
| Polymarket (Gamma API, market metadata) | scoring | verified |
| Polymarket (CLOB API, price history and quotes) | scoring | verified |
| PredictIt (public market data feed) | crosscheck | needs verification |
| GDELT DOC 2.0 API | context | verified |
| FEC API (openFEC) | context | verified |
| Wikimedia pageviews API | context | needs verification |
| The Chair's manual entry | results | verified |

A source is fetched live only once someone has read its terms. Blocked sources are never used.

### Rulings, sealed records and appeals

Price locks and each week's transactions are **sealed** when written: each has a hash beside it, and any later edit fails the league's checks. A correction is never an edit. The Chair records a **ruling** in `league/overrides.yml`, keyed by week and citing a source, and the scorer applies it every time it runs, so re-scoring never reverses a ruling. A ruling never re-runs a sealed waiver run or trade.

To **appeal**, open the Appeal form and cite the row: `wNN:<team>:<candidate or _>:<kind>` (for example `w12:m3:D-ZZALPHA:move`), `wNN:waiver:<team>:<priority>` or `wNN:trade:<id>`. A wrong delegate count is not a ruling: the Chair records a new revision of the contest, and the next lock pays the difference.

### Where things are

- **The Floor**: standings, this week's matchups and last week's results, every roster with its FAAB, pending trades, the free agents by price with each one's minimum bid, the house rule and the calendar.
- **The auction board** (draft night): the order and whose nomination it is, each team's cash, roster and maximum bid, the candidates still available by price with their minimum bids, the sales so far and the draft-sheet note.
- **The Record**: every week's ledger rows, every sealed transaction with its audit line, every contest and ruling.
- **The Wire** (news, context only) and **The Floor Report** (the weekly archive).
- **My Team**: sign in with an email link, see your roster, FAAB and matchup, file waiver claims, and propose, accept, decline or withdraw trades. If the league server is switched off or unreachable, send the block the page shows to the Chair, who files it for you; the last submission counts.
