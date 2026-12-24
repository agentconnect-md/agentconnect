/** What a console user's linked sign-in methods say about an address is read from the identity provider and handed to the repository. */
import { describe, expect, it, vi } from 'vitest'
import { syncEmailVerification, verifiedLinkedEmails, verifyingConnectorId } from './email-verification.js'

type Identity = { connectorId: string; email?: string }

function deps(input: {
  social?: { target: string; email: string }[]
  sso?: Identity[]
  verifyingConnectorId?: string | null
  primary?: string | null
  primaryEmailCounts?: (email: string) => Promise<boolean>
}) {
  const recordEmailEvidence = vi.fn(async () => {})
  const ssoIdentitiesFor = vi.fn(async () => input.sso ?? [])
  return {
    recordEmailEvidence,
    ssoIdentitiesFor,
    deps: {
      identity: {
        socialEmailsFor: async () => input.social ?? [],
        ssoIdentitiesFor,
        primaryEmailFor: async () => input.primary ?? null
      },
      users: { recordEmailEvidence },
      clock: { now: () => 1_000 },
      verifyingConnectorId: input.verifyingConnectorId,
      ...(input.primaryEmailCounts ? { primaryEmailCounts: input.primaryEmailCounts } : {})
    }
  }
}

const SUBJECT = { userId: 'user-1', oidcSubject: 'subject-1' }
const AT = new Date(1_000)

describe('syncEmailVerification', () => {
  it('reports a social address as verified, stamped with the clock', async () => {
    const h = deps({ social: [{ target: 'google', email: 'someone@example.test' }] })

    await syncEmailVerification(h.deps, SUBJECT)
    expect(h.recordEmailEvidence).toHaveBeenCalledWith(
      'user-1',
      { verified: ['someone@example.test'], tenant: [], asserted: [] },
      AT
    )
  })

  it('reports a Microsoft address apart, as one its tenant set, never as verified', async () => {
    const h = deps({
      social: [
        { target: 'azuread', email: 'member@tenant.example.test' },
        { target: 'github', email: 'member@example.test' }
      ]
    })

    await syncEmailVerification(h.deps, SUBJECT)
    expect(h.recordEmailEvidence).toHaveBeenCalledWith(
      'user-1',
      { verified: ['member@example.test'], tenant: ['member@tenant.example.test'], asserted: [] },
      AT
    )
  })

  it('reports an address a connector asserts without calling it verified, read past the cache', async () => {
    const h = deps({ sso: [{ connectorId: 'connector-org', email: 'member@example.test' }, { connectorId: 'bare' }] })

    await syncEmailVerification(h.deps, SUBJECT)
    expect(h.ssoIdentitiesFor).toHaveBeenCalledWith('subject-1', true)
    expect(h.recordEmailEvidence).toHaveBeenCalledWith(
      'user-1',
      { verified: [], tenant: [], asserted: [{ connectorId: 'connector-org', email: 'member@example.test' }] },
      AT
    )
  })

  it('counts the deployment connector’s address as verified only when it is the verifying connector', async () => {
    const sso = [{ connectorId: 'connector-deployment', email: 'member@example.test' }]
    const off = deps({ sso, verifyingConnectorId: 'connector-deployment' })
    const on = deps({ sso, verifyingConnectorId: null })

    await syncEmailVerification(off.deps, SUBJECT)
    await syncEmailVerification(on.deps, SUBJECT)
    expect(off.recordEmailEvidence).toHaveBeenCalledWith(
      'user-1',
      { verified: ['member@example.test'], tenant: [], asserted: sso },
      AT
    )
    expect(on.recordEmailEvidence).toHaveBeenCalledWith('user-1', { verified: [], tenant: [], asserted: sso }, AT)
  })

  it('reports nothing for an account with no linked method, which drops what was recorded', async () => {
    const h = deps({})

    await syncEmailVerification(h.deps, SUBJECT)
    expect(h.recordEmailEvidence).toHaveBeenCalledWith('user-1', { verified: [], tenant: [], asserted: [] }, AT)
  })

  it('writes nothing when the identity provider cannot be read', async () => {
    const h = deps({})
    h.ssoIdentitiesFor.mockRejectedValueOnce(new Error('identity provider unavailable'))

    await expect(syncEmailVerification(h.deps, SUBJECT)).rejects.toThrow()
    expect(h.recordEmailEvidence).not.toHaveBeenCalled()
  })
})

describe('syncEmailVerification with sign-in links', () => {
  it('counts the account’s own address only where links are on and its domain is not bound', async () => {
    const off = deps({ primary: 'member@example.test' })
    const on = deps({ primary: 'member@example.test', primaryEmailCounts: async () => true })
    const bound = deps({ primary: 'member@example.test', primaryEmailCounts: async () => false })
    await syncEmailVerification(off.deps, SUBJECT)
    await syncEmailVerification(on.deps, SUBJECT)
    await syncEmailVerification(bound.deps, SUBJECT)
    expect(off.recordEmailEvidence).toHaveBeenCalledWith('user-1', { verified: [], tenant: [], asserted: [] }, AT)
    expect(on.recordEmailEvidence).toHaveBeenCalledWith(
      'user-1',
      { verified: ['member@example.test'], tenant: [], asserted: [] },
      AT
    )
    expect(bound.recordEmailEvidence).toHaveBeenCalledWith('user-1', { verified: [], tenant: [], asserted: [] }, AT)
  })

  it('treats a Feishu or Lark address as one its tenant set, also when it is the account’s own', async () => {
    for (const target of ['feishu', 'lark']) {
      const h = deps({
        social: [{ target, email: 'member@example.test' }],
        primary: 'member@example.test',
        primaryEmailCounts: async () => true
      })
      await syncEmailVerification(h.deps, SUBJECT)
      expect(h.recordEmailEvidence, target).toHaveBeenCalledWith(
        'user-1',
        { verified: [], tenant: ['member@example.test'], asserted: [] },
        AT
      )
    }
  })

  it('does not count an address an SSO identity asserts or a tenant set, whatever the lookup says of its domain', async () => {
    const sso = [{ connectorId: 'connector-org', email: 'Member@Example.test' }]
    const primaryEmailCounts = vi.fn(async () => true)
    const inactive = deps({ primary: 'member@example.test', sso, primaryEmailCounts })
    await syncEmailVerification(inactive.deps, SUBJECT)
    expect(inactive.recordEmailEvidence).toHaveBeenCalledWith('user-1', { verified: [], tenant: [], asserted: sso }, AT)
    expect(primaryEmailCounts).not.toHaveBeenCalled()

    // Another address on the account is not the SSO identity's, and the deployment's verifying connector already vouches for its own.
    const other = deps({ primary: 'own@example.test', sso, primaryEmailCounts })
    await syncEmailVerification(other.deps, SUBJECT)
    expect(other.recordEmailEvidence).toHaveBeenCalledWith(
      'user-1',
      { verified: ['own@example.test'], tenant: [], asserted: sso },
      AT
    )
    // A Microsoft identity's address that is also the account's own was copied from the tenant.
    const tenantSet = deps({
      primary: 'member@example.test',
      social: [{ target: 'azuread', email: 'member@example.test' }],
      primaryEmailCounts
    })
    await syncEmailVerification(tenantSet.deps, SUBJECT)
    expect(tenantSet.recordEmailEvidence).toHaveBeenCalledWith(
      'user-1',
      { verified: [], tenant: ['member@example.test'], asserted: [] },
      AT
    )
    const verifying = deps({
      primary: 'member@example.test',
      sso: [{ connectorId: 'connector-deployment', email: 'member@example.test' }],
      verifyingConnectorId: 'connector-deployment',
      primaryEmailCounts
    })
    await syncEmailVerification(verifying.deps, SUBJECT)
    expect(verifying.recordEmailEvidence).toHaveBeenCalledWith(
      'user-1',
      expect.objectContaining({ verified: ['member@example.test', 'member@example.test'] }),
      AT
    )
  })
})

describe('verifyingConnectorId', () => {
  const oidc = (trustUnverifiedEmail: boolean) =>
    ({ connectorId: 'connector-deployment', protocol: 'oidc', oidc: { trustUnverifiedEmail } }) as const

  it('names an OIDC connector that does not trust unverified addresses', () => {
    expect(verifyingConnectorId(oidc(false))).toBe('connector-deployment')
  })

  it('names none when the connector trusts unverified addresses, is SAML, is not configured, or is absent', () => {
    expect(verifyingConnectorId(oidc(true))).toBeNull()
    expect(verifyingConnectorId({ connectorId: 'connector-deployment', protocol: 'saml', oidc: null })).toBeNull()
    expect(verifyingConnectorId({ connectorId: 'connector-deployment', protocol: 'oidc', oidc: null })).toBeNull()
    expect(verifyingConnectorId(null)).toBeNull()
    expect(verifyingConnectorId(undefined)).toBeNull()
  })
})

describe('verifiedLinkedEmails', () => {
  it('counts only the sign-in methods it names: one made by hand, or met for the first time, proves no mailbox', () => {
    for (const target of ['github', 'google', 'slack', 'discord', 'gitlab']) {
      expect(verifiedLinkedEmails([{ target, email: 'second@example.test' }], [], null)).toEqual([
        'second@example.test'
      ])
    }
    for (const target of [
      'azuread',
      'feishu',
      'lark',
      'dingtalk',
      'wecom',
      'facebook',
      'mattermost',
      'oauth2',
      'apple'
    ]) {
      expect(verifiedLinkedEmails([{ target, email: 'second@example.test' }], [], null)).toEqual([])
    }
  })

  it('names what a verifying sign-in method reports, lower-cased, and nothing a tenant or an organization’s connection set', () => {
    const social = [
      { target: 'google', email: 'Second@Example.test' },
      { target: 'azuread', email: 'member@tenant.example.test' },
      { target: 'feishu', email: 'member@feishu.example.test' }
    ]
    const sso = [
      { connectorId: 'connector-deployment', email: 'third@example.test' },
      { connectorId: 'connector-org', email: 'fourth@example.test' },
      { connectorId: 'bare' }
    ]
    expect(verifiedLinkedEmails(social, sso, 'connector-deployment')).toEqual([
      'second@example.test',
      'third@example.test'
    ])
    // Without a verifying deployment connector no SSO address counts.
    expect(verifiedLinkedEmails(social, sso, null)).toEqual(['second@example.test'])
  })
})
