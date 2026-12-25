/** The login page's request for a sign-in link, over HTTP and the real counters (email-link-sign-in.md §3, §5). */
import { afterEach, describe, expect, it } from 'vitest'
import { prisma } from '../setup.db.js'
import { buildHttpApp, type HttpApp } from '../fakes/build-http.js'
import { FakeClock } from '../fakes/fake-clock.js'
import { EMAIL_SIGN_IN_SHORT_WINDOW_MS, EmailSignInService } from '../../src/email-sign-in/service.js'
import { PgEmailSignInThrottleRepo } from '../../src/persistence/repositories/email-sign-in-throttle.repo.js'
import { PgUserRepo } from '../../src/persistence/repositories/user.repo.js'
import type { NoticeMail } from '../../src/platforms/email/notice.js'

const EMAIL_SIGN_IN_ADDRESS_SHORT = { limit: 3, windowMs: EMAIL_SIGN_IN_SHORT_WINDOW_MS }

const URL = '/api/v1/sign-in/email-link'

describe('POST /sign-in/email-link', () => {
  let running: HttpApp | undefined
  afterEach(async () => {
    await running?.app.close()
    running = undefined
  })

  function start(over: Partial<ConstructorParameters<typeof EmailSignInService>[0]> = {}) {
    const clock = new FakeClock(Date.now())
    const mails: NoticeMail[] = []
    const emailSignIn = new EmailSignInService({
      allowedDomains: ['example.test'],
      dailySendLimit: 100,
      addressDailyLimit: 20,
      addressSourceDailyLimit: 5,
      addressTenMinuteLimit: EMAIL_SIGN_IN_ADDRESS_SHORT.limit,
      sourceTenMinuteLimit: 10,
      pepper: 'p'.repeat(32),
      consoleOrigin: 'https://console.example.test',
      throttle: new PgEmailSignInThrottleRepo(prisma),
      createToken: async () => 'token-1',
      send: async (mail) => {
        mails.push(mail)
        return { ok: true, status: 200 }
      },
      clock,
      log: { warn: () => {} },
      ...over
    })
    running = buildHttpApp(prisma, { TRUSTED_PROXY_HOPS: 1 }, undefined, undefined, { emailSignIn })
    const app = running.app
    const post = (payload: object, from = '192.0.2.1', headers: Record<string, string> = {}) =>
      app.inject({ method: 'POST', url: URL, payload, headers: { 'x-forwarded-for': from, ...headers } })
    return { post, mails, clock }
  }

  it('does not exist where the deployment has not set sign-in links up', async () => {
    running = buildHttpApp(prisma)
    const res = await running.app.inject({ method: 'POST', url: URL, payload: { email: 'member@example.test' } })
    expect(res.statusCode).toBe(404)
  })

  it('sends a link in the asked language and answers without caching', async () => {
    const { post, mails } = start()
    const askId = '6f9619ff-8b86-4d01-b42d-00cf4fc964ff'
    const res = await post({ email: 'Member@Example.test', locale: 'zh-CN', askId })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ sent: true, connector: null })
    expect(res.headers['cache-control']).toBe('no-store')
    expect(mails).toHaveLength(1)
    expect(mails[0]).toMatchObject({ to: 'member@example.test', subject: '你的 AgentConnect 登录链接' })
    expect(mails[0]!.text).toContain(
      `https://console.example.test/auth/email#email=member%40example.test&token=token-1&ask=${askId}`
    )
  })

  it('says why an address is refused, and rejects a malformed body', async () => {
    const { post, mails } = start({ verifyCaptcha: async (token) => token === 'good' })
    const refused = async (payload: object, code: string) => {
      const res = await post(payload)
      expect(res.statusCode, code).toBe(422)
      expect(res.json()).toMatchObject({ code })
    }
    await refused({ email: 'member@other.test' }, 'EMAIL_DOMAIN_NOT_ALLOWED')
    await refused({ email: 'member+tag@example.test' }, 'EMAIL_SUBADDRESS')
    await refused({ email: 'not-an-address' }, 'EMAIL_INVALID')
    await refused({ email: 'member@example.test' }, 'CAPTCHA_FAILED')
    await refused({ email: 'member@example.test', captchaToken: 'bad' }, 'CAPTCHA_FAILED')
    expect((await post({})).statusCode).toBe(400)
    expect((await post({ email: 'member@example.test', locale: 'fr' })).statusCode).toBe(400)
    expect((await post({ email: 'member@example.test', askId: 'any text' })).statusCode).toBe(400)
    expect(mails).toHaveLength(0)
    expect((await post({ email: 'member@example.test', captchaToken: 'good' })).json()).toEqual({
      sent: true,
      connector: null
    })
  })

  it('names the connector instead of sending when the domain signs in through an organization', async () => {
    const { post, mails } = start({
      ssoConnectorFor: async (email) => (email.endsWith('@corp.example.test') ? { connectorId: 'connector-1' } : null)
    })
    const res = await post({ email: 'someone@corp.example.test' })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ sent: false, connector: { connectorId: 'connector-1' } })
    expect(mails).toHaveLength(0)
  })

  it('counts links per address in the database and answers 429 with retry-after', async () => {
    const { post, mails, clock } = start()
    for (let i = 0; i < EMAIL_SIGN_IN_ADDRESS_SHORT.limit; i++) {
      expect((await post({ email: 'member@example.test' }, `198.51.100.${i}`)).statusCode).toBe(200)
    }
    const limited = await post({ email: 'member@example.test' }, '198.51.100.99')
    expect(limited.statusCode).toBe(429)
    expect(limited.headers['retry-after']).toBe('600')
    expect(mails).toHaveLength(EMAIL_SIGN_IN_ADDRESS_SHORT.limit)
    const keys = (await prisma.emailSignInThrottle.findMany()).map((row) => row.key)
    expect(keys.some((key) => key.includes('member'))).toBe(false)
    expect(keys).toContain('all24')

    clock.advance(EMAIL_SIGN_IN_ADDRESS_SHORT.windowMs)
    expect((await post({ email: 'member@example.test' }, '198.51.100.100')).statusCode).toBe(200)
  })

  it('admits no more than the limit when requests for one mailbox arrive together', async () => {
    const { post, mails } = start()
    // Ten spellings of one mailbox, each from its own source, so only the per-address window can refuse.
    const spellings = [
      'member',
      'Member',
      'm.ember',
      'me.mber',
      'mem.ber',
      'memb.er',
      'membe.r',
      'm.e.mber',
      'MEMBER',
      'm.embe.r'
    ]
    const answers = await Promise.all(
      spellings.map((name, i) => post({ email: `${name}@example.test` }, `198.51.100.${i}`))
    )
    const statuses = answers.map((res) => res.statusCode)
    expect(statuses.filter((status) => status === 200)).toHaveLength(EMAIL_SIGN_IN_ADDRESS_SHORT.limit)
    expect(statuses.filter((status) => status === 429)).toHaveLength(
      spellings.length - EMAIL_SIGN_IN_ADDRESS_SHORT.limit
    )
    expect(mails).toHaveLength(EMAIL_SIGN_IN_ADDRESS_SHORT.limit)
    // The refused requests gave their hits back: the counters hold the links that were sent, no more.
    const rows = await prisma.emailSignInThrottle.findMany()
    const counts = (prefix: string) => rows.filter((row) => row.key.startsWith(prefix)).map((row) => row.count)
    expect(counts('a10:')).toEqual([EMAIL_SIGN_IN_ADDRESS_SHORT.limit])
    expect(counts('a24:')).toEqual([EMAIL_SIGN_IN_ADDRESS_SHORT.limit])
    expect(counts('all24')).toEqual([EMAIL_SIGN_IN_ADDRESS_SHORT.limit])
  })

  it('answers the same whether or not the address has an account', async () => {
    // The second address is only a sign-in method's: its link is for the account that holds it.
    const { post, mails } = start({
      signInAddressFor: async (email) => (email === 'linked@example.test' ? 'owner@example.test' : email)
    })
    const answers = []
    for (const name of ['owner', 'linked', 'nobody']) answers.push(await post({ email: `${name}@example.test` }))
    const seen = answers.map((res) => ({
      status: res.statusCode,
      body: res.body,
      headers: { ...res.headers, date: '' }
    }))
    expect(seen[0]).toMatchObject({ status: 200, body: JSON.stringify({ sent: true, connector: null }) })
    expect(seen[1]).toEqual(seen[0])
    expect(seen[2]).toEqual(seen[0])
    // The cases did differ inside: the linked address was mailed a link for the account's own address.
    expect(mails.map((mail) => mail.to)).toEqual(['owner@example.test', 'linked@example.test', 'nobody@example.test'])
    expect(mails[1]!.text).toContain('#email=owner%40example.test&token=')
  })

  it('checks the captcha token of every request, so a spent token sends nothing', async () => {
    // Stands in for the provider, which accepts a token once.
    const spent = new Set<string>()
    const { post, mails } = start({ verifyCaptcha: async (token) => !spent.has(token) && !!spent.add(token) })
    expect((await post({ email: 'member@example.test', captchaToken: 'once' })).statusCode).toBe(200)
    const replayed = await post({ email: 'member@example.test', captchaToken: 'once' })
    expect(replayed.statusCode).toBe(422)
    expect(replayed.json()).toMatchObject({ code: 'CAPTCHA_FAILED' })
    expect(mails).toHaveLength(1)
  })

  it('builds the link from the configured console origin, whatever host the request names', async () => {
    const { post, mails } = start()
    const res = await post({ email: 'member@example.test' }, '192.0.2.1', {
      host: 'other.example.test',
      'x-forwarded-host': 'other.example.test',
      'x-forwarded-proto': 'http',
      origin: 'https://other.example.test',
      referer: 'https://other.example.test/login/email'
    })
    expect(res.statusCode).toBe(200)
    expect(mails[0]!.text).toContain('https://console.example.test/auth/email#email=member%40example.test&token=')
    expect(`${mails[0]!.text}${mails[0]!.html}`).not.toContain('other.example.test')
  })

  it('gives a hit back only to the window it was counted in', async () => {
    const repo = new PgEmailSignInThrottleRepo(prisma)
    const windowMs = EMAIL_SIGN_IN_SHORT_WINDOW_MS
    const then = new Date('2030-01-01T00:00:00.000Z')
    const later = new Date(then.getTime() + windowMs)
    const old = await repo.hit('k', windowMs, then)
    await repo.hit('k', windowMs, later)
    const current = await repo.hit('k', windowMs, later)
    const count = async () => (await prisma.emailSignInThrottle.findUniqueOrThrow({ where: { key: 'k' } })).count
    await repo.release([{ key: 'k', windowAt: old.windowAt }])
    expect(await count()).toBe(2)
    await repo.release([{ key: 'k', windowAt: current.windowAt }])
    expect(await count()).toBe(1)
  })

  it('finds the accounts whose verified sign-in methods carry an address, two at most', async () => {
    const users = new PgUserRepo(prisma)
    const user = (name: string, data: object) =>
      prisma.user.create({ data: { email: `${name}@example.test`, oidcSubject: `sub-${name}`, ...data } })
    await user('one', { linkedEmails: ['second@example.test', 'one@example.test'] })
    // Not found: an address its tenant set, an account with no subject, and a service account.
    await user('tenant', { tenantEmails: ['tenant-set@example.test'] })
    await prisma.user.create({ data: { email: 'no-subject@example.test', linkedEmails: ['orphan@example.test'] } })
    await user('service', { kind: 'service_account', linkedEmails: ['agent-held@example.test'] })

    expect(await users.subjectsWithLinkedEmail(' Second@Example.test ')).toEqual(['sub-one'])
    for (const address of ['tenant-set@example.test', 'orphan@example.test', 'agent-held@example.test']) {
      expect(await users.subjectsWithLinkedEmail(address)).toEqual([])
    }
    await user('two', { linkedEmails: ['second@example.test'] })
    await user('three', { linkedEmails: ['second@example.test'] })
    expect(await users.subjectsWithLinkedEmail('second@example.test')).toHaveLength(2)
  })

  it('answers 503 when the message cannot be sent, and counts nothing for it', async () => {
    const { post } = start({ send: async () => ({ ok: false, status: 500 }) })
    for (let i = 0; i < EMAIL_SIGN_IN_ADDRESS_SHORT.limit + 1; i++) {
      expect((await post({ email: 'member@example.test' }, `198.51.100.${i}`)).statusCode).toBe(503)
    }
    const rows = await prisma.emailSignInThrottle.findMany()
    expect(rows.length).toBeGreaterThan(0)
    expect(rows.every((row) => row.count === 0)).toBe(true)
  })
})
