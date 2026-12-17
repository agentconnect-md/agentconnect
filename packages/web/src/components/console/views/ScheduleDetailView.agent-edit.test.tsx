// @vitest-environment happy-dom
// A schedule's toggle and Edit are offered only to someone who can edit its agent; Run now and Delete stay.
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { SWRConfig } from 'swr'
import { afterEach, expect, it, vi } from 'vitest'
import type { CronDto } from '@/lib/api'

const mocks = vi.hoisted(() => ({ mobile: false, canEdit: false }))

const cron: CronDto = {
  id: 'cron-1',
  orgId: 'org-1',
  agentId: 'agent-1',
  name: 'Weekly digest',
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
}

vi.mock('next/navigation', () => ({
  useParams: () => ({ id: 'cron-1' }),
  useRouter: () => ({ push: vi.fn() })
}))
vi.mock('next/link', () => ({ default: ({ children }: { children?: ReactNode }) => <span>{children}</span> }))
vi.mock('@/lib/profile', () => ({ useProfile: () => ({ me: null }) }))
vi.mock('@/lib/org-context', () => ({
  useOrgs: () => ({ activeOrg: { id: 'org-1' }, orgPath: (p: string) => `/acme${p}` })
}))
vi.mock('@/components/console/ModalProvider', () => ({ useModal: () => ({ openModal: vi.fn() }) }))
vi.mock('@/lib/use-is-mobile', () => ({ useIsMobile: () => mocks.mobile }))
vi.mock('@/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api')>()),
  fetchCronRuns: vi.fn(async () => [])
}))
vi.mock('@/lib/data-context', () => ({
  useConsoleData: () => ({
    crons: [cron],
    cronsLoading: false,
    agents: [{ id: 'agent-1', name: 'digest', displayName: null, runtime: 'claude', canEdit: mocks.canEdit }],
    integrations: [],
    bots: [],
    allSessions: [],
    members: [],
    serviceAccounts: [],
    saveCron: vi.fn(),
    deleteCron: vi.fn()
  })
}))

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
// The page's background lookups stay pending; nothing here depends on them.
vi.stubGlobal(
  'fetch',
  vi.fn(() => new Promise<Response>(() => undefined))
)

const ScheduleDetailView = (await import('./ScheduleDetailView')).default

let root: Root | undefined
let host: HTMLDivElement | undefined

afterEach(async () => {
  if (root) await act(async () => root!.unmount())
  host?.remove()
  root = undefined
  mocks.mobile = false
})

async function render(canEdit: boolean) {
  mocks.canEdit = canEdit
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  await act(async () =>
    root!.render(
      <SWRConfig value={{ provider: () => new Map() }}>
        <ScheduleDetailView />
      </SWRConfig>
    )
  )
}

const offered = async () => {
  const actions = host!.querySelector<HTMLButtonElement>('[title="Schedule actions"]')
  if (actions) await act(async () => actions.click())
  return {
    toggle: host!.querySelector('[role="switch"]') !== null,
    edit: [...document.querySelectorAll('button')].some(
      (b) => b.textContent === 'Edit' || b.getAttribute('aria-label') === 'Edit schedule'
    ),
    run: [...host!.querySelectorAll('button')].some((b) => b.textContent === 'Run now'),
    delete: [...document.querySelectorAll('button')].some((b) => b.textContent === 'Delete')
  }
}

it('offers no toggle or Edit to someone who cannot edit the agent, and keeps Run now and Delete', async () => {
  await render(false)
  expect(await offered()).toEqual({ toggle: false, edit: false, run: true, delete: true })
})

it('offers an editor the toggle, Edit, Run now and Delete', async () => {
  await render(true)
  expect(await offered()).toEqual({ toggle: true, edit: true, run: true, delete: true })
})

it('offers no toggle or Edit on a phone either', async () => {
  mocks.mobile = true
  await render(false)
  expect(await offered()).toMatchObject({ toggle: false, edit: false })
  await act(async () => root!.unmount())
  host!.remove()
  root = undefined
  await render(true)
  expect(await offered()).toMatchObject({ toggle: true, edit: true })
})
