// Signing a bot in to Google through the meeting service's IdP (google-meeting-service.md §6, §9.5, §12.3): a ticket cookie, then email first.
import type { CookieSeen } from './page.js'

/** What a signed-in join needs: the bot's address, the IdP's HTTPS origin and the one-time ticket the IdP takes as a cookie. */
export interface SignInOptions {
  email: string
  idpUrl: string
  ticket: string
  // SHA-256 SPKI pins (base64) of the IdP's self-signed certificate.
  idpSpki?: readonly string[]
  // No Google session by then is a failed sign-in.
  timeoutMs?: number
  // One more single-use ticket, for when Google asks the bot to sign in again after the meeting opened; undefined when refused.
  nextTicket?: () => Promise<string | undefined>
}

export const SIGN_IN_TIMEOUT_MS = 30_000

/** The cookie the IdP reads the ticket from (§9.5). */
export const SIGN_IN_TICKET_COOKIE = 'ac_meeting_ticket'

/** Google's sign-in page, in English so its texts match. */
export const GOOGLE_SIGN_IN_URL =
  'https://accounts.google.com/ServiceLogin?hl=en&continue=https%3A%2F%2Fmeet.google.com%2F%3Fhl%3Den'

/** Where a Google session's cookies are sent. */
export const GOOGLE_COOKIE_URLS = ['https://accounts.google.com/', 'https://meet.google.com/'] as const

/** The cookies only a signed-in Google session holds. */
export const GOOGLE_SESSION_COOKIES: ReadonlySet<string> = new Set(['SID', '__Secure-1PSID', '__Secure-3PSID'])

/** The one body the IdP answers a refused sign-in with (§9.5). */
export const IDP_REFUSED = /Could not sign in/

/** Whether the browser holds a Google session: one of its cookies on google.com or a subdomain. */
export function hasGoogleSession(cookies: readonly CookieSeen[]): boolean {
  return cookies.some(({ name, domain }) => {
    const host = domain.replace(/^\./, '').toLowerCase()
    return GOOGLE_SESSION_COOKIES.has(name) && (host === 'google.com' || host.endsWith('.google.com'))
  })
}

// RFC 6265 cookie-octets: no space, quote, comma, semicolon or backslash.
const COOKIE_VALUE = /^[\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]+$/
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

/** The IdP origin a sign-in may use, or why the options cannot sign in. */
export function checkSignIn(options: SignInOptions): { idp: URL } | { problem: string } {
  let idp: URL
  try {
    idp = new URL(options.idpUrl)
  } catch {
    return { problem: 'the IdP URL is not a URL' }
  }
  if (idp.protocol !== 'https:') return { problem: 'the IdP URL is not HTTPS' }
  if (!EMAIL.test(options.email)) return { problem: 'the account email is not an address' }
  if (!COOKIE_VALUE.test(options.ticket)) return { problem: 'the sign-in ticket is not a cookie value' }
  return { idp }
}

/** The host of a URL, or undefined when it does not parse. */
export function hostOf(url: string): string | undefined {
  try {
    return new URL(url).host
  } catch {
    return undefined
  }
}
