// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { Agent } from '@/lib/data'

const m = vi.hoisted(() => ({
  org: {} as Record<string, unknown>,
  role: 'owner',
  daemons: [] as unknown[],
  flags: ['managed'],
  updateOrg: vi.fn(async () => {}),
  openModal: vi.fn()
}))
vi.mock('@/lib/feature-flags', () => ({ featureFlagEnabled: (id: string) => m.flags.includes(id) }))
vi.mock('@/lib/org-context', () => ({
  useOrgs: () => ({ activeOrg: m.org, myRole: m.role, updateOrg: m.updateOrg })
}))
vi.mock('@/lib/data-context', () => ({
  useConsoleData: () => ({ daemons: m.daemons, daemonsLoading: false, orgSetIds: new Set() })
}))
vi.mock('@/components/console/ModalProvider', () => ({ useModal: () => ({ openModal: m.openModal }) }))

import { DaemonOfferCard } from './DaemonOfferCard'

const preset = { id: 'a1', builtin: true, placementKind: 'pool', daemon: 'pool' } as unknown as Agent
let host: HTMLDivElement
let root: Root
const render = (over: Partial<Parameters<typeof DaemonOfferCard>[0]> = {}) =>
  act(async () => root.render(<DaemonOfferCard agent={preset} answers={3} busy={false} {...over} />))

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  Object.assign(m, { org: { id: 'o1', daemonOfferShown: false }, role: 'owner', daemons: [], flags: ['managed'] })
  m.updateOrg.mockClear()
  m.openModal.mockClear()
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})
afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
})

it('offers the daemon after the third answer, records it once, and stays until dismissed', async () => {
  await render({ answers: 2 })
  expect(host.textContent).toBe('')
  await render({ busy: true })
  expect(host.textContent).toBe('')
  await render()
  expect(host.textContent).toContain('Run this agent on your own machine.')
  expect(m.updateOrg).toHaveBeenCalledExactlyOnceWith('o1', { daemonOfferShown: true })

  // The refreshed org reads as shown; the card on this page stays.
  m.org = { id: 'o1', daemonOfferShown: true }
  await render({ answers: 4, busy: true })
  const [dismiss, action] = [...host.querySelectorAll('button')]
  await act(async () => action!.click())
  expect(m.openModal).toHaveBeenCalledWith('daemon')
  await act(async () => dismiss!.click())
  expect(host.textContent).toBe('')
  expect(m.updateOrg).toHaveBeenCalledTimes(1)
})

it.each([
  ['the org has seen it', () => (m.org = { id: 'o1', daemonOfferShown: true })],
  ['the Control Plane cannot remember it', () => (m.org = { id: 'o1' })],
  ['the reader is not an owner', () => (m.role = 'collaborator')],
  ['a daemon of the org ever connected', () => (m.daemons = [{ status: 'offline', lastSeenAt: '2026-01-01' }])],
  ['the pool is the operator’s own cluster', () => (m.flags = [])]
])('stays away when %s', async (_, arrange) => {
  arrange()
  await render()
  expect(host.textContent).toBe('')
  expect(m.updateOrg).not.toHaveBeenCalled()
})

it('still offers when a daemon was created but never connected, and never for an agent off the pool', async () => {
  m.daemons = [{ status: 'offline', lastSeenAt: null }]
  await render({ agent: { ...preset, placementKind: 'daemon', daemon: 'd1' } as Agent })
  expect(host.textContent).toBe('')
  await render()
  expect(host.textContent).toContain('Run this agent on your own machine.')
})
