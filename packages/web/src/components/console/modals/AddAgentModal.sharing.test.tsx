// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  createAgent: vi.fn(async (_input: Record<string, unknown>) => 'agent-new'),
  saveAgentSharing: vi.fn(async (_id: string, _body: Record<string, unknown>) => undefined),
  daemon: {
    daemonId: 'd1',
    pool: false,
    memberSetId: null,
    name: 'edge-1',
    status: 'online',
    caps: { platforms: [], runtimes: ['claude'], acp: true, features: [], strategies: { host: { available: true } } },
    runtimeModels: [{ runtime: 'claude', version: '2.0.0', models: ['model-host'] }],
    mcpServers: []
  }
}))

vi.mock('@/lib/org-context', () => ({
  useOrgs: () => ({
    activeOrg: { id: 'org-1', name: 'Example Org', defaultAgentVisibility: 'all' },
    orgPath: (p: string) => `/example${p}`
  })
}))
vi.mock('@/lib/use-daemon-detail', () => ({ useDaemonDetail: (row: unknown) => row }))
vi.mock('@/lib/profile', () => ({ useProfile: () => ({ me: { id: 'user-1' } }) }))
vi.mock('@/lib/data-context', () => ({
  useConsoleData: () => ({
    serviceAccounts: [],
    createAgent: mocks.createAgent,
    saveAgentSharing: mocks.saveAgentSharing,
    daemons: [mocks.daemon],
    agents: [],
    members: [],
    memberSets: [],
    orgSetIds: new Set<string>()
  })
}))

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
// The form's background lookups stay pending; nothing here depends on them.
vi.stubGlobal(
  'fetch',
  vi.fn(() => new Promise<Response>(() => undefined))
)

const AddAgentModal = (await import('./AddAgentModal')).default

let root: Root | undefined
let host: HTMLDivElement | undefined

afterEach(async () => {
  if (root) await act(async () => root!.unmount())
  host?.remove()
  root = undefined
  mocks.createAgent.mockClear()
  mocks.saveAgentSharing.mockReset()
})

async function open() {
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  await act(async () => root!.render(<AddAgentModal onClose={() => undefined} />))
  const name = host.querySelector<HTMLInputElement>('input.inp.mn')!
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
  await act(async () => {
    setter?.call(name, 'example-agent')
    name.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

const block = () => host!.querySelector('[data-agent-sharing-fields]')!
const create = () => [...host!.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === 'Create')!
const frame = () => act(async () => new Promise((resolve) => requestAnimationFrame(() => resolve(undefined))))

it('draws the sharing controls inline in one bordered block, with no Copy link', async () => {
  await open()
  expect(block().className).toContain('border-(--border-default)')
  expect(block().textContent).toContain('People with access')
  expect(block().textContent).toContain('Organization owners')
  expect(block().querySelector('[data-share-menu="access"]')?.textContent).toBe('Everyone in Example Org')
  expect(block().querySelector('[data-share-menu="chat"]')?.textContent).toBe('Everyone in the conversation')
  expect(host!.textContent).not.toContain('Copy link')
})

it('creates the agent and saves nothing more while In chat keeps its default', async () => {
  await open()
  await act(async () => create().click())
  await vi.waitFor(() => expect(mocks.createAgent).toHaveBeenCalled())
  expect(mocks.createAgent.mock.calls[0]![0]).not.toHaveProperty('chatAccess')
  expect(mocks.saveAgentSharing).not.toHaveBeenCalled()
})

it('creates the agent, then sends In chat through the sharing endpoint', async () => {
  await open()
  await act(async () => block().querySelector<HTMLButtonElement>('[data-share-menu="chat"]')!.click())
  await frame()
  await act(async () => document.querySelector<HTMLButtonElement>('[data-share-choice="restricted"]')!.click())
  expect(mocks.saveAgentSharing).not.toHaveBeenCalled()
  await act(async () => create().click())
  await vi.waitFor(() => expect(mocks.saveAgentSharing).toHaveBeenCalled())
  expect(mocks.saveAgentSharing).toHaveBeenCalledWith('agent-new', {
    visibility: 'org',
    sharedWith: [],
    chatAccess: 'restricted'
  })
})

it('keeps the created agent when In chat is refused, and retries only that on Create', async () => {
  mocks.saveAgentSharing.mockRejectedValueOnce(new Error('In chat restriction is not available for this agent yet.'))
  await open()
  await act(async () => block().querySelector<HTMLButtonElement>('[data-share-menu="chat"]')!.click())
  await frame()
  await act(async () => document.querySelector<HTMLButtonElement>('[data-share-choice="restricted"]')!.click())
  await act(async () => create().click())
  await vi.waitFor(() =>
    expect(host!.textContent).toContain('In chat restriction is not available for this agent yet.')
  )
  await act(async () => create().click())
  await vi.waitFor(() => expect(mocks.saveAgentSharing).toHaveBeenCalledTimes(2))
  expect(mocks.createAgent).toHaveBeenCalledTimes(1)
})
