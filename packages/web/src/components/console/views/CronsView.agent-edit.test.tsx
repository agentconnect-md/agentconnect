// @vitest-environment happy-dom
// A schedule's toggle is offered only to someone who can edit its agent, or when the console does not know that agent.
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import type { CronDto } from '@/lib/api'

const mocks = vi.hoisted(() => ({ mobile: false }))

const cron = (id: string, agentId: string | null): CronDto => ({
  id,
  orgId: 'org-1',
  agentId,
  name: id,
  schedule: '0 9 * * 1',
  timezone: 'UTC',
  targetPlatform: 'slack',
  targetChannel: null,
  targetIntegrationId: null,
  trigger: 'Post the weekly digest',
  enabled: true,
  until: null,
  lastRunAt: null,
  createdBy: null,
  createdAt: '2026-01-01T00:00:00Z',
  lastModifiedBy: null,
  lastModifiedAt: '2026-01-01T00:00:00Z',
  visibility: 'org',
  sharedWith: [],
  canEdit: true,
  canManageSharing: true
})

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }))
vi.mock('@/lib/org-context', () => ({ useOrgs: () => ({ orgPath: (p: string) => `/acme${p}` }) }))
vi.mock('@/components/console/ModalProvider', () => ({ useModal: () => ({ openModal: vi.fn() }) }))
vi.mock('@/lib/use-is-mobile', () => ({ useIsMobile: () => mocks.mobile }))
vi.mock('@/lib/data-context', () => ({
  useConsoleData: () => ({
    crons: [cron('acme-edit', 'agent-edit'), cron('acme-chat', 'agent-chat'), cron('acme-gone', 'agent-gone')],
    cronsLoading: false,
    agents: [
      { id: 'agent-edit', name: 'editor', displayName: null, canEdit: true },
      { id: 'agent-chat', name: 'chatter', displayName: null, canEdit: false }
    ],
    saveCron: vi.fn()
  })
}))

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const CronsView = (await import('./CronsView')).default

let root: Root | undefined
let host: HTMLDivElement | undefined

afterEach(async () => {
  if (root) await act(async () => root!.unmount())
  host?.remove()
  root = undefined
  mocks.mobile = false
})

async function render() {
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  await act(async () => root!.render(<CronsView />))
}

/** The row of each schedule, by its name, and whether it offers a toggle. */
function toggles(selector: string): Record<string, boolean> {
  const rows = [...host!.querySelectorAll<HTMLElement>('.row.click, .min-h-18')]
  return Object.fromEntries(
    rows.map((row) => [
      ['acme-edit', 'acme-chat', 'acme-gone'].find((name) => row.textContent?.includes(name)),
      row.querySelector(selector) !== null
    ])
  )
}

it('offers the toggle only where the agent can be edited, or is unknown', async () => {
  await render()
  expect(toggles('[role="switch"]')).toEqual({ 'acme-edit': true, 'acme-chat': false, 'acme-gone': true })
})

it('does the same for the tile that toggles a schedule on a phone', async () => {
  mocks.mobile = true
  await render()
  expect(toggles('button[aria-pressed]')).toEqual({ 'acme-edit': true, 'acme-chat': false, 'acme-gone': true })
})
