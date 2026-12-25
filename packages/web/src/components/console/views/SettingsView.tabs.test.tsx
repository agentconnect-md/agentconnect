// @vitest-environment happy-dom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { SWRConfig } from 'swr'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  search: new URLSearchParams(),
  ssoFlag: true,
  audit: false,
  deploymentSource: null as 'invite' | 'domain' | null,
  role: 'owner' as 'owner' | 'collaborator',
  sso: { domains: [] as { status: string }[], connection: null as unknown, memberSource: 'invite' }
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
  useSearchParams: () => state.search,
  usePathname: () => '/acme/settings'
}))
vi.mock('@/lib/org-context', () => ({
  useOrgs: () => ({
    activeOrg: { id: 'org-test', slug: 'acme', name: 'Acme', deploymentMemberSource: state.deploymentSource },
    myRole: state.role,
    orgPath: (path: string) => `/acme${path}`,
    refreshOrgs: vi.fn(),
    updateOrg: vi.fn(),
    leaveOrg: vi.fn(),
    error: null
  })
}))
vi.mock('@/lib/data-context', () => ({ useConsoleData: () => ({ agents: [] }) }))
vi.mock('@/components/console/ModalProvider', () => ({ useModal: () => ({ openModal: vi.fn() }) }))
vi.mock('@/lib/organization-sso', () => ({
  organizationSsoEnabled: () => state.ssoFlag
}))
vi.mock('@/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api')>()),
  fetchMembers: async () =>
    state.audit
      ? [
          { userId: 'owner1', name: 'Example owner', email: 'first@example.test', role: 'owner', isCurrentUser: true },
          { userId: 'owner2', name: 'Example owner', email: 'second@example.test', role: 'owner', isCurrentUser: false }
        ]
      : [],
  fetchOrgCapabilities: async () => (state.audit ? { auditLog: 'active' } : {}),
  fetchAuditLogs: vi.fn(async () => ({
    items: [
      {
        id: '12',
        kind: 'member_change',
        actorName: 'Example owner',
        actorUserId: 'owner1',
        createdAt: '2027-02-01T00:00:00Z',
        metadata: { action: 'role_changed' },
        changes: { role: { before: 'viewer', after: 'collaborator' } }
      },
      {
        id: '11',
        kind: 'web_sign_in',
        actorName: 'Example owner',
        actorUserId: 'owner1',
        ipAddress: '2001:db8::7',
        createdAt: '2027-02-01T00:00:00Z',
        metadata: { method: 'sso' }
      }
    ],
    kinds: [
      'member_change',
      'agent_create',
      'session_start',
      'session_end',
      'session_visibility_change',
      'web_sign_in'
    ],
    next: null
  })),
  fetchOrgInviteLink: async () => null,
  fetchOrgSso: async () => state.sso,
  fetchSessionExternalAccess: async (provider: string) => ({
    provider,
    available: true,
    enabled: false,
    state: 'disabled',
    currentRevision: '1',
    readFenceRevision: null
  })
}))
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  )
}))
vi.mock('@/components/console/AgentIconPicker', () => ({ AgentIconPicker: () => null }))
vi.mock('@/components/console/OrganizationEnvironmentCard', () => ({
  OrganizationEnvironmentCard: () => <div className="card" id="environment" />
}))
vi.mock('@/components/console/ServiceAccountsCard', () => ({
  ServiceAccountsCard: () => <div className="card" id="service-accounts" />
}))
vi.mock('@/components/console/OrganizationSsoCard', () => ({
  OrganizationSsoCard: () => <div className="card" id="single-sign-on" />,
  OrganizationMemberSourceCard: () => <div className="card" id="new-members" />,
  DeploymentMemberSourceCard: ({ source }: { source: string }) => (
    <div className="card" id={`deployment-new-members-${source}`} />
  )
}))

import { fetchAuditLogs } from '@/lib/api'
import SettingsView from './SettingsView'

let host: HTMLDivElement
let root: Root

async function render(query = '') {
  state.search = new URLSearchParams(query)
  await act(async () => {
    root.render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <SettingsView />
      </SWRConfig>
    )
  })
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

const tabs = () =>
  [...host.querySelectorAll('nav a')].map((tab) => [
    tab.textContent,
    tab.getAttribute('href'),
    tab.getAttribute('aria-current')
  ])
const cards = () => [...host.querySelectorAll('.card[id]')].map((card) => card.id)

beforeEach(() => {
  // The organization avatar asks for the runtime registry; nothing here needs it.
  vi.stubGlobal('fetch', () => Promise.reject(new Error('no network in tests')))
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  state.ssoFlag = true
  state.audit = false
  state.deploymentSource = null
  state.role = 'owner'
  state.sso = { domains: [], connection: null, memberSource: 'invite' }
})

afterEach(async () => {
  vi.unstubAllGlobals()
  await act(async () => root.unmount())
  host.remove()
})

describe('organization settings tabs', () => {
  it('opens General on the bare path', async () => {
    await render()
    expect(tabs()).toEqual([
      ['General', '/acme/settings', 'page'],
      ['Members', '/acme/settings?tab=members', null],
      ['Single sign-on', '/acme/settings?tab=sso', null]
    ])
    expect(cards()).toEqual([
      'organization',
      'agent-visibility',
      'session-access',
      'daemon-auto-upgrade',
      'push-titles',
      'environment'
    ])
  })

  it('shows audit events only to a licensed owner, independently of SSO', async () => {
    state.ssoFlag = false
    state.audit = true
    await render('tab=audit')
    expect(tabs()).toContainEqual(['Audit logs', '/acme/settings?tab=audit', 'page'])
    expect(cards()).toEqual(['audit-logs'])
    expect(host.querySelector('#audit-logs')?.textContent).toContain('Example owner')
    expect(host.querySelector('#audit-logs details:last-child summary')?.textContent).toContain('SSO · 2001:db8::7')
    const changes = host.querySelector('#audit-logs details dl')
    expect([...changes!.querySelectorAll('dt')].map((el) => el.textContent)).toEqual(['Before', 'After'])
    expect([...changes!.querySelectorAll('dd')].map((el) => el.textContent)).toEqual(['viewer', 'collaborator'])
    state.role = 'collaborator'
    await render('tab=audit')
    expect(cards()).not.toContain('audit-logs')
    expect(tabs().map(([label]) => label)).not.toContain('Audit logs')
  })

  const request = () => vi.mocked(fetchAuditLogs).mock.lastCall?.[1]
  const click = async (button: HTMLElement) => {
    await act(async () => button.click())
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
  }
  const control = (label: string) =>
    [...document.querySelectorAll('button')].find((button) => button.textContent === label)!
  const option = (key: string) => document.querySelector<HTMLButtonElement>(`[role="option"][data-option="${key}"]`)!
  it('filters by multiple member IDs even when names match and an actor has no rows on this page', async () => {
    state.audit = true
    await render('tab=audit')
    await click(host.querySelector<HTMLButtonElement>('#audit-logs button[aria-label="Actor"]')!)
    expect(option('owner2').textContent).toContain('second@example.test')
    await click(option('owner2'))
    await click(option('owner1'))
    expect(request()).toMatchObject({ actor: ['owner2', 'owner1'], excludeKind: ['session_start', 'session_end'] })
    await click(option(''))
    expect(request()?.actor).toBeUndefined()
    await click(control('Filter by this actor'))
    expect(request()?.actor).toEqual(['owner1'])
  })

  it('keeps the event picker open across selections and resets to all but session starts and ends', async () => {
    state.audit = true
    await render('tab=audit')
    expect(request()?.excludeKind).toEqual(['session_start', 'session_end'])
    await click(host.querySelector<HTMLButtonElement>('#audit-logs button[aria-label="Event type"]')!)
    expect(option('session_start').getAttribute('aria-selected')).toBe('false')
    expect(option('session_end').getAttribute('aria-selected')).toBe('false')
    expect(option('session_visibility_change').getAttribute('aria-selected')).toBe('true')
    await click(control('Clear all'))
    await click(option('session_end'))
    await click(option('agent_create'))
    expect(request()?.kind).toEqual(['session_end', 'agent_create'])
    await click(control('Select all'))
    expect(option('session_start').getAttribute('aria-selected')).toBe('true')
    await click(control('Default'))
    expect(request()?.excludeKind).toEqual(['session_start', 'session_end'])
    expect(option('agent_create').getAttribute('aria-selected')).toBe('true')
  })

  it('shows each tab its own cards', async () => {
    await render('tab=members')
    expect(cards()).toEqual(['members', 'new-members', 'invite-links', 'service-accounts'])

    await render('tab=sso')
    expect(cards()).toEqual(['single-sign-on'])
  })

  it('has no Single sign-on tab or New members card with the feature off', async () => {
    state.ssoFlag = false
    await render('tab=sso')
    expect(tabs().map(([label]) => label)).toEqual(['General', 'Members'])
    expect(cards()).toContain('organization')

    await render('tab=members')
    expect(cards()).not.toContain('new-members')
    expect(cards().some((id) => id.startsWith('deployment-new-members'))).toBe(false)
  })

  it('shows the deployment’s New members choice only in the organization the Control Plane names', async () => {
    state.ssoFlag = false
    state.deploymentSource = 'invite'
    await render('tab=members')
    expect(cards()).toEqual(['members', 'deployment-new-members-invite', 'invite-links', 'service-accounts'])
  })

  it('shows a non-owner the Single sign-on tab only when there is something to read', async () => {
    state.role = 'collaborator'
    await render('tab=sso')
    expect(tabs().map(([label]) => label)).toEqual(['General', 'Members'])
    expect(cards()).toContain('organization')

    await act(async () => root.unmount())
    root = createRoot(host)
    state.sso = { domains: [{ status: 'verified' }], connection: null, memberSource: 'invite' }
    await render('tab=sso')
    expect(tabs().map(([label]) => label)).toEqual(['General', 'Members', 'Single sign-on'])
    expect(cards()).toEqual(['single-sign-on'])
  })
})
