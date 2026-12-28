/**
 * The **platform manifest** — §5 of integration-plugin-architecture.md, the one
 * platform-shaped table every host may read BEFORE a dispatch target exists.
 * That is D2's dividing rule for what earns a field here at all: if a host can
 * wait until it holds a connection, an adapter, or a turn, the answer belongs in
 * that host's Layer 1/2 contract or a strategy function, not in the manifest.
 *
 * Promoted from the daemon-local `platforms/manifest.ts` when the relay became
 * the second consumer (stage S3) — the field VOCABULARY is §5's as published,
 * and it lives in `protocol` because every host (daemon, relay, CP, web)
 * already depends on this package for the platform ids the table is keyed by.
 *
 * THE RULE HAS TEETH — it already rejected a field. Status-bar shape ("Slack
 * has an editable session status line; the others answer `/status` on demand")
 * looks exactly like a capability, and is not one: every read is from a turn
 * that already exists, i.e. post-dispatch. A manifest field is earned by a
 * PRE-DISPATCH read, in review, or it is just a capability flag with better
 * branding — the pattern this migration exists to eliminate.
 *
 * So this file is deliberately SMALL and grows one justified field at a time,
 * landing with the branches it retires, never speculatively.
 *
 * FAIL-CLOSED DEFAULTS ARE THE POINT. Lookup is total: an id this build does
 * not know gets `DEFAULT_MANIFEST`, whose every value is the conservative arm —
 * no authoritative enumeration API is assumed, no bot-sender admission is
 * granted, no bot serves more than one agent. That reproduces the behavior of
 * every branch being replaced (each was written as "Slack does X, everyone else
 * does Y"), and it means an unknown platform degrades quietly instead of taking
 * a Slack-shaped path it cannot serve.
 */

/** How a host can learn which conversations a bot can reach (§5).
 *
 *  - `authoritative` — the platform offers one cheap membership snapshot for the
 *    whole bot (Slack `users.conversations`), so core refreshes the full set when
 *    a connection comes up or membership changes.
 *  - `observed` — no such API. Core discovers reachable chats from traffic
 *    (approach-A discovery) and resolves each stored session's channel
 *    individually through its own connection.
 */
export type MembershipEnumeration = 'authoritative' | 'observed'

/** What a bot can actually withdraw from, once it is in a conversation (§5).
 *
 *  - `conversation` — the bot is a member of the individual chat and leaves it
 *    on its own (Slack `conversations.leave`, Telegram `leaveChat`).
 *  - `space` — membership is granted at the enclosing space and the bot has no
 *    per-conversation membership to drop, so the only withdrawal is leaving the
 *    whole space (Discord: a bot joins a guild, not a channel).
 */
export type LeaveGranularity = 'conversation' | 'space'

/** One platform's pre-dispatch capability declaration. */
export interface PlatformManifest {
  /** Diagnostic label; never parsed. */
  readonly platform: string
  /** Read before issuing console continuation tokens or dispatching a mirrored turn. */
  readonly consoleContinuation: boolean
  readonly membershipEnumeration: MembershipEnumeration
  /** Channel ids syntactically recognizable as DIRECT MESSAGES, for ingress whose
   *  wire event omits the conversation type (Slack `app_mention` may omit
   *  `channel_type`, but its DM ids are D-prefixed). A PRE-DISPATCH read:
   *  conversation discovery consults it before routing resolves any target.
   *  Absent when the id syntax carries no DM signal — then `msg.isDm` is all
   *  there is. */
  readonly dmChannelPattern?: RegExp
  /** Whether bot-authored messages may enter the routing ladder at all (§5).
   *  Read by relay arbitration BEFORE any target resolves: on a `true` platform
   *  a third-party bot's message is admitted when it @-mentions the receiving
   *  bot or lands in an Any-message conversation that does not block its sender
   *  (verified AgentConnect authors ride the full ladder separately); on a
   *  `false` platform bot senders never route. Fail-closed:
   *  an unknown platform admits no bot senders. */
  readonly botSenderRouting: boolean
  /** What a leave request may target on this platform (§5). A PRE-DISPATCH
   *  read: the control plane validates the SHAPE of a leave request — space vs
   *  conversation — before it resolves an owner, takes the mutation lease, or
   *  reaches the daemon that would perform the leave, so there is no adapter or
   *  turn to ask. The same axis is the daemon's two leave members
   *  (`leaveConversation` / `leaveSpace`) and the web module's
   *  `WebChannelListSemantics.leave`; this is the declaration all three read
   *  instead of re-spelling "Discord is the one with servers". */
  readonly leaveGranularity: LeaveGranularity
  /** Whether ONE bot identity here may serve SEVERAL agents (`Bot.shareable`,
   *  shared-bot-relay.md §4.1). A PRE-DISPATCH read: the control plane decides
   *  it from the platform alone at INSTALL time — `POST /integrations` refuses a
   *  shareable install and `PATCH /bots/:id` refuses the sharing toggle before a
   *  bot is reused, an integration row exists, or any daemon is reached.
   *  Fail-closed: an unknown platform serves one agent per bot, so a flag no
   *  install path honors can never be set. */
  readonly multiAgentShareable: boolean
  /** Whether a conversation row's OWNER here is a per-conversation DEFAULT rather than an
   *  ownership claim — a connected Linear workspace, where every event already addresses the
   *  app (linear-integration.md §4.3, §6.2). ONE PRE-DISPATCH read, in the HTTP-bot compile:
   *  the row's owner is projected into the assignment's `conversationDefaults` — the rung the
   *  relay consults after keyword and thread continuity — and NO channel-scoped route is
   *  emitted for it. A scoped `mention` rule would be the FIRST rung, so on a platform whose
   *  every event marks the app as mentioned it would shadow `@<agent-name>` selection and
   *  hijack a bound session's follow-ups.
   *
   *  Fail-closed `false` keeps a platform on the ordinary ownership-route arm. */
  readonly ownerAsDefault: boolean
  /** Whether every inbound event marks the bot as mentioned, so a mention is no fresh address: the decision gate admits one in a thread the agent participates in. */
  readonly addressedByConstruction: boolean
  /** Conversation kinds whose rows can key one long (`append`) session; the spec projection reads it to give an assistant-mode agent one session per place (assistant-mode.md §5.2). */
  readonly appendKinds: readonly AppendConversationKind[]
  /** Where a room (not a DM) of this platform has no threads: the fixed thread key its every message carries, which names the room's root, never a thread (auto-session-mode.md §6.10). Absent ⇒ its rooms have threads. */
  readonly threadlessRoomRoot?: string
  /** Whether each conversation gets a row with its own trigger, listed in the console and gating a restricted agent; a pre-dispatch read by relay and daemon discovery and by the Control Plane's gating compile. */
  readonly listsConversations: boolean
  /** Its messages may be calendar invites, which the daemon keeps and joins; the Control Plane reads it to say when they cannot be listed (google-meeting-service.md §14.1). */
  readonly calendarInvites?: true
}

/** A conversation row's kind, as far as session modes go: a room, a 1:1 DM, or a group DM. */
export type AppendConversationKind = 'channel' | 'im' | 'mpim'

// Google Chat's platform id, registered in `KNOWN_PLATFORMS` with its Control Plane provider (google-chat-integration.md §7).
export const GOOGLE_CHAT_PLATFORM = 'googlechat'

// DingTalk's platform id, registered in `KNOWN_PLATFORMS` with its Control Plane provider (dingtalk-integration.md §6).
export const DINGTALK_PLATFORM = 'dingtalk'

// Microsoft Teams' platform id, registered in `KNOWN_PLATFORMS` with its Control Plane provider (teams-integration.md §6).
export const MSTEAMS_PLATFORM = 'msteams'

// Personal WeChat's platform id, served through Tencent's iLink bot API (wechat-integration.md).
export const WECHAT_PLATFORM = 'wechat'

// WeCom's platform id (a smart bot on its long connection), registered in `KNOWN_PLATFORMS` with its Control Plane provider.
export const WECOM_PLATFORM = 'wecom'

/** Whether a WeCom sender id is certainly an outside contact's (wecom-integration.md §7); a `wo` id may also be a member's encrypted one. */
export const isWeComOutsideContactId = (id: string): boolean => /^wm[A-Za-z0-9_-]{6,}$/.test(id)

// Email's platform id (email-integration.md), registered in `KNOWN_PLATFORMS` with its Control Plane provider.
export const EMAIL_PLATFORM = 'email'

// Mattermost's platform id (self-hosted API v4 over WebSocket + REST), registered in `KNOWN_PLATFORMS` with its Control Plane provider.
export const MATTERMOST_PLATFORM = 'mattermost'

/** The fixed thread key every group message of QQ and WeCom carries, which names the group's root (auto-session-mode.md §6.10); their normalizers read it from here. */
export const THREADLESS_GROUP_ROOT = 'group'

/** The conservative arm of every axis — see the fail-closed note above. */
export const DEFAULT_MANIFEST: Omit<PlatformManifest, 'platform'> = {
  consoleContinuation: false,
  membershipEnumeration: 'observed',
  botSenderRouting: false,
  // The arm the retired branch took for every non-Discord id: an unknown
  // platform is assumed to have no space to leave, so a space-targeted request
  // is refused rather than dispatched at a platform that cannot serve it.
  leaveGranularity: 'conversation',
  // The arm the retired Slack-only predicate took for every other id: one agent per bot.
  multiAgentShareable: false,
  // The arm every shipped platform takes: an owner is an ownership route, not a default.
  ownerAsDefault: false,
  // A mention is an explicit address, judged even inside a thread the agent is in.
  addressedByConstruction: false,
  // No row of an unknown platform is ever forced onto one long session.
  appendKinds: [],
  // Every chat platform lists its conversations, so an unknown one keeps the per-conversation gate.
  listsConversations: true
}

/**
 * A `Map`, not an object literal, so lookup is total for EVERY string rather than
 * every string that is not an `Object.prototype` key. With a plain record,
 * `manifestFor('constructor')` would spread a function and advertise `undefined`
 * axes — a fail-OPEN hole in the exact guarantee this module sells.
 */
const MANIFESTS = new Map<string, Omit<PlatformManifest, 'platform'>>([
  // A group has no threads: every message carries the fixed thread `THREADLESS_GROUP_ROOT` (`qq-message.ts`), its root.
  [
    'qq',
    {
      ...DEFAULT_MANIFEST,
      dmChannelPattern: /^dm:/,
      appendKinds: ['channel'],
      threadlessRoomRoot: THREADLESS_GROUP_ROOT
    }
  ],
  // Slack is the only platform with an authoritative membership snapshot — which
  // is why the branches this replaces read "Slack does X, everyone else does Y".
  // It is also the only platform whose normalizer attributes bot authorship AND
  // explicit @-mentions well enough to admit third-party bot messages safely.
  [
    'slack',
    {
      consoleContinuation: true,
      membershipEnumeration: 'authoritative',
      dmChannelPattern: /^D/,
      botSenderRouting: true,
      leaveGranularity: 'conversation',
      multiAgentShareable: true,
      ownerAsDefault: false,
      addressedByConstruction: false,
      // A Slack DM opens a session per top-level message unless it appends, and a group DM is a small room (channel-session-mode.md §8).
      appendKinds: ['channel', 'im', 'mpim'],
      listsConversations: true
    }
  ],
  [
    'telegram',
    {
      consoleContinuation: true,
      membershipEnumeration: 'observed',
      botSenderRouting: false,
      leaveGranularity: 'conversation',
      multiAgentShareable: false,
      ownerAsDefault: false,
      addressedByConstruction: false,
      // A DM here is one continuous session already (thread-keys.ts), so only rooms take `append`.
      appendKinds: ['channel'],
      listsConversations: true
    }
  ],
  // A Discord bot is added to a GUILD, not to a channel — there is no
  // per-channel membership to drop, so the only withdrawal is the whole server.
  [
    'discord',
    {
      consoleContinuation: true,
      membershipEnumeration: 'observed',
      botSenderRouting: false,
      leaveGranularity: 'space',
      multiAgentShareable: false,
      ownerAsDefault: false,
      addressedByConstruction: false,
      // A DM here is one continuous session already (thread-keys.ts), so only rooms take `append`.
      appendKinds: ['channel'],
      listsConversations: true
    }
  ],
  [
    'feishu',
    {
      consoleContinuation: true,
      membershipEnumeration: 'observed',
      botSenderRouting: false,
      leaveGranularity: 'conversation',
      multiAgentShareable: false,
      ownerAsDefault: false,
      addressedByConstruction: false,
      // A DM here is one continuous session already (thread-keys.ts), so only rooms take `append`.
      appendKinds: ['channel'],
      listsConversations: true
    }
  ],
  // A connected Linear workspace IS a shared bot: the deployment's one OAuth app
  // is the identity and each enabled agent is a member (linear-integration.md §4.3).
  [
    'linear',
    {
      consoleContinuation: false,
      membershipEnumeration: 'observed',
      botSenderRouting: false,
      leaveGranularity: 'conversation',
      multiAgentShareable: true,
      // Every Linear event addresses the app, so a team row's owner is its dispatch default (§6.2).
      ownerAsDefault: true,
      // A follow-up prompt in a session the agent already holds continues it rather than addressing anew.
      addressedByConstruction: true,
      // A team row holds every issue of the team, each its own thread; appending would pool them all.
      appendKinds: [],
      listsConversations: true
    }
  ],
  // Conservative on every axis; no `dmChannelPattern` because a DM Space name looks like any other `spaces/…` name.
  [
    GOOGLE_CHAT_PLATFORM,
    {
      consoleContinuation: false,
      membershipEnumeration: 'observed',
      botSenderRouting: false,
      leaveGranularity: 'conversation',
      multiAgentShareable: false,
      ownerAsDefault: false,
      // Google delivers only mentions and adds in a Space, so a mention in a thread the agent holds continues it (google-chat-integration.md §4).
      addressedByConstruction: true,
      appendKinds: ['channel'],
      listsConversations: true
    }
  ],
  [
    DINGTALK_PLATFORM,
    {
      ...DEFAULT_MANIFEST,
      // A DM is keyed `dm:<staffId>`, the member a robot DM send addresses; a group key is its bare `conversationId`.
      dmChannelPattern: /^dm:/,
      // A group delivers only messages that mention the robot, so a mention in a session the agent holds continues it (dingtalk-integration.md §4.1).
      addressedByConstruction: true,
      // A DM is one continuous session already, so only groups take `append` (dingtalk-integration.md §4.1).
      appendKinds: ['channel']
    }
  ],
  [
    MSTEAMS_PLATFORM,
    {
      ...DEFAULT_MANIFEST,
      // A 1:1 chat's conversation id is `a:…`; group chats and channels are `19:…` (teams-integration.md §4.1).
      dmChannelPattern: /^a:/,
      // A 1:1 chat is one continuous session, so only group chats and channels take `append` (teams-integration.md §4.1).
      appendKinds: ['channel']
    }
  ],
  [
    WECHAT_PLATFORM,
    {
      ...DEFAULT_MANIFEST,
      // A bot has one counterpart, so its one conversation is keyed `dm:<ilink_user_id>` and is already one session (wechat-integration.md §4.1).
      dmChannelPattern: /^dm:/
    }
  ],
  [
    WECOM_PLATFORM,
    {
      ...DEFAULT_MANIFEST,
      // A direct chat carries no `chatid`, so it is keyed `dm:<userid>`; a group key is its bare `chatid`.
      dmChannelPattern: /^dm:/,
      // The official doc delivers a group message only when it mentions the bot, so a mention in a session the agent holds continues it.
      addressedByConstruction: true,
      // A direct chat is one continuous session already, so only groups take `append`.
      appendKinds: ['channel'],
      // WeCom has no threads: every group message carries the fixed thread `THREADLESS_GROUP_ROOT` (`canonicalizeWeComThread`), its root.
      threadlessRoomRoot: THREADLESS_GROUP_ROOT
    }
  ],
  [
    EMAIL_PLATFORM,
    {
      ...DEFAULT_MANIFEST,
      // A member's own threads are keyed `dm:<sender address>` and a thread with several people `group:<thread key>`; no kind appends, so mail never runs a coordinator (email-integration.md §5.2).
      dmChannelPattern: /^dm:/,
      // The module admits each sender by the member question, which applies the agent's visibility, so no conversation is listed or gated (email-integration.md §3.1).
      listsConversations: false,
      calendarInvites: true
    }
  ],
  [
    MATTERMOST_PLATFORM,
    {
      ...DEFAULT_MANIFEST,
      consoleContinuation: true,
      membershipEnumeration: 'authoritative',
      // Mattermost delivers every post in the bot's channels, marks bot posts with `props.from_bot === 'true'`,
      // and carries `props.agentconnect_thread_event` so verified agent authorship and explicit @-mentions route like Slack.
      botSenderRouting: true,
      // A 1:1 DM is one continuous session already, while rooms and group DMs (`G`, `mpim`) take `append`.
      appendKinds: ['channel', 'mpim']
    }
  ]
])

/** The manifest for `platform`. Total by construction: an unregistered id gets
 *  the fail-closed defaults rather than throwing or falling into a Slack path. */
export function manifestFor(platform: string): PlatformManifest {
  return { platform, ...(MANIFESTS.get(platform) ?? DEFAULT_MANIFEST) }
}
