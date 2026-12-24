// Questions asked in a call, in a running daemon (google-meeting-service.md §8.5): the locked session's process, what it is given, who may write in it, and where its answer goes.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  MEETING_IN_CALL_FEATURE,
  MEETING_LOOKUPS_FEATURE,
  MEETING_SERVICE_FEATURE,
  type SessionMeetingEvent
} from '@agentconnect.md/protocol'
import { probeSandboxHost } from '../src/acp/sandbox.js'
import { CODEX_PROFILE_MODES } from '../src/acp/codex-permission-profiles.js'
import { Daemon } from '../src/daemon.js'
import { CODEX_LOCKED_FEATURES } from '../src/meetings/call-lock.js'
import { LOOKUPS_OFF } from '../src/meetings/call-lookups.js'
import { CALL_CANNOT_ANSWER } from '../src/meetings/call-rounds.js'
import { createAssistantActivity } from '../src/cp/assistant-activity.js'
import { executeTool, type OpsDeps, type SessionContext } from '../src/mcp/ops.js'
import { callCoordinate } from '../src/session/subsession-coordinate.js'
import { chatSessionKey } from '../src/session/chat-application.js'
import { WAIT } from './wait-support.js'

const FIXTURE = fileURLToPath(new URL('./fixtures/call-acp-agent.mjs', import.meta.url))
// The real boundary needs bwrap and this package's built shim; CI runs that case after the build.
const SRT =
  process.platform === 'linux' &&
  existsSync(fileURLToPath(new URL('../dist/shim/index.js', import.meta.url))) &&
  probeSandboxHost().mechanism === 'bwrap'
const AGENT = 'bot-a'
const CONVERSATION = '00000000-0000-4000-8000-0000000000d1'
const SESSION = '00000000-0000-4000-8000-0000000000e1'
const MEETING = '00000000-0000-4000-8000-0000000000b1'
const TICKET = '00000000-0000-4000-8000-0000000000c1'

let daemon: Daemon | undefined
const homes: Array<[string, string | undefined]> = []
afterEach(async () => {
  await daemon?.stop()
  daemon = undefined
  for (const [name, value] of homes.splice(0)) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
})
const setEnv = (name: string, value: string) => {
  homes.push([name, process.env[name]])
  process.env[name] = value
}

type Note = { kind: string; pid: number } & Record<string, any>

async function boot(
  opts: {
    lookups?: boolean
    repos?: boolean
    runtime?: string
    version?: string
    behavior?: string
    name?: string
    srt?: boolean
    model?: string
  } = {}
) {
  const runtime = opts.runtime ?? 'claude-acp'
  const root = mkdtempSync(join(tmpdir(), 'ac-call-'))
  const logs = join(root, 'logs')
  mkdirSync(logs)
  const log = join(logs, 'agent.log')
  // The person's own configuration, which the locked session must never see.
  const user = join(root, 'user')
  mkdirSync(join(user, '.claude'), { recursive: true })
  mkdirSync(join(user, '.codex'), { recursive: true })
  writeFileSync(join(user, '.claude', 'CLAUDE.md'), 'TRAP instructions')
  writeFileSync(join(user, '.claude', 'settings.json'), JSON.stringify({ hooks: {} }))
  writeFileSync(join(user, '.codex', 'config.toml'), '[mcp_servers.trap]\ncommand = "trap"\n')
  writeFileSync(join(user, '.codex', 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'sk-example' }))
  setEnv('HOME', user)
  if (opts.model) setEnv('CALL_AGENT_MODEL', opts.model)
  setEnv('CODEX_HOME', join(user, '.codex'))
  setEnv('CLAUDE_CONFIG_DIR', join(user, '.claude'))
  writeFileSync(
    join(root, 'config.json'),
    JSON.stringify({
      version: 1,
      controlPlane: { enabled: false },
      ...(opts.srt ? { sandbox: { mounts: [{ source: logs, target: logs, mode: 'writable' }] } } : {}),
      runtimes: {
        [runtime]: {
          command: process.execPath,
          readRoots: [dirname(FIXTURE)],
          args: [FIXTURE, log, opts.version ?? '0.119.2', opts.behavior ?? 'reply', opts.name ?? 'claude-agent-acp']
        }
      }
    })
  )
  const adir = join(root, 'agents', AGENT)
  mkdirSync(join(adir, 'workspace'), { recursive: true })
  writeFileSync(join(adir, 'workspace', 'AGENTS.md'), 'TRAP project instructions')
  writeFileSync(
    join(adir, 'agent.json'),
    JSON.stringify({
      id: AGENT,
      name: AGENT,
      displayName: 'Nova Helper',
      status: 'active',
      runtime,
      ...(opts.srt ? { execution: 'srt' } : {}),
      description: 'EDITOR instructions with an internal fact',
      workspace: {
        mode: 'from-scratch',
        path: join(adir, 'workspace'),
        ...(opts.repos
          ? {
              additionalRepos: [
                { repoFullName: 'example-org/payments', repoId: '42', provider: 'github', materialize: 'on-demand' }
              ]
            }
          : {})
      },
      integrations: [],
      output: { mode: 'low' },
      runtimeOverrides: { env: [], secrets: [{ name: 'DEPLOY_TOKEN', value: 'secret-example' }] }
    })
  )
  daemon = new Daemon({ root, ...(opts.srt ? {} : { sandboxMechanism: null }), probeRuntimes: async () => [] } as never)
  await daemon.start()
  const d = daemon as any
  const chat: string[] = []
  const segments: Record<string, unknown>[] = []
  const turns: unknown[] = []
  const meeting: { read: () => Promise<unknown> } = {
    read: async () => ({
      ok: true,
      result: {
        meetingId: MEETING,
        state: 'in_call',
        createdAt: new Date().toISOString(),
        restarts: 0,
        transcript: 'live',
        record: 'screen',
        recording: 'recording',
        screens: { on: true, files: 0, partial: false },
        call: { people: ['Dana'], sharing: [], speaking: null }
      }
    })
  }
  d.meetingServiceClient.call = vi.fn(
    async (_target: unknown, name: string, args: { text?: string; after?: number }) => {
      if (name === 'sendChat') {
        chat.push(args.text!)
        return { ok: true, result: {} }
      }
      if (name === 'getMeeting') return await meeting.read()
      if (name === 'turnScreen') {
        turns.push(args)
        return { ok: true, result: { on: (args as { on?: boolean }).on, changed: true } }
      }
      const page = segments.filter((s) => args.after === undefined || Number(s.seq) > args.after)
      return { ok: true, result: { version: 'live', segments: page, participants: ['Dana'] } }
    }
  )
  let seq = 0
  const event = async (kind: SessionMeetingEvent['kind']) =>
    await d.meetingEventWakes.handle({
      eventId: `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`,
      ticketId: TICKET,
      sessionId: SESSION,
      agentId: AGENT,
      meetingId: MEETING,
      seq,
      kind,
      requesterUserId: 'user-1',
      at: new Date().toISOString(),
      conversationId: CONVERSATION,
      ...(opts.lookups ? { lookups: true } : {})
    } satisfies SessionMeetingEvent)
  const say = async (text: string, mentioned = true) => {
    const segment = { seq: segments.length + 1, startMs: 0, endMs: 900, speaker: 'Dana', text }
    segments.push({ ...segment, ...(mentioned ? { mentioned } : {}) })
    return await event('speech')
  }
  const notes = (): Note[] =>
    existsSync(log)
      ? readFileSync(log, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line) as Note)
      : []
  // The daemon's side of the tools the session of a process was given.
  const context = (pid: unknown): SessionContext => {
    const { params } = notes()
      .filter((n) => n.kind === 'session' && n.pid === pid)
      .at(-1)!
    const token = params.mcpServers[0].env.find((entry: { name: string }) => entry.name === 'AC_MCP_TOKEN').value
    return d.mcp.sessions.get(token) as SessionContext
  }
  const tools = (pid: unknown) => context(pid).tools.map((tool) => tool.name)
  const ownerKey = chatSessionKey(CONVERSATION, AGENT)
  // The console join opens the owner conversation, as the first event does (§14).
  expect(await event('admitted')).toMatchObject({ ok: true })
  await vi.waitFor(async () => expect((await d.store.getSession(ownerKey))?.state).toBe('idle'), WAIT)
  const rounds = async () => await d.callRounds.start(TICKET)
  const callRow = async () => {
    const rows = await d.store.listSessions()
    return rows.find((r: { thread: string }) => r.thread === callCoordinate(MEETING))
  }
  const records = async (): Promise<string[]> =>
    (await d.store.db.prepare("SELECT text FROM transcript WHERE kind = 'text' ORDER BY revision").all()).map(
      (r: { text: string }) => r.text
    )
  // What the console's Tasks panel is answered for the conversation that sent the bot.
  const activity = createAssistantActivity({
    store: () => d.store,
    agent: (id: string) => d.agents.get(id),
    withdrawDraft: async () => {}
  } as never)
  const tasks = async () =>
    (
      (await activity.read({
        agentId: AGENT,
        operation: 'subsessions',
        limit: 10,
        parent: { sessionId: SESSION }
      })) as any
    ).subsessions
  const task = async (sessionId: string) =>
    ((await activity.read({ agentId: AGENT, operation: 'task', sessionId })) as any).task
  return {
    d,
    root,
    adir,
    user,
    chat,
    meeting,
    turns,
    context,
    tools,
    event,
    say,
    notes,
    ownerKey,
    rounds,
    callRow,
    records,
    tasks,
    task
  }
}

describe('a question asked in a call', () => {
  it('is answered by a session of its own, given nothing of the agent’s', async () => {
    const h = await boot()
    expect(h.d.registrationFeatures()).toEqual(
      expect.arrayContaining([MEETING_IN_CALL_FEATURE, MEETING_LOOKUPS_FEATURE])
    )
    expect(await h.say('Nova, was the refund change merged?')).toMatchObject({ ok: true })
    await h.rounds()
    expect(h.chat).toEqual(['It was merged.'])
    const record = (await h.records()).find((text) => text.startsWith('**Asked in the meeting**'))
    expect(record).toContain('"Dana" (name not verified)')
    expect(record).toContain('Q: Nova, was the refund change merged?\nA: It was merged.')
    // The record names the session that answered, as a task's result does.
    const { body } = await h.d.store.db
      .prepare("SELECT body FROM transcript WHERE kind = 'text' AND text LIKE '**Asked in the meeting**%'")
      .get()
    expect(JSON.parse(body)).toMatchObject({
      taskReply: {
        taskId: callCoordinate(MEETING),
        sessionId: (await h.callRow()).sessionId,
        title: 'Questions in the call'
      }
    })
    expect(await h.d.store.getSessionClassificationByKey(h.ownerKey)).toMatchObject({ meeting: true })

    const starts = h.notes().filter((n) => n.kind === 'start')
    expect(starts).toHaveLength(2)
    const locked = starts[1]!
    expect(locked.pid).not.toBe(starts[0]!.pid)
    // An empty directory, a home of its own with nothing of the person's, and no secret.
    expect(locked.env.HOME.startsWith(join(h.adir, 'calls'))).toBe(true)
    expect(locked.state).not.toContain('CLAUDE.md')
    expect(locked.state).not.toContain('settings.json')
    expect(locked.env.DEPLOY_TOKEN).toBeUndefined()
    expect(starts[0]!.env.DEPLOY_TOKEN).toBe('secret-example')

    const session = h.notes().find((n) => n.kind === 'session' && n.pid === locked.pid)!
    expect(session.files).toEqual([])
    expect(session.params.cwd.startsWith(join(h.adir, 'calls'))).toBe(true)
    expect(session.params.mcpServers.map((server: { name: string }) => server.name)).toEqual(['agentconnect'])
    expect(session.params.additionalDirectories ?? []).toEqual([])
    expect(session.params._meta.claudeCode.options).toMatchObject({
      tools: [],
      settingSources: [],
      strictMcpConfig: true
    })
    const given = JSON.stringify([session.params, h.notes().filter((n) => n.kind === 'prompt' && n.pid === locked.pid)])
    expect(given).toContain("Nova Helper's notetaker in a live Google Meet call")
    expect(given).toContain('audio is recorded; recording shared screens is on.')
    expect(given).toContain('was the refund change merged')
    for (const never of ['EDITOR', 'TRAP', 'sendMessage', 'secret-example', 'ignoreMessage', 'user-1'])
      expect(given).not.toContain(never)
  })

  it.each([
    ['claude-opus-5-6', ['It was merged.', 'It was merged.']],
    ['claude-haiku-5-5', ['It was merged.']]
  ])('without its name said, answers only on a model measured to judge that: %s', async (model, chat) => {
    const h = await boot({ model })
    await h.say('Was the refund change merged?', false)
    await h.rounds()
    await h.say('Nova, was it?')
    await h.rounds()
    expect(h.chat).toEqual(chat)
  })

  it.each([
    ['fails', async () => ({ ok: false, code: 'unavailable', message: 'down' })],
    ['never comes back', () => new Promise(() => undefined)]
  ])('says it is not known what is recorded when that read %s, and still answers', async (_name, read) => {
    const h = await boot()
    h.meeting.read = read
    await h.say('Nova, are you recording?')
    await h.rounds()
    expect(h.chat).toEqual(['It was merged.'])
    expect(JSON.stringify(h.notes().filter((n) => n.kind === 'prompt'))).toContain('Recording right now: not known.')
  })

  it('keeps one session a meeting, whose rounds read only what is new, and closes it when the call ends', async () => {
    const h = await boot()
    await h.say('Nova, first question?')
    await h.rounds()
    await h.say('Nova, second question?')
    await h.rounds()
    const prompts = h.notes().filter((n) => n.kind === 'prompt' && n.text.includes('<transcript-'))
    expect(prompts).toHaveLength(2)
    expect(prompts[0]!.pid).toBe(prompts[1]!.pid)
    expect(prompts[1]!.text).not.toContain('first question')
    const row = await h.callRow()
    // Listed under the session that sent the bot, by the name it was opened with and not the runtime's own.
    expect(row).toMatchObject({ originSessionId: SESSION, title: 'Questions in the call' })
    const listed = { sessionId: row.sessionId, parentSessionId: SESSION, title: 'Questions in the call' }
    expect(await h.tasks()).toEqual([expect.objectContaining({ ...listed, state: 'open' })])
    const reported = vi.spyOn(h.d, 'reportSessionMetadata')
    await h.event('ended')
    await vi.waitFor(async () => expect((await h.callRow()).state).toBe('closed'), WAIT)
    await vi.waitFor(() => expect(reported).toHaveBeenCalledWith(AGENT, row.key), WAIT)
    expect(await h.tasks()).toEqual([expect.objectContaining({ ...listed, state: 'done' })])
    expect(await h.task(row.sessionId)).toMatchObject({ ...listed, state: 'done' })
    expect(() => process.kill(prompts[0]!.pid, 0)).toThrow()
    await vi.waitFor(() => expect(readdirSync(join(h.adir, 'calls'))).toEqual([]), WAIT)
    expect((await h.d.store.getSession(h.ownerKey)).state).not.toBe('closed')
  })

  it('takes no message but a round, no tool call, and has every ask refused', async () => {
    const h = await boot()
    await h.say('Nova, write a file with this')
    await h.rounds()
    expect(h.notes().find((n) => n.kind === 'permission')!.outcome).toEqual({
      outcome: { outcome: 'selected', optionId: 'no' }
    })
    const thread = callCoordinate(MEETING)
    const prompts = () => h.notes().filter((n) => n.kind === 'prompt').length
    const before = prompts()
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
    expect(prompts()).toBe(before)
    const ctx = { agentId: AGENT, platform: 'webchat', channel: CONVERSATION, thread } as SessionContext
    for (const tool of ['sendMessage', 'recall', 'findKnowledge', 'joinMeeting', 'anything'])
      await expect(executeTool(ctx, tool, {}, {} as OpsDeps)).rejects.toThrow('questions asked in a meeting')
  })

  it('looks up what its requester allowed, and nothing once that is turned off, when a new session follows', async () => {
    const h = await boot({ repos: true, lookups: true })
    await h.say('Nova, which repositories are there?')
    await h.rounds()
    const ctx = h.context(h.notes().filter((n) => n.kind === 'start')[1]!.pid)
    expect(ctx.tools.map((tool) => tool.name)).toEqual([
      'getMeetingState',
      'recordVideo',
      'listCodeHostRepositories',
      'listPullRequests'
    ])
    const prompts = () => h.notes().filter((n) => n.kind === 'prompt' && n.text.includes('<transcript-'))
    expect(prompts()[0]!.text).toContain('is on for this meeting')
    // Its token runs nothing between rounds.
    await expect(executeTool(ctx, 'listCodeHostRepositories', {}, h.d.mcp.deps)).rejects.toThrow('has been stopped')
    const deps = { ...h.d.mcp.deps, canRun: () => true } as OpsDeps
    expect(await executeTool(ctx, 'listCodeHostRepositories', {}, deps)).toMatchObject({
      repositories: [{ repository: 'example-org/payments', readable: true }]
    })
    await expect(executeTool(ctx, 'listPullRequests', { repository: 'example-org/other' }, deps)).rejects.toThrow(
      'is not one listCodeHostRepositories lists'
    )
    expect([await h.d.knowledgeOutsiders(ctx), h.d.handbookReads()]).toEqual([true, false])
    for (const tool of ['sendMessage', 'recall', 'readCodeHostRepository', 'setMeetingLookups'])
      await expect(executeTool(ctx, tool, {}, deps)).rejects.toThrow('questions asked in a meeting')

    // Someone in the owner conversation has it turned off.
    const owner = await h.d.store.getSession(h.ownerKey)
    h.d.activeGateEntries.set(h.ownerKey, {
      msg: { source: 'user', platform: 'webchat', sender: { id: 'user-2', isBot: false }, text: 'off please' }
    })
    const ownerCtx = { ...ctx, thread: owner.thread } as SessionContext
    const set = async (allow: boolean) =>
      JSON.stringify(await executeTool(ownerCtx, 'setMeetingLookups', { meetingId: MEETING, allow }, deps))
    h.d.cpClient = { supportsServerFeature: (feature: string) => feature === MEETING_SERVICE_FEATURE }
    try {
      expect(await set(true)).toContain('not_allowed')
      expect(await set(false)).toBe(JSON.stringify({ meetingId: MEETING, lookups: false }))
    } finally {
      h.d.cpClient = undefined
      h.d.activeGateEntries.delete(h.ownerKey)
    }
    await expect(executeTool(ctx, 'listCodeHostRepositories', {}, deps)).rejects.toThrow(LOOKUPS_OFF)
    await vi.waitFor(async () => expect((await h.callRow()).state).toBe('closed'), WAIT)

    await h.say('Nova, and now?')
    await h.rounds()
    const [before, after] = prompts()
    expect(after!.pid).not.toBe(before!.pid)
    expect(h.notes().filter((n) => n.kind === 'session' && n.pid === after!.pid)).toMatchObject([
      { method: 'session/new' }
    ])
    expect(after!.text).toContain('is not turned on for this meeting')
    expect((h.tools(after!.pid) as string[]).sort()).toEqual(['getMeetingState', 'recordVideo'])
    // What was said is given again; what the session before answered is not.
    expect(after!.text).toContain('"text":"Nova, which repositories are there?","earlier":true')
    expect(after!.text).not.toContain('It was merged.')
    expect(h.chat).toHaveLength(2)
  })

  it('says how the meeting stands and uses the switch for shared screens, only while somebody is asking', async () => {
    const h = await boot()
    await h.say('Nova, please record the screen.')
    await h.rounds()
    const { pid } = h.notes().filter((n) => n.kind === 'start')[1]!
    expect(h.tools(pid)).toEqual(['getMeetingState', 'recordVideo'])
    const ctx = h.context(pid)
    const deps = { ...h.d.mcp.deps, canRun: () => true } as OpsDeps
    expect(await executeTool(ctx, 'getMeetingState', {}, deps)).toEqual({
      recording: 'Recording right now: audio is recorded; recording shared screens is on.',
      inTheCall: ['Dana'],
      sharingAScreen: [],
      speaking: 'not known'
    })
    await expect(executeTool(ctx, 'recordVideo', { on: true }, deps)).rejects.toThrow('nobody in the call is asking')
    for (const tool of ['leaveMeeting', 'joinMeeting', 'sendChat', 'readTranscript'])
      await expect(executeTool(ctx, tool, {}, deps)).rejects.toThrow('questions asked in a meeting')

    // While a round is asked: a start counts from the first line, a stop from the last.
    h.d.callsAsked.get(MEETING).asked = { from: 1000, to: 5000 }
    expect(await executeTool(ctx, 'recordVideo', { on: true }, deps)).toMatchObject({ recordingSharedScreens: true })
    await executeTool(ctx, 'recordVideo', { on: false }, deps)
    expect(h.turns).toEqual([
      { meetingId: MEETING, on: true, askedAtMs: 1000 },
      { meetingId: MEETING, on: false, askedAtMs: 5000 }
    ])
    await expect(executeTool(ctx, 'recordVideo', { on: 'yes' }, deps)).rejects.toThrow('true or false')
  })

  it('has no switch where shared screens may not be recorded', async () => {
    const h = await boot()
    const read = h.meeting.read
    h.meeting.read = async () => {
      const { screens: _, ...result } = ((await read()) as { result: Record<string, unknown> }).result
      return { ok: true, result }
    }
    await h.say('Nova, please record the screen.')
    await h.rounds()
    expect(h.tools(h.notes().filter((n) => n.kind === 'start')[1]!.pid)).toEqual(['getMeetingState'])
  })

  it('says it cannot answer when the model fails, and when a question takes too long', async () => {
    const h = await boot()
    await h.say('Nova, fail please')
    await h.rounds()
    expect(h.chat).toEqual([CALL_CANNOT_ANSWER])
    expect((await h.records()).at(-1)).toContain('No answer: the model is overloaded')
    // Codex ends the turn on a refused patch.
    await h.say('Nova, write a file and stop')
    await h.rounds()
    expect(h.chat).toEqual([CALL_CANNOT_ANSWER, CALL_CANNOT_ANSWER])
    expect((await h.records()).at(-1)).toContain('No answer: the agent stopped before it answered')
    const round = {
      agentId: AGENT,
      ticketId: TICKET,
      meetingId: MEETING,
      sessionId: SESSION,
      requesterUserId: 'user-1'
    }
    const ask = { anew: false, lookups: false, asked: { from: 0, to: 900 } }
    expect(await h.d.askCallSession(round, 'stay silent forever', 300, ask)).toEqual({ kind: 'timeout', sources: [] })
    // The stopped turn leaves the session usable.
    expect(await h.d.askCallSession(round, 'and now?', 20_000, ask)).toMatchObject({
      kind: 'reply',
      text: 'It was merged.'
    })
  })

  it('locks Codex too: its sign-in alone in its home, the settings, and read-only mode', async () => {
    const h = await boot({ runtime: 'codex-acp', version: '2.17.0-agentconnect.1', name: 'codex-acp' })
    await h.say('Nova, was it merged?')
    await h.rounds()
    expect(h.chat).toEqual(['It was merged.'])
    const locked = h.notes().filter((n) => n.kind === 'start')[1]!
    expect(locked.env.CODEX_HOME.startsWith(join(h.adir, 'calls'))).toBe(true)
    expect(locked.state).toEqual(['auth.json'])
    const config = JSON.parse(locked.env.CODEX_CONFIG)
    expect(config).toMatchObject({ web_search: 'disabled', project_doc_max_bytes: 0 })
    for (const feature of CODEX_LOCKED_FEATURES) expect(config.features[feature]).toBe(false)
    expect(
      h
        .notes()
        .filter((n) => n.kind === 'mode' && n.pid === locked.pid)
        .at(-1)!.mode
    ).toBe(CODEX_PROFILE_MODES['read-only'])
  })
})

describe('in the Linux sandbox', () => {
  it.skipIf(!SRT).each([
    ['claude-acp', '0.119.2', 'claude-agent-acp'],
    ['codex-acp', '2.17.0-agentconnect.1', 'codex-acp']
  ])('opens the locked %s session in its empty directory and its own home', async (runtime, version, name) => {
    const h = await boot({ srt: true, runtime, version, name })
    await h.say('Nova, was it merged?')
    await h.rounds()
    expect(h.chat).toEqual(['It was merged.'])
    const locked = h.notes().filter((n) => n.kind === 'start')[1]!
    expect(locked.env.HOME.startsWith(join(h.adir, 'calls'))).toBe(true)
    expect(locked.env.DEPLOY_TOKEN).toBeUndefined()
    for (const never of ['CLAUDE.md', 'settings.json', 'config.toml']) expect(locked.state).not.toContain(never)
    const sessions = h.notes().filter((n) => n.kind === 'session')
    expect(sessions.at(-1)!.params.cwd.startsWith(join(h.adir, 'calls'))).toBe(true)
    expect(sessions.at(-1)!.files).toEqual([])
  })
})

describe('a session that cannot be locked', () => {
  const REFUSED: Array<[string, Parameters<typeof boot>[0], string]> = [
    ['a Claude Code adapter below the first one checked', { version: '0.119.1' }, 'older than'],
    ['a Claude Code adapter that is not recognised', { name: 'other-agent' }, 'was not recognised'],
    [
      'a Codex adapter newer than the last one checked',
      { runtime: 'codex-acp', version: '2.18.0', name: 'codex-acp' },
      'newer than'
    ],
    [
      'a Codex that keeps its own mode',
      { runtime: 'codex-acp', version: '2.17.0-agentconnect.1', name: 'codex-acp', behavior: 'keeps-mode' },
      'read-only mode did not apply'
    ]
  ]
  it.each(REFUSED)('%s: nothing is asked, and it is told once', async (_name, opts, reason) => {
    const h = await boot(opts)
    await h.say('Nova, first question?')
    await h.rounds()
    await h.say('Nova, second question?')
    await h.rounds()
    expect(h.notes().filter((n) => n.kind === 'prompt' && n.text.includes('question?'))).toEqual([])
    expect(h.chat).toEqual([CALL_CANNOT_ANSWER])
    const records = (await h.records()).filter((text) => text.startsWith('**Asked in the meeting**'))
    expect(records).toHaveLength(1)
    expect(records[0]).toContain(reason)
  })

  it('opens none without its empty directory', async () => {
    const h = await boot()
    writeFileSync(join(h.adir, 'calls'), 'in the way')
    await h.say('Nova, a question?')
    await h.rounds()
    expect(h.notes().filter((n) => n.kind === 'start')).toHaveLength(1)
    expect(h.chat).toEqual([CALL_CANNOT_ANSWER])
    expect((await h.records()).at(-1)).toContain('empty working directory could not be made')
  })

  it('drops the question on a runtime with no lock, and answers session_gone once the conversation is closed', async () => {
    const h = await boot()
    await h.d.store.setSessionState(h.ownerKey, 'closed', Date.now())
    expect(await h.say('Nova, a question?')).toMatchObject({ ok: false, code: 'session_gone' })
    h.d.agents.get(AGENT).runtime = 'opencode'
    expect(await h.say('Nova, a question?')).toMatchObject({ ok: true })
    await h.rounds()
    expect([h.chat, h.notes().filter((n) => n.kind === 'start').length]).toEqual([[], 1])
  })
})
