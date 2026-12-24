/** Which addresses a sign-in link may be sent to (email-link-sign-in.md §4): a pure decision on the address alone. */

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

export type EmailSignInAddress =
  { ok: true; email: string; domain: string } | { ok: false; reason: 'invalid' | 'subaddress' | 'domain' }

// One mailbox name and one domain; anything a provider could read two ways is refused, not normalized.
const ADDRESS =
  /^(?!\.)(?![^@]*\.\.)(?![^@]*\.@)[a-z0-9._-]{1,64}@((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63})$/i

/** Lower-cases and checks an address; `+` is refused before the pattern so it reports as a subaddress. */
export function checkEmailSignInAddress(raw: string, allowedDomains: ReadonlySet<string>): EmailSignInAddress {
  const typed = raw.trim()
  if (typed.length > 254) return { ok: false, reason: 'invalid' }
  if (typed.includes('+')) return { ok: false, reason: 'subaddress' }
  // Matched as typed: lower-casing first would turn a look-alike letter into the ASCII one it resembles.
  if (!ADDRESS.test(typed)) return { ok: false, reason: 'invalid' }
  const email = typed.toLowerCase()
  const domain = email.slice(email.indexOf('@') + 1)
  if (!allowedDomains.has(domain)) return { ok: false, reason: 'domain' }
  return { ok: true, email, domain }
}
