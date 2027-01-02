import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { loadBootstrapConfig, loadConfig } from '../config/env.js'
import { OrgId } from '../domain/ids.js'
import { makeSecretCipher } from './cipher.js'
import { crc32c } from './crc32c.js'
import { GcpKmsSecretCipher } from './gcp-kms.js'
import { DEPLOYMENT_SCOPE, orgScope } from './scope.js'

const KEY = 'projects/p/locations/europe-west4/keyRings/r/cryptoKeys/k'
const ORG_A = orgScope(OrgId('org-aaa'))
const ORG_B = orgScope(OrgId('org-bbb'))

type Body = Record<string, string>
type Call = { op: 'token' | 'encrypt' | 'decrypt'; url: string; auth: string | null; body: Body }

const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status })
const kmsError = (status: number, code: string, message = ''): Response =>
  json(status, { error: { code: status, status: code, message } })

/** An in-memory Cloud KMS with real AES-GCM, so the scope fence is enforced by cryptography here too. */
function fakeKms(intercept: (call: Call, nth: number) => Response | Error | undefined = () => undefined) {
  const secret = randomBytes(32)
  const calls: Call[] = []
  let tokens = 0
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input)
    const headers = new Headers(init?.headers)
    const op = url.endsWith(':encrypt') ? 'encrypt' : url.endsWith(':decrypt') ? 'decrypt' : 'token'
    const body = init?.body ? (JSON.parse(String(init.body)) as Body) : {}
    const call: Call = { op, url, auth: headers.get('authorization'), body }
    calls.push(call)
    const forced = intercept(call, calls.filter((c) => c.op === op).length)
    if (forced instanceof Error) throw forced
    if (forced) return forced
    if (op === 'token') {
      if (headers.get('metadata-flavor') !== 'Google') return json(403, {})
      tokens += 1
      return json(200, { access_token: `token-${tokens}`, expires_in: 3600, token_type: 'Bearer' })
    }
    const aad = Buffer.from(body.additionalAuthenticatedData!, 'base64')
    if (body.additionalAuthenticatedDataCrc32c !== String(crc32c(aad))) return kmsError(400, 'INVALID_ARGUMENT')
    if (op === 'encrypt') {
      const plain = Buffer.from(body.plaintext!, 'base64')
      const iv = randomBytes(12)
      const c = createCipheriv('aes-256-gcm', secret, iv).setAAD(aad)
      const sealed = Buffer.concat([iv, c.update(plain), c.final(), c.getAuthTag()])
      return json(200, {
        ciphertext: sealed.toString('base64'),
        ciphertextCrc32c: String(crc32c(sealed)),
        verifiedPlaintextCrc32c: body.plaintextCrc32c === String(crc32c(plain)),
        verifiedAdditionalAuthenticatedDataCrc32c: true
      })
    }
    const sealed = Buffer.from(body.ciphertext!, 'base64')
    try {
      const d = createDecipheriv('aes-256-gcm', secret, sealed.subarray(0, 12))
      d.setAAD(aad).setAuthTag(sealed.subarray(-16))
      const plain = Buffer.concat([d.update(sealed.subarray(12, -16)), d.final()])
      const text = plain.length > 0 ? { plaintext: plain.toString('base64') } : {}
      return json(200, { ...text, plaintextCrc32c: String(crc32c(plain)) })
    } catch {
      return kmsError(400, 'INVALID_ARGUMENT', 'Decryption failed')
    }
  }
  return { fetchImpl, calls, count: (op: Call['op']) => calls.filter((c) => c.op === op).length }
}

function cipherFor(kms: { fetchImpl: typeof fetch }, now?: () => number) {
  return new GcpKmsSecretCipher({ key: KEY, fetchImpl: kms.fetchImpl, sleep: async () => {}, ...(now ? { now } : {}) })
}

describe('crc32c', () => {
  it('matches the published check value', () => {
    expect(crc32c(Buffer.from('123456789'))).toBe(0xe3069283)
    expect(crc32c(Buffer.alloc(0))).toBe(0)
  })
})

describe('GcpKmsSecretCipher', () => {
  it('round-trips utf8 and empty values through the configured key', async () => {
    const kms = fakeKms()
    const cipher = cipherFor(kms)
    for (const value of ['xoxb-secret-🔐-token', '']) {
      const sealed = await cipher.seal(value, ORG_A)
      expect(sealed).toMatch(/^acv1:gcp-kms:[A-Za-z0-9+/]+=*$/)
      expect(sealed).not.toContain('org-aaa')
      expect(await cipher.open(sealed, ORG_A)).toBe(value)
    }
    expect(kms.calls.find((c) => c.op === 'encrypt')).toMatchObject({
      url: `https://cloudkms.googleapis.com/v1/${KEY}:encrypt`,
      auth: 'Bearer token-1'
    })
  })

  it('fails closed across scopes, on a cold and on a warm cache', async () => {
    const kms = fakeKms()
    const cipher = cipherFor(kms)
    const sealed = await cipher.seal('org-a-only', ORG_A)
    await expect(cipher.open(sealed, ORG_B)).rejects.toThrow(/INVALID_ARGUMENT/)
    expect(await cipher.open(sealed, ORG_A)).toBe('org-a-only')
    await expect(cipher.open(sealed, ORG_B)).rejects.toThrow(/INVALID_ARGUMENT/)
    await expect(cipher.open(sealed, DEPLOYMENT_SCOPE)).rejects.toThrow(/INVALID_ARGUMENT/)
  })

  it('answers a repeated open from memory', async () => {
    const kms = fakeKms()
    const cipher = cipherFor(kms)
    const sealed = await cipher.seal('v', ORG_A)
    await cipher.open(sealed, ORG_A)
    await cipher.open(sealed, ORG_A)
    expect(kms.count('decrypt')).toBe(1)
  })

  it('passes through a value that was never sealed', async () => {
    const kms = fakeKms()
    expect(await cipherFor(kms).open('xoxb-plain', ORG_A)).toBe('xoxb-plain')
    expect(kms.calls).toHaveLength(0)
  })

  it.each([
    ['another provider', 'acv1:vault:v1:abc', /different provider/],
    ['a newer envelope', 'acv2:gcp-kms:abc', /newer envelope/],
    ['unscoped legacy ciphertext', 'vault:v1:abc', /legacy ciphertext/]
  ])('refuses %s without a request', async (_name, stored, error) => {
    const kms = fakeKms()
    await expect(cipherFor(kms).open(stored, ORG_A)).rejects.toThrow(error)
    expect(kms.calls).toHaveLength(0)
  })

  it('shares one token fetch between concurrent calls and refreshes it before expiry', async () => {
    let now = 1_000_000
    const kms = fakeKms()
    const cipher = cipherFor(kms, () => now)
    await Promise.all([cipher.seal('a', ORG_A), cipher.seal('b', ORG_A)])
    expect(kms.count('token')).toBe(1)
    now += 3_541_000
    await cipher.seal('c', ORG_A)
    expect(kms.count('token')).toBe(2)
    expect(kms.calls.at(-1)!.auth).toBe('Bearer token-2')
  })

  it('fetches a new token after a 401', async () => {
    const kms = fakeKms((c, n) => (c.op === 'encrypt' && n === 1 ? kmsError(401, 'UNAUTHENTICATED') : undefined))
    await cipherFor(kms).seal('v', ORG_A)
    expect(kms.calls.at(-1)!.auth).toBe('Bearer token-2')
  })

  it.each([
    ['a 503', () => kmsError(503, 'UNAVAILABLE')],
    ['a network failure', () => new TypeError('fetch failed')],
    ['a corrupted response', () => json(200, { plaintext: 'AAAA', plaintextCrc32c: '1' })]
  ])('retries %s and then succeeds', async (_name, failure) => {
    const kms = fakeKms((c, n) => (c.op === 'decrypt' && n === 1 ? failure() : undefined))
    const cipher = cipherFor(kms)
    expect(await cipher.open(await cipher.seal('v', ORG_A), ORG_A)).toBe('v')
    expect(kms.count('decrypt')).toBe(2)
  })

  it('never stores a value whose request checksum Cloud KMS did not verify', async () => {
    const kms = fakeKms((c) => (c.op === 'encrypt' ? json(200, { ciphertext: 'AAAA' }) : undefined))
    await expect(cipherFor(kms).seal('v', ORG_A)).rejects.toThrow(/checksum/)
    expect(kms.count('encrypt')).toBe(3)
  })

  it('does not retry a refusal, and never repeats the message that may quote the request', async () => {
    const kms = fakeKms((c) =>
      c.op === 'encrypt' ? kmsError(403, 'PERMISSION_DENIED', 'denied for super-secret-value') : undefined
    )
    const err = await cipherFor(kms)
      .seal('super-secret-value', ORG_A)
      .catch((e: unknown) => e as Error)
    expect((err as Error).message).toBe('gcp kms encrypt failed: HTTP 403 (PERMISSION_DENIED)')
    expect(kms.count('encrypt')).toBe(1)
  })

  it('refuses a value over the Cloud KMS limit before sending it', async () => {
    const kms = fakeKms()
    await expect(cipherFor(kms).seal('x'.repeat(65_537), ORG_A)).rejects.toThrow(/64 KiB/)
    expect(kms.calls).toHaveLength(0)
  })
})

describe('SECRET_CIPHER=gcp-kms config', () => {
  const env = {
    DATABASE_URL: 'postgresql://x:y@localhost:5432/db',
    API_KEY_PEPPER: 'test-api-key-pepper-0123456789abcdef',
    SECRET_CIPHER: 'gcp-kms'
  }

  it.each([
    ['the full config', loadConfig],
    ['the bootstrap config', loadBootstrapConfig]
  ])('selects the cipher from %s, and needs a key name without a version', (_name, load) => {
    expect(makeSecretCipher(load({ ...env, GCP_KMS_KEY: KEY }))).toBeInstanceOf(GcpKmsSecretCipher)
    expect(() => load(env)).toThrow(/GCP_KMS_KEY/)
    expect(() => load({ ...env, GCP_KMS_KEY: `${KEY}/cryptoKeyVersions/1` })).toThrow(/GCP_KMS_KEY/)
  })
})
