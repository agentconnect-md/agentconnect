// @vitest-environment happy-dom
// The Google Meeting card on an agent (google-meeting-service.md §14): the Join a meeting dialog, recent meetings and removal.
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Agent } from '@/lib/data'
import type { AgentMeeting, AgentMeetingIntegrationDto, AgentMeetingsDto } from '@/lib/api'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const mocks = vi.hoisted(() => ({
  join: vi.fn(async (_agentId: string, _input: { url: string; record: string }): Promise<unknown> => undefined),
  remove: vi.fn(async () => undefined),
  list: vi.fn(async (_agentId: string): Promise<AgentMeetingsDto> => ({ meetings: [] })),
  role: { value: 'owner' as string | null },
  leave: vi.fn(async (_sessionId: string, _meetingId: string): Promise<unknown> => ({
    state: 'in_call',
    reached: true
  })),
  turn: vi.fn(async (_sessionId: string, _meetingId: string, _what: string, on: boolean): Promise<{ on: boolean }> => ({
    on
  })),
  own: vi.fn(async (_sessionId: string): Promise<{ meeting: AgentMeeting | null }> => ({ meeting: null }))
}))

vi.mock('next/link', () => ({
  default: ({ children, ...props }: { children: React.ReactNode; href: string }) => <a {...props}>{children}</a>
}))
vi.mock('next/navigation', () => ({
  usePathname: () => '/acme/agents/a1',
  useSearchParams: () => new URLSearchParams('tab=integrations')
}))
vi.mock('@/lib/org-context', () => ({
  useOrgs: () => ({ orgPath: (p: string) => `/acme${p}`, myRole: mocks.role.value })
}))
vi.mock('@/lib/data-context', () => ({ useConsoleData: () => ({ orgSetIds: new Set<string>() }) }))
vi.mock('@/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api')>()),
  removeAgentMeetingIntegration: mocks.remove,
  fetchAgentMeetings: mocks.list,
  fetchSessionMeeting: mocks.own,
  leaveSessionMeeting: mocks.leave,
  setSessionMeetingSwitch: mocks.turn,
  joinAgentMeeting: mocks.join
}))

const { AgentGoogleMeetingCard, joinRefusalOf, meetingPhase } = await import('./GoogleMeetingIntegration')
const { ApiError } = await import('@/lib/api')

const agent = (canEdit = true) => ({ id: 'a1', name: 'atlas', displayName: 'Atlas', canEdit }) as unknown as Agent

let host: HTMLDivElement
let root: Root
let changed: AgentMeetingIntegrationDto[]

async function render(canEdit = true, included?: boolean) {
  await act(async () =>
    root.render(
      <AgentGoogleMeetingCard
        agent={agent(canEdit)}
        included={included}
        mobile={false}
        onChanged={(next) => changed.push(next)}
      />
    )
  )
}

async function type(value: string) {
  if (!dialog()) await open()
  const input = linkField()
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
const status = (row: HTMLElement) => row.querySelector('[data-recent-status]')!.textContent
const labels = (items: HTMLElement[]) => items.map((item) => item.textContent!.trim())
const closeMenu = () =>
  act(async () =>
    document
      .querySelector('[role="menu"]')!
      .dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
  )

const openButton = () => host.querySelector<HTMLButtonElement>('button[data-quick-join]')!
const dialog = () => document.querySelector<HTMLElement>('[data-join-meeting]')
const linkField = () => dialog()!.querySelector<HTMLInputElement>('form input')!
const joinButton = () => dialog()!.querySelector<HTMLButtonElement>('button[type="submit"]')!
const keep = (label: string) =>
  [...dialog()!.querySelectorAll<HTMLElement>('[role="radio"]')].find((r) => r.textContent?.includes(label))
const open = () => act(async () => openButton().click())

const submit = () =>
  act(async () =>
    dialog()!
      .querySelector('form')!
      .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  )

beforeEach(() => {
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  changed = []
  mocks.role.value = 'owner'
  for (const mock of [mocks.join, mocks.remove, mocks.list, mocks.own, mocks.leave, mocks.turn]) mock.mockReset()
  mocks.leave.mockImplementation(async () => ({ state: 'in_call', reached: true }))
  mocks.join.mockImplementation(async () => ({ meetingId: MEETING_ID, sessionId: 'session-1', state: 'joining' }))
  mocks.remove.mockImplementation(async () => undefined)
  mocks.list.mockImplementation(async () => ({ meetings: [] }))
  mocks.own.mockImplementation(async () => ({ meeting: null }))
})

afterEach(async () => {
  vi.useRealTimers()
  await act(async () => root.unmount())
  host.remove()
  document.body.innerHTML = ''
})

describe('AgentGoogleMeetingCard', () => {
  it('is only its header without meetings, and hides removal from someone who cannot edit the agent', async () => {
    await render()
    const card = host.querySelector('[data-google-meeting-card]')!
    expect(card.querySelector('[role="radio"]')).toBeNull()
    expect(card.lastElementChild!.childNodes).toHaveLength(0)
    expect(host.querySelector('button[aria-label="Remove Google Meeting"]')).not.toBeNull()
    await render(false)
    expect(host.querySelector('button[aria-label="Remove Google Meeting"]')).toBeNull()
  })

  it('asks how the notetaker joins for each meeting, and opens with the account again', async () => {
    await render()
    await type('https://meet.google.com/abc-defg-hij')
    const as = (label: string) =>
      [...dialog()!.querySelectorAll<HTMLElement>('[data-join-as] [role="radio"]')].find(
        (r) => r.textContent === label
      )!
    expect(as('AgentConnect account').getAttribute('aria-checked')).toBe('true')
    expect(dialog()!.textContent).not.toContain('Google may refuse guests')
    await act(async () => as('Anonymous').click())
    expect(dialog()!.textContent).toContain('Google may refuse guests')
    await submit()
    expect(mocks.join).toHaveBeenCalledWith('a1', {
      url: 'https://meet.google.com/abc-defg-hij',
      record: 'audio',
      joinMode: 'anonymous'
    })
    await open()
    expect(as('AgentConnect account').getAttribute('aria-checked')).toBe('true')
  })

  it('joins nothing new while the plan leaves meetings out, and still lists past meetings and can be removed', async () => {
    mocks.list.mockResolvedValue({ meetings: [meeting('ended')] })
    await render(true, false)
    expect(host.querySelector('[data-meeting-not-included]')!.textContent).toContain("can't join new meetings")
    expect(host.querySelector('[data-quick-join]')).toBeNull()
    expect(rows()).toHaveLength(1)
    expect(host.querySelector('button[aria-label="Remove Google Meeting"]')).not.toBeNull()
  })

  it('asks for the link and what to keep in a dialog, and refuses anything but a Google Meet link', async () => {
    mocks.list.mockResolvedValue({ meetings: [], transcribeOnly: true })
    await render()
    expect(host.querySelector('form')).toBeNull()
    await open()
    expect(dialog()!.textContent).toContain("Atlas's notetaker joins right away")
    expect(document.activeElement).toBe(linkField())
    expect(keep('Record audio')!.getAttribute('aria-checked')).toBe('true')
    await type('https://example.test/abc-defg-hij')
    await submit()
    expect(linkField().getAttribute('aria-invalid')).toBe('true')
    expect(dialog()!.textContent).toContain('Only Google Meet links are supported')
    expect(mocks.join).not.toHaveBeenCalled()
  })

  it('sends "Transcribe only" when it is chosen, marks its row, and starts from "Record audio" again', async () => {
    mocks.join.mockResolvedValue({ meetingId: MEETING_ID, sessionId: 'session-1', state: 'joining', record: 'none' })
    mocks.list.mockResolvedValue({ meetings: [meeting('joining', { record: 'none' })], transcribeOnly: true })
    await render()
    expect(rows()[0]!.textContent).toContain('Transcribe only')
    await type('https://meet.google.com/abc-defg-hij')
    await act(async () => keep('Transcribe only')!.click())
    await submit()
    expect(mocks.join).toHaveBeenCalledWith('a1', { url: 'https://meet.google.com/abc-defg-hij', record: 'none' })
    expect(dialog()).toBeNull()
    await open()
    expect(keep('Record audio')!.getAttribute('aria-checked')).toBe('true')
    expect(linkField().value).toBe('')
  })

  it('offers "Transcribe only" only for an agent that can do it', async () => {
    await render()
    await open()
    expect(keep('Record audio')).toBeDefined()
    expect(keep('Transcribe only')).toBeUndefined()
  })

  it('allows internal lookups only when it is ticked, for this meeting alone', async () => {
    const box = () => dialog()!.querySelector<HTMLInputElement>('[data-allow-lookups]')
    mocks.join.mockResolvedValue({ meetingId: MEETING_ID, sessionId: 'session-1', state: 'joining', record: 'audio' })
    mocks.list.mockResolvedValue({ meetings: [], lookups: true })
    await render()
    await type('https://meet.google.com/abc-defg-hij')
    expect(box()!.checked).toBe(false)
    expect(box()!.closest('label')!.textContent).toContain('Anyone in the call can ask, and everyone sees the answers.')
    await act(async () => box()!.click())
    await submit()
    const sent = { url: 'https://meet.google.com/abc-defg-hij', record: 'audio' }
    expect(mocks.join).toHaveBeenLastCalledWith('a1', { ...sent, allowLookups: true })
    await type('https://meet.google.com/abc-defg-hij')
    expect(box()!.checked).toBe(false)
    await submit()
    expect(mocks.join).toHaveBeenLastCalledWith('a1', sent)
  })

  it('offers no internal lookups for an agent that cannot do them', async () => {
    await render()
    await open()
    expect(dialog()!.querySelector('[data-allow-lookups]')).toBeNull()
    expect(dialog()!.querySelector('[data-hosted-by]')).toBeNull()
  })

  it('asks who hosts where the agent goes by it, in place of the internal lookups', async () => {
    const choice = () => dialog()!.querySelector<HTMLElement>('[data-hosted-by]')
    const pick = (label: string) =>
      act(async () =>
        [...choice()!.querySelectorAll<HTMLElement>('[role="radio"]')].find((r) => r.textContent === label)!.click()
      )
    mocks.join.mockResolvedValue({ meetingId: MEETING_ID, sessionId: 'session-1', state: 'joining', record: 'audio' })
    mocks.list.mockResolvedValue({ meetings: [], lookups: true, hosted: true })
    await render()
    await type('https://meet.google.com/abc-defg-hij')
    expect(dialog()!.querySelector('[data-allow-lookups]')).toBeNull()
    expect(choice()!.textContent).toContain('While a visitor is in the call')
    expect(dialog()!.textContent).toContain('Live notes will appear in a new conversation')
    await pick('Someone else')
    expect(choice()!.textContent).toContain('must approve every answer first')
    await submit()
    const sent = { url: 'https://meet.google.com/abc-defg-hij', record: 'audio' }
    expect(mocks.join).toHaveBeenLastCalledWith('a1', { ...sent, hosted: 'other' })
    // Each opening starts from the default.
    await type('https://meet.google.com/abc-defg-hij')
    await submit()
    expect(mocks.join).toHaveBeenLastCalledWith('a1', { ...sent, hosted: 'ours' })
  })

  it('offers shared screens between the two where a join may record them, and says when they are not recorded', async () => {
    mocks.list.mockResolvedValue({ meetings: [], transcribeOnly: true, screens: true })
    mocks.join.mockResolvedValueOnce({ meetingId: MEETING_ID, sessionId: 's', state: 'joining', record: 'audio' })
    await render()
    await type('https://meet.google.com/abc-defg-hij')
    const cards = [...dialog()!.querySelectorAll('[aria-label="What to keep"] [role="radio"]')].map(
      (c) => c.textContent
    )
    expect(cards[1]).toBe(
      'Record audio and shared screensAlso records shared screens. A camera feed may appear by mistake.'
    )
    expect(cards).toHaveLength(3)
    expect(dialog()!.textContent).toContain('Anyone in the call can change this during the meeting.')
    await act(async () => keep('shared screens')!.click())
    await submit()
    expect(mocks.join).toHaveBeenCalledWith('a1', { url: 'https://meet.google.com/abc-defg-hij', record: 'screen' })
    expect(dialog()!.querySelector('[data-join-refused="recordsNoScreens"]')!.textContent).toContain('not shared')
  })

  it('turns the recording of shared screens on and off from the row, for whoever may end the call', async () => {
    let screenOn = false
    let more: Partial<AgentMeeting> = { canLeave: true }
    mocks.list.mockImplementation(async () => ({ meetings: [meeting('in_call', { ...more, screenOn })] }))
    let answer: (value: { on: boolean }) => void = () => undefined
    mocks.turn.mockImplementation(() => new Promise((resolve) => (answer = resolve)))
    const pick = async (label: string) => {
      const item = (await menuOf(rows()[0]!)).find((entry) => entry.textContent!.trim() === label)!
      await act(async () => item.click())
    }
    await render()
    expect(rows()[0]!.textContent).not.toContain('shared screens')
    await pick('Record shared screens')
    expect(mocks.turn).toHaveBeenCalledWith('session-1', MEETING_ID, 'screen', true)
    expect(rows()[0]!.textContent).toContain('In the meeting · Starting shared screen recording…')
    screenOn = true
    await act(async () => answer({ on: true }))
    expect(rows()[0]!.textContent).toContain('In the meeting · Recording audio and shared screens')
    await pick('Stop recording shared screens')
    screenOn = false
    await act(async () => answer({ on: false }))
    expect(rows()[0]!.textContent).not.toContain('shared screens')
    // The bot could not post its line, so nothing turned.
    await pick('Record shared screens')
    await act(async () => answer({ on: false }))
    expect(rows()[0]!.querySelector('[role="alert"]')!.textContent).toContain("couldn't notify the call")
    more = {}
    await act(async () => root.unmount())
    root = createRoot(host)
    await render()
    expect(labels(await menuOf(rows()[0]!))).toEqual(['Open the conversation', 'Open in Google Meet'])
  })

  it('turns the recording of audio on and off from the row, also in a meeting that was to be transcribed only', async () => {
    const more: Partial<AgentMeeting> = { canLeave: true, record: 'none', audioOn: false }
    mocks.list.mockImplementation(async () => ({ meetings: [meeting('in_call', more)] }))
    mocks.turn.mockImplementation(async (_session, _meeting, _what, on) => ({ on: (more.audioOn = on) }))
    await render()
    expect(status(rows()[0]!)).toBe('In the meeting · Not recording')
    const items = await menuOf(rows()[0]!)
    expect(labels(items)).toEqual(['Open the conversation', 'Open in Google Meet', 'Record audio', 'End call'])
    await act(async () => items[2]!.click())
    expect(mocks.turn).toHaveBeenLastCalledWith('session-1', MEETING_ID, 'audio', true)
    expect(status(rows()[0]!)).toBe('In the meeting · Recording audio')
    await act(async () => (more.screenOn = true))
    await act(async () => (await menuOf(rows()[0]!))[2]!.click())
    expect(mocks.turn).toHaveBeenLastCalledWith('session-1', MEETING_ID, 'audio', false)
    expect(status(rows()[0]!)).toBe('In the meeting · Recording shared screens')
    expect(labels(await menuOf(rows()[0]!)).slice(2, 4)).toEqual(['Record audio', 'Stop recording shared screens'])
  })

  it.each([
    ['audio', 'Stop recording audio', 'Stopping audio recording…', { audioOn: false }, 'Not recording'],
    [
      'shared screens',
      'Record shared screens',
      'Starting shared screen recording…',
      { screenOn: true },
      'Recording audio and shared screens'
    ]
  ] as const)(
    'keeps saying that %s is on its way until the list has the new state, and stops when the request fails',
    async (_what, label, going, after, now) => {
      const before: Partial<AgentMeeting> = { canLeave: true, audioOn: true, screenOn: false }
      mocks.list.mockResolvedValue({ meetings: [meeting('in_call', before)] })
      const pick = async () => {
        const item = (await menuOf(rows()[0]!)).find((entry) => entry.textContent!.trim() === label)!
        await act(async () => item.click())
      }
      await render()
      mocks.turn.mockRejectedValueOnce(new Error('offline'))
      await pick()
      expect(status(rows()[0]!)).toBe('In the meeting · Recording audio')
      expect(rows()[0]!.querySelector('[role="alert"]')!.textContent).toContain('Could not reach')
      let list: (value: AgentMeetingsDto) => void = () => undefined
      mocks.list.mockImplementation(() => new Promise((resolve) => (list = resolve)))
      mocks.turn.mockImplementation(async (_session, _meeting, _switch, on) => ({ on }))
      await pick()
      expect(status(rows()[0]!)).toBe(`In the meeting · ${going}`)
      await act(async () => list({ meetings: [meeting('in_call', { ...before, ...after })] }))
      expect(status(rows()[0]!)).toBe(`In the meeting · ${now}`)
    }
  )

  it.each([
    ['only its transcript', { audioKept: false, screensKept: false }, true],
    ['its audio, turned on during the call', { record: 'none' as const, audioKept: true }, false],
    ['shared screens alone', { record: 'none' as const, audioKept: false, screensKept: true }, false],
    ['its transcript, by a service that says no more', { record: 'none' as const }, true]
  ])('says "Transcribe only" of a past meeting by what it kept: %s', async (_what, kept, only) => {
    const admittedAt = '2026-12-21T02:01:00.000Z'
    mocks.list.mockResolvedValue({ meetings: [meeting('ended', { admittedAt, ...kept })] })
    await render()
    expect(status(rows()[0]!)!.includes('Transcribe only')).toBe(only)
  })

  it('says so when the notetaker records audio after all, or when that is not known', async () => {
    mocks.list.mockResolvedValue({ meetings: [], transcribeOnly: true })
    mocks.join.mockResolvedValueOnce({ meetingId: MEETING_ID, sessionId: 's', state: 'joining', record: 'audio' })
    await render()
    await type('https://meet.google.com/abc-defg-hij')
    await act(async () => keep('Transcribe only')!.click())
    await submit()
    expect(dialog()!.querySelector('[data-join-refused="recordsAudio"]')!.textContent).toContain('recording')
    mocks.join.mockRejectedValueOnce(new ApiError('down', 503))
    await submit()
    expect(dialog()!.querySelector('[data-join-refused="unansweredNoAudio"]')!.textContent).toContain('unclear')
  })

  it('lets nobody join while the organization is out of credits, with the way on for an owner', async () => {
    mocks.list.mockResolvedValue({ meetings: [], outOfCredits: true })
    await render()
    expect(openButton().disabled).toBe(true)
    const notice = host.querySelector('[data-meeting-out-of-credits]')!
    expect(notice.textContent).toContain("Your organization is out of credits, so the notetaker can't join.")
    expect(notice.querySelector('a')!.getAttribute('href')).toBe(
      `/acme/billing?return=${encodeURIComponent('/acme/agents/a1?tab=integrations')}`
    )
  })

  it('asks anyone else to ask an owner, and copies the link to Billing', async () => {
    mocks.role.value = 'collaborator'
    mocks.list.mockResolvedValue({ meetings: [], outOfCredits: true })
    const writeText = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue()
    await render()
    const notice = host.querySelector('[data-meeting-out-of-credits]')!
    expect(notice.textContent).toContain('Ask an owner to add credits.')
    expect(notice.querySelector('a')).toBeNull()
    await act(async () => notice.querySelector('button')!.click())
    expect(writeText).toHaveBeenCalledWith(new URL('/acme/billing', window.location.origin).toString())
    writeText.mockRestore()
  })

  it('refuses in the same words when the credits run out while the dialog is open, and keeps what was entered', async () => {
    mocks.join.mockRejectedValueOnce(new ApiError('[ERR:out_of_credits] Add credits.', 402, 'ORG_SUSPENDED'))
    await render()
    expect(openButton().disabled).toBe(false)
    await type('https://meet.google.com/abc-defg-hij')
    await submit()
    expect(dialog()!.querySelector('[data-meeting-out-of-credits]')!.textContent).toContain('out of credits')
    expect(linkField().value).toBe('https://meet.google.com/abc-defg-hij')
  })

  it('sends the bot at once, and a double click sends one', async () => {
    let answer: (value: unknown) => void = () => undefined
    mocks.join.mockImplementation(() => new Promise((resolve) => (answer = resolve)))
    await render()
    await type(' https://meet.google.com/abc-defg-hij?authuser=0 ')
    await submit()
    await submit()
    expect(mocks.join).toHaveBeenCalledTimes(1)
    expect(mocks.join).toHaveBeenCalledWith('a1', { url: 'https://meet.google.com/abc-defg-hij', record: 'audio' })
    expect(joinButton().disabled).toBe(true)
    expect(joinButton().textContent).toContain('Joining…')
    await act(async () => answer({ meetingId: MEETING_ID, sessionId: 'session-1', state: 'joining' }))
    expect(dialog()).toBeNull()
    const status = host.querySelector('[role="status"]')!
    expect(status.textContent).toContain('Opening the meeting…')
    // Its conversation does not exist yet, so there is nothing to open.
    expect(status.querySelector('a')).toBeNull()
    expect(openButton().disabled).toBe(false)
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
    const seen = [status(rows()[0]!)]
    expect(labels(await menuOf(rows()[0]!))).toEqual(['Open in Google Meet', 'End call'])
    await closeMenu()
    for (let i = 0; i < 3; i++) {
      await act(async () => vi.advanceTimersByTimeAsync(2_000))
      seen.push(status(rows()[0]!))
    }
    expect(seen).toEqual([
      'Starting the notetaker…',
      'Opening the browser…',
      'Waiting to be let in…',
      'In the meeting · Recording audio'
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
    expect(dialog()!.querySelector('[role="alert"]')!.textContent).toBe(
      "Your organization's notetaker is already in this meeting."
    )
    expect(linkField().value).toBe('https://meet.google.com/abc-defg-hij')
    expect(joinButton().disabled).toBe(false)
    await type('https://meet.google.com/xyz-abcd-efg')
    expect(dialog()!.querySelector('[role="alert"]')).toBeNull()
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
    expect(of(409, 'MEETING_TRANSCRIBE_ONLY_UNAVAILABLE')).toBe('transcribeOnly')
    expect(of(409, 'MEETING_SCREENS_UNAVAILABLE')).toBe('screens')
    // A server from before this join has no such route.
    expect(of(404)).toBe('notFound')
    expect(of(503)).toBe('unanswered')
    expect(joinRefusalOf(new TypeError('network'), false)).toBe('unanswered')
  })

  it('lists recent meetings by name, linked to their notes, with who invited the bot, and a menu of what each allows', async () => {
    mocks.list.mockResolvedValue({
      meetings: [
        meeting('in_call', {
          meetingId: 'm1',
          sessionId: 's1',
          title: 'Weekly planning',
          invitedBy: 'Dana Example',
          canLeave: true,
          notesArtifactId: 'a1'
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
    expect(live!.textContent).toContain('In the meeting · Recording audio · Invited by Dana Example')
    const name = (row: HTMLElement) => row.querySelector('[data-recent-name]')!
    expect(name(live!).querySelector('a')!.getAttribute('href')).toBe('/acme/notes/a1')
    expect(live!.querySelectorAll('a')).toHaveLength(1)
    const liveMenu = await menuOf(live!)
    expect(labels(liveMenu)).toEqual(['Meeting notes', 'Open the conversation', 'Open in Google Meet', 'End call'])
    expect(liveMenu[0]!.getAttribute('href')).toBe('/acme/notes/a1')
    expect(liveMenu[1]!.getAttribute('href')).toBe('/acme/sessions/s1')
    expect(liveMenu[2]!.getAttribute('href')).toBe('https://meet.google.com/abc-defg-hij')
    expect(liveMenu[2]!.getAttribute('target')).toBe('_blank')
    await closeMenu()
    // Notes without a name yet are linked by the code; without notes there is nothing to link to.
    expect(name(ended!).textContent).toBe('Google Meet abc-defg-hij')
    expect(name(ended!).querySelector('a')!.getAttribute('href')).toBe('/acme/notes/a2')
    expect(name(pending!).textContent).toBe('Google Meet abc-defg-hij')
    expect(pending!.querySelector('a')).toBeNull()
    expect(ended!.textContent).toContain('Ended: everyone else left')
    expect(ended!.textContent).not.toContain('Invited by')
    const endedMenu = await menuOf(ended!)
    expect(labels(endedMenu)).toEqual(['Meeting notes', 'Open the conversation', 'Open in Google Meet'])
    expect(endedMenu[0]!.getAttribute('href')).toBe('/acme/notes/a2')
    await closeMenu()
    expect(labels(await menuOf(pending!))).toEqual(['Open the conversation', 'Open in Google Meet'])
  })

  it('follows the notes and their title while the card is open', async () => {
    vi.useFakeTimers()
    const name = () => rows()[0]!.querySelector('[data-recent-name]')!
    const shown = () => [name().textContent, name().querySelector('a')?.getAttribute('href')]
    const next = async (more: Partial<AgentMeeting>, state: AgentMeeting['state'] = 'in_call') => {
      mocks.list.mockResolvedValue({ meetings: [meeting(state, more)] })
      await act(async () => vi.advanceTimersByTimeAsync(10_000))
    }
    mocks.list.mockResolvedValue({ meetings: [meeting('in_call')] })
    await render()
    expect(shown()).toEqual(['Google Meet abc-defg-hij', undefined])
    await next({ notesArtifactId: 'a1' })
    expect(shown()).toEqual(['Google Meet abc-defg-hij', '/acme/notes/a1'])
    await next({ notesArtifactId: 'a1', title: 'Weekly planning' })
    expect(shown()).toEqual(['Weekly planning', '/acme/notes/a1'])
    await next({ notesArtifactId: 'a1', title: 'Weekly planning: launch' }, 'ended')
    expect(shown()).toEqual(['Weekly planning: launch', '/acme/notes/a1'])
    // The last turn may rename them after the call.
    mocks.list.mockResolvedValue({
      meetings: [meeting('ended', { notesArtifactId: 'a1', title: 'Launch on January 15' })]
    })
    await act(async () => vi.advanceTimersByTimeAsync(30_000))
    expect(shown()[0]).toBe('Launch on January 15')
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

  it('says that nobody let the bot in, and what to do, but keeps the words of a lost sign-in', async () => {
    const endedAt = new Date().toISOString()
    mocks.list.mockResolvedValue({
      meetings: [
        meeting('failed', { reason: 'waiting_timeout', tries: 2, endedAt }),
        meeting('failed', { meetingId: '00000000-0000-4000-8000-000000000002', reason: 'signed_out', endedAt })
      ]
    })
    await render()
    expect(rows()[0]!.textContent).toContain(
      'Failed: asked to join, but nobody let the notetaker in after 2 attempts. Invite it again or use Join.'
    )
    expect(rows()[1]!.textContent).toContain('Failed: Google sign-in lost and could not be renewed')
    expect(rows()[1]!.textContent).not.toContain('Invite it again')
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
    expect(changed.at(-1)).toEqual({ integration: null, included: true })
  })
})
