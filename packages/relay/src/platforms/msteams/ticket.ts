// Conversation tickets (teams-integration.md §8.5): what a verified inbound activity proves, signed so any relay can check it later without a table.
import { createHmac, timingSafeEqual } from 'node:crypto'
import { MSTEAMS_SERVICE_HOSTS, msTeamsImageUrl } from '@agentconnect.md/message'
import { MSTEAMS_TICKET_MAX } from '@agentconnect.md/protocol'

const VERSION = 't1'
const IMAGE_VERSION = 'i1'
const MEDIA_CONTEXT = 'agentconnect.msteams-media-ticket.v1'

/** A service URL the relay may send a token to: https on the default port, an allowlisted host, and nothing but a path. */
export function allowedMsTeamsServiceUrl(serviceUrl: string): boolean {
  let url: URL
  try {
    url = new URL(serviceUrl)
  } catch {
    return false
  }
  return (
    url.protocol === 'https:' &&
    url.port === '' &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash &&
    MSTEAMS_SERVICE_HOSTS.has(url.hostname.toLowerCase())
  )
}

/** A raw conversation ID's conversation: a channel thread's `;messageid=` suffix is dropped, so one ticket covers every thread. */
export function msTeamsTicketConversation(conversationId: string): string {
  return conversationId.split(';')[0]!
}

/** What a ticket binds besides its own content: the bot row and the tenant its assignment serves. */
export interface MsTeamsTicketBinding {
  botId: string
  tenantId: string
}

/** What a ticket vouches for: the conversation and the service URL its activity arrived from. */
export interface MsTeamsTicketed {
  conversationId: string
  serviceUrl: string
}

function mac(key: Buffer, binding: MsTeamsTicketBinding, ticketed: MsTeamsTicketed): Buffer {
  return createHmac('sha256', key)
    .update(
      JSON.stringify([
        VERSION,
        binding.botId,
        binding.tenantId.toLowerCase(),
        ticketed.conversationId,
        ticketed.serviceUrl
      ])
    )
    .digest()
}

/** `t1.<base64url [conversationId, serviceUrl]>.<base64url MAC>`; undefined for a service URL no token may go to, or one too long to carry. */
export function mintMsTeamsTicket(
  key: Buffer,
  binding: MsTeamsTicketBinding,
  raw: { conversationId: string; serviceUrl: string }
): string | undefined {
  if (!allowedMsTeamsServiceUrl(raw.serviceUrl)) return undefined
  const ticketed = { conversationId: msTeamsTicketConversation(raw.conversationId), serviceUrl: raw.serviceUrl }
  const payload = Buffer.from(JSON.stringify([ticketed.conversationId, ticketed.serviceUrl])).toString('base64url')
  const ticket = `${VERSION}.${payload}.${mac(key, binding, ticketed).toString('base64url')}`
  return ticket.length <= MSTEAMS_TICKET_MAX ? ticket : undefined
}

/** The conversation and service URL a ticket vouches for, when its MAC holds for this bot and tenant; undefined otherwise. */
export function openMsTeamsTicket(
  key: Buffer,
  binding: MsTeamsTicketBinding,
  ticket: string
): MsTeamsTicketed | undefined {
  const [version, payload, tag, ...rest] = ticket.split('.')
  if (version !== VERSION || !payload || !tag || rest.length > 0) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
  } catch {
    return undefined
  }
  if (!Array.isArray(parsed) || parsed.length !== 2) return undefined
  const [conversationId, serviceUrl] = parsed as unknown[]
  if (typeof conversationId !== 'string' || typeof serviceUrl !== 'string' || !conversationId) return undefined
  const ticketed = { conversationId, serviceUrl }
  const expected = mac(key, binding, ticketed)
  const given = Buffer.from(tag, 'base64url')
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return undefined
  return allowedMsTeamsServiceUrl(serviceUrl) ? ticketed : undefined
}

function imageMac(key: Buffer, binding: MsTeamsTicketBinding, url: string): Buffer {
  return createHmac('sha256', key)
    .update(JSON.stringify([IMAGE_VERSION, binding.botId, binding.tenantId, url]))
    .digest()
}

const sameMac = (given: Buffer, expected: Buffer) =>
  given.length === expected.length && timingSafeEqual(given, expected)

/** A ticket for a pasted image a verified activity of this bot and tenant named (§4.8), without which a daemon could name another tenant's; undefined for any other URL. */
export function mintMsTeamsImageTicket(key: Buffer, binding: MsTeamsTicketBinding, url: string): string | undefined {
  return msTeamsImageUrl(url) ? `${IMAGE_VERSION}.${imageMac(key, binding, url).toString('base64url')}` : undefined
}

/** Whether an image ticket's MAC holds for this bot, tenant and URL. */
export function checkMsTeamsImageTicket(
  key: Buffer,
  binding: MsTeamsTicketBinding,
  url: string,
  ticket: string
): boolean {
  const [version, tag, ...rest] = ticket.split('.')
  if (version !== IMAGE_VERSION || !tag || rest.length > 0 || !msTeamsImageUrl(url)) return false
  return sameMac(Buffer.from(tag, 'base64url'), imageMac(key, binding, url))
}

/** What a media ticket in a download URL lets its holder read: one image as one row's bot, within a bound, until it expires. */
export interface MsTeamsMediaClaims {
  row: MsTeamsTicketBinding & { agentBotId?: string }
  url: string
  maxBytes: number
  expiresAt: number
}

function mediaMac(key: Buffer, payload: string): Buffer {
  const own = createHmac('sha256', key).update(MEDIA_CONTEXT).digest()
  return createHmac('sha256', own).update(payload).digest()
}

export function signMsTeamsMediaTicket(key: Buffer, claims: MsTeamsMediaClaims): string {
  const { row, url, maxBytes, expiresAt } = claims
  const payload = Buffer.from(
    JSON.stringify([row.botId, row.tenantId, row.agentBotId ?? null, url, maxBytes, expiresAt])
  ).toString('base64url')
  return `${payload}.${mediaMac(key, payload).toString('base64url')}`
}

/** The claims of a media ticket whose MAC holds; its expiry is the caller's to check. */
export function openMsTeamsMediaTicket(key: Buffer, ticket: string): MsTeamsMediaClaims | undefined {
  const [payload, tag, ...rest] = ticket.split('.')
  if (!payload || !tag || rest.length > 0) return undefined
  if (!sameMac(Buffer.from(tag, 'base64url'), mediaMac(key, payload))) return undefined
  // The MAC holds, so the payload is one `signMsTeamsMediaTicket` wrote.
  const [botId, tenantId, agentBotId, url, maxBytes, expiresAt] = JSON.parse(
    Buffer.from(payload, 'base64url').toString('utf8')
  ) as [string, string, string | null, string, number, number]
  return { row: { botId, tenantId, ...(agentBotId ? { agentBotId } : {}) }, url, maxBytes, expiresAt }
}
