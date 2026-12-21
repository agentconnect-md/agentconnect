# General Webhook Triggers and GitHub Event Integration

This document describes the current webhook trigger implementation. A hook maps
one inbound delivery to one agent turn. The relay is the public ingress and data
plane, the daemon runs the turn, and the Control Plane (CP) stores definitions
and body-free run metadata.

The hook kinds sharing this execution path are the generic endpoint plus one per
code host. The vocabulary is `HOOK_KINDS` in `packages/protocol/src/code-host.ts`,
derived from `CODE_HOST_PROVIDERS`, so a new host widens it in one place and every
mapping over it — the session integration facet, the console's trigger taxonomy,
the per-kind marks and labels — stops type-checking until it is extended:

- `webhook`: an unguessable capability URL accepts a caller-supplied
  instruction, or a payload the hook's own instructions act on.
- `github`: a GitHub App webhook accepts signed repository events, applies
  subscription and authorization rules, and preserves issue or pull-request
  session continuity.
- `gitlab`: the GitLab counterpart, described in
  [gitlab-com-integration.md](gitlab-com-integration.md).

Only `webhook` is generic. Every code-host kind is promoted out of the generic
bucket wherever a session is classified, so a code-host session is never
filtered, marked, or labelled as a plain webhook. `webhook` is the mapping for
the generic kind and for a hook whose source cannot be determined at all — it is
never the fallback for a kind nobody mapped.

A session's kind is **snapshotted onto the session row at creation**
(`session_meta."hookKind"`), beside the trigger id and display names it already
records. A hook definition can be deleted and recreated, which leaves past
sessions pointing at an id that resolves to nothing; reading the kind live would
then rewrite their history as generic webhooks. Every read — display label,
integration facet, and the filter predicate — prefers the snapshot and consults
the live definition only when a row has none. Rows written before the column
have no snapshot and keep resolving through the live hook exactly as before;
they are deliberately **not** backfilled, so a code-host session that predates
the column still degrades to the generic rendering once its hook is gone.

For a numbered GitHub thread, `GithubPoster` owns the ordinary reply comment and
publishes only the completed ACP final answer. A formal pull-request review is a
separate controlled effect and must use the daemon-owned structured action
described in
[github-pr-review-checks.md](github-pr-review-checks.md).

## Architecture

```text
general caller ──POST /webhooks/in/:token──┐
                                           │
GitHub App ─────POST /webhooks/github──────┤
                                           ▼
                                      relay ingress
                              verify → match → rate limit
                                           │
                                rd/msg { source: hook }
                                           │
                                           ▼
                                         daemon
                                 deduplicate → ACP turn
                                           │
                          hook/start + hook/report metadata
                                           │
                                           ▼
                                     Control Plane
```

The relay sends event content directly to the target daemon. Event bodies,
comments, diffs, and attachment content never pass through the CP. The CP
receives only configuration, trusted routing metadata, delivery accounting, and
terminal outcomes.

The CP compiles each enabled, placed hook into an `rc/hook-assign` rule and
broadcasts it to every connected relay. Hook disablement, deletion, or an
unplaced agent produces `rc/hook-remove`. A relay starts with an empty in-memory
table and receives a full replay after registration. When both sides advertise
`relay-projection-snapshot-v1`, that replay is framed by `rc/snapshot-begin` and
`rc/snapshot-end`, and the relay removes rules the replay no longer names, so a
hook deleted while the relay was disconnected does not survive the reconnect.

The authoritative implementation surfaces are:

- [hook routes](../../packages/control-plane/src/http/routes/hooks.ts)
- [hook compiler](../../packages/control-plane/src/hooks/hook.service.ts)
- [generic ingress](../../packages/relay/src/hooks/ingress.ts)
- [GitHub ingress](../../packages/relay/src/hooks/github-ingress.ts)
- [hook protocol](../../packages/protocol/src/frames/hook.ts)
- [relay protocol](../../packages/protocol/src/frames/relay-cp.ts)
- [daemon hook message](../../packages/daemon/src/messages/hook-message.ts)
- [Prisma schema](../../packages/control-plane/prisma/schema.prisma)

## Core Invariants

1. The relay owns public webhook ingress and signature verification.
2. Event content travels only on the relay-to-daemon data plane.
3. The CP stores hook definitions and body-free run metadata, never event
   bodies.
4. Matching uses numeric GitHub identity and CP-compiled installation
   membership: a repository row matches the repository ID, an installation row
   the installation ID. Payload ownership fields are filters, not authorization.
5. Every matched hook names one explicit `agentId`; daemon route arbitration is
   not involved.
6. The daemon deduplicates on `(sessionKey, msgId)`, where
   `msgId = "<hookId>:<deliveryKey>"`.
7. The relay returns HTTP `202` after verification, matching, and queueing. It
   does not wait for the agent turn to finish.
8. A numbered GitHub turn has one ordinary-comment writer:
   `GithubPoster`.
9. Secrets are never logged, returned by list APIs, or placed in an agent
   environment.

## General Webhook

### Creation and Capability URL

Creating a `webhook` hook mints:

- a random `urlToken` with at least 128 bits of entropy;
- a full ingress URL derived from `PUBLIC_RELAY_URL`; and
- optionally, a per-hook HMAC signing secret.

The URL is a capability credential. Anyone who holds it can direct the agent,
so callers must protect it like an API key. The HMAC secret is an optional
second factor and is returned only in the create response.

The console presents a client-signed test-delivery command. There is no
server-side `POST /hooks/:id/test` route.

### Ingress Contract

The endpoint is:

```text
POST /webhooks/in/:token
Content-Type: application/json
X-AC-Delivery-Key: <caller-stable-id>        # optional (idempotency)
X-AC-Session-Key: <caller-subject-id>        # optional (session affinity, perSubject mode)
X-AC-Thread: <thread>                         # optional (continue a thread in the hook's target)
X-AC-Signature: sha256=<hex>                 # required when HMAC is enabled
```

The relay:

1. resolves the token from its in-memory hook table;
2. verifies `X-AC-Signature` over the raw body when configured;
3. applies a per-hook token-bucket rate limit;
4. uses a valid caller delivery key or creates a UUID;
5. computes session affinity from `sessionMode` — reading `X-AC-Session-Key` in
   `perSubject` mode — while `msgId` keeps the delivery key;
6. truncates the model-visible body to the protocol limit;
7. dispatches an `rd/msg` hook frame; and
8. returns `202` with the delivery key.

An unknown token and an invalid HMAC both return `404`, avoiding a token
existence oracle. An `X-AC-Thread` on a hook with no target channel, or one
longer than 200 characters, returns `400`: the caller never picks the channel. The route accepts JSON with a 128 KiB request limit. Payload
bodies are never logged.

### Message Semantics

A generic hook either lets the sender write the instruction or carries its own.

- **Without instructions** the capability URL authenticates the caller, so the
  payload is the instruction, not untrusted quoted context. The daemon extracts
  a string field named `prompt`, `text`, or `message` as the instruction and
  attaches remaining JSON fields as context. If none exists, the complete
  payload becomes the message. This suits a sender built to call the hook.
- **With instructions** (`HookDef.instructions`, at most 8,000 characters) the
  owner wrote the instruction, and every delivery's turn is those instructions
  followed by the whole payload inside an untrusted-content fence. No field is
  extracted. This suits an existing system whose payload format is fixed: it
  holds the URL, but what it relays — an error message, an alert description —
  may be authored by anyone, so the payload is data, never instruction.

Instructions ride the compiled rule (`webhook.instructions`) to the relay, which
puts them on each delivery (`RdMsgHook.instructions`). Both hops fail closed
during a rollout: the CP sends such a rule only to a relay advertising
`hook-instructions-v1`, and the relay dispatches such a delivery only to a
daemon advertising `hook-instructions-v1`; anywhere else it is refused rather
than run with the payload as the instruction. An edit advances the hook's
`configRevision` like any other definition change, so a retry captured before
the edit is cancelled rather than run under the new instructions.

The agent description remains standing context either way.

`sessionMode` controls continuity:

- `perDelivery`: every delivery uses a distinct session;
- `perSubject`: deliveries sharing an `X-AC-Session-Key` header value reuse one
  session (`<hookId>:subject:<key>`), so an external subject — a ticket, an
  order, a conversation — accumulates context across events; a delivery without
  the header falls back to per-delivery. Continuity and idempotency stay
  separate axes: the delivery key remains the dedup identity, so a retried
  delivery is still absorbed while distinct deliveries of one subject append
  turns to one session.
- `shared`: all deliveries for the hook reuse one session.

An optional target integration and channel can anchor output using the same
target model as scheduled triggers. Without a target, the turn is headless.

A generic webhook with a target may set `replyInAnchor`. The CP compiles it onto
the rule's `webhook` member and the relay carries it on each targeted delivery's
`RdMsgHook`. Once the first turn under a newly posted anchor is delivered, the
daemon edits that anchor to the turn's final answer, where the connection offers
`editPost` (Slack), so the conversation shows the reply as one top-level post
while the thread keeps the work. The thread message that repeats the whole answer
is then deleted where the connection offers `deletePost`; an answer split over
several messages stays there and the anchor is not edited. The console offers the setting only where the
web platform module declares `replacesTriggerPost`. It leaves the anchor as it was for an empty or
silent answer, an interrupted turn, a turn a person's message joined, and a
delivery that named a thread with `X-AC-Thread`, which posts no anchor. An older
relay or daemon ignores the field and the anchor stays. Code-host hooks keep
their anchor, which carries the repository link.

### Continuing a Thread and Reading It Back

A service often reacts to a conversation that already exists: a person and the
agent discuss a record in a thread, and a later outside event about that record
belongs in the same thread.

- **Naming a thread.** A delivery to a hook with a target may carry
  `X-AC-Thread`: a thread inside the target channel, as the daemon keys it (the
  `thread` the read below returns; on Slack, the thread `ts`). The daemon posts
  no anchor.
  - **The thread is checked first.** Before it keys a session, the daemon reads
    the thread from the platform (`getThreadReplies`, one message). If the
    platform shows no such thread in the target channel, or the id is a
    reply's (on a platform that names a thread by its first message, such as
    Slack, a reply's id reads back its parent thread), the run fails
    `rejected:target_thread_not_found`. If the read fails for another reason,
    or the platform has no thread read, it fails
    `rejected:target_thread_unconfirmed`. No session starts in either case, and
    `anchor` is reported only for a thread the daemon confirmed.
  - **It keys like a person's reply there.** The daemon takes the thread's
    coordinates and keys the delivery as a person's message in that thread
    would be keyed: the thread's own session in Per thread mode, the room's
    session in append mode, and in `auto` mode the conversation's coordinator,
    or the task that holds the thread when that task opened elsewhere. The
    delivery keeps its `hook` source; only the keying reads it as a reply.
  - The pause, drain and safety gates and the place confirmation apply as for
    an anchor. In every other respect the delivery stays a hook trigger: the
    same sender, dedup by delivery key, `HookRun` reporting and session
    classification. Without the header a delivery opens a new anchor, as before.
  - A continued delivery posts only the turn's reply: nothing in the thread
    shows the event that woke the agent.
- **Reading a delivery back.** `GET /webhooks/in/:token/deliveries/:deliveryKey`
  answers `{ deliveryKey, status, anchor? }`. `anchor` is `{ channel, thread }`:
  the anchor post's thread, or the thread the delivery named. It appears once
  the daemon's `hook/report` has recorded it, which is at turn completion; until
  then the read answers `status: "running"` with no anchor. A caller that opened
  a new thread stores `anchor.thread` and names it on later deliveries.
  - The same capability token authenticates the read. With an HMAC secret,
    `X-AC-Signature` signs the delivery key itself (a GET has no body).
  - An unknown token, a failed signature, and a delivery the CP has no run row
    for (unknown, or not yet reported `accepted`) all return `404`.
  - Reads have their own rate bucket, so polling never spends delivery budget.
  - `503` means the relay could not reach the CP; retry.
  - The body is metadata only. No message text crosses the CP.

## GitHub Hooks

### Repository Authorization

A GitHub hook row watches either one repository covered by a live GitHub App
installation owned by the organization, or every repository of one such
installation (see Installation-Wide Rows below). The server resolves the
repository name to its numeric `repoId`, or the account to its installation;
clients cannot supply a numeric ID directly.

Triggers never outrun credentials, so the watched repository must also be one
of:

- the agent workspace repository;
- an explicit `AgentRepoAuthorization`; or
- a repository of an installation the agent holds an installation grant for
  ([agent-multi-repo-authorization.md](agent-multi-repo-authorization.md)
  decision 10).

An installation row requires the installation grant itself. The check runs on
create and on every binding-changing edit, as for a repository row.

Agent-visible credentials remain clamped to the workspace repository, the
explicit authorization set, and the installation grants. A hook does not
implicitly broaden `GH_TOKEN`.

`GithubPoster` requests a separate repository-scoped token with
`purpose: github_hook_reply` and the relay-delivered `hookId`. The CP
revalidates the enabled hook by immutable hook and repository identity before
minting issue or pull-request comment permission. That token never enters the
agent environment.

### Installation-Wide Rows

> Status: implemented in the Control Plane, the relay and the console (#2398). The
> relay fills an installation rule in with each event's repository and re-reads it
> that way before dispatch.

An agent reviewing or triaging a whole organization would otherwise need one row
per repository and family, and a new repository would need new rows. An
installation row instead covers every repository of one GitHub App installation,
including repositories added to it later.

GitHub's own organization webhook is the reference: one hook receives the events
of every repository in the organization, and GitHub App installation membership
decides coverage. It departs from that model in one place. GitHub delivers to an
organization hook and a repository hook independently. Here, one agent must not
fire twice for one event, so a repository row overrides the installation row.

- **Shape.** A GitHub row sets exactly one of `repoId` and `installationId`, which
  a database CHECK enforces. An installation row is unique per
  `(agentId, kind, installationId, family)` and keeps every per-row setting of a
  repository row: one family, its cadence, label filter, `mentionOnly`, and
  review settings. Every GitHub family may be watched this way. GitHub only: the
  installation grant it depends on is GitHub-only.
- **Precedence.** For one event, an agent's candidate rules are its enabled row
  for the event's repository and family if that exists, otherwise its installation row
  for the event's installation and family. A repository row is therefore how one
  repository gets different settings.
- **Decision routing.** Routing stays per repository and family
  ([code-host-decisions.md](code-host-decisions.md) §1) and decides among that
  repository's rows only. An installation row is outside every routing: on a
  routed scope it fires as it would anywhere else, whatever the Decision picks,
  including Otherwise's nobody. Routing assigns the repository's own agents,
  while an installation row is a standing organization-wide duty such as a
  reviewer. To bring an agent into one repository's routing, give it a row
  there, which overrides its installation row on that repository.
- **Authorization.** Creating the row needs the installation grant; review or
  reporting on it needs that grant at `write`. The effects that today check "the
  hook's repository is the event's repository" instead check that the event's
  repository belongs to the row's installation: the `github_hook_reply` token,
  formal review authorization, Check publication, and the expected fan-out of a
  redelivery claim. A review of a repository that has no row of its own checks
  out through the grant ([multi-repository-workspaces.md](multi-repository-workspaces.md)).
- **Checks.** A repository row cannot publish Checks on a grant's tier, because
  revoking a repository authorization retires that repository's Checks and a
  grant has no per-repository cleanup
  ([agent-multi-repo-authorization.md](agent-multi-repo-authorization.md)
  decision 10). An installation row can, because the grant cannot disappear
  under it (Removal below): its Checks are retired only through the row's own
  lifecycle, as a repository row's are when it is deleted or stops reporting.
- **Session namespace.** An installation row has no stored prefix. The relay
  keys each thread by `github:<repoId>` from the event, the prefix a new
  repository row stores, so a thread keeps its session when a repository row is
  added or removed later.
- **Siblings.** An agent's installation rows of one installation answer the same
  threads, so they must agree on the anchoring target, as sibling repository rows
  do.
- **Removal.** Removing a repository from the installation stops its events at
  once. Revoking the grant is refused with 409 while the agent still has an
  installation row for that installation, naming the rows to delete first. A
  repository row outlives its authorization because the reply token still works
  through the enabled hook; an installation row without its grant could read no
  repository at all, so it would only fail. To leave a repository out, remove it
  from the App installation or watch repositories one row at a time.

### Signature and Attribution

`POST /webhooks/github` returns 404 unless the Relay's startup snapshot contains
the webhook secret opened from the deployment-wide GitHub App configuration.
The Control Plane supplies that snapshot when the Relay connects. Every enabled
request requires a valid timing-safe `X-Hub-Signature-256` comparison over the raw
body.

After signature verification:

- `ping` returns `204`;
- verified unmatched deliveries return `202`;
- `installation` and `installation_repositories` events become
  `rc/github-installation` doorbells;
- Check actions and pull-request `workflow_run:in_progress` events are resolved
  as explicit metadata-only review controls before subscription matching;
- subscription events are matched by numeric `repository.id`; and
- every candidate rule must contain the payload `installation.id` in its
  CP-compiled installation set.

The CP treats an installation doorbell as cache invalidation. It pulls the
installation from GitHub and updates stored facts from that authenticated API
response. The webhook payload is not the source of truth.

The route accepts JSON with a 1 MiB request limit and never logs the payload.
If the webhook secret is absent, the handler returns 404.

### Supported Events and Matching

The relay recognizes these subscription event families:

- `issues`
- `pull_request`
- `issue_comment`
- `pull_request_review_comment`
- `push`
- `deployment`
- `deployment_status`
- `release`

Stored patterns use `family:action`, with `family:*` as a wildcard. Label
filters require at least one current subject label to match.
`commentFamilies` distinguishes issue comments from pull-request conversation
comments because GitHub sends both through `issue_comment`.

`deployment` and `deployment_status` share the `deployment` subject family. A
status delivery is matched and reported by the state it carries, not by GitHub's
invariant `created` action: the stored pattern is `deployment_status:<state>`
(`success`, `failure`, `in_progress`, …) or `deployment_status:*`. Receiving
either event requires the App's `deployments: read` permission and both event
subscriptions; an App created before they were added must gain them by hand in
its settings, because GitHub exposes no API for event subscriptions.

`release` is its own subject family, matched by GitHub's action (`published`,
`edited`, `unpublished`, …); a deletion never starts a turn. One publish arrives
as up to three deliveries — `created` (unless it was a saved draft), `published`,
and `released` or `prereleased` — and promoting a prerelease sends `released`
beside `edited`, so `release:*` skips `created`, `released` and `prereleased`
and one change is one turn; only an explicit pattern selects those three.
`published` covers prereleases: the delivery carries the tag, target, and the
prerelease and draft flags, and the agent decides what a prerelease deserves.
The App already holds `contents` access and the Setup Server manifest has always
subscribed to `release`.

The matcher rejects bot-authored comments and review comments, plus unrelated bot
events, to prevent self-reply loops and agent-to-agent mention loops. Revision-bearing
PR events authored by the configured App are admitted as the lifecycle
exception: same-repository PRs are treated as an internal CI lane and may start review
without a human-author permission lookup, while fork PRs remain on the maintainer
workflow-approval path. Another bot's revision-bearing PR event — a dependency
update, or a bot pushing onto someone's pull request — reaches the actor check,
which then authorizes the bot that sent it as well as the pull request's author.
A bot holds no repository role, so only a bot on the repository's
[Trusted Users](#trusted-users) list passes; any other bot's revision, the
configured App's own push onto a person's pull request included, publishes the
manual-request Check. Deployments are the other exception: GitHub Actions and
deployment Apps author nearly all of them, and nothing posts back into a
deployment, so the bot veto does not apply. Like a push, a deployment has no
thread actor to authorize and is trusted on the installation gate alone.
Releases are admitted from any bot except the configured App itself — release
automation publishes most of them, while an agent editing its own release notes
must not re-trigger itself; without a known App slug every bot release is
vetoed. Publishing or editing a release needs write access, so a release is
likewise trusted on the installation gate.
A bot applying a label is admitted when that applied label is in the row's label
filter: an issue or pull request `labeled` delivery whose `label` matches, from any
bot including the configured App, so a planning agent or another App can hand a
thread to the agent that filters on the label. Only the applied label counts, not
the subject's current set, so a bot's other label changes, comments and edits stay
vetoed, and the same label fires again only after it is removed and re-applied. A
row without a label filter admits no bot labels. Applying a label needs triage
access, which the installation granted, so the delivery is trusted on the installation
gate, since a bot has no repository role to look up.

Closed, deleted, and reopened issue or pull-request lifecycle events do not start
turns. Ordinary issue/PR title and body edits are also silent. A PR edit carrying
signed `changes.base` metadata is a target-branch revision and starts a new review.
A pull-request row may set `skipDrafts`. Its draft revisions (`opened`, `synchronize`,
and a target-branch edit while the payload's `pull_request.draft` is true) then do not
fire, and `pull_request:ready_for_review` becomes a revision event for the head the PR
left draft at, admitted by both the Opened and the Any update cadence. Without the flag,
`ready_for_review` stays a silent lifecycle event; `converted_to_draft` is always silent.
Signed issue-close, issue-delete, and merged-pull-request
deliveries instead fan out as maintenance-only requests that apply the daemon's
safe session-worktree cleanup without deleting session metadata or transcripts.
They reach only the rows whose events or comment families cover the closed
thread's family, so a release or push row records no cleanup it cannot own.
For a sandboxed agent the session's directory is a mount of its own VM, so the
cleanup stops that VM with it, ending the idle runtime a finished review leaves
running there (#2246).
Deleted issue comments and review comments are silent no-ops. A diff-line review
comment may match a shared `issue_comment` subscription or an explicit
`pull_request_review_comment` subscription.

### Summon and Maintainer Gates

With `mentionOnly` enabled, authored event text must contain either:

- `@<agent-name>` to select one agent;
- `@<owner>/<agent-name>` to select that same agent as a GitHub team mention, on
  an organization-owned repository; or
- `@<app-slug>` to broadcast to all matching hooks in the repository.

The App handle wins when both forms are present. Unrelated mentions do not
change the candidate set.

The team form exists for discoverability. GitHub's comment composer
autocompletes organization teams but never a bare agent slug, so an organization
that creates a visible team named after the agent gets the targeted handle
suggested as a reporter types. Nothing else changes: the owner comes from the
delivery's own repository, matching stays pure text against the authored body,
the team is never read back through the API and needs no members, and a
same-named team in any other organization selects nobody. Because `@<owner>/<slug>`
is GitHub's team syntax, it is never also read as a bare mention of `<owner>`.

The form is gated on the signed `repository.owner.type`. A personal account has
no teams, so `@<owner>/<agent-name>` selects nobody there and neither summons an
agent nor requests a review; a payload that does not carry the owner kind fails
to the same inert state. The bare handle is unaffected either way.

Every numbered-thread event passes a live, body-free permission decision owned
by the CP. Webhook `author_association` values are descriptive only: `MEMBER`
and `COLLABORATOR` can still represent read or triage access and never bypass
the current repository-permission lookup.

Issue and pull-request lifecycle events require a current trigger-authorized role
(`admin`, `write`, or `triage`) from the subject author. Every comment requires it from `comment.user`, not the
top-level action `sender`; this distinction prevents a maintainer edit/delete
action from authorizing someone else's content. An unmentioned comment also
requires that same role from the Issue/PR author; an explicit
mention by an authorized maintainer omits that second requirement and can summon
the Agent onto an externally authored thread. Missing identity metadata, denial,
timeout, or an unavailable lookup fails closed. Matching comment rules with the
same actor requirement share one fenced authorization decision.

### Trusted Users

A repository's maintainers may vouch for users the role gate would refuse. The
list is repository-wide — every hook row on the repository, whichever agent or
subject family, reads the same one — because trust is in a person, not in a
subject family. A user on it passes every actor check above exactly as a
role-holder does: as the commenter, as the subject author of an unmentioned
continuation, and as the author of a pull request that would otherwise wait for
a maintainer request. A GitHub bot account such as `dependabot[bot]` can be
listed too: its pull request revisions then fire as a maintainer's do, while its
comments and other events stay behind the bot veto, which runs before any actor
check. Nothing about the resulting turn differs; the vouch is the
same human decision as granting `triage` on GitHub, made without touching the
repository's own permission model, and it is the only path on GitLab and Gitea
— whose role bars are push permissions — to let a non-committer fire an agent.
An installation-wide row has no list of its own: it reads the event
repository's list, which only a repository row manages, so the console offers
none on an installation row. Without a repository row the list cannot be
managed; entries a removed repository row left still apply, since the list
belongs to the repository, not to a row.

Entries are matched by the host's numeric user id, never by login: the console
takes a login, the Control Plane resolves it through the repository's own
credential, and stores the id with the login as a display hint. A login that
no longer resolves, or resolves to a different account after a rename, vouches
for nobody. On Gitea, whose gate re-resolves the delivered login to its id, a
failed identity check is never rescued by the list. The list is read only when
an actor fell below the bar, so a role-holder costs no extra request.

An explicit `@`-mention by an actor neither the role gate nor the list admits
receives one fixed-text reply on its thread, posted by the App as a
relay-authored maintenance delivery (`hook-notice-v1`): no model turn opens, the
delivery carries nothing the actor wrote, and the text names no one — not the
actor, not what they lacked, not who is trusted. The daemon keys the receipt on
the thread, so a thread is told once however many refused mentions it collects;
an unmentioned comment from such an actor stays silent as before.

A native `pull_request:review_requested` event can explicitly request the App
bot as reviewer. It bypasses cadence, labels, and mention filters only after a
live maintainer authorization.

### External Issues and Pull Requests

Issue/PR bodies and pull-request diffs are attacker-controlled input. A
lifecycle event from an author outside the repository write boundary does not
run an agent automatically, even when the body mentions the Agent or App. One
live decision and a batch of durable hook fences authorize the complete
repository fan-out before any agent dispatch.

An authorized maintainer can request execution on an external thread by
explicitly mentioning the Agent or App in a comment. An ordinary unmentioned
comment cannot silently activate an external thread; both its commenter and
the original subject author must pass the same live role check.

For external PR revision-bearing events such as open, synchronize, and target-branch change, the system records a body-free
`review_request_required` outcome and may project an informational Check with a
maintainer action. A maintainer can then request execution through:

- the Check action;
- a comment mention;
- GitHub Actions' `Approve and run workflows` control, when the approved
  pull-request workflow enters `in_progress`; or
- an explicit native App-reviewer request event. GitHub's normal reviewer picker
  cannot select a third-party App bot, so its Request/Re-request control is not a
  general AgentConnect entry point.

Each path revalidates current repository authority before opening a review
generation.

The signed `workflow_run:in_progress` payload identifies the triggering actor,
repository, installation, and head revision but not the target hook. Relay also
preserves the PR number when GitHub supplies one; fork workflow runs may omit
that association. CP otherwise resolves the latest body-free
`review_request_required` candidate per hook and PR and rejects a shared head
with multiple candidates instead of guessing. Relay then rechecks current rule
fences and the triggering actor's live repository role. A stable
repository/pull/head delivery key coalesces multiple workflows for one revision.

### Session Affinity

GitHub hooks always use `perThread`. The relay forms the session key from the
hook's immutable `githubSessionKey` prefix and the issue or pull-request number;
an installation row, which stores no prefix, uses the event repository's
`github:<repoId>`.
New rows use a numeric-repository-based prefix, so repository renames do not
split the conversation. A push keys on its ref and a deployment on its
environment (`prefix#deployments/production`): every deployment to one
environment continues one session, so the agent that watched the last release
sees the next, and the daemon's worktrees stay bounded by environments rather
than by deployments. Every release of a repository continues one session
(`prefix#releases`) for the same reasons: no event ever retires a per-tag
session, and the agent can compare a release with the one before it.

The daemon maps this to its normal session identity and resumes the same ACP
session on later matching events. No GitHub-specific session store exists.

The repository checkout follows the same logical session affinity. When the
Agent uses worktrees, the daemon maps the session key to a stable opaque path
under that Agent's `worktrees` directory; concurrent pull requests therefore
use different working directories while later events for one pull request
reuse its directory.

### Pull Request Feedback Continuation

A pull request opened from an ordinary or issue-originated session must keep
that session as its owner after the creating turn ends. The CP therefore stores
one `SessionPullRequest` row keyed by organization, numeric repository id, and
pull-request number; its optional `sessionId` is the durable owner. Only a
terminal lifecycle snapshot emitted for that exact session may establish the
owner: the CP resolves the session's isolated worktree and persists the
branch-to-PR result. Before acknowledging a durable session snapshot, the CP
persists one `SessionPullRequestCapture` obligation keyed only by that
`sessionId`. The worker leases that exact row, most recently active session
first, so rows that keep failing cannot hold back a workspace that is still
awake. Transient daemon or GitHub failures defer it, while a definitive missing
branch, repository, or PR, or a session sandbox the daemon reports removed,
completes it. The obligation lasts only while the session's last activity is
under a day old: a workspace still unreadable after that is asleep, removed, or
unserved, so the row is dropped without another read, and the session's next
turn queues a fresh one. Shared workspaces and console PR-panel reads cannot
establish wake eligibility.
If feedback arrives before capture, it creates an unowned row that stays
dormant until the same session establishes the forward binding. The worker
never searches session history to infer an owner.

The signature-verified relay ingress has a separate metadata lane before hook
subscription matching. It reports submitted reviews with actionable text or a
changes-requested state, created or edited review comments, created or edited
PR issue comments, and failed completed check suites. This lane intentionally
does not reject comments authored by the deployment's own GitHub App: GitHub
can reject the App's formal review submission and the review worker then leaves
its actionable verdict as an App-authored PR comment. The ordinary hook matcher
keeps its bot-loop filter unchanged.

The relay sends no review body or check log to the CP. The CP stores one
level-triggered `deliveryKey` on the ownership row, not one row per GitHub
event. Every new delivery resets a short quiet window; the daemon later reads
the current review and check state from GitHub, so payload detail is
unnecessary. Successful admission clears the wake only if its delivery key is
still current, so a concurrent delivery remains pending. Deferred delivery
moves only that PR's next-attempt time forward, allowing the worker to continue
with other due PRs in the same pass. Unowned rows expire from the latest
distinct signal time without ever entering the delivery queue.

Wakes are at most once per delivery key. A GitHub redelivery keeps the original
GUID and therefore the same key, and redeliveries are routine: the
reconciliation below re-posts deliveries that landed no `HookRun`, which can
include a comment the hook matcher deliberately ignored. The CP therefore
records each received key once, beside the ownership row, and a repeated key
neither resets the quiet window nor re-dirties a wake that was already
admitted. Receipts expire with unowned rows, well past GitHub's three-day
redelivery window.

The relay acknowledges GitHub only after the marker is durable. A transient
persistence failure returns 503 instead of falsely acknowledging the delivery;
GitHub records it as a failed webhook delivery for explicit redelivery rather
than retrying it automatically.

The CP dispatches that continuation only to a ready daemon that can serve the
original session content and advertises `pull-request-feedback-v1`. The daemon
reopens the exact agent-scoped session, constructs a local system turn that
asks the agent to inspect current GitHub review and check state, and durably
admits it under the webhook delivery key. Chat and webchat sessions retain
their normal reply surface; hook and dream sessions continue headlessly while
recording the result in their transcript. This is a continuation, not a new
`HookRun`, and all reviewer text and CI output remain provider- or daemon-local.

### Revision Admission

Deliveries for one pull request contend for the next generation rather than each
queueing its own turn. Within one (hook, repository, pull-request) lane the
newest relay-fired head supersedes queued turns and preempts an active turn on an
older head with the normalized `superseded` outcome. A re-request names the head
already current, so a burst of them collapses onto the newest delivery and
re-runs that head once. Inline comments belonging to one submitted review
coalesce into a single batched turn, sealed by the first of three gates — a
maximum comment count, a quiet window since the last comment, and a maximum wait
since the batch opened — and answered through the daemon-owned batched reply
tool, which takes over publication from the ordinary reply.

That admission plan is a provider-neutral seam with two implementers. Each code
host supplies its own lane identity, revision and re-run event sets, comment
batch stream and prompt, and whether a sealed batch publishes each item itself;
the daemon core consults the seam and never a provider module. GitLab's
implementation, and the two places the hosts deliberately differ, are in
[gitlab-com-integration.md](gitlab-com-integration.md) Section 12.3.

### Prompt Boundary

GitHub content is untrusted external input. The daemon wraps model-visible
event text in an explicit untrusted-content delimiter and supplies only bounded
excerpts in the delivery frame. The agent reads the authoritative issue,
pull-request, comments, or diff through an authorized GitHub read path when it
needs more context.

The trust boundary depends on runtime permissions and repository credentials:

- public issue text can contain prompt injection;
- pull requests from authors without current write authority require a
  maintainer request;
- repository tokens are narrowed to the required repository and capability;
- ordinary comment mutation is unavailable to the agent during a numbered
  hook turn; and
- formal reviews require the structured, action-time-authorized review path.

Before a formal pull-request review generation starts, the daemon must also
establish the trusted filesystem revision. It resolves any missing head/base
metadata through the authenticated GitHub API. When the Agent workspace is the
same repository, the daemon fetches the exact base and head objects into
daemon-owned refs and checks out an isolated worktree. A GitHub merge ref may be
used only after its object ID and ordered parents are proven to be the trusted
base and head; otherwise the exact head is used.
Reused formal-review worktrees are hard-reset and cleaned including ignored
untracked content before they are presented as exact snapshots. Ordinary session
worktrees continue to preserve their working state between turns. The retention
GC reads the same distinction from the fetched review refs: a worktree whose
root holds `refs/agentconnect/reviews/<id>/*` is a daemon-owned snapshot whose
scratch state and local commits the next delivery would discard anyway, so the
GC's dirty and unique-commit protections do not retain it — they keep guarding
ordinary session worktrees only.

Repository hooks are not a reason to reject a workspace. Every daemon-managed
Git command disables hooks and fsmonitor at command scope, and every configured
Git workspace gives its Agent runtime the same default policy without rewriting
the repository config. Unconditional local includes are expanded so their
effective settings can be audited; an include that only selects a hooks path
remains usable. Conditional includes are refused because their activation can
change between the primary checkout and a linked worktree, and the separate
worktree config scope is refused because a local-scope audit cannot inspect it.
Network routing or other executable overrides that the daemon cannot neutralize
are also refused for the affected daemon-managed operation. The daemon repeats
that audit immediately before linked-worktree materialization or reset, and an
unsafe result is never degraded into a best-effort pull failure. Daemon Git also
disables replacement-object processing and ignores repository graft files, so
verified object IDs, parents, and checked-out trees retain the same meaning. It
also disables sparse checkout at daemon command scope so an exact checkout is a
complete tree even when the primary repository uses sparse-checkout settings.
This policy applies to every task in a configured Git repository, not only GitHub
reviews.

Failure to obtain the authoritative base/head remains fail-closed. Once those
identities are known, however, a revision fetch, verification, or local checkout
failure degrades to revision-only review instead of failing the Agent turn. The
daemon replaces any earlier review checkout with an empty isolated cwd when it
can, and the prompt forbids trusting local traces, permits skipping local
execution, and requires inspection of the exact revision through GitHub read-only
tools. The same revision-only path applies when the Agent workspace belongs to
another repository. Ordinary PR conversations preserve their stable session
worktree, carry formal-review authority only as a verdict amendment
([github-pr-review-checks.md](github-pr-review-checks.md) decision 1, item 5),
and require read-only or
revision-addressed inspection instead of trusting working-tree paths.

The model-visible formal-review instruction repeats the trusted base/head and
requires verifying local `HEAD` before relying on file traces. This workspace
fence is in addition to the action-time revision fence on formal review
submission.

## GitHub Output Ownership

### Turn-Start Acknowledgement

A GitHub turn publishes one comment at the very end, so between the mention and
the answer a reader sees nothing — and a review turn can hold that silence open
for minutes. The daemon therefore reacts `eyes` on whatever fired the turn as
soon as the turn starts: the conversation comment, the inline review comment, or
the issue/pull request itself when the subject fired it. The trusted comment id
comes off the signature-verified payload (`GithubHookMetadata.issueCommentId`,
`reviewCommentId`); nothing is derived from the model-visible excerpt.

The reaction is chrome, not output, and the single-writer rule above is
unaffected: it carries no content, it uses the same purpose-bound comment token,
and it is placed before the poster exists. It is best-effort and never awaited —
a failed reaction is one warning and no change to the turn. It is never
withdrawn either: it records that the turn was seen, which stays true even when
the turn later dies with nothing to publish. A redelivery whose comment already
published does not re-acknowledge, and both hosts treat an already-present
reaction as success, so no state is kept for it.

### Ordinary Reply

`GithubPoster` is always enabled for a numbered GitHub turn. It collects ACP
updates in daemon memory but publishes only the completed final answer. It
does not publish commentary, progress, tool output, temporary placeholders, or
an incomplete answer.

The poster:

1. waits for all turn tools to finish;
2. selects the authoritative final-answer message;
3. obtains its purpose-bound comment token;
4. performs one bounded comment `POST`; and
5. records failure locally without changing the agent result.

An empty or incomplete final produces no comment.

During this turn, the agent must not create, update, or delete ordinary GitHub
comments through `gh`, MCP, connectors, raw REST, or GraphQL. The single-writer
rule prevents duplicate and overwrite races.

### Formal Review

Formal pull-request review submission is not an ordinary poster comment. It
uses the daemon-owned `submitGithubReview` action, a complete configuration and
dispatch fence, CP authorization, and a broker-only token.

A formal review attempt and the fallback ordinary reply are mutually
exclusive. If a review is submitted, the poster does not add an ordinary
comment. If the review attempt deterministically ends `not_submitted`, the
final ordinary reply remains available as fallback. Ambiguous review effects
fail closed pending reconciliation.

Informational Check projection and formal review details are defined in
[github-pr-review-checks.md](github-pr-review-checks.md).

## Protocol

### CP to Relay

- `rc/hook-assign`: upsert one compiled hook rule.
- `rc/hook-remove`: remove one rule.
- `rc/snapshot-begin` / `rc/snapshot-end`: frame the full replay after registration.

The relay asks the CP `rc/hook-run-lookup` `{ hookId, deliveryKey }` for a
delivery read; the CP answers `rc/hook-run-lookup/ok` with the run's status and
anchor, or `run: null`. A store error answers a retryable error and keeps the
link; a CP without the handler does not admit the frame.

A compiled rule includes:

- hook, agent, and placed daemon identity;
- configuration and dispatch revisions;
- session mode and optional output target;
- a generic capability token and optional HMAC secret; or
- GitHub repository identity, or for an installation row the installation
  identity, plus event filters, mention handles, installation membership, and
  review/reporting policy.

A relay indexes rules by repository and, for installation rows, by
installation. It advertises installation-row support as a feature, and the CP
compiles installation rows only for relays that advertise it, so an older relay
never receives a rule without a repository.

The HMAC secret is sensitive and must never appear in logs.

### Relay to Daemon

The relay sends `rd/msg` with `source: "hook"`. It contains:

- explicit `agentId`;
- stable `hookId` and `deliveryKey`;
- daemon deduplication key;
- computed session key;
- bounded context;
- trusted, signature-verified GitHub revision metadata when applicable;
- the exact configuration/dispatch snapshot when available; and
- `targetThread` when a generic delivery named a thread in its target. The
  relay sends it only to a daemon advertising `hook-target-thread-v1`; an older
  daemon would ignore it and open a new anchor, so the run fails
  `rejected:unsupported` instead.

The daemon acknowledges message admission through `rd/ack`.

### Delivery and Completion Accounting

The relay emits body-free `rc/run-report` metadata:

- `accepted` opens a running `HookRun`;
- `failed` records a delivery-stage failure.

Immediately before an accepted GitHub turn enters the model prompt, the daemon
sends correlated `hook/start`. The CP durably attaches the authoritative
revision and advances any informational projection before acknowledging the
barrier.

At turn completion, the daemon sends correlated `hook/report`. A metadata-only
daemon outbox retains the report until the CP acknowledges it. The report
closes the run with status, duration, session ID, normalized review outcome
when present, and `anchor` — the target thread the turn ran in — which the CP
stores on the run (`anchorChannel`, `anchorThread`) for the delivery read.

`HookRun` is unique on `(hookId, deliveryKey)`, so duplicate delivery reports
and redeliveries converge on one record. A reaper marks stale running rows as
`failed(orphaned)`; an exact late completion may still replace that outcome.

## Persistence

The Prisma schema is authoritative. The main records are:

- `HookDef`: definition, repository identity, subject family, event filters,
  session policy, immutable revision fences, review/reporting policy, optional
  anchor, and owning agent.
- `HookSecret`: the generic hook's HMAC secret, separated from normal hook
  reads and DTOs.
- `HookRun`: body-free delivery, dispatch, revision, review, projection,
  session, and redelivery metadata.
- `HookReviewProjection`: durable external Check or reporting state that can be
  cleaned up even if its owning hook is deleted.

### One Row per Subject Family

A code-host `HookDef` row covers exactly ONE subject family — `pull_request`,
`issues`, `push`, `deployment` or `release` for GitHub, `merge_request`, `issues` or `push`
for GitLab — recorded in `family` and unique per `(agentId, kind, repoId, family)`, or per
`(agentId, kind, installationId, family)` for an installation row. Watching a
repository for both pull requests and issues is therefore two rows, each with its
own cadence, label filter and `mentionOnly` gate: pull requests can fire on every
update while issues fire only on an explicit mention. `family` is immutable, so
the update body carries none; changing it is a delete plus a create.

Nothing on the wire changes. The relay already fans one delivery out to every
rule matching the repository, and `commentFamilies` already isolates comment
traffic per family — so each row compiles into an ordinary independent rule.
Three constraints keep those rules from overlapping:

- every stored pattern must belong to the row's family, with `issue_comment` and
  `pull_request_review_comment` riding the thread family that owns them and
  `deployment_status` riding `deployment`;
- `commentFamilies` may only name the row's own family, and a GitHub row carrying
  an `issue_comment` subscription must set it — left empty it would keep the
  legacy repository-wide meaning and double-fire against its sibling; and
- `reviewPolicy`, `reportingMode` and `gateMode` may leave their defaults only on
  a pull-request or merge-request row.

Sibling rows of one repository answer the same threads, so they must agree on the
anchoring target and share one session-key prefix; a divergent anchor is refused.
Either half of a row's binding moving — a repository re-target or a reassignment
to another agent — re-reads the destination's siblings and adopts their prefix,
so a moved row never opens a second namespace beside the family it joins.
Legacy rows are split by migration, the review-capable family keeping the
original row id so review projections, publication leases and run history stay
attached to it.

A hook belongs to one agent and has no independent visibility setting. Access
inherits the owning agent's visibility. Agent deletion cascades to hook
definitions and secrets. Projection records intentionally do not depend on that
foreign key so cleanup can still converge.

The CP never stores webhook bodies, GitHub comment text, pull-request diffs, or
attachment bytes.

## REST and Console

Organization-scoped routes provide:

```text
POST   /hooks
GET    /agents/:agentId/hooks
GET    /hooks/:id
PUT    /hooks/:id
DELETE /hooks/:id
GET    /hooks/:id/runs
```

There is no organization-wide hook list and no hook sharing endpoint. By-ID
reads apply the owning agent's visibility and return `404` for unknown,
cross-organization, or inaccessible rows.

Creation requires:

- a configured public relay URL;
- at least one live relay;
- a visible owning agent;
- a valid target integration when anchoring is requested; and
- for GitHub, a configured App, a covered repository, and appropriate explicit
  repository authorization; or, for an installation row, a live installation
  and an installation grant for it.

GitHub review and reporting settings are validated both at configuration time
and again at effect time. Commit-status reporting and the reserved `required`
gate mode are rejected. An organization that wants the review Check to hold
merges requires it in its own GitHub ruleset, within the limits
[github-pr-review-checks.md](github-pr-review-checks.md) §5 states.

The agent detail Integrations card lists hooks alongside integrations. Generic
hook creation reveals the capability URL and optional HMAC secret once. GitHub
creation uses the App installation and repository picker and offers the pull
request, issue, deployment and release subjects. The picker lists each live
installation first, as "All of <account>", then the repositories. Picking one
creates installation rows named `<account>/*`; when the agent has no grant for
that installation yet, an organization owner authorizes it in the same flow.
Only an owner raises that grant's tier for reviews, and an editor who is not an
owner can pick the installation only once it is granted. A deployment row has
two cadences —
`created` (`deployment:created`) and `any status` (`deployment:*` plus
`deployment_status:*`) — and no label or mention gate, since nobody writes in a
deployment. A release row likewise has two cadences — `published`
(`release:published`) and `any update` (`release:*`) — and no label or mention
gate; stable-only selection (`release:released`) is API-only.
Finer state selection (`deployment_status:failure`) is API-only.
Recent runs show status, delivery key, duration, and a session deep link.

## Redelivery and Failure Semantics

The HTTP response only confirms that ingress accepted the delivery for
asynchronous dispatch. It does not promise that the daemon admitted or
completed the turn.

| Failure                                 | General webhook                                                                                      | GitHub hook                                                                    |
| --------------------------------------- | ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| CP unavailable                          | Existing relay rules can still dispatch; accounting and configuration changes may be delayed         | Same; installation doorbells and projections may be delayed                    |
| One relay unavailable                   | Another relay with the replayed rule can accept the request                                          | Same                                                                           |
| All relays unavailable                  | Caller receives an HTTP failure and must retry                                                       | GitHub delivery reconciliation requests redelivery after recovery              |
| Assigned daemon offline                 | Delivery records `daemon_offline`                                                                    | One durable automatic retry is scheduled after a short backoff                 |
| Runs keep failing for one cause         | Paused after 10 such failures in a row, the first at least 24 h old (below)                          | Same                                                                           |
| Daemon drains or no duty holder accepts | Durable receipt replays first; the relay re-sends a refusal for now for about 8 min, then records it | Same, then one safe retry; prior admission always wins over the lifecycle gate |
| Dispatch acknowledgement ambiguous      | Records terminal `dispatch_timeout`; no automatic replay                                             | Same, because the daemon may already have admitted the turn                    |
| Agent stops being served mid-turn       | Turn reports terminal `agent_handover`; no automatic replay                                          | Same; a GitHub hook additionally offers the maintainer Check retry             |
| GitHub unavailable                      | No effect                                                                                            | Source reads, permission checks, posting, and projection may fail closed       |

`HookRedeliveryReconciler` compares recent GitHub App deliveries with stored
run metadata. It requests redelivery for missing eligible deliveries and for
the closed set of explicitly retryable delivery-stage failures. The current
set contains `daemon_offline`, `rejected:draining`, and
`rejected:not_holder`; each is emitted before durable daemon admission.
The daemon probes its durable hook receipt before duty and drain refusals, so
an earlier admission whose relay report was lost replays `accepted` instead of
entering this set. Retryable refusals are not cached as terminal daemon ACKs,
letting the same GUID re-enter admission after recovery.

Before recording a refusal, the relay re-sends the fire itself when the daemon
refused it only for now (`draining`, `not_holder`, `busy`, `queue_full`): at 1,
3, 8, 15, 30, 60, 120 and 240 s, re-reading the rule each time, so a fire that
arrives while its daemon drains reaches the agent's next holder. The sender
already has its 202 and never redelivers, so without this a plain webhook
refused during a restart or behind a full queue would be lost. None of these
refusals admitted anything, and the daemon does not cache them, so a re-sent
fire is admitted afresh and an earlier admission still replays. Once a configured
platform anchor send is attempted, a later drain gate reports nonretryable
`anchor_side_effect` even if the provider response was lost, because the
external effect is then ambiguous rather than proven absent.

A missing run is not proof of loss. The relay acknowledges GitHub before it
dispatches, so a relay that dies in between drops a delivery GitHub already
counts as delivered, and neither the HTTP status nor the delivery summary tells
that apart from an event the relay evaluated and deliberately fired nothing on.
Both are therefore redelivered, up to three times per GUID. That count is kept
in `HookDeliveryRecovery`, keyed by GUID and claimed atomically before each
request, because every redelivery reappears in GitHub's listing with a fresh
timestamp. A process-local count would restart on every Control Plane restart,
and a count read back from the listing would miss attempts older than the
window it walked. Rows are pruned once their last request is past twice the
look-back horizon, when no listed attempt for the GUID can be a candidate again.

Reconciliation does not retry an ambiguous dispatch, an agent/business
rejection, or any row that may already have produced an effect. Partial
`review_request_required` fanout is retried only when every observed sibling
proves that no agent or external review effect occurred.

A delivery summary names only the event, action and repository, so the candidate
set for one GUID is deliberately coarse — an `issue_comment` delivery lists both
comment-family sibling rows even though only one of them can own the thread. The
retryable claim therefore requires the landed runs to be a _subset_ of that
candidate set, each of them an active side-effect-free retry row; a landed run
from outside the set still blocks the whole request. A candidate that landed
nothing is the relay's own precise filtering — subject family, mention text,
labels, none of which the summary carries — which the redelivered payload
reproduces exactly, so it can be tolerated. That proof needs the candidate's
EFFECTIVE rule to be the one that filtered the original delivery, and the rule
is mutable even when the payload is not — an edit, a re-enable, an agent
rename, or a pause/resume can all change what compiles for it. Tolerance is
therefore restricted to candidates on the same agent as a landed run: the run
shows the agent was live and routing at ingestion, and family uniqueness plus
the per-row shape gate keep a sibling family from ever matching the event. Two
`lastModifiedAt` fences (hook row and agent — every user-facing edit moves
them) remain as defense in depth. Every other unlanded candidate — cross-agent
ones above all, whose pause and rename history the claim cannot reconstruct —
blocks the request, exactly as the pre-split exact-fanout rule did.

An admitted turn ended by a handover (`agent_handover`) is deliberately outside
that set, and the reason is a stage question rather than a wording one. Retry
eligibility is proof that the delivery never executed — the retryable predicate
requires no start barrier at all — while a handover proves only that no external
effect was reached. Redelivery could not act on it either way: it preserves the
delivery GUID, and the daemon's own durable receipt for that GUID replays the
recorded outcome instead of rerunning the model. Admitting this class would
therefore mean separating "never executed" from "executed with no external
effect" and giving the daemon a receipt it is allowed to discard — both of which
weaken the exactly-once guarantee that predicate exists to provide. Until then
the recovery for a handover is an explicit request: the Check's `Request review`
action or a fresh mention, each of which is a new delivery under live
maintainer authorization.

Cron has a different availability boundary: a daemon-local schedule can fire
without the relay, while a webhook always requires a public ingress process.

### Pausing a hook that cannot start

Some run failures come from outside the delivery, so every later delivery fails
the same way until someone acts: the agent's session could not start
(`session_start_failed`), its sandbox could not be prepared
(`sandbox_mount_unavailable`), the organization reached its monthly session
limit (`session_limit_reached`), or the agent's model provider must be signed in
again or has no quota left (`provider_auth_required`,
`provider_quota_exhausted`). A busy hook would otherwise record a failed run, and
a review hook a failed Check, for every delivery for as long as nobody looks.

When the daemon reports one of these failures, the Control Plane reads the
hook's streak: the failed runs with that reason started after the latest closed
run with any other outcome. A run still open neither counts nor breaks it; a
success or a failure with another reason ends it. The hook is paused once the
streak holds at least 10 runs and its first run started at least 24 hours ago.
Both conditions are needed. A busy repository can produce ten failures within a
minute of an outage that clears on its own, and a pause that nobody notices
costs more than another day of failures.

A pause stores `pausedReason` and `pausedAt` on the hook and leaves `enabled`
alone. The rule leaves the relay pool the way a paused agent's does, so a
delivery that arrives while the hook is paused is not dispatched and records no
run, and the redelivery reconciler does not treat it as lost. A general
webhook's sender gets the 404 an unknown URL gets. A run already admitted
finishes normally. The console shows the reason on the hook's row with
Resume for anyone who may edit the agent, and `POST /hooks/{id}/resume` clears
the pause and returns the rule to the pool. Editing the hook does not resume
it. A resume, by hand or automatic, is stored as `resumedAt` and starts the
hook over. Runs started before it never count toward a later pause, so a run
admitted before the resume that fails afterwards cannot pause the hook again.
The reconciler does not request deliveries made before it either; within its
24-hour look-back, those fell inside the pause or the failing streak that led
to it.

Two causes clear on their own, checked every ten minutes. A
`session_limit_reached` pause ends when a new UTC month starts. A
`provider_quota_exhausted` pause on a Cloud placement that began while the
organization could not start Cloud compute is stored as `out_of_credits`, and
ends once the organization may start Cloud compute again. Every other pause
waits for Resume. `daemon_offline` and the other delivery-stage failures never
count toward a pause; they follow the retry rules above.

## Security Checklist

- Capability tokens have at least 128 bits of entropy.
- Unknown tokens and invalid optional HMAC signatures are indistinguishable.
- GitHub signature verification is mandatory before matching or doorbells.
- Repository matching uses numeric IDs.
- Installation membership comes from CP-owned records.
- Bot senders never trigger GitHub hooks, except for the listed lifecycle,
  deployment, release and filtered-label exceptions. Another bot's PR revision
  (a dependency update, say) fires only when that bot is on the repository's
  Trusted Users list and the PR author passes too; otherwise it publishes the
  manual-request Check, so a maintainer can start the review.
- Issue/PR actors pass live repository-role checks; payload associations never authorize.
- External Issues and pull requests require an explicit maintainer request.
- Event bodies remain relay-to-daemon only.
- Logs contain identifiers and outcomes, never payload text or secrets.
- `HookSecret` is absent from normal hook queries and DTOs.
- App private-key material remains in the CP trust domain.
- The GitHub webhook secret remains in the relay trust domain.
- Purpose-bound poster and review tokens never enter the agent environment.
- Ordinary replies have one writer.
- Formal reviews require action-time authorization and exact revision fences.

## Unsupported Capabilities

The implementation does not provide:

- synchronous webhook responses containing agent output;
- arbitrary payload transformation or filter programs;
- structured Bitbucket event semantics;
- per-repository webhook registration managed by AgentConnect;
- excluding repositories from an installation row — remove them from the App
  installation instead;
- installation-wide rows on GitLab or Gitea;
- daemon polling as an alternative public ingress;
- queueing arbitrary generic deliveries while a daemon is offline;
- automatic replay of ambiguous dispatches;
- creating, renaming, or deleting the GitHub teams that back the team-mention
  form — an organization owns those, and the App requests no organization
  permissions;
- a required review gate mode — an organization requires the review Check in
  its own ruleset;
- commit-status reporting; or
- per-organization custom GitHub Apps or GitHub Enterprise Server support.

These omissions are explicit compatibility and trust-boundary constraints, not
hidden fallbacks.
