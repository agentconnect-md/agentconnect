// What the meeting tab's network did before admission, for the log: origins, paths, statuses and cookie names, never a value (google-meeting-service.md §12.3).
import { originAndPath } from './page.js'

/** One thing the tab did, `ms` after the watch began. */
export interface NetworkNote {
  ms: number
  what: 'navigate' | 'document' | 'accounts' | 'status' | 'failed' | 'cookies-set' | 'cookies-blocked'
  [field: string]: unknown
}

/** A cookie as the browser holds it: its name and domain, and the seconds it has left, null for a session cookie. */
export interface CookieLife {
  name: string
  domain: string
  left: number | null
}

const NOTES_MAX = 80
const REQUESTS_MAX = 500
const NAMES_MAX = 20
// Hosts whose cookies make the Google session.
const SESSION_HOST = /(^|\.)(google\.com|googleapis\.com)$/i

const hostOf = (url: string): string => {
  try {
    return new URL(url).hostname
  } catch {
    return ''
  }
}

// A cookie name as RFC 6265 allows it; anything else may be a value and is never logged.
const NAME_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,64}$/
const validName = (name: string | undefined): string | undefined => {
  const trimmed = name?.trim()
  return trimmed && NAME_TOKEN.test(trimmed) ? trimmed : undefined
}

/** A cookie line's name, read only before its first `;` and only when a valid name is followed by `=`. */
export function cookieLineName(line: string): string | undefined {
  const pair = line.split(';', 1)[0]!
  const equals = pair.indexOf('=')
  return equals > 0 ? validName(pair.slice(0, equals)) : undefined
}

// The cookie names a response's Set-Cookie lines set and clear; a line with no valid name is left out.
export function setCookieNames(header: string): { set: string[]; cleared: string[] } {
  const set: string[] = []
  const cleared: string[] = []
  for (const line of header.split('\n')) {
    const name = cookieLineName(line)
    if (!name) continue
    const semicolon = line.indexOf(';')
    const attributes = semicolon < 0 ? '' : line.slice(semicolon)
    const expires = /;\s*expires=([^;]+)/i.exec(attributes)?.[1]
    const gone = /;\s*max-age=(0|-\d+)\s*(;|$)/i.test(attributes) || (!!expires && Date.parse(expires) < Date.now())
    ;(gone ? cleared : set).push(name)
  }
  return { set: set.slice(0, NAMES_MAX), cleared: cleared.slice(0, NAMES_MAX) }
}

/** Keeps the latest notes of the tab's navigations, redirects, failures and Google cookie changes. */
export class NetworkWatch {
  private readonly notes: NetworkNote[] = []
  private readonly urls = new Map<string, string>()
  private readonly began: number

  constructor(
    private readonly options: {
      // The tab's main frame, whose id is its target's.
      mainFrame: string
      now: () => number
    }
  ) {
    this.began = options.now()
  }

  /** Takes one DevTools event of the tab. */
  take(method: string, params: Record<string, unknown>): void {
    const id = typeof params.requestId === 'string' ? params.requestId : ''
    switch (method) {
      case 'Page.frameRequestedNavigation':
        if (params.frameId === this.options.mainFrame)
          this.note('navigate', {
            url: originAndPath(String(params.url ?? '')),
            reason: params.reason,
            disposition: params.disposition
          })
        return
      case 'Network.requestWillBeSent': {
        const request = (params.request ?? {}) as { url?: string; method?: string }
        const url = String(request.url ?? '')
        if (id) this.remember(id, url)
        const redirect = params.redirectResponse as { status?: number; url?: string } | undefined
        if (params.type === 'Document' && params.frameId === this.options.mainFrame) {
          this.note('document', {
            url: originAndPath(url),
            ...(redirect ? { after: redirect.status, from: originAndPath(String(redirect.url ?? '')) } : {}),
            ...initiator(params.initiator)
          })
        } else if (hostOf(url) === 'accounts.google.com')
          this.note('accounts', { url: originAndPath(url), type: params.type, method: request.method })
        return
      }
      case 'Network.responseReceived': {
        const response = (params.response ?? {}) as { status?: number; url?: string }
        if ((response.status ?? 0) >= 400)
          this.note('status', {
            url: originAndPath(String(response.url ?? '')),
            status: response.status,
            type: params.type
          })
        return
      }
      case 'Network.loadingFailed':
        if (!params.canceled || params.blockedReason)
          this.note('failed', {
            url: originAndPath(this.urls.get(id) ?? ''),
            type: params.type,
            error: params.errorText,
            ...(params.blockedReason ? { blocked: params.blockedReason } : {}),
            ...(params.corsErrorStatus ? { cors: (params.corsErrorStatus as { corsError?: string }).corsError } : {})
          })
        this.urls.delete(id)
        return
      case 'Network.loadingFinished':
        this.urls.delete(id)
        return
      case 'Network.responseReceivedExtraInfo': {
        const url = this.urls.get(id) ?? ''
        if (!SESSION_HOST.test(hostOf(url))) return
        const headers = (params.headers ?? {}) as Record<string, string>
        const header = Object.entries(headers).find(([name]) => name.toLowerCase() === 'set-cookie')?.[1]
        if (header) {
          const { set, cleared } = setCookieNames(header)
          if (cleared.length || set.some((name) => /SID|PSID/.test(name)))
            this.note('cookies-set', { url: originAndPath(url), status: params.statusCode, set, cleared })
        }
        const blocked = blockedNames((params.blockedCookies ?? []) as BlockedCookie[])
        if (blocked.length) this.note('cookies-blocked', { url: originAndPath(url), on: 'response', cookies: blocked })
        return
      }
      case 'Network.requestWillBeSentExtraInfo': {
        const url = this.urls.get(id) ?? ''
        if (url && !SESSION_HOST.test(hostOf(url))) return
        const blocked = blockedNames((params.associatedCookies ?? []) as BlockedCookie[])
        if (blocked.length) this.note('cookies-blocked', { url: originAndPath(url), on: 'request', cookies: blocked })
        return
      }
    }
  }

  /** The notes of the last `ms`, oldest first. */
  recent(ms: number): NetworkNote[] {
    const since = this.options.now() - this.began - ms
    return this.notes.filter((note) => note.ms >= since)
  }

  private note(what: NetworkNote['what'], fields: Record<string, unknown>): void {
    this.notes.push({ ms: this.options.now() - this.began, what, ...fields })
    if (this.notes.length > NOTES_MAX) this.notes.shift()
  }

  private remember(id: string, url: string): void {
    this.urls.set(id, url)
    if (this.urls.size > REQUESTS_MAX) this.urls.delete(this.urls.keys().next().value!)
  }
}

interface BlockedCookie {
  blockedReasons?: string[]
  exemptionReason?: string
  cookie?: { name?: string }
  cookieLine?: string
}

// Names and reasons of the cookies the browser left out, never their values.
function blockedNames(cookies: BlockedCookie[]): string[] {
  return cookies
    .filter((entry) => entry.blockedReasons?.length)
    .slice(0, NAMES_MAX)
    .map((entry) => {
      const name = (entry.cookie ? validName(entry.cookie.name) : cookieLineName(entry.cookieLine ?? '')) ?? '?'
      return `${name}:${entry.blockedReasons!.join('+')}`
    })
}

// Who started a navigation: the kind, and for a script its top frame's origin, path and function.
function initiator(value: unknown): Record<string, unknown> {
  const init = (value ?? {}) as {
    type?: string
    url?: string
    stack?: { callFrames?: { url?: string; functionName?: string }[] }
  }
  const frame = init.stack?.callFrames?.[0]
  return {
    by: init.type,
    ...(frame ? { script: originAndPath(frame.url ?? ''), fn: (frame.functionName ?? '').slice(0, 40) } : {}),
    ...(!frame && init.url ? { script: originAndPath(init.url) } : {})
  }
}

/** The cookies' names, domains and seconds left, from DevTools' cookie records, sorted by name. */
export function cookieLives(
  cookies: { name: string; domain: string; expires?: number; session?: boolean }[],
  nowMs: number
): CookieLife[] {
  return cookies
    .map((cookie) => ({
      name: cookie.name,
      domain: cookie.domain,
      left: cookie.session || !cookie.expires || cookie.expires < 0 ? null : Math.round(cookie.expires - nowMs / 1000)
    }))
    .sort((a, b) => a.name.localeCompare(b.name) || a.domain.localeCompare(b.domain))
}

/** What changed between two cookie readings: names gone, new, and those whose time left dropped or grew by more than drift. */
export function cookieChanges(
  before: CookieLife[],
  after: CookieLife[],
  elapsedSeconds: number
): { gone: string[]; added: string[]; renewed: string[] } {
  const key = (cookie: CookieLife) => `${cookie.name}@${cookie.domain}`
  const was = new Map(before.map((cookie) => [key(cookie), cookie]))
  const now = new Map(after.map((cookie) => [key(cookie), cookie]))
  const gone = [...was.keys()].filter((name) => !now.has(name))
  const added = [...now.keys()].filter((name) => !was.has(name))
  const renewed = [...now.entries()].flatMap(([name, cookie]) => {
    const old = was.get(name)
    if (!old || old.left === null || cookie.left === null) return []
    return Math.abs(old.left - elapsedSeconds - cookie.left) > 5 ? [name] : []
  })
  return { gone, added, renewed }
}
