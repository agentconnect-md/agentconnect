import type { ControlPlaneExtension, ControlPlaneExtensionContext } from '@agentconnect.md/control-plane/extension-api'
import { directoryRoutes } from './routes.js'
import { z } from 'zod'

const entitlement = z.object({
  sourceId: z.uuid(),
  startsAt: z.iso.datetime(),
  endsAt: z.iso.datetime(),
  features: z.array(z.string())
})

// Only an explicit, current grant can enable an area for this organization.
export function cloud(ctx: ControlPlaneExtensionContext): ControlPlaneExtension {
  const { prisma, clock } = ctx
  const capabilities: NonNullable<ControlPlaneExtension['capabilities']> = async (orgId) => {
    const policy = await prisma.orgSessionPolicy.findUnique({
      where: { orgId },
      select: { entitlement: true, features: true }
    })
    const grant = entitlement.safeParse(policy?.entitlement)
    const now = clock.now()
    const included = new Set(Array.isArray(policy?.features) ? policy.features : [])
    const areas: Record<string, 'active' | 'read_only'> = {}
    if (grant.success && now >= Date.parse(grant.data.startsAt) && now < Date.parse(grant.data.endsAt)) {
      for (const name of grant.data.features) if (included.has(name)) areas[name] = 'active'
    }
    // An owner can always retire an existing credential after a plan change.
    if (!areas.scim && (await prisma.directoryConnection.count({ where: { orgId, source: 'organization' } })))
      areas.scim = 'read_only'
    return areas
  }
  return {
    capabilities,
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
