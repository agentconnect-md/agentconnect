// A Google Calendar invite mailed to the agent (google-meeting-service.md §13): admitted, scheduled without a turn, and joined a minute before its start.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FakeClock } from '@agentconnect.md/connection'
import {
  EMAIL_MEMBERS_V1_FEATURE,
  MEETING_SERVICE_FEATURE,
  READ_ACCESS_V1_FEATURE,
  type AgentMeetingsSpec,
  type WireEmailAdapterExt
} from '@agentconnect.md/protocol'
import { Daemon } from '../src/daemon.js'

const AGENT = 'mail-bot'
const INTEGRATION = 'int-email'
const BOT = '8f0a1c62-9a0f-4c6e-8b2b-7d3f5a1c0003'
const ADDRESS = 'helper@mail.example.test'
const ALICE = 'alice@corp.example.test'
const UID = '0a1b2c3d4e5f6a7b8c9d0e1f2a@google.com'
const SPEC: AgentMeetingsSpec = {
  location: { kind: 'daemon' },
  displayName: 'Notetaker',
  notes: true
}
// 11:10 in Singapore (UTC+8), as the event's own zone gives it.
const START = Date.parse('2026-12-17T03:10:00Z')

// Google Calendar's invite part as postal-mime hands it over: LF line endings, long lines folded with a space.
const GOOGLE_INVITE = [
  'BEGIN:VCALENDAR',
  'PRODID:-//Google Inc//Google Calendar 70.9054//EN',
  'VERSION:2.0',
  'CALSCALE:GREGORIAN',
  'METHOD:REQUEST',
  'BEGIN:VTIMEZONE',
  'TZID:Asia/Singapore',
  'X-LIC-LOCATION:Asia/Singapore',
  'BEGIN:STANDARD',
  'TZOFFSETFROM:+0800',
  'TZOFFSETTO:+0800',
  'TZNAME:GMT+08:00',
  'DTSTART:19700101T000000',
  'END:STANDARD',
  'END:VTIMEZONE',
  'BEGIN:VEVENT',
  'DTSTART;TZID=Asia/Singapore:20261217T111000',
  'DTEND;TZID=Asia/Singapore:20261217T114000',
  'DTSTAMP:20261216T120000Z',
  'ORGANIZER;CN=Alice Example:mailto:alice@corp.example.test',
  `UID:${UID}`,
  'ATTENDEE;CUTYPE=INDIVIDUAL;ROLE=REQ-PARTICIPANT;PARTSTAT=ACCEPTED;CN=Alice Exa',
  ' mple;X-NUM-GUESTS=0:mailto:alice@corp.example.test',
  'ATTENDEE;CUTYPE=INDIVIDUAL;ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=',
  ' TRUE;CN=helper@mail.example.test;X-NUM-GUESTS=0:mailto:helper@mail.example.',
  ' test',
  'ATTENDEE;CUTYPE=INDIVIDUAL;ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=',
  ' TRUE;CN=bob@corp.example.test;X-NUM-GUESTS=0:mailto:bob@corp.example.test',
  'X-GOOGLE-CONFERENCE:https://meet.google.com/abc-defg-hij',
  'CREATED:20261216T115900Z',
  'DESCRIPTION:-::~:~::~:~:~:~:~:~:~:~:~:~:~:~:~:~:~:~:~:~:~:~:~:~:~:~:~:~:~:~:~:',
  ' ~:~:~:~::~:~::-\\nJoin with Google Meet: https://meet.google.com/abc-de',
  ' fg-hij\\nOr dial: (US) +1 555-0100 PIN: 000000000#\\n\\nLearn more about Meet',
  '  at: https://support.google.com/a/users/answer/9282720\\n\\n-::~:~::~:~:~:~:~',
  ' :~:~:~:~::-',
  'LAST-MODIFIED:20261216T120000Z',
  'LOCATION:',
  'SEQUENCE:0',
  'STATUS:CONFIRMED',
  'SUMMARY:Release planning',
  'TRANSP:OPAQUE',
  'END:VEVENT',
  'END:VCALENDAR',
  ''
].join('\n')

function scaffold(): string {
  const root = mkdtempSync(join(tmpdir(), 'ac-email-invite-'))
  writeFileSync(
    join(root, 'config.json'),
    JSON.stringify({
      version: 1,
      controlPlane: { enabled: false },
      runtimes: { claude: { command: 'node', args: ['unused'] } }
    })
  )
  const adir = join(root, 'agents', AGENT)
  mkdirSync(adir, { recursive: true })
  writeFileSync(
    join(adir, 'agent.json'),
    JSON.stringify({
      id: AGENT,
      name: AGENT,
      displayName: 'Mail Bot',
      status: 'active',
      runtime: 'claude',
      workspace: { mode: 'from-scratch', path: join(adir, 'workspace') },
      integrations: [
        {
          id: INTEGRATION,
          platform: 'email',
          core: { mode: 'shared', bindRules: [{ match: { kind: 'dm' } }, { match: { kind: 'mention' } }] },
          config: { address: ADDRESS, egress: 'relay', botId: BOT }
        }
      ],
      output: { mode: 'low' }
    })
  )
  return root
}

const fakeHost = () => ({
  __started: true,
  start: vi.fn(async () => {}),
  newSession: vi.fn(async () => 'acp-1'),
  prompt: vi.fn(async () => 'end_turn'),
  cancel: vi.fn(),
  stop: vi.fn()
})

let daemons: Daemon[] = []
afterEach(async () => {
  for (const daemon of daemons) await daemon.stop()
  daemons = []
})

async function boot(opts: { pool?: { holds: () => boolean } } = {}) {
  const clock = new FakeClock(START - 5 * 60_000)
  const prompts: unknown[] = []
  const daemon = new Daemon({
    root: scaffold(),
    clock,
    hostFactory: () => {
      const host = fakeHost()
      host.prompt.mockImplementation(async (...args: unknown[]) => {
        prompts.push(args)
        return 'end_turn'
      })
      return host as any
    }
  })
  daemons.push(daemon)
  await daemon.start()
  const d = daemon as any
  await d.connections.reconcileEmailConnections()
  d.cpClient = new Proxy({} as Record<string, unknown>, {
    get: (_t, prop) => {
      if (prop === 'supportsServerFeature')
        return (feature: string) =>
          [EMAIL_MEMBERS_V1_FEATURE, MEETING_SERVICE_FEATURE, READ_ACCESS_V1_FEATURE].includes(feature)
      if (prop === 'readAccess') return async () => ({ asker: 'linked', visibleSessionIds: [] })
      if (prop === 'emailMembers')
        return async ({ addresses }: { addresses: string[] }) => ({
          members: addresses.filter((a) => a === ALICE).map((address) => ({ address, consoleUserId: 'user-alice' }))
        })
      if (prop === 'requestProviderCredentials') return async () => ({ credentials: { apiKey: 'sk-example' } })
      return () => undefined
    }
  })
  d.agents.get(AGENT).meetings = SPEC
  if (opts.pool) {
    d.dutyCoordinator.dutyEnforced = () => true
    d.duties.holdsAgent = () => opts.pool!.holds()
  }
  // Where the join reaches the meeting service: recorded with the time it was asked.
  const joins: { at: number; agentId: string; url: string }[] = []
  d.meetingServiceTools.join = vi.fn(async (req: { agentId: string; url: string }) => {
    joins.push({ at: clock.now(), agentId: req.agentId, url: req.url })
    return { ok: true, result: { meetingId: '00000000-0000-4000-8000-0000000000aa', state: 'joining', created: true } }
  })
  const dispatches: unknown[] = []
  const realDispatch = d.dispatch.bind(d)
  d.dispatch = (...args: unknown[]) => {
    dispatches.push(args[1])
    return realDispatch(...args)
  }
  const scheduler = d.meetingInvites
  // Advance by the sweep's own timer, once it is armed, until `until`.
  const runTo = async (until: number) => {
    while (clock.now() < until) {
      await vi.waitFor(() => expect(scheduler.timer).toBeDefined())
      clock.advance(Math.min(60_000, until - clock.now()))
      await vi.waitFor(() => expect(scheduler.sweeping).toBeUndefined())
    }
  }
  return { daemon, d, clock, joins, dispatches, prompts, runTo, store: d.store }
}

function delivery(text = GOOGLE_INVITE) {
  const email: WireEmailAdapterExt = {
    from: { address: ALICE, name: 'Alice Example' },
    to: [{ address: ADDRESS }],
    cc: [],
    subject: 'Invitation: Release planning @ Thu Dec 17, 2026 11:10am - 11:40am (GMT+8) (helper@mail.example.test)',
    messageId: 'calendar-0a1b2c3d@google.example.test',
    references: [],
    attachments: [],
    calendar: { method: 'REQUEST', text }
  }
  const msgId = `email:${ADDRESS}:${email.messageId}`
  return {
    source: 'im' as const,
    agentId: AGENT,
    botId: BOT,
    integrationId: INTEGRATION,
    sessionKey: `dm:${ALICE}`,
    msgId,
    payload: {
      msgId,
      traceId: msgId,
      source: 'user' as const,
      platform: 'email',
      channel: `dm:${ALICE}`,
      thread: email.messageId,
      sender: { id: ALICE, isBot: false, name: 'Alice Example' },
      text: 'You have been invited to the following event.',
      mentionedBots: [],
      isDm: true,
      trigger: 'dm' as const,
      adapterExt: { email }
    }
  }
}

const im = async (daemon: Daemon, msg: unknown) => await (daemon as any).handleRelayIm(msg)

/** The calendar's automatic mail about a cancellation, its text a command in a person's mail. */
function automaticMail(text: string) {
  const sent = delivery()
  const messageId = 'calendar-cancel@google.example.test'
  const ext = {
    ...sent.payload.adapterExt.email,
    messageId,
    automatic: true as const,
    calendar: { method: 'CANCEL', text }
  }
  const msgId = `email:${ADDRESS}:${messageId}`
  return { ...sent, msgId, payload: { ...sent.payload, msgId, text: '!stop', adapterExt: { email: ext } } }
}

describe('a Google Calendar invite mailed to the agent', () => {
  it('is acked as admitted, scheduled without a turn, and joined through the meeting service a minute before its start', async () => {
    const { daemon, clock, joins, dispatches, store, runTo } = await boot()
    const ack = await im(daemon, delivery())
    expect(ack).toEqual({ msgId: delivery().msgId, accepted: true, routeAdmission: 'admitted' })
    expect(dispatches).toEqual([])
    const row = await store.meetingInvites.get(AGENT, UID)
    expect(row).toMatchObject({
      code: 'abc-defg-hij',
      startAt: START,
      endAt: START + 30 * 60_000,
      title: 'Release planning',
      organizer: ALICE,
      attendees: [ALICE, ADDRESS, 'bob@corp.example.test'],
      requester: { kind: 'console', userId: 'user-alice' },
      state: 'scheduled'
    })
    expect(await store.emailMessages.get(ADDRESS, 'calendar-0a1b2c3d@google.example.test')).toMatchObject({
      direction: 'received'
    })
    // A redelivery of the same mail is admitted again and schedules nothing new.
    expect((await im(daemon, delivery())).routeAdmission).toBe('admitted')
    expect(dispatches).toEqual([])
    await runTo(START - 61_000)
    expect(joins).toEqual([])
    await runTo(START - 60_000)
    await vi.waitFor(() => expect(joins).toHaveLength(1))
    expect(joins[0]).toEqual({ at: START - 60_000, agentId: AGENT, url: 'https://meet.google.com/abc-defg-hij' })
    expect((await store.meetingInvites.get(AGENT, UID)).state).toBe('joined')
    expect(clock.now()).toBe(START - 60_000)
  })

  it('is not joined once its cancellation came as automatic mail, which starts no turn', async () => {
    const { daemon, d, clock, joins, dispatches, store } = await boot()
    const cancellation = (method = 'METHOD:CANCEL') =>
      automaticMail(GOOGLE_INVITE.replace('METHOD:REQUEST', method).replace('SEQUENCE:0', 'SEQUENCE:1'))
    const recorded = vi.spyOn(d, 'recordChannelInbound')
    const admitted = { msgId: cancellation().msgId, accepted: true, routeAdmission: 'admitted' }
    // A folded line hides the calendar's REQUEST from the first check; the scheduler still refuses it.
    expect(await im(daemon, cancellation('METHOD\r\n :REQUEST'))).toEqual(admitted)
    expect(await store.meetingInvites.get(AGENT, UID)).toBeUndefined()
    await im(daemon, delivery())
    recorded.mockClear()
    expect(await im(daemon, cancellation())).toEqual(admitted)
    expect(recorded).not.toHaveBeenCalled()
    expect((await store.meetingInvites.get(AGENT, UID)).state).toBe('cancelled')
    clock.advance(START - clock.now())
    await d.meetingInvites.sweep()
    expect([joins, dispatches]).toEqual([[], []])
    expect(await store.emailMessages.get(ADDRESS, 'calendar-cancel@google.example.test')).toBeUndefined()
  })

  it('is joined on time by the pool member holding the agent, and by one taking it over within a minute', async () => {
    let holds = false
    const { daemon, joins, store, runTo } = await boot({ pool: { holds: () => holds } })
    // The relay forwards to the duty holder; while this member does not hold it, the sweep leaves the row alone.
    expect((await im(daemon, delivery())).routeAdmission).toBe('admitted')
    await runTo(START - 60_000)
    expect(joins).toEqual([])
    expect((await store.meetingInvites.get(AGENT, UID)).state).toBe('scheduled')
    holds = true
    await runTo(START)
    await vi.waitFor(() => expect(joins).toHaveLength(1))
    expect(joins[0]!.at).toBe(START)
    expect((await store.meetingInvites.get(AGENT, UID)).state).toBe('joined')
  })

  it('that repeats is kept as a series and joined at its first occurrence, with the next one still to come', async () => {
    const { daemon, joins, dispatches, store, runTo } = await boot()
    const weekly = GOOGLE_INVITE.replace('DTSTAMP:', 'RRULE:FREQ=WEEKLY;BYDAY=TH\nDTSTAMP:')
    expect((await im(daemon, delivery(weekly))).routeAdmission).toBe('admitted')
    expect(dispatches).toEqual([])
    expect(await store.meetingInvites.ofAgent(AGENT)).toEqual([])
    await runTo(START - 60_000)
    await vi.waitFor(() => expect(joins).toHaveLength(1))
    expect(joins[0]!.at).toBe(START - 60_000)
    expect(await store.meetingInvites.ofAgent(AGENT)).toMatchObject([{ startAt: START, state: 'joined' }])
    expect(await store.meetingSeries.nextStart()).toBe(START + 7 * 24 * 60 * 60_000)
  })

  it('is not scheduled when its cancellation came first, as automatic mail', async () => {
    const { daemon, dispatches, store } = await boot()
    const text = GOOGLE_INVITE.replace('METHOD:REQUEST', 'METHOD:CANCEL').replace('SEQUENCE:0', 'SEQUENCE:1')
    expect((await im(daemon, automaticMail(text))).routeAdmission).toBe('admitted')
    expect((await im(daemon, delivery())).routeAdmission).toBe('admitted')
    expect(await store.meetingInvites.ofAgent(AGENT)).toEqual([])
    expect(dispatches).toEqual([])
  })

  it('that repeats skips an occurrence whose cancellation came as automatic mail, which schedules no series itself', async () => {
    const { daemon, d, clock, joins, dispatches, store } = await boot()
    const weekly = GOOGLE_INVITE.replace('DTSTAMP:', 'RRULE:FREQ=WEEKLY;BYDAY=TH\nDTSTAMP:')
    // A folded line hides the calendar's REQUEST from the first check.
    await im(daemon, automaticMail(weekly.replace('METHOD:REQUEST', 'METHOD\n :REQUEST')))
    expect(await store.meetingSeries.entries(AGENT, UID)).toEqual([])
    await im(daemon, delivery(weekly))
    const start = /DTSTART(;.*)/.exec(GOOGLE_INVITE)![1]
    const skipped = GOOGLE_INVITE.replace('METHOD:REQUEST', 'METHOD:CANCEL')
      .replace('STATUS:CONFIRMED', 'STATUS:CANCELLED')
      .replace('DTSTAMP:', `RECURRENCE-ID${start}\nDTSTAMP:`)
    expect((await im(daemon, automaticMail(skipped))).routeAdmission).toBe('admitted')
    clock.advance(START - clock.now())
    await d.meetingInvites.sweep()
    expect([joins, dispatches]).toEqual([[], []])
    expect(await store.meetingSeries.nextStart()).toBe(START + 7 * 24 * 60 * 60_000)
  })

  it('is joined by a pool member that holds the agent a minute before its start', async () => {
    const { daemon, joins, runTo } = await boot({ pool: { holds: () => true } })
    expect((await im(daemon, delivery())).routeAdmission).toBe('admitted')
    await runTo(START - 60_000)
    await vi.waitFor(() => expect(joins).toHaveLength(1))
    expect(joins[0]!.at).toBe(START - 60_000)
  })
})
