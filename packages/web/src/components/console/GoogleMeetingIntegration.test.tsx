// @vitest-environment happy-dom
// The Google Meeting card on an agent (google-meeting-service.md §14): join mode, quick join, recent meetings and removal.
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Agent } from '@/lib/data'
import type { AgentMeeting, AgentMeetingIntegrationDto } from '@/lib/api'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const mocks = vi.hoisted(() => ({
  openPlayground: vi.fn(() => 'pg_a1_x'),
  pgSend: vi.fn(() => true),
  sessions: [] as Array<{ id: string; realSessionId?: string }>,
  put: vi.fn(),
  remove: vi.fn(async () => undefined),
  list: vi.fn(async (_agentId: string): Promise<{ meetings: AgentMeeting[] }> => ({ meetings: [] })),
  own: vi.fn(async (_sessionId: string): Promise<{ meeting: AgentMeeting | null }> => ({ meeting: null }))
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
  fetchAgentMeetings: mocks.list,
  fetchSessionMeeting: mocks.own
}))

const { AgentGoogleMeetingCard, meetingPhase } = await import('./GoogleMeetingIntegration')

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

const meeting = (state: AgentMeeting['state'], more: Partial<AgentMeeting> = {}): AgentMeeting => ({
  meetingId: '0b9f6c4e-8a52-4d0b-9f43-2b7f0e5d8a11',
  sessionId: 'session-1',
  state,
  code: 'abc-defg-hij',
  createdAt: '2026-12-21T02:00:00.000Z',
  ...more
})
const rows = () => [...host.querySelectorAll<HTMLElement>('[data-recent-meeting]')]

const joinButton = () => host.querySelector<HTMLButtonElement>('button[data-quick-join]')!

const submit = () =>
  act(async () => host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })))

beforeEach(() => {
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  changed = []
  for (const mock of [mocks.openPlayground, mocks.pgSend, mocks.put, mocks.remove, mocks.list, mocks.own])
    mock.mockReset()
  mocks.openPlayground.mockImplementation(() => 'pg_a1_x')
  mocks.pgSend.mockImplementation(() => true)
  mocks.remove.mockImplementation(async () => undefined)
  mocks.list.mockImplementation(async () => ({ meetings: [] }))
  mocks.own.mockImplementation(async () => ({ meeting: null }))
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

  it("shows the bot's live join steps in its row once the meeting is listed, then why it failed, and frees the button", async () => {
    vi.useFakeTimers()
    mocks.sessions = [{ id: 'pg_a1_x', realSessionId: 'session-1' }]
    const answers = [
      [],
      [],
      [meeting('joining', { attempt: 'assigned' })],
      [meeting('joining', { attempt: 'signing_in', step: 'browser' })],
      [meeting('joining', { attempt: 'signing_in', step: 'sign_in' })],
      [meeting('joining', { attempt: 'joining', step: 'opening' })],
      [meeting('joining', { attempt: 'joining', step: 'prejoin' })],
      [meeting('waiting', { attempt: 'waiting' })],
      [meeting('failed', { reason: 'denied' })]
    ]
    mocks.list.mockImplementation(async () => ({
      meetings: answers.shift() ?? [meeting('failed', { reason: 'denied' })]
    }))
    await render()
    await type('https://meet.google.com/abc-defg-hij')
    await submit()
    expect(host.querySelector('[role="status"]')!.textContent).toContain('Asking Atlas to join…')
    const seen: string[] = []
    for (let i = 0; i < 7; i++) {
      await act(async () => vi.advanceTimersByTimeAsync(2_000))
      expect(host.querySelector('[role="status"]')).toBeNull()
      seen.push(rows()[0]!.textContent!.split(' · ')[0]!.trim())
      if (i < 6) expect(joinButton().disabled).toBe(true)
    }
    expect(mocks.list).toHaveBeenCalledWith('a1')
    expect(seen).toEqual([
      'abc-defg-hijAllocating a meeting pod…',
      'abc-defg-hijOpening the browser…',
      'abc-defg-hijSigning in…',
      'abc-defg-hijOpening the meeting…',
      'abc-defg-hijJoining…',
      'abc-defg-hijWaiting to be let in…',
      'abc-defg-hijFailed: the host did not let it in'
    ])
    expect(rows()[0]!.getAttribute('data-recent-meeting')).toBe('failed')
    expect(joinButton().disabled).toBe(false)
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
    expect(rows()).toHaveLength(0)
  })

  it('shows the bot in the meeting once admitted, and keeps Join busy', async () => {
    mocks.sessions = [{ id: 'pg_a1_x', realSessionId: 'session-1' }]
    await render()
    await type('https://meet.google.com/abc-defg-hij')
    mocks.list.mockResolvedValue({ meetings: [meeting('in_call', { admittedAt: '2026-12-21T02:01:00.000Z' })] })
    await submit()
    expect(rows()[0]!.textContent).toContain('In the meeting')
    expect(joinButton().disabled).toBe(true)
  })

  it("lists recent meetings by Meet's name or code, and links an ended one to its Meeting Notes once they exist", async () => {
    mocks.list.mockResolvedValue({
      meetings: [
        meeting('in_call', { meetingId: 'm1', sessionId: 's1', title: 'Weekly planning' }),
        meeting('ended', {
          meetingId: 'm2',
          sessionId: 's2',
          reason: 'alone',
          readyAt: '2026-12-21T01:40:00.000Z',
          readyDeliveredAt: '2026-12-21T01:40:01.000Z',
          notesArtifactId: 'a2'
        }),
        meeting('ended', { meetingId: 'm3', sessionId: 's3', readyAt: '2026-12-21T01:30:00.000Z' })
      ]
    })
    await render()
    const [live, ended, pending] = rows()
    expect(host.querySelector('[data-recent-meetings]')!.textContent).toContain('Recent meetings')
    expect(live!.textContent).toContain('Weekly planning')
    expect(live!.textContent).toContain('In the meeting')
    expect(live!.querySelector('a')!.textContent).toBe('Open the conversation')
    expect(ended!.textContent).toContain('abc-defg-hij')
    expect(ended!.textContent).toContain('Ended: everyone else had left')
    expect(ended!.querySelector('a')!.textContent).toBe('Meeting notes')
    expect(ended!.querySelector('a')!.getAttribute('href')).toBe('/acme/notes/a2')
    expect(pending!.querySelector('a')!.textContent).toBe('Open the conversation')
  })

  it("keeps a quick join's status from its own session once newer meetings push it out of the list", async () => {
    vi.useFakeTimers()
    mocks.sessions = [{ id: 'pg_a1_x', realSessionId: 'session-1' }]
    const others = ['o1', 'o2', 'o3', 'o4', 'o5'].map((id) => meeting('in_call', { meetingId: id, sessionId: id }))
    const answers = [[], [], [meeting('joining', { attempt: 'signing_in' })]]
    mocks.list.mockImplementation(async () => ({ meetings: answers.shift() ?? others }))
    mocks.own.mockResolvedValue({ meeting: meeting('waiting', { attempt: 'waiting' }) })
    await render()
    await type('https://meet.google.com/abc-defg-hij')
    await submit()
    await act(async () => vi.advanceTimersByTimeAsync(2_000))
    expect(rows()[0]!.textContent).toContain('Signing in…')
    expect(mocks.own).not.toHaveBeenCalled()
    await act(async () => vi.advanceTimersByTimeAsync(2_000))
    expect(mocks.own).toHaveBeenCalledWith('session-1')
    expect(host.querySelector('[role="status"]')!.textContent).toContain('Waiting to be let in…')
    await act(async () => vi.advanceTimersByTimeAsync(3 * 60_000))
    expect(joinButton().disabled).toBe(true)
  })

  it('names each join step from the attempt and its step, and the meeting state after admission', () => {
    expect(meetingPhase({ state: 'joining', attempt: 'assigned' })).toBe('allocating')
    expect(meetingPhase({ state: 'joining', attempt: 'joining', step: 'browser' })).toBe('browser')
    expect(meetingPhase({ state: 'joining', attempt: 'signing_in' })).toBe('signing_in')
    expect(meetingPhase({ state: 'joining', attempt: 'joining' })).toBe('opening')
    expect(meetingPhase({ state: 'joining', attempt: 'joining', step: 'prejoin' })).toBe('prejoin')
    expect(meetingPhase({ state: 'joining', attempt: 'waiting' })).toBe('waiting')
    expect(meetingPhase({ state: 'rejoining', attempt: 'signing_in' })).toBe('rejoining')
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
