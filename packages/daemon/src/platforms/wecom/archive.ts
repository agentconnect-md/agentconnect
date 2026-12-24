// The conversation archive's contract client (wecom-conversation-archive.md §5): bearer token, `/v1` prefix, paging, bounded errors.
import { isIP } from 'node:net'
import { Agent, fetch as undiciFetch, type Dispatcher } from 'undici'
import { z } from 'zod'
import {
  NOTES_SOURCE_MEDIA_MAX_BYTES,
  NotesSourceMedia,
  type ArchiveCheckFailure,
  type ArchiveServerStatus,
  type IntegrationWeComArchive
} from '@agentconnect.md/protocol'
import type {
  ArchivedConversationScope,
  PlatformChannelHistoryMessage,
  PlatformChannelHistoryOptions,
  PlatformChannelHistoryPage,
  PlatformHeldAttachment,
  PlatformHistoryAttachment,
  PlatformChannelRef
} from '../contract.js'
import {
  EGRESS_BLOCKED_CODE,
  egressAddressAllowed,
  internalAllowedHosts,
  makePinnedLookup,
  type EgressPolicy
} from '../egress-guard.js'

/** An archived conversation's channel id: the server's key behind a prefix no chatid or `dm:` address can carry. */
export const ARCHIVE_CHANNEL_PREFIX = 'archive:'
export const ARCHIVE_REQUEST_TIMEOUT_MS = 15_000
// A response past this size is not one the contract describes: 200 messages of bounded text fit well inside it.
export const ARCHIVE_MAX_RESPONSE_BYTES = 4 * 1024 * 1024
// The server pages conversations by 100, most recently active first; ten pages keep a listing bounded.
export const ARCHIVE_LIST_MAX_PAGES = 10
export const ARCHIVE_HISTORY_DEFAULT_LIMIT = 100
const TEXT_MAX_CHARS = 8_000
const KEY_MAX_CHARS = 512
const ID_MAX_CHARS = 256

export function isArchiveChannel(channel: string): boolean {
  return channel.startsWith(ARCHIVE_CHANNEL_PREFIX) && channel.length > ARCHIVE_CHANNEL_PREFIX.length
}

export function archiveChannel(key: string): string {
  return `${ARCHIVE_CHANNEL_PREFIX}${key}`
}

/** Why an archive request failed, as a closed set: no server text ever reaches the agent or a log. */
export type ArchiveErrorCode =
  | 'unreachable'
  | 'unauthorized'
  | 'address_refused'
  | 'invalid_response'
  | 'bad_request'
  | 'not_found'
  | 'server_error'
  | 'too_large'

const ERROR_TEXT: Record<ArchiveErrorCode, string> = {
  unreachable: 'the archive server could not be reached',
  unauthorized: 'the archive server refused the access token',
  address_refused: 'the archive server address is not one this daemon may reach',
  invalid_response: 'the archive server answered outside its contract',
  bad_request: 'the archive server refused the request; check the cursor and the time bounds',
  not_found: 'the archive holds no such conversation',
  server_error: 'the archive server failed to answer',
  too_large: 'the archived item is larger than this daemon reads'
}

export class ArchiveError extends Error {
  constructor(readonly code: ArchiveErrorCode) {
    super(`wecom archive: ${ERROR_TEXT[code]}`)
    this.name = 'ArchiveError'
  }
}

/** The status check's failure, as the Control Plane records it. */
export function archiveCheckFailure(error: unknown): ArchiveCheckFailure {
  const code = error instanceof ArchiveError ? error.code : 'unreachable'
  if (code === 'unauthorized' || code === 'address_refused') return code
  if (code === 'invalid_response' || code === 'bad_request' || code === 'not_found' || code === 'too_large')
    return 'invalid_response'
  return 'unreachable'
}

/** The daemon's reach for an archive server: private addresses outside the managed pool, and there only hosts the deployment lists. */
export function archiveEgressPolicy(env: NodeJS.ProcessEnv = process.env): EgressPolicy {
  return { allowPrivate: env.AGENTCONNECT_SUPERVISOR !== 'k8s', allowedHosts: internalAllowedHosts(env) }
}

/** The configured address, checked again where it is dialed: http(s), no credentials, query or fragment, and a literal address the policy allows. */
export function checkArchiveServerUrl(raw: string, policy: EgressPolicy): string | undefined {
  const trimmed = raw.trim()
  if (!trimmed || /[\s\u0000-\u001f\u007f?#]/.test(trimmed)) return undefined
  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    return undefined
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
  const authority = trimmed.slice(url.protocol.length + 2).split('/')[0] ?? ''
  if (url.username || url.password || authority.includes('@') || !url.hostname) return undefined
  const host = url.hostname.replace(/^\[|\]$/g, '')
  // A literal address skips the pinned lookup, so it is checked here.
  if (isIP(host) !== 0 && !egressAddressAllowed(host, host, policy)) return undefined
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`
}

const Timestamp = z.string().datetime({ offset: true })
const iso = (value: string): string => new Date(value).toISOString()

const StatusBody = z.object({
  state: z.enum(['pulling', 'failing']),
  lastPulledAt: Timestamp.nullable(),
  errorCode: z.string().nullish(),
  gap: z.object({ from: Timestamp, to: Timestamp }).nullish(),
  egressAddresses: z.array(z.unknown())
})

const Participant = z.object({ id: z.string().min(1).max(ID_MAX_CHARS), kind: z.string() })

const ConversationsBody = z.object({
  conversations: z.array(
    z.object({
      key: z.string().min(1).max(KEY_MAX_CHARS),
      kind: z.string(),
      participants: z.array(Participant),
      lastActivityAt: Timestamp
    })
  ),
  nextCursor: z.string().min(1).nullish()
})

const GroupBody = z.object({ name: z.string().max(KEY_MAX_CHARS), members: z.array(Participant) })

const PersonBody = z.object({ name: z.string().max(ID_MAX_CHARS) })

/** A group as the archive's organization knows it: its name, empty when it has none, and each member with their kind. */
export type ArchivedGroup = z.infer<typeof GroupBody>

const MessagesBody = z.object({
  messages: z.array(
    z.object({
      id: z.string().min(1).max(ID_MAX_CHARS),
      sentAt: Timestamp,
      sender: Participant,
      kind: z.string(),
      text: z.string().nullish(),
      media: z.unknown().optional(),
      attachments: z.unknown().optional()
    })
  ),
  nextCursor: z.string().min(1).nullish()
})

/** A time bound as the server takes it: epoch milliseconds as digits, or an ISO 8601 time with a zone. */
function timeBound(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  const trimmed = value.trim()
  if (/^\d{1,16}$/.test(trimmed) || Timestamp.safeParse(trimmed).success) return trimmed
  throw new ArchiveError('bad_request')
}

/** One archived conversation as `listChannels` reports it: read-only, with its participants and last activity. */
function conversationRef(row: z.infer<typeof ConversationsBody>['conversations'][number]): PlatformChannelRef {
  return {
    id: archiveChannel(row.key),
    isPrivate: true,
    readOnly: true,
    direct: row.kind === 'direct',
    participants: row.participants.map((p) => ({
      id: p.id,
      ...(p.kind === 'bot' ? { isBot: true } : {}),
      ...(p.kind === 'contact' ? { outside: true } : {})
    })),
    lastActivityAt: iso(row.lastActivityAt)
  }
}

/** A message's held media as listed, or undefined when absent, malformed or past the read ceiling. */
function heldMedia(raw: unknown): NotesSourceMedia | undefined {
  if (raw === undefined || raw === null) return undefined
  const parsed = NotesSourceMedia.safeParse(raw)
  if (!parsed.success) return undefined
  const { size, contentType, name, durationSeconds } = parsed.data
  return {
    size,
    contentType,
    ...(name !== undefined ? { name } : {}),
    ...(durationSeconds !== undefined ? { durationSeconds } : {})
  }
}

const HeldAttachment = z.object({
  index: z.number().int().min(0).max(999),
  kind: z.string().regex(/^[a-z]{1,16}$/),
  size: z.number().int().min(1),
  contentType: z.string().min(1).max(128),
  name: z.string().min(1).max(512).optional(),
  durationSeconds: z.number().nonnegative().max(86_400).optional()
})

/** The items a message holds: the server's list, else its one `media` as item 0 from a server that predates the list. */
function heldAttachments(row: z.infer<typeof MessagesBody>['messages'][number]): PlatformHistoryAttachment[] {
  const listed = Array.isArray(row.attachments)
    ? row.attachments
    : row.media && typeof row.media === 'object'
      ? [{ ...row.media, index: 0, kind: row.kind }]
      : []
  return listed.flatMap((raw) => {
    const parsed = HeldAttachment.safeParse(raw)
    return parsed.success ? [parsed.data] : []
  })
}

/** One archived message: its text, its kind when it is not plain text, and the items it holds; the console's media metadata only when asked for. */
function historyMessage(
  row: z.infer<typeof MessagesBody>['messages'][number],
  withMedia: boolean
): PlatformChannelHistoryMessage {
  const media = withMedia && row.kind !== 'text' ? heldMedia(row.media) : undefined
  const attachments = heldAttachments(row)
  const text = row.text ?? ''
  return {
    id: row.id,
    sender: row.sender.id,
    ts: String(Date.parse(row.sentAt)),
    text: text.length > TEXT_MAX_CHARS ? `${text.slice(0, TEXT_MAX_CHARS)}…` : text,
    isBot: row.sender.kind === 'bot',
    ...(row.kind !== 'text' ? { kind: /^[a-z_]{1,32}$/.test(row.kind) ? row.kind : 'other' } : {}),
    ...(row.sender.kind === 'contact' ? { outside: true } : {}),
    ...(media ? { media } : {}),
    ...(attachments.length ? { attachments } : {})
  }
}

/** An IP address, or one with a CIDR prefix: the only shape an egress entry may take. */
function isEgressAddress(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 64) return false
  const [address, prefix, extra] = value.split('/')
  const family = isIP(address ?? '')
  if (family === 0 || extra !== undefined) return false
  return prefix === undefined || (/^\d{1,3}$/.test(prefix) && Number(prefix) <= (family === 4 ? 32 : 128))
}

function serverStatus(body: z.infer<typeof StatusBody>): ArchiveServerStatus {
  const code = body.errorCode && /^[a-z0-9_]{1,64}$/.test(body.errorCode) ? body.errorCode : undefined
  const egress = body.egressAddresses.filter(isEgressAddress)
  return {
    state: body.state,
    lastPulledAt: body.lastPulledAt === null ? null : iso(body.lastPulledAt),
    ...(body.state === 'failing' && code ? { errorCode: code } : {}),
    ...(body.gap ? { gap: { from: iso(body.gap.from), to: iso(body.gap.to) } } : {}),
    egressAddresses: egress.slice(0, 16)
  }
}

export interface ArchiveClientDeps {
  fetchImpl?: typeof fetch
  policy?: () => EgressPolicy
  timeoutMs?: number
  signal?: AbortSignal
}

let sharedDispatcher: Dispatcher | undefined

// One pinned dispatcher for every archive server; the policy is read from the environment at each lookup.
function archiveDispatcher(): Dispatcher {
  sharedDispatcher ??= new Agent({ connect: { lookup: makePinnedLookup(() => archiveEgressPolicy()) } })
  return sharedDispatcher
}

function blockedByGuard(error: unknown): boolean {
  for (let e: unknown = error, depth = 0; e && depth < 5; e = (e as { cause?: unknown }).cause, depth++)
    if ((e as { code?: unknown }).code === EGRESS_BLOCKED_CODE) return true
  return false
}

/** Read at most `max` bytes of a body; a longer one is refused rather than held. */
async function cappedBytes(response: Response, max: number, over: ArchiveErrorCode): Promise<Buffer> {
  const reader = response.body?.getReader()
  if (!reader) return Buffer.alloc(0)
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > max) {
      await reader.cancel().catch(() => undefined)
      throw new ArchiveError(over)
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks)
}

/** A message's held bytes with the type and name the server declared; both are claims, never trusted for rendering. */
export type ArchivedMedia = PlatformHeldAttachment

/** A file name from `Content-Disposition`'s `filename*=UTF-8''…`, the one form the server sends; undefined otherwise. */
function declaredName(header: string | null): string | undefined {
  const encoded = header?.match(/filename\*=UTF-8''([^;\s]{1,2048})/i)?.[1]
  if (!encoded) return undefined
  try {
    return decodeURIComponent(encoded).slice(0, 512) || undefined
  } catch {
    return undefined
  }
}

/** One archive server, asked with its access token; the token never leaves this object. */
export class WeComArchiveClient {
  readonly serverUrl: string
  private readonly token: string
  private readonly policy: () => EgressPolicy
  private readonly usable: boolean

  constructor(
    archive: Pick<IntegrationWeComArchive, 'serverUrl' | 'token'>,
    private readonly deps: ArchiveClientDeps = {}
  ) {
    this.policy = deps.policy ?? (() => archiveEgressPolicy())
    const checked = checkArchiveServerUrl(archive.serverUrl, this.policy())
    // An address the guard refuses is kept unusable, so every request reports it instead of dialing.
    this.serverUrl = checked ?? archive.serverUrl
    this.usable = checked !== undefined
    this.token = archive.token
  }

  /** Whether this client asks `archive` exactly: the same address and token. */
  serves(archive: Pick<IntegrationWeComArchive, 'serverUrl' | 'token'>): boolean {
    return (
      this.token === archive.token &&
      this.serverUrl === (checkArchiveServerUrl(archive.serverUrl, this.policy()) ?? archive.serverUrl)
    )
  }

  async status(): Promise<ArchiveServerStatus> {
    return serverStatus(this.parse(StatusBody, await this.get('/v1/status', {})))
  }

  /** Archived conversations, most recently active first, at most {@link ARCHIVE_LIST_MAX_PAGES} pages. */
  async conversations(scope: ArchivedConversationScope, activeSince?: string): Promise<PlatformChannelRef[]> {
    const out: PlatformChannelRef[] = []
    let cursor: string | undefined
    const since = timeBound(activeSince)
    for (let page = 0; page < ARCHIVE_LIST_MAX_PAGES; page++) {
      const body = this.parse(
        ConversationsBody,
        await this.get('/v1/conversations', {
          ...(since ? { activeSince: since } : {}),
          ...(scope !== 'all' ? { participant: scope.participant } : {}),
          ...(cursor ? { cursor } : {})
        })
      )
      out.push(...body.conversations.map(conversationRef))
      cursor = body.nextCursor ?? undefined
      if (!cursor) break
    }
    return out
  }

  /** One page of an archived conversation, newest first, within the existing bounds of 1–200 messages. */
  async messages(channel: string, options: PlatformChannelHistoryOptions = {}): Promise<PlatformChannelHistoryPage> {
    if (!isArchiveChannel(channel)) throw new ArchiveError('not_found')
    const limit = Math.min(200, Math.max(1, Math.trunc(options.limit ?? ARCHIVE_HISTORY_DEFAULT_LIMIT)))
    const oldest = timeBound(options.oldest)
    const latest = timeBound(options.latest)
    const key = channel.slice(ARCHIVE_CHANNEL_PREFIX.length)
    const body = this.parse(
      MessagesBody,
      await this.get(`/v1/conversations/${encodeURIComponent(key)}/messages`, {
        limit: String(limit),
        ...(oldest ? { oldest } : {}),
        ...(latest ? { latest } : {}),
        ...(options.cursor ? { cursor: options.cursor } : {})
      })
    )
    const nextCursor = body.nextCursor ?? undefined
    return {
      messages: body.messages.slice(0, limit).map((row) => historyMessage(row, options.withMedia === true)),
      hasMore: nextCursor !== undefined,
      ...(nextCursor ? { nextCursor } : {})
    }
  }

  /** One held item of a message, item 0 by default, read to at most `maxBytes`; `not_found` when the archive holds none. */
  async media(
    channel: string,
    messageId: string,
    index = 0,
    maxBytes = NOTES_SOURCE_MEDIA_MAX_BYTES
  ): Promise<ArchivedMedia> {
    if (!isArchiveChannel(channel) || !messageId || messageId.length > ID_MAX_CHARS) throw new ArchiveError('not_found')
    if (!Number.isInteger(index) || index < 0 || index > 999) throw new ArchiveError('not_found')
    const key = channel.slice(ARCHIVE_CHANNEL_PREFIX.length)
    // Item 0 keeps the path a server that predates several items answers.
    const path = `/v1/conversations/${encodeURIComponent(key)}/messages/${encodeURIComponent(messageId)}/media${index ? `/${index}` : ''}`
    const response = await this.request(path, {}, '*/*')
    const declared = Number(response.headers.get('content-length') ?? NaN)
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel().catch(() => undefined)
      throw new ArchiveError('too_large')
    }
    const bytes = await cappedBytes(response, maxBytes, 'too_large')
    if (!bytes.byteLength) throw new ArchiveError('not_found')
    const type = (response.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase()
    const name = declaredName(response.headers.get('content-disposition'))
    return {
      bytes,
      contentType: /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(type) && type.length <= 128 ? type : 'application/octet-stream',
      ...(name ? { name } : {})
    }
  }

  /** A group by its WeCom id, archived or not; undefined when the server knows no such group or predates the request. */
  async group(id: string): Promise<ArchivedGroup | undefined> {
    try {
      return this.parse(GroupBody, await this.get(`/v1/groups/${encodeURIComponent(id)}`, {}))
    } catch (error) {
      if (error instanceof ArchiveError && error.code === 'not_found') return undefined
      throw error
    }
  }

  /** A member's name as the organization wrote it; undefined when the server knows no such member or predates the request. */
  async person(id: string): Promise<string | undefined> {
    try {
      return this.parse(PersonBody, await this.get(`/v1/users/${encodeURIComponent(id)}`, {})).name.trim() || undefined
    } catch (error) {
      if (error instanceof ArchiveError && error.code === 'not_found') return undefined
      throw error
    }
  }

  private parse<T>(schema: z.ZodType<T>, raw: unknown): T {
    const parsed = schema.safeParse(raw)
    if (!parsed.success) throw new ArchiveError('invalid_response')
    return parsed.data
  }

  private async get(path: string, query: Record<string, string>): Promise<unknown> {
    const response = await this.request(path, query, 'application/json')
    const text = (await cappedBytes(response, ARCHIVE_MAX_RESPONSE_BYTES, 'invalid_response')).toString('utf8')
    try {
      return JSON.parse(text) as unknown
    } catch {
      throw new ArchiveError('invalid_response')
    }
  }

  private async request(path: string, query: Record<string, string>, accept: string): Promise<Response> {
    if (!this.usable) throw new ArchiveError('address_refused')
    const search = new URLSearchParams(query).toString()
    const url = `${this.serverUrl}${path}${search ? `?${search}` : ''}`
    const timeout = AbortSignal.timeout(this.deps.timeoutMs ?? ARCHIVE_REQUEST_TIMEOUT_MS)
    const signal = this.deps.signal ? AbortSignal.any([this.deps.signal, timeout]) : timeout
    let response: Response
    try {
      const init = {
        method: 'GET',
        headers: { Authorization: `Bearer ${this.token}`, Accept: accept },
        // A redirect is an answer outside the contract, never followed with the token.
        redirect: 'manual' as const,
        signal
      }
      response = this.deps.fetchImpl
        ? await this.deps.fetchImpl(url, init)
        : ((await undiciFetch(url, { ...init, dispatcher: archiveDispatcher() })) as unknown as Response)
    } catch (error) {
      throw new ArchiveError(blockedByGuard(error) ? 'address_refused' : 'unreachable')
    }
    if (response.status === 401 || response.status === 403) throw new ArchiveError('unauthorized')
    if (response.status === 404) throw new ArchiveError('not_found')
    if (response.status === 400) throw new ArchiveError('bad_request')
    if (response.status >= 500) throw new ArchiveError('server_error')
    if (response.status !== 200) throw new ArchiveError('invalid_response')
    return response
  }
}
