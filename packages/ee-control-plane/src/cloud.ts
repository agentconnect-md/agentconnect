import type { ControlPlaneExtension, ControlPlaneExtensionContext } from '@agentconnect.md/control-plane/extension-api'
import { isDeepStrictEqual } from 'node:util'
import { jwtVerify } from 'jose'
import { cloudPublicKeys } from './cloud-keys.js'
import { verificationKeys, dayMs } from './license.js'
import { directoryRoutes } from './routes.js'
import { z } from 'zod'

const featureList = z.array(z.string().regex(/^[a-z][A-Za-z0-9]{0,63}$/)).max(32)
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
  if (!parsed.success) return
  const {
    revision,
    features,
    historyRetentionDays,
    entitlement: { certificate, ...grant }
  } = parsed.data
  const end = Date.parse(grant.endsAt)
  if (now < Date.parse(grant.startsAt) || now >= end) return
  const result = await jwtVerify(
    certificate,
    ({ kid }) => {
      const key = kid && keys.get(kid)
      if (!key) throw new Error('Untrusted Cloud grant')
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
  ).catch(() => undefined)
  if (!result) return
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
    !isDeepStrictEqual(payload.entitlement, grant)
  )
    return
  if (grant.features.every((name) => features.includes(name))) return grant.features
}

// Only an explicit, current grant can enable an area for this organization.
export function cloud(ctx: ControlPlaneExtensionContext, pins = cloudPublicKeys): ControlPlaneExtension {
  const { prisma, clock } = ctx
  const keys = verificationKeys(pins)
  const capabilities: NonNullable<ControlPlaneExtension['capabilities']> = async (orgId) => {
    const policy = await prisma.orgSessionPolicy.findUnique({ where: { orgId } })
    const features = policy?.entitlement ? await verifiedFeatures(keys, orgId, policy, clock.now()) : undefined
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
      return (await verifiedFeatures(keys, orgId, policy, clock.now())) !== undefined
    },
    ...directoryRoutes({ ...ctx, source: 'organization', capabilities }),
    async sourceUsage(sourceId, from, until) {
      const rows = await prisma.sessionSourceDay.findMany({
        where: { sourceId, day: { gte: new Date(from), lt: new Date(until) } },
        orderBy: { day: 'asc' }
      })
      return rows.map((row) => ({ day: row.day.toISOString().slice(0, 10), used: row.used }))
    }
  }
}
