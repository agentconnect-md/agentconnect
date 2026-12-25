// Organization single sign-on, as the browser sees it: the deployment switch, the remembered sign-in method, and a test sign-in in flight.
import { randomUuid } from '@/lib/random-uuid'
import type { SocialLoginTarget } from '@/lib/social-login-providers'

/** True where organizations own their SSO connections; matches PublicEnvScript so server and browser agree. */
export function organizationSsoEnabled(): boolean {
  const raw =
    typeof window === 'undefined'
      ? (process.env.ORGANIZATION_SSO ?? process.env.NEXT_PUBLIC_ORGANIZATION_SSO)
      : window.__AC_ENV?.ORGANIZATION_SSO
  return raw === 'true'
}

/** How the deployment's own SSO connector admits members to its organization; null where it has none. */
export function deploymentSsoMemberSource(): 'invite' | 'domain' | null {
  const raw =
    typeof window === 'undefined'
      ? (process.env.SSO_MEMBER_SOURCE ?? process.env.NEXT_PUBLIC_SSO_MEMBER_SOURCE)
      : window.__AC_ENV?.SSO_MEMBER_SOURCE
  return raw === 'invite' || raw === 'domain' ? raw : null
}

export const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

/** The sign-in method this browser used last; it is marked "Last used" next time, and the server is never asked. */
export type LastSignIn =
  | { method: 'email'; email: string }
  // A one-time link sent to the address (email-link-sign-in.md).
  | { method: 'link'; email: string }
  | { method: 'social'; target: SocialLoginTarget }
  | { method: 'sso'; connectorId: string }

const LAST_KEY = 'ac.lastSignIn'
const PENDING_KEY = 'ac.pendingSignIn'

function parseSignIn(raw: string | null): LastSignIn | null {
  if (!raw) return null
  try {
    const value = JSON.parse(raw) as Partial<{ method: string; email: string; target: string; connectorId: string }>
    if (value.method === 'email' && typeof value.email === 'string' && EMAIL_RE.test(value.email)) {
      return { method: 'email', email: value.email }
    }
    if (value.method === 'link' && typeof value.email === 'string' && EMAIL_RE.test(value.email)) {
      return { method: 'link', email: value.email }
    }
    if (value.method === 'social' && typeof value.target === 'string') {
      return { method: 'social', target: value.target as SocialLoginTarget }
    }
    if (value.method === 'sso' && typeof value.connectorId === 'string' && value.connectorId) {
      return { method: 'sso', connectorId: value.connectorId }
    }
  } catch {
    /* an unreadable value is no preference */
  }
  return null
}

export function readLastSignIn(): LastSignIn | null {
  try {
    return parseSignIn(localStorage.getItem(LAST_KEY))
  } catch {
    return null
  }
}

const LINK_ASKED_KEY = 'ac.signInLinkAsked'
const LINK_ASKED_MS = 15 * 60_000

type LinkAsked = { id: string; email: string; at: number }

function readLinkAsked(now: number): LinkAsked | null {
  try {
    const asked = JSON.parse(localStorage.getItem(LINK_ASKED_KEY) ?? 'null') as Partial<LinkAsked> | null
    if (typeof asked?.id !== 'string' || !asked.id || typeof asked.email !== 'string') return null
    return typeof asked.at === 'number' && now - asked.at < LINK_ASKED_MS ? (asked as LinkAsked) : null
  } catch {
    return null
  }
}

/** The id a request for a link to the address carries: the one still noted for it, so an earlier link stays this browser's too, or a new one. */
export function signInLinkAskId(email: string, now: number = Date.now()): string {
  const asked = readLinkAsked(now)
  return asked?.email === email.toLowerCase() ? asked.id : randomUuid()
}

/** This browser asked for a sign-in link under the id; the page a link opens goes on by itself only then. */
export function noteSignInLinkAsked(email: string, id: string): void {
  try {
    localStorage.setItem(LINK_ASKED_KEY, JSON.stringify({ id, email: email.toLowerCase(), at: Date.now() }))
  } catch {
    /* storage unavailable: the link asks for a click instead */
  }
}

/** Whether this browser asked for the link a moment ago, by the id it carries: its address may be the account's own, not the asked one. One asking covers one link. */
export function takeSignInLinkAsked(id: string | null, now: number = Date.now()): boolean {
  if (!id || readLinkAsked(now)?.id !== id) return false
  try {
    localStorage.removeItem(LINK_ASKED_KEY)
    return true
  } catch {
    return false
  }
}

/** Note the method a sign-in is leaving with; it only counts once the sign-in completes. */
export function notePendingSignIn(method: LastSignIn): void {
  try {
    sessionStorage.setItem(PENDING_KEY, JSON.stringify(method))
  } catch {
    /* storage unavailable: the next visit simply has no preference */
  }
}

/** A sign-in completed: the method it left with becomes the remembered one. */
export function commitPendingSignIn(): void {
  try {
    const pending = parseSignIn(sessionStorage.getItem(PENDING_KEY))
    sessionStorage.removeItem(PENDING_KEY)
    if (pending) localStorage.setItem(LAST_KEY, JSON.stringify(pending))
  } catch {
    /* storage unavailable */
  }
}

/** A test sign-in in flight: what the landing page presents and shows. */
export interface PendingSsoTest {
  nonce: string
  /** Where "Back to Settings" returns. */
  returnTo: string
  /** When the test window closes; a later sign-in in this tab is an ordinary one. */
  expiresAt: string
}

const TEST_KEY = 'ac.ssoTest'

/** Checked before a test window opens: without this storage the landing page could not present the nonce. */
export function canStashSsoTest(): boolean {
  try {
    sessionStorage.setItem(`${TEST_KEY}.probe`, '1')
    sessionStorage.removeItem(`${TEST_KEY}.probe`)
    return true
  } catch {
    return false
  }
}

export function stashSsoTest(test: PendingSsoTest): void {
  try {
    sessionStorage.setItem(TEST_KEY, JSON.stringify(test))
  } catch {
    /* checked with canStashSsoTest before the window opened */
  }
}

/** The part of a server refusal after its English lead-in (the domains, the reason), or the whole message without one. */
export function refusalDetail(message: string, lead: string): string {
  const at = message.indexOf(lead)
  return at === -1 ? message : message.slice(at + lead.length).trim()
}

/** Dropped before any ordinary SSO sign-in, and when a test fails to leave, so its landing is never taken for a test. */
export function clearSsoTest(): void {
  try {
    sessionStorage.removeItem(TEST_KEY)
  } catch {
    /* nothing was stashed without storage */
  }
}

/** Read once: a reload of the landing page must not present the nonce again. */
export function takeSsoTest(now: number = Date.now()): PendingSsoTest | null {
  try {
    const raw = sessionStorage.getItem(TEST_KEY)
    sessionStorage.removeItem(TEST_KEY)
    if (!raw) return null
    const value = JSON.parse(raw) as Partial<PendingSsoTest>
    if (typeof value.nonce !== 'string') return null
    if (typeof value.expiresAt !== 'string' || !(Date.parse(value.expiresAt) > now)) return null
    const returnTo =
      typeof value.returnTo === 'string' && value.returnTo.startsWith('/') && !value.returnTo.startsWith('//')
        ? value.returnTo
        : '/settings'
    return { nonce: value.nonce, returnTo, expiresAt: value.expiresAt }
  } catch {
    return null
  }
}
