# Firebase setup (identity and pledge transport)

Approved by the Chair on **2026-11-30** under guardrail 7. `docs/design.md`
section 5 is the specification; this page is the Chair's checklist.

Firebase does two jobs and nothing else:

- **Identity.** A delegate signs in on the Pledge Card with a passwordless
  **email link** (Firebase Auth, called over REST, no SDK) and claims a delegate
  id once. Their identity is the Firebase **uid**; the Chair confirms each
  id ↔ uid binding in `league/roster.yml`.
- **Transport.** The Pledge Card writes the commitment, and after the commit
  deadline the reveal, to the Realtime Database. `npm run pull-pledges` copies
  them into `league/pledges/`. Git stays the source of truth for scoring; the
  sealed bids and commit–reveal are unchanged.

Everything ships **disabled** (`config/firebase.yml enabled: false`). Until it is
switched on, the Pledge Card shows only the copy-and-paste blocks and the Chair
files them by hand (`npm run pledge-ingest`).

## Use a new project

Create a **new** Firebase project for the league. Do not reuse another project
whose Realtime Database is in open test mode (`".read": true, ".write": true`):
those rules would let anyone rewrite anything, including these pledges. Everything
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
   sign-up does not, so such accounts can neither claim ids nor read claims.)
3. **Authorise the Pledge Card's domains.** Authentication → **Settings** tab →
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
   tab → select everything in the editor, paste → **Publish**. The deadlines in
   the rules come from `config/league.yml`, so **re-run and re-publish after any
   calendar change** (the test suite fails while the committed file is stale).
6. **Register the web app and copy its config.** Gear icon → **Project
   settings** → **General** → *Your apps* → the **Web** (`</>`) button → nickname
   `pledge-card` → leave *Firebase Hosting* unticked → **Register app**. From the
   `firebaseConfig` shown, copy five values into `config/firebase.yml`:

   ```yaml
   web:
     apiKey: AIza...
     authDomain: <project-id>.firebaseapp.com
     databaseURL: https://<project-id>-default-rtdb.firebaseio.com
     projectId: <project-id>
     appId: 1:<number>:web:<hex>
   ```

   (Skip the "Add Firebase SDK" step: the Pledge Card uses REST. If
   `databaseURL` is missing from the snippet, copy the URL at the top of the
   Realtime Database **Data** tab.) The `apiKey` is a public identifier, not a
   secret; it is meant to be in the page.
7. **Point sign-in links at the hosted Pledge Card.** In `config/firebase.yml`
   set

   ```yaml
   enabled: true
   auth:
     method: email_link
     continue_url: https://<owner>.github.io/primaries-2028/pledge/index.html
   ```

8. **Build, check, commit, publish.** `npm run build` (validates, bundles the
   config into `generated/config.js`, regenerates the rules), `npm run check`,
   then commit `config/firebase.yml`, `generated/config.js` and
   `firebase/database.rules.json`, and run the **Publish the site** workflow
   (`pages.yml`) so the hosted Pledge Card picks up the config.

Optional hardening: Google Cloud console → **APIs & Services → Credentials** → the
*Browser key (auto created by Firebase)* → **Application restrictions: Websites**
→ add `https://<owner>.github.io/*` (and `http://localhost:8137/*`,
`http://127.0.0.1:8137/*` for local testing). The rules remain the real
protection either way.

## During the season

- **Seats (before the First Ballot's commit deadline).** Each delegate opens the
  Pledge Card, signs in, and claims an id and a display name. Then the Chair:
  Realtime Database → **Data** tab → ⋮ menu → **Export JSON**, and

  ```bash
  npm run pull-claims -- --file=path/to/export.json          # shows the proposal
  npm run pull-claims -- --file=path/to/export.json --write  # writes league/roster.yml
  ```

  Review `league/roster.yml` and **commit it**: that commit is the confirmation.
  (Instead of an export, `FIREBASE_ID_TOKEN=<token> SKIP_LIVE_DATA=false` reads
  the claims live; the token must come from an email-link sign-in, since the
  rules let only verified sign-ins read claims.) Claims are write-once; to fix a
  mistake, delete the claim and its `claimed_ids` entry in the console and have
  the delegate claim again. Anyone with a real mailbox can still sign in and
  claim an id, so share the Pledge Card link only with the delegates and read the
  proposal before committing it: a claim from someone you do not know is never
  bound until you commit it, and you remove it the same way. The proposal takes
  the earliest `managers.max` claims and lists any beyond that rather than
  refusing to propose anything.
- **Pledges.** Delegates press *Submit commitment* before the commit deadline
  and *Submit reveal* between the deadlines. The **Resolve a ballot** workflow
  runs `33_pull_pledges` before `30_resolve_ballot`; locally:
  `SKIP_LIVE_DATA=false npm run pull-pledges -- --ballot=1`. Commitments can be
  pulled at any time; reveals only after the reveal deadline.
- **Fallback.** If Firebase is down, a delegate sends the Chair the blocks the
  Pledge Card shows, and the Chair files them with
  `npm run pledge-ingest -- --kind commit --body-file <file> --at <when sent>`.
  The last submission counts whichever way it arrived: if the delegate's older
  commitment is still in Firebase, later pulls report it as older and leave the
  hand-filed file alone.

## Trust in the Chair

The console's owner bypasses the rules. Between the commit and reveal deadlines
the Chair could read every delegate's reveal in the **Data** tab, and could write
a record with any timestamp. Because the Chair also plays, that is a free option
no other delegate has: read the cards, then decide whether to reveal their own (a
missing reveal is an empty card, so abstaining keeps the cash). Owner-only reads
protect delegates from each other, **not from the Chair**; the same is true of
reveals handed to the Chair by hand. The league accepts this as a trust
assumption. To keep it honest, the Chair submits their own reveal as soon as the
reveal window opens and does not open the Data tab between the deadlines (each
pulled file records the server's `server_at`, so the timing is visible in git).
A league that would rather not trust the Chair has a non-playing delegate create
and own the Firebase project instead.
