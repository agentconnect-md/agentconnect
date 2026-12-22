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
  leave: vi.fn(async (_sessionId: string, _meetingId: string): Promise<unknown> => ({
    state: 'in_call',
    reached: true
  })),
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
  fetchSessionMeeting: mocks.own,
  leaveSessionMeeting: mocks.leave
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
// The row menu portals to the body, so its items are read from the document.
async function menuOf(row: HTMLElement): Promise<HTMLElement[]> {
  await act(async () => row.querySelector<HTMLButtonElement>('button[data-recent-meeting-menu]')!.click())
  return [...document.querySelectorAll<HTMLElement>('[role="menu"] [role="menuitem"]')]
}
const labels = (items: HTMLElement[]) => items.map((item) => item.textContent!.trim())
const closeMenu = () =>
  act(async () =>
    document
      .querySelector('[role="menu"]')!
      .dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
  )

const joinButton = () => host.querySelector<HTMLButtonElement>('button[data-quick-join]')!

const submit = () =>
  act(async () => host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })))

beforeEach(() => {
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  changed = []
  for (const mock of [mocks.openPlayground, mocks.pgSend, mocks.put, mocks.remove, mocks.list, mocks.own, mocks.leave])
    mock.mockReset()
  mocks.leave.mockImplementation(async () => ({ state: 'in_call', reached: true }))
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
      'abc-defg-hijStarting the notetaker…',
      'abc-defg-hijOpening the browser…',
      'abc-defg-hijSigning in…',
      'abc-defg-hijOpening the meeting…',
      'abc-defg-hijJoining…',
      'abc-defg-hijWaiting to be let in…',
      'abc-defg-hijFailed: denied entry by the host'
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

  it("lists recent meetings by Meet's name or code, with who invited the bot, and a menu of what each allows", async () => {
    mocks.list.mockResolvedValue({
      meetings: [
        meeting('in_call', {
          meetingId: 'm1',
          sessionId: 's1',
          title: 'Weekly planning',
          invitedBy: 'Dana Example',
          canLeave: true
        }),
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
    expect(live!.textContent).toContain('In the meeting · Invited by Dana Example · ')
    expect(live!.querySelector('a')).toBeNull()
    const liveMenu = await menuOf(live!)
    expect(labels(liveMenu)).toEqual(['Open the conversation', 'Open in Google Meet', 'End call'])
    expect(liveMenu[0]!.getAttribute('href')).toBe('/acme/sessions/s1')
    expect(liveMenu[1]!.getAttribute('href')).toBe('https://meet.google.com/abc-defg-hij')
    expect(liveMenu[1]!.getAttribute('target')).toBe('_blank')
    await closeMenu()
    expect(ended!.textContent).toContain('abc-defg-hij')
    expect(ended!.textContent).toContain('Ended: everyone else left')
    expect(ended!.textContent).not.toContain('Invited by')
    const endedMenu = await menuOf(ended!)
    expect(labels(endedMenu)).toEqual(['Meeting notes', 'Open the conversation', 'Open in Google Meet'])
    expect(endedMenu[0]!.getAttribute('href')).toBe('/acme/notes/a2')
    await closeMenu()
    expect(labels(await menuOf(pending!))).toEqual(['Open the conversation', 'Open in Google Meet'])
  })

  it('offers End call while the bot is still joining only when the viewer may end it', async () => {
    mocks.list.mockResolvedValue({
      meetings: [
        meeting('joining', { meetingId: 'm1', sessionId: 's1', attempt: 'waiting', canLeave: true }),
        meeting('in_call', { meetingId: 'm2', sessionId: 's2' })
      ]
    })
    await render()
    const [joining, other] = rows()
    expect(labels(await menuOf(joining!))).toContain('End call')
    await closeMenu()
    expect(labels(await menuOf(other!))).not.toContain('End call')
  })

  it("ends the bot's call after confirming, shows it leaving until the list reports it over", async () => {
    vi.useFakeTimers()
    const live = meeting('in_call', { meetingId: 'm1', sessionId: 's1', canLeave: true })
    const over: AgentMeeting = { ...live, state: 'ended', reason: 'left', canLeave: undefined }
    let left = false
    mocks.list.mockImplementation(async () => ({ meetings: [left ? over : live] }))
    await render()
    const end = (await menuOf(rows()[0]!)).find((item) => item.textContent?.trim() === 'End call')!
    await act(async () => end.click())
    const dialog = document.querySelector('[role="dialog"]')!
    expect(dialog.textContent).toContain('The meeting goes on for everyone else.')
    expect(mocks.leave).not.toHaveBeenCalled()
    const confirm = [...dialog.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'End call')!
    await act(async () => confirm.click())
    expect(mocks.leave).toHaveBeenCalledWith('s1', 'm1')
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect(rows()[0]!.getAttribute('data-recent-meeting')).toBe('leaving')
    expect(rows()[0]!.textContent).toContain('Leaving…')
    expect(labels(await menuOf(rows()[0]!))).not.toContain('End call')
    await closeMenu()
    left = true
    await act(async () => vi.advanceTimersByTimeAsync(2_000))
    expect(rows()[0]!.getAttribute('data-recent-meeting')).toBe('ended')
    expect(rows()[0]!.textContent).toContain('Ended: asked to leave')
  })

  it('shows a bot stopped before it got in as ended, not failed, with no notes to open or wait for', async () => {
    vi.useFakeTimers()
    mocks.list.mockResolvedValue({
      meetings: [meeting('ended', { reason: 'left', endedAt: new Date().toISOString() })]
    })
    await render()
    expect(rows()[0]!.getAttribute('data-recent-meeting')).toBe('ended')
    expect(rows()[0]!.textContent).toContain('Ended: asked to leave')
    expect(labels(await menuOf(rows()[0]!))).toEqual(['Open the conversation', 'Open in Google Meet'])
    await closeMenu()
    // Never admitted, so no notes are due and the list idles.
    const reads = mocks.list.mock.calls.length
    await act(async () => vi.advanceTimersByTimeAsync(15_000))
    expect(mocks.list.mock.calls.length).toBe(reads)
  })

  it('keeps the confirmation open with an error when the service cannot be reached', async () => {
    mocks.list.mockResolvedValue({
      meetings: [meeting('in_call', { meetingId: 'm1', sessionId: 's1', canLeave: true })]
    })
    mocks.leave.mockRejectedValue(new Error('down'))
    await render()
    const end = (await menuOf(rows()[0]!)).find((item) => item.textContent?.trim() === 'End call')!
    await act(async () => end.click())
    const dialog = document.querySelector('[role="dialog"]')!
    await act(async () =>
      [...dialog.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'End call')!.click()
    )
    expect(document.querySelector('[role="dialog"]')!.textContent).toContain('Could not reach the meeting service.')
    expect(rows()[0]!.getAttribute('data-recent-meeting')).toBe('in_call')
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
