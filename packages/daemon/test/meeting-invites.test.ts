// Joining from a calendar invite (meeting-notetaker.md §7): request, update, cancel, sequence, the sweep and its restart, and dedup.
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentMeetingsSpec } from '@agentconnect.md/protocol'
import type { ReadAsker } from '../src/assistant/place-access.js'
import {
  INVITE_JOIN_LEAD_MS,
  INVITE_RETENTION_MS,
  INVITE_SERVICE_RETRY_MS,
  inviteIdempotencyKey,
  MeetingInviteScheduler,
  type InviteMail,
  type InviteServiceJoin,
  type InviteServicePort,
  type MeetingInvitesDeps
} from '../src/meetings/invites.js'
import { Meetings, type MeetingJoinRequest, type MeetingJoinResult } from '../src/meetings/service.js'
import type { LocalStore } from '../src/store/local-store.js'
import { MEETING_INVITE_SCHEMA, type MeetingInviteRow } from '../src/store/meeting-invites.js'
import { canonicalColumns } from '../src/store/postgres-dialect.js'
import { openTestStore } from './store-support.js'

const AGENT = 'agent-a'
const SPEC: AgentMeetingsSpec = {
  location: { kind: 'computer', computerId: '11111111-1111-4111-8111-111111111111' },
  displayName: 'Notetaker',
  notes: true
}
const ALICE: ReadAsker = { kind: 'console', userId: 'user-alice' }
const START = Date.parse('2026-12-16T15:00:00Z')
const END = Date.parse('2026-12-16T16:00:00Z')
const KEY = 'email:group:m1@corp.example.test:m1@corp.example.test:agent-a'

const utc = (ms: number) =>
  new Date(ms)
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}/, '')

function ics(
  over: { method?: string; sequence?: number; start?: number; end?: number; code?: string; extra?: string[] } = {}
): string {
  return [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    ...(over.method === undefined ? ['METHOD:REQUEST'] : over.method ? [`METHOD:${over.method}`] : []),
    'BEGIN:VEVENT',
    'UID:event-1@example.test',
    `DTSTART:${utc(over.start ?? START)}`,
    `DTEND:${utc(over.end ?? END)}`,
    `SEQUENCE:${over.sequence ?? 0}`,
    'SUMMARY:Release planning',
    'ORGANIZER;CN=Alice:mailto:alice@corp.example.test',
    'ATTENDEE:mailto:helper@mail.example.test',
    'ATTENDEE:mailto:bob@corp.example.test',
    `LOCATION:https://meet.google.com/${over.code ?? 'abc-defg-hij'}`,
    ...(over.extra ?? []),
    'END:VEVENT',
    'END:VCALENDAR'
  ].join('\r\n')
}

const mail = (text: string, over: Partial<InviteMail> = {}): InviteMail => ({
  agentId: AGENT,
  calendar: { method: 'REQUEST', text },
  requester: ALICE,
  requesterName: 'Alice',
  conversation: {
    integrationId: 'int-email',
    platform: 'email',
    channel: 'group:m1@corp.example.test',
    thread: 'm1@corp.example.test',
    isDm: false,
    isGroupDm: true
  },
  sessionKey: KEY,
  ...over
})

const stores = new Set<LocalStore>()
let schedulers: MeetingInviteScheduler[] = []
afterEach(async () => {
  for (const scheduler of schedulers) scheduler.stop()
  schedulers = []
  for (const open of stores) await open.close()
  stores.clear()
})

async function newStore(): Promise<LocalStore> {
  const opened = await openTestStore()
  stores.add(opened)
  return opened
}

interface Harness {
  scheduler: MeetingInviteScheduler
  store: LocalStore
  clock: { now: number }
  joins: MeetingJoinRequest[]
  notices: { invite: MeetingInviteRow; text: string }[]
  timers: { fn: () => void; ms: number }[]
  setSpec(spec: AgentMeetingsSpec | undefined): void
  row(): Promise<MeetingInviteRow | undefined>
}

async function harness(
  opts: {
    store?: LocalStore
    now?: number
    join?: (req: MeetingJoinRequest) => Promise<MeetingJoinResult>
    served?: boolean
    mayRun?: boolean
    service?: InviteServicePort
    isMember?: (requester: ReadAsker) => Promise<boolean>
    isMemberAddress?: (agentId: string, address: string) => Promise<boolean>
  } = {}
): Promise<Harness> {
  const s = opts.store ?? (await newStore())
  const clock = { now: opts.now ?? START - 2 * 60 * 60_000 }
  const joins: MeetingJoinRequest[] = []
  const notices: Harness['notices'] = []
  const timers: Harness['timers'] = []
  let spec: AgentMeetingsSpec | undefined = SPEC
  const deps: MeetingInvitesDeps = {
    invites: () => s.meetingInvites,
    series: () => s.meetingSeries,
    join:
      opts.join ??
      (async (req) => {
        joins.push(req)
        return {
          meetingId: `00000000-0000-4000-8000-00000000000${joins.length}`,
          code: req.code,
          link: `https://meet.google.com/${req.code}`,
          state: 'joining',
          attempts: 0,
          startedAt: new Date(clock.now).toISOString(),
          existing: false,
          message: 'joining'
        }
      }),
    served: () => opts.served ?? true,
    ...(opts.service ? { service: opts.service } : {}),
    spec: () => spec,
    agents: () => [{ id: AGENT }],
    mayRun: () => opts.mayRun ?? true,
    orgFor: () => 'org-1',
    isMember: async (_agentId, requester) => (await opts.isMember?.(requester)) ?? true,
    isMemberAddress: opts.isMemberAddress ?? (async () => false),
    zoneOf: async () => undefined,
    sessionId: async () => 'session-1',
    notify: async (invite, text) => {
      notices.push({ invite, text })
      return true
    },
    now: () => clock.now,
    setTimer: (fn, ms) => {
      const timer = { fn, ms }
      timers.push(timer)
      return timer
    },
    clearTimer: (timer) => {
      const at = timers.indexOf(timer as (typeof timers)[number])
      if (at >= 0) timers.splice(at, 1)
    },
    log: { info: () => undefined, warn: () => undefined, debug: () => undefined }
  }
  const scheduler = new MeetingInviteScheduler(deps)
  schedulers.push(scheduler)
  return {
    scheduler,
    store: s,
    clock,
    joins,
    notices,
    timers,
    setSpec: (next) => (spec = next),
    row: () => s.meetingInvites.get(AGENT, 'event-1@example.test')
  }
}

describe('receiving an invite', () => {
  it('schedules a request with the event, its people, the sender and the conversation, and consumes it', async () => {
    const h = await harness()
    expect(await h.scheduler.receive(mail(ics()))).toBe('consumed')
    expect(await h.row()).toMatchObject({
      code: 'abc-defg-hij',
      startAt: START,
      endAt: END,
      title: 'Release planning',
      organizer: 'alice@corp.example.test',
      attendees: ['alice@corp.example.test', 'helper@mail.example.test', 'bob@corp.example.test'],
      sequence: 0,
      requester: ALICE,
      requesterName: 'Alice',
      conversation: { platform: 'email', channel: 'group:m1@corp.example.test', integrationId: 'int-email' },
      sessionKey: KEY,
      state: 'scheduled',
      meetingId: null
    })
    expect(h.joins).toEqual([])
  })

  it('keeps no requester for someone outside the organization, and a missing METHOD reads as a request', async () => {
    const h = await harness()
    expect(
      await h.scheduler.receive(mail(ics({ method: '' }), { requester: null, calendar: { text: ics({ method: '' }) } }))
    ).toBe('consumed')
    expect((await h.row())?.requester).toBeNull()
  })

  it('takes a change or a cancellation from a member only, and leaves the stored invite as it is otherwise', async () => {
    const h = await harness()
    await h.scheduler.receive(mail(ics()))
    const stored = await h.row()
    const link = ics({ sequence: 9 }).replaceAll('abc-defg-hij', 'xyz-abcd-efg')
    for (const text of [link, ics({ method: 'CANCEL', sequence: 9 })])
      expect(await h.scheduler.receive(mail(text, { requester: null }))).toBe('consumed')
    expect(await h.row()).toEqual(stored)
    expect(await h.scheduler.receive(mail(ics({ method: 'CANCEL', sequence: 1 })))).toBe('consumed')
    expect((await h.row())?.state).toBe('cancelled')
  })

  it('is taken over by the member who moves the event once its first sender has left', async () => {
    const bob = { kind: 'console', userId: 'user-bob' } as const
    const h = await harness({ isMember: async (requester) => requester.userId === bob.userId })
    await h.scheduler.receive(mail(ics()))
    const moved = mail(ics({ sequence: 1, start: START + 60_000 }), { requester: bob, sessionKey: 'another-key' })
    await h.scheduler.receive(moved)
    expect(await h.row()).toMatchObject({ requester: bob, sessionKey: 'another-key' })
  })

  it('keeps no cancellation from outside for an invitation still to come', async () => {
    const h = await harness()
    await h.scheduler.receive(mail(ics({ method: 'CANCEL', sequence: 9 }), { requester: null }))
    expect(await h.scheduler.receive(mail(ics()))).toBe('consumed')
    expect((await h.row())?.state).toBe('scheduled')
  })

  it('lets a member’s invite or cancellation replace one from outside, whatever its sequence', async () => {
    const h = await harness()
    const outside = async () => await h.scheduler.receive(mail(ics({ sequence: 9 }), { requester: null }))
    await outside()
    expect(await h.scheduler.receive(mail(ics({ method: 'CANCEL' })))).toBe('consumed')
    expect(await h.row()).toBeUndefined()
    const other = await harness()
    await other.scheduler.receive(mail(ics({ sequence: 9 }), { requester: null }))
    await other.scheduler.receive(mail(ics()))
    expect(await other.row()).toMatchObject({ sequence: 0, requester: mail(ics()).requester })
  })

  it('leaves as ordinary mail: no Meet link, ended, the switch off, no Meetings, a stray cancel', async () => {
    const h = await harness()
    const noLink = ics().replace('LOCATION:https://meet.google.com/abc-defg-hij', 'LOCATION:Room 4')
    expect(await h.scheduler.receive(mail(noLink))).toBe('ordinary')
    h.clock.now = END
    expect(await h.scheduler.receive(mail(ics()))).toBe('ordinary')
    h.clock.now = START - 60 * 60_000
    expect(await h.scheduler.receive(mail(ics({ method: 'CANCEL' })))).toBe('ordinary')
    h.setSpec(undefined)
    expect(await h.scheduler.receive(mail(ics()))).toBe('ordinary')
    const off = await harness({ served: false })
    expect(await off.scheduler.receive(mail(ics()))).toBe('ordinary')
    expect(await h.row()).toBeUndefined()
  })

  it('takes an equal or higher sequence as the update and ignores a lower one', async () => {
    const h = await harness()
    await h.scheduler.receive(mail(ics({ sequence: 1 })))
    const later = START + 30 * 60_000
    expect(await h.scheduler.receive(mail(ics({ sequence: 2, start: later, end: later + 3_600_000 })))).toBe('consumed')
    expect(await h.row()).toMatchObject({ sequence: 2, startAt: later })
    expect(await h.scheduler.receive(mail(ics({ sequence: 1 })))).toBe('consumed')
    expect(await h.row()).toMatchObject({ sequence: 2, startAt: later })
    expect(
      await h.scheduler.receive(mail(ics({ sequence: 2, code: 'xyz-abcd-efg', start: later, end: later + 3_600_000 })))
    ).toBe('consumed')
    expect((await h.row())?.code).toBe('xyz-abcd-efg')
  })

  it('stays in the first sender’s conversation when somebody else moves the event', async () => {
    const h = await harness()
    await h.scheduler.receive(mail(ics()))
    const later = START + 30 * 60_000
    const elsewhere = {
      requester: { kind: 'console', userId: 'user-bob' } as const,
      conversation: { platform: 'email', channel: 'dm:bob@corp.example.test', isDm: true },
      sessionKey: 'another-key'
    }
    await h.scheduler.receive(mail(ics({ sequence: 1, start: later, end: later + 3_600_000 }), elsewhere))
    expect(await h.row()).toMatchObject({
      startAt: later,
      requester: ALICE,
      conversation: { channel: 'group:m1@corp.example.test' },
      sessionKey: KEY
    })
  })

  it('cancels a scheduled join, and a later request schedules it again', async () => {
    const h = await harness()
    await h.scheduler.receive(mail(ics()))
    expect(await h.scheduler.receive(mail(ics({ method: 'CANCEL', sequence: 1 })))).toBe('consumed')
    expect((await h.row())?.state).toBe('cancelled')
    // The original request arriving late changes nothing.
    expect(await h.scheduler.receive(mail(ics({ sequence: 1 })))).toBe('consumed')
    expect((await h.row())?.state).toBe('cancelled')
    await h.scheduler.receive(mail(ics({ sequence: 2 })))
    expect((await h.row())?.state).toBe('scheduled')
  })

  it('leaves a live meeting running when its invite is cancelled', async () => {
    const h = await harness({ now: START - 30_000 })
    await h.scheduler.receive(mail(ics()))
    await h.scheduler.sweep()
    expect((await h.row())?.state).toBe('joined')
    const { meetingId } = (await h.row())!
    expect(meetingId).toBeTruthy()
    expect(await h.scheduler.receive(mail(ics({ method: 'CANCEL', sequence: 1 })))).toBe('consumed')
    // It is still that meeting's row, and says that the event is off.
    expect(await h.row()).toMatchObject({ state: 'cancelled', meetingId })
  })
})

describe('the invite sweep', () => {
  it('joins a minute before the start, as the sender, titled and with the attendees', async () => {
    const h = await harness()
    await h.scheduler.receive(mail(ics()))
    h.clock.now = START - INVITE_JOIN_LEAD_MS - 1
    await h.scheduler.sweep()
    expect(h.joins).toEqual([])
    h.clock.now = START - INVITE_JOIN_LEAD_MS
    await h.scheduler.sweep()
    expect(h.joins).toEqual([
      {
        agentId: AGENT,
        orgId: 'org-1',
        code: 'abc-defg-hij',
        requester: ALICE,
        requesterName: 'Alice',
        session: { key: KEY, id: 'session-1' },
        title: 'Release planning',
        attendees: ['alice@corp.example.test', 'helper@mail.example.test', 'bob@corp.example.test']
      }
    ])
    expect(await h.row()).toMatchObject({ state: 'joined', meetingId: '00000000-0000-4000-8000-000000000001' })
    await h.scheduler.sweep()
    expect(h.joins).toHaveLength(1)
  })

  it('joins an event already in progress at once', async () => {
    const h = await harness({ now: START + 10 * 60_000 })
    h.scheduler.start()
    await h.scheduler.receive(mail(ics()))
    await expect.poll(() => h.joins.length).toBe(1)
    await expect.poll(async () => (await h.row())?.state).toBe('joined')
  })

  it('arms for the next join, sleeps at most a minute, also with nothing scheduled or an unreadable store', async () => {
    const h = await harness()
    h.scheduler.start()
    await h.scheduler.sweep()
    await expect.poll(() => h.timers.map((timer) => timer.ms)).toEqual([60_000])
    await h.scheduler.receive(mail(ics()))
    await expect.poll(() => h.timers.at(-1)?.ms).toBe(60_000)
    const fire = () => h.timers.splice(-1, 1)[0]!.fn()
    h.clock.now = START - INVITE_JOIN_LEAD_MS - 20_000
    fire()
    await expect.poll(() => h.timers.at(-1)?.ms).toBe(20_000)
    expect(h.timers).toHaveLength(1)
    h.clock.now = START - INVITE_JOIN_LEAD_MS
    fire()
    await expect.poll(() => h.joins.length).toBe(1)
    await expect.poll(() => h.timers.map((timer) => timer.ms)).toEqual([60_000])
    vi.spyOn(h.store.meetingInvites, 'nextStart').mockRejectedValue(new Error('store unavailable'))
    fire()
    await expect.poll(() => h.timers.map((timer) => timer.ms)).toEqual([60_000])
  })

  it('leaves a replacement written while a join runs for its own time', async () => {
    let release: ((result: MeetingJoinResult) => void) | undefined
    const h = await harness({
      now: START - 30_000,
      join: () => new Promise<MeetingJoinResult>((resolve) => (release = resolve))
    })
    await h.scheduler.receive(mail(ics()))
    const sweep = h.scheduler.sweep()
    await expect.poll(() => release).toBeDefined()
    const later = START + 2 * 60 * 60_000
    await h.scheduler.receive(mail(ics({ sequence: 1, start: later, end: later + 3_600_000 })))
    release!({ state: 'failed', reason: 'unsupported', message: 'cannot join' })
    await sweep
    expect(await h.row()).toMatchObject({ state: 'scheduled', startAt: later, sequence: 1 })
    expect(h.notices).toEqual([])
  })

  it('survives a restart: a new scheduler over the same store joins what was scheduled', async () => {
    const first = await harness()
    await first.scheduler.receive(mail(ics()))
    first.scheduler.stop()
    const next = await harness({ store: first.store, now: START - 10_000 })
    await next.scheduler.sweep()
    expect(next.joins.map((j) => j.code)).toEqual(['abc-defg-hij'])
    expect((await next.row())?.state).toBe('joined')
  })

  it('skips an invite whose agent has no Meetings at its start, or whose event ended unjoined', async () => {
    const h = await harness()
    await h.scheduler.receive(mail(ics()))
    h.setSpec(undefined)
    h.clock.now = START
    await h.scheduler.sweep()
    expect((await h.row())?.state).toBe('skipped')
    expect(h.joins).toEqual([])
    const late = await harness()
    await late.scheduler.receive(mail(ics()))
    late.clock.now = END
    await late.scheduler.sweep()
    expect((await late.row())?.state).toBe('skipped')
  })

  it('waits while the Control Plane does not serve meetings or another member runs the agent', async () => {
    for (const opts of [{ served: false }, { mayRun: false }]) {
      const h = await harness()
      await h.store.meetingInvites.put({
        agentId: AGENT,
        uid: 'event-1@example.test',
        code: 'abc-defg-hij',
        startAt: START,
        endAt: END,
        title: null,
        organizer: null,
        attendees: [],
        sequence: 0,
        requester: ALICE,
        requesterName: null,
        conversation: { platform: 'email', channel: 'dm:alice@corp.example.test', isDm: true },
        sessionKey: KEY,
        state: 'scheduled',
        meetingId: null,
        hosted: null,
        createdAt: 1,
        updatedAt: 1
      })
      const waiting = await harness({ ...opts, store: h.store, now: START })
      await waiting.scheduler.sweep()
      expect(waiting.joins).toEqual([])
      expect((await waiting.row())?.state).toBe('scheduled')
    }
  })

  it('tells the conversation when the join is refused', async () => {
    const h = await harness({
      now: START,
      join: async () => ({ state: 'failed', reason: 'no_credential', message: 'Meetings need an OpenAI key.' })
    })
    await h.scheduler.receive(mail(ics()))
    await h.scheduler.sweep()
    expect((await h.row())?.state).toBe('failed')
    expect(h.notices).toHaveLength(1)
    expect(h.notices[0]!.text).toContain('"Release planning" (Google Meet abc-defg-hij)')
    expect(h.notices[0]!.text).toContain('Meetings need an OpenAI key.')
  })

  it('joins only for a member: an outsider or someone who left is refused, an unanswered question waits', async () => {
    const left = await harness({ isMember: async () => false })
    await left.scheduler.receive(mail(ics()))
    const outside = await harness()
    await outside.scheduler.receive(mail(ics(), { requester: null }))
    for (const h of [left, outside]) {
      h.clock.now = START
      await h.scheduler.sweep()
      expect(h.joins).toEqual([])
      expect((await h.row())?.state).toBe('failed')
      expect(h.notices.map((n) => n.text)).toEqual([expect.stringContaining('someone outside the organization')])
    }
    const asked: unknown[] = []
    const service: InviteServicePort = {
      served: () => true,
      join: async (req) => {
        asked.push(req)
        return { kind: 'joined', meetingId: '00000000-0000-4000-8000-000000000001' }
      }
    }
    const gone = await harness({ service, isMember: async () => false })
    await gone.scheduler.receive(mail(ics()))
    gone.clock.now = START
    await gone.scheduler.sweep()
    expect([asked.length, (await gone.row())?.state]).toEqual([0, 'failed'])
    let away = true
    const waits = await harness({
      isMember: async () => {
        if (away) throw new Error('the Control Plane is away')
        return true
      }
    })
    await waits.scheduler.receive(mail(ics()))
    waits.clock.now = START
    await waits.scheduler.sweep()
    expect([(await waits.row())?.state, waits.joins.length]).toEqual(['scheduled', 0])
    away = false
    await waits.scheduler.sweep()
    expect([(await waits.row())?.state, waits.joins.length]).toEqual(['joined', 1])
  })

  it('drops invites a day after their event ended', async () => {
    const h = await harness({ now: START })
    await h.scheduler.receive(mail(ics()))
    await h.scheduler.sweep()
    h.clock.now = END + INVITE_RETENTION_MS + 1
    await h.scheduler.sweep()
    expect(await h.row()).toBeUndefined()
    await h.scheduler.receive(mail(ics({ start: h.clock.now + 3_600_000, end: h.clock.now + 7_200_000 })))
    expect(await h.store.meetingInvites.deleteForAgent(AGENT)).toBe(1)
  })
})

describe('an invite and a manual join of the same meeting', () => {
  it('collapse into one meeting, which keeps the first requester', async () => {
    const s = await newStore()
    const clock = { now: START - 30_000 }
    const meetings = new Meetings({
      records: () => s.meetings,
      ownerId: () => undefined,
      served: () => true,
      spec: () => SPEC,
      agentName: () => 'Ada',
      hasCredential: async () => true,
      computer: {
        wake: async () => undefined,
        connect: async () => ({
          call: async (_name, args) => ({
            content: [
              { type: 'text', text: JSON.stringify({ meetingId: args.meetingId, state: 'waiting', attempts: 1 }) }
            ]
          }),
          close: async () => undefined
        })
      },
      notify: async () => true,
      now: () => clock.now,
      sleep: () => new Promise((resolve) => setTimeout(resolve, 5)),
      log: { info: () => undefined, warn: () => undefined, debug: () => undefined }
    })
    try {
      const bob: ReadAsker = { kind: 'member', platform: 'slack', integrationId: 'int-1', userId: 'U0BOB' }
      const manual = await meetings.join({
        agentId: AGENT,
        orgId: 'org-1',
        code: 'abc-defg-hij',
        requester: bob,
        session: { key: 'slack:C1:1.1:agent-a', id: 'session-2' }
      })
      if (!('meetingId' in manual)) throw new Error(manual.message)
      const h = await harness({ store: s, now: clock.now, join: (req) => meetings.join(req) })
      await h.scheduler.receive(mail(ics()))
      await h.scheduler.sweep()
      const row = await h.row()
      expect(row).toMatchObject({ state: 'joined', meetingId: manual.meetingId })
      const record = await s.meetings.get(AGENT, manual.meetingId)
      expect(record).toMatchObject({ requester: bob, title: null, attendees: null })
      expect(await s.meetings.live({ agentIds: [AGENT] })).toHaveLength(1)
    } finally {
      await meetings.stop()
    }
  })

  it('records the title and attendees on a meeting the invite started', async () => {
    const s = await newStore()
    const clock = { now: START - 30_000 }
    const meetings = new Meetings({
      records: () => s.meetings,
      ownerId: () => undefined,
      served: () => true,
      spec: () => SPEC,
      agentName: () => 'Ada',
      hasCredential: async () => true,
      computer: {
        wake: async () => undefined,
        connect: async () => ({
          call: async (_name, args) => ({
            content: [
              { type: 'text', text: JSON.stringify({ meetingId: args.meetingId, state: 'waiting', attempts: 1 }) }
            ]
          }),
          close: async () => undefined
        })
      },
      notify: async () => true,
      now: () => clock.now,
      sleep: () => new Promise((resolve) => setTimeout(resolve, 5)),
      log: { info: () => undefined, warn: () => undefined, debug: () => undefined }
    })
    try {
      const h = await harness({ store: s, now: clock.now, join: (req) => meetings.join(req) })
      await h.scheduler.receive(mail(ics()))
      await h.scheduler.sweep()
      const row = await h.row()
      const record = await s.meetings.get(AGENT, row!.meetingId!)
      expect(record).toMatchObject({
        requester: ALICE,
        title: 'Release planning',
        attendees: ['alice@corp.example.test', 'helper@mail.example.test', 'bob@corp.example.test'],
        sessionKey: KEY
      })
    } finally {
      await meetings.stop()
    }
  })
})

describe('an invite through the meeting service (google-meeting-service.md §13)', () => {
  type ServiceJoin = Parameters<InviteServicePort['join']>[0]
  const service = (answer: (req: ServiceJoin) => InviteServiceJoin, served = true) => {
    const calls: ServiceJoin[] = []
    const port: InviteServicePort = {
      served: () => served,
      join: async (req) => {
        calls.push(req)
        return answer(req)
      }
    }
    return { port, calls }
  }
  const MEETING = '00000000-0000-4000-8000-0000000000aa'

  it('keys a join by the event, the meeting and its start, so a moved event is a new join', () => {
    const key = inviteIdempotencyKey({ uid: 'event-1@example.test', code: 'abc-defg-hij', startAt: START })
    expect(key).toMatch(/^[0-9a-f]{64}$/)
    expect(inviteIdempotencyKey({ uid: 'event-1@example.test', code: 'abc-defg-hij', startAt: START })).toBe(key)
    expect(inviteIdempotencyKey({ uid: 'event-1@example.test', code: 'abc-defg-hij', startAt: START + 1 })).not.toBe(
      key
    )
    expect(inviteIdempotencyKey({ uid: 'event-1@example.test', code: 'xyz-abcd-efg', startAt: START })).not.toBe(key)
    expect(inviteIdempotencyKey({ uid: 'event-2@example.test', code: 'abc-defg-hij', startAt: START })).not.toBe(key)
  })

  it('calls the service instead of the first build, as the sender, with the key', async () => {
    const { port, calls } = service(() => ({ kind: 'joined', meetingId: MEETING }))
    const h = await harness({ service: port, served: false })
    expect(await h.scheduler.receive(mail(ics()))).toBe('consumed')
    h.clock.now = START - INVITE_JOIN_LEAD_MS
    await h.scheduler.sweep()
    expect(h.joins).toEqual([])
    expect(calls).toEqual([
      {
        agentId: AGENT,
        asker: { ...mail('').conversation, key: KEY },
        hosted: 'other',
        requester: ALICE,
        url: 'https://meet.google.com/abc-defg-hij',
        idempotencyKey: inviteIdempotencyKey({ uid: 'event-1@example.test', code: 'abc-defg-hij', startAt: START })
      }
    ])
    expect(await h.row()).toMatchObject({ state: 'joined', meetingId: MEETING })
  })

  it.each([
    ['a member organizes it and the link is its own', true, true, 'ours'],
    ['somebody else organizes it', true, false, 'other'],
    ['the link is only written into it', false, true, 'other']
  ])('takes a meeting for the organization’s own only when it is: %s', async (_what, own, member, hosted) => {
    const { port, calls } = service(() => ({ kind: 'joined', meetingId: MEETING }))
    const asked: string[] = []
    const isMemberAddress = async (_agentId: string, address: string) => {
      asked.push(address)
      return member
    }
    const h = await harness({ service: port, now: START, isMemberAddress })
    const extra = own ? ['X-GOOGLE-CONFERENCE:https://meet.google.com/abc-defg-hij'] : []
    await h.scheduler.receive(mail(ics({ extra })))
    await h.scheduler.sweep()
    expect(calls.map((call) => call.hosted)).toEqual([hosted])
    expect(asked).toEqual(own ? ['alice@corp.example.test'] : [])
  })

  it('takes nobody’s word for whose meeting it is while that cannot be asked', async () => {
    const { port, calls } = service(() => ({ kind: 'joined', meetingId: MEETING }))
    const isMemberAddress = async () => await Promise.reject<boolean>(new Error('away'))
    const h = await harness({ service: port, now: START, isMemberAddress })
    await h.scheduler.receive(mail(ics({ extra: ['X-GOOGLE-CONFERENCE:https://meet.google.com/abc-defg-hij'] })))
    await h.scheduler.sweep()
    expect(calls.map((call) => call.hosted)).toEqual(['other'])
  })

  it('asks again while the service cannot answer, and refuses five minutes after the start', async () => {
    const { port, calls } = service(() => ({ kind: 'retry', message: 'Meetings cannot be reached right now.' }))
    const h = await harness({ service: port, now: START })
    await h.scheduler.receive(mail(ics()))
    await h.scheduler.sweep()
    h.clock.now = START + INVITE_SERVICE_RETRY_MS - 1
    await h.scheduler.sweep()
    expect(calls).toHaveLength(2)
    expect((await h.row())?.state).toBe('scheduled')
    expect(h.notices).toEqual([])
    h.clock.now = START + INVITE_SERVICE_RETRY_MS
    await h.scheduler.sweep()
    expect((await h.row())?.state).toBe('failed')
    expect(h.notices).toHaveLength(1)
    expect(h.notices[0]!.text).toContain('Meetings cannot be reached right now.')
  })

  it('tells the conversation of a refusal, such as the notetaker already being there from elsewhere', async () => {
    const { port } = service(() => ({
      kind: 'refused',
      message: 'the organization’s notetaker is already in that meeting from another conversation.'
    }))
    const h = await harness({ service: port, now: START })
    await h.scheduler.receive(mail(ics()))
    await h.scheduler.sweep()
    expect((await h.row())?.state).toBe('failed')
    expect(h.notices[0]!.text).toContain('already in that meeting from another conversation')
  })

  it('refuses an invite with no member behind it without asking the service', async () => {
    const { port, calls } = service(() => ({ kind: 'joined', meetingId: MEETING }))
    const h = await harness({ service: port, now: START })
    await h.scheduler.receive(mail(ics(), { requester: null }))
    await h.scheduler.sweep()
    expect(calls).toEqual([])
    expect((await h.row())?.state).toBe('failed')
    expect(h.notices[0]!.text).toContain('outside the organization')
  })

  it('a moved event joins again under its new key', async () => {
    const { port, calls } = service(() => ({ kind: 'joined', meetingId: MEETING.replace('aa', `a${calls.length}`) }))
    const h = await harness({ service: port, now: START })
    await h.scheduler.receive(mail(ics()))
    await h.scheduler.sweep()
    await h.scheduler.receive(mail(ics({ sequence: 1, start: START + 60_000, end: END + 60_000 })))
    h.clock.now = START + 60_000
    await h.scheduler.sweep()
    expect(calls).toHaveLength(2)
    expect(calls[1]!.idempotencyKey).not.toBe(calls[0]!.idempotencyKey)
  })
})

describe('the invite table', () => {
  it('lists every camelCase column in canonicalColumns', () => {
    const names = new Set([...MEETING_INVITE_SCHEMA.matchAll(/\b[a-z]+[A-Z][A-Za-z]*\b/g)].map((m) => m[0]))
    const canonical = new Set<string>(canonicalColumns)
    expect([...names].filter((name) => !canonical.has(name))).toEqual([])
  })
})
