// The "new device signed in" email (mobile-devices-qr-login.md §4.5): sent through the deployment's Email sender to a verified address.
import type { EmailDeployment } from '../platforms/email/deployment.js'
import type { DeviceGrantMethod, DevicePlatform } from '../persistence/ports.js'

export const EMAIL_SEND_API_BASE = 'https://api.cloudflare.com/client/v4'
/** A reserved local part (`emailAddressFor` refuses it), so no agent ever holds this address. */
export const NOTICE_SENDER_LOCAL_PART = 'no-reply'
const SEND_TIMEOUT_MS = 10_000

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

/** The message itself; device fields are member-visible plain text the phone reported, escaped for HTML. */
export function newDeviceEmail(input: {
  device: NewDeviceNotice['device']
  orgName: string
  method: DeviceGrantMethod
  at: Date
  devicesUrl: string | null
}): { subject: string; text: string; html: string } {
  const os = [OS_NAMES[input.device.platform], input.device.osVersion].filter(Boolean).join(' ')
  const details = [os, input.device.appVersion ? `App ${input.device.appVersion}` : null].filter(Boolean).join(' · ')
  const when = `${input.at.toISOString().slice(0, 16).replace('T', ' ')} UTC`
  const how = METHOD_TEXT[input.method]
  const lead = `${input.device.name} (${details}) signed in to ${input.orgName} on AgentConnect at ${when}${how ? `, ${how}` : ''}.`
  const fix = input.devicesUrl
    ? `If it wasn't, sign it out now in Profile → Devices: ${input.devicesUrl}`
    : "If it wasn't, sign it out now in the console under Profile → Devices."
  const subject = `New sign-in: ${input.device.name} signed in to ${input.orgName}`
  const text = [lead, 'If this was you, there is nothing to do.', fix].join('\n\n') + '\n'
  const link = input.devicesUrl
    ? `<a href="${html(input.devicesUrl)}">Profile → Devices</a>`
    : 'the console under Profile → Devices'
  const body = [
    `<p>${html(lead)}</p>`,
    '<p>If this was you, there is nothing to do.</p>',
    `<p>If it wasn't, sign it out now in ${link}.</p>`
  ].join('\n')
  return { subject, text, html: body }
}

interface Log {
  info(obj: unknown, msg?: string): void
  warn(obj: unknown, msg?: string): void
}

/** Sends the notice when Email is set up and the member's address is verified; every failure is logged and swallowed. */
export class NewDeviceMailer implements NewDeviceNotifier {
  constructor(
    private readonly deps: {
      email: EmailDeployment | undefined
      users: { verifiedEmail(userId: string): Promise<string | null> }
      orgs: { displayNameById(orgId: string): Promise<string | null>; slugById(orgId: string): Promise<string | null> }
      /** The console origin for the Devices link; none leaves the link out. */
      consoleOrigin: string | null
      fetch?: typeof fetch
      apiBase?: string
      log?: Log
    }
  ) {}

  async newDevice(notice: NewDeviceNotice): Promise<void> {
    const email = this.deps.email
    if (!email) return
    try {
      const to = await this.deps.users.verifiedEmail(notice.userId)
      if (!to) return this.deps.log?.info({ userId: notice.userId }, 'new-device email: no verified address; skipped')
      const [orgName, slug] = await Promise.all([
        this.deps.orgs.displayNameById(notice.orgId),
        this.deps.orgs.slugById(notice.orgId)
      ])
      const origin = this.deps.consoleOrigin?.replace(/\/+$/, '')
      const message = newDeviceEmail({
        device: notice.device,
        orgName: orgName ?? slug ?? 'your organization',
        method: notice.method,
        at: notice.at,
        devicesUrl: origin && slug ? `${origin}/${encodeURIComponent(slug)}/profile` : null
      })
      const res = await (this.deps.fetch ?? fetch)(
        `${this.deps.apiBase ?? EMAIL_SEND_API_BASE}/accounts/${encodeURIComponent(email.accountId)}/email/sending/send`,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${email.apiToken}`,
            accept: 'application/json',
            'content-type': 'application/json'
          },
          body: JSON.stringify({
            from: { address: `${NOTICE_SENDER_LOCAL_PART}@${email.mailDomain}`, name: 'AgentConnect' },
            to: [to],
            subject: message.subject,
            text: message.text,
            html: message.html,
            // RFC 3834: automatic responders stay silent.
            headers: { 'Auto-Submitted': 'auto-generated' }
          }),
          signal: AbortSignal.timeout(SEND_TIMEOUT_MS)
        }
      )
      if (!res.ok) this.deps.log?.warn({ status: res.status, userId: notice.userId }, 'new-device email: send refused')
      else this.deps.log?.info({ userId: notice.userId }, 'new-device email: sent')
    } catch (err) {
      this.deps.log?.warn({ err, userId: notice.userId }, 'new-device email: send failed')
    }
  }
}
