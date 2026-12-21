// @vitest-environment happy-dom
// The Google Meeting card on an agent (google-meeting-service.md §14): join mode, quick join and removal.
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Agent } from '@/lib/data'
import type { MeetingSessionStatus } from '@agentconnect.md/protocol'
import type { AgentMeetingIntegrationDto } from '@/lib/api'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const mocks = vi.hoisted(() => ({
  openPlayground: vi.fn(() => 'pg_a1_x'),
  pgSend: vi.fn(() => true),
  sessions: [] as Array<{ id: string; realSessionId?: string }>,
  put: vi.fn(),
  remove: vi.fn(async () => undefined),
  status: vi.fn(async (_sessionId: string): Promise<MeetingSessionStatus> => ({ meeting: null }))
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
  removeAgentMeetingIntegration: mocks.remove,
  fetchSessionMeeting: mocks.status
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

const joinButton = () => host.querySelector<HTMLButtonElement>('button[data-quick-join]')!

const submit = () =>
  act(async () => host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })))

beforeEach(() => {
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  changed = []
  for (const mock of [mocks.openPlayground, mocks.pgSend, mocks.put, mocks.remove, mocks.status]) mock.mockClear()
  mocks.sessions = []
  mocks.put.mockImplementation(async (_id: string, input: { joinMode: 'account' | 'anonymous' }) => ({
    integration: { ...integration, joinMode: input.joinMode }
  }))
})

afterEach(async () => {
  vi.useRealTimers()
  await act(async () => root.unmount())
  host.remove()
  document.body.innerHTML = ''
})

describe('AgentGoogleMeetingCard', () => {
  it("saves the agent's join mode and offers no join mode that is not built", async () => {
    await render()
    expect(mode('AgentConnect Google account').getAttribute('aria-checked')).toBe('true')
    expect(host.querySelectorAll('[role="radio"]')).toHaveLength(2)
    expect(host.textContent).not.toContain('Coming later')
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
    expect(host.querySelector('[role="status"]')!.textContent).toContain('Asking Atlas to join…')
    expect(joinButton().disabled).toBe(true)
    // A second Join while the first is under way starts nothing.
    await type('https://meet.google.com/xyz-abcd-efg')
    await submit()
    expect(mocks.openPlayground).toHaveBeenCalledTimes(1)
  })

  it("shows the bot's live join steps from the service, then why it failed, and frees the button", async () => {
    vi.useFakeTimers()
    mocks.sessions = [{ id: 'pg_a1_x', realSessionId: 'session-1' }]
    const meeting = (state: string, more: Record<string, string> = {}) =>
      ({
        meeting: {
          meetingId: '0b9f6c4e-8a52-4d0b-9f43-2b7f0e5d8a11',
          state,
          createdAt: '2026-12-21T02:00:00.000Z',
          ...more
        }
      }) as MeetingSessionStatus
    const answers = [
      { meeting: null },
      meeting('joining', { attempt: 'assigned' }),
      meeting('joining', { attempt: 'signing_in' }),
      meeting('joining', { attempt: 'joining' }),
      meeting('waiting', { attempt: 'waiting' }),
      meeting('failed', { reason: 'denied' })
    ]
    mocks.status.mockImplementation(async () => answers.shift() ?? { meeting: null })
    await render()
    await type('https://meet.google.com/abc-defg-hij')
    await submit()
    const seen: string[] = []
    for (let i = 0; i < 6; i++) {
      seen.push(host.querySelector('[role="status"]')!.textContent!.replace('Open the conversation', '').trim())
      if (i < 5) expect(joinButton().disabled).toBe(true)
      await act(async () => vi.advanceTimersByTimeAsync(2_000))
    }
    expect(mocks.status).toHaveBeenCalledWith('session-1')
    expect(seen).toEqual([
      'Asking Atlas to join…',
      'Opening the browser…',
      'Signing in…',
      'Opening the meeting…',
      'Waiting for the host to let Atlas in…',
      'Atlas could not join: the host did not let it in.'
    ])
    expect(host.querySelector('[role="status"]')!.getAttribute('data-quick-join-status')).toBe('failed')
    expect(joinButton().disabled).toBe(false)
    // A failed meeting is final: nothing is read after it.
    const reads = mocks.status.mock.calls.length
    await act(async () => vi.advanceTimersByTimeAsync(10_000))
    expect(mocks.status.mock.calls.length).toBe(reads)
  })

  it('frees Join after a few minutes when no durable session or meeting ever appears', async () => {
    vi.useFakeTimers()
    await render()
    await type('https://meet.google.com/abc-defg-hij')
    await submit()
    expect(joinButton().disabled).toBe(true)
    await act(async () => vi.advanceTimersByTimeAsync(3 * 60_000 + 1))
    expect(host.querySelector('[role="status"]')!.textContent).toContain('Atlas has not started joining yet.')
    expect(joinButton().disabled).toBe(false)
    expect(mocks.status).not.toHaveBeenCalled()
  })

  it('shows the bot in the meeting once admitted', async () => {
    mocks.sessions = [{ id: 'pg_a1_x', realSessionId: 'session-1' }]
    mocks.status.mockResolvedValue({
      meeting: {
        meetingId: '0b9f6c4e-8a52-4d0b-9f43-2b7f0e5d8a11',
        state: 'in_call',
        createdAt: '2026-12-21T02:00:00.000Z',
        admittedAt: '2026-12-21T02:01:00.000Z'
      }
    })
    await render()
    await type('https://meet.google.com/abc-defg-hij')
    await submit()
    expect(host.querySelector('[role="status"]')!.textContent).toContain('Atlas is in the meeting.')
    expect(joinButton().disabled).toBe(true)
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
