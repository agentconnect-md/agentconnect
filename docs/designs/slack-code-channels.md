# Slack native reports and code channels

## Reports

Slack sessions expose `presentSlackReport` for substantial findings and comparisons. An optional
summary places up to six short facts in native Layout blocks, with up to three columns per row.
Slack stacks them on mobile; older clients receive ordinary section blocks in the same order.
Sections use native collapsible Container blocks; tables use Data Table blocks with pagination
and numeric sorting. Ordinary replies retain Markdown, including Markdown tables.
Summary items and sections accept Slack mrkdwn, while table strings are plain text. The tool validates
row widths and message limits before posting. Reports use the current turn's physical
delivery thread and the configured agent identity and attribution.
They carry finalized authorship with the live turn's hop count and enter the normal
outbound transcript. A headless or ended turn cannot publish through this surface.
The agent chooses this format when parallel facts, expandable details or sortable rows help the reader;
the user does not need to name the tool or request a particular format.

The shared `readCanvas` tool reads the complete Markdown body through `canvases.getContent`,
alongside file metadata and fresh heading anchors for edits. A failed content read is reported
as a failure; an empty canvas has an empty Markdown body. It requires the existing
`canvases:read` and `files:read` grants.

## Code channels

The app manifest enables `features.code_channels.enabled` and requests
`code_channels:manage`. Existing installations need their manifest refreshed and the
app reauthorized before code channel management works. Socket Mode and HTTP delivery
use the existing message subscriptions; no new public callback is required.

A code channel is recognized from the provider's conversation metadata reporting
`properties.record_channel.record_type == "agent_channel"`. Assigned bot IDs come
from `properties.agent_session.encoded_agent_bot_user_ids`. Each host caches that
provider answer for one minute. Discovery is best effort: lookup failures preserve the
existing coordinates and allow ordinary message admission to continue. Relay API calls
have a short timeout, no automatic retries, and fail immediately on rate limiting.

The canonical thread coordinate of a code channel is its channel ID. Every message in
that channel therefore reaches the same active channel session. Ingress also preserves
an actual thread reply's parent as `replyThread`: reply bodies, streams and file shares
return there, while a top-level request receives a top-level response. Native status,
renames and views remain channel-scoped and omit `thread_ts`. Native Stop without a
thread timestamp addresses the same channel coordinate on both ingress transports.
History reads use channel history. A root post the agent makes in a code channel, such as
its wrap-up, belongs to that same session: the gateway's `roomThread` names the channel as
the post's thread, so the post is recorded there and seeds no second session.

The console groups these conversations under Code channels, below direct messages and collapsed by default,
without per-row trigger or session-mode controls. Membership snapshots carry the
provider's classification and exclude archived channels; archive events refresh that
snapshot so completed sessions disappear from the list.

Archiving ends the channel session. The agent's archive first marks the session
`closed` (Slack's _Done_), then archives with the optional summary. When a person
archives the channel instead, `channel_archive` / `group_archive` arrive on either
transport at the channel coordinate: all sessions and delegated tasks sharing the
channel are cancelled. The agent's own archive raises the same events, which cancel every
session sharing the channel except the one whose turn archived it: that turn ends by
itself once its wrap-up is posted. Either archive also closes the coordinator task the channel
holds (below). The relay forwards an archive as a Stop marked `archived`, because a
native Stop without a thread timestamp reaches the same channel coordinate. Native Stop
keeps its existing displayed-owner behavior on Socket Mode and closes no task. An
archive of a channel the provider reports is not a code channel is ignored. A turn waiting on an approval shows the session as `suspended` (_Needs
attention_) until the last request settles, as in ordinary threads.

An assigned bot is an implicit recipient of human messages in its code channel. This
does not count as an explicit mention: session mute still applies, other explicit
mentions take precedence, and the conversation's Off fence remains authoritative.
Other bots do not acquire implicit activation from this field.

An agent whose conversations start Off would be fenced out of every channel it creates,
since each has a new id. A channel made by `createSlackCodeChannel` therefore opens to the
agent that made it as part of creation, where the originating conversation is itself
enabled, and its first message waits for that instead of being refused
([resource-visibility.md](resource-visibility.md) §14.10). A person's Off on the channel
still stands. On a bot several agents share, the agent that made the channel is its owner
whether or not it is gated, so requests there reach it and not the bot's default agent.

## Coordinator tasks

In an Auto conversation ([auto-session-mode.md](auto-session-mode.md) §6.8), a task the
coordinator opens with `delegateTask` for a message works in the message's thread, as on every
platform. It moves into a code channel only when it makes one for its work with
`createSlackCodeChannel`, under the tool's own rules below; the coordinator never asks for one.

- The task keeps its session, and holds the channel coordinate as one more thread beside the
  message's thread. A message in the channel reaches the task and is answered there; the
  message's thread is still answered in place. The task's own reply says where it moved.
- Slack's copy of the request reaches the task through the channel, never a second session. A
  code channel message that arrives while the channel is still being attached waits for it,
  at most 30 seconds.
- A code channel has no root, so under Auto it never runs a coordinator of its own: every
  message there keys on the channel session, the task's while one holds it. A code channel
  made outside a task, or whose task has closed, stays an ordinary channel session.
- A message the coordinator hands the task later moves into the channel, and its thread gets
  a link.
- At the end of each run in the channel the task reports to its coordinator with the run's final
  output and its summary after it, and the coordinator may relay it in the message's thread.
- Archiving the channel closes the task. So do 7 idle days, and its coordinator's
  conversation leaving Auto.
- A thread session adopted on a switch into Auto holds no channel it makes: that channel gets
  its own session, as outside a task.

## Agent tools

The platform-owned session tool registry exposes four tools only to Slack sessions:

- `presentSlackReport`: publish parallel summary facts, collapsible sections and a paginated table here.
- `createSlackCodeChannel`: create a task channel linked to the current live triggering
  message. Slack matches origin privacy and invites its author. An origin-derived
  idempotency key prevents duplicate channels when a call is retried. Creation inside
  an existing code channel returns that channel without creating another one, including
  when the copied origin request arrives under a new message timestamp. A scheduled run
  anchored to a channel may use its own anchor post as the origin, and then names who joins
  (`invite`) and what to do there (`task`). The anchor's author is the bot, so Slack adds
  nobody and its copy of the post starts nothing: the daemon invites the people named and
  starts the task there as it starts a fire, with a post of the task and a turn of the same
  schedule's, read as the same recorded person. That turn is keyed on the channel, so it is
  the session a reply there reaches. It reports no run: the schedule's run closes when the
  anchor turn ends. A channel nobody could be added to is archived rather than left without
  an owner, and one that could not be archived is named in the refusal. Each fire makes at most one channel, keyed on its anchor, and a retried creation
  starts the task once.
- `setSlackCodeView`: publish a unified diff, self-contained HTML preview, PR tab, or
  existing Canvas or Slack List with comment access, using `type: canvas` with `canvasId`
  and `viewKey`, or `type: list` with `listId`. Attaching checks both conversation and
  document write authority. HTML and Canvas keys are stable upsert identities; content is
  bounded by UTF-8 bytes. A PR tab is Slack's `pull_request` view, keyed `owner/repo#number`
  unless the agent names a key. Slack shows only GitHub PRs natively and is still enabling
  the view per workspace, so when it answers `unsupported_pr_host` or `invalid_view_type`
  the tab is published as a Block Kit view linking the PR instead, under the same key and
  labelled with its number unless the agent names it. Any other refusal is reported as it
  is, with no substitute tab.
- `manageSlackCodeChannel`: replace up to three informational context links, set the
  channel's PR status, list/remove tabs, read an attached Canvas with `action: getCanvas`
  and `canvasId`, or archive a completed task with an optional existing summary message.
  Canvas reads return Markdown, comment threads,
  quoted text, replies and truncation flags from Slack; `includeResolved` defaults to false.
  Reads use the tool's existing conversation authorization and channel ownership checks.

View discovery combines Slack's `views` and `session_views` response fields. Canvas content
and comments are read only on an explicit tool call, without adding turn-start context or
changing the agent's standing guidance.

The native context bar reserves two items for session controls: model and effort
together, then current context usage such as `42k/200k`. These use monochrome code
and terminal icons. Unknown capacity is omitted; cumulative token totals are never
used as context usage. The controls update independently of the optional message
header, including after settings change while idle. Clicking either opens the
existing settings modal, where output mode remains configurable.

Informational items use native monochrome icons (a branch for repositories). PR
checks use `◷`, `✓`, or `✕` for pending, all passing, or failed checks on the current
head. The agent supplies observed check status through the context tool; this is not
a background CI polling service. Unknown or absent checks have no pass indicator.
The connection serializes context replacements and preserves the session controls
when informational links change, and links when model or usage changes.

The channel's PR status (`code_channel.pr_status`) is the rollup Slack shows on the
channel's sidebar icon, header and browser: `draft`, `open` (ready for review), `blocked`
(changes requested, failing checks or conflicts), `merged` or `closed`, the first of
blocked, open, draft, merged and closed across the channel's PRs. Slack never changes it.
The agent sets it with `action: prStatus` when it opens a PR and as the PR's state changes;
`none` clears it. Like check status, it is what the agent observed, not a polled value. The
write sends only that field, so the context bar is untouched.

Context-bar action keys are delivered as slash-command payloads. Socket Mode routes
them to Bolt command listeners; HTTP apps set `features.code_channels.slash_command_url`
to the existing signed `/slack/interactions` endpoint. Both verify code-channel
ownership and resolve the channel-wide session before opening the modal. Subsequent
settings changes retain the existing actor and session authorization checks.

Tools use the session's own bot connection and the existing place write rule. Creating
something new requires an eligible human asker. The one exception is a code channel a
scheduled run no person is behind makes from its own anchor, because the people it invites
own it. The write rule reads the anchor from the live turn, not from the tool, and needs it
in the session's own conversation, on the agent's own bot, not shared with another
organization; at least one person invited; every one of them a full member of the workspace;
and, unless the anchor is confirmed public, a member of the anchor conversation, since Slack
keeps its privacy. A schedule that records a person passes the same checks and is then judged
as that person. A message folded into the turn removes the anchor. Cross-channel view/context/archive
writes require that every asker may access the target, and the provider must report
that this bot owns it. Tools never accept a privacy override or an arbitrary origin.

Requested coding work with multiple steps uses a code channel unless the user asks
to stay in the original conversation or the task needs earlier discussion that the
originating message does not contain; quick answers stay in place. This platform
workflow takes precedence over delegating the same work to a background task.
Creation leaves the current runtime turn in its original conversation. Slack brings
the originating request into the new channel, whose session continues the task: the
channel's own, or the task's own where a coordinator's task made it (Coordinator tasks). The
original turn links the channel and ends without repeating the work or requiring
the user to repeat the request. No additional transcript history is copied. Work
that needs the existing context, or cannot create a channel, is handled as it would be
without a code channel: by a delegated task, or in the conversation itself where only an
Auto conversation's coordinator delegates ([auto-session-mode.md](auto-session-mode.md) §5.1).

Channel discovery supplies standing context identifying an existing code channel.
The agent continues work there, maintains repository/branch/PR context items, and
publishes PR views when opened and useful HTML previews.
The agent does not auto-archive a channel at the end of a turn.
Views cover diffs, HTML and PR links, plus the Plan and Tasks tabs below. Arbitrary
interactive Block Kit views and runtime-registered slash commands are follow-up
capabilities.

### Tasks

The daemon maintains one `Tasks` Block Kit view (`agentconnect-tasks`) for the channel's
session, or, in a channel a coordinator's task holds (Coordinator tasks), for the task's
session, which the task index names as the channel's holder since no session is keyed on it.
It reads the same parent-scoped task ledger and runtime background-task snapshot
as the console's Tasks panel: Tasks, Follow-ups, Subagents and Commands. Ordinary foreground
tool calls remain in the response's work steps. Unreported runtime tasks are shown as
unavailable, not as evidence that no background work exists.

Open work stays visible; finished work shares a collapsed container. Waiting follow-ups and
threaded tasks remain open, matching the console. Running work refreshes every five seconds,
including after the main response ends; waiting work refreshes every twenty seconds. Idle
views stop polling once all work has finished and refresh again on the next turn. Channel
archive and connection shutdown cancel pending updates. Every read checks the channel owner,
session binding and conversation access, and masks configured secrets before rendering.

The view shows a bounded snapshot and links to the console for further history and task
controls. Runtime subagents and commands stay read-only, as in the console: reporting a task
does not imply an individual cancellation API. No agent tool call is needed to publish tasks.

### Plan

The Plan tab is written by the daemon, not by a tool. In a code channel this bot owns,
each ACP `plan` update is rendered as a markdown checklist and kept in a canvas
attached as view `plan` with comment access: the team can read and comment, and only
the agent edits. The first update creates and attaches the canvas; later updates
replace its content through `agents.conversations.setCanvasContent`, which rewrites
only changed sections so comments on unchanged steps survive. Updates that arrive
during a write collapse into the newest one. After a restart the canvas is found again
through `agents.conversations.listViews`. The in-conversation plan message is
unchanged.

### Automatic task diffs

The daemon maintains the Code view for a task with isolated, assigned Git repositories.
Each repository's session checkout is cut from `origin/<branch>`, and every read compares the
working tree with the merge base of that ref and HEAD (`git diff --merge-base`), the comparison
a pull request makes. Commits made during the task remain in the diff, alongside staged,
unstaged and untracked files; ignored files are excluded. Rebasing onto or merging the base
branch adds nothing that landed there, and a task that takes a Code channel long after it
opened brings no older start with it. The view's base label names the branch.

A repository with no `origin/<branch>` ref falls back to a session-scoped Git ref pinned at its
clean HEAD before the session's first runtime prompt; later turns and daemon restarts reuse it.
Such a repository is not adopted without a saved baseline, and a dirty initial checkout is
refused; it is left out of the diff, and a session left with no repository retains its existing
output path without a recurring error message. Reads use the session's execution-plane Git
runner and never change its working tree or index. Other directories and shared checkouts are
not scanned.

Of the repositories the agent clones itself, the diff takes only an authorized one cloned on
demand into the session's clone directory
([multi-repository-workspaces.md](multi-repository-workspaces.md) decision 20). Every read looks
there for `<owner>/<repo>` clones of a row or granted account the session was not handed: a real
clone, not a link, whose checkout has written its index, since a clone still checking out would
read as every file deleted. Each compares with the merge base of its remote's default branch
(`origin/HEAD`), so one made mid-turn joins at the next sample. It never takes a saved baseline;
one without a default-branch ref stays out until a later read finds it. A diff covering several
repositories puts each one's files under its name. The turn's context names the repositories the
diff covers and the base of each, and whether on-demand clones join it.

One serialized publisher samples the workspace every five seconds while the turn runs and
flushes once at settlement. Unchanged content is deduplicated, secrets are masked, and oversized
patches are refused instead of displayed as complete. Reverting all changes removes the stale
Code view. Stop discards in-flight read results and cancels queued publications before the turn
releases its connection; an HTTP request already accepted by Slack cannot be recalled.

Only the current owned Code channel is eligible. The registered session's live-turn and
conversation-write authorization is checked before opening the workspace and before every
publication. A turn delivered in a channel a task holds writes there as its own conversation, so a
wake no person started, such as a pull request's feedback, publishes as a person's turn does. A
refusal or synchronization failure stops updates for the turn and produces a visible reason, and
the daemon log records the refusal behind it, which the channel is not shown; the same reason in later turns is not repeated until the diff publishes again
(the record is in memory, so a daemon restart reports it once more). Moving output into the
platform does not authorize a previously refused send.
The runtime is told when the platform owns its diff; it retains the HTML/PR tools and manual
diff publication for separately authorized work outside automatic synchronization.

All message content, API egress and ACP execution stay on the daemon/relay data plane.
The Control Plane continues to hold control metadata only.

## API references

- [Slack Code](https://docs.slack.dev/ai/slack-code/)
- [Code channel properties](https://docs.slack.dev/ai/slack-code/code-channel-properties/)
- [Container block](https://docs.slack.dev/reference/block-kit/blocks/container-block/)
- [Layout block](https://docs.slack.dev/reference/block-kit/blocks/layout-block/)
- [Data Table block](https://docs.slack.dev/reference/block-kit/blocks/data-table-block/)
- [Canvas content](https://docs.slack.dev/reference/methods/canvases.getContent/)
- [Code channel Canvas content and comments](https://docs.slack.dev/reference/methods/agents.conversations.getCanvas/)
- [Code channel views](https://docs.slack.dev/reference/methods/agents.conversations.setView/)
