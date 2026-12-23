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
import type { ReadAsker } from '../src/assistant/place-access.js'
import { JOIN_MEMBERS_ONLY } from '../src/meetings/requester.js'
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

interface HarnessOpts {
  served?: boolean
  joinable?: boolean
  requester?: string
  /** Everyone else behind the turn, and whether each person counts as a member. */
  others?: string[]
  nobody?: boolean
  isMember?: (asker: ReadAsker) => Promise<boolean>
  answers?: MeetingCallOutcome[]
  /** The runtime cannot answer in a call. */
  unlockable?: boolean
  /** Who alone typed the turn; the requester when absent, nobody for null. */
  typist?: string | null
  typed?: boolean
  screens?: boolean
  notes?: { noLink?: boolean; panel?: boolean; saved?: Record<string, unknown> }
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
  const saves: Array<{ args: { path: string; title: string }; notes: { meetingId: string; recordingLink?: string } }> =
    []
  const notes = opts.notes
    ? {
        notesServed: () => true,
        notesPanel: () => opts.notes!.panel === true,
        recordingLink: (_agentId: string, meetingId: string) =>
          opts.notes!.noLink ? undefined : `https://console.example.test/acme/meetings/${meetingId}/recording`,
        saveNotes: async (
          _ctx: SessionContext,
          args: { path: string; title: string },
          notes: { meetingId: string; recordingLink?: string }
        ) => {
          saves.push({ args, notes })
          return opts.notes!.saved ?? { artifactId: 'notes-1', link: 'https://console.example.test/acme/notes/notes-1' }
        }
      }
    : {}
  const said: string[] = []
  const stopped: string[] = []
  const turn = { typist: opts.typist === undefined ? opts.requester : opts.typist, typed: opts.typed ?? true }
  const tools = new MeetingServiceTools({
    ...notes,
    ...(opts.screens ? { screensServed: () => true } : {}),
    client,
    memory,
    served: () => opts.served ?? true,
    joinable: () => joinable,
    session: async () => ({ key: KEY, id: 'session-1' }),
    askers: async () => ({
      people: [...(opts.requester ? [opts.requester] : []), ...(opts.others ?? [])].map((userId) => ({
        kind: 'console' as const,
        userId
      })),
      nobody: opts.nobody ?? !opts.requester
    }),
    isMember: async (_agentId, asker) => (opts.isMember ? await opts.isMember(asker) : true),
    requesterId: async (_agentId, asker) => asker.userId,
    orgFor: () => 'org-1',
    answers: () => !opts.unlockable,
    typist: async () => (turn.typist ? { kind: 'console', userId: turn.typist } : undefined),
    typed: () => turn.typed,
    announceLookups: async (at, text) => void said.push(`${at.meetingId} ${text}`),
    lookupsStopped: (at) => void stopped.push(at.meetingId)
  })
  return {
    turn,
    said,
    stopped,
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

describe('who may let a meeting look things up (§8.5)', () => {
  const url = 'https://meet.google.com/abc-defg-hij'
  const ON = `${MEETING} Internal lookups are on for this meeting. Anyone in the call can ask. Everyone in the call and in this conversation sees the answers.`
  const joined = (more: Record<string, unknown>): MeetingCallOutcome => ({
    ok: true,
    result: { meetingId: MEETING, state: 'joining', ...more }
  })
  const on = async () => await store!.meetingService.lookupsOn(AGENT, MEETING)
  const join = async (h: ReturnType<typeof harness>, args: Record<string, unknown> = { allowLookups: true }) =>
    JSON.stringify(await h.tools.call(ctx(), 'joinMeeting', { url, ...args }))
  const set = async (h: ReturnType<typeof harness>, allow: boolean) =>
    JSON.stringify(await h.tools.call(ctx(), 'setMeetingLookups', { meetingId: MEETING, allow }))

  it('is the requester at the join, said in the conversation and never told to the service', async () => {
    store = await openTestStore()
    const h = harness({ requester: 'user-1' })
    expect(await join(h)).toContain('Internal lookups are on for this meeting.')
    expect(h.calls[0]!.args).toEqual({ url, idempotencyKey: expect.any(String) })
    expect([await on(), h.said]).toEqual([true, [ON]])
  })

  it('leaves them off, saying nothing of it, when nobody asked', async () => {
    store = await openTestStore()
    for (const args of [{}, { allowLookups: false }]) {
      const h = harness({ requester: 'user-1' })
      expect(await join(h, args)).not.toContain('lookups')
      expect([await on(), h.said]).toEqual([false, []])
    }
  })

  it.each([
    ['several people or nobody typed the turn', { typist: null }, 'only when the person who sends the notetaker asks'],
    ['another person typed it', { typist: 'user-2' }, 'only when the person who sends the notetaker asks'],
    ['the runtime cannot be locked', { unlockable: true }, 'this agent cannot answer questions in a call']
  ] satisfies Array<[string, HarnessOpts, string]>)(
    'joins with them off and says why: %s',
    async (_why, opts, reason) => {
      store = await openTestStore()
      const h = harness({ requester: 'user-1', ...opts })
      expect(await join(h)).toContain(reason)
      expect([await on(), h.said, h.calls.length]).toEqual([false, [], 1])
    }
  )

  it('sets nothing for someone who is not a member, or a notetaker that left at once', async () => {
    store = await openTestStore()
    await expect(join(harness({ requester: 'guest', isMember: async () => false }))).rejects.toThrow(JOIN_MEMBERS_ONLY)
    const left = harness({ requester: 'user-1', answers: [joined({ created: true }), joined({ state: 'ended' })] })
    expect(await join(left, { allowLookups: true, record: 'none' })).toContain('told to leave at once')
    expect([await on(), left.said]).toEqual([false, []])
  })

  it('leaves the switch of a meeting that was there already', async () => {
    store = await openTestStore()
    const off = harness({ requester: 'user-1' })
    await join(off, {})
    const again = harness({ requester: 'user-1', answers: [joined({ created: false })] })
    expect(await join(again)).toContain('its internal lookups stay off; setMeetingLookups changes them')
    expect([await on(), again.said]).toEqual([false, []])
    await set(off, true)
    const third = harness({ requester: 'user-1', answers: [joined({ created: false })] })
    expect(await join(third)).toContain('stay on')
    expect([await on(), third.said]).toEqual([true, []])
  })

  it('takes nobody for the requester of a meeting that was there but whose first answer was lost', async () => {
    store = await openTestStore()
    const h = harness({ requester: 'user-2', answers: [joined({ created: false })] })
    expect(await join(h)).toContain('stay off')
    expect(await store.meetingService.asked(AGENT, KEY, MEETING)).toEqual({ lookups: false })
    expect(await set(h, true)).toContain('It is not known who sent the notetaker')
    expect([await on(), h.said]).toEqual([false, []])
  })

  it('takes "on" from the requester alone, by their own message, while the meeting runs', async () => {
    store = await openTestStore()
    const h = harness({ requester: 'user-1' })
    await join(h, {})
    for (const typist of ['user-2', null]) {
      h.turn.typist = typist
      expect(await set(h, true)).toContain('not_allowed')
    }
    expect([await on(), h.said]).toEqual([false, []])
    h.turn.typist = 'user-1'
    expect(await set(h, true)).toContain('sees the answers')
    await set(h, true)
    expect([await on(), h.said]).toEqual([true, [ON]])
    const over = harness({ requester: 'user-1', answers: [joined({ state: 'ended' })] })
    expect(await set(over, true)).toContain('This meeting is over')
  })

  it('takes "off" from anyone who writes here, never from a wake, and ends the session that answers', async () => {
    store = await openTestStore()
    const h = harness({ requester: 'user-1' })
    await join(h)
    h.turn.typist = null
    h.turn.typed = false
    expect(await set(h, false)).toContain('not_allowed')
    expect([await on(), h.stopped]).toEqual([true, []])
    h.turn.typed = true
    await set(h, false)
    await set(h, false)
    expect([await on(), h.stopped]).toEqual([false, [MEETING]])
  })

  it('is off for a calendar invite, whose requester may turn it on', async () => {
    store = await openTestStore()
    const h = harness({ requester: 'user-1' })
    const session = { key: KEY, id: 'session-1' }
    await h.tools.join({ agentId: AGENT, session, requesterUserId: 'user-1', url, idempotencyKey: 'k' })
    expect(await on()).toBe(false)
    await set(h, true)
    expect(await on()).toBe(true)
  })

  it('knows the requester by the chat identity they had before they linked an account', async () => {
    store = await openTestStore()
    const h = harness({ requester: 'user-1' })
    await h.memory.remember(AGENT, KEY, MEETING, { requesterUserId: 'someone-else' })
    expect(await set(h, true)).toContain('not_allowed')
    expect(await store.meetingService.asked(AGENT, KEY, MEETING)).toEqual({
      requesterUserId: 'someone-else',
      lookups: false
    })
  })

  it('is offered to a session with meetings, and only where questions can be answered', async () => {
    store = await openTestStore()
    const names = (h: ReturnType<typeof harness>) =>
      h.tools.listed({ agentId: AGENT, thread: 't1' }, KEY).map((tool) => tool.name)
    const joinHas = (h: ReturnType<typeof harness>) =>
      JSON.stringify(h.tools.listed({ agentId: AGENT, thread: 't1' }, KEY)[0]!.inputSchema).includes('allowLookups')
    const h = harness({ requester: 'user-1' })
    expect([names(h).includes('setMeetingLookups'), joinHas(h)]).toEqual([false, true])
    await expect(set(h, false)).rejects.toThrow('not available in this session')
    await join(h, {})
    expect(names(h)).toContain('setMeetingLookups')
    const plain = harness({ requester: 'user-1', unlockable: true })
    await plain.memory.refresh(AGENT, KEY)
    expect([names(plain).includes('setMeetingLookups'), joinHas(plain)]).toEqual([false, false])
    await expect(set(plain, true)).rejects.toThrow('not available in this session')
  })
})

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
    expect(out).toEqual({
      result: {
        meetingId: MEETING,
        state: 'joining',
        created: true,
        notice: 'This meeting keeps an audio recording and a transcript.'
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
    expect(await store.meetingService.meetingsOf(AGENT, KEY, 0)).toEqual([MEETING])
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
    expect(kept.result).toMatchObject({ meetingId: MEETING, notice: 'This meeting keeps the transcript and no audio.' })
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
    expect(await notice('screen', 'screen')).toBe(screens)
    expect(await notice(undefined, 'screen')).toBe(screens)
    expect(await notice('screen', 'audio')).toBe(
      'This meeting keeps an audio recording and a transcript. Shared screens are not recorded.'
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
      // Reading and leaving a meeting that exists ask nobody's standing.
      await h.tools.call(ctx(), 'leaveMeeting', { meetingId: MEETING })
      expect(h.calls.map((c) => c.name)).toEqual(['leaveMeeting'])
    }
    const both = harness({ requester: 'user-1', others: ['user-2'] })
    await both.tools.call(ctx(), 'joinMeeting', url)
    expect(both.calls[0]!.target.requesterUserId).toBe('user-1')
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
    expect(names(h.tools.listed({ agentId: AGENT, thread: 't1' }, KEY))).toEqual([
      ...names(MEETING_SERVICE_USE_TOOLS),
      'setMeetingLookups'
    ])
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

describe('saving a meeting’s notes (google-meeting-service.md §8.4)', () => {
  const LINK = `https://console.example.test/acme/meetings/${MEETING}/recording`
  const args = { meetingId: MEETING, path: 'notes.md', title: 'Weekly sync' }

  it('is listed beside the meeting tools only toward a CP that files notes', async () => {
    store = await openTestStore()
    expect(
      names(meetingServiceToolsFor({ joinable: true, remembered: false, thread: 't1', notes: 'panel' }))
    ).toContain('saveMeetingNotes')
    expect(meetingServiceToolsFor({ joinable: false, remembered: false, thread: 't1', notes: 'panel' })).toEqual([])
    expect(names(harness({}).tools.listed({ agentId: AGENT, thread: 't1' }, KEY))).not.toContain('saveMeetingNotes')
    expect(names(harness({ notes: {} }).tools.listed({ agentId: AGENT, thread: 't1' }, KEY))).toContain(
      'saveMeetingNotes'
    )
    expect(await harness({}).tools.call(ctx(), 'saveMeetingNotes', args)).toBeUndefined()
  })

  it('keeps the recording with the session’s use token, then publishes the notes with the recording’s link', async () => {
    store = await openTestStore()
    const h = harness({ notes: {}, answers: [{ ok: true, result: { meetingId: MEETING, kept: true } }] })
    const out = await h.tools.call(ctx(), 'saveMeetingNotes', args)
    const target = { agentId: AGENT, orgId: 'org-1', sessionId: 'session-1', scope: 'use' }
    expect(h.calls).toEqual([
      { target, name: 'keepRecording', args: { meetingId: MEETING } },
      { target, name: 'getMeeting', args: { meetingId: MEETING } }
    ])
    expect(h.saves).toEqual([
      { args: { path: 'notes.md', title: 'Weekly sync' }, notes: { meetingId: MEETING, recordingLink: LINK } }
    ])
    expect(out).toEqual({
      result: { artifactId: 'notes-1', link: 'https://console.example.test/acme/notes/notes-1', recordingLink: LINK }
    })
  })

  it('needs no recording link toward a CP whose notes page plays it, even while the console’s address is unknown', async () => {
    store = await openTestStore()
    const h = harness({
      notes: { panel: true, noLink: true },
      answers: [{ ok: true, result: { kept: false, files: 1 } }]
    })
    const listed = (at: ReturnType<typeof harness>) =>
      at.tools.listed({ agentId: AGENT, thread: 't1' }, KEY).find((t) => t.name === 'saveMeetingNotes')!.description
    expect(listed(h)).toContain('Leave the transcript and any recording link out')
    expect(listed(h)).toContain('The recording and the transcript stay as long as the notes do')
    expect(listed(harness({ notes: {} }))).toContain("that links the meeting's recording page")
    const out = (await h.tools.call(ctx(), 'saveMeetingNotes', args)) as { result: Record<string, unknown> }
    expect(h.saves).toEqual([{ args: { path: 'notes.md', title: 'Weekly sync' }, notes: { meetingId: MEETING } }])
    expect(out.result).not.toHaveProperty('recordingLink')
    expect(out.result.notice).toContain('cannot keep recordings and transcripts')
  })

  it('asks for no recording link in the notes of a meeting that kept no audio (§7.5)', async () => {
    store = await openTestStore()
    const h = harness({
      notes: {},
      answers: [
        { ok: true, result: { meetingId: MEETING, kept: true } },
        { ok: true, result: { meetingId: MEETING, state: 'ended', record: 'none' } }
      ]
    })
    const out = (await h.tools.call(ctx(), 'saveMeetingNotes', args)) as { result: Record<string, unknown> }
    expect(h.saves).toEqual([{ args: { path: 'notes.md', title: 'Weekly sync' }, notes: { meetingId: MEETING } }])
    expect(out.result).not.toHaveProperty('recordingLink')
  })

  it('publishes nothing for a meeting the session does not own or that is not ready', async () => {
    store = await openTestStore()
    const h = harness({
      notes: {},
      answers: [{ ok: false, code: 'not_ready', message: 'The recording is not ready yet.', grant: false }]
    })
    const out = (await h.tools.call(ctx(), 'saveMeetingNotes', args)) as { result: { mcpIsError?: boolean } }
    expect(out.result.mcpIsError).toBe(true)
    expect(h.saves).toEqual([])
  })

  it('files the notes with the link’s limit said where the service cannot keep audio, and nothing on an outage', async () => {
    store = await openTestStore()
    const h = harness({
      notes: { saved: { artifactId: 'notes-1', notice: 'Saved as a revision.' } },
      answers: [{ ok: true, result: { kept: false, files: 1 } }]
    })
    const out = (await h.tools.call(ctx(), 'saveMeetingNotes', args)) as { result: Record<string, unknown> }
    expect(h.saves).toHaveLength(1)
    expect(out.result.notice).toMatch(/^Saved as a revision\. This deployment cannot keep recordings/)
    // An outage never proved ownership, so nothing is published.
    const down = harness({ notes: {}, answers: [{ ok: false, code: 'unavailable', message: 'later', grant: true }] })
    const refused = (await down.tools.call(ctx(), 'saveMeetingNotes', args)) as { result: { mcpIsError?: boolean } }
    expect(refused.result.mcpIsError).toBe(true)
    expect(down.saves).toEqual([])
  })

  it('refuses bad arguments and waits while the console’s address is unknown', async () => {
    store = await openTestStore()
    const h = harness({ notes: {} })
    await expect(h.tools.call(ctx(), 'saveMeetingNotes', { ...args, title: '' })).rejects.toThrow(/saveMeetingNotes/)
    const unknown = harness({ notes: { noLink: true } })
    const out = (await unknown.tools.call(ctx(), 'saveMeetingNotes', args)) as { result: { mcpIsError?: boolean } }
    expect(out.result.mcpIsError).toBe(true)
    expect(unknown.calls).toEqual([])
    expect(h.calls).toEqual([])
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
