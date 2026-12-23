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

/** The identity target of the Microsoft sign-in method. */
const MICROSOFT_TARGET = 'azuread'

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
    /** Set where sign-in links are on (email-link-sign-in.md §6): whether the account's own address counts, which one in a domain bound to an organization's connection does not. */
    primaryEmailCounts?: (email: string) => Promise<boolean>
  },
  input: { userId: string; oidcSubject: string }
): Promise<void> {
  const [social, identities] = await Promise.all([
    deps.identity.socialEmailsFor(input.oidcSubject),
    // Read afresh: a sign-in through a connector new to the account is what brings this sync back.
    deps.identity.ssoIdentitiesFor(input.oidcSubject, true)
  ])
  // Where links are on, only a link or a verifying method writes an address outside a bound domain, so it proves the mailbox.
  const primary = deps.primaryEmailCounts ? await deps.identity.primaryEmailFor(input.oidcSubject) : null
  const own = primary && (await deps.primaryEmailCounts!(primary)) ? [primary] : []
  const asserted = identities.flatMap(({ connectorId, email }) => (email ? [{ connectorId, email }] : []))
  const verifying = deps.verifyingConnectorId ?? null
  // A Microsoft identity's address is whatever its tenant set, so it proves the mailbox to no one.
  const tenant = social.filter(({ target }) => target === MICROSOFT_TARGET).map(({ email }) => email)
  const verified = [
    ...social.filter(({ target }) => target !== MICROSOFT_TARGET).map(({ email }) => email),
    ...asserted.filter((identity) => identity.connectorId === verifying).map((identity) => identity.email),
    ...own
  ]
  await deps.users.recordEmailEvidence(input.userId, { verified, tenant, asserted }, new Date(deps.clock.now()))
}
