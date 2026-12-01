# Superdelegates — Rulebook

<!-- GENERATED FILE — DO NOT EDIT. Written by scripts/99_build_rulebook.mjs from config/*.yml.
     Change a rule by changing the config, then run `npm run rulebook`. -->

A private fantasy league for the 2028 US presidential nominations, both parties (D and R). 6–9 delegates (planned around 8). All times America/New_York.

You are a **delegate**. The Chair runs the league. The currency is **Favors**, written ƒ. Virtual only: nothing here is money and nothing here is a forecast.

Every number in this document is read from the configs at generation time, and the worked example is computed from them. There is no second copy of the rules to fall out of date.

Scoring version **0.1.0** — **provisional**: the economy has not been calibrated yet, so these values may change before the First Ballot.

## How a ballot works

The season is a series of **ballots**. Each one:

1. **Price lock.** At the end of the lock day, every candidate's reference price is fixed from the prediction market and the pool of candidates on offer is frozen. The lock file is sealed: it cannot be edited afterwards.
2. **Cash-out.** Stakes bought at the previous ballot are valued at the new lock price, and every primary or caucus result recorded since the last lock pays its **delegate dividends**. Your wealth for this ballot is your cash, plus your stakes at the new prices, plus the stipend, plus your dividends.
3. **Pledge window.** You fill in a **Pledge Card**: up to **8** bids, in order of preference. You post its commitment hash before the commit deadline, then reveal the card after it.
4. **Resolution.** Every reveal is checked against its commitment, and the sealed-bid auction is run. The result is sealed too.
5. **Hold** until the next lock. Prices shown between locks are for display; nothing between locks scores. A contest held while you hold a stake pays that stake, at the next lock after the Chair records the result.

## The calendar

A lock dated a day takes that day's prices: the lock is the end of that day. Every ballot is *proposed* until the Chair confirms it.

| # | Ballot | Price lock | Commit by | Reveal by | Status |
|---|---|---|---|---|---|
| 1 | First Ballot | 2026-12-11 | 2026-12-13 21:00 | 2026-12-14 21:00 | proposed |
| 2 | Second Ballot | 2027-02-12 | 2027-02-14 21:00 | 2027-02-15 21:00 | proposed |
| 3 | Third Ballot | 2027-04-23 | 2027-04-25 21:00 | 2027-04-26 21:00 | proposed |
| 4 | Fourth Ballot | 2027-07-23 | 2027-07-25 21:00 | 2027-07-26 21:00 | proposed |
| 5 | Fifth Ballot | 2027-10-22 | 2027-10-24 21:00 | 2027-10-25 21:00 | proposed |
| 6 | Sixth Ballot | 2028-01-07 | 2028-01-09 21:00 | 2028-01-10 21:00 | proposed |
| 7 | Seventh Ballot | 2028-02-04 | 2028-02-06 21:00 | 2028-02-07 21:00 | proposed |
| 8 | Eighth Ballot | 2028-03-03 | 2028-03-05 21:00 | 2028-03-06 21:00 | proposed |
| 9 | Ninth Ballot | 2028-03-24 | 2028-03-26 21:00 | 2028-03-27 21:00 | proposed |
| 10 | Tenth Ballot (last for D, R) | 2028-05-19 | 2028-05-21 21:00 | 2028-05-22 21:00 | proposed |

Each party's last scheduled ballot: D ballot 10, R ballot 10. A party can close earlier (see *The endgame*).

Scheduled contests. This is the schedule only: a contest scores once the Chair records its result (see *Delegate dividends*). A contest marked **early** also pays the **early-state bonus**.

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

## The reference price

Prices are probabilities between 0 and 1, from Polymarket (CLOB API, price history and quotes).

- Take the daily prices for the **7 days** ending on the lock day, carrying the last price forward over days with no data.
- At least **4** of those days must have a real price, or the candidate's price is **NA** (unknown) — never zero.
- Drop the **1** highest and **1** lowest day, average the rest, and round to **0.001**.
- Cross-check: PredictIt (public market data feed). If the two disagree by more than the larger of **0.02** and **0.25 × the price**, the candidate is flagged for the Chair to review. A flag never changes a price by itself; a correction is a recorded ruling. *(Not yet running: this source's terms are still being checked.)*

## The pool

A candidate is on offer at a ballot only if, at the lock:

- the reference price is at least **0.01**;
- the market has been listed for at least **14 days**;
- the market is active and its spread is at most the larger of **0.01** and **0.5 × the midpoint**;
- the market has traded at least **10,000** (USD) in lifetime volume;
- the candidate's party is still open.

Normally one stake is offered per candidate. When a party's field narrows, each of its candidates offers `max(1, ceil(delegates × 1 ÷ eligible candidates))` identical stakes, so that every delegate can always meet the holding rules.

## Pledge Cards and the auction

A **stake** is **100 contracts** on one candidate. Its **reserve** is 100 × the lock price (a 0.220 candidate's reserve is ƒ22.0). Bids are multiples of **ƒ0.1** and must be at least the reserve.

Each ballot you must end up holding **2–3 stakes**, with at least **1** from each open party. Your card lists at most **8** bids in order of preference; the total may exceed your wealth — affordability is checked as stakes are awarded.

**Sealed bids.** Your card is hashed with a secret salt in your browser. Post the hash (the commitment) before the commit deadline; post the card and salt (the reveal) after it and before the reveal deadline. A reveal posted early is rejected — it would show everyone your card. A missing or non-matching reveal counts as an empty card, and your cash carries over.

**Resolution.**

1. *Highest bid first, second price.* Among all valid bids on all unsold stakes, the highest wins. You pay the larger of the reserve and the best bid on that stake from a different delegate, rounded up to the tick — never more than you bid. A bid is valid only if you could still afford the cheapest way to complete your holdings after winning it. Ties go to the bid ranked higher on its card, then to a seeded draw whose seed is built from every commitment and every revealed salt, so no one can steer it. Repeat until no valid bids remain.
2. *Minimum fill at reserve.* A delegate still short of the holding rules is given their highest-ranked remaining card entry that is unsold and affordable, at reserve. Nobody is ever given a candidate they did not list.

The amount paid above the reserve is the **premium**. Premiums are destroyed — the only money that leaves the league.

## Wealth

Everyone starts with **ƒ100.0**. After each ballot:

```
cash        = wealth − prices paid
next wealth = cash × 1
            + Σ 100 × (each stake's price at the next lock)
            + ƒ5.0 stipend
            + delegate dividends credited at the next lock
```

A stake's gain is bounded: it can never be worth more than ƒ100.0. There are no percentage returns: a candidate moving from 0.001 to 0.003 is worth ƒ0.2, not "+200%".

The stipend (ƒ5.0) is at least twice the price of the cheapest possible stake plus a tick (ƒ2.2), so nobody can be frozen out.

Every change to your wealth is a ledger row you can check: `mark` (price movement of a stake), `premium`, `cash_carry`, `stipend`, `dividend` and `dividend_adjustment` (see *Delegate dividends*; an early contest's early-state bonus is part of the same row) and, at the end, `settlement`. If a price is NA, your row and your wealth are NA until the Chair records a ruling.

### Worked example

Fictional candidates, made-up prices; every rule is the configured one.

You enter a ballot with **ƒ100.0**. At the lock, Zara Alpha (`D-ZZALPHA`) is 0.220 (reserve ƒ22.0) and Zeke Bravo (`R-ZZBRAVO`) is 0.090 (reserve ƒ9.0).

- You bid ƒ24.5 on Zara Alpha; the best rival bid is ƒ23.5. You win and pay **ƒ23.5** — a premium of **ƒ1.5**.
- You win Zeke Bravo in the minimum fill at reserve: **ƒ9.0**, no premium.
- Cash left: ƒ100.0 − ƒ23.5 − ƒ9.0 = **ƒ67.5**.

At the next lock Zara Alpha is 0.250 and Zeke Bravo is 0.060:

- Next wealth = ƒ67.5 × 1 + ƒ25.0 + ƒ6.0 + ƒ5.0 = **ƒ103.5**.

| Ledger row | Value |
|---|---|
| `mark` D-ZZALPHA: 100 × (0.250 − 0.220) | +ƒ3.0 |
| `mark` R-ZZBRAVO: 100 × (0.060 − 0.090) | −ƒ3.0 |
| `premium` | −ƒ1.5 |
| `cash_carry` | ƒ0.0 |
| `stipend` | +ƒ5.0 |
| **Change** (ƒ103.5 − ƒ100.0) | **+ƒ3.5** |

## Delegate dividends

Primary and caucus results score directly. After each contest the Chair records the **pledged delegates** each candidate won there, citing a source, and every stake on a candidate held over the contest's date is paid:

```
dividend = 100 × 0.5 × delegates the candidate won ÷ the party's pledged delegates
```

rounded to ƒ0.01. The pledged totals:

| Party | Pledged delegates | A stake earns per 100 won | Status |
|---|---|---|---|
| D | 3,949 | ƒ1.27 | proposed — 2024 figure; the Chair confirms once the 2028 delegate selection rules are final |
| R | 2,429 | ƒ2.06 | proposed — bound delegates; 2024 figure; the Chair confirms once the 2028 rules and state allocations are final |

A candidate who won **every** pledged delegate of their party would pay **ƒ50.0** per stake across the whole primary season (100 × 0.5), against ƒ100.0 for the nominee at The Roll Call. Only pledged delegates count; delegates won by anyone outside the pool (uncommitted, say) pay nobody.

**The early-state bonus.** By that formula a small early state pays pennies, yet the early contests shape the race. So each **early** contest also pays every stake held over it an **early-state bonus**, split by that contest's **own** pledged delegates rather than the party's total:

```
early-state bonus = 100 × 0.05 × delegates the candidate won there ÷ the delegates that contest awards
```

rounded to ƒ0.01 and added to the same dividend: one row per stake and contest, whose details show both parts (the delegate part and the early-state bonus). Sweeping every delegate in one early contest pays **ƒ5.0** per stake (100 × 0.05), however few delegates the state awards: the bonus does not grow with a state's size, by design. **So delegate dividends pay at most ƒ50.0 per stake across the season, plus ƒ5.0 for each early contest swept.**

The early contests (marked in the calendar above):

| Date | Early contest | Party |
|---|---|---|
| 2028-01-22 | Democratic primary, South Carolina | D |
| 2028-02-01 | Democratic caucuses, Nevada | D |
| 2028-02-08 | Democratic primary, New Hampshire | D |
| 2028-02-15 | Democratic primary, New Mexico | D |
| 2028-02-22 | Democratic primary, Michigan | D |
| 2028-02-29 | Democratic primary, Virginia | D |
| TBD | Republican caucuses, Iowa | R |

A result pays the bonus only when the Chair links it to its early contest in the calendar and records how many pledged delegates the contest awards in all. A result linked to no early contest pays the delegate part only.

**Who is paid: the stake held on the contest's date.** A lock is the end of its day, after the polls close, so a contest held **on** a lock day belongs to the stakes that lock cashes out. Each stake is paid separately (when a candidate offers two stakes, both holders are paid), and a candidate nobody holds pays nobody.

| Stakes bought at | Hold the contests dated |
|---|---|
| First Ballot (lock 2026-12-11) | 2026-12-12 – 2027-02-12 |
| Second Ballot (lock 2027-02-12) | 2027-02-13 – 2027-04-23 |
| Third Ballot (lock 2027-04-23) | 2027-04-24 – 2027-07-23 |
| Fourth Ballot (lock 2027-07-23) | 2027-07-24 – 2027-10-22 |
| Fifth Ballot (lock 2027-10-22) | 2027-10-23 – 2028-01-07 |
| Sixth Ballot (lock 2028-01-07) | 2028-01-08 – 2028-02-04 |
| Seventh Ballot (lock 2028-02-04) | 2028-02-05 – 2028-03-03 |
| Eighth Ballot (lock 2028-03-03) | 2028-03-04 – 2028-03-24 |
| Ninth Ballot (lock 2028-03-24) | 2028-03-25 – 2028-05-19 |
| Tenth Ballot (lock 2028-05-19) | 2028-05-20 onward, until The Roll Call (held to settlement) |

A contest on or before the First Ballot's lock (2026-12-11) pays nobody: no stakes were held yet. If a party closes early (see *The endgame*), the stakes bought at its final ballot hold every later contest of that party.

**When it is paid: at the next lock.** A result is credited at the first lock at or after the moment the Chair records it that has seen it (each price lock seals the results recorded by then), and is in your wealth for that ballot's auction. Dividends are paid in **cash**, even on stakes held to The Roll Call, so you can spend them at the next ballot. A result recorded after the season's last lock is credited at The Roll Call. A result committed after a lock waits for the next one, whatever its time stamp, and a result a lock has seen is never edited: an auction that has already run is sealed, and so are the dividends in the wealth it used.

**A contest decided while a ballot is bid.** A contest after a lock but on or before that ballot's commit deadline (a Saturday after a Friday lock) still pays that ballot's stakes, but its result is known while you bid, at a reserve set before it. The Pledge Card marks it *already decided*, and the Chair avoids lock weekends with contests on them. Results that look like typos (an unknown candidate id, a date on no scheduled contest, an oversized count) are flagged before the next lock seals them.

**Corrections.** Delegate counts change as states certify. The Chair records a new **revision** of the contest, never an edit of the old one. At the next lock it writes a `dividend_adjustment` row worth the new value minus what the stake was already paid. A past ballot is never rewritten, and the adjustment goes to whoever held the stake on the contest's date, even if they no longer hold the candidate. A revision of an early contest that changes how many delegates the contest awards changes the bonus too, and is adjusted the same way. A revision of an early contest recorded without that number (or with more delegates won than it) is corrected the same way: until the corrected revision is credited it pays the delegate dividend only, and the correction adds the early-state bonus at the next lock. Each calendar event is one contest, so its bonus is paid once. A clawback never takes your wealth below the stipend (ƒ5.0); the part that would is forgiven, and the row says how much.

Rows are `bNN:<delegate>:<candidate>:dividend:<contest id>` (and `…:dividend_adjustment:…`), where `NN` is the lock that credited it.

### Worked example: a dividend and a correction

A fictional contest with made-up delegate counts; every rule is the configured one, and the rows below are produced by the scorer's own code.

You (`m3`) won a stake on Zara Alpha (`D-ZZALPHA`) at the Seventh Ballot (lock 2028-02-04). The *Democratic primary, First State (fictional)* is held on **2028-02-07**, inside that stake's hold window. Zara Alpha wins **120** of the party's 3,949 pledged delegates and Zoe Charlie (`D-ZZCHARLIE`) wins 80; nobody holds Zoe Charlie, so those delegates pay nobody.

- The Chair records the result at 2028-02-08 10:00. It is credited at the Eighth Ballot (lock 2028-03-03): 100 × 0.5 × 120 ÷ 3,949 = **ƒ1.52**.
- On certification Zara Alpha's count becomes 118. The Chair records a revision at 2028-03-05 10:00, after that lock, so it is credited at the Ninth Ballot (lock 2028-03-24): 100 × 0.5 × 118 ÷ 3,949 = ƒ1.49, minus the ƒ1.52 already paid = **−ƒ0.03**.

| Ledger row | Value |
|---|---|
| `b08:m3:D-ZZALPHA:dividend:dem-2028-zz-first-state` | +ƒ1.52 |
| `b09:m3:D-ZZALPHA:dividend_adjustment:dem-2028-zz-first-state` | −ƒ0.03 |
| **Total** for this stake and contest | **ƒ1.49** |

### Worked example: the early-state bonus

A fictional early contest with made-up delegate counts; every rule is the configured one, and the row below is produced by the scorer's own code.

You (`m3`) won a stake on Zara Alpha (`D-ZZALPHA`) at the Sixth Ballot (lock 2028-01-07). The *Democratic primary, Early State (fictional)*, an early contest, is held on **2028-01-17** and awards **24** pledged delegates. Zara Alpha wins **12** of them, and the Chair records the result at 2028-01-18 10:00, with the contest's 24 delegates. It is credited at the Seventh Ballot (lock 2028-02-04):

- Delegate part: 100 × 0.5 × 12 ÷ 3,949 = **ƒ0.15**.
- Early-state bonus: 100 × 0.05 × 12 ÷ 24 = **ƒ2.50**.

| Ledger row | Delegate part | Early-state bonus | Value |
|---|---|---|---|
| `b07:m3:D-ZZALPHA:dividend:dem-2028-zz-early-state` | ƒ0.15 | ƒ2.50 | +ƒ2.65 |
| **Total** for this stake and contest | | | **ƒ2.65** |

Without the bonus the same result would pay only ƒ0.15. Had Zara Alpha swept all 24 delegates, the bonus would have been ƒ5.0, its most for one contest.

## The endgame

A party **closes** at the first lock where any candidate is at **0.9** or above, or at its last scheduled ballot, whichever comes first. Stakes bought at a party's final ballot are not cashed out: they are **held to The Roll Call**, and they keep earning delegate dividends from every later contest of their party. After a party closes, only the open party's minimum applies.

**The Roll Call.** When each nominee is formally nominated and accepts, the Chair records it, citing a source. The nominee's stakes pay **ƒ100.0** each (100 × 1); every other candidate in that party pays ƒ0.0. No stipend after the final ballot.

**Final score** = cash + settled stakes + all delegate dividends, once both parties have settled. Dividends credited at a lock are already in your cash; those credited at The Roll Call are added there. The winner takes **The Gavel**. Tiebreaks: smaller total premiums paid, then the best single-ballot gain (dividends included), then a seeded draw by delegate id.

## Awards

Awarded after every ballot and again for the season, each citing the ledger rows behind it. Ties share an award; an award nobody earned is left empty.

- **Kingmaker**: the biggest gain on a single stake (its value at the next lock, or at The Roll Call, plus its delegate dividends, minus the price paid).
- **Buyer's Remorse**: the largest premium paid on a stake whose price then fell.
- **Dark Horse**: the best gain (dividends included) on a stake whose reserve was under ƒ5.0 (0.05 of a full stake).
- **Floor Fight**: the candidate with the most competing bids, if at least 2.
- **The Gavel**: the season's winner, after The Roll Call.

## The Wire and the Floor Report (never scored)

The market already prices the news, so news never scores. **The Wire** collects coverage of each pooled candidate, collapses republished stories into one, and tags each with one of: `launch`, `exploratory`, `endorsement`, `poll`, `fundraising`, `debate`, `early_state_travel`, `staff`, `legal`, `withdrawal`, `other`. When a held candidate moves by **0.03** or more over 7 days, the top 3 stories from that window are shown as context, not cause.

**Contest results are not news.** The pledged delegates a candidate won are a recorded fact, entered by the Chair with a cited source, and they score only as delegate dividends. Nothing on The Wire or in the Floor Report creates, changes or delays a dividend.

**The Floor Report** is a weekly note (300–600 words) about the delegates' decisions, never about real people beyond what the sources report. Every figure in it cites a ledger or ballot row; if it cannot, it is not published that week.

## Sources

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

## Rulings and sealed records

Price locks and ballot results are **sealed** when written: each has a hash beside it, and any later edit fails the league's checks. A correction is never an edit. The Chair records a **ruling** in `league/overrides.yml`, keyed by ballot and citing a source, and the scorer applies it on top every time it runs — so re-scoring a ballot never silently reverses a ruling.

A ruling on a **lock price** (for example after a cross-check flag) also sets that candidate's reserve for that ballot's auction, but only if it is recorded before the **commit deadline**: the Pledge Card shows the ruled reserve, and a ruling made after cards are sealed corrects the mark at that lock but never moves the auction's reserves.

To **appeal**, open the Appeal form and cite the ledger row: `bNN:<delegate>:<candidate or _>:<kind>` (for example `b03:m4:D-ZZALPHA:mark`); a dividend row also carries its contest id. Every row is listed on The Record. A wrong delegate count (including how many delegates an early contest awards) is not a ruling: the Chair records a new revision of the contest, and the next lock pays the difference.

## Where things are

- **The Floor**: the leaderboard, the price board (mark now, mark at the lock, change, owners, badges) and the calendar.
- **The Wire**: news by candidate, for context only.
- **The Floor Report**: the weekly archive.
- **The Record**: every sealed ballot result with its audit lines, every ledger row, every ruling.
- **The Pledge Card**: build and seal your card, sign in with an email link, and submit the commitment (before the commit deadline) and later the reveal (between the deadlines) to the league. If the league server is switched off or unreachable, send the blocks the page shows to the Chair, who files them for you; the last submission counts.
