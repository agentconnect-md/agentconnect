// @vitest-environment happy-dom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { SWRConfig } from 'swr'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { OrgMemberSource, OrgSsoConnectionDto, OrgSsoDomainDto, OrgSsoStateDto } from '@/lib/api'

const mocks = vi.hoisted(() => ({
  fetchOrgSso: vi.fn(),
  verifyOrgSsoDomain: vi.fn(),
  releaseOrgSsoDomain: vi.fn(),
  prepareOrgSsoConnection: vi.fn(),
  saveOrgSsoConnection: vi.fn(),
  startOrgSsoTest: vi.fn(),
  activateOrgSsoConnection: vi.fn(),
  removeOrgSsoConnection: vi.fn(),
  enforceOrgSsoConnection: vi.fn(),
  stopEnforcingOrgSsoConnection: vi.fn(),
  setOrgMemberSource: vi.fn(),
  addOrgSsoDomain: vi.fn(),
  loginWithSso: vi.fn()
}))

vi.mock('@/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api')>()),
  fetchOrgSso: mocks.fetchOrgSso,
  verifyOrgSsoDomain: mocks.verifyOrgSsoDomain,
  releaseOrgSsoDomain: mocks.releaseOrgSsoDomain,
  prepareOrgSsoConnection: mocks.prepareOrgSsoConnection,
  saveOrgSsoConnection: mocks.saveOrgSsoConnection,
  startOrgSsoTest: mocks.startOrgSsoTest,
  activateOrgSsoConnection: mocks.activateOrgSsoConnection,
  removeOrgSsoConnection: mocks.removeOrgSsoConnection,
  enforceOrgSsoConnection: mocks.enforceOrgSsoConnection,
  stopEnforcingOrgSsoConnection: mocks.stopEnforcingOrgSsoConnection,
  setOrgMemberSource: mocks.setOrgMemberSource,
  addOrgSsoDomain: mocks.addOrgSsoDomain
}))
vi.mock('@/lib/auth', () => ({
  currentUser: () => ({ name: 'Dana', email: 'dana@acme.example', initials: 'D' }),
  loginWithSso: mocks.loginWithSso
}))
vi.mock('next/navigation', () => ({ usePathname: () => '/acme/settings' }))
vi.mock('@/lib/org-context', () => ({ useOrgs: () => ({ orgPath: (path: string) => `/acme${path}` }) }))

import { DeploymentMemberSourceCard, OrganizationMemberSourceCard, OrganizationSsoCard } from './OrganizationSsoCard'

const domain = (name: string, patch: Partial<OrgSsoDomainDto> = {}): OrgSsoDomainDto => ({
  id: `id-${name}`,
  domain: name,
  status: 'verified',
  record: { type: 'TXT', name: `_agentconnect-challenge.${name}`, value: 'ac-verify=example' },
  challengeExpiresAt: null,
  verifiedAt: '2026-01-01T00:00:00Z',
  lastCheckedAt: null,
  lastCheckOk: null,
  ...patch
})

const connection = (patch: Partial<OrgSsoConnectionDto> = {}): OrgSsoConnectionDto => ({
  id: 'conn',
  connectorId: 'connector-1',
  protocol: 'oidc',
  status: 'draft',
  tested: false,
  testedAt: null,
  activatedAt: null,
  enforcedAt: null,
  configChangedAt: '2026-01-01T00:00:00Z',
  needsConfiguration: false,
  settings: { issuer: 'https://idp.example.test', clientId: 'client', scope: 'openid email', hasClientSecret: true },
  serviceProvider: { redirectUri: 'https://auth.example.test/callback/abc' },
  ...patch
})

let host: HTMLDivElement
let root: Root

async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

type State = Omit<OrgSsoStateDto, 'memberSource'> & { memberSource?: OrgMemberSource }

async function render(state: State, isOwner = true, card: 'sso' | 'memberSource' = 'sso') {
  mocks.fetchOrgSso.mockResolvedValue({ memberSource: 'invite', ...state })
  // A fresh mount per state: a second render would answer from the first one's cache.
  await act(async () => root.unmount())
  root = createRoot(host)
  await act(async () => {
    root.render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        {card === 'sso' ? (
          <OrganizationSsoCard orgId="org-test" isOwner={isOwner} />
        ) : (
          <OrganizationMemberSourceCard orgId="org-test" isOwner={isOwner} />
        )}
      </SWRConfig>
    )
  })
  await settle()
}

const buttons = (scope: ParentNode = document.body) =>
  [...scope.querySelectorAll('button:not([role="radio"])')].map(
    (button) => button.getAttribute('aria-label') ?? button.textContent
  )

const button = (label: string, scope: ParentNode = document.body) => {
  const found = [...scope.querySelectorAll('button')].find(
    (candidate) => (candidate.getAttribute('aria-label') ?? candidate.textContent) === label
  )
  if (!found) throw new Error(`no button "${label}" among ${buttons(scope).join(', ')}`)
  return found
}

async function click(label: string, scope?: ParentNode) {
  await act(async () => button(label, scope).click())
  await settle()
}

async function type(input: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

const picked = () =>
  [...host.querySelectorAll('[role="radio"]')]
    .filter((radio) => radio.getAttribute('aria-checked') === 'true')
    .map((radio) => radio.textContent)

const dialog = () => document.body.querySelector('[role="dialog"]') as HTMLElement

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  sessionStorage.clear()
  for (const mock of Object.values(mocks)) mock.mockReset()
})

afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
})

describe('organization single sign-on card', () => {
  it('starts with one action for an owner and nothing for anyone else', async () => {
    await render({ domains: [], connection: null })
    expect(host.textContent).toContain('No domains')
    expect(buttons(host)).toEqual(['Add domain'])

    await render({ domains: [], connection: null }, false)
    expect(host.innerHTML).toBe('')
  })

  it('withholds setup and links the plans when the plan does not include single sign-on', async () => {
    await render({ domains: [domain('acme.example')], connection: null, included: false })
    expect(host.querySelector('[data-sso-not-included]')!.textContent).toContain(
      "Your plan doesn't include single sign-on."
    )
    expect(host.querySelector('a')!.getAttribute('href')).toBe('/acme/billing')
    // A verified domain still shows, and its removal, but nothing that sets single sign-on up.
    expect(buttons(host)).not.toContain('Add domain')
    expect(buttons(host)).not.toContain('Set up connection')

    await render({ domains: [domain('acme.example')], connection: null, included: false }, false)
    expect(host.textContent).toContain("Your plan doesn't include single sign-on.")
    expect(host.querySelector('a')).toBeNull()
  })

  it('shows the DNS record of a pending domain and what a failed verify found', async () => {
    const pending = domain('acme.example', { status: 'pending', verifiedAt: null })
    await render({ domains: [pending], connection: null })
    expect(host.textContent).toContain('_agentconnect-challenge.acme.example')
    // No connection section until a domain is verified.
    expect(host.textContent).not.toContain('Connection')

    mocks.verifyOrgSsoDomain.mockResolvedValue({ domain: pending, check: 'not_found' })
    await click('Verify', host)
    expect(mocks.verifyOrgSsoDomain).toHaveBeenCalledWith(pending.id, 'org-test')
    expect(host.textContent).toContain('Record not found')
  })

  it('offers the next step of the connection and nothing else', async () => {
    const domains = [domain('acme.example')]
    await render({ domains, connection: null })
    expect(buttons(host)).toEqual(['Add domain', 'Remove domain', 'Set up connection'])
    // Two cards: Domains carries Add domain, Connection carries the connection's actions.
    expect([...host.querySelectorAll('.cardtitle')].map((title) => title.textContent)).toEqual([
      'Domains',
      'Connection'
    ])

    await render({ domains, connection: connection() })
    expect(buttons(host)).toEqual(['Add domain', 'Remove domain', 'Test sign-in', 'Edit'])

    await render({ domains, connection: connection({ status: 'tested', tested: true }) })
    expect(buttons(host)).toEqual(['Add domain', 'Remove domain', 'Activate', 'Edit'])

    await render({ domains, connection: connection({ status: 'active', tested: true }) })
    expect(buttons(host)).toEqual(['Add domain', 'Remove domain', 'Edit', 'Enforce', 'Deactivate'])
    // An active connection marks each domain it binds.
    expect(host.textContent).toContain('VerifiedSSO sign-in only')

    // Settings changed on an active connection are tested again before they can be enforced.
    await render({ domains, connection: connection({ status: 'active', tested: false }) })
    expect(buttons(host)).toEqual(['Add domain', 'Remove domain', 'Test sign-in', 'Edit', 'Deactivate'])

    await render({ domains, connection: connection({ status: 'active', needsConfiguration: true, settings: null }) })
    expect(buttons(host)).toEqual(['Add domain', 'Remove domain', 'Reconfigure'])
    expect(host.textContent).toContain('Needs configuration')
  })

  it('shows a member the status without actions or DNS records', async () => {
    await render(
      {
        domains: [domain('acme.example', { lastCheckOk: false })],
        connection: connection({ status: 'active', tested: true, settings: null })
      },
      false
    )
    expect(buttons(host)).toEqual([])
    expect(host.textContent).toContain('Active')
    expect(host.textContent).not.toContain('ac-verify=')
  })

  it('offers Verify and the record again when the daily re-check failed', async () => {
    await render({
      domains: [domain('acme.example', { lastCheckOk: false })],
      connection: connection({ status: 'active', tested: true })
    })
    expect(host.textContent).toContain('DNS record missing')
    expect(host.textContent).toContain('ac-verify=example')
    expect(buttons(host)).toContain('Verify')
  })

  it('asks before verifying a domain that an active connection will bind', async () => {
    const pending = domain('acme.io', { status: 'pending', verifiedAt: null })
    await render({
      domains: [domain('acme.example'), pending],
      connection: connection({ status: 'active', tested: true })
    })
    await click('Verify', host)
    expect(mocks.verifyOrgSsoDomain).not.toHaveBeenCalled()
    expect(dialog().textContent).toContain('Verify acme.io?')

    mocks.verifyOrgSsoDomain.mockResolvedValue({ domain: { ...pending, status: 'verified' }, check: 'ok' })
    await click('Verify', dialog())
    expect(mocks.verifyOrgSsoDomain).toHaveBeenCalledWith(pending.id, 'org-test')
  })

  it('says a verified domain is in use when the connection keeps it', async () => {
    const { ApiError } = await import('@/lib/api')
    await render({ domains: [domain('acme.example')], connection: connection() })
    mocks.releaseOrgSsoDomain.mockRejectedValue(new ApiError('refused', 409, 'SSO_DOMAIN_IN_USE'))
    await click('Remove domain', host)
    expect(host.textContent).toContain('In use by the connection')
  })

  it('keeps the saved client secret on an edit and asks for it again when the issuer changes', async () => {
    await render({ domains: [domain('acme.example')], connection: connection() })
    await click('Edit', host)
    expect(dialog().textContent).toContain('Edit connection')
    expect(dialog().textContent).toContain('https://auth.example.test/callback/abc')
    expect(mocks.prepareOrgSsoConnection).not.toHaveBeenCalled()
    expect(dialog().querySelector('input[type="password"]')).toBeNull()

    mocks.saveOrgSsoConnection.mockResolvedValue(connection())
    await click('Save', dialog())
    expect(mocks.saveOrgSsoConnection).toHaveBeenCalledWith(
      {
        protocol: 'oidc',
        issuer: 'https://idp.example.test',
        clientId: 'client',
        scope: 'openid email'
      },
      'org-test'
    )

    await click('Edit', host)
    const issuer = [...dialog().querySelectorAll('input')].find((input) => input.value === 'https://idp.example.test')!
    await type(issuer, 'https://other.example.test')
    expect(dialog().querySelector('input[type="password"]')).not.toBeNull()
    expect(button('Save', dialog()).disabled).toBe(true)
  })

  it('shows the service-provider values before the first save', async () => {
    mocks.prepareOrgSsoConnection.mockResolvedValue({ redirectUri: 'https://auth.example.test/callback/new' })
    await render({ domains: [domain('acme.example')], connection: null })
    await click('Set up connection', host)
    expect(mocks.prepareOrgSsoConnection).toHaveBeenCalledWith('oidc', 'org-test')
    expect(dialog().textContent).toContain('https://auth.example.test/callback/new')

    mocks.prepareOrgSsoConnection.mockResolvedValue({
      assertionConsumerServiceUrl: 'https://auth.example.test/acs/new',
      entityId: 'https://auth.example.test/entity/new'
    })
    await act(async () => (dialog().querySelector('[role="radio"]:not([aria-checked="true"])') as HTMLElement).click())
    await settle()
    expect(mocks.prepareOrgSsoConnection).toHaveBeenLastCalledWith('saml', 'org-test')
    expect(dialog().textContent).toContain('https://auth.example.test/entity/new')
  })

  it('keeps the protocol of an existing connection', async () => {
    await render({ domains: [domain('acme.example')], connection: connection() })
    await click('Edit', host)
    const radios = [...dialog().querySelectorAll<HTMLButtonElement>('[role="radio"]')]
    expect(radios.map((radio) => radio.disabled)).toEqual([true, true])
  })

  it('keeps a saved SAML subject-ID mapping the dialog has no field for', async () => {
    const saml = connection({
      protocol: 'saml',
      settings: {
        metadataUrl: 'https://idp.example.test/metadata',
        metadata: null,
        attributeMapping: { id: 'employeeId', email: 'mail' }
      },
      serviceProvider: {
        assertionConsumerServiceUrl: 'https://auth.example.test/acs/abc',
        entityId: 'https://auth.example.test/entity/abc'
      }
    })
    await render({ domains: [domain('acme.example')], connection: saml })
    await click('Edit', host)
    mocks.saveOrgSsoConnection.mockResolvedValue(saml)
    await click('Save', dialog())
    expect(mocks.saveOrgSsoConnection).toHaveBeenCalledWith(
      {
        protocol: 'saml',
        metadataUrl: 'https://idp.example.test/metadata',
        attributeMapping: { id: 'employeeId', email: 'mail', name: 'name' }
      },
      'org-test'
    )
  })

  it('stashes the nonce and leaves for the connector on a test sign-in', async () => {
    await render({ domains: [domain('acme.example')], connection: connection() })
    await click('Test sign-in', host)
    expect(dialog().textContent).toContain('dana@acme.example')

    const expiresAt = new Date(Date.now() + 600_000).toISOString()
    mocks.startOrgSsoTest.mockResolvedValue({ nonce: 'nonce-1', connectorId: 'connector-1', expiresAt })
    await click('Test sign-in', dialog())
    expect(mocks.loginWithSso).toHaveBeenCalledWith('connector-1')
    expect(JSON.parse(sessionStorage.getItem('ac.ssoTest')!)).toEqual({
      nonce: 'nonce-1',
      returnTo: '/acme/settings?tab=sso#single-sign-on',
      expiresAt
    })
  })

  it('drops the stash when a test sign-in cannot leave, and before an ordinary SSO sign-in', async () => {
    await render({ domains: [domain('acme.example')], connection: connection() })
    await click('Test sign-in', host)
    const expiresAt = new Date(Date.now() + 600_000).toISOString()
    mocks.startOrgSsoTest.mockResolvedValue({ nonce: 'nonce-1', connectorId: 'connector-1', expiresAt })
    mocks.loginWithSso.mockRejectedValueOnce(new Error('unreachable'))
    await click('Test sign-in', dialog())
    expect(dialog().textContent).toContain('unreachable')
    expect(sessionStorage.getItem('ac.ssoTest')).toBeNull()

    // A test abandoned at the identity provider leaves its stash; the next ordinary sign-in drops it.
    sessionStorage.setItem('ac.ssoTest', JSON.stringify({ nonce: 'stale', returnTo: '/settings', expiresAt }))
    const active = connection({ status: 'active', tested: true, activatedAt: '2026-01-02T00:00:00Z' })
    await render({ domains: [domain('acme.example')], connection: active, enforce: 'sign_in_required' })
    await click('Enforce', host)
    await click('Sign in with SSO', dialog())
    expect(mocks.loginWithSso).toHaveBeenLastCalledWith('connector-1', 'dana@acme.example')
    expect(sessionStorage.getItem('ac.ssoTest')).toBeNull()
  })

  it('names the domains whose DNS record could not be confirmed at activation', async () => {
    const { ApiError } = await import('@/lib/api')
    await render({ domains: [domain('acme.example')], connection: connection({ status: 'tested', tested: true }) })
    await click('Activate', host)
    mocks.activateOrgSsoConnection.mockRejectedValue(
      new ApiError(
        'the DNS record could not be confirmed for acme.example, beta.example',
        409,
        'SSO_DOMAIN_CHECK_FAILED'
      )
    )
    await click('Activate', dialog())
    expect(dialog().textContent).toContain(
      "Couldn't verify the DNS record for acme.example, beta.example. Check the record and try again."
    )
  })

  it('says when the organization already has the most domains it can add', async () => {
    const { ApiError } = await import('@/lib/api')
    await render({ domains: [domain('acme.example')], connection: null })
    await click('Add domain', host)
    await type(dialog().querySelector('input')!, 'beta.example')
    mocks.addOrgSsoDomain.mockRejectedValue(new ApiError('at most 20 domains', 409, 'SSO_DOMAIN_LIMIT'))
    await click('Add domain', dialog())
    expect(dialog().textContent).toContain('An organization can have at most 20 domains.')
  })

  it('leads the identity service’s refusal of the settings with its own words and keeps the reason', async () => {
    const { ApiError } = await import('@/lib/api')
    await render({ domains: [domain('acme.example')], connection: connection() })
    await click('Edit', host)
    mocks.saveOrgSsoConnection.mockRejectedValue(
      new ApiError('the identity service rejected the settings: issuer unreachable', 400, 'SSO_CONNECTION_REJECTED')
    )
    await click('Save', dialog())
    expect(dialog().textContent).toContain('The identity service rejected these settings: issuer unreachable')
  })

  it('keeps the activation dialog open with what the Control Plane refused', async () => {
    await render({ domains: [domain('acme.example')], connection: connection({ status: 'tested', tested: true }) })
    await click('Activate', host)
    expect(dialog().textContent).toContain('acme.example')
    mocks.activateOrgSsoConnection.mockRejectedValue(
      new Error('the DNS record could not be confirmed for acme.example')
    )
    await click('Activate', dialog())
    expect(dialog().textContent).toContain('the DNS record could not be confirmed for acme.example')
  })

  it('offers Enforce on an active connection and explains what stands in the way', async () => {
    const active = connection({ status: 'active', tested: true, activatedAt: '2026-01-02T00:00:00Z' })
    await render({ domains: [domain('acme.example')], connection: active, enforce: 'ready' })
    expect(buttons(host)).toEqual(['Add domain', 'Remove domain', 'Edit', 'Enforce', 'Deactivate'])
    await click('Enforce', host)
    expect(dialog().textContent).toContain(
      'Every member, including owners, must sign in with SSO to access this organization. Members outside these domains will lose access.'
    )
    mocks.enforceOrgSsoConnection.mockResolvedValue({ ...active, enforcedAt: '2026-01-03T00:00:00Z' })
    await click('Enforce', dialog())
    expect(mocks.enforceOrgSsoConnection).toHaveBeenCalledWith('org-test')

    // Not signed in through the connection: the dialog leads there instead.
    await render({ domains: [domain('acme.example')], connection: active, enforce: 'sign_in_required' })
    await click('Enforce', host)
    expect(dialog().textContent).toContain('To enforce, first sign in with SSO.')
    await click('Sign in with SSO', dialog())
    expect(mocks.loginWithSso).toHaveBeenCalledWith('connector-1', 'dana@acme.example')
    expect(mocks.enforceOrgSsoConnection).toHaveBeenCalledTimes(1)

    // An owner outside the domains is told why, with nothing to confirm.
    await render({ domains: [domain('acme.example')], connection: active, enforce: 'outside_domains' })
    await click('Enforce', host)
    expect(dialog().textContent).toContain('Only an owner with an address on these domains can enforce single sign-on.')
    expect(buttons(dialog()).filter((label) => label !== 'Close')).toEqual(['Cancel'])
  })

  it('shows an enforced connection and stops enforcing after a confirmation', async () => {
    const enforced = connection({
      status: 'active',
      tested: true,
      activatedAt: '2026-01-02T00:00:00Z',
      enforcedAt: '2026-01-03T00:00:00Z'
    })
    await render({ domains: [domain('acme.example')], connection: enforced, enforce: 'ready' })
    expect(host.textContent).toContain('Enforced')
    expect(buttons(host)).toEqual(['Add domain', 'Remove domain', 'Edit', 'Stop enforcing', 'Deactivate'])
    await click('Stop enforcing', host)
    expect(dialog().textContent).toContain('Single sign-on remains active')
    mocks.stopEnforcingOrgSsoConnection.mockResolvedValue({ ...enforced, enforcedAt: null })
    await click('Stop enforcing', dialog())
    expect(mocks.stopEnforcingOrgSsoConnection).toHaveBeenCalledWith('org-test')
  })

  it('removes the connection from its edit dialog after a confirmation', async () => {
    mocks.prepareOrgSsoConnection.mockResolvedValue({ redirectUri: 'https://auth.example.test/callback/new' })
    await render({ domains: [domain('acme.example')], connection: null })
    await click('Set up connection', host)
    expect(buttons(dialog())).not.toContain('Remove connection')

    await render({ domains: [domain('acme.example')], connection: connection() })
    await click('Edit', host)
    await click('Remove connection', dialog())
    expect(dialog().textContent).toContain('Remove the connection?')
    expect(dialog().textContent).not.toContain('acme.example')
    expect(mocks.removeOrgSsoConnection).not.toHaveBeenCalled()

    mocks.removeOrgSsoConnection.mockResolvedValue(undefined)
    mocks.fetchOrgSso.mockResolvedValue({ domains: [domain('acme.example')], connection: null })
    await click('Remove connection', dialog())
    expect(mocks.removeOrgSsoConnection).toHaveBeenCalledWith('org-test')
    expect(dialog()).toBeNull()
    expect(buttons(host)).toContain('Set up connection')
  })

  it('names the domains that removing an active connection frees', async () => {
    await render({
      domains: [domain('acme.example')],
      connection: connection({ status: 'active', tested: true })
    })
    await click('Edit', host)
    await click('Remove connection', dialog())
    expect(dialog().textContent).toContain('acme.example')
    expect(dialog().textContent).toContain('any method again')
  })

  it('lets an owner open the organization to its verified domains, after confirming', async () => {
    // No card at all until a domain is verified.
    await render({ domains: [domain('acme.example', { status: 'pending' })], connection: null }, true, 'memberSource')
    expect(host.innerHTML).toBe('')

    // The domain cards no longer carry the choice.
    await render({ domains: [domain('acme.example')], connection: null })
    expect(host.querySelector('[role="radio"]')).toBeNull()
    expect(host.textContent).not.toContain('New members')

    await render({ domains: [domain('acme.example')], connection: null }, true, 'memberSource')
    expect(host.querySelector('.cardtitle')?.textContent).toBe('New members')
    expect(picked()).toEqual(['Invite only'])
    await click('Anyone on your domains', host)
    expect(dialog().textContent).toContain('acme.example')
    expect(dialog().textContent).toContain('joins as a collaborator')
    expect(mocks.setOrgMemberSource).not.toHaveBeenCalled()

    mocks.setOrgMemberSource.mockResolvedValue(undefined)
    mocks.fetchOrgSso.mockResolvedValue({ domains: [domain('acme.example')], connection: null, memberSource: 'domain' })
    await click('Allow', dialog())
    expect(mocks.setOrgMemberSource).toHaveBeenCalledWith('domain', 'org-test')
    expect(dialog()).toBeNull()
    expect(picked()).toEqual(['Anyone on your domains'])

    // Returning to invitations needs no confirmation.
    mocks.fetchOrgSso.mockResolvedValue({ domains: [domain('acme.example')], connection: null, memberSource: 'invite' })
    await click('Invite only', host)
    expect(mocks.setOrgMemberSource).toHaveBeenLastCalledWith('invite', 'org-test')
    expect(dialog()).toBeNull()
    expect(picked()).toEqual(['Invite only'])
  })

  it('shows a member how people join without a way to change it', async () => {
    await render({ domains: [domain('acme.example')], connection: null, memberSource: 'domain' }, false, 'memberSource')
    expect(host.querySelector('[role="radio"]')).toBeNull()
    expect(host.textContent).toContain('New membersAnyone on your domains')
  })
})

describe('DeploymentMemberSourceCard', () => {
  it('shows the deployment’s choice read-only, marked as set by the deployment', async () => {
    await act(async () => root.render(<DeploymentMemberSourceCard source="domain" />))
    expect(host.textContent).toContain('New members')
    expect(host.textContent).toContain('Set by the deployment')
    expect(host.textContent).toContain('Anyone who signs in with SSO')
    expect(host.querySelector('button')).toBeNull()
  })
})
