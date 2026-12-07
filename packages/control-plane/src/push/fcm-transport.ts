// FCM HTTP v1 (mobile-push.md §3.3, §5.1): one cached OAuth token per process, the error mapping of §3.3.
import type { Clock } from '../domain/clock.js'
import { MAX_AGENT_NAME, MAX_TITLE, PUSH_LOC_KEYS, cut, isUrgent, type PushMessage } from './model.js'
import { mintFcmAccessToken, readJsonObject, GOOGLE_OAUTH_TOKEN_URL, type FcmServiceAccount } from './fcm-credential.js'
import type { PushDeviceAddress, PushSendResult, PushTransport } from './transport.js'

export const FCM_API_ROOT = 'https://fcm.googleapis.com'
const SEND_TIMEOUT_MS = 10_000
/** Refresh the access token this long before Google says it expires. */
const TOKEN_REFRESH_MARGIN_MS = 60_000

export interface FcmTransportOptions {
  key: FcmServiceAccount
  /** Android package names this project sends to. */
  appIds: readonly string[]
  clock: Clock
  fetch?: typeof fetch
  /** Overridden only by tests against a fake server. */
  apiRoot?: string
  tokenUrl?: string
}

export class FcmTransport implements PushTransport {
  readonly provider = 'fcm' as const
  private readonly fetchImpl: typeof fetch
  private readonly apiRoot: string
  private readonly tokenUrl: string
  private token: { value: string; expiresAt: number } | undefined
  private minting: Promise<{ value: string } | PushSendResult> | undefined

  constructor(private readonly opts: FcmTransportOptions) {
    this.fetchImpl = opts.fetch ?? fetch
    this.apiRoot = opts.apiRoot ?? FCM_API_ROOT
    this.tokenUrl = opts.tokenUrl ?? GOOGLE_OAUTH_TOKEN_URL
  }

  accepts(appId: string): boolean {
    return this.opts.appIds.includes(appId)
  }

  async send(device: PushDeviceAddress, message: PushMessage, expiresAt: Date): Promise<PushSendResult> {
    const token = await this.accessToken()
    if (!('value' in token)) return token
    const ttlSec = Math.max(1, Math.floor((expiresAt.getTime() - this.opts.clock.now()) / 1000))
    let response: Response
    try {
      response = await this.fetchImpl(
        `${this.apiRoot}/v1/projects/${encodeURIComponent(this.opts.key.projectId)}/messages:send`,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${token.value}`,
            'content-type': 'application/json',
            accept: 'application/json'
          },
          body: JSON.stringify({ message: fcmMessage(device.token, message, ttlSec) }),
          signal: AbortSignal.timeout(SEND_TIMEOUT_MS)
        }
      )
    } catch {
      return { status: 'retry' }
    }
    if (response.ok) return { status: 'sent' }
    const body = await readJsonObject(response)
    const result = mapFcmError(response.status, body, retryAfterMs(response.headers.get('retry-after')))
    // A rejected token means our cached one may be stale; mint afresh next time.
    if (response.status === 401) this.token = undefined
    return result
  }

  private async accessToken(): Promise<{ value: string } | PushSendResult> {
    const now = this.opts.clock.now()
    if (this.token && this.token.expiresAt - TOKEN_REFRESH_MARGIN_MS > now) return { value: this.token.value }
    this.minting ??= this.mint().finally(() => {
      this.minting = undefined
    })
    return this.minting
  }

  private async mint(): Promise<{ value: string } | PushSendResult> {
    const now = this.opts.clock.now()
    const minted = await mintFcmAccessToken(this.opts.key, this.fetchImpl, now, this.tokenUrl)
    if (minted.status === 'ok') {
      this.token = { value: minted.accessToken, expiresAt: now + minted.expiresInSec * 1000 }
      return { value: minted.accessToken }
    }
    if (minted.status === 'key_rejected') return { status: 'credentials', message: minted.message }
    return { status: 'retry' }
  }
}

/** The FCM `message` object: a notification message for an alert, a data-only message for a background push (§5.1). */
export function fcmMessage(token: string, message: PushMessage, ttlSec: number): Record<string, unknown> {
  if (message.type === 'alert') {
    const title = message.title !== undefined ? cut(message.title, MAX_TITLE) : undefined
    return {
      token,
      data: {
        v: '1',
        kind: message.kind,
        orgId: message.orgId,
        target: JSON.stringify(message.target),
        badge: String(message.badge)
      },
      android: {
        priority: 'high',
        ttl: `${ttlSec}s`,
        notification: {
          title_loc_key: PUSH_LOC_KEYS[message.kind],
          title_loc_args: [cut(message.agent, MAX_AGENT_NAME)],
          ...(title !== undefined ? { body_loc_key: PUSH_LOC_KEYS.subtitle, body_loc_args: [title] } : {}),
          tag: message.key,
          channel_id: isUrgent(message.kind) ? 'approvals' : 'replies',
          notification_count: message.badge
        }
      }
    }
  }
  return {
    token,
    data: {
      v: '1',
      orgId: message.orgId,
      clear: JSON.stringify(message.clear),
      badge: String(message.badge),
      ...(message.signedOut ? { signedOut: '1', ...(message.at ? { at: message.at } : {}) } : {})
    },
    android: { priority: 'normal', ttl: `${ttlSec}s` }
  }
}

/** FCM v1 errors (§3.3): the HTTP status first, the `FcmError` detail where the status alone is ambiguous. */
export function mapFcmError(
  status: number,
  body: Record<string, unknown> | undefined,
  retryAfter: number | undefined
): PushSendResult {
  const error = (body?.error ?? {}) as Record<string, unknown>
  const details = Array.isArray(error.details) ? (error.details as Array<Record<string, unknown>>) : []
  const fcmCode = details.map((d) => d.errorCode).find((code): code is string => typeof code === 'string')
  const message = typeof error.message === 'string' ? error.message.slice(0, 300) : `HTTP ${status}`
  if (fcmCode === 'UNREGISTERED') return { status: 'unregistered' }
  // The token belongs to another Firebase project: that registration is wrong, not our credentials.
  if (fcmCode === 'SENDER_ID_MISMATCH') return { status: 'unregistered' }
  if (
    status === 429 ||
    fcmCode === 'QUOTA_EXCEEDED' ||
    status >= 500 ||
    fcmCode === 'UNAVAILABLE' ||
    fcmCode === 'INTERNAL'
  ) {
    return { status: 'retry', ...(retryAfter !== undefined ? { retryAfterMs: retryAfter } : {}) }
  }
  // A 404 without UNREGISTERED is a wrong project, not a gone token.
  if (status === 401 || status === 403 || status === 404 || fcmCode === 'THIRD_PARTY_AUTH_ERROR') {
    return { status: 'credentials', message }
  }
  if (status === 400 && tokenIsInvalid(details, message)) return { status: 'unregistered' }
  return { status: 'rejected', message }
}

function tokenIsInvalid(details: Array<Record<string, unknown>>, message: string): boolean {
  for (const detail of details) {
    const violations = Array.isArray(detail.fieldViolations)
      ? (detail.fieldViolations as Array<Record<string, unknown>>)
      : []
    if (violations.some((v) => v.field === 'message.token')) return true
  }
  return /registration token/i.test(message)
}

/** `Retry-After` as seconds or an HTTP date, in milliseconds. */
export function retryAfterMs(header: string | null, now = Date.now()): number | undefined {
  if (!header) return undefined
  const seconds = Number(header)
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000)
  const at = Date.parse(header)
  return Number.isNaN(at) ? undefined : Math.max(0, at - now)
}
