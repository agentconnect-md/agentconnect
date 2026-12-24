// One WeCom smart bot's daemon connection: the long connection, inbound hand-off, stream replies and proactive sends.
import { createHash, randomUUID } from 'node:crypto'
import {
  normalizeWeComMessage,
  weComDmChannel,
  type WeComInboundMessage,
  type WeComMediaRef
} from '@agentconnect.md/message'
import type {
  IntegrationAppStatus,
  IntegrationArchiveStatus,
  IntegrationWeComApp,
  IntegrationWeComArchive,
  NotesSetting
} from '@agentconnect.md/protocol'
import type { LoadedAgent } from '../../agents/load-agents.js'
import type { Logger } from '../../log.js'
import type { NormalizedMessage } from '../../messages/normalized.js'
import { splitMarkdownByBytes } from '../../messages/split-markdown-bytes.js'
import { within } from '../../messages/time-zone.js'
import type {
  InteractionActor,
  PlatformChannelHistoryOptions,
  PlatformChannelHistoryPage,
  PlatformChannelInfo,
  PlatformChannelListOptions,
  PlatformChannelRef,
  PlatformConnection,
  PlatformMemberRef,
  PlatformUserProfile
} from '../contract.js'
import type { UploadAnchor, UploadOutcome } from '../../mcp/ops/context.js'
import { platformIntegrationConfig } from '../integration-config.js'
import { WECOM_ATTACHMENT_TOOL } from './attachments.js'
import { WeComAppClient, weComAppFailure, type WeComAppClientDeps } from './app.js'
import {
  archiveCheckFailure,
  isArchiveChannel,
  WeComArchiveClient,
  type ArchiveClientDeps,
  type ArchivedMedia
} from './archive.js'
import {
  WECOM_EVENT_CALLBACK,
  WECOM_MSG_CALLBACK,
  WeComClient,
  WeComRequestError,
  WeComTransportError,
  type WeComCallback,
  type WeComClientTiming,
  type WeComSocket
} from './client.js'
import {
  correctWeComAttachment,
  downloadWeComMedia,
  uploadWeComMedia,
  weComMediaType,
  WECOM_MEDIA_MIN_BYTES,
  WECOM_MEDIA_URL_TTL_MS,
  type WeComDownloaded,
  type WeComMediaPort
} from './media.js'
import { weComApprovalRequest, weComApprovalStaleCard } from './approval-card.js'
import { weComCardTap, type WeComApprovalTap } from './elicit-card.js'
import { WECOM_DM_THREAD, WECOM_GROUP_THREAD } from './module.js'
import { WeComRateLimited, WeComSendBudget } from './rate-limit.js'

export interface WeComConnectionGroup {
  botId: string
  secret: string
  integrations: { agentId: string; integrationId: string }[]
  /** The conversation archive's server and token, set on the bot and so the same for every integration of it. */
  archive?: IntegrationWeComArchive
  /** The bot's app credential, which names people the bot only sees by id. */
  app?: IntegrationWeComApp
}

/** A changed Secret or BotID is a new key, so it connects at once instead of waiting out a kick cooldown. */
export function weComConnKey(group: Pick<WeComConnectionGroup, 'botId' | 'secret'>): string {
  return createHash('sha256')
    .update(JSON.stringify([group.botId, group.secret]))
    .digest('hex')
}

// One connection per bot: a second subscribe of the same bot evicts the first (official doc, path 101463).
export function consolidateWeCom(agents: LoadedAgent[]): Map<string, WeComConnectionGroup> {
  const groups = new Map<string, WeComConnectionGroup>()
  for (const agent of agents)
    for (const integration of agent.integrations) {
      const config = platformIntegrationConfig('wecom', integration)
      if (!config) continue
      const key = weComConnKey(config)
      const group: WeComConnectionGroup = groups.get(key) ?? {
        botId: config.botId,
        secret: config.secret,
        integrations: []
      }
      group.integrations.push({ agentId: agent.id, integrationId: integration.id })
      // The archive is not part of the key: setting it must not redial the long connection, which WeCom would take as a takeover.
      if (config.archive && !group.archive) group.archive = config.archive
      if (config.app && !group.app) group.app = config.app
      groups.set(key, group)
    }
  return groups
}

/** Markdown and stream content are capped at 20,480 bytes (official doc, path 101463). */
export const WECOM_MARKDOWN_MAX_BYTES = 20_480
// Replies are allowed for 24 hours after a callback (official doc); an hour of margin keeps a long turn clear of the edge.
const REPLY_WINDOW_MS = 23 * 60 * 60 * 1000
// Conservative kick cooldown: the doc says only that a kicked client must not loop, so the reconciler waits 60 s, doubling to 30 min.
export const WECOM_KICK_COOLDOWN_BASE_MS = 60_000
export const WECOM_KICK_COOLDOWN_MAX_MS = 30 * 60_000
// A redialed connection that holds the bot for twice the cap starts its cooldown from the base again.
const KICK_RESET_AFTER_MS = 2 * WECOM_KICK_COOLDOWN_MAX_MS
const SEEN_LIMIT = 2_000
const REPLY_LIMIT = 2_000
const MEDIA_LIMIT = 2_000
const MEMBERS_PER_CHANNEL = 200
// A group with no name reads as its people: this many of them, and only accounts short and plain enough to read.
const GROUP_LABEL_PEOPLE = 3
const PLAIN_ACCOUNT = /^[A-Za-z0-9][A-Za-z0-9_.@-]{0,19}$/
// A group's or a person's name is worked out at most this often; only a group's first lookup is waited on, this long at most.
export const WECOM_GROUP_NAME_TTL_MS = 10 * 60_000
const GROUP_NAME_WAIT_MS = 2_000
const NAMES_LIMIT = 2_000
const DEFAULT_MAX_ATTACHMENT_BYTES = 8 * 1024 * 1024
// Conservative choice: received bytes are held in memory, at most 64 MiB per bot and for 24 hours, then read as unavailable.
const HELD_MAX_BYTES = 64 * 1024 * 1024
const HELD_TTL_MS = 24 * 60 * 60_000
const UPLOAD_BUDGET_KEY = 'uploads'
// WeCom takes a card update only within 5 s of the tap (official doc, path 101463); half a second is kept as margin.
export const WECOM_CARD_UPDATE_WINDOW_MS = 4_500
const TAP_LIMIT = 500
const CLOSED_CARD_LIMIT = 2_000
const QUESTION_TAG_LIMIT = 500
const IMAGE_UNAVAILABLE = '[WeCom image unavailable: it could not be downloaded when it arrived.]'
// The archive server's status is asked again at this interval while the fields are set, as the integration's health.
export const WECOM_ARCHIVE_STATUS_INTERVAL_MS = 10 * 60_000
export const WECOM_ARCHIVE_STATUS_RETRY_MS = 60_000
const ARCHIVED_SEEN_LIMIT = 2_000
const ARCHIVED_READ_ONLY =
  'wecom: that is an archived conversation, which is read-only: nothing is ever sent there. Nothing was sent.'

/** A callback a turn may answer under its `req_id`; held by the connection, never put in the message. */
export interface WeComReplyHandle {
  reqId: string
  generation: number
  channel: string
  receivedAt: number
}

/** One part of a proactive send; `error` names why it, and every part after it, was not sent; `reqId` is the frame it went out in. */
export interface WeComSentPart {
  text: string
  error?: unknown
  reqId?: string
}

/** The sends a turn makes through the connection it leased. */
export interface WeComReplyPort {
  /** The callback this message arrived on, once per message and only inside the reply window; later claims get nothing. */
  claimReply(msgId: string): WeComReplyHandle | undefined
  /** Whether an optional stream refresh fits the conversation's send budget now. */
  refreshFits(channel: string): boolean
  /** Push stream content under the callback's `req_id`; `optional` refreshes skip the budget wait. */
  respondStream(
    handle: WeComReplyHandle,
    stream: { id: string; content: string; finish: boolean },
    optional?: boolean
  ): Promise<void>
  /** Proactive Markdown in parts within the byte cap, one at a time; a refused part leaves the rest unsent. */
  sendMarkdown(channel: string, text: string): Promise<WeComSentPart[]>
}

/** The question card calls the elicitation facet makes through the connection a turn leased. */
export interface WeComQuestionPort {
  /** Send a template card proactively; false when WeCom refused it or it could not go out. */
  sendQuestionCard(channel: string, card: Record<string, unknown>): Promise<boolean>
  /** Replace a settled card under its latest tap's `req_id`; false when no tap is inside WeCom's window or the update failed. */
  closeQuestionCard(taskId: string, channel: string, card: Record<string, unknown>): Promise<boolean>
  /** A numbered text card's tag is live: a quote carrying it in `channel` reads as a reply to it. */
  noteQuestionTag(channel: string, tag: string): void
  retireQuestionTag(tag: string): void
  sendText(channel: string, text: string): Promise<boolean>
}

// A chatid or userid is opaque (a userid may be encrypted), so an address is checked by shape only: no space, colon or control character.
const WECOM_ID = /^[^\s:\p{Cc}]{1,256}$/u

/** Whether `channel` is a WeCom conversation address: a group's chatid, or `dm:` and a member's userid. */
export function isWeComAddress(channel: string): boolean {
  return WECOM_ID.test(channel.startsWith('dm:') ? channel.slice(3) : channel)
}

/** Where a proactive send addresses a conversation: a direct chat by its member's userid, a group by its chatid; an archived conversation is never one. */
export function weComSendTarget(channel: string): { chatid: string; chat_type: 1 | 2 } {
  if (isArchiveChannel(channel)) throw new Error(ARCHIVED_READ_ONLY)
  return channel.startsWith('dm:') ? { chatid: channel.slice(3), chat_type: 1 } : { chatid: channel, chat_type: 2 }
}

/** One archive status check, as the reconciler forwards it with the integrations the connection serves. */
export type WeComArchiveStatusReport = Omit<IntegrationArchiveStatus, 'integrationIds'>
/** One app credential check, as the reconciler forwards it with the integrations the connection serves. */
export type WeComAppStatusReport = Omit<IntegrationAppStatus, 'integrationIds'>

export interface WeComConnectionDeps {
  onMessage(msg: NormalizedMessage): void
  /** Another connection took the bot over; the reconciler may redial at `redialAt`, never sooner. */
  onKicked?(redialAt: number): void
  log: Logger
  url?: string
  createSocket?(url: string): WeComSocket
  timing?: Partial<WeComClientTiming>
  now?(): number
  /** A test seam for media downloads; production uses the guarded fetch in `media.ts`. */
  fetchImpl?: typeof fetch
  /** The cap a received attachment is fetched under at receipt; the daemon's default attachment limit when unset. */
  maxAttachmentBytes?: number
  /** A tap on a question card; a refusal for the tapper comes back, which WeCom has nowhere private to show. */
  onElicitChoice?(a: {
    requestId: string
    token: string | null
    ts?: string
    actor?: InteractionActor
  }): Promise<string | undefined>
  /** A member opened the bot's direct chat; the welcome text comes back, or nothing when none is due. */
  onEnterChat?(userId: string): Promise<string | undefined>
  /** The welcome went out, so core records it as the chat's first message. */
  onWelcomeSent?(userId: string, text: string): Promise<void>
  /** A tap on an approval card, by option position; a refusal for the tapper comes back, which the connection posts in the card's conversation. */
  onPermissionChoice?(a: {
    requestId: string
    option: number
    ts?: string
    actor?: InteractionActor
  }): Promise<string | undefined>
  /** The archive server's status, asked when the fields arrive or change and then at an interval; false when it could not be forwarded. */
  onArchiveStatus?(report: WeComArchiveStatusReport): boolean
  /** A test seam for the archive client's requests and egress policy. */
  archiveClient?: ArchiveClientDeps
  /** Whether the app credential gets a token, checked when it arrives or changes; false when it could not be forwarded. */
  onAppStatus?(report: WeComAppStatusReport): boolean
  /** A test seam for the app client's requests. */
  appClient?: WeComAppClientDeps
  /** The people recorded starting a session in a conversation, since the set seen here does not outlive the process. */
  knownSenders?(channel: string): Promise<string[]>
}

type GroupName = { name?: string; provisional?: true }

/** The people a nameless group's label shows: its first three plain accounts. */
function labelAccounts(ids: readonly string[]): string[] {
  return ids.filter((id) => PLAIN_ACCOUNT.test(id)).slice(0, GROUP_LABEL_PEOPLE)
}

/** A nameless group's label: up to three people, each by the name given for them or else their plain account, with an ellipsis when anyone is left out or the list may be partial. */
export function weComPeopleLabel(
  ids: readonly string[],
  complete: boolean,
  names: ReadonlyMap<string, string> = new Map()
): string | undefined {
  const shown = labelAccounts(ids)
  if (shown.length === 0) return undefined
  return `${shown.map((id) => names.get(id) ?? id).join('、')}${complete && shown.length === ids.length ? '' : '…'}`
}

interface CardTap {
  reqId: string
  generation: number
  at: number
}

type HeldMediaRef = WeComMediaRef & { receivedAt: number }

export class WeComConnection implements PlatformConnection, WeComReplyPort, WeComMediaPort, WeComQuestionPort {
  readonly botUserId: string
  // Each organization chooses its own account ids, so two can use the same one.
  readonly personIdsPerOrganization = true
  private readonly client: WeComClient
  private readonly budget: WeComSendBudget
  private readonly uploads: WeComSendBudget
  private readonly seen = new Set<string>()
  private readonly replies = new Map<string, WeComReplyHandle & { claimed: boolean }>()
  // Reference → download material until its bytes are held or its URL expires; the URLs and keys never leave this map.
  private readonly media = new Map<string, HeldMediaRef>()
  private readonly held = new Map<string, { bytes: Buffer; at: number }>()
  private heldBytes = 0
  private readonly fetching = new Map<string, Promise<WeComDownloaded | null>>()
  // A message with attachments waits for its downloads; later messages in its conversation wait behind it to keep their order.
  private readonly receipts = new Map<string, Promise<void>>()
  private readonly abort = new AbortController()
  private readonly channels = new Map<string, { isIm: boolean }>()
  private readonly members = new Map<string, Set<string>>()
  // Each group's name as last worked out, shared by every caller until it is due again; `last` stands in while a new one is on its way.
  private readonly groupNames = new Map<
    string,
    { at: number; name: Promise<GroupName>; settled?: GroupName; last?: GroupName }
  >()
  // Each person's name as the archive or the app last gave it, until it is due again; an ask that failed is not kept.
  private readonly personNames = new Map<string, { at: number; name: Promise<string | undefined> }>()
  private readonly sendChains = new Map<string, Promise<unknown>>()
  // A question or approval card's latest tap, whose req_id an update must go out under.
  private readonly taps = new Map<string, CardTap>()
  // A settled card's replacement, sent under any later tap so a card that could not be closed in time closes then.
  private readonly closedCards = new Map<string, { channel: string; card: Record<string, unknown> }>()
  // Live numbered text cards by tag, with the conversation each was asked in.
  private readonly questionTags = new Map<string, string>()
  // Members asked about on this connection, so a redelivered or repeated enter_chat is not asked again before core records it.
  private readonly welcomed = new Set<string>()
  // Approval cards this connection sent, by task id, with their conversation.
  private readonly approvalChannels = new Map<string, string>()
  // Approval cards whose refusal was already said, since it is public here.
  private readonly refusedCards = new Set<string>()
  private archive?: WeComArchiveClient
  private archiveTimer?: ReturnType<typeof setTimeout>
  private app?: WeComAppClient
  private appTimer?: ReturnType<typeof setTimeout>
  // Archived conversations a listing named, so a later lookup can say whether one is direct.
  private readonly archivedSeen = new Map<string, { direct: boolean }>()
  // The span the archive's last status said it did not keep.
  private gap: { from: string; to: string } | undefined
  // The archive's Notes setting, applied without touching the client.
  private notes: NotesSetting | undefined
  /** Present only while the archive's two fields are set, so core's port probe answers for this connection's configuration. */
  getChannelHistory?: (channel: string, options?: PlatformChannelHistoryOptions) => Promise<PlatformChannelHistoryPage>
  getArchivedMedia?: (channel: string, messageId: string, index?: number, maxBytes?: number) => Promise<ArchivedMedia>
  private stopped = false
  private kicks = 0
  private heldSince = 0
  private redialAt?: number

  constructor(
    readonly group: WeComConnectionGroup,
    private readonly deps: WeComConnectionDeps
  ) {
    this.botUserId = group.botId
    const now = deps.now ?? Date.now
    this.budget = new WeComSendBudget(now)
    this.uploads = new WeComSendBudget(now)
    this.client = new WeComClient({
      botId: group.botId,
      secret: group.secret,
      ...(deps.url ? { url: deps.url } : {}),
      ...(deps.createSocket ? { createSocket: deps.createSocket } : {}),
      ...(deps.timing ? { timing: deps.timing } : {}),
      onCallback: (callback) => this.onCallback(callback),
      onKicked: () => this.onKicked('another connection subscribed this bot, so this one stays down'),
      log: deps.log
    })
    this.setArchive(group.archive)
    this.setApp(group.app)
  }

  /** Apply the app credential, true when it changed: a new one is checked at once and drops the names worked out before it. */
  setApp(app: IntegrationWeComApp | undefined): boolean {
    if (app ? this.app?.serves(app) : !this.app) return false
    if (this.appTimer) clearTimeout(this.appTimer)
    this.appTimer = undefined
    this.groupNames.clear()
    this.personNames.clear()
    this.app = app ? new WeComAppClient(app, { ...this.deps.appClient, signal: this.abort.signal }) : undefined
    if (this.app && !this.stopped) void this.checkApp(this.app)
    return true
  }

  /** Ask for a token once and forward the outcome; one that could not be forwarded is asked again later. */
  async checkApp(client = this.app): Promise<void> {
    if (!client || this.stopped) return
    let result: WeComAppStatusReport['result']
    try {
      await client.check()
      result = { ok: true }
    } catch (error) {
      result = { ok: false, failure: weComAppFailure(error) }
    }
    if (this.app !== client || this.stopped) return
    if (!result.ok) this.deps.log.warn(`wecom: app credential check failed (${result.failure})`)
    const report = { appId: client.corpId, checkedAt: new Date(this.now()).toISOString(), result }
    if (this.deps.onAppStatus?.(report) ?? true) return
    this.appTimer = setTimeout(() => void this.checkApp(client), WECOM_ARCHIVE_STATUS_RETRY_MS)
    this.appTimer.unref?.()
  }

  /** Apply the archive's fields, true when they changed: a new server or token replaces the client, is checked at once and drops the names worked out before it; none withdraws history. */
  setArchive(archive: IntegrationWeComArchive | undefined): boolean {
    this.notes = archive?.notes
    if (archive ? this.archive?.serves(archive) : !this.archive) return false
    if (this.archiveTimer) clearTimeout(this.archiveTimer)
    this.archiveTimer = undefined
    this.archivedSeen.clear()
    this.gap = undefined
    this.groupNames.clear()
    this.personNames.clear()
    if (!archive) {
      this.archive = undefined
      delete this.getChannelHistory
      delete this.getArchivedMedia
      return true
    }
    const client = new WeComArchiveClient(archive, { ...this.deps.archiveClient, signal: this.abort.signal })
    this.archive = client
    this.getChannelHistory = (channel, options) => this.readArchived(client, channel, options)
    this.getArchivedMedia = (channel, messageId, index, maxBytes) => client.media(channel, messageId, index, maxBytes)
    if (!this.stopped) void this.checkArchive(client)
    return true
  }

  /** Ask the server for its status and forward it; the next check is armed whatever the outcome. */
  async checkArchive(client = this.archive): Promise<void> {
    if (!client || this.stopped) return
    let report: WeComArchiveStatusReport
    try {
      report = this.statusReport(client, { ok: true, status: await client.status() })
    } catch (error) {
      report = this.statusReport(client, { ok: false, failure: archiveCheckFailure(error) })
    }
    if (this.archive !== client || this.stopped) return
    if (report.result.ok) this.gap = report.result.status.gap
    else this.deps.log.warn(`wecom: archive status check failed (${report.result.failure})`)
    // A report the Control Plane link could not take yet is asked again sooner, so a restart does not hide the status for long.
    const forwarded = this.deps.onArchiveStatus?.(report) ?? true
    if (this.archiveTimer) clearTimeout(this.archiveTimer)
    const delay = forwarded ? WECOM_ARCHIVE_STATUS_INTERVAL_MS : WECOM_ARCHIVE_STATUS_RETRY_MS
    this.archiveTimer = setTimeout(() => void this.checkArchive(client), delay)
    this.archiveTimer.unref?.()
  }

  private statusReport(
    client: WeComArchiveClient,
    result: WeComArchiveStatusReport['result']
  ): WeComArchiveStatusReport {
    return { serverUrl: client.serverUrl, checkedAt: new Date(this.now()).toISOString(), result }
  }

  private async readArchived(
    client: WeComArchiveClient,
    channel: string,
    options?: PlatformChannelHistoryOptions
  ): Promise<PlatformChannelHistoryPage> {
    // The archive is not this bot's history: its own conversations are keyed by chatid, which the archive does not use.
    if (!isArchiveChannel(channel))
      throw new Error('wecom: history covers archived conversations only; listChannels names them as archive:<key>.')
    const page = await client.messages(channel, options)
    const gap = this.archive === client ? this.gap : undefined
    return gap ? { ...page, gap } : page
  }

  isArchivedConversation(channel: string): boolean {
    return isArchiveChannel(channel)
  }

  /** A group by its key, which is its WeCom id, else the people in the conversation, bots left out; no membership check, as no tool reaches it. */
  async nameArchivedConversation(ref: PlatformChannelRef): Promise<string | undefined> {
    if (!isArchiveChannel(ref.id) || !this.archive) return undefined
    if (ref.direct !== true) {
      const group = await this.archive.group(ref.id.slice(ref.id.indexOf(':') + 1)).catch(() => undefined)
      if (group?.name.trim()) return group.name.trim()
      const members = group?.members.filter((m) => m.kind !== 'bot').map((m) => m.id)
      if (members?.length) return (await this.peopleLabel(members, true)).name
    }
    const people = (ref.participants ?? []).filter((p) => !p.isBot).map((p) => p.id)
    return people.length ? (await this.peopleLabel(people, true)).name : undefined
  }

  archiveGap(): { from: string; to: string } | undefined {
    return this.archive ? this.gap : undefined
  }

  notesSetting(): NotesSetting | undefined {
    return this.archive ? this.notes : undefined
  }

  private now(): number {
    return (this.deps.now ?? Date.now)()
  }

  async start(): Promise<void> {
    if (this.stopped) throw new Error('stopped')
    await this.client.start()
    this.heldSince = this.now()
    this.deps.log.info('wecom: connected')
  }

  async stop(): Promise<void> {
    this.stopped = true
    if (this.archiveTimer) clearTimeout(this.archiveTimer)
    if (this.appTimer) clearTimeout(this.appTimer)
    this.abort.abort()
    await this.client.stop()
  }

  workspaceId(): string {
    return this.group.botId
  }

  get connected(): boolean {
    return this.client.connected
  }

  /** When a kicked connection may dial again; undefined while it is up or reconnecting by itself. */
  redialDueAt(): number | undefined {
    return this.client.kicked ? this.redialAt : undefined
  }

  /** Dial again after a kick, once its cooldown has passed; a failure counts as another kick for the backoff. */
  async redial(): Promise<void> {
    const due = this.redialDueAt()
    if (this.stopped || due === undefined || this.now() < due) return
    try {
      await this.client.redial()
      this.redialAt = undefined
      this.heldSince = this.now()
      this.deps.log.info('wecom: connected again after a takeover')
    } catch {
      if (!this.stopped) this.onKicked('a redial after a takeover failed')
    }
  }

  private onKicked(reason: string): void {
    const now = this.now()
    if (this.heldSince && now - this.heldSince >= KICK_RESET_AFTER_MS) this.kicks = 0
    const delay = Math.min(WECOM_KICK_COOLDOWN_MAX_MS, WECOM_KICK_COOLDOWN_BASE_MS * 2 ** this.kicks)
    this.kicks++
    this.heldSince = 0
    this.redialAt = now + delay
    this.deps.log.warn(`wecom: ${reason}; the next attempt is in ${Math.round(delay / 1000)} s`)
    this.deps.onKicked?.(this.redialAt)
  }

  private onCallback(callback: WeComCallback): void {
    if (this.stopped) return
    // Of the events, a card tap and enter_chat are served; feedback_event and any new one are left to later changes.
    if (callback.cmd === WECOM_EVENT_CALLBACK) return this.onEvent(callback)
    if (callback.cmd !== WECOM_MSG_CALLBACK) return
    const payload = callback.body as WeComInboundMessage
    if (!this.firstSeen(payload.msgid)) return
    const msg = this.normalize(payload)
    if (!msg) return
    this.matchQuestionQuote(msg, payload.quote)
    this.replies.set(msg.msgId, {
      reqId: callback.reqId,
      generation: callback.generation,
      channel: msg.channel,
      receivedAt: this.now(),
      claimed: false
    })
    while (this.replies.size > REPLY_LIMIT) this.replies.delete(this.replies.keys().next().value!)
    this.deliver(msg)
  }

  // A callback's msgid is its dedup key, events included (official doc: a callback may be delivered more than once).
  private firstSeen(msgid: unknown): boolean {
    if (typeof msgid !== 'string' || !msgid || this.seen.has(msgid)) return false
    this.seen.add(msgid)
    while (this.seen.size > SEEN_LIMIT) this.seen.delete(this.seen.values().next().value!)
    return true
  }

  private onEvent(callback: WeComCallback): void {
    const event = callback.body.event as { eventtype?: unknown } | undefined
    if (event?.eventtype === 'enter_chat' && callback.body.aibotid === this.group.botId)
      return this.onEnterChat(callback)
    if (event?.eventtype !== 'template_card_event' || callback.body.aibotid !== this.group.botId) return
    if (!this.firstSeen(callback.body.msgid)) return
    const tap = weComCardTap(callback.body)
    if (!tap) return
    this.taps.delete(tap.taskId)
    this.taps.set(tap.taskId, { reqId: callback.reqId, generation: callback.generation, at: this.now() })
    while (this.taps.size > TAP_LIMIT) this.taps.delete(this.taps.keys().next().value!)
    // A card settled before this tap is closed now, under this tap's own req_id; core is not asked again.
    const closed = this.closedCards.get(tap.taskId)
    if (closed) {
      void this.closeQuestionCard(tap.taskId, closed.channel, closed.card)
      return
    }
    const actor: InteractionActor = { userId: tap.userId }
    if (tap.kind === 'approval') return this.onApprovalTap(tap, callback.body, actor)
    if (!this.deps.onElicitChoice) return
    void this.deps
      .onElicitChoice({ requestId: tap.requestId, token: tap.token, ts: tap.taskId, actor })
      .catch((error: unknown) => this.deps.log.warn(`wecom: card tap failed (${sendErrorLabel(error)})`))
  }

  private onEnterChat(callback: WeComCallback): void {
    const userId = (callback.body.from as { userid?: unknown } | undefined)?.userid
    if (typeof userId !== 'string' || !userId || this.welcomed.has(userId) || !this.deps.onEnterChat) return
    if (!this.firstSeen(callback.body.msgid)) return
    this.welcomed.add(userId)
    while (this.welcomed.size > SEEN_LIMIT) this.welcomed.delete(this.welcomed.values().next().value!)
    void this.deps
      .onEnterChat(userId)
      .then(async (text) => {
        if (!text || this.stopped) return
        await this.client.respondWelcome(callback.reqId, callback.generation, {
          msgtype: 'text',
          text: { content: text }
        })
        await this.deps.onWelcomeSent?.(userId, text).catch((error: unknown) => {
          this.deps.log.warn(`wecom: welcome sent but not recorded (${sendErrorLabel(error)})`)
        })
      })
      .catch((error: unknown) => {
        this.welcomed.delete(userId)
        this.deps.log.warn(`wecom: welcome not sent (${sendErrorLabel(error)})`)
      })
  }

  private onApprovalTap(tap: WeComApprovalTap, body: Record<string, unknown>, actor: InteractionActor): void {
    if (!this.deps.onPermissionChoice || tap.option === undefined) return
    const channel =
      this.approvalChannels.get(tap.taskId) ??
      (body.chattype === 'single' ? weComDmChannel(tap.userId) : String(body.chatid))
    void this.deps
      .onPermissionChoice({ requestId: tap.requestId, option: tap.option, ts: tap.taskId, actor })
      .then(async (refusal) => {
        if (this.stopped) return
        // WeCom has nowhere private to tell one member, so a refusal goes to the card's conversation, once per card.
        if (refusal) {
          if (this.refusedCards.has(tap.taskId)) return
          this.refusedCards.add(tap.taskId)
          while (this.refusedCards.size > CLOSED_CARD_LIMIT)
            this.refusedCards.delete(this.refusedCards.values().next().value!)
          await this.sendText(channel, refusal)
          return
        }
        // A card neither sent nor settled through this connection names a request nothing here knows; it is closed as stale.
        if (!this.approvalChannels.has(tap.taskId) && !this.closedCards.has(tap.taskId))
          await this.closeQuestionCard(tap.taskId, channel, weComApprovalStaleCard(tap.taskId))
      })
      .catch((error: unknown) => this.deps.log.warn(`wecom: approval tap failed (${sendErrorLabel(error)})`))
  }

  // WeCom's quote names no message, so a quote reads as a reply to a numbered text card only when it carries that card's live tag.
  private matchQuestionQuote(msg: NormalizedMessage, quote: unknown): void {
    if (!quote || msg.replyTo !== undefined || !this.questionTags.size) return
    let quoted: string
    try {
      quoted = JSON.stringify(quote)
    } catch {
      return
    }
    for (const [tag, channel] of this.questionTags)
      if (channel === msg.channel && quoted.includes(tag)) {
        msg.replyTo = tag
        return
      }
  }

  // Fetch a message's attachments before handing it on: the URLs expire in five minutes, long before an agent may read them.
  private deliver(msg: NormalizedMessage): void {
    const previous = this.receipts.get(msg.channel)
    const fetches = (msg.attachments ?? []).some((a) => a.sourceUrl && this.media.has(a.sourceUrl))
    if (!fetches && !previous) {
      this.deps.onMessage(msg)
      return
    }
    const run = (previous ?? Promise.resolve())
      .then(() => this.prefetch(msg))
      .then(() => {
        if (!this.stopped) this.deps.onMessage(msg)
      })
      .catch(() => this.deps.log.warn('wecom: a message with attachments could not be handed on'))
    this.receipts.set(msg.channel, run)
    void run.then(() => {
      if (this.receipts.get(msg.channel) === run) this.receipts.delete(msg.channel)
    })
  }

  private async prefetch(msg: NormalizedMessage): Promise<void> {
    const cap = this.deps.maxAttachmentBytes ?? DEFAULT_MAX_ATTACHMENT_BYTES
    await Promise.all(
      (msg.attachments ?? []).map(async (attachment) => {
        const ref = attachment.sourceUrl
        const kind = ref ? this.media.get(ref)?.kind : undefined
        if (!ref || !kind) return
        const downloaded = await this.fetchMedia(ref, cap)
        if (downloaded && correctWeComAttachment(attachment, kind, downloaded)) return
        if (downloaded) {
          this.dropHeld(ref)
          this.deps.log.warn('wecom: attachment download failed (unsupported_format)')
        }
        if (kind === 'image') attachment.unavailableText = IMAGE_UNAVAILABLE
      })
    )
  }

  private fetchMedia(ref: string, maxBytes: number): Promise<WeComDownloaded | null> {
    const inflight = this.fetching.get(ref)
    if (inflight) return inflight
    const media = this.media.get(ref)
    if (!media) return Promise.resolve(null)
    if (this.now() - media.receivedAt >= WECOM_MEDIA_URL_TTL_MS) {
      this.media.delete(ref)
      this.deps.log.warn('wecom: attachment download refused (expired)')
      return Promise.resolve(null)
    }
    const deps = { signal: this.abort.signal, ...(this.deps.fetchImpl ? { fetchImpl: this.deps.fetchImpl } : {}) }
    const run = downloadWeComMedia(deps, media, maxBytes, (reason) =>
      this.deps.log.warn(`wecom: attachment download failed (${reason})`)
    )
      .then((downloaded) => {
        if (downloaded) {
          this.media.delete(ref)
          this.hold(ref, downloaded.bytes)
        }
        return downloaded
      })
      .finally(() => this.fetching.delete(ref))
    this.fetching.set(ref, run)
    return run
  }

  private hold(ref: string, bytes: Buffer): void {
    this.dropHeld(ref)
    if (bytes.byteLength > HELD_MAX_BYTES) return
    this.held.set(ref, { bytes, at: this.now() })
    this.heldBytes += bytes.byteLength
    while (this.heldBytes > HELD_MAX_BYTES) this.dropHeld(this.held.keys().next().value!)
  }

  private dropHeld(ref: string): void {
    const entry = this.held.get(ref)
    if (!entry) return
    this.held.delete(ref)
    this.heldBytes -= entry.bytes.byteLength
  }

  // Entries are kept in arrival order, so expiry sweeps from the front.
  private sweep(): void {
    const now = this.now()
    for (const [ref, media] of this.media) {
      if (now - media.receivedAt < WECOM_MEDIA_URL_TTL_MS) break
      if (!this.fetching.has(ref)) this.media.delete(ref)
    }
    for (const [ref, entry] of this.held) {
      if (now - entry.at < HELD_TTL_MS) break
      this.dropHeld(ref)
    }
  }

  /** Normalize one message callback body, keeping its media download material here. */
  normalize(payload: WeComInboundMessage): NormalizedMessage | null {
    let result
    try {
      result = normalizeWeComMessage(payload, { botId: this.group.botId, traceId: randomUUID() })
    } catch {
      this.deps.log.warn('wecom: dropped a message that could not be read')
      return null
    }
    if (!result) return null
    this.sweep()
    const receivedAt = this.now()
    for (const ref of result.media) {
      this.media.delete(ref.ref)
      this.media.set(ref.ref, { ...ref, receivedAt })
    }
    while (this.media.size > MEDIA_LIMIT) this.media.delete(this.media.keys().next().value!)
    const msg = result.message as NormalizedMessage
    for (const attachment of msg.attachments ?? []) attachment.readerToolName = WECOM_ATTACHMENT_TOOL.name
    this.channels.set(msg.channel, { isIm: msg.isDm })
    const members = this.members.get(msg.channel) ?? new Set<string>()
    members.delete(msg.sender.id)
    members.add(msg.sender.id)
    while (members.size > MEMBERS_PER_CHANNEL) members.delete(members.values().next().value!)
    this.members.set(msg.channel, members)
    return msg
  }

  /** Whether this connection holds download material for an attachment reference. */
  hasMedia(ref: string): boolean {
    return this.media.has(ref)
  }

  claimReply(msgId: string): WeComReplyHandle | undefined {
    const handle = this.replies.get(msgId)
    if (!handle || handle.claimed) return undefined
    handle.claimed = true
    if (this.now() - handle.receivedAt >= REPLY_WINDOW_MS) return undefined
    return {
      reqId: handle.reqId,
      generation: handle.generation,
      channel: handle.channel,
      receivedAt: handle.receivedAt
    }
  }

  refreshFits(channel: string): boolean {
    return this.client.connected && this.budget.refreshFits(channel)
  }

  async respondStream(
    handle: WeComReplyHandle,
    stream: { id: string; content: string; finish: boolean },
    optional = false
  ): Promise<void> {
    if (optional) this.budget.note(handle.channel)
    else await this.budget.take(handle.channel)
    await this.client.respond(handle.reqId, handle.generation, { msgtype: 'stream', stream })
  }

  sendMarkdown(channel: string, text: string): Promise<WeComSentPart[]> {
    return this.chained(channel, () => this.sendParts(channel, text))
  }

  /** The send tool's post: WeCom has no threads, so the conversation is the whole target and the first part's frame names the post. */
  async postMessage(channel: string, text: string): Promise<string | undefined> {
    if (isArchiveChannel(channel)) throw new Error(ARCHIVED_READ_ONLY)
    if (!isWeComAddress(channel)) throw new Error(notAnAddress(channel))
    const sent = await this.sendMarkdown(channel, text)
    const failed = sent.findIndex((part) => part.error !== undefined)
    if (failed >= 0) throw new Error(weComSendFailure(sent[failed]!.error, failed, sent.length))
    return sent[0]?.reqId
  }

  /** A member's direct chat by userid; whether they have messaged the bot there is WeCom's to enforce, so its refusal is the answer. */
  async openDirectMessage(user: string): Promise<string> {
    const id = /^<@([^>]+)>$/.exec(user)?.[1] ?? user
    if (!WECOM_ID.test(id))
      throw new Error(`wecom: "${user}" is not a WeCom userid; a direct message needs one. Nothing was sent.`)
    return `dm:${id}`
  }

  /** The send tool's file post, through the same upload and send as a turn's; WeCom has no threads or replies to place it in. */
  async uploadFile(
    channel: string,
    file: { bytes: Buffer; name: string; mimeType: string },
    comment?: string,
    anchor?: UploadAnchor
  ): Promise<UploadOutcome> {
    if (isArchiveChannel(channel)) return { ok: false, reason: 'not_found', detail: ARCHIVED_READ_ONLY }
    if (!isWeComAddress(channel)) return { ok: false, reason: 'not_found', detail: notAnAddress(channel) }
    // The thread a WeCom session keys on is the conversation itself, so only that thread is a placement it can honor.
    const ownThread = channel.startsWith('dm:') ? WECOM_DM_THREAD : WECOM_GROUP_THREAD
    if (anchor?.replyTo !== undefined || (anchor?.thread !== undefined && anchor.thread !== ownThread))
      return { ok: false, reason: 'platform_error', detail: 'WeCom has no threads or replies to place a file in' }
    return this.sendMedia(channel, file, comment)
  }

  // Sends to one conversation go out one at a time, in the order they were asked for.
  private chained<T>(channel: string, send: () => Promise<T>): Promise<T> {
    const previous = this.sendChains.get(channel) ?? Promise.resolve()
    const run = previous.then(send)
    const settled = run.catch(() => undefined)
    this.sendChains.set(channel, settled)
    void settled.then(() => {
      if (this.sendChains.get(channel) === settled) this.sendChains.delete(channel)
    })
    return run
  }

  async sendQuestionCard(channel: string, card: Record<string, unknown>): Promise<boolean> {
    return await this.chained(channel, async () => {
      try {
        await this.budget.take(channel)
        await this.client.send({ ...weComSendTarget(channel), msgtype: 'template_card', template_card: card })
        const taskId = card.task_id
        if (typeof taskId === 'string' && weComApprovalRequest(taskId) !== undefined) {
          this.approvalChannels.set(taskId, channel)
          while (this.approvalChannels.size > CLOSED_CARD_LIMIT)
            this.approvalChannels.delete(this.approvalChannels.keys().next().value!)
        }
        return true
      } catch (error) {
        this.deps.log.warn(`wecom: question card not sent (${sendErrorLabel(error)}); sending the text card instead`)
        return false
      }
    })
  }

  async closeQuestionCard(taskId: string, channel: string, card: Record<string, unknown>): Promise<boolean> {
    this.closedCards.delete(taskId)
    this.closedCards.set(taskId, { channel, card })
    while (this.closedCards.size > CLOSED_CARD_LIMIT) this.closedCards.delete(this.closedCards.keys().next().value!)
    const tap = this.taps.get(taskId)
    this.taps.delete(taskId)
    if (!tap || this.now() - tap.at >= WECOM_CARD_UPDATE_WINDOW_MS) return false
    // Whether an update counts toward the conversation's 30 a minute is undocumented, so it counts; the window cannot wait.
    this.budget.note(channel)
    try {
      await this.client.respondUpdate(tap.reqId, tap.generation, {
        response_type: 'update_template_card',
        template_card: card
      })
      return true
    } catch (error) {
      this.deps.log.warn(`wecom: question card not updated (${sendErrorLabel(error)})`)
      return false
    }
  }

  noteQuestionTag(channel: string, tag: string): void {
    this.questionTags.set(tag, channel)
    while (this.questionTags.size > QUESTION_TAG_LIMIT) this.questionTags.delete(this.questionTags.keys().next().value!)
  }

  retireQuestionTag(tag: string): void {
    this.questionTags.delete(tag)
  }

  /** A short message for chrome and notices; false when WeCom did not take it. */
  async sendText(channel: string, text: string): Promise<boolean> {
    const parts = await this.sendMarkdown(channel, text)
    return parts.length > 0 && parts.every((part) => part.error === undefined)
  }

  private async sendParts(channel: string, text: string): Promise<WeComSentPart[]> {
    const sent: WeComSentPart[] = []
    let failed: unknown
    for (const part of splitMarkdownByBytes(text, WECOM_MARKDOWN_MAX_BYTES)) {
      if (failed !== undefined) {
        sent.push({ text: part, error: failed })
        continue
      }
      try {
        await this.budget.take(channel)
        const frame = await this.client.send({
          ...weComSendTarget(channel),
          msgtype: 'markdown',
          markdown: { content: part }
        })
        sent.push({ text: part, ...(frame.headers?.req_id ? { reqId: frame.headers.req_id } : {}) })
      } catch (error) {
        failed = error
        this.deps.log.warn(`wecom: send failed (${sendErrorLabel(error)})`)
        sent.push({ text: part, error })
      }
    }
    return sent
  }

  async getChannelInfo(channel: string): Promise<PlatformChannelInfo> {
    // An archived conversation is private whatever its kind; one no listing named reads as a group.
    if (isArchiveChannel(channel)) {
      const direct = this.archivedSeen.get(channel)?.direct === true
      return { id: channel, isIm: direct, isMpim: !direct, isPrivate: true }
    }
    const isIm = this.channels.get(channel)?.isIm ?? channel.startsWith('dm:')
    if (isIm) return { id: channel, isIm, isPrivate: true }
    return { id: channel, isIm, isPrivate: true, ...(await this.groupName(channel)) }
  }

  /** A group's name without holding a turn up: the settled one, else the last one as a stand-in, else a short wait for the first. */
  private async groupName(channel: string): Promise<GroupName> {
    let entry = this.groupNames.get(channel)
    if (!entry || this.now() - entry.at >= WECOM_GROUP_NAME_TTL_MS) {
      const name = this.nameGroup(channel).catch((): GroupName => ({ provisional: true }))
      const fresh: typeof entry = { at: this.now(), name, last: entry?.settled ?? entry?.last }
      void name.then((settled) => (fresh.settled = settled))
      this.groupNames.delete(channel)
      this.groupNames.set(channel, fresh)
      while (this.groupNames.size > NAMES_LIMIT) this.groupNames.delete(this.groupNames.keys().next().value!)
      entry = fresh
    }
    if (entry.settled) return entry.settled
    if (entry.last) return { ...entry.last, provisional: true }
    return (await within(entry.name, GROUP_NAME_WAIT_MS)) ?? { provisional: true }
  }

  /** A group's name: the one the archive's organization gives it, else its people; a list of those seen here stays provisional. */
  private async nameGroup(channel: string): Promise<GroupName> {
    const group = await this.archive?.group(channel).catch(() => undefined)
    // Only an answer that lists this bot is about a group it is in; any other id could name someone else's group.
    if (group?.members.some((member) => member.id === this.group.botId)) {
      const others = group.members.filter((member) => member.kind !== 'bot' && member.id !== this.group.botId)
      const name = group.name.trim()
      if (name) return { name }
      const people = await this.peopleLabel(
        others.map((member) => member.id),
        true
      )
      if (people.name) return people
    }
    const stored = (await this.deps.knownSenders?.(channel).catch(() => undefined)) ?? []
    const seen = [...new Set([...stored, ...(this.members.get(channel) ?? [])])].sort((a, b) => a.localeCompare(b))
    return { ...(await this.peopleLabel(seen, false)), provisional: true }
  }

  /** A nameless group's label with each person by the archive's name for them; provisional when a name could not be asked. */
  private async peopleLabel(ids: readonly string[], complete: boolean): Promise<GroupName> {
    const shown = labelAccounts(ids)
    const asked = await Promise.allSettled(shown.map((id) => this.personName(id)))
    const names = new Map<string, string>()
    asked.forEach((answer, index) => {
      if (answer.status === 'fulfilled' && answer.value) names.set(shown[index]!, answer.value)
    })
    const name = weComPeopleLabel(ids, complete, names)
    const unasked = asked.some((answer) => answer.status === 'rejected')
    return { ...(name ? { name } : {}), ...(unasked ? { provisional: true as const } : {}) }
  }

  /** A person's name: the archive's answer first, else the app credential's; an outside contact goes to the app at once. */
  private personName(id: string): Promise<string | undefined> {
    const archive = isOutsideContactId(id) ? undefined : this.archive
    const app = this.app
    if (!archive && !app) return Promise.resolve(undefined)
    const held = this.personNames.get(id)
    if (held && this.now() - held.at < WECOM_GROUP_NAME_TTL_MS) return held.name
    const name = (async () => {
      const archived = archive
        ? await archive.person(id).catch((error: unknown) => (app ? undefined : Promise.reject(error)))
        : undefined
      return archived ?? (await app?.name(id))
    })()
    name.catch(() => this.personNames.get(id)?.name === name && this.personNames.delete(id))
    this.personNames.delete(id)
    this.personNames.set(id, { at: this.now(), name })
    while (this.personNames.size > NAMES_LIMIT) this.personNames.delete(this.personNames.keys().next().value!)
    return name
  }

  async listMembers(channel: string): Promise<PlatformMemberRef[]> {
    return [...(this.members.get(channel) ?? [])].map((id) => ({ id, isBot: false }))
  }

  /** The conversations the bot has seen, then the archived ones within the scope the read rule granted. */
  async listChannels(options: PlatformChannelListOptions = {}): Promise<PlatformChannelRef[]> {
    const own: PlatformChannelRef[] = [...this.channels.keys()].map((id) => ({ id, isPrivate: true }))
    const client = this.archive
    if (!client || !options.archived) return own
    const archived = await client.conversations(options.archived, options.activeSince)
    for (const ref of archived) {
      this.archivedSeen.delete(ref.id)
      this.archivedSeen.set(ref.id, { direct: ref.direct === true })
    }
    while (this.archivedSeen.size > ARCHIVED_SEEN_LIMIT)
      this.archivedSeen.delete(this.archivedSeen.keys().next().value!)
    return [...own, ...archived]
  }

  /** A person by the archive's or the app's name for them, which the name cache keeps for this bot alone; the id only without either. */
  async getUserProfile(user: string): Promise<PlatformUserProfile> {
    const name = await this.personName(user)
    return { id: user, ...(name ? { name } : {}) }
  }

  /** A received attachment's plaintext by its reference: the bytes fetched at receipt, or a fetch while its URL is valid. */
  async downloadFile(ref: string, maxBytes = DEFAULT_MAX_ATTACHMENT_BYTES): Promise<Buffer | null> {
    this.sweep()
    const bytes = this.held.get(ref)?.bytes ?? (await this.fetchMedia(ref, maxBytes))?.bytes
    if (!bytes) {
      if (!this.media.has(ref)) this.deps.log.warn('wecom: attachment unavailable (unknown or expired reference)')
      return null
    }
    if (bytes.byteLength <= maxBytes) return bytes
    this.deps.log.warn('wecom: attachment download refused (size_limit)')
    return null
  }

  /** Upload a file and send it as an image or file message, then its caption; refusals report as the share tool expects. */
  async sendMedia(
    channel: string,
    file: { bytes: Buffer; name: string; mimeType: string },
    caption?: string
  ): Promise<UploadOutcome> {
    if (file.bytes.byteLength < WECOM_MEDIA_MIN_BYTES)
      return { ok: false, reason: 'platform_error', detail: 'WeCom accepts files of 5 bytes or more' }
    const type = weComMediaType(file)
    if (!type) return { ok: false, reason: 'too_large' }
    if (!this.client.connected) return { ok: false, reason: 'platform_error', detail: 'not connected to WeCom' }
    if (!this.uploads.tryTake(UPLOAD_BUDGET_KEY))
      return {
        ok: false,
        reason: 'platform_error',
        detail: 'WeCom allows a bot 30 uploads a minute and 1,000 an hour, and this bot has used them'
      }
    let mediaId: string
    try {
      mediaId = await uploadWeComMedia(this.client, file, type)
    } catch (error) {
      this.deps.log.warn(`wecom: media upload failed (${sendErrorLabel(error)})`)
      return { ok: false, reason: 'platform_error', ...uploadDetail(error) }
    }
    return this.chained(channel, async (): Promise<UploadOutcome> => {
      let messageId: string | undefined
      try {
        await this.budget.take(channel)
        const frame = await this.client.send({
          ...weComSendTarget(channel),
          msgtype: type,
          [type]: { media_id: mediaId }
        })
        messageId = frame.headers?.req_id
      } catch (error) {
        this.deps.log.warn(`wecom: media send failed (${sendErrorLabel(error)})`)
        // Only a refusal or an unsent frame proves nothing was sent; a lost answer may still have delivered it.
        if (error instanceof WeComTransportError && error.maybeDelivered) return { ok: false, reason: 'indeterminate' }
        return { ok: false, reason: 'platform_error', ...uploadDetail(error) }
      }
      const captioned = caption ? (await this.sendParts(channel, caption)).every((part) => !part.error) : true
      return {
        ok: true,
        ...(messageId ? { messageId } : {}),
        ...(captioned ? {} : { warning: 'The caption was not delivered.' })
      }
    })
  }
}

function uploadDetail(error: unknown): { detail?: string } {
  if (error instanceof WeComRequestError) return { detail: `errcode ${error.errcode}` }
  if (error instanceof WeComRateLimited) return { detail: 'the conversation has used its 1,000 messages for this hour' }
  if (error instanceof WeComTransportError) return { detail: 'the connection to WeCom was not available' }
  return {}
}

function notAnAddress(channel: string): string {
  return `wecom: "${channel}" is not a WeCom conversation; name a group by its chatid or a direct chat as dm:<userid>, as listChannels reports them. Nothing was sent.`
}

/** Why the send tool's post failed, for the agent: the cause, what was delivered, and whether to retry. */
export function weComSendFailure(error: unknown, delivered: number, total: number): string {
  const which = total > 1 ? `part ${delivered + 1} of ${total}` : 'the message'
  const before =
    delivered === 0
      ? ''
      : delivered === 1
        ? ' The part before it was delivered.'
        : ` The ${delivered} parts before it were delivered.`
  if (error instanceof WeComTransportError && error.maybeDelivered)
    return `wecom: WeCom did not confirm ${which}, so it MAY have been delivered.${before} Do NOT retry.`
  const outcome = delivered > 0 ? `${before.trim()} Do not send them again.` : 'Nothing was sent.'
  if (error instanceof WeComRequestError)
    return `wecom: WeCom refused ${which} (errcode ${error.errcode}: ${error.errmsg}). WeCom lets a bot message a conversation only after someone there has messaged it, so do not retry until someone there messages the bot. ${outcome}`
  if (error instanceof WeComRateLimited)
    return `wecom: this conversation has used its 1,000 WeCom messages for this hour, so do not retry this hour. ${outcome}`
  return `wecom: the connection to WeCom was not available. ${outcome}`
}

/** Whether an id is certainly an outside contact's, whom the archive never names. */
function isOutsideContactId(id: string): boolean {
  return /^wm[A-Za-z0-9_-]{6,}$/.test(id)
}

/** A send failure as a log line names it: WeCom's code, or the transport's reason; never the content. */
export function sendErrorLabel(error: unknown): string {
  if (error instanceof WeComRequestError) return `errcode ${error.errcode}`
  if (error instanceof WeComTransportError)
    return error.maybeDelivered ? 'no answer; may have been delivered' : 'not sent'
  return error instanceof Error ? error.message : 'unknown error'
}
