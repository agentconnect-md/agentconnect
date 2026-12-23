// @vitest-environment happy-dom
// The Google Meeting card on an agent (google-meeting-service.md §14): join mode, quick join, recent meetings and removal.
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Agent } from '@/lib/data'
import type { AgentMeeting, AgentMeetingIntegrationDto } from '@/lib/api'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const mocks = vi.hoisted(() => ({
  join: vi.fn(async (_agentId: string, _url: string): Promise<unknown> => undefined),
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
vi.mock('@/lib/data-context', () => ({ useConsoleData: () => ({ orgSetIds: new Set<string>() }) }))
vi.mock('@/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api')>()),
  putAgentMeetingIntegration: mocks.put,
  removeAgentMeetingIntegration: mocks.remove,
  fetchAgentMeetings: mocks.list,
  fetchSessionMeeting: mocks.own,
  leaveSessionMeeting: mocks.leave,
  joinAgentMeeting: mocks.join
}))

const { AgentGoogleMeetingCard, joinRefusalOf, meetingPhase } = await import('./GoogleMeetingIntegration')
const { ApiError } = await import('@/lib/api')

const integration = {
  joinMode: 'account' as const,
  noticeAcceptedAt: '2026-12-18T00:00:00.000Z',
  addedByUserId: 'u1',
  addedAt: '2026-12-18T00:00:00.000Z'
}
const agent = (canEdit = true, runtime = 'claude-acp') =>
  ({ id: 'a1', name: 'atlas', displayName: 'Atlas', canEdit, runtime }) as unknown as Agent

let host: HTMLDivElement
let root: Root
let changed: AgentMeetingIntegrationDto[]

async function render(canEdit = true, more: { spokenName?: string | null } = {}, runtime?: string) {
  await act(async () =>
    root.render(
      <AgentGoogleMeetingCard
        agent={agent(canEdit, runtime)}
        integration={{ ...integration, ...more }}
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

const MEETING_ID = '0b9f6c4e-8a52-4d0b-9f43-2b7f0e5d8a11'
const meeting = (state: AgentMeeting['state'], more: Partial<AgentMeeting> = {}): AgentMeeting => ({
  meetingId: MEETING_ID,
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
  for (const mock of [mocks.join, mocks.put, mocks.remove, mocks.list, mocks.own, mocks.leave]) mock.mockReset()
  mocks.leave.mockImplementation(async () => ({ state: 'in_call', reached: true }))
  mocks.join.mockImplementation(async () => ({ meetingId: MEETING_ID, sessionId: 'session-1', state: 'joining' }))
  mocks.remove.mockImplementation(async () => undefined)
  mocks.list.mockImplementation(async () => ({ meetings: [] }))
  mocks.own.mockImplementation(async () => ({ meeting: null }))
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

  it('saves the name people say in a call, says what is wrong with one, and clears it (§8.5)', async () => {
    await render(true, { spokenName: null })
    const form = host.querySelector<HTMLFormElement>('[data-spoken-name]')!
    const input = form.querySelector('input')!
    expect(input.labels![0]!.textContent).toBe('Name to say in a meeting')
    const set = (value: string) =>
      act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
        input.dispatchEvent(new Event('input', { bubbles: true }))
      })
    const save = () => act(async () => form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })))
    expect(form.querySelector('button')!.disabled).toBe(true)
    await set('N')
    await save()
    expect(input.getAttribute('aria-invalid')).toBe('true')
    expect(mocks.put).not.toHaveBeenCalled()
    await set(' Nova ')
    let resolve = (_: unknown): void => undefined
    mocks.put.mockReturnValueOnce(new Promise((done) => (resolve = done)))
    await save()
    expect(mocks.put).toHaveBeenLastCalledWith('a1', { spokenName: 'Nova' })
    expect(input.readOnly).toBe(true)
    await act(async () => resolve({ integration }))
    expect([input.readOnly, input.value]).toEqual([false, 'Nova'])
  })

  it('clears the name, and offers none where the runtime cannot answer or the server is older', async () => {
    await render(true, { spokenName: 'Nova' })
    const form = host.querySelector<HTMLFormElement>('[data-spoken-name]')!
    const input = form.querySelector('input')!
    expect(input.value).toBe('Nova')
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })))
    expect(mocks.put).toHaveBeenLastCalledWith('a1', { spokenName: null })
    await render(true, { spokenName: 'Nova' }, 'opencode')
    expect(host.querySelector('[data-spoken-name]')).toBeNull()
    await render(true)
    expect(host.querySelector('[data-spoken-name]')).toBeNull()
  })

  it('refuses anything but a Google Meet link for a quick join', async () => {
    await render()
    await type('https://example.test/abc-defg-hij')
    await submit()
    expect(host.querySelector('form input')!.getAttribute('aria-invalid')).toBe('true')
    expect(mocks.join).not.toHaveBeenCalled()
  })

  it('sends the bot at once, and a double click sends one', async () => {
    let answer: (value: unknown) => void = () => undefined
    mocks.join.mockImplementation(() => new Promise((resolve) => (answer = resolve)))
    await render()
    await type(' https://meet.google.com/abc-defg-hij?authuser=0 ')
    await submit()
    await submit()
    expect(mocks.join).toHaveBeenCalledTimes(1)
    expect(mocks.join).toHaveBeenCalledWith('a1', 'https://meet.google.com/abc-defg-hij')
    expect(joinButton().disabled).toBe(true)
    expect(joinButton().textContent).toContain('Joining…')
    await act(async () => answer({ meetingId: MEETING_ID, sessionId: 'session-1', state: 'joining' }))
    expect(host.querySelector<HTMLInputElement>('form input')!.value).toBe('')
    const status = host.querySelector('[role="status"]')!
    expect(status.textContent).toContain('Opening the meeting…')
    // Its conversation does not exist yet, so there is nothing to open.
    expect(status.querySelector('a')).toBeNull()
    expect(joinButton().disabled).toBe(false)
  })

  it("shows the bot's live join steps in its row, and its conversation only once the agent opened it", async () => {
    vi.useFakeTimers({ now: Date.parse('2026-12-21T02:00:00.000Z') })
    const pending = { canLeave: true, sessionPending: true }
    const answers = [
      [],
      [meeting('joining', { ...pending, attempt: 'assigned' })],
      [meeting('joining', { ...pending, attempt: 'signing_in', step: 'browser' })],
      [meeting('waiting', { ...pending, attempt: 'waiting' })],
      [meeting('in_call', { ...pending, admittedAt: '2026-12-21T02:00:06.000Z' })]
    ]
    const open = meeting('in_call', { canLeave: true, admittedAt: '2026-12-21T02:00:06.000Z' })
    mocks.list.mockImplementation(async () => ({ meetings: answers.shift() ?? [open] }))
    await render()
    await type('https://meet.google.com/abc-defg-hij')
    await submit()
    expect(host.querySelector('[role="status"]')).toBeNull()
    const seen = [rows()[0]!.textContent!.split(' · ')[0]!.trim()]
    expect(labels(await menuOf(rows()[0]!))).toEqual(['Open in Google Meet', 'End call'])
    await closeMenu()
    for (let i = 0; i < 3; i++) {
      await act(async () => vi.advanceTimersByTimeAsync(2_000))
      seen.push(rows()[0]!.textContent!.split(' · ')[0]!.trim())
    }
    expect(seen).toEqual([
      'abc-defg-hijStarting the notetaker…',
      'abc-defg-hijOpening the browser…',
      'abc-defg-hijWaiting to be let in…',
      'abc-defg-hijIn the meeting'
    ])
    expect(host.querySelector('[data-session-unopened]')).toBeNull()
    // Read quickly until the agent has opened it.
    await act(async () => vi.advanceTimersByTimeAsync(2_000))
    expect(labels(await menuOf(rows()[0]!))).toEqual(['Open the conversation', 'Open in Google Meet', 'End call'])
  })

  it('says the conversation waits for an agent that is away', async () => {
    mocks.list.mockResolvedValue({
      meetings: [
        meeting('in_call', { sessionPending: true, admittedAt: new Date(Date.now() - 60_000).toISOString() }),
        meeting('joining', { meetingId: 'm2', sessionId: 's2', sessionPending: true, attempt: 'waiting' })
      ]
    })
    await render()
    expect(rows()[0]!.textContent).toContain('The conversation will start once Atlas is back online')
    expect(rows()[1]!.querySelector('[data-session-unopened]')).toBeNull()
  })

  it('shows why a meeting is not transcribed', async () => {
    mocks.list.mockResolvedValue({
      meetings: [
        meeting('in_call', { transcriptIssue: 'out_of_credits' }),
        meeting('ended', { meetingId: 'm2', sessionId: 's2', reason: 'alone', transcriptIssue: 'failed' }),
        meeting('in_call', { meetingId: 'm3', sessionId: 's3' })
      ]
    })
    await render()
    expect(rows()[0]!.textContent).toContain('Not transcribed: your organization is out of credits')
    expect(rows()[1]!.textContent).toContain('Not transcribed: transcription failed')
    expect(rows()[2]!.querySelector('[data-transcript-issue]')).toBeNull()
  })

  it('shows why a join was refused, keeps the link, and clears the reason when it is edited', async () => {
    mocks.join.mockRejectedValueOnce(new ApiError('taken', 409, 'MEETING_ALREADY_JOINED'))
    await render()
    await type('https://meet.google.com/abc-defg-hij')
    await submit()
    const input = host.querySelector<HTMLInputElement>('form input')!
    expect(host.querySelector('form')!.textContent).toContain(
      "Your organization's notetaker is already in this meeting."
    )
    expect(input.value).toBe('https://meet.google.com/abc-defg-hij')
    expect(input.getAttribute('aria-invalid')).toBe('true')
    expect(joinButton().disabled).toBe(false)
    await type('https://meet.google.com/xyz-abcd-efg')
    expect(input.getAttribute('aria-invalid')).not.toBe('true')
  })

  it('names each refusal, and never says nothing was sent when that is not known', () => {
    const of = (status: number, code?: string, message = 'x', onCloud = false) =>
      joinRefusalOf(new ApiError(message, status, code), onCloud)
    expect(of(400, 'MEETING_LINK_INVALID')).toBe('invalidLink')
    expect(of(409, 'MEETING_INTEGRATION_MISSING')).toBe('notEnabled')
    expect(of(409, 'MEETING_BUSY')).toBe('busy')
    expect(of(409, 'MEETING_NO_ACCOUNT')).toBe('noAccount')
    expect(of(409, 'AGENT_PAUSED')).toBe('paused')
    expect(of(409, 'NO_DAEMON')).toBe('noDaemon')
    expect(of(409, 'DAEMON_FEATURE_MISSING')).toBe('outdated')
    expect(of(409, 'DAEMON_FEATURE_MISSING', 'x', true)).toBe('cloudOutdated')
    expect(of(402, 'ORG_SUSPENDED', '[ERR:out_of_credits] Add credits.')).toBe('noCredits')
    expect(of(402, 'ORG_SUSPENDED', 'suspended')).toBe('suspended')
    expect(of(503, 'ORG_STANDING_UNAVAILABLE')).toBe('standingUnknown')
    // A server from before this join has no such route.
    expect(of(404)).toBe('notFound')
    expect(of(503)).toBe('unanswered')
    expect(joinRefusalOf(new TypeError('network'), false)).toBe('unanswered')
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
    expect(dialog.textContent).toContain('The meeting will continue for everyone else.')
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

  it('says which try a join the service tried again is on, and how many a failed one made', async () => {
    mocks.list.mockResolvedValue({
      meetings: [
        meeting('joining', { attempt: 'signing_in', step: 'sign_in', tries: 2 }),
        meeting('failed', {
          meetingId: '00000000-0000-4000-8000-000000000002',
          reason: 'refused',
          tries: 3,
          endedAt: new Date().toISOString()
        }),
        meeting('failed', {
          meetingId: '00000000-0000-4000-8000-000000000003',
          reason: 'account_challenged',
          endedAt: new Date().toISOString()
        })
      ]
    })
    await render()
    expect(rows()[0]!.textContent).toContain('Retrying (attempt 2): Signing in…')
    expect(rows()[1]!.textContent).toContain('Failed: Google did not let the notetaker in after 3 attempts')
    expect(rows()[2]!.textContent).toContain('Failed: Google asked the notetaker account for verification')
    expect(rows()[2]!.textContent).not.toContain('attempts')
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
    const others = ['o1', 'o2', 'o3', 'o4', 'o5'].map((id) => meeting('in_call', { meetingId: id, sessionId: id }))
    const answers = [[], [meeting('joining', { attempt: 'signing_in' })]]
    mocks.list.mockImplementation(async () => ({ meetings: answers.shift() ?? others }))
    mocks.own.mockResolvedValue({ meeting: meeting('waiting', { attempt: 'waiting' }) })
    await render()
    await type('https://meet.google.com/abc-defg-hij')
    await submit()
    expect(rows()[0]!.textContent).toContain('Signing in…')
    expect(mocks.own).not.toHaveBeenCalled()
    await act(async () => vi.advanceTimersByTimeAsync(2_000))
    expect(mocks.own).toHaveBeenCalledWith('session-1')
    const status = host.querySelector('[role="status"]')!
    expect(status.textContent).toContain('Waiting to be let in…')
    expect(status.querySelector('a')!.getAttribute('href')).toBe('/acme/sessions/session-1')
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
