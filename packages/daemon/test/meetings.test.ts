// The agent's meetings (meeting-notetaker.md §3, §5): tool gating, requester, deduplication, the Computer join, notices and lifetime.
import { ProtocolErrorCode } from '@modelcontextprotocol/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentMeetingsSpec, ComputerChannelGrantRequest } from '@agentconnect.md/protocol'
import { NOBODY, type ReadAsker, type TurnAskers } from '../src/assistant/place-access.js'
import { ComputerChannel, ComputerChannelError, type ComputerTarget } from '../src/computer/data-plane.js'
import type { SessionContext } from '../src/mcp/ops/context.js'
import { JOIN_MEETING_ARGS, joinMeeting, meetingToolsFor } from '../src/mcp/ops/meetings.js'
import { parseArgs } from '../src/mcp/ops/args.js'
import {
  MEETING_CREDENTIAL_TTL_MS,
  Meetings,
  meetingChatLine,
  meetingNotesNotice,
  transcriptionGlossary,
  type MeetingConnection,
  type MeetingTranscriptionPort,
  type MeetingsDeps
} from '../src/meetings/service.js'
import { TranscriptionError } from '../src/meetings/transcription.js'
import { MeetingSessionTools, sameAsker } from '../src/meetings/tools.js'
import { notesCoordinate } from '../src/notes/coordinate.js'
import { checkCoordinate, gettingToKnowCoordinate, researchCoordinate } from '../src/session/subsession-coordinate.js'
import type { LocalStore } from '../src/store/local-store.js'
import type { MeetingRecord } from '../src/store/meetings.js'
import { openTestStore } from './store-support.js'

const AGENT = 'agent-a'
const COMPUTER = '11111111-1111-4111-8111-111111111111'
const SPEC: AgentMeetingsSpec = {
  location: { kind: 'computer', computerId: COMPUTER },
  displayName: 'Notetaker',
  notes: true
}
const ALICE: ReadAsker = { kind: 'console', userId: 'user-alice' }
const BOB: ReadAsker = { kind: 'member', platform: 'slack', integrationId: 'int-1', userId: 'U0BOB' }

type Handler = (name: string, args: Record<string, unknown>) => unknown
const text = (body: unknown) => ({ content: [{ type: 'text', text: JSON.stringify(body) }] })
const status = (args: Record<string, unknown>, state: string, extra: Record<string, unknown> = {}) =>
  text({ meetingId: args.meetingId, state, attempts: 1, ...extra })

let store: LocalStore | undefined
let meetings: Meetings | undefined
afterEach(async () => {
  await meetings?.stop()
  meetings = undefined
  await store?.close()
  store = undefined
})

interface Harness {
  meetings: Meetings
  store: LocalStore
  calls: { name: string; args: Record<string, unknown> }[]
  targets: ComputerTarget[]
  wakes: string[]
  notices: { record: MeetingRecord; text: string }[]
  done: string[]
  closed: () => number
  setHandler(handler: Handler): void
  setSpec(spec: AgentMeetingsSpec | undefined): void
}

async function harness(
  opts: {
    handler?: Handler
    credential?: boolean | (() => Promise<boolean>)
    served?: boolean
    spec?: AgentMeetingsSpec
    owner?: string
    shared?: boolean
    connect?: (target: ComputerTarget) => Promise<MeetingConnection>
    wake?: () => Promise<void>
    notify?: (record: MeetingRecord) => boolean
    clock?: { now: number }
    transcription?: MeetingTranscriptionPort
    recordingServed?: boolean
  } = {}
): Promise<Harness> {
  // One store and one daemon's meetings per test: a second harness replaces the first.
  await meetings?.stop()
  await store?.close()
  store = await openTestStore(opts.shared ? { shared: true, ownerId: opts.owner } : {})
  const s = store
  let handler: Handler = opts.handler ?? ((name, args) => status(args, name === 'meeting_leave' ? 'ended' : 'waiting'))
  let spec: AgentMeetingsSpec | undefined = 'spec' in opts ? opts.spec : SPEC
  const calls: Harness['calls'] = []
  const targets: ComputerTarget[] = []
  const wakes: string[] = []
  const notices: Harness['notices'] = []
  const done: string[] = []
  let closed = 0
  const clock = opts.clock ?? { now: 1_000_000 }
  const credential = opts.credential
  const deps: MeetingsDeps = {
    records: () => s.meetings,
    ownerId: () => opts.owner,
    served: () => opts.served ?? true,
    recordingServed: () => opts.recordingServed ?? false,
    spec: () => spec,
    agentName: () => 'Ada',
    hasCredential: typeof credential === 'function' ? credential : async () => credential ?? true,
    computer: {
      wake: async (_target, computerId) => {
        wakes.push(computerId)
        await opts.wake?.()
      },
      connect:
        opts.connect ??
        (async (target) => {
          targets.push(target)
          return {
            call: async (name, args) => {
              calls.push({ name, args })
              return handler(name, args)
            },
            close: async () => {
              closed += 1
            }
          }
        })
    },
    notify: async (record, noticeText) => {
      notices.push({ record: { ...record }, text: noticeText })
      return opts.notify ? opts.notify(record) : true
    },
    now: () => clock.now,
    sleep: async () => {
      clock.now += 5_000
      await new Promise((resolve) => setTimeout(resolve, 1))
    },
    ...(opts.transcription ? { transcription: opts.transcription } : {}),
    transcriptDone: (record) => done.push(record.meetingId),
    notesLink: (agentId, artifactId) => `https://console.example.test/org/notes/${artifactId}?agent=${agentId}`,
    log: { info: () => undefined, warn: () => undefined, debug: () => undefined }
  }
  meetings = new Meetings(deps)
  return {
    meetings,
    store: s,
    calls,
    targets,
    wakes,
    notices,
    done,
    closed: () => closed,
    setHandler: (next) => (handler = next),
    setSpec: (next) => (spec = next)
  }
}

const request = (overrides: Partial<Parameters<Meetings['join']>[0]> = {}) => ({
  agentId: AGENT,
  orgId: 'org-1',
  code: 'abc-defg-hij',
  requester: ALICE,
  requesterName: 'Alice',
  session: { key: 'webchat:conv-1:conv-1:agent-a', id: 'session-1' },
  ...overrides
})

async function joined(h: Harness, overrides: Partial<Parameters<Meetings['join']>[0]> = {}): Promise<string> {
  const result = await h.meetings.join(request(overrides))
  if (!('meetingId' in result)) throw new Error(`join refused: ${result.message}`)
  return result.meetingId
}

const stateOf = async (h: Harness, id: string) => (await h.store.meetings.get(AGENT, id))?.state

describe('meeting tool gating', () => {
  it('lists the tools only toward a CP that serves meetings, for an agent with the setting and a credential', async () => {
    const h = await harness({ served: false })
    expect(h.meetings.offered(AGENT)).toBe(false)
    const unset = await harness({ spec: undefined })
    expect(unset.meetings.offered(AGENT)).toBe(false)
    const present = await harness()
    expect(await present.meetings.credential(AGENT)).toBe(true)
    expect(present.meetings.offered(AGENT)).toBe(true)
    const none = await harness({ credential: false })
    expect(await none.meetings.credential(AGENT)).toBe(false)
    expect(none.meetings.offered(AGENT)).toBe(false)
  })

  it('lists them before the first credential check answers, and starts that check', async () => {
    let asked = 0
    let answer: (present: boolean) => void = () => undefined
    const h = await harness({
      credential: () => {
        asked += 1
        return new Promise<boolean>((resolve) => (answer = resolve))
      }
    })
    expect(h.meetings.offered(AGENT)).toBe(true)
    expect(asked).toBe(1)
    answer(false)
    await vi.waitFor(() => expect(h.meetings.offered(AGENT)).toBe(false))
  })

  it('refreshes a stale answer in the background and keeps it meanwhile', async () => {
    const clock = { now: 1_000_000 }
    let asked = 0
    const h = await harness({ clock, credential: async () => (asked += 1) === 1 })
    expect(await h.meetings.credential(AGENT)).toBe(true)
    clock.now += MEETING_CREDENTIAL_TTL_MS + 1
    expect(h.meetings.offered(AGENT)).toBe(true)
    expect(asked).toBe(2)
    await vi.waitFor(() => expect(h.meetings.offered(AGENT)).toBe(false))
  })

  it('keeps the last answer when the credential cannot be asked', async () => {
    let fail = false
    const h = await harness({ credential: async () => (fail ? Promise.reject(new Error('cp down')) : true) })
    expect(await h.meetings.credential(AGENT)).toBe(true)
    fail = true
    expect(await h.meetings.credential(AGENT)).toBe(true)
  })

  it('never lists them in a check, research, getting-to-know, coordinator or notes session', () => {
    expect(meetingToolsFor(true, { thread: '1700000000.000100' }).map((t) => t.name)).toEqual([
      'joinMeeting',
      'getMeeting',
      'leaveMeeting'
    ])
    expect(meetingToolsFor(false, { thread: '1700000000.000100' })).toEqual([])
    for (const thread of [
      checkCoordinate('d-1'),
      researchCoordinate('d-2'),
      gettingToKnowCoordinate('d-3'),
      'append:coordinator-1700000000000',
      notesCoordinate('run-1')
    ])
      expect(meetingToolsFor(true, { thread })).toEqual([])
  })

  it('accepts only a Google Meet link', () => {
    expect(parseArgs(JOIN_MEETING_ARGS, { url: 'https://meet.google.com/abc-defg-hij?authuser=0' })).toEqual({
      code: 'abc-defg-hij',
      instructions: undefined
    })
    expect(parseArgs(JOIN_MEETING_ARGS, { url: 'abc-defg-hij', instructions: '  focus on the release  ' })).toEqual({
      code: 'abc-defg-hij',
      instructions: 'focus on the release'
    })
    for (const url of [
      'https://zoom.us/j/123',
      'https://meet.google.com.example.test/abc-defg-hij',
      'http://meet.google.com/abc-defg-hij'
    ])
      expect(() => parseArgs(JOIN_MEETING_ARGS, { url })).toThrow(/Google Meet link/)
  })
})

describe('joinMeeting', () => {
  it('joins from the Computer over a meeting grant and follows it to in_call', async () => {
    let polls = 0
    const h = await harness({
      handler: (name, args) => {
        if (name === 'meeting_start') return status(args, 'joining', { attempts: 1 })
        polls += 1
        if (polls === 1) return status(args, 'waiting', { knockedAt: '2026-12-15T10:00:04.000Z' })
        return status(args, 'in_call', { knockedAt: '2026-12-15T10:00:04.000Z', joinedAt: '2026-12-15T10:00:30.000Z' })
      }
    })
    const id = await joined(h, { instructions: 'focus on the release plan' })
    await vi.waitFor(async () => expect(await stateOf(h, id)).toBe('in_call'))
    expect(h.wakes).toEqual([COMPUTER])
    expect(h.targets[0]).toEqual({
      computerId: COMPUTER,
      agentId: AGENT,
      sessionId: 'session-1',
      meetingId: id,
      orgId: 'org-1'
    })
    expect(h.calls[0]).toEqual({
      name: 'meeting_start',
      args: {
        meetingId: id,
        code: 'abc-defg-hij',
        displayName: 'Notetaker',
        chatLine: "I'm Alice's notetaker agent, transcribing this meeting"
      }
    })
    const record = await h.store.meetings.get(AGENT, id)
    expect(record).toMatchObject({
      requester: ALICE,
      instructions: 'focus on the release plan',
      knockedAt: Date.parse('2026-12-15T10:00:04.000Z'),
      joinedAt: Date.parse('2026-12-15T10:00:30.000Z')
    })
    expect(h.notices).toEqual([])
  })

  it('returns the live meeting for the same code, and the caller does not become its requester', async () => {
    const h = await harness()
    const id = await joined(h)
    const again = await h.meetings.join(request({ requester: BOB, requesterName: 'Bob' }))
    expect(again).toMatchObject({ meetingId: id, existing: true })
    expect((await h.store.meetings.get(AGENT, id))?.requester).toEqual(ALICE)
    const other = await h.meetings.join(request({ code: 'xyz-abcd-efg' }))
    expect('meetingId' in other && other.meetingId).not.toBe(id)
  })

  it('collapses two joins of one code that arrive together', async () => {
    const h = await harness()
    const [a, b] = await Promise.all([h.meetings.join(request()), h.meetings.join(request({ requester: BOB }))])
    expect('meetingId' in a && 'meetingId' in b && a.meetingId === b.meetingId).toBe(true)
  })

  it('refuses without a credential, and from the daemon location', async () => {
    const h = await harness({ credential: false })
    // Offered on a cold cache, so the join's own check is what refuses.
    expect(h.meetings.offered(AGENT)).toBe(true)
    expect(await h.meetings.join(request())).toMatchObject({
      state: 'failed',
      reason: 'no_credential',
      message: expect.stringContaining('Meetings need an OpenAI key to transcribe')
    })
    expect(await h.store.meetings.live()).toEqual([])
    const daemon = await harness({ spec: { ...SPEC, location: { kind: 'daemon' } } })
    expect(await daemon.meetings.join(request())).toMatchObject({ state: 'failed', reason: 'unsupported' })
    expect(await daemon.store.meetings.live()).toEqual([])
  })

  it('names the agent in the chat line when the requester has no name', () => {
    expect(meetingChatLine(undefined, 'Ada')).toBe("I'm Ada, a notetaker agent, transcribing this meeting")
    expect(meetingChatLine('  ', 'Ada')).toBe("I'm Ada, a notetaker agent, transcribing this meeting")
  })

  it('names the recording in the chat line when the call is recorded', () => {
    expect(meetingChatLine('Alice', 'Ada', true)).toBe(
      "I'm Alice's notetaker agent, recording and transcribing this meeting"
    )
    expect(meetingChatLine(undefined, 'Ada', true)).toBe(
      "I'm Ada, a notetaker agent, recording and transcribing this meeting"
    )
  })

  it('records nothing from a Computer, whose join this daemon does not record', async () => {
    const h = await harness({ recordingServed: true })
    await joined(h)
    await vi.waitFor(() => expect(h.calls[0]?.name).toBe('meeting_start'))
    expect(h.calls[0]!.args.chatLine).toBe("I'm Alice's notetaker agent, transcribing this meeting")
  })
})

describe('the Computer refusing', () => {
  it('maps a refused grant to computer_unavailable and tells the conversation', async () => {
    const h = await harness({
      connect: async () => {
        throw new ComputerChannelError('denied', 'this computer cannot join meetings')
      }
    })
    const id = await joined(h)
    await vi.waitFor(async () => expect(await stateOf(h, id)).toBe('failed'))
    expect(await h.store.meetings.get(AGENT, id)).toMatchObject({
      reason: 'computer_unavailable',
      detail: 'this computer cannot join meetings'
    })
    await vi.waitFor(() => expect(h.notices).toHaveLength(1))
    expect(h.notices[0]!.text).toContain('computer_unavailable')
    expect(h.notices[0]!.text).toContain('abc-defg-hij')
    await vi.waitFor(async () => expect((await h.store.meetings.get(AGENT, id))?.notifiedAt).not.toBeNull())
  })

  it('maps a Computer that cannot wake to computer_unavailable', async () => {
    const h = await harness({ wake: async () => Promise.reject(new Error('the managed computer is still starting')) })
    const id = await joined(h)
    await vi.waitFor(async () => expect(await stateOf(h, id)).toBe('failed'))
    expect((await h.store.meetings.get(AGENT, id))?.reason).toBe('computer_unavailable')
    expect(h.targets).toEqual([])
  })

  it('maps a desktop without the meeting tools to unsupported', async () => {
    const h = await harness({
      handler: (name) => {
        throw Object.assign(new Error(`MCP error -32602: Tool ${name} not found`), {
          code: ProtocolErrorCode.InvalidParams
        })
      }
    })
    const id = await joined(h)
    await vi.waitFor(async () => expect(await stateOf(h, id)).toBe('failed'))
    expect((await h.store.meetings.get(AGENT, id))?.reason).toBe('unsupported')
  })

  it("keeps the desktop's own refusal reason", async () => {
    const h = await harness({
      handler: () => ({ isError: true, ...text({ error: 'unsupported', message: 'this Computer is not Linux' }) })
    })
    const id = await joined(h)
    await vi.waitFor(async () => expect(await stateOf(h, id)).toBe('failed'))
    expect(await h.store.meetings.get(AGENT, id)).toMatchObject({
      reason: 'unsupported',
      detail: 'this Computer is not Linux'
    })
  })

  it('records a failure the desktop reports and tells the conversation the next step', async () => {
    const h = await harness({
      handler: (name, args) =>
        name === 'meeting_start'
          ? status(args, 'waiting')
          : status(args, 'failed', { reason: 'admit_timeout', detail: 'nobody admitted it within 10 minutes' })
    })
    const id = await joined(h)
    await vi.waitFor(() => expect(h.notices).toHaveLength(1))
    expect(await h.store.meetings.get(AGENT, id)).toMatchObject({ state: 'failed', reason: 'admit_timeout' })
    expect(h.notices[0]!.text).toMatch(/Ask the host to admit it/)
    await vi.waitFor(() => expect(h.meetings.running).toBe(0))
  })

  it('ends the meeting when its grant can no longer be renewed', async () => {
    let lapsed = false
    const h = await harness({
      handler: (name, args) => {
        if (lapsed)
          throw new ComputerChannelError('denied', "this computer is not where the agent's Meetings setting joins from")
        return status(args, 'in_call')
      }
    })
    const id = await joined(h)
    await vi.waitFor(async () => expect(await stateOf(h, id)).toBe('in_call'))
    lapsed = true
    await vi.waitFor(async () => expect(await stateOf(h, id)).toBe('failed'))
    expect((await h.store.meetings.get(AGENT, id))?.reason).toBe('computer_stopped')
  })

  it('sends a start again that may not have arrived, over a new connection', async () => {
    let starts = 0
    const h = await harness({
      handler: (name, args) => {
        if (name === 'meeting_start' && ++starts === 1) throw new Error('socket hang up')
        return status(args, 'in_call')
      }
    })
    const id = await joined(h)
    await vi.waitFor(async () => expect(await stateOf(h, id)).toBe('in_call'))
    expect(starts).toBe(2)
    expect(h.targets).toHaveLength(2)
  })

  it('waits out a moment when no relay holds the desktop', async () => {
    let polls = 0
    const h = await harness({
      handler: (name, args) => {
        if (name === 'meeting_state' && ++polls === 1)
          throw new ComputerChannelError('not_attached', 'no relay has this computer attached; it may be offline')
        return status(args, 'in_call')
      }
    })
    const id = await joined(h)
    await vi.waitFor(() => expect(polls).toBeGreaterThan(2))
    expect(await stateOf(h, id)).toBe('in_call')
  })

  it('ends the meeting when the Computer stops answering', async () => {
    let silent = false
    const h = await harness({
      handler: (_name, args) => {
        if (silent) throw new Error('fetch failed')
        return status(args, 'in_call')
      }
    })
    const id = await joined(h)
    await vi.waitFor(async () => expect(await stateOf(h, id)).toBe('in_call'))
    silent = true
    await vi.waitFor(async () => expect(await stateOf(h, id)).toBe('failed'), { timeout: 5_000 })
    expect(await h.store.meetings.get(AGENT, id)).toMatchObject({ reason: 'computer_stopped' })
  })

  it('retries a notice its conversation cannot take yet', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] })
    try {
      let accept = false
      const h = await harness({
        connect: async () => Promise.reject(new ComputerChannelError('unavailable', 'this computer is offline')),
        notify: () => accept
      })
      const id = await joined(h)
      await vi.waitFor(() => expect(h.notices).toHaveLength(1))
      accept = true
      await vi.advanceTimersByTimeAsync(60_000)
      await vi.waitFor(() => expect(h.notices).toHaveLength(2))
      await vi.waitFor(async () => expect((await h.store.meetings.get(AGENT, id))?.notifiedAt).not.toBeNull())
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('leaving and lifetime', () => {
  it('leaves on request and records ended', async () => {
    const h = await harness({ handler: (name, args) => status(args, name === 'meeting_leave' ? 'ended' : 'in_call') })
    const id = await joined(h)
    await vi.waitFor(async () => expect(await stateOf(h, id)).toBe('in_call'))
    const left = await h.meetings.leave((await h.store.meetings.get(AGENT, id))!)
    expect(left.state).toBe('ended')
    expect(left.endedAt).not.toBeNull()
    expect(h.calls.map((c) => c.name)).toContain('meeting_leave')
    expect(h.meetings.running).toBe(0)
    expect(h.notices).toEqual([])
  })

  it('a clean stop leaves live meetings and records them failed, told at the next start', async () => {
    const h = await harness({ handler: (name, args) => status(args, name === 'meeting_leave' ? 'ended' : 'in_call') })
    const id = await joined(h)
    await vi.waitFor(async () => expect(await stateOf(h, id)).toBe('in_call'))
    await h.meetings.stop()
    expect(h.calls.map((c) => c.name)).toContain('meeting_leave')
    expect(await h.store.meetings.get(AGENT, id)).toMatchObject({
      state: 'failed',
      reason: 'daemon_stopped',
      notifiedAt: null
    })
    expect(h.notices).toEqual([])
    const next = new Meetings({
      records: () => h.store.meetings,
      ownerId: () => undefined,
      served: () => true,
      spec: () => SPEC,
      agentName: () => 'Ada',
      hasCredential: async () => true,
      computer: { wake: async () => undefined, connect: async () => Promise.reject(new Error('unused')) },
      notify: async () => true,
      now: () => 2_000_000,
      log: { info: () => undefined, warn: () => undefined, debug: () => undefined }
    })
    await next.recover()
    expect((await h.store.meetings.get(AGENT, id))?.notifiedAt).toBe(2_000_000)
    await next.stop()
  })

  it('at startup records leftover live meetings failed and tells their conversations', async () => {
    const h = await harness()
    const leftover: MeetingRecord = {
      meetingId: '22222222-2222-4222-8222-222222222222',
      agentId: AGENT,
      orgId: 'org-1',
      code: 'abc-defg-hij',
      requester: ALICE,
      requesterName: 'Alice',
      sessionKey: 'webchat:conv-1:conv-1:agent-a',
      sessionId: 'session-1',
      location: SPEC.location,
      displayName: 'Notetaker',
      instructions: null,
      title: null,
      attendees: null,
      state: 'waiting',
      reason: null,
      detail: null,
      attempts: 1,
      knockedAt: null,
      joinedAt: null,
      endedAt: null,
      notifiedAt: null,
      ownerId: null,
      createdAt: 1,
      updatedAt: 1
    }
    // The process died: the record is still live and nothing runs it.
    await h.store.meetings.insert(leftover)
    await h.meetings.recover()
    expect(await h.store.meetings.get(AGENT, leftover.meetingId)).toMatchObject({
      state: 'failed',
      reason: 'daemon_stopped'
    })
    expect(h.notices.map((n) => n.record.meetingId)).toEqual([leftover.meetingId])
    expect(h.wakes).toEqual([])
  })

  it("on a pool takeover settles only a lapsed member's meetings of the agents taken over", async () => {
    const h = await harness({ shared: true, owner: 'member-1' })
    const base = {
      agentId: AGENT,
      orgId: 'org-1',
      code: 'abc-defg-hij',
      requester: ALICE,
      requesterName: null,
      sessionKey: 'webchat:conv-1:conv-1:agent-a',
      sessionId: 'session-1',
      location: SPEC.location,
      displayName: 'Notetaker',
      instructions: null,
      title: null,
      attendees: null,
      state: 'in_call' as const,
      reason: null,
      detail: null,
      attempts: 1,
      knockedAt: null,
      joinedAt: null,
      endedAt: null,
      notifiedAt: null,
      createdAt: 1,
      updatedAt: 1
    }
    const lapsed = { ...base, meetingId: '33333333-3333-4333-8333-333333333333', ownerId: 'member-0' }
    const otherAgent = {
      ...base,
      agentId: 'agent-b',
      meetingId: '44444444-4444-4444-8444-444444444444',
      ownerId: 'member-0'
    }
    for (const record of [lapsed, otherAgent]) await h.store.meetings.insert(record)
    await h.meetings.recover()
    expect(await stateOf(h, lapsed.meetingId)).toBe('in_call')
    await h.meetings.reclaim([AGENT])
    expect(await h.store.meetings.get(AGENT, lapsed.meetingId)).toMatchObject({
      state: 'failed',
      reason: 'daemon_stopped'
    })
    expect((await h.store.meetings.get('agent-b', otherAgent.meetingId))?.state).toBe('in_call')
  })

  it('ends live meetings and drops the tools when the spec drops Meetings', async () => {
    const h = await harness({ handler: (name, args) => status(args, name === 'meeting_leave' ? 'ended' : 'in_call') })
    const id = await joined(h)
    await vi.waitFor(async () => expect(await stateOf(h, id)).toBe('in_call'))
    h.setSpec(undefined)
    await h.meetings.specChanged(AGENT, SPEC, undefined)
    expect(await h.store.meetings.get(AGENT, id)).toMatchObject({
      state: 'failed',
      reason: 'unsupported',
      detail: 'Meetings were turned off for this agent.'
    })
    expect(h.calls.map((c) => c.name)).toContain('meeting_leave')
    expect(h.notices).toHaveLength(1)
    expect(h.meetings.offered(AGENT)).toBe(false)
  })

  it('leaves a meeting whose record went with its session', async () => {
    const h = await harness({ handler: (name, args) => status(args, name === 'meeting_leave' ? 'ended' : 'in_call') })
    const id = await joined(h)
    await vi.waitFor(async () => expect(await stateOf(h, id)).toBe('in_call'))
    await h.store.meetings.deleteForAgent(AGENT)
    await vi.waitFor(() => expect(h.calls.map((c) => c.name)).toContain('meeting_leave'))
    await vi.waitFor(() => expect(h.meetings.running).toBe(0))
  })
})

describe('the session side', () => {
  const ctx = (thread = '1700000000.000100'): SessionContext =>
    ({
      agentId: AGENT,
      platform: 'webchat',
      channel: 'conv-1',
      thread,
      deliveryThread: thread,
      isDm: true,
      tools: []
    }) as SessionContext

  async function tools(askers: TurnAskers, owners: string[] = [], opts: Parameters<typeof harness>[0] = {}) {
    const h = await harness({
      handler: (name, args) => status(args, name === 'meeting_leave' ? 'ended' : 'in_call'),
      ...opts
    })
    await h.meetings.credential(AGENT)
    let turn = askers
    const port = new MeetingSessionTools({
      meetings: h.meetings,
      askers: async () => turn,
      isMember: async (_agentId, asker) => asker.userId !== 'guest',
      ownsOrg: async (_agentId, asker) => owners.includes(asker.userId),
      nameOf: async (_ctx, asker) => (asker.userId === ALICE.userId ? 'Alice' : undefined),
      session: async () => ({ key: 'webchat:conv-1:conv-1:agent-a', id: 'session-1' }),
      orgFor: () => 'org-1'
    })
    return { h, port, as: (next: TurnAskers) => (turn = next) }
  }

  it('refuses a join no person asked for', async () => {
    const { port } = await tools(NOBODY)
    await expect(port.join(ctx(), { code: 'abc-defg-hij' })).rejects.toThrow(/needs a person/)
  })

  it('refuses a join for anyone who is not a member, alone or beside one', async () => {
    const guest = { kind: 'member' as const, platform: 'telegram', integrationId: 'int-1', userId: 'guest' }
    const { h, port, as } = await tools({ people: [guest], nobody: false })
    await expect(port.join(ctx(), { code: 'abc-defg-hij' })).rejects.toThrow(/Only a member of the organization/)
    as({ people: [ALICE, guest], nobody: false })
    await expect(port.join(ctx(), { code: 'abc-defg-hij' })).rejects.toThrow(/Only a member of the organization/)
    expect(await h.store.meetings.live({ agentIds: [AGENT] })).toEqual([])
  })

  it("joins for the turn's person, as a follow-up's come-back reads them", async () => {
    const { h, port } = await tools({ people: [ALICE], nobody: false })
    const result = (await port.join(ctx(), { code: 'abc-defg-hij' })) as { meetingId: string }
    const record = await h.store.meetings.get(AGENT, result.meetingId)
    expect(record).toMatchObject({ requester: ALICE, requesterName: 'Alice', sessionId: 'session-1' })
  })

  it('lets only the requester or an owner make it leave', async () => {
    const { h, port, as } = await tools({ people: [ALICE], nobody: false }, ['user-owner'])
    const { meetingId } = (await port.join(ctx(), { code: 'abc-defg-hij' })) as { meetingId: string }
    await vi.waitFor(async () => expect(await stateOf(h, meetingId)).toBe('in_call'))
    as({ people: [BOB], nobody: false })
    await expect(port.leave(ctx(), meetingId)).rejects.toThrow(/Only the person who asked/)
    expect(await port.get(ctx(), meetingId)).toMatchObject({ state: 'in_call' })
    as({ people: [{ kind: 'console', userId: 'user-owner' }], nobody: false })
    expect(await port.leave(ctx(), meetingId)).toMatchObject({ state: 'ended' })
    await expect(port.get(ctx(), '55555555-5555-4555-8555-555555555555')).rejects.toThrow(/No meeting/)
  })

  it('lets the requester leave from another of their turns', async () => {
    const { h, port } = await tools({ people: [BOB], nobody: false })
    const { meetingId } = (await port.join(ctx(), { code: 'abc-defg-hij' })) as { meetingId: string }
    await vi.waitFor(async () => expect(await stateOf(h, meetingId)).toBe('in_call'))
    expect(await port.leave(ctx(), meetingId)).toMatchObject({ state: 'ended' })
  })

  it('is not offered in a narrowed session', async () => {
    const { port } = await tools({ people: [ALICE], nobody: false })
    expect(port.offered(ctx())).toBe(true)
    expect(port.offered(ctx(checkCoordinate('d-1')))).toBe(false)
    expect(port.offered(ctx(notesCoordinate('run-1')))).toBe(false)
  })

  it('answers a join after the credential was found absent with the key message, not as unavailable', async () => {
    const { h, port } = await tools({ people: [ALICE], nobody: false }, [], { credential: false })
    expect(h.meetings.offered(AGENT)).toBe(false)
    expect(await joinMeeting(ctx(), { url: 'https://meet.google.com/abc-defg-hij' }, { meetings: port })).toMatchObject(
      { state: 'failed', reason: 'no_credential', message: expect.stringContaining('Meetings need an OpenAI key') }
    )
  })

  it('compares askers by person', () => {
    expect(sameAsker(BOB, { ...BOB })).toBe(true)
    expect(sameAsker(BOB, { ...BOB, integrationId: 'int-2' })).toBe(false)
    expect(sameAsker(ALICE, { kind: 'console', userId: 'user-alice' })).toBe(true)
    expect(sameAsker(ALICE, { kind: 'member', platform: 'slack', integrationId: 'int-1', userId: 'user-alice' })).toBe(
      false
    )
  })
})

describe('a meeting-scoped channel', () => {
  it('asks the CP for a grant that names the meeting', async () => {
    const asked: ComputerChannelGrantRequest[] = []
    const channel = new ComputerChannel({
      grants: {
        computerChannelGrant: async (payload) => {
          asked.push(payload)
          return {
            granted: true,
            token: 'token',
            expiresAt: new Date(Date.now() + 120_000).toISOString(),
            mode: 'control',
            relays: []
          }
        }
      },
      target: {
        computerId: COMPUTER,
        agentId: '66666666-6666-4666-8666-666666666666',
        sessionId: 's-1',
        meetingId: '77777777-7777-4777-8777-777777777777',
        orgId: 'org-1'
      }
    })
    await channel.grant()
    expect(asked).toEqual([
      {
        computerId: COMPUTER,
        agentId: '66666666-6666-4666-8666-666666666666',
        sessionId: 's-1',
        meetingId: '77777777-7777-4777-8777-777777777777'
      }
    ])
  })
})

describe('the transcript', () => {
  const KEY = { apiKey: 'sk-test', endpoint: null, headers: {} }
  const JOINED = '2026-12-15T10:00:30.000Z'
  const chunk = (seq: number) => ({
    seq,
    startedAt: new Date(Date.parse(JOINED) + (seq - 1) * 10_000).toISOString(),
    durationMs: 10_000,
    mime: 'audio/ogg',
    data: Buffer.from(`chunk-${seq}`).toString('base64')
  })
  const port = (transcribe?: MeetingTranscriptionPort['transcribe']): MeetingTranscriptionPort => ({
    credentials: async () => KEY,
    transcribe: transcribe ?? (async (_key, audio) => `said ${audio.data.toString()}`)
  })

  // A desktop that is in the call until `end()`, holds `held` chunks, and is final once ended and every chunk was read.
  function desktop() {
    const held: number[] = []
    let ended = false
    const audioReads: number[] = []
    const handler: Handler = (name, args) => {
      if (name === 'meeting_leave') ended = true
      if (name === 'meeting_audio') {
        const after = args.after as number
        audioReads.push(after)
        const rest = held.filter((seq) => seq > after)
        return text({
          meetingId: args.meetingId,
          chunks: rest.slice(0, 3).map(chunk),
          captions: [],
          final: ended && rest.length <= 3
        })
      }
      return status(args, ended ? 'ended' : 'in_call', { joinedAt: JOINED, ...(ended ? { endedAt: JOINED } : {}) })
    }
    return { handler, held, audioReads, end: () => (ended = true) }
  }

  const transcriptOf = async (h: Harness, id: string) =>
    (await h.store.meetings.transcript(id, undefined, 100)).reverse().map((r) => [r.seq, r.text])

  it('pulls audio every 10 s while in the call, transcribes it, and reads the rest once the meeting ends', async () => {
    const d = desktop()
    const transcribe = vi.fn(async (_key: unknown, audio: { data: Buffer }, prompt: string | undefined) => {
      expect(prompt).toBe('Names: Notetaker, Ada. focus on the release')
      return `said ${audio.data.toString()}`
    })
    const h = await harness({ handler: d.handler, transcription: port(transcribe) })
    const id = await joined(h, { instructions: 'focus on the release' })
    d.held.push(1, 2)
    await vi.waitFor(async () =>
      expect(await transcriptOf(h, id)).toEqual([
        [1, 'said chunk-1'],
        [2, 'said chunk-2']
      ])
    )
    // Seq 3 was lost on the desktop; 4 to 7 arrive in more than one reply.
    d.held.push(4, 5, 6, 7)
    d.end()
    await vi.waitFor(() => expect(h.done).toEqual([id]))
    expect(await transcriptOf(h, id)).toEqual([
      [1, 'said chunk-1'],
      [2, 'said chunk-2'],
      [3, null],
      [4, 'said chunk-4'],
      [5, 'said chunk-5'],
      [6, 'said chunk-6'],
      [7, 'said chunk-7']
    ])
    expect(await stateOf(h, id)).toBe('ended')
    expect(await h.store.meetings.notes(id)).toMatchObject({ attempts: 0, coveredAt: null })
    // Each read names the last seq received.
    expect(d.audioReads).toEqual(expect.arrayContaining([0, 2, 6]))
  })

  it('reads the audio left after a leave before closing the channel', async () => {
    const d = desktop()
    const h = await harness({ handler: d.handler, transcription: port() })
    const id = await joined(h)
    await vi.waitFor(async () => expect(await stateOf(h, id)).toBe('in_call'))
    d.held.push(1)
    const left = await h.meetings.leave((await h.store.meetings.get(AGENT, id))!)
    expect(left.state).toBe('ended')
    const names = h.calls.map((c) => c.name)
    expect(names.lastIndexOf('meeting_audio')).toBeGreaterThan(names.indexOf('meeting_leave'))
    expect(await transcriptOf(h, id)).toEqual([[1, 'said chunk-1']])
    expect(h.done).toEqual([id])
  })

  it('ends the meeting failed when the key refuses transcription, tells the conversation and keeps what was transcribed', async () => {
    const d = desktop()
    let refuse = false
    const h = await harness({
      handler: d.handler,
      transcription: port(async (_key, audio) => {
        if (refuse) throw new TranscriptionError('refused', 'The OpenAI endpoint answered 401 to transcription.')
        return `said ${audio.data.toString()}`
      })
    })
    const id = await joined(h)
    d.held.push(1)
    await vi.waitFor(async () => expect(await transcriptOf(h, id)).toEqual([[1, 'said chunk-1']]))
    refuse = true
    d.held.push(2)
    await vi.waitFor(async () => expect(await stateOf(h, id)).toBe('failed'))
    expect(await h.store.meetings.get(AGENT, id)).toMatchObject({
      reason: 'transcription_failed',
      detail: 'The OpenAI endpoint answered 401 to transcription.'
    })
    expect(h.calls.map((c) => c.name)).toContain('meeting_leave')
    await vi.waitFor(() => expect(h.notices.length).toBe(1))
    expect(h.notices[0]!.text).toMatch(/transcription_failed/)
    await vi.waitFor(() => expect(h.done).toEqual([id]))
    expect(await transcriptOf(h, id)).toEqual([[1, 'said chunk-1']])
  })

  it('owes no notes for a meeting that never reached the call', async () => {
    const h = await harness({
      handler: (name, args) => status(args, name === 'meeting_leave' ? 'ended' : 'waiting'),
      transcription: port()
    })
    const id = await joined(h)
    await vi.waitFor(async () => expect(await stateOf(h, id)).toBe('waiting'))
    await h.meetings.leave((await h.store.meetings.get(AGENT, id))!)
    expect(h.calls.map((c) => c.name)).not.toContain('meeting_audio')
    expect(h.done).toEqual([])
    expect(await h.store.meetings.notes(id)).toBeUndefined()
  })

  it('makes notes owed at startup for a meeting a stop cut short', async () => {
    const d = desktop()
    const h = await harness({ handler: d.handler, transcription: port() })
    const id = await joined(h)
    await vi.waitFor(async () => expect(await stateOf(h, id)).toBe('in_call'))
    await h.store.meetings.progress(id, { state: 'failed', reason: 'daemon_stopped' }, 1)
    const next = new Meetings({
      records: () => h.store.meetings,
      ownerId: () => undefined,
      served: () => true,
      spec: () => SPEC,
      agentName: () => 'Ada',
      hasCredential: async () => true,
      computer: { wake: async () => undefined, connect: async () => Promise.reject(new Error('unused')) },
      notify: async () => true,
      transcriptDone: (record) => h.done.push(`next:${record.meetingId}`),
      now: () => 2_000_000,
      log: { info: () => undefined, warn: () => undefined, debug: () => undefined }
    })
    await next.recover()
    expect(h.done).toContain(`next:${id}`)
    expect(await h.store.meetings.notes(id)).toBeDefined()
    await next.stop()
  })

  it('gives getMeeting the notes state and, once written, their link', async () => {
    const d = desktop()
    const h = await harness({ handler: d.handler, transcription: port() })
    const id = await joined(h)
    await vi.waitFor(async () => expect(await stateOf(h, id)).toBe('in_call'))
    const live = (await h.store.meetings.get(AGENT, id))!
    expect(await h.meetings.notesOf(live)).toBeUndefined()
    const ended = await h.meetings.leave(live)
    expect(await h.meetings.notesOf(ended)).toEqual({ state: 'writing' })
    await h.store.meetings.notesRan(id, { kind: 'covered', artifactId: 'art-1' }, 3_000_000)
    expect(await h.meetings.notesOf(ended)).toEqual({
      state: 'written',
      link: `https://console.example.test/org/notes/art-1?agent=${AGENT}`
    })
    expect(meetingNotesNotice(ended, 'https://console.example.test/org/notes/art-1')).toMatch(
      /notes of the Google Meet meeting abc-defg-hij .* are written: https:\/\/console\.example\.test\/org\/notes\/art-1/
    )
  })

  it('builds a short glossary from the names and the asks', () => {
    const record = { displayName: 'Notetaker', instructions: 'Terms:  Kubernetes,\n Postgres' } as MeetingRecord
    expect(transcriptionGlossary(record, 'Notetaker')).toBe('Names: Notetaker. Terms: Kubernetes, Postgres')
    expect(transcriptionGlossary({ ...record, instructions: 'x'.repeat(900) }, 'Ada')!.length).toBe(500)
  })
})
