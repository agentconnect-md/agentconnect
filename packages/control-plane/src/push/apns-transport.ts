// APNs over HTTP/2 with token auth (mobile-push.md §3.3, §5.1): one connection per host, one cached provider token.
import { connect, constants, type ClientHttp2Session, type IncomingHttpHeaders } from 'node:http2'
import type { Clock } from '../domain/clock.js'
import { MAX_AGENT_NAME, MAX_TITLE, PUSH_LOC_KEYS, cut, isUrgent, type PushMessage } from './model.js'
import { signApnsProviderToken, type ApnsSigningKey } from './apns-credential.js'
import { retryAfterMs } from './fcm-transport.js'
import type { PushDeviceAddress, PushSendResult, PushTransport } from './transport.js'

export type ApnsEnvironment = 'sandbox' | 'production'
export const APNS_ORIGINS: Record<ApnsEnvironment, string> = {
  production: 'https://api.push.apple.com',
  sandbox: 'https://api.sandbox.push.apple.com'
}
const SEND_TIMEOUT_MS = 10_000
/** Apple rejects a provider token older than an hour and throttles one renewed more often than every 20 minutes. */
export const APNS_TOKEN_TTL_MS = 50 * 60_000

export interface ApnsTransportOptions {
  key: ApnsSigningKey
  /** Bundle ids this key sends to; each is an `apns-topic`. */
  topics: readonly string[]
  clock: Clock
  /** Overridden only by tests against a fake server. */
  origins?: Record<ApnsEnvironment, string>
}

interface ApnsAnswer {
  status: number
  headers: IncomingHttpHeaders
  body: string
}

export class ApnsTransport implements PushTransport {
  readonly provider = 'apns' as const
  private readonly origins: Record<ApnsEnvironment, string>
  private readonly sessions = new Map<string, ClientHttp2Session>()
  private token: { value: string; mintedAt: number } | undefined
  private minting: Promise<string> | undefined

  constructor(private readonly opts: ApnsTransportOptions) {
    this.origins = opts.origins ?? APNS_ORIGINS
  }

  accepts(appId: string): boolean {
    return this.opts.topics.includes(appId)
  }

  async send(device: PushDeviceAddress, message: PushMessage, expiresAt: Date): Promise<PushSendResult> {
    const origin = this.origins[device.apnsEnvironment ?? 'production']
    const token = await this.providerToken()
    let answer: ApnsAnswer
    try {
      answer = await this.post(
        origin,
        {
          ':method': 'POST',
          ':path': `/3/device/${encodeURIComponent(device.token)}`,
          authorization: `bearer ${token}`,
          'content-type': 'application/json',
          ...apnsHeaders(device.appId, message, expiresAt)
        },
        JSON.stringify(apnsPayload(message))
      )
    } catch {
      return { status: 'retry' }
    }
    if (answer.status === 200) return { status: 'sent' }
    const reason = apnsReason(answer.body)
    // Only an aged-out provider token is minted afresh; Apple throttles renewals.
    if (reason === 'ExpiredProviderToken') this.token = undefined
    const retryAfter = retryAfterMs(headerText(answer.headers['retry-after']) ?? null, this.opts.clock.now())
    return mapApnsError(answer.status, reason, retryAfter)
  }

  /** Close the HTTP/2 connections; a later send opens new ones. */
  close(): void {
    for (const session of this.sessions.values()) session.close()
    this.sessions.clear()
  }

  private providerToken(): Promise<string> {
    const now = this.opts.clock.now()
    if (this.token && now - this.token.mintedAt < APNS_TOKEN_TTL_MS) return Promise.resolve(this.token.value)
    this.minting ??= signApnsProviderToken(this.opts.key, now)
      .then((value) => {
        this.token = { value, mintedAt: now }
        return value
      })
      .finally(() => {
        this.minting = undefined
      })
    return this.minting
  }

  private session(origin: string): ClientHttp2Session {
    const existing = this.sessions.get(origin)
    if (existing && !existing.closed && !existing.destroyed) return existing
    const session = connect(origin)
    const drop = () => {
      if (this.sessions.get(origin) === session) this.sessions.delete(origin)
    }
    // A failed connection surfaces on its streams; the next send reconnects.
    session.on('error', drop)
    session.on('close', drop)
    session.on('goaway', () => {
      drop()
      session.close()
    })
    session.unref()
    this.sessions.set(origin, session)
    return session
  }

  private post(origin: string, headers: Record<string, string>, body: string): Promise<ApnsAnswer> {
    return new Promise((resolve, reject) => {
      const session = this.session(origin)
      const stream = session.request(headers)
      let status: number | undefined
      let responseHeaders: IncomingHttpHeaders = {}
      let text = ''
      let settled = false
      const settle = (error?: Error) => {
        if (settled) return
        settled = true
        if (error || status === undefined) reject(error ?? new Error('APNs closed the stream without a response'))
        else resolve({ status, headers: responseHeaders, body: text })
      }
      // A stalled connection is dropped whole so the next send dials afresh.
      stream.setTimeout(SEND_TIMEOUT_MS, () => {
        settle(new Error('APNs did not answer in time'))
        session.destroy()
      })
      stream.on('response', (h) => {
        status = Number(h[':status'])
        responseHeaders = h
      })
      stream.setEncoding('utf8')
      stream.on('data', (chunk: string) => (text += chunk))
      stream.on('end', () => settle())
      stream.on('error', (err) => settle(err))
      stream.on('close', () => {
        if (stream.rstCode !== undefined && stream.rstCode !== constants.NGHTTP2_NO_ERROR) {
          settle(new Error(`APNs reset the stream (${stream.rstCode})`))
        } else settle()
      })
      stream.end(body)
    })
  }
}

/** The request headers of §5.1: push type, priority, topic, expiry, and the collapse id of an alert. */
export function apnsHeaders(topic: string, message: PushMessage, expiresAt: Date): Record<string, string> {
  const expiration = String(Math.floor(expiresAt.getTime() / 1000))
  if (message.type === 'alert') {
    return {
      'apns-push-type': 'alert',
      'apns-priority': '10',
      'apns-topic': topic,
      'apns-expiration': expiration,
      'apns-collapse-id': message.key
    }
  }
  return { 'apns-push-type': 'background', 'apns-priority': '5', 'apns-topic': topic, 'apns-expiration': expiration }
}

/** The APNs JSON body of §5.1: a localized alert, or a silent background push that clears and sets the badge. */
export function apnsPayload(message: PushMessage): Record<string, unknown> {
  if (message.type === 'alert') {
    const title = message.title !== undefined ? cut(message.title, MAX_TITLE) : undefined
    return {
      aps: {
        alert: {
          'title-loc-key': PUSH_LOC_KEYS[message.kind],
          'title-loc-args': [cut(message.agent, MAX_AGENT_NAME)],
          ...(title !== undefined ? { 'subtitle-loc-key': PUSH_LOC_KEYS.subtitle, 'subtitle-loc-args': [title] } : {})
        },
        'thread-id': message.key,
        badge: message.badge,
        sound: 'default',
        'interruption-level': isUrgent(message.kind) ? 'time-sensitive' : 'active'
      },
      ac: { v: 1, kind: message.kind, orgId: message.orgId, target: message.target }
    }
  }
  return {
    aps: { 'content-available': 1 },
    ac: {
      v: 1,
      clear: message.clear,
      orgId: message.orgId,
      badge: message.badge,
      ...(message.signedOut ? { signedOut: true, ...(message.at ? { at: message.at } : {}) } : {})
    }
  }
}

const GONE_TOKEN_REASONS = new Set(['BadDeviceToken', 'DeviceTokenNotForTopic', 'Unregistered', 'ExpiredToken'])
// Refusals of the provider token itself, the same for every device; anything scoped to one row's host or topic is not here.
const KEY_REASONS = new Set(['InvalidProviderToken', 'ExpiredProviderToken', 'MissingProviderToken'])

/** APNs answers (§3.3): a gone token deletes the device, throttling retries, only a refused provider token pauses. */
export function mapApnsError(
  status: number,
  reason: string | undefined,
  retryAfter: number | undefined
): PushSendResult {
  const message = reason ? `APNs ${status} ${reason}` : `APNs HTTP ${status}`
  if (status === 410 || (status === 400 && reason !== undefined && GONE_TOKEN_REASONS.has(reason))) {
    return { status: 'unregistered' }
  }
  if (status === 429 || status >= 500) {
    return { status: 'retry', ...(retryAfter !== undefined ? { retryAfterMs: retryAfter } : {}) }
  }
  if (status === 403 && reason !== undefined && KEY_REASONS.has(reason)) return { status: 'credentials', message }
  // E.g. BadEnvironmentKeyInToken (a key scoped to the other host) or TopicDisallowed: this message only.
  return { status: 'rejected', message }
}

function apnsReason(body: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(body)
    const reason = (parsed as { reason?: unknown } | null)?.reason
    return typeof reason === 'string' ? reason.slice(0, 100) : undefined
  } catch {
    return undefined
  }
}

function headerText(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value
}
