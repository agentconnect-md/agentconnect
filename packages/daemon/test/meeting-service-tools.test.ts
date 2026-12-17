// The meeting service's tools on the agentconnect server (google-meeting-service.md §8.1, §8.2): listing, forwarding, the remembered meetings.
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import type { SessionContext } from '../src/mcp/ops/context.js'
import type { MeetingCallOutcome, MeetingCallTarget, MeetingServiceClient } from '../src/meetings/service-client.js'
import {
  inviteJoinOf,
  MEETING_REMEMBERED_MS,
  MEETING_SERVICE_ARG_SCHEMAS,
  MEETING_SERVICE_TOOLS,
  MEETING_SERVICE_USE_TOOLS,
  meetingRequesterAsker,
  meetingRequesterId,
  meetingServiceToolsFor,
  MeetingServiceTools,
  MeetingSessionMemory
} from '../src/meetings/service-tools.js'
import type { LocalStore } from '../src/store/local-store.js'
import { MEETING_SERVICE_SCHEMA } from '../src/store/meeting-service.js'
import { canonicalColumns } from '../src/store/postgres-dialect.js'
import { checkCoordinate } from '../src/session/subsession-coordinate.js'
import { openTestStore } from './store-support.js'

const AGENT = '00000000-0000-4000-8000-0000000000a1'
const MEETING = '00000000-0000-4000-8000-0000000000b1'
const KEY = 'slack:C1:1700000000.000100:agent-a'
const T0 = Date.parse('2026-12-17T10:00:00Z')
const names = (tools: { name: string }[]) => tools.map((tool) => tool.name)

let store: LocalStore | undefined
afterEach(async () => {
  await store?.close()
  store = undefined
})

describe('which meeting tools a session is listed', () => {
  it('lists all six while the agent may join', () => {
    expect(names(meetingServiceToolsFor({ joinable: true, remembered: false, thread: 't1' }))).toEqual([
      'joinMeeting',
      'getMeeting',
      'leaveMeeting',
      'readTranscript',
      'getRecording',
      'sendChat'
    ])
  })

  it('keeps every tool but joinMeeting for a session with meetings of its own once the integration is off', () => {
    expect(names(meetingServiceToolsFor({ joinable: false, remembered: true, thread: 't1' }))).toEqual([
      'getMeeting',
      'leaveMeeting',
      'readTranscript',
      'getRecording',
      'sendChat'
    ])
    expect(meetingServiceToolsFor({ joinable: false, remembered: false, thread: 't1' })).toEqual([])
  })

  it('lists nothing to a narrowed session such as a follow-up check', () => {
    expect(meetingServiceToolsFor({ joinable: true, remembered: true, thread: checkCoordinate('item-1') })).toEqual([])
  })

  it('advertises exactly what each validator takes', () => {
    const fields = (schema: { properties?: Record<string, unknown>; required?: string[] }) => ({
      properties: Object.keys(schema.properties ?? {}).sort(),
      required: [...(schema.required ?? [])].sort()
    })
    for (const tool of MEETING_SERVICE_TOOLS) {
      const schema = MEETING_SERVICE_ARG_SCHEMAS.get(tool.name as 'joinMeeting')!
      const json = z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' }) as Parameters<typeof fields>[0]
      expect(fields(json), tool.name).toEqual(fields(tool.inputSchema as Parameters<typeof fields>[0]))
    }
    expect(MEETING_SERVICE_USE_TOOLS.some((tool) => tool.name === 'joinMeeting')).toBe(false)
  })
})

describe('the requester a join grant names', () => {
  it('is a console user’s id, a linked member’s account, else the member’s platform identity, read back for the wake', () => {
    expect(meetingRequesterId({ kind: 'console', userId: 'user-1' })).toBe('user-1')
    const member = { kind: 'member' as const, platform: 'slack', integrationId: 'int-1', userId: 'U1' }
    expect(meetingRequesterId(member, 'user-2')).toBe('user-2')
    const identity = meetingRequesterId(member)
    expect(identity).toBe('member:slack:int-1:U1')
    expect(meetingRequesterAsker(identity)).toEqual(member)
    expect(meetingRequesterAsker('user-1')).toEqual({ kind: 'console', userId: 'user-1' })
    expect(meetingRequesterAsker('member:email:int-1:a:b')).toEqual({
      kind: 'member',
      platform: 'email',
      integrationId: 'int-1',
      userId: 'a:b'
    })
  })
})

function harness(opts: { served?: boolean; joinable?: boolean; requester?: string; answers?: MeetingCallOutcome[] }) {
  const calls: Array<{ target: MeetingCallTarget; name: string; args: Record<string, unknown> }> = []
  let now = T0
  const memory = new MeetingSessionMemory({ state: () => store!.meetingService, now: () => now })
  const client = {
    call: async (target: MeetingCallTarget, name: string, args: Record<string, unknown>) => {
      calls.push({ target, name, args })
      return opts.answers?.shift() ?? { ok: true, result: { meetingId: MEETING, state: 'joining', created: true } }
    }
  } as unknown as MeetingServiceClient
  let joinable = opts.joinable ?? true
  const tools = new MeetingServiceTools({
    client,
    memory,
    served: () => opts.served ?? true,
    joinable: () => joinable,
    session: async () => ({ key: KEY, id: 'session-1' }),
    requester: async () => opts.requester,
    orgFor: () => 'org-1'
  })
  return {
    tools,
    memory,
    calls,
    setJoinable: (value: boolean) => (joinable = value),
    advance: (ms: number) => (now += ms)
  }
}

const ctx = (thread = 't1'): SessionContext =>
  ({
    agentId: AGENT,
    platform: 'slack',
    channel: 'C1',
    thread,
    deliveryThread: thread,
    isDm: false,
    tools: []
  }) as SessionContext

describe('forwarding the tools', () => {
  it('leaves every call to the first build while the service is not advertised', async () => {
    store = await openTestStore()
    const h = harness({ served: false })
    expect(await h.tools.call(ctx(), 'joinMeeting', { url: 'https://meet.google.com/abc-defg-hij' })).toBeUndefined()
    expect(await h.tools.call(ctx(), 'recall', {})).toBeUndefined()
    expect(h.tools.listed({ agentId: AGENT, thread: 't1' }, KEY)).toEqual([])
  })

  it('joins as the turn’s person with a fresh key, and remembers the meeting in the session', async () => {
    store = await openTestStore()
    const h = harness({ requester: 'user-1' })
    const out = await h.tools.call(ctx(), 'joinMeeting', { url: ' https://meet.google.com/ABC-defg-hij ' })
    expect(out).toEqual({ result: { meetingId: MEETING, state: 'joining', created: true } })
    expect(h.calls).toHaveLength(1)
    expect(h.calls[0]!.target).toEqual({
      agentId: AGENT,
      orgId: 'org-1',
      sessionId: 'session-1',
      scope: 'join',
      requesterUserId: 'user-1'
    })
    expect(h.calls[0]!.args).toEqual({
      url: 'https://meet.google.com/abc-defg-hij',
      idempotencyKey: expect.any(String)
    })
    expect(h.memory.has(KEY)).toBe(true)
    expect(await store.meetingService.meetingsOf(AGENT, KEY, 0)).toEqual([MEETING])
  })

  it('refuses a join with no person behind the turn, and a link that is not Google Meet', async () => {
    store = await openTestStore()
    const h = harness({})
    await expect(h.tools.call(ctx(), 'joinMeeting', { url: 'https://meet.google.com/abc-defg-hij' })).rejects.toThrow(
      /needs a person/
    )
    await expect(
      harness({ requester: 'user-1' }).tools.call(ctx(), 'joinMeeting', { url: 'https://zoom.example.test/j/1' })
    ).rejects.toThrow(/Google Meet link/)
    expect(h.calls).toEqual([])
  })

  it('forwards the other tools with a use token, and shows a refusal as a tool error with its code', async () => {
    store = await openTestStore()
    const h = harness({
      answers: [
        { ok: true, result: { version: 'live', segments: [], participants: [] } },
        { ok: false, code: 'not_in_call', message: 'The meeting is not live.', grant: false }
      ]
    })
    expect(await h.tools.call(ctx(), 'readTranscript', { meetingId: MEETING, after: 3, limit: 50 })).toEqual({
      result: { version: 'live', segments: [], participants: [] }
    })
    expect(h.calls[0]).toEqual({
      target: { agentId: AGENT, orgId: 'org-1', sessionId: 'session-1', scope: 'use' },
      name: 'readTranscript',
      args: { meetingId: MEETING, after: 3, limit: 50 }
    })
    expect(await h.tools.call(ctx(), 'sendChat', { meetingId: MEETING, text: 'hello' })).toEqual({
      result: {
        mcpContent: [
          { type: 'text', text: JSON.stringify({ error: 'not_in_call', message: 'The meeting is not live.' }) }
        ],
        mcpIsError: true
      }
    })
    await expect(h.tools.call(ctx(), 'sendChat', { meetingId: MEETING, text: 'x'.repeat(501) })).rejects.toThrow(
      /at most 500/
    )
    // Characters as the service counts them: an emoji is one.
    await expect(
      h.tools.call(ctx(), 'sendChat', { meetingId: MEETING, text: '\u{1F600}'.repeat(500) })
    ).resolves.toBeDefined()
  })

  it('after the integration is off: no join, and only a session that started a meeting keeps the rest', async () => {
    store = await openTestStore()
    const h = harness({ requester: 'user-1' })
    await h.tools.call(ctx(), 'joinMeeting', { url: 'https://meet.google.com/abc-defg-hij' })
    h.setJoinable(false)
    expect(names(h.tools.listed({ agentId: AGENT, thread: 't1' }, KEY))).toEqual(names(MEETING_SERVICE_USE_TOOLS))
    await expect(h.tools.call(ctx(), 'joinMeeting', { url: 'https://meet.google.com/abc-defg-hij' })).rejects.toThrow(
      /not available/
    )
    expect(await h.tools.call(ctx(), 'leaveMeeting', { meetingId: MEETING })).toBeDefined()
    // Another session of the agent has no meeting of its own.
    const other = new MeetingSessionMemory({ state: () => store!.meetingService, now: () => T0 })
    expect(await other.refresh(AGENT, 'slack:C2:1:agent-a')).toBe(false)
    // A daemon that restarted reads the session's meetings back from the store.
    expect(await other.refresh(AGENT, KEY)).toBe(true)
    expect(other.has(KEY)).toBe(true)
    // Past the service's retention the session has nothing left to read.
    const later = new MeetingSessionMemory({
      state: () => store!.meetingService,
      now: () => T0 + MEETING_REMEMBERED_MS + 1
    })
    expect(await later.refresh(AGENT, KEY)).toBe(false)
  })

  it('forgets a session’s meetings with the session', async () => {
    store = await openTestStore()
    await store.meetingService.remember(AGENT, KEY, MEETING, T0)
    await store.upsertSession({
      key: KEY,
      agentId: AGENT,
      platform: 'slack',
      channel: 'C1',
      thread: '1700000000.000100',
      acpSessionId: null,
      state: 'idle',
      lastDeliveredTs: null,
      updatedAt: T0
    })
    expect(await store.deleteSession(KEY)).toBe(true)
    expect(await store.meetingService.meetingsOf(AGENT, KEY, 0)).toEqual([])
  })
})

describe('an invite’s join through the service', () => {
  it('is joined, asked again while unavailable, and otherwise refused with a reason', () => {
    expect(inviteJoinOf({ ok: true, result: { meetingId: MEETING } })).toEqual({ kind: 'joined', meetingId: MEETING })
    expect(inviteJoinOf({ ok: false, code: 'unavailable', message: 'later', grant: true })).toEqual({
      kind: 'retry',
      message: 'later'
    })
    expect(inviteJoinOf({ ok: false, code: 'already_joined', message: 'x', grant: false })).toMatchObject({
      kind: 'refused',
      message: expect.stringContaining('from another conversation')
    })
    expect(inviteJoinOf({ ok: false, code: 'org_suspended', message: 'Suspended.', grant: true })).toEqual({
      kind: 'refused',
      message: 'Suspended.'
    })
  })
})

describe('the meeting service tables', () => {
  it('lists every camelCase column in canonicalColumns', () => {
    const found = new Set([...MEETING_SERVICE_SCHEMA.matchAll(/\b[a-z]+[A-Z][A-Za-z]*\b/g)].map((m) => m[0]))
    const canonical = new Set<string>(canonicalColumns)
    expect([...found].filter((name) => !canonical.has(name))).toEqual([])
  })
})
