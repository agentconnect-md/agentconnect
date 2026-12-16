// @vitest-environment happy-dom
// A schedule runs as its agent, so the picker offers only the agents this person may edit.
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'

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

it('offers only the agents this person may edit', async () => {
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  await act(async () => root!.render(<AddCronModal onClose={() => undefined} />))
  const select = host.querySelector<HTMLSelectElement>('select[aria-label="Agent"]')!
  expect([...select.options].map((o) => o.value)).toEqual(['acme-editor'])
  expect(select.value).toBe('acme-editor')
})
