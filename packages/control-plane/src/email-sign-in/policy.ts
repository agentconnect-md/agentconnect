/** Which addresses a sign-in link may be sent to (email-link-sign-in.md §4): pure decisions on the address and on its domain's mail exchangers. */

/** The mailbox providers Setup offers as the starting list; an operator edits it. */
export const DEFAULT_EMAIL_SIGN_IN_DOMAINS: readonly string[] = [
  'qq.com',
  'foxmail.com',
  '163.com',
  '126.com',
  'yeah.net',
  'sina.com',
  'sina.cn',
  'sohu.com',
  '139.com',
  '189.cn',
  'aliyun.com',
  'gmail.com',
  'outlook.com',
  'hotmail.com',
  'live.com',
  'msn.com',
  'icloud.com',
  'me.com',
  'yahoo.com',
  'proton.me',
  'protonmail.com'
]

/** An address's shape, read before any list is asked about its domain. */
export type EmailSignInAddressShape =
  { ok: true; email: string; domain: string } | { ok: false; reason: 'invalid' | 'subaddress' }

export type EmailSignInAddress = EmailSignInAddressShape | { ok: false; reason: 'domain' }

// One mailbox name and one domain; anything a provider could read two ways is refused, not normalized.
const ADDRESS =
  /^(?!\.)(?![^@]*\.\.)(?![^@]*\.@)[a-z0-9._-]{1,64}@((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63})$/i

/** Lower-cases an address and checks its shape alone; `+` is refused before the pattern so it reports as a subaddress. */
export function parseEmailSignInAddress(raw: string): EmailSignInAddressShape {
  const typed = raw.trim()
  if (typed.length > 254) return { ok: false, reason: 'invalid' }
  if (typed.includes('+')) return { ok: false, reason: 'subaddress' }
  // Matched as typed: lower-casing first would turn a look-alike letter into the ASCII one it resembles.
  if (!ADDRESS.test(typed)) return { ok: false, reason: 'invalid' }
  const email = typed.toLowerCase()
  return { ok: true, email, domain: email.slice(email.indexOf('@') + 1) }
}

/** The shape, then the list; a domain is compared whole. */
export function checkEmailSignInAddress(raw: string, allowedDomains: ReadonlySet<string>): EmailSignInAddress {
  const address = parseEmailSignInAddress(raw)
  if (address.ok && !allowedDomains.has(address.domain)) return { ok: false, reason: 'domain' }
  return address
}

/** Whether an account holding only this address is a sign-in (§6); with hosted mail only a domain the deployment's connector signs in is refused, since exchangers are read only when a link is sent. */
export function acceptsSignInAddress(
  raw: string,
  allowedDomains: ReadonlySet<string>,
  allowHostedMail: boolean,
  ssoDomains: ReadonlySet<string> = new Set()
): boolean {
  if (!allowHostedMail) return checkEmailSignInAddress(raw, allowedDomains).ok
  const address = parseEmailSignInAddress(raw)
  return address.ok && !ssoDomains.has(address.domain)
}

// The mail exchangers of the services `allowHostedMail` admits: Google Workspace, Microsoft 365, Alibaba, Tencent, NetEase, Feishu and Lark.
const HOSTED_MAIL_EXCHANGERS: readonly RegExp[] = [
  /^smtp\.google\.com$/,
  /^(?:alt\d\.)?aspmx\.l\.google\.com$/,
  /^aspmx\d\.googlemail\.com$/,
  /^[a-z0-9-]+\.mail\.protection\.outlook\.com$/,
  /^[a-z0-9-]+\.[a-z0-9-]+\.mx\.microsoft$/,
  /^[a-z0-9-]+\.mail\.protection\.partner\.outlook\.cn$/,
  /^mx\d\.qiye\.aliyun\.com$/,
  /^mx[a-z0-9]\.mxhichina\.com$/,
  /^mxbiz\d\.qq\.com$/,
  /^mx[a-z0-9]*\.qiye\.163\.com$/,
  /^qiye163mx\d+\.mxmail\.netease\.com$/,
  /^mx\d\.feishu\.cn$/,
  /^(?:m1|mx\d?|mx-[a-z]{2})\.larksuite\.com$/
]

/** Whether every one of a domain's mail exchangers belongs to a listed service: one that does not could be where its mail is read. */
export function isHostedMail(exchangers: readonly string[]): boolean {
  return (
    exchangers.length > 0 &&
    exchangers.every((exchanger) => {
      const host = exchanger.toLowerCase().replace(/\.$/, '')
      return HOSTED_MAIL_EXCHANGERS.some((pattern) => pattern.test(host))
    })
  )
}
