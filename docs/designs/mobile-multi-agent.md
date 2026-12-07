# Multi-Agent Conversations in the Mobile App

**Status:** Decided design (owner review 2026-12-04, open questions answered in §10).
**Scope:** bring agentconnect-md/mobile-app (Flutter; iOS, Android, macOS) to parity with web's multi-agent webchat
conversations: composer @mentions, adding agents to and removing them from a conversation, switching the current agent
(focus), message attribution, approval-card attribution, run settings, and reconnecting mid-turn.
**Related designs:** [webchat-multi-agents.md](webchat-multi-agents.md) (roster, addressing, streams, protocol),
[merged-conversation-view.md](merged-conversation-view.md) (merged read),
[webchat-threads.md](webchat-threads.md) and [auto-session-mode.md](auto-session-mode.md) §10 (coordinator, threads),
[webchat-cross-integration-continuation.md](webchat-cross-integration-continuation.md) (continuing conversations from elsewhere),
[mobile-devices-qr-login.md](mobile-devices-qr-login.md) (the app's OAuth device sign-in).

Notation: **(read)** = code or documentation read while writing this design; **(inferred)** = inferred, not confirmed in
code or on the test environment. App code is as of mobile-app `origin/main` (`310559f`); this repository as of `bbd8c814f`.

---

## 1. Summary

Web's multi-agent conversations are implemented through M2 of webchat-multi-agents.md: an owner's webchat conversation
can have up to 8 participating agents, a message without an @ goes to everyone, an @ narrows it to the named agents,
each agent has its own session, and the page shows streams split by `(turnId, agentId)` and merges the members'
transcripts by `postId`.

The app today **can open** such a conversation and **can continue it** (`POST /webchat/conversations/token` restores the
socket of the whole conversation), but it treats the conversation as single-agent: every agent's stream is mixed into
one lane, and the first `done` ends the whole turn; every agent's message is drawn with the focused agent's avatar and
name; question-card and Fill-card answers go to the primary; only the focused session's approvals are listed; the run
settings chips are still there, but changes reach only the primary; and after a disconnect it gives up on resuming.
The app also **cannot** create a multi-agent conversation, add or remove agents, or complete @mentions.

Conclusions of this design:

1. **The server needs no change.** The app's existing OAuth token (`mcp:read mcp:write`, bound to one org, not
   `interactiveOnly`) can call every CP endpoint needed; adding and removing agents is owner-only, and the app's
   principal is the user, so that holds (§6).
2. **Correctness first, then capabilities.** Phase 1 changes only the app: lanes by `(turnId, agentId)`, message
   attribution, answers carrying `agentId`, materialized standing mentions, approvals of every member, run settings
   hidden when multi-agent, and, at the end of the phase, per-lane resume. Phase 2 adds @ completion, creating
   multi-agent conversations in the app (Home multi-select), and adding/removing agents in a just-created conversation.
   Phase 3 adds the merged read view, so "focus" governs only the workspace and details, as on web.
3. **Adding and removing agents follows web's restriction**: offered only in a conversation created in this visit that
   has not left its new-chat page; not offered in a conversation reopened from the list (§5.1). Web does not change
   this. Web's session page has since read every member session's approvals (§7).

## 2. Web's multi-agent model (what the app aligns with)

### 2.1 Roster

- A conversation = a `WebchatConversation` plus `WebchatConversationAgent` rows; the first agent is the **primary**,
  never replaced and never removable; the cap is `WEBCHAT_ROSTER_CAP = 8`. (read: `packages/control-plane/src/http/routes/webchat-token.ts`)
- Creating: `POST /orgs/:org/webchat/conversations/token {agentIds[]}`, the first is the primary; with more than one,
  every agent's daemon must be **currently online** and declare `webchat_multi_agent_v1`, otherwise 409. (read: `firstWithoutMultiAgent`)
- Adding: `POST /orgs/:org/webchat/conversations/:id/agents {agentId}`; removing: `DELETE …/agents/:agentId`.
  Both are owner-only (`ownedBy(conversationId, orgId, userId)`, a non-owner gets 404) and idempotent, and adding
  re-runs the capability gate over the whole roster. **Coordinator conversations and session-continuation
  conversations have fixed participants** (409); removing the primary is 409. (read)
- Refreshing the roster = the browser rebuilds the socket, and the new `rc/verify` brings the new roster back; there is
  no roster push. (read: webchat-multi-agents.md §3.1)
- `GET /sessions/:id`'s `participants: [{agentId, name, primary}]` serves "a session page without a socket";
  `ownsConversation` says whether the caller is the owner. (read: `packages/control-plane/src/http/dto/index.ts`)
- The socket's `ready` frame carries `participants: [{agentId, primary?}]` (**without names**; names come from the
  org's agent list). (read: `packages/relay/src/relay-browser-connection.ts`)

### 2.2 Addressing

- A send without an @: web **materializes** the standing mention as `mentions = the whole roster` (`wireMentions`), so
  every participant is activated with `trigger:'mention'`, and when they answer concurrently the slower one does not
  misjudge at the turn-final recompute that it "wasn't being addressed" and go silent. The relay also defaults to
  everyone when `targets` is empty, but that is the compatibility path (`trigger:'dm'`, which goes silent).
  (read: `packages/web/src/lib/conversation-addressing.ts`, §4.2)
- With an @: `typedMentionIds` text-matches against roster names, taking the **longest** name at each `@`, which must
  not be glued to another word on either side (Unicode-aware, so CJK names work); two agents with the same name are
  both woken. (read)
- `/` skills: each participant lists its own runtime's skills (the same name may appear several times, with the
  owner's avatar), and picking one merges that agent into `mentions`, which narrows to it.
  (read: `SessionDetailView.tsx` `commandParticipants` / `onCommandPick`)
- Browser frame: `{text, turnId, mentions?, targets?, thread?, attachments?, files?}`; each target with
  `targets ⊄ roster` gets `ack{accepted:false, agentId, reason:'not_participant'}`. (read: `parseBrowserFrame`, `sendTurn`)

### 2.3 Streams and attribution

- `ack`, `output` and `done` all carry an optional `agentId`; a multi-target turn has one ack, one lane and one
  `done` per target. (read: `packages/protocol/src/frames/webchat.ts`)
- Committed replies arrive as `post` (`WebchatPost.author = {kind:'agent', agentId}`); agents go on talking to each
  other (§5.2a, bounded by the hop cap), and an agent-initiated turn has no browser turnId, its first `output` frame
  carrying `initiator:'agent'`. (read: design §5.2a / §7)
- Single-daemon operations (`resume`, `attach`, `cancel`, `elicitation_choice`, `fill_submit`, `fill_open`,
  `app_rpc`, `app_close`) go to the matching participant by `agentId`, defaulting to the primary; `set_*` and
  `new_session` always go to the primary; a `cancel` without `agentId` fans out to every participant when
  multi-agent. (read: `sendOp`)

### 2.4 Reading: the merged view

The session page reads each member's current session transcript separately (`GET /sessions/:id/messages`, each
authorized on its own) and merges on the client: webchat text rows are deduplicated only by `postId`, the author's copy
winning; tool and reasoning rows are not deduplicated and each stays with its agent. The CP does no content join.
(read: merged-conversation-view.md §4, §6)

Every participant's transcript contains the others' posts as context (from when it joined), so **reading only the
primary's transcript normally shows the whole conversation's text**, just not the others' tool and reasoning rows.
The daemon writes a peer's post with `sender` = the author's agent id and the origin `postId`
(`recordWebchatContextPost`), but the relay's context copies are best effort: one is skipped for a participant whose
daemon has no connection at that moment (`sendTurn`), so a reply seen live can be missing from a single member's
transcript after a reload. Only the union is complete (merged-conversation-view.md §6), which phase 3's merged view
reads. (read: a two-agent conversation on the test environment, 2026-12-07: each member session's
`GET /sessions/:id/messages` held the person's row and both agents' replies, each agent row's `sender` its agentId)

### 2.5 What "switching the current agent" is on web

- The "focus" of `SessionAgentFocusMenu` / `HeaderPeople` is **not routing**. It picks "whose workspace the side dock
  reads": Files / Git / Computer, the model and daemon in details, and `?file=&agent=` deep links all follow focus; the
  transcript stays merged. (read: the `HeaderPeople.tsx` comment "several means the focus picks whose workspace the
  dock reads", `filesAgentId = headerFocusAgentId`)
- Routing is decided by the composer: webchat conversations by @; a multi-member conversation **continued from a chat
  source (Slack etc.)** has a recipient chip in the composer (`COMPOSER_RECIPIENT_ON/OFF`) and continues one member
  session at a time; a hook-sourced conversation, like webchat, @s every continuable member.
  (read: `pickRecipient`, `wholeConversation`)

### 2.6 Run settings

When multi-agent (roster > 1), web **hides** the model / effort / permission / fast selectors and offers no `/new`;
`/stop` stays. Each participant runs its own configured defaults; `set_*` has no `agentId` and appears only in
single-agent conversations. Per-agent run controls are an unfinished M3 item of the design.
(read: `!multiLive && <RuntimeModelSelect …>`, `runtimeCommandsOpen = !multiLive && …`, §9.3)

### 2.7 Coordinator, threads, admin MCP

- Opening a single agent from Home or an agent page → enters the **member's private coordinator conversation with that
  agent**; it accepts no other participant (adding is 409). Picking two or more agents on web's Home creates an
  **ordinary** multi-agent conversation, not a coordinator one.
  (read: `HomeView.tsx` `coordinated = !multi && …`, auto-session-mode.md §10)
- Threads (`view=roots`, the thread panel, tasks holding threads) exist only in coordinator conversations; multi-agent
  conversations have none. webchat-threads.md §4.1's "every agent takes part in every thread" rule is written for when
  a coordinator one day admits a second participant. (read)
- The delegated `agentconnect-admin` MCP is granted only in single-participant conversations, so MCP write-approval
  cards (`mcp-operations`) never appear in multi-agent conversations. (read: §10.3)
- `/new` is not offered in multi-agent or AHP conversations. (read: auto-session-mode.md §10)

### 2.8 Two gaps of web itself (noted in passing)

- The add `+` and remove `×` appear only when `isPg` (a conversation created in this tab, still in the
  PlaygroundProvider); a webchat conversation reopened from the list (`isWebchat`) can only @ within its existing
  roster and cannot add agents. The code comment's reason is "an adopted session has no provider-side state", not a
  server restriction. (read: `SessionDetailView.tsx` "Joins and removals … stay playground-only")
  **Decision (2026-12-04):** this is product behavior, not a gap to fill; web does not change, and the app follows the
  same restriction (§5.1 `canEditRoster`).
- The session page's approval card read only the representative session, so other members' approvals appeared
  only in the global Approvals. Fixed in agentconnect-md/agentconnect#4704 (§7).

## 3. The app today and the gaps

| Aspect                         | The app now (mobile-app `origin/main`)                                                                                                                                                                                                                          | Gap                                                                                                                                                      |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Conversation identity          | The list groups by `conversations[]`; `Conversation.sessions` are the member sessions (read: `models.dart`)                                                                                                                                                     | Does not read `GET /sessions/:id`'s `participants` / `ownsConversation`; does not know the primary or whether it is the owner                            |
| Phone header                   | With several members `AppBar.bottom` is a `Segmented`; switching = another transcript + another `ChatView` (read: `session_screen.dart`)                                                                                                                        | Means "whose session to read", unlike web's focus (whose workspace); after switching to a non-primary the composer still sends to the whole conversation |
| Mac header                     | `SessionHeaderBar`'s `_People` menu; picking also swaps the transcript (read: `session_header_bar.dart`)                                                                                                                                                        | Same                                                                                                                                                     |
| Message attribution            | `AgentEntry` has no author; `_AgentMessage` draws avatar and name from the single `agent` passed in (read: `bubbles.dart`)                                                                                                                                      | **Another agent's reply shows as the focused agent's**                                                                                                   |
| Live stream                    | Only counts `ready.participants`; `ack` / `output` / `done` / `post` do not read `agentId`; one `OutputOrderer`; the first `done` sets `busy=false`, `_turnId=null` (read: `frames.dart`, `chat_controller.dart`)                                               | Several agents' indexes interfere; the whole turn ends while a second agent is still writing                                                             |
| Addressing                     | Turn frames carry no `mentions` / `targets` (read: `_start`)                                                                                                                                                                                                    | The relay's compatibility default sends to everyone, but via `trigger:'dm'`, so the slower of concurrent answers may go silent; no @                     |
| Card answers                   | `elicitation_choice`, `fill_submit`, `fill_open` all carry the controller's `agentId` (primary or focus) (read)                                                                                                                                                 | Answers to another agent's question or Fill card go to the wrong daemon                                                                                  |
| Approvals                      | `approvals.forSession(s.sessionId)` lists only the focused session (read)                                                                                                                                                                                       | Other members' approvals do not appear in the conversation                                                                                               |
| Run settings                   | When multi-agent, model / effort / permission / fast are hidden from `/` (`participants <= 1`), but **RunChips still show**, with values from the focused session, and changes via `set_*` reach only the primary (read: `chat_view.dart`, `run_settings.dart`) | What is shown and what takes effect disagree                                                                                                             |
| `/` skills                     | Fetches the skills of `widget.agentId` alone (read)                                                                                                                                                                                                             | Other participants' skills are invisible, and picking does not narrow                                                                                    |
| Steer                          | No steering when multi-agent (`participants <= 1`) (read)                                                                                                                                                                                                       | Matches web; kept                                                                                                                                        |
| Reconnecting mid-turn          | With `participants > 1`, `_recover` goes straight to `_loseTurn`, and `resync` is not handled either (read)                                                                                                                                                     | A limitation stated in the README; needs per-lane resume                                                                                                 |
| Joining a stream on cold start | No `attach` (read)                                                                                                                                                                                                                                              | After the app is killed and reopened, a reply still being written is invisible until the transcript refreshes                                            |
| New conversations              | Home's Ask and a new chat pick one agent only, via the coordinator or `/agents/:id/webchat/token` (read: `coordinator.dart`, `agent_picker.dart`)                                                                                                               | Cannot create multi-agent conversations                                                                                                                  |
| Adding / removing agents       | None                                                                                                                                                                                                                                                            | —                                                                                                                                                        |
| Workspace                      | `WorkspaceRef(agentId: s.agentId …)` follows the focused session (read)                                                                                                                                                                                         | Already matches web's focus semantics; kept                                                                                                              |

The README's two limitations:

- "Multi-agent rooms offer no runtime commands" (the `frames.dart` comment) — the new design **keeps** this and hides
  RunChips too, matching web (§5.8).
- "Reconnecting mid-turn only gives a notice when the conversation has several agents" (README, Reconnecting
  mid-turn) — the new design **removes** this in favor of per-lane resume (§5.10); the fallback when resuming fails is
  unchanged (end the lane, reload the transcript, notify where appropriate).

## 4. Design principles

1. **Semantics match web; interaction is redone for the phone.** The rules for roster, addressing, focus, run settings
   and permissions are taken as-is from web and the CP; only triggers and layout are redesigned for touch, the soft
   keyboard and small screens.
2. **The app's internal model is per lane.** A lane = `(turnId, agentId)`; every "whose is this" is read from the lane
   or the row's author, never from "the current focus".
3. **No server changes.** Every endpoint needed exists; capability checks use the app's existing `capabilitySource` +
   `Machine.features`.
4. **Single-agent conversations behave as before.** With a roster of 1, all new logic reduces to today's behavior (the
   same constraint as web).

## 5. App design

### 5.1 Roster state (`RoomRoster`, new)

- Source precedence: the socket's `ready.participants` (newest, verified) > `GET /sessions/:id`'s `participants` > the
  list grouping's `Conversation.sessions` (historical members, possibly including removed ones). The same order as
  web's `resolveRoster`.
- Each member: `agentId`, `primary`, display name (from `orgData.agent(id).label`, else `participants.name`, else a
  short id), avatar, and the member's current session id (found in `Conversation.sessions` by `agentId`).
- Also: `ownsConversation`, `coordinator` (a coordinator conversation cannot add agents), `continuation` (a session
  continuation cannot add agents), `multi = roster.length > 1`.
- `canEditRoster` (may add / remove agents) = the conversation was **created in the app in this visit and is still on
  its new-chat page** (web's `isPg`; in the app, the in-memory `NewChatScreen` path (read: `new_chat_screen.dart`)),
  and is neither coordinator nor continuation. A conversation reopened after leaving that page — from the list, a push
  or a link (via `SessionScreen`) — is always `false`, even when the user is the owner and the server would allow it:
  the product decision of 2026-12-04, matching web, which also offers no add/remove in a reopened conversation
  (§2.8, §10).
- After a roster change (add / remove) succeeds: update optimistically from the `participants` the CP returns, then
  **rebuild the socket** (as web does, refreshing the relay's cache).

### 5.2 Message attribution (which agent a message header shows)

- `AgentEntry` gains `agentId`; a `TranscriptItem`'s `sender` is already the agentId (a row is judged an agent row when
  `agentIds.contains(m.sender)`), so it is carried straight over.
- `_AgentMessage` takes avatar and name from the row's `agentId`, no longer from the single `agent` passed in.
- **Consecutive messages from the same agent share one header** (avatar and name only on the first); a change of
  author draws it again. Phone screens are narrow, and this saves space over a header on every message.
- When multi-agent, the agent name gets a small status dot: that agent's state in the current turn, "writing / waiting
  for approval / done" (from lane state).
- Live area: one block per lane, its header the agent's avatar + name + a status line (Thinking / Using tool / Waiting
  for approval); lanes writing side by side are stacked in **order of first frame arrival** and do not jump with
  later frames.
- An agent-initiated turn (`initiator:'agent'`, no local turnId) also opens a lane, its header carrying a small
  "@A → B" style label saying who called it (from the post's `addressedAgentIds` or the output's initiator;
  (inferred) show only the author at first, and the label in phase 3).
- Mac and phone share one implementation.

### 5.3 Reworking the live stream (`ChatController`)

- `ReadyFrame` parses the full `participants` (agentId + primary) instead of counting them.
- `AckFrame` / `OutputFrame` / `DoneFrame` / `ResumedFrame` / `PostFrame` parse `agentId` (default = the only agent /
  the primary).
- Each lane has its own `OutputOrderer`, segments table and status line; `busy` = any lane not ended; only the last
  lane's `done` ends the whole turn and triggers `onTurnDone` and the queued-message dequeue. Web pre-creates lanes
  from the explicit targets when sending; for a send without a roster, whose targets the relay decides, it adds a lane
  per participant once `ready` brings the roster. The app does the same: pre-create lanes from this send's `mentions`,
  add one when an ack arrives, and also when a first frame beats its ack.
- A `not_participant` ack: that lane ends at once, a notice above the composer says "X is no longer in this
  conversation", and the roster is refreshed.
- Each `LiveItem` records `agentId`; answers to question, Fill and MCP App cards use **the card's own** `agentId`
  (fixing the wrong-daemon delivery of §3).
- Stop: a `cancel` without `agentId` (the relay fans it out to everyone); long-pressing a lane header offers "Stop
  this agent" (with `agentId`).

### 5.4 Composer @ completion (phone soft keyboard)

Trigger and filtering (rules taken from `mentionQueryAt`, `typedMentionIds`):

- Typing `@` at a word start (the previous character not a letter / digit / underscore) opens the list; whitespace
  after the `@` closes it; filtering is by substring, case-insensitive.
- The list **sits right above the composer**, in the same place and component style as the existing `/` command list
  (not floating at the caret: caret coordinates are unstable on phones, and the keyboard occupies the space below).
  At most 5 rows show, scrollable; each row is 44pt: avatar, name, and a trailing note ("In conversation" / "Add to
  conversation" / a dimmed reason).
- **Nothing happens while the IME is composing**: while `TextEditingValue.composing` is valid, Enter does not select
  and the list does not close; an `@研究` typed with Chinese pinyin takes part in filtering only once committed.
- Tapping a row: replaces the whole token (`@` to the next whitespace, see `mentionSpanEnd`) with `@Name `, puts the
  caret after the space, and **keeps the keyboard open**.
- Hardware keyboards (iPad, Mac, phones with an external keyboard): ↑↓ move, Enter / Tab select, Esc closes; dimmed
  rows are skipped.

Candidates:

- Roster members always come first.
- With `canEditRoster` (§5.1: created in this visit, still on the new-chat page, neither coordinator nor
  continuation), a roster under 8, and no running turn or queued message, agents outside the roster are listed too,
  marked "Add to conversation"; picking one = inserting `@Name ` and calling the add endpoint at the same time; **the
  send button is disabled while adding** (web's `joining`), and on failure the inserted `@Name ` is withdrawn if the
  text was not edited, with the reason shown above the composer (a 409's message verbatim).
- Agents outside the roster that cannot be picked are dimmed with a reason: offline, daemon lacks multi-agent support
  (the app checks `webchat_multi_agent_v1` via `capabilitySource(agent, machines).features`), runtime sign-in
  required. The same dimming rules as web's Home.
- A conversation reopened from the list: candidates are roster members only (as in web's adopted conversations); "Add
  to conversation" never appears.
- In a single-agent conversation: the list opens only with `canEditRoster` (its point then being "pull someone in");
  otherwise `@` is an ordinary character.

Display and sending:

- A custom `TextEditingController.buildTextSpan` colors recognized `@Name`s (the same matching as on send), the
  equivalent of web's command highlight layer; no indivisible chips (inline chips in Flutter's `TextField` are
  costly, and deleting halfway naturally drops the mention, matching web's current behavior).
- A **routing hint** line above the composer: "→ Everyone" or "→ A, B" (webchat-multi-agents.md §9.2 requires routing
  to be always visible); not shown with a roster of 1.
- Sending: `mentions = typedMentionIds(roster, text)`; when empty and the roster is > 1, `mentions = the whole roster`
  (the materialized standing mention). A `/` skill's owner is merged into `mentions`.
- The toolbar gains an **"@" button** (shown when the roster is > 1 or `canEditRoster`): inserts `@` at the caret and
  opens the list; phone users do not necessarily know they can @.

### 5.5 The add-agent picker

- Entry points: the participants panel's "Add agent" (§5.6), the off-roster rows of the toolbar "@" list, and the "+"
  when creating from Home (§5.11). The first two appear only with `canEditRoster`; a reopened conversation has no add
  entry at all.
- Phone: a bottom sheet with a search box on top and a list styled like the existing `agent_picker.dart` (reusing
  `chatAgents(...)`'s active + webchat filter); roster members show a check and cannot be tapped; unpickable agents are
  dimmed with a reason (as in §5.4); the bottom reads "Up to 8 agents".
- Mac: a secondary popover inside the header participants popover, the same list, keyboard-navigable.
- After a pick: `POST …/agents`; success → optimistic roster update → socket rebuild → a local notice in the
  transcript, "Added X; it sees this conversation from now on" (design §3.1: history from before joining is not
  backfilled to a new member). Failure → a toast with the server's message.
- While a turn runs or messages are queued, the "Add" button is disabled with "Wait for the current reply to finish"
  (web refuses likewise).

### 5.6 The participants panel and "switching the current agent"

Replace the phone's `Segmented` with a header avatar stack like web's `HeaderPeople`:

- Header: the focused agent's avatar + up to two more avatars + a small "+N" badge when the roster is > 1; tapping it
  → the **participants panel** (a bottom sheet on phones, a popover on the Mac).
- Panel sections:
  - **Agents**: each row with avatar and name, no marker for the primary (as on web), and the focused row's model ·
    daemon in gray beneath; a trailing "↗" opens the agent's details; with `canEditRoster` a non-primary member can
    be removed (swipe left "Remove" on phones, hover × on the Mac), after a confirmation; disabled while a turn runs
    or messages are queued.
  - **Add agent** (only with `canEditRoster`).
  - **People**: the people who wrote in the conversation (the existing Mac `humans` logic).
  - Bottom: who can see this conversation (the existing Share information).
- **Tapping an agent row = making it the focus.** Focus decides only: whose Files, Git and Tasks the workspace sheet /
  Mac side panel read; whose model / daemon the details show; and the `agent` carried by a single message's share
  deep link. **It no longer swaps the transcript or the composer's recipients.**
- The focus semantics follow web, per the 2026-12-04 decision. Transition in phase 1 (before the merged view): keep
  "whose transcript to read", but default to the **primary** (its transcript is the most complete, see §2.4); once
  message attribution is fixed, reading the primary shows all the text. When switched to another member, the top of
  the transcript gets a line "Viewing X's record (with tool steps)".
- **Multi-member conversations from a chat source** (a Slack thread with several agents, continuable): keep a "Send
  to" recipient chip above the composer and continue one member session at a time (web's `pickRecipient`); the choice
  changes the continuation token (`continueChatGrant(memberSessionId)`) and cannot change while a turn runs;
  hook-sourced conversations @ every continuable member (web's `wholeConversation`). This item is phase 3; phase 1
  keeps today's behavior (the focused session is the recipient).

### 5.7 Approval-card attribution

- The session page lists pending approvals of **every member session**: `approvals.forSession(id)` once per roster
  member's current session, merged (`GET /sessions/:id/permission-requests`, already in use).
- The card header reads "<agent name> requests …" with the avatar (the existing `ApprovalCard` already shows the agent;
  confirm it is not omitted in the inline in-conversation mode).
- Position: still at the transcript's tail (the existing `trailing`), sorted by request time; if that agent has a lane
  in progress, the lane header's status reads "Waiting for approval", and tapping the status scrolls to the card.
- Decisions go through `POST /sessions/:sid/permission-requests/:id/decision` (already in use), `sid` being the
  request's own `sessionId`, not the focused session.
- The right to decide is per agent (an editor of that agent, or the conversation owner where that agent allows chat
  approvals), and the server never returns a request the caller cannot answer: the list and the decision share one
  admission (`session-permission-requests.ts`). So each member's list is read on its own, and a 403, 409
  (`DAEMON_FEATURE_MISSING`) or 503 for one member is not an error for the conversation. A lane whose status reads
  "Waiting for approval" with no card to show says who can answer (the 403's message) instead of scrolling to nothing.
- Title: a multi-agent conversation has one title, its primary participant's (webchat-multi-agents.md §8). The grouped
  list carries it as `conversations[].title`, and a member session's push uses it; the list row and the notification
  use it instead of the newest member's own title.
- Push: pushes are keyed per member session (`mobile-push.md`: `taskParentSessionId ?? id`, the payload target is that
  session id), so one message that three agents answer is three "replied" notifications; a member that only
  received the message, or woke and stayed silent, sends none (`mobile-push.md` §2.3). This plan accepts that and adds
  no notification fold; the app opens a member session's push as the whole conversation page, finding the conversation through the
  session detail, and sets the focus to that agent. Folding them into one notification per conversation would be
  server work in `mobile-push.md`, outside this plan.
- Question, Fill and capability-request cards likewise show and answer by the card's own `agentId` (§5.3). MCP
  write-approval cards never appear in multi-agent conversations (§2.7) and need no handling.

### 5.8 Run settings

- Roster > 1: **hide RunChips**, showing a roster summary in their place ("3 agents", tapping opens the participants
  panel); `/` keeps omitting model / effort / permission / fast / new, leaving only stop. This matches web and also
  fixes §3's "shows the focused session's values but changes the primary".
- When a removal brings the roster from 2 back to 1, RunChips return (web §3.1a restores run controls likewise).
- No per-agent run controls: they need `set_*` with `agentId` (protocol + relay + daemon + web together), an open M3
  item of the design; see §10 decision 4.

### 5.9 `/` skills

- With a roster > 1, fetch `GET /agents/:id/commands` (an endpoint already in use) for each member; list rows end with
  the owner's avatar; the same skill name may appear several times.
- Picking merges the owner into `mentions`; if before sending the token is no longer at the start or the owner has
  left the roster, it does not narrow (web's send-time check).

### 5.10 Reconnecting mid-turn (removing the README's multi-agent limitation)

Following web's `LegacyPlaygroundProvider` (read):

- After the new socket's `ready`:
  - If **no lane has received an ack**, and this send carried explicit `mentions` (so the relay fans out to the
    targets we gave), resend with the original turnId; a daemon answers `busy` for a copy it already accepted, which
    the app treats as "caught" (the existing single-agent logic). **A send without explicit targets is not resent when
    the roster is > 1** (it may have reached some of the agents, and a resend would become a single-target copy) —
    with materialized mentions this is left only on an edge path of old conversations.
  - Otherwise send a `resume{turnId, agentId, generation, afterIndex}` for each unfinished lane, the generation
    incremented per lane.
- `resync{agentIds}`: resume only those agents' lanes.
- A lane that cannot resume (`stream_gap`, a `stream_not_found` past the replay TTL) ends only that lane;
  `stream_stale` and `no_agent` are not failures, and the lane keeps waiting for the next resync.
- Cold-start `attach`: on opening a conversation send `attach{agentId}` for each participant, and `resume` onto any
  stream still being written (the daemon needs `webchat-attach-v1`, otherwise the relay answers `unsupported`, which
  is ignored quietly). Single-agent conversations benefit too.
- The notice copy keeps the existing three kinds (turn already ended / may still be running / message may not have
  arrived), given per lane, with the agent's name.
- Older servers: a relay that predates `attach` answers `error: unrecognized frame`; the app treats an error answering
  its own probe as "no stream" and stays quiet, as web's provider does. A CP without `participants` /
  `ownsConversation` in the session detail leaves the roster to `ready` and the list grouping (§5.1), and
  `canEditRoster` needs neither.

### 5.11 Creating multi-agent conversations in the app

- Home's "Ask <agent> anything…" box and the Mac's New Chat: a "+" beside the agent choice multi-selects into a row of
  roster chips (the first is the primary, unmarked; removable until sending); @-ing an off-roster agent in the box
  also adds it to the chip row (as on web's Home).
- One agent picked: behavior unchanged (coordinator or an ordinary new chat). Two or more:
  `POST /webchat/conversations/token {agentIds, protocol:'legacy'}`, not through the coordinator; on 409 (an agent's
  daemon lacks support / is offline) the chip turns red and shows the server's message.
- With a roster > 1 the Home box hides run settings too (as on web).

### 5.12 Mac

- The header's `SessionHeaderBar._People` becomes §5.6's participants popover (the menu structure exists; add remove,
  add, and the changed focus semantics).
- The side panel's (`session_panel.dart`) Files / Git / Tasks follow the focus (today they follow `_session`; change to
  the focused agent's current session).
- The @ list and `/` list both anchor above the composer with keyboard navigation; no new ⌘ shortcuts.

### 5.13 Phase 3: the merged read view

- Opening a multi-member conversation reads every member's current session transcript (concurrently, each paginated
  on its own) and merges per merged-conversation-view.md §6: webchat text rows deduplicated only by `postId`, the
  author's copy winning; tool and reasoning rows not deduplicated, each under its agent (collapsed by default to "X ran
  N commands", as the grouping does today).
- A member's read fails: 403/404 is skipped silently; an offline daemon shows "X's record can't be read right now" at
  the top.
- Pagination: each source has its own cursor, and "Load earlier" advances everything before the newest of all the
  sources' pages ((inferred) the anchor rule for merged pagination needs designing; web's `transcript_pager`
  counterpart can serve as reference).
- Read markers: `LastReadStore` keys by session id today; the merged view records a seq per member session (the
  existing `_showRead` already reports every member session to read-state).
- Once the merged view ships, §5.6's transition logic is deleted, and focus governs only the workspace and details.

## 6. Endpoints and permissions

The app's token: OAuth device sign-in, `scope = 'mcp:read mcp:write'` (the user may drop write on the consent page),
each sign-in bound to one org (`org_id`); the CP sees non-empty `apiKeyScopes`, `apiKeyPermission = 'full'`,
`apiKeyOrgId = <org>`. (read: mobile-app `lib/core/auth/oauth.dart`, CP `http/plugins/auth.ts`, `http/org-scope.ts`)

Rules:

- `humanAuth` accepts OAuth tokens; `interactiveOnly` routes are always 403.
- Org scope: the URL's org must equal the token's org; when scopes are non-empty and lack `mcp:write`, every non-GET
  request is 403 (`ownStateWrite` excepted).
- A token with only AHP scopes gets 403 on all REST (the app's is not such a token).

| Purpose                                                    | Endpoint                                                                  | Method / permission                                                                                            | `interactiveOnly` | Can the app's token call it                                     |
| ---------------------------------------------------------- | ------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- | ----------------- | --------------------------------------------------------------- |
| Create a multi-agent conversation                          | `POST /orgs/:org/webchat/conversations/token {agentIds}`                  | Write; `canView` per agent; daemon capability gate when multi-agent                                            | No                | Yes (needs `mcp:write`) (read)                                  |
| Restore a conversation socket                              | Same `{conversationId}`                                                   | Write; owner or a continuing non-viewer member; every participant visible                                      | No                | Yes, already in use (read)                                      |
| Add an agent                                               | `POST /orgs/:org/webchat/conversations/:id/agents`                        | Write; **owner-only** (`ownedBy(..., userId)`); not coordinator, not continuation; roster < 8; capability gate | No                | Yes; the principal is the user, so the owner check holds (read) |
| Remove an agent                                            | `DELETE /orgs/:org/webchat/conversations/:id/agents/:agentId`             | Write; owner-only; not continuation; not the primary                                                           | No                | Yes (read)                                                      |
| Roster / owner check                                       | `GET /orgs/:org/sessions/:id` (`participants`, `ownsConversation`)        | Read                                                                                                           | No                | Yes, already in use (two more fields to parse) (read)           |
| Members for the merged read                                | `GET /orgs/:org/sessions?conversationKey=` or the list grouping           | Read                                                                                                           | No                | Yes, already in use (read)                                      |
| Member transcripts                                         | `GET /orgs/:org/sessions/:id/messages`                                    | Read; authorized per member session                                                                            | No                | Yes, already in use (read)                                      |
| Member approvals                                           | `GET /orgs/:org/sessions/:id/permission-requests`, `POST …/:rid/decision` | Read / write                                                                                                   | No                | Yes, already in use (read)                                      |
| Each member's skills                                       | `GET /orgs/:org/agents/:id/commands`                                      | Read                                                                                                           | No                | Yes, already in use (read)                                      |
| The picker's agent list and capabilities                   | `GET /orgs/:org/agents`, the daemon list and `GET /daemons/capabilities`  | Read                                                                                                           | No                | Yes, already in use (`capabilitySource`) (read)                 |
| Continue a chat-source member                              | `POST /orgs/:org/sessions/:id/webchat/token`                              | Write; `canContinue`                                                                                           | No                | Yes, already in use (read)                                      |
| WS frames (turn / resume / attach / cancel / card answers) | the relay `/webchat` socket                                               | Decided by the token's conversation; the relay checks `targets ⊆ roster`                                       | —                 | Yes; the protocol fields all exist (read)                       |

Conclusion: **the CP needs no change**. A read-only sign-in (with `mcp:write` dropped) stays read-only: it cannot
create conversations, add or remove agents, or send messages, which the app's existing `canWrite` gate already covers.

Notes:

- A non-owner org member opening a shared multi-agent conversation can continue it (send messages), but adding or
  removing gets 404.
- The server lets an owner add/remove in any of their own non-coordinator, non-continuation conversations; per the
  2026-12-04 decision the app is **stricter**, offering it only in a conversation created in this visit and still on
  its new-chat page (§5.1 `canEditRoster`), matching web's `isPg`. This is a client-side product restriction and does
  not rely on server refusals.
- The capability gate requires the daemon to be **currently online** (the CP checks `daemonConns`), so an offline
  agent cannot be added; the picker must dim "offline", not only look at capability bits.
- **Protocol.** Every grant the app mints names `protocol: 'legacy'` (new chat, coordinator, conversation restore and
  session continuation, read: `api_client.dart`), and new mints must too: the CP resolves
  `input.protocol ?? WEBCHAT_PROTOCOL ?? 'legacy'`, so a mint without it gets an AHP attachment on a deployment
  switched to `ahp`. The whole plan, per-lane recovery included, is built on the legacy wire, which makes released app
  builds a **legacy consumer** for `ahp-adoption.md`'s deletion gate: retiring the legacy service ends live chat in
  those builds, so the gate must wait for an app release on AHP (or accept that cutoff for old builds). A turn web
  started over AHP in the same conversation has no legacy stream: the app's `attach` finds nothing, and the turn shows
  once the transcript refresh after its session activity brings it in.

## 7. What the server / web must change

- **CP: nothing.**
- **relay / daemon / protocol: nothing** (except per-agent run controls, out of this design's scope).
- **web: nothing for this plan.** Reopened conversations do not offer add/remove (2026-12-04 decision, which the app
  follows).
- Web's other gap, outside this plan, is closed by agentconnect-md/agentconnect#4704. The session page now reads
  every member session's approvals, in the live Playground and in a reopened conversation alike. Each member is read
  under its agent's rules (its editor through the agent's queue, the owner through the member session), and the strip
  and the waiting card name the agent. A member's assistant-mode proposals and the Requests popover's history still
  read only the representative.

## 8. Phases and effort (rough, person-days)

| Phase                        | Content                                                                                                                                                                                                                                                                                                                                                                                            | CP  | web | App                           |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --- | --- | ----------------------------- |
| 1 Correctness                | §5.1 roster; §5.2 attribution; §5.3 lanes and card answers carrying `agentId`; materialized standing mention (the sending part of §5.4); §5.7 approvals of every member; §5.8 hiding RunChips; §5.6's transition (avatar stack + participants panel, primary by default); **at the end of the phase**: §5.10 full per-lane resume + `attach` (about 2–3 person-days, within this phase's estimate) | 0   | 0   | 7–9                           |
| 2 Capabilities               | §5.11 Home multi-select creating multi-agent conversations; §5.4 @ completion (soft keyboard, IME, hardware keyboard, highlighting, routing hint, "@" button; reopened conversations complete roster members only); §5.5 the add picker and §5.6 removal (only with `canEditRoster`, i.e. a just-created conversation); §5.9 per-member skills                                                     | 0   | 0   | 5–7                           |
| 3 Merged read                | §5.13 merged view; focus governs only workspace / details; the recipient chip for chat-source conversations; the Mac side panel following focus; push deep links landing on the conversation                                                                                                                                                                                                       | 0   | 0   | 6–8                           |
| (Not recommended this round) | Per-agent run controls (`set_*` with `agentId`)                                                                                                                                                                                                                                                                                                                                                    | 0   | 2   | 1–2 (plus relay / daemon 2–3) |

Each phase can ship on its own; phase 1 adds no new entry points and only makes existing multi-agent conversations
display and behave correctly in the app.

Testing: phase 1's lanes, attribution and resume are covered by unit tests (faking multi-agent `ready` / `ack` /
`output` / `done` sequences, the shape the existing `chat_controller` tests already take); each phase is verified by
hand on the test environment, as usual, with a conversation of two online agents (phone + Mac).

## 9. Risks

- **Context rows are best effort (shape checked).** The §2.4 / §5.6 transition relies on "the primary's transcript
  contains the other agents' replies with their agentId as `sender`". The daemon writes that shape and a real
  transcript on the test environment confirmed it (§2.4), but a context copy skipped while a daemon was disconnected
  leaves a reply out of that one transcript after a reload. No worse than today; phase 3's merged view is the fix.
- **The lane rework is large.** `ChatController` is the app's most complex state machine (steer, queueing, the resend
  window and resume generations all hang off a single `_turnId`). Splitting by lane moves that state into lane objects;
  the regression risk concentrates on the single-agent path. Mitigation: with a roster of 1, create one lane and run
  the same code, and keep every existing single-agent test passing.
- **A known roster-cache limitation (server).** After a removal, other relay instances may still send context to the
  removed agent until their next reconnect, and a reply the removed agent was already writing still shows once (design
  §3.1a accepts this). The app cannot fix it, and only avoids promising "takes effect immediately" in the local notice
  after a removal.
- **The @ list crowding the soft keyboard.** List + routing hint + queued messages + composer all stack above the
  keyboard, and a small screen (iPhone SE class) may keep only two or three transcript lines. Mitigation: collapse the
  routing hint and queued messages while the @ list is open; at most 5 list rows.
- **IME.** While a Chinese / Japanese IME composes, the text after `@` is still in the composing range; filtering and
  Enter handling must look at the composing range or they will mis-select. Test once each on iOS native pinyin and
  Android Gboard.
- **Capability checks disagreeing with the server.** The app judges whether an agent can be added from cached daemon
  features, the CP from live connections; when they disagree the 409 wins, and the UI must be able to show the 409's
  message and roll back.
- **"Reopened means no adding" may surprise people.** A user creates a conversation in the app, leaves, comes back, and
  the add entry is gone. It matches web but needs a line of explanation: when the owner opens the participants panel
  and cannot add, its bottom reads "Agents can only be added when creating a conversation". (inferred: copy to be
  decided)
- **`canEditRoster` depends on the client state "still on the new-chat page".** If the system kills the app, or the
  user jumps away from a push and back, it lands in `SessionScreen` and can no longer add. This is expected and needs
  no persistence.

## 10. Decisions (2026-12-04)

1. **The app can create multi-agent conversations (Home multi-select) and add agents to a conversation.** In phase 2
   (§5.11, §5.5).
2. **"Switching the current agent" takes web's focus semantics.** Focus decides only whose workspace / details to show,
   and the transcript is merged (§5.6; phase 1's transition defaults to the primary, removed once phase 3's merged view
   ships).
3. **Web does not offer add/remove in reopened conversations, and the app keeps the same restriction.** Only a
   conversation created in this visit and still on its new-chat page can add/remove agents (§5.1 `canEditRoster`); the
   former §7.1 web work item is dropped.
4. **Run settings are hidden when multi-agent** (as on web), with no per-agent controls (§5.8).
5. **The composer toolbar gains an "@" button**, shown only when the roster is > 1 or `canEditRoster` (§5.4).
6. **Per-lane resume is implemented in full**, at the end of phase 1 (§5.10).
7. **In coordinator conversations the @ list does not list agents outside the conversation**, the participants panel
   shows no "Add", and "start another conversation with these agents" is not offered for now (§5.4, §5.6).
8. **Approval cards sit at the transcript's tail sorted by time**, the card header naming the agent, and the lane status
   line can be tapped to jump to the card (§5.7).

## 11. Code and documents read

- web: `packages/web/src/components/console/{MentionMenu.tsx, useMentionAutocomplete.ts, SessionAgentFocusMenu.tsx, HeaderPeople.tsx, views/SessionDetailView.tsx, views/HomeView.tsx, playground/LegacyPlaygroundProvider.tsx, playground/AhpPlaygroundStore.ts, playground/selector.ts}`, `packages/web/src/lib/{conversation-addressing.ts, api.ts}`
- CP: `packages/control-plane/src/http/routes/{webchat-token.ts, sessions.ts}`, `http/plugins/auth.ts`, `http/org-scope.ts`, `http/dto/index.ts`
- relay / protocol: `packages/relay/src/relay-browser-connection.ts`, `packages/protocol/src/frames/{webchat.ts, relay-daemon.ts}`
- Designs: webchat-multi-agents.md, merged-conversation-view.md, webchat-threads.md, auto-session-mode.md §10
- App (`origin/main` `310559f`): `README.md`, `API_NOTES.md`, `lib/core/webchat/{chat_controller.dart, frames.dart}`, `lib/core/api/{api_client.dart, models.dart}`, `lib/core/{coordinator.dart, approvals_controller.dart}`, `lib/core/auth/oauth.dart`, `lib/features/sessions/{session_screen.dart, session_header_bar.dart, transcript.dart}`, `lib/features/chat/{chat_view.dart, bubbles.dart, run_settings.dart, agent_picker.dart, new_chat_screen.dart}`, `lib/features/desktop/session_panel.dart`
