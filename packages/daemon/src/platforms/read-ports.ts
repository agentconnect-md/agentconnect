/**
 * **Layer-1 read ports** — which optional facets of the connection contract a
 * platform offers, and how core asks (integration-plugin-architecture.md §7.1 /
 * §7.4, audit Appendix A class a, stage S3).
 *
 * `contract.ts` already declares the optional half of {@link PlatformConnection}
 * — `getThreadReplies`, `openDirectMessage`, `listBotChannels`, … — and the audit
 * calls the `typeof conn?.x === 'function'` probe over them "the sanctioned
 * Layer-1 read-port mechanism". What was missing is the OTHER half of the same
 * question, asked where no connection is in hand yet: *does this PLATFORM offer
 * the port at all?* The MCP tool surface asks it in three places, and each
 * spelled the answer as a platform name:
 *
 *  - which agent-facing attachment tool to inject (`platform === 'slack'` →
 *    `readSlackFile`, `=== 'telegram'` → `readTelegramFile`, …) — decided at
 *    `session/new` from the agent's CONFIGURED integrations, long before any
 *    connection is resolved;
 *  - which platform a `toUser` direct message defaults to (`?? 'slack'`);
 *  - whether the selected platform can open a DM at all (`!== 'slack'` → throw).
 *
 * TWO ASKS, ON PURPOSE. {@link offersReadPort} probes a live bearer (a
 * connection, or the `MessageGateway` slice the MCP tools hold); the registry
 * below answers for a platform id before one exists. They are not redundant: the
 * probe is the truth about THIS connection, the declaration is what core may
 * assume while building a tool list for an agent whose bots may all be offline.
 * Deciding tool injection by live probe would silently drop `readSlackFile` from
 * a session opened while the socket was reconnecting — a behavior change this
 * refactor is not allowed to make.
 *
 * FAIL-CLOSED BY ABSENCE, like `messageOrderingFor`. An unregistered platform
 * declares no ports: no attachment tool is injected, no DM is attempted. That is
 * exactly the old `else` arm of every branch above, and it means a new platform
 * degrades quietly instead of inheriting a Slack-shaped path it cannot serve.
 *
 * TOOL NAMES ARE FROZEN. `readSlackFile` / `readTelegramFile` are names agents
 * have learned and examples teach; the injection MECHANISM generalizes, the
 * names do not move. They live in their platform's own module now, which is the
 * whole point — core no longer knows that either name exists.
 */
import type { ZodType } from 'zod'
import type { Integration } from '../agents/agent-schema.js'
import type { SendIdentity, SessionContext } from '../mcp/ops/context.js'
import type { ReplyAttributionInfo } from '../messages/attribution.js'
import type { ToolDescriptor } from '../tool-schema/descriptor.js'
import { DINGTALK_ATTACHMENT_TOOL } from './dingtalk/attachments.js'
import { EMAIL_AGENT_TOOLS } from './email/agent-tools.js'
import { GOOGLECHAT_ATTACHMENT_TOOL } from './googlechat/attachments.js'
import { WECHAT_ATTACHMENT_TOOL } from './wechat/attachments.js'
import { WECOM_ATTACHMENT_TOOL } from './wecom/attachments.js'
import { weComOffersHistory } from './wecom/module.js'
import { MATTERMOST_ATTACHMENT_TOOL } from './mattermost/attachments.js'
import { LINEAR_SESSION_TOOLS } from './linear/agent-tools.js'
import { QQ_ATTACHMENT_TOOL } from './qq/attachments.js'
import { SLACK_ATTACHMENT_TOOL } from './slack/attachments.js'
import { SLACK_SESSION_TOOLS } from './slack/agent-tools.js'
import type { WriteTarget } from '../mcp/ops/place-gate.js'
import { TELEGRAM_ATTACHMENT_TOOL } from './telegram/attachments.js'

/** The optional {@link import('./contract.js').PlatformConnection} facets core
 *  branches on. A port earns a name
 *  here when a branch retires onto it, never speculatively. */
export type ReadPort = 'getThreadReplies' | 'openDirectMessage' | 'getChannelHistory'

/** Anything that MAY carry read ports: a real connection, the `MessageGateway`
 *  slice the MCP tools hold, or a duck-typed test fake. Deliberately `object`
 *  and not `Partial<Record<ReadPort, unknown>>` — the latter is a WEAK type, so
 *  TypeScript rejects exactly the connections that implement no optional port
 *  (`TelegramConnection` "has no properties in common"), which is the arm this
 *  probe exists to answer `false` for. */
export type ReadPortBearer = object

/** Does this bearer implement `port`? The typed home for the
 *  `typeof conn?.getThreadReplies === 'function'` probes core grew organically.
 *  A missing bearer answers false, so callers keep their one-line gate. */
export function offersReadPort(bearer: ReadPortBearer | undefined, port: ReadPort): boolean {
  return typeof (bearer as Partial<Record<ReadPort, unknown>> | undefined)?.[port] === 'function'
}

/**
 * A platform's OWN agent tools — descriptors, their validators, and the dispatch — injected
 * only into a session ON that platform and executed through that session's connection. The
 * seat for a platform-shaped tool family (an issue tracker's reads and writes) that no port on
 * the chat contract describes; core learns the names from here and nothing else.
 */
export interface PlatformSessionTools {
  readonly descriptors: readonly ToolDescriptor[]
  /** The dispatch-boundary validator per tool name; the parity test holds both sides together. */
  readonly argSchemas: ReadonlyMap<string, ZodType>
  execute(
    name: string,
    ctx: SessionContext,
    args: Record<string, unknown>,
    env: PlatformSessionToolEnv
  ): Promise<unknown>
}

/** What a session tool acts through beyond its own arguments — daemon facts, never model input. */
export interface PlatformSessionToolEnv {
  /** Physical delivery coordinates and origin belong to the current live turn. */
  readonly deliveryChannel: string
  readonly deliveryThread: string
  readonly originMsgId?: string
  /** The post a schedule anchored this turn to, while the turn is that schedule's alone. */
  readonly scheduleAnchor?: { channel: string; ts: string }
  /** Start this agent's work in a room the turn just made, which no person's message will start; resolves once delivered. */
  readonly handOff?: (channel: string, task: string) => Promise<void>
  /** Make a room of the session's own for its work: a task's session holds it as one more thread, and a message there waits while it is attached (auto-session-mode.md §6.8). */
  readonly makeRoom?: <T>(make: () => Promise<{ result: T; room?: { channel: string; thread: string } }>) => Promise<T>
  /** Make a room from the conversation `origin` so that it goes to this agent, opened where its conversations start closed (resource-visibility.md §14.10); absent where neither needs settling. */
  readonly admitRoom?: <T>(origin: string, make: () => Promise<{ result: T; channel?: string }>) => Promise<T>
  /** Publication is fenced by the live turn and the existing place write rule. */
  readonly judgeWrite: (target: WriteTarget) => Promise<unknown>
  readonly postIdentity: () => SendIdentity
  readonly recordPost: (text: string, ts: string) => Promise<void>
  /** The session's own live platform connection (`sessionToolConnectionFor`). */
  readonly connection: unknown
  /** This turn's footer identity, for a tool that publishes text the agent must be named on.
   *  Lazy because most tools never render it; undefined when the agent's footer chrome is off. */
  readonly attribution?: () => Promise<ReplyAttributionInfo | undefined>
}

/** What an agent gets for each integration it holds on a platform, in every session it runs whatever the session's platform: tools that act through that integration's connection, and lines for the session's instructions. */
export interface PlatformAgentTools {
  readonly descriptors: readonly ToolDescriptor[]
  /** The dispatch-boundary validator per tool name; the parity test holds both sides together. */
  readonly argSchemas: ReadonlyMap<string, ZodType>
  /** The lines this integration adds to the instructions of every session that offers its tools. */
  instructions(integration: Integration): readonly string[]
  execute(name: string, ctx: SessionContext, args: Record<string, unknown>, env: PlatformAgentToolEnv): Promise<unknown>
}

/** A conversation an agent tool starts on its platform, recorded as the agent's own root post: the thread key is also the post's id. */
export interface PlatformConversationSeed {
  channel: string
  thread: string
  kind: 'dm' | 'group_dm'
  /** The agent's own first message, as the session keeps it. */
  text: string
  /** Whom the Control Plane classifies the new session for: a platform identity, or the platform's own owner form. */
  owner: string
}

/** What an agent tool acts through beyond its own arguments — daemon facts, never model input. */
export interface PlatformAgentToolEnv {
  /** The agent's integration the call acts through. */
  readonly integrationId: string
  /** That integration's live connection (`sessionToolConnectionFor`). */
  readonly connection: unknown
  /** The console users whose own messages alone started the live turn, its own sender first; undefined for any other turn, and when it cannot be told. */
  memberTurn(): Promise<readonly string[] | undefined>
  /** Record the seed as the agent's own first message of a new conversation and open its idle session, with no model turn. */
  startConversation(seed: PlatformConversationSeed): Promise<void>
  /** The calling session's footer identity, as a reply's footer carries it; undefined while the agent's footer is off. */
  attribution(): Promise<ReplyAttributionInfo | undefined>
  /** The console link of the session the call runs in; undefined when it has none yet. */
  callingSessionUrl(): Promise<string | undefined>
  /** One of the calling session's workspace or `files:` files, read and named as `shareFile` reads it. */
  readWorkspaceFile(path: string): Promise<PlatformWorkspaceFile>
}

/** A workspace file a platform tool read, or why it could not be. */
export type PlatformWorkspaceFile =
  { ok: true; bytes: Buffer; name: string; mimeType: string } | { ok: false; reason: string; detail?: string }

/** One platform's read-port declaration — the pre-connection half of the ask. */
export interface PlatformReadPorts {
  /** Platform id this declaration answers for; never parsed. */
  readonly platform: string
  /** Human-facing name, for errors that must stay as informative as the
   *  hardcoded ones they replace ("only supported on Slack"). */
  readonly label: string
  /** Layer-1 `openDirectMessage`: this platform's connections can resolve a user
   *  id to the app's own 1:1 conversation, so `sendMessage`'s `toUser` form has
   *  somewhere to post. */
  readonly openDirectMessage?: boolean
  /** How `sendMessage`'s `toUser` channel form mentions people: `body` writes `<@id>` into the text, `gateway` hands the ids to `postMentioning`. */
  readonly channelMentions?: 'body' | 'gateway'
  /** The agent-facing channel history tool backed by this platform's cursor API. */
  readonly channelHistory?: boolean
  /** A connection offers channel history only while its integration's configuration says so; core still asks the connection at run time. */
  readonly historyWhen?: (integration: Integration) => boolean
  /** `getThreadReplies`: the root + replies of one thread can be read on demand. */
  readonly threadHistory?: boolean
  /** `addReaction` / `getReactions`: arbitrary emoji, not just the turn-chrome intent. */
  readonly reactions?: boolean
  /** `deleteMessage`: the bot may retire a message, agent-callable rather than chrome cleanup. */
  readonly messageDelete?: boolean
  /** `searchPublicMessages`: the platform offers a workspace search this bot identity may run. */
  readonly publicMessageSearch?: boolean
  /** `lookupUserByEmail`: the platform resolves a work email to a member of the bot's workspace. */
  readonly userEmailLookup?: boolean
  /** `createConversation`: the bot may create a channel or open a group conversation. */
  readonly conversationCreate?: boolean
  /** `scheduleMessage`: the platform accepts a message for later delivery. */
  readonly scheduledMessages?: boolean
  /** `sendMessage` reaches PUBLIC channels only beyond the session's own conversation, entering one on demand (`mcp/ops/channel-reach.ts`). */
  readonly publicChannelReach?: boolean
  /** `listMemberIds` names every current member of a conversation, so a person's membership may be decided from it. */
  readonly authoritativeMembers?: boolean
  /** `getChannelInfo`'s `isPrivate` is the platform's own answer, so a channel it reports not private is confirmed public. */
  readonly channelPrivacy?: boolean
  /** `isFullMember` tells a full member of the bot's workspace from a guest or someone from another organization. */
  readonly workspaceMembers?: boolean
  /** `getChannelInfo` says whether a conversation is shared with another organization now (`externalReason`). */
  readonly sharedConversations?: boolean
  /** `outsideMemberReason` / `outsidePersonReason` say whether a conversation, or one person, is a guest's or an outsider's now, whenever they joined. */
  readonly outsideMembers?: boolean
  /** This platform has no account linking and its senders use artifacts without an account, so the console's Share dialog cannot help them (artifacts.md D62). */
  readonly sendersHaveNoAccount?: boolean
  /** `createCanvas` / `readCanvas` / `updateCanvas`: a platform-hosted rich-text page. */
  readonly canvas?: boolean
  /** `listBookmarks` / `addBookmark` / `removeBookmark`: the platform pins links in a channel. */
  readonly bookmarks?: boolean
  /** `readList` / `addListItem` / `updateListItem`: the platform hosts structured lists. */
  readonly lists?: boolean
  /** The agent-facing tool that surfaces this platform's CREDENTIALED attachment
   *  read. Present when the platform's file references cannot be fetched without
   *  the bot token, so the agent needs a tool instead of its own network access.
   *
   *  Absent is not "no attachments": Discord hands out directly fetchable CDN
   *  links, and Feishu simply never grew a tool. Giving Feishu one is now a
   *  registration in its own module rather than a third `platform === …` arm in
   *  `mcp/tools.ts`. */
  readonly attachmentReadTool?: ToolDescriptor
  /** The platform's own session-scoped tool family, when it has one. */
  readonly sessionTools?: PlatformSessionTools
  /** The tools and instruction lines an agent holding one of this platform's integrations gets in every session. */
  readonly agentTools?: PlatformAgentTools
}

/**
 * A `Map`, not an object literal, so lookup is total for EVERY string rather
 * than every string that is not an `Object.prototype` key — the same fail-closed
 * reasoning the §5 manifest registry and `messageOrderingFor` carry.
 *
 * Insertion order is the ORDER CORE EMITS IN: `attachmentReadToolsFor` walks the
 * registry, not the agent's integration list, so an agent's tool list does not
 * reshuffle because its integrations were stored in a different order.
 */
const READ_PORTS = new Map<string, PlatformReadPorts>([
  [
    'slack',
    {
      platform: 'slack',
      label: 'Slack',
      openDirectMessage: true,
      channelMentions: 'body',
      channelHistory: true,
      threadHistory: true,
      reactions: true,
      conversationCreate: true,
      publicMessageSearch: true,
      userEmailLookup: true,
      publicChannelReach: true,
      authoritativeMembers: true,
      channelPrivacy: true,
      workspaceMembers: true,
      sharedConversations: true,
      outsideMembers: true,
      scheduledMessages: true,
      canvas: true,
      bookmarks: true,
      lists: true,
      attachmentReadTool: SLACK_ATTACHMENT_TOOL,
      sessionTools: SLACK_SESSION_TOOLS
    }
  ],
  [
    'telegram',
    {
      platform: 'telegram',
      label: 'Telegram',
      messageDelete: true,
      channelPrivacy: true,
      attachmentReadTool: TELEGRAM_ATTACHMENT_TOOL
    }
  ],
  [
    'qq',
    {
      platform: 'qq',
      label: 'QQ',
      attachmentReadTool: QQ_ATTACHMENT_TOOL
    }
  ],
  [
    'dingtalk',
    {
      platform: 'dingtalk',
      label: 'DingTalk',
      openDirectMessage: true,
      channelMentions: 'gateway',
      attachmentReadTool: DINGTALK_ATTACHMENT_TOOL
    }
  ],
  ['wechat', { platform: 'wechat', label: 'WeChat', attachmentReadTool: WECHAT_ATTACHMENT_TOOL }],
  // A direct chat is addressed by userid; WeCom documents no mention in a bot's proactive message, so no channel mentions. History is the conversation archive's, where configured.
  [
    'wecom',
    {
      platform: 'wecom',
      label: 'WeCom',
      openDirectMessage: true,
      historyWhen: weComOffersHistory,
      sendersHaveNoAccount: true,
      attachmentReadTool: WECOM_ATTACHMENT_TOOL
    }
  ],
  [
    'discord',
    {
      platform: 'discord',
      label: 'Discord',
      channelHistory: true,
      channelPrivacy: true
    }
  ],
  [
    'feishu',
    {
      platform: 'feishu',
      label: 'Lark / Feishu',
      channelHistory: true,
      authoritativeMembers: true,
      channelPrivacy: true
    }
  ],
  [
    'linear',
    {
      platform: 'linear',
      label: 'Linear',
      sessionTools: LINEAR_SESSION_TOOLS
    }
  ],
  // Uploaded attachments are read through the app's credentials; no history, no reactions (google-chat-integration.md §5).
  [
    'googlechat',
    {
      platform: 'googlechat',
      label: 'Google Chat',
      attachmentReadTool: GOOGLECHAT_ATTACHMENT_TOOL
    }
  ],
  // History is read through Graph under the package's consent; no attachments or reactions (teams-integration.md §1). The audience is judged as Slack's.
  [
    'msteams',
    {
      platform: 'msteams',
      label: 'Microsoft Teams',
      // A person's 1:1 chat opens from their roster entry; the gateway posts no mention entities, so no channel mentions.
      openDirectMessage: true,
      channelHistory: true,
      threadHistory: true,
      authoritativeMembers: true,
      channelPrivacy: true,
      workspaceMembers: true,
      sharedConversations: true,
      outsideMembers: true
    }
  ],
  // History is served from the daemon's own records of the mail; a conversation's members are its current participants (email-integration.md §5.6).
  [
    'email',
    {
      platform: 'email',
      label: 'Email',
      channelHistory: true,
      threadHistory: true,
      authoritativeMembers: true,
      agentTools: EMAIL_AGENT_TOOLS
    }
  ],
  [
    'mattermost',
    {
      platform: 'mattermost',
      label: 'Mattermost',
      openDirectMessage: true,
      channelMentions: 'gateway',
      channelHistory: true,
      threadHistory: true,
      reactions: true,
      messageDelete: true,
      publicMessageSearch: true,
      conversationCreate: true,
      publicChannelReach: true,
      authoritativeMembers: true,
      channelPrivacy: true,
      workspaceMembers: true,
      sharedConversations: true,
      outsideMembers: true,
      attachmentReadTool: MATTERMOST_ATTACHMENT_TOOL
    }
  ]
])

/** `platform`'s declaration, or undefined when it declares no read ports. */
export function readPortsFor(platform: string): PlatformReadPorts | undefined {
  return READ_PORTS.get(platform)
}

/** `platform`'s human-facing name, falling back to the raw id so an unknown
 *  platform still names itself in an error rather than reading as blank. */
export function platformLabel(platform: string): string {
  return READ_PORTS.get(platform)?.label ?? platform
}

/** Can `platform` open a direct message (Layer-1 `openDirectMessage`)? */
export function offersDirectMessages(platform: string): boolean {
  return READ_PORTS.get(platform)?.openDirectMessage === true
}

/** How `platform` mentions people in a channel post; undefined ⇒ it cannot, so the `toUser` channel form is refused there. */
export function channelMentionsFor(platform: string): 'body' | 'gateway' | undefined {
  return READ_PORTS.get(platform)?.channelMentions
}

/** Does `platform` confine what `sendMessage` reaches beyond the session's own conversation to public channels? Undeclared ⇒ no gate. */
export function reachesPublicChannelsOnly(platform: string): boolean {
  return READ_PORTS.get(platform)?.publicChannelReach === true
}

/** Does `platform`'s member listing name every current member? Undeclared ⇒ no, so membership is never decided from it. */
export function membersAuthoritative(platform: string): boolean {
  return READ_PORTS.get(platform)?.authoritativeMembers === true
}

/** Does `platform` confirm a public channel by its own `isPrivate`? Undeclared ⇒ no channel there is confirmed public. */
export function reportsChannelPrivacy(platform: string): boolean {
  return READ_PORTS.get(platform)?.channelPrivacy === true
}

/** Can `platform` tell a full member of a workspace from a guest or an outsider? Undeclared ⇒ it cannot tell. */
export function tellsWorkspaceMembers(platform: string): boolean {
  return READ_PORTS.get(platform)?.workspaceMembers === true
}

/** Does `platform`'s channel lookup report a share with another organization? Undeclared ⇒ no, so its places count as internal. */
export function reportsSharedConversations(platform: string): boolean {
  return READ_PORTS.get(platform)?.sharedConversations === true
}

/** Does `platform` say whether a conversation holds a guest or an outsider now, whenever they joined? Undeclared ⇒ it cannot, so no audience there is confirmed for the Handbook. */
export function reportsOutsideMembers(platform: string): boolean {
  return READ_PORTS.get(platform)?.outsideMembers === true
}

/** Do `platform`'s senders act on artifacts with no AgentConnect account? Undeclared ⇒ no. */
export function sendersHaveNoAccount(platform: string): boolean {
  return READ_PORTS.get(platform)?.sendersHaveNoAccount === true
}

/** Can `platform` confirm a public channel holds only the organization's members: it reports privacy, shares with another organization and guests? */
export function confirmsInternalAudience(platform: string): boolean {
  return reportsChannelPrivacy(platform) && reportsSharedConversations(platform) && tellsWorkspaceMembers(platform)
}

/** The DM-capable platforms, rendered for an error message ("Slack",
 *  "Slack or Telegram"). Empty when no platform declares the port. */
export function directMessagePlatformList(): string {
  const labels = [...READ_PORTS.values()].filter((d) => d.openDirectMessage).map((d) => d.label)
  return labels.join(' or ')
}

/** Every platform's attachment tool, in registry order — the permission
 *  auto-allow set must list every injectable name, whatever the agent has. */
export function allAttachmentReadTools(): ToolDescriptor[] {
  return [...READ_PORTS.values()].flatMap((d) => (d.attachmentReadTool ? [d.attachmentReadTool] : []))
}

/** The attachment tools for exactly the platforms an agent is connected to, in
 *  registry order. A platform that declares none contributes nothing. */
export function attachmentReadToolsFor(platforms: Iterable<string>): ToolDescriptor[] {
  const wanted = new Set(platforms)
  return [...READ_PORTS.values()].flatMap((d) =>
    wanted.has(d.platform) && d.attachmentReadTool ? [d.attachmentReadTool] : []
  )
}

/** The declaration flags that gate ONE agent-facing tool each — the ports whose only
 *  question is "does this platform have it?", answered before a connection exists. */
export type PlatformToolPort =
  | 'channelHistory'
  | 'threadHistory'
  | 'reactions'
  | 'messageDelete'
  | 'conversationCreate'
  | 'publicMessageSearch'
  | 'userEmailLookup'
  | 'scheduledMessages'
  | 'canvas'
  | 'bookmarks'
  | 'lists'

/** Does `platform` declare `port`? The session-platform gate every port-gated tool sits
 *  behind: a tool is injected for a session ON a declaring platform, never reached across. */
export function declaresPort(platform: string, port: PlatformToolPort): boolean {
  return READ_PORTS.get(platform)?.[port] === true
}

/** Whether a session on `platform` is offered channel history: the platform declares it, or one of the agent's integrations there is configured to offer it. */
export function offersChannelHistory(platform: string, integrations: readonly Integration[]): boolean {
  const decl = READ_PORTS.get(platform)
  if (decl?.channelHistory === true) return true
  const when = decl?.historyWhen
  return (
    when !== undefined && integrations.some((integration) => integration.platform === platform && when(integration))
  )
}

/** Every registered platform, in registry order. Building the tool list against this
 *  passes every port gate, which is what the permission auto-allow set needs. */
export function allPortPlatforms(): string[] {
  return [...READ_PORTS.keys()]
}

/** Is `name` some platform's attachment-read tool? The MCP dispatcher runs ONE
 *  shared body for all of them — the platform contributes only the descriptor,
 *  the download itself is the Layer-1 `downloadFile` every connection has. */
export function isAttachmentReadTool(name: string): boolean {
  for (const decl of READ_PORTS.values()) if (decl.attachmentReadTool?.name === name) return true
  return false
}

/** The session-scoped tool family of `platform`, when it declares one. */
export function sessionToolsFor(platform: string | undefined): PlatformSessionTools | undefined {
  return platform === undefined ? undefined : READ_PORTS.get(platform)?.sessionTools
}

/** Every platform's session tools, in registry order — the permission auto-allow set needs
 *  the names an agent will only ever see on one platform. */
export function allSessionToolDescriptors(): ToolDescriptor[] {
  return [...READ_PORTS.values()].flatMap((d) => [...(d.sessionTools?.descriptors ?? [])])
}

/** The platform whose session tools include `name`, for the dispatcher's call-time gate. */
export function sessionToolOwner(name: string): PlatformReadPorts | undefined {
  for (const decl of READ_PORTS.values()) {
    if (decl.sessionTools?.descriptors.some((t) => t.name === name)) return decl
  }
  return undefined
}

/** The agent tools of every platform the agent holds an integration on, in registry order. */
export function agentToolsFor(platforms: Iterable<string>): ToolDescriptor[] {
  const held = new Set(platforms)
  return [...READ_PORTS.values()].flatMap((d) => (held.has(d.platform) ? [...(d.agentTools?.descriptors ?? [])] : []))
}

/** Every platform's agent tools, in registry order, for the permission auto-allow set. */
export function allAgentToolDescriptors(): ToolDescriptor[] {
  return [...READ_PORTS.values()].flatMap((d) => [...(d.agentTools?.descriptors ?? [])])
}

/** The platform whose agent tools include `name`, for the dispatcher. */
export function agentToolOwner(name: string): PlatformReadPorts | undefined {
  for (const decl of READ_PORTS.values()) {
    if (decl.agentTools?.descriptors.some((t) => t.name === name)) return decl
  }
  return undefined
}

/** The instruction lines of each integration whose platform's agent tools the session offers. */
export function agentToolInstructions(
  integrations: readonly Integration[],
  offered: readonly ToolDescriptor[]
): string[] {
  const names = new Set(offered.map((tool) => tool.name))
  return integrations.flatMap((integration) => {
    const tools = READ_PORTS.get(integration.platform)?.agentTools
    return tools && tools.descriptors.some((tool) => names.has(tool.name)) ? [...tools.instructions(integration)] : []
  })
}
