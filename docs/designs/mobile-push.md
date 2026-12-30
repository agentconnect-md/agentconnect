# Mobile Push Notifications (APNs / FCM)

**Status:** Decided design (owner review 2026-12-03, §10). Phase 1 is built on the Control Plane for
Android (FCM) and iOS (APNs); each provider answers registrations `delivery: on` once the deployment
configures it (§4.1, §7.1). Where building it changed the design, the text below says so in place
and §12 lists the changes.

**In one sentence:** when one of a member's own web chats turns unread or something waits on them,
the Control Plane pushes "‹agent› replied" or "‹agent› needs your approval" to the member's
registered phones, and takes it back when the member reads or answers it anywhere.

**Builds on:** the per-member read state of #4451 (`session_read_state`, `PUT /sessions/read-state`,
`unread` on `GET /sessions`), the My chats filter of #4449, the approval wait state of
[slack-approval-dm.md](slack-approval-dm.md) §7 (`SessionMeta.activityState`), the recipient chain of
the same design §3, webchat MCP write confirmations
([webchat-preset-agentconnect-mcp.md](webchat-preset-agentconnect-mcp.md), `webchat_mcp_operation`),
[capability-requests.md](capability-requests.md), the deployment document and secret store
(`deployment_config` / `deployment_secret`, [secret-store-seams.md](secret-store-seams.md)), and the
active-active rules of [high-availability.md](high-availability.md).

**Mobile side:** agentconnect-md/mobile-app#46 (open) posts the same notifications locally from the
live lists (`AttentionWatcher` in `lib/core/desktop/attention.dart`, `Presence` in
`lib/core/desktop/presence.dart`). Its `API_NOTES.md` section "Push notifications: what the server
would need" is the starting sketch; this design keeps its event rules and fills in registration,
sending and payloads.

Notation: **(read)** means checked in the code at `ab584b793`; **(inferred)** means reasoned from
names, docs or neighbouring code and not verified.

---

## 1. Background and goals

The app's notifications are local. On iOS nothing arrives once the app is suspended (in practice
seconds to a few minutes after it leaves the front); on Android once its 3-minute live stream stops.
The Mac app keeps running from the menu bar, so it is mostly covered already.

**Goals**

1. A member learns, with the app closed, that an agent replied in one of their own web chats, or
   that an approval, MCP write confirmation or capability request waits on them.
2. The phone and the console agree: a conversation read on any device stops notifying, and its
   delivered notification and the badge follow within seconds where the OS allows.
3. No message body, tool arguments or approval content leaves the Control Plane in a push. The
   agent's name and the conversation's title do, in plaintext through Apple and Google, the same
   exposure a Slack notification has; an organization can turn titles off (§5.3). A title can itself
   come from a message: without a runtime title the daemon uses the first line of the first message
   (`daemon/src/session/derive-title.ts`), so "titles shown" is the setting to confirm with that in
   mind.
4. Any deployment can enable push with its own APNs/FCM credentials, or leave it off.

**Non-goals**

- A server-side notification inbox or history. [slack-approval-dm.md](slack-approval-dm.md) §8
  names that as separate infrastructure; this design keeps only "what is currently delivered" (§3.3),
  not a feed.
- Web Push for the browser console. The tables leave room for it (`provider` column) but nothing
  here builds it.
- Pushing channel sessions (Slack, Teams, …). They never count as unread (#4451) and the chat
  platform already notifies.
- A hosted push gateway for self-hosted deployments (§11).

## 2. Which events push, and to whom

All events are level-triggered: the worker (§3) compares what the member _should_ be shown now with
what was last delivered, and sends the difference. That one rule gives "once per transition",
collapse, and clear-on-read without per-event bookkeeping.

### 2.1 Events

| Kind       | Shown when (desired state)                                                                                                                                                                                                        | Recipient                                           | Clears when                                         | Phase |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- | --------------------------------------------------- | ----- |
| `reply`    | A webchat session the member started (`platform = webchat`, `ownerIdentity = user:<userId>`, not a task) is unread for them: `SessionRepo.unreadAmong(userId, [id])`, tasks included (its agent replied after they read it, §2.3) | That member                                         | Its watermark passes its last reply (read anywhere) | 1     |
| `approval` | A session's `activityState = awaiting_permission` (permission request, elicitation or chat card, slack-approval-dm.md §7)                                                                                                         | One routed member (§2.2)                            | `activityState` leaves `awaiting_permission`        | 1     |
| `confirm`  | A `webchat_mcp_operation` is `awaiting_confirmation` and not past `confirmationExpiresAt`                                                                                                                                         | The operation's `userId` (the conversation owner)   | Decided, expired, or reaped                         | 2     |
| `request`  | A capability request is forwarded to a member (`POST /capability-requests/:id/forward`) or lands in a responsible user's Activity                                                                                                 | The forward's target / the agent's responsible user | The request leaves `open`                           | 3     |

One conversation has at most one notification (`kind` precedence `approval` > `confirm` > `reply`),
matching the app's local rule "one notification per conversation, a later one replaces it". A
`request` is keyed by its request id, not a session.

Not pushed:

- **Agent offline.** Noisy and rarely actionable from a phone. It stays a local, running-app notice
  (the Mac's menu bar keeps it).
- **The other console bell categories:** daemon awaiting Owner approval, failing schedules,
  integration problems (`packages/web/src/lib/notifications.tsx`: `daemon_lifecycle`, `schedule`,
  `integration`). [product-conventions.md](../product-conventions.md) ("Approving a daemon") says the
  product makes no claim that Owners were notified.
- **Other members' sessions** in the org, even ones the member may view. My chats only, as the app.

### 2.2 Approval recipient

The console bell shows every awaiting session to every member who may act on it
(`useApprovalNotifier`, `packages/web/src/lib/approval-notifier.ts`) **(read)**. Pushing to all of
them would wake every editor of an `org`-visible agent. Push follows the Slack DM rule instead:
**exactly one person** (slack-approval-dm.md §3, and product-conventions.md: explicit sharing
supplies the audience for approval notification routing).

1. The session's owner (`SessionMeta.ownerIdentity = user:<id>`) when they may answer: an editor of
   the agent, or the webchat owner where `chatApprovalsAllowed(agent)` (`domain/chat-actions.ts`).
   For a coordinator task, the task's own owner, which the CP locks to the parent's
   (auto-session-mode.md §6.2) **(inferred)**.
2. Else the console-user rungs of the existing chain in `orchestrator/approvalRoute.ts` without its
   Slack identity gate: first `sharedWith` member who can edit, then the creator while an editor,
   then the first organization Owner.

A member who wants every approval for agents they edit opts in (`events.allApprovals`, §6). The
badge (§2.4) still counts every awaiting session the member may answer, like the bell.

As built (`push/recipients.ts`), **a push goes only to a member who may open the session**, as the
bell's feed (the session list) does: `org` sessions not bound to an external provider to anyone, `private` ones to their owner alone (no
Owner override, [session-visibility.md](session-visibility.md) §1, §5), `editors` ones to editors, and
anything the worker cannot decide (`external`, `schedule`) to nobody. "May answer" is that plus
`canEdit(agent, member)`, or being the webchat owner where `chatApprovalsAllowed(agent)`. Each rung of
the chain, the first Owner included, must pass it, so a private webchat's approval reaches its owner
or nobody. The badge's `pendingApprovals` counts with the same rule. A conversation's title goes only
to a recipient who may open the conversation's root; anyone else gets the title-less form. A member
session of a multi-agent webchat conversation carries the conversation's title, its primary
participant's (webchat-multi-agents.md §8), to a recipient who may also open the primary's current
session by the same rule; member sessions are published one by one, so anyone else gets the member
session's own title. A member
with no device drops out after routing: nobody else gets the routed push in their place. A
coordinator task's approval is shown on its parent conversation, under the parent's key.

The CP never learns what a request asks (the record lives in the daemon's `permission_requests`), so
the notification says only "‹agent› needs your approval" with the conversation title.

### 2.3 Not while reading

A trigger is evaluated `PUSH_GRACE_MS` (default 8 s) after it fires. A member who has the
conversation open on any device marks it read within about 2 s (web and app both mark on new
activity while in front, #4451 / mobile-app#46), so the re-check finds it read and nothing is sent.
This replaces the API_NOTES idea of "watermark moved in the last few seconds".

Unread means the agent replied, not that the session moved. The daemon re-emits `event/session` on
every status change (`store/session-metadata-outbox.ts`), so `lastActivityAt` also moves at turn
start and for a turn that posts nothing: in a multi-agent conversation a peer's reply wakes every
other member (webchat-multi-agents.md §5.2a), and a member left out of the person's @mention stays
silent but still runs a turn. Unread therefore compares `readAt` with the session's `lastReplyAt`:
the daemon reports, on each webchat snapshot, when the session's own agent last posted a text row
in it (`null` before its first), and the CP keeps the newest. Only `text` rows count: a reply, a
committed post such as a reminder or a task's root post, and the agent's own notices (turn failed,
cancelled, loop guard); a turn whose only output is another kind of row, an `app` card for example,
does not read unread. The daemon keeps the time on the session's own row (`sessions.lastReplyUs`): each
append of a text row moves it forward for the sender's session at the row's coordinates and for the
session that admits it, so a snapshot reads one column on both stores. A row the appends have not
stamped yet, one from before the column or a session whose row came after its agent's post, reads
its conversation once and records the answer (`0` for none), so the read stays exact without a
bounded window. A post outside a turn (a reminder, a task's root post, a coordinator's message, all
through `postWebchatAgentMessage`) re-sends the session's snapshot through the acknowledged outbox,
so the CP learns of it then rather than with the session's next turn. A row from a daemon that does not
report it (`lastReplyAt` null in `session_meta`) falls back to `lastActivityAt`. One rule
(`persistence/unread.ts`) serves the `reply` push, the badge, and the session list's `unread` on
web and in the app, so they agree; a coordinator's tasks count as before.

### 2.4 Badge

Badge = the member's unread My chats + awaiting sessions they may answer + pending `confirm` items
for them, the same sum the app shows (`AttentionState.badge`). The server count is over all of the
member's sessions; the app's local count is over the 50 newest it loaded, so they can differ by
old unread chats. To make them agree, Phase 1 adds `GET /orgs/:orgId/me/attention` →
`{ unreadMyChats, pendingApprovals, pendingConfirmations, badge }`, and the app uses it for its badge
while running too.

A meeting's own session is not in `unreadMyChats`, however the meeting was started, because My chats
does not list it ([google-meeting-service.md](google-meeting-service.md) §14); both read one
condition, `withoutMeetingsSql`. The chat that asked for the meeting is an ordinary chat and counts.
An approval that waits in a meeting's session still counts under `pendingApprovals`.

Each push carries the pushing account's count (`aps.badge` on iOS, `notification_count` on Android).
A device signed in to several organizations, possibly on different servers, has one badge: until the
app next runs (or a background push reaches it, §5.4), the badge shows the count of the account
that pushed last. The running app sets the sum of `GET /me/attention` over its accounts. This is
accepted for Phase 1; a small notification service extension that only sums stored counts (no
network, no decryption) can fix it later if multi-org members notice.

## 3. Where sending runs

PostgreSQL is the only shared coordination layer and both CP replicas run background workers
([high-availability.md](high-availability.md), "Active-Active Control Plane") **(read)**. Push
follows that: a trigger table written on the hot path, a worker on every replica that claims rows with
`FOR UPDATE SKIP LOCKED` (as `duty-group.repo.ts` does) **(read)**, and per-device delivery rows. No
broker, no in-process queue that a replica crash would lose.

### 3.1 Tables

```prisma
// One app installation signed in to one account (user + org) on this server.
model PushDevice {
  id               String    @id @default(uuid()) @db.Uuid
  orgId            String                            // FK org, cascade
  userId           String                            // FK app_user, cascade
  installationId   String    @db.Uuid               // the app's per-account id for this install
  oauthGrantId     String?                           // the grant whose token registered it; revoking the grant removes the row
  provider         String                            // apns | fcm
  platform         String                            // ios | android | macos
  appId            String                            // bundle id / package name
  apnsEnvironment  String?                           // sandbox | production (APNs only)
  token            String                            // sealed with SecretCipher, org scope; never logged
  events           Json      @db.JsonB               // §6 preferences
  appVersion       String?
  alertWindowAt    DateTime? @db.Timestamptz(6)      // §3.4 per-device cap: the window's start
  alertWindowCount Int       @default(0)             // alerts sent in that window
  lastSeenAt       DateTime  @db.Timestamptz(6)      // moved by every PUT; stale rows are reaped (§4.3)
  createdAt        DateTime  @default(now()) @db.Timestamptz(6)

  @@unique([orgId, userId, installationId])
  @@index([oauthGrantId])
  @@index([lastSeenAt])
  @@map("push_device")
}

// A conversation whose notification state may have changed; coalesces bursts.
model PushTrigger {
  subject    String                               // `session:<root session id>`
  dueAt      DateTime  @db.Timestamptz(6)         // now + PUSH_GRACE_MS on insert; a repeat never postpones it
  claimOwner String?   @db.Uuid
  claimUntil DateTime? @db.Timestamptz(6)
  attempts   Int       @default(0)
  rev        Int       @default(0)                // bumped by every repeat (§3.2)

  @@id([subject])
  @@index([dueAt])
  @@map("push_trigger")
}

// What each member is currently shown, per conversation: the "delivered" side of the reconcile.
model PushNotice {
  orgId      String                               // FK org, cascade
  userId     String                               // FK app_user, cascade
  key        String                               // `conv:<sessionId>` (§5.2)
  kind       String                               // reply | confirm | approval | request
  sessionId  String                               // the conversation's root session
  notifiedAt DateTime @db.Timestamptz(6)

  @@id([userId, orgId, key])
  @@index([sessionId])
  @@index([orgId])
  @@map("push_notice")
}

// One provider message to one device: the outbox.
model PushDelivery {
  id            String    @id @default(uuid()) @db.Uuid
  deviceId      String    @db.Uuid                // FK push_device, cascade
  pushType      String                            // alert | background
  collapseId    String                            // §5.2
  payload       Json      @db.JsonB               // the provider-neutral PushMessage of §5.1
  expiresAt     DateTime  @db.Timestamptz(6)      // dropped, not sent, after this (alerts 1 h, clears 24 h)
  attempts      Int       @default(0)
  nextAttemptAt DateTime  @db.Timestamptz(6)
  claimOwner    String?   @db.Uuid
  claimUntil    DateTime? @db.Timestamptz(6)
  createdAt     DateTime  @default(now()) @db.Timestamptz(6)

  @@index([nextAttemptAt])
  @@index([deviceId])
  @@map("push_delivery")
}
```

As built, `PushDevice` has a surrogate id and keeps `installationId` in its own column, unique per
`(orgId, userId)`, so a member can never overwrite another member's registration by reusing its
installation id. A `request` trigger has the subject `request:<id>`; its notice has the key
`req:<id>` and keeps `request:<id>` in `sessionId`, which therefore holds a notice's subject rather than
always a session id.

Retention: `push_notice` rows exist only while something is shown; `push_delivery` rows are deleted
on success or at `expiresAt` (at most a day); `push_trigger` rows on evaluation. A pending delivery
holds an agent name and a conversation title, both already stored as metadata in `agent` and
`session_meta`; no message content is ever written.

### 3.2 Where triggers are written

Each is one `INSERT … ON CONFLICT (subject) DO UPDATE` (`persistence/push-trigger.ts`), so a burst of
milestones becomes one row and one evaluation: an unclaimed row keeps the earlier `dueAt`; a row a
worker has already claimed takes the new `dueAt` and a bumped `rev`, and the worker deletes only the
revision it evaluated (otherwise it releases the row to run again). Nothing is written while the
organization has no device, or while push is off. Only cheap filters run on the hot path; recipients
are found by the worker. As built, every hook lives in `SessionRepo` rather than in the WS handlers and
the route, so each shares the transaction of the state change it reports.

| Signal                                          | Hook (where the CP learns it)                                                                                                                          | Filter before inserting                                                                               |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------- |
| Session activity moved                          | `SessionRepo.upsertMilestone`, in its transaction (`event/session`)                                                                                    | `platform = webchat`, or `taskParentSessionId` set (then the subject is the parent)                   |
| Wait state changed                              | `SessionRepo.setActivityState` when the state moves (`agent/activity`); `clearAwaitingPermissionForDaemon` (close clear)                               | none (every awaiting session can have a recipient); a task's subject is its parent                    |
| Read on some device                             | `SessionRepo.markRead` (`PUT /sessions/read-state`), due at once rather than after the grace period                                                    | only ids with a `push_notice` row for this user (one indexed read), so ordinary marking costs nothing |
| MCP write waits / settles                       | `PgWebchatMcpOperationRepo`: `createOrReplay` (kind `created`), `claimForApproval`, `deny`, and `reap` (expiry)                                        | none                                                                                                  |
| Capability request opened / forwarded / settled | `PgCapabilityRequestRepo`: `create`, `addOrigin`, `withdrawOrigin`, `recordForward` (from the service's `forward`), `settle` (expiry too) and `reopen` | none (subject `request:<id>`)                                                                         |
| Membership ended, grant revoked, device removed | §4.3                                                                                                                                                   | deletes devices and notices directly, no trigger                                                      |

The milestone trigger is written **inside** the `upsertMilestone` transaction (`session.repo.ts`),
not after it. The daemon's session-metadata outbox replays an unacknowledged milestone, but a replay
of an already-committed one is a no-op (`recorded: false`), so an insert after commit would be lost by
a crash between commit and insert.

The close clear in `approval-waits.ts` and the replay a reconnect sends milliseconds later flap
`awaiting_permission → idle → awaiting_permission` (slack-approval-dm.md §7). The grace period
absorbs that: the trigger is evaluated once, after both, and finds the session still awaiting.

### 3.3 The worker

`push/worker.ts`, built in `container.ts` and started like the existing reapers
(`CronRunReaper`, `WebchatMcpOperationReaper`), with `stopAndSettle()` on shutdown. One tick:

1. Claim up to 100 due triggers (`dueAt <= now`, unclaimed or claim expired), set
   `claimOwner/claimUntil` (30 s).
2. For each subject, load the session (or request) and compute the **desired** set
   `{ userId → kind }` (§2). Members without a `push_device` for that org drop out here.
3. Read the **delivered** set from `push_notice` for that key.
4. For each difference:
   - none → kind, or kind changed: upsert `push_notice`, enqueue an `alert` delivery per device whose
     preferences allow the kind (§6).
   - kind → none: delete `push_notice`, enqueue a `background` (clear) delivery per device.
   - Alerts and clears carry the member's fresh badge (§2.4).
5. Delete the trigger. On an error, bump `attempts` and set `dueAt` with backoff (cap 5 min, give up
   after 10).

A delivery loop on the same worker claims due `push_delivery` rows and sends them through a
`PushTransport` port (`push/transport.ts`), implemented by `FcmTransport` (FCM HTTP v1) and
`ApnsTransport` (APNs HTTP/2, `push/apns-transport.ts`). The port keeps a later transport (§11) a drop-in.

Ordering: when a member's notice for a conversation changes, older outbox rows for that member's tag
are void. Unclaimed ones are deleted; one another replica is sending right now has its `expiresAt`
set to now, and its sender re-reads its claim just before sending and drops it. A newer row for the
same device and tag is not claimed while an older one still exists, so a clear never overtakes an
alert in flight. Results:

| Provider answer                                                                                                                                               | Action                                                                                                                              |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| APNs 200, FCM 200                                                                                                                                             | delete the row                                                                                                                      |
| APNs 410 `Unregistered`, 400 `BadDeviceToken` / `DeviceTokenNotForTopic`; FCM `UNREGISTERED`, `SENDER_ID_MISMATCH`, 400 `INVALID_ARGUMENT` on `message.token` | delete the device (and its pending deliveries); the app re-registers on its next launch if it is still installed                    |
| APNs 429, 5xx; FCM 429, 500, 503, network, an unreachable token endpoint                                                                                      | retry with exponential backoff and jitter (1 s → 5 min), honouring `Retry-After`; drop at `expiresAt`                               |
| APNs 403 `InvalidProviderToken` / `ExpiredProviderToken` / `MissingProviderToken`; FCM 401/403, 404 without `UNREGISTERED`, a key Google will not mint for    | credentials or configuration are wrong: pause that transport for 5 min, keep rows, log it, and report it to the Setup status (§7.3) |
| Any other refusal of one message                                                                                                                              | drop that delivery                                                                                                                  |

As built: `SENDER_ID_MISMATCH` means that one token belongs to another Firebase project, so it removes
the device instead of pausing the transport; pausing would let any member stop every push by
registering a foreign token. A plain 404 is a wrong project id, not a gone token, so it pauses rather
than deleting every device.

APNs as built: one HTTP/2 connection per APNs host per replica, dialled on demand and again after a
`GOAWAY` or a stalled request; the host is `api.sandbox.push.apple.com` or `api.push.apple.com` by
the row's `apnsEnvironment`. The ES256 provider token is cached for 50 minutes (Apple refuses one older
than an hour and throttles one renewed more often than every 20 minutes) and minted afresh only after
`ExpiredProviderToken`. A 410 or a 400 `BadDeviceToken` / `DeviceTokenNotForTopic` deletes the device.
Only the three provider-token refusals in the table pause APNs: they hold for every device. A refusal
that follows from one row's own values drops that message and pauses nothing, as `SENDER_ID_MISMATCH`
does for FCM, so no member can stop every push by registering an odd device: `403
BadEnvironmentKeyInToken` (the key is scoped to the other APNs host than the row's `apnsEnvironment`),
`TopicDisallowed` / `BadTopic`, and any other 403. A row whose `appId` the configuration no longer lists
(after `topics` or `appIds` change) is deleted when its next delivery is due, instead of being sent.

### 3.4 Rate limiting, dedupe, scale

- **Dedupe.** The trigger key coalesces a burst per session; the reconcile sends nothing when
  desired equals delivered; collapse ids (§5.2) make a retried alert replace rather than add.
- **Per-device cap.** At most 20 alerts per device per 10 minutes and one alert per conversation per
  60 s; above that the worker sends the badge-only background form instead. Background pushes on iOS
  are budgeted by the OS anyway; they are sent only when a `push_notice` row is removed, never per
  read.
- **Scale.** Work is proportional to webchat session activity and approvals: one evaluation per
  active session per grace window, touching its owner and at most one approval recipient (plus
  opt-ins). As built, an evaluation also reads the organization's members that have a device and
  tests each against the awaiting sessions of that one conversation, so it grows with the number of
  push-enabled members; a large organization would narrow that read to the routed member and the
  opt-ins. The badge is two indexed counts per
  recipient (`session_read_state` by user joined to `session_meta`; awaiting sessions of the org).
  APNs uses one multiplexed HTTP/2 connection per replica per credential; FCM caches its OAuth access
  token for its hour. A large org with 10k members and 1k active chats is on the order of a few
  evaluations per second, which one worker per replica handles; batch claiming is the knob.
- **Metrics.** `agentconnect.push.trigger.lag` (ms a due trigger waited for a worker),
  `agentconnect.push.delivery.result{provider,result}` (`sent`, `unregistered`, `retry`,
  `credentials`, `rejected`, `expired`, `error`) and `agentconnect.push.devices.active{provider}`
  (`observability/push-metrics.ts`); no token, user, session or title in labels or logs.

## 4. Device registration API

Routes are org-scoped because the app holds one OAuth token per organization account (the grant is
per user, org and client: `OAuthGrant` in `schema.prisma`) **(read)**. They go in a new
`http/routes/push-devices.ts`, registered under `/orgs/:orgId` next to `me.ts`, with OpenAPI `tags`,
`summary`, `description` and `operationId` as CLAUDE.md requires.

### 4.1 Routes

```
PUT    /api/v1/orgs/:orgId/me/push-devices/:installationId     → 200 PushDeviceDto
DELETE /api/v1/orgs/:orgId/me/push-devices/:installationId     → 204
GET    /api/v1/orgs/:orgId/me/push-devices                     → 200 { devices: PushDeviceDto[] }   (Settings, console "Your devices")
GET    /api/v1/orgs/:orgId/me/attention                        → 200 { unreadMyChats, pendingApprovals, pendingConfirmations, badge }
```

`PUT` body (strict):

```ts
{
  provider: 'apns' | 'fcm',
  platform: 'ios' | 'android' | 'macos',
  appId: string,                       // bundle id / package name, checked against configured credentials
  apnsEnvironment?: 'sandbox' | 'production',   // required for apns; from the build's aps-environment entitlement
  token: string,                       // hex (APNs) or FCM registration token, ≤ 4096
  appVersion?: string,
  events?: PushEvents                  // §6; omitted keeps the stored value, defaults on create
}
```

Response: `{ installationId, delivery: 'on' | 'off', reason?: 'not_configured' | 'unsupported_app',
events }`. `off` is a normal answer, not an error: the app then keeps its local notifications for
that account (§8).

- Idempotent upsert keyed by `(orgId, userId, installationId)`; every PUT moves `lastSeenAt`.
  `installationId` is a UUID the app generates per account on this install and keeps in the Keychain
  / Keystore, so a token rotation updates the row instead of adding one.
- `oauthGrantId` is taken from the access token's `api_key` row (`req.apiKeyId`,
  `http/plugins/auth.ts`) **(read)**; a personal API key or console session leaves it null.
- **Scope.** The org-scope guard refuses non-GET org routes to an OAuth token without `mcp:write`
  (`http/org-scope.ts`) **(read)**. A member's own device registration changes no organization
  resource, so `PUT` and `DELETE` on `me/push-devices` are exempted there: a read-only (`mcp:read`)
  sign-in may register and remove its own devices. As built, the routes declare
  `config: { ownStateWrite: true }`, a marker only the org-scope guard reads; a test pins the routes
  that carry it.
- **Who may register.** An OAuth grant's token (its revocation removes the device, §4.3) or a console
  session. A personal API key gets 403, because nothing would remove the device when the key is revoked
  or expires; so does an agent's delegated call.
- **`off` keeps nothing.** When the answer is `off` (push off, APNs not built yet, or an `appId` the
  deployment does not list), any stored row for that installation is deleted, so a device is stored
  only while this server can reach it.
- Not `interactiveOnly`: the app's OAuth token must be able to call them.
- `locale` is not collected: every visible string is a localization key rendered on the device
  (§5.1). A member who switches the phone's language gets it on the next notification.

### 4.2 Several organizations, several servers

Each account registers separately with its own server and its own `installationId`. A phone signed
in to two orgs on one server has two rows with the same token; that is expected. Two servers never
learn about each other.

### 4.3 Lifecycle

| Event                                                                      | What happens                                                                                                                                                                                                                        |
| -------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| App launch, token refresh (APNs new token, FCM `onNewToken`)               | App PUTs again for every account with push on                                                                                                                                                                                       |
| Notifications turned off in the app                                        | App DELETEs for every account (no row kept while off)                                                                                                                                                                               |
| Sign-out of one account                                                    | App DELETEs before discarding the token; if that fails, grant revocation below covers it                                                                                                                                            |
| OAuth grant revoked (console "disconnect", refresh after membership ended) | `OAuthService.revokeGrant` and the refresh path's membership check (`registry/oauthService.ts`) **(read)** delete devices with that `oauthGrantId`; a revocation the app did not ask for first queues a signed-out farewell (below) |
| Member removed / leaves the org                                            | `UserRepo.removeMember` (`persistence/repositories/user.repo.ts`) **(read)** queues a farewell to each, then deletes the member's devices and notices for that org in the same transaction                                          |
| Organization deleted                                                       | FK cascade on `orgId`                                                                                                                                                                                                               |
| Provider says the token is invalid                                         | Device deleted (§3.3)                                                                                                                                                                                                               |
| App uninstalled without sign-out                                           | The next send gets `Unregistered`; device deleted                                                                                                                                                                                   |
| Not seen for 60 days                                                       | A reaper deletes the row (FCM recommends refreshing tokens monthly; the app PUTs on every launch)                                                                                                                                   |
| App opened after a silent period                                           | The app reconciles delivered notifications against `GET /me/attention` and the lists, as mobile-app#46 already does                                                                                                                 |

**Signed-out farewell** (mobile-devices-qr-login.md §7.3): a revocation from the console or the end of a membership copies each affected registration's address and sealed token into `push_farewell` in the same transaction, with a background message `{clear: <the member's newest 50 notice keys in that organization>, badge: 0, signedOut: true}` (APNs `ac.signedOut: true`, FCM data `signedOut: "1"`). The worker sends it once like any clear (retries, credential pauses, 24 h expiry) and deletes the row on any final answer; there is no device row to delete. A farewell is dropped unsent once the same member registered the same token in that organization after it was queued (a sign-in again on the same phone), and it carries `at`, the revocation time (APNs `ac.at`, FCM data `at`), so an app that signed in to the organization after that time ignores a late one the provider already held. The app's own sign-out (`/oauth/revoke`, `DELETE /me/devices/current`) and a sign-in that replaces a grant queue none. Apps that predate the flag still apply `clear` and the zero badge.

## 5. Payload and privacy

### 5.1 Messages

Visible notifications are ordinary APNs alerts and FCM notification messages, shown by the OS
without app code. Their text is a localization key plus arguments, rendered on the device from the
app's own strings (iOS `Localizable.strings`, Android `strings.xml`):

| Key             | Arguments          | English                        |
| --------------- | ------------------ | ------------------------------ |
| `PUSH_REPLY`    | agent              | ‹agent› replied                |
| `PUSH_APPROVAL` | agent              | ‹agent› needs your approval    |
| `PUSH_CONFIRM`  | agent              | ‹agent› wants to make a change |
| `PUSH_REQUEST`  | agent              | ‹agent› asked you for access   |
| `PUSH_SUBTITLE` | conversation title | ‹title›                        |

Rendering on the device rather than the server means no locale at registration, no server-side
string catalogue, and the phone's current language every time. The app is English-only today, so
the cost is one strings file per platform, grown with the app's own translations.

APNs alert (`apns-push-type: alert`, `apns-priority: 10`, `apns-collapse-id` §5.2,
`apns-expiration: now + 1 h`):

```json
{
  "aps": {
    "alert": {
      "title-loc-key": "PUSH_APPROVAL",
      "title-loc-args": ["Release bot"],
      "subtitle-loc-key": "PUSH_SUBTITLE",
      "subtitle-loc-args": ["Ship the 1.4 notes"]
    },
    "thread-id": "conv:<sessionId>",
    "badge": 3,
    "sound": "default",
    "interruption-level": "time-sensitive"
  },
  "ac": { "v": 1, "kind": "approval", "orgId": "<orgId>", "target": { "kind": "conversation", "id": "<sessionId>" } }
}
```

- `interruption-level: time-sensitive` on `approval` and `confirm` only (the App ID gets the Time
  Sensitive Notifications capability); `reply` and `request` use the default `active`.
- `ac.target` is what the app's local notifications already carry for tap-to-open; `orgId` picks the
  account. A `request` targets `{ kind: 'capabilityRequest', id }`.
- With titles hidden (§5.3) the subtitle keys are omitted.

APNs clear (`apns-push-type: background`, `apns-priority: 5`, no alert):

```json
{ "aps": { "content-available": 1 }, "ac": { "v": 1, "clear": ["conv:<sessionId>"], "orgId": "<orgId>", "badge": 2 } }
```

The app, woken in the background, removes the delivered notifications with those identifiers and
sets the badge (summed over its accounts, §2.4).

FCM alert: a notification message with `android.notification`
`{ title_loc_key, title_loc_args, body_loc_key, body_loc_args, tag: "conv:<sessionId>",
channel_id: "approvals" | "replies", notification_count }` and `data` = the `ac` fields as strings,
`android.priority: high`, `ttl: 3600s`. The `tag` makes a later alert replace the earlier one and lets
the app cancel it by tag. FCM clear: a data-only message (`priority: normal`) that the app's
`FirebaseMessagingService` handles by cancelling those tags.

Exactly as sent (`push/fcm-transport.ts`; every `data` value is a string):

```json
{
  "message": {
    "token": "<FCM registration token>",
    "data": {
      "v": "1",
      "kind": "approval",
      "orgId": "<orgId>",
      "target": "{\"kind\":\"conversation\",\"id\":\"<sessionId>\"}",
      "badge": "3"
    },
    "android": {
      "priority": "high",
      "ttl": "3600s",
      "notification": {
        "title_loc_key": "PUSH_APPROVAL",
        "title_loc_args": ["Release bot"],
        "body_loc_key": "PUSH_SUBTITLE",
        "body_loc_args": ["Ship the 1.4 notes"],
        "tag": "conv:<sessionId>",
        "channel_id": "approvals",
        "notification_count": 3
      }
    }
  }
}
```

`kind` is `reply`, `approval` or `confirm`, and `channel_id` is `replies` for `reply` and `approvals` for the other two. With titles
hidden the `body_loc_*` pair is absent. A clear, and the badge-only form the caps of §3.4 send, is data
only:

```json
{
  "message": {
    "token": "<FCM registration token>",
    "data": { "v": "1", "orgId": "<orgId>", "clear": "[\"conv:<sessionId>\"]", "badge": "2" },
    "android": { "priority": "normal", "ttl": "86400s" }
  }
}
```

`clear` is a JSON array of tags to cancel (empty for the badge-only form) and `badge` is that
account's count (§2.4). The TTL is the time left until the delivery's `expiresAt`.

Never in a push: message text, the session `summary` (content-derived; `canStreamSession` treats it
so, `http/routes/stream.ts`) **(read)**, tool names or arguments, what an approval asks, or an MCP
operation's `toolName` / `canonicalArguments`. The agent name is cut to 100 characters and the title
to 120.

### 5.2 Identifiers

| Field                                       | Why it is safe to send                                                                                        |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `orgId`, `sessionId`, capability request id | opaque ids, useless without a signed-in account; already in console URLs                                      |
| `thread-id`, collapse id, Android `tag`     | derived from `sessionId`                                                                                      |
| Agent name, conversation title              | plaintext through Apple / Google, like a Slack notification; titles can be turned off per organization (§5.3) |

The collapse id and identifier is `conv:<sessionId>`, the identifier the app's local notifications
already use, so a push replaces a local notice and one removal clears both. APNs caps
`apns-collapse-id` at 64 bytes: a longer session id uses `conv~` + the first 22 base64url characters
of its SHA-256, which the app computes the same way **(inferred: outward session ids normally fit)**.
No HMAC is needed now that the payload itself is plaintext.

FCM collapse keys are not used: FCM keeps at most four collapse keys per offline device, so alerts
are sent non-collapsible with a 1-hour TTL and replacement happens on the device by `tag`.

### 5.3 Organization setting: hide conversation titles

`Org.pushHideTitles Boolean @default(false)` in `schema.prisma`, changed by an Owner through the
existing `PATCH /orgs/:orgId` (`updateOrganization`, `UpdateOrgBody` in `http/routes/orgs.ts`)
**(read: route)** and shown in the console's organization settings as "Hide conversation titles in
notifications". When on, the worker leaves out the subtitle, so a notification reads only "‹agent›
replied" / "‹agent› needs your approval". It is read at enqueue time; deliveries already queued keep
what they had (at most an hour).

### 5.4 Clear-on-read is best effort on iOS

Background pushes are throttled and are not delivered to an app the user force-quit. A delivered
notification that was read elsewhere can therefore stay until the next alert for that conversation
replaces it or the app next runs and reconciles. Android data messages are more reliable but are also
dropped for a force-stopped app.

## 6. Preferences

Stored per device (on `push_device.events`), because the app's switch is per device today and a
member may want approvals on the phone but not on a tablet:

```ts
type PushEvents = {
  replies: boolean // My chats turning unread. Default true.
  approvals: boolean // approvals and MCP write confirmations. Default true.
  allApprovals: boolean // every awaiting session I may answer, not only routed ones (§2.2). Default false.
  requests: boolean // capability requests sent to me. Default true. (Phase 3)
}
```

Mapping from the app: there is no master switch in the app (mobile-app#55 removed "Notify me when
agents need me"). The system's notification permission is the master: allowed, the app registers
every account; blocked, it DELETEs them. Phase 2 puts the per-kind toggles under Settings →
Notifications, device-wide and applied to every account on the device (per-account toggles are not
worth the UI); the app sends them as `events` on every PUT and PUTs every registered account again
when one changes. The same toggles gate the app's own local notices for accounts the server does not
push to. "Agent offline" stays a local-only notice.

Quiet hours are not built: iOS Focus and Android Do Not Disturb do this per device and per app.
Approvals are time-sensitive (§5.1), so they break through a Focus only where the member allows
AgentConnect to.

## 7. Credentials and deployment

### 7.1 Modes

A new `push` section in the deployment document (`persistence/deployment-config.ts`), administered
by the Setup Server (`packages/setup`) like other deployment-owned provider apps, with secrets as
write-only `deployment_secret` entries sealed with `SecretCipher` under `DEPLOYMENT_SCOPE`:

```ts
push: {
  mode: 'off' | 'direct',                        // default 'off'
  apns?: { teamId, keyId, topics: string[] },    // secret: push.apns.p8
  fcm?: Array<{ projectId, appIds: string[] }>   // secret per project: push.fcm.<projectId>.serviceAccount
}
```

As built: `fcm` is one object, `{ projectId, appIds }`, with the one secret `push.fcm.serviceAccount`:
the secret keys are a fixed enum (`DEPLOYMENT_SECRET_KEYS`) and one project serves every package
(§7.2). `apns` is `{ teamId, keyId, topics }` with the secret `push.apns.p8`, which a new Team ID or
Key ID must replace. `direct` needs at least one of the two. The section projects onto `PUSH_MODE`,
`PUSH_FCM_PROJECT_ID`, `PUSH_FCM_APP_IDS` (comma-separated), `PUSH_FCM_SERVICE_ACCOUNT`,
`PUSH_APNS_TEAM_ID`, `PUSH_APNS_KEY_ID`, `PUSH_APNS_TOPICS` (comma-separated) and
`PUSH_APNS_PRIVATE_KEY` (`config/deployment.ts`); `PUSH_GRACE_MS` (default 8000) is startup
environment. A key the CP cannot read at boot leaves that provider off and logs why instead of failing
the boot; the other provider still runs. The Setup Server's `POST /api/v1/configure/push` checks the
Firebase key and mints a `firebase.messaging` token before it saves anything;
`POST /api/v1/configure/push/apns` checks that the `.p8` is an EC P-256 PKCS#8 key and that both IDs are
Apple's 10-character form (Apple has no call that checks a key without a device token, so a key Apple
refuses shows up as `push: provider refused our credentials` in the CP log on the first send). Each
provider is added and removed on its own; push turns off when neither is left.

- **`off`** (default, every open-source install until configured): routes answer `delivery: off`;
  the worker sends nothing. The app keeps local notifications.
- **`direct`**: the CP talks to APNs and FCM with its own credentials. One `.p8` key covers every
  bundle id of an Apple team and both APNs environments; `topics` lists the bundle ids the CP accepts
  registrations for. FCM needs a service account of the Firebase project; `appIds` lists the package
  names the CP accepts registrations for.

Push reaches only an app signed by the holder of those credentials. The hosted deployments use the
published app's keys. A self-hosted deployment either builds and signs its own app (own bundle id
and Firebase project) and configures `direct` with those credentials, or leaves push `off`; the
published app's keys are not handed out.

Changes take effect on the next process restart, as for the rest of the deployment document **(read:
file header of `deployment-config.ts`)**.

**Where the credentials live** (owner decision, 2026-12-04): hosted deployments take them from a
Kubernetes Secret through the chart's `push` values (`charts/agentconnect`, README "Mobile push"), which
render the plain fields as the `PUSH_*` environment and the two keys as optional `secretKeyRef`s;
self-hosted deployments use the Setup Server. Unlike the other provider keys, the `PUSH_*` variables
belong to the deployment document only when it has a `push` section, which then replaces all of them;
a document without one leaves the startup environment in force.

### 7.2 Test and production

Owner decision (2026-12-03, replacing "separate bundle ids and Firebase projects"): **one app and one
Firebase project for every build and every server.**

- **App builds.** Every Android build is package `md.agentconnect.app`, in the Firebase project
  `agentconnect-prod`. The app picks its server at sign-in and registers each account with that
  account's server only, so each CP pushes only to devices registered with it. For iOS, Xcode debug
  builds get sandbox APNs tokens and TestFlight and App Store builds production ones; the app reports
  which in `apnsEnvironment`, and the CP picks the APNs host per row.
- **Servers.** The test and the production CP both configure
  `push.fcm = { projectId: 'agentconnect-prod', appIds: ['md.agentconnect.app'] }`. Each may use its
  own service account of that project, so one can be revoked without the other.

#### Turning it on for an environment

The credentials, for any deployment:

1. **Firebase.** In the Firebase project, create a service account with the **Firebase Cloud
   Messaging API Admin** role (or use the Admin SDK account) and download a JSON key. It never goes
   into a repository.
2. **APNs.** In the Apple Developer account, Certificates, Identifiers & Profiles → **Keys**: create a
   key with **Apple Push Notifications service (APNs)**, environment **Sandbox & Production**, and
   download its `AuthKey_<KeyID>.p8` (downloadable once; it never goes into a repository). Note its
   Key ID and the Team ID. The App ID `md.agentconnect.app` needs the Push Notifications and Time
   Sensitive Notifications capabilities. Debug builds register sandbox tokens and TestFlight and App
   Store builds production ones against the same server (§7.2); a key scoped to one environment drops
   every message to devices of the other (`BadEnvironmentKeyInToken`, logged as a rejected message).

**Hosted deployments (test, production): a Kubernetes Secret and the chart.**

1. Put both keys in a Secret in the release's namespace, under `PUSH_APNS_PRIVATE_KEY` (the `.p8`
   text) and `PUSH_FCM_SERVICE_ACCOUNT` (the JSON); the chart README's "Mobile push" section has the
   command.
2. In the environment's values: `push.mode: direct`, `push.existingSecret`, `push.apns` (Team ID, Key
   ID, topics `[md.agentconnect.app]`) and `push.fcm` (project `agentconnect-prod`, app ids
   `[md.agentconnect.app]`). Deploy; the Control Plane restarts with them.
3. The boot log says `push: direct delivery enabled` with the providers it built, or
   `push: configuration unusable` with the reason for one it could not.
4. One time, for a deployment that saved push in the Setup Server earlier: in **Mobile push**, press
   **Turn off and clear** under Android and again under iOS (APNs), then restart. Each button clears its
   own provider only, and the document's `push` section, which keeps replacing the chart's values, is
   gone only once both are. The boot log warns
   `push: the deployment document's push section replaces these startup values` while it is there.
   Without that section, the Setup Server shows the chart's values read-only, marked
   **Configured by the deployment (chart)**; the chart also hands its pod the plain `PUSH_*` values,
   never the keys, so the page cannot tell whether a key is in the Secret. Read-only is a page rule:
   `POST /api/v1/configure/push` and `/push/apns` still accept a save, which then replaces the chart's
   values, and the page says so under a saved section.

To turn push off, set `push.mode: 'off'` and deploy.

**Self-hosted deployments: the Setup Server.**

1. Section **Mobile push**: Firebase project ID, Android package names and the key JSON. Saving checks
   the key with Google, then writes `push = { mode: 'direct', fcm: { projectId, appIds } }` and the
   write-only secret `push.fcm.serviceAccount`.
2. **Mobile push → iOS (APNs)**: Team ID, Key ID, bundle IDs and the `.p8` file's text. Saving writes
   `push.apns = { teamId, keyId, topics }` and the write-only secret `push.apns.p8`, beside any
   Firebase project.
3. Restart every Control Plane replica; registrations now answer `delivery: on`, and each iOS device is
   sent to on the APNs host its build reported.
4. **Turn off and clear** under Android and under iOS (each clears only its own provider), and a
   restart, turns it off, unless `PUSH_*` variables are also in the Control Plane's container
   environment: without a `push` section those apply.

A deployment whose document is managed outside the Setup UI writes the same values through the Setup
Server's `PUT /api/v1/deployment-config` (`values.push` and `secrets["push.fcm.serviceAccount"]` /
`secrets["push.apns.p8"]`).

### 7.3 Setup status

The Setup Server's Mobile push section shows the chart's plain push values when the deployment
document has no `push` section (the setup-server pod gets the same `PUSH_*` values as the Control
Plane, never the keys), and the document's section otherwise. Neither says whether the keys work, so
the Control Plane also reports each provider's health in `push_provider_status` (one row per
provider, no secret). Each replica writes it when it starts its background work: `ready`, or
`unusable` with the reason a key could not be read; providers it did not build are removed, so push
`off` leaves no rows. The worker sets a row to `refused`, with the provider's reason and the time,
when a send meets refused credentials (§3.3), and back to `ready` with `lastSentAt` on the next
delivery that goes through; a healthy provider's `lastSentAt` is refreshed at most every 10 minutes
per replica.

The Setup Server reads the rows with the deployment document and shows, under each provider, "Last
delivered …", or a warning badge ("Credentials refused", "Unusable") with when and why.

## 8. macOS and double notifications

The Mac app keeps its running-app notifications and does **not** register for APNs.

- It already keeps watching from the menu bar after its window closes (mobile-app README,
  "Notifications") **(read)**, so the gap push fills on a phone is small on a Mac: only a quit app.
- A Mac that receives both its own local notice and a push for the same event shows two, and macOS
  gives an app no way to drop a remote notification while it is running in the background without
  the filtering entitlement Apple grants on request. Suppressing would need the CP to know the Mac is
  live, which is replica-local state today (SSE fan-out is process-local, high-availability.md).
- The registration API takes `platform: 'macos'` already, should a later phase want it.

On phones: once an account's registration answers `on`, the app stops posting local
`reply`/`approval` notices for that account (push covers them) and keeps using its live state only
to clear notifications and set the badge. A push for the conversation open in front is dropped in
`willPresent` (iOS) or in `onMessageReceived`, which receives FCM notification messages while the app
is in front (Android).

## 9. Rollout

| Phase | Server (agentconnect)                                                                                                                                                                                                                                                                                                                                 | Mobile app                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Size (rough)                   |
| ----- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------ |
| 1     | Tables + migration; `push-devices` routes (scope exemption) and `/me/attention`; deployment `push` section and Setup Server fields; triggers for milestones, wait state and read state; worker + `FcmTransport` and `ApnsTransport` (built); `reply` and `approval` with `allApprovals`; lifecycle hooks; `Org.pushHideTitles` and its console toggle | One package `md.agentconnect.app` in the Firebase project `agentconnect-prod` (§7.2); push and Time Sensitive capabilities, `aps-environment`; Firebase on Android; per-account `installationId`; register/unregister on the master switch, launch and sign-out; localization keys (§5.1); background clear handler (iOS) and `FirebaseMessagingService` (Android); tap-to-open from `ac.target`; stop local `reply`/`approval` notices for push-enabled accounts; badge from `/me/attention` | Server ~1.5 weeks; app ~1 week |
| 2     | `confirm` (MCP write confirmations); per-kind preferences (the server already stores them); metrics and Setup status for credential failures                                                                                                                                                                                                          | Per-kind toggles in Settings > Notifications; "Your devices" list (optional)                                                                                                                                                                                                                                                                                                                                                                                                                  | Server ~4 days; app ~2 days    |
| 3     | `request` (capability requests)                                                                                                                                                                                                                                                                                                                       | Open the capability request page from `request` pushes                                                                                                                                                                                                                                                                                                                                                                                                                                        | Server ~2 days; app ~1 day     |

Each phase ships behind `push.mode`, so a deployment that leaves it `off` sees no change.
Verification: an integration test per trigger hook with a fake `PushTransport` (Testcontainers
Postgres, `FakeClock` for the grace period and backoff); APNs sandbox and the Test Firebase project
from a TestFlight / internal-track build on the test environment.

## 10. Decisions (2026-12-03)

1. **Plaintext payloads.** Agent name and conversation title travel in the APNs alert / FCM
   notification, at the level of a Slack notification; no device key, no encryption, no notification
   service extension for decryption. An organization setting hides titles (§5.3).
2. **Text is rendered on the device** from localization keys and arguments, so registration carries
   no locale (§5.1).
3. **No public push gateway.** Deployments use their own APNs/FCM credentials (`direct`) or leave
   push `off` (§7.1).
4. **"Replied" does not wait for the turn to end.** No protocol or daemon change; an occasional early
   push is accepted (§2.3).
5. **Approvals go to one routed member**; others opt in with `allApprovals` (§2.2).
6. **Read-only sign-ins may register devices** (scope exemption, §4.1).
7. **Approvals are time-sensitive on iOS** (§5.1).
8. **One app and one Firebase project** for every build and server: `md.agentconnect.app` in
   `agentconnect-prod` (§7.2; owner update 2026-12-03, replacing separate bundle ids and projects).
9. **The other console bell categories are not pushed** (§2.1); agent offline stays local.
10. **The Mac stays on running-app notifications** (§8).

## 11. Later, if needed

- **Sealed payloads.** If a gateway or a customer requires that Apple and Google see no names or
  titles, the alert becomes a generic placeholder with `mutable-content: 1` and an encrypted blob, and
  a notification service extension decrypts it with a per-registration key the device sends at
  registration. It would change the payload format and need an app update; the tables and worker stay.
- **A hosted push gateway** for self-hosted deployments that use the published app: a stateless
  service holding the app's credentials, authenticated by a per-deployment key, behind a second
  `PushTransport`. It would only be offered together with sealed payloads, so the gateway learns no
  names or titles.
- A badge-summing notification service extension for multi-org devices (§2.4), quiet hours, more
  push kinds, and Mac push.

## 12. What building Phase 1 changed

- **Reply clears on read only**, not when the session ends: a webchat session ends on idle close, which
  says nothing about whether the member saw the reply (§2.1).
- **Conversation root.** Every trigger, wait state included, is keyed by the conversation's root
  (`taskParentSessionId ?? id`), and the worker evaluates the root with its tasks (§2.2, §3.2).
- **Hooks in `SessionRepo`**, inside each state change's own transaction; a read is evaluated at once;
  a repeat during a running evaluation re-arms the trigger by `rev` (§3.2).
- **Table shapes** (§3.1): surrogate device id with `installationId` in its own column; per-device alert
  window columns; `PushNotice.sessionId` required and indexed instead of `key`.
- **FCM error mapping** (§3.3): `SENDER_ID_MISMATCH` removes the device; a plain 404 pauses.
- **Deployment section** (§7.1): `fcm` is one project with the secret `push.fcm.serviceAccount`, `apns`
  one key with the secret `push.apns.p8`; a bad key at boot leaves its provider off rather than failing
  the boot.
- **APNs pauses only on a refused provider token** (§3.3): an environment or topic refusal drops that
  message, and a row whose app is no longer configured is deleted at send time.
- **`off` keeps nothing**, the scope exemption is `config: { ownStateWrite: true }`, and only an OAuth
  grant or a console session may register (§4.1).
- **Visibility** (§2.2): a push, its title and the badge's approval count go only to members who may
  open the session; a private chat's approval reaches its owner or nobody.
- **Outbox ordering** (§3.3): a newer message for a member's tag voids older ones, including one in
  flight on another replica.
- **No token digest**: nothing looked tokens up, so the column was dropped.
- **One app and one Firebase project** for test and production (§7.2, decision 8).
- **The badge** already counts pending MCP write confirmations (§2.4), though `confirm` pushes are
  Phase 2.
- **A member's options fall back**: when no device of a member admits the best kind (an approval, with
  approvals turned off), the next kind it admits (`reply`) is shown instead.

## 13. What building Phase 2 changed

- **`confirm` keys on the conversation's current session.** An operation belongs to a webchat
  conversation, not a session; the worker shows it under the root of
  `webchat_conversation.currentSessionId`, to the conversation's owner while they may open that
  session. A settled confirmation also re-evaluates any older session of the same conversation that
  still shows a `confirm`, so a replaced session cannot keep a stale notice.
- **Two confirmation triggers are written after commit.** `createOrReplay` and `claimForApproval` run
  serializable transactions; a trigger row that the worker or a milestone updates concurrently would
  abort them with a serialization failure, so their trigger is written right after the commit, best
  effort. `deny` and the reaper's expiry write theirs inside their own transaction (§3.2).
- **A `confirm` alert expires with the confirmation**: its delivery's `expiresAt` is the earlier of an
  hour and the confirmation's `confirmationExpiresAt`.
- **No master switch** (§6): the system permission replaced it in the app before Phase 2.
- **Provider health is a table the Control Plane writes** (§7.3): the Setup Server has no channel to
  the running Control Plane, so each replica reports whether its keys loaded and the worker its
  credential refusals and deliveries in `push_provider_status`.

## 14. What building Phase 3 changed

- **Who gets a `request`** (`capability/push-audience.ts`): every member it was forwarded to in its
  current generation who may still complete it (`capability_request_forward`, written by the forward
  route whether or not a DM reached them), plus, while one of its conversations had nobody present or
  sits in an external place (where the card goes to a DM or Activity instead, capability-requests.md
  §4.4.5), the agent's responsible member, else the first member who may complete it. Someone who saw
  the card in their own conversation is not pushed. "May complete" is the request page's own rule,
  now shared from `capability/completer.ts`.
- **Payload**: `PUSH_REQUEST` with the agent's name only; no subtitle, since neither the summary nor
  the reason may leave the Control Plane. Android posts it on its own `requests` channel; iOS at the
  default interruption level. The target is `{ kind: 'capabilityRequest', id }`, the identifier
  `req:<id>`.
- **Clears** when the request leaves `open` (completed, declined, withdrawn, expired) or a reopen's
  new generation drops earlier forwards. The badge does not count requests (§2.4).
