// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const mocks = vi.hoisted(() => ({
  agent: undefined as unknown,
  role: 'owner' as string,
  updateAgent: vi.fn(),
  useComputers: vi.fn(),
  fetchProviderKeys: vi.fn()
}))

vi.mock('next/link', () => ({
  default: ({ children, ...props }: { children: React.ReactNode; href: string }) => <a {...props}>{children}</a>
}))
vi.mock('@/lib/org-context', () => ({
  useOrgs: () => ({ activeOrg: { id: 'o1' }, myRole: mocks.role, orgPath: (p: string) => `/acme${p}` })
}))
vi.mock('@/lib/data-context', () => ({
  useConsoleData: () => ({ getAgent: () => mocks.agent, updateAgent: mocks.updateAgent })
}))
vi.mock('@/lib/computers', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/computers')>()),
  useComputers: mocks.useComputers
}))
vi.mock('@/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api')>()),
  fetchProviderKeys: mocks.fetchProviderKeys
}))

const { AgentMeetingsCard } = await import('./AgentMeetingsCard')

const setEnv = (env: Record<string, string>) => {
  ;(window as unknown as { __AC_ENV?: Record<string, string> }).__AC_ENV = env
}

let host: HTMLDivElement
let root: Root

async function render(canEdit = true) {
  await act(async () =>
    root.render(<AgentMeetingsCard agentId="a1" canEdit={canEdit} daemonFeatures={[]} pool={false} />)
  )
}

beforeEach(() => {
  setEnv({ MEETING_SERVICE: 'true' })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  mocks.agent = { id: 'a1', name: 'atlas', displayName: 'Atlas', meetings: null }
  mocks.role = 'owner'
  mocks.updateAgent.mockReset().mockResolvedValue(undefined)
  mocks.useComputers.mockReset().mockReturnValue({ data: [] })
  mocks.fetchProviderKeys.mockReset()
})

afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  document.body.innerHTML = ''
  setEnv({})
})

describe('AgentMeetingsCard with a meeting service (google-meeting-service.md §14)', () => {
  it('renders nothing: Google Meeting is an integration of the agent there, not a tool switch', async () => {
    mocks.agent = {
      id: 'a1',
      name: 'atlas',
      displayName: 'Atlas',
      meetings: { enabled: true, location: null, notes: true }
    }
    await render()
    expect(host.innerHTML).toBe('')
    expect(mocks.useComputers).not.toHaveBeenCalled()
    expect(mocks.fetchProviderKeys).not.toHaveBeenCalled()
  })
})
