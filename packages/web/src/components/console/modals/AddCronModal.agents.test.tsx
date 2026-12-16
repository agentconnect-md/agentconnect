// @vitest-environment happy-dom
// A schedule runs as its agent, so the picker offers only the agents this person may edit.
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import type { CronDto } from '@/lib/api'

const agent = (id: string, canEdit: boolean) => ({
  id,
  name: id,
  displayName: null,
  icon: null,
  runtime: 'claude',
  canEdit,
  canManageSharing: canEdit
})

vi.mock('@/lib/profile', () => ({ useProfile: () => ({ me: { id: 'user-1' } }) }))
vi.mock('@/lib/data-context', () => ({
  useConsoleData: () => ({
    agents: [agent('acme-editor', true), agent('acme-chat', false)],
    integrations: [],
    members: [],
    serviceAccounts: [],
    saveCron: vi.fn(),
    saveSharing: vi.fn()
  })
}))

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
// The form's background lookups stay pending; nothing here depends on them.
vi.stubGlobal(
  'fetch',
  vi.fn(() => new Promise<Response>(() => undefined))
)

const AddCronModal = (await import('./AddCronModal')).default

let root: Root | undefined
let host: HTMLDivElement | undefined

afterEach(async () => {
  if (root) await act(async () => root!.unmount())
  host?.remove()
  root = undefined
})

async function open(cron?: CronDto) {
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  await act(async () => root!.render(<AddCronModal cron={cron ?? null} onClose={() => undefined} />))
}

it('offers only the agents this person may edit', async () => {
  await open()
  const select = host!.querySelector<HTMLSelectElement>('select[aria-label="Agent"]')!
  expect([...select.options].map((o) => o.value)).toEqual(['acme-editor'])
  expect(select.value).toBe('acme-editor')
})

it('keeps an edited schedule on its own agent even when that agent is not one this person may edit', async () => {
  await open({
    id: 'cron-1',
    orgId: 'org-1',
    agentId: 'acme-chat',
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
  })
  const select = host!.querySelector<HTMLSelectElement>('select[aria-label="Agent"]')!
  expect([...select.options].map((o) => o.value)).toEqual(['acme-editor', 'acme-chat'])
  expect(select.value).toBe('acme-chat')
  expect(select.parentElement?.textContent).toContain('acme-chat')
})
