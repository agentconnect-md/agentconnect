/**
 * The daemon's **Layer-1 platform adapter contract**
 * (integration-plugin-architecture.md §7.1, stage S2).
 *
 * Layer 1 is what a CHAT platform must provide: transport lifecycle, connection
 * identity, and the read/query port core depends on (thread backfill for
 * mid-thread context, authenticated attachment download, the MCP MessageGateway
 * channel/member/profile/DM tools, bot-membership enumeration behind the
 * console's channel triggers). Layer 2 — the per-turn OUTPUT surface (converger
 * + applier + per-turn state) — is a separate contract and deliberately NOT
 * here: `postMessage` and friends stay on the concrete connections until the
 * renderer seam lands.
 *
 * LIFTED, NOT INVENTED. Every member below already exists on all four real
 * connections (`src/{slack,telegram,discord,feishu}/connection.ts`) and on the
 * Collaboration Arena's virtual connections (`evaluation/virtual-connections.ts`),
 * which were a de-facto enumeration of this surface. Declaring both sets against
 * one interface makes the evals a compile-time SECOND IMPLEMENTER: a member that
 * drifts on one side stops compiling on the other (an S2 exit criterion).
 *
 * REQUIRED vs OPTIONAL is the real division of labour, not a convenience:
 * a member is required only where core calls it for EVERY chat platform.
 * Everything core already probes for (`typeof conn.getThreadReplies === 'function'`
 * and friends — the audit catalogued these as duck-typed capability branches) is
 * optional here, so the probe has a typed home instead of an `unknown` cast. The
 * probes themselves collapse into adapter capabilities in a later S2 stage; this
 * PR only publishes the shape they will collapse onto.
 *
 * WHERE THIS LIVES. D1 puts shared contract/manifest TYPES in
 * `@agentconnect.md/protocol`, but that package is the browser-safe wire
 * contract (the web console imports it) and no other host implements this
 * interface — the relay's ingress contract (§8), the CP's provider slot (§9),
 * and the web module (§10) are each different shapes. Only the platform
 * MANIFEST (§5, pure data) is genuinely cross-host, and it goes to protocol when
 * the registry lands. This one is daemon-owned.
 */
import type { NotesSetting, PlaceExternalReason, RdMsgIm, RdMsgPlatformAction } from '@agentconnect.md/protocol'
import type { NormalizedMessage } from '../messages/normalized.js'
import type { ObservedChat } from './observed-channels.js'

/** The human behind one interactive click (button / select / modal submit). Carried
 *  alongside the action so the daemon records WHO changed a session, which a bare
 *  `sessionKey` cannot say. */
export interface InteractionActor {
  userId: string
  /** Only set where the platform reports it on the interaction (Discord does; a Slack
   *  `block_actions` payload carries no bot flag on its `user`). */
  isBot?: boolean
  /** Provider-observed display label. Presentation only — never an identity or auth input. */
  name?: string
  /** The cross-app id a synced platform matches this person to a console account by, where it is not `userId` (Feishu/Lark's union_id). */
  memberId?: string
}

/** A refused chat action, said only to whoever acted; `channel`/`thread` locate its session for a surface that answers by posting. */
export interface ChatRefusal {
  text: string
  channel: string
  thread?: string
}

/** What a reaction on an INBOUND message means (`seen` 👀, `triaging` 🤔); core names the intent and each platform picks its glyph. */
export type PlatformReactionIntent = 'seen' | 'triaging'

/** One conversation as the platform describes it. Members beyond `id` are
 *  optional because no platform reports all of them (`isMpim`/`user` are Slack's;
 *  `isIm` drives DM canonicalization and session classification on every
 *  platform that has direct conversations). */
export interface PlatformChannelInfo {
  id: string
  name?: string
  /** The name is a stand-in its platform expects to better, so the name cache asks again soon instead of holding it. */
  provisional?: boolean
  isIm?: boolean
  isMpim?: boolean
  isPrivate?: boolean
  // Platform-verified open admission/read access for this conversation; never inferred from its name.
  publiclyJoinable?: boolean
  user?: string
  /** Display glyph and tint where the platform gives the conversation one (a Linear team). */
  icon?: string
  color?: string
  /** The conversation's short platform handle and the page it opens there (a Linear team). */
  key?: string
  url?: string
  /** Shared with another organization right now, where the platform declares `sharedConversations` (assistant-mode.md §5.3); null when it is not. */
  externalReason?: PlaceExternalReason | null
  /** The conversation's own topic line and description, where the platform keeps them (assistant-mode.md §5.13). */
  topic?: string
  description?: string
}

/** A conversation in an enumeration (`listChannels` / `listBotChannels`). */
export interface PlatformChannelRef {
  id: string
  name?: string
  spaceId?: string
  space?: string
  isPrivate?: boolean
  isCodeSession?: boolean
  /** Whether the bot is in it, where a listing also names conversations it is not in (Slack's public channels). */
  joined?: boolean
  /** Detected external on a membership listing (assistant-mode.md §5.3); null when the listing found no share. */
  externalReason?: PlaceExternalReason | null
  /** Display glyph and tint where the platform gives the conversation one (a Linear team). */
  icon?: string
  color?: string
  /** The conversation's short platform handle and the page it opens there (a Linear team). */
  key?: string
  url?: string
  /** An archived conversation (wecom-conversation-archive.md §4): readable, never a send target. */
  readOnly?: boolean
  /** A 1:1 conversation rather than a group, where the listing says. */
  direct?: boolean
  /** Who took part, where the listing names them; `outside` is someone outside the organization. */
  participants?: { id: string; isBot?: boolean; outside?: boolean }[]
  /** When it last had a message (ISO 8601), where the listing says. */
  lastActivityAt?: string
}

/** Which archived conversations a listing may include: all of them, or only those one person took part in. */
export type ArchivedConversationScope = 'all' | { participant: string }

/** What a `listChannels` call may ask beyond the bot's own conversations. */
export interface PlatformChannelListOptions {
  signal?: AbortSignal
  /** Include archived conversations, only where the read rule granted this scope. */
  archived?: ArchivedConversationScope
  /** Keep archived conversations to those with a message at or after this time (ISO 8601 or epoch milliseconds). */
  activeSince?: string
}

/** A conversation member — enough to resolve a mention and drop bots. */
export interface PlatformMemberRef {
  id: string
  name?: string
  isBot?: boolean
}

/** A user's public profile. `avatarUrl` is absent on platforms that do not
 *  expose one (Telegram). */
export interface PlatformUserProfile {
  id: string
  name?: string
  realName?: string
  isBot?: boolean
  avatarUrl?: string
  /** The zone the person's profile names, where the platform keeps one; read for every agent's local time. */
  timeZone?: string
  /** The job title the person's profile shows. */
  title?: string
  /** The person's own status line and its emoji, e.g. `On holiday` / `:palm_tree:`. */
  statusText?: string
  statusEmoji?: string
  /** When the status clears, as an ISO-8601 instant; absent when it does not expire. */
  statusExpiresAt?: string
  /** The name is a remark the organization set, not the platform's; kept only where names are kept per bot. */
  remarked?: boolean
  /** The platform reports the account deactivated. */
  deleted?: boolean
}

/** One historical message from a provider thread read (`getThreadReplies`).
 *  `attachments` stays `unknown[]` here: the daemon's `Attachment` is a runtime
 *  model, and Layer 1 only needs the contract to agree on arity/order. */
export interface PlatformThreadMessage {
  sender: string
  /** The sender's display name, where the platform's read carries one. */
  senderName?: string
  senderAvatarUrl?: string
  ts: string
  text: string
  isBot: boolean
  chrome: boolean
  agentAuthorId?: string
  chromeOwnerAgentId?: string
  appId?: string
  attachments: unknown[]
  /** The message's own link, only where the platform can form one; never guessed. */
  link?: string
}

/** Bounded window for a thread read; `readState` reports truncation back to the
 *  caller (the daemon's warm-thread backfill relies on it). */
export interface PlatformThreadWindow {
  oldest?: string
  latest?: string
  throwOnError?: boolean
  readState?: { truncated: boolean }
}

/** One bounded page of channel messages from a provider history read. */
export interface PlatformChannelHistoryMessage {
  /** The message's own id, where the read carries one apart from its time. */
  id?: string
  sender: string
  /** The sender's display name, where the platform's read carries one. */
  senderName?: string
  ts: string
  text: string
  isBot: boolean
  threadTs?: string
  replyCount?: number
  /** The message's own link, only where the platform can form one; never guessed. */
  link?: string
  /** What a message without text was (an image, a file), where the read returns no content for it. */
  kind?: string
  /** The sender is outside the organization, where the read says. */
  outside?: boolean
  /** The first held item's metadata, only on a read that asked `withMedia`: the console's notes source. */
  media?: { size: number; contentType: string; name?: string; durationSeconds?: number }
  /** Every item the read holds bytes for, each by the index the message's text names it with. */
  attachments?: PlatformHistoryAttachment[]
}

/** One held item of a history message: what it is and how large, never its bytes. */
export interface PlatformHistoryAttachment {
  index: number
  kind: string
  size: number
  contentType: string
  name?: string
  durationSeconds?: number
}

/** A held item's bytes with the type and name its holder declared; both are claims, never trusted for rendering. */
export interface PlatformHeldAttachment {
  bytes: Buffer
  contentType: string
  name?: string
}

export interface PlatformChannelHistoryOptions {
  cursor?: string
  limit?: number
  oldest?: string
  latest?: string
  /** List archived media metadata too; only the console's notes source read asks. */
  withMedia?: boolean
}

export interface PlatformChannelHistoryPage {
  messages: PlatformChannelHistoryMessage[]
  hasMore: boolean
  nextCursor?: string
  /** A span the read's source reports it did not keep, as ISO times. */
  gap?: { from: string; to: string }
}

/** One emoji tally on a message (`getReactions`). `users` is present where the platform
 *  reports who reacted and the caller asked for the full list. */
export interface PlatformReactionSummary {
  name: string
  count: number
  users?: string[]
}

/** What `createConversation` was asked to make. `name` present ⇒ a channel; `users` alone ⇒
 *  the 1:1 or group conversation with exactly those people. */
export interface PlatformConversationSpec {
  name?: string
  isPrivate?: boolean
  users?: string[]
}

/** A message accepted for LATER delivery (`scheduleMessage`). `id` is the platform's own
 *  handle for the pending send, kept so a future cancel has something to name. */
export interface PlatformScheduledMessage {
  id: string
  channel: string
  postAt: number
}

/** One pinned link in a conversation. */
export interface PlatformBookmark {
  id: string
  title: string
  link?: string
  emoji?: string
}

/** A column of a structured list, and the shape a value for it must take. `type` is the
 *  provider's own vocabulary (`rich_text`, `user`, `date`, `select`, `number`, `checkbox`,
 *  `phone`), because a written value is keyed BY it and translating would lose the mapping. */
export interface PlatformListColumn {
  id: string
  name?: string
  /** The key a WRITE must use for this column — not necessarily the provider's schema type.
   *  Slack's primary column reads as `text` and is written as `rich_text`, so the two are
   *  normalized here rather than at each call site. */
  type: string
  /** Set when the provider computes this column and no request may set it. */
  readOnly?: boolean
}

/** One row. `fields` maps a column id to whatever the provider stored there. */
export interface PlatformListItem {
  id: string
  fields: Record<string, unknown>
}

/** A page of a list, WITH its columns — an agent cannot write a row without the column ids,
 *  and the provider offers no schema read, so the read carries them. */
export interface PlatformListPage {
  columns: PlatformListColumn[]
  items: PlatformListItem[]
  nextCursor?: string
}

/** Who a hosted document (a canvas or a list) reaches: the conversations it is in, and whether the whole workspace may open it. */
export interface PlatformDocumentReach {
  conversations: string[]
  workspace: boolean
  /** False when the platform said it listed only some of them. */
  complete: boolean
}

/** A value to write into one column, in the provider's type-keyed shape. */
export interface PlatformListFieldWrite {
  columnId: string
  type: string
  value: unknown
}

/** Bounded workspace search (`searchPublicMessages`). `channel` narrows to one conversation. */
export interface PlatformSearchOptions {
  limit?: number
  cursor?: string
  channel?: string
  includeBots?: boolean
  /** Epoch-second bounds, as the provider takes them. */
  before?: number
  after?: number
}

/** One search hit, already flattened out of the provider's own result envelope. */
export interface PlatformSearchHit {
  channel: string
  channelName?: string
  messageTs: string
  threadTs?: string
  text: string
  author?: string
  authorId?: string
  isBot?: boolean
  permalink?: string
}

export interface PlatformSearchResults {
  messages: PlatformSearchHit[]
  nextCursor?: string
}

/** A platform-hosted rich-text document page (Slack Canvas). `markdown` is present only on
 *  a read that could actually retrieve the body; `sections` are the addressable anchors an
 *  edit targets. */
export interface PlatformCanvas {
  id: string
  title?: string
  url?: string
  markdown?: string
  sections?: { id: string }[]
}

/** One edit against a {@link PlatformCanvas}. `replace` with no anchor rewrites the whole
 *  document; the anchored operations need a `sectionId` from a prior read. */
export interface PlatformCanvasEdit {
  operation: 'replace' | 'insert_at_start' | 'insert_at_end' | 'insert_before' | 'insert_after' | 'delete'
  sectionId?: string
  markdown?: string
}

/** One open task on a channel's Work page (assistant-mode.md §5.19): only what the channel was already told. */
export interface WorkPageTask {
  kind: 'task' | 'follow-up' | 'approved proposal'
  status: 'running' | 'idle' | 'waiting' | 'next'
  /** A follow-up's next check, while one is scheduled. */
  nextCheck?: number
  title: string
  /** The thread it was asked or last discussed in. */
  thread?: string
  /** Its own page in the console. */
  consoleUrl?: string
}

/** One scheduled task that posts into the channel. */
export interface WorkPageSchedule {
  label: string
  /** Its next run on its own clock, as its anchor writes the time; absent when none is due. */
  nextRun?: string
  /** The thread of its latest anchor. */
  thread?: string
}

/** A channel's Work page as core composes it; the platform renders and attaches it. */
export interface WorkPage {
  /** The agent's name as people see it, which the page's title carries. */
  agentName: string
  /** The agent is paused: no task runs and no follow-up is checked until it is resumed. */
  paused?: boolean
  tasks: WorkPageTask[]
  schedules: WorkPageSchedule[]
  /** Tasks past the page's limit, counted. */
  more?: number
  /** The agent's console page. */
  consoleUrl?: string
  updatedAt: number
}

/** A page the platform keeps, by the ids it returned. */
export interface WorkPageRef {
  canvasId: string
  bookmarkId?: string
}

/** How a write settled: kept, not kept in this conversation, or removed by a person. */
export type WorkPageResult = ({ state: 'live' } & WorkPageRef) | { state: 'skipped' } | { state: 'deleted' }

/**
 * The Layer-1 contract every chat-platform connection satisfies.
 *
 * `start`/`stop` are the transport lifecycle the connection registry drives.
 * The read port is what core calls; the optional facets are what core probes
 * for. Identity fields are declared as optional properties rather than an
 * `identity()` method because that is how the connections already carry them
 * (Slack resolves `botUserId` from `auth.test` at start; Telegram/Discord/Feishu
 * carry a `workspaceUrl`); folding them into one accessor is a change of shape,
 * not of contract, and belongs with the registry.
 */
export interface PlatformConnection {
  /** Resolve provider-owned conversation coordinates before admission, for either ingress transport. */
  prepareInboundMessage?(msg: NormalizedMessage): Promise<void>
  // ── 1. transport lifecycle ──
  start(): Promise<void>
  stop(): Promise<void>

  // ── identity (carried as fields today; see the note above) ──
  // Only the members that are PUBLIC on every connection appear here. The
  // provider app id is deliberately absent: Slack keeps it private and Feishu
  // exposes it, so it is per-platform state, not shared identity — the manifest
  // (§5 `credentialShape`/`identityScope`) is where that difference belongs.
  readonly botUserId?: string
  /** The bot writes only the answer to a message, as in mail: nothing is posted on its own. */
  readonly answersOnly?: boolean
  /** The name the platform shows for this bot, where a mention reads as that name; learned from traffic. */
  readonly selfName?: string
  readonly botId?: string
  readonly workspaceUrl?: string
  /** Durable tenant id for session/audience classification (Slack's team id).
   *  Absent on platforms with no tenant of their own. */
  workspaceId?(): string | undefined

  // ── 3. read / query port (the MessageGateway surface) ──
  /** A person's id here is unique only inside the bot's own organization, so a name learned for one is kept for this bot alone; absent ⇒ unique across organizations. */
  readonly personIdsPerOrganization?: boolean
  getChannelInfo(channel: string, opts?: { thread?: string; signal?: AbortSignal }): Promise<PlatformChannelInfo>
  listMembers(channel: string): Promise<PlatformMemberRef[]>
  listChannels(options?: PlatformChannelListOptions): Promise<PlatformChannelRef[]>
  getUserProfile(user: string): Promise<PlatformUserProfile>
  /** The person with this work email, or undefined when none; offered where the platform declares `userEmailLookup`. */
  lookupUserByEmail?(email: string): Promise<PlatformUserProfile | undefined>
  /** Fetch an attachment with the connection's own credential, bounded by
   *  `maxBytes`. `null` = unavailable/oversized, never a throw. */
  downloadFile(ref: string, maxBytes?: number): Promise<Buffer | null>

  // ── optional facets: what core PROBES for today ──
  /** Fetch one provider-paginated page of channel messages. */
  getChannelHistory?(channel: string, options?: PlatformChannelHistoryOptions): Promise<PlatformChannelHistoryPage>
  /** One held item of an archived message, item 0 unless `index` names another, of at most `maxBytes`; rejects when none is held. */
  getArchivedMedia?(
    channel: string,
    messageId: string,
    index?: number,
    maxBytes?: number
  ): Promise<PlatformHeldAttachment>
  /** Whether `channel` names an archived conversation, from the id alone: readable as a private one, never posted to. */
  isArchivedConversation?(channel: string): boolean
  /** An archived conversation's name for its notes (notes.md §5); the notes run's alone, never an agent tool. */
  nameArchivedConversation?(ref: PlatformChannelRef): Promise<string | undefined>
  /** The span of archived messages the archive last reported it did not keep, if any. */
  archiveGap?(): { from: string; to: string } | undefined
  /** The Notes setting of the archive this connection serves (notes.md §6); undefined while it serves none. */
  notesSetting?(): NotesSetting | undefined
  /** Provider thread history — backs mid-thread context recovery; absent ⇒ observed-only transcript rows. */
  getThreadReplies?(
    channel: string,
    thread: string,
    maxMessages?: number,
    window?: PlatformThreadWindow
  ): Promise<PlatformThreadMessage[]>
  /** A thread is named by its first message's id, which `getThreadReplies` returns first as `ts`; a reply's id names no thread. */
  readonly threadsNamedByRoot?: boolean
  /** Open (or resolve) the 1:1 conversation with `user`; the MCP `toUser` form. */
  openDirectMessage?(user: string): Promise<string>
  /** Every current member, all pages; only this port, not the capped `listMembers`, may back `authoritativeMembers`. */
  listMemberIds?(channel: string): Promise<string[]>
  /** Whether a person is a full member of this bot's workspace, not a guest or an outsider; backs `workspaceMembers`, false when unsure. */
  isFullMember?(user: string): Promise<boolean>
  /** Why a conversation holds a guest or a person from outside now, null when the platform says it holds none; rejects when it cannot say. Backs `outsideMembers`. */
  outsideMemberReason?(channel: string): Promise<PlaceExternalReason | null>
  /** Why one person is a guest or from outside, null for a full member of the organization; rejects when the platform cannot say. Backs `outsideMembers`. */
  outsidePersonReason?(user: string): Promise<PlaceExternalReason | null>
  /** AUTHORITATIVE bot membership, when the platform can enumerate it
   *  (`membershipEnumeration: 'authoritative'`). `null` ⇒ not answerable now. */
  listBotChannels?(): Promise<PlatformChannelRef[] | null>
  /** The id of the one channel `listChannels` names `channel`; undefined for an id or a name it cannot pin to one channel. */
  resolveChannelName?(channel: string): Promise<string | undefined>
  /** Leave one conversation (`leaveGranularity: 'conversation'`). */
  leaveChannel?(channel: string): Promise<void>
  /** Leave the enclosing space/guild (`leaveGranularity: 'space'` — Discord). */
  leaveSpace?(space: string): Promise<void>
  /** The named space a conversation sits in (a Teams channel's team), for a platform with no observed-channels strategy; undefined while unknown. */
  spaceOf?(channel: string): Promise<{ id: string; name: string } | undefined>
  /** Delete a message the daemon posted (chrome cleanup). */
  deleteMessage?(channel: string, ts: string): Promise<boolean>
  /** React to an inbound message — the turn-start acknowledgement, placed before the
   *  agent has anything to say. Best-effort chrome that never throws into dispatch: a
   *  platform with no reactions omits the member, and an installation missing the
   *  permission simply shows nothing.
   *
   *  `container` is the message's NATIVE container (`nativeMessageCoordinates`), not the
   *  normalized `channel`: only the native pair addresses a Discord message inside a
   *  thread, whose normalized channel is the parent. */
  react?(container: string, messageId: string, intent: PlatformReactionIntent): Promise<void>
  /** Take back this bot's reaction for `intent` on an inbound message, as `triaging` ends with its turn (auto-session-mode.md §4.4); best-effort, never throws. */
  unreact?(container: string, messageId: string, intent: PlatformReactionIntent): Promise<void>
  /** Place an ARBITRARY reaction, for the agent-callable tool rather than turn chrome.
   *
   *  Distinct from {@link react} on purpose: that one takes an INTENT because core names it
   *  and the module owns the glyph. Here the glyph comes from the model, which already knows
   *  which platform it is speaking on, so `emoji` is the platform's own token (Slack's
   *  shortcode without colons) and no core-side vocabulary exists to translate. */
  addReaction?(channel: string, messageTs: string, emoji: string): Promise<void>
  /** The reactions already on one message. */
  getReactions?(channel: string, messageTs: string): Promise<PlatformReactionSummary[]>
  /** Create a channel, or open the direct conversation with a set of users. */
  createConversation?(spec: PlatformConversationSpec): Promise<PlatformChannelInfo>
  /** The links pinned in a conversation. */
  listBookmarks?(channel: string): Promise<PlatformBookmark[]>
  /** Pin a link in a conversation. */
  addBookmark?(channel: string, spec: { title: string; link: string; emoji?: string }): Promise<PlatformBookmark>
  /** Unpin one, by the id a read returned. */
  removeBookmark?(channel: string, bookmarkId: string): Promise<void>
  /** One page of a structured list, with the columns needed to write to it. */
  readList?(listId: string, options?: { cursor?: string; limit?: number }): Promise<PlatformListPage>
  /** Append a row. */
  addListItem?(listId: string, fields: PlatformListFieldWrite[]): Promise<PlatformListItem>
  /** Change fields on an existing row. */
  updateListItem?(listId: string, itemId: string, fields: PlatformListFieldWrite[]): Promise<void>
  /** Park the ephemeral search credential that arrived with one inbound message, for the
   *  HTTP arm where the RELAY saw the event and this connection did not. Core hands over the
   *  message id and the opaque token and keeps neither: the credential lives only in the
   *  adapter, because the normalized message is persisted and replayed. */
  rememberInboundSearchToken?(msgId: string, token: string): void
  /** Search the workspace. `originMsgId` names the inbound message the turn is answering,
   *  which some platforms require as the proof that a user action triggered the search. */
  searchPublicMessages?(
    query: string,
    options: PlatformSearchOptions,
    originMsgId: string | undefined
  ): Promise<PlatformSearchResults>
  /** Hand the platform a message to deliver at `postAt` (epoch seconds). The daemon is not
   *  involved in the eventual delivery, so nothing anchors a session to it. */
  scheduleMessage?(channel: string, text: string, postAt: number, thread?: string): Promise<PlatformScheduledMessage>
  /** Create a platform-hosted document page; `channel` tabs it into a conversation. */
  createCanvas?(title: string, markdown: string, channel?: string): Promise<PlatformCanvas>
  /** Read one back. A platform whose API exposes no body read returns the metadata it has. */
  readCanvas?(canvasId: string): Promise<PlatformCanvas>
  /** Apply edits to one. */
  updateCanvas?(canvasId: string, edits: PlatformCanvasEdit[]): Promise<void>
  /** Who a canvas or a list reaches, so a write to it is judged by the conversations it is in. */
  documentReach?(documentId: string): Promise<PlatformDocumentReach>
  /** Write a channel's read-only Work page (assistant-mode.md §5.19), in place when `stored` names one. */
  putWorkPage?(channel: string, page: WorkPage, stored?: WorkPageRef): Promise<WorkPageResult>
  /** Take a Work page down, best effort. */
  removeWorkPage?(channel: string, stored: WorkPageRef): Promise<void>
}

/** §7.4 relay-ingress strategy: how one platform notes a relay-delivered `im` before core's gates and shapes it once they pass. */
export interface RelayIngressStrategy {
  /** Runs before the channel record: may place the message anew (channel, thread, kind, text) and refuse it; `retry` has the relay answer for a redelivery, `rejected` refuses it for good, `settled` ⇒ done with here: acked as an admission, with no record and no turn. */
  admit?(msg: RdMsgIm, normalized: NormalizedMessage): Promise<'admit' | 'rejected' | 'retry' | 'settled'>
  /** Note what the delivery says about its conversation before any gate, so a message the gate drops still leaves a reply target for its notice. */
  observe?(msg: RdMsgIm, normalized: NormalizedMessage): void
  /** Shape the delivery: `settled` ⇒ answered by the platform, no turn; `admitted` ⇒ taken durably by the platform, no turn, acked as an admission; `refused` ⇒ unrecorded, so redelivered. */
  prepare(
    msg: RdMsgIm,
    normalized: NormalizedMessage,
    trace: { stage: string }
  ): Promise<'dispatch' | 'settled' | 'admitted' | 'refused'>
  /** Runs once, inside dispatch's durable admission fence, on first admission; rejecting refuses the delivery. */
  onAdmitted?(msg: RdMsgIm, normalized: NormalizedMessage, busy: boolean, steered: boolean): Promise<void>
  /** Refuse rather than run best-effort when the durable row cannot be written, for a hook that dedups on that row. */
  requireDurable?: boolean
  /** Permanent receipt id minted with the admission row in one transaction; its prior existence makes a duplicate. A relay control command is minted one before it runs, so a redelivery re-runs nothing. */
  receiptId?(normalized: NormalizedMessage): string
}

/** What one relayed click on an approval or question card answers, positions and tokens as the card carried them; core re-derives every answer from the card's own params. */
export type ChatCardAnswer =
  | { kind: 'approval'; requestId: string; option: number }
  | { kind: 'choice'; requestId: string; token: string | null }
  | { kind: 'submit'; requestId: string; values: Record<string, string | readonly string[]> }
  | { kind: 'capabilityDecline'; cardId: string; generation: number }
  | { kind: 'draft'; draftId: string; optionId: 'approve' | 'discard' }

/** One relayed card click as its platform decoded it: the answer, the card's own message id, and who clicked. */
export interface ChatCardClick {
  answer: ChatCardAnswer
  /** The card's message id as the click reports it, adopted by a click that beats its post's return. */
  ts?: string
  actor?: InteractionActor
}

/** §7.4 relayed card clicks: decode a `platform_action` into a card answer, and wrap what only the clicker is told for the ack. */
export interface RelayCardClicks {
  /** Null for a payload that is no card click of this platform's. */
  decode(msg: RdMsgPlatformAction): ChatCardClick | null
  /** The ack's `response` carrying a refusal the relay shows only the clicker. */
  response(privateText: string): unknown
  /** For a platform whose click names its actor unverified: the click with `actor.isBot` settled, true for anyone it cannot vouch for. */
  verifyActor?(click: ChatCardClick, msg: RdMsgPlatformAction, conn: unknown): Promise<ChatCardClick>
}

/** §5.3 relayed member joins: people added to a conversation, each looked up for a guest or another organization. */
export interface RelayMemberJoins {
  /** The join a payload carries, its lookups not yet run; null for a payload that is no member join of this platform's. */
  decode(msg: RdMsgPlatformAction): MemberJoin | null
}

/** One relayed member join: the places it made external and why, looked up only when asked. */
export interface MemberJoin {
  reasons(): Promise<{ channel: string; reason: PlaceExternalReason }[]>
}

/** §7.4 relayed installs: the bot itself added to a conversation, which core welcomes once (a chat app store's first-run message). */
export interface RelayBotAdds {
  /** The install a payload carries; null for a payload that is no install of this platform's. */
  decode(msg: RdMsgPlatformAction): BotAdded | null
}

/** One relayed install: where it happened, and how to post core's welcome there. */
export interface BotAdded {
  channel: string
  isDm: boolean
  /** Posts the welcome; where the post roots a thread, answers its ID, which is also the thread key a reply to it carries. */
  post(welcome: Welcome): Promise<string | undefined>
  /** The conversations the install put the bot in, which core reports as observed rows before any message; absent ⇒ none. */
  places?(): Promise<ObservedChat[]>
}

/** Relayed answers to a file the bot offered (a 1:1 file consent card), which the platform settles on its own connection. */
export interface RelayFileConsents {
  /** The answer a payload carries, not yet settled; null for a payload that is no file consent of this platform's. */
  decode(msg: RdMsgPlatformAction): { settle(): Promise<void> } | null
}

/** Core's welcome, which the platform renders: what the bot does, how to use it here, whether it is enabled here, and where to go next. */
export interface Welcome {
  title: string
  lines: string[]
  links: { title: string; url: string }[]
}

/** The host lookup a thread strategy places a reply with: the thread a recorded message id was filed under. */
export interface ThreadingHost {
  threadForMessage(transcriptChannel: string, messageId: string): Promise<string | undefined>
}

/** One platform's daemon module: the per-platform (not per-connection) members core looks up by platform id. */
export interface DaemonPlatformModule {
  readonly platformId: string
  /** Absent ⇒ the shared relay `im` path, byte for byte. */
  readonly relayIngress?: RelayIngressStrategy
  /** The id a synced organization matches this platform's chat member to a console account by; undefined refuses the action. Absent ⇒ the actor's `userId`. */
  chatMemberKey?(actor: InteractionActor): string | undefined
  /** True where the module admits each sender by a setting of its own, so an agent's chat access does not govern its messages (resource-visibility.md §14.11). */
  readonly admitsSendersItself?: boolean
  /** The console user a chat member is, where the platform's own identity names one; rejects when it cannot be asked. Absent ⇒ the Control Plane's linked-account mapping. */
  consoleUserOf?(agentId: string, memberId: string): Promise<string | undefined>
  /** Set `msg.thread` in place before the channel record; absent ⇒ the thread normalize set stands. */
  canonicalizeThread?(host: ThreadingHost, msg: NormalizedMessage, transcriptChannel: string): Promise<void>
  /** Clicks on this platform's approval and question cards that arrive as relayed `platform_action`s; absent ⇒ none do. */
  readonly cardClicks?: RelayCardClicks
  /** People added to a conversation, arriving as relayed `platform_action`s; absent ⇒ none do. */
  readonly memberJoins?: RelayMemberJoins
  /** The bot's own installs, arriving as relayed `platform_action`s; absent ⇒ none do. */
  readonly botAdds?: RelayBotAdds
  /** Answers to files the bot offered, arriving as relayed `platform_action`s and settled after the ack; absent ⇒ none do. */
  readonly fileConsents?: RelayFileConsents
  /** Features this module adds to the daemon's registration, which the CP reads before sending it this platform's integrations; absent ⇒ none. */
  readonly registrationFeatures?: readonly string[]
}
