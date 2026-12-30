import type { MemoryWriteSource } from '../../memory/store.js'
import type { ReplyAttributionInfo } from '../../messages/attribution.js'
import type { MemoryLayerChoice, MemoryScope } from '../../memory/types.js'
import type { ToolDescriptor } from '../../tool-schema/descriptor.js'
import type { BuiltinMcpSkillName } from '../../skills/builtin-skills.js'
import type { NormalizedMessage } from '../../messages/normalized.js'
import type {
  PlatformCanvas,
  PlatformCanvasEdit,
  PlatformChannelHistoryOptions,
  PlatformChannelHistoryPage,
  PlatformHeldAttachment,
  PlatformChannelInfo,
  PlatformChannelListOptions,
  PlatformChannelRef,
  PlatformConversationSpec,
  PlatformBookmark,
  PlatformDocumentReach,
  PlatformListFieldWrite,
  PlatformListItem,
  PlatformListPage,
  PlatformReactionSummary,
  PlatformScheduledMessage,
  PlatformSearchOptions,
  PlatformSearchResults,
  PlatformThreadMessage,
  PlatformThreadWindow,
  PlatformUserProfile
} from '../../platforms/contract.js'

/**
 * The platform-neutral slice a session's tools need. `SlackConnection` and
 * `TelegramConnection` both implement this; tests pass a fake. Read methods
 * return already-shaped plain objects so the tool results are stable regardless
 * of the underlying platform SDK response. "channel" is the platform conversation
 * id (Slack channel `C…` / Telegram chat id); "user" is a platform user id.
 */
/** Optional per-message sender identity for {@link MessageGateway}. Slack can render
 *  the name/avatar (via `chat:write.customize`) and persist the stable AgentConnect
 *  author id in message metadata; other platforms ignore these fields. */
export interface SendIdentity {
  attribution?: ReplyAttributionInfo
  username?: string
  /** Public https image URL for the message avatar (the agent's icon). */
  icon_url?: string
  /** Stable AgentConnect author id persisted in Slack message metadata. */
  agentAuthorId?: string
  /**
   * The finalized-response block for the VISIBLE half of a paired `toAgent + channel`
   * send (send-message-routing-rework.md §3.2/§4).
   *
   * Unlike a streamed turn reply, this post is complete the moment it is made — there is
   * no later finalization edit to close it — so it is stamped `final` here, carrying the
   * pairing id the target's activation rendezvous keys on. Without it the platform half
   * of a paired call arrives at ingress indistinguishable from an ordinary agent reply,
   * and the platform-first arrival order can never be recognized as one.
   */
  response?: {
    responseId: string
    deliveryState: 'streaming' | 'final'
    hopCount: number
    mentionedAgentIds: string[]
    addressedAnyone?: boolean
    agentCallDeliveryId?: string
  }
}

/** Who a replaced post reads as, and the reply footer it takes over from a message it makes redundant. */
export interface EditPostOptions {
  agentAuthorId?: string
  trailingBlocks?: unknown[]
}

/** Where inside a conversation a file post lands — see {@link MessageGateway.uploadFile}. */
export interface UploadAnchor {
  thread?: string
  replyTo?: number
}

/** Why an upload posted nothing. `indeterminate` alone means "may have landed — do not retry";
 *  `unsupported_type` is a platform that hosts images but not this kind of file. */
export type UploadFailReason =
  'missing_scope' | 'too_large' | 'not_found' | 'forbidden' | 'indeterminate' | 'platform_error' | 'unsupported_type'

export type UploadOutcome =
  | { ok: true; messageId?: string; warning?: string; fileIds?: string[] }
  /** `detail` is the provider's own error code; `notJoined` marks a refusal because the bot is not in that conversation. */
  | { ok: false; reason: UploadFailReason; detail?: string; notJoined?: true }

export interface MessageFile {
  bytes: Buffer
  name: string
  mimeType: string
}

export interface PlatformFileInfo {
  name: string
  mimeType: string
  sourceUrl: string
  size?: number
  channels: string[]
}

// A turn-bound file sender; its destination and reply anchor are captured by the platform.
// Named for the images it first carried; a platform that cannot host a document answers `unsupported_type`.
export type FileUploader = (
  file: { bytes: Buffer; name: string; mimeType: string },
  caption?: string
) => Promise<UploadOutcome>

export interface MessageGateway {
  /** Layer-1 `openDirectMessage`: resolve one platform user to the app's real
   *  direct-message conversation. Optional because it is a declared read port,
   *  not a universal one — Slack needs it before posting with a customized agent
   *  identity (sending to a raw U… id routes the message through Slack's
   *  system-notification DM); a platform without the port has no `toUser` form. */
  openDirectMessage?(user: string): Promise<string>
  /** Post a message; returns the resulting message id (`ts` / message_id) so the
   *  daemon can record it. `identity` carries the agent's stable id and optional
   *  visual identity; other platforms may ignore it. */
  postMessage(channel: string, text: string, threadTs?: string, identity?: SendIdentity): Promise<string | undefined>
  /** A channel post that mentions `users` where a mention is not body text (read port `channelMentions: 'gateway'`). */
  postMentioning?(
    channel: string,
    text: string,
    users: string[],
    identity?: SendIdentity,
    threadTs?: string
  ): Promise<string | undefined>
  /** Materialize a provider-native thread from a root message when that platform
   *  requires one before the post can own a follow-up session (Discord). */
  createThread?(channel: string, messageId: string, name: string): Promise<string | undefined>
  /** The provider thread a just-posted root message landed in, where it is not the message id itself (Google Chat). */
  threadOfPost?(postId: string): string | undefined
  /** Replace the text of a post this bot made, keeping its author and adding a reply footer's blocks; false when refused. */
  editPost?(channel: string, postId: string, text: string, options?: EditPostOptions): Promise<boolean>
  /** Remove a post this bot made; false when the platform refused. */
  deletePost?(channel: string, postId: string): Promise<boolean>
  /** The one thread a conversation keys on where the platform keys it as one session (a Slack code channel); undefined where a root post threads off itself. */
  roomThread?(channel: string): Promise<string | undefined>
  /** Enter a public conversation the bot is not in; offered only where a bot can join one by itself (Slack). */
  joinChannel?(channel: string): Promise<void>
  /** `user` is the counterpart of a 1:1 direct conversation, where the platform names one. */
  getChannelInfo(
    channel: string,
    opts?: { thread?: string; signal?: AbortSignal }
  ): Promise<{
    id: string
    name?: string
    isIm?: boolean
    isMpim?: boolean
    isPrivate?: boolean
    publiclyJoinable?: boolean
    user?: string
    externalReason?: PlatformChannelInfo['externalReason']
    topic?: string
    description?: string
  }>
  listMembers(channel: string): Promise<{ id: string; name?: string; isBot?: boolean }[]>
  /** Every current member's id, all pages; offered where the platform declares `authoritativeMembers`. */
  listMemberIds?(channel: string): Promise<string[]>
  /** A full member of this bot's workspace, not a guest or an outsider; offered where the platform declares `workspaceMembers`. */
  isFullMember?(user: string): Promise<boolean>
  /** Why a conversation holds a guest or a person from outside now, null when it holds none; rejects when the platform cannot say. Offered where the platform declares `outsideMembers`. */
  outsideMemberReason?(channel: string): Promise<NonNullable<PlatformChannelInfo['externalReason']> | null>
  /** Why one person is a guest or from outside, null for a full member; rejects when the platform cannot say. */
  outsidePersonReason?(user: string): Promise<NonNullable<PlatformChannelInfo['externalReason']> | null>
  /** Whether the platform reports the account deactivated or gone; rejects when it cannot tell. */
  memberGone?(user: string): Promise<boolean>
  listChannels(options?: PlatformChannelListOptions): Promise<PlatformChannelRef[]>
  /** The id of the one channel `listChannels` names `channel`; undefined for an id or a name it cannot pin to one channel. */
  resolveChannelName?(channel: string): Promise<string | undefined>
  getUserProfile(user: string): Promise<PlatformUserProfile>
  /** The person with this work email, or undefined when none; offered where the platform declares `userEmailLookup`. */
  lookupUserByEmail?(email: string): Promise<PlatformUserProfile | undefined>
  /** Read one bounded page from the conversation bound to the current session. */
  getChannelHistory?(channel: string, options?: PlatformChannelHistoryOptions): Promise<PlatformChannelHistoryPage>
  /** Whether `channel` names an archived conversation: read as a private one, never posted to. */
  isArchivedConversation?(channel: string): boolean
  /** One item a history message of an archived conversation holds, of at most `maxBytes`. */
  getArchivedMedia?(
    channel: string,
    messageId: string,
    index?: number,
    maxBytes?: number
  ): Promise<PlatformHeldAttachment>
  /** Root + replies of one thread. Long a daemon-internal context read; the `getThreadHistory`
   *  tool is the same port handed to the agent. */
  getThreadReplies?(
    channel: string,
    thread: string,
    maxMessages?: number,
    window?: PlatformThreadWindow
  ): Promise<PlatformThreadMessage[]>
  /** Arbitrary reactions — the agent-callable pair, not the turn-chrome `react` intent. */
  addReaction?(channel: string, messageTs: string, emoji: string): Promise<void>
  getReactions?(channel: string, messageTs: string): Promise<PlatformReactionSummary[]>
  /** Retire one message — the agent-callable port, not the chrome cleanup core runs itself. */
  deleteMessage?(channel: string, ts: string): Promise<boolean>
  /** Create a channel, or open the direct conversation with a set of users. */
  createConversation?(spec: PlatformConversationSpec): Promise<PlatformChannelInfo>
  listBookmarks?(channel: string): Promise<PlatformBookmark[]>
  addBookmark?(channel: string, spec: { title: string; link: string; emoji?: string }): Promise<PlatformBookmark>
  removeBookmark?(channel: string, bookmarkId: string): Promise<void>
  readList?(listId: string, options?: { cursor?: string; limit?: number }): Promise<PlatformListPage>
  addListItem?(listId: string, fields: PlatformListFieldWrite[]): Promise<PlatformListItem>
  updateListItem?(listId: string, itemId: string, fields: PlatformListFieldWrite[]): Promise<void>
  /** Hand the platform a message to deliver later; the daemon sees nothing at delivery. */
  scheduleMessage?(channel: string, text: string, postAt: number, thread?: string): Promise<PlatformScheduledMessage>
  /** Search the workspace on behalf of the inbound message the turn is answering. */
  searchPublicMessages?(
    query: string,
    options: PlatformSearchOptions,
    originMsgId: string | undefined
  ): Promise<PlatformSearchResults>
  /** Hand the platform a message to deliver later; the daemon sees nothing at delivery. */
  scheduleMessage?(channel: string, text: string, postAt: number, thread?: string): Promise<PlatformScheduledMessage>
  /** Platform-hosted document pages (Slack Canvas). */
  createCanvas?(title: string, markdown: string, channel?: string): Promise<PlatformCanvas>
  readCanvas?(canvasId: string): Promise<PlatformCanvas>
  updateCanvas?(canvasId: string, edits: PlatformCanvasEdit[]): Promise<void>
  /** Who a canvas or a list reaches: the conversations it is in, and the whole workspace. */
  documentReach?(documentId: string): Promise<PlatformDocumentReach>
  /** Download an auth-gated file (Slack url_private / Telegram file_id) with the
   *  bot credentials; null on failure / over-cap. Backs the `read*File` tools so
   *  the agent can read attachments without ever holding the token. */
  downloadFile(sourceUrl: string, maxBytes?: number): Promise<Buffer | null>
  // Publish bytes with a caption; a definite refusal means nothing was sent, while indeterminate must never retry.
  // Separate sends publish the file first and report a lost caption as a warning on an otherwise successful upload.
  // Honor the platform thread/reply coordinate in anchor, refusing unsupported placement; absent means channel root.
  // Success includes a provider messageId when available, including Slack's share timestamp readback.
  uploadFile?(
    channel: string,
    file: { bytes: Buffer; name: string; mimeType: string },
    comment?: string,
    anchor?: UploadAnchor,
    identity?: SendIdentity
  ): Promise<UploadOutcome>
  // Native batch publication keeps one caption and one target for the entire group.
  uploadFiles?(
    channel: string,
    files: MessageFile[],
    comment?: string,
    anchor?: UploadAnchor,
    identity?: SendIdentity
  ): Promise<UploadOutcome>
  getFileInfo?(fileId: string): Promise<PlatformFileInfo | undefined>
}

/**
 * A tool result that should be handed to the agent as native MCP content blocks
 * (e.g. a viewable image) rather than JSON-stringified text. The bridge detects
 * the `mcpContent` marker and passes the blocks through verbatim.
 */
export interface McpContentResult {
  mcpContent: ({ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string })[]
  /** Preserve a remote MCP tool's semantic error without converting its content. */
  mcpIsError?: boolean
}

/** Per-session binding captured at `session/new`, keyed by the IPC token. */
export interface SessionContext {
  agentId: string
  /** The platform that triggered this session (slack/telegram/…). Trusted — set
   *  by the daemon from the real triggering message, never a tool input. Used to
   *  build the coords for peer-discovery (`listAgents`). */
  platform: string
  /** The exact platform integration that delivered this session. Absent for a
   *  platform-free session; daemon-local universal tools still work there. */
  integrationId?: string
  /** Opaque physical-bot identity captured by the daemon. Platform coordinates
   *  can overlap across bots, so daemon-local session lookups include this scope. */
  transportScope?: string
  /** Whether the trusted source conversation is a direct message. Slack native
   *  thread titles are valid only for app-DM sessions. */
  isDm: boolean
  channel: string
  /** The SESSION's coordinate — session-key lookups and transcript rows read this. It is
   *  NOT a platform thread where the conversation appends (channel-session-mode.md §3.1). */
  thread: string
  /** Where a tool that POSTS defaults to, as of the turn that OPENED this session. The
   *  bridge is registered once per session, so a later turn in another physical thread needs
   *  `deliveryThreadNow()` instead; this is the fallback when no turn is live. */
  deliveryThread: string
  tools: ToolDescriptor[]
  /** Built-in system skills `readSkill` may serve this session (skill-over-mcp.md §4.2), in display order. */
  builtinSkills?: readonly BuiltinMcpSkillName[]
  /**
   * Binds the shared memory tools to THIS trigger's store (#41). Every path that
   * writes memory — an ordinary turn, per-turn distillation, a dream — uses the same
   * tool surface; only this binding differs. Absent ⇒ the agent's live store, written
   * as `tool`, which is the ordinary conversational case.
   */
  memoryBinding?: {
    /** Provenance for the write ledger. Dream adoption's rebase classifies drift by
     *  this, so a distillation-triggered write must still say `distill`. */
    source: MemoryWriteSource
    /** The store to act on: a distillation pins its originating conversation's layer, a dream its staged store. */
    scope?: MemoryScope
    /** Constrain topic filenames beyond the store's own path rules. A dream keeps the
     *  lowercase-kebab shape its proposal format always enforced. */
    topicPattern?: RegExp
    /** The live layer this binding's store is (organization research's shared one, §5.15): its writes are revision-checked entry writes, and checks that depend on it see it. */
    layer?: MemoryLayerChoice
  }
  /** Snapshot of the agent's integrations (id + platform) at session/new. Lets the
   *  platform-neutral `sendMessage` tool route to ANY connected platform,
   *  not just the one that triggered this session. Absent ⇒ fall back to the
   *  current session's own integration (same-platform send only). */
  integrations?: { id: string; platform: string }[]
  /** The agent's display identity (displayName || name), stamped on tool sends so
   *  they match the agent's ordinary replies. The model never supplies this. */
  agentName?: string
  /** The agent's public avatar URL, sibling of {@link agentName}. */
  iconUrl?: string
  /** The delivered message a coordinator's place-tool call acts for: its sender asks, its thread answers (auto-session-mode.md §5.4). */
  forMessage?: NormalizedMessage
}

/** One tool handler in the pre-gateway registry: the trusted session context, the raw
 *  tool args, and the deps slice its domain declares. */
export type ToolHandler<D> = (ctx: SessionContext, args: Record<string, unknown>, deps: D) => Promise<unknown> | unknown
