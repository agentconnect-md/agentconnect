/** Sends a one-time sign-in link to an allowed address (email-link-sign-in.md §3–§5); the identity service mints the token and redeems it. */
import { createHmac } from 'node:crypto'
import { isIPv4, isIPv6 } from 'node:net'
import type { Clock } from '../domain/clock.js'
import type { SendNoticeMail } from '../platforms/email/notice.js'
import { McpRateLimiter } from '../http/mcp/rate-limit.js'
import { emailSignInMail, emailSignInUrl, type EmailSignInLocale } from './mail.js'
import { isHostedMail, parseEmailSignInAddress } from './policy.js'
import type { VerifyCaptcha } from './turnstile.js'

/** How long a link works; the identity service enforces it. */
export const EMAIL_SIGN_IN_TOKEN_TTL_SEC = 10 * 60
/** The short window: links one address is sent in it, and requests one client source makes in it per replica. */
export const EMAIL_SIGN_IN_SHORT_WINDOW_MS = 10 * 60_000
const DAY_MS = 24 * 60 * 60_000
/** Links one domain outside the list is sent in a day; an operator lifts it for a company by listing its domain. */
export const HOSTED_DOMAIN_DAILY_LIMIT = 200
const PURGE_EVERY_MS = 60 * 60_000

/** One counted hit: the key and the window `hit` answered with. */
export type EmailSignInHit = { key: string; windowAt: Date }

export interface EmailSignInThrottleRepo {
  /** Counts one hit in the key's current window, opening a new window when the last one has run out. */
  hit(key: string, windowMs: number, now: Date): Promise<{ count: number; windowAt: Date }>
  /** Gives back one hit in each window it was counted in, and nothing where a later window has opened: the link was not sent. */
  release(hits: readonly EmailSignInHit[]): Promise<void>
  purge(before: Date): Promise<void>
}

/** What a client address is counted under: an IPv6 address by its /64, which one subscriber holds whole. */
export function clientSource(reported: string): string {
  // A proxy may write `ip:port` or `[ip]:port`; anything that is no address is one shared source, never a new one per spelling.
  const address = reported
    .trim()
    .replace(/^\[(.+)\](?::\d+)?$/, '$1')
    .replace(/^(\d+\.\d+\.\d+\.\d+):\d+$/, '$1')
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)
  if (mapped) return mapped[1]!
  if (isIPv4(address)) return address
  if (!isIPv6(address)) return 'unknown'
  // A dotted tail stands for two groups.
  const groups = (part: string | undefined) =>
    part ? part.split(':').flatMap((group) => (group.includes('.') ? ['0', '0'] : [group])) : []
  const [head, tail] = address.split('%')[0]!.split('::')
  const [first, last] = [groups(head), groups(tail)]
  const all = [...first, ...Array<string>(Math.max(0, 8 - first.length - last.length)).fill('0'), ...last]
  return `${all
    .slice(0, 4)
    .map((group) => parseInt(group, 16).toString(16))
    .join(':')}::/64`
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
      /** Links one address is sent in a day. */
      addressDailyLimit: number
      /** Links one client source may have one address sent in a day, so no single source spends the address's whole day. */
      addressSourceDailyLimit: number
      /** Links one address is sent in the short window. */
      addressTenMinuteLimit: number
      /** Requests one client source makes in the short window, per replica. */
      sourceTenMinuteLimit: number
      /** The address the identity service signs in for a link asked for this one (`signInAddressFor`); absent, the asked address. */
      signInAddressFor?: (email: string) => Promise<string>
      /** Domains the deployment's own SSO connector signs in, lower-cased: the identity service refuses a link for an address on one. */
      ssoDomains?: readonly string[]
      /** Keys the address hashes the counters are filed under. */
      pepper: string
      consoleOrigin: string
      throttle: EmailSignInThrottleRepo
      createToken: (email: string, expiresInSec: number) => Promise<string>
      send: SendNoticeMail
      /** Absent ⇒ the deployment asks for no captcha. */
      verifyCaptcha?: VerifyCaptcha
      ssoConnectorFor?: (email: string) => Promise<{ connectorId: string } | null>
      /** Set where a domain outside the list may be hosted at a business mail service: its mail exchangers, none where it has no MX record. */
      mailExchangersOf?: (domain: string) => Promise<readonly string[]>
      clock: Clock
      log: { warn(obj: unknown, msg?: string): void }
    }
  ) {
    this.allowed = new Set(deps.allowedDomains)
    this.clients = new McpRateLimiter(deps.clock, {
      total: deps.sourceTenMinuteLimit,
      write: deps.sourceTenMinuteLimit,
      windowMs: EMAIL_SIGN_IN_SHORT_WINDOW_MS
    })
  }

  async request(input: {
    email: string
    captchaToken?: string
    clientAddress: string
    locale: EmailSignInLocale
    /** The asking browser's own id, carried in the link so that browser knows it again. */
    askId?: string
  }): Promise<EmailSignInResult> {
    // Counted first, whatever the request turns out to be: an address that is refused spends its source's window too.
    const source = clientSource(input.clientAddress)
    const clientWait = this.clients.check(source, true)
    if (clientWait !== null) return { kind: 'limited', retryAfterSec: clientWait }

    const address = parseEmailSignInAddress(input.email)
    if (!address.ok) return { kind: 'refused', reason: address.reason }
    // A domain bound to an organization's connection is answered before the allowlist: it is not on it and still has a way in.
    const sso = await this.deps.ssoConnectorFor?.(address.email)
    if (sso) return { kind: 'sso', connectorId: sso.connectorId }
    const listed = this.allowed.has(address.domain)
    // The identity service refuses a link for a domain the deployment's own connector signs in, so its mail exchangers are never asked.
    if (!listed && (!this.deps.mailExchangersOf || this.deps.ssoDomains?.includes(address.domain))) {
      return { kind: 'refused', reason: 'domain' }
    }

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

    // Asked after the captcha, so an anonymous caller cannot have this process resolve names at will.
    if (!listed) {
      try {
        if (!isHostedMail(await this.deps.mailExchangersOf!(address.domain))) {
          return { kind: 'refused', reason: 'domain' }
        }
      } catch (err) {
        // The code alone: the error names the domain, and no address or part of one is logged here.
        const code = (err as NodeJS.ErrnoException).code
        this.deps.log.warn({ code }, 'email sign-in: could not read the mail exchangers of a domain')
        return { kind: 'unavailable' }
      }
    }

    const now = new Date(this.deps.clock.now())
    const mac = (value: string) =>
      createHmac('sha256', this.deps.pepper).update(`email-sign-in-v1:${value}`).digest('base64url')
    // Counted without the dots of the mailbox name: some providers deliver every dotted spelling to one mailbox.
    const [name, domain] = address.email.split('@')
    const counted = `${name!.replaceAll('.', '')}@${domain}`
    const hash = mac(counted)
    const windows = [
      // A domain outside the list is counted whole: one with a catch-all mailbox would otherwise never fill a recipient's window.
      ...(listed ? [] : [{ key: `d24:${mac(domain!)}`, limit: HOSTED_DOMAIN_DAILY_LIMIT, windowMs: DAY_MS }]),
      { key: `s24:${mac(`${counted}\n${source}`)}`, limit: this.deps.addressSourceDailyLimit, windowMs: DAY_MS },
      { key: `a10:${hash}`, limit: this.deps.addressTenMinuteLimit, windowMs: EMAIL_SIGN_IN_SHORT_WINDOW_MS },
      { key: `a24:${hash}`, limit: this.deps.addressDailyLimit, windowMs: DAY_MS },
      { key: 'all24', limit: this.deps.dailySendLimit, windowMs: DAY_MS }
    ]
    // In order, stopping at the first full window: a source past its share does not spend the address's day, nor a refused address the deployment's budget.
    const taken: EmailSignInHit[] = []
    for (const window of windows) {
      // A counter that cannot be counted gives back the ones before it: no link is sent.
      const { count, windowAt } = await this.deps.throttle.hit(window.key, window.windowMs, now).catch(async (err) => {
        await this.release(taken)
        throw err
      })
      taken.push({ key: window.key, windowAt })
      if (count > window.limit) {
        if (window.key === 'all24') this.deps.log.warn({}, 'email sign-in: the daily send limit is reached')
        await this.release(taken)
        const retryAfterSec = Math.max(1, Math.ceil((windowAt.getTime() + window.windowMs - now.getTime()) / 1000))
        return { kind: 'limited', retryAfterSec }
      }
    }
    this.purge(now)

    try {
      // The message goes to the asked address; the token may name the account it belongs to, but not for hosted mail, where whoever runs a company's mail would reach an account that only carries its address on a sign-in method.
      const account = listed ? await this.accountAddress(address.email) : address.email
      const token = await this.deps.createToken(account, EMAIL_SIGN_IN_TOKEN_TTL_SEC)
      const mail = emailSignInMail({
        url: emailSignInUrl(this.deps.consoleOrigin, account, token, input.askId),
        email: account,
        locale: input.locale,
        expiresInMinutes: EMAIL_SIGN_IN_TOKEN_TTL_SEC / 60
      })
      const sent = await this.deps.send({ to: address.email, ...mail })
      if (sent.ok) return { kind: 'sent' }
      this.deps.log.warn({ status: sent.status }, 'email sign-in: the mail provider refused the message')
    } catch (err) {
      this.deps.log.warn({ err }, 'email sign-in: could not send a link')
    }
    await this.release(taken)
    return { kind: 'unavailable' }
  }

  private async accountAddress(asked: string): Promise<string> {
    const account = (await this.deps.signInAddressFor?.(asked)) ?? asked
    if (account === asked) return asked
    // An address a connector signs in, the deployment's or an organization's, is refused a link by the identity service, so none is made for it.
    const domain = account.slice(account.lastIndexOf('@') + 1)
    if (this.deps.ssoDomains?.includes(domain) || (await this.deps.ssoConnectorFor?.(account))) return asked
    return account
  }

  // A request that sent nothing counts against no one; a failed release only leaves the counters one too high.
  private async release(hits: readonly EmailSignInHit[]): Promise<void> {
    await this.deps.throttle.release(hits).catch((err: unknown) => {
      this.deps.log.warn({ err }, 'email sign-in: could not give a counter back')
    })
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
