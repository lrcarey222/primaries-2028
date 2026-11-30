> **Inherited history.** This review was written for the midterms league
> (`midterms-2026`) this repository was cloned from, and is kept unedited as the
> record of what was read and when. Its vocabulary and sources are that league's.
> The current source registry and statuses are in `config/sources.yml`; the
> Polymarket sign-off (2026-11-29) is recorded there and in `docs/design.md`.

# Terms of service review — 2026-09-01

Guardrail 6: check terms before writing any scraper. Report, then wait.

**No scraper has been written.** This document is the report.

> **Third pass, 2026-09-02.** The Kalshi Developer Agreement was read and Kalshi is
> now **blocked** — it limits API use to a member's own trading and prohibits
> storing or sharing data. See [Third pass](#third-pass-2026-09-02-kalshi-is-blocked).
> A decision on where probabilities come from is now open.
>
> **Resolved, second pass (2026-09-01).** The Chief of Staff approved the FEC key and
> a Kalshi account, and **rejected manual ratings entry — ratings must be
> automated.** That sent me looking again, and there is a clean automated path that
> the first pass missed. See [Resolution](#resolution-the-ratings-problem-is-solved)
> at the foot of this document. The ratings problem is solved; probabilities for
> Senate and Governor are approved-pending-one-document; House district
> probabilities are now derived rather than sourced.

## Verdicts

| Source | Was | Now | Why |
|---|---|---|---|
| **GDELT** | needs_verification | **verified** | Free, unrestricted, automated access explicitly permitted |
| **FEC** | needs_verification | needs_verification | Clean, but needs a free account key — your approval |
| **Kalshi** | needs_verification | needs_verification | Real API, but account + Developer Agreement — your approval |
| **RacetotheWH** | needs_verification | needs_verification | robots.txt allows pages, forbids `/api/`; terms unread |
| **Sabato's Crystal Ball** | needs_verification | needs_verification | Site returned 403 to an automated request; could not read terms |
| **Silver Bulletin** | needs_verification | **blocked** | Substack terms expressly prohibit scraping |
| **270toWin** | needs_verification | **blocked** | Disallows AI agents; terms page 403s; republished paid content |
| Cook / Inside Elections / DDHQ / AP | needs_verification | unchanged | Paid. Not pursued — guardrail 7 |

## The good news

**GDELT is clean and is now verified.** It states its datasets are available for
unlimited and unrestricted use for any academic, commercial or governmental
purpose without fee, with programmatic access included. One obligation, now
recorded as a build requirement for Phase 4: **any use must cite the GDELT Project
and link to gdeltproject.org.** That covers Ledger B's news ingest entirely.

**The FEC is the cleanest path of any source.** Official government API, free,
built for programmatic use, 1,000 requests/hour on a key issued instantly — vastly
more headroom than this league needs. It sits at `needs_verification` only because
a key is an account dependency and guardrail 7 says ask first.

## The bad news, and it is the headline

**Every ratings path is closed.** Ratings are, in the brief's own words, the
load-bearing signal for House districts with no public polling — Ledger A3, and
the rule that decides bloc membership in the first place.

- **270toWin** was the plan: one free site republishing all three raters with dated
  change logs. Its robots.txt disallows ClaudeBot, GPTBot, Amazonbot and others
  outright through Cloudflare-managed rules and declares `ai-train=no`. Its
  terms-of-use page returned 403 to an automated request, so the terms could not
  even be read. And it is *republished third-party content* — scraping it would
  also implicate Cook's and Inside Elections' own paid licensing. Three independent
  reasons, so I marked it blocked rather than pending.
- **Sabato's Crystal Ball** returned 403 for a plain `robots.txt` fetch. A site that
  won't serve its own robots file to a script is telling you something.
- **Cook** and **Inside Elections** are paid.

**And the probability blend has no verified source either.** Kalshi needs an
account, DDHQ is paid, RacetotheWH forbids its own API endpoint. The validator now
says this out loud on every run:

```
WARN  NO probability weight is currently fillable — every blend source is blocked
      or unverified. Ledgers A1, A2 and C all depend on the blend, so this is the
      critical path.
```

## What I changed as a consequence

**Silver Bulletin's 0.30 blend weight was removed and redistributed.** A blocked
source cannot carry weight, so leaving it there would mean the configured blend
described something unachievable. Weights are now Kalshi 0.50, RacetotheWH 0.30,
DDHQ 0.20 — same relative ordering, and `scoring.meta.version` bumped to 0.2.0.

I added a validator rule that **errors** when a blend weight's only supplier is
blocked, and **warns** when it is merely unverified. That rule is what caught this;
it wasn't caught by reading.

I also added a `chief_of_staff_ratings` source, marked verified, for the
recommendation below.

## Recommendation

**Ratings: Chief of Staff manual entry, as the primary route — not a fallback.**

A human reading a public, dated ratings announcement and typing "Cook moved X from
Lean R to Toss-up on 2026-10-06" into an Issue Form needs no terms of service. It
is not scraping, not republication, and not a licence question. It is a person
recording a public fact.

It is also *tractable* in a way it wouldn't be for, say, polling: rating changes
run at a handful a week across the entire map, they are announced rather than
discovered, and they are already dated at source. The same Issue Form plumbing
Phase 4 needs for lineups and appeals handles it. This is the same shape as the
election-night recommendation, and for the same reason.

**Probabilities: approve Kalshi, or accept a manual weekly snapshot.** The blend is
the core metric and cannot be manual at daily cadence. Options, in my order of
preference:

1. **Approve a Kalshi account** and read the Developer Agreement before writing
   anything. Best data, real API, generous limits. The open question is whether the
   agreement permits storing and displaying derived prices — if it doesn't, this
   collapses to option 3.
2. **Read RacetotheWH's actual terms.** robots.txt permits its content pages; if
   the terms don't forbid it, a slow, polite, low-volume HTML fetch is defensible.
   Fragile, and it puts load on a small free site, but it's free and it's real.
3. **Weekly manual probability snapshot.** The Chief of Staff records a per-asset
   probability at each window boundary. Ledger A1/A2 only need open and close, so a
   weekly cadence is *sufficient* — it's the daily Walk and Talk that would suffer.

## Decisions I need

1. **Approve the FEC key?** Free, instant, government API. I recommend yes.
2. **Approve a Kalshi account?** I'd read the Developer Agreement first and report
   again before writing an ingester.
3. **Confirm manual entry as the ratings route** — or tell me to pursue a Cook /
   Inside Elections licence and I'll get you costs.
4. **Should I read RacetotheWH's terms** as a possible free probability source?

Nothing is blocked on 1–4 today: the pipeline runs end to end on fixtures, and
Phase 1 (universe builder, bloc balancing, draft room) needs ratings *shapes*, not
live ratings. It becomes blocking when the universe has to be populated with real
districts before draft night on September 24.

---

# Resolution: the ratings problem is solved

*Second pass, 2026-09-01, after the Chief of Staff ruled that ratings must be
automated.*

## Wikipedia carries all ten forecasters, per district, with dates

`en.wikipedia.org/wiki/2026 United States House of Representatives election ratings`
is a dedicated article holding **roughly 180 competitive districts**, with a
separate rating column for **ten** forecasters, each carrying its own "as of" date:

Cook · Inside Elections · Sabato · Race to the WH · The Economist · Split Ticket ·
Decision Desk HQ · FiftyPlusOne · Fox News · Silver Bulletin

All three raters the brief names are there. Senate and gubernatorial races carry
the same thing in a `Predictions` section on each per-race article (verified against
the Georgia Senate article — section index 23).

Crucially it is **structured, not prose**: ratings are wrapped in `{{USRaceRating}}`
templates and districts in `{{ushr|AL|2|X}}` templates, so the wikitext parses
deterministically instead of being scraped out of a rendered table.

## Why this is permitted where the raters' own sites were not

| | |
|---|---|
| **Licence** | Content is CC BY-SA. Attribution is required and is now a Phase 4 build requirement. |
| **Access** | The MediaWiki Action API is purpose-built for automated clients. No key, no account, no scraping. |
| **What we consume** | An encyclopedia's cited factual summary — *that Cook published rating X on date Y* — not a rater's proprietary feed. A rating is a fact about what someone published. |

Contrast 270toWin, which is blocked precisely because it *is* a redistribution of
the raters' feeds and blocks automated agents to protect that.

**One hard obligation.** The Wikimedia User-Agent policy requires a descriptive
User-Agent with contact information — `<client>/<version> (<contact>)` — and warns
that generic agents "may be blocked without notice". `defaults.user_agent` in
`sources.yml` already has that shape. Do not replace it with something generic.

## And it gives the dated change log the brief asked for

The brief says: *"Ingest the dated change logs, not just current state."*

The MediaWiki API exposes full **revision history**. Diffing successive revisions of
the ratings article yields exactly when each rating changed. **The change log is the
page history** — which is a better primitive than anything the raters publish,
because it is complete, timestamped, and attributable.

## House district probabilities: derived, and labelled as such

Ratings were only half the gap. Ledger A2 sums a *probability* per district, and no
permitted source publishes one — there is no district-level prediction market, and
the one model that did publish them is blocked.

So district probabilities are now **derived from the multi-rater consensus** via
`scoring.derived_district_probability`, a configurable rating→probability table.
Three properties make that defensible rather than hand-wavy:

- it is in config and the arithmetic is checkable by any manager;
- it draws on up to **ten** independent forecasters, so no single house view moves a
  bloc;
- below `min_raters` it returns **NA and logs a gap**, rather than defaulting to 0.5
  — which would be a confident assertion of a coin flip.

The validator now enforces that the table is **complete** (every rating on the scale
maps) and **monotone** along the scale. Monotonicity matters concretely: a
non-monotone table would let a district moving *toward* a party lower that party's
expected seats, punishing a bloc holder for good news.

**Recorded consequence, for calibration.** A3 (rating changes) and A2 (bloc
probability delta) now share a driver, so one rating change pays twice — once as a
notch move, once as a shift in expected seats. That is double-counting, it is
written into `scoring.yml` as a known issue, and
`scripts/05_calibrate_scoring.mjs` must measure it. The likely fix is reducing
`per_rater_per_notch_bloc_district`, not deleting either rule.

## Final source ledger

| Source | Status | Covers |
|---|---|---|
| **Wikipedia ratings** | ✅ verified | Ledger A3, bloc membership, derived district probability |
| **GDELT** | ✅ verified | Ledger B news |
| **FEC** | ✅ verified | Ledger B fundamentals — key approved, set `FEC_API_KEY` |
| **Chief of Staff manual** | ✅ verified | Election-night calls; ratings gap-filling backstop only |
| **Kalshi** | ⏳ account approved | Senate/Gov probabilities — **Developer Agreement still unread** |
| **RacetotheWH** | ⏳ deprioritised | Only needed if Kalshi's agreement forbids stored prices |
| Silver Bulletin · 270toWin | 🚫 blocked | — |
| Cook · Inside Elections · DDHQ · AP | ⏳ paid | Not pursued |

## Third pass, 2026-09-02: Kalshi is blocked

The Chief of Staff supplied the Developer Agreement (v1.1) as a PDF, since
`kalshi.com/developer-agreement` returned 429 to four automated requests. It was
read in full. **It rules this project out twice over.**

Section 3 opens:

> "Use of Kalshi APIs is expressly limited to facilitating a member's own trading
> on the Exchange; all other usages are disallowed and may result in account
> suspension."

A fantasy league is not the member's own trading. And section 3.1 prohibits, item by
item, exactly what this pipeline is built to do:

> "Collecting, caching, aggregating, or storing data or content accessed via the API
> except for purposes of facilitating your own trading on Kalshi. You may not share
> such data or content with third parties in any manner without prior written
> authorization from Kalshi."

The ledger **stores** prices in git permanently. Ledger C settles against a price
**locked** on October 30 and read on November 3. The site **shares** those figures
with eight managers. Three distinct violations in one sentence. Section 6.4
separately requires prior written approval for any public disclosure relating to
Kalshi or its data.

This is not a paperwork problem, and no attribution line or rate limit fixes it. The
only compliant route is **prior written authorization from Kalshi**, requested and
granted before anything is built.

**Do not generate an API key for this project.** Section 1: "Accessing or using
Kalshi's API shall be considered a binding acceptance of this Agreement." Generating
and using a key *is* the acceptance. The Chief of Staff's account remains perfectly
fine for trading — it is the API-for-a-league use that is prohibited.

Kalshi's 0.50 blend weight was redistributed (RacetotheWH 0.60, DDHQ 0.40) and
`scoring.meta.version` bumped to 0.3.0. **Neither remaining source is verified**, so
the blend is currently unfillable and the validator says so every run.

## Where probabilities come from now — a decision is needed

Every market and model source is blocked, paid, or unverified. But Wikipedia turns
out to carry more than ratings. Confirmed on the Georgia Senate article:

| Section | Contents |
|---|---|
| Predictions | The ten-forecaster rating table |
| **Polling** | General-election polls: pollster, date, sample, margin |
| Fundraising | Receipts |
| Endorsements | Endorsements |

So there is a path where the **entire data layer rests on three verified free
sources** — Wikipedia, GDELT, FEC — with no accounts, no paid feeds, and nobody's
terms strained. Probabilities would be derived from polling averages plus the
rating-consensus prior, extending the `derived_district_probability` mechanism that
already exists for House districts.

The tradeoff is real and worth stating plainly: derived probabilities move when
**polls and ratings** move, not continuously. Ledger A1 becomes coarser than a
market would make it. Weekly movement still exists — Senate and Governor polls
arrive steadily — but a market's intraday drift is gone, and with it some of the
Walk and Talk's daily texture. Ledger B (news) becomes the primary weekly driver,
which is arguably truer to a fantasy league anyway.

## What still needs a human

**Nothing on Kalshi — that is settled.** It stays blocked unless someone asks Kalshi
for written authorization and gets it. `kalshi.com/developer-agreement`
returned HTTP 429 to repeated automated requests, so it remains unread, and it is
the single document most likely to restrict storing and displaying derived prices —
which is exactly what this league does. Kalshi therefore stays
`needs_verification`, and the ingester layer will refuse to call it, until someone
opens it in a browser and reports back. **Approval to hold an account is not
approval to redistribute market data**, and I have not treated it as such.

If that agreement turns out to forbid it, the fallback order is: RacetotheWH content
pages (permitted by robots.txt, no terms published at all), then a weekly manual
probability snapshot — sufficient for A1 and A2, which only need window open and
close, though it would cost the daily Walk and Talk.
