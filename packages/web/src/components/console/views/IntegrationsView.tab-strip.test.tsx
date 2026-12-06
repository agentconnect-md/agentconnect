// @vitest-environment happy-dom
/** The Bots card's platform strip hides its scrollbar, so the selected tab must be scrolled whole into view rather than left cut off at an edge. */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams() }))
vi.mock('@/lib/profile', () => ({ useProfile: () => ({ me: null }) }))
vi.mock('@/components/console/ModalProvider', () => ({ useModal: () => ({ openModal: vi.fn() }) }))
vi.mock('@/lib/org-context', () => {
  const orgs = { activeOrg: { id: 'org-1' }, myRole: 'owner', orgPath: (path: string) => path }
  return { useOrgs: () => orgs }
})
vi.mock('@/lib/data-context', () => ({
  useConsoleData: () => ({
    bots: [],
    integrations: [],
    agents: [],
    loading: false,
    getAgent: () => null,
    refresh: vi.fn(),
    deleteIntegration: vi.fn(),
    setBotShareable: vi.fn(),
    setChannelAgent: vi.fn()
  })
}))
vi.mock('@/components/console/GitlabCard', () => ({ default: () => <div /> }))
vi.mock('@/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api')>()),
  fetchGithubInstallations: vi.fn(async () => ({ enabled: false, installations: [] })),
  fetchGithubInstallUrl: vi.fn(async () => null),
  syncGithubInstallations: vi.fn(async () => [])
}))

const IntegrationsView = (await import('./IntegrationsView')).default

let host: HTMLDivElement
let root: Root
let rects: { strip: { left: number; right: number }; selected: { left: number; right: number } }

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  rects = { strip: { left: 0, right: 300 }, selected: { left: 0, right: 60 } }
  // happy-dom lays nothing out, so the strip and its selected tab report the boxes each case sets.
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const box = this.getAttribute('role') === 'tablist' ? rects.strip : rects.selected
    return { ...box, top: 0, bottom: 30, width: box.right - box.left, height: 30, x: box.left, y: 0 } as DOMRect
  })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  vi.restoreAllMocks()
})

const strip = () => host.querySelector<HTMLElement>('[role="tablist"]')!
const tabs = () => [...strip().querySelectorAll<HTMLButtonElement>('button[role="tab"]')]

describe('the platform strip', () => {
  it('scrolls a tab cut off at the right edge whole into view when it is selected', async () => {
    await act(async () => root.render(<IntegrationsView />))
    rects.selected = { left: 280, right: 340 }
    await act(async () => tabs().at(-1)!.click())
    expect(strip().scrollLeft).toBe(40)
  })

  it('scrolls back to a tab cut off at the left edge', async () => {
    await act(async () => root.render(<IntegrationsView />))
    strip().scrollLeft = 100
    rects.selected = { left: -30, right: 30 }
    await act(async () => tabs()[1]!.click())
    expect(strip().scrollLeft).toBe(70)
  })

  it('leaves the strip where it is when the selected tab is already whole', async () => {
    await act(async () => root.render(<IntegrationsView />))
    strip().scrollLeft = 20
    rects.selected = { left: 100, right: 160 }
    await act(async () => tabs()[1]!.click())
    expect(strip().scrollLeft).toBe(20)
  })
})
