// WeCom's QR service that creates a smart bot by a scan (wecom-integration.md §3); it never logs the code, its URL or the Secret.

/** WeCom's scan service origin; the only host a returned QR URL may name. */
export const WECOM_SCAN_ORIGIN = 'https://work.weixin.qq.com'
export const WECOM_SCAN_TIMEOUT_MS = 10_000
/** The single read runs under the agent's move gate, so it gets a shorter bound. */
export const WECOM_SCAN_QUERY_TIMEOUT_MS = 5_000
/** How long WeCom honours an unscanned code. */
export const WECOM_SCAN_CODE_TTL_MS = 5 * 60_000
// Attribution WeCom records for the code, and the caller OS it asks for (3 = Linux).
const SOURCE = 'agentconnect'
const PLAT = '3'
const MAX_RESPONSE_BYTES = 16 * 1024

export type WeComScanErrorCode = 'unavailable' | 'invalid_response'

/** A closed failure: WeCom unreachable or slow, or an answer that is not the documented shape. */
export class WeComScanError extends Error {
  constructor(readonly code: WeComScanErrorCode) {
    super(`wecom scan ${code}`)
    this.name = 'WeComScanError'
  }
}

export interface WeComScanCode {
  scode: string
  qrUrl: string
}

export type WeComScanResult = { status: 'waiting' } | { status: 'success'; botId: string; secret: string }

export interface WeComScanClient {
  generate(): Promise<WeComScanCode>
  /** Reads the code's result; WeCom answers success exactly once, so a caller must keep what it gets. */
  queryResult(scode: string): Promise<WeComScanResult>
}

export interface WeComScanClientOptions {
  fetch?: typeof fetch
  origin?: string
  timeoutMs?: number
  queryTimeoutMs?: number
}

const SCODE = /^[A-Za-z0-9_-]{1,64}$/

export function isWeComScanCode(value: string): boolean {
  return SCODE.test(value)
}

/** True only for an `https://work.weixin.qq.com/...` URL, the one host a QR may send a phone to. */
export function isWeComScanUrl(value: string): boolean {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return false
  }
  return url.protocol === 'https:' && url.host === 'work.weixin.qq.com' && !url.username && !url.password
}

export function createWeComScanClient(options: WeComScanClientOptions = {}): WeComScanClient {
  const doFetch = options.fetch ?? fetch
  const origin = options.origin ?? WECOM_SCAN_ORIGIN
  const timeoutMs = options.timeoutMs ?? WECOM_SCAN_TIMEOUT_MS
  const queryTimeoutMs = options.queryTimeoutMs ?? WECOM_SCAN_QUERY_TIMEOUT_MS

  async function getData(path: string, limitMs: number): Promise<Record<string, unknown>> {
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), limitMs)
    try {
      let res: Response
      try {
        res = await doFetch(`${origin}${path}`, { signal: ctrl.signal, redirect: 'error' })
      } catch {
        throw new WeComScanError('unavailable')
      }
      if (!res.ok) throw new WeComScanError('unavailable')
      const text = await boundedText(res, ctrl)
      let body: unknown
      try {
        body = JSON.parse(text)
      } catch {
        throw new WeComScanError('invalid_response')
      }
      const data = (body as { data?: unknown } | null)?.data
      if (!data || typeof data !== 'object') throw new WeComScanError('invalid_response')
      return data as Record<string, unknown>
    } finally {
      clearTimeout(timer)
    }
  }

  return {
    async generate() {
      const data = await getData(`/ai/qc/generate?source=${SOURCE}&plat=${PLAT}`, timeoutMs)
      const { scode, auth_url: authUrl } = data
      if (typeof scode !== 'string' || !isWeComScanCode(scode)) throw new WeComScanError('invalid_response')
      if (typeof authUrl !== 'string' || !isWeComScanUrl(authUrl)) throw new WeComScanError('invalid_response')
      return { scode, qrUrl: authUrl }
    },
    async queryResult(scode) {
      if (!isWeComScanCode(scode)) throw new WeComScanError('invalid_response')
      const data = await getData(`/ai/qc/query_result?scode=${encodeURIComponent(scode)}`, queryTimeoutMs)
      if (data.status !== 'success') return { status: 'waiting' }
      const info = data.bot_info as { botid?: unknown; secret?: unknown } | undefined
      const botId = typeof info?.botid === 'string' ? info.botid.trim() : ''
      const secret = typeof info?.secret === 'string' ? info.secret.trim() : ''
      if (!/^\S{1,128}$/.test(botId) || !secret || secret.length > 512) throw new WeComScanError('invalid_response')
      return { status: 'success', botId, secret }
    }
  }
}

// Reads at most MAX_RESPONSE_BYTES; a longer body is refused rather than buffered.
async function boundedText(res: Response, ctrl: AbortController): Promise<string> {
  if (!res.body) return ''
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > MAX_RESPONSE_BYTES) {
        ctrl.abort()
        throw new WeComScanError('invalid_response')
      }
      chunks.push(value)
    }
  } catch (error) {
    if (error instanceof WeComScanError) throw error
    throw new WeComScanError('unavailable')
  }
  return Buffer.concat(chunks).toString('utf8')
}
