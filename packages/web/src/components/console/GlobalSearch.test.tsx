// @vitest-environment happy-dom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const push = vi.fn()
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push })
}))
const myRole = vi.fn(() => 'owner' as string | null)
vi.mock('@/lib/org-context', () => ({
  useOrgs: () => ({ orgPath: (path: string) => `/org-test${path}`, myRole: myRole(), activeOrg: { id: 'org-1' } })
}))
// GlobalSearch reads the three session-access states through SWR to decide
// whether the Session access card would render at all.
const sessionAccess = vi.fn(() => ({ available: true, enabled: false }))
vi.mock('swr', () => ({
  default: (key: unknown) => {
    if (!key) return { data: undefined }
    return { data: sessionAccess() }
  }
}))
vi.mock('@/lib/api', () => ({
  fetchSessionExternalAccess: vi.fn()
}))
// Mutable so a test can hand the box a fleet; every entry defaults empty.
const consoleData = vi.hoisted(() => ({
  agents: [] as unknown[],
  daemons: [] as unknown[],
  memberSets: [] as unknown[],
  orgSetIds: new Set<string>(),
  crons: [] as unknown[],
  decisions: [] as unknown[],
  allSessions: [] as unknown[]
}))
// The unnamed-label resolver reads the platform registry, whose modules this test's API mock does not cover.
vi.mock('@/components/console/platforms/unnamed-label', () => ({ useUnnamedLabel: () => () => undefined }))
vi.mock('@/lib/data-context', () => ({
  useConsoleData: () => consoleData
}))
// What the navigation holds for this viewer; a test swaps the object as the read behind it would.
const navHolds = vi.hoisted(() => ({ current: { notes: false } }))
vi.mock('./useNavHolds', () => ({ useNavHolds: () => navHolds.current }))
vi.mock('@/lib/decisions/provider', () => ({
  useOptionalDecisionsPrototype: () => ({ decisions: consoleData.decisions })
}))
const authConfigured = vi.fn(() => true)
vi.mock('@/lib/auth', () => ({
  isAuthConfigured: () => authConfigured()
}))
vi.mock('@/components/ui', () => ({
  Icon: ({ name }: { name: string }) => <span data-icon={name} />
}))
vi.mock('@/components/marks', () => ({
  AgentIconView: () => <span data-agent-icon />
}))

import { GlobalSearch } from './GlobalSearch'
import { NAV_GROUPS, SEARCH_PAGES } from './nav'

let host: HTMLDivElement
let root: Root

beforeEach(() => {
  push.mockClear()
  consoleData.agents = []
  consoleData.daemons = []
  consoleData.memberSets = []
  consoleData.orgSetIds = new Set()
  consoleData.crons = []
  consoleData.decisions = []
  consoleData.allSessions = []
  navHolds.current = { notes: false }
  setFlags('')
  authConfigured.mockReturnValue(true)
  myRole.mockReturnValue('owner')
  sessionAccess.mockReturnValue({ available: true, enabled: false })
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

// Renders the mobile full-screen variant: `autoFocus` opens it immediately and the
// result list is inline, so tests don't have to simulate the desktop focus dance.
function render() {
  act(() => {
    root.render(<GlobalSearch mobile autoFocus />)
  })
}

function type(value: string) {
  const input = host.querySelector('input')
  if (!input) throw new Error('search input not found')
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set
  act(() => {
    setter?.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

const setFlags = (value: string) => {
  ;(window as unknown as { __AC_ENV?: Record<string, string> }).__AC_ENV = { FEATURE_FLAGS: value }
}

// Page/setting result rows render the route as their meta line, which the
// type-filter chips (also <button>s, also labelled e.g. "Settings") never show —
// so locate results by route to avoid clicking a chip.
function resultButton(route: string): HTMLButtonElement {
  const found = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes(route))
  if (!found) throw new Error(`result not found: ${route}`)
  return found
}

it('opens a visible decision from global search', () => {
  consoleData.decisions = [
    { id: 'request-type', name: 'Request type', model: 'jev-1.13.0', question: { type: 'choice' } }
  ]
  render()
  type('choice')
  const result = [...host.querySelectorAll('button')].find((button) => button.textContent?.includes('Request type'))!
  expect(result.textContent).toContain('Choice · jev-1.13.0')
  act(() => result.click())
  expect(push).toHaveBeenCalledWith('/org-test/decisions/request-type')
})

it('closes on Escape when focus has left the input', () => {
  act(() => root.render(<GlobalSearch rail />))
  const input = host.querySelector('input')!
  act(() => input.focus())
  expect(host.querySelector('.srpanel')).not.toBeNull()
  act(() => input.blur())
  act(
    () =>
      void document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
  )
  expect(host.querySelector('.srpanel')).toBeNull()
})

it('closes the mobile search screen on Escape', () => {
  const onClose = vi.fn()
  act(() => root.render(<GlobalSearch mobile autoFocus onClose={onClose} />))
  act(
    () =>
      void document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
  )
  expect(onClose).toHaveBeenCalledTimes(1)
})

describe('SEARCH_PAGES index', () => {
  it('contains every rail destination as a page', () => {
    const pageHrefs = SEARCH_PAGES.filter((p) => p.kind === 'page').map((p) => p.href)
    for (const n of NAV_GROUPS.flat()) expect(pageHrefs).toContain(n.href)
  })

  it('contains the per-card settings entries and Profile as settings', () => {
    const settings = SEARCH_PAGES.filter((p) => p.kind === 'setting').map((p) => p.href)
    expect(settings).toEqual([
      '/settings#organization',
      '/settings#agent-visibility',
      '/settings#session-access',
      '/settings#environment',
      '/settings?tab=members#members',
      '/settings?tab=members#invite-links',
      '/settings?tab=sso#single-sign-on',
      '/settings?tab=members#service-accounts',
      '/profile'
    ])
  })

  it('has no duplicate hrefs', () => {
    const hrefs = SEARCH_PAGES.map((p) => p.href)
    expect(new Set(hrefs).size).toBe(hrefs.length)
  })
})

describe('GlobalSearch pages & settings', () => {
  it('offers Notes only once the viewer can see notes', () => {
    ;(window as unknown as { __AC_ENV?: Record<string, string> }).__AC_ENV = {
      ARTIFACTS_CONTENT_DOMAIN: 'content.example.test'
    }
    render()
    type('notes')
    expect(host.textContent).not.toContain('/notes')
    navHolds.current = { notes: true }
    render()
    act(() => resultButton('/notes').click())
    expect(push).toHaveBeenCalledWith('/org-test/notes')
  })

  it('names the search box for screen readers', () => {
    render()
    expect(host.querySelector('input')?.getAttribute('aria-label')).toBe('Search agents, daemons, schedules…')
  })

  it('finds a feature page by label and navigates to it', () => {
    render()
    type('knowledge')
    expect(host.textContent).toContain('Pages')
    act(() => resultButton('/knowledge').click())
    expect(push).toHaveBeenCalledWith('/org-test/knowledge')
  })

  // The bare query matches every card via the shared 'settings' keyword; the list
  // renders the first CAP of them (the group count shows the full total).
  it('matches settings cards for the bare "settings" query', () => {
    render()
    type('settings')
    expect(host.textContent).toContain('Settings')
    act(() => resultButton('/settings#organization').click())
    expect(push).toHaveBeenCalledWith('/org-test/settings#organization')
  })

  it('finds a settings card by its own title and navigates to its anchor', () => {
    render()
    type('members')
    act(() => resultButton('/settings?tab=members#members').click())
    expect(push).toHaveBeenCalledWith('/org-test/settings?tab=members#members')
  })

  it('matches page route aliases (usage → Analytics)', () => {
    render()
    type('usage')
    act(() => resultButton('/usage').click())
    expect(push).toHaveBeenCalledWith('/org-test/usage')
  })

  it('hides owner-only cards from non-owners (their anchor never renders)', () => {
    myRole.mockReturnValue('collaborator')
    render()
    type('invite links')
    expect(host.textContent).toContain('No results')
    type('variables')
    expect(host.textContent).toContain('No results')
    // Cards every member can see stay searchable.
    type('members')
    expect(host.textContent).toContain('/settings?tab=members#members')
  })

  it('hides the Session access entry when the card cannot render', () => {
    render()
    type('session access')
    expect(host.textContent).toContain('/settings#session-access')
    // Every provider unavailable AND disabled — SessionAccessCard returns null,
    // so the search entry must disappear with it.
    sessionAccess.mockReturnValue({ available: false, enabled: false })
    type('session acces')
    type('session access')
    expect(host.textContent).toContain('No results')
  })

  it('hides Settings and Profile in no-auth mode', () => {
    authConfigured.mockReturnValue(false)
    render()
    type('settings')
    expect(host.textContent).toContain('No results')
    type('profile')
    expect(host.textContent).toContain('No results')
    // Feature pages are still searchable.
    type('agents')
    expect(host.textContent).toContain('Pages')
  })

  it('shows the empty state when nothing matches', () => {
    render()
    type('zzz-no-such-thing')
    expect(host.textContent).toContain('No results for')
  })
})

// The Infra page shows three entities — the pool as ONE entry, the machines, the groups — and the
// box has to agree with it. Matching `daemons` alone found every pool Pod under the pool's shared
// name (N identical rows, each opening a Pod a roll replaces) and never found a group at all.
describe('GlobalSearch infra entities', () => {
  const daemonRow = (over: Record<string, unknown>) => ({
    daemonId: 'd',
    pool: false,
    memberSetId: null,
    name: 'edge-1',
    version: '1.41.0',
    status: 'online',
    lifecycleStatus: null,
    ...over
  })

  const withFleet = () => {
    // Two Pods, one pool: the shared name is exactly what used to duplicate the row.
    consoleData.daemons = [
      daemonRow({ daemonId: 'pod-a', pool: true, memberSetId: 'set-pool', name: 'AgentConnect Cloud' }),
      daemonRow({ daemonId: 'pod-b', pool: true, memberSetId: 'set-pool', name: 'AgentConnect Cloud' }),
      daemonRow({ daemonId: 'dmn-1', name: 'edge-1' }),
      daemonRow({ daemonId: 'dmn-2', memberSetId: 'set-lab', name: 'lab-box' })
    ]
    consoleData.memberSets = [{ setId: 'set-lab', name: 'lab', memberDaemonIds: ['dmn-2'], agentCount: 2 }]
    consoleData.orgSetIds = new Set(['set-lab'])
  }

  it('finds the pool as one entry and opens the pool, never a member Pod', () => {
    setFlags('daemon-pool,managed')
    withFleet()
    render()
    type('agentconnect cloud')
    const rows = [...host.querySelectorAll('button')].filter((b) => b.textContent?.includes('AgentConnect Cloud'))
    expect(rows).toHaveLength(1)
    act(() => rows[0]!.click())
    expect(push).toHaveBeenCalledWith('/org-test/daemons/cluster')
  })

  it('finds a group by name and opens the group without feature flags', () => {
    withFleet()
    render()
    type('lab')
    act(() => resultButton('1 daemon · 2 agents').click())
    expect(push).toHaveBeenCalledWith('/org-test/daemons/groups/set-lab')
  })

  it('still finds a machine, and a group member is one', () => {
    withFleet()
    render()
    type('lab-box')
    act(() => resultButton('lab-box').click())
    expect(push).toHaveBeenCalledWith('/org-test/daemons/dmn-2')
  })

  it('keeps groups and their members searchable when the pool is hidden', () => {
    withFleet()
    render()
    type('cloud')
    expect(host.textContent).not.toContain('AgentConnect Cloud')
    type('lab')
    expect(host.textContent).toContain('lab-box')
    expect(host.textContent).toContain('1 daemon · 2 agents')
  })

  it('matches mattermost on /integrations only when the mattermost feature flag is enabled', () => {
    setFlags('')
    render()
    type('mattermost')
    expect(host.textContent).not.toContain('/integrations')

    setFlags('mattermost')
    render()
    type('mattermost')
    expect(resultButton('/integrations')).toBeDefined()
  })
})
