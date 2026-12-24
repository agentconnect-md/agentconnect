import { z } from 'zod'
import { WORKSPACE_UPLOADS_DIR } from '@agentconnect.md/protocol'
import type { PlatformThreadMessage, PlatformUserProfile } from '../../platforms/contract.js'
import { platformLabel } from '../../platforms/read-ports.js'
import { sniffSharedImage } from '../../images/sniff.js'
import { GETTING_TO_KNOW_DAYS, GETTING_TO_KNOW_MAX_MESSAGES, withinWindow } from '../../assistant/getting-to-know.js'
import { isGettingToKnowCoordinate, isResearchCoordinate } from '../../session/subsession-coordinate.js'
import type { McpContentResult, MessageGateway, SessionContext } from './context.js'
import {
  ambiguousIntegrations,
  askOnlyWithChannel,
  askWhichIntegration,
  integrationsOnPlatform,
  MULTI_INTEGRATION_NOTE,
  resolveGatewayForPlatform,
  type GatewayDeps
} from './gateway.js'
import type { AskDeps } from '../ask.js'
import { archivedReadScope, DIRECTORY_CLOSED, directoryReadAllowed, type PlaceAccessDeps } from './place-gate.js'
import { routedReadBot, toolPlatform } from './channel-names.js'
import { optionalBoundedInt, optionalString, parseArgs, requiredString } from './args.js'

const DEFAULT_MAX_ATTACHMENT_BYTES = 8 * 1024 * 1024

/** `listKnownUsers` arguments — history-backed, so the bot comes from the session or the ask below, never from tool input. */
export const LIST_KNOWN_USERS_ARGS = z.object({ platform: optionalString('platform') })

/** `listChannels` arguments. */
export const LIST_CHANNELS_ARGS = z.object({
  platform: optionalString('platform'),
  integrationId: optionalString('integrationId'),
  activeSince: optionalString('activeSince')
})

/** `listChannelMembers` arguments; `channel` defaults to the current one on the same platform. */
export const LIST_CHANNEL_MEMBERS_ARGS = z.object({
  platform: optionalString('platform'),
  integrationId: optionalString('integrationId'),
  channel: optionalString('channel')
})

/** `getUserProfile` arguments. */
export const GET_USER_PROFILE_ARGS = z.object({
  platform: optionalString('platform'),
  integrationId: optionalString('integrationId'),
  user: requiredString('user')
})

/** `lookupUserByEmail` arguments: port-gated, so the session's own platform, with an optional bot selector. */
export const LOOKUP_USER_BY_EMAIL_ARGS = z.object({
  integrationId: optionalString('integrationId'),
  email: requiredString('email').regex(/^[^\s@]+@[^\s@]+$/, 'email must be an email address')
})

/** `getChannelHistory` arguments; `channel` defaults to the current one on the same platform. */
export const GET_CHANNEL_HISTORY_ARGS = z.object({
  platform: optionalString('platform'),
  integrationId: optionalString('integrationId'),
  channel: optionalString('channel'),
  cursor: optionalString('cursor'),
  limit: optionalBoundedInt('limit', 1, 200),
  oldest: optionalString('oldest'),
  latest: optionalString('latest'),
  attachment: z
    .object({ messageId: requiredString('attachment.messageId'), index: z.number().int().min(0).max(999) })
    .strict()
    .optional()
})

/** `getThreadHistory` arguments; `channel` defaults to the current one on the same platform. */
export const GET_THREAD_HISTORY_ARGS = z.object({
  integrationId: optionalString('integrationId'),
  channel: optionalString('channel'),
  thread: requiredString('thread'),
  limit: optionalBoundedInt('limit', 1, 200),
  oldest: optionalString('oldest'),
  latest: optionalString('latest')
})

const DEFAULT_THREAD_HISTORY_LIMIT = 100

/** Every platform's credentialed attachment read (`readSlackFile`, `readTelegramFile`, …). */
export const READ_ATTACHMENT_ARGS = z.object({
  url: requiredString('url'),
  mimeType: optionalString('mimeType')
})

/** The platform-neutral read deps: live gateways plus the history-backed fallbacks for platforms whose bot API cannot enumerate chats or users. `AskDeps` is restated rather than inherited by accident: these reads ask on their OWN (`historyBot`), not only through the resolver. */
export interface PlatformReadDeps extends GatewayDeps, AskDeps {
  /** Resolve the narrower authenticated-download port for platforms without the generic reply gateway. */
  attachmentReaderFor?: (integrationId: string) => Pick<MessageGateway, 'downloadFile' | 'getFileInfo'> | undefined
  /** Conversation targets this agent has been triggered in on a platform, from local session history; backs the `listChannels` fallback for platforms whose bot API can't enumerate chats (Telegram), and absent ⇒ no fallback (the empty live list stands). `integrationId` scopes the answer to ONE physical bot's history; omitted ⇒ the agent's only bot on the platform, and nothing at all when it has several. */
  observedChannels?: (
    agentId: string,
    platform: string,
    integrationId?: string
  ) => Promise<{ id: string; name?: string }[]>
  /** Users this agent has been triggered by on a platform, from local session history; backs `listKnownUsers` so an agent can find a user id to DM where there is no user directory to search. `integrationId` scopes it to one bot, as above. */
  observedUsers?: (
    agentId: string,
    platform: string,
    integrationId?: string
  ) => Promise<{ id: string; name?: string }[]>
  /** A directory builder's history read (assistant-mode.md §5.17): records its human senders and answers each one's key, or undefined where the round builds nothing. */
  directoryReads?: (
    ctx: SessionContext,
    read: { platform: string; integrationId: string | undefined; channel: string; senders: readonly string[] }
  ) => Promise<ReadonlyMap<string, string> | undefined>
  /** Organization research's history reads (assistant-mode.md §5.15): why a channel is refused, and its bound per channel and round, at most `want`. */
  researchHistory?: {
    refusal(
      ctx: SessionContext,
      read: { integrationId: string | undefined; channel: string }
    ): Promise<string | undefined>
    since(): number
    grant(ctx: SessionContext, read: { integrationId: string | undefined; channel: string }, want: number): number
  }
  /** A getting-to-know task's history bound (assistant-mode.md §5.13): the oldest time it may read, and how many more rows its check may take, at most `want`. */
  gettingToKnowHistory?: {
    since(): number
    grant(ctx: SessionContext, want: number): Promise<number>
  }
  /** Byte cap for `read*File` downloads (defaults to 8 MiB). */
  maxAttachmentBytes?: number
  /** Land a downloaded attachment in the session files directory's `uploads/` (inbound-file-attachments.md §2.4); `name` is already sanitized, and without this a binary can only be summarized. */
  saveAttachment?: (ctx: SessionContext, name: string, bytes: Buffer) => Promise<SaveAttachmentResult>
}

/** Where a saved attachment landed — its absolute path in the runtime's coordinates and its `files:` name — or why it could not. */
export type SaveAttachmentResult =
  | { ok: true; path: string; name: string }
  | { ok: false; reason: 'no-workspace' | 'sandboxed' | 'escape' | 'write-failed'; detail?: string }

/** The area every saved attachment lands in (design §2.4). */
export const ATTACHMENT_UPLOADS_DIR = WORKSPACE_UPLOADS_DIR

/** Best-effort MIME guess from a Slack file URL's extension (used when the caller
 *  doesn't pass a mimeType hint). */
function guessMimeFromUrl(url: string): string | undefined {
  const ext = url.split('?')[0]?.split('.').pop()?.toLowerCase()
  const map: Record<string, string> = {
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    gif: 'image/gif',
    webp: 'image/webp',
    bmp: 'image/bmp',
    svg: 'image/svg+xml',
    txt: 'text/plain',
    md: 'text/markdown',
    json: 'application/json',
    csv: 'text/csv',
    pdf: 'application/pdf',
    zip: 'application/zip',
    gz: 'application/gzip',
    tar: 'application/x-tar',
    doc: 'application/msword',
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    xls: 'application/vnd.ms-excel',
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    ppt: 'application/vnd.ms-powerpoint',
    pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    xml: 'application/xml'
  }
  return ext ? map[ext] : undefined
}

/** Preferred extension for a MIME type whose file name carries none. */
const EXT_FOR_MIME: Record<string, string> = {
  'application/pdf': 'pdf',
  'application/zip': 'zip',
  'application/gzip': 'gz',
  'application/x-tar': 'tar',
  'application/json': 'json',
  'application/xml': 'xml',
  'text/plain': 'txt',
  'text/markdown': 'md',
  'text/csv': 'csv',
  'application/msword': 'doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.ms-excel': 'xls',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.ms-powerpoint': 'ppt',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp'
}

const ATTACHMENT_NAME_MAX = 120

/**
 * The stored name for a downloaded attachment (design §2.1: names are hostile input).
 *
 * Derived from the name the platform reports, else the URL's last path segment — a Slack
 * `url_private` ends in a slug of the file name; a Telegram `file_id` has none and gets a
 * generated one. Path separators, `..`, control characters, leading dots and the marker delimiters are stripped; an empty survivor is named
 * from the MIME type. The result is a single path component, never a path.
 */
export function attachmentFileName(
  url: string,
  mimeType: string,
  fallbackStem = 'attachment',
  reportedName?: string
): string {
  let raw = reportedName ?? ''
  if (!raw)
    try {
      const u = new URL(url)
      raw = decodeURIComponent(u.pathname.split('/').filter(Boolean).pop() ?? '')
    } catch {
      // Not a URL (a Telegram file_id): no name to salvage.
    }
  let name = raw
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[\\/]/g, '_')
    .replace(/[()\[\]<>:"|?*]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '')
  if (name === '..' || name === '.') name = ''
  if (name.length > ATTACHMENT_NAME_MAX) {
    const ext = name.match(/\.[A-Za-z0-9]{1,10}$/)?.[0] ?? ''
    name = name.slice(0, ATTACHMENT_NAME_MAX - ext.length) + ext
  }
  if (!name) {
    const ext = EXT_FOR_MIME[mimeType]
    name = ext ? `${fallbackStem}.${ext}` : fallbackStem
  } else if (!/\.[A-Za-z0-9]{1,10}$/.test(name)) {
    const ext = EXT_FOR_MIME[mimeType]
    if (ext) name = `${name}.${ext}`
  }
  return name
}

/** Whose observed history a read may see. */
interface HistoryBot {
  /** The bot to read, and the id a successful result reports back so a follow-up call can name the same one; undefined ⇒ the agent's only bot on the platform, which the daemon resolves and an unqualified follow-up picks anyway. */
  integrationId?: string
  /** Set only when a HUMAN named it, so an empty result can say whose history was empty instead of inviting the same card again. */
  chosen?: string
}

/** #1965 Gap A: which bot's history a history-backed read sees. The guard is {@link ambiguousIntegrations}: this session's own bot answers "whose history", and it is the bot an unqualified `sendMessage` resolves to, so the ids this read returns stay reachable. Genuinely ambiguous (several bots on the target platform, none of them this session's) ⇒ ask the agent's own host over that trusted enum, under the SAME key `resolveGatewayForPlatform` asks with, so a read that resolved a gateway first reuses that answer instead of asking twice. Undefined ⇒ the ask cannot be made, was declined, or named an id we never offered, and the caller falls through to the suppressed result. */
function historyBot(
  ctx: SessionContext,
  deps: PlatformReadDeps,
  platform: string,
  purpose: string
): HistoryBot | undefined {
  const ambiguous = ambiguousIntegrations(ctx, platform)
  // Nothing to guess: this session's own bot on the platform, else the agent's only one there.
  if (ambiguous.length === 0) {
    const own = integrationsOnPlatform(ctx, platform).find((i) => i.id === ctx.integrationId)
    return { ...(own ? { integrationId: own.id } : {}) }
  }
  const chosen = askWhichIntegration(
    deps,
    platform,
    ambiguous.map((i) => i.id),
    purpose
  )
  return chosen ? { integrationId: chosen, chosen } : undefined
}

/** A read a human disambiguated came back empty: name whose history was empty, so the model reports that instead of re-calling the tool and putting the same question in front of the same human again (answers live in the SDK's per-call state, so a fresh call always asks afresh). */
function emptyHistoryNote(platform: string, integrationId: string): string {
  return (
    `The \`${integrationId}\` ${platformLabel(platform)} bot has no observed history. That is this bot's answer ` +
    'and not a platform-wide one, and re-calling this tool asks the human the same question again.'
  )
}

// Known-users discovery is history-backed (no live gateway needed, so it works even if that platform's connection is momentarily down) — a memory of who has messaged this agent, for platforms with no user directory to search (Telegram/Discord). What a caller gets is ONE physical bot's history: a chat reached via bot A is not reachable by bot B, so the bot is this session's own where that is one of them, and otherwise the read asks its own host (#1965 Gap A) instead of returning ids that may belong to another. Replay-safe by POSITION: nothing above the ask but argument parsing.
export async function listKnownUsers(
  ctx: SessionContext,
  args: Record<string, unknown>,
  deps: PlatformReadDeps
): Promise<unknown> {
  const platform = parseArgs(LIST_KNOWN_USERS_ARGS, args).platform ?? ctx.platform
  if (integrationsOnPlatform(ctx, platform).length === 0) throw new Error(`this agent has no ${platform} integration`)
  const bot = historyBot(ctx, deps, platform, 'list the users it has seen')
  // No answer to be had: today's exact result, note included.
  if (!bot) return { platform, users: [], note: MULTI_INTEGRATION_NOTE }
  const users = (await deps.observedUsers?.(ctx.agentId, platform, bot.integrationId)) ?? []
  const note = bot.chosen !== undefined && users.length === 0 ? emptyHistoryNote(platform, bot.chosen) : undefined
  // Naming the bot read is what lets the answer outlive this call: the ask lives in the SDK's per-call state, so without it a follow-up would resolve to another bot and find these ids unreachable.
  return {
    platform,
    ...(bot.integrationId ? { integrationId: bot.integrationId } : {}),
    users,
    ...(note ? { note } : {})
  }
}

// Platform-neutral READ tools: like the send path they route by a `platform` argument (defaulting to the current session's) to ANY platform the agent is connected to, so an agent handling a Telegram chat can discover Slack channel/user ids to cross-post — resolved BEFORE the session-gateway gate so the target need not be the integration that triggered this session. SECURITY: the candidate set comes from the trusted session snapshot, never tool input.
export async function listChannels(
  ctx: SessionContext,
  args: Record<string, unknown>,
  deps: PlatformReadDeps & Pick<PlaceAccessDeps, 'readAskers' | 'readLookups'>
): Promise<unknown> {
  const parsed = parseArgs(LIST_CHANNELS_ARGS, args)
  const platform = parsed.platform ?? ctx.platform
  const suppressed = { platform, channels: [], source: 'observed', note: MULTI_INTEGRATION_NOTE }
  const observedResult = async (bot: HistoryBot) => {
    const channels = (await deps.observedChannels?.(ctx.agentId, platform, bot.integrationId)) ?? []
    const note = bot.chosen !== undefined && channels.length === 0 ? emptyHistoryNote(platform, bot.chosen) : undefined
    return {
      platform,
      // The bot these ids belong to, so a follow-up call can name it instead of resolving to another bot (the ask itself lives only in this call's state).
      ...(bot.integrationId ? { integrationId: bot.integrationId } : {}),
      channels,
      // Where the returned list came from: an empty fallback leaves the (equally empty) live answer standing.
      source: channels.length > 0 ? 'observed' : 'live',
      ...(note ? { note } : {})
    }
  }
  // THE REPLAY RULE, positionally: the ask is now inside `resolveGatewayForPlatform`, BEFORE this live enumeration — so the asking round spends no platform call, the answering round spends exactly one, and it spends it on the bot the human named rather than on whichever candidate came first.
  const { gw, integrationId: actedAs } = resolveGatewayForPlatform(ctx, deps, platform, parsed.integrationId, {
    ask: true,
    purpose: 'list channels'
  })
  // A live list is one bot's channels exactly as the observed one is, so it names its bot on the same rule: omitted only where nothing was picked — a single bot on that platform, which is the one an unqualified follow-up resolves to anyway.
  const scoped = parsed.integrationId !== undefined || integrationsOnPlatform(ctx, platform).length > 1
  // Archived conversations are listed only within what the read rule lets every person asking reach.
  const archived = gw.isArchivedConversation ? await archivedReadScope(ctx, deps) : undefined
  const listed = await gw.listChannels(
    archived ? { archived, ...(parsed.activeSince ? { activeSince: parsed.activeSince } : {}) } : undefined
  )
  const readOnly = listed.filter((channel) => channel.readOnly === true)
  const live = listed.filter((channel) => channel.readOnly !== true)
  const withArchived = <T extends { channels: unknown[] }>(result: T): T =>
    readOnly.length > 0 ? { ...result, channels: [...result.channels, ...readOnly] } : result
  // A platform whose bot API can't enumerate chats (Telegram) returns []; fall back to the chats this agent has actually been active in, from local session history.
  if (live.length > 0)
    return withArchived({ platform, ...(scoped ? { integrationId: actedAs } : {}), channels: live, source: 'live' })
  // The fallback is ONE physical bot's history: a named integration IS that bot (what the suppression note asks for), otherwise this session's own bot, otherwise the host's answer.
  if (parsed.integrationId) return withArchived(await observedResult({ integrationId: parsed.integrationId }))
  const bot = historyBot(ctx, deps, platform, 'list the chats it has been active in')
  return withArchived(bot ? await observedResult(bot) : suppressed)
}

export async function listChannelMembers(
  ctx: SessionContext,
  args: Record<string, unknown>,
  deps: PlatformReadDeps
): Promise<unknown> {
  const parsed = parseArgs(LIST_CHANNEL_MEMBERS_ARGS, args)
  const platform = parsed.platform ?? ctx.platform
  const { gw, sameConvo } = resolveGatewayForPlatform(
    ctx,
    deps,
    platform,
    parsed.integrationId,
    askOnlyWithChannel(parsed.channel, 'list the members of this channel')
  )
  // The current channel only defaults in for a same-platform read; a different platform has no meaningful "current channel", so `channel` is required there.
  const channel = parsed.channel ?? (sameConvo ? ctx.channel : undefined)
  if (!channel)
    throw new Error(`channel is required to list members on ${platform} (a different platform than this session)`)
  return { platform, channel, members: await gw.listMembers(channel) }
}

/** The profile fields the workspace directory adds beyond a name; shared only where {@link directoryReadAllowed} says. */
const DIRECTORY_FIELDS = ['title', 'statusText', 'statusEmoji', 'statusExpiresAt', 'deleted'] as const

const DIRECTORY_WITHHELD =
  'title, status and deactivation are left out: they are shared only on a turn full members of this workspace ' +
  'started, in a conversation not shared with another organization'

export async function getUserProfile(
  ctx: SessionContext,
  args: Record<string, unknown>,
  deps: PlatformReadDeps & PlaceAccessDeps
): Promise<unknown> {
  const parsed = parseArgs(GET_USER_PROFILE_ARGS, args)
  const platform = parsed.platform ?? ctx.platform
  const { gw, integrationId } = resolveGatewayForPlatform(ctx, deps, platform, parsed.integrationId, {
    ask: true,
    purpose: 'read this user profile'
  })
  const profile = await gw.getUserProfile(parsed.user)
  const held = DIRECTORY_FIELDS.filter((field) => profile[field] !== undefined)
  if (held.length === 0 || (await directoryReadAllowed(ctx, platform, integrationId, deps)))
    return { platform, ...profile }
  const named: Partial<PlatformUserProfile> = { ...profile }
  for (const field of held) delete named[field]
  return { platform, ...named, withheld: DIRECTORY_WITHHELD }
}

/** Resolve a work email to a person on the session's platform; `found: false` is an answer, not a failure. */
export async function lookupUserByEmail(
  ctx: SessionContext,
  args: Record<string, unknown>,
  deps: PlatformReadDeps & PlaceAccessDeps
): Promise<unknown> {
  const parsed = parseArgs(LOOKUP_USER_BY_EMAIL_ARGS, args)
  const platform = ctx.platform
  const { gw, integrationId } = resolveGatewayForPlatform(ctx, deps, platform, parsed.integrationId, {
    ask: true,
    purpose: 'look up a user by email'
  })
  if (!gw.lookupUserByEmail)
    throw new Error(`email lookup is unavailable on this ${platformLabel(platform)} connection`)
  if (!(await directoryReadAllowed(ctx, platform, integrationId, deps)))
    throw new Error(`lookupUserByEmail: ${DIRECTORY_CLOSED} Nothing was looked up.`)
  const user = await gw.lookupUserByEmail(parsed.email.toLowerCase())
  return user ? { platform, found: true, user } : { platform, found: false }
}

/** A getting-to-know task's rows (§5.13), or research's per channel (§5.15): none older than the window or past the message cap; `ended` once a page crossed either. */
async function gettingToKnowRows<T extends { ts: string }>(
  ctx: SessionContext,
  deps: PlatformReadDeps,
  rows: readonly T[],
  read: { integrationId: string | undefined; channel: string }
): Promise<{ rows: T[]; ended: boolean; capped: boolean; research: boolean } | undefined> {
  const research = isResearchCoordinate(ctx.thread)
  if (!isGettingToKnowCoordinate(ctx.thread) && !research) return undefined
  const look = deps.gettingToKnowHistory
  const bound = research ? deps.researchHistory : look
  if (!bound) throw new Error('history reads are unavailable to this task on this daemon')
  const { kept, ended } = withinWindow(rows, bound.since())
  const granted =
    kept.length === 0
      ? 0
      : research
        ? deps.researchHistory!.grant(ctx, read, kept.length)
        : await look!.grant(ctx, kept.length)
  const capped = granted < kept.length
  return { rows: kept.slice(0, granted), ended: ended || capped, capped, research }
}

/** Research reads only an internal public channel its bot is already in, and never joins one (§5.15). */
async function researchReadRefusal(
  ctx: SessionContext,
  deps: PlatformReadDeps,
  read: { integrationId: string | undefined; channel: string }
): Promise<void> {
  if (!isResearchCoordinate(ctx.thread)) return
  const hook = deps.researchHistory
  const refusal = hook ? await hook.refusal(ctx, read) : 'history reads are unavailable to research on this daemon.'
  if (refusal) throw new Error(refusal)
}

/** On a builder round, each row a person typed carries the key their directory entry takes. */
async function withSenderKeys<T extends { sender: string }>(
  ctx: SessionContext,
  deps: PlatformReadDeps,
  read: { platform: string; integrationId: string | undefined; channel: string },
  rows: readonly T[],
  typed: (row: T) => boolean
): Promise<(T & { senderKey?: string })[]> {
  const people = rows.filter(typed)
  const keys = people.length
    ? await deps.directoryReads?.(ctx, { ...read, senders: people.map((r) => r.sender) })
    : undefined
  if (!keys?.size) return [...rows]
  return rows.map((row) => {
    const senderKey = typed(row) ? keys.get(row.sender) : undefined
    return senderKey ? { ...row, senderKey } : row
  })
}

const GETTING_TO_KNOW_CAPPED = `This task has read its ${GETTING_TO_KNOW_MAX_MESSAGES} messages: read no more, and hand back your report with recordCheck.`
const GETTING_TO_KNOW_WINDOW_END = `Older messages are past the ${GETTING_TO_KNOW_DAYS} days this task reads.`
const RESEARCH_CAPPED = `This round has read its ${GETTING_TO_KNOW_MAX_MESSAGES} messages of this channel: read no more of it.`
const RESEARCH_WINDOW_END = `Older messages are past research's ${GETTING_TO_KNOW_DAYS} days.`

/** Read one bounded page of a channel: this session's own by default, or another one the read rule lets the asker see. */
export async function getChannelHistory(
  ctx: SessionContext,
  args: Record<string, unknown>,
  deps: PlatformReadDeps
): Promise<unknown> {
  const parsed = parseArgs(GET_CHANNEL_HISTORY_ARGS, args)
  // The platform and bot the read rule judged; a run whose session sits on another platform, a schedule with no target, names it.
  const platform = toolPlatform(ctx, 'getChannelHistory', parsed)
  const bot = routedReadBot(ctx, deps, 'getChannelHistory', parsed)
  const { gw, sameConvo } = resolveGatewayForPlatform(ctx, deps, platform, bot)
  const channel = parsed.channel ?? (sameConvo ? ctx.channel : undefined)
  if (!channel) throw new Error(`channel is required to read history on ${platform} (another bot than this session's)`)
  if (!gw.getChannelHistory) throw new Error('channel history is unavailable on this connection')
  await researchReadRefusal(ctx, deps, { integrationId: bot, channel })
  if (parsed.attachment) return await readHistoryAttachment(ctx, deps, gw, channel, parsed.attachment)
  const page = await gw.getChannelHistory(channel, {
    ...(parsed.cursor ? { cursor: parsed.cursor } : {}),
    ...(parsed.limit !== undefined ? { limit: parsed.limit } : {}),
    ...(parsed.oldest ? { oldest: parsed.oldest } : {}),
    ...(parsed.latest ? { latest: parsed.latest } : {})
  })
  const read = { platform, integrationId: parsed.integrationId, channel }
  const bounded = await gettingToKnowRows(ctx, deps, page.messages, read)
  const messages = await withSenderKeys(ctx, deps, read, bounded?.rows ?? page.messages, (row) => !row.isBot)
  if (bounded)
    return {
      platform,
      channel,
      messages,
      hasMore: !bounded.ended && page.hasMore,
      ...(!bounded.ended && page.nextCursor ? { nextCursor: page.nextCursor } : {}),
      ...(bounded.ended
        ? {
            note: bounded.capped
              ? bounded.research
                ? RESEARCH_CAPPED
                : GETTING_TO_KNOW_CAPPED
              : bounded.research
                ? RESEARCH_WINDOW_END
                : GETTING_TO_KNOW_WINDOW_END
          }
        : {})
    }
  return {
    platform,
    channel,
    messages,
    hasMore: page.hasMore,
    ...(page.nextCursor ? { nextCursor: page.nextCursor } : {})
  }
}

/** One thread message, projected for the agent. The provider row carries daemon-internal
 *  attribution (`chromeOwnerAgentId`, `appId`) that means nothing to a reader. */
function projectThreadMessage(m: PlatformThreadMessage): unknown {
  const attachments = m.attachments.flatMap((a) => {
    const file = a as { name?: string; mimeType?: string; sourceUrl?: string }
    return file?.name ? [{ name: file.name, mimeType: file.mimeType, url: file.sourceUrl }] : []
  })
  return {
    sender: m.sender,
    ...(m.senderName ? { senderName: m.senderName } : {}),
    ts: m.ts,
    text: m.text,
    isBot: m.isBot,
    ...(m.agentAuthorId ? { agentId: m.agentAuthorId } : {}),
    ...(attachments.length > 0 ? { attachments } : {}),
    ...(m.link ? { link: m.link } : {})
  }
}

/**
 * Read one thread's root + replies — the provider read the daemon already uses to rebuild
 * mid-thread context, handed to the agent for a thread it is NOT answering.
 *
 * Status chrome is dropped: it is this daemon's own streaming placeholders, and a reader
 * asking what a thread says has no use for them. That happens AFTER the provider applied
 * `limit`, so a chrome-heavy thread returns fewer messages than asked for — `truncated`
 * still reports whether the provider had more.
 */
export async function getThreadHistory(
  ctx: SessionContext,
  args: Record<string, unknown>,
  deps: PlatformReadDeps
): Promise<unknown> {
  const parsed = parseArgs(GET_THREAD_HISTORY_ARGS, args)
  const platform = ctx.platform
  const { gw, sameConvo } = resolveGatewayForPlatform(
    ctx,
    deps,
    platform,
    parsed.integrationId,
    askOnlyWithChannel(parsed.channel, 'read this thread')
  )
  const channel = parsed.channel ?? (sameConvo ? ctx.channel : undefined)
  if (!channel) throw new Error(`channel is required to read a thread on ${platform} (another bot than this session's)`)
  if (!gw.getThreadReplies)
    throw new Error(`thread history is unavailable on this ${platformLabel(platform)} connection`)
  await researchReadRefusal(ctx, deps, { integrationId: parsed.integrationId, channel })
  const readState = { truncated: false }
  const messages = await gw.getThreadReplies(channel, parsed.thread, parsed.limit ?? DEFAULT_THREAD_HISTORY_LIMIT, {
    ...(parsed.oldest ? { oldest: parsed.oldest } : {}),
    ...(parsed.latest ? { latest: parsed.latest } : {}),
    // A tool call reports the platform's own refusal (not_in_channel, thread_not_found)
    // rather than the empty list the daemon's own best-effort backfill settles for.
    throwOnError: true,
    readState
  })
  const shown = messages.filter((m) => !m.chrome)
  const bounded = await gettingToKnowRows(ctx, deps, shown, { integrationId: parsed.integrationId, channel })
  const keyed = await withSenderKeys(
    ctx,
    deps,
    { platform, integrationId: parsed.integrationId, channel },
    bounded?.rows ?? shown,
    (m) => !m.isBot && !m.agentAuthorId
  )
  return {
    platform,
    channel,
    thread: parsed.thread,
    truncated: readState.truncated || (bounded?.capped ?? false),
    messages: keyed.map((m) => ({
      ...(projectThreadMessage(m) as object),
      ...(m.senderKey ? { senderKey: m.senderKey } : {})
    })),
    ...(bounded?.capped ? { note: bounded.research ? RESEARCH_CAPPED : GETTING_TO_KNOW_CAPPED } : {})
  }
}

// Any platform's CREDENTIALED attachment read (`readSlackFile`, `readTelegramFile`, …).
// ONE body for all of them: a platform contributes only the descriptor by declaring the
// read port, and the fetch itself is the Layer-1 `downloadFile` every connection has, on
// the gateway this session is already bound to.
//
// Images come back as viewable image content and small text as text, exactly as before. Any
// OTHER file is saved into the session files directory's `uploads/` (inbound-file-attachments.md §2.4) and the result names it, since a base64 blob is no file the agent's tools can open.
export async function readAttachment(
  ctx: SessionContext,
  args: Record<string, unknown>,
  deps: PlatformReadDeps,
  gw: Pick<MessageGateway, 'downloadFile' | 'getFileInfo'>,
  authorizeFileRead?: (source: { platform: string; integrationId: string; channels: string[] }) => Promise<void>
): Promise<unknown> {
  let { url, mimeType: mimeTypeHint } = parseArgs(READ_ATTACHMENT_ARGS, args)
  let reportedName: string | undefined
  const max = deps.maxAttachmentBytes ?? DEFAULT_MAX_ATTACHMENT_BYTES
  // A bare file ID (the attachment notice's `fileId=`) resolves to its URL; a Telegram file_id has no getFileInfo.
  if (!URL.canParse(url) && gw.getFileInfo && authorizeFileRead && ctx.integrationId) {
    const info = await gw.getFileInfo(url)
    if (!info) throw new Error(`could not find a file with id ${url}`)
    await authorizeFileRead({ platform: ctx.platform, integrationId: ctx.integrationId, channels: info.channels })
    url = info.sourceUrl
    reportedName = info.name
    mimeTypeHint ??= info.mimeType
  }
  const bytes = await gw.downloadFile(url, max)
  if (!bytes) {
    throw new Error(
      `could not download the file at ${url} — it may be inaccessible, larger than ${max} bytes, or the bot ` +
        `may lack permission to read it (e.g. the Slack files:read scope)`
    )
  }
  const mimeType = mimeTypeHint ?? guessMimeFromUrl(url) ?? 'application/octet-stream'
  return await attachmentResult(ctx, deps, bytes, mimeType, attachmentFileName(url, mimeType, undefined, reportedName))
}

/** One item a history message holds, read under the judgement its channel's history read already passed. */
async function readHistoryAttachment(
  ctx: SessionContext,
  deps: PlatformReadDeps,
  gw: Pick<MessageGateway, 'getArchivedMedia'>,
  channel: string,
  attachment: { messageId: string; index: number }
): Promise<unknown> {
  if (!gw.getArchivedMedia) throw new Error('messages of this channel hold no attachments this tool can read')
  const max = deps.maxAttachmentBytes ?? DEFAULT_MAX_ATTACHMENT_BYTES
  let item
  try {
    item = await gw.getArchivedMedia(channel, attachment.messageId, attachment.index, max)
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code
    if (code === 'too_large') throw new Error(`that attachment is larger than ${max} bytes`, { cause: error })
    if (code === 'not_found') throw new Error('that message holds no attachment with this index', { cause: error })
    throw error
  }
  // The declared type is the holder's claim: an image is shown only as the type its own bytes are.
  const declaredImage = item.contentType.startsWith('image/')
  const sniffed = declaredImage ? sniffSharedImage(item.bytes) : undefined
  const image = sniffed === 'image/svg+xml' ? undefined : sniffed
  const mimeType = image ?? (declaredImage ? 'application/octet-stream' : item.contentType)
  const stem = `attachment-${attachment.index}`
  return await attachmentResult(ctx, deps, item.bytes, mimeType, attachmentFileName('', mimeType, stem, item.name))
}

/** Bytes handed to the agent: an image viewable, text as text, any other file saved to the session uploads under `name`. */
async function attachmentResult(
  ctx: SessionContext,
  deps: PlatformReadDeps,
  bytes: Buffer,
  mimeType: string,
  name: string
): Promise<unknown> {
  if (mimeType.startsWith('image/')) {
    const result: McpContentResult = {
      mcpContent: [{ type: 'image', data: bytes.toString('base64'), mimeType }]
    }
    return result
  }
  if (mimeType.startsWith('text/') || mimeType === 'application/json' || mimeType === 'text/csv') {
    const result: McpContentResult = { mcpContent: [{ type: 'text', text: bytes.toString('utf8') }] }
    return result
  }
  // Non-image binary: land it in the session's uploads and hand back the path.
  const size = `${bytes.byteLength} bytes of ${mimeType}`
  if (!deps.saveAttachment) {
    const result: McpContentResult = {
      mcpContent: [
        {
          type: 'text',
          text: `Downloaded ${size} (binary — not shown inline, and this daemon cannot save it to the session files).`
        }
      ]
    }
    return result
  }
  const saved = await deps.saveAttachment(ctx, name, bytes)
  if (!saved.ok) {
    const why =
      saved.reason === 'no-workspace'
        ? 'this session has no files directory to save it to'
        : saved.reason === 'sandboxed'
          ? 'the sandbox workspace is unreachable right now (retry may help)'
          : saved.reason === 'escape'
            ? 'the file name could not be placed safely'
            : `the write failed${saved.detail ? `: ${saved.detail}` : ''}`
    const result: McpContentResult = {
      mcpContent: [{ type: 'text', text: `Downloaded ${size}, but ${why}. Binary content is not shown inline.` }]
    }
    return result
  }
  const result: McpContentResult = {
    mcpContent: [
      {
        type: 'text',
        text:
          `Saved ${size} to \`${saved.path}\` (\`${saved.name}\`), outside the repository. ` +
          `Open it with your file tools or shell — e.g. a PDF with a text extractor, a spreadsheet with a parser.`
      }
    ]
  }
  return result
}

/** The session's own conversation, read through the gateway it is already bound to. */
export async function getCurrentChannel(
  ctx: SessionContext,
  gw: MessageGateway,
  deliveryThread: string,
  deliveryChannel = ctx.channel
): Promise<unknown> {
  const info = await gw.getChannelInfo(deliveryChannel).catch(() => undefined)
  // What the model is told its thread is must be something it can post back to.
  return {
    channel: deliveryChannel,
    thread: deliveryThread,
    name: info?.name ?? null,
    isIm: info?.isIm ?? null,
    ...(info?.topic ? { topic: info.topic } : {}),
    ...(info?.description ? { description: info.description } : {})
  }
}
