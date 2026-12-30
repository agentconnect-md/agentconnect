// The meeting service's tools on the agentconnect server (google-meeting-service.md §8.1, §8.2): listing, forwarding, the remembered meetings.
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import type { SessionContext } from '../src/mcp/ops/context.js'
import type { MeetingCallOutcome, MeetingCallTarget, MeetingServiceClient } from '../src/meetings/service-client.js'
import {
  inviteJoinOf,
  MEETING_REMEMBERED_MS,
  MEETING_SERVICE_ARG_SCHEMAS,
  MEETING_ASKER_TOOLS,
  MEETING_SESSION_TOOLS,
  meetingRequesterAsker,
  meetingRequesterId,
  meetingServiceToolsFor,
  MeetingServiceTools,
  MeetingSessionMemory,
  SAVE_MEETING_NOTES_ARGS,
  SAVE_MEETING_NOTES_TOOL,
  SERVICE_JOIN_MEETING_TOOL
} from '../src/meetings/service-tools.js'
import type { ReadAsker } from '../src/assistant/place-access.js'
import { JOIN_MEMBERS_ONLY } from '../src/meetings/requester.js'
import type { LocalStore } from '../src/store/local-store.js'
import { MEETING_SERVICE_SCHEMA, type MeetingSession } from '../src/store/meeting-service.js'
import { canonicalColumns } from '../src/store/postgres-dialect.js'
import { checkCoordinate } from '../src/session/subsession-coordinate.js'
import { openTestStore } from './store-support.js'

const AGENT = '00000000-0000-4000-8000-0000000000a1'
const MEETING = '00000000-0000-4000-8000-0000000000b1'
const KEY = 'slack:C1:1700000000.000100:agent-a'
/** The session of a meeting that `KEY` asked for. */
const OWN_KEY = 'slack:C1:subsession:call-1:agent-a'
const T0 = Date.parse('2026-12-17T10:00:00Z')
const names = (tools: { name: string }[]) => tools.map((tool) => tool.name)

let store: LocalStore | undefined
afterEach(async () => {
  await store?.close()
  store = undefined
})

describe('which meeting tools a session is listed', () => {
  const at = { meeting: false, joinable: false, remembered: false, thread: 't1' }

  it('lists the join, the state and the leave where the agent may join, and no more than the last two once it may not', () => {
    expect(names(meetingServiceToolsFor({ ...at, joinable: true }))).toEqual([
      'joinMeeting',
      'getMeeting',
      'leaveMeeting'
    ])
    expect(names(meetingServiceToolsFor({ ...at, remembered: true }))).toEqual(['getMeeting', 'leaveMeeting'])
    expect(meetingServiceToolsFor(at)).toEqual([])
  })

  it('lists a meeting’s own session what belongs to its call, and nothing that joins or leaves one', () => {
    const own = { ...at, meeting: true, joinable: true, remembered: true, thread: 'subsession:call-1' }
    const tools = ['getMeeting', 'readTranscript', 'getRecording', 'sendChat']
    expect(names(meetingServiceToolsFor(own))).toEqual(tools)
    expect(names(meetingServiceToolsFor({ ...own, notes: true }))).toEqual([...tools, 'saveMeetingNotes'])
  })

  it('lists nothing to a narrowed session such as a follow-up check', () => {
    const thread = checkCoordinate('item-1')
    expect(meetingServiceToolsFor({ ...at, joinable: true, remembered: true, notes: true, thread })).toEqual([])
  })

  it('advertises exactly what each validator takes', () => {
    const fields = (schema: { properties?: Record<string, unknown>; required?: string[] }) => ({
      properties: Object.keys(schema.properties ?? {}).sort(),
      required: [...(schema.required ?? [])].sort()
    })
    const tools = [SERVICE_JOIN_MEETING_TOOL, ...MEETING_ASKER_TOOLS, ...MEETING_SESSION_TOOLS, SAVE_MEETING_NOTES_TOOL]
    for (const tool of tools) {
      const schema = MEETING_SERVICE_ARG_SCHEMAS.get(tool.name as 'joinMeeting') ?? SAVE_MEETING_NOTES_ARGS
      const json = z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' }) as Parameters<typeof fields>[0]
      expect(fields(json), tool.name).toEqual(fields(tool.inputSchema as Parameters<typeof fields>[0]))
    }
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

interface HarnessOpts {
  served?: boolean
  joinable?: boolean
  requester?: string
  /** Everyone else behind the turn, and whether each person counts as a member. */
  others?: string[]
  nobody?: boolean
  isMember?: (asker: ReadAsker) => Promise<boolean>
  answers?: MeetingCallOutcome[]
  screens?: boolean
  /** The service keeps the notes' files; notes are not offered when absent. */
  notes?: { kept: boolean }
}

function harness(opts: HarnessOpts) {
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
  const saves: string[] = []
  const sessionIds = new Map<string, string>()
  const tools = new MeetingServiceTools({
    notesServed: () => opts.notes !== undefined,
    screensServed: () => opts.screens === true,
    notes: {
      read: async (_ctx, path) => Buffer.from(`# From ${path}\n`),
      save: async (meeting, { markdown, title }) => {
        saves.push(`${meeting.meetingId}|${title}|${markdown.toString()}`)
        return { kept: opts.notes!.kept }
      },
      link: async () => 'https://console.example.test/acme/notes/notes-1'
    },
    client,
    memory,
    served: () => opts.served ?? true,
    joinable: () => joinable,
    session: async (at) => ({ key: at.thread === 't1' ? KEY : OWN_KEY, id: 'unused' }),
    sessionId: async (_agentId, key) =>
      sessionIds.get(key) ?? (sessionIds.set(key, `session-${sessionIds.size + 1}`), sessionIds.get(key)!),
    askers: async () => ({
      people: [...(opts.requester ? [opts.requester] : []), ...(opts.others ?? [])].map((userId) => ({
        kind: 'console' as const,
        userId
      })),
      nobody: opts.nobody ?? !opts.requester
    }),
    isMember: async (_agentId, asker) => (opts.isMember ? await opts.isMember(asker) : true),
    requesterId: async (_agentId, asker) => asker.userId,
    orgFor: () => 'org-1'
  })
  return {
    tools,
    memory,
    calls,
    saves,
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

/** The context of a meeting's own session. */
const inCall = () => ctx('subsession:call-1')
const own = (over: Partial<MeetingSession> = {}): MeetingSession => ({
  agentId: AGENT,
  meetingId: MEETING,
  sessionKey: OWN_KEY,
  hosted: 'unknown',
  requesterUserId: 'user-1',
  askedBySessionKey: KEY,
  ...over
})
const OURS =
  'It is taken as a meeting your organization hosts: what you say or change in the call needs approval by a member only while somebody from outside is there.'
const UNKNOWN = 'Nobody said that your organization hosts it, so a member approves what you say or change in the call.'

describe('forwarding the tools', () => {
  it('refuses every call while the service is not advertised, and takes no other tool', async () => {
    store = await openTestStore()
    const h = harness({ served: false })
    await expect(h.tools.call(ctx(), 'joinMeeting', { url: 'https://meet.google.com/abc-defg-hij' })).rejects.toThrow(
      /not available/
    )
    expect(await h.tools.call(ctx(), 'recall', {})).toBeUndefined()
    expect(h.tools.listed({ agentId: AGENT, thread: 't1' }, KEY)).toEqual([])
  })

  it('joins as the turn’s person with a fresh key, for a session of the meeting’s own that is remembered here', async () => {
    store = await openTestStore()
    const h = harness({ requester: 'user-1' })
    const out = await h.tools.call(ctx(), 'joinMeeting', { url: ' https://meet.google.com/ABC-defg-hij ' })
    expect(out).toEqual({
      result: {
        meetingId: MEETING,
        state: 'joining',
        created: true,
        notice: `This meeting keeps an audio recording and a transcript. ${UNKNOWN}`
      }
    })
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
    const session = (await store.meetingService.sessionOf(AGENT, MEETING))!
    expect(session).toEqual(own({ sessionKey: session.sessionKey }))
    expect(session.sessionKey).toMatch(/^slack:C1:subsession:call-[0-9a-f-]{36}:/)
    expect([h.memory.has(KEY), h.memory.isMeeting(KEY), h.memory.isMeeting(session.sessionKey)]).toEqual([
      true,
      false,
      true
    ])
  })

  it('takes the meeting for the organization’s own only when the person said so', async () => {
    store = await openTestStore()
    const h = harness({ requester: 'user-1' })
    const url = 'https://meet.google.com/abc-defg-hij'
    const out = (await h.tools.call(ctx(), 'joinMeeting', { url, hostedByUs: true })) as { result: { notice: string } }
    expect(out.result.notice).toContain(OURS)
    expect(h.calls[0]!.args).toEqual({ url, idempotencyKey: expect.any(String) })
    expect(await store.meetingService.sessionOf(AGENT, MEETING)).toMatchObject({ hosted: 'ours' })
  })

  it('answers a second join of this conversation with the meeting it has, as that meeting’s session', async () => {
    store = await openTestStore()
    const there: MeetingCallOutcome = { ok: false, code: 'already_joined', message: 'It is there.', grant: false }
    const state = (value: string): MeetingCallOutcome => ({ ok: true, result: { meetingId: MEETING, state: value } })
    const again: MeetingCallOutcome = { ok: true, result: { meetingId: MEETING, state: 'in_call', created: false } }
    const url = 'https://meet.google.com/abc-defg-hij'
    const h = harness({
      requester: 'user-1',
      answers: [again, state('in_call'), there, state('in_call'), again, state('in_call')]
    })
    await h.tools.call(ctx(), 'joinMeeting', { url })
    const session = await store.meetingService.sessionOf(AGENT, MEETING)
    expect(await h.tools.call(ctx(), 'joinMeeting', { url })).toMatchObject({ result: { meetingId: MEETING } })
    // After each answer that it is in the call, it is read what is recorded there now.
    const asked = h.calls.map((call) => [call.name, call.target.sessionId])
    expect(asked).toEqual([
      ['joinMeeting', 'session-1'],
      ['getMeeting', 'session-1'],
      ['joinMeeting', 'session-2'],
      ['getMeeting', 'session-1'],
      ['joinMeeting', 'session-1'],
      ['getMeeting', 'session-1']
    ])
    expect(await store.meetingService.sessionOf(AGENT, MEETING)).toEqual(session)
    // One that is over is not asked again, so the refusal stands.
    const over = harness({ requester: 'user-1', answers: [there, state('ended')] })
    expect(JSON.stringify(await over.tools.call(ctx(), 'joinMeeting', { url }))).toContain('already_joined')
  })

  it('joins without keeping audio when asked, and says what the meeting really keeps (§7.5)', async () => {
    store = await openTestStore()
    const url = 'https://meet.google.com/abc-defg-hij'
    const joined = (more: Record<string, unknown>): MeetingCallOutcome => ({
      ok: true,
      result: { meetingId: MEETING, state: 'joining', ...more }
    })
    const ask = async (...answers: MeetingCallOutcome[]) => {
      const h = harness({ requester: 'user-1', answers })
      const out = (await h.tools.call(ctx(), 'joinMeeting', { url, record: 'none' })) as { result: unknown }
      expect(h.calls[0]!.args).toEqual({ url, record: 'none', idempotencyKey: expect.any(String) })
      return { result: out.result, text: JSON.stringify(out.result), calls: h.calls.slice(1) }
    }
    const kept = await ask(joined({ created: true, record: 'none' }))
    expect(kept.result).toMatchObject({
      meetingId: MEETING,
      notice: `This meeting keeps the transcript and no audio. ${UNKNOWN}`
    })
    expect(kept.calls).toEqual([])
    // A service from before the option would record what it just joined, so the bot leaves at once.
    const old = await ask(joined({ created: true }), { ok: true, result: { state: 'ended' } })
    expect(old.result).toMatchObject({ mcpIsError: true })
    expect(old.text).toContain('told to leave at once')
    expect(old.calls).toEqual([
      {
        target: { agentId: AGENT, orgId: 'org-1', sessionId: 'session-1', scope: 'use' },
        name: 'leaveMeeting',
        args: { meetingId: MEETING }
      }
    ])
    const stuck = await ask(joined({ created: true }), {
      ok: false,
      code: 'unavailable',
      message: 'later',
      grant: false
    })
    expect(stuck.text).toContain(`Call leaveMeeting with meetingId ${MEETING}`)
    // A meeting that was there already is never ended for this; the person is told.
    const there = await ask(joined({ created: false, record: 'audio' }))
    expect(there.result).toMatchObject({ meetingId: MEETING, notice: expect.stringContaining('records its audio') })
    expect(there.calls).toEqual([])
    // One in the call may have been switched since, so its own word counts.
    const live = joined({ created: false, state: 'in_call', record: 'none' })
    const NOW = {
      meetingId: MEETING,
      state: 'in_call',
      createdAt: '2026-12-21T02:00:00.000Z',
      restarts: 0,
      transcript: 'live',
      recording: 'none'
    }
    const switched = await ask(live, { ok: true, result: { ...NOW, audio: { on: true } } })
    expect(switched.result).toMatchObject({ notice: expect.stringContaining('right now records audio. Anyone') })
    const quiet = await ask(live, { ok: true, result: { ...NOW, audio: { on: false } } })
    expect(quiet.result).toMatchObject({ notice: expect.stringContaining('records nothing and only transcribes') })
    const lost = await ask({ ok: false, code: 'unavailable', message: 'No answer.', grant: false })
    expect(lost.text).toContain('It is not known whether the notetaker is joining, or whether it records audio.')
    const refused = await ask({ ok: false, code: 'unavailable', message: 'No grant.', grant: true })
    expect(refused.text).not.toContain('not known')
  })

  it('offers shared screens only toward a Control Plane that records them, and says what is kept (§7.6)', async () => {
    store = await openTestStore()
    const url = 'https://meet.google.com/abc-defg-hij'
    const records = (screens: boolean) => {
      const listed = harness({ screens }).tools.listed({ agentId: AGENT, thread: 't1' }, KEY)
      const join = listed.find((tool) => tool.name === 'joinMeeting')!
      return (join.inputSchema as unknown as { properties: { record: { enum: string[] } } }).properties.record.enum
    }
    expect(records(false)).toEqual(['audio', 'none'])
    expect(records(true)).toEqual(['audio', 'screen', 'none'])
    const notice = async (record: string | undefined, kept: string) => {
      const result = { meetingId: MEETING, state: 'joining', created: true, record: kept }
      const h = harness({ requester: 'user-1', answers: [{ ok: true, result }] })
      const out = (await h.tools.call(ctx(), 'joinMeeting', { url, ...(record ? { record } : {}) })) as {
        result: { notice: string }
      }
      expect(h.calls[0]!.args).toEqual({ url, ...(record ? { record } : {}), idempotencyKey: expect.any(String) })
      return out.result.notice
    }
    const screens = 'This meeting keeps an audio recording, what people share on screen, and a transcript.'
    expect(await notice('screen', 'screen')).toBe(`${screens} ${UNKNOWN}`)
    expect(await notice(undefined, 'screen')).toBe(`${screens} ${UNKNOWN}`)
    expect(await notice('screen', 'audio')).toBe(
      `This meeting keeps an audio recording and a transcript. Shared screens are not recorded. ${UNKNOWN}`
    )
  })

  it('says in one sentence that the organization is out of credits, and keeps any other refusal’s words (§9.1)', async () => {
    store = await openTestStore()
    const refusal = async (message: string) => {
      const answers: MeetingCallOutcome[] = [{ ok: false, code: 'org_suspended', message, grant: true }]
      const h = harness({ requester: 'user-1', answers })
      return JSON.stringify(await h.tools.call(ctx(), 'joinMeeting', { url: 'https://meet.google.com/abc-defg-hij' }))
    }
    for (const code of ['out_of_credits', 'never_funded']) {
      const said = await refusal(`[ERR:${code}] Add credits at https://console.example.test/billing.`)
      expect(said).toContain('The organization is out of credits, so the notetaker can’t join.')
      expect(said).not.toContain('ERR:')
    }
    expect(await refusal('[ERR:standing_lapsed] Ask support.')).toContain('Ask support.')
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

  it('sends nothing unless everyone behind the turn is confirmed a member (§3.2)', async () => {
    store = await openTestStore()
    const url = { url: 'https://meet.google.com/abc-defg-hij' }
    const refused: HarnessOpts[] = [
      { requester: 'guest', isMember: async () => false },
      { requester: 'user-1', others: ['guest'], isMember: async (asker) => asker.userId !== 'guest' },
      { requester: 'user-1', nobody: true },
      {
        requester: 'user-1',
        isMember: async () => {
          throw new Error('the Control Plane is away')
        }
      }
    ]
    for (const opts of refused) {
      const h = harness(opts)
      await expect(h.tools.call(ctx(), 'joinMeeting', url)).rejects.toThrow(JOIN_MEMBERS_ONLY)
      expect(h.calls).toEqual([])
    }
    const both = harness({ requester: 'user-1', others: ['user-2'] })
    await both.tools.call(ctx(), 'joinMeeting', url)
    expect(both.calls[0]!.target.requesterUserId).toBe('user-1')
  })

  it('forwards the tools of a meeting’s own session with a use token, and shows a refusal as a tool error with its code', async () => {
    store = await openTestStore()
    await store.meetingService.openSession(own(), T0)
    const h = harness({
      answers: [
        { ok: true, result: { version: 'live', segments: [], participants: [] } },
        { ok: false, code: 'not_in_call', message: 'The meeting is not live.', grant: false }
      ]
    })
    expect(await h.tools.call(inCall(), 'readTranscript', { meetingId: MEETING, after: 3, limit: 50 })).toEqual({
      result: { version: 'live', segments: [], participants: [] }
    })
    expect(h.calls[0]).toEqual({
      target: { agentId: AGENT, orgId: 'org-1', sessionId: 'session-1', scope: 'use' },
      name: 'readTranscript',
      args: { meetingId: MEETING, after: 3, limit: 50 }
    })
    expect(await h.tools.call(inCall(), 'sendChat', { meetingId: MEETING, text: 'hello' })).toEqual({
      result: {
        mcpContent: [
          { type: 'text', text: JSON.stringify({ error: 'not_in_call', message: 'The meeting is not live.' }) }
        ],
        mcpIsError: true
      }
    })
    await expect(h.tools.call(inCall(), 'sendChat', { meetingId: MEETING, text: 'x'.repeat(501) })).rejects.toThrow(
      /at most 500/
    )
    // Characters as the service counts them: an emoji is one.
    await expect(
      h.tools.call(inCall(), 'sendChat', { meetingId: MEETING, text: '\u{1F600}'.repeat(500) })
    ).resolves.toBeDefined()
  })

  it('lets the conversation that asked read the state and have the bot leave, as the meeting’s session, whoever asks', async () => {
    store = await openTestStore()
    await store.meetingService.openSession(own(), T0)
    await store.meetingService.remember(AGENT, KEY, MEETING, T0)
    const h = harness({ isMember: async () => false })
    await h.memory.refresh(AGENT, KEY)
    await h.tools.call(ctx(), 'leaveMeeting', { meetingId: MEETING })
    expect(h.calls).toEqual([
      {
        target: { agentId: AGENT, orgId: 'org-1', sessionId: 'session-1', scope: 'use' },
        name: 'leaveMeeting',
        args: { meetingId: MEETING }
      }
    ])
    // What was said in the call belongs to the meeting's session.
    await expect(h.tools.call(ctx(), 'readTranscript', { meetingId: MEETING })).rejects.toThrow(/not available/)
    const other = await h.tools.call(ctx(), 'getMeeting', { meetingId: '00000000-0000-4000-8000-0000000000b2' })
    expect(JSON.stringify(other)).toContain('not_found')
    expect(h.calls).toHaveLength(1)
  })

  it('refuses a meeting’s own session every tool that joins or leaves a call', async () => {
    store = await openTestStore()
    await store.meetingService.openSession(own(), T0)
    const h = harness({ requester: 'user-1' })
    await expect(h.tools.call(inCall(), 'leaveMeeting', { meetingId: MEETING })).rejects.toThrow(/not available/)
    await expect(
      h.tools.call(inCall(), 'joinMeeting', { url: 'https://meet.google.com/abc-defg-hij' })
    ).rejects.toThrow(/not available/)
    expect(h.calls).toEqual([])
  })

  it('after the integration is off: no join, and only a session that started a meeting keeps the rest', async () => {
    store = await openTestStore()
    const h = harness({ requester: 'user-1' })
    await h.tools.call(ctx(), 'joinMeeting', { url: 'https://meet.google.com/abc-defg-hij' })
    h.setJoinable(false)
    expect(names(h.tools.listed({ agentId: AGENT, thread: 't1' }, KEY))).toEqual(names(MEETING_ASKER_TOOLS))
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

describe('saving a meeting’s notes (google-meeting-service.md §8.4, §8.5)', () => {
  const args = { meetingId: MEETING, path: 'meeting-notes.md', title: ' Billing\n发布计划 ' }

  it('takes the file of the meeting’s own session and answers with the page’s link', async () => {
    store = await openTestStore()
    await store.meetingService.openSession(own(), T0)
    const h = harness({ notes: { kept: true } })
    expect(await h.tools.call(inCall(), 'saveMeetingNotes', args)).toEqual({
      result: {
        saved: true,
        link: 'https://console.example.test/acme/notes/notes-1',
        whoCanOpen: expect.any(String)
      }
    })
    expect(h.saves).toEqual([`${MEETING}|Billing 发布计划|# From meeting-notes.md\n`])
  })

  it('says it where the service cannot keep the meeting’s files', async () => {
    store = await openTestStore()
    await store.meetingService.openSession(own(), T0)
    const out = await harness({ notes: { kept: false } }).tools.call(inCall(), 'saveMeetingNotes', args)
    expect(JSON.stringify(out)).toContain('cannot keep recordings and transcripts')
  })

  it('saves nothing from another session, for another meeting, or toward a CP that files no notes', async () => {
    store = await openTestStore()
    await store.meetingService.openSession(own(), T0)
    const h = harness({ requester: 'user-1', notes: { kept: true } })
    await expect(h.tools.call(ctx(), 'saveMeetingNotes', args)).rejects.toThrow(/not available/)
    const other = { ...args, meetingId: '00000000-0000-4000-8000-0000000000b2' }
    expect(JSON.stringify(await h.tools.call(inCall(), 'saveMeetingNotes', other))).toContain('not_found')
    for (const missing of ['path', 'title'])
      await expect(h.tools.call(inCall(), 'saveMeetingNotes', { ...args, [missing]: undefined })).rejects.toThrow(
        `saveMeetingNotes: missing required string argument: ${missing}`
      )
    expect(h.saves).toEqual([])
    expect(await harness({}).tools.call(inCall(), 'saveMeetingNotes', args)).toBeUndefined()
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
    const broke = {
      ok: false as const,
      code: 'org_suspended' as const,
      message: '[ERR:out_of_credits] Add.',
      grant: true
    }
    expect(inviteJoinOf(broke)).toEqual({
      kind: 'refused',
      message: 'The organization is out of credits, so the notetaker can’t join.'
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
