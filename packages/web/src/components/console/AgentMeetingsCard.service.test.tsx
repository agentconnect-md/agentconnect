// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const mocks = vi.hoisted(() => ({
  agent: undefined as unknown,
  integration: undefined as unknown,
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
vi.mock('@/lib/meeting-integration', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/meeting-integration')>()),
  useMeetingIntegration: () => ({ data: mocks.integration })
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
const integration = (enabled: boolean) => ({
  enabled,
  enabledAt: null,
  enabledByUserId: null,
  noticeAcceptedAt: '2026-12-17T00:00:00.000Z',
  canEdit: true
})

let host: HTMLDivElement
let root: Root

async function render(canEdit = true) {
  await act(async () =>
    root.render(<AgentMeetingsCard agentId="a1" canEdit={canEdit} daemonFeatures={[]} pool={false} />)
  )
}

const toggle = () => host.querySelector<HTMLButtonElement>('button[role="switch"]')!
const dialog = () => document.querySelector('[role="dialog"]')

beforeEach(() => {
  setEnv({ MEETING_SERVICE: 'true' })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  mocks.agent = { id: 'a1', name: 'atlas', displayName: 'Atlas', meetings: null }
  mocks.integration = integration(true)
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
  it('asks for no place to join from and no OpenAI key, only the notice the first time', async () => {
    await render()
    expect(host.textContent).toContain('Google Meeting')
    expect(host.querySelector('[data-meeting-place]')).toBeNull()
    expect(mocks.useComputers).not.toHaveBeenCalled()
    expect(mocks.fetchProviderKeys).not.toHaveBeenCalled()
    expect(toggle().disabled).toBe(false)
    await act(async () => toggle().click())
    expect(mocks.updateAgent).not.toHaveBeenCalled()
    const text = dialog()?.textContent ?? ''
    expect(text).toContain('Before Atlas joins meetings')
    expect(text).toContain('records the audio')
    expect(text).toContain('You confirm this once for this agent.')
    const confirm = [...dialog()!.querySelectorAll('button')].find((b) => b.textContent === 'Turn on Google Meeting')!
    await act(async () => confirm.click())
    expect(mocks.updateAgent).toHaveBeenCalledWith('a1', {
      meetings: { enabled: true, location: null, notes: true },
      acknowledge: true
    })
    expect(dialog()).toBeNull()
  })

  it('cannot be turned on while the organization has it off, and says where to turn it on', async () => {
    mocks.integration = integration(false)
    await render()
    expect(toggle().disabled).toBe(true)
    const blocked = host.querySelector('[data-meetings-blocked="org-off"]')!
    expect(blocked.textContent).toContain('Google Meeting is off for your organization.')
    expect(blocked.querySelector('a')!.getAttribute('href')).toBe('/acme/integrations')
    mocks.role = 'collaborator'
    await render()
    expect(host.querySelector('[data-meetings-blocked="org-off"] a')).toBeNull()
    expect(host.textContent).toContain('An organization owner can turn it on in Integrations.')
  })

  it('can still be turned off while the organization has it off, clearing a stale location', async () => {
    mocks.integration = integration(false)
    mocks.agent = {
      id: 'a1',
      name: 'atlas',
      meetings: {
        enabled: true,
        location: { kind: 'computer', computerId: '00000000-0000-4000-8000-000000000001' },
        notes: true,
        acknowledged: { userId: 'u1', at: 'x' }
      }
    }
    await render()
    expect(host.textContent).toContain("so atlas can't join new meetings")
    expect(toggle().disabled).toBe(false)
    await act(async () => toggle().click())
    expect(mocks.updateAgent).toHaveBeenCalledWith('a1', { meetings: { enabled: false, location: null, notes: true } })
  })
})
