# DingTalk Integration Design

Status: implemented. Facts marked **measured** come from a live probe or test
against a test organization; facts marked **unverified** still need one.

> Related: [platform modules](integration-plugin-architecture.md),
> [Lark / Feishu](feishu-integration.md), [QQ](qq-integration.md),
> [inbound attachments](inbound-file-attachments.md),
> [product conventions](../product-conventions.md).

## 1. Goal and scope

Add a native `dingtalk` integration for both DingTalk editions, mainland and
international (§2.1). One bot
serves one agent. Members of a group mention the bot to start work; a direct
message to the bot is its own conversation. The Console offers the integration
on hosted and self-hosted deployments alike.

| Capability            | Initial scope and boundary                                                                                           |
| --------------------- | -------------------------------------------------------------------------------------------------------------------- |
| Distribution          | Each organization creates its own enterprise internal app and pastes its credentials into the Console (§2).          |
| Ingress               | Daemon-owned Stream connection. No relay module and no public callback endpoint.                                     |
| Groups and DMs        | Explicit mentions in groups; every message in a DM. DingTalk delivers nothing else from a group.                     |
| Sessions              | Telegram's reply-chain model: a new mention starts a session; replying to a bot message continues it.                |
| Streaming and replies | A thinking reaction on the user's message acknowledges the turn; the answer is one or more Markdown messages (§4.3). |
| Attachments           | Inbound files and images through the robot download API; outbound images and files through media upload.             |
| Questions, approvals  | A card answered by a tap, else a numbered text card answered by reply; tool approvals stay in the Console (§4.6).    |

Outside this scope: third-party (marketplace or distributed) apps,
relay-terminated HTTP callbacks, sign-in with
DingTalk, membership-based permission sync, and one bot serving several agents.

## 2. Distribution model

DingTalk has three bot shapes. Only the **enterprise internal app robot** both
receives messages and supports DMs; a custom webhook robot only sends, and a
group-template robot has no DMs.

A one-click install needs a third-party enterprise app. DingTalk refuses to
create one — and likewise a third-party personal app — until the developer
organization has onboarded as a product solution provider (**measured**: the
developer console blocks creation). Marketplace listing then adds commercial
thresholds, and targeted distribution requires the service to run on Alibaba
Cloud. Neither fits v1, so v1 uses per-organization internal apps, the same
shape as the Lark / Feishu custom app and the QQ bot. §8 records what the
third-party path would change.

Credentials are the app's **Client ID** (formerly AppKey) and **Client Secret**.
They map onto the existing two secret slots exactly as Lark / Feishu does:
`botToken` ← Client Secret, `appToken` ← Client ID. For an internal app the
inbound `robotCode` equals the Client ID (**measured**), so no third value is
needed.

Validation exchanges the credentials for an access token
(`POST /v1.0/oauth2/accessToken`, 7,200-second lifetime); rejected credentials
answer HTTP 400 `invalidClientIdOrSecret`, which the Console shows as
`DINGTALK_CREDENTIALS_INVALID`, and an unreachable service is
`DINGTALK_CHECK_UNAVAILABLE`. The token exchange does not reveal the
organization, so the bot's external identity is the Client ID under the
tenantless sentinel, which keeps one bot per app. The organization is learned
later, from traffic (§2.2).

### 2.1 Two editions

DingTalk runs a mainland edition and an international edition with separate
organizations, developer consoles and OpenAPI hosts:

| Edition       | Developer console       | OpenAPI hosts                           |
| ------------- | ----------------------- | --------------------------------------- |
| Mainland      | `open-dev.dingtalk.com` | `api.dingtalk.com`, `oapi.dingtalk.com` |
| International | `open-dev.dingtalk.io`  | `api.dingtalk.io`, `oapi.dingtalk.io`   |

An app's credentials work on its own edition's hosts only (**measured**: an
international app's token exchange and Stream ticket succeed on `api.dingtalk.io`
and answer `invalidClientIdOrSecret` and `authFailed` on `api.dingtalk.com`; the
legacy `gettoken` agrees).

The member picks the edition on the Console's DingTalk tile, the way Lark /
Feishu picks its cloud: the brand on top and an edition switch below it
(`Intl / CN`, `国际版 / 国内版`), because one line does not fit the tile. A new
install starts on the edition of the Console language. The pick drives the
walkthrough, the developer-console link and the credential check, which runs
against that edition's token endpoint only; when it refuses, the other edition
is tried, and an app that belongs there is refused with
`DINGTALK_APP_IS_INTERNATIONAL` or `DINGTALK_APP_IS_MAINLAND`, so the member
switches the tile rather than copying the credentials again. The edition is
stored in the bot's `platformConfig` (absent means mainland, which every bot
from before the switch is) and reaches the daemon in the integration config,
which picks the `api.*` and `oapi.*` hosts from it. Reuse offers only free bots
of the picked edition.

The international console lists no card permission (**measured**), so its
walkthrough leaves that step out and the daemon sends its questions as the
numbered text card without trying a card (§4.6).

### 2.2 Organization and robot names

The Console names a DingTalk integration after its organization, as a Slack
one shows its workspace. Neither the token exchange nor any API reachable with
the app token alone names the organization, and adding the robot to a group
raises no event (**measured**), so the first robot message is the earliest
source: every one carries the organization's `chatbotCorpId`.

The daemon's connection reports it in an `integration/tenant` EVT
(`{ integrationIds, botUserId, tenantId }`, the Control Plane-owned
integrations the socket serves) on the first message, then at most hourly, and
only to a Control Plane advertising `integration-tenant-v1`; a report that
could not be sent is retried on the next message. The Control Plane accepts it
for a socket bot only from a daemon that may act for the integration's agent,
from the bot's own socket (`botUserId` is the Client ID), and for the
organization the bot already recorded, if any. It stores the ID as the bot's
display-only `workspaceId`, reads the name with the bot's own credential
(`GET /v1.0/contact/organizations/authInfos?targetCorpId=`, which needs
`Contact.Org.Read`, granted without approval; **measured** on mainland), stores
it as `workspaceName`, and renames the bot's integrations still carrying the
placeholder `DingTalk · <Client ID>` to `DingTalk · <organization>`; a name
anyone changed stays. Without the permission the ID is kept unnamed, the
Control Plane logs DingTalk's error code, and the next report retries only the
read. Until the first message the placeholder stands. Whether the international
edition grants `Contact.Org.Read` is unmeasured, so its walkthrough does not
list it.

The bot row shows the robot's own name, as a Slack bot row does, under the
organization heading that already names the workspace. The organization's app
list (`GET /v1.0/microApp/allInnerApps`, which needs `qyapi_get_microapp_list`,
read-only and granted without approval) carries each app's
`robotInfo { name, robotCode }`, so the robot whose `robotCode` is the Client
ID names the bot with no group or message needed (**measured** on mainland; the
app's own name can differ from its robot's). The connect reads it once; without
the permission the bot is named by its bare Client ID, while the integration
keeps the `DingTalk · <Client ID>` placeholder the organization rename replaces.
A bot still named by either placeholder reads its name again on each tenant
report, so a permission granted later takes effect within the hour of a message.
A group's robot list names the robot too, but needs `qyapi_chat_manage`, whose
write APIs make it too broad for a name.

## 3. Architecture

The daemon opens the Stream connection, receives robot messages and card taps,
and owns every outbound call, reaction, card, and attachment transfer. The
Control Plane handles installation, credentials, and configuration and stays
off the message path.

```mermaid
flowchart LR
    G[DingTalk group or DM] -->|Robot message, Stream| X[DingTalk adapter on the daemon]
    X -->|Mention, DM, or quote of a bot reply| R[Existing routing and session]
    R --> A[Agent execution]
    X -->|Download code| F[Existing attachment APIs]
    F --> A
    A -->|Turn start and end| C[Reaction on the user's message]
    A -->|Answer, files| M[Markdown and media messages]
    A -->|Question| Q[Tap card or numbered text card]
    C --> G
    M --> G
    Q --> G
    G -->|Card tap, Stream| X
    A -->|Permission required| P[Existing Console approval]
```

The Stream handshake is `POST /v1.0/gateway/connections/open` with the Client ID
and Secret, which returns a WebSocket endpoint and a single-use ticket valid for
90 seconds. Frames are JSON with `type` `SYSTEM`, `EVENT`, or `CALLBACK`; the
client answers `ping` and acknowledges each frame by `messageId`. DingTalk
periodically sends a `disconnect` system frame to rebalance and closes ten
seconds later. The official Node SDK hard-codes the gateway host and uses a
legacy token endpoint, so the adapter carries its own small client.

### 3.1 One live connection per app

An app may hold up to 50 connections, and DingTalk sends each message to **one
randomly chosen connection** (**measured**: consecutive messages alternated
between two connections with no stickiness). Two daemons sharing one app would
split its traffic, so exactly one daemon may hold the integration's connection,
and duty failover must not let two daemons connect at once.

### 3.2 Robot messages are never redelivered

DingTalk pushes a robot message once. **Measured** in both modes:

- **Stream:** with no connection open, a DM was simply lost; it never arrived
  after reconnecting.
- **HTTP callback:** a 500 response, a response after five seconds, and no
  response at all each produced exactly one delivery, with none in the
  following five minutes.

A relay-terminated callback therefore moves the always-on requirement from the
daemon to the relay without removing it, which is why v1 keeps Stream. The
adapter minimizes the gap instead: on a `disconnect` frame it opens the
replacement connection before the old one closes, so a rebalance loses nothing;
a daemon restart or duty handover still drops messages sent during the gap.
User documentation says so, and the adapter deduplicates by `msgId` in case two
connections of the same daemon both deliver during a rebalance.

## 4. Behavior and invariants

### 4.1 Conversations, sessions, and identity

`conversationType` `1` is a DM and `2` a group. A group is keyed by its
`conversationId`, the `openConversationId` the group send API takes; a DM is
keyed `dm:<senderStaffId>`, because DM sends address user IDs, not the
conversation; the raw conversation ID stays in the normalized `msgId`
(`dingtalk:<conversationId>:<msgId>`). A group mention arrives with `isInAtList: true` and the bot removed from the text,
leaving a leading space the adapter trims.

DingTalk has no threads (the `openThreadId` field equals the conversation ID),
so sessions follow Telegram's reply-chain model for groups without topics
(`platforms/telegram/threading.ts`): a mention that quotes nothing starts a new
session rooted at that message, a quote of a recorded bot message continues
that message's session, a DM is one session, and a quote that resolves to
nothing starts a new session rather than guessing. Two things differ.

- **The key.** A quote arrives as `text.isReplyMsg: true` with
  `text.repliedMsg`. A send returns a `processQueryKey`, not the message ID, so
  the bot never learns the ID its own messages carry. A quote of a bot message
  brings that key back as `originalProcessQueryKey` (**measured**); the adapter
  records it for every reply it sends and resolves quotes by it.
- **The mention.** A group delivers only mentions, so a quote alone never
  reaches the bot. Replying to a message in a group quotes it and mentions its
  sender (**measured**), so replying to a bot message reaches the bot; the
  continue hint on a turn's last group message and the numbered question card
  both just say to reply.

That rule is the default `createNew`
[session mode](channel-session-mode.md). A group row also offers `append`,
which puts every admitted message of the group into one long session. A DM is
one continuous session already and offers no mode, so the manifest declares
`appendKinds: ['channel']`, as Telegram, QQ, and Lark / Feishu do.

Identity is org-scoped: `senderStaffId` is the user ID within the organization
and `senderUnionId` is stable across organizations for the same developer.
`senderNick` is display-only; the adapter never merges people by name. Profiles
(`qyapi_get_member`) are optional enrichment.

Two organizations can use the same staff ID, and a DM key is built from it, so
the connection declares its person IDs its organization's own
(`personIdsPerOrganization`), as WeCom's does
([wecom-conversation-archive.md](wecom-conversation-archive.md) §5.1): a
member's nickname and a DM's `@nickname` are kept for the bot that learned
them, and a reader without that bot's scope shows the staff ID. A group's title
stays under its conversation ID, which DingTalk mints. Store steps v91 and v92
remove the nicknames older daemons saved under the bare staff ID, found through
each session's starter and DM and the senders in its transcript. They delete by
bare ID, so another platform's name for the same ID goes too until it is looked
up again. A name an older daemon writes during a rolling upgrade stays shared,
and the Control Plane keeps a session's last reported label until that person
writes to the bot again.

Only DMs and ordinary groups reach the robot. A topic circle admits DingTalk's
own assistants and webhook custom robots only, so an internal app's robot cannot
be added to one (**measured**). A group that includes members of another
organization accepts the robot, and its messages carry no field marking the
group external (**measured**). A member of the other organization can
@-mention the robot and is answered, and their message carries no
`senderStaffId`, since a staff ID exists only within the robot's organization,
only the opaque `senderId` (**measured**). The connection therefore reports a
group as external (`externalMember`,
[assistant-mode.md](assistant-mode.md) §5.3) the first time a group message
arrives without a staff ID, or with a `senderCorpId` other than the robot's.
The detection is sticky, as a guest's is on Slack, so the group stays external
for every agent: approvals go to internal members, its memory stays in its own
place layer, and a post into it from elsewhere is drafted.

### 4.2 Replies

Replies use the robot send APIs (`/v1.0/robot/groupMessages/send` and
`/v1.0/robot/oToMessages/batchSend`), not the per-message `sessionWebhook`,
which expires 90 minutes after the message (**measured**) and cannot send cards.
A send's `msgParam` is limited to 15,000 bytes. A plain message cannot be
edited, only recalled by its process query key.

An agent can direct-message a member it has seen (`sendMessage` with `toUser`
alone): the DM is the batch send to that staff ID, so the read ports declare
`openDirectMessage`. An outsider's opaque sender id addresses no DM and is
refused. The group send takes no mentions in any form tried: `@<staffId>` or
`@<name>` in text or Markdown, or an `at` field, all arrive as plain text
(**measured**). Two sends do carry them (**measured**: the person sees a
highlighted mention and finds it under @-mentions):

- the reply address a group message brings (`sessionWebhook`, 90 minutes), with
  `@<staffId>` in a text or Markdown body and the person in `at.atUserIds`;
- a card delivery, with `imGroupOpenDeliverModel.atUserIds` (staff ID → name).

The `toUser` form that @-mentions people in a group (read port
`channelMentions: 'gateway'`) therefore posts Markdown through the group's
latest reply address while more than a minute of it remains; the connection
keeps the latest one per group, only when its origin is the edition's own
`oapi` host. Without a fresh one, or when the address refuses the message, it
posts a card on the question template: the text, prefixed with `@<name>` for
each person, as its body, with no buttons, plain text up to 2,000 characters.
The international edition, or a deployment with no question template, has only
the reply address. A post too long for its send is refused whole rather than
cut.

Replies stay on the group send. A message sent through the reply address
answers with no key (only `errcode` and `errmsg`), while a quote of it carries
an `originalProcessQueryKey` and `originalMsgId` the sender never learned
(**measured**), so a quote of such a reply could not find its session. Nor can
a robot message quote the one it answers: fields naming that message are
ignored (**measured**).

### 4.3 Acknowledgement and Markdown

A turn is acknowledged by a reaction on the message that started it: DingTalk's
built-in "thinking" text emotion, added with
`POST /v1.0/robot/emotion/reply` at turn start and recalled with
`POST /v1.0/robot/emotion/recall` when the turn ends — completed, interrupted,
failed, or cut to run again. Both calls take the inbound `msgId` and
`conversationId`, so a DM's reaction is addressed by its raw conversation ID
(§4.1). DingTalk has no typing indicator, so the reaction stands in for one and
is withdrawn like one ([product conventions](../product-conventions.md)). It
appears in every output mode except `none`, and only on a message DingTalk
delivered: a turn another agent started gets none. It is best effort: a
refused or failed call logs one warning and never fails or delays the turn, and
a failure notice is posted as a message, since a reaction cannot carry one.
The reaction works on an app with the robot capability and
`Card.Instance.Write` (**measured**); no further permission was requested.

The answer goes out as one or more Markdown messages split under the size
limit. An AI card could show progress in place, but the adapter sends none: the
card renders Markdown poorly, and the plain Markdown message renders it well
(**measured** on the desktop client):

| Element                | AI card                           | Markdown message                              |
| ---------------------- | --------------------------------- | --------------------------------------------- |
| Headings               | Small bold text                   | Rendered                                      |
| Bullet and number list | Markers dropped                   | Rendered                                      |
| Fenced code            | Fence removed; content shown bold | Code block with copy button; language ignored |
| Table                  | Raw pipes; `---` becomes a dash   | Rendered after a blank line                   |
| `_italic_`             | Rendered                          | Underscores shown literally                   |
| Inline code            | Bold, not monospace               | Bold, not monospace                           |
| Spaces between styles  | Dropped                           | Dropped before a link                         |

A progress card beside that answer was redundant in live testing — each turn
left a finished-status card above the Markdown answer — and cost about 25 calls
per one-minute turn (§4.4). A DingTalk renderer rewrites `_x_` to `*x*`, turns
the space before a link or inline style into a no-break space (**unverified**
on every client), drops the fence language, and puts a blank line before a
table that directly follows a paragraph line, which DingTalk otherwise renders
as that paragraph's text (**measured**).

### 4.4 Quota

The organization's DingTalk edition caps usage, and the cap is low. The
developer console's current announcement lists:

| Edition            | Paid API calls per month | Webhook and Stream pushes per month |
| ------------------ | ------------------------ | ----------------------------------- |
| Standard / startup | 5,000                    | 3,000                               |
| Professional       | 500,000                  | 50,000                              |

A turn costs two reaction calls plus one send per message: the answer's parts
and, in `medium` and `high`, at most two intermediate messages. A streamed card
would cost far more (**measured**: 17 calls for 2,500 bytes, 43 for 8,000).
The API client maps the quota errors (`90020`,
`Forbidden.AccessDenied.ApiCountLimitForOrg`) and the per-app limit (`90018`,
`Forbidden.AccessDenied.QpsLimitForAppkeyAndApi`, 20 QPS per API) to a typed
limit error. A quota refusal of a send posts one plain-text notice per turn
that names the edition limit, instead of a generic delivery failure; a refused
reaction call is only logged. The Console setup guide states the limits up
front.

### 4.5 Attachments

Inbound images and files carry a `downloadCode`; `POST
/v1.0/robot/messageFiles/download` with the `robotCode` returns a short-lived
URL, and the existing attachment pipeline applies its size limit. In a group,
DingTalk delivers only mentions, so a file posted on its own never reaches the
bot; quoting the file in a mention delivers its `downloadCode` in
`repliedMsg` and the download works (**measured**). An image sent by DM reaches
the agent (**measured**); one sent during the first probe did not arrive, and
that miss was not reproduced. An inbound image is
fetched with the message; any other file reaches the agent through a
`readDingTalkFile` tool that downloads it on demand. Outbound images and files
upload through the media API (20 MB) and send as image or file messages. An
image message names its `media_id` as `photoURL`, and DingTalk shows it as the
image (**measured**); a file arrives as a file message (**measured**). Both are
sent through `shareFile`; an image's caption follows as its own message.

### 4.6 Questions and approvals

Questions reuse `ElicitCardFacet` for single-choice and yes/no asks of up to
twelve options. Each is asked with an interactive card answered by a tap, and
falls back to a numbered text card answered by reply. Tool approvals stay in
the Console, with a notice in the conversation that stays as posted: a robot's
text message cannot be edited (slack-approval-dm.md §5.5).

**The tap card.** The integration owns one advanced card template, kept in the
project's own organization; its ID is a daemon constant that the
`AGENTCONNECT_DINGTALK_QUESTION_TEMPLATE` environment variable overrides, and
an empty override turns tap cards off. A template created in one organization
delivers, calls back, and updates from another organization's internal app
(**measured**), so a customer's organization has nothing to import. The
template takes string variables and three layouts:

| Layout    | Used for            | What the card shows                                                           |
| --------- | ------------------- | ----------------------------------------------------------------------------- |
| `yesno`   | Yes/no              | The question, a refusing button on the left and an accepting one on the right |
| `buttons` | One to four options | The question and one stacked button per option                                |
| `form`    | Five to twelve      | A required select of the options and a submit button                          |

The daemon delivers the card with
`POST /v1.0/card/instances/createAndDeliver` and `callbackType: STREAM`, to a
group by its conversation and to a DM by the member's staff ID, and counts it
delivered only when the response reports the delivery as successful. The
card's `outTrackId` names its layout and the question's request ID, so a
callback maps back to the question without any stored state. A tap arrives on
the Stream `CALLBACK` topic `/v1.0/card/instances/callback`, which the
connection subscribes to beside the robot topic; it carries the card's
`outTrackId`, the tapper's staff ID as `userId`, and the button's or form's
parameters in `content.cardPrivateData`. The connection acknowledges every
callback at once, since the client shows a submit failure after three seconds,
and answers the question afterwards: the tapper's staff ID is the ID their
messages carry, so a tap is attributed as a reply is, and a tap on a card that
is unknown or already settled is ignored. A card is closed by `PUT /v1.0/card/instances`, updating only the
named variables, for every viewer: the buttons give way to the answer, and a
form is disabled with the choice selected and shown on its button. Updates in
the callback's reply are ignored by this template (**measured**). The desktop
client may show an update only once the conversation is reopened. A question
asked this way costs two API calls (§4.4), and delivering one needs
`Card.Instance.Write` (§5).

**The fallback.** The daemon sends the numbered text card when tap cards are
off, when the ask does not fit a layout, and when the delivery is refused or
fails, which a missing permission or the quota causes; a refusal logs one
warning, so a question is never lost. The text card is answered by replying
to it with a number or an option label. As in §4.1, the bot never learns the
card's `msgId`: the facet stores the card's send handle as its
`processQueryKey` and matches a quote's `originalProcessQueryKey` against it,
so ordinary chat and other quotes settle nothing. A sent message cannot be
edited, so a settlement is a new message — except when a reply in the chat
answered the card, since that reply already shows the choice.

**The risk.** DingTalk documents no use of a template across organizations, and
its own example template is labelled for testing only. The owned template is a
single point of failure for every installation: if DingTalk stops honoring it,
or the organization that holds it loses it, every question falls back to the
numbered text card until a new template ID is shipped or configured.

## 5. Console setup

The wizard walks the organization admin through the developer console, with
the facts the probe hit (**measured**):

- The app name accepts letters and digits only — no spaces.
- The robot requires a message preview image.
- The message receive mode is Stream, the default.
- Adding the robot grants `qyapi_robot_sendmsg`, which includes the file
  download API; `qyapi_get_member` is optional.
- `Card.Instance.Write` lets questions be answered with a tap (§4.6); without
  it every question is the numbered text card. The international console has
  no such permission, so its walkthrough leaves the step out (§2.1).
- `Contact.Org.Read` and `qyapi_get_microapp_list` let the Console show the
  organization's and the robot's names (§2.2); the mainland walkthrough lists
  them beside `Card.Instance.Write`.
- An internal app version publishes without review, and **every later
  configuration change takes effect only after a new version**; until then
  DingTalk keeps the previous behavior.
- The version's visibility decides who can find and message the bot.

## 6. Platform module work

The integration implements the four host contracts of the
[platform module design](integration-plugin-architecture.md): a daemon module
with its own Stream client and turn output, no relay module, a Control Plane
provider with credential validation and `learnTenant`, and a Console module.
The new `dingtalk` id follows the tolerant-reader rule: readers accept it a
release before writers emit it in `KNOWN_PLATFORMS`. The platform column is
text, so no migration is needed. Normalization lives in the message package.

## 7. Unverified and open

- **Sign-in with DingTalk.** One sign-in app shared by every organization
  needs a third-party app (§2). Within one organization, the robot's own
  internal app serves web OAuth (**measured**): it needs `Contact.User.Read`
  and the callback in the app's redirect URLs, with no new version published.
  The token exchange returns the `corpId` the user signed in through; the user
  read returns `unionId`, `openId`, nickname and avatar, but no email or phone.
  The same person kept one `unionId` across two organizations, and
  `POST /topapi/user/getbyunionid` (`qyapi_get_member`) maps it to the
  `senderStaffId` the robot receives, so a signed-in Console user links to
  their chat identity. Admission checks the returned `corpId` or that lookup
  rather than trusting DingTalk to confine sign-in to the app's organization.
  Not measured: whether a message's `senderUnionId` equals the sign-in
  `unionId`, and whether a second internal app of the same organization sees
  the same `unionId` (the documented scope says it does, so one sign-in app
  could serve several robots; an app of another developer would not).
- **Permission sync.** No API lists an ordinary group's members to an internal
  app (**measured**):
  - the member query (`POST /v1.0/im/innerGroups/members/query`) needs
    `Chat.OrgInnerGroup.Read`, which an internal app's console does not list,
    and the apply link in the error offers no form;
  - the scene-group member query (`POST /v1.0/im/sceneGroups/members/batchQuery`,
    `qyapi_chat_manage`) refuses an ordinary group unless the app owns its
    template or passes a group cool app's `coolAppCode`;
  - the interconnected-group member query needs
    `InterConnect.Common.ReadWrite` and covers only interconnected groups;
  - the group detail read (`POST /v1.0/im/sceneGroups/queryDetail`,
    `qyapi_chat_read`) returns the title, owner and member count but no members.

  Only a group cool app installed in each group could list its members.
  Membership stays observed (who has spoken), so a DingTalk group's sessions
  stay `org`, like any group on a platform without session access sync
  ([session-visibility.md](session-visibility.md) §4.2).

- **Group history.** No API reads an ordinary group's messages for an internal
  app; the legacy `POST /chat/getChatHistory` answers that the URI does not
  exist (**measured**). A getting-to-know task therefore never runs on DingTalk
  ([assistant-mode.md](assistant-mode.md) §5.13).
- On the international edition, the thinking reaction and media have not been
  exercised live.
- Whether DingTalk keeps allowing a template from one organization to serve
  another; tap answers depend on it, and the numbered text card takes over if
  it stops (§4.6).

## 8. Later: third-party app

A third-party app would give one-click install and could carry sign-in, at
these costs: product solution provider onboarding before any development;
marketplace thresholds or a reviewed distribution channel; Alibaba Cloud
deployment for the receiving service; and a server egress IP setting (a single
`*` is accepted). One app serves every installing organization, and DingTalk
picks a random connection per message, so ingress must move to one central
receiver that demultiplexes by `chatbotCorpId` — the relay — whichever
transport it uses. Organization activation events are documented over RDS or
SyncHTTP push only; whether they arrive over Stream is unverified.

## 9. Validation

Use sanitized fixtures for normalization and a mock service for the Stream
protocol, then a real internal app:

- Mentions, DMs, and quotes route to the right session; ambient group messages
  never arrive.
- Rebalance `disconnect` frames lose no message; duplicate `msgId`s are dropped.
- The thinking reaction goes on at turn start and comes off on finish, cancel,
  and failure, in groups and DMs; a refused reaction leaves the turn unaffected.
- The final Markdown splits under 15,000 bytes, and a table under a paragraph
  line renders as a table.
- Quota and rate-limit errors surface as the edition notice.
- Inbound files in DMs and through quotes; outbound images and files.
- A question card in each layout, in a group and a DM, is answered by a tap and
  closed for every viewer; without `Card.Instance.Write` the same question
  arrives as the numbered text card.

## 10. References

- Stream mode: [introduction](https://help.dingtalk.io/open/development/introduction-to-stream-mode.md), [protocol](https://github.com/open-dingtalk/developerpedia/blob/main/docs/learn/stream/protocol.md).
- Robots: [overview](https://help.dingtalk.io/open/development/robot-overview.md), [receiving messages](https://help.dingtalk.io/open/development/receive-message.md), [sending to groups](https://help.dingtalk.io/open/development/the-robot-sends-a-group-message.md), [message types](https://help.dingtalk.io/open/development/robot-message-type.md), [file download](https://help.dingtalk.io/open/development/download-the-file-content-of-the-robot-receiving-message.md).
- Cards, measured in §4.3 and §4.6: [streaming update](https://open.dingtalk.com/document/orgapp/api-streamingupdate), [create and deliver](https://open.dingtalk.com/document/orgapp/create-and-deliver-cards), [card callback](https://open.dingtalk.com/document/orgapp/event-callback-card).
- Limits: [API throttling](https://help.dingtalk.io/open/development/api-throttling.md), [resource use](https://help.dingtalk.io/open/development/appendix-rational-use-of-resources.md).
- Third-party apps: [provider onboarding](https://help.dingtalk.io/open/development/isv-cooperation-guide.md), [event push configuration](https://help.dingtalk.io/open/development/basic-configuration.md).
