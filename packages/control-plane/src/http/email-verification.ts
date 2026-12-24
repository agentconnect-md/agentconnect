// Records what a console user's linked sign-in methods say about the stored address, read from the identity provider and never from the console token.
import type { Clock } from '../domain/clock.js'
import type { UserRepo } from '../persistence/ports.js'

/** The identity provider's read of a subject's linked sign-in methods; the composition root passes the Logto service. */
export interface VerifiedEmailIdentity {
  /** Addresses the linked social sign-in methods report, each with the method's identity target. */
  socialEmailsFor(sub: string): Promise<{ target: string; email: string }[]>
  /** The SSO identities the account holds, each with the address its connector asserted. */
  ssoIdentitiesFor(sub: string, fresh?: boolean): Promise<{ connectorId: string; email?: string }[]>
  /** The account's own address at the identity service, lower-cased. */
  primaryEmailFor(sub: string): Promise<string | null>
}

/** The identity targets whose address a tenant administrator sets: Microsoft, Feishu and Lark. */
const TENANT_SET_TARGETS: ReadonlySet<string> = new Set(['azuread', 'feishu', 'lark'])

/** The deployment's own connector as its configuration describes it. */
export interface DeploymentSsoConnector {
  connectorId: string
  protocol: 'oidc' | 'saml'
  oidc: { trustUnverifiedEmail: boolean } | null
}

/** The deployment connector's id when it passes on only addresses its provider marks verified; SAML carries no such mark, so it never qualifies. */
export function verifyingConnectorId(connector: DeploymentSsoConnector | null | undefined): string | null {
  if (!connector || connector.protocol !== 'oidc' || !connector.oidc) return null
  return connector.oidc.trustUnverifiedEmail ? null : connector.connectorId
}

/** Read what the linked sign-in methods say and record it against the stored address. */
export async function syncEmailVerification(
  deps: {
    identity: VerifiedEmailIdentity
    users: Pick<UserRepo, 'recordEmailEvidence'>
    clock: Pick<Clock, 'now'>
    /** `verifyingConnectorId` of the deployment's connector. */
    verifyingConnectorId?: string | null
    /** Set where sign-in links are on (email-link-sign-in.md §6): whether the account's own address counts by its domain, which one bound to an organization's connection does not; an address an SSO identity asserts never reaches it. */
    primaryEmailCounts?: (email: string) => Promise<boolean>
  },
  input: { userId: string; oidcSubject: string }
): Promise<void> {
  const [social, identities] = await Promise.all([
    deps.identity.socialEmailsFor(input.oidcSubject),
    // Read afresh: a sign-in through a connector new to the account is what brings this sync back.
    deps.identity.ssoIdentitiesFor(input.oidcSubject, true)
  ])
  const asserted = identities.flatMap(({ connectorId, email }) => (email ? [{ connectorId, email }] : []))
  const verifying = deps.verifyingConnectorId ?? null
  // Where links are on, a link or a verifying method wrote the account's own address, unless an SSO identity or a tenant-set one carries the same address: either may have written it.
  const primary = deps.primaryEmailCounts ? await deps.identity.primaryEmailFor(input.oidcSubject) : null
  const ssoAsserted = asserted.some(
    (identity) => identity.connectorId !== verifying && identity.email.trim().toLowerCase() === primary
  )
  // Such an identity's address is whatever its tenant set, so it proves the mailbox to no one.
  const tenant = social.filter(({ target }) => TENANT_SET_TARGETS.has(target)).map(({ email }) => email)
  // The same holds when that address is also the account's own: an identity service that copied it wrote it for the tenant.
  const unproven = ssoAsserted || (primary !== null && tenant.includes(primary))
  const own = primary && !unproven && (await deps.primaryEmailCounts!(primary)) ? [primary] : []
  const verified = [
    ...social.filter(({ target }) => !TENANT_SET_TARGETS.has(target)).map(({ email }) => email),
    ...asserted.filter((identity) => identity.connectorId === verifying).map((identity) => identity.email),
    ...own
  ]
  await deps.users.recordEmailEvidence(input.userId, { verified, tenant, asserted }, new Date(deps.clock.now()))
}

/** The social sign-in methods the Setup Server makes whose address the provider verified before the identity service kept it. Named one by one: a method made by hand, or one this list has not met, proves no mailbox. */
const LINK_VERIFYING_TARGETS: ReadonlySet<string> = new Set(['github', 'google', 'slack', 'discord', 'gitlab'])

/** The addresses that lead a sign-in link to the account (email-link-sign-in.md §6), lower-cased: what a method on `LINK_VERIFYING_TARGETS` reports, and what the deployment's verifying connector asserts. Narrower than what counts as a verified address elsewhere, because here an address signs in. */
export function verifiedLinkedEmails(
  social: readonly { target: string; email: string }[],
  sso: readonly { connectorId: string; email?: string }[],
  verifyingConnectorId: string | null
): string[] {
  return [
    ...social.filter(({ target }) => LINK_VERIFYING_TARGETS.has(target)).map(({ email }) => email),
    ...sso.flatMap(({ connectorId, email }) => (email && connectorId === verifyingConnectorId ? [email] : []))
  ].map((email) => email.trim().toLowerCase())
}
