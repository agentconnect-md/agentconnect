// The Handbook write side in a running daemon (organization-handbook.md §6): the switch, a live turn's statement, and a Dream's second pass.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import {
  HANDBOOK_FEATURE,
  HANDBOOK_SESSION_EVIDENCE_FEATURE,
  HANDBOOK_WRITE_FEATURE,
  KNOWLEDGE_SUGGEST_FEATURE,
  ORGANIZATION_SUGGESTION_REVIEW_FEATURE,
  ORGANIZATION_KNOWLEDGE_FEATURE,
  EventSession,
  HandbookObserveReq,
  SessionAdmitRequest,
  type HandbookObserveOk
} from '@agentconnect.md/protocol'
import { Daemon } from '../src/daemon.js'
import { HANDBOOK_PASS_SYSTEM_PROMPT } from '../src/handbook/dream-pass.js'
import { HANDBOOK_LEARNING_FRESH_MS } from '../src/handbook/learning.js'
import {
  HANDBOOK_STATEMENT_ANSWERS,
  HANDBOOK_STATEMENT_ARGS,
  HANDBOOK_STATEMENT_REFUSALS
} from '../src/handbook/statement.js'
import { executeTool, type OpsDeps, type SessionContext } from '../src/mcp/ops.js'
import { HANDBOOK_FIND_KNOWLEDGE_TOOL, HANDBOOK_SUGGEST_KNOWLEDGE_TOOL, KNOWLEDGE_TOOLS } from '../src/mcp/tools.js'
import { MEMORY_TOOLS } from '../src/memory/tools.js'
import { checkCoordinate } from '../src/session/subsession-coordinate.js'
import { sessionKey, transcriptChannelKey } from '../src/store/local-store.js'
import { fakeSlackAppFactory } from './fakes/slack-app.js'

// The write frames name an agent by a uuid, so the stand-in can check each request against the wire schema.
const AGENT = '00000000-0000-4000-8000-0000000000a1'
const INTEGRATION = 'int-bot-a'
const ORG = 'org_test0000000000000000000'
const THREAD = '1720000000.000100'
const TS = '1720000000.000200'
const OBSERVATION = '00000000-0000-4000-8000-0000000000c1'
const FACT = '00000000-0000-4000-8000-0000000000f1'
const STATEMENT = { text: 'Production releases are cut on Tuesdays', topic: 'release-train' }

function scaffold(features?: { handbook?: boolean; handbookWrite?: boolean }): string {
  const root = mkdtempSync(join(tmpdir(), 'ac-handbook-w-'))
  writeFileSync(
    join(root, 'config.json'),
    JSON.stringify({
      version: 1,
      controlPlane: { enabled: false },
      runtimes: { claude: { command: 'node', args: ['unused'] } },
      ...(features ? { features } : {})
    })
  )
  const dir = join(root, 'agents', AGENT)
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, 'agent.json'),
    JSON.stringify({
      id: AGENT,
      name: 'bot-a',
      status: 'active',
      runtime: 'claude',
      workspace: { mode: 'from-scratch', path: join(dir, 'workspace') },
      integrations: [
        {
          id: INTEGRATION,
          platform: 'slack',
          core: { bindRules: [{ match: { kind: 'auto' }, channel: 'C1' }] },
          config: { botToken: 'xoxb-bot-a', appToken: 'xapp-bot-a' }
        }
      ],
      output: { mode: 'low' },
      memory: { provider: 'managed', autoDistill: false, dreaming: { enabled: true, autoAdopt: false } }
    })
  )
  return root
}

const BOTH = { handbook: true, handbookWrite: true }
const NEITHER = { handbook: false, handbookWrite: false }
const READS = { handbook: true, handbookWrite: false }
// What the stand-in Control Plane serves; anything else a live turn asks about, it does not.
const SERVED = [
  HANDBOOK_FEATURE,
  HANDBOOK_WRITE_FEATURE,
  HANDBOOK_SESSION_EVIDENCE_FEATURE,
  ORGANIZATION_KNOWLEDGE_FEATURE,
  KNOWLEDGE_SUGGEST_FEATURE
]
const every = (feature: string) => SERVED.includes(feature)
const NOT_AVAILABLE = 'suggesting organization knowledge is not available in this session'

interface Opened {
  id: string
  cwd: string
  prompts: string[]
}

/** A daemon toward a stand-in Control Plane; chat turns stay live until released, and a Dream's two sessions answer from `replies`. */
async function boot(
  root: string,
  advertises: (feature: string) => boolean = every,
  audience: { layer: 'shared' | 'person' | 'place'; external: boolean } = { layer: 'shared', external: false }
) {
  let release: () => void = () => {}
  const turn = new Promise<void>((resolve) => (release = resolve))
  const opened: Opened[] = []
  const replies = { memory: JSON.stringify({ index: '# Memory', files: [] }), handbook: '{"observations":[]}' }
  const daemon = new Daemon({
    root,
    dreamOperationPolicy: 'test-only',
    hostFactory: (_agent, update) =>
      ({
        __started: true,
        start: vi.fn(async () => {}),
        newSession: vi.fn(async (cwd: string) => {
          const session = { id: `acp-${opened.length + 1}`, cwd, prompts: [] as string[] }
          opened.push(session)
          return session.id
        }),
        hasSession: vi.fn(() => true),
        usesMetaSystemPrompt: vi.fn(() => false),
        modelOptions: vi.fn(() => ({ current: 'test-model', models: ['test-model'] })),
        permissionModeOptions: vi.fn(() => ({ modes: ['read-only'] })),
        setSessionPermissionMode: vi.fn(async () => true),
        prompt: vi.fn(async (sessionId: string, blocks: { text?: string }[]) => {
          const session = opened.find((entry) => entry.id === sessionId)!
          session.prompts.push(blocks.map((block) => block.text ?? '').join(''))
          const pass = session.cwd.endsWith('handbook-input')
            ? 'handbook'
            : session.cwd.endsWith('input')
              ? 'memory'
              : ''
          if (!pass) {
            await turn
            return 'end_turn'
          }
          update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: replies[pass] } })
          return { stopReason: 'end_turn' }
        }),
        discardSession: vi.fn(),
        cancel: vi.fn(async () => {}),
        stop: vi.fn(async () => {})
      }) as any,
    // The person is a full member of that workspace, as Slack's own user lookup says.
    slackAppFactory: fakeSlackAppFactory({
      teamId: 'T0EXAMPLE',
      users: { U0PERSON: { id: 'U0PERSON', team_id: 'T0EXAMPLE' } }
    })
  })
  await daemon.start()
  const d = daemon as any
  const observed: HandbookObserveReq[] = []
  const calls = {
    handbookObserve: vi.fn(async (req: HandbookObserveReq): Promise<HandbookObserveOk> => {
      // Whatever leaves the daemon must be a frame the Control Plane would parse.
      observed.push(HandbookObserveReq.parse(req))
      return {
        learning: true,
        items: req.items.map((item) =>
          req.turn?.place === 'members'
            ? { key: item.key, outcome: 'effective', observationId: OBSERVATION, factId: FACT, counted: 1 }
            : { key: item.key, outcome: 'pending', reason: 'needs_evidence', observationId: OBSERVATION, counted: 1 }
        )
      }
    }),
    handbookPool: vi.fn(async () => ({ learning: true, observations: [] })),
    handbookOutcomes: vi.fn(async () => ({ items: [], cursor: null, more: false })),
    handbookMap: vi.fn(async () => ({ withheld: false, text: '', shown: 0, total: 0, learning: true })),
    handbookSearch: vi.fn(async () => ({ lines: [] })),
    handbookTopic: vi.fn(async () => ({ status: 'not_found' })),
    knowledgeSearch: vi.fn(async () => ({ items: [] }))
  }
  const answers: Record<string | symbol, unknown> = { supportsServerFeature: advertises, ...calls }
  d.cpClient = new Proxy(answers, { get: (target, name) => (name in target ? target[name] : () => undefined) })
  const placement = {
    agentId: AGENT,
    daemonId: 'local-daemon',
    integrationId: INTEGRATION,
    name: 'bot-a',
    botAppId: 'A-bot-a',
    callPolicy: 'all' as const,
    allowedCallerAgentIds: [],
    outboundPolicy: 'all' as const,
    allowedTargetAgentIds: []
  }
  d.cpCollab.replace({
    generation: 1,
    channels: [{ orgId: ORG, platform: 'slack', channelId: 'C1', agents: [placement] }],
    agents: [{ ...placement, orgId: ORG }]
  })
  d.memoryLayers.audienceOf = async () => ({ ...audience, confirmed: audience.layer === 'shared' })
  const scope = d.transportScopeForIntegrationIds([INTEGRATION])
  const key = sessionKey('slack', 'C1', THREAD, AGENT, scope)
  const ctx = (over: Partial<SessionContext> = {}): SessionContext =>
    ({
      agentId: AGENT,
      platform: 'slack',
      channel: 'C1',
      thread: THREAD,
      deliveryThread: THREAD,
      isDm: false,
      integrationId: INTEGRATION,
      transportScope: scope,
      tools: d.sessionBridgeTools(d.agents.get(AGENT), {
        platform: 'slack',
        channel: 'C1',
        thread: THREAD,
        integrationId: INTEGRATION,
        isDm: false
      }),
      ...over
    }) as SessionContext
  const state = (args: Record<string, unknown> = STATEMENT, over: Partial<SessionContext> = {}) =>
    executeTool(ctx(over), 'suggestKnowledge', args, { ...(d.mcp.deps as OpsDeps), canRun: () => true })
  /** One person's message in the channel, with its turn left live; resolves to the message's reference and its session's outward id. */
  const post = async (over: Record<string, unknown> = {}) => {
    await d.onInboundOutcome(
      {
        msgId: `slack:C1:${TS}`,
        traceId: 't',
        source: 'user',
        platform: 'slack',
        channel: 'C1',
        thread: THREAD,
        sender: { id: 'U0PERSON', isBot: false, authoredBy: 'person' },
        text: 'We cut production releases on Tuesdays.',
        mentionedBots: [],
        isDm: false,
        ...over
      },
      [INTEGRATION]
    )
    let sessionId: string | undefined
    let ref: string | undefined
    await vi.waitFor(
      async () => {
        sessionId = await d.store.outwardSessionIdFor(key, AGENT)
        expect(sessionId).toBeDefined()
        const rows = await d.store.dreamTranscriptText(
          { transcriptChannel: transcriptChannelKey('C1', scope), coordinate: THREAD, sessionKey: key, agentId: AGENT },
          50
        )
        const row = rows.find((entry: { sender: string }) => entry.sender === 'U0PERSON')
        expect(row?.audience).toBeDefined()
        ref = row.ref
        expect(d.activeGateEntries.has(key)).toBe(true)
        // The turn has reached the runtime, so its session row exists and its tools may be called.
        expect(opened.some((session) => session.prompts.length > 0)).toBe(true)
        expect(await d.store.getSession(key)).toBeDefined()
      },
      { timeout: 10_000 }
    )
    return { sessionId: sessionId!, ref: ref! }
  }
  const idle = () => vi.waitFor(() => expect(d.activeGateEntries.has(key)).toBe(false), { timeout: 10_000 })
  /** Run one manual Dream to the end of everything it does, its Handbook pass included. */
  const dream = async () => {
    const runner = d.dreamRunner()
    const started = await runner.start(AGENT, { trigger: 'manual' })
    await vi.waitFor(() => expect(runner.inFlight(AGENT)).toBe(false), { timeout: 20_000 })
    return (await d.store.getDream(AGENT, started.dreamId)) as { dreamId: string; status: string }
  }
  return { daemon, d, calls, observed, opened, replies, release: () => release(), ctx, state, post, idle, dream, key }
}

const offered = (tools: { name: string }[], name: string) => tools.find((tool) => tool.name === name)

describe('toward a Control Plane that still takes suggestions (organization-handbook.md §8)', () => {
  it('advertises neither the suggestion path nor its review, whatever the switches say', async () => {
    for (const features of [undefined, NEITHER, READS]) {
      const { daemon, d } = await boot(scaffold(features))
      try {
        expect(d.registrationFeatures()).not.toContain(KNOWLEDGE_SUGGEST_FEATURE)
        expect(d.registrationFeatures()).not.toContain(ORGANIZATION_SUGGESTION_REVIEW_FEATURE)
        // What gates search, documents and managed skills stays.
        expect(d.registrationFeatures()).toContain(ORGANIZATION_KNOWLEDGE_FEATURE)
      } finally {
        await daemon.stop()
      }
    }
  })
})

describe('the write switch', () => {
  it.each<[string, { handbook?: boolean; handbookWrite?: boolean } | undefined, boolean]>([
    ['both switches absent', undefined, true],
    ['only the read switch on', READS, false],
    ['the write switch on without the read switch', { handbook: false }, false],
    ['both off', NEITHER, false],
    ['both on', BOTH, true]
  ])('%s', async (_name, features, advertised) => {
    const { daemon, d } = await boot(scaffold(features))
    try {
      expect(d.registrationFeatures().includes(HANDBOOK_WRITE_FEATURE)).toBe(advertised)
      expect(d.registrationFeatures().includes(HANDBOOK_FEATURE)).toBe(features?.handbook !== false)
    } finally {
      await daemon.stop()
    }
  })

  it('writes nothing toward a Control Plane that does not take writes', async () => {
    const older = await boot(scaffold(BOTH), (feature) => every(feature) && feature !== HANDBOOK_WRITE_FEATURE)
    try {
      expect(older.d.registrationFeatures()).toContain(HANDBOOK_WRITE_FEATURE)
      expect(offered(older.ctx().tools, 'suggestKnowledge')).toBeUndefined()
      await older.post()
      // Nothing takes the fact, so the call is an error and never a success nobody will process.
      await expect(older.state()).rejects.toThrow(NOT_AVAILABLE)
      older.release()
      await older.idle()
      expect((await older.dream()).status).toBe('completed')
      for (const call of [older.calls.handbookObserve, older.calls.handbookPool, older.calls.handbookOutcomes])
        expect(call).not.toHaveBeenCalled()
    } finally {
      older.release()
      await older.daemon.stop()
    }
  })
})

describe('the organization’s learning switch (§6.4)', () => {
  const withheld = (learning?: boolean) => ({
    withheld: true,
    text: '',
    shown: 0,
    total: 0,
    ...(learning === undefined ? {} : { learning })
  })

  it.each([
    ['on', true, true],
    ['off', false, false],
    ['not said by an older Control Plane', undefined, false]
  ])('decides whether a turn is offered suggestKnowledge: %s', async (_name, learning, expected) => {
    const { daemon, calls, ctx, post, release } = await boot(scaffold())
    calls.handbookMap.mockResolvedValue(withheld(learning) as never)
    try {
      await post()
      expect(offered(ctx().tools, 'suggestKnowledge') !== undefined).toBe(expected)
      // Reading does not depend on it.
      expect(offered(ctx().tools, 'findKnowledge')).toBe(HANDBOOK_FIND_KNOWLEDGE_TOOL)
    } finally {
      release()
      await daemon.stop()
    }
  })

  it('reaches an agent already running, and turning it on lifts the stop on statements', async () => {
    const { daemon, d, calls, ctx, post, state, release } = await boot(scaffold())
    calls.handbookMap.mockResolvedValue(withheld(false) as never)
    try {
      await post()
      await expect(state()).rejects.toThrow(HANDBOOK_STATEMENT_REFUSALS.learning_off)
      expect(calls.handbookObserve).not.toHaveBeenCalled()
      calls.handbookMap.mockResolvedValue(withheld(true) as never)
      const later = d.clock.now() + HANDBOOK_LEARNING_FRESH_MS
      vi.spyOn(d.clock, 'now').mockReturnValue(later)
      await d.handbookLearning.refresh(AGENT)
      expect(offered(ctx().tools, 'suggestKnowledge')).toBe(HANDBOOK_SUGGEST_KNOWLEDGE_TOOL)
      expect(await state()).toEqual(HANDBOOK_STATEMENT_ANSWERS.effective)
    } finally {
      vi.restoreAllMocks()
      release()
      await daemon.stop()
    }
  })
})

describe('with the write switch off', () => {
  it('a Dream opens one session with the memory tools alone, and suggestKnowledge is neither offered nor answered', async () => {
    const run = async (features?: { handbook?: boolean; handbookWrite?: boolean }) => {
      const booted = await boot(scaffold(features))
      const registered = vi.spyOn(booted.d.mcp, 'register')
      try {
        const tool = offered(booted.ctx().tools, 'suggestKnowledge')
        const { sessionId } = await booted.post()
        const answer = await booted.state().catch((err: Error) => err)
        booted.release()
        await booted.idle()
        const dreamt = await booted.dream()
        const sessions = booted.opened.filter((session) => session.cwd.includes('memory-dreams'))
        const passes = registered.mock.calls
          .map(([registration]) => registration as { platform: string; channel: string; tools: unknown[] })
          .filter((registration) => registration.platform === 'dream')
        return { booted, tool, answer, dreamt, sessions, passes, sessionId }
      } finally {
        booted.release()
        await booted.daemon.stop()
      }
    }
    const off = await run(NEITHER)
    expect(off.tool).toBeUndefined()
    expect(off.answer).toMatchObject({ message: NOT_AVAILABLE })
    expect(off.dreamt.status).toBe('completed')
    expect(off.sessions).toHaveLength(1)
    expect(off.passes).toHaveLength(1)
    expect(off.passes[0]).toMatchObject({ channel: 'memory', tools: MEMORY_TOOLS })
    for (const call of [
      off.booted.calls.handbookObserve,
      off.booted.calls.handbookPool,
      off.booted.calls.handbookOutcomes
    ])
      expect(call).not.toHaveBeenCalled()

    // The read switch alone changes what a session reads, never what a Dream is given or what suggestKnowledge does.
    const reads = await run(READS)
    expect(reads.tool).toBeUndefined()
    expect(reads.answer).toEqual(off.answer)
    expect(reads.sessions).toHaveLength(1)
    // Each run mints its own ids; everything else in what the model was sent is the same bytes.
    const bytes = (run: typeof off) =>
      run.sessions[0]!.prompts.map((prompt) =>
        prompt.replaceAll(run.dreamt.dreamId, 'DREAM').replaceAll(run.sessionId, 'SESSION')
      )
    expect(bytes(off)[0]).toContain('SESSION')
    expect(bytes(reads)).toEqual(bytes(off))
    expect(reads.passes).toHaveLength(1)
    expect(reads.passes[0]).toMatchObject({ channel: 'memory', tools: MEMORY_TOOLS })
    for (const call of [
      reads.booted.calls.handbookObserve,
      reads.booted.calls.handbookPool,
      reads.booted.calls.handbookOutcomes
    ])
      expect(call).not.toHaveBeenCalled()
  })
})

describe('a statement made in a turn (§6.3)', () => {
  it('advertises exactly the arguments it takes', () => {
    expect(Object.keys(HANDBOOK_SUGGEST_KNOWLEDGE_TOOL.inputSchema.properties ?? {}).sort()).toEqual(
      Object.keys(HANDBOOK_STATEMENT_ARGS.shape).sort()
    )
    expect(HANDBOOK_SUGGEST_KNOWLEDGE_TOOL.name).toBe('suggestKnowledge')
  })

  it('offers the Handbook form of the tool and sends a person’s statement in a members channel with its message as the witness', async () => {
    const { daemon, d, observed, post, state, ctx, release } = await boot(scaffold(BOTH))
    try {
      const { sessionId, ref } = await post()
      expect(offered(ctx().tools, 'suggestKnowledge')).toBe(HANDBOOK_SUGGEST_KNOWLEDGE_TOOL)
      expect(await state()).toEqual(HANDBOOK_STATEMENT_ANSWERS.effective)
      expect(observed).toEqual([
        {
          agentId: AGENT,
          turn: { sessionId, starter: 'person', place: 'members', messageRef: ref },
          items: [{ kind: 'observe', key: 's1', ...STATEMENT, source: '#C1', evidence: [] }]
        }
      ])
      // The outcome is kept for the next Dream's memory pass, as a status.
      expect(await d.store.handbook.untold(AGENT)).toEqual([
        { observationId: OBSERVATION, topic: 'release-train', status: 'effective', factId: FACT }
      ])
    } finally {
      release()
      await daemon.stop()
    }
  })

  it('masks a credential in the sentence and names a new topic only with its description', async () => {
    const { daemon, observed, post, state, release } = await boot(scaffold(BOTH))
    try {
      await post()
      await state({
        // Assembled here so no token-shaped literal sits in the repository.
        text: `The deploy bot signs in with ${['xoxb', '1234567890', 'abcdefghij'].join('-')}`,
        topic: 'deploy-bot',
        topicDescription: `How the deploy bot signs in with ${['xoxb', '1234567890', 'abcdefghij'].join('-')}`
      })
      expect(observed[0]!.items[0]).toMatchObject({
        text: 'The deploy bot signs in with [credential:redacted]',
        topic: 'deploy-bot',
        topicDescription: 'How the deploy bot signs in with [credential:redacted]'
      })
      // A name is a page's address, so one that holds a credential is refused whole rather than masked.
      await expect(state({ ...STATEMENT, topic: ['xoxb', '1234567890', 'abcdefghij'].join('-') })).rejects.toThrow(
        HANDBOOK_STATEMENT_REFUSALS.credential_topic
      )
      await expect(state({ text: 'two\nlines', topic: 'release-train' })).rejects.toThrow('one line')
      await expect(state({ text: 'x'.repeat(401), topic: 'release-train' })).rejects.toThrow('400 bytes')
      await expect(state({ text: 'Releases are cut on Tuesdays' })).rejects.toThrow('topic')
      expect(observed).toHaveLength(1)
    } finally {
      release()
      await daemon.stop()
    }
  })

  it('sends a person’s turn in a place it could not confirm as that person’s own share', async () => {
    const { daemon, observed, post, state, release } = await boot(scaffold(BOTH), every, {
      layer: 'place',
      external: false
    })
    try {
      const { sessionId, ref } = await post()
      expect(await state()).toEqual(HANDBOOK_STATEMENT_ANSWERS.pending)
      expect(observed[0]!.turn).toEqual({ sessionId, starter: 'person', place: 'unconfirmed', messageRef: ref })
      // A place that is not a confirmed members channel lends the line no name.
      expect(observed[0]!.items[0]).toMatchObject({ source: 'self' })
    } finally {
      release()
      await daemon.stop()
    }
  })

  it('refuses here, with nothing sent, the turns that may never state a fact', async () => {
    const outside = await boot(scaffold(BOTH), every, { layer: 'place', external: true })
    try {
      await outside.post()
      await expect(outside.state()).rejects.toThrow(HANDBOOK_STATEMENT_REFUSALS.external)
      expect(outside.calls.handbookObserve).not.toHaveBeenCalled()
    } finally {
      outside.release()
      await outside.daemon.stop()
    }
    const members = await boot(scaffold(BOTH))
    try {
      // No live turn: nobody is behind the call.
      await expect(members.state()).rejects.toThrow(HANDBOOK_STATEMENT_REFUSALS.nobody)
      await members.post()
      await expect(members.state(STATEMENT, { thread: checkCoordinate('check-1') })).rejects.toThrow(
        HANDBOOK_STATEMENT_REFUSALS.check
      )
      expect(members.calls.handbookObserve).not.toHaveBeenCalled()
    } finally {
      members.release()
      await members.daemon.stop()
    }
    // An integration's post starts a turn no person is behind.
    const bot = await boot(scaffold(BOTH))
    try {
      await bot.d.onInboundOutcome(
        {
          msgId: `slack:C1:${TS}`,
          traceId: 't',
          source: 'user',
          platform: 'slack',
          channel: 'C1',
          thread: THREAD,
          sender: { id: 'B0WEBHOOK', isBot: true, authoredBy: 'integration' },
          text: 'Deploy finished.',
          mentionedBots: [],
          isDm: false
        },
        [INTEGRATION]
      )
      await vi.waitFor(() => expect(bot.d.activeGateEntries.has(bot.key)).toBe(true), { timeout: 10_000 })
      await expect(bot.state()).rejects.toThrow(/^Not recorded: /)
      expect(bot.calls.handbookObserve).not.toHaveBeenCalled()
    } finally {
      bot.release()
      await bot.daemon.stop()
    }
  })

  it('says what the Control Plane refused, and stops sending while learning is off', async () => {
    const { daemon, calls, post, state, release } = await boot(scaffold(BOTH))
    try {
      await post()
      calls.handbookObserve.mockResolvedValueOnce({
        learning: true,
        items: [{ key: 's1', outcome: 'refused', reason: 'topic_not_readable', counted: 0 }]
      })
      await expect(state()).rejects.toThrow(HANDBOOK_STATEMENT_REFUSALS.topic_not_readable)
      calls.handbookObserve.mockResolvedValueOnce({
        learning: false,
        items: [{ key: 's1', outcome: 'refused', reason: 'learning_off', counted: 0 }]
      })
      await expect(state()).rejects.toThrow(HANDBOOK_STATEMENT_REFUSALS.learning_off)
      calls.handbookObserve.mockClear()
      await expect(state()).rejects.toThrow(HANDBOOK_STATEMENT_REFUSALS.learning_off)
      expect(calls.handbookObserve).not.toHaveBeenCalled()
    } finally {
      release()
      await daemon.stop()
    }
  })

  it('fails as the wire fails, holding nothing for later', async () => {
    const { daemon, d, calls, post, state, release } = await boot(scaffold(BOTH))
    try {
      await post()
      calls.handbookObserve.mockRejectedValueOnce(Object.assign(new Error('socket closed'), { code: 'INTERNAL' }))
      await expect(state()).rejects.toThrow(HANDBOOK_STATEMENT_REFUSALS.unavailable)
      expect(await d.store.handbook.held([AGENT], Date.now())).toEqual([])
    } finally {
      release()
      await daemon.stop()
    }
  })
})

describe('a Dream with the write switch on', () => {
  it('runs the Handbook pass in its own session and sends only a checked observation', async () => {
    const { daemon, d, calls, observed, opened, replies, post, release, idle, dream } = await boot(scaffold(BOTH))
    const registered = vi.spyOn(d.mcp, 'register')
    try {
      const { sessionId, ref } = await post()
      release()
      await idle()
      replies.handbook = JSON.stringify({
        observations: [
          {
            kind: 'observe',
            text: 'Production releases are cut on Tuesdays',
            topic: 'release-train',
            sessions: [sessionId]
          },
          {
            kind: 'observe',
            text: 'The agent prefers short replies',
            topic: 'replies',
            sessions: ['session-elsewhere']
          }
        ]
      })
      const dreamt = await dream()
      expect(dreamt.status).toBe('completed')

      const [memory, handbook] = opened.filter((session) => session.cwd.includes('memory-dreams'))
      expect(memory!.cwd.endsWith(join(dreamt.dreamId, 'input'))).toBe(true)
      expect(handbook!.cwd.endsWith(join(dreamt.dreamId, 'handbook-input'))).toBe(true)
      // Neither pass is shown a citation; the Handbook pass's policy and prompt are its own.
      expect([...memory!.prompts, ...handbook!.prompts].join('\n')).not.toContain(ref)
      expect(handbook!.prompts).toHaveLength(1)
      expect(handbook!.prompts[0]!.startsWith(HANDBOOK_PASS_SYSTEM_PROMPT)).toBe(true)
      // Its inputs are gone once it ends.
      expect(existsSync(handbook!.cwd)).toBe(false)

      const passes = registered.mock.calls
        .map(([registration]) => registration as Record<string, unknown>)
        .filter((registration) => registration.platform === 'dream')
      expect(passes).toHaveLength(2)
      expect(passes[0]).toMatchObject({ channel: 'memory', tools: MEMORY_TOOLS })
      expect(passes[0]!.memoryBinding).toBeDefined()
      // No memory tool and no memory binding: the pass can write nothing.
      expect(passes[1]).toMatchObject({
        channel: 'handbook',
        thread: dreamt.dreamId,
        tools: [HANDBOOK_FIND_KNOWLEDGE_TOOL]
      })
      expect(passes[1]!.memoryBinding).toBeUndefined()

      expect(calls.handbookPool).toHaveBeenCalledWith({ agentId: AGENT, limit: 100 })
      expect(observed).toEqual([
        {
          agentId: AGENT,
          items: [
            {
              kind: 'observe',
              key: 'o1',
              text: 'Production releases are cut on Tuesdays',
              topic: 'release-train',
              source: '#C1',
              evidence: [{ sessionId, class: 'observed' }]
            }
          ]
        }
      ])
      expect(await d.store.handbook.held([AGENT], Date.now())).toEqual([])

      const row = await d.store.getSession(sessionKey('dream', 'handbook', dreamt.dreamId, AGENT))
      expect(row).toMatchObject({ platform: 'dream', channel: 'handbook', thread: dreamt.dreamId, state: 'idle' })
      // The Dream's own record still names the memory pass's session.
      const executed = await d.store.getSession(sessionKey('dream', 'memory', dreamt.dreamId, AGENT))
      expect((await d.store.getDream(AGENT, dreamt.dreamId)).executionSessionId).toBe(executed.sessionId)
      // Nothing of the pass is left in the Dream's staging.
      const staged = readdirSync(join(d.agents.get(AGENT).dir, 'memory-dreams', dreamt.dreamId))
      expect(staged.filter((name) => name.startsWith('handbook'))).toEqual([])
    } finally {
      release()
      await daemon.stop()
    }
  })

  it('reports the pass as a second session of the Dream, which the Control Plane can tell from the first', async () => {
    const { daemon, d, post, release, idle, dream } = await boot(scaffold(BOTH))
    const admitted: SessionAdmitRequest[] = []
    const reported: EventSession[] = []
    d.cpClient.admitsSessions = () => true
    d.cpClient.admitSession = async (agentId: string, sessionId: string, purpose?: string) => {
      admitted.push(SessionAdmitRequest.parse({ agentId, sessionId, purpose }))
      return { kind: 'admitted', enforcing: true }
    }
    // Whatever is reported must be a frame the Control Plane would parse.
    d.cpClient.emitEventSession = (event: unknown) => reported.push(EventSession.parse(event))
    try {
      await post()
      release()
      await idle()
      const { dreamId } = await dream()
      const passes = ['memory', 'handbook'].map((channel) =>
        reported.filter((event) => event.platform === 'dream' && event.channel === channel)
      )
      const ids = passes.map((events) => [...new Set(events.map((event) => event.sessionId))])
      // One row each, keyed by its own id: the Control Plane upserts on it, so neither overwrites the other.
      expect(ids.map((of) => of.length)).toEqual([1, 1])
      expect(ids[0]).not.toEqual(ids[1])
      for (const events of passes) {
        expect([events[0]!.phase, events.at(-1)!.phase]).toEqual(['start', 'end'])
        for (const event of events) {
          expect(event).toMatchObject({
            agentId: AGENT,
            thread: dreamId,
            triggeredBy: 'manual',
            taskParentSessionId: null
          })
          // Neither a child nor a conversation, so the Control Plane classifies it as the organization's own.
          for (const field of ['parentSessionId', 'conversationKind', 'transportScope', 'externalOrigin'])
            expect(event).not.toHaveProperty(field)
        }
      }
      // Each is admitted as a Dream's maintenance under the id it reports, so neither counts toward a session limit.
      expect(admitted.filter((request) => request.purpose === 'memory-dream')).toEqual(
        ids.map(([sessionId]) => ({ agentId: AGENT, sessionId, purpose: 'memory-dream' }))
      )
    } finally {
      release()
      await daemon.stop()
    }
  })

  it('reads fact lines with their ids in the pass, as members among themselves', async () => {
    const { daemon, d, calls, ctx } = await boot(scaffold(BOTH))
    try {
      calls.handbookSearch.mockResolvedValue({
        lines: [
          {
            factId: FACT,
            pageId: '00000000-0000-4000-8000-0000000000b1',
            kind: 'topic',
            title: 'Release train',
            slug: 'release-train',
            section: null,
            text: 'Production releases are cut on Tuesdays',
            source: '#release-train',
            date: '2026-12-10',
            status: 'active'
          }
        ]
      } as never)
      const pass = {
        platform: 'dream',
        channel: 'handbook',
        thread: 'drm-1',
        deliveryThread: 'drm-1',
        tools: [HANDBOOK_FIND_KNOWLEDGE_TOOL]
      }
      const deps = { ...(d.mcp.deps as OpsDeps), canRun: () => true }
      const found = (await executeTool(ctx(pass as never), 'findKnowledge', { query: 'release' }, deps)) as {
        lines: Record<string, unknown>[]
      }
      expect(calls.handbookSearch).toHaveBeenCalledWith(expect.objectContaining({ audience: 'members' }))
      expect(found.lines[0]).toMatchObject({ factId: FACT, topic: 'release-train' })
      // An ordinary session's lines carry no id, as before.
      const session = (await executeTool(ctx(), 'findKnowledge', { query: 'release' }, deps)) as {
        lines: Record<string, unknown>[]
      }
      expect(session.lines[0]).not.toHaveProperty('factId')
      // The memory pass still reads no Handbook line at all.
      const memory = { ...pass, channel: 'memory', tools: KNOWLEDGE_TOOLS }
      expect(await executeTool(ctx(memory as never), 'findKnowledge', { query: 'release' }, deps)).toEqual({
        items: []
      })
    } finally {
      await daemon.stop()
    }
  })

  it('gives the next memory pass the outcomes as statuses, once', async () => {
    const { daemon, calls, opened, post, release, idle, dream } = await boot(scaffold(BOTH))
    try {
      await post()
      release()
      await idle()
      calls.handbookOutcomes.mockResolvedValueOnce({
        items: [{ observationId: OBSERVATION, factId: FACT, topic: 'release-train', status: 'effective' }],
        cursor: 'c1',
        more: false
      } as never)
      await dream()
      const first = opened.filter((session) => session.cwd.endsWith('input') && !session.cwd.endsWith('handbook-input'))
      expect(first[0]!.prompts.join('\n')).toContain('Handbook outcomes (trusted, from the daemon)')
      expect(first[0]!.prompts.join('\n')).toContain('- release-train: 1 took effect')
      expect(calls.handbookOutcomes).toHaveBeenCalledWith({ agentId: AGENT, limit: 200 })
      await dream()
      const memory = opened.filter(
        (session) => session.cwd.endsWith('input') && !session.cwd.endsWith('handbook-input')
      )
      expect(memory).toHaveLength(2)
      expect(memory[1]!.prompts.join('\n')).not.toContain('Handbook outcomes')
      expect(calls.handbookOutcomes).toHaveBeenLastCalledWith({ agentId: AGENT, cursor: 'c1', limit: 200 })
    } finally {
      release()
      await daemon.stop()
    }
  })

  it('opens no second session toward a Control Plane that counts only witnesses', async () => {
    const older = await boot(
      scaffold(BOTH),
      (feature) => every(feature) && feature !== HANDBOOK_SESSION_EVIDENCE_FEATURE
    )
    try {
      await older.post()
      older.release()
      await older.idle()
      expect((await older.dream()).status).toBe('completed')
      expect(older.opened.filter((session) => session.cwd.endsWith('handbook-input'))).toHaveLength(0)
      expect(older.calls.handbookPool).not.toHaveBeenCalled()
      expect(older.calls.handbookObserve).not.toHaveBeenCalled()
    } finally {
      older.release()
      await older.daemon.stop()
    }
  })

  it('opens no second session while the organization has learning off', async () => {
    const { daemon, calls, opened, post, release, idle, dream } = await boot(scaffold(BOTH))
    try {
      await post()
      release()
      await idle()
      calls.handbookPool.mockResolvedValueOnce({ learning: false, observations: [] })
      expect((await dream()).status).toBe('completed')
      expect(calls.handbookPool).toHaveBeenCalledTimes(1)
      expect(opened.filter((session) => session.cwd.endsWith('handbook-input'))).toHaveLength(0)
      expect(calls.handbookObserve).not.toHaveBeenCalled()
    } finally {
      release()
      await daemon.stop()
    }
  })

  it('holds a batch the Control Plane could not take, and sends it on the reconnect', async () => {
    const { daemon, d, calls, replies, post, release, idle, dream } = await boot(scaffold(BOTH))
    try {
      const { sessionId } = await post()
      release()
      await idle()
      replies.handbook = JSON.stringify({
        observations: [
          {
            kind: 'observe',
            text: 'Production releases are cut on Tuesdays',
            topic: 'release-train',
            sessions: [sessionId]
          }
        ]
      })
      calls.handbookObserve.mockRejectedValueOnce(Object.assign(new Error('socket closed'), { code: 'INTERNAL' }))
      expect((await dream()).status).toBe('completed')
      expect(await d.store.handbook.held([AGENT], Date.now())).toHaveLength(1)
      await d.flushHandbook([AGENT])
      expect(calls.handbookObserve).toHaveBeenCalledTimes(2)
      expect(await d.store.handbook.held([AGENT], Date.now())).toEqual([])
    } finally {
      release()
      await daemon.stop()
    }
  })
})
