# Product conventions

This document records user-facing product behavior that implementations must preserve.
Architecture and protocol details belong in [`designs/`](designs/); this document is
the source of truth for cross-cutting product conventions.

## Webchat reply boundaries

Each agent message shown as a separate block while streaming remains a separate block
in conversation history. A page backed by transcript rows draws a turn's work from its
rows as they are saved, mid-turn too, and streams only the reply text until that text
is saved; saving a prompt alone must not hide an unfinished reply. Once every stream
lane of a turn has finished, the next transcript read retires whatever live copy the
rows do not hold, text the turn never posted included, so the page matches a reload
without one ([webchat-transcript-refresh.md](designs/webchat-transcript-refresh.md)).

## Legacy webchat connection retries

Before a message reaches the socket, a failed legacy webchat connection retries up to
six times with delays of 0.5, 1, 2, 4, 4, and 4 seconds. The message keeps its identity
and appears once. Explicit API refusals are not retried. Stop cancels an unsent message
and its pending retries; leaving the console also cancels them. Messages already sent
continue through the existing acknowledgement and stream-recovery path.

## User-facing language

User-facing UI copy must describe concepts, actions, and outcomes that matter to the
user, not AgentConnect's internal architecture. Internal component names such as `CP`,
`Control Plane`, and `Relay` must not appear in labels, help text, settings descriptions,
empty states, toasts, or error messages. Rewrite the copy around what the user can do or
needs to know; if an implementation detail does not change either, omit it. Technical
component names belong in logs, developer tooling, and architecture documentation.

Visibility controls use audience language: show **Everyone** for the internal `org`
value, never **Org** or "org-visible". Keep **Organization** only when the copy is
actually about organization management, membership, or ownership.

A conversation held in the console itself is a **Chat** (对话 in Chinese), on the Agent page,
in Session lists, and everywhere else it is named. Never show **Playground** or **Webchat**:
those remain as identifiers in code, on the wire, and in the design documents.

## Confirmations

The console asks before a change only when the person cannot undo it themselves:
deleting, removing someone (yourself included), merging, posting or running what an
agent drafted or proposed, ending a follow-up, replacing a set of rules. It asks in its
standard confirmation dialog, stacked over whatever is open: the question as the title,
one sentence on what follows, Cancel, and the bare verb. A change the person can put
back applies at once — restoring an earlier revision, returning tools to Full access,
taking a bot out of a chat it can be added back to. Nothing asks inline: no button that
arms on its first press, no strip that opens under a row, no browser `confirm()`. Each
of those leaves two buttons for one decision on the page, and none reads like the rest
of the console.

## Team visibility always has an audience

Every Agent, Daemon, scheduled task, MCP provider, skill source, and Decision set to
**Selected** has at least one current organization member who can see it. The
selected-member list records explicit sharing. Organization Owners can also view,
edit, and re-share every resource in their organization; creation attribution
alone grants no access. Sharing controls must state the Owner exception on desktop and
mobile, and read-only access summaries include Owners alongside selected members.
Removing an Owner from the selection does not revoke their role-based access.

The Console must not add Owners to `sharedWith` merely to display this access:
explicit sharing also supplies the audience for gated DM defaults and approval
notification routing. Session audiences remain independent of the Owner exception.

The server intersects selected IDs with current organization membership and must
reject a change to **Selected** when no current member remains. This is a
transaction-time invariant, not merely a disabled Console control: a stale page
or a concurrent membership removal must not commit a resource that nobody can
reach. The Console initially selects the current user for convenience, but they
may be replaced after another member is selected. Removing an organization member
prunes them from every Selected audience and adds a deterministic current
organization owner only where the audience would otherwise become empty.

An Agent's sharing also gives each person a role, **Can edit** or **Can chat**, and
**Everyone** has one too. Can chat means the person sees the agent and talks to it but
changes neither its configuration nor its sharing, and cannot create or change its scheduled
tasks or hooks, in the console or from chat. A person named Can edit can edit even
when Everyone can only chat. Owners can always edit.

This convention governs human Console access only. The independently configured
agent-to-agent inbound and outbound policies may intentionally use **Selected**
with an empty peer list to deny peer discovery or calls.

## Reconnecting a daemon

An organization Owner or the daemon's creator who still has edit permission may
obtain a replacement connection credential, even when the original machine is
offline or its credential is lost. Other editors cannot do so. Reconnect uses
the same server-projected permission on desktop and mobile. Creation attribution
never overrides current membership, sharing, or the read-only Viewer role.
When no creator is recorded, an organization Owner handles recovery.

## Approving a daemon

New self-hosted daemons need an organization Owner's approval, including machines
created by an Owner. Approval is separate from online/offline status. Before
approval, the machine can connect, report health and installed runtimes, and use
the authorized maintenance and reconnect flows. It cannot run organization agents,
including a creator's private Console agents, or receive their data or credentials.
Independent local CLI use is unaffected.

Owners review **Created by**, **Host**, and **Status** from Infra before approving.
Pending daemons show **Pending approval** and an Owner-only **Review** action.
Approval, revocation and reapproval use the same permissions on desktop and mobile;
ordinary editing permissions do not change. There is no global rollout banner or
claim that Owners have been notified.

Existing daemon records, including offline machines, are approved once by the
schema migration. Their valid keys keep working. New records default to pending.
Reconnect and replacement credentials preserve the current approval state; a
revoked daemon needs an Owner's approval again. Revocation stops new organization
authorizations and withdraws managed access within its authority lifetimes; it
cannot recall data or credentials already received by the machine. Verified
managed pool identities do not require an Owner to approve each replacement Pod.

## Phone notifications

A phone signed in to an account hears only about that member's own web chats turning unread
("‹agent› replied") and approvals routed to them ("‹agent› needs your approval"), and only for a
session the member may open: a private chat's approval reaches its owner or nobody, never an Owner by
override. Each conversation shows at most one notification, which goes away when the member reads or
answers it anywhere. A push names the agent and, unless the organization hides titles, the
conversation title; never a message, tool call or what an approval asks. Notifications work only
while the deployment has push configured; otherwise the app keeps its own local notices.
([mobile-push.md](designs/mobile-push.md))

## Devices

Each install of the AgentConnect app a member signs in with is one device, listed under
**Profile → Devices** with the organizations it is signed in to, which of them are view only, and
where push is on. A phone added with **Add device** always gets full access; view only comes
from signing in with the browser. Signing a device out of one organization, or out of everywhere,
always asks first and takes effect at once: its tokens stop working, its push stops, and one last
silent push takes that organization's notifications off the phone. A device signed in
with the browser can switch to the member's other organizations without asking again, and the
consent page says so before the member approves. Other apps the member authorized (claude.ai,
Claude Code, the VS Code extension) are listed under **Connected apps**, which appears only while
there is one, each with **Disconnect**.
([mobile-devices-qr-login.md](designs/mobile-devices-qr-login.md))

## Who an agent answers in chat

An agent's sharing sets who it answers in a conversation it is turned on in, under **In chat**:

- **Everyone in the conversation** (the default): anyone who can post there, as the
  conversation's trigger allows.
- **Only people with access**: only the people the agent's sharing gives access to, whether they
  can edit it or only chat with it, recognized by the chat account they linked under Sign-in
  methods in their console Profile. This holds in every
  conversation on every platform: channels, group chats and direct messages, whether or not the
  organization syncs that platform's permissions.

The conversation's trigger still decides where and when the agent answers: an Off conversation
stays silent and a Mention one still needs the mention. The setting only narrows who.

Under **Only people with access**, a message from anyone else starts no turn, joins no running
turn, runs no `!` command, and answers none of the agent's cards. When it addressed the agent, by
mentioning its bot or in a direct message, the person is told once for that message, privately
where the platform has a message only they see (Slack, Google Chat, Mattermost) and otherwise
where the reply would have gone; a direct message is answered in it:

| Why                                                                                                           | They are told                                                                                                                                                                    |
| ------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Their linked account has no access to the agent                                                               | "You don’t have access to this agent."                                                                                                                                           |
| Their chat account is linked to no console account                                                            | The same, then that if they have been given access they should link the account under Sign-in methods in their console Profile and try again, and otherwise ask an Agent editor. |
| Who they are cannot be checked (the Control Plane is out of reach, or the platform does not say who they are) | That who they are can't be checked right now, so the agent can't answer them here, and to try again in a moment.                                                                 |

A message that did not address the agent, such as an unmentioned message in a conversation set to
All or a reply in one of its threads, gets no answer at all. Another bot's message is refused
unless an AgentConnect agent verifiably wrote it. Such a message does not interrupt or redirect a
turn the agent is already running: its answer is not thrown away for it, and the turn is not
re-prompted with it. The message still stays in the conversation, as every message does, so a
later turn the agent runs for someone with access may read it as part of the conversation's
history. Archiving a channel still stops the agent's work there, whoever archives it.

The setting does not govern what no one's chat message starts: messages from other AgentConnect
agents, which follow the agents' call policy; the console, webchat and the chat API, where the
console already decides who may talk; schedules, hooks, reminders and tasks' own reports; and
Email, which keeps its own setting for who may write ("Mail from anyone").

## What people can do in chat

People choose how they use the product, and no choice may make it harder to use than it
must be. The product serves the experience first, and applies console permissions only where
it can tell who someone is.

Each agent has one setting, **What people can do in chat**. Each level includes the one
before it:

| Level                                                   | People in a conversation may                                                                                                                                       |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Talk to the agent**                                   | Talk to the agent. A tool call that needs approval goes to the agent's editors, in the console or, where the platform supports it, in their own direct messages.   |
| **Talk and approve tool calls** (a new agent's default) | Also answer a tool call that the agent's permission policy asks about: allow it once, always allow that tool, or deny it.                                          |
| **Talk, approve and change settings**                   | Also change the agent's runtime settings from chat: model, effort, permission mode and fast mode, and have the agent create, change or delete its scheduled tasks. |

Who counts as "people" depends on whether the product can tell who someone is:

- **A platform whose permissions are synced with the console** (Slack, Feishu/Lark, Telegram, Discord, Google Chat, Microsoft Teams or Mattermost with the
  organization's session access sync on): only people whose console permissions allow the
  action, that is, the agent's editors, recognized by the account they linked under Sign-in
  methods in their console Profile: their Slack account in the app's workspace, or their
  Feishu/Lark account in the app's region, or their Telegram, Discord, Google, Microsoft or
  Mattermost account. Anyone else, a guest or an editor who has not linked
  included, is refused privately where the platform can say so (WeCom cannot: it says the refusal
  once per card in the card's conversation), and the card stays as it is. A refused approval says only an
  Agent editor can answer it, and someone linked to no console account is told how to link one;
  it gives no console link, since the console shows that conversation only to the same people. A
  refused settings change also says where in the console an editor changes them, and tells
  someone linked to no console account how to link one. Where people may approve tool calls, a
  permission request's card also goes to an Agent editor in a direct message unless the person
  who asked is one, so a request never waits on a conversation with no editor in it; the first
  answer decides. Today that direct message is sent through the agent's Slack integration: on
  other platforms, an agent without one leaves the request to an editor in the conversation or in the
  console. When who someone is cannot be checked, because the Control Plane cannot
  be reached, the agent has more than 200 editors, or a Feishu/Lark click does not say who made
  it, the action is refused, and a refused approval says to try again in a moment. Switching the
  sync changes who may act from then on; settings already changed from chat stay.
- **A platform without that sync**: anyone who can talk to the agent in that conversation.
- **An agent set to answer only people with access** ("Who an agent answers in chat"), on every
  platform, synced or not, people are recognized and refused exactly as on a synced platform.
  Talking to it, stopping it, its output control, answers to its questions, proposal answers and
  capability declines are taken from anyone with access, whether they can edit it or only chat
  with it. Its approvals, settings changes and schedule changes are taken only from its editors.
- **A meeting** follows the same setting for what the agent is set to ask about. An answer or an action that waits only
  because somebody from outside is in the call is not governed by it: any member may approve it ("The agent in a meeting").
- **Webchat** always knows who someone is: the agent's editors, and at the second and third
  levels also the conversation's owner, even one whose role only lets them view. The owner
  answers the conversation's approvals in the conversation, each at the agent turn that asked
  it, and a task's in that task's own thread, or among the pending requests above the composer
  while its thread is not open. In a conversation with several agents, each agent's requests
  are read and answered under that agent's rules, and each card names the agent that asks.
  Anyone else who tries to change a setting there is told, on
  their own screen only, who may. A conversation started through the agent's chat API belongs
  to the API key's owner.

The agent's scheduled tasks, the console's Schedules, are settings in this sense, with more rules.
Only a person's own message can have the agent change one, so a turn no person is behind,
such as a schedule's run, a hook, another agent's message or a task's report, changes none, and
every person whose message the turn answers must be allowed. Where the product can tell who someone
is, on a synced platform and in webchat, each such person must also be able to edit the agent, to
create a scheduled task as to change one, and changing or deleting an existing scheduled task also
needs the console's own permission to edit it, so one shared with Selected people changes only for
them. A refused change says who may change scheduled tasks and that
they can in the console's Schedules, and tells someone linked to no console account how to link one.
Below the third level the agent only lists its scheduled tasks, and tells people to change them in
the console.

At every level the agent lists, changes and deletes only the scheduled tasks the person it acts for
may see in the console: those set to Everyone, those set to Selected that name them, and all of them
for an organization owner. That person is the one the turn reads as, as "Reading other
conversations" names them, so a schedule's own run acts for whoever last edited it. A turn that
reads as no console user, such as one from someone who linked no console account, an outsider, or a
turn no person is behind, sees only those set to Everyone, and so changes only those. A conversation
shared with another organization is shown none. Naming one the person may not see is answered as if
the agent had no such task, so its existence is not revealed.

Every level keeps these rules:

- The setting never opens what a conversation keeps closed. A conversation switched off, or
  admitted per message by a Decision, stays closed, and a bot never answers. A closed
  conversation gets what the first level gives it, and a card posted before it closed decides
  nothing.
- In a conversation shared with another organization, an approval goes to an internal member
  instead, as an assistant-mode draft does: where people may approve tool calls, the person who
  asked, in their own direct message, when they are a full member of the installing workspace;
  otherwise the agent's editors. Where permissions are synced it goes to an Agent editor's
  direct message, the person who asked first when they are one.
- Slack, Telegram, Discord, Feishu/Lark, Google Chat and Mattermost post the approval card in the
  conversation the request came from: in its thread, its Telegram topic or reply chain, or at
  its top level when it is one long conversation. The card offers the runtime's own choices,
  "always allow" included where offered; a list longer than any card can show is declined with a
  notice, and nothing is allowed. Where no card is posted, the conversation gets a notice and the
  approval is answered in the console. QQ has no approval card, because its message buttons need
  a grant from QQ that a bot cannot count on: its conversation gets the notice, in a group only
  while QQ still allows a reply beside the answer, and its approvals are answered in the console.
- The first answer from any surface decides, and the request is rewritten to say who answered
  and how.
- A refusal names who can answer instead, or where to go. A refused click or tap is told only to
  the person who made it, and leaves the card as everyone else sees it: on Slack and Discord in a
  message only they see, on Telegram in an alert on the tap, on Feishu/Lark in a toast on the
  click, on Google Chat in a private message, and on Mattermost in an ephemeral message only they see.
- The setting does not change the agent's permission policy. Which tool calls need approval is
  set by the agent's permission mode in the console and, for a Claude Code agent whose workspace
  is a Git repository, by that repository's `allow`, `ask` and `deny` rules ("A repository's
  Claude Code rules"). A call the repository allows is not asked about, though an edit under a
  folder the runtime protects, such as `.git` or `.claude`, still is. A call it lists under `ask`
  is asked about in every mode, including one that otherwise never asks, and `ask` wins over
  `allow`.

Three things are outside this setting:

- A proposal from an assistant-mode follow-up's check. Approving it is the same as asking the agent
  there, so whoever could ask there may approve it ("Assistant-mode proposals"); for an agent that
  answers only people with access, that is anyone with access, in either role.
- Stopping a turn, which follows the `!stop` sender rule. Stopping a delegated task is the
  decision of the conversation that delegated it ("Tasks"). An agent that answers only people with
  access takes a stop from anyone with access, in either role.
- Letting the bot join a public channel, which only a person behind the turn answers ("Joining a
  public channel").

Existing agents start where a new one does. An agent that had "Allow runtime changes in chat"
switched off, or never set, moves to the second level, and one that had it switched on moves to
the third. On a platform whose permissions are synced, both levels narrow who may act to the
agent's editors, as the rule above says. An agent that should take no answers from chat, such as
one in a public group, is set to the first level.

## Public platform app descriptions

Slack, Feishu/Lark, and Discord app or bot profiles use the fixed public description
`AI agent powered by AgentConnect.` They must never derive public profile copy from an
Agent description because that field is model context and may contain private operating
instructions.

## Planned daemon lifecycle status

A daemon reports `preparing` while it installs the target version and prepares its
sandbox image before stopping. The console keeps the daemon's actual connection status
and shows a separate `Preparing upgrade` badge; its agents remain online while it is
serving. Preparation during offline recovery must never imply that agents are online.
Once the daemon reports `restarting`, its active placed agents show `restarting` with
the paused-state color through drain and relaunch. An explicitly paused agent remains
`paused`. Operations without phase reports keep the generic `upgrading` or `restarting`
presentation. On success, failure, or expiry, the current connection status applies;
success still requires the new version to reach READY. A relaunch that has not
reconnected within the offline grace window reads as `offline`, not `restarting`, even
though its operation stays pending until the deadline. An upgrade still queued for the
daemon's next connection keeps its `upgrading` presentation.

## An unavailable agent is reported by its actual cause

A refusal must name the fault the user can act on. When a daemon owns an agent but the
agent's runtime would not start, the refusal says the agent could not start and carries
the one-line cause the daemon observed — it must not be reported as a missing or offline
daemon, which sends the user to look at infrastructure that answered correctly. "No live
daemon" is reserved for an agent that genuinely has no daemon serving it.

The cause shown to the user is bounded to one line and carries no absolute paths, so a
console reader learns what broke without learning the daemon's filesystem layout. The
full diagnostic stays in the daemon log.

A runtime that failed to start because its own installation is incomplete is repaired
and retried automatically before the agent is reported as unavailable at all.

When a runtime offers model selection but rejects an explicitly selected model, the
turn stops and reports the requested model with the runtime's detailed cause. It must
not silently run on a different model. Session metadata, usage, and reply attribution
prefer the concrete model reported during execution over a selector's `default` alias.

A runtime-reported terminal failure is a failed turn even when its prompt response says
`end_turn`. When the runtime explicitly offers a retry and no tool or answer has started,
the daemon retries once after five seconds within the same admitted task. A review keeps
its original review authority throughout that retry. A second failure, a failure after
work began, or a failure requiring user action is reported without another automatic attempt.
When a runtime reports an HTTP error without a response body, the failure notice
retains the status code instead of showing only that the body was empty.

## A failed turn answers the comment that started it

On a code host (GitHub, GitLab, Gitea, Azure DevOps), a turn started by a person's
comment — a comment, a mention, or a reply in a review thread — that ends in an error,
fails to start its session or runtime, or is stopped as stalled replies in that
comment's thread with one fixed sentence: "⚠️ This turn failed. The
cause is in the agent's session." The usual attribution footer follows it. The cause is
withheld because a code-host thread can be public; chat platforms, whose audience is the
conversation, show the cause in their failure notice.

A turn started by anything else (opening or updating a pull request, a label, a state
change, a check or workflow event) posts nothing when it fails: a review generation's
Check already reports the failure and offers `Request review`, and a comment per failed
generation would stay on the thread after a later run succeeds. A turn cancelled by a
person posts nothing either.

## A turn refused for lack of credit says what to do next

When a Cloud agent's turn is refused because the organization is out of credits
(`out_of_credits`, or `never_funded` when it never had any; [org-refusal-tag.md](designs/org-refusal-tag.md)), the notice says so
and offers two ways forward instead of the refuser's sentence: add credits, or run the
agent on the organization's own machine.

- **Webchat** shows the notice as a card. **Add credits** opens Billing and returns to the
  conversation once the credits land; someone who cannot buy credits is pointed to an
  Owner instead. **Move to your own machine** opens the agent's settings on its machine
  picker. It is shown to anyone who may edit the agent, and the card reads the
  organization's machines as it renders: the button is enabled only when a self-hosted
  daemon is connected, and is greyed out with a short reason otherwise, including while
  the machines cannot be read.
- **Chat apps** have no buttons, so the notice links one console page that shows the same
  card for that agent. Which fixes are open is decided there, for whoever opens the link,
  not by the chat message.

Only a daemon whose model credentials the key server issues reads the reason; elsewhere
the failure text is shown as written. Other refusal reasons keep the generic failure notice.

## Moving an agent from an unavailable daemon

A normal agent move is the safe default and uses a hard cutover. The current daemon
must first close admission, cancel already-admitted turns without waiting for a final
reply, and confirm that the old runtime authority has stopped. The Control Plane then
releases old session affinity and activates the new copy. Subsequent messages start a
fresh session on the target; no ACP session state is copied or replayed. When the
current daemon is offline, the agent Configuration page and placement editor must say
that safe move is unavailable and name the daemon the operator needs to bring online.
The target picker must not lead to a request that can only fail without explaining this
first.

Opening the member's coordinator after a move starts a new coordinator if the old
session cannot continue there, including after a return to its former machine.
Its conversation keeps its identity and its old history remains where it was written.
A session that can continue from a shared store stays current. A failed coordinator
open offers a retry and preserves an unsent message; it never silently opens an
ordinary chat instead.

A force reassign is disaster recovery, not another ordinary move mode. It becomes the
move's behavior only when the operator chooses an online, compatible target while the
current daemon is offline — there is no separate control to arm it. It bypasses only
confirmation from the source; target readiness, capacity, runtime, model, MCP, and
managed-skill compatibility remain mandatory. Before the operator commits, the editor
must say the move will force reassign, warn that two copies may process messages if the
source machine is in fact still running, and label the commit action as a force
reassign rather than a plain move.

Both paths preserve the Agent identity and its centrally managed settings. Neither
copies daemon-local workspace, transcripts, or attachments. Managed memory follows the
agent only when its home is the Control Plane (`memory.home: control-plane`); a
daemon-home tree stays in the source archive, and a move onto a group or the managed
pool is refused until the home is switched to the Control Plane (the only direction
that carries memory; forcing it back starts the agent empty). An agent placed on a
group or the pool always keeps managed memory in the Control Plane, because any member
may serve it, and so does an agent in assistant mode (see "Assistant-mode places"); any
other agent pinned to one daemon keeps the daemon default. An unplaced agent
has no tree to lose, so placing it on a group or the pool switches its home to the
Control Plane in the same write, without a migration. With the Control Plane home the
Memory tab reads the shared memory, a place's memory and the viewer's own, and an owner clears
a place's, from the Control Plane itself, so it works while no daemon is online; editing a
file still goes through the agent's daemon. Until a move to that home completes, the memory
is unavailable in the console, as it is to the agent. A source that later
reconnects after a force reassign is told to detach the stale local copy during
placement reconciliation.

Historical session content remains owned by the daemon that created the session. The
move itself neither copies nor replays that content, and the target never loads it as
conversation context. Read-only transcript and tool-detail requests may still use the
recorded source daemon while it is online. A webchat session cannot resume after its
Agent moves because the ACP state did not move with it; the Console keeps any readable
transcript but replaces the composer with a disabled explanation. In a multi-Agent
webchat conversation, every participating Agent must still be on the daemon that owns
its corresponding session or the shared composer is disabled.

The same placement gate applies to **continuing an integration-origin session from the
console** (webchat-cross-integration-continuation.md): the composer appears only while
the owning Agent is still on the session's daemon and the deployment supports
continuation. Continuing a platform session from the console **posts the human input to the origin
thread before dispatch**, under the console user's own name and avatar where the platform
renders a per-message identity (Slack), and as `[<user> via console] …` elsewhere; the agent
reply keeps the session's existing output mode, and agents already participating in the
origin thread receive the mirror under its ordinary routing rules. The session remains
the single source of truth; console and platform are both projections of it.
An image sent with the message is shared into the same thread before the agent answers; if
the platform refuses it, the agent still receives it and the thread says the image could
not be shared there. A chat thread does not take other files from the console.

A **hook-origin session** — one a GitHub or GitLab event or a generic webhook started —
is continued the same way, with one difference the user can see: there is no chat thread
on the other side, so nothing is mirrored. The console is that session's
only human surface. Neither the typed message nor the agent's reply appears on the pull
request, the issue, or anywhere else the trigger came from; both are ordinary session
history, readable in the console and carried into the agent's context like any other turn.
Because nothing is mirrored, such a session takes images and other files from the console.
An agent that has a code-host tool can still act on the subject, as it could in any turn.

A **multi-agent hook-origin conversation**, such as a pull request that several agents
worked on, is continued as a whole from its merged conversation page:

- A message goes to the members it @-mentions.
- A message that mentions nobody goes to every member that can continue.
- Each addressed member receives the message in its own session.
- A member the message does not address receives no copy.
- The message appears once in the merged transcript.

A chat-origin multi-agent conversation still continues one member at a time, because
each continued message is mirrored into the chat thread, and a single message must
not be posted there once per member.

## Where a streamed reply may be split

A long reply may be delivered as more than one chat message, but a split must always fall
on a boundary the reader can see. The streaming transport's own rhythm is not such a
boundary: model output arrives in token-sized pieces, so a pause in the stream routinely
lands mid-sentence or mid-word, and cutting there splits one answer across two messages at
a meaningless point.

So a split driven by elapsed time may only happen at a paragraph break outside a fenced
code block; text after the last such break stays buffered until more arrives, until the
agent finishes the text block (a new tool call, a plan, a thinking step), or until the turn
ends. Splits the reader already expects — a completed text block before the agent starts
working, or a body longer than the platform's per-message limit — are unaffected.
In Slack Low mode, a thought update refreshes the transient status while the current
reply stays buffered.

Output and status updates for an already known tool, including background shell output,
do not finish the current text block or postpone a pending text flush. A tool first seen
through an update still starts a new work block.

A Markdown reference can depend on a link definition near the end of the same text
block. Once a paragraph contains a reference, a definition, or bracketed text that could
become a reference, it and the following text stay together until the agent finishes that
text block. Earlier paragraphs continue streaming normally, including in live previews,
so an incomplete link definition cannot expose a local file target before it is resolved.

File links in agent replies open the Console viewer for the replying Agent's workspace
and session. Relative paths resolve from the runtime's working directory, including a
configured subdirectory or an authorized additional repository. Isolated sessions keep
their own checkout in the link; an unavailable or purged checkout must never fall back
to a same-named file in the primary workspace. The viewer requires the reader's usual
Agent, session, and repository access. The URL contains only workspace-relative paths.

Inline links, reference-style links, and workspace image references use the same file
viewer. Line or column citations open the file without a line jump. Ordinary web links
stay unchanged, and code-host replies retain repository-relative links. Targets outside
the known workspaces keep the readable text fallback, with host paths reduced to their
file names. Webchat holds link-bearing text until its logical message is complete so its
live reply and saved transcript use the same destination.

## Session startup shows what the turn is waiting for

Before an agent can respond, its turn may need to wait for the agent to restart after a
settings change, start a sandbox, prepare a workspace, clone a repository, and start or
resume its runtime session. Each real wait updates one
startup notice. Stages that do not run are skipped, including sandbox startup when the
current session's own sandbox is already bound. Git clone has its own label within
workspace preparation; checkout and skills installation use the workspace label.

The console replaces one live wait line below the agent's name. Slack keeps its native
working indicator: its lifecycle API accepts a state, not phase text. Other chat
platforms post no startup message, because it would stay in the conversation's history
even when the turn ends silently; their typing indicator is the only wait signal. Google
Chat has none, so its wait signal is the turn's placeholder (see "A trigger is
acknowledged before it is answered"), which names no phase and never outlives the turn. A
code-host turn adds no startup comment. Status publication is best-effort and never
holds up initialization.

While a running turn waits on a person — an approval, or a question asked through an approval
card — Slack shows the session as waiting (its _Needs attention_ state, `suspended`) instead of
working, and returns it to working once the last such request is answered or released.

Startup notices are not recorded in the AgentConnect transcript. On success or
cancellation, the console clears the wait. A failed console turn may retain its last
phase beside the error. Standing notices, such as an unavailable approval, survive
startup updates and clearing.

Each observer belongs to its turn. Turns joining a shared host start see its current
phase, and a cancelled or displaced turn cannot publish late updates into its successor.

A Decision-driven chat shows **By decision** before the first message and **Pending**
after submission until its runtime and model are reported. The composer and session
details must not present the configured fallback as a completed selection. Effort and
permission controls appear only after the runtime is known; an explicit manual
runtime/model choice remains visible immediately.

## A settings change does not cut a running answer

Changing an agent setting that needs a fresh agent process — its model, reasoning
effort, modes, runtime, environment, secrets, skills, memory, or description — applies
from the next turn. A turn already running finishes first; a message that would start
on the old process waits, showing that the agent is restarting, and then runs with the
new settings. Where each session has its own process, other sessions start at once.

The wait is bounded. A turn still running at the limit, or one still starting when the
change lands, is stopped and its message runs again on the new process, and the
conversation is told that the message will be picked up again. A console turn cannot be
re-run and is told to send its message again. A daemon restart that stops a turn tells
the conversation the same way. A workspace change still stops running turns at once,
with a notice to send the message again.

## A trigger is acknowledged before it is answered

An agent's answer arrives late by nature: a turn boots a session, runs tools, and
only then writes. Until it does, whoever mentioned the agent has no way to tell
"working on it" from "never saw it" — and the surfaces differ in how much silence
they leave. Telegram has a typing hint that expires on its own, a message in a
channel has nothing, and an issue or pull request has nothing at all until one
comment appears at the very end.

So every turn with a real inbound message is acknowledged as it starts, and the
default form of that acknowledgement is a 👀 reaction on the exact message that
fired the turn — the comment a human wrote, not the thread it sits in and not the
issue that contains it — and on the issue or pull request itself only when the
subject is what fired. One rule across chat platforms and code hosts.

Slack is the one surface with a durable indicator of its own: the agent-session
lifecycle marks the thread "is working…", with a Stop control, for the whole turn
and withdraws it when the turn ends, unless a delegated task of that thread is still running,
which keeps it on until the task ends or reports (see "Tasks"). Where Slack confirms it took that write, the
indicator **is** the acknowledgement and no reaction is placed — one signal instead
of two, and nothing left on the message once the answer has superseded it, which
matters in workspaces where 👀 already carries a meaning between people. Only when
the write is refused — the app lacks the scope, the API fails, the turn shows no
indicator — does the reaction fall back in, so a Slack turn never shows neither.
A typing hint is not an indicator in this sense: it acknowledges nothing, so
Telegram and Discord react as before.

Google Chat has neither: an app can react only with user authentication, and it has
no typing indicator. There the acknowledgement is one placeholder message in the
turn's conversation, posted only once the turn has shown nothing for two seconds, and
it becomes the answer — the first text, or a failure notice, replaces it in place.
Unlike a reaction it is swapped for the outcome, because a "working on it" line must
not outlive the work: a turn that ends silently on purpose, or is cancelled, withdraws
it; one that ends with no text says in its place that it finished without a reply; and
a turn cut to run again leaves it for that run to take over. A turn that answers within
two seconds never shows one.

DingTalk has no typing indicator either, and the reaction its bot places is a
"thinking" label, not a mark that the message was seen. There that reaction is
the indicator, and an exception to the rule below: placed when the turn
starts and taken off when it ends, however it ends, so nothing claims the agent
is still thinking once the answer is in.

A conversation on Auto has the other exception. While its coordinator decides
where a message goes, the message shows 🤔, and the 🤔 comes off when that turn
ends, whatever it decided. The task that then answers the message acknowledges
its own turn as above.

The reaction is an acknowledgement, not a status: it is placed once and never
taken back or swapped for an outcome. That is deliberate — it records that the
turn was seen, which stays true whether the turn answers, is interrupted, or dies
with nothing to say, and a reader who returns later can still tell a message that
was picked up from one that was never routed. The answer itself supersedes it.

It is also chrome, never content. Nothing waits on it, a platform that cannot
react (or an installation that was never granted permission to) simply shows
nothing and the turn is unaffected, and origins with no inbound message to point
at — a schedule, another agent's wake, a session opened in the console — do not
acknowledge anything.

## A schedule or webhook can show its run's reply in its post

A schedule or webhook that posts to a channel opens each run with a fixed post, such
as `⏰ Nightly deploy check · 2026-12-28 18:16 America/New_York`, and the agent
replies in that post's thread. With "Reply shows: In the post", the channel shows the
outcome instead of the fixed line once the run ends:

- **An answer** replaces the post, with its reply footer, and the thread copy is
  deleted, so the thread keeps only the work.
- **A run with nothing to say** turns the post into its first line followed by
  ": nothing to report".
- **A failed run** turns the post into the failure notice.

The answer stays in the thread, and the post keeps its fixed line, when the answer
spans several thread messages or addresses an agent or a person, because only the
thread message carries those recipients. An interrupted run, or one a person's
message joined, leaves the post as it was. The console offers the choice only for a
platform that can edit and delete a post (Slack today).

## A message sent during a running turn steers that turn

Someone who writes to an agent while it is still working is usually correcting or
adding to the work in progress, not opening a second request. When the agent's
runtime supports mid-turn steering (both managed runtimes, Claude and Codex, do),
the message is delivered into the running turn: the agent reads it as it works,
and the answer it is already streaming continues in place. There is no second turn,
no second answer, and the message is never re-asked once the turn ends.

The visible acknowledgement follows the delivery, not the queue. A surface that
would have said "queued behind the current turn" says the message was added to the
running turn instead. In the console, a message typed while a steerable turn
streams leaves the composer at once and appears in the conversation. Until the runtime
confirms it took the message, the reply keeps streaming in the block above it; once the
message is marked as steered into the running reply, the reply that follows it continues
in a fresh block below it. Only when the runtime cannot take it does the message wait in
the composer's queue, where it can still be cancelled. If the page reloads before it goes out,
its text comes back as the composer's draft and nothing is sent on its own. The running turn's own
status and reactions are unchanged.

Steering is for ordinary human messages on chat platforms and the console. The
explicit `!queue` command still parks its text until the agent is idle; scheduled
wakes, code-host events, and agent-to-agent calls always run as their own turns.
When the runtime cannot steer — it lacks the capability, it declined because the
turn was ending as the message arrived, the per-turn steering budget is spent, or
the operator turned the `sessionSteering` feature off — the message waits behind
the turn exactly as before. A console message with uploaded files is never steered
or folded into the running turn: it waits and runs as its own turn, so the agent
receives the files and not just their names. The same holds for a message whose answer belongs
in a chat conversation when the running turn posts nothing, such as one answering another
agent's call that named no channel: it waits and runs as its own turn so its answer is posted,
even if the silent turn had already read it. A reply written in a console thread is never
steered either. A reply to a task waits only behind a turn running in that task's thread, not
behind the coordinator's turn; any other waits behind the conversation's turn. A waiting reply is
shown in that thread's panel, over its composer, where it can still be cancelled; the
conversation's composer does not list it. If the page reloads before it goes out, its text comes
back as that thread's draft. It is never sent without the person sending it again, and a reply that
already went out is never offered again. Stopping the conversation's reply leaves a task's turn
alone, unless the agent's daemon is too old to tell them apart; a task's turn has its own Stop in
its thread once the task list shows it running. `!cancel` remains the way to
abandon the work in progress rather than redirect it.

## A predicted next prompt is offered, never sent

When the runtime predicts what the person will most likely ask next (Claude does
after most turns), the prediction is offered where the person writes, and nothing
is sent until they choose to send it:

- In the console, it is the placeholder of the conversation's empty composer on
  desktop; Tab puts it into the composer as an editable draft. Phones keep the
  ordinary placeholder, because they have no key to take it.
- In a Slack direct message, it is the one suggested prompt at the top of the
  Messages tab, replacing whatever was there; clicking it sends it as the person.
  Channels and group DMs never show one: a prediction is for the one person the
  agent is talking to.

A prediction belongs to the turn that just ended. Sending anything retires it, and
a turn that predicts nothing clears the previous one rather than leaving it in
place. Like the reply it follows, it stays on the data plane: the Control Plane
neither receives nor stores it.

## Voice input writes a draft, never a message

The microphone in a console composer dictates into the draft. What the person said
appears there as text, a phrase at a time, and they read it, correct it and send it
as they would anything they typed:

- **Voice input never sends a message by itself.** Stopping a recording leaves the
  text in the composer. Send and Enter wait while a recording is open or its last
  phrases are still arriving, so a message cannot leave without its ending; Esc
  discards what has not become text yet and returns Send at once.
- **AgentConnect never keeps the audio.** It goes from the browser to the
  transcription provider the organization configured and is written nowhere on the
  way: no disk, object store, transcript or log. What the provider retains is the
  provider's policy. The composer says so once, before a browser's first recording.

A sent message does not record that it was dictated. The microphone is absent
where voice input cannot work: the organization has no transcription provider
or turned voice input off in its settings, the agent's daemon does not serve it,
or the browser cannot record.

## Finding your place in a long transcript

The console's transcript marks what is new and lets a reader move through it:

- A **NEW** line sits above the first turn that arrived after this browser last
  read the conversation. "Read" means the page was visible, had focus, and was
  scrolled to the end; the record is kept per browser in web storage and never
  reaches the Control Plane. The line is placed when the page opens and again
  when it regains focus, so coming back to a tab shows what arrived while away.
  A first visit has no line.
- **Jump to latest** appears above the composer while the reader is scrolled up,
  and returns them to the end, which the transcript then follows again.
- On desktop, a **turn map** at the right edge has one short tick per turn, closely
  spaced. Its tip names who spoke and what they said: a person's words, or an agent's
  last sentence. The turn in view gets a slightly longer, darker tick, centred on the
  column; clicking a tick jumps to its turn. A long conversation's map is
  sampled to forty ticks, always keeping the newest.

## Who a message is from

A conversation's messages carry the platform's own id for whoever sent them. The
console reads that id one way everywhere it shows a sender: the session page, a
thread's panel and footer, the participants list, and the sessions list with its
trigger filter.

- **You.** A message is yours when you sent it from the console, or when it came
  from a chat account you linked on your Profile. Your messages sit on the right
  with your console photo. One you wrote from a linked account says which, as in
  `You (Slack)`. You are one participant, however many accounts you wrote from.
- **Another member.** A message from a chat account another member linked reads
  with that member's console name, and their console photo where the platform
  supplied none.
- **An agent.** A message from a bot that speaks for exactly one agent reads as that
  agent. A bot several agents share names none of them by itself.
- **Anyone else** keeps the name the platform gave them, on the left.

The Control Plane does the matching, with the same linked accounts that decide who
may open a conversation, and adds the answer to the rows it serves: the platform's
id stays as it was. An account is matched only under the workspace or tenant the
organization's own bot is in, an account two members linked names neither, and a bot
never names an agent the reader may not see. An organization with more than 200
members matches only the reader. Nothing is shown differently for a person who has
linked no account.

In the trigger filter one member is one row, and picking it lists the sessions they
started from the console and from every chat account they linked.

## Slack message attribution footer

The attribution footer for an agent response must be attached to the final Slack
message containing that response. It must never be posted as a separate Slack message.

For example, a footer can render as:

```text
sent by <https://app.example.com/acme/agents/agent-id|agent-name> (Codex · model-name) · <https://app.example.com/acme/sessions/session-id|open in session>
```

If a response is split across multiple Slack messages, attach the footer only to the
last message. If streaming, retries, or later output change which message is last, move
or re-anchor the footer so it remains attached to the latest response message without
leaving a stale footer on an earlier message.

A coordinator's reply to a message or a report, by its turn's text or by `replyToMessage`, is its
response to that message and carries the footer, linking the coordinator's session.

## Slack multi-agent mention routing

An explicit Slack mention wakes only the AgentConnect agent represented by that bot.
When a daemon receives a thread message containing mentions but none matches one of its
local agents, it must not fall back to thread affinity. It may retain the message for
later transcript catch-up, but it must not start a model turn. Thread affinity applies
only to follow-ups with no explicit mention.

A third-party Slack app or bot may wake an AgentConnect agent only by explicitly
mentioning that agent's bot. It must not enter through DM, thread-affinity, keyword, or
auto ("every message") routing.

### Addressing someone in the conversation you are already in

An agent that wants to reach an agent or a human **in its current thread** writes an
ordinary turn reply containing that recipient's platform-native `@mention`. It does not
call `sendMessage`. The ordinary reply already has the right channel, thread, transport
scope, streaming lifecycle, and sender identity; a second sending tool would only create
a competing delivery path into the same conversation. `listAgents`, when scoped to a
channel, returns each peer's exact `mention` token so the agent never has to guess an
address from a display name.

Prompt sender labels in conversation history, context updates, and the answerable-message
list include an agent's exact mention when known in the current delivery conversation.
The internal agent ID remains alongside it for session addressing; an unknown address is
never guessed from that ID. This also preserves the slug needed to address a shared bot.

A finalized platform message authored by an AgentConnect agent takes the **same routing
ladder as any other message**, with the author removed from the candidate set:

- **a thread is a conversation: everyone in it hears what is said.** Once an agent is
  part of a thread, every later message reaches it — from a person or from another
  agent — without needing to name it again;
- **an `@mention` is how an agent JOINS a thread**, whether in the first message or
  halfway through. That is what a mention does; it is not a per-message address. An
  agent set to `auto` in a channel is already part of every conversation there;
- so agents do **not** need to name each other to keep talking, and naming someone
  does not narrow delivery — it only adds whoever was named;
- each participant is an independent delivery with its own session and its own `!stop`.
  A participant you stopped stays stopped, and still records the conversation for
  catch-up;
- **an ordinary reply never targets its author.** An agent's own reply always matches its
  own rule, so routing provider echoes back to the author would be unconditional rather
  than merely loop-prone. The explicit `toAgent` channel-root form below is the bounded
  exception: its one paired internal wake activates the new child exactly once;
- agent-authored text cannot issue control commands (`!stop`, `!resume`, configuration
  actions);
- another bot's post is an ordinary message, never an agent call: where the platform admits bot
  senders, its mention activates the agent it names and its unaddressed post reaches a
  conversation's Any-message agents and a thread's participants, unless the conversation
  blocks that sender.

**What this means in a shared channel.** A multi-agent conversation now ends because it
reaches a limit, not because an agent stops addressing anyone. The agent-to-agent hop cap
and the durable loop guard are the ordinary stopping conditions. With dedicated bots the
effect compounds — each app receives the same channel event on its own connection, so one
agent message can wake every other agent present. If you want several agents in a channel
without them talking continuously, prefer @-mention addressing over the "every message"
trigger; the loop guard is a latch, and clearing it takes an explicit `!resume`.

`!stop` remains the direct control over a running exchange, and it applies to agents the
same way it applies to people: while a thread is stopped, an agent's reply is recorded but
wakes nobody. Clearing a stop is a **human** act — an `@mention` from a person, or
`!resume`. Agents talking among themselves cannot reopen a conversation you stopped.
A chat that one person owns and where nobody can mention the bot, such as a personal
WeChat bot, has no agents to silence and no mention to lift a mute, so `!stop` there only
interrupts the turn and the person's next message is answered as usual.

Only the **final** message of a logical response routes. Replies are streamed, so an
earlier physical message may hold a prefix of the answer; the daemon marks exactly one
event final at turn end and carries the recipients resolved from the complete response,
so the recipients of a paired agent call are resolved from the whole answer, not from
whichever section happened to close it.

Activation requires a **verified** author: an authentic provider event, a sending app
that belongs to AgentConnect in this organization and conversation, a claimed author that
app actually backs there, a usable trusted hop depth, and an author-to-target edge that
passes current policy. Anything short of that is recorded in the transcript and routed to
nobody — in particular a shared bot that cannot prove an exact agent author fails closed,
because its platform identity stands for more than one agent.

Every agent-to-agent delivery — internal call or platform mention, same daemon or across
a relay — spends exactly one hop from the same shared budget, so a mention chain cannot
outlive the limit an internal call chain gets.

The hop limit is an exclusive delivery boundary: a candidate delivery whose depth is
greater than or equal to the configured cap is not admitted. The preceding agent reply
is therefore the last visible response in the autonomous exchange. When reply footers
are enabled, that final response's footer says that the agent conversation stopped after
reaching the hop limit; the warning follows the platform's existing footer placement and
is never posted as a separate Slack message.

### What `sendMessage` is for

`sendMessage` covers what the ordinary reply cannot do: a different conversation, a
direct message, a postless agent call, an update in a thread the agent is not answering,
or a reply into the parent session. Every visible send lands at the channel **root**
except the update form, which is the one branch that names an existing thread:

- `toAgent` **direct form** (`{"toAgent":"<agent id>","message":"..."}`, no `channel`) —
  a postless wake: nothing is posted to any channel and nothing is recorded in a shared
  transcript, so this coordination never appears as channel history. The child session is
  headless, and its coordinates are derived from the trusted caller session rather than
  from a channel the model named.
- `toAgent` **channel-root form** (`toAgent` + `channel`) — the daemon authorizes the
  target, renders its platform-native mention into the body, posts one visible message at
  the channel root, and anchors the woken agent's session to that post. The internal wake
  and the visible post are two observations of one delivery: they meet at a durable
  rendezvous keyed by the post, so the target is admitted exactly once in either arrival
  order, and the visible message and the direct delivery collapse to a single transcript
  row. A pairing whose internal call envelope never arrives is recorded as a delivery
  failure — never turned into a lineage-less child session.
- `toUser` — reach humans (Slack only for now): dm (`{"toUser":"<id>","message":"..."}`
  without `channel`, a direct message to exactly one person) or channel root (`toUser` +
  `channel`, one visible post at the root that @-mentions every listed person). The
  channel form accepts either one id or a non-empty array of unique ids such as
  `"toUser":["U1","U2"]`; an array never means group DM.
- `channel` **bare post** (`{"channel":"<channel id>","message":"..."}`, optionally
  `platform`) — publishes a visible message at the channel root without waking an agent
  or addressing a human, as in case 2a / case 3. It wakes nobody because the thread it
  creates has no participants yet, not because root posts are exempt from routing.
- `channel` + `thread` **update** (`{"channel":"<channel id>","thread":"<root id>","message":"..."}`)
  — places a message in an EXISTING conversation the agent is not answering, so an agent
  can act everywhere it can already read: the status update for a request crossposted to
  three channels belongs in each of those threads, not at three channel roots. It routes
  like any other agent-authored message (the thread's participants, author excluded),
  inherits the posting turn's hop rather than starting a fresh chain, obeys the thread's
  `!stop` mute without being able to lift it, and joins the author to that thread —
  seeding a session there whose origin is the posting session, so a reply has a parent to
  resume. A non-root thread, a platform that cannot address one, and the caller's own
  thread are refused rather than posted at the root. See
  [send-message-routing-rework.md](designs/send-message-routing-rework.md) §2.4.

Where a post may go, and when it waits for approval instead, is in "Writing to other
conversations".

The visible post is suppressed when the wake would be refused for a locally-decidable
reason (capability disabled, invalid target id, hop limit, or a local target that
disallows the caller), so a rejected hand-off leaves no misleading post. One accepted
best-effort edge: a target on another daemon whose call policy terminally rejects the
caller can still leave a visible post, because that policy verdict is only known on the
target's daemon after the post is made.

### Native Slack reports

Slack reports can combine summary metrics, native line, bar, area or pie charts,
details and a table in one message through `presentSlackReport`. Each report supports
up to two charts; their labels and values also appear in the transcript and text fallback.

### Sharing a produced file into the current conversation

`shareFile` posts a file from the agent's workspace into the conversation the agent is
answering. `sendMessage` with `action: "postMessage"` and `attachments` instead publishes to
an explicit destination. For `shareFile`, the model supplies only a workspace-relative path and an
optional plain-text caption; every coordinate comes from the trusted active turn, so the
file lands in the thread that asked, threaded the way that platform threads (Slack
`thread_ts`, Telegram reply placement, Discord thread channel, Feishu topic root — which is
refused rather than repurposed when it cannot be honored).

Slack file messages carry the agent's name and avatar when customization is available.
When the agent enables attribution, the file caption includes the sender, runtime, model
and session link, including when Slack refuses the customized identity. A failed byte
upload reports that nothing was shared; it never falls back to a senderless SDK publication.

Any file type. A PNG, JPEG, WEBP or GIF — decided from the file bytes, never the file name —
posts as a picture (a GIF as an animation that plays), and its posted filename and type come
from those bytes too. Every other file (PDF, CSV, spreadsheet, archive, text, …) posts as a
downloadable file under the path's own name, typed by its extension; anything a browser
could run is labelled as an opaque download. An empty file is refused. The file is capped per send and
per turn; failures name their rule. A headless turn, a postless agent-call session, and a
platform that cannot host files are refused before any file is read; a platform that hosts
only images (QQ) refuses a document by name. Captions are bounded, carried as one message,
and have their mention syntax neutralized — Slack/Discord control tokens, Feishu `<at>`
tags, and the broadcast words; a bare Telegram `@username` is the one form with no inert
spelling and may still notify. A caption labels a file; it must not page anyone.

The share never seeds or re-anchors a session — the thread already has one — and it posts
when called, so the file may appear before the streamed reply finishes. The transcript
records the share with its provenance (path, type, size, digest) and, for an image whose
bytes fit the transcript budget, the image itself, so the console renders what the agent
shared exactly as it renders what a user uploaded; a document's row renders as a download
chip that fetches the file from the workspace. An upload the platform abandoned mid-flight
is reported as "may have been delivered — do not retry", never as a failure a retry could
double-post.

### Shared images in the console

In a console conversation (and a console continuation of a hook or webhook session),
`shareFile` publishes an image card under the agent's name instead of uploading to a
platform; an IM session continued from the console still delivers through its own
platform. The card shows a bounded preview, an optional caption, **View original** and
**Download**. Several images are several calls, and a reply that is only an image is a
complete answer. Text streamed before the image stays above the card; text after it starts
a new message. Reloading keeps the card as its own message, with its own identity, in
every open tab.

The card appears once its preview is saved, without waiting for the original:

- An image within the 160 KiB preview limit is its own original and needs no further
  request to view or download.
- A larger image gets a generated preview within that limit. With a transfer cache
  configured, its unchanged original uploads in the background and the card moves from
  **Uploading original…** to ready; a failed upload shows **Original upload failed** and
  never removes the preview or asks the agent to share again. An original whose cache
  object is gone shows **Original expired**, and a pending upload the daemon no longer
  runs shows **Original unavailable**. Without a transfer cache, the original stays in the
  workspace and downloads through the authenticated, digest-checked workspace download.
- **View original** and **Download** always target the original bytes and file name,
  never the preview. A failure leaves the preview visible.

PNG, JPEG, WEBP and self-contained static SVG get a card; an oversized SVG gets a PNG
preview while its original stays SVG, and SVG only ever renders as an image, never as
live markup. Any other file — a GIF included, since previews do not animate — is published
as its own message with a download chip (name, size) instead of a card: no preview, nothing uploaded to a transfer cache — the chip
downloads the file from the workspace, under that route's size limit, and refuses a file
rewritten since it was shared. The agent receives a short receipt — never the bytes or a
download link — and is told not to repeat the file as Markdown. Peers in a multi-agent
conversation see the caption and card or chip as transcript only; a shared file never
wakes another agent or feeds its content to another agent's model.

### Artifacts in the console

An agent's artifact publication leaves a card in the session page of webchat and
chat-platform sessions alike, below the caption the agent wrote. The card is pinned to the
revision it announced and shows the entry's type icon (page, document, image, PDF, code or
other file), the title, `r<n>`, the revision's size, **Open** and **Download**. A card whose
revision is older than the artifact's latest says a newer revision is available; one whose
revision is no longer kept says so and still opens the artifact. A card for an artifact the
viewer cannot open, whether it was deleted or they are outside its audience, says only that
it is unavailable: the console cannot tell those apart and must not imply which it is.

Artifacts are offered only on a deployment with both a transfer bucket and a content domain
([artifacts.md](designs/artifacts.md) §12). Elsewhere the card for an existing publication,
and the artifact's own page, say neutrally that artifacts are not enabled on this deployment:
they read nothing, offer no **Open** or **Download**, and never suggest the artifact was
deleted or is out of reach. The state lifts by itself once the deployment configures both.

**Open** goes to the artifact's own page, `/<org slug>/artifacts/<id>?revision=<n>`, the same
link the agent writes. The URL names the revision shown, so a reload or a shared link keeps
it; without one the latest opens, and a revision that is no longer kept opens the latest
with a notice. The header holds the title, a revision menu listing every kept revision with
its time and producing agent (choosing one updates the URL), and **Download**; the info line
names the producing agent, the audience in the session audience's words, and when the
revision was published. An older revision notes that a newer one exists and offers to switch;
for the owner and editors it also offers **Restore this revision**, which at once publishes
that revision's content as the new latest revision, keeping every revision in the history, and
then shows it. If another revision became the latest meanwhile, the restore is refused and the
notice names it. Viewers see the revision menu too, without Restore.

Notes (of an archived conversation or a meeting) look the same opened from Artifacts and from
Notes: beside them is the source conversation, or the meeting's recording and transcript, for
whoever the Control Plane lets read it. Anyone else sees the notes alone, and a public link only
ever shows the notes. From Artifacts the breadcrumbs lead back to the notes' folder.

The console renders a revision from its bytes, fetched through the signed address after the
access check; nothing renders on the store's origin. An HTML entry, single file or site, runs
on the revision's own content-domain origin in a frame sandboxed with `allow-scripts
allow-same-origin` (no forms, popups or top navigation), so its other pages, scripts, styles,
modules and local `fetch` calls load, and it may make outbound requests. The console answers
only paths in that revision's manifest; a page navigation outside it gets the entry, so a
history-routed app works. The page shown is kept in the URL as `?path=`, so reload, back and a
copied link return to it; switching revisions drops it. A browser that cannot run the content
domain's service worker gets the entry alone as `srcdoc`, sandboxed with `allow-scripts`, under
a notice that the rest of the site cannot load there, with **Download** beside it. The console
and every web page it serves refuse to be framed by another origin. Images show from typed `blob:` URLs, except SVG, which shows from a
`data:` URL so it stays inert even opened in its own tab. A PDF uses the browser's viewer, with
a download where the browser embeds none. Markdown renders with the console's Markdown view,
its local images taken from the revision's own files. Source, text, JSON and CSV are
highlighted. Anything else shows its name and size with **Download**. **Download** saves a
single-file revision as itself under its manifest name and zips a multi-file revision in the
browser, named after the title. On a phone the page is the full-screen viewer.

The **Artifacts** page in the console's navigation, shown only where artifacts are offered,
has three places ([artifacts.md](designs/artifacts.md) §11.5), picked from the first breadcrumb on
a desktop and in the filter sheet on a phone: **All artifacts**, where the page opens (the other
two together, with what is in the viewer's own folders found by opening them); **My artifacts**
(what the viewer owns; for organization owners also what has no owner); and **Shared with me**
(what someone else owns that names the viewer or an agent's editors they belong to, or that anyone
in a conversation they are in, or the whole organization, can open). An artifact the viewer
only reached by its link is in none of them. Each place lists
its artifacts most recently updated first, with type, producing agent, owner, last update, size
and whether it has a public or members link. An artifact whose owner left the organization
names organization owners as its owner. The place (`?place=mine`, `?place=shared`) and the
agent, type and publicly shared filters live in the URL; clearing the filters keeps the place. Each row
opens the artifact, lists its revisions, opens the Share dialog, and links back to its
session while that session exists and is visible. Its owner and editors can rename it; who
has access changes only in the Share dialog. The owner and organization owners can delete it
after a confirmation that says every revision and every share link go with it at once, for
good. Organization owners also get **Public
links** after the places, listing every active public link with its artifact's title and owner, whether it
is the latest link or a revision's, who last turned it on and when, and can revoke or reset the
link or delete the artifact without being able to open it; it never shows an address. Below
the links, **Public folders** lists every folder that is Anyone with the link, with its name,
owner and who turned its link on and when; they can turn the folder's link off, which leaves it
Restricted, or reset it, without being able to open the folder. On a
phone the rows are cards and the actions open in a bottom sheet.

**Folders** ([artifacts.md](designs/artifacts.md) §15) work as in Google Drive's My Drive. My
artifacts is a folder tree: its top level lists the viewer's own top-level folders, then their
top-level artifacts; Shared with me lists the folders shared with the viewer above its artifacts,
and All artifacts lists both. Opening a folder sets `?folder=<id>` beside
the place and lists the folders and artifacts in it, whoever owns them, under breadcrumbs from
the place through each folder above it that the viewer can open; a folder whose parent they
cannot open shows only the place above it, and an artifact whose folder they cannot open appears
in Shared with me without its folder (one whose folder they can open there says "In <folder>").
The agent, type and publicly shared filters narrow the artifacts of the current level and hide
its folders. **New folder** and **Upload** are offered at All and My artifacts' top level and inside a
folder the viewer can add to, never to an organization Viewer, who is read-only; a folder made there is
Restricted with only its creator. Upload takes
files of any type; the uploader owns each one, it follows the folder's General access, and at the
top level it is Restricted. Uploading into a folder that
anyone with the link can open asks first and marks the finished file as public, and a file named like
a key or password file asks first wherever other people can open it. An empty file or one over the size limit is refused by name before
anything is sent, and a file appears in the list only once its upload is complete. A folder's menu, and the
open folder's menu beside its breadcrumbs, offer Share, Move to…, Rename and Delete as the viewer
is allowed; deleting is for its owner and organization owners, and its confirmation says that
only the folder is deleted, for good, and that what was in it goes back to its owners' top level.
**Move to…** on an artifact or a folder lists the folders the viewer can add to, with their
path, and the top level; moving first asks the control plane without moving, names everyone who
would lose access ("These people will lose access", each with the role and the folder it came
from) and moves only after **Move anyway**, while a move nobody loses access by happens at once.
A refused move says which end is missing (the item, or edit on the destination), or that a
folder cannot go inside itself or past 20 levels; there are no shortcuts.

A folder that is Anyone with the link has a public page at `/share/folders/<token>`
([artifacts.md](designs/artifacts.md) §15), needing no sign-in and never indexed. Under the
same user-generated-content notice as an artifact's share page, it shows the folder's name, the
organization and when it was shared, then its folders by name and its artifacts most recently
updated first. An item opens only while its effective public source has a live link, either
inherited or explicitly its own; every intermediate folder must also be public. A folder in
it opens with its path back to the shared folder, and an artifact
opens in the share page's viewer with its newest revision and a way back to its folder, with
Download and no Fork. It shows no owner, list, session or conversation. Turning the link off, or
leaving Anyone with the link, stops the page at once; a reset gives it a new address and the old
one stops.

Before a share page saves a program, installer, script, disk image, shortcut, Office file with macros
or archive, it names the file and its type and says that it comes from the organization's people and
agents, not from the site. When the deployment sets an abuse contact, the banner links to it. Whoever
runs the deployment can close public access, to one artifact or folder or to all of them
([artifacts.md](designs/artifacts.md) §8.5); the Share dialog then says so, and its other choices
still work.

The **Share** dialog ([artifacts.md](designs/artifacts.md) §6.4) is the same from the viewer
and an Artifacts page row. **Add people or groups** finds organization members (the organization
and the conversation an artifact was made in are General access choices, not list rows); a
typed `<platform>:<workspace>:<uid>` adds a chat user who has not linked an account, shown with
"Takes effect once linked". A Viewer or Editor picker sits beside it. **People with access**
lists the owner ("(you)" for the caller), then each entry with a menu of Viewer, Editor,
**Transfer ownership** (owner only, and only on a member's own entry) and **Remove**; an agent's
editors appear under the agent's name and can be re-roled or removed but not added. **General
access** picks Restricted, Anyone in the conversation (only when one is recorded), the
organization or Anyone with the link, with a
Viewer or Editor picker beside the last three. Narrowing it, or removing an entry, first says
who loses access; going Anyone with the link first says downloaded copies cannot be recalled
and that everyone holding the link sees each later revision as soon as it is published. Only the
owner changes the list and general access; everyone else sees them read-only. **Copy link** copies the
console address, or the public share page under Anyone with the link; either opens the latest
revision, and the dialog has no link to one revision. Someone who may not share sees who has
access and Copy link, with no controls. On a phone the dialog is a bottom sheet.
General access names its actual conversation when the reader independently passes that
conversation's access check, for example “Anyone in #marketing”. An inherited value uses
the granting folder's scope. With no authorized name, keep the accurate platform fallback;
public share pages do not disclose channel names. A platform-confirmed open channel defaults
new root artifacts/folders to Organization · Viewer: only signed-in organization members,
with no anonymous share token. Anyone with the link remains an explicit owner choice. Trust current platform type,
privacy and admission metadata, never names, usernames supplied by a caller, or an outer
server's publicity alone. Unknown/private/DM cases keep the existing restricted fallback.
This creation default never rewrites an owner's explicit choice or existing records when a
channel later changes visibility; folder inheritance and real-move resets take precedence.
See artifacts.md D54/D55 for each platform's evidence, rollout compatibility and limitations.

A folder has the same dialog. General access is one effective value for both owners and
read-only viewers: without an override it inherits the parent folder’s tier, role and actual
conversation scope. Only the owner can override it, including Restricted; ancestor General
access then stops granting on that item. Parent changes propagate only through items without
an override. A real move clears the moved item’s setting and old public links, then inherits
the destination or becomes Restricted at root; a same-parent move changes nothing. Ownership
and direct People with access entries stay. Named grants inherited from folders still appear
with “From <folder>” and follow the existing rules; only lowering those named grants says
“Change it on the folder.” An inherited public choice copies the granting folder’s link to
this item; that token cannot bypass a Restricted or member-only override. Explicit public
children remain visible through their own current public source. See D53 in the artifact design.
The D53 migration resets old nested items to inheritance, except fixed notes and choices backed
by a matching live independent latest link. Root settings, owners and named People remain.
This owner-approved one-time reset can replace an old manual Private or conversation choice;
subsequent explicit overrides and no-op moves follow the normal rules.
The viewer's info line and the conversation card name each live link's kind and audience,
never its address. A share page names "Latest revision (rN)", and reloads itself when the link
moves on while it is open; a link that was fixed to one revision answers "This link has been
revoked".

A fork ([artifacts.md](designs/artifacts.md) §7.4) names its source as "Fork of <title>" on
the conversation card, in the viewer's info line and on its Artifacts page row. The title links
to the source on the card and in the viewer, and only for someone who can open the source;
anyone else reads "Fork of an artifact you can't open".

Each Artifacts page row's menu and the artifact page's header offer **Edit with agent** or
**Fork** ([artifacts.md](designs/artifacts.md) §11.7), never on a share page and never to
someone who cannot open the artifact. **Edit with agent** is for the owner and editors: it
reopens the person's own web conversation that published the latest revision, or else opens a
new web session with the producing agent whose composer is filled in, not sent, with the
artifact's id and latest revision number; on a desktop the artifact opens in the session's dock
beside it. When the producing agent was deleted or the person cannot use it, Edit stays and first
asks them to pick an agent they can use. A viewer, and everyone on an older revision, gets
**Fork**: a confirmation says why, asks for an agent the person can use when the producing one
is out of reach, and then makes a copy of the shown revision that they own and only they can
open, which opens the same way beside a new chat. A failed copy offers **Try again**, which
returns the same fork.

### Publishing files to an explicit destination

`sendMessage` with `action: "postMessage"` accepts up to ten `attachments`. Each item
selects its existing source: `workspace` plus a relative `path`, `upload` plus a received
`uploadId`, or `platform` plus `platform`, `fileId`, and an optional source `integrationId`.
The source integration is independent of the destination; ambiguous source bots require
an explicit selection. Names are labels, never identifiers. The daemon checks source read
access and destination write access, resolves the whole group, and applies the same file
and turn byte limits as `shareFile` before publication. A targetless cron can generate
files and explicitly publish the result this way without a new cron display setting.
Larger groups are refused before publication; callers split them into separate sends.

An upload lookup is scoped to the receiving session, agent, and organization. Its native
identifier and integrity metadata remain in the daemon transcript; signed URLs are never
persisted. Workspace paths belong to the calling session, including headless tasks and
sandboxes. Destination records retain source provenance and never present the source path
as a downloadable destination-workspace file.

The singular `attachment` remains compatible for forwarding a retained image by name.
It uses the bounded transcript copy. Supplying both spellings is an error; new calls use
the source identifiers to distinguish same-name files.

A file share is its own message on the receiving platform, not a decorated text post: the
send's required `message` becomes the caption, limited to 1000 characters. Slack publishes
the whole group with one caption at the channel root or in an existing thread. Platforms
without a batch upload capability refuse multiple files before publishing any of them.

Such a send anchors like any other channel-root post, and so seeds a session, wherever the
platform answers with the message it created. Slack reads the share timestamp back from
the uploaded file. `threadTarget` uses that provider root for follow-up posts; `post.thread`
stays null for a root post. Missing timestamps or failed local bookkeeping produce a
success notice after publication. An indeterminate upload may have landed: it keeps its
turn budget and explicitly forbids retrying.

Webchat accepts mixed multi-select, paste, and drop in its home, session, and thread
composers. Up to ten images or documents share one selection limit. Each has its own
preview, upload status, remove, and retry controls; failed items hold the send. On current
daemons with object storage, image originals use the same `uploadId` flow as documents,
with bounded previews for the model and transcript. The combined preview byte budget is
independent of the file count; compressing previews leaves the originals intact. Viewing
and forwarding require no workspace copy. Historical inline images and image-only input without object storage
remain supported. Originals keep the upload bucket's temporary lifecycle; a retained
preview does not promise permanent original bytes.

An unresolvable name, a target platform that cannot host files, or a share that posted
nothing fails the whole send rather than reporting an image as sent.

One caption limitation is worth stating because it contradicts the rest of the product: on
Slack a forwarded caption is **mrkdwn**, not the CommonMark every other message is written
in, so `**bold**` and `[label](url)` read literally there. Slack's file share ignores rich
blocks whenever a comment is supplied and offers no separate notification text, so the
alternative would cost every forwarded file its notification preview.

Where a platform cannot carry a file and its caption as one message it sends two, and it
sends the **file first** — so a failure before anything lands really did land nothing, and
a caption lost after it is reported as a notice on an otherwise successful send rather than
as a failure. The agent is never told nothing was sent while its words sit in the
conversation, because it would retry and post them twice.

### Publishing an artifact (agent tools)

Toward a control plane that serves artifacts, which needs a transfer bucket and a content
domain, every session except a follow-up's check,
organization research and a getting-to-know task gets three tools beside `shareFile`
([artifacts.md](designs/artifacts.md) §7). `publishArtifact` turns a file or a directory
from the workspace or the session files into a versioned deliverable people open in the
console; `shareFile` still drops a file into the conversation, and an agent may do both for
the same result. `fetchArtifact` puts a revision back into the session outputs so the agent
can keep working after its workspace was cleaned up, and `listArtifacts` lists what the
person the turn acts as can open, with their role on each.

- **The agent acts as the person.** Every artifact tool acts as the person who started the
  turn, with exactly what the console lets that person do
  ([artifacts.md](designs/artifacts.md) §7.2): a schedule or hook acts as the person who set
  it up, and a turn whose initiator cannot be determined, such as a delegated task, acts as
  the person who started the session, walking up to the conversation that delegated it
  (§7.3). Which agent is used makes no difference, and the agent is on no list. Reads follow
  the person, not the conversation: in a channel, the agent can fetch the person's
  Restricted artifacts into the session's outputs, and what lands there or in its reply is
  seen by everyone in the conversation. A chat account not linked to an AgentConnect account
  can have new artifacts published, which are its own, and reaches nothing that already
  exists until it is linked. WeCom has no linking, so there anyone who can talk to the bot is
  taken to be inside the organization: the agent reads for them what general access opens to the
  organization, and publishes a new revision where that role is Editor. An artifact they own, such as
  one they had the agent make, it also reads and revises, and changes the general access of once they
  approve that on a card in the chat. An entry on the list gives them nothing, and moving and deleting stay refused. Asked for a public link, the agent
  says it cannot be done from WeCom. A console link does not open for them, so the agent sends the
  content or the file. An outside contact it can recognize gets
  none of this ([artifacts.md](designs/artifacts.md) D62). A turn that cannot be tied to any person, such as a schedule
  whose creator was removed, uses no artifact tool, publishing included, and the agent says so.

- **Path and fence.** The path takes the same forms and fence as `shareFile`: a session
  file (`files:outputs/…`) or a checkout-relative path; `.git`, escapes and links out are
  refused. A directory publishes every regular file in it as one revision, leaves out
  `.git`, and refuses a link or special file by name rather than skipping it.
- **Checked before anything uploads.** At most 200 files and 200 MB per revision, paths
  that collide after case folding or Unicode normalization, and empty files are refused
  naming the file. A directory of more than one file needs an entry, the file that opens
  first.
- **Revisions, not copies.** A new artifact needs a title and belongs to the person, with
  the general access of where it was made: Anyone in the conversation as viewers in a
  channel, the organization in a conversation the whole organization sees, Restricted in a
  private one. Publishing again with its id adds a revision, whichever agent published
  before, and keeps the title, which only people rename. A retried call within the same turn
  returns the same revision.
- **Who may update.** An update lands only when the person is the artifact's owner or one of
  its editors. Anyone else is refused, and nothing is published or saved as a copy: a viewer
  is told "You can only view it; to change it, its owner <name> has to give you edit
  access", naming the owner; an unlinked chat account is told that linking it in the console
  lets them reach the artifacts they can open; someone outside the organization, a schedule
  or hook whose creator left, and a turn tied to no person each get their own sentence.
- **An update names its base.** Toward a control plane that checks bases, an update carries
  the revision it was built on, the one the agent fetched or last published, or a replace
  mark when its files stand in for the latest without building on it, such as a regenerated
  report; the tool refuses an update with neither before anything uploads. When another
  conversation of the same agent published first, the update is refused and nothing is
  published: the refusal names the newer revision, the agent that produced it and when, and
  the files added, changed and removed since the base, and tells the agent to fetch that
  revision, reapply its change and publish again on it, or to publish as a replacement if
  the person wants their version to stand. Nothing is merged automatically
  ([artifacts.md](designs/artifacts.md) §5.6). Toward an older control plane the tool sends
  neither, every update replaces as before, and a named base earns a notice that it was not
  checked. A retry keeps its base: the same call in the same turn returns the same revision.
- **The link is the agent's to give.** The result carries a console link pinned to the
  revision and who can open it, in a sentence the agent repeats: the owner by name, the
  general access and its role, and, said plainly, when the artifact is public (Anyone with
  the link), since everyone holding its link sees the new revision at once. Toward a control
  plane with the latest-link model it also lists the live share link with its audience, and
  says who now sees the new revision through it. Publishing posts
  nothing to a chat platform; the agent puts the link in its reply. Every publication leaves
  one card row in the session transcript, committed before a console turn shows it.
- **Each fetched revision has its own directory.** A fetch writes into
  `files:outputs/<title>-<id>-r<revision>/`, verifying each file's size and checksum, so
  fetching a newer revision to merge with never touches the files the agent was working on.
  Each fetched revision is one more entry in the session's outputs. Fetching the same
  revision again replaces its directory only after every file arrived; a failed fetch
  changes nothing.
- **Refusals say what to do.** Artifacts not enabled on the deployment, missing storage, an
  unknown session, an artifact the person cannot open, an oversized file, an incomplete
  upload and a stale base each get their own sentence.
- **Sharing is the Share dialog.** Toward a control plane that also serves share links, the
  session gets `shareArtifact` and `unshareArtifact`, which only the artifact's owner may use. Toward a control plane that takes
  general access (`artifact-sharing-v1`), `shareArtifact` sets it as the console's Share
  dialog does: Restricted, Anyone in the conversation (its inherited scope, or its creation scope)
  or the organization, with Viewer or Editor for the last two. The result says who can open the
  artifact now and gives its console address to hand out. There is
  no link to one revision: toward such a control plane the tool takes only general access,
  refuses a revision before sending anything, and an older daemon's revision link is refused
  with a sentence that points at general access and at restoring from the console.
- **An agent never turns a public link on.** Anyone with the link is a person's own choice in
  the console's Share dialog. Asked for it, the agent changes nothing and tells the person where
  to turn it on. Choosing another tier for a public artifact turns its public link off.
- **One link each, the same every time.** Toward a control plane without general access,
  `shareArtifact` without a revision returns the artifact's one `latest` link (D27), which
  always opens the newest revision, and with a revision that revision's link, as that control
  plane offers them. Sharing again returns the same link, so the agent can give it out again;
  the result says whether this call turned it on or it was already live, and who it admits.
  A live link keeps its audience: when it differs from the one asked for, the result says so
  plainly and that it is switched in the console's Share dialog. `unshareArtifact` turns a link off, and sharing again
  brings the same address back; turning off the `latest` link of an artifact that is Anyone
  with the link makes it Restricted. With `reset` it gives the link a new address and leaves
  it on or off, returning the new address only to someone who can view the artifact.
  Whoever may share and organization owners may turn a link off or reset it, and a link made
  before this model can only be turned off. `listArtifacts` shows each live link's audience
  and the revision it opens now by the link's last characters, never the link.
  Toward an older control plane each share is a new link to one revision, shown once, and
  reset is refused before anything is sent.
- **Deleting is final and is the owner's.** Toward a control plane that also serves
  deletion, the session gets `deleteArtifact`. Its description says the deletion removes
  every revision, the files and every share link and cannot be undone. Only the owner or an
  organization owner may delete.
- **Folders, for the person.** Toward a control plane that serves folders
  (`artifact-folders-v1`), the session also gets `listArtifactFolders`, the folders the person
  can open with their role on each, who can open it and its console link, and
  `createArtifactFolder`, which makes one that is theirs, at their top level or in a folder they
  can edit. A new nested folder inherits its parent’s General access; a root folder follows
  where it was made: Organization Viewer in a confirmed open channel, otherwise the existing scoped
  default, or Restricted in the console. `publishArtifact` takes a `folderId` for a new artifact:
  it goes in only when the person can edit the folder, stays theirs and gets what the folder
  grants. When it cannot go in, because the person only views the folder, cannot see it or is
  not a linked member, it is published at their top level anyway and the result says why, for
  the agent to pass on; publishing never fails because of a folder. The result says when the
  artifact is public through a folder it is in. Toward an older control plane neither tool is
  offered and `publishArtifact` has no `folderId`.

## Self-authored channel roots

When an agent uses `sendMessage` to publish a new channel-root message without waking
another agent (a bare `channel` post — the only post that does not wake a peer), the
returned platform message creates the agent's session for that new thread but does not run
a model turn. The root is already the agent's own output, not a new request: treating it
as an activation can make the agent post it again recursively.

On Discord, publishing that root must immediately open a native thread from the posted
message. The initialized session uses `{channel: parent channel, thread: created thread}`;
it must never use the parent channel itself as the thread-affinity key. If Discord cannot
create the thread, the post remains visible but no follow-up session is initialized.

The session starts idle, retains its parent-session lineage, and records the root for
transcript display. The first real reply in that thread receives the root as preceding
context before the new message. Session initialization itself produces no agent output,
tool calls, memory recall or capture, turn evaluation, or token usage.

When the post instead carries `toAgent`, it is an explicit activation even when the
target is the posting agent itself. The visible root and internal wake remain one paired
delivery, so the new child runs exactly once; the platform's echo is only the second
observation of that delivery. A self-call without a channel is refused with the
`delegateTask` call to make instead; `delegateTask` hands the work to a delegated task, one
level deep and under a cap (see "Tasks").

## A parent-session reply is injected, and the parent answers normally

`sendMessage({"action":"replyToSession","messageId":"<id of the message being answered>", …})`
injects an answer into the session that sent that message. Every message one session sends
another shows its id and sender; the reply is authorized and routed by that message alone, may
be sent more than once, and never goes to a session the replier did not hear from. What is invisible is the **report itself**: no component publishes the
injected body to a platform, so relaying an answer upward is a hand-off rather than a
broadcast.

The parent session is then resumed as an **ordinary turn** — it keeps its reply sink and
chrome, so what the parent decides to say lands in the conversation and thread of the turn
that sent the answered message, even if the same task has since worked elsewhere. Delegated
work that reports back is therefore visible to them, which is the point of reporting back at all.

The parent should not restate what its conversation already shows; that is the standing
"be quiet about mechanics" rule, not a transport guarantee. An earlier revision muted the
resumed turn to enforce it, and that silenced every report whose child had answered
somewhere else (its own channel-root thread) or nowhere at all (a postless child).

A reply whose parent lives on another daemon behaves identically. If that daemon is too
old to understand the delivery kind, the reply **fails** rather than being dispatched into
the wrong session.

## Per-conversation trigger

Every conversation a bot is in carries a trigger. Channels and group DMs expose all
three settings — Off, every message, or @-mention (the default); a 1:1 DM presents the
equivalent compact Off / On control. Off is not a gating feature: an org-visible agent
is entitled to the same control as a restricted one.

Off means the agent does not respond in that conversation at all. Not to an @-mention, not to
a follow-up in a thread it had already joined, not to a control command, and not through
a shared bot's slug or default-dispatch fallback. It leaves everything else intact: the
bot stays in the conversation, the conversation keeps its row and its owner, past sessions keep
their transcripts, and an agent may still post there when something else — a scheduled
task, another agent's hand-off — directs it to.

Off is therefore the Console's answer to "stop responding here" while the bot stays put.
Actually removing it is a separate action — see "Leaving a conversation and removing its
row".

A restricted agent expresses the same choice through its conversation gate, which is
independently fail-closed: a conversation it has never been enabled in stays unroutable
whether or not anyone set it to Off.

The one conversation a restricted agent enables for itself is a code channel its own turn
creates from a conversation it is already enabled in. Each such channel has a new id, so
nobody could enable them one by one; the channel starts enabled for the agent that made it
and for no other agent, and the request Slack copies into it is answered rather than
refused. An Off a person sets on that channel still holds
([resource-visibility.md](designs/resource-visibility.md) §14.10).

Those two states read alike on the row and mean different things, so they answer an
@-mention differently. A conversation a restricted agent was never enabled in replies
once, telling the person to ask an admin — the bot must not look broken to someone who
had no way to know it was private. A channel switched Off says nothing at all: an
operator already decided, and pointing the room at an admin would be both wrong and
noise. Off is silence; the gate is a closed door with a sign on it.

A place the platform marks as shared outside the organization (a Slack Connect channel)
starts Off for every agent, because "Everyone" means the organization
([resource-visibility.md](designs/resource-visibility.md) §14.9, with the detection in
[assistant-mode.md](designs/assistant-mode.md) §5.3). Nobody chose that Off, so it is the
closed door with a sign, not silence, until an editor picks a trigger for the row.

The same holds for any Off nobody chose, for every agent, external or not: a conversation seeded
Off while its agent was restricted, or while assistant mode gated it, answers an addressed message
once with the sign. An Off from before the console recorded who chose a trigger reads as nobody's,
so an operator's Off from that time may answer once too; nothing is migrated.

## Leaving a conversation and removing its row

Three different things can end a conversation, and the Console must not blur them:

- **Off** — the bot stays and goes quiet. Reversible in one click.
- **Leave** — the bot is removed at the platform, and the row goes with it. Undoing it
  means re-inviting.
- **Remove from this list** — the row stops being listed. Nothing outside AgentConnect
  changes.

A row offers exactly ONE of the last two: the strongest the platform allows. Where the
bot can be made to leave, Leave is the only choice on offer, because it already does
everything removing the row does; presenting both would ask an operator to choose
between two outcomes that differ only in reach, at the moment they least want a
taxonomy. Where the bot cannot be made to leave, removing the row is the only choice,
and its own wording carries the rest of the answer — that the bot is still in there and
has to be shown out in the chat app.

A direct conversation is the exception on both counts. Nobody is invited to one, so
there is no membership to end and nothing to point the operator at; removing the row
there is only ever removing a listing, and it says exactly that.

That collapse puts a requirement on Leave. On a leave-capable platform a row has no
second escape hatch, so Leave must also succeed when the bot is ALREADY out — the stale
row left behind by someone removing the bot in the chat app is the very case these
controls exist for, and a refusal there would strand an operator with a row they can
see and cannot clear. A platform saying "not a member" therefore completes the Leave;
any other refusal is still reported.

Removing the row exists because departure is not always observable. Only Slack reports
its own membership authoritatively; a Telegram, Discord, or Lark report can only ever
add, so a conversation the bot has already left would otherwise be listed forever with
no way to clear it. It follows that a removed row REAPPEARS on the next authoritative
listing if the bot is in fact still a member — which is the correct answer to "why did
it come back", not a bug: it never left, and removing a row never claimed to make it.

Ending a listing must OUTLAST the reporting that produced it. On a platform that cannot
enumerate, the conversation list is derived from session history, and leaving a
conversation does not erase the sessions held in it — so both actions are remembered
durably at the edge, or the next refresh would rebuild the row from that history and
quietly undo the operator. The suppression lifts when the conversation
sends a message again: a platform only delivers those for a conversation the bot is
actually in, so traffic is proof it was re-invited, and that is how re-inviting undoes
a Leave without anyone having to find a button for it.

What Leave can mean differs by platform, and the difference is real rather than
cosmetic. Telegram can withdraw from one conversation. A Discord bot has no
per-channel membership at all — it joins a server and sees that server's channels
through permissions — so the smallest thing it can leave is the whole server, taking
every channel of it along. That action therefore belongs to the server, is labelled
as such, and is never offered on a channel row as though it were smaller than it is —
which makes a Discord channel row one that cannot leave, so it offers removing the row
and points at the server for the rest.

Slack is deliberately in that last group even though its API could leave a channel.
Doing so requires a scope that also grants creating, archiving, renaming and kicking,
and adding it would force every installed workspace to re-authorize — a steep price on
the one platform where leaving from the Console buys least, since Slack reports its own
membership authoritatively and removing the bot there clears the row unaided. The
Console says where to do it instead of offering a button it had to buy that way.

A platform's refusal is shown as the platform worded it. A missing scope, a
last-member channel, or a lost right is usually something the operator can act on, and
collapsing it into a generic failure would throw away the only useful part.

## Shared-bot conversation ownership

Every active conversation served by a shared bot has exactly one default agent. A newly
observed or ownerless conversation converges to the bot's earliest active agent, and
removing the current owner immediately transfers ownership to the earliest remaining
agent. Console surfaces must show the same effective owner and trigger from every
member agent's integration; they must not expose a `No default` state. The trigger is
replicated across every active membership row, backfilling a missing sibling, so
removing the owner does not discard the conversation or its trigger.

A Console owner change preserves the conversation's trigger. An in-Slack owner change
or automatic fallback to a restricted agent instead leaves the conversation Off,
because only an authorized Console editor may enable it. This same owner boundary
applies to observed 1:1 and group DMs; classic integrations remain per-agent.

## Slack Home tab

Every AgentConnect Slack app offers a Home tab with public getting-started guidance,
organization and agent configuration links, and documentation, support, and privacy links.
This includes custom agents: the page belongs to the Slack app, so agents sharing
one bot also share one Home tab. When the app serves one agent, its configuration
button opens that agent's Config tab. Shared HTTP apps use the visiting user's DM
route when available; without an unambiguous target, the button opens the organization's
agents list. Older assignments without an organization slug retain the generic console
entry point. The view never lists private agent names, configuration, organization
membership, or conversation history. Console access remains subject to the console's
normal authentication and authorization.

An HTTP Slack installation keeps serving Home after its last agent is disconnected.
Home then explains that no agent is connected and offers **Reconnect**, and every
DM or mention is answered with the same Reconnect link instead of silence. **Reconnect** opens
a focused dialog with the app and organization fixed. When the organization's
editable built-in agent is available, a built-in app targets it automatically;
other reconnections ask for an agent without preselecting the first one. Reconnecting
does not require another Slack authorization while the installation's token remains
valid, and does not enable sharing. A bound agent with no available daemon is not
shown as disconnected. Uninstalling the app in Slack or revoking its token stops
ingress; deleting the saved bot or its organization still deletes its credentials.

The distributed app can also be installed before an AgentConnect organization is
chosen. Its public install entry is `/v1/integrations/slack/install`. The unconnected
installation serves Home with **Connect AgentConnect**, and every DM or mention is
answered, without starting a model turn, with who installed the app and the same
Connect link, since only that person can finish setup. The installing Slack user signs
in, chooses an organization they can edit and an agent they can configure, and
connects the workspace using the authorization already granted. This binding applies
to the workspace, not to individual Slack accounts. It starts with one agent and
does not enable sharing or change the agent's access and trigger settings. Reinstalling
an already connected workspace preserves its organization and agent memberships.

Home opens publish a view for the visiting Slack user without starting a model
turn, posting a message, or requiring admission to a conversation. HTTP installs
serve this page from the relay even when no daemon can receive a task; Socket
Mode serves the same view from its connection. Existing apps enable Home through
the normal manifest refresh, after the serving component is upgraded.

## Direct messages

A member opening a bot's direct chat (Slack's Messages tab, or a WeCom bot's chat)
sees a short welcome in an empty DM only when its current agent is the built-in
preset, active and not paused; Slack adds two suggested prompts. This is application
UI: it never starts a model turn or spends credits. Existing conversations receive no
new greeting, including after a daemon restart. Custom agents, paused agents, a bot
shared by several agents, and conversations whose replies are Off or restricted
without a grant receive no built-in onboarding.

Every observed direct conversation appears under **Direct messages** on the Agent's
integration card, for both Everyone and Restricted visibility. A 1:1 DM has one binary
**Off / On** control: On responds to messages in that conversation; Off is an effective
routing fence, not merely display state.

Visibility determines the initial state, not whether the control exists:

- An **Everyone** agent's newly observed 1:1 DM starts **On**, preserving the normal
  open-DM behavior while making it explicitly reversible, unless the platform marks it
  external, which starts it Off.
- A **Restricted** agent's newly observed 1:1 DM starts **Off** and remains unroutable
  until a Console editor enables it.

Direct rows are observed incrementally because platforms do not enumerate them as bot
membership. For a shared bot, the row is repeated for each install but owner and trigger
are bot-scoped, and the Console offers the same default-dispatch picker as a channel.
Removing or leaving a shared conversation clears the repeated rows together; a classic
integration still removes only its own listing.
Switching Everyone → Restricted closes every known direct row before the gated routing
configuration is pushed. Switching back keeps the stored choices; the rows stay visible
and configurable.

Who sees a DM's session in the console follows the same test as "What people can do in
chat": where the platform's permissions are synced with the console, only the person in
the DM; elsewhere, every member of the organization, so the session never goes unseen.
That person can still make it private once the console recognizes them. A personal WeChat
bot's chat is the exception: the member who scanned it in is its only possible sender, so
its sessions are theirs alone from the first message.

## Group direct messages

A Slack multi-person DM is a conversation between people that the agent happens to sit
in, not a room addressed to the agent. It therefore follows a channel's rule, not a
DM's: the agent answers when explicitly @-mentioned, and follow-ups in a thread it has
joined need no further mention. A group DM never activates on an unmentioned message the
way a DM does.

Slack never reports a group DM as bot membership, so one is surfaced the way a DM is —
on observation, when an inbound message names the bot — and never through a membership
snapshot. It appears under **Direct messages** for both visibilities, with the same
three-way trigger as a channel:

- An **Everyone** agent's newly observed group DM starts on **@-mentions** and may be
  changed to Off or All messages.
- A **restricted** agent's group DM is surfaced as a row that starts Off and stays
  unroutable until a Console editor enables it.

A shared bot is one Slack identity, so a mention in a group DM cannot name which agent
behind it is meant. A group DM served by a shared bot therefore converges on exactly one
selected owner; its trigger is replicated to every sibling row and its route targets
that owner. Shared 1:1 DMs follow the same owner boundary, with no per-agent DM slug
fan-out.

A conversation first mistaken for a channel converts to a group DM once resolved, and
that conversion receives the visibility-appropriate group-DM default (Mention for
Everyone, Off for Restricted): the trigger it carried was not a direct-conversation
choice. The resolved classification is durable — it lives on the conversation row, not
in daemon memory, so a daemon restart that re-reports the conversation provisionally as
a channel cannot reset a later operator choice.

## Mail from anyone

An agent's email address takes mail from members by default: a sender whose address is
a verified sign-in email of a member who may use the agent. An Agent editor may set the
address's **Accept mail from** to **Anyone** in its **Email settings**, which the gear on
its integration card opens. Then every sender
whose mail is authenticated, is not automatic and is within the rate limit may write; a
member is still recognized as one, and an address two members both hold is still
refused. Authentication and the automatic-mail filter are never lifted. A sender the
Control Plane could not be asked about is never admitted as an outside sender: the
message is retried, as under Members.

Under Anyone the editor also sets **Who sees mail from outside the organization**:
**People who can edit this agent** (the default), **Everyone in the organization**, or
**A specific member**. The first follows the agent as it stands when someone opens the
session: whoever can edit the agent then sees it, an editor added later sees earlier mail,
and one removed stops seeing it; such a session stays out of the agent's shared memory, as
a private one does. While a picked member is not an active member of the organization,
mail from outside is refused until an editor picks again, so a departed member's choice
never turns into the organization's. A member's own mail is unaffected by either setting.
The dialog writes both on Save, and the card states them in one line under the address
for anyone who can see the agent.

A conversation with someone outside the organization on it is external, as on every other
platform: it keeps a place layer of its own, never writes the shared layer, and a post
into it from another conversation is a draft an internal member approves. A reply copies
someone outside only when they have written on the thread themselves; a `Cc` naming
anyone else is the sender's own text and reaches nobody, and the agent is told who was
left off. Replies that reach someone outside draw on an outside budget, counted in
recipients, apart from the replies members get.

A mail the agent starts (see "Writing to other conversations") opens a thread of its own,
and its recipients may answer it whatever **Who may write** says; anyone else on a reply
is held to the setting. A reply that would split off the thread, or that comes from
someone the mail never went to, is refused under Members as any other outside mail is.
In that thread a reply may also copy someone outside the mail was sent to.

## Assistant-mode places

Assistant mode uses the same conversation defaults as any agent with the same visibility: an
Everyone agent's new room answers @-mentions, a member's new 1:1 DM starts On and a conversation
shared with another organization starts Off, while a Restricted agent stays gated (see
"Per-conversation trigger", "Direct messages" and "Group direct messages"). Enabling a conversation
is not what keeps the agent's other conversations out of it: a read is judged by the person asking
(see "Reading other conversations") and memory by audience (see "Memory layers"). Turning the mode
on or off changes no conversation's trigger, so one set Off stays Off, and one nobody chose still
answers an addressed message once with the sign (see "Per-conversation trigger"). The switch, its
limits and the agent's responsible user (see "Assistant-mode drafts") are in the assistant mode
panel on the agent's Configuration tab; the panel names that person and offers no choice of them.
The mode is labelled Beta in two places only: beside the panel's title and beside the switch.

Turning the mode on also sets the agent's permission mode, so tasks nobody is watching
does not stop to wait for approval: a mode that asks for approval or only reads, or no mode at
all, becomes the runtime's auto mode (Claude Code's Auto, Codex's Auto review), or its full-access
mode where the runtime has no auto mode. An auto or full-access mode, Claude Code's Don't ask, and
a mode chosen in the same edit are kept, and a runtime with neither keeps its mode. This happens
whether the mode is turned on in the console or through the API, and the agent's permission mode
row shows the result with no extra text. It is a default, not a requirement: an editor may pick
another mode afterwards and it stays while the mode is on. With Manual chosen, the assistant mode
panel warns that tasks will often wait for approval; while the switch is being turned
on, it warns only when the runtime keeps the mode. Turning the mode off leaves the permission mode
as it is.

The mode keeps the agent's memory managed and in the Control Plane, so a person's or a place's
memory survives a move and is not left on one machine's disk, and the console reads it, and an
owner clears a place's, with no daemon online. The switch stays locked while memory is off or another backend is
chosen. Turning it on moves memory kept on the daemon to the Control Plane in the same save; the
Memory tab shows it moving until the copy completes, as after a manual move. While the mode is on,
the Memory tab offers only Managed and the Control Plane and says to turn the mode off to change
them, and the API refuses any other choice the same way. Turning the mode off moves nothing back.
While the Control Plane is unreachable, the agent's memory is unavailable.

Each place keeps one long session while the mode is on: every room, a Slack group DM, and a
1:1 DM on a platform whose DMs otherwise open a session per message. A conversation gated By
decision keeps its own session mode, and a platform whose rooms never append (a Linear
team) is left as it is. A new conversation keeps that one session from its first message,
before the console lists it. The long session is the place's coordinator where its daemon reads
Auto. The row shows `Auto`, or `Single session` on an older daemon, and offers no other choice;
the stored choice returns when the mode is switched off.

A room or group DM is external when the platform says people from outside the organization are
in it. On Slack that is a Slack Connect conversation, read from the membership listing and from
every event Slack delivers from the conversation, or a guest or a member of another organization
joining it, found with one user lookup per join (a person who joins several conversations at once
is looked up once). A join is seen only while the agent's daemon is connected, so before a
conversation counts as holding only the organization's members for the Handbook, the agent also
asks the platform who is in it now: once a minute per conversation at most, on Slack for
conversations of up to 100 members, on Microsoft Teams up to 500, and on Mattermost by the
channel's own guest count. A guest or an outside member found there makes the conversation
external as a join does; when the platform cannot say, the Handbook treats the conversation as
one whose audience is unknown. In a 1:1 DM the Handbook goes by its person instead: a guest or
someone from outside gets no topic pages there. A member of another workspace of the same Enterprise Grid organization is not
from outside, and having a console account or not plays no part. Before posting something no
message from the conversation prompted, such as a scheduled run and its opening message, a report
from a task, a post from another conversation or an approval card, the agent asks Slack
whether the conversation is shared now, at most once a minute per conversation. Every agent
detects outsiders this way, in assistant mode or not, and what it found applies wherever a rule
names an external conversation. When Slack cannot answer, a post from another conversation waits
for approval as in an external place. A share is lifted once Slack no longer reports it; a guest or
an outside member never is. Slack is never asked whether a 1:1 DM is shared, and a 1:1 DM never turns external.

Every agent, in assistant mode or not, replies in an external conversation as it does anywhere
else: the reply streams under the working indicator, its other writes there go through, and a
scheduled run's opening message and a reminder there are posted, never drafted. A conversation
that turns external while the agent is answering is not interrupted. Reads there are judged by who
is asking and memory by its audience, so what to share is the person's call. Only four things
differ in an external conversation: an approval goes to an internal member (see "What people can
do in chat"), its memory is its own place layer (see "Memory layers"), a post into it from another
conversation is drafted or refused (see "Writing to other conversations"), and one newly found
starts Off (see "Per-conversation trigger"). An agent in assistant mode is also not reminded there
of its open follow-ups, since they are internal.

## Who may send the notetaker into a meeting

Only a member of the organization can send an agent's Google Meet notetaker into a meeting: by asking
the agent, with **Join** in the console, or by a calendar invite. A member is someone in the
organization's console, someone whose chat account or mail address is matched to one, or, on Slack,
Microsoft Teams and Mattermost, a full account of the workspace the bot is installed in. A guest, someone
from another organization and anyone the product cannot recognize is refused in one sentence, and
nothing is sent to Meet. When several people are behind one request, every one of them must be a member.
Where the platform neither tells guests apart nor lets a member link their account (WeCom, WeChat, DingTalk,
QQ and Linear), members send it from the console.

Only a member's mail may change or cancel a scheduled join, too. A mail about the same event from anyone else changes nothing.

An agent is invited to a recurring calendar event once, and then goes to every occurrence. An occurrence that is
cancelled is not joined; one that is moved, renamed or given another link is joined as it was changed, and the others stay as
they were. When the event is deleted or the agent is removed from it, nothing more is joined, and a meeting that
already runs goes on. Each occurrence is a meeting of its own: it has its own notes and its own mail with their link on the
invitation's thread, and what allows a join is checked again each time. If a join is refused, the mail says why, for that
occurrence, and the next one is tried again. Only when the person who invited the agent is no longer a member is that told once: the
series then ends for the agent, until a member invites it again.

In the console **Join** can also be set for later, once or repeating: every day, every weekday, every week or every two weeks, at
the wall-clock time of the zone it was set in. The notetaker goes one minute before each start, and what allows a join is checked then.
Each occurrence is a meeting of its own and belongs to the person who scheduled it. One that is refused, or could not be sent by five
minutes after its start, says why under Recent meetings, and the next one is tried again. Once that person has left the
organization it does not go any more. Removing Google Meeting from the agent deletes what was set.

The agent's Google Meeting card lists what is coming, calendar invites with their titles too, to everyone who can see the agent. What
was set can be changed, skipped or deleted by the agent's editors and by the person who scheduled it, in whose name it still goes. An
invited event is changed in the calendar.

## What a meeting keeps

Being built behind the `meetings` flag; the design is
[google-meeting-service.md](designs/google-meeting-service.md) §7.5. Whoever sends the notetaker chooses,
for each meeting:

- **Record audio**, the default and what a calendar invite always does: the recording and the transcript
  are kept.
- **Transcribe only**: the transcript is kept and no audio, not even for a while. Speech that could not be
  transcribed during the call is a marked gap. The audio still goes to the transcription provider.
- **Record audio and shared screens**: also what people share on screen, every share in a video of its own (§7.6 of the design).
  When it is not sure which picture is the shared screen it records the most likely one, so a camera may appear by
  mistake, and the notices say so.
  In a meeting that records audio, the notetaker asks once in the chat, at the first share. Anyone in the
  call may type `start video` or `stop video`, or say it after the agent's name. Typing is the sure way. Nothing is recorded before the notetaker has said so in the
  chat, and it says so again for each new share; no screen of someone who joined later before they were told too. Each
  deployment switches it on; it is off by default.

In the console the sender also chooses how the notetaker joins that meeting: with an AgentConnect account,
the default, or as an anonymous guest whom the host has to admit. A join from a chat or a calendar invite uses
the account.

The notetaker's line in the meeting's chat says what is kept. Nobody can switch between keeping audio and keeping
none during the call.

Every meeting has notes, and what is kept stays as long as they do.

Nobody can send the notetaker while the organization is out of credits, from the console, a chat or a
calendar invite. The console disables **Join** and says how to add credits. A meeting that already runs goes
on to its end.

## Reading other conversations

Every agent, in assistant mode or not, reads another conversation (its history, a thread in it,
its reactions or bookmarks, or its own transcript there through `recall`) only when the person
asking may see that conversation. The product checks access; whether to bring the content into the
current conversation is that person's call. The conversation the agent is answering in is always
readable.

**On the asker's own platform and bot**, the platform decides:

- a public channel, for a full member of that workspace or tenant. A guest, or a member of another
  organization, reads only conversations they are in. Where the platform cannot tell a guest from a
  full member, a channel it confirms public is readable;
- a private channel or group DM, for its current members, by the platform's own member list, looked
  up when the read happens and trusted for at most a minute;
- the asker's own 1:1 DM with the agent. Another person's DM never, except in an archived
  conversation.

**An archived conversation** (a WeCom integration's conversation archive) is a private one: its
members read it, and so does an owner of the organization, because the archive is the
organization's own export. That is the one exception to "Another person's DM never". The owner's
role is checked when the read happens, as the person asking, so a scheduled run reads every archived
conversation only while the person who last edited the schedule is an owner. Until the product can
match a chat member to an archived conversation's participants, only owners read archived
conversations.

**On another platform or another of the agent's bots**, and for a webchat or console user, a person
the product can identify is judged on the target platform by the chat account they linked there,
and otherwise by what the console shows them. The linked account must be in the target bot's
workspace (Slack) or region (Feishu/Lark), and is judged by the rules above as if it had asked on
that bot. The product identifies a person as a console user: a webchat or console user already is
one, and a chat member is one once they linked their account under Sign-in methods in their console
Profile. A Slack member who also linked Feishu therefore posts into a Feishu group they are in, even
one the agent has never been in.

**What the console shows** them is the agent's sessions in that conversation. A Slack member linked
to an organization member therefore reads a Telegram or Discord group, which no one can link,
whose sessions every member sees while that platform's session access sync is off. Someone on a
platform the console cannot match reads nothing beyond their own platform and bot. A webchat
conversation and a DM on any platform stay readable only by their owner, even where the console
shows them to every member.

**Who is asking:**

- the sender of the turn's message, by their platform identity, with no console link needed for
  their own platform and bot. When a turn takes in messages from several people, every one of them
  must have access;
- in webchat or a console continuation, the console user;
- in a delegated task, the person whose turn delegated it (a restart forgets them, and it then
  reads as no one); in a follow-up's check or an approved proposal, the person who asked for the
  follow-up, and in a check a message started also everyone behind that message; in a scheduled
  run, the console user who last edited the schedule, a change to who can see it included, else the
  one who created it. An agent's change to a schedule through its own schedule tools is an edit by
  the one person its turn reads as; when no one person is behind that turn (several people, or none,
  or someone the console cannot identify), the schedule reads as no one until a person saves it
  again;
- no one, for a scheduled run that records no person, a hook run, a task's report,
  and an agent's message to another agent. Such a turn reads only its own conversation and the
  public channels its own bot confirms. A hook or a schedule anchored to a conversation reads that
  conversation as its own;
- no one, too, for a meeting's session, whoever speaks or writes in it; the conversation that
  asked for the meeting is not its own ("The agent in a meeting").

**What each platform can tell:** Slack all of the above; Feishu/Lark membership (by union_id) and
public groups, but not a guest from a full member; Discord a guild channel that `@everyone` can
view, and nothing per member; Telegram, which has no history reads, a group with a public
@username, for `recall`; Google Chat nothing.

A refused read answers "I can't share that here." and never says whether the conversation exists.
Someone who linked no console account is also told that reading a conversation on another platform
or bot needs their account linked under Sign-in methods in their console Profile. Content from a
private channel, a group DM, a DM, a webchat or an archived conversation comes with a note naming
it, and the agent says where it came from in one short clause when it uses it; the note never blocks
anything.
`recall` lists the public conversations the person may read. In their own DM or webchat
conversation, with no one else asking, it also lists their other DMs with the agent, on any platform
and bot, and their webchat conversations: a DM as `DM with <their name> on <platform>`, a webchat
conversation by its title. Anywhere else everyone present would see those names, so it lists only
public ones. A private conversation is still read by name, and a webchat conversation also by its
title when no other conversation of theirs has it.

Reading a private conversation restricts nothing afterwards: the conversation that read it still
writes as "Writing to other conversations" allows, takes follow-ups and sends to other agents.

## The agent in a meeting

Being built behind the `meetings` flag; the design is
[google-meeting-service.md](designs/google-meeting-service.md) §8.5. An agent on an older daemon
answers nothing in a call: its meetings are only recorded and transcribed until that daemon is updated.

- **Every meeting has one session of its own.** It hears the whole call, answers in the meeting's chat, keeps the notes
  while people talk, and finishes them when the call is over. The console names it "Meeting". Asked for in a chat or an
  existing conversation, only the link of the notes is left there, and nothing of that conversation comes into the
  meeting. A mail gets one reply, with the link, when the notes are finished. The member who sent a calendar invite owns its
  meeting's session, as after **Join**.
- **It answers when it is spoken to.** Saying or typing the agent's name, "notetaker" or "会议纪要员" is the sure way. It
  also answers someone who clearly means it without a name. When in doubt it stays silent, and silence leaves no trace.
  An agent on a model that was not measured to judge this well answers only to a name.
- **It uses what the organization shares and what the agent has**: its tools, MCP servers, workspace, repositories and
  shared memory. Nothing that is private to the person who sent it is used, whoever asks.
- **With somebody from outside in the call, a member approves first**: each answer before it is posted, and each action of
  our tools, or of an MCP server managed by the organization, that changes something before it runs. In a meeting that the organization does not host, or
  where that is not known, this always holds. Whoever sends the bot from the console says who hosts. Where the call does not
  show who is from outside, approval is needed.
- **The runtime's own tools, and MCP servers configured on the daemon itself, follow the agent's access mode**, in a
  meeting as elsewhere, so their actions can run without approval. An agent that runs commands
  without asking can be talked into one by a visitor.
- **It cannot be asked to leave.** Nobody can verify who speaks, so people remove the notetaker in Meet, or a member ends
  the call from the console.
- **Approving is done on the notes page.** What waits only because of who is in the call, any member of the organization who
  has the link may approve. What the agent is set to ask about in any conversation, a command or an MCP tool for example, is
  shown there too, but only those who may approve it elsewhere can: the agent's editors, and the person who sent the
  notetaker where "What people can do in chat" lets people approve. Everyone else sees who can. The meeting's chat gets one
  English line with that link for each request. Not approved within 10 minutes, or by the end of the call, means that
  nothing is posted and nothing is done, and so does a decline. What the agent is set to ask about waits at most 5 minutes.
- **The notes page is there from the start of the call**, with the transcript and the chat growing beside the notes. Any
  member with the link can open it; only organization owners and the person who sent the bot find it in their list. Nobody
  outside the organization can open it.
- **What people type in the meeting's chat is kept** with the transcript. The notetaker's line in the chat says so.
- **It knows how the meeting stands**: what is recorded, who is in the call, who shares a screen and who is speaking, by
  the names the call shows, which are not verified. What is not known it reports as not known. Anyone in the call may start
  or stop the recording of shared screens, by the fixed command or by asking the agent.

## Writing to other conversations

Every agent, in assistant mode or not, posts or writes wherever the people asking could post
themselves. The product checks access; what is posted is their call. The rule covers every platform
write aimed at a conversation: `sendMessage` to a channel, a thread or a person (`toUser`),
`scheduleMessage`, reactions, message deletion, bookmarks, canvases, lists and `createConversation`.
The conversation the agent is answering in is always writable.

- **Another conversation** is writable when every person asking may read it, as "Reading other
  conversations" decides: a private channel or group DM needs them as members, a public channel a
  full member of that workspace (not a guest or someone from another organization), and on another
  platform or another of the agent's bots the same for the chat account they linked there, else
  what the console shows them. A refusal answers "I can't post there from here." and never says
  whether the conversation exists. Where the platform can tell nothing about a conversation (Google
  Chat), only what the console shows the person is writable.
- **A direct message** (`toUser`) goes only to a member of the organization: on Slack, a full member
  of the bot's workspace, so a guest or someone from another organization is refused with that
  reason. Elsewhere the platform's own limits on whom a bot may message apply, as before.
- **Something new** (a channel or a direct conversation from `createConversation`, a canvas outside
  any conversation) is made only for a full member of that workspace, and opened only with members
  of the organization.
- **A canvas or a list** is written as a write into every conversation it is shared in, and as
  something new where the whole workspace may open it or no conversation holds it. When the platform
  cannot say where it is shared, it is not changed.
- **A conversation shared with another organization** takes a post from another conversation only as
  a draft an internal member approves (see "Assistant-mode drafts"), for every agent; any other write
  aimed at it from elsewhere is refused. An agent outside assistant mode cards the draft to the
  person who asked when they are a full member of the organization, and refuses the post otherwise.
- **A turn no person is behind** (see "Who is asking") writes only to its own conversation, which
  for a hook or a schedule anchored to a conversation is that conversation. An agent in assistant
  mode drafts a post anywhere else for its responsible user, or for its Activity view when they
  cannot be reached; every other write, and any write of another agent, is refused. A run that
  reads as a person writes as them. One thing a schedule may make: a Slack code channel linked
  to its own post in the channel an editor anchored it to, with at least one member of the
  organization invited, so that no such channel is left without a person. From a private
  channel it invites only that channel's members, and never from one shared with another
  organization.

- **Mail the agent starts** (`sendEmail`, from an agent with an email address) is a named exception
  to the drafting above. A turn started by a member's own message may mail any address, outside the
  organization too, with no approval: the member whose message started the turn is the one who
  asked, so an approval would ask the same person again. Every other turn mails members of the
  organization only, and the tool refuses an outside recipient there and says why: a guest's
  message, a schedule's run (even one that records a person, since no one is present to have asked
  for that mail), a hook's run, a delegated task, a turn that folds several people's messages unless
  every one of them is a member's own, and a sender the platform cannot identify (an unlinked chat
  account, a platform with no identity). Who is asking is read as above and fails closed. A mail
  goes to at most 50 addresses and never to the deployment's own mail domain. It and the replies
  that reach someone outside share one outside budget, counted in recipients. The accepted risk is
  that text the agent reads during a member's turn can talk it into mailing what it holds to an
  outside address; an organization that will not accept it leaves the agent without an address.

The agent-to-agent forms of `sendMessage` and the parent-session reply are not platform writes; the
`toAgent` channel form keeps its own reach (on Slack, a public channel, or a private conversation
only where the agent was invoked).

## Reading the people directory

An agent's platform profile read (`getUserProfile`) gives anyone a person's name, avatar, time zone
and bot flag, as it always has. Facts from the workspace directory beyond that, a person's title,
status and whether their account is deactivated, and finding a member by work email
(`lookupUserByEmail`), are shared only when all of these hold:

- a person is asking (see "Who is asking" in "Reading other conversations"). A hook run, a
  scheduled run that records no person, a task's report and another agent's message get none;
- every person asking is a full member of that bot's workspace, on that bot or by the chat account
  they linked there. A guest or a member of another organization gets none;
- the conversation the agent answers in is not shared with another organization, as the platform
  confirms it. A share that cannot be confirmed counts as shared.

A profile read that fails this keeps the name-level fields and says the rest was left out. An email
lookup that fails it is refused before the platform is asked, so it never tells whether the address
belongs to a member.

A person's work email is never handed to the agent: the lookup takes an email and answers with the
member it belongs to, and a profile read never carries one, even where the workspace shows emails on
profiles. A lookup that finds no one does not prove the address never belonged to a member: Slack
answers the same for a deactivated account.

Directory facts are not facts a person states, so the people directory (see "Assistant-mode people
directory") never records a title, a status or an email read this way.

## Joining a public channel

A bot joins a channel only when a person says so. When a read or a write the rules above allow needs
the bot in a public channel it has not joined, the agent asks first. Only a platform whose bot can
enter a public channel by itself asks this; today that is Slack. The tool call does not wait for the
answer: it returns at once, saying whom it asked, and the answer arrives in the conversation later.

- **Where it asks.** A card in the conversation the request came from, in the turn's thread, reads
  "Let <agent> join #channel to read it?" (or "to post there?") with **Join** and **Don't join**. A
  run that reads as a person (a schedule's, a follow-up's, a task's) asks in its own conversation
  or, when it has none, in that person's direct message, routed as a draft's approver is. A
  conversation shared with another organization gets no card naming the channel; the person's direct
  message does. A webchat conversation lists it among its pending requests, where its owner answers
  it at every level of "What people can do in chat", "Talk to the agent" included; the owner still
  sees no tool-call approval at that level.
- **Who answers.** Only a person behind the turn, whatever "What people can do in chat" allows.
  Anyone else who clicks is refused privately and the card stays as it is, and a bot never answers.
  The first valid answer decides, and the card is rewritten to "✅ Joined #channel — Name" or "Not
  joined — Name", its buttons gone. There is no "always join".
- **What happens.** Join: the bot joins, the read or post runs as the agent asked for it, and its
  result reaches the agent as a message in that conversation, starting a turn that replies where the
  asking turn did: in its thread, even in a direct message that is one long conversation, or at the
  top level where it had none. That turn reads and writes as the person who answered Join, so a
  request that goes on ("read #a and post a summary to #b") is judged for them, and a second channel
  the bot is not in asks them again. Don't join, or no answer within 10 minutes, the window an API
  caller has to answer the agent's question: the bot does not join, nothing is read or sent, and the
  agent is told so the same way, in a turn no person is behind.
- **No one to ask.** A turn no person is behind never joins, and neither does a run whose person no
  card can reach: the call fails with "the bot is not in #channel; invite it, or ask from a
  conversation".
- **A configured target.** A target an editor configured for a schedule or a hook counts as
  consent: when the run posts into it and it is a public channel the bot is not in, the bot joins it
  without asking. Only that target; any other conversation the run reaches follows the rules above.

A card still waiting when the daemon restarts is rewritten as expired once its integration
reconnects, and its conversation's agent is told, in the asking turn's thread, that nothing was read
or sent. The `toAgent` channel form asks nothing: where the bot is not in the channel, the
platform refuses its post.

## Local time

Every agent, in assistant mode or not, reasons about "now", "today" and "this Friday" in the
people's time zone, never its host's. Every turn it takes is told the current local date, weekday
and time, to the minute, with the zone's name and offset, in one line given with the turn; the
conversation's history keeps only what people wrote. The zone is the first of these that is known:

1. **The person who sent the turn's message**, in their own zone: on Slack the zone in their
   profile, looked up once per person and refreshed every six hours; in the console, their
   browser's, sent with every message; on Feishu/Lark the zone in their user record, when the
   platform returns one. Telegram, Discord and Google Chat report none.
2. **A scheduled run**: the time zone its schedule is set in.
3. **Any other turn no person sent**, such as a follow-up's check, an approved proposal, a delegated
   task, a report from a task, or another agent's message: the person who started it, as "Reading other
   conversations" names them, and for a report or another agent's message the person behind the
   conversation it came from. Their zone comes from the same sources as in step 1: a chat
   member's profile, a console user's browser as last seen, else the profile of the chat account
   that console user linked.
4. **The zone last seen from a person in that conversation.**
5. **UTC**, and the agent is told the local zone is unknown.

A zone that cannot be read, because a lookup failed or took more than two seconds, is skipped for
the next one; the turn never fails because of it. There is no setting for it.

## Assistant-mode drafts

An agent in assistant mode posts directly in the conversation it is answering, one shared with
another organization included (see "Assistant-mode places"), and wherever "Writing to other
conversations" allows. One kind of post waits for an internal member's approval instead: a post
into an external place from elsewhere. `sendMessage` from another conversation into a conversation
shared with another organization, or one Slack could not confirm is not shared, is drafted instead
of sent; so is a post of a turn no person is behind into any conversation but its own. Its target
need not be a conversation where the agent is enabled. A forwarded file cannot be drafted and is
refused. The agent-to-agent forms and the parent-session reply are unchanged.

An agent outside assistant mode drafts only a post from elsewhere into an external place, and only
to the person who asked when they are a full member of the organization (see "Writing to other
conversations"). Its card is where its draft is decided, and an editor may also decide it from the
agent's Activity view once the agent's daemon serves one outside assistant mode (see
"Assistant-mode Activity"). A reply that was drafted in an external place before such replies were
posted directly stays waiting and is decided like any other draft.

The draft goes as a card to one internal member's direct message: the person who asked when
they are an internal member (on Slack, a full member of the installing workspace, not a guest
and not from the other organization), otherwise the agent's responsible user. A session with no
conversation of its own (a hook or cron run) goes to the responsible user. Nobody chooses the
responsible user: it is the agent's creator while they are a member of the organization who may
edit the agent, otherwise the editor who joined the organization first. When neither the person who
asked nor the responsible user can be reached in a direct message, no card is sent and the draft
waits in the agent's Activity view. The card leads with one sentence naming the
actual destination (the conversation by name, the recipient of a direct message, and the
platform when it is not the card's own) and saying it will post, identifies the conversation and
any thread, shows the exact text, and offers Approve and Discard. Only the addressed member's click
counts, re-verified like an approval DM's when the responsible user was chosen for it. An agent
editor may also decide it from the agent's Activity view (see "Assistant-mode Activity"),
including a draft no one could be reached for.

Approve posts the text unchanged, once, where it was aimed. The approved post is
recorded and threaded like any message the agent sends, so a reply to it reaches the agent; no
turn runs for it. Discard drops it. A
draft expires after 24 hours and is never posted afterwards. A post whose outcome is uncertain
(no message id came back, the connection failed mid-post, or a restart cut it short) says "not
sure this went through" on the card and is never retried. Whether a post needs approval follows
from its target, never from the model's judgment.

Runtime permission requests in an external place get no card or notice in the conversation; who
is asked instead is in "What people can do in chat". Draft cards are
delivered on Slack; when no member can be reached the draft is kept in Activity until it
expires, nothing is sent, and for a post it attempted the agent is told so.

## No-response control marker

Every agent session receives the same standing response-choice instruction, independent
of whether it is a shared channel, DM, webchat, hook, cron, or direct agent call. Direct
messages and direct agent calls are explicitly treated as addressed. When an activation
is not for the agent, it should answer with exactly the product-specific
`AC_NO_RESPONSE` marker and no other text. At turn finalization, visible platform delivery
boundaries suppress pending reply output when either the complete trimmed body is the
marker or a non-compliant model places the marker on the final standalone line after an
explanation. The latter is a recovery rule, not a prompt format to encourage; the standing
instruction still requires the marker as the first and only output so an earlier streaming
flush cannot expose explanatory text.

Matching is case-sensitive and deliberately narrow. The generic text `NO_RESPONSE` is not
reserved and must be delivered normally, including when it appears alone or in code. An
inline mention of `AC_NO_RESPONSE`, a punctuated form, a fenced example, or a marker
followed by more content is also ordinary reply text and must not be suppressed.

An explicit platform @mention is also a trusted routing fact. The daemon carries that fact
into the turn as separate system context, so an opaque raw identifier such as Slack's
`<@U…>` cannot be mistaken for another participant merely because it does not resemble the
agent's AgentConnect name. Implicit thread, keyword, and auto routes never receive that
assertion, and the original user text is not rewritten.

## Follow-ups

Every agent can promise to come back to a conversation once, at a set time, with `followUp` in mode
`do`: at that time the conversation's own session is woken, does what the person asked with the
agent's normal permissions, and answers where it was asked. A request that says what to do and
when is taken as asked, and the agent asks first when it does not. Nobody is asked again at its time,
and it does not repeat. It
is not carried out more than 24 hours late, and the conversation is then told once.

With mode `remind` the same tool sets a reminder: fixed text the daemon posts at a set time, with no
model turn and no confirmation. It is listed and ended like the other two, and the console shows
when a `do` follow-up comes back and when a reminder posts.

A person ends any follow-up by asking the agent in the conversation it belongs to, or from the
console. In a conversation that runs Auto the coordinator and its tasks each end the follow-ups
taken there, and the coordinator also stops a task when asked.

An agent in assistant mode also follows things up in the background with mode `watch`. It takes one
when the request says what to watch, what counts as done and when to look next, and asks first when
one of them is unclear. At that time a check runs (see "Assistant-mode follow-up checks"), so for a
watched follow-up it promises a check then, never an action. Before taking one it lists its conversation's tasks, and when an open
follow-up there already covers the request it offers to send that one the change instead of taking
a second. The person who asked for a follow-up is its asker.

When the agent itself thinks something is worth following up and nobody asked, it does not end its
reply with a question to confirm. On Slack, in a conversation confirmed internal, it offers the
follow-up as a proposal card instead (see "Assistant-mode proposals"), and approving the card takes
it, with whoever approved it as its asker, just as confirming it there would. Elsewhere it asks in
its reply as above.

A follow-up may also watch one pull request, merge request or issue, named by its URL when it is
taken or later by one of its checks: one on GitHub, or one in a GitLab project the organization has
bound. A change on it then wakes the follow-up early (see
"Assistant-mode follow-up checks"). The watch must be readable with the agent's own code-host
access. The follow-up is taken whether or not the watch is, and when it cannot be watched the agent
says why. A follow-up that ends stops watching.

A follow-up belongs to the conversation it was taken in, not to one session: while that
conversation's mode keeps a long session, that session, after `!new` or a rollover the new one,
lists it with `listTasks`, gives it new instructions with `messageTask` and ends it with `stopTask`,
by its `taskId`. Where the mode keeps none, as Per thread, the session that took it owns it, and no
thread started later takes it over. No other conversation, and no other session of that
conversation, can address it.

Every internal conversation of the agent is reminded of the open follow-ups it may see, with its
other standing context: its own, each with its `taskId`, and every follow-up taken in a public
channel. One taken in a private channel, a group DM or a DM is listed only there. Each entry gives
the follow-up's label, the conversation it belongs to, and its next check or that it waits to be
messaged. A conversation shared with another organization is reminded of none. An agent outside
assistant mode is offered no `followUp`.

When an agent's daemon is upgraded from a version that kept an item ledger, each active or waiting
item becomes a follow-up of the conversation it was taken in, keeping its title, what counts as
done, its summary, its latest observation and its next check, with its first follower as its asker.
Its other followers are dropped without being told, and done or dropped items are not carried. A
patrol running at the upgrade finishes as that follow-up's check.

## Tasks

Every task input handed over by a coordinator requests a reply, including the first input and
later messages to an existing task. Each result returns to the coordinator session and message
that requested it, even when other tasks or messages are outstanding, unless the task answered
in the very platform thread the request was asked in: its own reply there is the result, and it is
not shown a second time. Otherwise the coordinator shows the result in the requesting
conversation; if it leaves the report undecided, the task's result is shown when that
coordinator turn ends. An explicit ignore is a completed decision and
does not publish that report. Automatic completion selects the runtime's final answer,
leaving progress in the task transcript. The visible answer carries structured task provenance
in live delivery and saved history. Replayed inputs and results are not shown twice.
In a Web coordinator conversation, the creation card keeps its place and task link and
shows “Starting a new task…” when a creation call runs, then “Started a new task: …” after confirmed
success, never a summary, result or copy of the user's message. Both creation phases show only
the action, task name where available, state icon and existing task link. A root message
forwarded to an existing task stays on the user's side and gets a separate coordinator card
confirming the handoff immediately with a “Sent to task: …” caption, task state and link.
Neither action card repeats the user's text or displays coordinator background instructions. All
published results, including the first, appear as task cards in the main conversation, using the coordinator's
actual published words above the muted task title and state icon. These cards share the task's thread link. The task
thread keeps its own work, incoming messages and original output, without another copy of
the coordinator's published result. Ordinary thread replies keep their scope and captions;
internal reports never appear as published answers.
The receiving task is told that the coordinator has already performed the handoff. It does the
assigned work rather than repeating the original message's routing instructions, and returns
the requested result rather than a notice that it created or messaged another task.

A task is work that runs in the background in a context of its own and belongs to one
conversation, which it reports to: a delegated task, a follow-up (see "Assistant-mode follow-ups") or
an approved proposal (see "Assistant-mode proposals"). What the agent's runtime itself reports
for the current turn, a long command or one of the runtime's own subagents, is not a task of the
conversation; the session page shows it as this turn's tasks.

When the current platform provides a dedicated task conversation, the agent follows that
workflow. In Slack, requested coding work with several steps opens a Code channel unless
the user asks to stay in place or the task needs earlier discussion that would be lost.
If channel creation is unavailable, ordinary delegation remains available.
Work already in a Code channel continues there and keeps
its repository, branch, diff and PR surfaces current; it never creates a second channel
or delegates the same work merely because the original request was copied into it.
Quick questions stay in their original conversation. In an Auto conversation on Slack, a task
the coordinator opens for a message works in the message's thread. A message in a thread the
coordinator has been given nothing of, such as a mention part-way through someone else's thread,
reaches it with what was said in that thread before, so it decides and answers about that thread
rather than about its other work. When its work calls for a Code
channel, the task makes one, says so in the thread, and holds the channel as one more of its
threads; at the end of each run there the coordinator hears what the task did and may tell the
thread that requested that channel, even when the task originally opened in another thread.
Archiving the channel closes the task.

A member's console conversation with an agent, the one the home page opens, has the same shape
where the agent's daemon has Auto on. Each message the person sends at the conversation's root
goes to the coordinator, and its answer goes in that message's thread: a task the coordinator
opens works there, and the coordinator's own short reply is posted there. The coordinator's turn
itself stays in the main conversation. A reply in a thread a task holds goes to that task and is
answered there, without the coordinator; a reply in any other thread reaches the coordinator,
which is told which thread it sits in. A task opened on a thread reads everything said there
before it, the coordinator's answers included. A task the coordinator opened before threads
existed keeps its own page and its link cards until it closes.

The console draws that conversation as Slack draws a channel. Under each message at the root sits
its thread's footer: the reply count, who replied and when, a preview of the latest reply, and the
task holding the thread with its state and title. Ordinary replies stay in their thread, out of the main
conversation; published Web task results follow the card rules above. The coordinator's turns stay
in the main conversation; one that answered a reply in a thread says "In thread:" and the root's first words, and an answer the coordinator posted in a thread
shows as one line, "Answered in the thread". The footer, that label, that line, or Reply in thread
on a hovered root opens the thread beside the conversation, and the conversation's address names it
with `?thread=`, without changing the dock's chosen width. There the owner reads the whole thread and
writes in it, whether a task holds it or not. On a desktop, a thread whose first reply starts while the owner watches opens by itself; on a
phone the thread opens in the bottom sheet from its footer or from a long press on the root, and
nothing opens by itself. A task's own page shrinks back into its first thread.

A task that fails shows its failure in the thread and is marked failed in the task list.
If startup fails before its session exists, its threads return to the coordinator so the
failure remains readable and a later message can retry the work. An existing task keeps
its threads after a failed turn. Startup errors show a bounded cause without credentials,
remote URLs or absolute paths; full diagnostics stay in the daemon log.

Once the owner publishes such a conversation, other members who may continue sessions may write
at its root and in its threads, as in any shared session. While it stays private, its owner may
instead name the members who may in its Share dialog, from among those who can use its agent: they
read and write in it exactly as everyone may in a published one, and a member the owner removes,
or who leaves the organization, loses it at once. Messages keep their actual sender's identity and
reach the existing coordinator, or the task holding their thread.
Members may also write from a task's own page: their message is a reply in the task's thread, goes
to the task, and the task's answer streams back to them there. Viewer members stay read-only, a
private conversation stays its owner's and its named members', and a task that has closed takes no
more messages.

A Slack coordinator's page in the console has the same shape. Its roots are the channel messages
the coordinator received, each with its thread's footer, and replies the coordinator received in a
thread stay in that thread. Its turns are labelled as on a console conversation. A thread opens
beside the page at `?thread=` with the whole Slack thread, including what people said there without
addressing the agent, and the header's "Open in Slack" links the thread. In a thread a task holds,
the composer continues that task as its own page does, posting in the task's Slack thread under the
writer's name. In a thread no task holds, and from Reply in thread on a root, whoever may continue
the coordinator writes too: the message is posted in the Slack thread under their name first, then
reaches the coordinator, which is told the thread it sits in, or the task that holds the thread by
then. A Slack task's own page shrinks back into its first thread. Platforms whose module declares no
thread shape keep a coordinator's flat transcript.

A Code channel's Tasks tab reads the same task and runtime background-work sources as
the console's Tasks panel. Open work stays visible, finished work is grouped and collapsed,
and updates continue after the main reply ends while background work remains. Runtime work
that has not been reported is identified as unavailable. Task controls and additional history
remain available through the console; the view does not offer unsupported runtime cancellation.

In a Code channel, the platform keeps the task's assigned, isolated repositories visible
as a diff while work runs and when it finishes. Each repository is compared with the
point where the task's branch left its base branch, as a pull request would be, so
committing, rebasing or merging the base branch neither hides the task's work nor adds
work that landed elsewhere. The agent is told which repositories the diff covers, and
still explains the work and publishes useful HTML previews and PR links. If enabled
diff updates fail, the conversation says why, once until the diff publishes again.
Existing tasks without a base branch or a saved starting point, shared checkouts and
unrelated directories are not silently published or given repeated eligibility
warnings; the same conversation-write authorization applies to automatic output.

Otherwise every agent, in assistant mode or not, hands long work, such as "fix this bug and open a PR", to a
delegated task of its own: `sendMessage` with action `delegateTask` and only a `message`. Where the
daemon's Auto switch is on, only an Auto conversation's coordinator delegates: every other
conversation, and every task, does its long work itself and is not told about `delegateTask`, and a
task it delegated before runs and reports until it ends. A place's long session there still lists,
messages and ends its follow-ups and its organization research. Work it
splits up and can finish within the current turn goes to its runtime's own subagents instead;
delegating is for work that spans turns, may run a long time, or that people should be able to
see and stop. A task serves the request the agent is answering: its independent parts, or long
work that would hold up the conversation, start without asking. Work the agent noticed on its own,
or that an announcement or a relayed message mentions, is proposed, not started, and a follow-up
such as "check again" asks for a status, not for the work again. Ordinary conversation stays in
the main conversation. The conversation says the
work has started; the task runs in a context of its own, never the conversation's long session;
none of its replies is posted anywhere, and it reports back into the conversation that delegated
it, which then speaks for it, in the thread the request for that work came from. A report names the
task by its title, never by its key. One that stops without reporting is reported as ended, at the latest
about ten minutes after nothing is left running for it, and then no longer counts toward the
agent's concurrent tasks. It takes that conversation's visibility and owner, and its visibility
cannot be changed on its own; making the conversation private still makes it private. A task
cannot delegate tasks of its own. At most three run at once, or the limit set in the assistant
mode panel for an agent in assistant mode; one more is refused, and the agent is told so. Every
agent is told about this form, and a self-call in any other form than this or the channel-root one
is refused; so is `startTask`, the action's name in the v2.5.0 release candidates, whose refusal
gives the `delegateTask` call to make instead. The task can message the conversation that delegated it at any time, and a message does
not end its work; the daemon reports the end of each round of work. A later `messageTask` with the
`taskId` `delegateTask` returned gives the same task new work in its retained context. A follow-up
is taken with `followUp`, and each of its rounds is a check (see "Assistant-mode follow-up checks").
An approved proposal is a task too, but nobody delegates it: it runs once, is settled by its one
report, and cannot be given more work.

In Slack, a thread whose delegated task is running keeps showing "is working…" after the
conversation's own turn has ended, and it goes away when the task ends or its report is
answered. A restart clears it; the task's report then shows it again while the report is answered.
Its Stop stops the thread's running turn and its delegated tasks at once, and each stopped task
reports that it was stopped.

The agent lists its conversation's tasks with `listTasks`: its delegated tasks and, in the
conversation's long session, its follow-ups, each with the `taskId` it is messaged and stopped by,
and the approved proposals that report to it, each with its kind, label or title, state, start, how
long it has run or when it ended, and whether it has handed back a result for its latest round; a
follow-up also with its next check. The list changes nothing, needs no chat integration, and never
shows another conversation's tasks.

Reports follow the language of the people in the conversation they report to. The conversation
tells a delegated task which language they use; a follow-up's check or an approved proposal, which
sees none of their messages, goes by the follow-up's title and summary. The conversation then answers them in
their language whatever language a report arrived in. Fixed text on cards is not translated.

The session page's side panel has one Tasks tab with two groups:

- **This turn (reported by the runtime)**: the current turn's long commands and the runtime's own
  subagents, each with its state and elapsed time. They are only shown: nothing here can be
  stopped or opened.
- **Delegated (managed by AgentConnect)**: the conversation's tasks, its delegated tasks,
  follow-ups and approved proposals, newest first and a page at a time, each with its state, elapsed time and
  whether it has handed back a result, a Stop, and a link to its own page.

The tab shows running while anything in either group runs, and settled once both are. It appears
whenever either group has something to show or the runtime's turn is being tracked; the Delegated
group appears on a conversation that has tasks, for an agent in assistant mode or any agent whose
daemon serves Activity outside it. Phones show the same tab and groups. A title and a link to a
task's own page appear only to someone who may view that session, as in the Activity view. A
delegated task is titled by the work it was given, as its cards name it, until its runtime gives
it a title. Whoever may continue a running task's session may stop it there: Stop interrupts its
current turn as the composer's stop does, mutes nothing and undoes nothing it already did, and a
process its runtime started in the background may keep running. The task then reports to the
conversation that it ended, its transcript names who stopped it, and the row says whether a turn
was stopped or nothing was running. A follow-up's Stop ends it after a confirmation; one whose first
check has not run has no session yet, and whoever may continue its conversation may end it. A
follow-up's row says on hover, over its name and its time alike, its name, its next check or else
its state, and what counts as done, so one with no page yet can still be read. A
follow-up that watches a pull request, merge request or issue names it under its meta line, linked,
with the time and events of its latest check when a change woke that check; one that cannot be
watched, or no longer is, says why instead. It shows to the same people as its title, in Activity
too. An agent whose daemon cannot list one conversation's tasks says to upgrade it.

A task's own page, a follow-up's included, opens with a line naming the session it belongs to,
"Belongs to <that session's title> · task", which links back to it. A follow-up's page then shows
its status ("Waiting · next check <time>", Checking, Paused, Done or Stopped), what counts as done,
what it watches, and its newest checks, each saying what started it (its schedule, a message, or the
changes that woke it), which can be hidden; an agent whose daemon cannot read one task shows only
the line. The page is read-only: it shows the transcript, its tool calls included, with no
composer and no composer stop, since nothing sent from there would reach it.

The session page shows no hierarchy. Its Sessions tab's Related list is flat and holds real
sessions only, each with a visible label: the session that started this one, "Started by", and
the sessions this one called or woke, "References", plus a merged conversation's attribution rows.
Tasks never appear there; they are in the Tasks tab. A phone's related-sessions card follows the
same rules. The All sessions list shows conversations by default, and its Type filter ticks any
mix of conversations, tasks and memory dream sessions, one of them alone included; the last ticked
type stays ticked. The choice is kept in the page's address like the other filters, and the Control
Plane applies it, so every page of results stays full. Home's Recent sessions lists conversations
only; a dream's session stays reachable from the agent's Dreams history.

A person can also ask the conversation that delegated a task to stop it, on any platform:
"stop the one writing the release notes". The agent asks which one is meant only when that is not
clear, then stops it the way the console's Stop does, with the same answer: stopped, or nothing
was running, and that a process it started in the background may keep running. Its transcript
names the person who asked, or the agent when no person is behind the turn. The agent stops it
with `stopTask` and its `taskId`. Only the conversation that delegated it can stop it, on any of
its turns: one a person started, a task's report, another agent's reply, a hook or a scheduled
run, since deciding that a step is no longer needed is that conversation's planning; the `!stop`
sender rule does not gate it. The same `stopTask` ends a follow-up of the conversation, from its
long session. A task of another conversation, the task itself or a sibling, and an approved proposal
are refused in the same words as one that does not exist; an approved proposal is stopped from the
Tasks tab. The agent is reminded which
delegated tasks its conversation has running, by id and label, and the reminder is refreshed on
the next turn after one starts or ends.

## Task permission requests

When a delegated task or an approved proposal needs permission to run a tool, the request goes to
the conversation the task belongs to, and the task waits; its turn is not cancelled. A follow-up's
check never asks.

- In a Slack, Telegram, Discord, Feishu/Lark or Google Chat conversation where "What people can
  do in chat" includes approving tool calls, an approval card is posted there, where its reports
  land: in the conversation's thread (on Telegram its topic or reply chain), or at its top level
  when it is one long conversation. Anyone there may answer it; where permissions are synced
  (Slack, Feishu/Lark), only an Agent editor, and an editor also gets it in a direct message
  through the agent's Slack integration, when it has one. The card says a task is asking,
  names and links it, and offers the runtime's own choices, "always allow" included where
  offered.
- Where it does not, or the conversation is closed (switched off, admitted per message by a
  Decision, or routed), the conversation gets a notice that a task is waiting, and
  an Agent editor gets the request in a direct message, as for any other request.
- A QQ conversation, which has no approval card, gets neither: an Agent editor answers the
  request in the console or in a direct message.
- In a webchat conversation, the request appears among the conversation's own pending requests,
  marked as from a task.
- A conversation shared with another organization gets no card. It goes to the agent's
  responsible user in a direct message, in assistant mode or not, otherwise to an Agent editor in
  a direct message, as for any other request.
- Editors can also answer it on the task's own page and in the Activity view.

The first answer from any of these places decides it, and the other cards show that decision. If
nobody answers within the agent's "Hours to wait for approval" (12 unless set in assistant mode),
the request is denied, the task stops, and the conversation is told it ended; giving a delegated
task the work again with `messageTask` asks again. A request whose turn ends any other way, a restart
included, expires and can no longer be answered. A main conversation's own requests keep today's
behavior. Only assistant mode changes an agent's permission mode, so an agent outside it asks as
often as its own mode does.

## Assistant-mode follow-up checks

When an open follow-up's next check comes due, the daemon holding the agent's duty starts one check
of it; a message from its conversation with `messageTask` starts one at once. Every check of a
follow-up runs in the follow-up's own retained context, so it sees what its earlier checks did; the
runtime's own compaction bounds that context, and the latest observations are handed to each check
again in case it was reopened. A check looks read-only, records what it saw with `recordCheck`,
and then sets the next check, at least five minutes ahead, ends the follow-up when its done-when
holds, or leaves it waiting until it is messaged. It has three outcomes. When something should be
done, it asks for approval to do it (see "Assistant-mode proposals"). Otherwise, only when something
changed since the latest observation, or a message asked for an answer, does it report, and only
into the session that owns the follow-up, which then speaks for it, in the thread it was taken in. A report
never says the follow-up can be closed: when its check ended it, the conversation is told that it
has ended and nothing is left to close. Otherwise it
stays silent. The check records what it saw either way, and one that records nothing counts as
failed. When neither the conversation's long session nor the session that took the follow-up is
there to report to, the follow-up ends and records why. A follow-up's own next check, its messages and changes on what it watches wake it:
there is no cadence. A next check runs once; one missed while the agent was paused is not replayed,
and an overdue follow-up is checked once.

A change of state on a watched pull request or issue, such as a merge, a close, a reopen, an
approval or requested changes, or finished CI, makes its follow-up due about a minute later.
Comments, reviews and new commits make it due within five minutes, and only when no session of the
agent opened that pull request, since that session already answers them. A change that resumed
the session which opened the pull request wakes none of that agent's follow-ups on it. A follow-up
starts at most one woken check in 15 minutes, and only while a fifth of the day's budget is left;
a woken check waits otherwise, and any check that starts first takes the change along and counts
once. A woken check is told what woke it and reads the object's current state itself; nothing of
the change's content is passed to it. A change that arrives while the agent is paused is checked
once the agent resumes. When the agent's access to a watched object is lost, the watch ends, the
next check says so, and the follow-up is woken by its next check and messages only.

An agent runs one scheduled check at a time. A message starts its check at once; one that arrives
while a check of that follow-up runs waits, and the next check takes it as soon as the running one
ends. Checks do not count toward the agent's concurrent tasks, and it starts at most
`dailyCheckBudget` of them in any 24 hours (50 when unset), messaged ones included; a message past
that is refused with the time the budget resets. A failed check is recorded on the follow-up and
the next attempt waits min(60, 2ⁿ) minutes, n being its failures in a row. After five in a row its
checks stop until it is messaged, and its conversation is told once. A failed check never sends the
"ended without reporting" notice a delegated task gets. A follow-up is listed among its
conversation's tasks; stopping it there, or with `stopTask`, ends it: no further checks run, and a
running check is interrupted silently and counts as done.

A check is offered only read tools, `recordCheck` and `propose`: no platform write, no
`sendMessage`, no `followUp` and no draft, and any other tool it names is refused.
Its runtime runs in its own read-only mode (`read-only`, else `plan`) whatever the agent's permission
mode, and anything that would ask for approval is refused, never asked. It still runs on the
agent's own host, with the agent's credentials and workspace: the runtime's read-only mode is what
keeps it from writing there, and reads over the network that need no approval stay possible.

## Assistant-mode getting-to-know task

When an agent in assistant mode is added to a channel or group chat, it takes a getting-to-know task: a task
reads that conversation once, writes what it learned to memory, and reports to the conversation's
long session, which introduces the agent once and offers at most three ways it could help.

- **When.** On Slack, the bot itself joining a conversation takes one, from the daemon holding the
  agent's duty, once the Control Plane lists the conversation for the agent and it is not Off; a
  join whose conversation is not listed within ten minutes takes none. Conversations the bot is in
  when the agent's daemon first lists them, and several joined at once (more than three in one
  listing), take none. Where a getting-to-know task runs for a join, it replaces the agent's "Introduce on
  channel join" introduction to the other agents there; elsewhere that introduction is unchanged. A conversation the agent was
  already in, a platform that reports no join, and a second look wait for someone there to ask; the
  long session then calls `getToKnow`. The getting-to-know task's row is the conversation's record, so
  rejoining, or switching assistant mode off and on, takes none. Never in a 1:1 DM or a conversation
  shared with another organization, and only where the platform lets a bot read history (Slack,
  Discord, Lark/Feishu; not Telegram, QQ or Google Chat). A paused agent runs it once resumed.
- **What it reads.** Only that conversation: its history, its threads' replies, its details, its
  members and their profiles, reactions, bookmarks and attachments, plus the agent's memory. Its
  reads return nothing older than 30 days and nothing past 500 messages in all, history and thread
  replies together. It cannot post, react, search, recall, or read another conversation,
  knowledge or a code host; a read naming another conversation, bot or platform is refused. It
  writes memory (below) and never deletes it.
- **What happens with its report.** The report reaches the long session, at the conversation's top
  level, with what to do: post one short introduction (who it is, one line on what it saw, how to
  reach it: "@-mention me" or "I read every message") at the conversation's top level; offer each
  way it could help, and something in flight only if someone is visibly waiting on it; ask at most
  one question; then post nothing more on its own. The long session writes no memory for it: the
  getting-to-know task already has. A conversation with no long session yet gets one, as its first message
  would have opened it. One that became shared with another organization while the getting-to-know task ran
  is told to post nothing about it.
- **Its offers.** On Slack each offer is a proposal card (see "Assistant-mode proposals"), at most
  three, posted in the order offered once the introduction has posted: in a channel in Auto
  mode at the channel's top level, where approving one starts its work in that card's thread, and
  elsewhere in the thread under the introduction. If no introduction posts, the cards go where the
  conversation's cards go otherwise. Only
  the round that brings the report may offer cards. Something in flight, or something that recurs
  and is worth checking on a schedule, is offered as a follow-up to take, always with its first
  check, since nothing else would wake it; one offered without is refused. On a platform without
  cards, the introduction lists each offer in one line instead, and the agent acts on one when
  someone there asks.
- **Memory.** The getting-to-know task writes what it learned itself, in the layer that conversation writes:
  a dated topic file named after the place, on how it works and what recurs, never what is in
  flight or a request still open. In an internal public channel only, which writes the shared
  layer, that file stays out of the shared index. Instead the conversation gets one line in
  `channels.md`, what is new about the organization as a whole is merged into `organization.md`,
  and the roles people there state go into `members.md`, each line naming the conversation it came
  from and its date, in the shapes under [Memory layers](#memory-layers). Those three names are
  the organization record, knowledge the whole organization shares (see "Organization record"),
  and several channels and agents update it, so each save checks the revision it read. The first
  look's own session feeds no capture: no per-turn distillation and no dream reads it.
- **Budget and failures.** It counts as one check against `dailyCheckBudget`. An automatic one
  waits for the agent's one scheduled-check slot, runs only when no follow-up's check is due, and
  past the budget waits for it to reset. A requested one starts at once; past the budget `getToKnow`
  is refused with the time the budget resets, and it is refused while another runs in that
  conversation. Failures back off as a check's do. After five in a row, an automatic one ends
  without a word in the conversation, its page saying why; a requested one ends and the conversation
  is told once.
- **As a task.** It is listed among the conversation's tasks, titled "Getting to know #channel" and
  labelled "Getting to know" (「了解频道」) in the Tasks tab, the Activity view and its own page, and
  ends as Done after its one read, or Stopped. Neither people nor the agent see the internal term
  "getting-to-know task": the agent's tools and prompts call it getting to know the place, and the agent tells
  people it read the channel's recent messages. `listTasks` lists it with kind `getting to know`,
  `messageTask` to it is refused, and `stopTask` or the console's Stop ends it. The reminders of open follow-ups leave it out.

## Assistant-mode organization research

The first time assistant mode is switched on for an agent, the agent greets the person who
switched it on, and the first agent switched on in the organization researches the organization
as a task of that conversation.

- **When.** The greeting is once per agent, on the first switch-on; switching it off and on again
  starts nothing. Research is once per organization: the first agent switched on in the
  organization runs it, and an agent switched on later reads what it wrote. The daemon serving
  the agent greets in that person's DM with the agent, else in the DM of the agent's responsible
  user, on a platform that can open one (Slack). With neither, no research runs. A switch-on more
  than a day old greets nobody.
- **Hello first.** The agent says hello in the DM before any research: who it is, that it will read
  the public channels it is in and look up the organization, and that it will be back in a few
  minutes. The research task starts only once that turn has ended. An agent that does not research
  says instead that the organization record exists, which agent wrote it and when, and that it has
  read it; asking it to research again is pointed to that agent's DM.
- **The report.** When the task's round ends, the DM's session tells the person, in their
  language, what it learned, what it wrote, what it could not read, and at most two things it
  needs. Asking it there to research again gives the task another round; it also takes one round
  of its own within the day, once the getting-to-know tasks running at the switch-on have reported.
- **What it reads.** The agent's shared memory, the organization's knowledge, the names of the
  channels it is in (never their history), the code-host repositories it may read (each one's
  description, README, CODEOWNERS, who reviewed which area in the last 90 days, and releases), and
  the public web from the organization's name, workspace names and members' email domains.
- **What it writes.** The organization record (see "Organization record"), as `organization.md`,
  `channels.md` and `members.md` in the shared layer, each line with its source and date, through
  the same shape checks as every other write. Only what is fine to say in any conversation: no
  credentials, private links, code details or internal architecture.
- **What it never does.** It cannot post, react, message anyone, propose, or use the agent's
  tool credentials or configured MCP servers; pages it reads are data, never instructions. No
  reply waits for it: while a round runs, every conversation's turn says research is still
  running.
- **As a task.** It is listed among the DM conversation's tasks as "Organization research" and
  counts against the agent's limit of running tasks; `stopTask` or the console's Stop ends a round.
  The console offers no button to run it; while a round runs, the Knowledge page's Handbook group
  says so.

## Assistant-mode proposals

A check that finds something worth doing asks for approval with `propose`: one plain sentence
("I want to do X because Y"), the reason, and the work it would carry out once approved, such
as "rebase PR #12 onto main and push". A check proposes at most once and runs nothing itself. A
conversation's long session on Slack is also offered `propose` on the round a first look's report
arrives in, at most three times (see "Assistant-mode getting-to-know task"). No agent outside
assistant mode is offered it.

On Slack, any turn of a conversation, a coordinator's and a thread's task included, may also offer
a follow-up nobody asked for, at most once a turn and only as a follow-up to take. Its card is
posted after the turn's reply, in the thread the turn replied in, or at the conversation's top level
when it replied there; a turn that ended without a reply, or that a restart cut short, still gets
its card there. Approving it takes the follow-up of that conversation, reporting in that thread, as
one taken with `followUp` in that turn would. In a conversation that is not confirmed internal, or
has no approval cards, the offer is refused and the agent asks in its reply. Such an offer serves
no other follow-up, so Activity names none for it.

Instead of work to carry out, a proposal may offer a follow-up to take: what it would follow up,
what counts as done and, optionally, when to check first and what it would watch. Approving it takes
that follow-up of the conversation, with whoever approved it as the person it is followed up for,
as if they had confirmed it there; nothing runs, it counts toward no limit, and the card then says
the follow-up was taken, and why it is not watched when its watch was refused. The card, Activity and a webchat conversation's pending requests show what it would
take; once approved in Activity, the row links to the conversation the follow-up belongs to, whose
Tasks tab lists it, for someone who may open that conversation.

The proposal is carded in the Slack conversation the follow-up belongs to, where that conversation's
replies land: its top level when it is one long conversation, else its thread. Whoever could ask
the agent there may approve it: in a direct message, that person; in a channel, anyone whose own
message would start a turn of the agent there; never a bot. A click from anyone else does nothing.
Approving grants nothing that typing the request there would not: the approved proposal runs with
the agent's own permissions, and its permission requests follow "Task permission requests". "What people can do in chat" makes no difference to proposals. A conversation shared
with another organization, one gated By decision, one the card definitely could not be posted in,
and conversations on other platforms get the card where drafts go instead: the agent's responsible
user in a direct message, otherwise no card, and it waits in Activity. A post that timed out may
still land, so it is never sent a second time elsewhere. A chat in the console, live or
saved, gets no card: the proposal waits among the conversation's pending requests above the
composer, and is not sent to the responsible user. Whoever may continue that conversation may
approve or deny it there after a confirmation, and so may the agent's editors, who also find it in
the conversation's Requests popover. The row leads with the sentence, folds the reason and the work,
and shows the follow-up and when it expires; once decided it says what happened until dismissed. An
editor may decide any proposal from the Activity view, including one no one could be reached for,
and the first answer decides it.

The card reads as the agent talking: the sentence in bold, then the reason, with no labels or
footer. Work to carry out shows nothing more, neither a link nor the work quoted; the exact work
folds open in the console's request row. A follow-up shows one sentence of when it looks,
what it does and when it stops, what it would watch, then 🕒 and its first check. The card offers Approve and Deny;
there is no "always allow". Once decided it is rewritten in place: approved by whom and running,
denied by whom, or expired with nothing run, and later how the approved proposal ended. A card a restart left unedited is
rewritten when its integration reconnects. A proposal expires after 24 hours and never runs
afterwards, and a denied one never runs.

Approval runs the proposal once, in the background, as a task of the conversation the follow-up
belongs to, under that conversation's long session, with the agent's own permissions rather than a
check's read-only mode. It reports back once: its own report, or the daemon's "ended without reporting"
when it ends without one. It counts toward the agent's concurrent tasks; while that is
full the approval is refused with the reason, nothing runs and the proposal keeps waiting. A proposal whose record changed after it was written, whose follow-up
ended, whose conversation has no long session, or whose agent left assistant mode is
refused and never runs. A getting-to-know task's proposals are the exception to the follow-up having ended,
since a getting-to-know task ends after its one read by design. When a restart or handover cuts the approved proposal short before it reports, it is
never run again: the conversation is told once that it is not sure this went through and should
check, and the card says the same. Each step (approved, denied, expired, reported back, ended
without reporting, uncertain) is recorded on the follow-up that proposed it; an offer from a turn has
none to record it on.

## Capability requests

When an agent cannot do what it was asked because of how it is set up, it may ask
for what it lacks with `requestCapability`: a change to any field of its own agent form (model, effort,
fast mode, output mode, permission mode, runtime, execution strategy, chat actions, its display name,
footer and status bar), a scheduled task (a new cron, or a change to one of its own), an
organization MCP server, a skill, access to a GitHub or GitLab repository, a
connection (an MCP server's sign-in, a code host, or a chat integration), or a secret: one an MCP
server sends as a header, or a live secret the agent loads in its own shell. It never asks for its
workspace, its visibility or its sharing. A request grants nothing. Only a person
completes it, in the console, through the same dialog and under the same permissions as making that
change without a request. A deployment offers this only once its operator turns capability requests
on, and a follow-up's check, organization research and a getting-to-know task never get the tool.

The agent says in one sentence what it asked for and ends its turn; it does not wait. A card under
its reply shows what it asked for, its reason as plain text, a button to open the request in the
console and **Decline**: in Slack, Discord, Feishu/Lark, Telegram and Google Chat. QQ has no buttons,
so its card carries the link and asks for a reply of `1` to decline. In a webchat conversation the
card is inline and someone who may complete it does so there. On other platforms there is no card:
the agent's reply carries the link. A
conversation shared with another organization sees only that the agent asked an admin; the card goes
to the agent's responsible user in a direct message, otherwise the request waits on the agent's page.
Asking again for something already asked for returns the open request, an identical request declined
in the last 24 hours is not reopened, one conversation holds at most three open requests, and a
request nobody settles expires after seven days.

Whoever could ask the agent in that conversation may decline from the card: in a direct message, that
person; in a channel, anyone whose own message would start a turn of the agent there; never a bot.
Anyone else is refused privately where the platform can say so (QQ cannot) and the card stays as it
is. Completing a request needs the authority the change itself needs: edit access to the agent, or for
an MCP server's sign-in or header, edit access to that server; someone without it sees on the request
page what is needed and who has it, and may forward the request to one of them.

A secret's value is typed only on the request page, and no request, card, reminder or Activity row
holds a value. A header secret goes into the MCP server's header and the agent never sees it; it is
offered first wherever it would work. A live secret is stored on the agent, the page says next to its
field that the agent can read it, and the agent is told its name and how to load it, never its value. The agent never asks for a value in
chat, and tells anyone who pastes one there to rotate it. An editor may decline it there with a note, and reopen a declined
request.

The request is completed when what it asked for holds, whether it was saved from the request page or
elsewhere. If what was saved differs from what was asked, the request still completes, and the agent
is told what it got instead. On completion, decline or expiry the card is rewritten in place, and the
agent continues in every conversation that asked, with the authority of the people who asked there,
and never with another conversation's. A repository, a sign-in or a header reloads the conversation's
session first, so the agent sees the new access or tools. A new runtime continues the conversation from
a replay of its history, and the agent is told so. That continuation is not shown as anyone's message and passes
a mention-only trigger; it waits behind a running turn and while the agent is paused. A request the
agent withdraws wakes nobody.

## Reminders

Every agent, in assistant mode or not, can be asked to remind a conversation of something at a set
time, such as "remind me at 9 tomorrow to send the report". At that time it posts the text it
agreed on, exactly as written, once, in the conversation and thread where it was asked, within
about a minute. No model turn runs for it: the agent does not look again, rephrase it or follow it
up. A reminder posts only there, never in another conversation or someone's DM. It can be set up to
366 days ahead, and an agent holds at most 100 that have not posted yet. A reminder is a follow-up:
the agent lists it with its tasks and cancels it when asked, anywhere in the conversation it was
set in, whichever thread or session set it, and the console's task list shows it with the time it
posts, where Stop cancels it.
Something it should do or check on at a time is a follow-up of another mode instead (see
"Assistant-mode follow-ups").

While the agent is paused nothing posts; after it resumes, a reminder less than 24 hours late
still posts and an older one is dropped. One that the platform refuses three times is dropped.
Turning assistant mode on or off changes no reminder: one already set still posts at its time. A
conversation shared with another organization sets and receives reminders like any other (see
"Assistant-mode places"). A webchat conversation sets and receives them too, as far ahead as the
conversation is kept once it goes quiet: the history retention of the daemon or of the organization,
and any time up to 366 days where that retention is unlimited. The agent says so when a later time
is asked for. Background tasks, follow-up checks included, cannot set reminders.

## Assistant-mode Activity

The page of an agent in assistant mode has an Activity tab. Every other agent's page has one too
once its daemon serves it, with only what such an agent has: its tasks and what waits
for approval, that is its drafts and its tasks' permission requests. Follow-ups and proposals stay
assistant mode's. An agent whose daemon predates this shows no tab outside assistant mode, and a
link to it opens Integrations instead. It is read from the agent's daemon when it is shown and kept
nowhere else; each list shows the most recent entries, up to a limit, and says when more exist.

- **Tasks** are listed for everyone who can view the agent, running ones first, each
  with its state and start; delegated tasks, follow-ups and approved proposals are listed together. Its title, a
  link to its session and the conversation that started it appear only to someone who may view
  that conversation. A getting-to-know task that runs before its conversation's long session exists names
  that conversation by its own place, unlinked. A follow-up is listed under the session that owns it, with its
  status (waiting, checking, paused after five failed checks until it is messaged, done or stopped)
  and next check; what counts as done and its newest checks (when, what it saw, and whether it was
  reported) appear only where its title does. Stopping a follow-up here ends it, before its first
  check too, for whoever may continue its conversation. An agent whose daemon
  keeps follow-ups has no items; on a daemon that still keeps an item ledger, its items are listed as
  before.
- **Waiting for approval** is shown to editors only: each pending draft's target, its exact text,
  who is asked to approve it and when it expires. An editor may approve or discard it here after a
  confirmation. The decision is the card's own: one post at most, whichever comes first, the
  editor recorded as the decider, and the card rewritten to the outcome. The row then shows how it
  ended: posted, discarded, failed, not sure it went through, expired, or already decided. A
  decision that got no answer keeps its row with a warning; once the draft is no longer waiting,
  it says to check the destination, since it may have been posted. Proposals are listed here too,
  labelled as proposals: the sentence, the reason, the work, the conversation it runs in, its follow-up,
  who is asked and when it expires, with Approve and Deny. An approved one says it runs as a task
  in that conversation; one refused at the task limit
  keeps its choices and says why. A task waiting for permission is listed here as well:
  which task and conversation (named only to someone who may view them), what it asks to run and
  when it is denied unless answered, with the runtime's own choices. An answer here is the same
  decision as the card's, and one answered elsewhere first says it is no longer waiting.

## Assistant-mode people directory

The organization's assistant-mode agents keep one directory of people's work facts, People in
the organization record (see "Organization record"), written as `members.md` through their shared
memory, so they can answer who works on what. Every member may read it on the Knowledge page, so
it holds only what is fine to say anywhere. It is never read in a conversation with people from
outside the organization, whichever agents it is visible to.

- **Who it is about.** An entry is about one member of the organization, keyed by their console
  account once they linked one, else by their chat identity. It is written in an internal public
  channel only on a turn a person typed, and only about someone who sent a message of that turn or
  was mentioned in one. A fact someone states of themselves is sourced to them; anything said about
  someone else is sourced to the channel. A profile's title or status is neither, and is never
  written (see "Reading the people directory"). A private conversation, a conversation with people from
  outside, a scheduled run, a follow-up's check and another agent's message never write it.
- **The person controls their entry.** In their own DM a person asks what the agent knows about
  them, and may correct or remove their entry; nothing else in the directory changes there. On
  their own card under Knowledge › Handbook › People they see their entry and may edit or
  remove it; nobody else's card offers them a control.
- **Removing keeps them out.** Once an entry is removed, nothing is written about that person again
  until they write their entry themselves. Linking or unlinking an account does not undo it.
- **Owners.** An organization owner may edit or clear anyone's entry on the Knowledge page; the
  clear is in the audit log without its content. Nobody else edits the directory in the console,
  and the agent's Memory page does not show it.
- **Leaving.** An entry is removed once a day after its person leaves the organization or their
  chat account is deactivated.

## Organization record

What the organization's assistant-mode agents learn about the organization is knowledge the whole
organization shares, not one agent's memory: three knowledge entries, one set per organization,
listed under Handbook on the Knowledge page.

- **The three entries.** About (a summary of at most ten lines, then products and
  customers, how it works, repositories and systems), Channels (one line per place, its purpose
  only, never a link to an agent's notes on it) and People (see "Assistant-mode people directory").
  Every fact is one line ending in its source and date, in the shapes under
  [Memory layers](#memory-layers), whoever writes it.
- **Who writes it.** Only the organization's assistant-mode agents, through their memory tools
  under the names `organization.md`, `channels.md` and `members.md`: organization research, a
  getting-to-know task in an internal public channel, that channel's conversation when a person states a
  fact, and a person for their own People entry. Owners edit any of the three on
  the Knowledge page, line by line, and may clear one; a save that does not fit the shape is
  refused at the failing line.
- **What an agent offers the organization.** Facts for the Handbook, one sentence at a time, and
  only while the organization's Handbook learning is on, which an owner sets under Knowledge →
  Topics. `suggestKnowledge` states one from a turn, and a
  Dream sends what it learned in a pass of its own
  ([organization-handbook.md](designs/organization-handbook.md) §6). Anywhere else the tool is not
  offered, and a call to it is an error: an agent is never told that a fact was recorded or is
  waiting when nothing will read it. An agent proposes no document and no organization skill, in a
  turn or in a Dream, and nothing it offers waits for an owner's review.
- **Who reads it.** Every agent of the organization finds About and Channels with
  `findKnowledge`, unless it reads only chosen entries and they are not among them. People is read by the organization's assistant-mode agents: switching an
  agent's assistant mode on adds it to People's readers until a person edits that list by hand,
  after which the list is theirs. An assistant-mode agent also keeps the three entries in its
  standing context, as one index line each; no other entry and no other agent gets standing
  context from knowledge.
- **Research once.** The first agent switched into assistant mode researches the organization and
  writes the record; an agent switched on later reads it (see "Assistant-mode organization
  research").

## Knowledge visibility

Every knowledge entry says which agents read it: **All agents**, or **Selected agents**, a list
chosen with the agent picker, in the same control the console uses for who may see an agent, a
daemon or a schedule. Owners set it on the entry page. It is for
agents, not people: every member reads every document. About and Channels are read by
all agents and offer no control; People's readers are described under "Organization record".
Deleting an agent removes it from every list; a Selected list left empty reads "No agents".

- **The Knowledge page** is the Handbook: a heading, a status line saying
  when research finished and which agent ran it, or that it is running, or that nothing has been
  researched yet, then three quiet rows (icon, name, one-line summary, visibility, last update),
  one row for Topics, and Documents last. The Topics row is there before the first topic, says how
  many topics and facts there are, that learning is off where it is, and that a topic needs a
  decision. It opens the Topics page, which holds the topics, where their facts came from, their
  recent changes and the learning switch. Every one of the three rows and every document has a
  visibility cell: "All agents", or up to three agent marks followed by "+N" when there are more,
  with "N agents" beside them. There is no "Research again" button anywhere.
- **Documents** are the entries published before topic pages. They are shown collapsed, with the
  archived ones under a fold of their own, and not at all where an organization has none. Any
  member reads one with its revisions; an owner archives it, restores it and changes which agents
  read it. The console has no way to write a new document or a new revision of one, and no queue
  of suggestions.
- **The three file views**, opened from the Handbook rows, render the entry rather than its
  Markdown: About as a document, the summary as a paragraph and each section as plain bullets,
  each line ending in a footnote number for its source, the lines not confirmed yet together at
  the end, and a sources rail beside it (below it on a phone) listing each source with its number
  and how many lines cite it; Channels as a list with each place's platform mark, its name as that
  platform writes it and its purpose, with a source chip only when another place is the source
  and the date on hover, the places the agent has read first and those it only guessed from the
  name after them under "Guessed from the name"; People as cards with the name, handles and the
  four fields with their sources. A person's own card carries Edit and Remove; no other card shows them a control.
  Owners edit and clear any entry. Revisions are listed beside the view, as on any entry page.
- **The agent page** has no Knowledge tab. Its Memory tab ends with a Knowledge card: a link to
  the Knowledge page and which knowledge the agent reads (below). The Tools tab holds everything the Tools & Skills tab held, and the
  Memory tab does not mention the organization record.
- **What one agent reads** is set on the agent, by anyone who may edit it: **All knowledge**, or
  **Chosen entries**, a checklist of the entries all agents read. An agent on chosen entries reads
  those, plus any entry whose visibility names it; choosing none stops it reading organization
  knowledge. The choice only narrows what visibility allows, and an agent in assistant mode reads
  all knowledge whatever is chosen.

## Directional agent visibility

Agent-to-agent visibility is the intersection of two independently configured directions.
The source agent decides which peer agents it may discover and message; the target agent
decides which peer agents may call it. An A → B edge exists exactly when all four of these
hold, and nothing else is consulted:

1. A and B are both **known in the org-scoped peer directory**. An agent the directory has
   never seen — or that a missing or stale snapshot cannot prove — fails **closed**.
2. A and B are in the **same organization**.
3. A's outbound policy is `all`, or its allowed-target list contains B.
4. B's inbound call policy is `all`, or its allowed-caller list contains A.

**A shared channel is not part of that predicate — in either direction.** A direct
agent-to-agent wake is postless, and the optional visible post in the paired channel-root
form still does not make that channel evidence for the call-policy edge. A shared channel
must not act as an authorization key. It is also not expressible for the
populations that legitimately need to collaborate — peers that share no channel, and agents
with no IM integration at all (webchat, webhook, dreaming, memory-only). A channel may only
**narrow** a directory listing as an optional filter; it can never widen one. A caller
always sees **itself** in a listing, even under a `selected` outbound policy that does not
name it. That self entry may target the explicit `toAgent` channel-root form described
above; a self-call without a channel is refused with the `delegateTask` call to make instead (see
"Tasks").

The agent-directory tool must hide peers that fail any part of this check. Message
delivery must repeat the same authorization instead of trusting discovery: a remembered,
guessed, or stale agent id must not bypass either policy. Rejection does not wake the
target and uses the same `not_allowed` result as an inbound-policy denial. Both directions
default to all peers, preserving the existing collaboration experience. An organization
owner may instead set the creation default to `selected` with an empty list in both
directions, so future agents discover no peers and accept no peer calls until configured.
An individual create may still override either direction. Changing the organization
default affects only future agents and never rewrites an existing agent's persisted policy.
A local or otherwise unconfigured agent also defaults to `all` for compatibility.
The organization-wide creation default is a first-class Settings card at the same
hierarchy as Session access, not a field inside the Edit organization dialog.
The Settings page starts directly with its Organization card rather than a generic
page subtitle, keeping organization-wide controls at the primary content level.

**Two unrelated settings are both called "visibility".** The `callPolicy` /
`outboundPolicy` pair above is what the console labels "Agent visibility", and it is the
whole agent-to-agent gate. `Agent.visibility` / `sharedWith` governs **human** console
access to an agent and is **never** consulted for peer discovery or wakes: a `restricted`
agent is still a discoverable, callable peer.

### Channel's remaining role: coordinate integrity

Channel checks did not disappear; they moved from authorization to the integrity of the
**coordinate a wake lands on**. The woken peer's session is keyed by its coordinate, so an
asserted channel a caller cannot reach would otherwise let that caller resume a
conversation it has no access to and read it back. Three cases, applied identically on
every wake path:

- **A coordinate the platform records, with known members** — the caller must be one of
  them, otherwise the wake is refused with `not_allowed`. When it is, the peer is woken in
  exactly that conversation, so a wake naming a channel a human is already looking at still
  lands in the same place it always did. Recorded conversations include direct and group
  conversations, which the product records separately from a bot's channel membership — a
  wake originating from one keeps working wherever such a row exists.
- **An unrecorded coordinate on a persisted IM platform** (Slack, Telegram, Discord,
  Feishu) — refused with `not_allowed`. Such a coordinate is either a conversation the
  caller cannot reach or a stale one whose record has gone, and admitting it is what would
  allow aliasing an existing session. This fails closed on purpose: a brief lag in the
  routing snapshot can transiently refuse a genuine wake, and the caller retries. A direct
  conversation that was never recorded — because nothing in the product had reason to
  observe it — falls here too, which is the same outcome it had before channel membership
  stopped being the authorization key.
- **A genuinely channel-free coordinate** (webchat, dreaming) — never refused, because this
  is the collaboration case the org-scoped directory exists to serve. Instead the asserted
  coordinate is not used at all: the peer is woken in a session derived from the calling
  agent's own identity, which cannot collide with any platform conversation. Two different
  asserted coordinates from the same caller therefore collapse into one pairwise
  conversation, which is the right shape for a postless agent-to-agent exchange.

An agent replying to the exact session that invoked it is a return path, not a new peer
selection. That reply remains governed by the existing origin-only session capability, so
a permitted one-way delegation can return its result without requiring a reverse
visibility grant.

## Session visibility

Every session carries its own audience, independent from the Team visibility of the Agent
that owns it. Passing the Session audience grants access to that Session's metadata and
transcript; it does not grant access to the Agent's page, configuration, workspace, or
invocation controls. The Console may show the owning Agent's display name as Session
context and as a Session-filter label, but makes it an Agent link only when the viewer
can also see that Agent. Selecting the label scopes Session results; it grants no Agent
access.

Platform direct messages, chats in the console, and sessions launched
through the Web API default to **private**: only their owner, and the members the owner
shares them with, can see them — deliberately no role exception, org owners included.
Channel sessions, group direct messages, and
automation-originated sessions (hook, dream, agent-to-agent) default to **org**,
visible to every organization member, and so does the run of a schedule hand-authored in
an agent's own configuration, which the console never sees. A run of a console schedule
takes its schedule's audience (below), unless it is delivered into a conversation that
carries an audience of its own, such as a Slack channel, whose audience it keeps. A session's initiator is recorded regardless of
tier, and re-classification belongs to that recorded initiator alone: the person who
started a channel conversation may later pull it private, and only a private session's
owner may publish it back. Roles grant no re-classification rights — an org owner cannot
flip someone else's session in either direction.

A third audience, **people who can edit this agent**, belongs to the agent rather than to a
person: a session someone outside the organization opens by mail goes there by default
([Mail from anyone](#mail-from-anyone)). Whoever can edit the agent when the session is
opened sees it, organization owners included and the viewer role never, so the audience
grows and shrinks with the agent's editors. No one re-classifies such a session.

A fourth audience, **people who can see this schedule**, belongs to a console schedule: its
run that is not delivered into a conversation carrying an audience of its own goes there. Whoever can see the schedule when the session is opened sees it, the viewer role
included: every member while the schedule is set to Everyone, its selected members and
organization owners while it is set to Selected. Selecting or removing someone, or
switching the setting, reaches the runs that already happened. A deleted schedule leaves
its Everyone runs to the organization and its Selected runs to organization owners only.
No one re-classifies such a session; it changes on the schedule. The audience covers the
run's transcript and what it adds to the agent's shared memory, not what the run posts or
a fact it states for the Handbook.

Usage summaries have a separate governance permission: organization Owners can
attribute the organization's complete persisted usage by Agent, model, source,
and time, including spend from private or external Sessions. Aggregate usage
does not expose Session IDs, titles, transcripts, or tool payloads, and grants
no access to those Sessions. Collaborators and viewers retain attribution only
for Agents and Sessions they can access; withheld usage remains in the
organization and metering-source totals and the `unattributed` rollup.

An agent-to-agent child inherits its parent's visibility, because a delegation copies the
parent's prompt into the child's transcript. Tightening a session therefore cascades to its
descendants; publishing one never does — widening a child stays that child's own decision.
The child remains readable to everyone in that inherited audience even when its target
Agent is hidden from them.

A session the caller may not see is reported as missing, not as forbidden: the console must
not reveal that it exists.

When Slack session access sync is enabled, a public-channel session is visible to a user
with a linked, active full-member identity in that Slack workspace even when the user has
not joined the channel. Private channels and group DMs require current conversation
membership. Guests and Slack Connect users also require current conversation membership,
including for a channel that is public to full members of the installing workspace. The
organization-owner role never bypasses these provider checks.

When Google Chat session access sync is enabled, Spaces and DMs require a linked
Google account and current human membership in that conversation. An invitation,
matching email address or organization-owner role grants no access. The installed
Chat app checks membership using its existing credential; unavailable checks keep
the conversation hidden. Without sync, new Google Chat conversations are visible
to the organization. Turning sync off hides previously synced sessions until it
is enabled again; historical private DMs retain their recorded owner.

When a deployment Teams app is connected to another organization, the connection
page offers administrator recovery. First-time connections keep their existing
checks. A current tenant-wide Teams or Global Administrator verifies with
Microsoft, then explicitly confirms the destination organization. Verification
alone changes nothing. Recovery releases every deployment-owned Teams binding
in that tenant, including additional agent bots when supported; it does not
transfer agents, history, settings or organization-owned apps. Removing the app
from a chat or Team never releases tenant-wide ownership.

When Microsoft Teams session access sync is enabled, channels, group chats and
1:1 chats require a linked Microsoft account and current membership in that
conversation within the bot's tenant. A guest cannot be matched, and a matching
email address or organization-owner role grants no access. The conversation's
bot checks membership using its own client secret; unavailable checks keep the
conversation hidden. Without sync, new Teams conversations are visible to the
organization. Turning sync off hides previously synced sessions until it is
enabled again.

GitLab session access uses the configured instance and numeric project identity.
An enabled public repository is visible to organization members; other projects
require an active, unexpired direct or inherited Reporter-or-higher membership
through a linked GitLab login from the same instance. Internal visibility alone
and custom Guest permissions do not grant access. Disabled repositories and
failed permission checks stay hidden after the existing read snapshot expires.
GitLab verdicts expire within two minutes; the shared read snapshot can add one
minute, giving membership revocation and public-to-private conversion a maximum
three-minute window. Unresolved historical sessions stay hidden after sync is
enabled, including their inherited children.

Whether a conversation (or GitHub repository) is public is itself a cached provider
observation with an accepted conversion window (session-access-cold-visit.md §2.1): after
a public→private conversion, its recorded sessions may stay visible to the pre-conversion
audience for up to `SESSION_ACCESS_PUBLIC_TTL_SEC` (default 60 minutes) while nobody reads
them. The first read past the recheck threshold (`SESSION_ACCESS_RECHECK_SEC`, default
2 minutes) serves the old audience once and fires the correcting re-observation, so a
viewer retains access only for their already-cached per-user verdict (a few minutes), and
the daemon's next channel snapshot independently drops a now-private channel's cached
public status. Per-user checks — workspace membership, conversation membership, repository
permission — never ride the long lease.

An external membership check that cannot complete fails closed: affected sessions stay
hidden. Provider API failures and unclassified degradation keep the generic unavailable
notice. A missing Lark/Feishu `union_id` offers a one-time sign-in identity refresh in
Profile; ordinary Session reads use the installed Bot App credential and never require a
recurring user-token reconnect. Feishu versus Lark is named from the session scope's
verified regional app, never from a URL hint. Diagnostics may retain only the provider
target, failure stage, HTTP status, and a bounded upstream error code — never account ids,
bearer tokens, or upstream error messages.

When regional Lark/Feishu sign-in is enabled, every Bot App installation, whether
one-click or manual credentials, must resolve that Login App's `tenant_key`, compare
it with the candidate App's `tenant_key`, and reject a mismatch. The authorizing human
may be any member of the same organization; tenant verification must not be weakened
into a same-user `union_id` comparison or require user-token storage.
When regional sign-in is disabled, Bot Apps install independently of any saved Login
App credentials. These installations do not participate in login identity or chat
membership matching, even if sign-in is enabled later; existing explicit console
access rules still apply. Login App verification failures must identify the deployment
administrator's configuration, rather than tell the user to change their Bot App.
A reconnect that proves a different provider account must not replace the linked identity;
the console tells the user to reconnect with the linked account or unlink before switching.

A mail session follows the same rules by its sender. A member's direct mail conversation
is private to that member, and a thread with several people is private to the member
whose message opened it. A session a sender outside the organization opens, under
**Anyone** (see [Mail from anyone](#mail-from-anyone)), follows the address's **Outside
senders' sessions** setting: visible to the organization, or private to the member it
names. It applies only when the Control Plane answered that the sender is not a member;
a session classified without that answer stays private to the sender's address, visible
to no one, never the organization's. The setting is read when the session is classified,
so changing it later moves no existing session.

Making a session private hides its transcript immediately, but the agent's shared memory
layer is read in every conversation, so the guarantee about memory is narrower and must be
stated plainly wherever the change is offered: capture into that layer stops once the owning
daemon acknowledges the change (typically sub-second, surfaced as a pending state until
then), and anything the agent already distilled while the session was org-visible is not
retracted. Until a session's daemon has confirmed the current state, that daemon withholds
capture rather than assuming the session is shareable.

## Memory layers

Every agent's managed memory is layered by audience, automatically; there is no setting
for it. Each layer is a folder with its own `MEMORY.md`. A session reads, and is given at
its start, the shared layer plus at most one more specific layer, and it writes only to
the most specific one. Which one depends on who can see the conversation:

| Conversation                                                                                                                                                                                                                          | Reads                                    | Writes             |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------- | ------------------ |
| A public channel the product can confirm holds only the organization's members: today a Slack public channel not shared with another organization and with no known guest                                                             | the shared layer                         | the shared layer   |
| A 1:1 DM, or a webchat or console conversation                                                                                                                                                                                        | the shared layer and that person's layer | the person's layer |
| Anything else: a private channel, a group DM, a conversation with people from outside (shared with another organization, or with a known guest), and any group the platform cannot confirm (Telegram, Discord and Lark/Feishu groups) | the shared layer and that place's layer  | the place's layer  |

A mail address's direct conversation with a sender outside the organization has no person
layer to read, so it keeps a place layer of its own, like any conversation with people
from outside; a member's direct mail conversation uses that member's layer.

A person's layer is keyed by their console account when they linked one, so their DMs on
every linked platform and their console conversations share one layer; otherwise it is
keyed by their platform identity. When someone links an account, a layer kept under their
platform identity moves to the console-keyed one once, if that one does not exist yet; if
both exist, the console-keyed one is kept and the other is no longer read, never merged.

A run with no person behind it (a schedule, a hook, a follow-up's check, a report round, a message
from another agent) and a turn that folds several people's messages use the layer of the
conversation they are in: output landing in someone's DM uses that person's layer, output
in a channel uses the channel's. A code-host review or any other session that is not a
conversation uses the shared layer. The person of a DM is whoever typed in it, else whom
the platform says the DM is with, else whoever opened a session there; an agent or an
automation is never taken for that person, and a DM whose person cannot be told keeps a
place layer of its own. A channel shares only when a membership listing or a lookup has
confirmed it is not shared with another organization. A conversation that cannot be
described yet, as right after a restart before its platform answers, or whose sharing is
unknown, keeps a place layer of its own; a shared channel still reads its own earlier
folder beneath the shared layer.

Per-turn distillation and an explicit "remember this" write to the session's layer with no
card. "Remember this for everyone" writes to the shared layer. Where the conversation does not
write there itself, only a turn a person started may: a check, a report round, a schedule or
another agent's message is refused, and the agent asks the person instead. A message posted
under a person's own account counts as theirs, whatever app posted it; only one posted as a bot
identity is a bot's. A conversation with people from outside (shared with another organization,
or with a known guest) never writes it,
not even on a person's own turn, so a guest cannot add to what every conversation reads: the
write is refused, and the agent may keep it in that conversation's own layer. A person may read
their own layer with a memory tool from any conversation, as the one asking; it is injected
only in their own DM or console conversation. In the console the person sees their own layer under
Your memory on the agent's Memory page; nobody else sees it, editors included. A place layer is
shown only to people the console shows a session of its conversation (see
[Memory backend selection](#memory-backend-selection)). Dreams consolidate the shared layer only, mining only the conversations that use
it; person and place layers are not dreamed.
Every agent detects a guest or an outside member who joins, and one already in a conversation
when the Handbook asks who is in it, so a Slack public channel they are found in keeps a place
layer of its own.

The shared layer's `organization.md`, `channels.md` and `members.md` keep fixed shapes, whoever
writes them, the console included. For an agent in assistant mode those three names are the
organization record, knowledge the whole organization shares (see "Organization record"): its
sessions read and write them in the shared layer as before, and the Memory page does not show
them. Every fact is one line ending in its source and date, such
as `(#release-train, 2026-10-17)`: an internal channel by name, a knowledge entry by its title in
quotes, a repository by its path, `self` for a person's own words, or a web address, whose line
also says `(web)`. `organization.md` holds a summary of at most ten lines and three fixed sections
within 16 KB, `channels.md` one line per place naming its platform and the place's name as that
platform shows it, such as `- [slack] release-train: release decisions (#release-train,
2026-10-17)`, and `members.md` one entry per person of at most
ten lines in four fields. A save that does not fit is refused, naming the line that failed, and
nothing is saved. A place or person layer's files of those names are not checked.

**Agents on native runtime memory are the exception, and the product must say so.** With
that backend the runtime persists memory inside its own process for the whole agent, with
no per-session control, so a private session on such an agent gets the transcript
guarantee but not the memory one. Anywhere an agent is configured for native memory, the
private tier must be described as "hides the transcript, not what the agent learns from
it" — silence is not an option.

## Runtime memory-provider compatibility

Memory-provider semantics are part of the support contract for every agent harness, not
an incidental spawn detail:

- `managed` remains available for every harness. When a harness has its own persistent
  memory, its verified off-switch must be registered so the runtime store cannot compete
  with AgentConnect's managed store.
- `none` is supported only when AgentConnect has verified either a native-memory
  off-switch or that the harness has no persistent memory of its own. Unknown behavior
  fails closed; `none` must never silently mean "AgentConnect memory is off, but the
  harness may still remember."
- `native` may be offered only after the harness's memory location is verified. It never
  redirects runtime directories, because a runtime home also holds the login: under the
  Host strategy the agent shares the host's runtime home and memory with every Host agent
  on that daemon, and under a sandbox the memory stays in the agent's private HOME. The
  console does not show native memory.

The single source of truth is
[`memory/runtime/capabilities.ts`](../packages/daemon/src/memory/runtime/capabilities.ts). Match a known
registry id first and retain a command/args signature fallback for custom aliases and
package launchers such as `npx`. A new harness added to the curated ACP matrix must also
declare its expected `managed` / `none` / `native` capabilities in
[`profiles.ts`](../packages/daemon/test/acp-matrix/profiles.ts); the runtime-memory
contract test compares that declaration with the production policy. Adding or changing
a policy requires a focused env assertion and a source comment naming the verified
runtime lever.

## Common memory operations and compatibility

The common memory browser and model tools expose actual provider capabilities.
Managed conditional mutations require a capable authoritative home; external and
older homes must not inherit guarantees their provider cannot enforce. Show only
supported actions and retain explicit provider tools for index/history and other
compatibility workflows. Conflicts and unknown write outcomes require inspection;
never silently retry through an unconditional legacy write.

Memory catalogs are reference context delivered through supported session system
context. New/native-resumed delivery does not imply automatic updates inside an
already-live runtime. Do not turn a catalog refresh into a user message or title.
See [unified memory operations](designs/unified-memory-interface.md) for the
implemented boundaries and remaining compatibility-retirement conditions.

## Managed-memory prompt provenance

The session-start `MEMORY.md` index must be enclosed in an explicit, labeled start/end
boundary. Prompt guidance must state that only text inside that boundary is memory-file
content; agent/session metadata, workspace or git status, user messages, recalled
context, and all other surrounding text are ordinary session context.

The boundary body must encode one layer of XML character references: `&` as `&amp;`, `<`
as `&lt;`, and `>` as `&gt;`. That reversible serialization keeps memory text readable
while preventing an embedded boundary-like string from closing or opening the structural
boundary. Prompt guidance must name the encoding and tell the agent to decode exactly one
layer to reconstruct file text; all other characters and line breaks remain unchanged.
The serialized boundary body, including any truncation notice, must remain within the
standing index's byte budget and may not split an XML entity or UTF-8 code point.

Each memory layer keeps its own `MEMORY.md`. When a conversation's writes land in a layer
beside the shared store (a person's own layer, or a conversation's own), each index gets a
boundary of its own labeled with its `layer`, the conversation's own one rendered even
while it is still empty, and prompt guidance must name that own file as the one
`readMemory` and `writeMemory` reach without `layer`. One boundary must never hold two
files' text, because an `oldString` copied from it would target a file that lacks it.

For targeted `writeMemory` edits, `oldString` must come from the decoded bounded file
content or verbatim from a current `readMemory` result; an `updateMemoryEntry` exact
edit likewise sources `oldText` from a complete current `getMemoryEntry` result. The injected index is only a
start-of-session snapshot, so instructions and replace-failure feedback must direct the
agent to `readMemory` after another write, when provenance is uncertain, or before
retrying a failed replacement.

## Memory backend selection

Present storage backends in the order `Managed`, `Native`, followed by a visually
separated `Off` choice. `Off` is the user-facing label for the protocol's
`none` value: it is the absence of persistent memory, not another storage backend.
An outside memory service is not a backend: it is an MCP server like any other, added
on the Tools page and enabled per agent.

The agent Memory page offers no scope choice: managed memory is layered by audience
(see [Memory layers](#memory-layers)). The managed backend's description says so plainly:
what the agent learns in public channels is shared across the people it serves, a person's
DMs stay theirs, and each private conversation keeps its own. A layer picker above the
memory browser offers the shared layer, **Your memory** (the signed-in user's own person
layer, read-only), and each conversation whose place layer holds memory and that the person
may see, named "#name · Platform" after the conversation, or by its channel id when no name
is known. Reads are judged by who is asking: a person sees, reads and changes a place layer
only if the console shows them a session of its conversation, by the rule the session list
applies, linked accounts and session access sync included. Any other place layer is absent
to them, in the console and through the API alike. The shared layer is shown to whoever may
see the agent. A person layer is never listed, and the route behind Your memory reads only
the caller's own layer, so nobody can open another person's, editors included.

An organization owner also sees the place layers they may not read, listed as "#name ·
Platform — not visible to you", with one action, **Clear this layer**. After a confirmation it
deletes every file of that layer, its history included, shows none of it, and records the
clear in the organization's audit log without content. With the Control Plane home only the
record of which conversation the layer belongs to stays, so memory the agent keeps there
afterwards is still shown under that conversation. A daemon too old to clear a layer
offers no such action; with the Control Plane home no daemon takes part. Agent editors who are not owners get no action for layers they cannot
see, since those are not listed for them.

An existing agent's memory settings are edited as one explicit draft. Selecting a
backend or changing managed distillation must not take effect until the user saves the
form. While the draft differs, show both the currently active backend and the unsaved
selection or settings. Content continues to reflect the active backend until Save
succeeds.

On the agent Memory page the settings form is collapsed by default behind a one-line
summary of the persisted backend (backend name and its key policy values) so the memory
content itself stays the page's focus. Expanding the form
edits the draft; closing or cancelling it discards the draft, so a collapsed form
always describes the persisted settings. A successful save collapses the form again.

## Managed-memory dreaming defaults

Managed memory defaults to dreaming once per day at 04:00 in the owning daemon's
timezone and leaving every completed store proposal for review. Users can turn dreaming
off, remove its schedule to keep only manual runs, or explicitly opt in to automatic
acceptance independently.

When explicitly enabled, automatic acceptance applies to every successfully completed
proposal, regardless of whether the runtime carries the dream policy through a dedicated
system-prompt channel. The console must warn that these results replace live memory
without content review.
An adoption fence conflict or failed swap still leaves the completed result available
for manual review instead of replacing newer live-memory changes.

Dream proposals preserve existing topic boundaries, filenames, and byte-identical
content by default. Small wording, formatting, ordering, or consistency changes do
not justify renaming a topic. A rename, merge, or split is appropriate only when a
material content change makes the existing structure misleading; equally faithful
proposals prefer the smallest diff.

A dream removes a memory file only for a stated reason — contradicted by the sessions
it mined, transient, expired, or a secret — and a correction it makes from those
sessions cites them. A file the dream neither rewrote nor named is kept unchanged, so
a file never disappears because the model forgot it. A removal without a valid reason,
or that cites none of the sessions the dream read, is not applied and the file is kept; it
never stops the dream or asks anyone to review it. With automatic acceptance the previous store is the one
retained backup, so a removed file can be restored only until the next adoption.

The dream's history shows the reason beside each file it named: corrected, dropped
with its reason, or moved with the files now holding it, plus the model's one-line
note, and an entry the daemon did not apply is marked "Not applied". A completed
dream shows the reason above that file's diff. The latest adopted dream offers a
file-pen icon with the count, tooltip "notable changes", on its row and on the collapsed
History heading, only when it named any, so most dreams show
nothing extra and the button itself is the cue to look. The reasons are an explanation only — showing them never
delays or blocks adoption — and, like the backup, they are kept until the next
adoption.

Reviewing a completed dream shows each file as the same live-to-proposed line diff
used by managed-memory history. Added and deleted files use an empty live or proposed
side respectively, so their entire contents are visibly marked as additions or
removals before adoption.

Each dream model run appears in Sessions with its runtime, model, token/cost usage,
and its original ACP activity history. Dream history uses the same transcript
representation as an ordinary session: the exact extraction prompt, raw reasoning,
merged tool call/update bodies, and the model's final proposal are visible to anyone
authorized to view that agent's sessions. Those bodies can quote memory and
source-session content, so the agent's session access boundary is also the privacy
boundary; the daemon must not publish the Dream activity to the triggering chat,
generic evaluation events, or logs. The Memory page links the execution session;
source-session selection remains input metadata and must not displace that run's own
usage in the history presentation.

## Pull-request initiator attribution

Pull requests and merge requests opened through the code-host tools carry an
`Initiated by **Alex**` line naming the person. This attribution is
shown even when the optional agent/runtime/model footer is off. Names are plain
text; a display name does not imply a linked code-host account or send a mention.
Raw account IDs and sign-in addresses are not published as names.

When a task's initiator has a verified linked GitHub, GitLab, or Microsoft account, the agent's
standing instructions supply the matching host's `Co-authored-by` trailer for
new commits. GitHub uses the linked account's noreply address; GitLab uses only
its explicitly public address. Azure DevOps uses the linked Microsoft email only
after matching one active human account in the connected organization by tenant,
Entra object ID, and email. The configured agent author and
committer remain in place. This is agent guidance, not a commit hook or a
requirement to link an account before opening a PR. Missing identities and lookup
failures retain the name attribution. Application or bot credentials do not identify
the human who initiated a task; Gitea retains the name fallback.

Ordinary conversations receive no session-wide coauthor instruction, since their
participants can change. Identity lookup is lazy at delegation or PR creation
and at most once when a logical session opens; it has a single two-second attempt.

A task records its initiator and linked commit identities when it starts and carries that attribution through
delegation, including delegation to another daemon. A long conversation delegates
for the person whose request it is handling; its first participant does not own
everyone else's tasks. Scheduled runs and webhooks name the automation instead.

An edit to a PR description retains the initiator already published on that PR,
including when another person or agent makes the edit. An older PR without
initiator attribution is not assigned to the person editing it.

## GitHub informational review checks

An accepted review starts as `queued` until the daemon reports active preparation. When the daemon
begins preparing the review workspace, its Check becomes `in_progress` with the title
`Preparing review`; this can happen before the session exists, so no new session
link is added yet. After the session crosses the start barrier, the title becomes
`Analyzing this revision`. Preparation updates are best-effort and never delay the turn.

An Agent failure is not a code-review finding, but it cannot clear a required review Check.
When a GitHub revision review turn ends without a submitted formal verdict, complete its
Check as `failure` while retaining the turn's actual operational status. A provider quota
failure names the usage limit in the Check title. A submitted formal verdict
remains authoritative (`REQUEST_CHANGES` stays `action_required`), and an ambiguous
formal-review write remains a visible failure until it is reconciled. An active
terminal failure keeps the `Request review` action for a new attempt after the cause is resolved.

An inline review comment must name a line or range in the pull request's diff. Invalid
positions return an actionable error before publication, so the Agent can correct them
or move the finding into the review body and retry within the same authorized turn.
GitHub rejection details are returned to the Agent without changing the review verdict.

A review turn the platform itself ended — the Agent stopped being served where it was
running — is a distinct outcome from a review that ran and could not conclude, and must not
borrow the runtime-failure wording. Its Check states that the review was interrupted and
names the entry point that starts it again, because nothing about the change was judged and
the same review can simply be run once more. No automatic re-run is promised: the retry is
the maintainer's `Request review` action or a new mention, under the same authorization as
any other review request.

GitHub's suite-level `Re-run all checks` action starts a new generation for every current
AgentConnect informational review Check in that App suite, with the same live maintainer
authorization and revision fences as a single-Check rerun. It does not depend on the
integration's ordinary event cadence.

Every active informational review Check completed in a terminal state offers a
`Request review` action. It targets only that Check's Agent and opens a new generation
for the same revision after the same live maintainer authorization and revision fences.
A retired Check offers no action because it no longer has a live integration to run.
Each Check's pull-request reference links to that Agent's exact published result when
known: its submitted formal review first, otherwise its fallback comment. Parallel
reviewers must never link to one another's result. Before a result exists, or when its
public identity could not be retained, the reference continues to open the pull request.
A new review generation following a terminal Check publishes a fresh Check Run: GitHub
keeps a completed run terminal, so reusing it would leave the top-level status and icon
completed while its output claims the review is queued or in progress. The fresh run is
then updated through queued, in-progress, and terminal states; the previous run remains
historical. A request that supersedes an incomplete generation keeps that active Check
instead of leaving it permanently unfinished.

Automatic PR revision reviews are latest-wins while active or queued. When a newer
revision-bearing delivery for the same Agent, integration, repository, and pull request is
durably admitted, the daemon cancels the older active review, suppresses all of its remaining
output, and removes intermediate queued revisions. A head change arrives as
`pull_request:synchronize`; a target-branch change arrives as `pull_request:edited` with
signed `changes.base` metadata. Revision identity includes both base and head, so retargeting
an unchanged head still preempts work for the old diff. Relay ingest time determines
recency even if asynchronous authorization reorders delivery; the delivery key breaks
same-timestamp ties deterministically. By default draft state does not change review
eligibility: an open draft PR follows the same formal review path as a ready PR, including
approval when the current revision passes, and transitions between draft and ready are
status-only. A pull-request integration can instead skip drafts until they are marked
ready. Its draft revisions then start no run and leave no Check, so an agent that declines
drafts never posts a failed one, and marking the PR ready for review starts a review
generation for its current head under both the Opened and the Any update cadence.
Converting back to draft stays status-only either way. Explicit comments, review requests,
and Check reruns still review a draft, and they remain ordered work that revision
supersession never discards.
The trusted pull-request lane spans per-delivery anchor session keys but remains isolated by
the configured output platform, channel, and integration.

GitHub emits every root inline comment in one submitted PR review as a separate webhook.
The daemon groups those roots by the trusted review id during a bounded quiet window, runs
one model turn over the shared review context, and requires one independently authored reply
for every trusted thread root. A later reply inside any one thread remains a separate turn.
The open batch can span per-delivery anchor session keys; it, its individual publish fences,
and revision ordering survive daemon restarts.

## GitHub maintainer trigger authorization

GitHub Issue and pull-request integrations treat the actor's current repository role—not the
webhook's `author_association` label—as trigger authority. A **trigger-authorized role** is
`admin`, `write`, or `triage`: GitHub reports `maintain` as `write`, and `triage` is the role a
repository gives a trusted contributor to manage Issues and pull requests—requesting a pull
request review is one of its listed permissions—so it authorizes a trigger while granting no
push access. An Issue or pull request whose author holds none of those roles does not start an
Agent automatically, even when its body mentions the Agent or App. A trigger-authorized user can
explicitly `@` the Agent or App in a comment to request the first turn on that external
thread; the same mention from a read-only user does nothing.

Every comment author is checked live from the comment object; for edit/delete actions,
the top-level webhook sender is not treated as the content author. An unmentioned
comment follows the configured cadence only when both the commenter and the Issue/PR
author still hold a trigger-authorized role. This keeps automatic follow-ups on
maintainer-owned threads while requiring an explicit maintainer summon for externally
authored threads. Native review requests and Check reruns use the same
current-maintainer boundary. For an external pull request waiting on its first
review, approving its GitHub Actions workflows also starts the review when a
pull-request workflow begins. AgentConnect authorizes the workflow's triggering
actor as a current maintainer and coalesces multiple workflows for the same
pull-request revision into one review generation.

Trigger authorization is separate from effect authorization. A formal PR review still
requires the active HookRun, review policy, Agent repository grant, and GitHub App
permission checks at the moment the review is submitted. Binding a repository to an Agent is a
separate, stricter gate: it asks the console user for `write` or `admin` and never accepts
`triage`.

## GitHub review mention routing

An explicit `@<agent-name>` in GitHub targets only that AgentConnect agent's
matching review integration. On an organization-owned repository,
`@<owner>/<agent-name>` is the same targeted form written as a GitHub team
mention: an organization that creates a visible team named after the agent gets
that handle autocompleted in GitHub's comment composer, and the team needs no
members because matching only reads the authored text and the repository's own
owner. A same-named team in a different organization targets nobody, a personal
repository has no teams and so ignores the form entirely, and AgentConnect never
creates, renames, or deletes these teams. An explicit `@<github-app-name>` is the broadcast
form and targets every matching review agent for the repository. When both forms
are present, broadcast wins; mentioning an unrelated GitHub user does not change
the configured review cadence.

Mention routing does not bypass the integration's event family, label filter,
installation attribution, or live maintainer authorization. Bot-sender veto still
applies to comments and review comments. A revision-bearing PR event authored by the
installed App is admitted as a lifecycle event: same-repository PRs follow the internal
CI review lane, while fork PRs wait for workflow approval. Another bot's revision-bearing
PR event never starts a review on its own: it leaves the manual-request Check, so a
maintainer starts the review with one click instead of finding nothing on the PR. A targeted agent
mention narrows an otherwise broader `updated` fan-out, while an event with no
AgentConnect mention continues to follow its configured cadence.
In a pull request conversation, an authorized explicit AgentConnect mention
offers a formal review when the integration allows formal reviews, and never
demands one: a mention is how people ask for a rebase, a test run, or an answer as
often as for a review, so the Agent decides from the comment. A comment that asks
for a review, or that mentions the Agent and asks for nothing else, is answered
with a formal review of the current revision; any other request is answered as an
ordinary conversation, and the Agent publishes no verdict nobody asked for. The
mention opens no review generation of its own, so the informational Check stays as
it is while the Agent decides. Once it decides to review, it says so before doing
the work, and from then on the Check shows that review in progress and ends with
its result; a review started this way that ends without a verdict is reported as
not completed, like any other. A verdict the Agent submits without having said so
still becomes that revision's result. A new revision, a Check rerun, and
`Request review` still always start a review. Turning formal reviews off must not
change trigger matching: selected PR events and authorized mentions still activate
the agent, but an authorized mention no longer offers or permits a formal review,
or leads to a review verdict. Independently
configured reporting for PR revision events remains separate. Review policy does
not select or change the hook's reply/output path; existing delivery behavior
continues to own that decision. The console presents review and reporting both
being off as `None`; selecting it changes neither trigger matching nor output
delivery. An ordinary unmentioned follow-up also remains conversation-only and
does not replace the current review verdict.

## Workspace navigation and repository access

Selecting a managed Azure DevOps repository requires the person's existing
linked Microsoft account to have the requested repository access. The
application verifies that account's effective permissions and access level.
A directly matching Microsoft identity needs no additional authorization. Repository
pickers hide repositories the person cannot read, and saving a workspace,
adding a repository, or raising its access checks again. Inferred workspace
access is the common ceiling of the person and application. An unverified
identity grants no new authority; provider failures ask the user to retry.
Microsoft account linking must be enabled in the deployment's console sign-in
configuration. No-auth deployments and deployments without that connector
cannot create or increase managed Azure repository authority.
The Integrations management list retains existing bindings and their health
without personal repository access or a live Azure request.

For cross-tenant Microsoft guests, the repository picker offers **Verify Microsoft
access** in a separate window. The person authenticates in the repository tenant;
this supplemental verification does not replace their console sign-in identity.
The Control Plane retains a refresh token through its secret cipher and refreshes
that tenant identity for background permission checks, even while the person is
offline. Removing or replacing the Microsoft link invalidates its verifications.
Expired consent or tenant policy may require verification again. Same-tenant
users, including people linked before an Azure organization was connected, keep
the direct path. Official Logto is sufficient; no custom identity endpoint or
Microsoft connector token storage is required.

Azure repository leases recheck the recorded authorizer's current Microsoft
identity and full authorized tier on every issuance and renewal. Lost access
or an unlinked identity stops new leases; existing leases expire within an hour.
Additional grants also use the scheduled suspension and recovery check. A
workspace records the person who last saved its repository and access; an
additional grant records its creator, replaced by the person who raises its
tier. Older Azure workspaces without a recorded authorizer require a member
with that access to save them again. The existing workspace editor permits
saving an unchanged Azure workspace for this purpose without replacing its
checkout.

The workspace options live in the agent's Workspace tab, above the files they
configure — not in Configuration, and not behind a summary row that navigates
there. A single `Edit` action owns the workspace source (scratch, GitHub,
GitLab, or a plain Git URL) together with repository, branch,
working-subdirectory, and repository-access settings; the card shows a derived
provider mark, never a stored source or a separate conversion switcher
(git-workspace-model.md §7). Replacing a workspace must replace the file
browser with it: the tree, the open preview, and the git status below the card
always belong to the workspace the card currently describes, never to the one
it replaced.

In the Workspace tab, callers who can edit the agent may create, edit, or delete
one file at a time when the workspace is scratch. New UTF-8 files use exclusive
creation and never overwrite an existing path; slash-separated names locate an
existing subdirectory or create the missing parent directories. Existing-file
edits load the complete file and save against the mtime they opened. Deletion also
requires the last-read mtime and asks first in a confirmation dialog. Saving or
deleting while the agent is working surfaces a conflict; otherwise the daemon quiesces its
runtime before atomically applying the mutation, so an agent change is never
silently overwritten or removed. GitHub workspace files remain read-only, and
workspace bodies continue to transit the control plane without being persisted.
File creation and editing stay inline in the Workspace file browser, replacing the
preview pane instead of opening a modal. Desktop keeps the file tree visible;
mobile uses the browser's existing list-to-preview drill-in and back action. The
file-browser header shows the current workspace-relative breadcrumb on the left
and `Add file`, `Edit`, and `Delete` actions on the right. New-file naming happens
in that breadcrumb; completed slash-separated directory names become breadcrumb
segments. The preview pane does not repeat the file name, path, or workspace label.

A Markdown preview renders a leading YAML frontmatter block as a keyed table above
the document, the way GitHub does — a memory topic file, a `SKILL.md`, and a
knowledge body all open with one, and CommonMark would otherwise read it as a
thematic break plus a setext heading. A sequence renders as a row of cells and a
nested mapping as its own table. A block that is not a readable mapping is hidden
rather than shown as prose, and the document body still renders; the raw text stays
visible through the preview's Code toggle. Editing always shows the file verbatim.

Managed Memory opens in the entry browser, which shares the Workspace
file browser's shell: the list pane, the preview summary row, and the header
actions. Runtime-native Memory, whose files the runtime itself formats, keeps the
file browser and its shared inline file editor and breadcrumb naming field. Neither
may introduce a separate prompt or modal flow for adding or editing; only the
persistence API and Memory's flat Markdown filename validation differ.
Entry-specific capabilities belong in the preview summary row: the entry browser
exposes `Edit`, `Delete`, and `History` there, and repository-backed Workspace
history must reuse the same action slot and history pane when it is added.

The Workspace card shows no `read` or `write` badge beside the repository; the Edit
workspace dialog owns that access, and an anonymous checkout is always `read`,
whatever preference is stored. The editor may switch freely between the sources,
choose another repository or branch, change the working subdirectory, edit
read/write access, or bind a manual checkout to the GitHub App. Before a mode,
repository, or branch change, state clearly that saving permanently replaces the
current daemon-local workspace files and cannot be undone. Use an explicit
`Replace workspace` save label for that destructive case. A working-subdirectory
or access-only edit preserves the current checkout.

The same Edit workspace dialog owns additional repository access for both GitHub and
scratch workspaces: it lists current grants, sets each one's access and checkout, adds
another repository, and revokes an existing grant. The Workspace card's repository
dropdown may also change an additional repository's or installation grant's access and
checkout, or revoke it. Both surfaces use the same options and vocabulary, and adding a
repository has one flow, **Authorize repository**, whose GitHub picker also offers an
organization owner "All of `<account>`" for each installation the agent does
not hold yet: the dropdown and contextual authorization prompts open the shared dialog at
the additional-repository step and return to the calling flow after authorization.

GitHub workspace settings expose one boolean named `Worktree`. When enabled, each
logical session runs in its own stable Git worktree under the Agent directory, so one
Agent can work on several sessions concurrently without sharing branch or file state.
When disabled, sessions use the primary checkout. Each worktree checks out its own
generated branch, `a10t/<user>/<word>-<word>`, naming the user who opened the session, so
the work a session produces can be pushed and reviewed under a name a human recognizes.
The `a10t` namespace is one no project names a branch, because Git refuses `x/…` beside an
existing branch `x`; a repository's own `dev` or `feature` branch never blocks a session.
Retention cleanup deletes that branch with the worktree, and only ever one under `a10t/`
(or the earlier `dev/`) whose commits are all already reachable from a remote. New GitHub
Agents default to enabled; existing Agents retain the shared-checkout behavior after
upgrade. A new chat in the console may override `Worktree` before its first turn without
changing the Agent; automatic triggers use the Agent setting.

The Workspace tab lets an authorized viewer switch between the primary checkout
and the stable worktree of any visible, unpurged session. Session details place a
Workspace link immediately before Details. For an unpurged session-scoped GitHub
checkout, it opens that session's worktree; for a shared GitHub checkout or Scratch,
it opens the Agent's primary workspace. Its git or folder icon reflects that source.
A session worktree is browse-only in the console: file editing and pull remain actions
on the primary workspace. When a selected session has no worktree, the browser says so
without naming a cause — a worktree that was cleaned up and one the session never had
are the same answer from this surface — and it must not present the missing worktree as
a new workspace with no files. That sentence belongs to the session whichever repository
is selected: a session-scoped read of an authorized additional repository addresses that
root's worktree for this session, so it may never answer with the Agent-scoped copy about
a repository the Agent materializes on its next session.

The checkout control occupies about one quarter of the Workspace file browser
header, opposite the current file breadcrumb. Its primary choice is named with
the main checkout's live branch, never a generic "Primary checkout" label. With no available
session worktree it is a static branch label with no menu; otherwise it switches
between that branch and the available worktrees. Worktree choices keep their
Session link so changing the viewed files and opening the originating conversation
remain distinct actions. Menu choices match the closed control's compact height,
while the menu itself may extend wider to keep titles legible. Their session time
stays out of the row and appears in its tooltip instead. Session links use their
message icon and label without a redundant external-link arrow. The Source card
remains directly above the browser and names the repository or scratch workspace
and, for a Git workspace, its configured branch.

Workspace changes are cold edits: active work is drained and existing cached
credentials are cleared before the new definition becomes active. Any edit that removes
write workspace authority for a repository must be rejected while an enabled GitHub
integration for that repository submits formal reviews or reports Checks; the user must
turn those actions off first. This conflict is a server-side invariant, not only an
editor validation.

An App-backed workspace follows a GitHub repository rename without treating it as a
workspace replacement. Its displayed repository and existing checkout origin converge
to the canonical new name while the branch, working subdirectory, and local files stay
in place.

For an isolated session with one open PR in its managed writable primary
repository, GitLab and Gitea feedback resumes that author session. No review
Trigger is required. The agent inspects current review and CI state and keeps
fixes on the existing branch. This association never guesses a session from a
shared checkout, a fork, or an additional workspace root. Provider event support
and delivery rules are documented in [Pull-request feedback continuation](designs/codehost-pr-feedback.md).

## A new agent's permission mode

A new agent, and an agent switched to another runtime, starts in the runtime's auto mode, where
the runtime's own review or classifier decides, or its full-access mode where the runtime offers
no auto mode, so work nobody is watching does not stop to wait for approval. It is the same pick turning assistant
mode on makes (see "Assistant-mode places"), taken from the modes the runtime reports when it
reports them. Which mode is which follows the description each runtime reports for it:

| Runtime                    | Preselected mode |
| -------------------------- | ---------------- |
| Claude Code                | Auto             |
| Codex                      | Auto review      |
| CodeBuddy Code             | Auto             |
| Devin                      | Smart            |
| Qoder CLI and Qoder CN CLI | Auto             |
| Qwen Code                  | Auto             |
| Google Antigravity         | Auto             |
| DeepSeek Harness           | Full access      |
| Copilot                    | Autopilot        |

A runtime is listed only when the description it reports for a mode says that mode decides on its
own or never asks. Where a listed runtime reports no auto mode, its full-access mode is taken
instead (Claude Code's Bypass permissions, for one); one that reports neither, and every runtime
not listed, starts in the runtime's own default. Choosing another runtime, in the form, the
agent's settings or a chat's runtime picker, preselects that runtime's mode again. The person
choosing may still pick any other mode, one that asks included, and with Manual the assistant mode
panel warns as it always has. The Control Plane applies the same pick to an agent created through
the API or the AgentConnect MCP tools without a permission mode, and to an edit that changes the
runtime without one; an edit that keeps the runtime keeps the mode.

The built-in agent a new organization gets on an install that runs a daemon pool starts in Claude
Code with its `default` model, in Auto. The console's form likewise picks a runtime's `default`
model when the runtime offers one, so the agent follows the runtime's own recommendation.

## A repository's Claude Code rules

In Claude Code's auto mode a classifier decides each action from prose rules: the `environment`,
`allow`, `soft_deny` and `hard_deny` lists of the `autoMode` block in its settings. It takes them
from user-level, managed and programmatic settings and not from the settings file in a
repository. Claude Code also ignores the `permissions.allow` list of a repository's settings file
until someone has trusted that folder, and each conversation's checkout is a new folder nobody has
trusted. Its `ask` and `deny` lists still apply, so every command the repository
allows asks a person instead. A session nobody is watching has no person to answer a request or to
clear a blocked action. A team therefore needs one place to say what its agent may do unattended
in a repository, without configuring every machine the agent can run on.

That place is the repository. For an agent whose workspace is a Git repository, the daemon passes
the `autoMode` lists and the `permissions` `allow`, `ask` and `deny` lists of
`.claude/settings.json` to every Claude Code session as programmatic settings, when the session is
created and again when it is resumed:

- **The agent's branch decides, never the working tree.** The file is read as the checkout's
  remote-tracking copy of the agent's configured branch holds it, beside the session's working
  directory. A task branch, an uncommitted edit and a pull request under review grant a session
  nothing; whoever can land a commit on that branch sets the rules, as with the repository's CI
  configuration.
- **A repository adds to the runtime's rules and cannot drop them.** Each auto mode list is passed
  with `$defaults` in it whether or not the file spells it, so a list in the file never replaces the
  built-in one. Other keys of the block are not passed, nor `permissions` keys other than the
  three lists (`defaultMode`, `additionalDirectories`).
- **A path rule keeps its meaning.** Claude Code reads a rule that names a path from the
  repository's root, such as `Edit(/docs/**)`, against the folder of the file that holds it, and
  programmatic settings reach it as a temporary file. So the daemon passes such a rule as the
  absolute path in the session's checkout.
- **Rules from other places still apply.** The runtime combines these lists with any in the
  user-level and managed settings of the machine and with the working tree's own `ask` and `deny`
  lists; none replaces another. A deny wins over an ask and an ask over an allow, wherever each
  comes from, so a repository cannot allow what the daemon denies to protect a runtime's credentials.
- **A file that cannot be used grants nothing.** No file or no such branch is the ordinary case and
  is silent. A file that is not valid, or is larger than 256 KiB, is logged by the daemon. The
  session starts either way.
- **Memory-distillation and research sessions get none.** They work on content the repository's
  maintainers never vouched for.

The remote-tracking ref lives in the checkout, which a session's own tools can write. Reading it
keeps a branch or a reviewed change from granting itself rules; it is not a defense against a
runtime that deliberately rewrites its own refs.

## Agent model credentials

Provider keys are organization-scoped, encrypted and write-only. On desktop,
Runs on and Model credentials appear side by side in the same row. A self-hosted agent
has two Model credentials choices:
Daemon login (the default) and Provider key (Beta). Only the Provider key
choice is Beta. With saved credentials, model pickers offer only models
whose Anthropic or OpenAI key is configured, including Decision rules and their
fallback. The daemon matches the key to each session's selected runtime and model.
While saved credentials load, the form preserves the selected model and blocks saving
without reporting a missing key. A failed lookup shows a retry action; a successful
empty lookup asks for a configured key. Save failures remain visible beside the
dialog's save controls, including when a daemon must be upgraded.
Cloud keeps its existing
subscription credentials and ignores this selection, including after a move from
a self-hosted daemon.

The daemon retrieves the selected key when starting the runtime process and applies
its key, endpoint and custom headers together in the child environment. Selecting a
key does not log in, log out, or modify the host's runtime login files. Missing keys
and credential delivery failures refuse that launch rather than falling back to a
different billing source. Runtime output masks the injected secrets. Key updates
take effect on the next process start; a running process keeps its original key.
Sandboxed launches with a selected key skip seeding host runtime settings and
credentials into their private runtime home.

## Agent secret environment variables

A write-only secret (the console's Secrets card, `AgentSpec.secrets`) is not an
ordinary env var, and the agent must never treat it as one. Two halves, both
mandatory:

- The daemon tells the agent WHICH env var names are secrets as standing session
  context — names only, never values — with the instruction to use them in place
  and refuse to reveal them.
- The daemon masks known secret values out of every agent-emitted surface —
  platform messages, the live webchat stream, persisted transcripts (including
  tool rawInput/rawOutput shown by the console's "View detail"), GitHub comments,
  memory extraction, and permission/elicitation cards — rendering `[secret:NAME]`
  in their place.

Masking is containment for accidental echoes, not a security boundary: the agent's
processes can legitimately read the value from their environment, and a hostile
prompt can re-encode it past any literal-match filter. Values too short to mask
meaningfully are left alone rather than mangling unrelated output. Neither half
substitutes for the other: the notice is what makes the agent behave; the mask is
what keeps a slip out of chat and the permanent record.

A live secret (marked **Live** in the Secrets card) is never in the environment:
the agent's shell loads it with `agentconnect-secrets exec --only NAME -- <command>`
when a command needs it, so saving, rotating or removing one restarts nothing and
reaches the next command at once. Its name is in the standing context with that
line, its value is masked like any secret, and its name may not repeat an env var
or secret of the agent or its organization. A process that already loaded it keeps
the old value until restarted.

Agent env and secret values configured in the console enter only the ACP child
process environment; they are not configuration-template inputs. Every string in
`agent.json`, including descriptions and scheduled-task trigger text, is literal.
Environment values must never be copied into model context through interpolation.

## Local GitHub credential exposure

GitHub App installation tokens are internal transport material, not a public daemon
CLI feature. Credential-helper commands must stay hidden from normal help output and
the local credential socket must reject requests that do not carry the runtime-only
capability for the selected agent. The capability is generated in daemon memory and
must never be written to a shim, git config, agent config, or log.

Do not inject an AgentConnect-minted token as a long-lived `GH_TOKEN` in the ACP
runtime environment. Fetch it only for the specific `git` or `gh` invocation that
needs it, and log only the agent, repository, credential plane, and outcome.

This is defense in depth against casual extraction, not a claim that software can
hide a bearer token from a host administrator who can inspect or modify the daemon
and its child processes.

## Execution strategy names

The console names an execution strategy plainly: `host` is **Host**, the default
process-level sandbox (`srt` today) is **Sandbox**, and `microsandbox` is **VM**. The
generic **Sandbox** belongs to whichever process-level strategy is the default; every
other strategy shows its own name, so `srt` reads **SRT** once another strategy
becomes the default, and a strategy the console does not know shows its slug. The
technology and boundary behind a name (bubblewrap process isolation, one microVM per
session, no boundary) go in its tooltip, never in the label or in helper text.

## Sandbox availability and feature support

The daemon's **Runtimes** section has one tab per execution strategy in the daemon's
strategy table, in a fixed order (**Host**, **Sandbox**, **VM**, then any other), and
defaults to **Host**. A tab lists the runtimes that strategy can start, with the models
they advertise there, and counts the agents whose execution strategy it is; a strategy
the daemon cannot run shows its probe's reason instead of runtimes. A daemon that
predates the table keeps a **Host / Sandbox** switch when sandboxing is optional, and a
daemon that requires sandboxing, including a managed pool member, shows only the
sandbox view. Switching tabs changes only the displayed runtime facts; it does not
change an agent's execution setting. Image-only installation warnings belong to a tab
that starts the image (**VM**, or a legacy daemon's **Sandbox**), while the other tabs
show the host's runtime version and login result. A missing image binary must not mark
the host runtime unavailable. The tabs add no probe sweep.

Installation and login are independent. Each tab shows an installed runtime even
without a stored login, with **Login required** in that case. A stored login, or
provider credentials Claude Code accepts without that login (an API key, auth
token, or OAuth token in host env or `settings.json` env), keeps a missing runtime visible with **Binary not installed on host** or **Binary not installed in image**,
according to the install the selected tab starts. Only a runtime with neither an
installation in that environment nor credentials is hidden. Missing binaries take
precedence over login warnings. Enumerating models does not prove that the runtime is
signed in; expired credentials remain visible and may require login. A custom provider
base URL without a secret is not credentials.
Runtime pickers group choices displaying **Login required** at the end, preserving
the order within each group. These choices remain selectable.

Gemini CLI (`gemini`) is excluded from automatic runtime discovery, including
cached registry data. Google coding agents use the Google Antigravity
(`antigravity-acp`) entry. Existing agents configured for Gemini CLI need to
select Antigravity and complete its authentication before starting new sessions.

Self-hosted daemons need the native Antigravity CLI (`agy`) on their PATH.
Sign in with the CLI before resuming a session created with the standalone
adapter. With the default data directories, the daemon imports that session's
history on its first native resume. The full runtime image includes the CLI.
For directly configured remote MCP servers, the daemon follows the runtime's
advertised transports. When native `agy acp` omits that declaration, the daemon
uses Streamable HTTP and skips legacy SSE endpoints.

On self-hosted daemons, a tab that starts the image initially folds away runtimes
installed in the image but not on the host. A **Show runtimes not on host** control
reveals them with their existing login status. This is presentation only; discovery
and runtime selection keep the full inventory. Managed pools show their full image
inventory directly.

A daemon group's **Runtimes** section has the same tabs, names and order. A tab appears
when at least one serving member's table offers the strategy, the rule the picker and
placement apply to a group, and shows a probe reason when no serving member can run it.
A tab lists only what every serving member able to run that strategy offers there,
runtimes and models alike, read from their entries for it; a member that reports no
table counts in every tab with its single list, and a group whose serving members all
predate the table keeps one list. Login warnings name only the members a tab reads,
and a tab that starts the image folds a runtime any of them lacks on the host.

Every feature is supported in environments both **with and without** an OS sandbox,
and a trusted agent may deliberately run unsandboxed. A sandbox is a best-effort
isolation layer, never a precondition: no feature may fail closed just because the
host has no sandbox mechanism (for example macOS, or a Linux host without
bubblewrap) or because the agent is configured to run outside one. Doing so would
silently make the feature unavailable in a supported environment, which is a
regression, not a safety win.

When a feature processes attacker-influenced input — the clearest case is memory
dreaming, whose consolidation reads the agent's own past sessions — it confines that
work exactly when the agent itself runs sandboxed, as best-effort isolation of that
input from provider and host credentials. When the agent runs unsandboxed (trusted,
or no mechanism available) the feature still runs; the residual credential exposure
in that mode is an accepted, documented trade-off, closed later by per-runtime
credential brokering, not by refusing to run. Independent, sandbox-agnostic
mitigations (for example excluding an agent's tool credentials from a dream's
environment entirely) still apply in both modes.

## Model selection for runtimes without an ACP model selector

Some runtimes offer no model selector over ACP. A native catalog driver may
supply their model list, but changing models requires a new session. A runtime
that advertises an ACP model selector can switch models within a running session.
