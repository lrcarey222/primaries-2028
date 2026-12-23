# Firebase setup (identity, and transport of waiver claims and trades)

Approved by the Chair on **2026-11-30** under guardrail 7. `docs/design.md`
section 15 is the specification and `lib/firebase_rules.js` is the code; this
page is the Chair's checklist.

Firebase does two jobs and nothing else:

- **Identity.** A manager signs in on **My Team** with a passwordless **email
  link** (Firebase Auth, called over REST, no SDK) and claims a team id once,
  before the signup deadline (`config/league.yml calendar.draft.signup_deadline`).
  Their identity is the Firebase **uid**; the Chair confirms each team ↔ uid
  binding in `league/roster.yml` (the team register).
- **Transport.** My Team writes each team's weekly **waiver claims** (blind
  until the claim deadline), **trade offers**, acceptances, withdrawals and
  declines to the Realtime Database. After the claim deadline the weekly run
  (`npm run pull-moves`) copies them into `league/claims/` and `league/trades/`.
  Git stays the only thing the scorer reads.

Everything ships **disabled** (`config/firebase.yml enabled: false`). Until it is
switched on, My Team shows only the copy-and-paste blocks and the Chair files
them by hand (`npm run file-move`).

## Use a new project

Create a **new** Firebase project for the league. Do not reuse another project
whose Realtime Database is in open test mode (`".read": true, ".write": true`):
those rules would let anyone rewrite anything, including these claims. Everything
here fits the free **Spark** plan; no billing account is needed.

## Console steps

1. **Create the project.** <https://console.firebase.google.com> → **Create a
   project** → name it (e.g. `superdelegates-2028`) → **Continue** → turn
   **Google Analytics off** → **Create project** → **Continue**.
2. **Switch on email-link sign-in.** Left menu **Build → Authentication** →
   **Get started** → **Sign-in method** tab → **Email/Password** → turn on
   **Enable** *and* **Email link (passwordless sign-in)** → **Save**.
   (Email link needs the Email/Password provider on, which also lets anyone
   with the public `apiKey` create a *password* account without receiving an
   email. The league's rules accept only **verified** sign-ins
   (`auth.token.email_verified`), which an email link gives and a bare password
   sign-up does not, so such accounts can neither claim a team nor write or
   read anything that is not public.)
3. **Authorise My Team's domains.** Authentication → **Settings** tab →
   **Authorized domains** → **Add domain**:
   - the GitHub Pages domain, `<owner>.github.io` (for this repo
     `lrcarey222.github.io`);
   - `localhost` is listed already; add `127.0.0.1` too if you test with the
     preview server (`.claude/launch.json` serves `http://127.0.0.1:8137`).
4. **Create the database, locked.** **Build → Realtime Database** → **Create
   Database** → pick a location (e.g. *United States (us-central1)*) → **Next** →
   **Start in locked mode** → **Enable**.
5. **Publish the league's rules.** In the repo run `npm run firebase-rules`, open
   `firebase/database.rules.json`, copy all of it. Realtime Database → **Rules**
   tab → select everything in the editor, paste → **Publish**. Every window in
   the rules comes from `config/league.yml` (the signup deadline and each week's
   claim window), so **re-run and re-publish after any calendar change** (a moved
   lock, a new `last_lock`, a changed trade deadline). The test suite fails while
   the committed file is stale.
6. **Register the web app and copy its config.** Gear icon → **Project
   settings** → **General** → *Your apps* → the **Web** (`</>`) button → nickname
   `my-team` → leave *Firebase Hosting* unticked → **Register app**. From the
   `firebaseConfig` shown, copy five values into `config/firebase.yml`:

   ```yaml
   web:
     apiKey: AIza...
     authDomain: <project-id>.firebaseapp.com
     databaseURL: https://<project-id>-default-rtdb.firebaseio.com
     projectId: <project-id>
     appId: 1:<number>:web:<hex>
   ```

   (Skip the "Add Firebase SDK" step: My Team uses REST. If `databaseURL` is
   missing from the snippet, copy the URL at the top of the Realtime Database
   **Data** tab.) The `apiKey` is a public identifier, not a secret; it is meant
   to be in the page.
7. **Point sign-in links at the hosted My Team page.** In `config/firebase.yml`
   set

   ```yaml
   enabled: true
   auth:
     method: email_link
     continue_url: https://<owner>.github.io/primaries-2028/team/index.html
   ```

8. **Optional: the Chair's veto from My Team.** Name your own team in
   `config/firebase.yml`:

   ```yaml
   chair_team: m1
   ```

   The rules then let the sign-in bound to that team veto an accepted trade up
   to the lock (never a trade that team is in), and the weekly run copies the
   veto into `league/vetoes.yml` (it checks the veto came from the sign-in
   `league/roster.yml` binds to that team). The Chair is named by team id, never
   by uid: uids stay in `league/roster.yml` and Firebase Auth. Leave it `null`
   to record vetoes in `league/vetoes.yml` by hand instead (see *Vetoes* below).
9. **Build, check, commit, publish.** `npm run build` (validates, bundles the
   config into `generated/config.js`, regenerates the rules), `npm run check`,
   then commit `config/firebase.yml`, `generated/config.js` and
   `firebase/database.rules.json`, publish the rules (step 5), and run the
   **Publish the site** workflow (`pages.yml`) so the hosted My Team page picks
   up the config.

Optional hardening: Google Cloud console → **APIs & Services → Credentials** → the
*Browser key (auto created by Firebase)* → **Application restrictions: Websites**
→ add `https://<owner>.github.io/*` (and `http://localhost:8137/*`,
`http://127.0.0.1:8137/*` for local testing). The rules remain the real
protection either way.

## What the rules allow

Under `/<root>` (`config/firebase.yml root`). "Bound to team T" means
`team_ids/T` holds the writer's uid. Week `NN` is the lock that processes the
move; its **window** opens at lock `NN−1` (Saturday 00:00 ET) and closes at lock
`NN`'s **claim deadline** (Friday 21:00 ET). Every write needs a verified
(email-link) sign-in, and every `at` must be the server's own time.

| Path | Who may write | Who may read |
|---|---|---|
| `team_ids/<team>`, `signups/<uid>` | once, together, by that uid, before the signup deadline | verified sign-ins |
| `waivers/wNN/<uid>` `{team, claims, at}` | that uid, bound to `team`, inside week NN's window; resubmitting replaces (the last counts); no deletes (an empty list withdraws every claim) | that uid until the claim deadline; **everyone after** |
| `offers/wNN/<to>/<id>` `{from, to, terms, by, at}` | once, by the uid bound to `from`, with its `sent/` pointer, inside the window, only for locks up to the trade deadline; the id starts with `<from>-` | the team `<to>` (its inbox) and the proposer (that offer) until the claim deadline; everyone after every week's claim deadline (a week after the trade deadline reads as empty, so the weekly pull never meets a refusal) |
| `…/<id>/withdrawn_at` | the proposer, before acceptance, inside the window | as the offer |
| `…/<id>/declined_at` | the receiving team, before acceptance, inside the window | as the offer |
| `sent/wNN/<from>/<id>` = `<to>` | with its offer | the team `<from>` until the claim deadline; everyone after |
| `accepted/wNN/<id>` `{to, terms, by, at}` | once, by the uid bound to `to`, terms equal to the offer's, offer neither withdrawn nor declined, inside the window | **public** (an accepted trade is binding and listed on The Floor) |
| `vetoes/wNN/<id>` `{reason, by, at}` | only with `chair_team` set: once, by the uid bound to that team, for an accepted trade, before lock NN's moment, never a trade that team is in | public |
| anything else | nobody | nobody |

The rules hold one block per path under a `$week` wildcard and test the window
against the whole calendar, so one file covers the season (a few tens of KB,
well inside Firebase's 256 KB limit; `npm run firebase-rules` refuses to write a file
over it). `tests/unit/firebase.test.mjs` runs every case in the table against
the generated rules with an offline rules simulator.

## During the season

- **Teams (before the signup deadline).** Each manager opens My Team, signs in,
  and claims a team id and a display name. Then the Chair: Realtime Database →
  **Data** tab → ⋮ menu → **Export JSON**, and

  ```bash
  npm run pull-teams -- --file=path/to/export.json          # shows the proposal
  npm run pull-teams -- --file=path/to/export.json --write  # writes league/roster.yml
  ```

  Review `league/roster.yml` and **commit it**: that commit is the confirmation.
  (Instead of an export, `FIREBASE_ID_TOKEN=<token> SKIP_LIVE_DATA=false` reads
  the signups live; the token must come from an email-link sign-in, since the
  rules let only verified sign-ins read them.) Signups are write-once; to fix a
  mistake, delete the `signups/<uid>` entry and its `team_ids/<team>` entry in
  the console and have the manager sign up again. Anyone with a real mailbox can
  still sign in and claim a team id, so share the My Team link only with the
  league and read the proposal before committing it: a signup from someone you
  do not know is never bound until you commit it, and you remove it the same
  way. The proposal takes the earliest `teams.max` signups and lists any beyond
  that rather than refusing to propose anything. A manager who joins after the
  signup deadline is added to `league/roster.yml` by hand (with `uid: null`, or
  with a uid after you add their `team_ids`/`signups` entries in the console).
- **Waivers and trades (every week).** Managers submit claims, propose, accept,
  decline and withdraw on My Team inside the week's window. The **Weekly run**
  workflow (`week.yml`, Saturday early hours) seals the price lock first (it
  needs nothing from Firebase, so an outage never delays a lock), then runs
  `33_pull_moves`, scoring and `30_process_week`; a failed pull skips scoring
  and processing and the next run retries them. For a lock after the trade
  deadline the pull reads only the waiver claims. Locally:
  `SKIP_LIVE_DATA=false npm run pull-moves -- --week=12`. The pull refuses to run
  before the claim deadline, reads with unauthenticated GETs (claims and offers
  are public by then), keeps only records from sign-ins bound in
  `league/roster.yml` (a claim's uid; an offer's and an acceptance's `by`), and
  checks each record's server time against the week's window to the
  millisecond. Lapsed, withdrawn and declined offers are logged, never filed.
  Once a lock's run is sealed, nothing more is filed for it (a re-pull is a
  no-op, and `file-move` refuses).
- **Fallback.** If Firebase is down, or a team has no sign-in (`uid: null`), the
  manager sends the Chair the canonical block My Team shows (a claim list, or a
  trade both sides confirm), and the Chair files it with
  `npm run file-move -- --claims=<file> --at=<when sent>` or
  `npm run file-move -- --trade=<file> --at=<when accepted>`. The last submission
  counts whichever way it arrived (Firebase server time to the millisecond,
  otherwise the civil minute; on a tie the file on disk stands).
- **Vetoes.** Collusion only, before the lock that would process the trade.
  With `chair_team` set, veto on My Team; otherwise add an entry to
  `league/vetoes.yml` and commit it before the lock:

  ```yaml
  version: 1
  vetoes:
    - trade: m2-7f3a9c01
      week: 12
      reason: "…"
      recorded_by: the-chair
      recorded_at: 2027-03-26T22:30
  ```

  Managers ask for a veto with the **Open an appeal** Issue Form. The Chair may
  not veto a trade their own team is in; the league decides that one by appeal.
  **Set `chair_team` even if you veto by hand**: the weekly run checks every
  veto in `league/vetoes.yml` against it and refuses one of the Chair's own
  team's trades; with `chair_team` null that check cannot run, and the run warns
  whenever vetoes are on file.

## Trust in the Chair

The console's owner bypasses the rules. During a claim window the Chair could
read every team's blind waiver claims in the **Data** tab (and trade offers
between other teams), and could write a record with any timestamp. Because the
Chair also plays, that is an edge no other manager has: see the other bids, then
set their own. Owner-only reads protect teams from each other, **not from the
Chair**; the same is true of claims handed to the Chair by hand. The league
accepts this as a trust assumption. To keep it honest, the Chair submits their
own claims early in the window and does not open the Data tab during a claim
window (each pulled file records the server's `server_at`, so the timing is
visible in git). A league that would rather not trust the Chair has a
non-playing manager create and own the Firebase project instead.
