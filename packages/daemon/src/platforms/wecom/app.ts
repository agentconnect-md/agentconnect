// A WeCom bot's self-built app (wecom-integration.md §6): a token and three lookups, used only to name people.
import { z } from 'zod'
import type { IntegrationWeComApp } from '@agentconnect.md/protocol'

/** WeCom's public API host; privately deployed WeCom is out of scope. */
export const WECOM_API_BASE = 'https://qyapi.weixin.qq.com'
export const WECOM_APP_REQUEST_TIMEOUT_MS = 10_000
// Every answer the three lookups use is a small JSON object; anything larger is not one of them.
export const WECOM_APP_MAX_RESPONSE_BYTES = 256 * 1024
// At most this many WeCom calls a minute per credential, token requests included; over it a name is unknown.
export const WECOM_APP_CALLS_PER_MINUTE = 60
// A token is replaced this long before WeCom says it expires.
const TOKEN_MARGIN_MS = 5 * 60_000
const NAME_MAX_CHARS = 256
// The account the status check looks up; any answer about it but a refused address or credential is a pass.
export const STATUS_PROBE_ACCOUNT = 'agentconnect-status-probe'

// WeCom's global error codes this client tells apart (official doc, path 90313).
const ERRCODE_INVALID_SECRET = 40001
const ERRCODE_INVALID_CORPID = 40013
const ERRCODE_INVALID_TOKEN = 40014
const ERRCODE_TOKEN_EXPIRED = 42001
const ERRCODE_IP_NOT_ALLOWED = 60020

/** Why a request got no answer, as a bounded code: never WeCom's message text. */
export type WeComAppFailure = 'secret_rejected' | 'ip_not_allowed' | 'unreachable' | 'budget' | `wecom_${number}`

export class WeComAppError extends Error {
  constructor(readonly code: WeComAppFailure) {
    super(`wecom app: request failed (${code})`)
    this.name = 'WeComAppError'
  }
}

/** The status check's failure as the Control Plane records it. */
export function weComAppFailure(error: unknown): WeComAppFailure {
  return error instanceof WeComAppError ? error.code : 'unreachable'
}

const Envelope = z.object({ errcode: z.number().int().optional() }).passthrough()
const TokenBody = z.object({ access_token: z.string().min(1), expires_in: z.number().positive() })
const UserBody = z.object({ name: z.string().max(NAME_MAX_CHARS).optional() })
const ContactBody = z.object({
  external_contact: z.object({
    name: z.string().max(NAME_MAX_CHARS).optional(),
    corp_name: z.string().max(NAME_MAX_CHARS).optional()
  })
})
const ConvertBody = z.object({
  userid_list: z.array(z.object({ open_userid: z.string(), userid: z.string().min(1) })).optional()
})

// An outside contact's id starts with `wm` (or `wo`, which an encrypted member id may share).
const CONTACT_ID = /^w[mo][A-Za-z0-9_-]{6,}$/
const MAYBE_ENCRYPTED = /^wo[A-Za-z0-9_-]{6,}$/

/** An outside contact as named in a conversation: their name, with their company when WeCom gives one. */
export function weComContactLabel(name: string, corpName?: string): string {
  const company = corpName?.trim()
  return company ? `${name}@${company}` : name
}

export interface WeComAppClientDeps {
  fetchImpl?: typeof fetch
  /** The API origin; tests point it at a fake server. */
  baseUrl?: string
  timeoutMs?: number
  signal?: AbortSignal
  now?(): number
}

/** One credential and its token; the secret and token never leave this object. */
export class WeComAppClient {
  readonly corpId: string
  private readonly secret: string
  private readonly base: string
  private token?: { value: string; until: number }
  private tokenAsk?: Promise<string>
  private calls: number[] = []

  constructor(
    app: IntegrationWeComApp,
    private readonly deps: WeComAppClientDeps = {}
  ) {
    this.corpId = app.corpId
    this.secret = app.secret
    this.base = deps.baseUrl ?? WECOM_API_BASE
  }

  /** Whether this client holds exactly `app`. */
  serves(app: IntegrationWeComApp): boolean {
    return this.corpId === app.corpId && this.secret === app.secret
  }

  /** The status check: a fresh token, then one lookup of an account no one has, which only an unlisted address fails. */
  async check(): Promise<void> {
    this.token = undefined
    await this.accessToken()
    // WeCom issues a token to any address but refuses an unlisted one before it looks the account up.
    await this.call('GET', '/cgi-bin/user/get', { userid: STATUS_PROBE_ACCOUNT }).catch(notFound)
  }

  /** A person's name: an outside contact as `name@company`, else a member by their account or encrypted id; undefined when WeCom names nobody. */
  async name(id: string): Promise<string | undefined> {
    if (CONTACT_ID.test(id)) {
      const contact = await this.contactName(id).catch(() => undefined)
      if (contact || !MAYBE_ENCRYPTED.test(id)) return contact
    }
    return this.memberName(id)
  }

  /** A member's name, converting an encrypted id to the account id first; that account id is used for nothing else. */
  async memberName(id: string): Promise<string | undefined> {
    let account = id
    if (MAYBE_ENCRYPTED.test(id)) {
      const body = await this.call('POST', '/cgi-bin/batch/openuserid_to_userid', {}, { open_userid_list: [id] })
      const converted = ConvertBody.safeParse(body).data?.userid_list?.find((entry) => entry.open_userid === id)
      if (!converted) return undefined
      account = converted.userid
    }
    const body = await this.call('GET', '/cgi-bin/user/get', { userid: account }).catch(notFound)
    return UserBody.safeParse(body).data?.name?.trim() || undefined
  }

  /** An outside contact's name, with their company when they are a WeCom user of another enterprise. */
  async contactName(id: string): Promise<string | undefined> {
    const body = await this.call('GET', '/cgi-bin/externalcontact/get', { external_userid: id }).catch(notFound)
    const contact = ContactBody.safeParse(body).data?.external_contact
    const name = contact?.name?.trim()
    return name ? weComContactLabel(name, contact?.corp_name) : undefined
  }

  private now(): number {
    return (this.deps.now ?? Date.now)()
  }

  /** Take one call from the minute's budget, or refuse without calling. */
  private take(): void {
    const now = this.now()
    this.calls = this.calls.filter((at) => now - at < 60_000)
    if (this.calls.length >= WECOM_APP_CALLS_PER_MINUTE) throw new WeComAppError('budget')
    this.calls.push(now)
  }

  private accessToken(): Promise<string> {
    if (this.token && this.now() < this.token.until) return Promise.resolve(this.token.value)
    // Concurrent callers share one `gettoken`.
    this.tokenAsk ??= this.fetchToken().finally(() => (this.tokenAsk = undefined))
    return this.tokenAsk
  }

  private async fetchToken(): Promise<string> {
    const body = await this.request('GET', '/cgi-bin/gettoken', { corpid: this.corpId, corpsecret: this.secret })
    const parsed = TokenBody.safeParse(body)
    if (!parsed.success) throw new WeComAppError('unreachable')
    const lifetime = Math.max(0, parsed.data.expires_in * 1000 - TOKEN_MARGIN_MS)
    this.token = { value: parsed.data.access_token, until: this.now() + lifetime }
    return parsed.data.access_token
  }

  /** One authenticated call; a refused token costs one refresh and one retry. */
  private async call(
    method: 'GET' | 'POST',
    path: string,
    query: Record<string, string>,
    json?: unknown
  ): Promise<unknown> {
    for (let attempt = 0; ; attempt++) {
      const token = await this.accessToken()
      try {
        return await this.request(method, path, { ...query, access_token: token }, json)
      } catch (error) {
        const code = error instanceof WeComAppError ? error.code : undefined
        const refused = code === `wecom_${ERRCODE_INVALID_TOKEN}` || code === `wecom_${ERRCODE_TOKEN_EXPIRED}`
        if (!refused || attempt > 0) throw error
        if (this.token?.value === token) this.token = undefined
      }
    }
  }

  private async request(
    method: 'GET' | 'POST',
    path: string,
    query: Record<string, string>,
    json?: unknown
  ): Promise<unknown> {
    this.take()
    const url = `${this.base}${path}?${new URLSearchParams(query).toString()}`
    const timeout = AbortSignal.timeout(this.deps.timeoutMs ?? WECOM_APP_REQUEST_TIMEOUT_MS)
    const signal = this.deps.signal ? AbortSignal.any([this.deps.signal, timeout]) : timeout
    let text: string
    try {
      const response = await (this.deps.fetchImpl ?? fetch)(url, {
        method,
        headers: json === undefined ? {} : { 'Content-Type': 'application/json' },
        ...(json === undefined ? {} : { body: JSON.stringify(json) }),
        redirect: 'manual',
        signal
      })
      if (response.status !== 200) throw new WeComAppError('unreachable')
      text = await cappedText(response, WECOM_APP_MAX_RESPONSE_BYTES)
    } catch (error) {
      if (error instanceof WeComAppError) throw error
      throw new WeComAppError('unreachable')
    }
    let body: unknown
    try {
      body = JSON.parse(text) as unknown
    } catch {
      throw new WeComAppError('unreachable')
    }
    const envelope = Envelope.safeParse(body)
    if (!envelope.success) throw new WeComAppError('unreachable')
    const errcode = envelope.data.errcode ?? 0
    if (errcode === 0) return body
    if (errcode === ERRCODE_INVALID_SECRET || errcode === ERRCODE_INVALID_CORPID)
      throw new WeComAppError('secret_rejected')
    if (errcode === ERRCODE_IP_NOT_ALLOWED) throw new WeComAppError('ip_not_allowed')
    throw new WeComAppError(`wecom_${errcode}`)
  }
}

/** A lookup WeCom refused for this person reads as no name; the credential's own failures still throw. */
function notFound(error: unknown): undefined {
  const code = weComAppFailure(error)
  if (code === 'secret_rejected' || code === 'ip_not_allowed' || code === 'unreachable' || code === 'budget')
    throw error
  return undefined
}

async function cappedText(response: Response, max: number): Promise<string> {
  const reader = response.body?.getReader()
  if (!reader) return ''
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > max) {
      await reader.cancel().catch(() => undefined)
      throw new WeComAppError('unreachable')
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks).toString('utf8')
}
