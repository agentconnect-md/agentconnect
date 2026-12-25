/** A sign-in link goes out only for an allowed address, within every limit, and carries the token in the URL fragment. */
import { describe, expect, it, vi } from 'vitest'
import { FakeClock } from '../../test/fakes/fake-clock.js'
import type { NoticeMail } from '../platforms/email/notice.js'
import { emailSignInMail, emailSignInUrl } from './mail.js'
import {
  EMAIL_SIGN_IN_SHORT_WINDOW_MS,
  EMAIL_SIGN_IN_TOKEN_TTL_SEC,
  EmailSignInService,
  HOSTED_DOMAIN_DAILY_LIMIT,
  clientSource,
  type EmailSignInHit,
  type EmailSignInThrottleRepo
} from './service.js'
import { turnstileFor, turnstileVerifier } from './turnstile.js'

/** The counters in memory, with the repository's fixed-window rule. */
class MemoryThrottle implements EmailSignInThrottleRepo {
  readonly rows = new Map<string, { count: number; windowAt: Date }>()
  async hit(key: string, windowMs: number, now: Date) {
    const row = this.rows.get(key)
    const next =
      !row || row.windowAt.getTime() <= now.getTime() - windowMs
        ? { count: 1, windowAt: now }
        : { count: row.count + 1, windowAt: row.windowAt }
    this.rows.set(key, next)
    return next
  }
  async release(hits: readonly EmailSignInHit[]) {
    for (const { key, windowAt } of hits) {
      const row = this.rows.get(key)
      if (row && row.count > 0 && row.windowAt.getTime() === windowAt.getTime()) {
        this.rows.set(key, { ...row, count: row.count - 1 })
      }
    }
  }
  purge = vi.fn(async (before: Date) => {
    for (const [key, row] of this.rows) if (row.windowAt < before) this.rows.delete(key)
  })
}

const ADDRESS_DAY = 20
const EMAIL_SIGN_IN_ADDRESS_SHORT = { limit: 3, windowMs: EMAIL_SIGN_IN_SHORT_WINDOW_MS }
const EMAIL_SIGN_IN_CLIENT = { total: 10 }
const SOURCE_DAY = 5

function setup(over: Partial<ConstructorParameters<typeof EmailSignInService>[0]> & { dailySendLimit?: number } = {}) {
  const clock = new FakeClock(1_800_000_000_000)
  const throttle = new MemoryThrottle()
  const mails: NoticeMail[] = []
  const createToken = vi.fn(async (_email: string, _ttl: number) => 'tok en/1')
  const warn = vi.fn()
  const service = new EmailSignInService({
    allowedDomains: ['example.test'],
    dailySendLimit: 100,
    addressDailyLimit: ADDRESS_DAY,
    addressSourceDailyLimit: SOURCE_DAY,
    addressTenMinuteLimit: EMAIL_SIGN_IN_ADDRESS_SHORT.limit,
    sourceTenMinuteLimit: EMAIL_SIGN_IN_CLIENT.total,
    pepper: 'p'.repeat(32),
    consoleOrigin: 'https://console.example.test/',
    throttle,
    createToken,
    send: async (mail) => {
      mails.push(mail)
      return { ok: true, status: 200 }
    },
    clock,
    log: { warn },
    ...over
  })
  const request = (email: string, extra: { captchaToken?: string; clientAddress?: string; askId?: string } = {}) =>
    service.request({ email, clientAddress: '192.0.2.1', locale: 'en', ...extra })
  return { clock, throttle, mails, createToken, warn, request, service }
}

describe('EmailSignInService', () => {
  it('sends a link whose fragment carries the address and the token', async () => {
    const h = setup()
    expect(await h.request(' Member@Example.test ')).toEqual({ kind: 'sent' })
    expect(h.createToken).toHaveBeenCalledWith('member@example.test', EMAIL_SIGN_IN_TOKEN_TTL_SEC)
    expect(h.mails).toHaveLength(1)
    expect(h.mails[0]!.to).toBe('member@example.test')
    const url = 'https://console.example.test/auth/email#email=member%40example.test&token=tok+en%2F1'
    expect(h.mails[0]!.text).toContain(url)
    expect(h.mails[0]!.html).toContain(`href="${url.replace(/&/g, '&amp;')}"`)
  })

  it('mails the asked address a link for the account that address belongs to', async () => {
    const signInAddressFor = vi.fn(async () => 'first@example.test')
    const h = setup({ signInAddressFor })
    expect(await h.request('second@example.test', { askId: 'ask-1' })).toEqual({ kind: 'sent' })
    expect(signInAddressFor).toHaveBeenCalledWith('second@example.test')
    // The token and the link name the account; the message goes where it was asked for.
    expect(h.createToken).toHaveBeenCalledWith('first@example.test', EMAIL_SIGN_IN_TOKEN_TTL_SEC)
    expect(h.mails[0]!.to).toBe('second@example.test')
    expect(h.mails[0]!.text).toContain('#email=first%40example.test&token=tok+en%2F1&ask=ask-1')
    expect(h.mails[0]!.html).toContain('sign in as first@example.test.')
  })

  it('makes no link for an account whose own address signs in through its organization’s connection', async () => {
    const h = setup({
      signInAddressFor: async () => 'first@corp.example.test',
      ssoConnectorFor: async (email: string) => (email.endsWith('@corp.example.test') ? { connectorId: 'c1' } : null)
    })
    expect(await h.request('second@example.test')).toEqual({ kind: 'sent' })
    expect(h.createToken).toHaveBeenCalledWith('second@example.test', EMAIL_SIGN_IN_TOKEN_TTL_SEC)
  })

  it('makes no link for an account whose own address the deployment’s connector signs in', async () => {
    const h = setup({ signInAddressFor: async () => 'first@sso.example.test', ssoDomains: ['sso.example.test'] })
    expect(await h.request('second@example.test')).toEqual({ kind: 'sent' })
    expect(h.createToken).toHaveBeenCalledWith('second@example.test', EMAIL_SIGN_IN_TOKEN_TTL_SEC)
  })

  it('sends nothing, and counts nothing, when the account cannot be looked up', async () => {
    const h = setup({
      signInAddressFor: async () => {
        throw new Error('identity service down')
      }
    })
    expect(await h.request('second@example.test')).toEqual({ kind: 'unavailable' })
    expect(h.createToken).not.toHaveBeenCalled()
    expect(h.mails).toHaveLength(0)
    expect([...h.throttle.rows.values()].every((row) => row.count === 0)).toBe(true)
  })

  it('refuses an address it does not accept without minting or sending', async () => {
    const h = setup()
    expect(await h.request('member@other.test')).toEqual({ kind: 'refused', reason: 'domain' })
    expect(await h.request('member+x@example.test')).toEqual({ kind: 'refused', reason: 'subaddress' })
    expect(await h.request('nope')).toEqual({ kind: 'refused', reason: 'invalid' })
    expect(h.createToken).not.toHaveBeenCalled()
    expect(h.throttle.rows.size).toBe(0)
  })

  it('points a domain bound to an organization’s connection at that connector, on the list or off it', async () => {
    const ssoConnectorFor = vi.fn(async (email: string) =>
      email.endsWith('@corp.example.test') || email === 'member@example.test' ? { connectorId: 'c1' } : null
    )
    const h = setup({ ssoConnectorFor })
    expect(await h.request('someone@corp.example.test')).toEqual({ kind: 'sso', connectorId: 'c1' })
    expect(await h.request('member@example.test')).toEqual({ kind: 'sso', connectorId: 'c1' })
    expect(await h.request('other@example.test')).toEqual({ kind: 'sent' })
    expect(h.mails).toHaveLength(1)
  })

  it('caps the links one address is sent in ten minutes and in a day', async () => {
    const h = setup()
    const from = (n: number) => `198.51.100.${n}`
    let client = 0
    const send = () => h.request('member@example.test', { clientAddress: from(client++) })
    for (let i = 0; i < EMAIL_SIGN_IN_ADDRESS_SHORT.limit; i++) expect(await send()).toEqual({ kind: 'sent' })
    expect(await send()).toEqual({ kind: 'limited', retryAfterSec: 600 })
    expect(await h.request('other@example.test', { clientAddress: from(client++) })).toEqual({ kind: 'sent' })

    // Each new ten-minute window admits three more until the day's links are spent.
    let sent = EMAIL_SIGN_IN_ADDRESS_SHORT.limit
    while (sent < ADDRESS_DAY) {
      h.clock.advance(EMAIL_SIGN_IN_ADDRESS_SHORT.windowMs)
      for (let i = 0; i < EMAIL_SIGN_IN_ADDRESS_SHORT.limit && sent < ADDRESS_DAY; i++, sent++) {
        expect(await send()).toEqual({ kind: 'sent' })
      }
    }
    h.clock.advance(EMAIL_SIGN_IN_ADDRESS_SHORT.windowMs)
    expect((await send()).kind).toBe('limited')
    h.clock.advance(24 * 60 * 60_000)
    expect(await send()).toEqual({ kind: 'sent' })
  })

  it('lets one source spend only its share of an address’s day, and leaves the rest to others', async () => {
    const h = setup()
    const send = (clientAddress: string) => h.request('member@example.test', { clientAddress })
    let sent = 0
    while (sent < SOURCE_DAY) {
      for (let i = 0; i < EMAIL_SIGN_IN_ADDRESS_SHORT.limit && sent < SOURCE_DAY; i++) {
        expect(await send('203.0.113.7')).toEqual({ kind: 'sent' })
        sent++
      }
      h.clock.advance(EMAIL_SIGN_IN_ADDRESS_SHORT.windowMs)
    }
    // Its refused requests are counted against no one, so the address still has the rest of its day.
    for (let i = 0; i < 4; i++) {
      expect((await send('203.0.113.7')).kind).toBe('limited')
      h.clock.advance(EMAIL_SIGN_IN_ADDRESS_SHORT.windowMs)
    }
    expect(await send('192.0.2.50')).toEqual({ kind: 'sent' })
    expect(h.mails).toHaveLength(SOURCE_DAY + 1)
    // The same source still reaches another address.
    expect(await h.request('other@example.test', { clientAddress: '203.0.113.7' })).toEqual({ kind: 'sent' })
  })

  it('counts an IPv6 client by its /64', async () => {
    expect(clientSource('2001:db8:1:2:aaaa:bbbb:cccc:dddd')).toBe('2001:db8:1:2::/64')
    expect(clientSource('2001:0DB8:0001:0002::1')).toBe('2001:db8:1:2::/64')
    expect(clientSource('2001:db8::1')).toBe('2001:db8:0:0::/64')
    expect(clientSource('::1')).toBe('0:0:0:0::/64')
    expect(clientSource('::ffff:192.0.2.9')).toBe('192.0.2.9')
    expect(clientSource('192.0.2.9')).toBe('192.0.2.9')
    expect(clientSource('unknown')).toBe('unknown')
    // A port is no part of the source, and what is no address at all is one source.
    expect(clientSource('192.0.2.9:51324')).toBe('192.0.2.9')
    expect(clientSource('[2001:db8:1:2::1]:443')).toBe('2001:db8:1:2::/64')
    expect(clientSource('made-up-1')).toBe(clientSource('made-up-2'))

    const h = setup()
    const from = (host: number) => `2001:db8:1:2::${host.toString(16)}`
    for (let i = 0; i < EMAIL_SIGN_IN_CLIENT.total; i++) {
      expect((await h.request(`member${i}@example.test`, { clientAddress: from(i + 1) })).kind).toBe('sent')
    }
    expect((await h.request('one-more@example.test', { clientAddress: from(99) })).kind).toBe('limited')
    expect((await h.request('one-more@example.test', { clientAddress: '2001:db8:1:3::1' })).kind).toBe('sent')
  })

  it('counts the dotted spellings of a mailbox name as one address', async () => {
    const h = setup({ addressTenMinuteLimit: 2 })
    expect((await h.request('some.one@example.test')).kind).toBe('sent')
    expect((await h.request('someone@example.test')).kind).toBe('sent')
    expect((await h.request('s.o.m.e.o.n.e@example.test')).kind).toBe('limited')
    // Each link still goes to the spelling that was asked for.
    expect(h.mails.map((mail) => mail.to)).toEqual(['some.one@example.test', 'someone@example.test'])
  })

  it('gives back what it counted when a later counter cannot be counted', async () => {
    const h = setup({ addressSourceDailyLimit: 1 })
    const hit = h.throttle.hit.bind(h.throttle)
    let calls = 0
    h.throttle.hit = async (...args) => {
      if (++calls === 2) throw new Error('database down')
      return hit(...args)
    }
    await expect(h.request('a@example.test')).rejects.toThrow('database down')
    expect(h.mails).toHaveLength(0)
    // The source's one link for the address is still there to be sent.
    expect((await h.request('a@example.test')).kind).toBe('sent')
  })

  it('gives nothing back to a window that opened after the hit was counted', async () => {
    const h = setup({ addressTenMinuteLimit: 2 })
    let failing: (() => void) | undefined
    h.createToken.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => (failing = resolve))
      throw new Error('identity service down')
    })
    // The first request is counted, then waits on the identity service past the end of its ten minutes.
    const slow = h.request('a@example.test')
    await vi.waitFor(() => expect(failing).toBeDefined())
    h.clock.advance(EMAIL_SIGN_IN_SHORT_WINDOW_MS)
    expect((await h.request('a@example.test')).kind).toBe('sent')
    expect((await h.request('a@example.test')).kind).toBe('sent')
    failing!()
    expect((await slow).kind).toBe('unavailable')
    // The new window still holds its two links: the failed request's hit belonged to the old one.
    expect((await h.request('a@example.test')).kind).toBe('limited')
  })

  it('counts the short window by the limits the deployment set', async () => {
    const h = setup({ addressTenMinuteLimit: 1, sourceTenMinuteLimit: 3 })
    expect((await h.request('a@example.test')).kind).toBe('sent')
    expect((await h.request('a@example.test')).kind).toBe('limited')
    expect((await h.request('b@example.test')).kind).toBe('sent')
    expect((await h.request('c@example.test')).kind).toBe('limited')
    h.clock.advance(EMAIL_SIGN_IN_SHORT_WINDOW_MS)
    expect((await h.request('a@example.test')).kind).toBe('sent')
  })

  it('counts an address by the limits the deployment set', async () => {
    const h = setup({ addressDailyLimit: 2, addressSourceDailyLimit: 1 })
    expect((await h.request('a@example.test', { clientAddress: '192.0.2.1' })).kind).toBe('sent')
    expect((await h.request('a@example.test', { clientAddress: '192.0.2.1' })).kind).toBe('limited')
    expect((await h.request('a@example.test', { clientAddress: '192.0.2.2' })).kind).toBe('sent')
    expect((await h.request('a@example.test', { clientAddress: '192.0.2.3' })).kind).toBe('limited')
  })

  it('stops at the deployment’s daily limit and says so in the log', async () => {
    const h = setup({ dailySendLimit: 2 })
    expect(await h.request('a@example.test')).toEqual({ kind: 'sent' })
    expect(await h.request('b@example.test')).toEqual({ kind: 'sent' })
    expect((await h.request('c@example.test')).kind).toBe('limited')
    expect(h.warn).toHaveBeenCalledWith({}, 'email sign-in: the daily send limit is reached')
    expect(h.mails).toHaveLength(2)
  })

  it('caps requests from one client address before any counter or message', async () => {
    const h = setup()
    for (let i = 0; i < EMAIL_SIGN_IN_CLIENT.total; i++) {
      expect((await h.request(`member${i}@example.test`)).kind).toBe('sent')
    }
    expect((await h.request('one-more@example.test')).kind).toBe('limited')
    expect(h.mails).toHaveLength(EMAIL_SIGN_IN_CLIENT.total)
  })

  it('counts a request against its source whatever its address, and answers a full source before reading it', async () => {
    const h = setup({
      ssoConnectorFor: async (email: string) => (email.endsWith('@corp.example.test') ? { connectorId: 'c1' } : null)
    })
    const refused = ['member@other.test', 'member+x@example.test', 'nope', 'someone@corp.example.test']
    for (let i = 0; i < EMAIL_SIGN_IN_CLIENT.total; i++) {
      expect((await h.request(refused[i % refused.length]!)).kind).not.toBe('limited')
    }
    // The source is full: a good address, a refused one and one an organization signs in all wait.
    for (const email of ['member@example.test', ...refused]) {
      expect((await h.request(email)).kind, email).toBe('limited')
    }
    // Another source is not held up, and the first one sent nothing.
    expect((await h.request('member@example.test', { clientAddress: '192.0.2.2' })).kind).toBe('sent')
    expect(h.mails).toHaveLength(1)
  })

  it('asks for a captcha token where one is configured', async () => {
    const verifyCaptcha = vi.fn(async (token: string) => token === 'good')
    const h = setup({ verifyCaptcha })
    expect(await h.request('member@example.test')).toEqual({ kind: 'refused', reason: 'captcha' })
    expect(await h.request('member@example.test', { captchaToken: 'bad' })).toEqual({
      kind: 'refused',
      reason: 'captcha'
    })
    expect(h.throttle.rows.size).toBe(0)
    expect(await h.request('member@example.test', { captchaToken: 'good' })).toEqual({ kind: 'sent' })
    expect(verifyCaptcha).toHaveBeenLastCalledWith('good', '192.0.2.1')

    verifyCaptcha.mockRejectedValueOnce(new Error('down'))
    expect(await h.request('member@example.test', { captchaToken: 'good' })).toEqual({ kind: 'unavailable' })
  })

  it('sends a link to a domain outside the list whose every mail exchanger is a business mail service’s', async () => {
    const mailExchangersOf = vi.fn(async (domain: string) =>
      domain === 'hosted.example.test'
        ? ['mx1.feishu.cn', 'MX2.feishu.cn.']
        : domain === 'mixed.example.test'
          ? ['aspmx.l.google.com', 'mail.mixed.example.test']
          : []
    )
    const h = setup({ mailExchangersOf, ssoDomains: ['sso.example.test'] })
    expect(await h.request('Member@Hosted.Example.test')).toEqual({ kind: 'sent' })
    expect(h.mails[0]!.to).toBe('member@hosted.example.test')
    // One exchanger elsewhere could be where the mail is read; no MX record is no hosted mail either.
    expect(await h.request('member@mixed.example.test')).toEqual({ kind: 'refused', reason: 'domain' })
    expect(await h.request('member@none.example.test')).toEqual({ kind: 'refused', reason: 'domain' })
    expect(mailExchangersOf).toHaveBeenCalledTimes(3)
    // A listed domain and one the deployment's connector signs in are answered without a lookup.
    expect(await h.request('member@example.test')).toEqual({ kind: 'sent' })
    expect(await h.request('member@sso.example.test')).toEqual({ kind: 'refused', reason: 'domain' })
    expect(mailExchangersOf).toHaveBeenCalledTimes(3)
    expect(h.mails).toHaveLength(2)
  })

  it('reads mail exchangers only after the captcha, and sends nothing when they cannot be read', async () => {
    const mailExchangersOf = vi.fn(async (): Promise<string[]> => ['smtp.google.com'])
    const h = setup({ mailExchangersOf, verifyCaptcha: async (token) => token === 'good' })
    expect(await h.request('member@hosted.example.test')).toEqual({ kind: 'refused', reason: 'captcha' })
    expect(await h.request('member@hosted.example.test', { captchaToken: 'bad' })).toEqual({
      kind: 'refused',
      reason: 'captcha'
    })
    expect(mailExchangersOf).not.toHaveBeenCalled()
    expect(await h.request('member@hosted.example.test', { captchaToken: 'good' })).toEqual({ kind: 'sent' })

    mailExchangersOf.mockRejectedValueOnce(Object.assign(new Error('queryMx ETIMEOUT'), { code: 'ETIMEOUT' }))
    expect(await h.request('member@hosted.example.test', { captchaToken: 'good' })).toEqual({ kind: 'unavailable' })
    expect(h.mails).toHaveLength(1)
    expect(h.createToken).toHaveBeenCalledTimes(1)
    // The error names the domain; only its code is logged.
    expect(h.warn).toHaveBeenCalledWith(
      { code: 'ETIMEOUT' },
      'email sign-in: could not read the mail exchangers of a domain'
    )
  })

  it('makes a hosted-mail link for the asked address only, never for an account that carries it on a method', async () => {
    const signInAddressFor = vi.fn(async () => 'owner@example.test')
    const h = setup({ signInAddressFor, mailExchangersOf: async () => ['smtp.google.com'] })
    expect(await h.request('member@hosted.example.test')).toEqual({ kind: 'sent' })
    expect(signInAddressFor).not.toHaveBeenCalled()
    expect(h.createToken).toHaveBeenCalledWith('member@hosted.example.test', EMAIL_SIGN_IN_TOKEN_TTL_SEC)
    // A listed domain still reaches the account its address belongs to.
    expect(await h.request('second@example.test')).toEqual({ kind: 'sent' })
    expect(h.createToken).toHaveBeenLastCalledWith('owner@example.test', EMAIL_SIGN_IN_TOKEN_TTL_SEC)
  })

  it('sends one hosted-mail domain only so many links a day, whatever the addresses', async () => {
    const h = setup({ mailExchangersOf: async () => ['smtp.google.com'], dailySendLimit: 1000 })
    // Every request a new mailbox from a new source: no recipient's or source's window ever fills.
    const ask = (n: number, domain: string) => h.request(`m${n}@${domain}`, { clientAddress: `198.51.100.${n}` })
    for (let n = 0; n < HOSTED_DOMAIN_DAILY_LIMIT; n++) {
      expect((await ask(n, 'hosted.example.test')).kind, String(n)).toBe('sent')
    }
    expect((await ask(HOSTED_DOMAIN_DAILY_LIMIT, 'hosted.example.test')).kind).toBe('limited')
    expect(h.mails).toHaveLength(HOSTED_DOMAIN_DAILY_LIMIT)
    // Another hosted domain has its own day, and a listed domain has none.
    expect((await ask(201, 'other.example.test')).kind).toBe('sent')
    expect((await ask(202, 'example.test')).kind).toBe('sent')
  })

  it('answers unavailable when the token or the message fails', async () => {
    const noToken = setup({ createToken: async () => Promise.reject(new Error('identity service down')) })
    expect(await noToken.request('member@example.test')).toEqual({ kind: 'unavailable' })
    const noMail = setup({ send: async () => ({ ok: false, status: 500 }) })
    expect(await noMail.request('member@example.test')).toEqual({ kind: 'unavailable' })
    expect(noMail.warn).toHaveBeenCalledWith({ status: 500 }, 'email sign-in: the mail provider refused the message')
  })

  it('counts nothing for a link that was not sent', async () => {
    let failing = true
    const h = setup({
      send: async () => (failing ? { ok: false, status: 500 } : { ok: true, status: 200 }),
      dailySendLimit: 1
    })
    for (let i = 0; i < EMAIL_SIGN_IN_ADDRESS_SHORT.limit + 2; i++) {
      expect(await h.request('member@example.test', { clientAddress: `198.51.100.${i}` })).toEqual({
        kind: 'unavailable'
      })
    }
    expect([...h.throttle.rows.values()].every((row) => row.count === 0)).toBe(true)
    failing = false
    expect(await h.request('member@example.test')).toEqual({ kind: 'sent' })
  })

  it('files counters under a keyed hash and clears old ones about hourly', async () => {
    const h = setup()
    await h.request('member@example.test')
    expect([...h.throttle.rows.keys()].some((key) => key.includes('member'))).toBe(false)
    expect(h.throttle.purge).toHaveBeenCalledTimes(1)
    await h.request('other@example.test')
    expect(h.throttle.purge).toHaveBeenCalledTimes(1)
    h.clock.advance(60 * 60_000)
    await h.request('third@example.test')
    expect(h.throttle.purge).toHaveBeenCalledTimes(2)
  })
})

describe('emailSignInMail', () => {
  it('writes the message in the asked language and escapes the link for HTML', () => {
    const email = 'a@example.test'
    const url = emailSignInUrl('https://console.example.test', email, 't&<>')
    const zh = emailSignInMail({ url, email, locale: 'zh-CN', expiresInMinutes: 10 })
    expect(zh.subject).toBe('你的 AgentConnect 登录链接')
    expect(zh.text).toContain(url)
    expect(zh.text).toContain('10 分钟后失效')
    expect(zh.html).not.toContain('t&<>')
    expect(emailSignInMail({ url, email, locale: 'en', expiresInMinutes: 10 }).text).toContain('expires in 10 minutes')
  })

  it('links the button and the copyable address to the link, and takes its logo from the console', () => {
    const email = '"<b>"@example.test'
    const url = emailSignInUrl('https://console.example.test', email, 'token')
    const { html } = emailSignInMail({ url, email, locale: 'en', expiresInMinutes: 10 })
    const escaped = url.replace(/&/g, '&amp;')
    expect(html.split(`href="${escaped}"`)).toHaveLength(3)
    expect(html).toContain('src="https://console.example.test/apple-icon.png"')
    expect(html).toContain('sign in as &quot;&lt;b&gt;&quot;@example.test.')
    expect(html).not.toContain('<b>')
  })
})

describe('turnstileFor', () => {
  it('asks for no check without a site, and sends nothing for a site with no secret', () => {
    expect(turnstileFor(undefined, 'secret')).toBeUndefined()
    expect(turnstileFor('site', undefined)).toBeNull()
    expect(turnstileFor('site', 'secret')).toBeTypeOf('function')
  })
})

describe('turnstileVerifier', () => {
  it('posts the secret, the token and the client address, and reads the verdict', async () => {
    const calls: { url: string; body: string }[] = []
    const answer = (body: unknown, status = 200) =>
      (async (url: string | URL | Request, init?: RequestInit) => {
        calls.push({ url: String(url), body: String(init?.body) })
        return Response.json(body, { status })
      }) as typeof fetch
    expect(await turnstileVerifier('secret', { fetch: answer({ success: true }) })('token', '192.0.2.1')).toBe(true)
    expect(calls[0]).toEqual({
      url: 'https://challenges.cloudflare.com/turnstile/v0/siteverify',
      body: 'secret=secret&response=token&remoteip=192.0.2.1'
    })
    expect(await turnstileVerifier('secret', { fetch: answer({ success: false }) })('token', '192.0.2.1')).toBe(false)
    await expect(turnstileVerifier('secret', { fetch: answer({}, 500) })('token', '192.0.2.1')).rejects.toThrow(
      'turnstile verify failed: HTTP 500'
    )
  })
})
