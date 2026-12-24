// What the meeting tab's network did before admission, for the log: origins, paths, statuses and cookie names, never a value (google-meeting-service.md §12.3).
import { originAndPath } from './page.js'

/** One thing the tab did, `ms` after the watch began. */
export interface NetworkNote {
  ms: number
  what:
    | 'navigate'
    | 'document'
    | 'accounts'
    | 'status'
    | 'failed'
    | 'cookies-set'
    | 'cookies-blocked'
    | 'poll-401'
    | 'rotation'
    | 'session-headers'
    | 'psidts'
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
// Meet's poll whose 401 sends the tab to Google's account chooser.
const POLL = 'https://meet.google.com/$rpc/google.rtc.meetings.v1.MeetingSpaceService/SyncMeetingSpaceCollections'
// Google's cookie rotation and bound-session pages on its accounts host.
const ROTATION = /Rotate|CheckCookie|bscframe|BoundSession/i
// Session-binding (DBSC) headers, logged by name only.
const BINDING_HEADER = /^(sec-session-|secure-session-|sec-secure-session-)/i
// The short-lived session timestamp cookies Google rotates.
const PSIDTS = /SIDTS/
// Cookies left out only because they belong to another host or path: normal, so not noted.
const ROUTINE_BLOCK = /^(DomainMismatch|NotOnPath)$/
// Notes handed to the log as they happen, at most this many per watch.
const NOTABLE_MAX = 60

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
  // Meet's polls in flight with their Authorization, and those answered 401 until their body is read.
  private readonly polls = new Map<string, { schemes: string[]; stamp?: number }>()
  private readonly refused = new Map<string, Record<string, unknown>>()
  // The cookie names a poll's response set, kept whichever of its two response events comes first.
  private readonly pollCookies = new Map<string, string[]>()
  private readonly bindings = new Set<string>()
  private notables = 0

  constructor(
    private readonly options: {
      // The tab's main frame, whose id is its target's.
      mainFrame: string
      now: () => number
      // Told at once of a poll's 401, a rotation request, a session-binding header and a session timestamp cookie.
      onNotable?: (note: NetworkNote) => void
      // The body of a finished response the browser still holds.
      readBody?: (requestId: string) => Promise<string | undefined>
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
        const request = (params.request ?? {}) as { url?: string; method?: string; headers?: Record<string, unknown> }
        const url = String(request.url ?? '')
        if (id) this.remember(id, url)
        if (id && url.split('?')[0] === POLL) this.polls.set(id, authorization(request.headers ?? {}))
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
        const response = (params.response ?? {}) as { status?: number; url?: string; headers?: Record<string, unknown> }
        const url = String(response.url ?? '')
        if ((response.status ?? 0) >= 400)
          this.note('status', { url: originAndPath(url), status: response.status, type: params.type })
        if (hostOf(url) === 'accounts.google.com' && ROTATION.test(new URL(url).pathname))
          this.notable('rotation', { url: originAndPath(url), status: response.status, type: params.type })
        const auth = this.polls.get(id)
        if (auth && response.status === 401) {
          const headers = response.headers ?? {}
          const date = Date.parse(headerValue(headers, 'date') ?? '')
          this.refused.set(id, {
            url: originAndPath(url),
            status: 401,
            auth: auth.schemes,
            ...(auth.stamp && date ? { authAgeSec: Math.round(date / 1000 - auth.stamp) } : {}),
            ...challenge(headerValue(headers, 'www-authenticate')),
            type: headerValue(headers, 'content-type')?.split(';')[0]?.trim()
          })
        }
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
        this.finish(id)
        return
      case 'Network.loadingFinished':
        this.finish(id)
        return
      case 'Network.responseReceivedExtraInfo': {
        const url = this.urls.get(id) ?? ''
        if (!SESSION_HOST.test(hostOf(url))) return
        const headers = (params.headers ?? {}) as Record<string, unknown>
        this.binding(url, 'response', headers)
        const header = headerValue(headers, 'set-cookie')
        if (header) {
          const { set, cleared } = setCookieNames(header)
          if (this.polls.has(id)) this.pollCookies.set(id, [...set, ...cleared])
          if (cleared.length || set.some((name) => /SID/.test(name) && !/SIDCC$/.test(name)))
            this.note('cookies-set', { url: originAndPath(url), status: params.statusCode, set, cleared })
          const stamps = [...set, ...cleared].filter((name) => PSIDTS.test(name))
          if (stamps.length)
            this.notable('psidts', { url: originAndPath(url), status: params.statusCode, set, cleared })
        }
        const blocked = blockedNames((params.blockedCookies ?? []) as BlockedCookie[])
        if (blocked.length) this.note('cookies-blocked', { url: originAndPath(url), on: 'response', cookies: blocked })
        return
      }
      case 'Network.requestWillBeSentExtraInfo': {
        const url = this.urls.get(id) ?? ''
        if (url && !SESSION_HOST.test(hostOf(url))) return
        if (url) this.binding(url, 'request', (params.headers ?? {}) as Record<string, unknown>)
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

  private note(what: NetworkNote['what'], fields: Record<string, unknown>): NetworkNote {
    const note = { ms: this.options.now() - this.began, what, ...fields }
    this.notes.push(note)
    if (this.notes.length > NOTES_MAX) this.notes.shift()
    return note
  }

  private notable(what: NetworkNote['what'], fields: Record<string, unknown>): void {
    const note = this.note(what, fields)
    if (this.notables++ < NOTABLE_MAX) this.options.onNotable?.(note)
  }

  // Session-binding headers by name, once per path and set of names.
  private binding(url: string, on: 'request' | 'response', headers: Record<string, unknown>): void {
    const names = Object.keys(headers)
      .filter((name) => BINDING_HEADER.test(name))
      .map((name) => name.toLowerCase())
    if (!names.length) return
    const key = `${on} ${originAndPath(url)} ${names.sort().join(',')}`
    if (this.bindings.has(key)) return
    this.bindings.add(key)
    this.notable('session-headers', { url: originAndPath(url), on, names })
  }

  private finish(id: string): void {
    this.urls.delete(id)
    this.polls.delete(id)
    const cookies = this.pollCookies.get(id)
    this.pollCookies.delete(id)
    const refused = this.refused.get(id)
    if (!refused) return
    this.refused.delete(id)
    if (cookies) refused.cookies = cookies
    void (async () => {
      const body = await this.options.readBody?.(id).catch(() => undefined)
      this.notable('poll-401', { ...refused, ...(body === undefined ? {} : errorCodes(body)) })
    })()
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
    .filter((entry) => entry.blockedReasons?.some((reason) => !ROUTINE_BLOCK.test(reason)))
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

const headerValue = (headers: Record<string, unknown>, name: string): string | undefined => {
  const found = Object.entries(headers).find(([key]) => key.toLowerCase() === name)?.[1]
  return typeof found === 'string' ? found : undefined
}

/** The Authorization header's scheme names and the oldest time it signs, in epoch seconds; never a hash or token. */
export function authorization(headers: Record<string, unknown>): { schemes: string[]; stamp?: number } {
  const value = headerValue(headers, 'authorization')
  if (value === undefined) return { schemes: [] }
  const schemes = value.split(/\s+/).filter((token) => /^(Bearer|Basic|[A-Z0-9]{2,24}HASH)$/.test(token))
  const stamps = [...value.matchAll(/(?:^|\s)(\d{9,11})_/g)].map((match) => Number(match[1]))
  return { schemes: schemes.slice(0, 6), ...(stamps.length ? { stamp: Math.min(...stamps) } : {}) }
}

// A WWW-Authenticate challenge's scheme and error code, never its other parameters.
function challenge(value: string | undefined): Record<string, string> {
  if (!value) return {}
  const scheme = /^\s*([A-Za-z][A-Za-z0-9-]{0,30})\b/.exec(value)?.[1]
  const error = /\berror="?([A-Za-z0-9_]{1,40})/.exec(value)?.[1]
  return { ...(scheme ? { challenge: scheme } : {}), ...(error ? { challengeError: error } : {}) }
}

/** The codes in a Google error body: its numeric status, upper-case reasons and error type names, never its text. */
export function errorCodes(body: string): { code?: number; reasons: string[]; types: string[]; bytes: number } {
  const text = body.slice(0, 16_384)
  const code = /^\s*\[\s*(\d{1,3})\s*,/.exec(text)?.[1] ?? /"code"\s*:\s*(\d{1,3})\b/.exec(text)?.[1]
  const reasons = [...new Set(text.match(/\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b|\bUNAUTHENTICATED\b/g) ?? [])].slice(0, 8)
  const types = [...new Set(text.match(/type\.googleapis\.com\/[\w.]+/g) ?? [])].slice(0, 4)
  return { ...(code ? { code: Number(code) } : {}), reasons, types, bytes: body.length }
}
