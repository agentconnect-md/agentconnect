# Pull requests in the mobile app (checks, reviews, Auto-fix, Merge)

> Status: accepted design. Phase 0 (the write routes' caller authorization) shipped in
> [#4630](https://github.com/agentconnect-md/agentconnect/pull/4630); phases 1–3 are app work plus two small CP fields.
> Marks: **(read)** = confirmed by reading code or designs; **(inferred)** = inferred, not verified by running it.
> Versions read: this repository at `bbd8c814f`; `agentconnect-md/mobile-app` `main` at `310559f`.

## 0. Summary

The dock on the web console's session page has a PR tab (`dock/PullRequestPanel.tsx`); the app has no
counterpart at all. This design adds a **PR** view to the app's session workspace: on phones it is the
fourth segment of the workspace sheet, on the Mac a sixth tab of the side panel. The read path reuses the
existing `GET /sessions/:id/pull-request`, which the app's OAuth token can already call (it is not
`interactiveOnly`, and a GET passes under `mcp:read`). Writes fall into three groups:

- **Auto-fix / Create PR**: one tap, as on web, sent as a webchat turn; no new CP route;
- **Merge-when-ready**: in the app, confirmed once when switched on (it can be undone);
- **Direct Merge**: in the app, behind a confirmation dialog only — no Face ID / device passcode (decision 2).

Both write routes need `mcp:write`. Review found a server-side gap that **is not the app's, but that the app
makes easier to reach**: the merge and auto-merge write routes only checked that the caller could see the
session, not the caller's organization role (viewer) nor whether they could edit the agent (§5.3). Per
decision 1 the rule became "whoever may send this session's agent a message, except organization viewers",
reusing the session-continuation (`session.continue`) authorization plus `denyViewerWrite`. That was phase 0,
fixed in the CP before the app gets write actions, and it **shipped in #4630**.

GitLab, Gitea and Azure DevOps have no session PR view (the CP builds `PullRequestViewService` only when a
GitHub App is configured), and the GitLab design explicitly scopes this panel out of v1; the app follows the
server and does nothing of its own. Push notifications (decision 7): no new "ready to merge" or "checks
failed" pushes; phase 3 considers one "merge-when-ready merged / stuck" push, which needs a new daemon→CP
event (§7).

## 1. Current state

### 1.1 Web: the dock's PR tab (read)

File: `packages/web/src/components/console/dock/PullRequestPanel.tsx`, mounted under
`<DockPanel active={dockTabKey === 'pr'}>` in `views/SessionDetailView.tsx`. Design source:
[webchat-side-panels.md](webchat-side-panels.md) §3.4, §5.2, §7, §12.6.

**Reading and refreshing**

- One probe per session: `fetchSessionPullRequest(sessionId, { refresh? })`. Four outcomes:
  `pending` / `linked` / `none` (404) / `failed`.
- A 404 is **provisional**: a bounded retry over `PR_LINK_RETRY_LADDER_MS = [2s, 5s, 15s, 45s, 90s]`, run
  only while the page is visible; a session status change resets the ladder. The reason: `hook/report`
  (which writes the session→run link) and the terminal `event/session` are two concurrent frames, so the link
  can commit after the status flips.
- The **edge** of activating the tab re-reads once; while active it polls every `PR_POLL_MS = 60_000`; with a
  linked PR the page keeps polling in the background too (`pollWhileHidden: answer === 'linked'`).
- The falling edge of **any** turn forces a re-read (`?refresh=true` bypasses the CP's TTL), because whatever
  the agent did to GitHub during the turn (pushed a fix, resolved threads, opened a PR) lands then.
- On the CP, a `PR_VIEW_TTL_MS = 20_000` in-memory projection with in-flight coalescing
  (`github/pull-request-view.service.ts`).

**What it shows**

- Identity block (kept even when GitHub is degraded): state pill (Open / Draft / Merged / Closed / State
  unknown), `#number`, `repoFullName`, title, `headRef → baseRef`, `+additions −deletions` (only when GitHub
  answered), "View on GitHub".
- Description: clipped at 168px; Show more only past 400 characters.
- A hint for `linkScope === 'shared'` (shared checkout: the PR is not necessarily this session's work alone);
  a hint for `linkAmbiguous` (the branch has several open PRs; the first was taken).
- **Degraded** (`degraded` + `degradedReason`: `rate_limited` / `denied` / `unreachable`): three explanatory
  texts replace checks/reviews/threads; when degraded, the review the agent recorded itself (`agentReview`) is
  shown instead.
- Checks: one row each with an icon (success / failure / pending spinner / skipped / neutral), name and
  duration; a "only the first N are listed" footnote when `checksTruncated`.
- Reviews: one row per reviewer (the wire already folds them into the current review), a bot tag, and a
  `reviewDecision` pill on the section header (Approved / Changes requested / Review required).
- Unresolved threads: cards (`location`, outdated tag, body clamped to 2 lines, author); the count carries a
  `+` when `threadsTruncated` (it is a lower bound).

**Write actions**

| Action           | Channel                                                                                                                                                                  | Preconditions / limits                                                                                                                                                                                                                                                                           |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Auto-fix         | `onPostTurn(autoFixInstruction(view))`: a webchat turn (browser → relay → daemon), **no CP route**; in the same turn the agent uses `gh` to resolve the threads it fixed | **Not rendered** without a usable composer (hook sessions, `resumeDisabled`); disabled while any turn runs (so a queued send is not cleared by the previous turn's falling edge); **not offered in multi-agent sessions** (a send without an @mention runs every participant)                    |
| Create PR        | In the 404 state, the same path sends `createPullRequestInstruction(branch, tracking, base)`; once sent the button becomes "Ask again"                                   | `branch/tracking/base` come from the Git tab's verdict, passed only when Git read **the same** session worktree (`prBranchScoped`); `base` is `gitlog`'s `base` (the workspace's configured branch), not the repository default                                                                  |
| Merge (direct)   | `POST /sessions/:id/pull-request/merge`, squash                                                                                                                          | Two clicks: the first "Merge" only arms (cancellable), the second is the danger-styled "Confirm merge"; disabled when `!canArmAutoMerge` or draft; replaced by a one-line reason when `canMerge === false` (#4630)                                                                               |
| Merge-when-ready | `POST /sessions/:id/pull-request/auto-merge {enabled}`, an EDGE watcher (not GitHub auto-merge)                                                                          | Drawn indeterminate and not clickable when `autoMergeArmed === null` (the daemon could not be asked); on `AUTO_MERGE_SANDBOX_ASLEEP` with `autoMergeSessionPlaced` it wakes this session's sandbox and resends (`retryAfterWake`); a status line shows `autoMergeWaitingOn` and `autoMergeError` |

Also: while the session page is open, `useSandboxKeepAlive(prSessionId)` periodically calls
`POST /sessions/:id/sandbox-keep-alive`, so the daemon does not suspend the pod while there are uncommitted
files or an armed watcher.

### 1.2 CP: three routes (read)

`packages/control-plane/src/http/routes/sessions.ts`, under the `/api/v1/orgs/:orgId` subtree.

| Route                                        | operationId                      | Backend                                                                                                                                             | Returns                                                                         |
| -------------------------------------------- | -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| `GET /sessions/:id/pull-request?refresh=`    | `getSessionPullRequest`          | Identity: the latest PR HookRun, else the head branch of the session's worktree (§12.6); state: one GitHub GraphQL read; `automerge/state` overlaid | 200 `SessionPullRequestDto`; 404 = no PR / no GitHub App / session not visible  |
| `POST /sessions/:id/pull-request/auto-merge` | `setSessionPullRequestAutoMerge` | `automerge/set` sent to the daemon **currently serving** the agent                                                                                  | 200 `{armed, placement, waitingOn, error}`; 403 / 404 / 409 (with `code`) / 503 |
| `POST /sessions/:id/pull-request/merge`      | `mergeSessionPullRequest`        | `mintAutoMergeForAgent` mints a token, GraphQL `mergePullRequest`, pinned to `expectedHeadOid` or the projection's head                             | 200 `{merged}`; 403 / 404 / 409 / 429 / 502                                     |

Key points:

- Authorization (after #4630): all three use `getOrgViewableSession` → `canViewSession` (session visibility).
  The write routes then call `denyViewerWrite` and `maySendInSession` (403 `PULL_REQUEST_MERGE_FORBIDDEN`),
  and finally `github.canArmAutoMerge(agent, …)` — the **agent's** repository clamp (`pull_requests: write`).
  The GET returns the per-caller `canMerge` beside the agent-level `canArmAutoMerge`. See §5.3.
- Merge pins a head, so a newer commit makes GitHub refuse rather than merge an unreviewed version. Before
  decision 11 that was the head of the CP's projection at confirm time (cached up to 20s, or a fresh read),
  not necessarily the head the caller saw; the merge now takes `expectedHeadOid` (the GET's `headOid`) and
  refuses a moved head with 409 `PULL_REQUEST_HEAD_MOVED` (§4.2).
- 409 `code`s: `AUTO_MERGE_SANDBOX_ASLEEP`, `AUTO_MERGE_ALREADY_MERGEABLE` (it can merge now; arming would
  merge on the first tick with no confirmation, so use Merge instead), `AUTO_MERGE_UNSUPPORTED_IMAGE`,
  `DAEMON_FEATURE_MISSING`, `NO_DAEMON`.
- Watcher state lives only in edge memory, never in the database; the daemon's idle sweep asks the pod
  whether it has an armed watcher and renews the hold if so
  (`sandboxHolds.renew(subject, AUTO_MERGE_HOLDER, ['auto-merge-armed'])` in `daemon.ts`), so **a watcher
  survives closing the page or the app** until the sandbox is reclaimed or the daemon restarts (read).
- There are only the `automerge/set` and `automerge/state` request/reply frames; there is **no** daemon→CP
  event when a watcher merges or gets stuck (read).

### 1.3 App: no PR capability (read)

`agentconnect-md/mobile-app` `main` (`310559f`):

- Nothing under `lib/` about pull requests; `API_NOTES.md` records no PR route.
- The session header has a workspace button (running task count) that opens the bottom sheet from
  `openWorkspace()` (`lib/features/sessions/workspace_sheet.dart`, 86% high): **Tasks · Files · Git**; a
  `Segmented` control on iOS, underlined tabs on Android.
- Mac: `enum PanelTab { sessions, files, git, tasks, artifacts }` in `lib/features/desktop/session_panel.dart`,
  conversation on the left and the panel on the right (300–560pt, draggable).
- Git tab (`WorkspaceGit`): branch, changes, commits; `base` is derived from `tracking`
  (`"origin/main" → "main"`, `lib/core/api/workspace.dart`), **not** web's `gitlog.base`.
- Write access: `OAuthTokens.canWrite` (`scope` contains `mcp:write`); a read-only 403 shows the
  `readOnlyGrant` text.
- Confirmation: `confirmDialog` (`lib/ui/adaptive.dart`); biometrics: `Biometrics.confirm()` (`local_auth`,
  Face ID / Touch ID / device passcode), **used today only for "Always allow"** (`approval_card.dart`).
- Sending: `ChatController.send(text)`; while a turn runs a message is **queued**, or **steered into the
  running turn** when `steerable`; `participants` (from `ready.participants`) > 1 means multi-agent.
- Push: Android through FCM and iOS through APNs are both built (`reply` / `approval`); rules in
  [mobile-push.md](mobile-push.md).

## 2. Gaps

| #   | Gap                                                                                                                                               | Owner                      |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------- |
| G1  | The app has no PR view, model or API client methods                                                                                               | App                        |
| G2  | Every session open probes for a PR; a 404 triggers a daemon `workspace/gitstatus` and a GitHub `pulls` list (with a 15s miss cache)               | App behavior + optional CP |
| G3  | merge / auto-merge did not check the caller's role or right to message the agent (web too; the app makes it easier to reach) — **fixed in #4630** | CP (before app writes)     |
| G4  | The app's `send` queues or steers while a turn runs; a PR action must be a standalone turn, enabled only while the session is idle                | App                        |
| G5  | The app's `base` comes from `tracking`; the Create PR instruction needs the workspace's configured base (`gitlog.base`)                           | App                        |
| G6  | Merging cannot be undone, and the app has no convention for confirming irreversible writes                                                        | App + decision             |
| G7  | GitHub only; GitLab / Gitea / Azure DevOps have no session PR view                                                                                | CP (out of scope)          |
| G8  | No event when a watcher merges or gets stuck, so nothing can trigger a push                                                                       | daemon + CP + push         |
| G9  | Session list rows carry no "has a PR" mark, so the app cannot hint at one in the list                                                             | Optional CP                |

## 3. App UI

### 3.1 Entry point and visibility

- **Entry point**: no new button next to the session header's workspace button; a **PR** tab in the
  workspace sheet / Mac panel. Reason: PR, Git and Files are views of the same worktree, and web puts them in
  the same dock.
- **When it appears**: probe once when the session opens (not when the user reaches the PR tab), matching
  web's "panel always mounted, the verdict decides the tab":
  - `linked` → show the PR tab, badged with the unresolved thread count (no number when degraded);
  - `failed` → show the PR tab with "couldn't read";
  - `none` (404, after the ladder runs out) → shown only under web's `prBranchScoped && gitVerdict.changed !== null`
    condition: the agent's workspace is `git` with provider `github`, the session has
    `workspaceIsolation: session`, its content is not purged, and Git read a checkout (the tab filter in
    `SessionDetailView.tsx`, read); the Create PR button additionally needs the session to accept a turn
    (§4.3). Otherwise hidden.
- **Probe cadence (app)**: more conservative than web, since phones move between background and foreground
  far more often.
  - Once on session open; once on the edge of switching to the PR tab; every 60s while the PR tab is visible
    (as `PR_POLL_MS`);
  - once with `refresh=true` at the end of any turn (the app already has the turn-end signal in
    `live_turn.dart`);
  - the 404 ladder runs only its first three steps (2s/5s/15s), and only while the app is in the foreground
    with the session on screen (decision 6);
  - once when the app returns to the foreground with the PR tab visible.

### 3.2 Phones (iOS / Android)

The workspace sheet gains a fourth segment: **Tasks · Files · Git · PR** (`PR · 3` in the iOS segmented
control, a `Badge` on the Android tab). The PR page, top to bottom:

```
┌───────────────────────────────────────┐
│ [Open] #1234  example-org/example-repo ⟳│  identity row: pill + number + repo + refresh
│ Fix flaky retry in uploader            │  title (up to 3 lines)
│ feat/retry → main          +120 −14    │  head→base (middle-ellipsized) + line counts
│ ↗ View on GitHub                       │
├───────────────────────────────────────┤
│ ⚠ GitHub is rate limiting…  (degraded) │
├───────────────────────────────────────┤
│ CHECKS  ✕2  ⟳1  ✓14            ›       │  collapsed to a summary; failures listed open
│   ✕ build (linux)              3m 12s  │
│   ✕ e2e                        11m 40s │
├───────────────────────────────────────┤
│ REVIEWS  [Changes requested]   ›       │  decision pill + count; tap for one row each
├───────────────────────────────────────┤
│ UNRESOLVED THREADS  3        [Auto-fix]│
│ ┌ src/upload.ts:88  (outdated) ───────┐│  card: location, body 3 lines, author
│ │ This retry never backs off…          ││  tap a card → full-text sheet
│ └ alice ──────────────────────────────┘│
├───────────────────────────────────────┤
│ DESCRIPTION                    ›       │  collapsed (last on phones)
╞═══════════════════════════════════════╡  ← fixed bottom bar
│ [ Merge ]   ☐ Merge when ready         │
│ Squash · waiting on checks running: e2e│
└───────────────────────────────────────┘
```

Density decisions:

- **Checks collapse to a summary** (`✕ failed ⟳ running ✓ passed`; skipped/neutral are not counted
  prominently); **failed and running checks are listed open**, passed ones fold behind "Show all N". Web lists
  everything, but 20+ checks on a phone would push threads off the first screen. Each row: icon, name
  (single line, ellipsized), duration; `detail` opens in a small sheet on tap (web uses a `title` tooltip;
  phones have no hover). The `checksTruncated` footnote stays.
- **Reviews fold into one row**: decision pill + "N reviewers"; tap to list one row per reviewer (no avatars,
  the wire has none).
- **Threads are the main content**: card bodies clamp to 3 lines (web uses 2; a narrower phone gets about the
  same character count), `location` in a monospace font ellipsized from the **left** (keeping file name and
  line). Tapping a card opens a full-text sheet that shows the body as plain text **(proposal)**: whether the
  wire's `body` is plain text or Markdown is unconfirmed (inferred: web shows plain text with `line-clamp`).
  Threads are read-only, with no per-thread resolve / reply (as web decided in §5.2).
- **The description goes last, collapsed**: on a phone the user comes to see "can it merge, what is it waiting
  on"; the description is secondary.
- **The merge bar is fixed at the bottom** (inside the sheet's safe area), shown only when
  `!degraded && state === 'open'`, as on web.
- The degraded, shared-checkout and ambiguous hints reuse web's copy (the app is in English today; strings go
  through `app_en.arb`).
- Pull to refresh = `refresh=true`; the ⟳ in the header does the same.

### 3.3 Mac

`PanelTab` gains `pr`: **Sessions · Files · Git · Tasks · Artifacts · PR**. The panel is 300–560pt wide, close
to the web dock's width, so the Mac version **uses web's density**: the full check list, one row per
reviewer, and the description under the identity block, clipped. It reuses the phone components and only
flips the collapsed defaults to expanded (one `dense: false` parameter) **(proposal)**. A check's `detail`
uses a Flutter `Tooltip` (the Mac has hover). The merge bar is likewise fixed at the panel's bottom.

The probe runs on `SessionPanel.attach()`; `opensOn` does not change for PR (Sessions stays the default tab).

### 3.4 States and empty states

| State                    | Phone / Mac content                                                                                                                                  |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| Probing                  | No tab (as web's `pending → return null`)                                                                                                            |
| `failed`                 | "Couldn't read this session's pull request…", with retry                                                                                             |
| `none` + accepts a turn  | Branch note (unpublished / published without a PR) + **Create pull request**; once sent, **Ask again** + "the PR appears after the branch is pushed" |
| `none` + no turn allowed | No tab                                                                                                                                               |
| Degraded                 | Identity block + degraded note + `agentReview`; checks/reviews/threads and the merge bar hidden                                                      |
| Merged / closed          | Identity block + lists (read-only); no merge bar                                                                                                     |

## 4. Which writes go in the app, and how they are confirmed

### 4.1 Which ones

| Action                     | In the app? | Reason                                                                                                                                                    |
| -------------------------- | ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Auto-fix                   | Yes         | The typical phone case: read review comments → hand them to the agent in one tap. It goes through the existing webchat send, with no new server surface   |
| Merge-when-ready           | Yes         | The best fit for a phone: undoable, "set it and go". The watcher lives at the edge and keeps running after the app closes (§1.2)                          |
| Direct Merge               | Yes         | Users do "approve, then merge" on the phone. Irreversible, so behind one confirmation sheet, without biometrics (§4.2, decision 2)                        |
| Create PR                  | Yes         | Also just a webchat turn; but the wait afterwards (branch pushed, PR appears) more easily reads as "nothing happened" on a phone, so the copy must say so |
| Per-thread resolve / reply | No          | Web has neither (§5.2 decision); left to the agent                                                                                                        |

### 4.2 How they are confirmed

- **Auto-fix / Create PR**: **one tap**, as on web, no confirmation (decision 4). On tap the button goes
  straight into a "waiting for the turn" state (spinner), and the turn's end forces a re-read; the remedy for
  a mistaken tap is the composer's existing Stop.
- **Switching Merge-when-ready on**: one `confirmDialog` ("Squash-merge automatically once checks pass, no
  changes are requested and there are no conflicts"). **Switching it off** is not confirmed. No biometrics —
  it can be undone (decision 3).
- **Direct Merge** (decision 2: confirmation dialog only, no Face ID / Touch ID / device passcode):
  1. Tap **Merge** → a confirmation sheet showing `#number`, title, `head → base`, the **merge method "Squash
     and merge"**, the current checks summary and review decision (failed checks or changes requested are
     written in a warning color), and the `linkScope: shared` / `linkAmbiguous` hints;
  2. opening the sheet **forces one re-read** (`refresh=true`) and renders the sheet from that fresh
     projection, which the sheet keeps as its own snapshot, `headOid` included; a later re-read (the turn-end
     refresh, a poll) does not change what an open sheet shows;
  3. tapping the danger-styled **Confirm merge** calls `POST …/merge {expectedHeadOid}` with the snapshot's
     head. Without it the CP pins whatever head its projection holds at confirm time — the cached one if under
     20s old, else a fresh read — which is not necessarily the head the user saw (a turn that pushes while the
     sheet is open, or a sheet left open past 20s). With it the CP refuses with 409 `PULL_REQUEST_HEAD_MOVED`
     when its projection's head differs, and pins GitHub's `mergePullRequest` to that head, so GitHub refuses
     a later push too (decision 11);
  4. on `PULL_REQUEST_HEAD_MOVED` (the CP's read, or GitHub refusing the pinned head after it) the sheet re-reads, renders the new head's checks and reviews with "New
     commits were pushed — review again", and waits for another Confirm; any other merge 409 also re-reads
     before the sheet offers Confirm again;
  5. on success, `Haptics.medium()` and a re-read.
  - `Biometrics` stays reserved for "Always allow"; merging does not reuse it.
- **`AUTO_MERGE_ALREADY_MERGEABLE`**: when an arm is refused this way, the app takes the user straight to
  step 1's Merge confirmation sheet instead of only showing an error (web only shows the error text). Against
  a CP without `headOid` there is no direct Merge to hand off to, so the app shows the refusal's text and that
  the pull request can be merged now from the browser.
- **`AUTO_MERGE_SANDBOX_ASLEEP`**: the app needs a flow equivalent to web's `retryAfterWake`. The app has no
  "wake the agent's sandbox" call today (read: no wake request in `api_client.dart`). Phase 2 only says "The
  agent's sandbox is asleep — send a message in the session to wake it, then try again"; phase 3 adds the
  wake (`POST /agents/:id/wake`, behind web's `wakeAgent(agentId, sessionId)`). That route requires edit
  access to the agent, a narrower gate than merging (risk 2), so the phase 2 hint stays for callers the wake
  answers 403.

### 4.3 The gate for turn actions (G4)

The app's Auto-fix / Create PR require:

- `ChatController.conn` is not `readOnly` / `failed`, and the session can be continued (the same check as the
  composer);
- **no** turn running, no queued message and no unconfirmed steer — otherwise the button is disabled with
  "A turn is already running". They must **not** go through `send()`'s queue or steer branches: a queued send
  would have its "waiting" state cleared by the previous turn's falling edge, and a steer would push the PR
  instruction into an unrelated turn;
- `participants <= 1`: not offered in multi-agent sessions (as on web);
- sending uses a new `ChatController.sendStandalone(text)` (which calls `_start` only when idle) rather than
  reusing `send()`.

The instruction text is web's `autoFixInstruction` / `createPullRequestInstruction`, copied into the app with a
comment naming that source and a unit test pinning the exact text (decision 13).

Create PR's `base`: the app reads `base` from `GET /agents/:id/workspace/gitlog` instead (matching web's
`baseBranchOf(log.base)`), passing `null` when it cannot, so the instruction lets the agent derive it — it
must **not** use the value derived from `tracking` (G5).

## 5. API and permissions

### 5.1 The app token, route by route (read)

The app's token: an OAuth 2.1 access token bound to one organization, `scope` `mcp:read mcp:write` or
read-only `mcp:read`; in the CP `apiKeyPermission = full` and `apiKeyOrgId` = the bound organization
(`http/plugins/auth.ts`, `http/org-scope.ts`).

| Route                                          | `interactiveOnly` | Org binding    | `mcp:read` token                                                | `mcp:write` token | Conclusion                                                |
| ---------------------------------------------- | ----------------- | -------------- | --------------------------------------------------------------- | ----------------- | --------------------------------------------------------- |
| `GET /orgs/:orgId/sessions/:id/pull-request`   | No                | Other orgs 404 | ✅ GET passes                                                   | ✅                | Usable as is                                              |
| `POST …/pull-request/auto-merge`               | No                | Same           | ❌ 403 "limited to read-only"                                   | ✅                | Usable; drawn disabled for a read-only token (decision 5) |
| `POST …/pull-request/merge`                    | No                | Same           | ❌ 403                                                          | ✅                | Same                                                      |
| `POST …/sessions/:id/sandbox-keep-alive`       | No                | Same           | ❌ 403 (not `ownStateWrite`)                                    | ✅                | The app does not call it (§5.4)                           |
| `GET /agents/:id/workspace/gitlog`             | No (inferred)     | Same           | ✅                                                              | ✅                | Used for Create PR's base                                 |
| Auto-fix / Create PR (webchat token + WS send) | —                 | —              | ❌ (the webchat token is a POST; the app already knows the 403) | ✅                | The app's existing send path, nothing new                 |

Conclusion: **the app's existing token is enough**; the server needs no change just to let the app call
these. A read-only sign-in shows the PR view with the merge bar and Auto-fix / Create PR disabled, pointing
to the write permission on the browser consent page and a new sign-in (decision 5).

### 5.2 New API client methods in the app

`lib/core/api/api_client.dart`:

```text
pullRequest(orgId, sessionId, {refresh})        → GET  /orgs/{org}/sessions/{id}/pull-request[?refresh=true]
setPullRequestAutoMerge(orgId, sessionId, on)   → POST /orgs/{org}/sessions/{id}/pull-request/auto-merge {enabled}
mergePullRequest(orgId, sessionId)              → POST /orgs/{org}/sessions/{id}/pull-request/merge {expectedHeadOid}
gitLog(orgId, agentId, sessionId)               → GET  /orgs/{org}/agents/{id}/workspace/gitlog?sessionId=  (base only)
```

The `SessionPullRequest` model mirrors web's `SessionPullRequestDto`. Optional display fields (`autoMerge*`,
`link*`, `provider`) are treated as "missing = older CP", as on web. **`canMerge` is different: when it is
absent the app offers no writes** (decision 12). Web reads an absent `canMerge` as yes because web ships with
its CP; the app does not, and a self-hosted CP older than #4630 (every `v2.19.x` stable) has the write routes
without the caller gate, so the field's presence is the app's phase 0 marker. Merge also needs `headOid`
(decision 11); a CP without it gets Merge-when-ready but no direct Merge. `headOid` and `expectedHeadOid`
ship in one CP release, so a CP that sends `headOid` always honours the pin. The 409 `code` is parsed from
the error body (`ApiException` already keeps `code`, read).

### 5.3 Server change: the write routes' caller authorization (G3) — shipped in #4630

Before #4630 (read): the `/pull-request/merge` and `/pull-request/auto-merge` handlers only did
`getOrgViewableSession` (`canViewSession`) + `github.canArmAutoMerge(agent, …)` (the agent's repository clamp).
`sessions.ts` did not call `denyViewerWrite`, nor check whether the caller could message the agent.

Consequence: a member with the org role `viewer`, or a member who could see an `org`-visible session but not
edit the agent, could merge its PR with the agent's GitHub write access. Web had the same problem, but web's
session page needs someone at a desk; the app turns it into "open any session from the phone list and merge".

**Rule (decision 1): whoever may send this session's agent a message, except organization viewers.**

What "may send a message" is in code (read): to message an existing session the console first calls
`POST /orgs/:orgId/sessions/:sessionId/webchat/token` (`http/routes/webchat-token.ts`, operationId
`mintWebchatSessionToken`; the app's "continuing via the session's web chat token" uses the same route). Its
**authorization** part is:

1. `continuationAudience(s, parent)` (`domain/continuation-audience.ts`): whose audience decides — an ordinary
   session decides for itself; a task (a delegated task page, a webchat coordinator's task) is judged by its
   owning parent session (same agent), and nobody may when the parent is missing;
2. `canContinueSession(audience, ctx, identitySet, externalAccess, grants)` (`session.continue` in
   `authorization/policy.ts`): the viewer role is always refused (even on their own private session); a
   `private` session admits only its recorded owner; otherwise it equals `session.view` (the org / editors /
   schedule / external visibility rules);
3. `canView(agent, ctx)`: the session's agent is visible to the caller (a restricted agent the caller cannot see
   gives 404).

The mint route's later `contentPurgedAt`, `continuableSession(s)` and `resolveContinuationHost` (daemon
reachable, agent not moved) are **technical availability**, not "who may", and are **not reused**: a merge
writes GitHub directly and needs no daemon holding the session's content. `chatCallerRole` /
`chatApprovalsAllowed` in `domain/chat-actions.ts` govern approvals and run settings in a session, not
whether a turn may be sent, and are not reused either. Webchat's per-agent resume path (`resumableBy`) lets a
session's owner resume unconditionally, a viewer-role owner included; decision 1 explicitly excludes viewers,
so the session-continuation rule wins.

What #4630 shipped (read):

1. **A shared helper**, `http/session-send-access.ts`: `maySendInSession(deps, req, session, known?)`, built on
   `mayContinueSessionAudience` (steps 1–3 above). Session detail's composer gate (`canContinue` /
   `continuationUnavailableReason: 'unauthorized'`) and both PR write routes call it, so "may message" and
   "may merge" stay one answer. Since #4696 the webchat mint, the AHP checks and the webchat verify call the
   same request-free core (`authorization/session-send.ts`) instead of their own copies.
2. **Both write routes** (`/pull-request/merge`, `/pull-request/auto-merge`; arm and disarm alike), after
   `getOrgViewableSession`: `denyViewerWrite(req, reply)` (403 "viewers are read-only"; redundant with
   `session.continue`'s viewer refusal, but explicit) → 403
   `{ code: 'PULL_REQUEST_MERGE_FORBIDDEN', message: 'only someone who may send messages in this session can merge its pull request' }`
   when `maySendInSession` fails → the existing `canArmAutoMerge` (the agent's repository clamp) unchanged.
3. **The GET carries a per-caller `canMerge: boolean`** = not a viewer ∧ `maySendInSession` (∧, for a
   run-linked PR, the run's agent visible to the caller). It does **not** fold in `canArmAutoMerge`; the panel
   reads both: `canMerge === false` → "you can't" (web shows `mergeForbidden`, "Only people who can send
   messages in this session can merge its pull request."), `!canArmAutoMerge` → "the agent's access can't".
   The field is optional; an older CP that omits it is treated as `true` (today's behavior).
4. **Audit**: new `AuditKind` values `pull_request_merge` and `pull_request_auto_merge` (one migration), with
   actor, session, agent and repo#PR, plus the credential kind (`interactive` / `api_key` / `oauth_token` /
   `delegated`, via `credentialKindOf`); a merge row also records the pinned head, an arm/disarm row the
   operation. Metadata only, never PR content.
5. **Tests** (`test/integration/sessions.pull-request.route.test.ts`, block "who may write a session's pull
   request"): viewer refused on merge, arm and disarm with `canMerge: false`; a member who can see but not send
   → `PULL_REQUEST_MERGE_FORBIDDEN`; a member who can send → merge, arm and disarm succeed and are audited; a
   private session's owner merges; a read-tier agent is still refused.

The same change fixed web; the app's phase 2 depends on it and needs nothing more from the CP.

### 5.4 What is not needed

- **`sandbox-keep-alive`**: web uses it to keep the pod up while the page is open. An armed watcher is already
  kept alive by the daemon's own idle sweep (§1.2); keeping uncommitted files alive matters little to a phone
  user, and a read-only token cannot call it. The app does not call it.
- **SSE / live events**: PR state is not in Postgres and has no events; the app polls, as web does.

### 5.5 Optional: fewer 404 probes (G2, G9)

Every session open calls `GET /pull-request`; for a session without a PR that costs a daemon
`workspace/gitstatus` plus (for a pushed branch) a GitHub `pulls` list, with a 15s CP miss cache (read: the
comment in `PullRequestPanel.tsx`). The app opens sessions more often than the web dock does, so phase 3 adds a
cheap hint field to the session DTO (e.g. `pullRequestLinked: boolean`, from the existing session→run link or
the feedback association table); the app then probes only when it is `true` or the session is a git worktree,
and list rows can draw a small PR icon from it. (Decision 6.) The run link does not cover a head-branch link (a
PR the agent opened mid-conversation, §12.6 of webchat-side-panels), so the hint must also be set when a branch
lookup finds a PR, or the list icon misses those; until then the app keeps probing git-worktree sessions.

As built (#4708): every `GET /sessions` row carries `pullRequestLinked`, true for a pull-request hook run or a
GitHub pull request the session opened (`session_pull_request`), always false without a GitHub App, absent from an
older CP. The app skips the probe only when it is `false` and the session has no worktree of its own, and draws
the mark only for `true`.

## 6. Other code hosts

| Host          | Session PR view | Basis                                                                                                                                                                                                                                |
| ------------- | --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| GitHub        | ✅              | `container.ts`: `pullRequestView = github ? new PullRequestViewService(...) : undefined` (read)                                                                                                                                      |
| GitLab        | ❌              | Same, and [gitlab-com-integration.md](gitlab-com-integration.md) §18.1 explicitly scopes the session MR panel out of v1: merging is a direct CP write to the provider, and §7.3's credential model has no budget for it (read)       |
| Gitea/Forgejo | ❌              | `gitea/` has only the hook's `status-projection`, `feedback-provider` and so on, no session PR view (read); [codehost-pr-feedback.md](codehost-pr-feedback.md) also says it does "not … expand the console's GitHub PR panel" (read) |
| Azure DevOps  | ❌              | `azure-devops/` has `status-projection` and `review-publisher`, no session PR view (read)                                                                                                                                            |

The app's approach: **no per-host branches**. The app only knows the GET's 200/404; when the server later gives
another host the same DTO (with provider-neutral "View on …" copy, or a `provider` field on the DTO) the app
gets it for free. This design adds an optional `provider: 'github'` to the DTO now (one CP line), and the app
uses it for the "View on GitHub" copy, so changing that copy later needs no app release. The Create PR
instruction itself is provider-neutral (the agent opens the PR with a CLI), but Create PR in the 404 state
**appears only for GitHub workspaces** (web's `prBranchScoped` also requires `workspace.provider === 'github'`),
because the PR panel could not read a PR on any other host (read).

## 7. Push notifications

Decision 7: **no** "checks failed" or "ready to merge" pushes; a merge-result push is reconsidered in phase 3.
The reasons and a phase 3 draft follow.

[mobile-push.md](mobile-push.md) is **level-triggered**: the worker compares "what should be shown now" with
"what was last delivered", and every signal comes from session state in Postgres (`upsertMilestone`,
`setActivityState`, `markRead`, …) (read). PR checks and reviews are not in Postgres, only in GitHub and the
20s in-memory projection, so:

- **"Checks failed"**: not built. (1) The CP would either poll GitHub (against "the GitHub rate limit is the
  one external budget") or subscribe to `check_suite`/`check_run` webhooks and route them to "the session
  owner", which is expensive; (2) the existing PR feedback continuation
  ([codehost-pr-feedback.md](codehost-pr-feedback.md)) resumes the session that created the PR when CI fails
  (inferred: the exact GitHub-side admission events are unverified), and the agent's reply already triggers a
  `reply` push for a webchat session. Documenting the "CI fails → agent resumes → ‹agent› replied" path is
  enough.
- **"PR ready to merge"**: not built. It is a standing state, not an event; what users actually want is
  "merged", which is exactly what merge-when-ready is for.
- **Merge-result push `merge` (phase 3, draft)**:
  - Trigger: the edge watcher merged, or entered a stuck state needing a person (changes requested,
    conflicts, GitHub refusing N times in a row). Needs a new D→C event frame (e.g. `automerge/event
{agentId, repoFullName, prNumber, sessionId, outcome: 'merged'|'blocked', reason}`, behind a feature
    marker); the CP writes a `push_trigger` on receipt.
  - Recipient: **the people who armed it**. `automerge/set` carries no caller identity today and the watcher
    is not persisted. The CP records "who armed which PR from which session" (metadata only; body locality
    holds) rather than carrying a `userId` to the edge and back, which would make the recipient a
    daemon-reported claim. One watcher serves every session that names the PR, so there can be several
    armers. Whether each may still open the session is checked at delivery, as mobile-push requires, because
    an arm outlives the armer's access. The event therefore names its `sessionId` (required, not optional).
  - Audit: the watcher's own merge writes no audit row today; the event is where the CP writes one.
  - Copy: `PUSH_MERGED` ("‹agent›'s pull request #N was merged"), `PUSH_MERGE_BLOCKED` ("Merge of #N is waiting
    on you"); localization keys per mobile-push §5.1. The repository name and PR title are exposures on par
    with the session title, governed by `Org.pushHideTitles`.
  - Preference: `PushEvents` gains `merges: boolean` (default true).
  - It is a one-shot event, not a level-triggered "unread" kind, and does not fully fit mobile-push's
    "keep only what is currently delivered" model; mobile-push would need to define when it clears (e.g. on
    opening that session). This is the main reason it sits in phase 3, and it is built only if it fits the
    mobile-push rules at that time.
- **Phase 3 outcome (2026-12-07): not built.** Checked against mobile-push as of its phase 2/3 changes
  (`confirm`, `request`), it does not fit: (1) session-keyed pushes go to "my chats only" — the session's
  owner — while an arm comes from anyone who may send in the session, so the armer is often not the owner;
  (2) every pushed state there is a Postgres fact the worker re-evaluates, and a watcher's outcome lives in
  edge memory, reported by a daemon (or a sandbox image) that would need a new frame first; (3) a watcher that
  disappears with its sandbox produces no event at all, so the push could promise less than it seems to. It
  becomes worth reopening if mobile-push adds a kind for someone else's session, or if the watcher becomes a
  persisted, CP-owned state.

## 8. Phases

Effort is a rough estimate in days for someone who knows the code.

| Phase | Content                                                                                                                                                                                                                                                                                                                                                                                  | CP                                                                                                                                                                 | web                                                                 | App                                                                |
| ----- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------- | ------------------------------------------------------------------ |
| 0     | **Done in #4630.** Write routes' caller authorization (§5.3, decision 1): `maySendInSession` shared with session detail; `denyViewerWrite` + `maySendInSession` on both write routes; the GET's `canMerge`; two `AuditKind` values + migration + writes; integration tests                                                                                                               | Shipped                                                                                                                                                            | Shipped (`canMerge === false` replaces the merge box with a reason) | —                                                                  |
| 1     | **Read-only PR view**: model + client; phone sheet fourth segment, Mac panel PR tab (full density, decision 10); collapsed check summary, folded reviews, thread cards + full text; degraded/shared/ambiguous hints; probe and refresh cadence (404 ladder 2s/5s/15s, foreground only, decision 6)                                                                                       | `provider` and `headOid` on the DTO, `expectedHeadOid` on merge (~1 day, decisions 9 and 11); a threat-model entry for a caller borrowing the agent's GitHub write | Merge sends `expectedHeadOid`                                       | ~4 days (iOS/Android/Mac looks, widget tests)                      |
| 2     | **Writes**: Merge-when-ready (confirmed once on, `ALREADY_MERGEABLE` hand-off, `SANDBOX_ASLEEP` hint), direct Merge (confirmation sheet + forced re-read + `expectedHeadOid`, squash only, no biometrics), Auto-fix and Create PR (one tap, `sendStandalone`, gate, `gitlog.base`); the read-only sign-in's disabled hint; writes only when `canMerge` is present and true (decision 12) | —                                                                                                                                                                  | —                                                                   | ~3.5 days                                                          |
| 3     | **Optional**: the session DTO's `pullRequestLinked` hint + list icon (§5.5, built in #4708); sandbox wake in the app; merge-result push (§7 draft; not built, see §7's phase 3 outcome)                                                                                                                                                                                                  | Hint ~1.5 days; push ~3 days (protocol frame, trigger, worker branch)                                                                                              | —                                                                   | Hint ~1 day; wake ~1 day; push ~1.5 days (Android/iOS render keys) |
|       | daemon (phase 3 push only)                                                                                                                                                                                                                                                                                                                                                               | `automerge/event` frame naming the session: ~2 days                                                                                                                |                                                                     |                                                                    |

## 9. Risks

1. **Mistaken merge** (highest). A phone mis-tap, irreversible. Mitigation: the confirmation sheet (danger-styled
   confirm button) + a forced re-read when it opens + `expectedHeadOid`, which pins the merge to the head the
   sheet showed (decision 11). Decision 2 adds no biometrics, so anyone holding an unlocked phone can merge
   with two taps — a trade-off the owner accepted. Residual: the checks the user sees are from the re-read
   moment; a check that finishes after it is not shown, and GitHub judges mergeability on the pinned head.
2. **The caller authorization gap** (§5.3) would have grown once the app had writes. Mitigation: phase 0 first
   (done, #4630); the app's phase 2 depends on it. After phase 0 more people can merge than can edit the agent
   (any collaborator who may message an `org` session) — the trade-off of decision 1: merging is the same level
   of authority as "have the agent change code and push".
3. **GitHub rate limits**. With more app users, one read per open session per minute. Mitigation: the CP's 20s
   TTL + in-flight coalescing (one projection shared across clients for the same PR); the app polls only while
   the PR tab is visible and never in the background; a shorter 404 ladder.
4. **Races in turn actions** (G4). Reusing `send()` would queue or steer. Mitigation: `sendStandalone` + the
   idle gate.
5. **The watcher is in memory**: after the sandbox is reclaimed or the daemon restarts, "Watching" disappears,
   and an app user expects an automatic merge that never comes. Mitigation: reuse web's placement copy
   ("Watched in the agent's sandbox — reclaiming the sandbox stops it"); phase 3's `merge` push could cover
   "stuck" but not "watcher gone" (there is no event) — a known limitation.
6. **Multi-agent / shared checkout**: the PR is not necessarily this session's alone. Mitigation: keep the
   `linkScope: shared` and `linkAmbiguous` hints, also on the merge confirmation sheet.
7. **Older CP**: against a self-hosted CP without these routes the GET 404s, indistinguishable from "no PR".
   Acceptable: the tab simply does not show. A CP with the routes but older than #4630 sends no `canMerge`, and
   the app then offers no writes (decision 12), because those routes lack the caller gate.
8. **Signing a device out does not disarm.** A Merge-when-ready armed from a phone keeps running after that
   phone is signed out or revoked; with no biometrics on either write this is worth knowing. Mitigation: the
   watcher still merges only under its own conditions, the arm is audited with its credential kind, and anyone
   who may merge can disarm it from web or another device. Not addressed further.

## 10. Decisions (2026-12-04; 11–13 added in review, 2026-12-07)

1. **The merge / auto-merge caller is whoever may send this session's agent a message, except organization
   viewers.** Implemented by reusing the session-continuation authorization (`continuationAudience` →
   `canContinueSession` → `canView(agent)`, extracted as the shared `maySendInSession`) plus `denyViewerWrite`;
   the continuation's technical availability checks (content purged, daemon reachable, …) are not reused. The
   GET gains `canMerge`, and both routes are audited (§5.3). Shipped in #4630.
2. **Direct Merge on phones uses a confirmation dialog only**, no Face ID / Touch ID / device passcode (§4.2).
3. **Switching Merge-when-ready on is confirmed once**; switching it off is not; no biometrics (§4.2).
4. **Auto-fix and Create PR are one tap, as on web**, no confirmation (§4.2).
5. **Read-only sign-ins** (no `mcp:write` on the token) see the PR view with the merge bar shown but disabled,
   with the hint "View only — to merge, sign in again in the browser and allow changes on the consent page".
   The hint points to **the write permission on the browser consent page** (the consent page describes
   `mcp:write` as "Create and modify your agents, schedules, and integrations", read), not to Add device's
   "Allow changes" switch, which was removed from Add device on 2026-12-04. The app's `readOnlyGrant` text
   ("View only. Answering requests and sending messages need write access. Sign in again and allow it.", read)
   does not mention that switch, so only the merge bar's hint is new.
6. **404 probing**: phase 1 shortens the ladder to 2s / 5s / 15s, run only while the app is in the foreground
   with the session on screen; once phase 3 adds the `pullRequestLinked` hint, only sessions with `true` or a
   git worktree are probed (§3.1, §5.5).
7. **Push**: no "checks failed / ready to merge" pushes; a merge-result push is reconsidered in phase 3 (§7
   draft).
8. **Squash is the only merge method**, as on web; the confirmation sheet says "Squash and merge".
9. **The GET DTO gains an optional `provider` field**, which decides the app's "View on GitHub" copy (§6).
10. **The Mac PR tab uses web's full density**, not collapsed; components are shared with phones, with
    expanded defaults (§3.3).
11. **Merge pins the head the user saw.** The GET carries `headOid` (nullable) and `POST …/merge` takes an
    optional `expectedHeadOid`, refused with 409 `PULL_REQUEST_HEAD_MOVED` when the CP's projection has another
    head; web sends it too. CP change in phase 1 beside `provider` (§4.2).
12. **An absent `canMerge` means no writes in the app** (not web's "absent reads as yes"), since the app talks
    to CPs older than #4630 (§5.2).
13. **The app keeps its own copy of the agent instructions and the tab rule.** `autoFixInstruction`,
    `createPullRequestInstruction`, the 404 tab rule (`prBranchScoped` and its conditions) and the multi-agent
    rule are restated in the app, each with a comment naming web's source and an app unit test pinning the exact
    instruction text, so a change on either side shows up in review. A CP-served instruction was considered and
    deferred: the text is the client's request to the agent, not a server rule, and nothing else needs it.
