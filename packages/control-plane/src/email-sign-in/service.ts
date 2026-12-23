/** Sends a one-time sign-in link to an allowed address (email-link-sign-in.md §3–§5); the identity service mints the token and redeems it. */
import { createHmac } from 'node:crypto'
import type { Clock } from '../domain/clock.js'
import type { SendNoticeMail } from '../platforms/email/notice.js'
import { McpRateLimiter } from '../http/mcp/rate-limit.js'
import { emailSignInMail, emailSignInUrl, type EmailSignInLocale } from './mail.js'
import { checkEmailSignInAddress } from './policy.js'
import type { VerifyCaptcha } from './turnstile.js'

/** How long a link works; the identity service enforces it. */
export const EMAIL_SIGN_IN_TOKEN_TTL_SEC = 10 * 60
/** Links one address is sent in ten minutes, and in a day. */
export const EMAIL_SIGN_IN_ADDRESS_SHORT = { limit: 3, windowMs: 10 * 60_000 }
export const EMAIL_SIGN_IN_ADDRESS_DAY = { limit: 10, windowMs: 24 * 60 * 60_000 }
/** Requests one client address makes in ten minutes, per replica. */
export const EMAIL_SIGN_IN_CLIENT = { total: 10, write: 10, windowMs: 10 * 60_000 }
const DAY_MS = 24 * 60 * 60_000
const PURGE_EVERY_MS = 60 * 60_000

export interface EmailSignInThrottleRepo {
  /** Counts one hit in the key's current window, opening a new window when the last one has run out. */
  hit(key: string, windowMs: number, now: Date): Promise<{ count: number; windowAt: Date }>
  purge(before: Date): Promise<void>
}

export type EmailSignInResult =
  | { kind: 'sent' }
  /** The address's domain signs in through an organization's connection; no link is sent. */
  | { kind: 'sso'; connectorId: string }
  | { kind: 'refused'; reason: 'invalid' | 'subaddress' | 'domain' | 'captcha' }
  | { kind: 'limited'; retryAfterSec: number }
  | { kind: 'unavailable' }

export class EmailSignInService {
  private readonly allowed: ReadonlySet<string>
  private readonly clients: McpRateLimiter
  private purgedAt = 0

  constructor(
    private readonly deps: {
      allowedDomains: readonly string[]
      dailySendLimit: number
      /** Keys the address hashes the counters are filed under. */
      pepper: string
      consoleOrigin: string
      throttle: EmailSignInThrottleRepo
      createToken: (email: string, expiresInSec: number) => Promise<string>
      send: SendNoticeMail
      /** Absent ⇒ the deployment asks for no captcha. */
      verifyCaptcha?: VerifyCaptcha
      ssoConnectorFor?: (email: string) => Promise<{ connectorId: string } | null>
      clock: Clock
      log: { warn(obj: unknown, msg?: string): void }
    }
  ) {
    this.allowed = new Set(deps.allowedDomains)
    this.clients = new McpRateLimiter(deps.clock, EMAIL_SIGN_IN_CLIENT)
  }

  async request(input: {
    email: string
    captchaToken?: string
    clientAddress: string
    locale: EmailSignInLocale
  }): Promise<EmailSignInResult> {
    const address = checkEmailSignInAddress(input.email, this.allowed)
    if (!address.ok) {
      // A domain bound to an organization's connection is answered before the allowlist: it is not on it and still has a way in.
      const sso = address.reason === 'domain' ? await this.deps.ssoConnectorFor?.(input.email) : null
      return sso ? { kind: 'sso', connectorId: sso.connectorId } : { kind: 'refused', reason: address.reason }
    }
    const sso = await this.deps.ssoConnectorFor?.(address.email)
    if (sso) return { kind: 'sso', connectorId: sso.connectorId }

    const clientWait = this.clients.check(input.clientAddress, true)
    if (clientWait !== null) return { kind: 'limited', retryAfterSec: clientWait }

    if (this.deps.verifyCaptcha) {
      if (!input.captchaToken) return { kind: 'refused', reason: 'captcha' }
      try {
        if (!(await this.deps.verifyCaptcha(input.captchaToken, input.clientAddress))) {
          return { kind: 'refused', reason: 'captcha' }
        }
      } catch (err) {
        this.deps.log.warn({ err }, 'email sign-in: captcha check failed')
        return { kind: 'unavailable' }
      }
    }

    const now = new Date(this.deps.clock.now())
    const hash = createHmac('sha256', this.deps.pepper).update(`email-sign-in-v1:${address.email}`).digest('base64url')
    const windows = [
      { key: `a10:${hash}`, ...EMAIL_SIGN_IN_ADDRESS_SHORT },
      { key: `a24:${hash}`, ...EMAIL_SIGN_IN_ADDRESS_DAY },
      { key: 'all24', limit: this.deps.dailySendLimit, windowMs: DAY_MS }
    ]
    // In order, stopping at the first full window, so a refused address does not spend the deployment's budget.
    for (const window of windows) {
      const { count, windowAt } = await this.deps.throttle.hit(window.key, window.windowMs, now)
      if (count > window.limit) {
        if (window.key === 'all24') this.deps.log.warn({}, 'email sign-in: the daily send limit is reached')
        const retryAfterSec = Math.max(1, Math.ceil((windowAt.getTime() + window.windowMs - now.getTime()) / 1000))
        return { kind: 'limited', retryAfterSec }
      }
    }
    this.purge(now)

    try {
      const token = await this.deps.createToken(address.email, EMAIL_SIGN_IN_TOKEN_TTL_SEC)
      const mail = emailSignInMail({
        url: emailSignInUrl(this.deps.consoleOrigin, address.email, token),
        locale: input.locale,
        expiresInMinutes: EMAIL_SIGN_IN_TOKEN_TTL_SEC / 60
      })
      const sent = await this.deps.send({ to: address.email, ...mail })
      if (sent.ok) return { kind: 'sent' }
      this.deps.log.warn({ status: sent.status }, 'email sign-in: the mail provider refused the message')
    } catch (err) {
      this.deps.log.warn({ err }, 'email sign-in: could not send a link')
    }
    return { kind: 'unavailable' }
  }

  // Old windows hold nothing a later hit needs; one replica clears them about hourly.
  private purge(now: Date): void {
    if (now.getTime() - this.purgedAt < PURGE_EVERY_MS) return
    this.purgedAt = now.getTime()
    void this.deps.throttle.purge(new Date(now.getTime() - 2 * DAY_MS)).catch((err: unknown) => {
      this.deps.log.warn({ err }, 'email sign-in: could not clear old counters')
    })
  }
}
