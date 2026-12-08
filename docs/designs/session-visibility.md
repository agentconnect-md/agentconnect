# Session Visibility

> **Status:** Implemented for direct `private` / `org` visibility, the Agent
> `editors` audience, Slack and
> Feishu/Lark conversation audiences, GitHub repository audiences, and their Console
> settings/profile-linking surfaces. Share-by-link and additional providers remain
> future work. The schedule audience of §4.6 is built. Sharing a console
> conversation from its first message (§4.7) is proposed.
>
> **Scope:** protocol + control-plane + daemon + web. Console authorization is
> enforced on CP/BFF read paths. The daemon reports immutable source metadata,
> enforces source lineage, and receives a CP-pushed per-session shared-memory
> exclusion bit. Live platform messages and ACP update streams never pass
> through the CP, consistent with [resource-visibility.md](resource-visibility.md).

## 1. Background and goals

Before this design, sessions had no visibility of their own and derived it
entirely from the owning agent (see the taxonomy in
[resource-visibility.md §2](resource-visibility.md)). That exposed every
session of a visible agent to every allowed org viewer, including another
member's platform DM or Playground conversation.

This design gives every session its own visibility:

- **`private`** — visible only to the session owner (identity match).
  There is **no org-owner governance override**: a private session is a
  DM-grade transcript, and role grants no
  access to it. Default for platform **DM** sessions where the platform
  names its people (§4.2), **Playground / webchat** sessions, and sessions
  launched through the **Web API**. A
  Feishu/Lark custom-Bot p2p ownership matches through the user's cross-App
  `union_id`.
- **`org`** — visible to every organization member, independently from the
  owning Agent's Team visibility. Default for automation-originated sessions
  and shared IM sessions when the corresponding external-audience policy is
  disabled.
- **`external`** — visible only when the viewer currently has provider access
  to the immutable external source scope recorded when the session was created.
  Slack stores `(workspace, conversation)`: public channels admit linked,
  active full members of that workspace; private channels, group DMs, guests,
  and Slack Connect users require current conversation membership. GitHub hook
  sessions store the rename-proof numeric repository id: public repositories
  require no linked identity; private repositories require the viewer's
  currently linked GitHub account to retain read access.
  Feishu/Lark sessions created through any registered Bot app require current
  chat membership. The BFF uses that Bot App's durable tenant credential to
  list member `union_id` values and compares them with the viewer's verified
  sign-in identity. This covers both group chats and Bot p2p conversations and
  requires no stored user token.
- **`editors`** — visible to whoever can edit the owning Agent at the moment
  someone reads it: the same `resource.edit` decision the Agent's own
  configuration routes use (an organization owner, or a collaborator who can
  view the Agent; never the viewer role). It is computed live, never copied
  onto the row: an editor added later sees the sessions that came before, and
  one removed, demoted to viewer, or suspended stops seeing them on their next
  read. Its `ownerIdentity` is provenance only and grants nothing. Default for
  a session a person outside the organization opens by mail
  ([email-integration.md §5.3](email-integration.md#53-visibility)); no one
  sets or clears it through §4.3.
- **`schedule`** — the session of a schedule's run outside a provider-bound
  conversation is seen by whoever can see that schedule, read when someone reads
  it, in place of `org`; once the schedule is gone, by organization owners only
  (§4.6).
- **Share-by-link ("public")** — future work; a session with an active share
  link is readable by anyone holding the link. Deliberately **not** a member of
  the visibility enum; see §8.

Session visibility is **independent from** Agent Team visibility, except that an
`editors` session reads the Agent's edit grants to name its audience. Passing the
session-level predicate grants access only to that Session's metadata,
transcript, and Session-scoped live updates. It does not grant access to the
owning Agent resource, configuration, workspace, or invocation controls. The
Console may project the Agent's display name as Session context, but links it
only when the Agent resource is independently visible.

## 2. The owner identity problem

The daemon does not know Control-Plane user ids. What it knows is the platform
sender id: `SessionMeta.triggeredBy` is an opaque, platform-namespaced string
(a Slack/Discord/Telegram/Feishu user id, an agent UUID, `cron:<id>`,
`hook:<id>`, or — for webchat — the console user's email). There is no
platform-identity → `app_user` mapping today
([resource-visibility.md §14.6](resource-visibility.md) lists it as future
work).

**Decision: the owner is a namespaced identity string, not a `User` FK.**

```
ownerIdentity :=
  user:<app_user_id>                     — console-originated (webchat, Web API launch)
  <platform>:<workspace>:<platform_uid>  — IM-originated, e.g. slack:T024BE7LD:U0123ABCD
  feishu:<region>:<bot_app_id>:<union_id> — Lark/Feishu custom-Bot ingress
```

The IM form carries a **workspace/tenant segment** from day one: platform uids
are only unique per tenant (Slack team, Feishu tenant, Telegram bot scope), and
one org can connect multiple workspaces of the same platform, so a two-segment
`slack:<uid>` form would allow same-org identity collisions. The workspace
value is **carried on the wire by the daemon** — `EventSession` gains a
`transportScope` field (§4.1) that the CP persists verbatim into
`ownerIdentity`. The reported value must be a **durable tenant identifier**
(Slack team id, Feishu tenant key): the daemon's existing physical transport
scope is credential-derived and rotates with tokens, so reusing it would
orphan historical identity matches on rotation. An adapter whose platform
exposes no durable tenant id mints a stable per-integration scope once and
persists it. The CP never reconstructs the scope from `platform` +
`channel` (ambiguous when an org connects multiple bots/workspaces), and the
design does not assume every adapter's integration record stores a usable
tenant key (Feishu's, for example, is not exposed the same way). A milestone
arriving **without** `transportScope` records no IM owner (`null`, fail
closed per §4.2) rather than a guessed one. Identity linking (§7) stores and
matches the same three-part tuple.

Matching is set membership: at request time the BFF computes the viewer's
**identity set** — `{ user:<userId> }` for every caller, plus the caller's
verified Slack identity (`slack:<teamId>:<userId>`), a same-developer-org
Feishu/Lark identity (`feishu:<region>:<botAppId>:<unionId>`), or a Google Chat
identity (`googlechat:<projectNumber>:users/<googleAccountId>`) when linked by its
Session-access plugin (§7) — and a `private` session is
visible when `ownerIdentity ∈ identitySet`.

Consequences:

- A DM is `private` only where the platform names its people: the
  organization syncs that platform's session access and its provider matches
  chat members (§4.2). Elsewhere, such as Telegram, Discord, QQ, Google Chat,
  or Slack and Feishu/Lark with sync off, it is `org`, so no DM becomes an
  **owner-orphan** that no console user matches and no one sees. A `private`
  DM whose sender has not linked an identity yet stays hidden until they do.
- A DM whose bot binds its only sender to a member at install (WeChat) is
  `private` to that member whatever the sync state, owned as `user:<id>`: the
  install already says who the sender is, so there is no owner to fail to find.
- When identity linking ships for a platform, those sessions become visible
  to the mapped user **automatically**, with no backfill: the stored
  `ownerIdentity` is already correct; only the viewer's identity set grows.
- The predicate is always additionally scoped by `orgId`, but never by Agent
  Team visibility. The organization boundary prevents cross-org access; the
  workspace segment above closes the remaining same-org, cross-tenant collision.

## 3. Data-model changes (`packages/control-plane/prisma/schema.prisma`)

New enum beside `ResourceVisibility`:

```prisma
enum SessionVisibility {
  private
  org
  external
  editors
  schedule
}
```

New columns on `SessionMeta`:

```prisma
orgId            String            // denormalized from agent.orgId at ingest
visibility       SessionVisibility @default(org)
ownerIdentity    String?           // §2 format; null for automation/legacy rows
visibilitySource VisibilitySource  @default(default)
visibilityRev    Int               @default(0) // monotonic, bumped in the same
                                               // tx as any visibility change (§5.1)
externalProvider String?            // null for direct private/org sessions
externalScopeId  String?            // immutable source-scope reference
externalResolution ExternalResolution? // pending | settled | invalid
classifiedPolicyRev BigInt?         // provider-policy revision at classification
```

`visibilityRev` is a **dedicated counter**: the existing transcript revision
and WS sequence numbers version different things and are not reused for the
privacy gate.

```prisma
enum VisibilitySource {
  default           // classified by the §4.2 rules
  inherited_pending // A2A child awaiting parent resolution (§4.5)
  inherited         // settled from (or cascaded by) its parent
  explicit          // set by a human via §4.3; only a §4.5 tightening
                    // cascade may override it (privacy wins)
}
```

- `orgId` is denormalized so the list predicate and its index do not join
  `agent`. All existing paging indexes are `agentId`-prefixed; add an
  `(orgId, visibility, …)` index whose trailing columns **mirror the existing
  keyset tuple exactly** (`lastActivityAt desc, startedAt, id` — whatever the
  current `agentId`-prefixed page indexes use) so the org-wide session list
  pages with the same cursor shape.
- `sharedWith String[] @default([])` holds the `app_user.id`s a direct
  `private` session is shared with beside its owner. A listed member gets
  exactly what `org` gives every member: view, and continue unless their role
  is viewer. It is not a visibility of its own: the list takes effect only
  while the row is `private` and has no `externalProvider`, and it stays stored
  while the row is `org`, so going back to `private` restores it. A
  provider-bound row never takes a list. Who may change it, how it travels down
  a lineage and how the predicate reads it are §4.3, §4.5 and §5. The view
  predicate tests the list on each candidate row, but removing a departing
  member and merging an invited account search by member, so a partial GIN
  index covers the non-empty lists (`WHERE "sharedWith" <> '{}'`, which keeps it
  small and off the ingest path), and both statements search with
  `"sharedWith" <> '{}' AND "sharedWith" @> ARRAY[:id]`. A member who leaves
  the organization is removed from every list; the owner keeps the session
  regardless. `private` stays excluded from shared
  memory (§5.1) whatever the list holds. A webchat session's list is a copy
  of its conversation's (§4.7).
- `ExternalScope` stores only the stable provider resource identity and the
  credential locator needed to ask the provider. It never stores provider ACLs.
  Session reports retain a bot locator while that bot has credentials, is not
  revoked, and has an active integration in the conversation. Reports from other
  bots in that conversation do not change its ACL revision. When the recorded
  bot no longer meets those conditions, a report from another bot replaces the
  locator and advances the revision, invalidating grants made before the handover.
  Until such a report arrives, a Slack check whose recorded bot is deleted, revoked
  or moved is answered by the workspace's designated checker: it can read a public
  channel, and Slack refuses a private conversation it is not in, which is a deny.
  With no live bot left in the workspace the scope denies; nothing can verify it
  again, so it is not reported as degraded.
  Slack/Feishu/Lark conversation-access and GitHub repository-access decisions are bounded
  in-process cache entries, leased by verdict (session-access-cold-visit.md §2): per-user
  decisions stay short-lived (`SESSION_ACCESS_RECHECK_SEC`, default 2 minutes), while a
  conversation's or repository's `public` verdict may serve for up to
  `SESSION_ACCESS_PUBLIC_TTL_SEC` (default 60 minutes), with any read past the recheck
  threshold re-verifying it in the background and daemon channel snapshots invalidating
  a stale `public` on observation. Linked Slack, Feishu/Lark, and GitHub identities
  remain provider-owned and are resolved from Logto rather than copied into the
  AgentConnect database. Feishu/Lark membership checks reuse each installed Bot
  App's required credential. The Login App secret remains static deployment
  configuration for install-time tenant validation, but Session reads store no
  additional credential and use no human access token.
- `SessionExternalAccessPolicy` is per organization and provider. Its revision
  and read fence make enablement fail closed while historical rows converge.
  History whose scope cannot be reconstructed only settles if new trusted
  activity rebinds the same session, so treating it as degradation would pin any
  organization with pre-existing history to a permanent fault state and bury the
  one signal that matters. Enablement therefore stamps
  `SessionMeta.legacyUnresolved` on the rows that are already unresolved
  at that instant, and `degraded` means an unresolved row exists **without** that
  mark — a candidate that failed to resolve after the policy was turned on. The
  provenance is per row on purpose: a mere count of the backlog is fungible, so
  settling one legacy row would offset a live post-enable failure and silently
  clear the fault. A2A descendants inherit the mark with the audience they
  inherit; the backlog stays reportable to owners as `hiddenSessions`.

**Migration / backfill:** the original visibility migration populated `orgId`
and kept legacy rows `org`; it did not guess DM ownership. The Slack-audience
migration separately tags historical Slack-shaped shared sessions as provider
candidates. Their source scope cannot be reconstructed safely, so enabling the
Slack policy hides unresolved history instead of guessing an audience. The
GitHub migration uses accepted `HookRun` snapshots only when every run tied to
a session agrees on one numeric repository id; ambiguous history remains a
hidden unresolved candidate after GitHub sync is enabled.
GitLab history is tagged from its frozen hook kind, live hook identity or trusted
thread namespace, together with inherited descendants. It stays unresolved until
an authoritative source is available; enabling sync hides that backlog. New
GitLab sessions use a fresh audience-bound namespace instead of resuming legacy
runtimes.

## 4. Classifying sessions at ingest

### 4.1 Protocol: new telemetry fields

`EventSession` (`packages/protocol/src/frames/telemetry.ts`) gains five
optional fields:

```ts
conversationKind?: 'dm' | 'group_dm' | 'channel'
transportScope?: string // trusted workspace/tenant scope for ownerIdentity, §2
launchCorrelationId?: string // Web API launch provenance, §4.4
sourceBindingKind?: 'local' | 'external' // daemon-pinned source provenance
directDestination?: true // this row's coordinates are its own conversation, §4.2
```

Shared-source sessions additionally report a provider-specific
`externalOrigin`. Slack reports:

```ts
{
  provider: 'slack'
  realmKey: string          // Slack workspace/team id
  resourceKind: 'conversation'
  resourceKey: string       // Slack conversation id
  integrationId?: string    // direct ingress only; stripped from A2A lineage
}
```

GitHub direct ingress reports:

```ts
{
  provider: 'github'
  realmKey: 'github.com'
  resourceKind: 'repository'
  resourceKey: string // numeric, rename-proof repository id
  hookId: string
  deliveryKey: string
  sourceInstallationId: string
  repoFullName: string // validated snapshot; not the ACL identity
}
```

GitLab direct ingress uses provider `gitlab`, the configured instance base URL as
`realmKey`, a `repository` resource and numeric project id as `resourceKey`. Its
`hookId` and `deliveryKey` must match an accepted run for the reporting agent and
the hook's current project and revision. The scope references the organization's
project binding. Reads require either an enabled public repository or active,
unexpired Reporter-or-higher membership for the issuer-bound linked identity.

Feishu/Lark direct ingress uses provider `feishu`, a `conversation` resource,
and realm `<region>:<appId>`. The App ID identifies and validates the registered
Bot credential that received the message; it does not need to match the
sign-in App ID because authorization compares developer-org-scoped `union_id`
values rather than app-scoped `open_id` values.

The daemon pins that tuple on first use. A later input from a different source
is rejected rather than silently reusing the session. A2A descendants carry
only the audience identity (without Slack integration ids or GitHub delivery
proof) and inherit the parent's access boundary across daemons.

`sourceBindingKind` distinguishes a provider-bound session from local
automation that deliberately keeps platform-shaped coordinates for session-key
compatibility. An explicit `local` binding bypasses the legacy Slack-candidate
fallback; an absent value still takes that fail-closed path for older daemons.
Existing classifications are left unchanged.

Headless GitHub messages also namespace the daemon-local session key with the
numeric repository id. The first post-upgrade delivery therefore starts a clean
runtime instead of claiming an unscoped legacy runtime whose repository cannot
be proved locally; historical Control-Plane metadata is still backfilled from
accepted `HookRun` snapshots.

The daemon derives this from `NormalizedMessage.isDm` / `isGroupDm`
(`packages/daemon/src/messages/normalized.ts`) and reports the normalized fact
to the CP. The `thread === 'dm'` heuristic and an
`IntegrationChannel.kind` join were both considered and rejected: the former is
platform-inconsistent, the latter does not cover webhook/generic ingress and
moves a write-time fact to read time. All four fields are optional ⇒ old
daemons remain compatible (absent `conversationKind` = `channel` behavior,
i.e. `org`; absent `transportScope`/`launchCorrelationId` = no owner, fail
closed).

### 4.2 Default rules

The CP classifies once, in the `event/session` ingest path
(`ws/handlers/event-session.ts` → `session.recordMilestone`), first-wins like
the other origin scalars:

| Origin (how detected)                                                                                                                                              | `visibility`                  | `ownerIdentity`                                                                                                                                                                                                     |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Webchat or Web API launch owned by a service account ([daemon-api-key-auth.md §6](daemon-api-key-auth.md#service-account-members)); precedes the next two rows     | `org`                         | `null`                                                                                                                                                                                                              |
| Webchat / Playground (`platform === 'webchat'`)                                                                                                                    | `private`                     | `user:<WebchatConversation.userId>` via `channel == conversationId` lookup; lookup miss ⇒ stays `private`, owner `null` (fail closed)                                                                               |
| Web API session launch (§4.4 correlation)                                                                                                                          | `private`                     | `user:<launch principal userId>`; missing correlation ⇒ `private`, `null`                                                                                                                                           |
| IM DM whose bot's install bound its sender to a member (WeChat: the member who scanned the QR code); precedes the next two rows                                    | `private`                     | `user:<bound member>`; no binding of the agent's bots matches the sender, or the read fails ⇒ `private`, initiator tuple (fail closed)                                                                              |
| IM DM (`conversationKind` = `dm`) where the platform names people: the org syncs its session access and its provider matches chat members                          | `private`                     | `<platform>:<workspace>:<uid>` (initiator)                                                                                                                                                                          |
| Other IM DM: Telegram, Discord, QQ, Google Chat (no sync), or Slack and Feishu/Lark with sync off                                                                  | `org`                         | `<platform>:<workspace>:<uid>` (initiator)                                                                                                                                                                          |
| Slack or Feishu/Lark group chat with trusted `externalOrigin`                                                                                                      | `org` or `external`           | External source scope; `org` while sync is disabled, `external` while enabled                                                                                                                                       |
| Feishu/Lark Bot p2p chat with trusted `externalOrigin`                                                                                                             | `org` or `external`           | Initiator as provenance while sync is disabled; current conversation membership while enabled                                                                                                                       |
| GitHub hook with an accepted delivery snapshot                                                                                                                     | `org` or `external`           | Repository source scope; `org` while sync is disabled, `external` while enabled                                                                                                                                     |
| Email thread the agent started (`sendEmail`) to one member: that member's direct conversation; precedes the next two rows                                          | `private`                     | `user:<that member>`, read from the recipient's address as for any DM of theirs                                                                                                                                     |
| Email thread the agent started with several people, or to one non-member                                                                                           | `private`                     | `user:<member whose turn sent it>`, named as `user:<id>` while an active member; a schedule's or hook's run (members only) ⇒ `user:<first member recipient>`; no match ⇒ `private`, initiator tuple (fail closed)   |
| Group conversation on a platform that gives one to its opener (Email: a mail thread with several people)                                                           | `private`                     | `user:<member whose message opened it>`; no member matches the opener, or the read fails ⇒ `private`, initiator tuple (fail closed)                                                                                 |
| DM or group conversation whose sender the platform answered is outside the organization, where it admits such senders (Email under Anyone); precedes the row above | `editors`, `org` or `private` | Initiator tuple as provenance; the platform's setting picks the tier: the Agent's editors (the default), the organization, or `private` to one member as `user:<id>`; a failed read keeps it `private` to the tuple |
| Other IM group DM / channel (or absent kind)                                                                                                                       | `org`                         | `<platform>:<workspace>:<uid>` (initiator)                                                                                                                                                                          |
| Agent-to-agent child (`triggeredBy` is an agent UUID)                                                                                                              | inherits parent               | inherits direct owner or external source scope; unresolved parent ⇒ private/unreadable (fail closed)                                                                                                                |
| A Control Plane schedule's run without a trusted external destination (`triggeredBy` is `cron:<id>`, §4.6); precedes the next row                                  | `schedule`                    | `null`; `cronId` names the schedule when it is the reporting agent's, else null (organization owners only) for a run marked `controlPlaneSchedule`; an unmarked run with no schedule here is the next row           |
| Automation without a trusted external destination                                                                                                                  | `org`                         | `null`                                                                                                                                                                                                              |

Notes:

- **Fail closed on missing ownership metadata.** A classification rule that
  defaults to `private` must never widen to `org` because a lookup failed —
  that would turn a metadata inconsistency into disclosure. An unresolvable
  owner yields `private` + `ownerIdentity = null`, a row visible to no one.
  Note the distinction from the §2 owner-orphan: a stored-but-unmatched
  platform tuple (`slack:T…:U…`) lights up retroactively when identity
  linking (§7) grows the viewer's identity set, whereas a `null` owner has
  nothing to match and stays inaccessible unless a separate repair/backfill
  populates it. A DM whose platform sync state cannot be read stays `private`.
- **A DM opens to the org only where no one could be its owner.** The test is
  the one chat actions use to recognize people
  ([product-conventions.md](../product-conventions.md#what-people-can-do-in-chat)).
  It applies to rows classified from then on; earlier rows keep their tier,
  and §4.3 still lets a recognized sender make an `org` DM private.
- **An install-bound sender is owned by its member.** A provider that binds a
  bot's sender to a console member at install names that member
  (`dmOwnerMember` in `platforms/provider.ts`). Ingest reads the bindings of the
  reporting agent's own bots for the platform and stores `user:<member>`, so
  the owner is fixed at ingest: deleting or re-binding the bot later does not
  hand the history to anyone else. No match or a failed read keeps the row
  `private` to the sender's chat tuple, never `org`.
- **A group conversation can belong to its opener.** A provider whose group
  conversation is a few people's correspondence, not a room of the
  organization, declares `groupOwnedByOpener`, and ingest resolves the opener
  with the same `dmOwnerMember` read a DM uses. Email is the one such platform
  ([email-integration.md §5.3](email-integration.md#53-visibility)): the
  sender's address is matched against a verified sign-in email of the bot's
  organization. The other participants do not gain the session, which sets
  aside for this platform the rule below that a shared conversation never
  takes one initiator as its access owner. No match or a failed read keeps the
  row `private` to the opener's chat tuple, never `org`.
- **A thread the agent started is owned from the send.** A mail the agent
  starts ([email-integration.md §6.4](email-integration.md#64-mail-the-agent-starts))
  opens its session at the send, before anyone replies, and reports as its
  trigger the person it is for: the one member recipient's address, or
  `user:<console id>` of the member whose turn sent it, which the Email
  provider's `dmOwnerMember` accepts only while that user is an active member
  of the bot's organization. Whoever replies later, and whatever the address's
  outside-senders setting says, the owner stays the one fixed then.
- Webchat `triggeredBy` is the console user's **email** (set in
  `routes/webchat-token.ts`), which degrades under devAuth and is not a stable
  key — hence the `WebchatConversation` lookup rather than trusting the wire
  value. The same lookup gives the session its conversation's list (§4.7).
- **`ownerIdentity` is recorded for every human-triggered session regardless
  of visibility** (DM, group DM, and channel alike). It is orthogonal to the
  visibility default: for `org` sessions it is provenance and the anchor for
  §4.3 reclassification rights, not an access gate.
- A shared provider-bound conversation or repository never uses one initiator
  as its access owner. A Feishu/Lark Bot p2p follows the DM rule: `org` while
  sync is disabled, its current members while enabled. With Slack sync enabled,
  public-channel access follows active
  full workspace membership while restricted conversations and restricted
  users follow current conversation membership. With provider sync disabled,
  new provider sessions remain `org`.
- A cron or daemon-owned continuation delivered into an attributable Slack
  conversation is provider-bound at creation just like a human-started thread.
  Automation without a trusted external destination remains `org` with no owner,
  except a schedule's run, which takes its schedule's audience there instead (§4.6).
- **Agent-to-agent children inherit.** A delegation from a private DM or
  Playground session copies the delegated prompt into the child transcript;
  classifying children `org` would expose that to every viewer of the target
  agent. The child takes the parent's `visibility` + `ownerIdentity` at
  ingest; §4.5 defines the durable reconciliation semantics for out-of-order
  arrival and later parent changes.
- **A channel root binds where it landed, not where it came from.**
  An agent's channel-ROOT post seeds a new session for the thread it just
  created, so that thread's own conversation is its external source scope. The
  same holds for the session a `callAgent` with `channel` wakes in that thread,
  whether it wakes the posting agent or a peer, and on whichever daemon the
  target runs. The origin session travels as lineage only: inheriting its scope
  would bind the seed to a conversation it does not live in — readable by that
  channel's audience, and rejecting the first human reply as a cross-source turn.
  Such a row reports `directDestination` and is classified here rather than by
  inheritance, even though it keeps `parentSessionId`: a DM destination (which
  binds no audience by design) becomes `private`, any other conversation `org`,
  and both are unowned — the reporting trigger is the agent, not a person. A
  shared destination re-binds its own trusted candidate, which outranks both.
  Classifying itself does not exempt it from privacy travelling DOWN the
  lineage: a settled-private parent tightens it exactly as §4.3 would, whichever
  of the two rows arrives first — and if the parent landed inside the child's own
  classification window, the child re-runs that tightening after it commits, the
  same recheck `inherited_pending` rows get. Its own `explicit`
  re-classification survives the convergence; only a human tighten of the parent
  overrides that.
- **The lineage fence.** Both halves of that convergence read rows that may not
  exist yet, and a row lock cannot serialize two rows that are both still
  uncommitted — each transaction would see no counterpart and commit its own
  view. Ingest, §4.3 reclassification, and the post-commit recheck therefore
  take a transaction-scoped advisory lock keyed on the session id
  (`persistence/session-lineage-lock.ts`) before any row lock, so one side waits
  and observes the other's committed state. Taken lock-first, never while
  holding rows, which is what keeps a blocking lock deadlock-free.

### 4.3 Changing visibility after the fact

`PUT /orgs/:orgId/sessions/:id/visibility` with body
`{ visibility: 'private' | 'org', sharedWith?: string[] }`. `sharedWith` is
intersected with the organization's current members and service accounts, as
an Agent's sharing is, and drops the owner; omitted, the stored list stays. The
write locks those memberships `FOR SHARE` and intersects again inside its
transaction, before any session lock, so a member removed meanwhile is either
pruned after the write or dropped from it. The
response and the session detail return the list to anyone who can view the
session. A list change moves no capture gate, so it bumps no `visibilityRev` and
pushes nothing to the daemon (§5.1). Both changes are allowed ONLY for the
session's recorded owner (identity match) — roles grant no re-classification
rights in either direction, mirroring the view predicate: an org owner pulling someone's
published session back to `private` would override the owner's own decision,
so the org-owner arm was removed deliberately. A row with no recorded owner is
re-classifiable by no one, and every row this endpoint refuses below takes no
list either. For direct sessions this is the escape hatch for
both directions, such as publishing a useful DM transcript to the org or
tightening an owned non-provider session. On a webchat session the list
belongs to its conversation, so the write reaches every participant's session
(§4.7).

Provider-bound sessions are immutable through this endpoint: no single human
owns a shared Slack conversation, and changing such a row to `private` or
`org` would detach it from its source audience. An `editors` session is
immutable here too, and the endpoint never sets `editors`: its audience is the
Agent's editors by the platform's setting, and its recorded owner is someone
outside the organization. Tightening its parent still cascades to it (§4.5).

A task takes the audience of the session that owns it, so it is immutable here
too ([auto-session-mode.md](auto-session-mode.md) §6.2). A background task is
recognized by its `subsession:` coordinate and lineage. A threaded task lives on
a platform thread, so its daemon reports `taskParentSessionId` on `EventSession`:
the session that owns it now. The daemon re-sends it whenever that changes: when
the task opens, when a new coordinator adopts it, when a root `!new` hands it
over, and when it is released or closes, which sends `null`. Unlike
`parentSessionId`, which records lineage and is first-wins, this column follows
every report that carries it, and a report without it leaves it unchanged. While
it is set, the endpoint refuses the session, and the session is listed among
its owner's child sessions.

For direct sessions, an explicit change sets `visibilitySource = 'explicit'`, which pins the row
against any later automatic reclassification (§4.5). **Tightening cascades to
descendants** (§4.5); the CP also notifies the owning daemon of the new
effective state (§5.1). The response/UI must surface the memory caveat from
§5.1: tightening stops future capture but does not scrub what agent memory
already distilled while the session was org-visible.

### 4.4 Web API launch provenance

The Web API rule in §4.2 is not implementable from what exists today:
`AgentLaunch` has no creator column, its `launchId` is an agent-runtime
lifecycle fence (part of the `sessionEpoch`/`seq`/`launchId` fencing tuple),
and daemon `event/session` telemetry does not populate it. Ownership therefore
needs explicit provenance:

- The Web API session-launch flow is CP-mediated: the authenticated principal
  (personal API key → `userId`) is known at the moment the CP issues the
  launch command. The CP mints a **launch correlation id** and records
  `correlationId → user:<userId>` (new column or side table on the launch
  record — distinct from the fencing `launchId`).
- The daemon echoes the correlation id in the session's `event/session` frame
  (optional protocol field, added alongside `conversationKind` in §4.1).
- At ingest, a frame carrying a known correlation id classifies the session
  `private` with that owner. A Web API launch whose correlation cannot be
  resolved fails closed per §4.2.

### 4.5 A2A inheritance: durable reconciliation semantics

Inheritance must survive out-of-order arrival and later human changes without
ever silently overwriting one with the other. `visibilitySource` (§3) is the
state marker:

- **Out-of-order child.** A child milestone whose parent row does not exist
  yet is classified `private` + `ownerIdentity = null` with
  `visibilitySource = 'inherited_pending'`. When the parent's milestone lands,
  the CP performs a **conditional one-time settlement**: copy the parent's
  `visibility` + `ownerIdentity` onto the child **iff** the child is still
  `inherited_pending` (compare-and-set on the source column), then mark it
  `inherited`. A child that a human has meanwhile re-classified is
  `explicit` and the settlement is a no-op — reconciliation never overwrites
  a human decision.
- **Parent tightened later (`org` → `private`).** The child contains content
  copied from the parent, so leaving it org-visible would defeat the change.
  Tightening a session **cascades to all its descendants** (transitively,
  via `parentSessionId`), including `explicit` ones — privacy tightening wins
  over an earlier widening decision, matching the fail-closed rule of §4.2.
  Cascaded rows get the parent's owner and `visibilitySource = 'inherited'`.
  A webchat coordinator is the exception: its owner may change any of its
  tasks on their own, so its cascade skips an `explicit` row and everything
  below it ([auto-session-mode.md](auto-session-mode.md) §10).
- **Parent widened later (`private` → `org`).** A webchat coordinator widens
  its whole lineage of its owner's rows short of an `explicit` row, so its
  tasks and their delegations open and close together with it unless its owner
  changed one on its own (§10 there). Any other session reaches only its own background tasks: its agent's
  `subsession:` children that still hold the parent's inherited private
  audience and owner. A task takes the audience of the session that owns it and
  refuses a change of its own (§6.2 there), so without this a task opened
  before the widening would stay private with no one able to open it. Every
  other descendant, and any row another member owns, stays as classified;
  widening it remains a per-session §4.3 decision by its owner (a private child
  is invisible to everyone else, org owners included).

- **The member list travels with the private audience.** Wherever a row takes
  its parent's `private` audience — settlement, inheritance at ingest, the
  convergence a private milestone runs, and a tightening cascade — it takes the
  parent's `sharedWith` along with its `ownerIdentity`; a row that takes an
  `org` audience takes an empty list, and a provider-bound row never takes one.
  Tightening `org → private` therefore gives every descendant it rewrites the
  root's list. Setting the list on a session that stays `private` reaches the
  descendants that follow its audience with the reach of the convergence: every
  descendant short of an `explicit` row and everything below it, so a row its
  owner changed on its own, published or private, keeps its own decision. Its
  owner setting a list on an `inherited` row marks it `explicit` for that
  reason. Setting the list on an `org` session only stores
  it. A list change rewrites rows without a `visibilityRev` bump (§4.3).

`explicit` is therefore protected against **settlement** (the automatic
reconciliation above) but not against a **tightening cascade** — the §3 enum
semantics are exactly these two rules, and privacy wins on the conflict.
Wherever an `explicit` row is kept — settlement, the convergence a private
milestone runs, and a webchat coordinator's own cascades — its subtree is kept
with it: what lies below follows that row's decision, not the ancestor's.

**Serialization.** Child classification and parent tightening race: a child
milestone that reads its parent's `visibility = 'org'` could otherwise commit
after the parent has been tightened, retaining stale org visibility. Both
operations must serialize on the parent row:

- Child ingest classifies inside the same transaction as the child insert and
  takes a shared row lock on its **immediate parent** (`SELECT … FOR SHARE`).
- The §4.3 tightening handler cascades **lock-then-scan, level by level, to a
  fixpoint**: lock the tightened session `FOR UPDATE`; then repeatedly lock
  the current frontier's children `FOR UPDATE` and update them, re-scanning
  each level _after_ its parent locks are held, until no new descendants
  appear. A scan-everything-then-update cascade is **not** sufficient: a
  grandchild insert holding `FOR SHARE` on its mid-level parent could commit
  a stale snapshot after a one-shot scan missed it.

This closes the race at every depth by induction on the level: for any
descendant D with parent P, either the cascade acquires `FOR UPDATE` on P
first — D's `FOR SHARE` waits and D then reads P as `private` — or D's
insert commits first, and the cascade's post-lock re-scan of P's children
sees D and updates it. The integration test plan (§9) exercises both commit
orders, including the depth-2 grandchild interleaving.

### 4.6 A schedule's run takes the schedule's audience

> **Status:** built (2026-12-02).

A schedule carries Team visibility of its own, set by whoever creates or edits
it ([resource-visibility.md §2](resource-visibility.md)), and its run history
follows that setting. Before this rule the session a run opened did not: §4.2
made it `org` with no owner. A schedule set to Selected was therefore hidden,
with its run history, from everyone but its selected members and organization
owners, while its prompt and everything a run read and did stayed open to every
member in the run's session. And because the session recorded no owner, no one
could narrow it (§4.3).

**Rule.** Where §4.2 classifies a schedule's run as automation without a
trusted external destination (a headless run, or one anchored to a
conversation no provider audience binds), the session takes the audience of
its schedule: whoever can see the schedule can see the session. That is
`canView` on the schedule, the decision its own page and its run history use
([resource-visibility.md](resource-visibility.md), "Authoritative
predicates"): every member while the schedule is set to Everyone, and its
selected members and organization owners while it is set to Selected. One
setting then covers a schedule, its run history and its runs.

Three things stay as they are. A run delivered into a provider-bound
conversation is that conversation's session and keeps that conversation's
audience (§4.2), whatever its schedule's setting. A hook and a dream carry no
audience of their own, so their sessions stay `org`. And a run still reads as
the console user who last edited its schedule
([product conventions](../product-conventions.md#reading-other-conversations)):
this rule decides who sees a run, not what the run may read.

Changing who sees a schedule counts as such an edit. `PUT /crons/:id/sharing`
stamps `lastModifiedByUserId` and sends the schedule to its daemon again, so
later runs read as whoever last changed who sees them. A selected collaborator
who widens an owner's schedule to Everyone therefore also stops its later runs
from reading as the owner.

The audience covers the run's transcript and its capture into the shared memory
layer. It does not cover what the run posts, the place layer of a conversation
it is anchored to, or a knowledge suggestion:
[organization-knowledge.md §16.1](organization-knowledge.md) lets a scheduled
run suggest whatever its schedule's setting, on purpose, so the pages a run
read can stay narrow while what is distilled from them reaches the Library.

**Stored.** `SessionVisibility` gains `schedule`, and `SessionMeta` gains a
nullable `cronId` that names the schedule of a `schedule` row. Ingest reads the
id from the run's `cron:<id>` trigger, which the daemon already reports, and
records it only when it names a schedule of the reporting agent in the same
organization. `ownerIdentity` stays `null`.

**Only the Control Plane's schedules.** An agent may also run a schedule
hand-authored in its own configuration, which the Control Plane never sees and
which has no audience here to read; its run stays `org`, as automation does
(§4.2). Ingest cannot tell such a schedule from one of ours that was deleted
by the trigger alone, so `event/session` carries `controlPlaneSchedule` on a
run of a schedule the Control Plane owns, set by the daemon from the fire and
kept with the session for every re-emit. A run of ours whose trigger names no
schedule here fails closed (below); a run without the mark whose schedule is
not here is `org`.
The audience is never copied onto the row: it is read from the schedule when
someone reads the session, as an `editors` session reads its Agent's grants.
Selecting or removing a member, or switching the schedule between Everyone and
Selected, therefore applies to the runs that already happened as well as to
the next one. Widening a schedule opens its earlier runs too, which is the
decision of someone who could already read them.

**When the schedule goes.** A live audience cannot outlast its schedule, so
deleting one settles its sessions in the same transaction. Those of a schedule
set to Everyone become `org`, which is what they were before this rule. Those
of a schedule set to Selected keep the tier with no schedule left to read, and
are seen by organization owners only: a session has no member list of its own
to keep the selection in (§3). A one-time schedule is removed after its run,
and its session settles the same way then. Ingest fails closed in the same
manner: a run marked `controlPlaneSchedule` whose trigger names no schedule of
the reporting agent is classified `schedule` with no `cronId`, for
organization owners only and never `org`. The settling clears `cronId` on every row that named the schedule. A
run that commits while the delete runs may keep the old id; it then reads as
owners-only, and a new schedule is refused an id that any session still names,
so it can never take over those runs' audience.

**Size of a switch or a delete.** Each is one set-based `UPDATE` over the
sessions naming the schedule (indexed on `cronId`), in the transaction that
changes the schedule. After a switch the CP pushes what is still unacknowledged
as snapshot frames of at most 500 sessions to the member serving each
session's agent, the batching a register replay uses, so a frequent schedule
costs one frame per 500 runs, and a member that misses one converges at its
next register. A delete pushes nothing, since its gates do not change.

**Predicate.** `canViewSession` (§5) gains one arm for a direct session: a
`schedule` row passes for an organization owner, and for anyone else when
`viewableCronIds` holds its `cronId`. `viewableCronIds` holds the schedules
the caller passes `canView` on, resolved as `editableAgentIds` is: by the BFF
access resolver on every call, outside its provider snapshot cache, from the
schedules of the `schedule` rows being judged, and per event on the SSE path.
The list SQL adds one arm with one `EXISTS` on the row's schedule
(`visibility = 'org' OR :userId = ANY(sharedWith)`), and none for an owner.
The viewer role passes as any other member does, as it passes `canView`. The
predicate takes both live sets together, `editableAgentIds` and
`viewableCronIds`, as one `SessionAudienceGrants` argument.

**No re-classification, and children.** The §4.3 endpoint refuses a `schedule`
session and never sets the tier: its audience changes on the schedule, by
whoever may edit the schedule. A delegation child of a `schedule` session
inherits the tier and the `cronId` (§4.5), so it follows the same schedule and
a later change there reaches it with no cascade.

**Shared memory.** A `schedule` session is kept out of the shared layer while
its schedule is set to Selected, and once it has none: its audience is then
narrower than the Agent's viewers, who all read that layer (§5.1). The CP
sends that state on the existing `session/visibility` frame, as `private` with
`sharedMemoryExcluded` then and as `org` otherwise, so a daemon needs no new
vocabulary, and a run whose layer would be the shared one writes nothing while
excluded. A daemon cannot tell a schedule's setting itself, so a run of a
schedule the Control Plane owns starts excluded there and capture opens only
once the CP confirms `org`, as for an A2A child; ingest confirms the gate of
every run whose trigger is `cron:<id>`, a provider-bound one included. The
daemon does so only when the connected Control Plane advertises
`schedule-audience-v1`, the promise of that confirmation: a hand-authored
schedule's run, a daemon with no Control Plane, and one connected to an older
Control Plane keep capturing as before. Switching a schedule between Everyone and Selected is a
visibility change of its sessions for this gate: the same transaction bumps
`visibilityRev` on every row that names it, and the new state is pushed as
§5.1 describes. The read gates apply at commit and capture stops at daemon
acknowledgement; what earlier runs already distilled into the shared layer is
not scrubbed. Deleting a schedule changes no gate: its sessions keep the state
they had.

**Artifacts.** [artifacts.md §6.1](artifacts.md#61-at-creation) copies an
audience at creation, and a live one cannot be copied. An artifact published
from a `schedule` session keeps §6.1's rows while its schedule is set to
Everyone, and is seen by its owner only, as a headless trigger's is, while it
is set to Selected.

**Console.** A `schedule` session shows a lock in the list, the header and the
share dialog, and offers no change: labelled "People who can see this
schedule" while its schedule is set to Selected, and "Organization owners"
once it has none. While its schedule is set to Everyone it shows what an `org`
session shows. The session DTOs carry the stored tier and, on a `schedule`
row, `scheduleAudience` (`everyone`, `selected` or `owners`), read from the
schedule with the page.

**Earlier rows.** The rule applies to sessions classified from then on. A run
classified before it keeps `org`; nothing is backfilled.

**Behaviour changes.** A daemon that predates the start-excluded rule captures
a Selected schedule's first turns into the shared layer until the CP's frame
arrives. A run marked as ours that is ingested after its Everyone schedule is
gone, such as a one-time schedule retired before its run reported or a run
from a daemon that was offline, now lands as owners-only where it was `org`; a
daemon that predates the mark reports such a run unmarked, and it lands `org`
as before. A hand-authored schedule's run is unchanged: `org`, and captured.

Three narrow cases stay open. A daemon learns the Control Plane's features at
its first register, so a schedule that fires before then starts its run
capturing, and a Selected schedule's run is captured into the shared layer if
the Control Plane stays unreachable for the whole turn; a running daemon keeps
the feature set across a disconnect. A task started in a room a fire made is
neither marked nor started excluded: it still takes the schedule's audience and
its gate is closed by ingest's confirmation, and it differs only before that
frame arrives and once the schedule is deleted, when it lands `org`. And a
schedule read that fails at ingest leaves even an unmarked run owners-only,
which only matters for a hand-authored schedule whose id is a UUID.

**Conventions and tests.** This change amends
[Session visibility](../product-conventions.md#session-visibility): a
schedule's run leaves the automation sessions that default to `org`, and this
audience is named beside "people who can edit this agent". §9 lists its tests.

### 4.7 Sharing a console conversation from its first message

> **Status:** Proposed.

A member who starts a console conversation can add the people it is for before
the first message, in the composer. The list is the one §3 describes and §4.3
edits, but it has to exist before any session does: a webchat session's row is
written when the daemon reports the first turn, after the message has left the
browser. Sharing after that leaves a window in which the conversation is the
owner's alone. So the conversation holds the list, and its sessions copy it.

- **Where it lives.** `WebchatConversation` gains
  `sharedWith String[] @default([])`. A webchat session that §4.2 classifies
  `private` with an owner copies its conversation's list at ingest, read in the
  same `channel == conversationId` lookup that names the owner. That covers the
  first session, every participant's session in a multi-agent conversation, and
  an agent that joins later. Descendants take the list from their parent as
  before (§4.5). A lookup miss copies nothing. A service account's conversation
  stays `org` with no owner and takes no list. A member who leaves the
  organization, or an invited account that is merged, is handled on
  conversation lists as on session lists (§3).
- **Declaring it.** A mint that creates a conversation,
  `POST /agents/:agentId/webchat/token` without `conversationId` or
  `coordinator`, and `POST /webchat/conversations/token`, accepts
  `sharedWith?: string[]`. It is cleaned as §4.3 cleans a list: intersected with
  the organization's current members and service accounts under the same
  membership lock, owner dropped. A resume or coordinator mint that carries a
  list is refused with 400: the coordinator conversation is its owner's own
  ([auto-session-mode.md §10](auto-session-mode.md)).
- **Changing it.** On a webchat session, §4.3 writes the list to its
  conversation and to each participant's current session, the sessions a resume
  must be able to continue (`resumableBy` in `routes/webchat-token.ts`), so the
  people on it can open and continue the whole conversation; descendants follow
  as §4.5 has them. Only the owner changes it, as §4.3. General access stays per
  session, as today.
- **Who can be on it.** Any member, as §4.3. The composer offers only members
  who can use every agent on the roster, the share dialog's rule. A listed
  member who cannot use an agent that joins later still reads the conversation
  but cannot send in it, as an `org` conversation behaves today
  ([webchat-multi-agents.md §10.2](webchat-multi-agents.md)).
- **Finding it.** The home page's My chats lists the webchat conversations the
  member started and those whose list names them. The session list takes a
  filter for both, which reads the list through the §3 partial index
  (`"sharedWith" <> '{}' AND "sharedWith" @> ARRAY[:id]`). Being added sends no
  notification.
- **Order.** The Control Plane first (the column, the mint field, the ingest
  copy, the §4.3 write to the conversation, the list filter), then the console
  (§6). The daemon and relay do not change.
- **Tests.** A list declared at mint reaches the first session and a
  later-joined agent's session; a resume or coordinator mint with a list is a
  400; a §4.3 change on one participant's session lets a listed member resume
  the conversation; a member removed from the organization before the first
  session lands is not copied.

## 5. Enforcement points (control-plane)

The authoritative predicate, mirroring `canView`:

```ts
canViewSession(s, ctx, identitySet, externalAccess, { editableAgentIds, viewableCronIds }) =
  // deliberately NO role-based governance exception — private is its owner's and its list's
  s.externalProvider != null
    ? s.visibility === 'private'
      ? identitySet.has(s.ownerIdentity)
      : currentExternalAudienceAllows(s, ctx)
    : s.visibility === 'editors'
      ? editableAgentIds.has(s.agentId) // canEdit(agent, ctx), read for this decision
      : s.visibility === 'schedule'
        ? ctx.role === 'owner' || (s.cronId != null && viewableCronIds.has(s.cronId)) // canView(cron, ctx), §4.6
        : s.visibility === 'org' ||
          (s.ownerIdentity != null && identitySet.has(s.ownerIdentity)) ||
          (s.visibility === 'private' && (s.sharedWith ?? []).includes(ctx.userId)) // §3; unread is empty
```

`session.continue` follows the same audience: a listed member continues a
direct `private` session as any member continues an `org` one, and the viewer
role is refused either way. The list SQL tests the list inside the direct arm,
row-locally (`externalProvider IS NULL AND visibility = 'private' AND :userId =
ANY(sharedWith)`), never as a correlated subquery or an arm of its own, which is
what keeps the predicate's cost fixed (`session-access-sql.ts`). Removing a
member takes effect on the next read, because every read tests the row.

`editableAgentIds` is resolved by the BFF access resolver on every call, outside
its provider snapshot cache, from the Agents of the `editors` rows being judged:
`canEdit(agent, ctx)` with the caller's current role (SSE passes the role it
re-reads per event). A missing set, a missing `agentId`, or an Agent that is not
in the caller's organization denies. The list SQL spells the same rule as one
`EXISTS` on the row's Agent (`visibility = 'org' OR :userId = ANY(sharedWith)`
for a collaborator, any Agent of the organization for an owner, no arm for a
viewer), so the list stays one query and agrees with the single read.

`currentExternalAudienceAllows` requires a settled scope and matching durable
policy/scope revisions. Slack additionally requires a linked identity and
current Slack access: active full workspace membership for a public channel,
or current conversation membership for private channels, group DMs, guests,
and Slack Connect users. GitHub permits a currently public repository without
a linked identity; a private repository requires the linked GitHub user to
retain read permission. Provider errors, timeouts, unresolved history, and
stale revisions deny access. Organization roles, including owner, never bypass
this predicate.

Denial and degradation are separate outcomes. A provider that **answers** —
Slack `channel_not_found` / `not_in_channel` (the conversation is deleted, or
the bot is no longer in it) or `user_not_found`, GitHub returning no repository
for the id — is a verdict: deny, cached for the deny TTL, `degraded` stays
false. Losing access to a conversation is an ordinary event and must not be
reported as a broken deployment. Only a check that could not be completed —
auth, missing scope, rate limiting, an outage, an unrecognized error code, a
transport failure — is `unknown`: deny plus `degraded`, which is what raises
"external access checks are unavailable" and is re-asked on the short unknown
TTL.

Session read surfaces use the Session predicate as their authorization boundary:

| Surface                       | Where                                                                                     | Change                                                                                                                                                                                                                                                                                      |
| ----------------------------- | ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| List + facets                 | `persistence/repositories/session.repo.ts` (`pageWhereSql` — raw SQL, not Prisma `where`) | enumerate the org's Agent ids only as a storage scope, then apply `AND (visibility = 'org' OR owner_identity = ANY(:identitySet) OR <editors EXISTS>)` to every viewer (no org-owner bypass of `private`); conversation pages, children, usage and memory place layers share this predicate |
| Detail / messages / tool-body | `http/routes/sessions.ts` `getOrgViewableSession`                                         | require the row's `orgId` plus `canViewSession`; fail as 404 without consulting Agent Team visibility (an `editors` row reads only its Agent's edit grants)                                                                                                                                 |
| Children                      | `session.repo.ts` `listChildren`                                                          | same predicate; an invisible parent renders `null`, while a visible child is retained even when its owning Agent is hidden                                                                                                                                                                  |
| SSE                           | `http/routes/stream.ts`                                                                   | apply the predicate to every session-scoped envelope (`event/session` milestones and `event/session-activity` invalidations) and recheck live organization membership for each event                                                                                                        |
| Usage aggregates              | `http/routes/usage.ts`                                                                    | owners receive complete organization attribution through `usage.attribute.all`; other members' agent/model breakdowns and series intersect Agent and Session access, with withheld spend in `unattributed`; totals and source totals stay organization-wide                                 |

Invariants preserved:

- Agent facets return Session-scoped display labels only for Agents represented
  by the visible facet result. A hidden Agent can therefore filter readable
  Sessions without gaining an Agent link or exposing Agents with no readable
  Session.

- Console **authorization** stays a CP concern: internal/daemon read paths
  keep the deliberate fail-open (`visibilityWhere(undefined)` semantics), and
  no message content ever flows because of visibility. The one daemon-facing
  addition is the §5.1 privacy bit pushed over the WS control channel — a
  capture gate, not an authorization check the daemon performs for readers.
- Usage **totals and source totals** are the org's for every member. Organization owners receive
  complete aggregate attribution by Agent, model, source, and time, including
  private and external Session spend. This separate governance permission
  does not return Session IDs, titles, transcripts, or tool payloads, and never
  widens Session list or content access. Owner aggregates need no external
  audience refresh and remain available when those providers cannot answer.
  For collaborators and viewers, withheld spend comes back as one id-less
  `unattributed` rollup. Either the Agent or Session predicate can withhold a
  row — so it is unattributable
  **usage**, not hidden Agents, and every surface naming it says so.
  `Σ agents + unattributed = totals` is an independently summed invariant — never
  `totals` minus the visible rows — so an attribution bug breaks it rather than
  being absorbed by a plug figure that leaves the page adding up perfectly;
  `session-usage.repo.ts` checks it and throws rather than serve a money figure
  that is wrong and looks right.

- The residual is an **accepted inference channel, at arbitrary time
  resolution.** With a single restricted Agent it _is_ that Agent's spend, and
  `from`/`to` belong to the caller (bounded only by a maximum span), so a member
  who wants the timeline can difference consecutive narrow windows — splitting
  again by `source` — and recover it at whatever resolution they choose. An
  accurate total over a caller-chosen window IS a timeline. No response-shape
  scoping changes that, and no k-anonymity rule can, because the residual is
  implied by subtraction whether or not it is sent: accurate totals and
  concealing the residual are mutually exclusive.

  Keeping the spend **series** viewer-scoped therefore buys that the timeline is
  never disclosed _incidentally_ — reconstructing it takes a deliberate scripted
  read rather than one glance at a chart, which separates an accidental
  disclosure from an attack, and not much more. It is not a security boundary and
  must not be described as one.

  This is accepted because an org's own spend is in any case published to every
  member by the billing ledger, and because the alternatives are worse for the
  problem the residual exists to solve: a minimum window span buys day resolution
  at best and stops the 24-hour view reconciling, and dropping accurate totals
  returns the console to a spend figure that cannot be checked against an
  invoice. Revisit both if the threat model tightens to members who must not
  learn a restricted Agent's activity pattern at all — that needs the residual
  gone, not narrowed.

- **Billing-ledger exception (accepted, product decision).** The billing
  Transactions feed names an agent on a charge when that agent is in the
  viewer's own Agent roster — Agent visibility alone, with no Session
  predicate — and renders the billing service's per-charge amount beside that
  name. A named agent's per-charge amount may therefore be spend from sessions
  the viewer cannot read. This is a deliberate, narrower cousin of the residual
  inference channel above and is accepted on the same grounds: the ledger
  already publishes every charge's amount to every member, so naming discloses
  only which visible agent spent it, never a session's content or existence.
  Two stricter gates were shipped and rolled back: naming only in periods whose
  `/usage` projection withheld nothing blanked attribution for any org with a
  single private session, and naming only agents present in the viewer's
  `/usage?source=gateway` projection blanked any agent whose only spend in the
  period ran in a session the viewer could not read — an agent the Agents page
  names to that same viewer. What remains enforced: ids the roster cannot
  resolve are never rendered, and everything withheld on a charge folds into
  one id-less rollup with no count and no partition.

- 404, never 403, for invisible sessions (no existence oracle).
- A `?triggeredBy=` / `?channel=` query filter remains a filter, not an
  authorization boundary; the predicate is applied regardless.
- An agent's read of another conversation for a console user, or across
  platforms and bots, is judged by this same predicate
  ([assistant-mode.md](assistant-mode.md) §5.5 "Reads"). The daemon asks
  through `agent/read-access` (feature `read-access-v1`): the CP resolves a chat
  member to the one organization member who linked that identity, or takes a
  console user directly, and answers which of the agent's named sessions that
  user could see, through the same resolver and `canViewSession` the console's
  own reads use (`http/read-access.ts`). The requesting daemon must serve that
  agent through direct placement or a live duty, checked before the lookup and
  again before returning its result. This scope check does not authenticate the
  daemon-supplied asker. The daemon fails the read closed when
  the CP cannot answer. For a DM or webchat source the read rule is stricter
  than this predicate: only sessions the user owns count (`ownsSession` on the
  recorded `ownerIdentity`), so an `org` DM shown to every member is read only
  for its owner, and one with no recorded owner for no one.

### 5.1 Agent-scoped memory is a bypass — must be plugged

Console read gates alone do not contain private content: **managed memory is
agent-scoped and shared across users.** A private DM/Playground turn can be
distilled into agent memory (including by dream sessions) and later surface —
via memory reads or recall in someone else's session — to any user who can
view the agent, bypassing every gate in the table above.

> **Memory layers.** Managed memory is now layered by audience for every agent
> ([product conventions](../product-conventions.md#memory-layers)): this gate
> governs the **shared layer** only. A DM's or a webchat conversation's turns go
> to that person's layer and a private place's to its own layer, which no other
> conversation reads, so the exclusion below keeps a session out of the shared
> layer without dropping what it says. Dreams rewrite only the shared layer and
> mine only the sessions of conversations that use it, for every agent; the
> earlier carve-out that mined every session and relied on the dream policy
> prompt is retired ([memory-dreaming.md](memory-dreaming.md) §4).

Origin inference alone cannot carry this: effective visibility can change, and
a cross-daemon A2A child cannot infer its inherited privacy or external source
from `isDm`/webchat/launch-correlation alone. The gate therefore has two layers:

1. **Daemon-local initial state.** For turns the daemon can classify itself
   (`isDm`, `platform === 'webchat'`, §4.4 launch correlation) memory capture
   is excluded from the first turn, with no CP round-trip. For an A2A child,
   the delegation command carries the parent session's current privacy flag,
   but the flag is **one-directional — it can only tighten**: a `private`
   hint excludes the child immediately; an `org` hint (or a missing flag)
   does **not** enable capture. An A2A child always starts excluded and
   capture enables only once the CP-confirmed gate state for that child
   (the frame pushed after the child's ingest classification) says `org`.
   This is what makes the §4.3 cutover causally sound: a stale-`org`
   delegation already in flight when its parent daemon acks `private`
   cannot open capture on the receiving daemon, because opening requires a
   CP confirmation — and by then the CP has classified the child under the
   post-cascade parent state (§4.5 serialization guarantees `private`).
   An `editors` session is excluded like a `private` one: its audience is
   narrower than the Agent's viewers, who all read the shared layer. The push
   and the register snapshot send it as `private` with `sharedMemoryExcluded`,
   so a daemon needs no new vocabulary for it.

2. **CP-pushed effective state.** The CP is the authority on effective
   visibility (§4.3 changes, §4.5 settlements and cascades). On every change
   it sends a `session/visibility` control frame over the existing daemon WS
   to the owning daemon (and to daemons running affected descendants), and
   the daemon updates its local capture gate. This is control signaling — the
   channel's stated purpose — and carries a single privacy bit per session,
   not message content.

   The push must be **durable, not fire-and-forget**, or races and restarts
   reopen the bypass:

   - Each frame carries the session's **`visibilityRev`** (§3) — a dedicated
     durable counter bumped atomically in the same transaction as every
     visibility change, settlement, and cascade. It is deliberately **not**
     the transcript revision (a daemon-local cursor) nor the WS
     `sessionEpoch`/`seq` fences (connection-scoped); neither advances with
     visibility. Delivery is at-least-once, so duplicate handling is
     explicit: a frame whose rev is ≤ the stored rev is **not reapplied but
     is still acknowledged** (as already-satisfied/superseded) — "ignore"
     must never mean "don't ACK", or a lost ACK leaves the CP retrying
     forever.
   - The daemon **acknowledges** the frame and persists the gate state (with
     its rev) in its local store alongside the session; the CP retries
     unacked frames, per the WS channel's existing command semantics.
   - The frame names the **owning agent** as well as the session, and the
     stored gate is keyed by that pair. ACP session ids are runtime-local, so
     on a pool's install-wide shared store the id alone would let one
     organization's push answer for another organization's gate.
   - On daemon **register/reconnect**, the CP replays the current
     `(agentId, sessionId, private?, visibilityRev)` set for the daemon's
     active sessions (a snapshot, not a diff), closing the window where a
     change happened while the daemon was offline.
   - **Fail closed on known-unknown state:** a session whose _locally stored_
     gate state is missing or pre-snapshot (e.g. right after a daemon
     restart) is treated as private for capture until the snapshot confirms
     otherwise. A missed or delayed frame can only under-capture, never leak.

   **Tightening cutover is staged, not instantaneous.** A daemon cannot fail
   closed for an update it has not yet learned exists: between the CP
   committing `private` and the daemon applying the frame, the daemon
   legitimately holds confirmed `org` state — a concurrent turn can still be
   captured, and an A2A delegation can carry the stale bit. The design makes
   this window explicit rather than pretending it away:

   - **CP-side read gates apply at commit**: list/detail/SSE hide the session
     immediately.
   - **The memory boundary takes effect at daemon ACK.** The §4.3 endpoint
     reports the tighten as `pending` until every affected daemon has acked
     the new rev, then `applied`; the console shows that state. Turns
     captured inside the window fall under the existing "already captured is
     not scrubbed" caveat — the promise is "capture stops at daemon
     acknowledgement, typically sub-second", not "at the moment of the API
     call".

**An explicit write needs no approval card.** An explicit memory write tool goes
to the session's own layer, which only that audience reads, so the "Allow once /
Allow for this session" card is retired for every agent. A write to the shared
layer from a narrower conversation happens only when the tool names
`layer: "shared"` on a turn a person started, as their request to remember it
for everyone, and never from a conversation with people from outside; external
memory, which is the shared layer alone, refuses any other write from such a
conversation.

**Already-captured memory is not scrubbed.** Distilled memory cannot be
reliably attributed back to source turns, so tightening a session stops
_future_ capture but does not retract what was distilled while it was
org-visible. This is a stated product caveat, surfaced in the §4.3 flow —
the guarantee is "private hides the transcript at CP commit and stops
feeding shared memory once every affected daemon has acked (`applied`)",
not retroactive amnesia.

A conversation shared with another organization, or holding a known guest, uses a
place layer of its own, never the shared one; so does any group whose platform
cannot confirm it holds only the organization's members. The gate covers
AgentConnect-managed and external memory paths; a runtime's own opaque/native
memory cannot be isolated per session by AgentConnect and must not be presented as
covered by this guarantee.

Per-person layers are how a private conversation is remembered without
reaching the shared layer; the exclusion gate stays the shipping requirement for
the shared one. Where an agent's memory cannot honor it (native memory), the
product docs must narrow the guarantee ("private hides the transcript, not what
the agent learned from it"); silence is not an option.

## 6. Web console

- Session list / homepage correctness comes from the BFF returning fewer rows.
  The session detail page renders a lock badge for `private`, a provider badge
  for `external`, and the §4.3 visibility control only for direct-session
  owners allowed to use it. An `editors` session shows a lock labelled "People
  who can edit this agent" in the list, the header and the share dialog, and
  never offers a change. A `schedule` session does the same, labelled "People
  who can see this schedule" while its schedule is set to Selected and
  "Organization owners" once it has none, and shows what an `org` session shows
  while its schedule is set to Everyone (§4.6).
- A direct session's share dialog lists the people with access: its owner,
  when `ownerUserId` names a member, then the members on its list (§3). Its
  owner adds members from those who can use the session's agent, removes them,
  and picks general access from a menu of "Restricted" (`private`) and
  "Everyone" (`org`); each change saves at once, and the list stays editable
  while `org`. Anyone else reads both. Every other session keeps its single
  read-only audience.
- The home composer adds people before the first message (§4.7). Its `+`
  menu lists People below Agents; a picked person shows as an avatar chip
  after the agent chips and can be removed until the send. Adding people does
  not make the conversation multi-agent, so the runtime controls stay. If a
  later agent pick shuts someone out, their chip says which agent they cannot
  use, and sending waits until they are removed. A message with people never
  goes to the coordinator: it opens an ordinary conversation
  ([auto-session-mode.md §10](auto-session-mode.md)). The composer has no
  general-access choice; Everyone stays in the share dialog, which is also
  where the list changes after the send. My chats on the home page includes
  the conversations shared with the member.
- Settings exposes owner-only provider access-sync switches, disabled by
  default. Slack follows current channel access (workspace access for public
  channels; conversation membership for restricted audiences); Feishu/Lark
  follows current chat membership; GitHub follows current repository visibility
  and user access. Provider-bound visibility is
  read-only; unresolved history and transient provider failures are surfaced
  without widening access.
- Session links emitted into Slack, Feishu/Lark, and GitHub carry a non-authoritative provider
  hint. When such a deep link still resolves to the generic 404 page, the Console
  uses the viewer's own profile status to offer `Link <provider> profile` when
  unlinked or `Review <provider> profile` when linked. The unavailable state lists
  those possible reasons explicitly: the session may not exist or may have been
  removed, or the required profile may be absent or linked to another workspace.
  Unsupported providers and ordinary/handwritten URLs get no provider action. The
  hint is intentionally forgeable and never consulted for authorization, so none
  of this guidance can confirm whether the session exists; the protected session
  route remains 404.
- The existing client-side "mine" heuristic
  (`packages/web/src/lib/session-trigger.ts` email/userId matching) stays as a
  display concern (the "you" label) but is no longer doing authorization work.

## 7. Identity linking

**Slack (shipped).** The BFF expands the identity set without a table of its
own: the sign-in provider already holds a verified Slack identity — it exists
in Logto only after a Slack OIDC sign-in or an Account API link driven by the
user's own session — so the Slack Session-access plugin reads it per request
(`LogtoIdentityService.slackIdentityFor`, cached per subject) and adds
`slack:<teamId>:<userId>`, keyed on the pair per
[slack-identity.md](slack-identity.md). Owner-orphan Slack DM sessions light
up for their owners retroactively — no session backfill, per §2. Only a real
OIDC session qualifies (devAuth and API-key callers have no verified subject),
and a provider miss or error fails closed to the console identity.

**GitHub (shipped in the provider adapter).** The BFF keeps the session scope as
a numeric repository id and resolves its current canonical name with the
installation credential. Public repositories need no user identity. For a
private repository, `GithubUserAuthzService` resolves the caller's linked GitHub
login from Logto and asks GitHub for that user's current effective repository
permission. AgentConnect stores neither the GitHub login nor a copied provider
ACL; only bounded allow/deny/error verdicts are cached in process.

**Feishu/Lark (shipped).** Logto provides the verified sign-in identity's
regional `union_id`. Lark/Feishu guarantees that this value is shared for the
same human across Apps owned by one developer organization, while `open_id`
remains App-scoped. The Feishu/Lark Session-access plugin therefore projects
the sign-in `union_id` into every active Bot App domain in the current
AgentConnect organization: `feishu:<region>:<botAppId>:<unionId>`. Inbound
events must carry `sender_id.union_id`; events without it are rejected.

For live chat access, the BFF exchanges the installed Bot App's durable App
ID/Secret for a tenant token and calls `chats/:chat_id/members` with
`member_id_type=union_id`. Group and Bot p2p sessions compare that current
member list with the viewer's sign-in `union_id`; provider failures fail closed.
No browser Account API token, federated user token, Login App credential, or
user-token refresh loop participates in Session reads. One bounded member-list
snapshot is shared per Bot App and chat across viewers, and concurrent reads are
coalesced. Console reads that resolve Session access (lists, facets, details,
transcripts, and usage) refresh from SSE where available, focus/reconnect, and
explicit actions instead of timers. Bot tenant-token exchanges remain
deduplicated within one authorization read. A provider quota response fails
closed, pauses further checks for that organization and region, and gives the
operator a specific recovery action. Planned OIDC token rotation reopens the SSE
stream without invoking gap recovery; a failed reopen restores the normal
reconnect invalidation.

Every installation enforces the deployment tenant before storing a Bot. The
Control Plane resolves the configured regional Login App's `tenant_key`,
resolves the candidate App's `tenant_key` with that App's tenant token, and
rejects a mismatch as `org_mismatch`. This applies to one-click creation and
pasted credentials, and allows any member of the same organization to authorize
the one-click flow. The comparison does not persist either `tenant_key`; the
Login App ID/Secret remain deployment configuration, and no human access token
is stored.

**Google Chat (shipped for DMs).** A Chat user id is the Google account's OIDC
`sub`, and the Control Plane records the id of the viewer's linked Google
identity ([google-chat-integration.md §10.6](google-chat-integration.md)). The
Google Chat Session-access plugin projects it into every Google Chat app of the
organization as `googlechat:<projectNumber>:users/<googleAccountId>`, the owner a
DM records. Google Chat has no session access sync, so its DMs are `org` (§4.2);
the linked identity lets a DM's sender make it private (§4.3). Space sessions keep
organization visibility; Google Chat binds no external audience.

**Other platform session access (future, separate design).** Telegram and
Discord still need an explicit verified identity binding before their platform
identities can enter the session identity set. Until then their DMs are `org`
(§4.2).

## 8. Share-by-link (future, separate design)

Modeled on `OrgInviteLink`: a `SessionShareLink` row with peppered `tokenHash`,
`displayTail`, `expiresAt`, `revokedAt`, `createdByUserId`. Read path is a
**separate, org-scope-free, read-only route** (the `/orgs/:orgId` subtree
404s non-members by design, so public reads cannot live there), proxying the
same bounded transcript reads the BFF already does. "Public" is therefore a
property of an active link's existence, not a third enum member — revoking the
link ends public access without touching the session row.

## 9. Test coverage

- **Unit (`test:unit`):** `canViewSession` truth table (role × visibility ×
  identity match × orphan owner); ingest classification table from §4.2,
  including every fail-closed path (webchat lookup miss, unresolved launch
  correlation, unresolved parent, missing `transportScope`) and absent
  `conversationKind`; the §4.5 state machine — pending settlement is
  one-time and conditional (never overwrites `explicit`), tightening
  cascades transitively, widening never cascades.
- **Integration (`test:int`):** list/detail/messages/SSE visibility for a
  two-member org (each member sees identity-owned private + org sessions; the
  owner role does not widen private visibility), plus a handoff child whose
  Session remains readable while its restricted owning Agent stays 404;
  SSE assertion that **neither** `event/session` nor `event/session-activity`
  for a private session reaches an unauthorized subscriber; keyset pagination
  stability under the new predicate; migration backfill (`org` + `orgId`) on
  seeded legacy rows; visibility PUT authorization matrix (initiator of an
  `org` channel session may pull it private; a non-owner collaborator may
  not); the §4.5 serialization race — concurrent child ingest and parent
  tightening in either commit order never yields an org-visible child of a
  private parent, including the depth-2 interleaving (grandchild insert
  racing an ancestor cascade); tighten-cutover staging — the §4.3 response
  stays `pending` until daemon ACK and flips to `applied`; the §5.1 capture
  gate — an A2A child starts with capture excluded, an `org` child opens
  capture only after its CP-confirmed gate frame (exercising the initial
  revision, so local fail-closed state is not mistaken for an
  already-stored duplicate), and a stale-`org` delegation racing a parent
  tighten never opens capture; duplicate delivery — losing the first ACK
  and retrying with an equal revision yields a fresh ACK without
  reapplying state.
- **Agent editors audience:** the `canViewSession` truth table against
  `canEdit` (org and restricted Agents, every role); fail-closed without the
  Agent or the resolved set; the list SQL arm per role; and, against real
  Postgres, list and detail agreeing for an editor, an owner, a non-editor and a
  viewer on the Agent's list, an editor added later and one removed or demoted,
  A2A inheritance, the memory gate, and refusal of §4.3 changes.
- **Schedule audience (§4.6):** the `canViewSession` truth table against
  `canView` on the schedule for every role, fail-closed without the schedule or
  the resolved set; the list SQL arm per role; ingest naming the schedule only
  when it is the reporting agent's, owners-only for a marked run whose trigger
  names none, `org` for a hand-authored schedule's, and a provider-bound run left
  with its conversation's audience while hooks and dreams stay `org`; the daemon
  marking a Control Plane schedule's run and starting it excluded only against a
  Control Plane that advertises the confirmation, while a hand-authored or
  Control Plane-less run keeps capturing; and, against real Postgres, list and detail agreeing for a
  selected collaborator and viewer, an unselected member and an owner, a member
  selected and removed and a switch each way reaching earlier runs and their
  children, one revision bump per switch and none for a member change, a
  delete while set each way and a one-time schedule's retirement, the memory
  gate from a run's first turn (the daemon starts it excluded), the batched
  push after a switch, refusal of §4.3 changes, and refusal of a new schedule
  under an id its runs still name.
- **Slack external audience:** disabled baseline and owner-only enablement;
  linked full-workspace access for public channels; current-membership checks
  for restricted audiences; allow/deny/error behavior; Slack
  Connect home-team validation; unresolved-history hiding; list, detail,
  relationships, transcript/tool-body reauthorization, SSE, and usage parity;
  immutable direct source binding; A2A lineage across local and relay paths;
  managed-memory recall, mutation, automatic recall, capture, and Dream gates.
- **GitHub external audience:** accepted-delivery and installation-claim
  validation; numeric repository identity across rename; public, private-linked,
  no-access, and provider-error decisions; ambiguous-history hiding; A2A scope
  inheritance; owner-role non-bypass; and parity across every session read path.
- **Feishu/Lark external audience:** sign-in `union_id` extraction; same-org
  one-click App validation; registered custom-Bot source validation; regional
  member enumeration with the Bot App tenant credential and
  `member_id_type=union_id`; group and Bot p2p classification; definitive denial
  versus degraded provider failure; and absence of user-token storage.
