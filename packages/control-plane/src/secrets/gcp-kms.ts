/** Google Cloud KMS implementation of the {@link SecretCipher} seam (docs/designs/secret-store-seams.md §6). SECURITY: never log a value, a token or a response body. */
import type { SecretCipher } from './cipher.js'
import { crc32c } from './crc32c.js'
import { assertNotUnreadableCiphertext, SECRET_ENVELOPE_PREFIX, type SecretScope } from './scope.js'

// Names the provider inside the envelope, so a value sealed by another provider is refused before any request.
const KMS_ENVELOPE_PREFIX = `${SECRET_ENVELOPE_PREFIX}gcp-kms:`
const KMS_ORIGIN = 'https://cloudkms.googleapis.com/v1'
const TOKEN_URL = 'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token'
const METADATA_TIMEOUT_MS = 5_000
const KMS_TIMEOUT_MS = 10_000
const TOKEN_REFRESH_MARGIN_MS = 60_000
const MAX_ATTEMPTS = 3
const RETRY_BASE_MS = 200
// Cloud KMS refuses a larger plaintext, and its own error for that is not safe to repeat.
const MAX_PLAINTEXT_BYTES = 64 * 1024

export interface GcpKmsOpts {
  /** CryptoKey resource name, `projects/…/locations/…/keyRings/…/cryptoKeys/…`. */
  key: string
  /** Test seams. */
  fetchImpl?: typeof fetch
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  /** Max cached `open` results. */
  openCacheMax?: number
}

/** A failure that another attempt may fix. */
class RetryableError extends Error {}

export class GcpKmsSecretCipher implements SecretCipher {
  private readonly key: string
  private readonly fetchImpl: typeof fetch
  private readonly now: () => number
  private readonly sleep: (ms: number) => Promise<void>
  private readonly openCacheMax: number
  private readonly openCache = new Map<string, string>()
  private accessToken: { value: string; refreshAtMs: number } | undefined
  private tokenInFlight: Promise<string> | undefined

  constructor(opts: GcpKmsOpts) {
    this.key = opts.key
    this.fetchImpl = opts.fetchImpl ?? fetch
    this.now = opts.now ?? Date.now
    this.sleep = opts.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)))
    this.openCacheMax = opts.openCacheMax ?? 5000
  }

  async seal(plaintext: string, scope: SecretScope): Promise<string> {
    const plain = Buffer.from(plaintext, 'utf8')
    if (plain.length > MAX_PLAINTEXT_BYTES) throw new Error('gcp kms encrypt: value is larger than 64 KiB')
    const aad = aadFor(scope)
    return this.withRetry(async () => {
      const res = await this.call('encrypt', {
        plaintext: plain.toString('base64'),
        plaintextCrc32c: String(crc32c(plain)),
        additionalAuthenticatedData: aad.toString('base64'),
        additionalAuthenticatedDataCrc32c: String(crc32c(aad))
      })
      if (typeof res.ciphertext !== 'string') throw new Error('gcp kms encrypt: no ciphertext in response')
      if (res.verifiedPlaintextCrc32c !== true || res.verifiedAdditionalAuthenticatedDataCrc32c !== true) {
        throw new RetryableError('gcp kms encrypt: request checksum was not verified')
      }
      assertChecksum('encrypt', Buffer.from(res.ciphertext, 'base64'), res.ciphertextCrc32c)
      return `${KMS_ENVELOPE_PREFIX}${res.ciphertext}`
    })
  }

  async open(stored: string, scope: SecretScope): Promise<string> {
    if (!stored.startsWith(SECRET_ENVELOPE_PREFIX)) {
      assertNotUnreadableCiphertext(stored)
      return stored
    }
    if (!stored.startsWith(KMS_ENVELOPE_PREFIX)) {
      throw new Error('secret cipher: stored value was sealed by a different provider than gcp-kms')
    }
    const aad = aadFor(scope)
    // Keyed by scope as well as ciphertext, so a warm entry never answers for another organization.
    const cacheKey = `${aad.toString('utf8')}\u0000${stored}`
    const hit = this.openCache.get(cacheKey)
    if (hit !== undefined) return hit
    const sealed = Buffer.from(stored.slice(KMS_ENVELOPE_PREFIX.length), 'base64')
    const value = await this.withRetry(async () => {
      const res = await this.call('decrypt', {
        ciphertext: sealed.toString('base64'),
        ciphertextCrc32c: String(crc32c(sealed)),
        additionalAuthenticatedData: aad.toString('base64'),
        additionalAuthenticatedDataCrc32c: String(crc32c(aad))
      })
      // An empty plaintext may be left out of the JSON; the checksum below still has to match it.
      const plain = Buffer.from(typeof res.plaintext === 'string' ? res.plaintext : '', 'base64')
      assertChecksum('decrypt', plain, res.plaintextCrc32c)
      return plain.toString('utf8')
    })
    this.cacheOpen(cacheKey, value)
    return value
  }

  private cacheOpen(cacheKey: string, value: string): void {
    if (this.openCache.size >= this.openCacheMax) {
      const oldest = this.openCache.keys().next().value
      if (oldest !== undefined) this.openCache.delete(oldest)
    }
    this.openCache.set(cacheKey, value)
  }

  private async withRetry<T>(attempt: () => Promise<T>): Promise<T> {
    for (let n = 1; ; n += 1) {
      try {
        return await attempt()
      } catch (err) {
        if (!(err instanceof RetryableError) || n >= MAX_ATTEMPTS) throw err
        await this.sleep(RETRY_BASE_MS * 2 ** (n - 1))
      }
    }
  }

  private async call(op: 'encrypt' | 'decrypt', body: Record<string, string>): Promise<Record<string, unknown>> {
    const token = await this.token()
    const res = await this.request(`gcp kms ${op}`, `${KMS_ORIGIN}/${this.key}:${op}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(KMS_TIMEOUT_MS)
    })
    if (res.ok) return readJson(res, `gcp kms ${op}`)
    const message = `gcp kms ${op} failed: HTTP ${res.status}${await errorStatus(res)}`
    // Compared first, so a late 401 does not drop a token that another call already refreshed.
    if (res.status === 401 && this.accessToken?.value === token) this.accessToken = undefined
    if (res.status === 401 || isTransient(res.status)) throw new RetryableError(message)
    throw new Error(message)
  }

  private async token(): Promise<string> {
    if (this.accessToken && this.now() < this.accessToken.refreshAtMs) return this.accessToken.value
    this.tokenInFlight ??= this.fetchToken().finally(() => {
      this.tokenInFlight = undefined
    })
    return this.tokenInFlight
  }

  private async fetchToken(): Promise<string> {
    const what = 'gcp metadata token'
    const res = await this.request(what, TOKEN_URL, {
      headers: { 'metadata-flavor': 'Google' },
      signal: AbortSignal.timeout(METADATA_TIMEOUT_MS)
    })
    if (!res.ok) {
      const message = `${what} failed: HTTP ${res.status}`
      throw isTransient(res.status) ? new RetryableError(message) : new Error(message)
    }
    const json = await readJson(res, what)
    if (typeof json.access_token !== 'string' || typeof json.expires_in !== 'number') {
      throw new Error(`${what}: unexpected response`)
    }
    const refreshAtMs = this.now() + json.expires_in * 1000 - TOKEN_REFRESH_MARGIN_MS
    this.accessToken = { value: json.access_token, refreshAtMs }
    return json.access_token
  }

  private async request(what: string, url: string, init: RequestInit): Promise<Response> {
    try {
      return await this.fetchImpl(url, init)
    } catch (err) {
      throw new RetryableError(`${what} failed: ${err instanceof Error ? err.name : 'network error'}`)
    }
  }
}

/** Binds a value to its owner: Cloud KMS refuses to decrypt under any other additional authenticated data. */
function aadFor(scope: SecretScope): Buffer {
  return Buffer.from(
    scope.kind === 'deployment' ? 'agentconnect:deployment' : `agentconnect:org:${scope.orgId}`,
    'utf8'
  )
}

const isTransient = (status: number): boolean => status === 429 || status >= 500

function assertChecksum(op: 'encrypt' | 'decrypt', data: Buffer, expected: unknown): void {
  if (expected !== String(crc32c(data))) throw new RetryableError(`gcp kms ${op}: response checksum mismatch`)
}

async function readJson(res: Response, what: string): Promise<Record<string, unknown>> {
  try {
    return (await res.json()) as Record<string, unknown>
  } catch {
    // A parse error quotes its input, so it is replaced rather than wrapped.
    throw new RetryableError(`${what}: unreadable response`)
  }
}

/** Google's status code word only: `error.message` can quote the request. */
async function errorStatus(res: Response): Promise<string> {
  try {
    const status = ((await res.json()) as { error?: { status?: unknown } }).error?.status
    return typeof status === 'string' && /^[A-Z_]+$/.test(status) ? ` (${status})` : ''
  } catch {
    return ''
  }
}
