// The Handbook read side in a running daemon (organization-handbook.md §5): the switch, the negotiation, and the audience each read states.
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { HANDBOOK_FEATURE, KNOWLEDGE_RECORD_FEATURE, type HandbookAudience } from '@agentconnect.md/protocol'
import { Daemon } from '../src/daemon.js'
import { HANDBOOK_TOPIC_WITHHELD } from '../src/handbook/reads.js'
import { LocalMemoryFs } from '../src/memory/fs.js'
import { localMemoryHome } from '../src/memory/home.js'
import type { MemoryPlace, PlaceAudience } from '../src/memory/layers.js'
import { createManagedMemoryProvider } from '../src/memory/provider.js'
import { executeTool, type OpsDeps, type SessionContext } from '../src/mcp/ops.js'
import { KNOWLEDGE_TOOLS } from '../src/mcp/tools.js'
import type { NormalizedMessage } from '../src/messages/normalized.js'
import { buildSyntheticMessage } from '../src/scheduler/scheduler.js'
import { coordinatorCoordinate } from '../src/session/append-coordinate.js'
import { SessionManager } from '../src/session/session-manager.js'
import { researchCoordinate } from '../src/session/subsession-coordinate.js'
import { buildHandbookAppend } from '../src/session/turn/standing-context.js'
import { LocalStore, sessionKey } from '../src/store/local-store.js'
import type { Agent, CronDef } from '../src/agents/agent-schema.js'
import { fakeSlackAppFactory } from './fakes/slack-app.js'
import { WAIT } from './wait-support.js'

const INTEGRATION = 'int-bot-a'
const MAP = '- release-train: When releases are cut (3 facts)'
const MEMBERS: PlaceAudience = { layer: 'shared', external: false, confirmed: true }
const DOCUMENT = {
  id: '00000000-0000-4000-8000-0000000000d1',
  title: 'Release process',
  summary: null,
  tags: [],
  revision: 2,
  updatedAt: '2026-12-01T00:00:00.000Z',
  content: '# Release process\n',
  truncated: false
}
const LINE = {
  factId: '00000000-0000-4000-8000-0000000000f1',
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

const RECORD: Record<string, { title: string; content: string }> = {
  'organization.md': { title: 'About', content: '# About\n- Builds release tooling (#general, 2026-12-01)\n' },
  'channels.md': {
    title: 'Channels',
    content: '# Channels\n- [slack] release: release trains and freezes (#release, 2026-12-01)\n'
  },
  'members.md': { title: 'People', content: '# People\n' }
}

/** What the stand-in Control Plane holds of the record: none until an assistant-mode agent first reads it, and the entries this agent's scope or their readers keep from it. */
interface RecordStandIn {
  missing?: boolean
  unread?: string[]
}

/** The record read as the Control Plane answers it (`recordAgent` and `handleKnowledgeRecordRead` there), refusal for refusal. */
function recordRead(cp: { assistant: () => boolean; advertised: () => string[]; record: RecordStandIn }) {
  const denied = (message: string) => Object.assign(new Error(message), { code: 'SCOPE_DENIED' })
  return async (req: { agentId: string; file: string }) => {
    const entry = RECORD[req.file]!
    if (!cp.advertised().includes(KNOWLEDGE_RECORD_FEATURE))
      throw denied('daemon did not advertise the organization record')
    if (!cp.assistant()) {
      if (req.file === 'members.md')
        throw denied('only an assistant-mode agent reads People and writes the organization record')
      if (!cp.advertised().includes(HANDBOOK_FEATURE)) throw denied('daemon did not advertise the Handbook')
      if (cp.record.missing) throw denied('the organization has no record yet')
    }
    if (cp.record.unread?.includes(req.file))
      throw denied(
        req.file === 'members.md'
          ? 'People is not visible to this agent; an owner chooses which agents read it'
          : `${entry.title} is not among the entries this agent reads`
      )
    return { content: entry.content }
  }
}

function scaffold(options: { handbook?: boolean; assistantMode?: boolean } = {}): string {
  const root = mkdtempSync(join(tmpdir(), 'ac-handbook-d-'))
  writeFileSync(
    join(root, 'config.json'),
    JSON.stringify({
      version: 1,
      controlPlane: { enabled: false },
      runtimes: { claude: { command: 'node', args: ['unused'] } },
      // These cases read alone; the write side has its own file.
      features: { handbook: options.handbook ?? false, handbookWrite: false }
    })
  )
  const adir = join(root, 'agents', 'bot-a')
  mkdirSync(adir, { recursive: true })
  writeFileSync(
    join(adir, 'agent.json'),
    JSON.stringify({
      id: 'bot-a',
      name: 'bot-a',
      status: 'active',
      runtime: 'claude',
      workspace: { mode: 'from-scratch', path: join(adir, 'workspace') },
      integrations: [
        {
          id: INTEGRATION,
          platform: 'slack',
          core: { bindRules: [{ match: { kind: 'mention' } }] },
          config: { botToken: 'xoxb-bot-a', appToken: 'xapp-bot-a' }
        }
      ],
      output: { mode: 'low' },
      ...(options.assistantMode ? { assistantMode: { enabled: true } } : {})
    })
  )
  return root
}

/** A daemon toward a Control Plane that advertises what `advertises` says and holds `record`, with every Handbook and knowledge call recorded. */
async function boot(root: string, advertises: (feature: string) => boolean, record: RecordStandIn = {}) {
  const daemon = new Daemon({
    slackAppFactory: fakeSlackAppFactory(),
    root,
    hostFactory: () => ({ start: vi.fn(async () => {}), stop: vi.fn() }) as never
  })
  await daemon.start()
  const d = daemon as any
  const calls = {
    handbookMap: vi.fn(async () => ({ withheld: false, text: MAP, shown: 1, total: 1 })),
    handbookSearch: vi.fn(async () => ({ lines: [LINE] })),
    handbookTopic: vi.fn(async (req: { audience: HandbookAudience }) =>
      req.audience === 'members' ? { status: 'not_found' } : { status: 'withheld' }
    ),
    knowledgeSearch: vi.fn(async () => ({ items: [DOCUMENT] })),
    knowledgeRecordRead: vi.fn(
      recordRead({
        assistant: () => d.agents.get('bot-a')?.assistantMode?.enabled === true,
        advertised: () => d.registrationFeatures(),
        record
      })
    )
  }
  const answers: Record<string | symbol, unknown> = { supportsServerFeature: advertises, ...calls }
  d.cpClient = new Proxy(answers, { get: (target, name) => (name in target ? target[name] : () => undefined) })
  await vi.waitFor(() => expect(d.draftCardPort(INTEGRATION)).toBeDefined(), WAIT)
  const layersAudience = d.memoryLayers.audienceOf.bind(d.memoryLayers) as (
    place: MemoryPlace
  ) => Promise<PlaceAudience>
  const audience = vi.fn(async (_place: MemoryPlace): Promise<PlaceAudience> => MEMBERS)
  d.memoryLayers.audienceOf = audience
  const message = (over: Partial<NormalizedMessage> = {}) => ({
    platform: 'slack',
    channel: 'C1',
    thread: '100.1',
    isDm: false,
    source: 'user',
    sender: { id: 'U1' },
    ...over
  })
  const standing = (over: Partial<NormalizedMessage> = {}) =>
    d.sessions.deps.handbookStandingFor('bot-a', message(over), INTEGRATION, undefined)
  const ctx = (over: Partial<SessionContext> = {}): SessionContext =>
    ({
      agentId: 'bot-a',
      platform: 'slack',
      channel: 'C1',
      thread: '100.1',
      deliveryThread: '100.1',
      isDm: false,
      integrationId: INTEGRATION,
      tools: d.sessionBridgeTools(d.agents.get('bot-a'), {
        platform: 'slack',
        channel: 'C1',
        thread: '100.1',
        integrationId: INTEGRATION,
        isDm: false
      }),
      ...over
    }) as SessionContext
  const find = (args: Record<string, unknown>, over: Partial<SessionContext> = {}) =>
    executeTool(ctx(over), 'findKnowledge', args, { ...(d.mcp.deps as OpsDeps), canRun: () => true })
  return { daemon, d, calls, audience, layersAudience, standing, ctx, find }
}

const every = () => true
const older = (feature: string) => feature !== HANDBOOK_FEATURE

describe('with the switch off, or toward a Control Plane that does not serve the Handbook', () => {
  it.each([
    ['the switch off', scaffold({ handbook: false }), every, false],
    ['an older Control Plane', scaffold({ handbook: true }), older, true]
  ])('%s reads nothing and answers as today', async (_name, root, advertises, offered) => {
    const { daemon, d, calls, standing, ctx, find } = await boot(root, advertises)
    try {
      expect(d.registrationFeatures().includes(HANDBOOK_FEATURE)).toBe(offered)
      expect(await standing()).toBeUndefined()
      expect(ctx().tools.find((tool) => tool.name === 'findKnowledge')).toBe(KNOWLEDGE_TOOLS[0])
      expect(JSON.stringify(await find({ query: 'release' }))).toBe(JSON.stringify({ items: [DOCUMENT] }))
      expect(calls.knowledgeSearch).toHaveBeenCalledWith({
        requesterAgentId: 'bot-a',
        query: 'release',
        limit: 5,
        maxBytes: 8192
      })
      await expect(find({ topic: 'release-train' })).rejects.toThrow('missing required string argument: query')
      for (const call of [calls.handbookMap, calls.handbookSearch, calls.handbookTopic, calls.knowledgeRecordRead])
        expect(call).not.toHaveBeenCalled()
    } finally {
      await daemon.stop()
    }
  })
})

describe('with the switch on and a Control Plane that serves the Handbook', () => {
  it('gives a members conversation the map and the core lines, and its tools the fact lines', async () => {
    const { daemon, d, calls, standing, ctx, find } = await boot(scaffold({ handbook: true }), every)
    try {
      expect(d.registrationFeatures()).toContain(HANDBOOK_FEATURE)
      // An agent outside assistant mode has no record in its memory, so About's and Channels' lines come with the map.
      expect(await standing()).toEqual({
        core: ['- About: Builds release tooling', '- Channels: what each place is for, 1 place'],
        map: MAP
      })
      expect(calls.handbookMap).toHaveBeenCalledWith({ agentId: 'bot-a', audience: 'members' }, expect.any(Number))
      expect(calls.knowledgeRecordRead.mock.calls.map(([req]) => req)).toEqual([
        { agentId: 'bot-a', file: 'organization.md' },
        { agentId: 'bot-a', file: 'channels.md' }
      ])
      const offered = ctx().tools.find((tool) => tool.name === 'findKnowledge')!
      expect(offered.description).toContain('With `topic`, it returns that Handbook topic page whole.')
      expect(await find({ query: 'release' })).toEqual({
        items: [DOCUMENT],
        lines: [
          {
            page: 'Release train',
            topic: 'release-train',
            text: 'Production releases are cut on Tuesdays',
            source: '#release-train',
            date: '2026-12-10'
          }
        ]
      })
      expect(calls.handbookSearch).toHaveBeenCalledWith({
        agentId: 'bot-a',
        audience: 'members',
        query: 'release',
        limit: 5
      })
      expect(await find({ topic: 'nope' })).toMatchObject({ status: 'not_found' })
    } finally {
      await daemon.stop()
    }
  })

  it('adds no line for an entry the Control Plane refuses the agent, and warns once', async () => {
    const said = (warn: { mock: { calls: unknown[][] } }) =>
      warn.mock.calls.map(([message]) => String(message)).filter((message) => message.startsWith('handbook:'))
    const narrowed = await boot(scaffold({ handbook: true }), every, { unread: ['channels.md'] })
    try {
      const warn = vi.spyOn(narrowed.d.log, 'warn')
      expect(await narrowed.standing()).toEqual({ core: ['- About: Builds release tooling'], map: MAP })
      expect(await narrowed.standing()).toEqual({ core: ['- About: Builds release tooling'], map: MAP })
      expect(said(warn)).toEqual([
        'handbook: agent "bot-a" starts sessions without Channels: ' +
          'the Control Plane refused the read (Channels is not among the entries this agent reads)'
      ])
    } finally {
      await narrowed.daemon.stop()
    }
    // An organization no assistant-mode agent has read for has no record, and an ordinary agent's read creates none.
    const none = await boot(scaffold({ handbook: true }), every, { missing: true })
    try {
      const warn = vi.spyOn(none.d.log, 'warn')
      expect(await none.standing()).toEqual({ core: [], map: MAP })
      expect(said(warn)).toEqual([
        'handbook: agent "bot-a" starts sessions without About and Channels: ' +
          'the Control Plane refused the read (the organization has no record yet)'
      ])
    } finally {
      await none.daemon.stop()
    }
  })

  it('sends no record read to a Control Plane that keeps no record, and never asks for People', async () => {
    const { daemon, d, calls, standing } = await boot(
      scaffold({ handbook: true }),
      (feature) => feature !== KNOWLEDGE_RECORD_FEATURE
    )
    try {
      const warn = vi.spyOn(d.log, 'warn')
      expect(await standing()).toEqual({ core: [], map: MAP })
      expect(calls.knowledgeRecordRead).not.toHaveBeenCalled()
      expect(warn.mock.calls.filter(([message]) => String(message).startsWith('handbook:'))).toEqual([])
      // The stand-in refuses what the Control Plane refuses an ordinary agent: People, whatever else it serves.
      await expect(calls.knowledgeRecordRead({ agentId: 'bot-a', file: 'members.md' })).rejects.toMatchObject({
        code: 'SCOPE_DENIED'
      })
    } finally {
      await daemon.stop()
    }
  })

  it('states outsiders, adds nothing at session start, and answers a topic read as withheld', async () => {
    const { daemon, calls, audience, standing, find } = await boot(scaffold({ handbook: true }), every)
    try {
      audience.mockResolvedValue({ layer: 'place', external: true, confirmed: true })
      expect(await standing()).toBeUndefined()
      expect(calls.handbookMap).toHaveBeenCalledWith({ agentId: 'bot-a', audience: 'outsiders' }, expect.any(Number))
      // The extension of About and Channels to every agent does not hold there.
      expect(calls.knowledgeRecordRead).not.toHaveBeenCalled()
      expect(await find({ topic: 'release-train' })).toEqual({ status: 'withheld', message: HANDBOOK_TOPIC_WITHHELD })
      expect(calls.handbookTopic).toHaveBeenCalledWith({
        agentId: 'bot-a',
        audience: 'outsiders',
        slug: 'release-train'
      })
      await find({ query: 'release' })
      expect(calls.handbookSearch).toHaveBeenCalledWith(expect.objectContaining({ audience: 'outsiders' }))
      expect(calls.knowledgeSearch).toHaveBeenCalledWith(expect.objectContaining({ withOutsiders: true }))
    } finally {
      await daemon.stop()
    }
  })

  it('states unknown for an audience no platform confirmed, and for one that cannot be read', async () => {
    const { daemon, calls, audience, standing, find } = await boot(scaffold({ handbook: true }), every)
    try {
      audience.mockResolvedValueOnce({ layer: 'place', external: false })
      expect(await standing()).toBeUndefined()
      expect(calls.handbookMap).toHaveBeenLastCalledWith({ agentId: 'bot-a', audience: 'unknown' }, expect.any(Number))
      audience.mockRejectedValue(new Error('no rows'))
      await find({ query: 'release' })
      expect(calls.handbookSearch).toHaveBeenCalledWith(expect.objectContaining({ audience: 'unknown' }))
      expect(calls.knowledgeRecordRead).not.toHaveBeenCalled()
    } finally {
      await daemon.stop()
    }
  })

  const schedule = { id: 'nightly', schedule: '0 2 * * *', trigger: 'Sum up the day' } as CronDef
  const fire = buildSyntheticMessage('bot-a', schedule, 'trace-1').msg
  it.each<[string, Partial<NormalizedMessage>]>([
    [
      'a GitHub review',
      { platform: 'hook', source: 'hook', channel: 'h1', thread: '1:9', transportScope: 'github:1', headless: true }
    ],
    [
      'a GitLab review',
      { platform: 'hook', source: 'hook', channel: 'h2', thread: '2:9', transportScope: 'gitlab:2', headless: true }
    ],
    ['a generic webhook', { platform: 'hook', source: 'hook', channel: 'h3', thread: 'd1', headless: true }],
    ['a schedule with no conversation', fire],
    ['another agent with no conversation', { source: 'agent', channel: 'a2a:bot-b', thread: 'x1' }],
    ['a Dream', { platform: 'dream', source: 'agent', channel: 'dream', thread: 'dr1', headless: true }]
  ])('states unknown for %s, whatever the memory layers answer', async (_kind, over) => {
    const { daemon, calls, standing, find } = await boot(scaffold({ handbook: true }), every)
    try {
      expect(await standing(over)).toBeUndefined()
      expect(calls.handbookMap.mock.calls).toEqual([[{ agentId: 'bot-a', audience: 'unknown' }, expect.any(Number)]])
      expect(calls.knowledgeRecordRead).not.toHaveBeenCalled()
      // A Dream's tools read no Handbook at all.
      if (over.platform === 'dream') return
      const place = { platform: over.platform ?? 'slack', channel: over.channel!, thread: over.thread! }
      expect(await find({ topic: 'release-train' }, place)).toEqual({
        status: 'withheld',
        message: HANDBOOK_TOPIC_WITHHELD
      })
      await find({ query: 'release' }, place)
      expect(calls.handbookSearch.mock.calls).toEqual([[expect.objectContaining({ audience: 'unknown' })]])
    } finally {
      await daemon.stop()
    }
  })

  it('keeps members for a console conversation and what it delegates, organization research and a confirmed chat place', async () => {
    const { daemon, calls, audience, layersAudience, standing, find } = await boot(scaffold({ handbook: true }), every)
    try {
      const chat = { platform: 'webchat' as const, channel: 'conversation-1', thread: 'conversation-1' }
      const research = { thread: researchCoordinate('1700000000.000100') }
      const delegate = { platform: 'webchat' as const, channel: 'a2a:bot-b', thread: 'subtask-1' }
      for (const place of [chat, delegate, research, {}]) {
        // Only the chat place needs the stand-in: no platform answers here.
        audience.mockImplementation(place === chat || place === delegate ? layersAudience : async () => MEMBERS)
        expect(await standing(place)).toMatchObject({ map: MAP })
        expect(await find({ topic: 'nope' }, place)).toMatchObject({ status: 'not_found' })
        expect(calls.handbookTopic).toHaveBeenLastCalledWith(expect.objectContaining({ audience: 'members' }))
      }
      // The layers' own answer for a code-host review is untouched: what it learns is the organization's.
      expect(await layersAudience({ agentId: 'bot-a', platform: 'hook', channel: 'h1', kinds: [] })).toEqual(MEMBERS)
    } finally {
      await daemon.stop()
    }
  })

  it('starts a session without the map when the read fails, and warns once', async () => {
    const { daemon, d, calls, standing } = await boot(scaffold({ handbook: true, assistantMode: true }), every)
    try {
      const warn = vi.spyOn(d.log, 'warn')
      calls.handbookMap.mockRejectedValue(Object.assign(new Error('unreachable'), { code: 'INTERNAL' }))
      expect(await standing()).toBeUndefined()
      expect(await standing()).toBeUndefined()
      const said = warn.mock.calls.filter(([message]) => String(message).startsWith('handbook:'))
      expect(said).toEqual([['handbook: agent "bot-a" starts sessions without the Handbook for now (INTERNAL)']])
    } finally {
      await daemon.stop()
    }
  })

  it('leaves the record lines of an assistant-mode agent where they are, gives a coordinator the same, and a memory pass nothing', async () => {
    const { daemon, calls, standing, find } = await boot(scaffold({ handbook: true, assistantMode: true }), every)
    try {
      // Its shared layer carries About, Channels and People already, so only the map is added.
      expect(await standing()).toEqual({ core: [], map: MAP })
      expect(calls.knowledgeRecordRead).not.toHaveBeenCalled()
      expect(await standing({ thread: coordinatorCoordinate(1_700_000_000_000) })).toEqual({ core: [], map: MAP })
      // A Dream's memory pass and a distillation are given no Handbook text (§6.2): their search is today's.
      for (const platform of ['dream', 'distill'])
        expect(await find({ query: 'release' }, { platform, tools: KNOWLEDGE_TOOLS })).toEqual({ items: [DOCUMENT] })
      expect(calls.handbookSearch).not.toHaveBeenCalled()
    } finally {
      await daemon.stop()
    }
  })
})

describe('a session start', () => {
  const agent = {
    id: 'bot-a',
    name: 'bot-a',
    status: 'active',
    runtime: 'claude',
    dir: mkdtempSync(join(tmpdir(), 'ac-handbook-root-')),
    env: {},
    workspace: {
      mode: 'from-scratch',
      path: join(mkdtempSync(join(tmpdir(), 'ac-handbook-ws-')), 'ws'),
      gitBranch: 'main',
      pullOnNewSession: true,
      skills: []
    },
    integrations: [],
    output: { mode: 'medium' },
    permissions: { policy: 'ask', autoApprove: [] },
    crons: []
  } as unknown as Agent & { dir: string }
  const memory = createManagedMemoryProvider(() => localMemoryHome(new LocalMemoryFs(agent.dir)))
  const msg: NormalizedMessage = {
    msgId: 'slack:C1:100.1',
    traceId: 't',
    source: 'user',
    platform: 'slack',
    channel: 'C1',
    thread: '100.1',
    sender: { id: 'U1', isBot: false },
    text: 'hello',
    mentionedBots: [],
    isDm: false
  }

  /** The standing context a new session's runtime is handed, with the given Handbook seam and without the session's own id. */
  async function sessionContext(handbookStandingFor?: () => Promise<{ core: string[]; map: string } | undefined>) {
    const store = await LocalStore.open(join(mkdtempSync(join(tmpdir(), 'ac-handbook-sm-')), 'db.sqlite'))
    const host = { newSession: vi.fn(async () => 'acp-1'), usesMetaSystemPrompt: () => true } as any
    const sm = new SessionManager({
      store,
      hostFor: async () => host,
      agentById: () => agent,
      memory,
      ...(handbookStandingFor ? { handbookStandingFor } : {})
    })
    const { blocks } = await sm.handle('bot-a', msg)
    const digest = (await store.getSession(sessionKey('slack', 'C1', '100.1', 'bot-a')))?.standingDigest
    await store.close()
    const meta = (host.newSession.mock.calls[0][3] as string).replace(/^- Session: .+\n/m, '')
    return { meta, blocks, digest }
  }

  it('is handed the same context and prompt as today when the Handbook adds nothing or its read fails', async () => {
    const today = await sessionContext()
    for (const seam of [async () => undefined, async () => Promise.reject(new Error('down'))]) {
      const got = await sessionContext(seam)
      expect(got.meta).toBe(today.meta)
      expect(got.digest).toBe(today.digest)
      expect(got.blocks.filter((block: any) => !block.text?.includes('\nNow: '))).toEqual(
        today.blocks.filter((block: any) => !block.text?.includes('\nNow: '))
      )
    }
    expect(today.meta).not.toContain('# Organization handbook')
  })

  it('is handed the Handbook block after its memory index, and never as a prompt block', async () => {
    const today = await sessionContext()
    const standing = { core: [], map: MAP }
    const got = await sessionContext(async () => standing)
    const block = buildHandbookAppend(standing)
    // The block is the one thing added, right after the memory index and before the memory catalog.
    expect(got.meta.replace(`\n\n${block}`, '')).toBe(today.meta)
    expect(got.meta).toContain(`</agentconnect-memory-file>\n\n${block}`)
    expect(block.endsWith(`<agentconnect-handbook-map>\n${MAP}\n</agentconnect-handbook-map>`)).toBe(true)
    expect(got.digest).toBe(today.digest)
    expect(got.blocks.some((block: any) => block.text?.includes('agentconnect-handbook'))).toBe(false)
  })
})
