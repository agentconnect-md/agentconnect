// The Handbook in an Auto conversation's coordinator (organization-handbook.md §5.1, §6.3): its block, its two tools, and whose message a statement rests on.
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import {
  HANDBOOK_FEATURE,
  HANDBOOK_WRITE_FEATURE,
  HandbookObserveReq,
  KNOWLEDGE_SUGGEST_FEATURE,
  ORGANIZATION_KNOWLEDGE_FEATURE
} from '@agentconnect.md/protocol'
import {
  coordinatorPrompt,
  coordinatorSessionTools,
  coordinatorToolNames,
  type CoordinatorHandbook
} from '../src/auto-session/coordinator-prompt.js'
import { Daemon } from '../src/daemon.js'
import { HANDBOOK_STATEMENT_ANSWERS, HANDBOOK_STATEMENT_REFUSALS } from '../src/handbook/statement.js'
import { executeTool, type OpsDeps, type SessionContext } from '../src/mcp/ops.js'
import { HANDBOOK_FIND_KNOWLEDGE_TOOL, HANDBOOK_SUGGEST_KNOWLEDGE_TOOL, KNOWLEDGE_TOOLS } from '../src/mcp/tools.js'
import { messageReference } from '../src/messages/provenance.js'
import { isCoordinatorCoordinate } from '../src/session/append-coordinate.js'
import { fakeSlackAppFactory } from './fakes/slack-app.js'
import { WAIT } from './wait-support.js'

const AGENT = '00000000-0000-4000-8000-0000000000a1'
const INTEGRATION = 'int-bot-a'
const ORG = 'org_test0000000000000000000'
const OBSERVATION = '00000000-0000-4000-8000-0000000000c1'
const FACT = '00000000-0000-4000-8000-0000000000f1'
const STATEMENT = { text: 'Refunds above 500 dollars need finance approval', topic: 'refunds' }
const MAP = '- refunds: Who approves a refund (2 facts)'
const SERVED = [HANDBOOK_FEATURE, HANDBOOK_WRITE_FEATURE, ORGANIZATION_KNOWLEDGE_FEATURE, KNOWLEDGE_SUGGEST_FEATURE]

type Switches = { handbook?: boolean; handbookWrite?: boolean }
type Place = { layer: 'shared' | 'person' | 'place'; external: boolean }

function scaffold(features: Switches): string {
  const root = mkdtempSync(join(tmpdir(), 'ac-handbook-co-'))
  const runtimes = { claude: { command: 'node', args: ['unused'] } }
  const config = { version: 1, controlPlane: { enabled: false }, runtimes, features }
  writeFileSync(join(root, 'config.json'), JSON.stringify(config))
  const dir = join(root, 'agents', AGENT)
  mkdirSync(dir, { recursive: true })
  const core = {
    bindRules: [{ match: { kind: 'auto' }, channel: 'C1' }],
    sessionModes: [{ channel: 'C1', mode: 'auto' }]
  }
  writeFileSync(
    join(dir, 'agent.json'),
    JSON.stringify({
      id: AGENT,
      name: 'bot-a',
      status: 'active',
      runtime: 'claude',
      workspace: { mode: 'from-scratch', path: join(dir, 'workspace') },
      integrations: [
        { id: INTEGRATION, platform: 'slack', core, config: { botToken: 'xoxb-bot-a', appToken: 'xapp-bot-a' } }
      ],
      output: { mode: 'low' },
      memory: { provider: 'managed', autoDistill: false }
    })
  )
  return root
}

/** A daemon whose one channel runs its coordinator, toward a stand-in Control Plane; `turn` runs inside each coordinator turn. */
async function boot(
  features: Switches,
  turn: (n: number, input: string) => Promise<void> = async () => {},
  place: Place = { layer: 'shared', external: false }
) {
  const prompts: string[] = []
  const daemon = new Daemon({
    root: scaffold(features),
    hostFactory: () =>
      ({
        __started: true,
        start: vi.fn(async () => {}),
        newSession: vi.fn(async () => 'acp-1'),
        prompt: vi.fn(async (_id: string, blocks: { text?: string }[]) => {
          const input = blocks.map((block) => block.text ?? '').join('\n')
          const n = prompts.push(input)
          await turn(n, input)
          return { stopReason: 'end_turn' }
        }),
        cancel: vi.fn(async () => {}),
        stop: vi.fn()
      }) as any,
    // Everyone here is a full member of that workspace, as Slack's own user lookup says.
    slackAppFactory: fakeSlackAppFactory({
      teamId: 'T0EXAMPLE',
      users: Object.fromEntries(['U0ALICE', 'U0BOB', 'U0CAROL'].map((id) => [id, { id, team_id: 'T0EXAMPLE' }]))
    })
  })
  await daemon.start()
  const d = daemon as any
  const observed: HandbookObserveReq[] = []
  const calls = {
    handbookObserve: vi.fn(async (raw: unknown) => {
      const req = HandbookObserveReq.parse(raw)
      observed.push(req)
      const outcome = { outcome: 'effective', observationId: OBSERVATION, factId: FACT, counted: 1 }
      return { learning: true, items: req.items.map((item) => ({ key: item.key, ...outcome })) }
    }),
    handbookMap: vi.fn(async (req: { audience: string }) =>
      req.audience === 'members'
        ? { withheld: false, text: MAP, shown: 1, total: 1, learning: true }
        : { withheld: true, text: '', shown: 0, total: 1, learning: true }
    ),
    handbookSearch: vi.fn(async () => ({ lines: [] })),
    knowledgeSearch: vi.fn(async () => ({ items: [] }))
  }
  const answers: Record<string | symbol, unknown> = {
    supportsServerFeature: (feature: string) => SERVED.includes(feature),
    ...calls
  }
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
  d.memoryLayers.audienceOf = async () => ({ ...place, confirmed: place.layer === 'shared' })
  // Everyone here is a full member, so one batch may hold several people's messages.
  d.placeMembers.isFullMember = vi.fn(async () => true)
  const registered = vi.spyOn(d.mcp, 'register')
  /** The context the coordinator's own calls run in, as its bridge was given it. */
  const ctx = (): SessionContext =>
    registered.mock.calls
      .map(([registration]) => registration as SessionContext)
      .filter((registration) => isCoordinatorCoordinate(registration.thread))
      .at(-1)!
  const call = (name: string, args: Record<string, unknown>) =>
    executeTool(ctx(), name, args, { ...(d.mcp.deps as OpsDeps), canRun: () => true })
  const post = (ts: string, user: string, text: string, thread = ts) =>
    d.onInboundOutcome(
      {
        msgId: `slack:C1:${ts}`,
        traceId: 't',
        source: 'user',
        platform: 'slack',
        channel: 'C1',
        thread,
        sender: { id: user, isBot: false, authoredBy: 'person' },
        text,
        mentionedBots: [],
        isDm: false
      },
      [INTEGRATION]
    )
  const settled = (turns: number) =>
    vi.waitFor(() => {
      expect(prompts).toHaveLength(turns)
      expect(d.inflight.size).toBe(0)
    }, WAIT)
  return { daemon, d, calls, observed, prompts, ctx, call, post, settled }
}

const names = (tools: readonly { name: string }[]) => tools.map((tool) => tool.name)
const refOf = (messageId: string) => messageReference({ platform: 'slack', channel: 'C1', messageId })
const at = { agentName: 'bot-a', platform: 'Slack', channelId: 'C1', peers: [] }

describe('the coordinator’s Handbook text and tools', () => {
  const offered = [...KNOWLEDGE_TOOLS, HANDBOOK_FIND_KNOWLEDGE_TOOL, HANDBOOK_SUGGEST_KNOWLEDGE_TOOL]

  it('names nothing of the Handbook and keeps no knowledge tool with the switch off', () => {
    expect(coordinatorPrompt(at)).not.toMatch(/handbook|Knowledge|for the organization/i)
    expect(coordinatorSessionTools([...KNOWLEDGE_TOOLS, HANDBOOK_SUGGEST_KNOWLEDGE_TOOL])).toEqual(
      coordinatorSessionTools([])
    )
  })

  it.each<[CoordinatorHandbook, string[]]>([
    ['read', ['findKnowledge']],
    ['write', ['findKnowledge', 'suggestKnowledge']]
  ])('with it on to %s, offers exactly its tools and names each in the prompt', (handbook, expected) => {
    const added = coordinatorSessionTools(offered.slice(-2), handbook).slice(coordinatorSessionTools([]).length)
    expect(names(added)).toEqual(expected)
    const prompt = coordinatorPrompt({ ...at, handbook })
    expect(prompt).toContain('# The organization handbook')
    expect(prompt).toContain("only when a tool's answer said so")
    // A console person reads text as it is written, and an announcement before a handoff leaves the marker showing.
    expect(prompt).toContain('Call these tools without announcing it first')
    for (const name of ['findKnowledge', 'suggestKnowledge'])
      expect(prompt.includes(name)).toBe(expected.includes(name))
    expect(coordinatorToolNames(handbook)).toEqual([...coordinatorToolNames(), ...expected])
    // Everything else it is told stays word for word.
    const section = prompt.slice(prompt.indexOf('# The organization handbook'), prompt.indexOf('# Rules'))
    const listed = expected.map((name) => `${name}, `).join('')
    expect(prompt.replace(section, '').replace(`stopTask, ${listed}recall`, 'stopTask, recall')).toBe(
      coordinatorPrompt(at)
    )
  })

  it('has a statement name the message it rests on', () => {
    const tool = coordinatorSessionTools([HANDBOOK_SUGGEST_KNOWLEDGE_TOOL], 'write').at(-1)!
    expect(tool.description).toBe(HANDBOOK_SUGGEST_KNOWLEDGE_TOOL.description)
    expect(tool.inputSchema).toMatchObject({ required: ['text', 'topic', 'messageId'] })
  })
})

describe('a coordinator in a running daemon', () => {
  it('gets no Handbook block, tool or request with the switches off', async () => {
    const { daemon, calls, prompts, ctx, call, post, settled } = await boot({ handbook: false, handbookWrite: false })
    try {
      await post('1720000000.000100', 'U0ALICE', 'good morning')
      await settled(1)
      expect(names(ctx().tools)).not.toContain('findKnowledge')
      expect(names(ctx().tools)).not.toContain('suggestKnowledge')
      expect(prompts[0]).not.toMatch(/handbook/i)
      await expect(call('suggestKnowledge', STATEMENT)).rejects.toThrow('not available to the coordinator')
      expect(calls.handbookMap).not.toHaveBeenCalled()
    } finally {
      await daemon.stop()
    }
  })

  it('reads with the read switch alone, and states nothing', async () => {
    const { daemon, calls, prompts, ctx, call, post, settled } = await boot({ handbook: true, handbookWrite: false })
    try {
      await post('1720000000.000100', 'U0ALICE', 'who approves a refund?')
      await settled(1)
      expect(prompts[0]).toContain(MAP)
      expect(ctx().tools).toContain(HANDBOOK_FIND_KNOWLEDGE_TOOL)
      expect(await call('findKnowledge', { query: 'refund' })).toMatchObject({ lines: [], items: [] })
      expect(calls.handbookSearch).toHaveBeenCalledWith(expect.objectContaining({ audience: 'members' }))
      await expect(call('suggestKnowledge', STATEMENT)).rejects.toThrow('not available to the coordinator')
    } finally {
      await daemon.stop()
    }
  })

  it('rests a statement on the message the call names, in a batch of several people’s', async () => {
    const first = '1720000000.000100'
    const [second, third, reply] = ['1720000001.000100', '1720000002.000100', '1720000003.000100']
    let release!: () => void
    const held = new Promise<void>((resolve) => (release = resolve))
    const answers: unknown[] = []
    const booted = await boot({ handbook: true, handbookWrite: true }, async (n) => {
      if (n === 1) return await held
      const state = (messageId?: string) =>
        booted
          .call('suggestKnowledge', { ...STATEMENT, ...(messageId ? { messageId } : {}) })
          .catch((err: Error) => err.message)
      for (const id of [`msg-${third}`, `msg-${reply}`, undefined, `msg-${first}`]) answers.push(await state(id))
    })
    const { daemon, d, observed, prompts, post, settled } = booted
    try {
      await post(first, 'U0ALICE', 'good morning')
      await vi.waitFor(() => expect(prompts).toHaveLength(1), WAIT)
      expect(prompts[0]).toContain(MAP)
      await post(second, 'U0ALICE', 'lunch?')
      await post(third, 'U0BOB', 'record for the whole company: refunds above 500 dollars need finance approval')
      await post(reply, 'U0CAROL', 'and record this one too', '1719990000.000100')
      release()
      await settled(2)
      expect(prompts[1]).toContain(`id="msg-${third}" from="U0BOB"`)
      expect(answers).toEqual([
        HANDBOOK_STATEMENT_ANSWERS.effective,
        HANDBOOK_STATEMENT_ANSWERS.effective,
        expect.stringContaining('needs messageId'),
        expect.stringContaining('is not a channel message delivered in this turn')
      ])
      const sessionId = await d.store.outwardSessionIdFor(d.sessionKeyOf(booted.ctx()), AGENT)
      expect(observed.map((req) => req.turn)).toEqual(
        [third, reply].map((ts) => ({ sessionId, starter: 'person', place: 'members', messageRef: refOf(ts!) }))
      )
    } finally {
      release()
      await daemon.stop()
    }
  })

  it('gets no block and records nothing where outsiders are', async () => {
    const ts = '1720000000.000100'
    let answer: unknown
    const booted = await boot(
      { handbook: true, handbookWrite: true },
      async () => {
        answer = await booted
          .call('suggestKnowledge', { ...STATEMENT, messageId: `msg-${ts}` })
          .catch((err: Error) => err.message)
      },
      { layer: 'place', external: true }
    )
    const { daemon, calls, prompts, post, settled } = booted
    try {
      await post(ts, 'U0ALICE', 'record for the whole company: refunds above 500 dollars need finance approval')
      await settled(1)
      expect(prompts[0]).not.toContain(MAP)
      expect(answer).toBe(HANDBOOK_STATEMENT_REFUSALS.external)
      expect(calls.handbookObserve).not.toHaveBeenCalled()
    } finally {
      await daemon.stop()
    }
  })
})
