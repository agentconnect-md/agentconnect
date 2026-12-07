// The "new device signed in" email (mobile-devices-qr-login.md §4.5): composed here, sent through the deployment's Email sender.
import type { DeviceGrantMethod, DevicePlatform } from '../persistence/ports.js'
import type { SendNoticeMail } from '../platforms/email/notice.js'

/** At most this many new-device emails per member in a rolling day (§4.5). */
export const DEVICE_NOTICE_CAP = 5
export const DEVICE_NOTICE_WINDOW_MS = 24 * 60 * 60_000
/** Sends in flight per replica; past it a notice is dropped, not queued. */
export const DEVICE_NOTICE_IN_FLIGHT = 8

export interface NewDeviceNotice {
  userId: string
  orgId: string
  device: {
    name: string
    platform: DevicePlatform
    osVersion: string | null
    appVersion: string | null
  }
  method: DeviceGrantMethod
  /** The device may switch into the member's other organizations without another sign-in. */
  canSwitch: boolean
  at: Date
}

export interface NewDeviceNotifier {
  newDevice(notice: NewDeviceNotice): Promise<void>
}

const OS_NAMES: Record<DevicePlatform, string> = { ios: 'iOS', android: 'Android', macos: 'macOS' }
const METHOD_TEXT: Partial<Record<DeviceGrantMethod, string>> = {
  qr: 'with a QR code from the console',
  browser: 'through the browser'
}

const html = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

/** The message; the device name is the phone's own text, so it is quoted as reported and escaped for HTML. */
export function newDeviceEmail(input: {
  device: NewDeviceNotice['device']
  orgName: string
  method: DeviceGrantMethod
  canSwitch: boolean
  at: Date
  devicesUrl: string | null
}): { subject: string; text: string; html: string } {
  const os = [OS_NAMES[input.device.platform], input.device.osVersion].filter(Boolean).join(' ')
  const details = [os, input.device.appVersion ? `App ${input.device.appVersion}` : null].filter(Boolean).join(' · ')
  const when = `${input.at.toISOString().slice(0, 16).replace('T', ' ')} UTC`
  const how = METHOD_TEXT[input.method]
  const lead = `A device calling itself "${input.device.name}" (${details}) signed in to ${input.orgName} on AgentConnect at ${when}${how ? `, ${how}` : ''}.`
  const reach = input.canSwitch ? 'It can also switch to your other organizations without signing in again.' : null
  const fix = input.devicesUrl
    ? `If it wasn't you, sign it out now in Profile → Devices: ${input.devicesUrl}`
    : "If it wasn't you, sign it out now in the console under Profile → Devices."
  const subject = `New sign-in to ${input.orgName} on AgentConnect`
  const text =
    [[lead, reach].filter(Boolean).join(' '), 'If this was you, there is nothing to do.', fix].join('\n\n') + '\n'
  const link = input.devicesUrl
    ? `<a href="${html(input.devicesUrl)}">Profile → Devices</a>`
    : 'the console under Profile → Devices'
  const body = [
    `<p>${html([lead, reach].filter(Boolean).join(' '))}</p>`,
    '<p>If this was you, there is nothing to do.</p>',
    `<p>If it wasn't you, sign it out now in ${link}.</p>`
  ].join('\n')
  return { subject, text, html: body }
}

interface Log {
  info(obj: unknown, msg?: string): void
  warn(obj: unknown, msg?: string): void
}

/** Sends the notice when Email is set up, the address is verified and the member's daily cap allows; failures are logged and swallowed. */
export class NewDeviceMailer implements NewDeviceNotifier {
  private inFlight = 0

  constructor(
    private readonly deps: {
      send: SendNoticeMail | undefined
      users: {
        verifiedEmail(userId: string): Promise<string | null>
        reserveDeviceNotice(userId: string, now: Date, cap: number, windowMs: number): Promise<boolean>
      }
      orgs: { displayNameById(orgId: string): Promise<string | null>; slugById(orgId: string): Promise<string | null> }
      /** The console origin for the Devices link; none leaves the link out. */
      consoleOrigin: string | null
      log?: Log
    }
  ) {}

  async newDevice(notice: NewDeviceNotice): Promise<void> {
    const send = this.deps.send
    if (!send) return
    let holding = false
    try {
      const to = await this.deps.users.verifiedEmail(notice.userId)
      if (!to) return this.deps.log?.info({ userId: notice.userId }, 'new-device email: no verified address; skipped')
      if (
        !(await this.deps.users.reserveDeviceNotice(
          notice.userId,
          notice.at,
          DEVICE_NOTICE_CAP,
          DEVICE_NOTICE_WINDOW_MS
        ))
      )
        return this.deps.log?.info({ userId: notice.userId }, 'new-device email: daily cap reached; skipped')
      // A slot only for a notice the member's own cap admitted, so one account cannot crowd out another's.
      if (this.inFlight >= DEVICE_NOTICE_IN_FLIGHT)
        return this.deps.log?.warn({ userId: notice.userId }, 'new-device email: too many in flight; dropped')
      this.inFlight++
      holding = true
      const [orgName, slug] = await Promise.all([
        this.deps.orgs.displayNameById(notice.orgId),
        this.deps.orgs.slugById(notice.orgId)
      ])
      const origin = this.deps.consoleOrigin?.replace(/\/+$/, '')
      const message = newDeviceEmail({
        device: notice.device,
        orgName: orgName ?? slug ?? 'your organization',
        method: notice.method,
        canSwitch: notice.canSwitch,
        at: notice.at,
        devicesUrl: origin && slug ? `${origin}/${encodeURIComponent(slug)}/profile` : null
      })
      const res = await send({ to, ...message })
      if (!res.ok) this.deps.log?.warn({ status: res.status, userId: notice.userId }, 'new-device email: send refused')
      else this.deps.log?.info({ userId: notice.userId }, 'new-device email: sent')
    } catch (err) {
      this.deps.log?.warn({ err, userId: notice.userId }, 'new-device email: send failed')
    } finally {
      if (holding) this.inFlight--
    }
  }
}
