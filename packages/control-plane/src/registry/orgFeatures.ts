// The features an organization's session policy includes, and what a change of them withdraws (org-session-policy.md, Features).
import { OrgId } from '../domain/ids.js'
import type { BotRepo, OrgSessionPolicyRepo } from '../persistence/ports.js'
import type { OrgSsoConnectionService } from '../org-sso/connections.js'
import type { OrgSsoDomainService } from '../org-sso/domains.js'

export const OrgFeature = { OrganizationSso: 'organizationSso', Email: 'email', Meetings: 'meetings' } as const
export type OrgFeature = (typeof OrgFeature)[keyof typeof OrgFeature]

export interface OrgFeatures {
  /** False only when the org's policy lists its features and this one is not among them. */
  has(orgId: string, feature: OrgFeature): Promise<boolean>
}

export function orgFeatures(policies?: Pick<OrgSessionPolicyRepo, 'features'>): OrgFeatures {
  return {
    async has(orgId, feature) {
      const listed = policies ? await policies.features(orgId) : null
      return listed === null || listed.includes(feature)
    }
  }
}

/** The refusal a route answers when the org's plan does not include a feature. */
export function featureNotIncluded(feature: OrgFeature, message: string) {
  return { error: 'Forbidden', statusCode: 403, code: 'FEATURE_NOT_INCLUDED', message, details: { feature } }
}

export interface OrgFeatureSettleDeps {
  features: OrgFeatures
  bots: Pick<BotRepo, 'listForOrg'>
  /** Re-offers one relay-hosted bot, which its platform may now release or assign. */
  syncBot(botId: string): Promise<void>
  ssoDomains?: Pick<OrgSsoDomainService, 'memberSource' | 'setMemberSource'>
  ssoConnections?: Pick<OrgSsoConnectionService, 'withdraw'>
}

/** Withdraws organization SSO from an org that no longer includes it; its settings and verified domains stay. */
export async function settleOrgSso(deps: OrgFeatureSettleDeps, orgId: string): Promise<void> {
  if (!deps.ssoDomains || (await deps.features.has(orgId, OrgFeature.OrganizationSso))) return
  // The member source is a local write, so joining by domain stops even while the identity service is down.
  if ((await deps.ssoDomains.memberSource(orgId)) === 'domain')
    await deps.ssoDomains.setMemberSource(orgId, 'invite', null)
  await deps.ssoConnections?.withdraw(orgId)
}

/** After a policy applies: withdraw organization SSO if it left, and re-offer every relay-hosted bot, whose platform may gate it on a feature. */
export async function settleOrgFeatures(deps: OrgFeatureSettleDeps, orgId: string): Promise<void> {
  // A failed SSO withdrawal still lets the bots settle; it is reported after them.
  const sso = await settleOrgSso(deps, orgId).then(
    () => null,
    (err: unknown) => ({ err })
  )
  for (const bot of await deps.bots.listForOrg(OrgId(orgId))) {
    if (bot.transport === 'http') await deps.syncBot(bot.id)
  }
  if (sso) throw sso.err
}
