// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MEETING_JOIN_FEATURE } from '@agentconnect.md/protocol/meetings'
import { ApiError } from '@/lib/api'
import { computerFixture } from '@/lib/computer-fixtures'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const COMPUTER = '00000000-0000-4000-8000-0000000000c1'

const mocks = vi.hoisted(() => ({
  agent: undefined as unknown,
  computers: [] as unknown[],
  keys: undefined as unknown,
  useSWR: vi.fn(),
  fetchProviderKeys: vi.fn(),
  updateAgent: vi.fn()
}))

vi.mock('next/link', () => ({
  default: ({ children, ...props }: { children: React.ReactNode; href: string }) => <a {...props}>{children}</a>
}))
vi.mock('swr', () => ({
  default: (key: unknown, fetcher: unknown) => {
    mocks.useSWR(key, fetcher)
    return { data: mocks.keys }
  }
}))
vi.mock('@/lib/org-context', () => ({
  useOrgs: () => ({ activeOrg: { id: 'o1' }, orgPath: (p: string) => `/acme${p}` })
}))
vi.mock('@/lib/data-context', () => ({
  useConsoleData: () => ({ getAgent: () => mocks.agent, updateAgent: mocks.updateAgent })
}))
vi.mock('@/lib/computers', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/computers')>()),
  useComputers: () => ({ data: mocks.computers })
}))
vi.mock('@/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api')>()),
  fetchProviderKeys: mocks.fetchProviderKeys
}))

const { AgentMeetingsCard } = await import('./AgentMeetingsCard')

const setEnv = (env: Record<string, string>) => {
  ;(window as unknown as { __AC_ENV?: Record<string, string> }).__AC_ENV = env
}
const ON = { FEATURE_FLAGS: 'meetings', ARTIFACTS_CONTENT_DOMAIN: 'artifacts.example.test' }
const openaiKey = (configured: boolean) => [
  { provider: 'anthropic', configured: true },
  { provider: 'openai', configured }
]

let host: HTMLDivElement
let root: Root

async function render(props: { daemonFeatures?: string[]; pool?: boolean; canEdit?: boolean } = {}) {
  await act(async () =>
    root.render(
      <AgentMeetingsCard
        agentId="a1"
        canEdit={props.canEdit ?? true}
        daemonFeatures={props.daemonFeatures ?? []}
        pool={props.pool ?? false}
      />
    )
  )
}

const toggle = () => host.querySelector<HTMLButtonElement>('button[role="switch"]')!
const dialog = () => document.querySelector('[role="dialog"]')
const place = (key: string) => host.querySelector<HTMLButtonElement>(`[data-meeting-place="${key}"]`)!

beforeEach(() => {
  setEnv(ON)
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  mocks.agent = { id: 'a1', name: 'atlas', displayName: 'Atlas', meetings: null }
  mocks.computers = []
  mocks.keys = openaiKey(true)
  mocks.useSWR.mockClear()
  mocks.fetchProviderKeys.mockReset()
  mocks.updateAgent.mockReset().mockResolvedValue(undefined)
})

afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  document.body.innerHTML = ''
  setEnv({})
})

describe('AgentMeetingsCard', () => {
  it('renders and reads nothing with the meetings flag off', async () => {
    setEnv({ ARTIFACTS_CONTENT_DOMAIN: 'artifacts.example.test' })
    await render()
    expect(host.innerHTML).toBe('')
    expect(mocks.useSWR).not.toHaveBeenCalled()
    expect(mocks.fetchProviderKeys).not.toHaveBeenCalled()
  })

  it('asks for the one-time notice the first time, then sends the acknowledgement with the setting', async () => {
    await render()
    expect(toggle().disabled).toBe(false)
    await act(async () => toggle().click())
    expect(mocks.updateAgent).not.toHaveBeenCalled()
    const text = dialog()?.textContent ?? ''
    expect(text).toContain('Atlas joins Google Meet calls as an automated guest')
    expect(text).toContain('transcribed')
    expect(text).toContain("Organization owners can read every meeting's notes and transcript")
    expect(text).toContain("other agents' sessions on that computer")
    expect(text).toContain("Google Meet's terms")
    const confirm = [...dialog()!.querySelectorAll('button')].find((b) => b.textContent === 'Turn on Meetings')!
    await act(async () => confirm.click())
    expect(mocks.updateAgent).toHaveBeenCalledWith('a1', {
      meetings: { enabled: true, location: null, notes: true },
      acknowledge: true
    })
    expect(dialog()).toBeNull()
  })

  it('turns on without the notice once someone has confirmed it', async () => {
    mocks.agent = {
      id: 'a1',
      name: 'atlas',
      meetings: {
        enabled: false,
        location: { kind: 'daemon' },
        notes: true,
        displayName: 'Scribe',
        acknowledged: { userId: 'u1', at: '2026-12-15T00:00:00.000Z' }
      }
    }
    await render()
    await act(async () => toggle().click())
    expect(dialog()).toBeNull()
    expect(mocks.updateAgent).toHaveBeenCalledWith('a1', {
      meetings: { enabled: true, location: { kind: 'daemon' }, notes: true, displayName: 'Scribe' }
    })
  })

  it('opens the notice when the save says it is still needed, and names a deployment without meetings', async () => {
    mocks.agent = {
      id: 'a1',
      name: 'atlas',
      meetings: { enabled: false, location: null, notes: true, acknowledged: { userId: 'u1', at: 'x' } }
    }
    mocks.updateAgent.mockRejectedValueOnce(new ApiError('notice', 409, 'MEETINGS_NOTICE_REQUIRED'))
    await render()
    await act(async () => toggle().click())
    expect(dialog()?.textContent).toContain('Before atlas joins meetings')
    await act(async () =>
      [...dialog()!.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === 'Cancel')!.click()
    )
    mocks.updateAgent.mockRejectedValueOnce(new ApiError('off', 409, 'MEETINGS_NOT_ENABLED'))
    await act(async () => toggle().click())
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("Meetings aren't available on this deployment.")
  })

  it('keeps the switch off without an OpenAI key and links to Provider keys', async () => {
    mocks.keys = openaiKey(false)
    await render()
    expect(toggle().disabled).toBe(true)
    const blocked = host.querySelector('[data-meetings-blocked="no-key"]')!
    expect(blocked.textContent).toContain('OpenAI key')
    expect(blocked.querySelector('a')!.getAttribute('href')).toBe('/acme/daemons#provider-keys')
  })

  it('keeps the switch off without an artifact store, or where the deployment serves no meetings', async () => {
    setEnv({ FEATURE_FLAGS: 'meetings' })
    await render()
    expect(toggle().disabled).toBe(true)
    expect(host.querySelector('[data-meetings-blocked="no-artifacts"]')).not.toBeNull()
    setEnv(ON)
    mocks.agent = { id: 'a1', name: 'atlas' }
    await render()
    expect(toggle().disabled).toBe(true)
    expect(host.querySelector('[data-meetings-blocked="not-served"]')).not.toBeNull()
  })

  it('still turns off when what turning it on needs is gone', async () => {
    mocks.keys = openaiKey(false)
    mocks.agent = {
      id: 'a1',
      name: 'atlas',
      meetings: { enabled: true, location: null, notes: true, acknowledged: { userId: 'u1', at: 'x' } }
    }
    await render()
    expect(toggle().disabled).toBe(false)
    await act(async () => toggle().click())
    expect(mocks.updateAgent).toHaveBeenCalledWith('a1', { meetings: { enabled: false, location: null, notes: true } })
  })

  it('offers the daemon and the agent’s computers, each disabled with why', async () => {
    const granted = { agentAccess: { mode: 'selected' as const, agents: ['a1'] } }
    mocks.computers = [
      computerFixture({ id: COMPUTER, ...granted, capabilities: { ...computerFixture().capabilities, meeting: true } }),
      computerFixture({ id: 'mac', name: 'mac-mini', os: 'macos', ...granted }),
      computerFixture({ id: 'old', name: 'old-box', ...granted })
    ]
    mocks.agent = {
      id: 'a1',
      name: 'atlas',
      meetings: { enabled: true, location: null, notes: true, acknowledged: { userId: 'u1', at: 'x' } }
    }
    await render({ daemonFeatures: [] })
    expect(place('daemon').disabled).toBe(true)
    expect(place('daemon').textContent).toContain('Needs a Linux daemon with Chrome, Xvfb and an audio server.')
    expect(place('mac').disabled).toBe(true)
    expect(place('mac').textContent).toContain('Joins meetings on Linux only.')
    expect(place('old').disabled).toBe(true)
    expect(place('old').textContent).toContain('Update this computer to join meetings')
    expect(place(COMPUTER).disabled).toBe(false)
    expect(host.textContent).toContain("It can't join a meeting until you do.")

    await act(async () => place(COMPUTER).click())
    expect(mocks.updateAgent).toHaveBeenCalledWith('a1', {
      meetings: { enabled: true, location: { kind: 'computer', computerId: COMPUTER }, notes: true }
    })
  })

  it('offers the daemon when it reports the join, and says Cloud joins from a computer', async () => {
    mocks.agent = {
      id: 'a1',
      name: 'atlas',
      meetings: { enabled: true, location: null, notes: true, acknowledged: { userId: 'u1', at: 'x' } }
    }
    await render({ daemonFeatures: [MEETING_JOIN_FEATURE] })
    expect(place('daemon').disabled).toBe(false)
    await render({ daemonFeatures: [MEETING_JOIN_FEATURE], pool: true })
    expect(place('daemon').disabled).toBe(true)
    expect(place('daemon').textContent).toContain('Cloud agents join from a computer.')
  })

  it('warns that a picked computer with its shell on exposes a live meeting', async () => {
    const capabilities = { ...computerFixture().capabilities, meeting: true }
    const granted = { agentAccess: { mode: 'selected' as const, agents: ['a1'] } }
    mocks.computers = [
      computerFixture({ id: COMPUTER, ...granted, capabilities, policy: { ...computerFixture().policy, shell: 'on' } })
    ]
    mocks.agent = {
      id: 'a1',
      name: 'atlas',
      meetings: {
        enabled: true,
        location: { kind: 'computer', computerId: COMPUTER },
        notes: true,
        acknowledged: { userId: 'u1', at: 'x' }
      }
    }
    await render()
    const warning = host.querySelector('[data-meetings-exposure]')!
    expect(warning.getAttribute('data-meetings-exposure')).toBe('shell')
    expect(warning.textContent).toContain("Other agents' sessions on this computer")
  })

  it('saves a one-line display name of up to 64 characters', async () => {
    mocks.agent = {
      id: 'a1',
      name: 'atlas',
      meetings: { enabled: true, location: { kind: 'daemon' }, notes: true, acknowledged: { userId: 'u1', at: 'x' } }
    }
    await render({ daemonFeatures: [MEETING_JOIN_FEATURE] })
    const input = host.querySelector<HTMLInputElement>('[data-meetings-settings] input')!
    expect(input.labels?.[0]?.textContent).toBe('Name in the meeting')
    expect(input.maxLength).toBe(64)
    expect(input.placeholder).toBe('atlas')
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
    await act(async () => {
      setter.call(input, '  Scribe ')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const save = [...host.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === 'Save')!
    await act(async () => save.click())
    expect(mocks.updateAgent).toHaveBeenCalledWith('a1', {
      meetings: { enabled: true, location: { kind: 'daemon' }, notes: true, displayName: 'Scribe' }
    })
  })

  it('writes notes after each meeting by default, and saves turning that off with the setting', async () => {
    mocks.agent = {
      id: 'a1',
      name: 'atlas',
      meetings: { enabled: true, location: { kind: 'daemon' }, acknowledged: { userId: 'u1', at: 'x' } }
    }
    await render({ daemonFeatures: [MEETING_JOIN_FEATURE] })
    const row = host.querySelector('[data-meetings-notes]')!
    expect(row.getAttribute('data-meetings-notes')).toBe('on')
    const notes = row.querySelector<HTMLButtonElement>('button[role="switch"]')!
    expect(notes.getAttribute('aria-label')).toBe('Write notes in Notes after each meeting')
    expect(notes.getAttribute('aria-checked')).toBe('true')
    await act(async () => notes.click())
    expect(mocks.updateAgent).toHaveBeenCalledWith('a1', {
      meetings: { enabled: true, location: { kind: 'daemon' }, notes: false }
    })
  })

  it('shows the Notes switch read only to someone who cannot edit the agent', async () => {
    mocks.agent = {
      id: 'a1',
      name: 'atlas',
      meetings: { enabled: true, location: { kind: 'daemon' }, notes: false, acknowledged: { userId: 'u1', at: 'x' } }
    }
    await render({ daemonFeatures: [MEETING_JOIN_FEATURE], canEdit: false })
    const notes = host.querySelector<HTMLButtonElement>('[data-meetings-notes="off"] button[role="switch"]')!
    expect(notes.disabled).toBe(true)
  })
})
