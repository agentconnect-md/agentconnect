import type { ControlPlaneExtension, ControlPlaneExtensionContext } from '@agentconnect.md/control-plane/extension-api'
import { isDeepStrictEqual } from 'node:util'
import { errors, jwtVerify } from 'jose'
import { cloudPublicKeys } from './cloud-keys.js'
import { verificationKeys, dayMs } from './license.js'
import { enterpriseRoutes } from './routes.js'
import { z } from 'zod'

// Policy storage deduplicates names. Reject any signed list that would change on write.
const featureList = z
  .array(z.string().regex(/^[a-z][A-Za-z0-9]{0,63}$/))
  .max(32)
  .refine((names) => new Set(names).size === names.length)
const policySchema = z.object({
  revision: z.int32().positive(),
  features: featureList,
  historyRetentionDays: z.int32().positive().nullable(),
  monthlySessionLimit: z.null(),
  enforce: z.literal(false),
  artifactBytesLimit: z.null().optional(),
  entitlement: z.strictObject({
    certificate: z.string().min(1).max(16384),
    sourceId: z.uuid(),
    startsAt: z.iso.datetime(),
    endsAt: z.iso.datetime(),
    features: featureList
  })
})

// Check the stored projection too. The database supplies metadata, never the verification key.
async function verifiedFeatures(keys: ReturnType<typeof verificationKeys>, orgId: string, input: unknown, now: number) {
  const parsed = policySchema.safeParse(input)
  if (!parsed.success) return 'malformed policy'
  const {
    revision,
    features,
    historyRetentionDays,
    entitlement: { certificate, ...grant }
  } = parsed.data
  const end = Date.parse(grant.endsAt)
  if (now < Date.parse(grant.startsAt) || now >= end) return 'outside binding interval'
  const result = await jwtVerify(
    certificate,
    ({ kid }) => {
      const key = kid && keys.get(kid)
      if (!key) throw new errors.JWKSNoMatchingKey()
      return key
    },
    {
      algorithms: ['EdDSA'],
      typ: 'agentconnect-cloud-grant+jwt',
      issuer: 'agentconnect-license',
      audience: 'agentconnect-cloud',
      subject: orgId,
      requiredClaims: ['iat', 'exp'],
      currentDate: new Date(now)
    }
  ).catch((err: unknown) => {
    if (err instanceof errors.JWKSNoMatchingKey) return 'unknown signer'
    if (err instanceof errors.JWTExpired) return 'expired certificate'
    return 'invalid certificate'
  })
  if (typeof result === 'string') return result
  const { payload } = result
  const { iat, exp } = payload
  if (
    !iat ||
    !exp ||
    !Number.isSafeInteger(iat) ||
    !Number.isSafeInteger(exp) ||
    iat * 1000 > now + 60000 ||
    exp <= iat ||
    (exp - iat) * 1000 > 2 * dayMs ||
    exp * 1000 > end ||
    payload.aud !== 'agentconnect-cloud' ||
    payload.revision !== revision ||
    payload.historyRetentionDays !== historyRetentionDays ||
    !isDeepStrictEqual(payload.features, features) ||
    !isDeepStrictEqual(payload.entitlement, grant) ||
    grant.features.some((name) => !features.includes(name))
  )
    return 'inconsistent grant'
  return grant.features
}

// Only an explicit, current grant can enable an area for this organization.
export function cloudGrants(
  { prisma, clock }: Pick<ControlPlaneExtensionContext, 'prisma' | 'clock'>,
  pins = cloudPublicKeys
) {
  const keys = verificationKeys(pins)
  if (!keys.size) console.warn('Cloud enterprise grants are disabled because this build has no pinned keys')
  const warned = new Map<string, number>()
  async function verify(orgId: string, policy: unknown) {
    const now = clock.now()
    const result = await verifiedFeatures(keys, orgId, policy, now)
    if (Array.isArray(result)) return result
    // Limit each fixed diagnostic to one per minute. Never log the input or token.
    if (now >= (warned.get(result) ?? 0)) {
      console.warn('Cloud grant rejected', { reason: result })
      warned.set(result, now + 60000)
    }
  }
  return {
    verify,
    async features(orgId: string) {
      const policy = await prisma.orgSessionPolicy.findUnique({ where: { orgId } })
      return policy?.entitlement ? verify(orgId, policy) : undefined
    }
  }
}

export function cloud(ctx: ControlPlaneExtensionContext, pins = cloudPublicKeys): ControlPlaneExtension {
  const { prisma } = ctx
  const grants = cloudGrants(ctx, pins)
  const capabilities: NonNullable<ControlPlaneExtension['capabilities']> = async (orgId) => {
    const features = await grants.features(orgId)
    const areas: Record<string, 'active' | 'read_only'> = {}
    for (const name of features ?? []) areas[name] = 'active'
    // An owner can always retire an existing credential after a plan change.
    if (!areas.scim && (await prisma.directoryConnection.count({ where: { orgId, source: 'organization' } })))
      areas.scim = 'read_only'
    return areas
  }
  return {
    capabilities,
    async verifyEntitlement(orgId, policy) {
      return (await grants.verify(orgId, policy)) !== undefined
    },
    ...enterpriseRoutes({ ...ctx, source: 'organization', capabilities }),
    async sourceUsage(sourceId, from, until) {
      const rows = await prisma.sessionSourceDay.findMany({
        where: { sourceId, day: { gte: new Date(from), lt: new Date(until) } },
        orderBy: { day: 'asc' }
      })
      return rows.map((row) => ({ day: row.day.toISOString().slice(0, 10), used: row.used }))
    }
  }
}
