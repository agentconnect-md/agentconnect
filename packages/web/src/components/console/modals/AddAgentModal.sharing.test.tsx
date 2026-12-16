// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  createAgent: vi.fn(async (_input: Record<string, unknown>): Promise<string> => 'agent-new'),
  onClose: vi.fn(),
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
    members: [
      {
        userId: 'u-ana',
        email: 'ana@example.test',
        name: 'Ana',
        picture: null,
        role: 'collaborator',
        isCurrentUser: false,
        joinedAt: '2026-01-01T00:00:00Z'
      }
    ],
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
const { ApiError } = await import('@/lib/api')

let root: Root | undefined
let host: HTMLDivElement | undefined

afterEach(async () => {
  if (root) await act(async () => root!.unmount())
  host?.remove()
  root = undefined
  mocks.createAgent.mockClear()
  mocks.saveAgentSharing.mockReset()
  mocks.onClose.mockReset()
})

async function open() {
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  await act(async () => root!.render(<AddAgentModal onClose={mocks.onClose} />))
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

const pickOnlyPeopleWithAccess = async () => {
  await act(async () => block().querySelector<HTMLButtonElement>('[data-share-menu="chat"]')!.click())
  await frame()
  await act(async () => document.querySelector<HTMLButtonElement>('[data-share-choice="restricted"]')!.click())
}

it('leaves In chat out of the create body while it keeps its default', async () => {
  await open()
  await act(async () => create().click())
  await vi.waitFor(() => expect(mocks.onClose).toHaveBeenCalled())
  expect(mocks.createAgent.mock.calls[0]![0]).not.toHaveProperty('chatAccess')
  expect(mocks.createAgent.mock.calls[0]![0]).toMatchObject({ chatOnly: [], orgAccess: 'edit' })
  expect(mocks.saveAgentSharing).not.toHaveBeenCalled()
})

it('creates the agent with the roles picked for a person and for everyone in the organization', async () => {
  await open()
  const field = block().querySelector<HTMLInputElement>('input[role="combobox"]')!
  await act(async () => field.focus())
  await act(async () =>
    field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
  )
  expect(block().querySelector('[data-share-person="u-ana"] [data-share-menu="role"]')?.textContent).toBe('Can edit')
  await act(async () =>
    block().querySelector<HTMLButtonElement>('[data-share-person="u-ana"] [data-share-menu="role"]')!.click()
  )
  await frame()
  await act(async () => document.querySelector<HTMLButtonElement>('[data-share-choice="chat"]')!.click())
  await act(async () => block().querySelector<HTMLButtonElement>('[data-share-menu="org-role"]')!.click())
  await frame()
  await act(async () => document.querySelector<HTMLButtonElement>('[data-share-choice="chat"]')!.click())
  expect(mocks.saveAgentSharing).not.toHaveBeenCalled()
  await act(async () => create().click())
  await vi.waitFor(() => expect(mocks.onClose).toHaveBeenCalled())
  expect(mocks.createAgent.mock.calls[0]![0]).toMatchObject({
    visibility: 'org',
    sharedWith: ['u-ana'],
    chatOnly: ['u-ana'],
    orgAccess: 'chat'
  })
})

it('sends In chat in the create body, with no second call', async () => {
  await open()
  await pickOnlyPeopleWithAccess()
  await act(async () => create().click())
  await vi.waitFor(() => expect(mocks.onClose).toHaveBeenCalled())
  expect(mocks.createAgent).toHaveBeenCalledOnce()
  expect(mocks.createAgent.mock.calls[0]![0]).toMatchObject({ chatAccess: 'restricted' })
  expect(mocks.saveAgentSharing).not.toHaveBeenCalled()
})

it('shows a 409 refusal of In chat on create and keeps the form as it was', async () => {
  const message = 'Upgrade the daemons that run this agent before limiting chat to people with access.'
  mocks.createAgent.mockRejectedValueOnce(
    new ApiError(
      'upgrade the serving daemons before limiting chat to people with access',
      409,
      'CHAT_ACCESS_UNSUPPORTED'
    )
  )
  await open()
  await pickOnlyPeopleWithAccess()
  await act(async () => create().click())
  await vi.waitFor(() => expect(host!.textContent).toContain(message))
  expect(mocks.onClose).not.toHaveBeenCalled()
  expect(mocks.saveAgentSharing).not.toHaveBeenCalled()
  expect(block().querySelector('[data-share-menu="chat"]')?.textContent).toBe('Only people with access')
  expect(host!.querySelector<HTMLInputElement>('input.inp.mn')!.value).toBe('example-agent')
  // Create again sends the whole form again.
  await act(async () => create().click())
  await vi.waitFor(() => expect(mocks.onClose).toHaveBeenCalled())
  expect(mocks.createAgent).toHaveBeenCalledTimes(2)
  expect(mocks.createAgent.mock.calls[1]![0]).toMatchObject({ name: 'example-agent', chatAccess: 'restricted' })
})
