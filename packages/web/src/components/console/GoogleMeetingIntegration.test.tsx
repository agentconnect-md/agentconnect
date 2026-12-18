// @vitest-environment happy-dom
// The Google Meeting card on an agent (google-meeting-service.md §14): join mode, quick join and removal.
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Agent } from '@/lib/data'
import type { AgentMeetingIntegrationDto } from '@/lib/api'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const mocks = vi.hoisted(() => ({
  openPlayground: vi.fn(() => 'pg_a1_x'),
  pgSend: vi.fn(() => true),
  sessions: [] as Array<{ id: string; realSessionId?: string }>,
  put: vi.fn(),
  remove: vi.fn(async () => undefined)
}))

vi.mock('next/link', () => ({
  default: ({ children, ...props }: { children: React.ReactNode; href: string }) => <a {...props}>{children}</a>
}))
vi.mock('@/lib/org-context', () => ({ useOrgs: () => ({ orgPath: (p: string) => `/acme${p}` }) }))
vi.mock('@/components/console/PlaygroundProvider', () => ({
  usePlayground: () => ({
    openPlayground: mocks.openPlayground,
    pgSend: mocks.pgSend,
    pgSessionList: mocks.sessions
  })
}))
vi.mock('@/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api')>()),
  putAgentMeetingIntegration: mocks.put,
  removeAgentMeetingIntegration: mocks.remove
}))

const { AgentGoogleMeetingCard } = await import('./GoogleMeetingIntegration')

const integration = {
  joinMode: 'account' as const,
  noticeAcceptedAt: '2026-12-18T00:00:00.000Z',
  addedByUserId: 'u1',
  addedAt: '2026-12-18T00:00:00.000Z'
}
const agent = (canEdit = true) => ({ id: 'a1', name: 'atlas', displayName: 'Atlas', canEdit }) as unknown as Agent

let host: HTMLDivElement
let root: Root
let changed: AgentMeetingIntegrationDto[]

async function render(canEdit = true) {
  await act(async () =>
    root.render(
      <AgentGoogleMeetingCard
        agent={agent(canEdit)}
        integration={integration}
        mobile={false}
        onChanged={(next) => changed.push(next)}
      />
    )
  )
}

const mode = (label: string) =>
  [...host.querySelectorAll('[role="radio"]')].find((r) => r.textContent?.includes(label)) as HTMLElement

async function type(value: string) {
  const input = host.querySelector<HTMLInputElement>('form input')!
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
  await act(async () => {
    setter.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

const submit = () =>
  act(async () => host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })))

beforeEach(() => {
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  changed = []
  for (const mock of [mocks.openPlayground, mocks.pgSend, mocks.put, mocks.remove]) mock.mockClear()
  mocks.sessions = []
  mocks.put.mockImplementation(async (_id: string, input: { joinMode: 'account' | 'anonymous' }) => ({
    integration: { ...integration, joinMode: input.joinMode }
  }))
})

afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  document.body.innerHTML = ''
})

describe('AgentGoogleMeetingCard', () => {
  it("saves the agent's join mode and offers its own Google account only as coming later", async () => {
    await render()
    expect(mode('AgentConnect Google account').getAttribute('aria-checked')).toBe('true')
    expect(mode('Your own Google account').hasAttribute('disabled')).toBe(true)
    await act(async () => mode('Anonymous').click())
    expect(mocks.put).toHaveBeenCalledWith('a1', { joinMode: 'anonymous' })
    expect(changed.at(-1)?.integration?.joinMode).toBe('anonymous')
  })

  it('keeps the join mode read-only for someone who cannot edit the agent, and hides removal', async () => {
    await render(false)
    expect(mode('Anonymous').hasAttribute('disabled')).toBe(true)
    expect(host.querySelector('button[aria-label="Remove Google Meeting"]')).toBeNull()
    expect(host.textContent).toContain('Only editors of this agent can change this.')
  })

  it('refuses anything but a Google Meet link for a quick join', async () => {
    await render()
    await type('https://example.test/abc-defg-hij')
    await submit()
    expect(host.querySelector('form input')!.getAttribute('aria-invalid')).toBe('true')
    expect(mocks.openPlayground).not.toHaveBeenCalled()
  })

  it('starts a new conversation as the person, asks the agent to join, and links to it', async () => {
    await render()
    await type(' https://meet.google.com/abc-defg-hij?authuser=0 ')
    await submit()
    expect(mocks.openPlayground).toHaveBeenCalledWith(expect.objectContaining({ id: 'a1' }))
    expect(mocks.pgSend).toHaveBeenCalledWith(
      'pg_a1_x',
      'a1',
      'Join this Google Meet and take notes: https://meet.google.com/abc-defg-hij'
    )
    const link = host.querySelector<HTMLAnchorElement>('[role="status"] a')!
    expect(link.getAttribute('href')).toBe('/acme/sessions/pg_a1_x')
  })

  it('links to the durable session once the daemon has made it', async () => {
    mocks.sessions = [{ id: 'pg_a1_x', realSessionId: 'session-1' }]
    await render()
    await type('https://meet.google.com/abc-defg-hij')
    await submit()
    expect(host.querySelector('[role="status"] a')!.getAttribute('href')).toBe('/acme/sessions/session-1')
  })

  it('removes the integration after confirming', async () => {
    await render()
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Remove Google Meeting"]')!.click())
    const confirm = [...document.querySelectorAll('[role="dialog"] button')].find(
      (b) => b.textContent?.trim() === 'Remove'
    ) as HTMLButtonElement
    await act(async () => confirm.click())
    expect(mocks.remove).toHaveBeenCalledWith('a1')
    expect(changed.at(-1)).toEqual({ integration: null })
  })
})
