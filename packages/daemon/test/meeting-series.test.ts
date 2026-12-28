// Recurring invites (google-meeting-service.md §13): invited once, joined at every occurrence, and not at one that was cancelled.
import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MeetingUpcomingOk, type AnyFrame } from '@agentconnect.md/protocol'
import type { ReadAsker } from '../src/assistant/place-access.js'
import type { ControlWire } from '../src/cp/control/context.js'
import { CONTROL_HANDLERS } from '../src/cp/control/registry.js'
import {
  INVITE_JOIN_LEAD_MS,
  MeetingInviteScheduler,
  SERIES_RETENTION_MS,
  type InviteMail,
  type InviteServiceJoin,
  type InviteServicePort
} from '../src/meetings/invites.js'
import { readMeetingInvite, type SeriesRecurrence } from '../src/meetings/ics.js'
import { readableRecurrence, seriesStarts, startsAt } from '../src/meetings/recurrence.js'
import type { LocalStore } from '../src/store/local-store.js'
import type { MeetingInviteRow } from '../src/store/meeting-invites.js'
import { MEETING_SERIES_SCHEMA } from '../src/store/meeting-series.js'
import { canonicalColumns } from '../src/store/postgres-dialect.js'
import { openTestStore } from './store-support.js'

const AGENT = 'agent-a'
const UID = 'series-1@example.test'
const NEXT_UID = 'series-1_R20270119T090000@example.test'
const ALICE: ReadAsker = { kind: 'console', userId: 'user-alice' }
const BOB: ReadAsker = { kind: 'console', userId: 'user-bob' }
const CODE = 'abc-defg-hij'
const HOUR = 60 * 60_000
const DAY = 24 * HOUR
const at = (iso: string) => Date.parse(iso)
// Tuesdays at 09:00 in Berlin, which is UTC+1 in winter.
const FIRST = at('2027-01-05T08:00:00Z')
const SECOND = FIRST + 7 * DAY
const THIRD = FIRST + 14 * DAY
const FOURTH = FIRST + 21 * DAY
const BEFORE = FIRST - DAY

interface EventOver {
  uid?: string
  start?: string
  end?: string
  rule?: string | null
  id?: string
  sequence?: number
  stamp?: string
  code?: string | null
  title?: string
  extra?: string[]
}

function event(over: EventOver = {}): string[] {
  const code = over.code === undefined ? CODE : over.code
  const rule = over.rule === undefined ? (over.id ? null : 'FREQ=WEEKLY;BYDAY=TU') : over.rule
  return [
    'BEGIN:VEVENT',
    `DTSTART;TZID=Europe/Berlin:${over.start ?? '20270105T090000'}`,
    `DTEND;TZID=Europe/Berlin:${over.end ?? (over.start ?? '20270105T090000').replace(/T(\d\d)00/, 'T$130')}`,
    ...(rule ? [`RRULE:${rule}`] : []),
    ...(over.id ? [`RECURRENCE-ID;TZID=Europe/Berlin:${over.id}`] : []),
    `DTSTAMP:${over.stamp ?? '20270101T100000Z'}`,
    'ORGANIZER;CN=Alice:mailto:alice@corp.example.test',
    `UID:${over.uid ?? UID}`,
    'ATTENDEE;CN=helper@mail.example.test:mailto:helper@mail.example.test',
    ...(code ? [`X-GOOGLE-CONFERENCE:https://meet.google.com/${code}`] : []),
    `SEQUENCE:${over.sequence ?? 0}`,
    `SUMMARY:${over.title ?? 'Weekly planning'}`,
    ...(over.extra ?? []),
    'END:VEVENT'
  ]
}

const calendar = (method: string, ...events: string[][]) =>
  ['BEGIN:VCALENDAR', 'VERSION:2.0', `METHOD:${method}`, ...events.flat(), 'END:VCALENDAR'].join('\r\n')
const request = (...overs: EventOver[]) => calendar('REQUEST', ...(overs.length ? overs : [{}]).map(event))
const cancel = (over: EventOver = {}) => calendar('CANCEL', event(over))

let mails = 0
const mail = (text: string, over: Partial<InviteMail> = {}): InviteMail => {
  const thread = `m${++mails}@corp.example.test`
  return {
    agentId: AGENT,
    calendar: { method: 'REQUEST', text },
    requester: ALICE,
    requesterName: 'Alice',
    conversation: {
      integrationId: 'int-email',
      platform: 'email',
      channel: 'dm:alice@corp.example.test',
      thread,
      isDm: true,
      messageId: thread
    },
    sessionKey: `email:${thread}:${AGENT}`,
    ...over
  }
}

const stores = new Set<LocalStore>()
let schedulers: MeetingInviteScheduler[] = []
afterEach(async () => {
  for (const scheduler of schedulers) scheduler.stop()
  schedulers = []
  for (const open of stores) await open.close()
  stores.clear()
})

type ServiceJoin = Parameters<InviteServicePort['join']>[0]

async function harness(
  opts: {
    store?: LocalStore
    now?: number
    join?: (req: ServiceJoin) => InviteServiceJoin | Promise<InviteServiceJoin>
    mayRun?: () => boolean
    isMember?: (requester: ReadAsker) => boolean | Promise<boolean>
    isMemberAddress?: () => boolean
  } = {}
) {
  const store = opts.store ?? (await openTestStore())
  stores.add(store)
  const clock = { now: opts.now ?? BEFORE }
  const joins: (ServiceJoin & { at: number })[] = []
  const notices: { invite: MeetingInviteRow; text: string }[] = []
  const state = { meetings: true }
  const timers: (() => void)[] = []
  const hooks: { onNotice?: () => Promise<void> } = {}
  const scheduler = new MeetingInviteScheduler({
    invites: () => store.meetingInvites,
    series: () => store.meetingSeries,
    join: async () => await Promise.reject<never>(new Error('the first build is not asked')),
    served: () => false,
    service: {
      served: () => true,
      join: async (req) => {
        joins.push({ ...req, at: clock.now })
        return opts.join?.(req) ?? { kind: 'joined', meetingId: `meeting-${clock.now}-${joins.length}` }
      }
    },
    spec: () =>
      state.meetings
        ? { location: { kind: 'computer', computerId: 'c1' }, displayName: 'Notetaker', notes: true }
        : undefined,
    agents: () => [{ id: AGENT }],
    mayRun: () => opts.mayRun?.() ?? true,
    orgFor: () => 'org-1',
    isMember: async (_agentId, requester) => opts.isMember?.(requester) ?? true,
    isMemberAddress: async () => opts.isMemberAddress?.() ?? true,
    zoneOf: async () => undefined,
    sessionId: async () => 'session-1',
    notify: async (invite, text) => {
      notices.push({ invite, text })
      await hooks.onNotice?.()
      return true
    },
    now: () => clock.now,
    setTimer: (fn) => timers.push(fn),
    clearTimer: () => undefined,
    log: { info: () => undefined, warn: () => undefined, debug: () => undefined }
  })
  schedulers.push(scheduler)
  /** Go to a time as the sweep would, looking a minute before each start that comes. */
  const runTo = async (until: number) => {
    await scheduler.sweep()
    for (;;) {
      const starts = [await store.meetingSeries.nextStart(), await store.meetingInvites.nextStart()]
      const due = Math.min(...starts.filter((s) => s !== undefined)) - INVITE_JOIN_LEAD_MS
      if (!(due > clock.now && due <= until)) break
      clock.now = due
      await scheduler.sweep()
    }
    clock.now = until
    await scheduler.sweep()
  }
  const receive = async (text: string, over?: Partial<InviteMail>) => await scheduler.receive(mail(text, over))
  return Object.assign(hooks, {
    scheduler,
    store,
    clock,
    joins,
    notices,
    state,
    timers,
    runTo,
    receive,
    /** The starts joined, taken from the minute each join was asked for. */
    starts: () => joins.map((join) => join.at + INVITE_JOIN_LEAD_MS),
    rows: async () => await store.meetingInvites.ofAgent(AGENT)
  })
}

describe('a series', () => {
  it('is joined a minute before every occurrence, each as a join of its own on the invitation’s thread', async () => {
    const h = await harness()
    expect(await h.receive(request())).toBe('consumed')
    expect(await h.rows()).toEqual([])
    await h.runTo(FOURTH)
    expect(h.starts()).toEqual([FIRST, SECOND, THIRD, FOURTH])
    expect(new Set(h.joins.map((join) => join.idempotencyKey)).size).toBe(4)
    expect(new Set(h.joins.map((join) => join.asker.key)).size).toBe(1)
    expect(h.joins[0]).toMatchObject({ url: `https://meet.google.com/${CODE}`, requester: ALICE, hosted: 'ours' })
    const rows = await h.rows()
    // Rows of occurrences long over are gone, and none is written ahead of its time.
    expect(rows).toHaveLength(1)
    expect(await h.store.meetingInvites.byMeeting(AGENT, rows[0]!.meetingId!)).toMatchObject({
      startAt: FOURTH,
      conversation: { platform: 'email' }
    })
  })

  it('keeps its hour in its own zone when the clocks change', async () => {
    const h = await harness({ now: at('2027-03-20T00:00:00Z') })
    await h.receive(request())
    await h.runTo(at('2027-04-01T00:00:00Z'))
    expect(h.starts()).toEqual([at('2027-03-23T08:00:00Z'), at('2027-03-30T07:00:00Z')])
  })

  it('joins an occurrence already in progress at once, and ends with the rule', async () => {
    const h = await harness({ now: FIRST + 10 * 60_000 })
    await h.receive(request({ rule: 'FREQ=WEEKLY;BYDAY=TU;COUNT=2' }))
    await h.runTo(FOURTH)
    expect(h.joins.map((join) => join.at)).toEqual([FIRST + 10 * 60_000, SECOND - INVITE_JOIN_LEAD_MS])
    expect(await h.store.meetingSeries.nextStart()).toBeUndefined()
  })

  it('leaves mail about a series without a meeting link, or one that is over, to the agent', async () => {
    const h = await harness()
    expect(await h.receive(request({ code: null }))).toBe('ordinary')
    expect(
      await h.receive(request({ uid: NEXT_UID, rule: 'FREQ=WEEKLY;UNTIL=20270104T000000Z', start: '20261201T090000' }))
    ).toBe('ordinary')
  })

  it('leaves mail with a rule it cannot read to the agent, and keeps nothing of it', async () => {
    const h = await harness()
    expect(await h.receive(request({ rule: 'FREQ=MINUTELY' }))).toBe('ordinary')
    expect(await h.receive(request({ rule: 'EVERY TUESDAY' }))).toBe('ordinary')
    expect(await h.store.meetingSeries.entries(AGENT, UID)).toEqual([])
  })

  it('survives a restart and a change of the daemon, and never joins an occurrence twice', async () => {
    const h = await harness()
    await h.receive(request())
    await h.runTo(FIRST)
    h.scheduler.stop()
    const next = await harness({ store: h.store, now: FIRST + 60_000 })
    await next.scheduler.sweep()
    expect(next.joins).toEqual([])
    await next.runTo(SECOND)
    expect(next.starts()).toEqual([SECOND])
  })

  it.each([
    ['single invite', request({ rule: null }), [FIRST]],
    ['series', request(), [FIRST, SECOND]]
  ])(
    'is joined, a %s too, by a pool member that started with nothing scheduled and took the agent over',
    async (_what, text, expected) => {
      const store = await openTestStore()
      let holder = 'first'
      const first = await harness({ store, mayRun: () => holder === 'first' })
      const second = await harness({ store, mayRun: () => holder === 'second' })
      second.scheduler.start()
      await expect.poll(() => second.timers.length).toBe(1)
      await first.receive(text)
      first.scheduler.stop()
      holder = 'second'
      for (const start of expected) {
        second.clock.now = start - INVITE_JOIN_LEAD_MS
        second.timers.shift()!()
        await expect.poll(() => second.timers.length).toBe(1)
      }
      expect(second.starts()).toEqual(expected)
      expect(first.joins).toEqual([])
    }
  )

  it('passes over what was missed while no daemon ran, and waits while another one holds the agent', async () => {
    let mine = false
    const h = await harness({ mayRun: () => mine })
    await h.receive(request())
    h.clock.now = SECOND + DAY
    await h.scheduler.sweep()
    expect(h.joins).toEqual([])
    mine = true
    await h.runTo(THIRD)
    expect(h.starts()).toEqual([THIRD])
  })

  it('does not join again when the invitation is repeated, renamed or prolonged during the meeting', async () => {
    const h = await harness()
    await h.receive(request())
    await h.runTo(FIRST + 60_000)
    await h.receive(request())
    await h.receive(request({ sequence: 1, title: 'Planning', end: '20270105T110000', stamp: '20270105T080100Z' }))
    await h.scheduler.sweep()
    expect(h.starts()).toEqual([FIRST])
    expect(await h.rows()).toMatchObject([{ state: 'joined', title: 'Planning', endAt: FIRST + 2 * HOUR }])
  })
})

describe('one occurrence', () => {
  it.each(['before', 'after'])('is skipped when it was deleted, its mail %s the series’', async (order) => {
    const h = await harness()
    const texts = [request(), cancel({ id: '20270112T090000', start: '20270112T090000', sequence: 1 })]
    for (const text of order === 'after' ? texts : texts.reverse()) expect(await h.receive(text)).toBe('consumed')
    await h.runTo(THIRD)
    expect(h.starts()).toEqual([FIRST, THIRD])
  })

  it.each(['before', 'after'])(
    'alone is moved, renamed and given another link, its mail %s the series’',
    async (order) => {
      const h = await harness()
      const moved = {
        id: '20270112T090000',
        start: '20270113T140000',
        sequence: 1,
        code: 'xyz-abcd-efg',
        title: 'Moved'
      }
      const texts = [request(), request(moved)]
      for (const text of order === 'after' ? texts : texts.reverse()) expect(await h.receive(text)).toBe('consumed')
      await h.runTo(SECOND + 2 * DAY)
      expect(await h.rows()).toMatchObject([{ title: 'Moved' }])
      await h.runTo(THIRD)
      const wednesday = at('2027-01-13T13:00:00Z')
      expect(h.starts()).toEqual([FIRST, wednesday, THIRD])
      expect(h.joins.map((join) => join.url.slice(-12))).toEqual([CODE, 'xyz-abcd-efg', CODE])
    }
  )

  it('moved to an earlier day is not joined again at its old time', async () => {
    const h = await harness()
    await h.receive(request())
    await h.receive(request({ id: '20270112T090000', start: '20270107T090000', sequence: 1 }))
    await h.runTo(THIRD)
    expect(h.starts()).toEqual([FIRST, FIRST + 2 * DAY, THIRD])
  })

  it('stays as it was changed when the whole series is renamed later', async () => {
    const h = await harness()
    await h.receive(request())
    await h.receive(cancel({ id: '20270112T090000', start: '20270112T090000', sequence: 1, stamp: '20270102T100000Z' }))
    await h.receive(request({ title: 'Renamed', sequence: 2, stamp: '20270103T100000Z' }))
    await h.runTo(THIRD)
    expect(h.starts()).toEqual([FIRST, THIRD])
  })

  it('without its link, or made all-day, is not joined', async () => {
    const h = await harness()
    await h.receive(request())
    await h.receive(request({ id: '20270105T090000', code: null, sequence: 1 }))
    const allDay = event({ id: '20270112T090000', sequence: 1 }).map((line) =>
      line.replace(/^DT(START|END).*/, 'DT$1;VALUE=DATE:20270112')
    )
    expect(await h.receive(calendar('REQUEST', allDay))).toBe('consumed')
    await h.runTo(THIRD)
    expect(h.starts()).toEqual([THIRD])
  })

  it('is joined when the agent was invited to that one alone', async () => {
    const h = await harness()
    expect(await h.receive(request({ id: '20270112T090000', start: '20270112T090000' }))).toBe('consumed')
    await h.runTo(FOURTH)
    expect(h.starts()).toEqual([SECOND])
  })

  it.each([
    ['one occurrence', { id: '20270105T090000' }],
    ['the whole series', {}]
  ])('called off while its meeting runs is marked so, and on again it is not joined twice: %s', async (_what, over) => {
    const h = await harness()
    await h.receive(request())
    await h.runTo(FIRST)
    const { meetingId } = (await h.rows())[0]!
    await h.receive(cancel({ ...over, sequence: 1, stamp: '20270105T080100Z' }))
    expect(await h.rows()).toMatchObject([{ state: 'cancelled', meetingId }])
    await h.receive(request({ ...over, sequence: 2, stamp: '20270105T080200Z' }))
    expect(await h.rows()).toMatchObject([{ state: 'joined', meetingId }])
    await h.runTo(SECOND)
    expect(h.starts()).toEqual([FIRST, SECOND])
  })

  it('answers the invitation’s own mail every time, also once another member moved it', async () => {
    const h = await harness()
    const invitation = mail(request())
    await h.scheduler.receive(invitation)
    await h.receive(request({ id: '20270112T090000', start: '20270112T100000', sequence: 1 }), {
      requester: BOB,
      requesterName: 'Bob',
      conversation: { platform: 'email', channel: 'dm:bob@corp.example.test', isDm: true, messageId: 'bob-1' }
    })
    await h.receive(request({ title: 'Renamed', sequence: 2 }), { requester: BOB, sessionKey: 'another-key' })
    await h.runTo(THIRD)
    expect(h.starts()).toEqual([FIRST, SECOND + HOUR, THIRD])
    const told = (await h.rows()).map(({ conversation, sessionKey, requester }) => ({
      conversation,
      sessionKey,
      requester
    }))
    const { conversation, sessionKey } = invitation
    // The first occurrence's row is gone by now.
    expect(told.length).toBeGreaterThan(0)
    for (const row of told) expect(row).toEqual({ conversation, sessionKey, requester: ALICE })
  })

  it.each([
    ['waits to be asked again', { kind: 'retry', message: 'the service is busy' } as const, ALICE],
    ['has run', { kind: 'joined', meetingId: 'meeting-1' } as const, BOB]
  ])(
    'changed by another member before the invitation came is one person’s throughout, when its join %s',
    async (_what, answer, whose) => {
      const h = await harness({ join: () => answer })
      const bobs = mail(request({ id: '20270105T090000', sequence: 1, stamp: '20270102T100000Z' }), {
        requester: BOB,
        requesterName: 'Bob'
      })
      const alices = mail(request())
      await h.scheduler.receive(bobs)
      await h.runTo(FIRST - INVITE_JOIN_LEAD_MS)
      expect(await h.rows()).toMatchObject([{ requester: BOB, sessionKey: bobs.sessionKey }])
      await h.scheduler.receive(alices)
      const { requester, requesterName, conversation, sessionKey } = whose === BOB ? bobs : alices
      expect(await h.rows()).toMatchObject([{ requester, requesterName, conversation, sessionKey }])
    }
  )

  it('stays the person’s it is joined for when another member’s invitation comes during the join', async () => {
    const alices = mail(request())
    let answer: (result: InviteServiceJoin) => void
    const asked = new Promise<InviteServiceJoin>((resolve) => (answer = resolve))
    const h = await harness({ join: () => asked })
    const bobs = mail(request({ id: '20270105T090000', sequence: 1, stamp: '20270102T100000Z' }), {
      requester: BOB,
      requesterName: 'Bob'
    })
    await h.scheduler.receive(bobs)
    h.clock.now = FIRST - INVITE_JOIN_LEAD_MS
    const sweep = h.scheduler.sweep()
    await expect.poll(() => h.joins.length).toBe(1)
    await h.scheduler.receive(alices)
    answer!({ kind: 'joined', meetingId: 'meeting-1' })
    await sweep
    const { requester, conversation, sessionKey } = bobs
    expect(await h.rows()).toMatchObject([{ state: 'joined', requester, conversation, sessionKey }])
  })

  it('stays the person’s it was joined for when the join ends while another member’s invitation is written', async () => {
    const h = await harness({ join: () => ({ kind: 'retry', message: 'the service is busy' }) })
    const over = { requester: BOB, requesterName: 'Bob' }
    const bobs = mail(request({ id: '20270105T090000', sequence: 1, stamp: '20270102T100000Z' }), over)
    await h.scheduler.receive(bobs)
    await h.runTo(FIRST - INVITE_JOIN_LEAD_MS)
    const { meetingInvites } = h.store
    const describe = meetingInvites.describe.bind(meetingInvites)
    vi.spyOn(meetingInvites, 'describe').mockImplementationOnce(async (row, was) => {
      await meetingInvites.settle((await h.rows())[0]!, 'joined', 'meeting-1', h.clock.now)
      return await describe(row, was)
    })
    await h.receive(request())
    const { requester, conversation, sessionKey } = bobs
    expect(await h.rows()).toMatchObject([
      { state: 'joined', meetingId: 'meeting-1', requester, conversation, sessionKey }
    ])
  })

  it('cancelled within its last minute, while the join waits for an answer, is not joined', async () => {
    const h = await harness({ join: () => ({ kind: 'retry', message: 'away' }) })
    await h.receive(request())
    await h.runTo(FIRST - INVITE_JOIN_LEAD_MS)
    const asked = h.joins.length
    expect(asked).toBeGreaterThan(0)
    await h.receive(cancel({ id: '20270105T090000', sequence: 1 }))
    await h.runTo(FIRST + 60_000)
    expect(h.joins).toHaveLength(asked)
    expect(await h.rows()).toMatchObject([{ state: 'cancelled' }])
  })

  it('moved to later while its meeting runs keeps that meeting’s row and is joined at the new time', async () => {
    const h = await harness()
    await h.receive(request())
    await h.runTo(FIRST)
    const [joined] = await h.rows()
    await h.receive(request({ id: '20270105T090000', start: '20270105T150000', sequence: 1 }))
    expect(await h.store.meetingInvites.byMeeting(AGENT, joined!.meetingId!)).toMatchObject({ startAt: FIRST })
    await h.runTo(FIRST + 7 * HOUR)
    expect(h.starts()).toEqual([FIRST, FIRST + 6 * HOUR])
  })
})

describe('a change of the series', () => {
  it('moves what is to come and drops an older change of an occurrence it no longer has', async () => {
    const h = await harness()
    await h.receive(request())
    await h.receive(
      request({ id: '20270112T090000', start: '20270114T090000', sequence: 1, stamp: '20270102T100000Z' })
    )
    await h.runTo(FIRST)
    await h.receive(
      request({ start: '20270106T100000', rule: 'FREQ=WEEKLY;BYDAY=WE', sequence: 2, stamp: '20270105T120000Z' })
    )
    await h.runTo(THIRD)
    expect(h.starts()).toEqual([FIRST, at('2027-01-06T09:00:00Z'), at('2027-01-13T09:00:00Z')])
  })

  it('keeps a newer change of an occurrence that arrives before the series’ own change', async () => {
    const h = await harness()
    await h.receive(request())
    await h.receive(
      request({ id: '20270113T100000', start: '20270114T100000', sequence: 3, stamp: '20270104T100000Z' })
    )
    await h.receive(
      request({ start: '20270106T100000', rule: 'FREQ=WEEKLY;BYDAY=WE', sequence: 2, stamp: '20270103T100000Z' })
    )
    await h.runTo(THIRD)
    expect(h.starts()).toEqual([at('2027-01-06T09:00:00Z'), at('2027-01-14T09:00:00Z')])
  })

  it('ignores an older mail of the series that comes late', async () => {
    const h = await harness()
    await h.receive(request({ sequence: 2, rule: 'FREQ=WEEKLY;BYDAY=TU;UNTIL=20270106T000000Z' }))
    expect(await h.receive(request({ sequence: 1 }))).toBe('consumed')
    await h.runTo(THIRD)
    expect(h.starts()).toEqual([FIRST])
  })

  it.each(['old', 'new'])(
    'of this and the following ones ends it and starts another, the %s one’s mail first',
    async (which) => {
      const h = await harness()
      await h.receive(request())
      await h.receive(cancel({ id: '20270126T090000', start: '20270126T090000', sequence: 1 }))
      const ended = request({
        rule: 'FREQ=WEEKLY;BYDAY=TU;UNTIL=20270118T225959Z',
        sequence: 1,
        stamp: '20270102T100000Z'
      })
      const follows = request({ uid: NEXT_UID, start: '20270119T110000', stamp: '20270102T100000Z' })
      for (const text of which === 'old' ? [ended, follows] : [follows, ended]) await h.receive(text)
      await h.runTo(FOURTH + DAY)
      expect(h.starts()).toEqual([FIRST, SECOND, THIRD + 2 * HOUR, FOURTH + 2 * HOUR])
    }
  )

  it('of this and the following ones during a meeting does not send the notetaker twice', async () => {
    const h = await harness()
    await h.receive(request())
    await h.runTo(FIRST + 60_000)
    await h.receive(request({ rule: 'FREQ=WEEKLY;BYDAY=TU;UNTIL=20270104T225959Z', sequence: 1 }))
    await h.receive(request({ uid: NEXT_UID, title: 'Renamed' }))
    // The event goes on in the new series, so a join that fails is still told.
    expect((await h.rows()).filter((row) => row.meetingId)).toMatchObject([{ state: 'joined' }])
    await h.runTo(SECOND)
    expect(h.starts()).toEqual([FIRST, SECOND])
    expect(h.notices).toEqual([])
  })

  it.each([
    ['with its rule', cancel({ sequence: 1 })],
    ['without its rule', cancel({ sequence: 1, rule: null })]
  ])('that deletes it stops every join and leaves a running meeting alone, %s', async (_what, text) => {
    const h = await harness()
    await h.receive(request())
    await h.receive(request({ id: '20270112T090000', start: '20270112T100000', sequence: 1 }))
    await h.runTo(FIRST)
    expect(await h.receive(text.replace('DTSTAMP:20270101', 'DTSTAMP:20270105'))).toBe('consumed')
    // The row stays the running meeting's and says that the event is off, so a join that fails after this is not told.
    expect(await h.rows()).toMatchObject([{ state: 'cancelled', meetingId: expect.any(String) }])
    // The first invitation arriving once more does not bring it back.
    expect(await h.receive(request())).toBe('consumed')
    await h.runTo(FOURTH)
    expect(h.starts()).toEqual([FIRST])
  })

  it.each([
    ['with its rule', undefined],
    ['without its rule', null]
  ])('that deletes it holds when it comes before the invitation, %s', async (_what, rule) => {
    const h = await harness()
    await h.receive(cancel({ sequence: 1, stamp: '20270102T100000Z', ...(rule === null ? { rule } : {}) }))
    expect(await h.receive(request())).toBe('consumed')
    await h.runTo(SECOND)
    expect(h.joins).toEqual([])
  })

  it('that comes late after the event was cancelled as a single one does not bring it back', async () => {
    const h = await harness()
    await h.receive(request({ rule: null }))
    await h.receive(cancel({ rule: null, sequence: 1 }))
    await h.receive(request({ sequence: 1 }))
    await h.runTo(SECOND)
    expect(h.joins).toEqual([])
  })

  it('that invites the agent again after it was removed joins again', async () => {
    const h = await harness()
    await h.receive(request())
    await h.receive(cancel({ stamp: '20270102T100000Z' }))
    await h.receive(request({ stamp: '20270103T100000Z' }))
    await h.runTo(FIRST)
    expect(h.starts()).toEqual([FIRST])
  })

  it('is heard while Meetings are off for the agent', async () => {
    const h = await harness()
    await h.receive(request())
    h.state.meetings = false
    await h.runTo(FIRST)
    expect(await h.receive(cancel({ sequence: 1 }))).toBe('ordinary')
    h.state.meetings = true
    await h.runTo(THIRD)
    expect(h.joins).toEqual([])
  })
})

describe('an event that starts or stops to repeat', () => {
  it('becomes a series without a second join for the occurrence it was', async () => {
    const h = await harness()
    await h.receive(request({ rule: null }))
    expect(await h.rows()).toMatchObject([{ uid: UID, state: 'scheduled' }])
    await h.runTo(FIRST)
    await h.receive(request({ sequence: 1 }))
    await h.runTo(SECOND)
    expect(h.starts()).toEqual([FIRST, SECOND])
  })

  it('becomes a series before its start', async () => {
    const h = await harness()
    await h.receive(request({ rule: null }))
    await h.receive(request({ sequence: 1 }))
    await h.runTo(SECOND)
    expect(h.starts()).toEqual([FIRST, SECOND])
  })

  it.each([
    [
      'cancelled',
      cancel({ id: '20270112T090000', start: '20270112T090000', sequence: 1, stamp: '20270102T100000Z' }),
      []
    ],
    [
      'moved',
      request({ id: '20270112T090000', start: '20270112T100000', sequence: 1, stamp: '20270102T100000Z' }),
      [SECOND + HOUR]
    ]
  ])(
    'keeps an occurrence that was %s when that mail comes first and the single invitation next',
    async (_what, text, second) => {
      const h = await harness()
      await h.receive(text)
      await h.receive(request({ rule: null }))
      await h.receive(request({ sequence: 1, stamp: '20270101T110000Z' }))
      await h.runTo(THIRD)
      expect(h.starts()).toEqual([FIRST, ...second, THIRD])
    }
  )

  it('drops older changes of its occurrences when it becomes a single event again', async () => {
    const h = await harness()
    await h.receive(request())
    await h.receive(request({ id: '20270112T090000', start: '20270113T090000', sequence: 1 }))
    await h.receive(request({ rule: null, sequence: 2, stamp: '20270103T100000Z' }))
    await h.runTo(THIRD)
    expect(h.starts()).toEqual([FIRST])
  })

  it('becomes a single event again without a second join', async () => {
    const h = await harness()
    await h.receive(request())
    await h.runTo(FIRST)
    await h.receive(request({ rule: null, sequence: 1 }))
    await h.runTo(THIRD)
    expect(h.starts()).toEqual([FIRST])
  })

  it('becomes a single event at another time', async () => {
    const h = await harness()
    await h.receive(request())
    await h.receive(request({ rule: null, sequence: 1, start: '20270107T090000' }))
    await h.runTo(THIRD)
    expect(h.starts()).toEqual([FIRST + 2 * DAY])
  })
})

describe('the checks of every occurrence', () => {
  it('tell once that the inviting person has left and end the series, until a member invites the agent again', async () => {
    let left = false
    const h = await harness({ isMember: (requester) => !left || requester.userId !== ALICE.userId })
    await h.receive(request())
    await h.receive(request({ id: '20270119T090000', start: '20270119T100000', sequence: 1 }))
    await h.runTo(FIRST)
    left = true
    await h.runTo(FOURTH)
    expect(h.starts()).toEqual([FIRST])
    expect(h.notices.map(({ invite }) => [invite.startAt, invite.requester])).toEqual([[SECOND, ALICE]])
    expect(h.notices[0]!.text).toContain('until a member of the organization invites it again')
    // Whoever left does not start it again, also with a newer mail.
    await h.receive(request({ sequence: 5 }), { requester: null })
    expect(await h.receive(request(), { requester: BOB, requesterName: 'Bob' })).toBe('consumed')
    await h.runTo(FOURTH + 7 * DAY)
    expect(h.joins.slice(1).map((join) => join.requester)).toEqual([BOB, BOB])
    expect(h.notices).toHaveLength(1)
  })

  it('let a member’s invitation take the refused occurrence itself over while it runs', async () => {
    const h = await harness({ isMember: (requester) => requester.userId !== ALICE.userId })
    await h.receive(request())
    await h.runTo(FIRST)
    await h.receive(request(), { requester: BOB })
    await h.runTo(FIRST + 60_000)
    expect(h.joins.map((join) => join.requester)).toEqual([BOB])
    expect(h.notices).toHaveLength(1)
  })

  it('keep a member’s invitation that comes while the refusal is told', async () => {
    const h = await harness({ isMember: (requester) => requester.userId !== ALICE.userId })
    await h.receive(request())
    h.onNotice = async () => void (await h.receive(request(), { requester: BOB }))
    await h.runTo(FIRST)
    await h.runTo(SECOND)
    expect(h.joins.map((join) => join.requester)).toEqual([BOB, BOB])
    expect(h.notices).toHaveLength(1)
  })

  it('refuse nothing that a member took over while the member question was asked', async () => {
    let asked = false
    const h: Awaited<ReturnType<typeof harness>> = await harness({
      isMember: async (requester) => {
        if (requester.userId !== ALICE.userId) return true
        if (!asked && h.clock.now >= FIRST - INVITE_JOIN_LEAD_MS) {
          asked = true
          await h.receive(request(), { requester: BOB })
        }
        return false
      }
    })
    await h.receive(request())
    await h.runTo(FIRST)
    await h.runTo(SECOND)
    expect(h.joins.map((join) => join.requester)).toEqual([BOB, BOB])
    expect(h.notices).toEqual([])
  })

  it('take a member’s invitation in the place of one whose sender has left, and defer it while nobody can say', async () => {
    let left: boolean | undefined = false
    const h = await harness({
      isMember: (requester) => {
        if (left === undefined) throw new Error('the member question could not be asked')
        return !left || requester.userId !== ALICE.userId
      }
    })
    await h.receive(request())
    left = undefined
    await expect(h.receive(request({ sequence: 1 }), { requester: BOB })).rejects.toThrow('could not be asked')
    left = true
    await h.receive(request({ sequence: 1 }), { requester: BOB })
    await h.runTo(FIRST)
    expect(h.joins.map((join) => join.requester)).toEqual([BOB])
    expect(h.notices).toEqual([])
  })

  it.each([
    ['starts to repeat', request({ rule: null }), request({ sequence: 1 })],
    ['no longer repeats', request(), request({ rule: null, sequence: 1 })]
  ])('keep who invited first when a mail about an event that %s was deferred', async (_what, first, then) => {
    let answers = true
    const h = await harness({
      isMember: () => {
        if (!answers) throw new Error('the member question could not be asked')
        return true
      }
    })
    const alices = mail(first)
    await h.scheduler.receive(alices)
    const kept = async () => [await h.rows(), await h.store.meetingSeries.entries(AGENT, UID)]
    const before = await kept()
    answers = false
    await expect(h.receive(then, { requester: BOB })).rejects.toThrow('could not be asked')
    expect(await kept()).toEqual(before)
    answers = true
    await h.receive(then, { requester: BOB })
    await h.runTo(FIRST)
    expect(h.joins.map((join) => join.requester)).toEqual([ALICE])
  })

  it('refuse every occurrence with a notice of its own for any other reason', async () => {
    const h = await harness({ join: () => ({ kind: 'refused', message: 'the organization is out of credits.' }) })
    await h.receive(request())
    await h.runTo(SECOND)
    expect(h.notices.map(({ invite }) => invite.startAt)).toEqual([FIRST, SECOND])
    expect(new Set(h.notices.map(({ invite }) => invite.uid)).size).toBe(2)
  })

  it('pass over it while Meetings are off, and ask anew whose meeting it is', async () => {
    let ours = true
    const h = await harness({ isMemberAddress: () => ours })
    await h.receive(request())
    await h.runTo(FIRST)
    h.state.meetings = false
    await h.runTo(SECOND + HOUR)
    h.state.meetings = true
    ours = false
    await h.runTo(THIRD)
    expect(h.starts()).toEqual([FIRST, THIRD])
    expect(h.joins.map((join) => join.hosted)).toEqual(['ours', 'other'])
    expect(h.notices).toEqual([])
  })

  it('do not take an outsider’s word on a member’s series, whose first inviter stays the requester', async () => {
    const h = await harness()
    await h.receive(request())
    await h.receive(request({ sequence: 5, code: 'xyz-abcd-efg' }), { requester: null })
    await h.receive(request({ rule: null, sequence: 5, code: 'xyz-abcd-efg' }), { requester: null })
    await h.receive(request({ id: '20270105T090000', sequence: 5, code: 'xyz-abcd-efg' }), { requester: null })
    await h.receive(request({ id: '20270112T090000', start: '20270112T100000', sequence: 1 }), { requester: BOB })
    await h.runTo(SECOND + HOUR)
    expect(h.starts()).toEqual([FIRST, SECOND + HOUR])
    expect(h.joins.map((join) => [join.url.slice(-12), join.requester])).toEqual([
      [CODE, ALICE],
      [CODE, ALICE]
    ])
  })
})

describe('a mail from outside the organization', () => {
  it('cancels neither a member’s series nor one occurrence of it', async () => {
    const h = await harness()
    await h.receive(request())
    const cancels = [
      cancel({ sequence: 5 }),
      cancel({ id: '20270105T090000', sequence: 5 }),
      cancel({ rule: null, sequence: 5 })
    ]
    for (const text of cancels) expect(await h.receive(text, { requester: null })).toBe('consumed')
    await h.runTo(SECOND)
    expect(h.starts()).toEqual([FIRST, SECOND])
  })

  it('does not hold back a member’s later series by a cancellation that came first', async () => {
    const h = await harness()
    for (const over of [{}, { id: '20270105T090000' }, { rule: null }])
      await h.receive(cancel({ sequence: 5, ...over }), { requester: null })
    await h.receive(request())
    await h.runTo(SECOND)
    expect(h.starts()).toEqual([FIRST, SECOND])
  })

  it('gives way to a member’s series with a lower sequence', async () => {
    const h = await harness()
    await h.receive(request({ sequence: 5, code: 'xyz-abcd-efg' }), { requester: null })
    await h.receive(request())
    await h.runTo(FIRST)
    expect(h.joins.map((join) => [join.url.slice(-12), join.requester])).toEqual([[CODE, ALICE]])
    expect(h.notices).toEqual([])
  })
})

describe('the mails Google Calendar sends', () => {
  // Captured from a weekly series, with names, addresses, codes and ids replaced.
  const sample = (name: string) =>
    readFileSync(new URL(`./fixtures/google-calendar/${name}.ics`, import.meta.url), 'utf8')
  const created = sample('01-new-weekly-series')
  const moved = sample('02-one-occurrence-moved')
  const follows = sample('03-this-and-following-new-series')
  const ended = sample('04-this-and-following-old-series-ends')
  const alone = sample('05-invited-to-one-occurrence-only')
  // Written from the standard: Google's own cancellations have not been captured.
  const cancelled = (text: string, stamp: string) =>
    text
      .replace('METHOD:REQUEST', 'METHOD:CANCEL')
      .replace('STATUS:CONFIRMED', 'STATUS:CANCELLED')
      .replace(/DTSTAMP:.*/, `DTSTAMP:${stamp}`)
  const deleted = cancelled(moved, '20261228T061000Z').replaceAll('20270105T', '20270112T')
  const starts = (joins: readonly { at: number; url: string }[]) =>
    joins.map((join) => [new Date(join.at + INVITE_JOIN_LEAD_MS).toISOString().slice(0, 16), join.url.slice(-12)])
  const expected = [
    ['2026-12-29T03:00', 'aaa-aaaa-aaa'],
    ['2027-01-05T06:00', 'aaa-aaaa-aaa'],
    ['2027-01-19T07:00', 'bbb-bbbb-bbb'],
    ['2027-01-26T07:00', 'bbb-bbbb-bbb']
  ]

  it.each([
    ['in the order they came', [created, moved, deleted, follows, ended]],
    ['with the old series’ end before the new one', [created, moved, deleted, ended, follows]],
    ['with the changed occurrences first', [deleted, moved, created, follows, ended]],
    ['with the changed occurrences last', [created, follows, ended, moved, deleted]],
    ['with the first invitation repeated at the end', [created, moved, deleted, follows, ended, created]]
  ])('give one moved, one deleted and "this and following" their due, %s', async (_what, texts) => {
    const h = await harness({ now: at('2026-12-28T07:00:00Z') })
    for (const text of texts) expect(await h.receive(text)).toBe('consumed')
    await h.runTo(at('2027-01-27T00:00:00Z'))
    expect(starts(h.joins)).toEqual(expected)
    expect(h.notices).toEqual([])
  })

  it('about one occurrence alone have the agent join that one and no other', async () => {
    const h = await harness({ now: at('2026-12-28T07:00:00Z') })
    expect(await h.receive(alone)).toBe('consumed')
    await h.runTo(at('2027-01-21T00:00:00Z'))
    expect(starts(h.joins)).toEqual([['2027-01-06T04:00', 'ccc-cccc-ccc']])
  })

  it('about one occurrence alone, then cancelled, have it join nothing', async () => {
    const h = await harness({ now: at('2026-12-28T07:00:00Z') })
    await h.receive(alone)
    expect(await h.receive(cancelled(alone, '20261228T070000Z'))).toBe('consumed')
    await h.runTo(at('2027-01-21T00:00:00Z'))
    expect(h.joins).toEqual([])
  })

  it.each([
    ['with its rule', (text: string) => text],
    ['without its rule', (text: string) => text.replace(/RRULE:.*\r?\n/, '')]
  ])(
    'about a deleted series, %s, end it with its moved occurrence and leave the running meeting',
    async (_what, as) => {
      const h = await harness({ now: at('2026-12-28T07:00:00Z') })
      await h.receive(created)
      await h.receive(moved)
      await h.runTo(at('2026-12-29T03:05:00Z'))
      expect(await h.receive(as(cancelled(created, '20261229T030500Z')))).toBe('consumed')
      expect(await h.rows()).toMatchObject([{ state: 'cancelled', meetingId: expect.any(String) }])
      await h.runTo(at('2027-01-21T00:00:00Z'))
      expect(starts(h.joins)).toEqual([['2026-12-29T03:00', 'aaa-aaaa-aaa']])
    }
  )
})

describe('an occurrence a member changed', () => {
  it('is not changed again by an outsider', async () => {
    const h = await harness()
    await h.receive(request())
    await h.receive(request({ id: '20270105T090000', sequence: 1, title: 'Moved' }))
    await h.receive(request({ id: '20270105T090000', sequence: 2, code: 'xyz-abcd-efg' }), { requester: null })
    await h.runTo(FIRST)
    expect(h.joins.map((join) => [join.url.slice(-12), join.requester])).toEqual([[CODE, ALICE]])
  })
})

describe('what is kept', () => {
  it('forgets a deleted series a month later, and its changed occurrences first', async () => {
    const h = await harness()
    await h.receive(request())
    await h.receive(cancel({ id: '20270112T090000', start: '20270112T090000', sequence: 1 }))
    await h.receive(cancel({ sequence: 2, stamp: '20270103T100000Z' }))
    const kept = async () => (await h.store.meetingSeries.entries(AGENT, UID)).length
    h.clock.now = BEFORE + SERIES_RETENTION_MS
    await h.scheduler.sweep()
    expect(await kept()).toBe(1)
    h.clock.now += 1
    await h.scheduler.sweep()
    expect(await kept()).toBe(0)
  })

  it('goes with the agent', async () => {
    const h = await harness()
    await h.receive(request())
    await h.store.meetingSeries.deleteForAgent(AGENT)
    expect(await h.store.meetingSeries.entries(AGENT, UID)).toEqual([])
  })

  it('lists every camelCase column in canonicalColumns', () => {
    const names = new Set([...MEETING_SERIES_SCHEMA.matchAll(/\b[a-z]+[A-Z][A-Za-z]*\b/g)].map((m) => m[0]))
    const canonical = new Set<string>(canonicalColumns)
    expect([...names].filter((name) => !canonical.has(name))).toEqual([])
  })
})

describe('the starts of a rule', () => {
  const berlin = (rule: string | null, over: Partial<SeriesRecurrence> = {}): SeriesRecurrence => ({
    wallStart: Date.UTC(2027, 0, 5, 9),
    zone: { kind: 'iana', name: 'Europe/Berlin' },
    rule,
    added: [],
    removed: [],
    ...over
  })
  const take = (recurrence: SeriesRecurrence, from: number, n: number) => {
    const starts: string[] = []
    for (const start of seriesStarts(recurrence, from)) {
      starts.push(new Date(start).toISOString().slice(0, 16))
      if (starts.length === n) break
    }
    return starts
  }

  it.each([
    ['FREQ=MONTHLY;BYDAY=1TU', ['2027-01-05T08:00', '2027-02-02T08:00', '2027-03-02T08:00', '2027-04-06T07:00']],
    ['FREQ=WEEKLY;INTERVAL=2;BYDAY=TU,TH;WKST=SU', ['2027-01-05T08:00', '2027-01-07T08:00', '2027-01-19T08:00']],
    ['FREQ=MONTHLY;BYMONTHDAY=-1;COUNT=2', ['2027-01-05T08:00', '2027-01-31T08:00']],
    ['FREQ=YEARLY', ['2027-01-05T08:00', '2028-01-05T08:00']],
    // The bound is an instant, a date that counts to its end, or the wall clock.
    ['FREQ=DAILY;UNTIL=20270106T080000Z', ['2027-01-05T08:00', '2027-01-06T08:00']],
    ['FREQ=DAILY;UNTIL=20270106T075959Z', ['2027-01-05T08:00']],
    ['FREQ=DAILY;UNTIL=20270106', ['2027-01-05T08:00', '2027-01-06T08:00']],
    ['FREQ=DAILY;UNTIL=20270106T090000', ['2027-01-05T08:00', '2027-01-06T08:00']]
  ])('reads %s', (rule, starts) => {
    expect(take(berlin(rule), 0, /COUNT|UNTIL/.test(rule) ? 9 : starts.length)).toEqual(starts)
  })

  it('leaves out what was removed, adds what was added, and finds a far occurrence of an endless series', () => {
    const recurrence = berlin('FREQ=DAILY', { removed: [FIRST + DAY], added: [FIRST + 3 * HOUR, FIRST + 2 * DAY] })
    expect(take(recurrence, FIRST, 4)).toEqual([
      '2027-01-05T08:00',
      '2027-01-05T11:00',
      '2027-01-07T08:00',
      '2027-01-08T08:00'
    ])
    expect(startsAt(recurrence, FIRST + DAY)).toBe(false)
    expect(startsAt(recurrence, at('2041-07-01T07:00:00Z'))).toBe(true)
  })

  it('refuses a rule it cannot read', () => {
    for (const rule of ['', 'FREQ=HOURLY', 'FREQ=WEEKLY;BYDAY=XX;INTERVAL=0', `FREQ=DAILY;X=${'x'.repeat(3000)}`])
      expect([rule.slice(0, 40), readableRecurrence(berlin(rule))]).toEqual([rule.slice(0, 40), false])
  })

  it('reads a series in a zone the calendar defines itself, with its exceptions in either form', () => {
    const text = calendar(
      'REQUEST',
      ['BEGIN:VTIMEZONE', 'TZID:Pacific Standard Time'],
      ['BEGIN:STANDARD', 'DTSTART:16010101T020000', 'TZOFFSETFROM:-0700', 'TZOFFSETTO:-0800'],
      ['RRULE:FREQ=YEARLY;INTERVAL=1;BYDAY=1SU;BYMONTH=11', 'END:STANDARD'],
      ['BEGIN:DAYLIGHT', 'DTSTART:16010101T020000', 'TZOFFSETFROM:-0800', 'TZOFFSETTO:-0700'],
      ['RRULE:FREQ=YEARLY;INTERVAL=1;BYDAY=2SU;BYMONTH=3', 'END:DAYLIGHT', 'END:VTIMEZONE'],
      event({ extra: ['EXDATE;TZID=Pacific Standard Time:20270309T090000,20270323T090000', 'EXDATE:20270330T160000Z'] })
    ).replaceAll('Europe/Berlin', 'Pacific Standard Time')
    const read = readMeetingInvite(text)
    if (read.kind !== 'series') throw new Error(read.kind)
    expect(take(read.events[0]!.recurrence!, at('2027-03-01T00:00:00Z'), 3)).toEqual([
      '2027-03-02T17:00',
      '2027-03-16T16:00',
      '2027-04-06T16:00'
    ])
  })
})

describe('what is to come, for the console', () => {
  const single = 'single-1@example.test'
  const listed = async (h: Awaited<ReturnType<typeof harness>>) =>
    (await h.scheduler.upcoming(AGENT)).map(({ id: _id, ...event }) => event)
  const one = (startsAt: number, title = 'Weekly planning', repeats = true, inviterUserId = 'user-alice') => ({
    startsAt: new Date(startsAt).toISOString(),
    title,
    repeats,
    inviterUserId
  })

  it('has one row per event by its next start, and nothing else of the mail', async () => {
    const h = await harness()
    await h.receive(request())
    await h.receive(request({ uid: single, rule: null, start: '20270104T130000', title: 'Budget' }), { requester: BOB })
    const events = await h.scheduler.upcoming(AGENT)
    expect(events).toEqual([
      { id: expect.stringMatching(/^[0-9a-f]{32}$/), ...one(at('2027-01-04T12:00:00Z'), 'Budget', false, 'user-bob') },
      { id: expect.stringMatching(/^[0-9a-f]{32}$/), ...one(FIRST) }
    ])
    expect(JSON.stringify(events)).not.toMatch(/example|abc-defg|email/)
  })

  it('moves a series on when its occurrence is being joined, with changed and cancelled occurrences counted', async () => {
    const h = await harness()
    await h.receive(request())
    const { id } = (await h.scheduler.upcoming(AGENT))[0]!
    await h.receive(cancel({ id: '20270112T090000', sequence: 1 }))
    await h.receive(request({ id: '20270119T090000', start: '20270120T110000', title: 'Moved', sequence: 1 }))
    await h.runTo(FIRST - INVITE_JOIN_LEAD_MS)
    expect(h.joins).toHaveLength(1)
    expect(await listed(h)).toEqual([one(at('2027-01-20T10:00:00Z'), 'Moved')])
    expect((await h.scheduler.upcoming(AGENT))[0]!.id).toBe(id)
    await h.runTo(at('2027-01-20T10:00:00Z'))
    expect(await listed(h)).toEqual([one(FOURTH)])
  })

  it('does not say of the one occurrence the agent was invited to that it repeats', async () => {
    const h = await harness()
    await h.receive(request({ id: '20270112T090000', start: '20270112T090000' }))
    expect(await listed(h)).toEqual([one(SECOND, 'Weekly planning', false)])
  })

  it('leaves out what is not joined: cancelled, joined, over, from outside, or with Meetings off', async () => {
    const h = await harness()
    await h.receive(request())
    await h.receive(request({ uid: single, rule: null }))
    await h.receive(request({ uid: 'outside@example.test', rule: null }), { requester: null })
    expect(await listed(h)).toHaveLength(2)
    h.state.meetings = false
    expect(await listed(h)).toEqual([])
    h.state.meetings = true
    await h.receive(cancel({ rule: 'FREQ=WEEKLY;BYDAY=TU', sequence: 1 }))
    expect(await listed(h)).toEqual([one(FIRST, 'Weekly planning', false)])
    await h.runTo(FIRST - INVITE_JOIN_LEAD_MS)
    expect(h.joins).toHaveLength(1)
    expect(await listed(h)).toEqual([])
  })

  it('answers the console over the daemon’s connection, and refuses for an agent it does not have', async () => {
    const h = await harness()
    await h.receive(request())
    const agentId = '3c4d5e6f-7081-4293-a4b5-c6d7e8f90a1b'
    const ask = async (events: Awaited<ReturnType<typeof h.scheduler.upcoming>> | undefined) => {
      const replies: unknown[] = []
      const wire = {
        reply: (_req: unknown, type: string, payload: unknown) => void replies.push({ type, payload }),
        sendError: (_corr: string, code: string) => void replies.push({ error: code })
      } as unknown as ControlWire
      const deps = { meetingUpcoming: async () => events } as unknown as Parameters<
        NonNullable<ReturnType<typeof CONTROL_HANDLERS.get>>
      >[1]
      await CONTROL_HANDLERS.get('meeting/upcoming')!(
        { id: 'f-1', type: 'meeting/upcoming', payload: { agentId } } as unknown as AnyFrame,
        deps,
        wire
      )
      return replies
    }
    const events = await h.scheduler.upcoming(AGENT)
    expect(await ask(events)).toEqual([{ type: 'meeting/upcoming/ok', payload: { events } }])
    expect(MeetingUpcomingOk.parse({ events })).toEqual({ events })
    expect(await ask(undefined)).toEqual([{ error: 'SCOPE_DENIED' }])
  })
})
