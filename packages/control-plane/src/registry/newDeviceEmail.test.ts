// The new-device email (mobile-devices-qr-login.md §4.5): its text, and when and how the mailer sends it.
import { describe, expect, it, vi } from 'vitest'
import { NewDeviceMailer, newDeviceEmail, type NewDeviceNotice } from './newDeviceEmail.js'

const AT = new Date('2026-12-07T10:42:13.000Z')
const NOTICE: NewDeviceNotice = {
  userId: 'u1',
  orgId: 'o1',
  device: { name: 'Pixel 8', platform: 'android', osVersion: '15', appVersion: '0.6.0' },
  method: 'qr',
  at: AT
}
const EMAIL = {
  mailDomain: 'mail.example.test',
  accountId: 'acct-1',
  apiToken: 'secret-token',
  ingressSecret: 'ingress'
}

function mailer(opts: { verified?: string | null; email?: typeof EMAIL | undefined; status?: number } = {}) {
  const fetch = vi.fn(async (_url: string, _init: RequestInit) => new Response('{}', { status: opts.status ?? 200 }))
  const log = { info: vi.fn(), warn: vi.fn() }
  const m = new NewDeviceMailer({
    email: 'email' in opts ? opts.email : EMAIL,
    users: { verifiedEmail: async () => ('verified' in opts ? opts.verified! : 'ada@example.test') },
    orgs: { displayNameById: async () => 'Acme <Labs>', slugById: async () => 'acme' },
    consoleOrigin: 'https://console.example.test/',
    fetch: fetch as unknown as typeof globalThis.fetch,
    log
  })
  return { m, fetch, log }
}

describe('newDeviceEmail', () => {
  it('names the device, organization, time and method, with the Devices link', () => {
    const mail = newDeviceEmail({
      device: NOTICE.device,
      orgName: 'Acme',
      method: 'qr',
      at: AT,
      devicesUrl: 'https://console.example.test/acme/profile'
    })
    expect(mail.subject).toBe('New sign-in: Pixel 8 signed in to Acme')
    expect(mail.text).toContain(
      'Pixel 8 (Android 15 · App 0.6.0) signed in to Acme on AgentConnect at 2026-12-07 10:42 UTC, with a QR code from the console.'
    )
    expect(mail.text).toContain('Profile → Devices: https://console.example.test/acme/profile')
    expect(mail.html).toContain('<a href="https://console.example.test/acme/profile">Profile → Devices</a>')
  })

  it('escapes what the phone reported in the HTML part', () => {
    const mail = newDeviceEmail({
      device: { ...NOTICE.device, name: '<b>Evil</b>' },
      orgName: 'Acme',
      method: 'browser',
      at: AT,
      devicesUrl: null
    })
    expect(mail.html).toContain('&lt;b&gt;Evil&lt;/b&gt;')
    expect(mail.html).not.toContain('<b>')
    expect(mail.text).toContain('through the browser')
    expect(mail.text).toContain('in the console under Profile → Devices.')
  })
})

describe('NewDeviceMailer', () => {
  it('sends from the reserved no-reply address to the verified address', async () => {
    const { m, fetch } = mailer()
    await m.newDevice(NOTICE)
    expect(fetch).toHaveBeenCalledTimes(1)
    const [url, init] = fetch.mock.calls[0]!
    expect(url).toBe('https://api.cloudflare.com/client/v4/accounts/acct-1/email/sending/send')
    expect((init.headers as Record<string, string>).authorization).toBe('Bearer secret-token')
    const body = JSON.parse(init.body as string)
    expect(body).toMatchObject({
      from: { address: 'no-reply@mail.example.test', name: 'AgentConnect' },
      to: ['ada@example.test'],
      subject: 'New sign-in: Pixel 8 signed in to Acme <Labs>',
      headers: { 'Auto-Submitted': 'auto-generated' }
    })
    expect(body.text).toContain('https://console.example.test/acme/profile')
    expect(body.html).toContain('Acme &lt;Labs&gt;')
  })

  it('sends nothing without Email set up or a verified address', async () => {
    const off = mailer({ email: undefined })
    await off.m.newDevice(NOTICE)
    expect(off.fetch).not.toHaveBeenCalled()
    const unverified = mailer({ verified: null })
    await unverified.m.newDevice(NOTICE)
    expect(unverified.fetch).not.toHaveBeenCalled()
  })

  it('logs a refused send without throwing or logging the token', async () => {
    const { m, log } = mailer({ status: 403 })
    await expect(m.newDevice(NOTICE)).resolves.toBeUndefined()
    expect(log.warn).toHaveBeenCalledWith({ status: 403, userId: 'u1' }, 'new-device email: send refused')
    expect(JSON.stringify(log.warn.mock.calls)).not.toContain('secret-token')
  })
})
