// The new-device email (mobile-devices-qr-login.md §4.5): its text, and when the mailer sends it.
import { describe, expect, it, vi } from 'vitest'
import { DEVICE_NOTICE_IN_FLIGHT, NewDeviceMailer, newDeviceEmail, type NewDeviceNotice } from './newDeviceEmail.js'
import type { NoticeMail } from '../platforms/email/notice.js'

const AT = new Date('2026-12-07T10:42:13.000Z')
const NOTICE: NewDeviceNotice = {
  userId: 'u1',
  orgId: 'o1',
  device: { name: 'Pixel 8', platform: 'android', osVersion: '15', appVersion: '0.6.0' },
  method: 'qr',
  canSwitch: true,
  at: AT
}

function mailer(
  opts: {
    verified?: string | null
    configured?: boolean
    status?: number
    cap?: boolean
    send?: () => Promise<never>
  } = {}
) {
  const sent: NoticeMail[] = []
  const send = vi.fn(
    opts.send ??
      (async (mail: NoticeMail) => {
        sent.push(mail)
        return { ok: (opts.status ?? 200) < 300, status: opts.status ?? 200 }
      })
  )
  const log = { info: vi.fn(), warn: vi.fn() }
  const reserve = vi.fn(async () => opts.cap ?? true)
  const m = new NewDeviceMailer({
    send: opts.configured === false ? undefined : send,
    users: {
      verifiedEmail: async () => ('verified' in opts ? opts.verified! : 'ada@example.test'),
      reserveDeviceNotice: reserve
    },
    orgs: { displayNameById: async () => 'Acme <Labs>', slugById: async () => 'acme' },
    consoleOrigin: 'https://console.example.test/',
    log
  })
  return { m, send, sent, log, reserve }
}

describe('newDeviceEmail', () => {
  it('quotes the device as reported, names the organization, time, method, reach and the Devices link', () => {
    const mail = newDeviceEmail({
      device: NOTICE.device,
      orgName: 'Acme',
      method: 'qr',
      canSwitch: true,
      at: AT,
      devicesUrl: 'https://console.example.test/acme/profile'
    })
    expect(mail.subject).toBe('New sign-in to Acme on AgentConnect')
    expect(mail.text).toContain(
      'A device calling itself "Pixel 8" (Android 15 · App 0.6.0) signed in to Acme on AgentConnect at 2026-12-07 10:42 UTC, with a QR code from the console.'
    )
    expect(mail.text).toContain('It can also switch to your other organizations without signing in again.')
    expect(mail.text).toContain('Profile → Devices: https://console.example.test/acme/profile')
    expect(mail.html).toContain('<a href="https://console.example.test/acme/profile">Profile → Devices</a>')
  })

  it('escapes what the phone reported in the HTML part and keeps it out of the subject', () => {
    const mail = newDeviceEmail({
      device: { ...NOTICE.device, name: '<b>Evil</b>' },
      orgName: 'Acme',
      method: 'browser',
      canSwitch: false,
      at: AT,
      devicesUrl: null
    })
    expect(mail.html).toContain('&quot;&lt;b&gt;Evil&lt;/b&gt;&quot;')
    expect(mail.html).not.toContain('<b>')
    expect(mail.subject).not.toContain('Evil')
    expect(mail.text).toContain('through the browser')
    expect(mail.text).not.toContain('switch')
    expect(mail.text).toContain('in the console under Profile → Devices.')
  })
})

describe('NewDeviceMailer', () => {
  it('sends to the verified address once the member’s daily cap admits it', async () => {
    const { m, sent, reserve } = mailer()
    await m.newDevice(NOTICE)
    expect(reserve).toHaveBeenCalledWith('u1', AT, 5, 24 * 60 * 60_000)
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({ to: 'ada@example.test', subject: 'New sign-in to Acme <Labs> on AgentConnect' })
    expect(sent[0]!.text).toContain('https://console.example.test/acme/profile')
    expect(sent[0]!.html).toContain('Acme &lt;Labs&gt;')
  })

  it('sends nothing without Email set up, a verified address, or room under the cap', async () => {
    for (const opts of [{ configured: false }, { verified: null }, { cap: false }]) {
      const { m, send } = mailer(opts)
      await m.newDevice(NOTICE)
      expect(send, JSON.stringify(opts)).not.toHaveBeenCalled()
    }
  })

  it('drops notices past the in-flight bound instead of queueing them', async () => {
    let release: () => void = () => {}
    const gate = new Promise<void>((r) => (release = r))
    const { m, send, log } = mailer({ send: () => gate.then(() => ({ ok: true, status: 200 })) as Promise<never> })
    const pending = Array.from({ length: DEVICE_NOTICE_IN_FLIGHT + 2 }, () => m.newDevice(NOTICE))
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(DEVICE_NOTICE_IN_FLIGHT))
    release()
    await Promise.all(pending)
    expect(send).toHaveBeenCalledTimes(DEVICE_NOTICE_IN_FLIGHT)
    expect(log.warn).toHaveBeenCalledWith({ userId: 'u1' }, 'new-device email: too many in flight; dropped')
  })

  it('takes no slot for a member over their cap or without a verified address', async () => {
    let release: () => void = () => {}
    const gate = new Promise<void>((r) => (release = r))
    const busy = mailer({ cap: false, send: () => gate.then(() => ({ ok: true, status: 200 })) as Promise<never> })
    await Promise.all(Array.from({ length: DEVICE_NOTICE_IN_FLIGHT + 2 }, () => busy.m.newDevice(NOTICE)))
    expect(busy.send).not.toHaveBeenCalled()
    expect(busy.log.warn).not.toHaveBeenCalled()
    // The same mailer still sends once the member is under the cap again.
    busy.reserve.mockResolvedValue(true)
    const sent = busy.m.newDevice(NOTICE)
    release()
    await sent
    expect(busy.send).toHaveBeenCalledTimes(1)
  })

  it('logs a refused send without throwing', async () => {
    const { m, log } = mailer({ status: 403 })
    await expect(m.newDevice(NOTICE)).resolves.toBeUndefined()
    expect(log.warn).toHaveBeenCalledWith({ status: 403, userId: 'u1' }, 'new-device email: send refused')
  })
})
