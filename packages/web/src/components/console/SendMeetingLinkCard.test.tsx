// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Agent } from '@/lib/data'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const mocks = vi.hoisted(() => ({
  push: vi.fn(),
  openPlayground: vi.fn(() => 'pg_a1_x'),
  setPgInput: vi.fn(),
  writeComposerDraft: vi.fn(),
  integration: undefined as unknown
}))

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: mocks.push }) }))
vi.mock('@/lib/org-context', () => ({ useOrgs: () => ({ orgPath: (p: string) => `/acme${p}` }) }))
vi.mock('@/components/console/PlaygroundProvider', () => ({
  usePlayground: () => ({ openPlayground: mocks.openPlayground, setPgInput: mocks.setPgInput })
}))
vi.mock('@/lib/composer-draft', () => ({ writeComposerDraft: mocks.writeComposerDraft }))
vi.mock('@/lib/meeting-integration', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/meeting-integration')>()),
  useMeetingIntegration: () => ({ data: mocks.integration })
}))

const { SendMeetingLinkCard } = await import('./SendMeetingLinkCard')

const setEnv = (env: Record<string, string>) => {
  ;(window as unknown as { __AC_ENV?: Record<string, string> }).__AC_ENV = env
}
const agent = (meetings: Agent['meetings']) => ({ id: 'a1', name: 'atlas', meetings }) as unknown as Agent
const READY = { enabled: true, location: { kind: 'daemon' as const }, notes: true }

let host: HTMLDivElement
let root: Root

async function render(a: Agent) {
  await act(async () => root.render(<SendMeetingLinkCard agent={a} />))
}

async function type(value: string) {
  const input = host.querySelector<HTMLInputElement>('input')!
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
  await act(async () => {
    setter.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

const submit = () =>
  act(async () => host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })))

beforeEach(() => {
  setEnv({ FEATURE_FLAGS: 'meetings' })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  for (const mock of [mocks.push, mocks.openPlayground, mocks.setPgInput, mocks.writeComposerDraft]) mock.mockClear()
  mocks.integration = undefined
})

afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  setEnv({})
})

describe('SendMeetingLinkCard', () => {
  it('with a meeting service, shows while the agent and its organization have Google Meeting on, with no place needed', async () => {
    setEnv({ MEETING_SERVICE: 'true' })
    const on = { enabled: true, location: null, notes: true }
    mocks.integration = { enabled: false }
    await render(agent(on))
    expect(host.innerHTML).toBe('')
    mocks.integration = { enabled: true }
    await render(agent({ ...on, enabled: false }))
    expect(host.innerHTML).toBe('')
    await render(agent(on))
    expect(host.querySelector('[data-send-meeting-link]')).not.toBeNull()
  })

  it('shows only with the flag on and Meetings on with a place to join from', async () => {
    setEnv({})
    await render(agent(READY))
    expect(host.innerHTML).toBe('')
    setEnv({ FEATURE_FLAGS: 'meetings' })
    await render(agent({ ...READY, enabled: false }))
    expect(host.innerHTML).toBe('')
    await render(agent({ ...READY, location: null }))
    expect(host.innerHTML).toBe('')
    await render(agent(undefined))
    expect(host.innerHTML).toBe('')
    await render(agent(READY))
    expect(host.querySelector('[data-send-meeting-link]')).not.toBeNull()
    expect(host.querySelector('input')!.labels?.[0]?.textContent).toBe('Google Meet link for atlas')
  })

  it('refuses anything but a Google Meet link', async () => {
    await render(agent(READY))
    await type('https://zoom.example.test/j/123')
    await submit()
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('Only Google Meet links are supported')
    expect(mocks.openPlayground).not.toHaveBeenCalled()
    expect(mocks.push).not.toHaveBeenCalled()
  })

  it('opens a new conversation with the rebuilt link in its composer', async () => {
    await render(agent(READY))
    await type(' https://meet.google.com/ABC-defg-hij?authuser=0 ')
    await submit()
    const text = 'Join this meeting: https://meet.google.com/abc-defg-hij'
    expect(mocks.openPlayground).toHaveBeenCalledWith(expect.objectContaining({ id: 'a1' }))
    expect(mocks.setPgInput).toHaveBeenCalledWith('pg_a1_x', text)
    expect(mocks.writeComposerDraft).toHaveBeenCalledWith('pg_a1_x', text)
    expect(mocks.push).toHaveBeenCalledWith('/acme/sessions/pg_a1_x')
  })
})
