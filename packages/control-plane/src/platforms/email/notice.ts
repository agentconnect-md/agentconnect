// The Control Plane's own notice mail through the deployment's Email sender (email-integration.md §6.6): one fixed message to one member.
import type { EmailDeployment } from './deployment.js'

export const EMAIL_SEND_API_BASE = 'https://api.cloudflare.com/client/v4'
/** A reserved local part (`emailAddressFor` refuses it), so no agent ever holds this address. */
export const NOTICE_SENDER_LOCAL_PART = 'no-reply'
const SEND_TIMEOUT_MS = 10_000

export interface NoticeMail {
  to: string
  subject: string
  text: string
  html: string
}

export type SendNoticeMail = (mail: NoticeMail) => Promise<{ ok: boolean; status: number }>

/** A sender bound to the deployment's account; undefined while Email is not set up. */
export function noticeMailSender(
  email: EmailDeployment | undefined,
  opts: { fetch?: typeof fetch; apiBase?: string } = {}
): SendNoticeMail | undefined {
  if (!email) return undefined
  return async (mail) => {
    const res = await (opts.fetch ?? fetch)(
      `${opts.apiBase ?? EMAIL_SEND_API_BASE}/accounts/${encodeURIComponent(email.accountId)}/email/sending/send`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${email.apiToken}`,
          accept: 'application/json',
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          from: { address: `${NOTICE_SENDER_LOCAL_PART}@${email.mailDomain}`, name: 'AgentConnect' },
          to: [mail.to],
          subject: mail.subject,
          text: mail.text,
          html: mail.html,
          // RFC 3834: automatic responders stay silent.
          headers: { 'Auto-Submitted': 'auto-generated' }
        }),
        signal: AbortSignal.timeout(SEND_TIMEOUT_MS)
      }
    )
    return { ok: res.ok, status: res.status }
  }
}
