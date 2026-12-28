// A meeting's session in a running daemon (google-meeting-service.md §8.5): where it is, what it is given, who may write in it, its rounds, its notes and its last turn.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  MEETING_NOTES_PANEL_FEATURE,
  MEETING_SERVICE_FEATURE,
  MEETING_SERVICE_NOTES_FEATURE,
  MEETING_SESSION_FEATURE,
  MEETING_UPCOMING_FEATURE,
  type SessionMeetingEvent
} from '@agentconnect.md/protocol'
import { Daemon } from '../src/daemon.js'
import { CALL_CANNOT_ANSWER } from '../src/meetings/call-rounds.js'
import { executeTool, type OpsDeps, type SessionContext } from '../src/mcp/ops.js'
import { isCallSessionKey } from '../src/session/subsession-coordinate.js'
import { chatSessionKey } from '../src/session/chat-application.js'
import { WAIT } from './wait-support.js'

const FIXTURE = fileURLToPath(new URL('./fixtures/call-acp-agent.mjs', import.meta.url))
const AGENT = 'bot-a'
const CONVERSATION = '00000000-0000-4000-8000-0000000000d1'
const CONSOLE_SESSION = '00000000-0000-4000-8000-0000000000e1'
const MEETING = '00000000-0000-4000-8000-0000000000b1'
const TICKET = '00000000-0000-4000-8000-0000000000c1'
const ASKER_KEY = chatSessionKey(CONVERSATION, AGENT)

let daemon: Daemon | undefined
const envs: Array<[string, string | undefined]> = []
afterEach(async () => {
  await daemon?.stop()
  daemon = undefined
  for (const [name, value] of envs.splice(0)) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
})
const setEnv = (name: string, value: string) => {
  envs.push([name, process.env[name]])
  process.env[name] = value
}

type Note = { kind: string; pid: number } & Record<string, any>

/** `console` sends the notetaker from the console; otherwise a web chat asked for it. */
async function boot(
  opts: {
    console?: boolean
    model?: string
    hosted?: 'ours' | 'other' | 'unknown'
    /** Meet shows no name. */ nameless?: boolean
    /** A service that does not say the code. */ codeless?: boolean
    /** The join failed instead of getting in. */ refused?: boolean
  } = {}
) {
  const root = mkdtempSync(join(tmpdir(), 'ac-call-'))
  const log = join(root, 'agent.log')
  setEnv('CALL_AGENT_MODEL', opts.model ?? 'claude-opus-5-6')
  writeFileSync(
    join(root, 'config.json'),
    JSON.stringify({
      version: 1,
      controlPlane: { enabled: false },
      runtimes: { 'claude-acp': { command: process.execPath, args: [FIXTURE, log, '0.119.2'] } }
    })
  )
  const adir = join(root, 'agents', AGENT)
  mkdirSync(join(adir, 'workspace'), { recursive: true })
  writeFileSync(
    join(adir, 'agent.json'),
    JSON.stringify({
      id: AGENT,
      name: AGENT,
      displayName: 'Nova Helper',
      status: 'active',
      runtime: 'claude-acp',
      description: 'Knows the refund service.',
      workspace: { mode: 'from-scratch', path: join(adir, 'workspace') },
      integrations: [],
      output: { mode: 'low' },
      runtimeOverrides: { env: [], secrets: [{ name: 'DEPLOY_TOKEN', value: 'secret-example' }] }
    })
  )
  daemon = new Daemon({ root, sandboxMechanism: null, probeRuntimes: async () => [] } as never)
  await daemon.start()
  const d = daemon as any
  const features: string[] = [MEETING_SERVICE_FEATURE, MEETING_SERVICE_NOTES_FEATURE, MEETING_NOTES_PANEL_FEATURE]
  const cp: Record<string | symbol, unknown> = { supportsServerFeature: (name: string) => features.includes(name) }
  d.cpClient = new Proxy(cp, { get: (target, name) => (name in target ? target[name] : () => undefined) })
  const published: string[] = []
  d.publishLiveNotes = async (_session: unknown, title: string | undefined, markdown: Buffer) => {
    published.push(`${title}|${markdown.toString()}`)
    return 'notes-1'
  }
  // The meeting service, as the daemon's client reads it.
  const service = {
    chat: [] as string[],
    turns: [] as unknown[],
    segments: [] as Record<string, unknown>[],
    version: 'live',
    state: 'in_call',
    outsiders: 'none',
    audio: { on: true } as { on: boolean } | undefined,
    sessions: new Set<string>(),
    read: async (): Promise<unknown> => ({
      ok: true,
      result: {
        meetingId: MEETING,
        ...(opts.codeless ? {} : { code: 'abc-defg-hij' }),
        state: service.state,
        ...(opts.nameless ? {} : { title: 'Refunds weekly' }),
        createdAt: new Date().toISOString(),
        restarts: 0,
        transcript: 'live',
        record: 'screen',
        recording: 'recording',
        ...(service.audio ? { audio: service.audio } : {}),
        screens: { on: true, files: 0, partial: false },
        call: { people: ['Dana'], sharing: [], speaking: null, outsiders: service.outsiders }
      }
    })
  }
  d.meetingServiceClient.call = async (
    target: { sessionId: string },
    name: string,
    args: { text?: string; after?: number; on?: boolean }
  ) => {
    service.sessions.add(target.sessionId)
    if (name === 'sendChat') service.chat.push(args.text!)
    else if (name === 'getMeeting') return await service.read()
    else if (name === 'joinMeeting')
      return { ok: true, result: { meetingId: MEETING, state: 'joining', created: true } }
    else if (name === 'turnScreen' || name === 'turnAudio')
      return service.turns.push({ name, ...args }) && { ok: true, result: { on: args.on, changed: true } }
    else if (name === 'readTranscript') {
      const segments = service.segments.filter((s) => args.after === undefined || Number(s.seq) > args.after)
      return { ok: true, result: { version: service.version, segments, participants: ['Dana'] } }
    }
    return { ok: true, result: { kept: true } }
  }
  if (!opts.console) {
    await d.store.upsertSession({
      key: ASKER_KEY,
      agentId: AGENT,
      platform: 'webchat',
      channel: CONVERSATION,
      thread: `webchat:${CONVERSATION}`,
      acpSessionId: null,
      state: 'idle',
      lastDeliveredTs: null,
      updatedAt: 1
    })
    await d.meetingServiceTools.join({
      agentId: AGENT,
      asker: { platform: 'webchat', channel: CONVERSATION, key: ASKER_KEY },
      requesterUserId: 'user-1',
      hosted: opts.hosted ?? 'ours',
      url: 'https://meet.google.com/abc-defg-hij',
      idempotencyKey: 'key-1'
    })
  }
  const askerId = opts.console ? undefined : await d.store.ensureOutwardSessionId(ASKER_KEY, AGENT, 1)
  const own = async () => await d.store.meetingService.sessionOf(AGENT, MEETING)
  const sessionId = opts.console ? CONSOLE_SESSION : await d.store.outwardSessionIdFor((await own()).sessionKey, AGENT)
  let seq = 0
  const event = async (kind: SessionMeetingEvent['kind']) =>
    await d.meetingEvents.handle({
      eventId: `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`,
      ticketId: TICKET,
      sessionId,
      agentId: AGENT,
      meetingId: MEETING,
      seq,
      kind,
      requesterUserId: 'user-1',
      at: new Date().toISOString(),
      ...(opts.console ? { conversationId: CONVERSATION, hosted: 'ours' } : {})
    } satisfies SessionMeetingEvent)
  const say = async (text: string, mentioned = true) => {
    const segment = { seq: service.segments.length + 1, startMs: 0, endMs: 900, speaker: 'Dana', text }
    service.segments.push({ ...segment, ...(mentioned ? { mentioned } : {}) })
    const answer = await event('speech')
    await d.callRounds.start(TICKET)
    return answer
  }
  const notes = (kind: string): Note[] =>
    existsSync(log)
      ? readFileSync(log, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line) as Note)
          .filter((note) => note.kind === kind)
      : []
  /** What a conversation's record shows, oldest first. */
  const shown = async (thread: string): Promise<string[]> =>
    (
      await d.store.db
        .prepare("SELECT text FROM transcript WHERE kind = 'text' AND thread = ? ORDER BY revision")
        .all(thread)
    ).map((row: { text: string }) => row.text)
  const thread = async () => (await d.store.getSession((await own()).sessionKey))?.thread as string
  /** The daemon's side of the tools the newest session was given. */
  const context = (): SessionContext => {
    const { params } = notes('session').at(-1)!
    const token = params.mcpServers[0].env.find((entry: { name: string }) => entry.name === 'AC_MCP_TOKEN').value
    return d.mcp.sessions.get(token) as SessionContext
  }
  const deps = () => ({ ...d.mcp.deps, canRun: () => true }) as OpsDeps
  expect(await event(opts.refused ? 'failed' : 'admitted')).toMatchObject({ ok: true })
  if (!opts.refused) await vi.waitFor(() => expect(published).toHaveLength(1), WAIT)
  await vi.waitFor(async () => expect((await d.store.getSession((await own()).sessionKey))?.state).toBe('idle'), WAIT)
  return { d, adir, askerId, service, published, own, event, say, notes, shown, thread, context, deps }
}

const LINK = '/notes/notes-1'
const ASKER_THREAD = `webchat:${CONVERSATION}`

describe('when the notetaker is in the call', () => {
  it('opens a session beside the conversation that asked, asks the model nothing, and says there once where the notes are', async () => {
    const h = await boot()
    expect(h.d.registrationFeatures()).toEqual(
      expect.arrayContaining([MEETING_SESSION_FEATURE, MEETING_UPCOMING_FEATURE])
    )
    const { sessionKey } = await h.own()
    expect(isCallSessionKey(sessionKey)).toBe(true)
    expect(await h.d.store.getSession(sessionKey)).toMatchObject({
      channel: CONVERSATION,
      title: 'Google Meet abc-defg-hij',
      originSessionId: h.askerId
    })
    expect(await h.d.store.getSessionClassificationByKey(sessionKey)).toMatchObject({ meeting: true })
    expect([h.notes('session').length, h.notes('prompt')]).toEqual([1, []])
    expect(h.published).toEqual(['Refunds weekly|# Refunds weekly\n'])
    await vi.waitFor(async () => expect(await h.shown(ASKER_THREAD)).toHaveLength(1), WAIT)
    expect((await h.shown(ASKER_THREAD))[0]).toMatch(
      /^The notetaker is in the call\. The notes, live: .*\/notes\/notes-1$/
    )
    await h.d.ensureMeetingNotes(await h.own())
    expect([h.published.length, (await h.shown(ASKER_THREAD)).length]).toEqual([1, 1])
  })

  it('is the console join’s conversation itself, under the id the control plane fixed', async () => {
    const h = await boot({ console: true })
    expect(await h.own()).toMatchObject({ sessionKey: ASKER_KEY, hosted: 'ours' })
    expect(await h.d.store.outwardSessionIdFor(ASKER_KEY, AGENT)).toBe(CONSOLE_SESSION)
    await vi.waitFor(async () => expect((await h.shown(ASKER_THREAD)).at(-1)).toContain(LINK), WAIT)
    expect((await h.shown(ASKER_THREAD)).at(-1)).toContain('from the console')
  })

  it('is named by the code, also when a console join never got in, and as before when the service does not say it', async () => {
    const title = async (opts: Parameters<typeof boot>[0]) => {
      const h = await boot(opts)
      const row = await h.d.store.getSession((await h.own()).sessionKey)
      await h.d.stop()
      daemon = undefined
      return row.title
    }
    expect(await title({ console: true })).toBe('Google Meet abc-defg-hij')
    expect(await title({ console: true, refused: true })).toBe('Google Meet abc-defg-hij')
    expect(await title({ codeless: true })).toBe('Google Meeting')
  })

  it('gives it all the agent has, the meeting’s own tools, and none that needs a person or leaves the call', async () => {
    const h = await boot()
    expect(h.notes('start').at(-1)!.env.DEPLOY_TOKEN).toBe('secret-example')
    await h.say('Nova, was it merged?')
    const given = JSON.stringify([h.notes('session'), h.notes('prompt')])
    expect(given).toContain('Knows the refund service.')
    expect(given).toContain(`You are Nova Helper's notetaker in Google Meet meeting ${MEETING}`)
    const tools = h.context().tools.map((tool) => tool.name)
    expect(tools).toEqual(
      expect.arrayContaining([
        'getMeeting',
        'readTranscript',
        'getRecording',
        'sendChat',
        'saveMeetingNotes',
        'getMeetingState',
        'recordVideo',
        'recordAudio'
      ])
    )
    for (const never of ['joinMeeting', 'leaveMeeting', 'publishArtifact', 'saveSchedule'])
      expect(tools).not.toContain(never)
  })
})

describe('a round', () => {
  it('posts its answer in the meeting, and the conversation shows the question and the answer', async () => {
    const h = await boot()
    await h.say('Nova, was the refund change merged?')
    expect(h.service.chat).toEqual(['It was merged.'])
    expect(await h.shown(await h.thread())).toEqual(['Dana: Nova, was the refund change merged?', 'It was merged.'])
    // The conversation that asked was told of the notes, and of nothing since.
    expect(await h.shown(ASKER_THREAD)).toHaveLength(1)
    const [prompt] = h.notes('prompt')
    expect(prompt!.text).toContain('Recording right now: audio is recorded; recording shared screens is on.')
    expect(prompt!.text).toContain('No approval is needed right now.')
    // One session answers for the whole meeting, and the service knows it alone.
    await h.say('Nova, and the other one?')
    expect(h.notes('prompt')[1]!.text).not.toContain('refund change')
    expect(h.notes('session')).toHaveLength(1)
    expect([...h.service.sessions]).toHaveLength(1)
    expect((await h.d.store.getSession((await h.own()).sessionKey)).title).toBe('Google Meet abc-defg-hij')
  })

  it('leaves no trace when nobody asked anything', async () => {
    for (const console of [false, true]) {
      const h = await boot({ console })
      const thread = await h.thread()
      const before = await h.shown(thread)
      await h.say('We talk with each other.', false)
      expect(h.notes('prompt')).toHaveLength(1)
      expect([h.service.chat, await h.shown(thread)]).toEqual([[], before])
      await h.d.stop()
      daemon = undefined
    }
  })

  it('without its name said, answers only on a model measured to judge that', async () => {
    const h = await boot({ model: 'claude-haiku-5-5' })
    await h.say('Was the refund change merged?', false)
    expect([h.service.chat, await h.shown(await h.thread())]).toEqual([[], []])
    await h.say('Nova, was it?')
    expect(h.service.chat).toEqual(['It was merged.'])
  })

  it('puts the answer before the members while somebody from outside is there, or whose meeting it is is not known', async () => {
    for (const opts of [{ hosted: 'unknown' as const }, { hosted: 'ours' as const, outsiders: 'some' }]) {
      const h = await boot({ hosted: opts.hosted })
      h.service.outsiders = opts.outsiders ?? 'none'
      await h.say('Nova, was it merged?')
      expect(h.service.chat).toEqual([expect.stringContaining(LINK)])
      const at = { agentId: AGENT, meetingId: MEETING }
      const [waiting] = (await h.d.meetingApprovals.list(at)).approvals
      expect(waiting).toMatchObject({ state: 'pending', kind: 'answer', askedBy: ['Dana'] })
      const approve = { ...at, approvalId: waiting.id, decision: 'approve', userId: 'user-1', agentRule: false }
      expect(await h.d.meetingApprovals.decide(approve)).toMatchObject({ ok: true })
      await vi.waitFor(() => expect(h.service.chat.at(-1)).toBe('It was merged.'), WAIT)
      await h.d.stop()
      daemon = undefined
    }
  })

  it('says it is not known what is recorded when that cannot be read, and holds the answer back', async () => {
    const h = await boot()
    h.service.read = async () => ({ ok: false, code: 'unavailable', message: 'down' })
    await h.say('Nova, are you recording?')
    expect(h.notes('prompt')[0]!.text).toContain('Recording right now: not known.')
    expect(h.service.chat).toEqual([expect.stringContaining(LINK)])
  })

  it('says it cannot answer when the model fails, and writes why once', async () => {
    const h = await boot({ console: true })
    const before = (await h.shown(ASKER_THREAD)).length
    await h.say('Nova, fail please')
    expect(h.service.chat).toEqual([CALL_CANNOT_ANSWER])
    expect((await h.shown(ASKER_THREAD)).slice(before)).toEqual([
      expect.stringMatching(/^A question in the meeting was not answered: .*the model is overloaded/)
    ])
    await h.say('Nova, and now?')
    expect(h.service.chat.at(-1)).toBe('It was merged.')
  })

  it('stops work nobody asked for once somebody says its name', async () => {
    const h = await boot()
    const working = h.say('We should take forever.', false)
    await vi.waitFor(() => expect(h.notes('prompt')).toHaveLength(1), WAIT)
    await h.say('Nova, was it merged?')
    await working
    expect(h.service.chat).toEqual(['It was merged.'])
    expect(await h.shown(await h.thread())).toEqual(['Dana: Nova, was it merged?', 'It was merged.'])
  })

  it('uses the switches for whoever asks in the round, and outside one for nobody', async () => {
    const h = await boot()
    const ctx = h.context()
    expect(await executeTool(ctx, 'getMeetingState', {}, h.deps())).toEqual({
      recording: 'Recording right now: audio is recorded; recording shared screens is on.',
      inTheCall: ['Dana'],
      sharingAScreen: [],
      speaking: 'not known'
    })
    await expect(executeTool(ctx, 'recordVideo', { on: true }, h.deps())).rejects.toThrow(
      'nobody in the call is asking'
    )
    // A start counts from the first line asked, a stop from the last.
    h.d.callRounds.asked.set((await h.own()).sessionKey, { askedBy: [], question: '', at: { from: 1000, to: 5000 } })
    expect(await executeTool(ctx, 'recordVideo', { on: true }, h.deps())).toMatchObject({
      recordingSharedScreens: true
    })
    await executeTool(ctx, 'recordVideo', { on: false }, h.deps())
    expect(h.service.turns).toEqual([
      { name: 'turnScreen', meetingId: MEETING, on: true, askedAtMs: 1000 },
      { name: 'turnScreen', meetingId: MEETING, on: false, askedAtMs: 5000 }
    ])
  })

  it('uses both switches without an approval, whoever hosts and with somebody from outside in the call', async () => {
    const h = await boot({ hosted: 'other' })
    h.service.outsiders = 'some'
    const ctx = h.context()
    h.d.callRounds.asked.set((await h.own()).sessionKey, { askedBy: [], question: '', at: { from: 1000, to: 5000 } })
    for (const [name, key] of [
      ['recordAudio', 'recordingAudio'],
      ['recordVideo', 'recordingSharedScreens']
    ] as const)
      for (const on of [true, false])
        expect(await executeTool(ctx, name, { on }, h.deps())).toMatchObject({ [key]: on })
    expect(h.service.turns).toMatchObject([
      { name: 'turnAudio', on: true, askedAtMs: 1000 },
      { name: 'turnAudio', on: false, askedAtMs: 5000 },
      { name: 'turnScreen', on: true },
      { name: 'turnScreen', on: false }
    ])
    expect((await h.d.meetingApprovals.list({ agentId: AGENT, meetingId: MEETING })).approvals).toEqual([])
  })
})

describe('who writes in a meeting’s session', () => {
  it('is only the daemon where it is beside the conversation that asked', async () => {
    const h = await boot()
    const thread = await h.thread()
    for (const source of ['user', 'agent', 'system'])
      expect(
        await h.d.dispatch(
          AGENT,
          {
            msgId: `m-${source}`,
            traceId: 't',
            source,
            platform: 'webchat',
            channel: CONVERSATION,
            thread,
            sender: { id: 'user-1', isBot: false },
            text: 'hello',
            isDm: true,
            mentionedBots: []
          },
          undefined,
          undefined,
          { callFrom: AGENT, hopCount: 0, deliveryId: `d-${source}` }
        )
      ).toBeNull()
    expect(h.notes('prompt')).toEqual([])
  })

  it('is a member too in a console join’s conversation, whose message gets a turn of its own', async () => {
    const h = await boot({ console: true })
    const round = h.say('Nova, please take forever.')
    await vi.waitFor(() => expect(h.notes('prompt')).toHaveLength(1), WAIT)
    const typed = h.d.dispatch(AGENT, {
      msgId: 'm-1',
      traceId: 't',
      source: 'user',
      platform: 'webchat',
      channel: CONVERSATION,
      thread: ASKER_THREAD,
      sender: { id: 'user-1', isBot: false },
      text: 'What did they decide?',
      isDm: true,
      mentionedBots: []
    })
    await h.d.callTurns.quiet(ASKER_KEY)
    await Promise.all([round, typed])
    const prompts = h.notes('prompt').map((note) => note.text as string)
    expect(prompts.filter((text) => text.includes('What did they decide?'))).toHaveLength(1)
    expect(prompts.find((text) => text.includes('take forever'))).not.toContain('What did they decide?')
    // The answer to the member stays in the conversation.
    expect(h.service.chat).not.toContain('It was merged.')
    expect(await h.shown(ASKER_THREAD)).toEqual(expect.arrayContaining(['What did they decide?', 'It was merged.']))
  })
})

describe('the notes the agent saves', () => {
  /** Every text the agent was given, unescaped. */
  const given = (value: unknown): string[] =>
    typeof value === 'string' ? [value] : value && typeof value === 'object' ? Object.values(value).flatMap(given) : []

  it('are taken from the one path the prompt names, under the agent’s title where Meet shows no name', async () => {
    const h = await boot({ nameless: true })
    expect(h.published).toEqual(['Meeting|# Meeting\n'])
    await h.say('Nova, was it merged?')
    const told = given([h.notes('session'), h.notes('prompt')]).join('\n')
    const section = told.slice(told.indexOf('## The notes'), told.indexOf('## What needs approval'))
    const paths = section.match(/[^\s`(]*meeting-notes\.md/g)!
    expect(paths).toHaveLength(1)
    const outputs = /^- (.+?) — save files you generate/m.exec(told)![1]!
    const save = async (path: string) =>
      await executeTool(h.context(), 'saveMeetingNotes', { meetingId: MEETING, path, title: '发布计划' }, h.deps())
    await expect(save(paths[0]!)).rejects.toThrow(
      /there is no file .* Write the notes to files:outputs\/meeting-notes\.md/
    )
    await expect(save('files:meeting-notes.md')).rejects.toThrow(/Write the notes to files:outputs\/meeting-notes\.md/)
    mkdirSync(outputs, { recursive: true })
    writeFileSync(join(outputs, 'meeting-notes.md'), '# 发布计划\n')
    expect(await save(paths[0]!)).toMatchObject({ saved: true, link: expect.stringContaining(LINK) })
    expect(h.published.at(-1)).toBe('发布计划|# 发布计划\n')
    const tool = h.context().tools.find((entry) => entry.name === 'saveMeetingNotes')!
    expect(JSON.stringify(tool)).toContain(paths[0])
  })
})

describe('after the call', () => {
  const FINAL = [
    { seq: 10, startMs: 0, endMs: 900, speaker: 'Dana', text: 'Nova, was it merged?', liveSeq: 1 },
    { seq: 11, startMs: 1000, endMs: 1900, speaker: 'Lee', text: 'Launch on 12 January.' },
    { seq: 12, startMs: 2000, endMs: 2900, gap: 'transcription_failed' }
  ]

  it.each([false, true])(
    'gives one last turn what the session has not read, answered in its conversation: console %s',
    async (console) => {
      const h = await boot({ console })
      await h.say('Nova, was it merged?')
      h.service.state = 'ended'
      expect(await h.event('ended')).toMatchObject({ ok: true })
      h.service.segments = FINAL
      h.service.version = 'final'
      expect(await h.event('ready')).toMatchObject({ ok: true })
      await vi.waitFor(async () => expect((await h.shown(await h.thread())).at(-1)).toBe('It was merged.'), WAIT)
      await vi.waitFor(() => expect(h.notes('prompt')).toHaveLength(2), WAIT)
      const last = h.notes('prompt')[1]!.text as string
      expect(last).toContain('The call is over and its final transcript is ready.')
      expect(last).toContain('Launch on 12 January.')
      expect(last).toContain('{"notTranscribed":true}')
      expect(last).not.toContain('was it merged')
      await vi.waitFor(
        async () => expect((await h.shown(await h.thread())).filter((t) => t === 'It was merged.')).toHaveLength(2),
        WAIT
      )
      // Neither the meeting nor, beside it, the conversation that asked hears of it.
      expect(h.service.chat).toEqual(['It was merged.'])
      if (!console) expect(await h.shown(ASKER_THREAD)).toHaveLength(1)
      // Later speech and a second `ready` do nothing.
      await h.event('speech')
      await h.event('ready')
      expect(h.notes('prompt')).toHaveLength(2)
    }
  )

  it('drops what waits for approval when the call ends', async () => {
    const h = await boot({ hosted: 'unknown' })
    await h.say('Nova, was it merged?')
    await h.event('ended')
    const [row] = (await h.d.meetingApprovals.list({ agentId: AGENT, meetingId: MEETING })).approvals
    expect(row.state).toBe('dropped')
  })

  it('answers session_gone once the session was deleted, and never brings it back', async () => {
    const h = await boot()
    const { sessionKey } = await h.own()
    await h.d.store.deleteSession(sessionKey)
    for (const kind of ['speech', 'ready'] as const)
      expect(await h.event(kind)).toMatchObject({ ok: false, code: 'session_gone' })
    expect(await h.d.store.getSession(sessionKey)).toBeUndefined()
  })
})
