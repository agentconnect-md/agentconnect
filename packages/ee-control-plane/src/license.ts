import { createHash, createPublicKey, randomBytes, randomUUID } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { compactVerify } from 'jose'
import { z } from 'zod'

export const dayMs = 86_400_000
const id = z.uuid().toLowerCase()
const keyId = z.string().regex(/^[\w-]{1,64}$/)
const Identity = z.strictObject({
  deploymentId: id,
  requestId: id,
  generation: z.int32().positive(),
  directoryKey: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  credential: z.string().regex(/^acld_[\w-]{43}$/)
})
export type Identity = z.infer<typeof Identity>
export const fingerprint = (identity: Identity) => createHash('sha256').update(identity.credential).digest('hex')

export function readIdentity(file: string): Identity {
  return Identity.parse(JSON.parse(readFileSync(file, 'utf8')))
}

export function directoryKey(identity: Identity) {
  return identity.directoryKey ?? createHash('sha256').update('directory:').update(identity.credential).digest('hex')
}

export function provision(file: string, previous?: Identity, recover = false) {
  const identity = {
    deploymentId: previous?.deploymentId ?? randomUUID(),
    requestId: previous?.requestId ?? randomUUID(),
    directoryKey: previous ? directoryKey(previous) : randomBytes(32).toString('hex'),
    generation: (previous?.generation ?? 1) + Number(recover),
    credential: 'acld_' + randomBytes(32).toString('base64url')
  }
  writeFileSync(file, JSON.stringify(identity) + '\n', { flag: 'wx', mode: 0o600 })
  return {
    deploymentId: identity.deploymentId,
    generation: identity.generation,
    credentialDigest: fingerprint(identity)
  }
}

const Authority = z.strictObject({
  endpoint: z.url({ protocol: /^https$/ }).refine((s) => {
    const url = new URL(s)
    return !url.username && !url.password && !url.search && !url.hash
  }),
  keys: z.record(keyId, z.string())
})

const Claims = z.strictObject({
  iss: z.literal('agentconnect-license'),
  aud: z.literal('agentconnect-ee'),
  sub: id,
  deploymentId: id,
  generation: z.int32().positive(),
  contractId: id,
  contractEndsAt: z.iso.date(),
  revision: z.int32().positive(),
  features: z.array(z.string().regex(/^[a-z][A-Za-z0-9]{0,63}$/)).max(32),
  iat: z.int().positive(),
  exp: z.int().positive()
})

export type Binding = Pick<Identity, 'deploymentId' | 'generation'> & { sourceId: string; contractId: string | null }

export const Grant = z.object({
  certificate: z.string().min(1),
  sourceId: id,
  generation: z.int32().positive(),
  generationAt: z.iso.datetime()
})

export const Reply = z.object({
  status: z.enum(['active', 'expired']),
  completeThrough: z.iso.datetime().nullable(),
  acknowledged: z.array(z.object({ day: z.iso.date(), used: z.int32().nonnegative() })),
  rejected: z.array(z.iso.date())
})

export class Refusal extends Error {
  constructor(readonly code: string) {
    super(code)
  }
}

const refusal = z.object({
  code: z.enum([
    'deployment_revoked',
    'contract_terminated',
    'reporting_closed',
    'invalid_deployment',
    'invalid_activation_key',
    'generation_conflict',
    'deployment_conflict',
    'invalid_final_usage',
    'contract_inactive'
  ])
})

export function verificationKeys(input: unknown) {
  const keys = z.record(keyId, z.string()).parse(input)
  return new Map(
    Object.entries(keys).map(([kid, pem]) => {
      if (!pem.startsWith('-----BEGIN PUBLIC KEY-----')) throw new Error('Expected an SPKI public key')
      const key = createPublicKey(pem)
      if (key.asymmetricKeyType !== 'ed25519') throw new Error('Expected an Ed25519 key')
      return [kid, key] as const
    })
  )
}

export function authority(input: unknown, send = fetch) {
  const { endpoint, keys } = Authority.parse(input)
  const trusted = verificationKeys(keys)
  if (!trusted.size) throw new Error('No license verification keys')
  return {
    async verify(jwt: string, binding: Binding, now: number) {
      const { payload } = await compactVerify(
        jwt,
        ({ typ, kid }) => {
          const key = kid && trusted.get(kid)
          if (typ !== 'agentconnect-license+jwt' || !key) throw new Error('Untrusted license')
          return key
        },
        { algorithms: ['EdDSA'] }
      )
      const claims = Claims.parse(JSON.parse(new TextDecoder().decode(payload)))
      if (
        claims.sub !== binding.sourceId ||
        claims.deploymentId !== binding.deploymentId ||
        claims.generation !== binding.generation ||
        (binding.contractId && claims.contractId !== binding.contractId) ||
        claims.iat * 1000 > now + 60_000 ||
        claims.exp <= claims.iat ||
        (claims.exp - claims.iat) * 1000 > 30 * dayMs ||
        claims.exp * 1000 > Date.parse(claims.contractEndsAt)
      )
        throw new Error('Invalid license binding or lifetime')
      return { ...claims, expired: claims.exp * 1000 <= now }
    },

    async post(
      operation: 'activate' | 'renew' | 'usage' | 'deactivate',
      token: string,
      body: unknown
    ): Promise<unknown> {
      const res = await send(endpoint.replace(/\/+$/, '') + '/v1/licenses/' + operation, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
        body: JSON.stringify(body)
      })
      const json: unknown = await res.json()
      if (!res.ok) {
        const known = refusal.safeParse(json)
        throw new Refusal(known.success && res.status >= 400 && res.status < 500 ? known.data.code : 'server_error')
      }
      return json
    }
  }
}
export type Authority = ReturnType<typeof authority>

export function loadAuthority() {
  return authority(JSON.parse(readFileSync(new URL('./license-authority.json', import.meta.url), 'utf8')))
}
