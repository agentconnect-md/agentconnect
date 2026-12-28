// @vitest-environment happy-dom
// Joins at a later time on the Google Meeting card (google-meeting-service.md §14.1): the dialog's Later, Upcoming, and what was not sent.
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Agent } from '@/lib/data'
import type {
  AgentMeeting,
  AgentMeetingsDto,
  MeetingScheduleDto,
  MeetingScheduleInput,
  MeetingSchedulesDto
} from '@/lib/api'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const mocks = vi.hoisted(() => ({
  join: vi.fn(async (): Promise<unknown> => ({ sessionId: 's', state: 'joining' })),
  meetings: vi.fn(async (): Promise<AgentMeetingsDto> => ({ meetings: [] })),
  schedules: vi.fn(async (): Promise<MeetingSchedulesDto> => ({ schedules: [] })),
  create: vi.fn(async (_agentId: string, _input: MeetingScheduleInput): Promise<unknown> => ({})),
  update: vi.fn(async (_agentId: string, _id: string, _input: unknown): Promise<unknown> => ({})),
  skip: vi.fn(async (_agentId: string, _id: string, _nextAt: string): Promise<unknown> => ({})),
  remove: vi.fn(async (_agentId: string, _id: string): Promise<void> => undefined)
}))

vi.mock('next/link', () => ({
  default: ({ children, ...props }: { children: React.ReactNode; href: string }) => <a {...props}>{children}</a>
}))
vi.mock('next/navigation', () => ({ usePathname: () => '/', useSearchParams: () => new URLSearchParams() }))
vi.mock('@/lib/org-context', () => ({ useOrgs: () => ({ orgPath: (p: string) => `/acme${p}`, myRole: 'owner' }) }))
vi.mock('@/lib/data-context', () => ({ useConsoleData: () => ({ orgSetIds: new Set<string>() }) }))
vi.mock('@/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api')>()),
  fetchAgentMeetings: mocks.meetings,
  joinAgentMeeting: mocks.join,
  fetchMeetingSchedules: mocks.schedules,
  createMeetingSchedule: mocks.create,
  updateMeetingSchedule: mocks.update,
  skipMeetingOccurrence: mocks.skip,
  deleteMeetingSchedule: mocks.remove
}))

const { AgentGoogleMeetingCard, scheduleRefusalOf } = await import('./GoogleMeetingIntegration')
const { ApiError } = await import('@/lib/api')

const LINK = 'https://meet.google.com/abc-defg-hij'
// A Tuesday; the page's zone in tests is UTC.
const NOW = Date.parse('2027-01-05T08:20:00Z')
const weekly: MeetingScheduleDto = {
  id: 'weekly',
  code: 'abc-defg-hij',
  record: 'none',
  joinMode: 'anonymous',
  hosted: 'other',
  timezone: 'UTC',
  date: '2027-01-12',
  time: '10:00',
  repeat: 'weekly',
  nextAt: '2027-01-12T10:00:00.000Z',
  scheduledBy: 'Lena Example',
  canEdit: true
}
const once: MeetingScheduleDto = {
  ...weekly,
  id: 'once',
  code: 'xyz-abcd-efg',
  date: '2027-01-06',
  time: '09:00',
  timezone: 'America/New_York',
  repeat: 'none',
  nextAt: '2027-01-06T14:00:00.000Z',
  canEdit: undefined
}

let host: HTMLDivElement
let root: Root

const settle = () => act(async () => void (await vi.advanceTimersByTimeAsync(0)))
async function render() {
  await act(async () =>
    root.render(
      <AgentGoogleMeetingCard
        agent={{ id: 'a1', name: 'atlas', displayName: 'Atlas', canEdit: true } as unknown as Agent}
        mobile={false}
        onChanged={() => undefined}
      />
    )
  )
  await settle()
}
const dialog = () => document.querySelector<HTMLElement>('[data-join-meeting]')
const field = (label: string) =>
  [...dialog()!.querySelectorAll<HTMLInputElement | HTMLSelectElement>('input, select')].find(
    (input) => input.labels?.[0]?.textContent === label
  )!
const fill = (label: string, value: string) =>
  act(async () => {
    const input = field(label)
    const proto = input instanceof HTMLSelectElement ? HTMLSelectElement : HTMLInputElement
    Object.getOwnPropertyDescriptor(proto.prototype, 'value')!.set!.call(input, value)
    input.dispatchEvent(new Event(input instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }))
  })
const press = (scope: ParentNode, label: string) =>
  act(async () =>
    [...scope.querySelectorAll<HTMLElement>('button, [role="radio"], [role="menuitem"]')]
      .find((item) => item.textContent?.trim() === label)!
      .click()
  )
const submitButton = () => dialog()!.querySelector<HTMLButtonElement>('button[type="submit"]')!
const submit = async () => {
  await act(async () =>
    dialog()!
      .querySelector('form')!
      .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  )
  await settle()
}
const later = async () => {
  await act(async () => host.querySelector<HTMLButtonElement>('[data-quick-join]')!.click())
  await fill('Meeting link', LINK)
  await press(dialog()!, 'Later')
}
const sentence = () => dialog()!.querySelector('[data-meeting-when-text]')?.textContent
const upcoming = () => [...host.querySelectorAll<HTMLElement>('[data-upcoming-meeting]')]
const menuOf = async (row: HTMLElement) => {
  await act(async () => row.querySelector<HTMLButtonElement>('[data-meeting-menu]')!.click())
  return [...document.querySelectorAll<HTMLElement>('[role="menu"] [role="menuitem"]')].map((i) =>
    i.textContent!.trim()
  )
}
const pick = (label: string) => press(document.querySelector('[role="menu"]')!, label)

beforeEach(() => {
  vi.useFakeTimers({ now: NOW })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  for (const mock of Object.values(mocks)) mock.mockClear()
  mocks.meetings.mockResolvedValue({ meetings: [], hosted: true, transcribeOnly: true })
  mocks.schedules.mockResolvedValue({ schedules: [] })
  mocks.create.mockResolvedValue({})
  mocks.update.mockResolvedValue({})
  mocks.skip.mockResolvedValue({})
  mocks.remove.mockResolvedValue(undefined)
})
afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  document.body.innerHTML = ''
  vi.useRealTimers()
})

describe('joining later', () => {
  it('goes now unless Later is chosen, which offers the next full hour and says when it goes', async () => {
    await render()
    await later()
    expect(dialog()!.textContent).toContain("Atlas's notetaker joins one minute before the start")
    expect(submitButton().textContent).toBe('Schedule')
    expect([field('Date').value, field('Starts at').value, field('Repeat').value]).toEqual([
      '2027-01-05',
      '09:00',
      'none'
    ])
    expect(sentence()).toContain('Tue, Jan 5 at 9:00 AM.')
    await press(dialog()!, 'Now')
    expect(dialog()!.querySelector('[data-meeting-when]')).toBeNull()
    expect(submitButton().textContent).toBe('Join')
    await submit()
    expect(mocks.join).toHaveBeenCalledTimes(1)
    expect(mocks.create).not.toHaveBeenCalled()
    await act(async () => host.querySelector<HTMLButtonElement>('[data-quick-join]')!.click())
    expect(dialog()!.querySelector('[data-meeting-when]')).toBeNull()
  })

  it('words each repetition by the weekday of the date, and schedules with every setting', async () => {
    await render()
    await later()
    await fill('Date', '2027-01-07')
    expect([...field('Repeat').querySelectorAll('option')].map((o) => o.textContent)).toEqual([
      'Does not repeat',
      'Every day',
      'Every weekday (Monday to Friday)',
      'Every week on Thursday',
      'Every 2 weeks on Thursday'
    ])
    await fill('Repeat', 'biweekly')
    expect(sentence()).toContain('Thu, Jan 7 at 9:00 AM, then every 2 weeks on Thursday.')
    await fill('Date', '2027-01-09')
    await fill('Repeat', 'weekdays')
    expect(sentence()).toContain('Mon, Jan 11 at 9:00 AM, then every weekday.')
    await press(dialog()!, 'Anonymous')
    await press(dialog()!, 'Someone else')
    mocks.schedules.mockResolvedValue({ schedules: [weekly] })
    await submit()
    expect(mocks.create).toHaveBeenCalledWith('a1', {
      url: LINK,
      record: 'audio',
      joinMode: 'anonymous',
      hosted: 'other',
      timezone: 'UTC',
      date: '2027-01-09',
      time: '09:00',
      repeat: 'weekdays'
    })
    expect(mocks.join).not.toHaveBeenCalled()
    expect(dialog()).toBeNull()
    expect(upcoming()).toHaveLength(1)
  })

  it('refuses a start in the past at the field, and one that is not whole', async () => {
    await render()
    await later()
    await fill('Starts at', '08:00')
    await submit()
    expect(field('Starts at').getAttribute('aria-invalid')).toBe('true')
    expect(dialog()!.textContent).toContain('Choose a time in the future.')
    expect(dialog()!.querySelector('[data-join-refused]')).toBeNull()
    await fill('Starts at', '10:00')
    expect(field('Starts at').getAttribute('aria-invalid')).toBeNull()
    await fill('Date', '')
    expect(sentence()).toBeUndefined()
    await submit()
    expect(mocks.create).not.toHaveBeenCalled()
  })

  it('keeps what was entered when it is refused, and says why', async () => {
    await render()
    await later()
    mocks.create.mockRejectedValue(new ApiError('Not Found', 404))
    await submit()
    expect(dialog()!.textContent).toContain("Scheduling isn't available right now")
    expect(field('Meeting link').value).toBe(LINK)
    const of = (status: number, code?: string, editing = false) =>
      scheduleRefusalOf(new ApiError('no', status, code), editing)
    expect(of(400, 'MEETING_TIME_PAST')).toBe('past')
    expect(of(409, 'MEETING_SCHEDULES_FULL')).toBe('full')
    expect(of(409, 'MEETING_INTEGRATION_MISSING')).toBe('notEnabled')
    expect(of(403, 'FEATURE_NOT_INCLUDED')).toBe('notIncluded')
    expect(of(404, undefined, true)).toBe('gone')
    expect(of(500)).toBe('unsaved')
    expect(scheduleRefusalOf(new Error('network'), false)).toBe('unsaved')
  })
})

describe('Upcoming', () => {
  it('is hidden without scheduled joins, also on a Control Plane that has none', async () => {
    mocks.schedules.mockRejectedValue(new ApiError('Not Found', 404))
    await render()
    expect(host.querySelector('[data-upcoming-meetings]')).toBeNull()
  })

  it('lists each with its next start, its repetition, its own clock where that differs, and who scheduled it', async () => {
    mocks.schedules.mockResolvedValue({ schedules: [once, weekly] })
    await render()
    const [first, second] = upcoming()
    expect(first!.textContent).toContain('Google Meet xyz-abcd-efg')
    expect(first!.querySelector('time')!.textContent).toBe('Wed, Jan 6, 2:00 PM')
    expect(first!.querySelector('[data-upcoming-details]')!.textContent).toBe(
      '9:00 AM, Eastern Time · Scheduled by Lena Example'
    )
    expect(first!.querySelector('[data-meeting-menu]')).toBeNull()
    expect(second!.querySelector('[data-upcoming-details]')!.textContent).toBe(
      'Every week on Tuesday · Scheduled by Lena Example'
    )
    expect(await menuOf(second!)).toEqual(['Edit', 'Skip Jan 12', 'Delete'])
  })

  it('lists the invited meetings among them by next start, with who invited the agent and no menu', async () => {
    const planning = { id: 'e1', startsAt: '2027-01-07T09:00:00.000Z', repeats: true, title: 'Weekly planning' }
    mocks.schedules.mockResolvedValue({
      schedules: [once, weekly],
      invited: [
        { ...planning, invitedBy: 'Mika Example' },
        { id: 'e2', startsAt: '2027-02-01T09:00:00.000Z', repeats: false }
      ]
    })
    await render()
    const rows = [...host.querySelectorAll<HTMLElement>('[data-upcoming-meetings] li')]
    expect(rows.map((row) => row.querySelector('[data-meeting-name]')!.textContent)).toEqual([
      'Google Meet xyz-abcd-efg',
      'Weekly planning',
      'Google Meet abc-defg-hij',
      'Google Meet'
    ])
    expect(rows[1]!.querySelector('time')!.textContent).toBe('Thu, Jan 7, 9:00 AM')
    expect(rows[1]!.querySelector('[data-upcoming-details]')!.textContent).toBe(
      'From a calendar invite · Repeats · Invited by Mika Example'
    )
    expect(rows[3]!.querySelector('[data-upcoming-details]')!.textContent).toBe('From a calendar invite')
    expect([1, 3].map((i) => rows[i]!.querySelector('[data-meeting-menu]'))).toEqual([null, null])
  })

  it('says that invited meetings are not shown while the agent is offline', async () => {
    mocks.schedules.mockResolvedValue({ schedules: [], invited: [], invitedUnread: true })
    await render()
    expect(host.querySelector('[data-upcoming-meetings]')!.textContent).toBe(
      "UpcomingAtlas is offline, so meetings from calendar invites aren't shown."
    )
    mocks.schedules.mockResolvedValue({ schedules: [], invited: [] })
    await act(async () => void (await vi.advanceTimersByTimeAsync(30_000)))
    expect(host.querySelector('[data-upcoming-meetings]')).toBeNull()
  })

  it('edits in the same dialog, filled in, in the zone of the schedule', async () => {
    mocks.schedules.mockResolvedValue({ schedules: [{ ...once, canEdit: true }] })
    // The agent is away, so it cannot say that it goes by who hosts.
    mocks.meetings.mockResolvedValue({ meetings: [] })
    await render()
    expect(await menuOf(upcoming()[0]!)).toEqual(['Edit', 'Delete'])
    await pick('Edit')
    expect(dialog()!.textContent).toContain('Edit scheduled meeting')
    expect(dialog()!.querySelector('[aria-label="When"]')).toBeNull()
    expect(field('Meeting link').value).toBe('https://meet.google.com/xyz-abcd-efg')
    expect([field('Date').value, field('Starts at').value]).toEqual(['2027-01-06', '09:00'])
    expect(sentence()).toBe('Wed, Jan 6 at 9:00 AM. Eastern Time.')
    expect(submitButton().textContent).toBe('Save')
    await fill('Starts at', '11:30')
    await submit()
    expect(mocks.update).toHaveBeenCalledWith('a1', 'once', {
      url: 'https://meet.google.com/xyz-abcd-efg',
      record: 'none',
      joinMode: 'anonymous',
      hosted: 'other',
      timezone: 'America/New_York',
      date: '2027-01-06',
      time: '11:30',
      repeat: 'none',
      nextAt: once.nextAt
    })
    expect(dialog()).toBeNull()
  })

  it('moves on to the next start when the one it was opened with is over, and refuses a past one that was typed', async () => {
    mocks.schedules.mockResolvedValue({ schedules: [weekly] })
    await render()
    await menuOf(upcoming()[0]!)
    await pick('Edit')
    vi.setSystemTime(Date.parse(weekly.nextAt) + 60_000)
    mocks.update.mockRejectedValue(new ApiError('past', 400, 'MEETING_TIME_PAST'))
    await submit()
    expect(dialog()!.textContent).toContain('Choose a time in the future.')
    const next = { ...weekly, date: '2027-01-19', nextAt: '2027-01-19T10:00:00.000Z' }
    mocks.schedules.mockResolvedValue({ schedules: [next] })
    await submit()
    expect(dialog()!.textContent).toContain('This meeting started while you were editing')
    expect(field('Date').value).toBe('2027-01-19')
    await fill('Date', '2027-01-05')
    await submit()
    expect(mocks.update).toHaveBeenCalledTimes(2)
    expect(dialog()!.textContent).toContain('Choose a time in the future.')
  })

  it('shows the schedule as it is now when its meeting started during the edit, and says when it is gone', async () => {
    mocks.schedules.mockResolvedValue({ schedules: [weekly] })
    await render()
    await menuOf(upcoming()[0]!)
    await pick('Edit')
    await fill('Starts at', '11:30')
    const next = { ...weekly, date: '2027-01-19', nextAt: '2027-01-19T10:00:00.000Z' }
    mocks.schedules.mockResolvedValue({ schedules: [next] })
    mocks.update.mockRejectedValue(new ApiError('passed', 409, 'MEETING_OCCURRENCE_PASSED'))
    await submit()
    expect(dialog()!.textContent).toContain('This meeting started while you were editing')
    expect([field('Date').value, field('Starts at').value]).toEqual(['2027-01-19', '10:00'])
    mocks.schedules.mockResolvedValue({ schedules: [] })
    await submit()
    expect(mocks.update).toHaveBeenLastCalledWith('a1', 'weekly', expect.objectContaining({ nextAt: next.nextAt }))
    expect(dialog()!.textContent).toContain('This scheduled meeting no longer exists.')
    expect(submitButton().disabled).toBe(true)
  })

  it('skips the next one, and says when it had started', async () => {
    mocks.schedules.mockResolvedValue({ schedules: [weekly] })
    await render()
    await menuOf(upcoming()[0]!)
    mocks.schedules.mockResolvedValue({ schedules: [{ ...weekly, nextAt: '2027-01-19T10:00:00.000Z' }] })
    await pick('Skip Jan 12')
    await settle()
    expect(mocks.skip).toHaveBeenCalledWith('a1', 'weekly', weekly.nextAt)
    expect(upcoming()[0]!.querySelector('time')!.textContent).toBe('Tue, Jan 19, 10:00 AM')
    mocks.skip.mockRejectedValue(new ApiError('passed', 409, 'MEETING_OCCURRENCE_PASSED'))
    await menuOf(upcoming()[0]!)
    await pick('Skip Jan 19')
    await settle()
    expect(host.querySelector('[role="alert"]')!.textContent).toBe('That meeting has already started.')
  })

  it('deletes after asking, also one that is gone already', async () => {
    mocks.schedules.mockResolvedValue({ schedules: [weekly] })
    await render()
    await menuOf(upcoming()[0]!)
    await pick('Delete')
    const ask = () => [...document.querySelectorAll<HTMLElement>('[role="dialog"], [role="alertdialog"]')].at(-1)
    expect(ask()!.textContent).toContain("won't join Google Meet abc-defg-hij at any of the scheduled times")
    expect(mocks.remove).not.toHaveBeenCalled()
    mocks.remove.mockRejectedValueOnce(new ApiError('down', 500))
    await press(ask()!, 'Delete')
    await settle()
    expect(ask()!.textContent).toContain('Something went wrong')
    mocks.remove.mockRejectedValueOnce(new ApiError('gone', 404))
    mocks.schedules.mockResolvedValue({ schedules: [] })
    await press(ask()!, 'Delete')
    await settle()
    expect(ask()).toBeUndefined()
    expect(host.querySelector('[data-upcoming-meetings]')).toBeNull()
  })

  it('says how many scheduled meetings go with the integration', async () => {
    mocks.schedules.mockResolvedValue({ schedules: [once, weekly] })
    await render()
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Remove Google Meeting"]')!.click())
    expect(document.body.textContent).toContain('2 scheduled meetings will be deleted.')
  })

  it('moves a due one to the recent meetings by itself', async () => {
    const soon = { ...weekly, nextAt: new Date(NOW + 75_000).toISOString() }
    mocks.schedules.mockResolvedValue({ schedules: [soon] })
    await render()
    mocks.schedules.mockResolvedValue({ schedules: [weekly] })
    mocks.meetings.mockResolvedValue({
      meetings: [],
      unsent: [{ id: 'r1', code: 'abc-defg-hij', startsAt: soon.nextAt, state: 'sending' }]
    })
    await act(async () => void (await vi.advanceTimersByTimeAsync(20_000)))
    expect(upcoming()[0]!.querySelector('time')!.textContent).toBe('Tue, Jan 12, 10:00 AM')
    expect(host.querySelector('[data-unsent-meeting]')!.textContent).toContain('Sending the notetaker…')
  })
})

describe('occurrences that were not sent', () => {
  it('stand among the recent meetings by time, five in all, with the reason', async () => {
    const at = (day: number) => `2027-01-0${day}T07:00:00.000Z`
    const meeting = (day: number): AgentMeeting => ({
      meetingId: `m${day}`,
      sessionId: `s${day}`,
      state: 'ended',
      code: 'abc-defg-hij',
      createdAt: at(day)
    })
    const run = { code: 'abc-defg-hij', startsAt: at(4) }
    mocks.meetings.mockResolvedValue({
      meetings: [meeting(5), meeting(3), meeting(2), meeting(1)],
      unsent: [
        { ...run, id: 'r1', state: 'refused', reason: 'AGENT_PAUSED' },
        { ...run, id: 'r2', state: 'missed' },
        { ...run, id: 'r3', startsAt: at(1), state: 'refused', reason: 'SOMETHING_NEW' }
      ]
    })
    await render()
    const rows = [...host.querySelectorAll<HTMLElement>('[data-recent-meetings] li')]
    expect(rows.map((r) => r.dataset.unsentMeeting ?? 'meeting')).toEqual([
      'meeting',
      'refused',
      'missed',
      'meeting',
      'meeting'
    ])
    expect(rows[1]!.textContent).toContain('Failed: the agent was paused')
    expect(rows[2]!.textContent).toContain('Missed: the notetaker could not be sent in time')
    expect(await menuOf(rows[1]!)).toEqual(['Open in Google Meet'])
  })
})
