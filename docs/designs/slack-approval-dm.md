# Slack Approval DM

> **Status:** Implemented (issue
> [#1648](https://github.com/agentconnect-md/agentconnect/issues/1648)); both
> stacked changes (§9) and the console states (§7, #1704) have shipped. File/line references describe the
> shipped machinery this design composes.
>
> **Scope:** protocol + control-plane + daemon + web. The DM is Slack only — it is
> the one platform whose linked identity can address a DM (see §4.4, §10) and the
> one platform with DM-capable read ports today. §6.5 covers Feishu/Lark too.
>
> Related documents:
> [slack-identity.md](slack-identity.md),
> [session-visibility.md](session-visibility.md) (§7 identity linking),
> [resource-visibility.md](resource-visibility.md),
> [shared-bot-relay.md](shared-bot-relay.md),
> [linear-integration.md](linear-integration.md) (the "open the console"
> fallback this design upgrades from).

## 1. Background and goal

When an ACP runtime asks `session/request_permission` (or Codex maps an MCP
tool approval onto `elicitation/create`), the daemon's
`PermissionCoordinator` resolves it on one of two paths:

- **Chat path** — only when the agent lets people in chat approve tool
  calls (`chatActions` at `approve` or `settings`) _and_ the session's platform has
  an approval card (the `approvalCards` facet, integration-plugin-architecture.md
  §7.3): an interactive card with one button per ACP option is posted **into the
  session's own conversation** (`awaitChatPermission`,
  `packages/daemon/src/permissions/coordinator.ts`). Outside a synced platform
  (§6.5), anyone who can see the conversation can click it — which is exactly
  why the agent's setting gates it.
- **Editor path** — otherwise: the ACP promise is parked, a durable row
  lands in the daemon's `permission_requests` table
  (`packages/daemon/src/store/local-store.ts`), and chat gets only a notice:
  _"🔒 Permission requested. Ask an Agent editor to allow it from the Agent
  or Session page."_ (§5.5 says how it reads once decided.) The console polls
  `GET /orgs/:org/agents/:id/permission-requests` (the CP proxies to the
  owning daemon and persists nothing) and an agent **editor** decides from
  the Agent or Session page.

The editor path is safe but silent: no human is told _personally_ that an
approval is waiting. If the editor is not watching the console, the turn
hangs until someone wanders by.

**Goal:** when an approval enters the editor path, the daemon additionally
**DMs one specific human on Slack** — a person who (a) is authorized to
decide (can edit the agent) and (b) has proven the Slack account is theirs
(linked identity). The DM carries the approval card, a console session deep
link, and — when the triggering message came from Slack — a permalink to it.
The approval itself keeps living on the web exactly as today, and the
console's approval cards learn to show **who** decided (§6).

Non-goals: replacing the in-conversation chat card (it stays, unchanged
behind its setting), console notifications (§7, deferred), a server-side
notification store (§8), any platform other than Slack (§10), and a reverse
Slack→console identity index (§4.4).

## 2. The trust model — why a DM is the editor path, not the chat path

The in-conversation card is gated by `chatActions` because, outside a synced
platform (§6.5), it performs **no per-user authorization**: any conversation
participant can click it. The DM card is the opposite: its recipient is chosen
by the same `canEdit` predicate the console decision route enforces
(`packages/control-plane/src/http/routes/agents.ts`), and the Slack account
is bound to that console user by a Logto assertion (a Slack OIDC sign-in or
an Account API link under the user's own session — never an email guess).

So the DM surface is **the editor path delivered over Slack**, and:

- it is **not** gated by `chatActions`;
- a click on a DM card is honored only when the acting Slack user **is the
  DM's addressed target** and **still passes both gates at click time**
  (§6.3) — routing-time authorization is not an indefinite grant;
- everything else about the request (durable row, console surfaces, decision
  frames) is the unmodified editor path. A DM decision and a console
  decision race exactly like two console editors do today, settled by the
  existing compare-and-swap on `status = 'pending'`.

## 3. Recipient selection — the preference chain

One human is DM'd per pending request (no fan-out, no escalation, no
per-user or per-org opt-out — the console queue is the backstop). The chain
is anchored to one Slack workspace at a time; when the agent is connected
to more than one, it runs per workspace in a stable order and the first hit
wins (§4.2). Every rung must pass both standing gates before it can win:

- **Authority:** the candidate's console user satisfies `canEdit(agent)`.
- **Identity:** the candidate has linked a Slack identity **in the bot's own
  workspace** — `slackIdentityFor(sub).teamId` equals the bot's workspace
  anchor, keyed on the `(teamId, userId)` pair per
  [slack-identity.md](slack-identity.md). The anchor is `Bot.teamId` when
  present (platform-app installs) and otherwise the auth.test-reported
  `Bot.workspaceId` — the provenance `ownerIdentity`'s transport scope
  already carries; a token-installed bot has no `teamId` at all.

The rungs, in order (from the issue discussion):

1. **Conversation turn owner** — `TurnPlan.requesterId`, the Slack sender of
   the triggering message. Already threaded into the approval record as
   `requesterId ?? session.triggeredBy`.
2. **Session owner** — `SessionMeta.ownerIdentity`. For chat-triggered
   sessions this is the `slack:T…:U…` pair; for webchat/API sessions it is
   `user:<id>`, a console user directly (which then only needs the identity
   gate to find its Slack account).
3. **Explicitly selected audience** — for a `restricted` agent, the members of
   `Agent.sharedWith` (this is the explicit human sharing list — not
   `callPolicy`, which governs agent-to-agent reach). The first member that
   passes both gates wins; ties break deterministically (stable audience
   order) so retries pick the same person.
4. **Agent creator** — `Agent.createdByUserId`.
5. **Any linked editor** — only when rungs 1–4 hit on none of the offered
   integrations: one editor linked there, organization owners first, then by
   join date and user id, walking the integrations in the order offered.
   Without it, a request asked by someone who may not answer it reaches nobody
   when the agent is `org`-visible and has no creator who still edits it, though
   editors are linked.

Authority and notification preference are separate. Organization owners pass
`canEdit` even when absent from `sharedWith`, so an owner can be selected as
the requester, session owner, or authorized creator, and owners come first
at rung 5. The role never displaces a rung 1–4 hit, including an explicitly
selected member at rung 3. Exactly one person is chosen; do not add owners to
`sharedWith` or broadcast approvals to them. Click-time verification reuses the
same live `canEdit` decision and linked-identity check.

If no rung produces a target, behavior is **exactly today's**: the chat
notice plus the console queue. Resolution failing can never fail, delay, or
auto-answer the approval itself — the DM is a best-effort notification
bolted onto a flow that already works without it.

Rungs 1–2 start from a _Slack_ id, and there is deliberately no reverse
index from a Slack user to a console account
([slack-identity.md](slack-identity.md), §4.4 below). So a Slack-id rung is
verified by a forward scan over the **eligible-editor set** — the console
users who can edit the agent: forward-resolve their linked Slack identities
and check whether the rung's `(teamId, userId)` pair is among them. One
scan serves every Slack-id rung plus rung 3. For a `restricted` agent the set
includes selected editors and organization owners; for an `org`-visible agent it is
the org's whole editor-capable membership — so the scan is capped, not
assumed cheap (§4.2).

## 4. Target resolution runs on the Control Plane

### 4.1 Why the CP

Everything the chain needs beyond rung 1 lives CP-side: `ownerIdentity`,
`Agent.visibility` / `sharedWith` / `createdByUserId` (none of which are in
`AgentSpec`, deliberately), the `canEdit` policy, and above all
`LogtoIdentityService.slackIdentityFor` — Logto is the only identity store.
Pushing the audience into `AgentSpec` would still leave the daemon unable to
resolve identities, so the daemon asks instead.

### 4.2 The frame pair

A synchronous daemon→CP request/reply over the existing WS, modeled on
`github/review-authorize` → `github/review-authorized`:

- **`agent/approval-route`** (daemon→CP):
  `{ agentId, sessionId, requestId, requesterId?, integrationIds }` —
  `requesterId` is the turn owner's Slack member id when the turn came from
  Slack; `integrationIds` are the agent's connected Slack integrations in
  the order to try, the session's own bot first when the session is on
  Slack. Each names a workspace that anchors its own identity gate.
- **`agent/approval-routed`** (CP→daemon):
  `{ requestId, target?: { integrationId, teamId, userId, displayName?,
consoleUserId } }` — the CP evaluates the chain once per workspace in the
  given order and answers with the first hit; absent `target` means "no
  eligible recipient, keep today's behavior".

Sessions **not** triggered from Slack (webchat, GitHub, webhook, Telegram…)
are covered by the same shape — they are precisely the approvals with no
chat surface at all, so the DM matters most there. The daemon simply lists
every Slack integration the agent is connected to (almost always one) and
lets the CP pick.

The same pair also serves the decision-time revalidation of §6.3:
`agent/approval-route` with `verify: { integrationId, teamId, userId,
consoleUserId }` set asks not "whom should I DM" but "is this Slack pair,
**right now**, still the linked identity of this console user, and can that
user still edit this agent" — answered by `{ requestId, allowed,
displayName? }`. Naming the addressed console user makes the check a single
forward lookup instead of a scan. Routing is best-effort (§4.3);
verification is not — it authorizes an action, so an unanswerable verify
fails closed.

A verify that names no console user (`chat-actor-v1`) asks whether a chat member is any
editor's linked identity, for the in-conversation card where the organization syncs Slack's
session access (§6.5). `teamId` may be left to the integration's own workspace. It runs the same
capped forward scan, over the editors, and when the membership is within the cap over every
member too, so a refusal can say whether the member is linked to anyone.

Past the cap the members are not scanned. The chat member is looked up from the chat side
instead: one read asks the identity provider which account holds that external identity
(`LogtoIdentityService.subjectsLinkedTo`), the account's own record confirms the link and its
tenant, and the account is matched to an active member of the organization by the subject it
signs in as. The answer is the same as a scan's, an editor allowed and any other member told
apart from a stranger, at the cost of one provider read whatever the organization's size. This
works where the provider stores the chat member id as the identity's own id (Slack, Google
Chat, Discord, Microsoft Teams). Feishu/Lark and Telegram keep theirs in the profile, so they
keep the capped scan, and over the editor cap they refuse. A failed lookup falls back to that
scan as well.

A third form serves assistant-mode drafts ([assistant-mode.md](assistant-mode.md)
§5.5): `agent/approval-route` with `consoleUserId` set asks for exactly that
console user's linked Slack account, never the chain. The reply names that
user, who must still be an editor linked in one of the listed workspaces, or
nobody. The daemon ignores a target naming anyone else, which is what a
control plane that predates the field answers with. A click on such a card is
verified with the `verify` form like any other DM card.

The CP evaluates the chain of §3 with the `linkedMemberIds` machinery
(`packages/control-plane/src/orchestrator/linkedDm.ts`): the same
per-subject-cached forward reads, the same `AUDIENCE_CONCURRENCY`, the same
fail-closed posture. `MAX_AUDIENCE` bounds the forward scan of §3, and the
scan's input is the eligible-editor set — `sharedWith` for a `restricted`
agent, the org's editor-capable membership for an `org`-visible one. When
that set exceeds the cap, every rung that needs the scan — rung 3 and any
rung whose candidate is a Slack id (rung 1; rung 2 for chat-triggered
sessions) — is skipped rather than fanned out, keeping the fail-closed
default of no DM. Rungs whose candidate is already a console user (rung 2
for `user:<id>` owners; rung 4, the creator) are genuine single lookups and
always run. Over the cap, rung 5 looks up only organization owners, one at a
time.

### 4.3 Degradation

The CP is not on the message hot path and this does not put it there: the
route query is a bounded, best-effort control-signaling exchange. CP
unreachable, slow past a short timeout, or answering without a target ⇒ the
editor path proceeds untouched (notice + console). The daemon never blocks
the approval on the reply — it posts the DM when and if a target arrives.

### 4.4 What is deliberately not built

No `UserIdentity` / reverse-index table. Two designs
([slack-identity.md](slack-identity.md),
[session-visibility.md §7](session-visibility.md)) already record why the
forward read-through is the model: Logto stays the only store, and the
identity is an assertion because it entered Logto under the user's own
session. The chain is small by construction (three single candidates plus a
capped audience), so the forward scan is cheap and this design inherits it
unchanged. The lookup §4.2 uses past the cap is a read-through too, the other
way round: it asks Logto and stores nothing.

## 5. The DM itself

### 5.1 Delivery

The daemon resolves the DM channel with the shipped primitive
`SlackConnection.openDirectMessage(userId)`
(`packages/daemon/src/slack/connection.ts` — `conversations.open` first;
posting to a raw `U…` id while customizing agent identity routes through
Slack's notification-only `USLACK` conversation, so the `D…` channel is
mandatory). All required scopes — `chat:write`, `im:write`, `im:read` — are
already in `SLACK_BOT_SCOPES` (`packages/protocol/src/slack-app-manifest.ts`);
**no new scope, no reinstall**.

### 5.2 Content

One message per pending request, containing:

- what is being asked — the same `permissionRequestSummary` /
  `elicitationApprovalSummary` text the console shows, secret-masked as
  today (the coordinator masks before any surface sees params);
- who triggered it (`requesterName`), and which agent/session;
- the **console session deep link** — the daemon already builds
  `<webAppUrl>/<orgSlug>/sessions/<id>` (`sessionLink`,
  `packages/daemon/src/cp/client.ts`);
- when the triggering turn came from Slack, a **permalink to the source
  thread** — built locally from pieces the daemon already holds
  (`packages/daemon/src/platforms/slack/permalink.ts`), no
  `chat.getPermalink` round trip;
- the Allow/Deny buttons — `buildPermissionCard` /
  `buildElicitationCard` (`packages/daemon/src/slack/render.ts`) reused
  as-is, since their `action_id` / `value` encoding is
  channel-independent.

### 5.3 Routing the click back — both transports

The button's routing key is the `block_id`, not the conversation, so a card
in a DM channel routes exactly like one in the session thread:

- **Shared/HTTP bots:** the relay's `POST /slack/interactions` decodes the
  `encodeSharedSlackStatusTarget` block id into
  `{agentId, integrationId, sessionKey}` and forwards a
  `permission-choice` to the owning daemon
  (`packages/relay/src/platforms/slack/http-ingest.ts`). Today the daemon
  encodes that target only when `isHttpSlackIntegration`; a DM card must
  carry it on that path unconditionally.
- **Direct (Socket Mode) bots:** the daemon's own
  `app.action(ac_perm:*)` handlers fire regardless of channel; nothing
  changes.

### 5.4 Lifecycle

- **One top-level message per request**, no threading and no cross-request
  coalescing: a DM thread is easy to miss, and every pending approval must
  trip the recipient's unread badge on its own. Approvals are rare enough
  that a burst is itself the signal something is wrong.
- **Resolution:** whoever decides (DM click, console, or the in-thread chat
  card), the DM card is rewritten to the resolved state
  (`buildPermissionResolvedCard`) naming the decider — same treatment the
  in-thread card gets from `decideEditorPermission` today.
- **Cancellation / expiry:** the sweeps that already release pending
  approvals (turn cancel, session teardown, ownership takeover via
  `recoverPermissionRequests`) also rewrite the DM card to "expired". Dead
  buttons must not survive; a click on a stale card gets the existing
  "no longer pending" answer.
- **Restart survivability:** the in-memory card handle (`channel`, `ts`)
  dies with the daemon, so the row gains two nullable columns (§6.1) to let
  a takeover or restart rewrite the orphaned card instead of leaving live
  buttons pointing at a resolver nobody holds.
- **No timeout:** pending approvals have none today and this design adds
  none.

### 5.5 The conversation's notice says how it ended

A notice still reading "Permission requested" after an editor answered sends
people after an editor who already acted, and one left by a stopped turn or a
restart waits forever. So on a platform with an approval card that can edit its
messages (Slack, Teams, Telegram, Discord, Feishu/Lark, Google Chat) the editor path's notice is posted
through the card facet (`turnNotice`, on the turn's apply chain), its handle is
kept, and it is rewritten in place once the request settles (`turnNoticeSettled`):

| Outcome                  | The notice reads                    |
| ------------------------ | ----------------------------------- |
| An editor allowed it     | _"✅ Permission granted by Ada."_   |
| An editor denied it      | _"🚫 Permission denied by Ada."_    |
| The turn ended undecided | _"⏳ Permission no longer needed."_ |

A console decision with no recorded name reads "by an Agent editor". In an
external conversation the line names nobody ("✅ Permission granted."): the
notice there never named a person, and the decider is an organization member.
The handle rides the same row columns a task's notice uses
(`noticeIntegrationId`, `noticeChannel`, `noticeTs`) with `noticeKind = 'turn'`,
so the reconnect sweep that settles a task's notice (assistant-mode.md §5.6)
rewrites this one too, in its own words and without a name. A request that
settles while the notice is still posting gets its settled line once the post
returns.

DingTalk and QQ have no approval card, so their notice stays as posted: neither
connection can edit the message it sent, and a second line on every decision
would double the noise (and QQ's passive replies are limited in number and
time). A webchat conversation lists its pending requests itself, and Linear's
activity feed already follows a gate through to its decision.

WeCom has an approval card although its long connection cannot edit a message
at will: it may replace a template card only under the `req_id` of a tap on
that card, within 5 seconds of the tap. The card is a `button_interaction` card
of up to six options whose task id (`aca-<requestId>`) tells its taps apart from
a question card's; a tap reaches core by option position with the tapper's
userid as the actor, and the decision replaces the card under that tap. A card
settled any other way (in the console, by expiry, by a cancelled turn) stays as
it is until someone taps it, and that tap replaces it with the settled card
without asking core. A tap on an approval card nothing on the daemon knows (its
record went with a restarted connection) replaces it with "No longer pending".
WeCom has nowhere to tell one member something privately, so a refused tap is
answered in the card's conversation, at most once per card. A longer option list,
and the editor path's notice, stay as on DingTalk: the notice is posted once and
never rewritten.

## 6. Recording the decision

### 6.1 Store (daemon SQLite, `permission_requests`)

New nullable columns:

- `resolvedBy` — who decided: `user:<consoleUserId>` for console decisions,
  `slack:<teamId>:<userId>` for DM/chat-card decisions (the `ownerIdentity`
  encoding, keyed on the pair per the standing rule);
- `resolvedByName` — display name captured at decision time;
- `notifyChannel`, `notifyTs` — the DM card handle, for §5.4;
- `noticeKind` — `turn` when the notice handle is the editor path's own notice
  (§5.5), null for a task's notice.

The existing `ownerId` column is the daemon-pool lease and is **not** a
human — untouched.

### 6.2 Wire and DTO

`AgentPermissionRequestRecord` (`packages/protocol/src/frames/agent.ts`)
gains optional `resolvedBy` / `resolvedByName`; `AgentPermissionDecision`
gains the decider (the CP fills it from the authenticated console user —
today the decision frame carries no actor at all). CP DTO and web client
types follow. `protocol` is consumed by both daemon and CP — both sides
rebuild and both sides get checked, per the standing rule.

A live permission request's record also carries its own ACP options
(`optionId`, `name`, `kind`), so the console offers one control per option
as the chat card does, including `allow_always` (#1969). The daemon reads
them from the parked request, not from SQLite, so a settled row carries
none; an elicitation carries none either, and a list the record cannot hold
whole carries none rather than a partial one. `AgentPermissionDecision`
gains an optional `optionId`, re-derived against the request's own options:
an option the request never offered, or one whose kind contradicts
`decision`, is refused and the request stays pending. `decision` stays
required and agrees with the option, so a daemon that predates the field
still applies its binary mapping, and a console that sends no `optionId`
keeps it too: Allow picks the first `allow_once` (else `allow_always`), and
Deny the first `reject_once` (else `reject_always`, else cancels).

### 6.3 Actor verification on the DM card

`handlePermissionChoice` refuses an in-conversation click when
`chatActions` is `talk`. It learns to distinguish card origin:
for a DM-originated request (the coordinator knows — it posted it), the
gate is replaced by two checks, both required:

- **Actor equality** — the clicking Slack user's `(teamId, userId)` must
  equal the addressed target's. A 1:1 DM makes mismatch nearly impossible,
  but the check is what makes the authorization claim of §2 true rather
  than topological.
- **Decision-time revalidation** — routing-time `canEdit` is not an
  indefinite grant: these requests have no timeout, and before the click
  lands the target may have left the org, been demoted, dropped from
  `sharedWith`, or unlinked the Slack identity. So the daemon revalidates
  through the CP (the `verify` form of §4.2) that the actor's pair still
  maps to a console user who can edit the agent — the same predicate the
  console decision route evaluates at action time. The verify failing,
  answering `allowed: false`, or being unanswerable (CP down) all **fail
  closed**: the click is refused, the card is annotated "decide from the
  console", and the request stays pending. The routed target's
  `consoleUserId` plus the verify's fresh `displayName` are what land in
  `resolvedBy` / `resolvedByName`.

In-thread cards keep their existing gate, plus §6.5 where session access is synced.

### 6.4 Elicitation clicks carry no actor today

§2's addressed-target rule must hold for approval **elicitations** (Codex
MCP approvals over `elicitation/create`) too — but the current elicit-choice
path drops the actor on both transports: `onElicitChoice` has no actor
parameter, the Socket Mode handler never calls `actorOf`, and the relay's
`elicit-choice` frame omits the acting user. That plumbing is therefore in
scope for this delivery (§9) — actor on the Socket Mode handler, an
acting-user field on the relay frame, and the §6.3 checks in
`handleElicitChoice` for DM-originated cards — so both request kinds get
identical interactive DMs; the two runtimes must not diverge here.

### 6.5 The in-conversation card where session access is synced

Where the organization syncs a platform's session access and that platform's provider can match
chat members (`chatMemberTenant`, integration-plugin-architecture.md §9: Slack and Feishu/Lark),
"What people can do in chat" admits only the agent's editors (product-conventions.md). The CP
projects `chatAuthority: 'editors'` onto each such integration spec while the sync is on, and
re-pushes the platform's integrations when it is switched. A click on the in-conversation card,
approval elicitations and tasks' cards included, is then honored only when the clicker is an
editor's linked identity: on Slack the pair in the bot's workspace, on Feishu/Lark the union_id
in the bot's region, which the daemon carries as `InteractionActor.memberId` and refuses a click
without. It is asked with the anonymous verify of §4.2 and cached on the daemon (an editor two
minutes, a refusal thirty seconds, an unanswered question never). An unreachable CP, one without `chat-actor-v1`, or an
agent over the editor cap on a platform whose link cannot be looked up from the chat side (§4.2)
refuses the click too. An agent that answers only people with access
([resource-visibility.md](resource-visibility.md) §14.11) is judged this way on every integration,
whatever its `chatAuthority`. A refusal is told only to the clicker and the
card stays live: it says only an Agent editor can answer, tells a member linked to no console
account how to link one, or, when the check could not run, says to try again in a moment. It
carries no console link: the session is `external` (session-visibility.md §1), so its page
opens only to linked members with access to the same conversation, with no editor override, and
an editor linked elsewhere would get a 404. A click in a closed conversation still
gets the console link, as on any platform.
Beside a permission request's card, the editor DM of §5 goes out too unless the turn owner is an
editor. It is routed over the agent's Slack integrations first, then those whose platform opens a
1:1 chat (`approvalDmIntegrations`); an editor routed to one of those gets the card in that chat
through the platform's facet, as on the editor path (teams-integration.md §4.4). On a synced
Feishu/Lark integration of an agent with neither, nobody is DMed, and the request waits for an
editor in the conversation or the console; a Feishu/Lark approval DM is not built yet. The first
answer decides: the DM's addressee is checked as §6.3 says, anyone else as here. An approval
elicitation's in-conversation card gets no DM beside it yet, though it shares the one pending
record and settle path (§11.4); editors answer it there or in the console. A conversation shared with another
organization takes the editor path instead of the asker's DM. A task's card keeps the
row's `notify*` handle, so the DM beside it keeps its own (`besideIntegrationId`,
`besideChannel`, `besideTs`), as an editor's card off Slack always does, and the reconnect sweep
of §5.4 retires both. §4.4 holds: the check
reads through to the identity provider and keeps no reverse index.

## 7. Console notification states

The console bell shows a session that is waiting on a human as an **unread**
item and flips it to a **read** "Approval resolved" item once the wait ends.
Delivered after the DM work as its own change (#1704); this section records
the shape that shipped, which is narrower than the issue's original ask.

**Signal.** The daemon's permission coordinator emits the protocol's
`agent/activity` frame — revived for this purpose, and now carrying the
session's outward id — with `awaiting_permission` when the **first**
answerable request parks on a session and `idle` when the **last** one
settles, whatever path it took: an editor-path permission or elicitation, or
an in-conversation chat card (all three are decidable from the console).
`thinking` and `tool_call` remain declared but unemitted. The CP persists the
enum into `SessionMeta.activityState`, fenced to the reporting agent, and
publishes a `session-state` event on the org SSE stream after commit. Two
guards keep the column honest: the CP resets a daemon's `awaiting_permission`
rows to `idle` when that daemon's connection closes and when a session's `end`
milestone lands, and the daemon re-asserts its live waits from the
coordinator's in-memory set on every (re)connect, after its durable session
metadata outbox has drained, and again for one session whenever that
session's metadata snapshot is acknowledged — the CP has no row to flag until
then, so a wait reported earlier was dropped, and the drain's own retry path
is what makes the acknowledgement the reliable trigger.
Every approval-state write on the CP — the handler's persist, the close
clear, and a silent clear on `register` — runs on one per-daemon tail in the
connection registry, so the last mutation a connection makes is always its
clear, a fast reconnect's replay always writes after it, and a superseded
socket's leftovers cannot outlive the connection that made them.

**Feed.** `GET /orgs/:orgId/sessions?view=flat&activityState=awaiting_permission`
— an activity-state filter on the existing list route, whose rows now carry
`activityState`. The console holds one shell-wide read of it, revalidated on
the `session-state` SSE event and on stream reconnect; there is no poll.
Client-side, the bell keeps only sessions whose agent carries the caller's
`canEdit` flag — the predicate the decision route enforces (§2) — so a viewer
never sees an item it cannot act on. The session list itself shows no marker.

**Bell.** A client-local `approval` category driven by the notification
center's snapshot reconciler, keyed per session. Pending: an unread item
("Approval needed", agent name, session title) that raises a toast and
deep-links to the session page. Resolved: when the session leaves the pending
set the item flips to read and renders "Approval resolved" — with **no decider
name and no decision**, and no distinction between allowed, denied, and
expired, because the CP never sees any of those and the browser makes no
per-agent lookup to learn them. The decider stays on the approval cards (§6).
A decision made from the current tab flips its item to read immediately. A
tab that was closed while a request was pending sees the same read item on
its first snapshot after reload. Read state stays per-browser, and §8 still
holds: nothing about approvals is stored server-side beyond the enum.

## 8. Explicit non-goal: a server-side notification store

Cross-device unread state, digests, or push would need a CP-persisted
notification model that does not exist for _any_ category today. That is an
independent piece of infrastructure with its own design; bundling it here
would couple a small routing feature to a large one. Whatever revives §7
stays client-local unless that infrastructure arrives first.

## 9. Delivery

One delivery — notify **and** interactive DM together — as two stacked
changes:

1. **Protocol + CP** — the §4.2 frame pair, the CP chain evaluation, and
   the decision-time verify.
2. **Daemon + web** — DM delivery (§5), actor equality + revalidation
   (§6.3), the elicitation actor plumbing (§6.4), `resolvedBy`
   columns/frames (§6.1–6.2) with the console approval cards showing the
   decider, card lifecycle + restart survivability (§5.4), and the
   unconditional `block_id` target on DM cards (§5.3).

Console notifications (§7) followed as their own change (#1704).

## 10. Out of scope / future

- **Other platforms.** Feishu/Lark's linked identity asserts a cross-app
  `union_id` while its messages carry an app-scoped `open_id` — matching
  needs a resolution step `linkedMemberIds` deliberately refuses to guess
  at. Telegram/Discord have no linked-identity assertion at all. Microsoft
  Teams posts its own approval card into the editor's 1:1 chat, for a
  permission request or an MCP approval with choices, and the click is
  verified as §6.3 says ([Teams](teams-integration.md) §4.4).
- **Multi-recipient fan-out / escalation.** One target per request. If the
  chosen human is away, the console queue is the backstop, as today.
- **Approval timeouts and reminders.** Orthogonal; nothing here precludes
  them.

## 11. One pending approval, one settle path (#2592)

The chat path (§1), the editor path, and the DM (§5) each grew their own pending
record and their own resolve entry point. So the same request could be answered
differently depending on where it was answered: the console could not grant
`allow_always` (#1969), and it answered a managed-memory write with a bare
`accept`, which always meant "Allow once". This section records the model that
replaces them. It is delivered in steps; §11.4 says what each step covers.

### 11.1 What differs per surface, and what does not

Three things genuinely differ per surface, and each stays with its surface:

- **Transport.** The daemon posts and rewrites chat and DM cards itself. The
  console reaches a request only through the CP proxy (§6.2), because the CP is
  never on the hot path.
- **Who may answer.** For an in-conversation card, anyone who can see it, and
  only behind `chatActions` at `approve` or above (§2); only an editor where session
  access is synced (§6.5). For a DM card, the addressed
  target, re-verified at click time (§6.3). For the console, an Agent editor,
  which the CP decision route enforces before the frame reaches the daemon. For the
  box on a meeting's notes page ([google-meeting-service.md](google-meeting-service.md)
  §8.5), the console's rule again: everyone with the page sees the request, and only an
  editor, or the member who sent the notetaker where `chatActions` is at `approve` or
  above, answers it. That box also shows requests that are not in this record: an answer
  or a tool that waits only because of who is in the call, which any member with the link
  may approve (the owner's decision of 2026-12-24).
- **Rendering limits.** Option caps, surfaces with no buttons that take a
  correlated text reply, and surfaces that cannot edit a posted message.

Everything else is shared:

- **The pending record.** One entry per request: its kind, its bounded,
  secret-masked choices, the original params, the resolver, and the surfaces it
  was offered on (an in-conversation card, a DM card, and always the console).
- **Answer validation.** The returned choice must be one this request offered,
  re-derived against the request's own params (#1815). An unoffered choice, or
  one whose kind contradicts the binary `decision`, is refused, and the request
  stays pending.
- **Settlement.** Exactly once across concurrent surfaces, fenced by the store's
  compare-and-swap on `status = 'pending'`. It records the decider, closes the
  wait (§7), and rewrites every other surface's card to its settled state with
  the same label: the chosen option's name, followed by the decider's name when
  one is known.

```
pending: { id, kind, choices, params, resolve, surfaces }
settle(id, choice, actor, surface)
  → surface.authorize(actor)     // the only per-surface step
  → validate choice against choices
  → settle once + audit + rewrite every surface's card
surfaces: render choices; turn a click or reply into a choice
```

### 11.2 Choices

A choice is the console's `AgentPermissionOption` (`optionId`, `name`, `kind`),
paired with the ACP answer it resolves with.

- **Permission request:** one choice per ACP option, with its own id and kind.
  A list longer than the shared cap is declined before any surface sees it.
- **MCP tool approval elicitation** (Codex, `_meta.codex_approval_kind`): when
  the ask reduces to one single-select field that the DM card can offer
  (§5.2), each option is an allow choice that accepts with that value, plus one
  `Deny` choice that declines. Choice ids are positions (`option:<n>`), so a
  value is never echoed back to the daemon. An ask with any other shape offers
  no choices and keeps the binary Allow/Deny.
- **Managed-memory write approval** (session-visibility.md §5.1): the daemon's
  own three answers. `Allow once` and `Allow for this session` are allow
  choices, and `Deny` declines.

A request with no choices keeps the stated binary fallback of §6.2. For an
elicitation, Allow is a bare `accept` and Deny a `cancel`. With a choice, a
reject declines instead, because an explicit refusal is what MCP's `decline`
means, and it is what the chat card's Dismiss and an API caller's refusal
already send.

The console needs no change beyond §6.2: it already renders one control per
option in `options`, and pending elicitation rows now carry them too.

### 11.3 Actor format

`resolvedBy` stays surface-scoped: `user:<consoleUserId>` from the console (CP
stamped), and `<platform>:<scope>:<userId>` from a chat surface. Here `scope`
is the namespace the surface's user ids live in (the Slack workspace), and it
is omitted where the ids are already global (`<platform>:<userId>`). The
Slack encoding (§6.1) is unchanged, and the prefix now comes from the surface
rather than from core.

### 11.4 Delivery

1. **One record for permission requests and editor-queue elicitations**, and
   one settle path for the console, the Slack in-conversation permission card,
   and the DM permission card. Console choices for approval elicitations, both
   the editor-queue ones and the in-chat approval cards, so an editor can pick
   `Allow for this session`. This unblocks #2331 and per-call re-approval on
   every platform without an in-chat approval card.
2. **Migrate the remaining entry points** (the DM elicitation card, elicitation
   choice, form, typed reply and URL consent) onto `settle`, collapse the
   elicitation map into the same record, and replace the
   `instanceof SlackConnection` gates on chat approval with a surface
   capability. The in-conversation card's gate is replaced: it is the
   `approvalCards` facet (integration-plugin-architecture.md §7.3), which
   other chat platforms implement too.
