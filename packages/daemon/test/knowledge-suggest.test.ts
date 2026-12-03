// suggestKnowledge (organization-knowledge.md §16.1): which turns may suggest, the cap, and the suggestion staged and synced like a Dream candidate.
import { createHash } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  KNOWLEDGE_SUGGEST_FEATURE,
  ORGANIZATION_KNOWLEDGE_FEATURE,
  OrganizationSuggestionsSyncReq,
  type IntegrationChannel,
  type OrganizationSuggestionInfo
} from '@agentconnect.md/protocol'
import { Daemon } from '../src/daemon.js'
import { executeTool, type OpsDeps, type SessionContext } from '../src/mcp/ops.js'
import {
  MAX_PENDING_KNOWLEDGE_SUGGESTIONS,
  SUGGEST_KNOWLEDGE_ANSWERS,
  SUGGEST_KNOWLEDGE_REFUSALS,
  type KnowledgeSuggestionInput
} from '../src/mcp/ops/knowledge.js'
import { SUGGEST_KNOWLEDGE_TOOL, KNOWLEDGE_TOOLS, toolsForIntegrations } from '../src/mcp/tools.js'
import { checkTools } from '../src/assistant/follow-up-checks.js'
import { researchTools } from '../src/assistant/research.js'
import { createDreamReader } from '../src/cp/dream-reader.js'
import type { DreamRunner } from '../src/dream/runner.js'
import { sessionKey, type LocalStore } from '../src/store/local-store.js'
import { appendCoordinate } from '../src/session/append-coordinate.js'
import { checkCoordinate } from '../src/session/subsession-coordinate.js'
import { openTestStore } from './store-support.js'
import { fakeSlackAppFactory } from './fakes/slack-app.js'

const AGENT = '0a0a0a0a-0000-4000-8000-000000000001'
const OTHER_AGENT = '0a0a0a0a-0000-4000-8000-000000000002'
const UNSERVED_AGENT = '0a0a0a0a-0000-4000-8000-000000000003'
const THREAD = appendCoordinate(1)
const TENANT = 'T-EXAMPLE'
const ORG = 'org-example'

interface Place {
  platform?: string
  channel?: string
  conversationKind?: 'dm' | 'channel' | 'group_dm'
  snapshot?: Partial<IntegrationChannel>
  external?: boolean
  thread?: string
}

const stores: LocalStore[] = []
afterEach(async () => {
  for (const store of stores.splice(0)) await store.close()
})

async function world(place: Place) {
  const daemon: any = new Daemon({ slackAppFactory: fakeSlackAppFactory(), sandboxMechanism: null })
  const platform = place.platform ?? 'slack'
  const channel = place.channel ?? 'C1'
  const thread = place.thread ?? THREAD
  const key = sessionKey(platform, channel, thread, AGENT)
  const row = {
    key,
    agentId: AGENT,
    platform,
    channel,
    thread,
    updatedAt: 1,
    conversationKind: place.conversationKind ?? (platform === 'webchat' ? null : 'channel'),
    triggeredBy: null
  }
  const store = await openTestStore()
  stores.push(store)
  daemon.store = {
    getSession: vi.fn(async (k: string) => (k === key ? row : undefined)),
    listSessions: vi.fn(async () => [row]),
    ensureOutwardSessionId: vi.fn(async () => 'session-outward-1'),
    knowledgeSuggestions: store.knowledgeSuggestions
  }
  daemon.agents.set(AGENT, {
    id: AGENT,
    memory: { provider: 'managed', home: 'daemon' },
    integrations: [
      { id: 'int-1', platform: 'slack', ...(place.external ? { core: { externalChannels: [channel] } } : {}) },
      { id: 'int-2', platform: 'telegram' }
    ]
  })
  if (place.snapshot)
    daemon.channelSnapshots.set('int-1', { channels: [{ id: channel, ...place.snapshot }], authoritative: true })
  daemon.tenantScopeForIntegration = async () => TENANT
  daemon.linkedConsoleUser = async () => undefined
  // A schedule edited by a console user reads as them; one that records nobody reads as no one.
  daemon.cpCrons = { askerOf: (cronId: string) => (cronId === 'with-person' ? 'user-1' : undefined) }
  const sync = vi.fn(async (_req: OrganizationSuggestionsSyncReq, _orgId?: string) => ({ decisions: [] as unknown[] }))
  daemon.cpClient = {
    supportsServerFeature: (feature: string) =>
      feature === ORGANIZATION_KNOWLEDGE_FEATURE || feature === KNOWLEDGE_SUGGEST_FEATURE,
    organizationScope: () => 'frame',
    syncOrganizationSuggestions: sync
  }
  daemon.cpAgents = { orgForAgent: () => ORG, organizationIds: () => [ORG] }
  const review = vi.fn(async () => ({ ok: true }))
  daemon.dreamRunnerInstance = { organizationSuggestionInventory: async () => [], organizationSuggestionReview: review }
  const ctx = {
    agentId: AGENT,
    platform,
    channel,
    thread,
    deliveryThread: thread,
    isDm: row.conversationKind === 'dm',
    integrationId: 'int-1',
    tools: []
  } as unknown as SessionContext
  const turn = (msg: unknown, folded: unknown[] = []) =>
    daemon.activeGateEntries.set(key, { msg, integrationId: 'int-1', foldedMessages: folded.map((m) => ({ msg: m })) })
  const refusal = (): Promise<string | undefined> => daemon.knowledgeSuggestionRefusal(ctx)
  const suggest = (input: Partial<KnowledgeSuggestionInput> = {}) =>
    daemon.suggestKnowledge(ctx, { title: 'Release process', content: '# Release\nCut from main.', tags: [], ...input })
  return { daemon, store, ctx, turn, refusal, suggest, sync, review }
}

const PUBLIC = { isPrivate: false, externalReason: null }
const TYPED = { source: 'user', platform: 'slack', sender: { id: 'U1', isBot: false }, isDm: false }
const GUEST = { ...TYPED, sender: { id: 'U-GUEST', isBot: false } }
const scheduled = (cronId: string, headless = false) => ({
  source: 'cron',
  platform: 'slack',
  sender: { id: `cron:${cronId}`, isBot: false },
  cronRun: { cronId, firedAt: '2026-12-02T00:00:00.000Z' },
  isDm: false,
  ...(headless ? { headless: true } : {})
})
/** A suggestion staged as an earlier turn left it, with no sync in flight. */
async function staged(store: LocalStore, agentId = AGENT): Promise<OrganizationSuggestionInfo> {
  const info: OrganizationSuggestionInfo = {
    candidateId: '6e6e6e6e-0000-4000-8000-000000000001',
    kind: 'knowledge',
    operation: 'create',
    title: 'Staged earlier',
    digest: `sha256:${createHash('sha256').update('x').digest('hex')}`,
    contentBytes: 1,
    state: 'proposed',
    sessionIds: ['session-outward-1'],
    createdAt: '2026-12-02T00:00:00.000Z'
  }
  await store.knowledgeSuggestions.stage(agentId, 'session-outward-1', info, { kind: 'knowledge', content: 'x' }, 50)
  return info
}

const NOBODY_ROUNDS = {
  'a schedule that records nobody': scheduled('nobody'),
  "a hook's run": { source: 'hook', platform: 'hook', sender: { id: 'hook-1', isBot: false }, isDm: false },
  "a task's report round": { source: 'agent', sender: { id: AGENT, isBot: true }, parentReport: true, isDm: false },
  "another agent's message": { source: 'agent', sender: { id: OTHER_AGENT, isBot: true }, isDm: false }
}

describe('which turns may suggest (§16.1)', () => {
  it('a public channel confirmed internal: yes', async () => {
    const w = await world({ snapshot: PUBLIC })
    w.turn(TYPED)
    expect(await w.refusal()).toBeUndefined()
  })

  it.each<[string, Place, unknown]>([
    ['a 1:1 DM', { channel: 'D1', conversationKind: 'dm' }, TYPED],
    ['a webchat conversation', { platform: 'webchat', channel: 'web-1' }, { ...TYPED, platform: 'webchat' }],
    ['a private channel', { snapshot: { isPrivate: true } }, TYPED],
    ['a group DM', { channel: 'G1', conversationKind: 'group_dm' }, TYPED],
    [
      'a group the platform cannot confirm',
      { platform: 'telegram', channel: '-100' },
      { ...TYPED, platform: 'telegram' }
    ]
  ])('%s: only on a turn a person started', async (_, place, typed) => {
    const w = await world(place)
    w.turn(typed)
    expect(await w.refusal()).toBeUndefined()
    // A follow-up that came back reads as its person, but no person started this round.
    w.turn({
      ...scheduled('x'),
      source: 'agent',
      cronRun: undefined,
      followUpWake: { askers: { people: [{ kind: 'console', userId: 'user-1' }], nobody: false } }
    })
    expect(await w.refusal()).toBe(SUGGEST_KNOWLEDGE_REFUSALS.person)
  })

  it.each<[string, Place]>([
    ['a Slack Connect channel', { snapshot: { isPrivate: false, externalReason: 'externallyShared' } }],
    ['a public channel with a known guest', { snapshot: PUBLIC, external: true }],
    ['a group DM with a known guest', { channel: 'G1', conversationKind: 'group_dm', external: true }]
  ])('%s: never, whoever started the turn', async (_, place) => {
    const w = await world(place)
    for (const msg of [TYPED, GUEST, scheduled('with-person')]) {
      w.turn(msg)
      expect(await w.refusal()).toBe(SUGGEST_KNOWLEDGE_REFUSALS.external)
    }
  })

  it('a scheduled run that reads as a person: yes, where a shared-layer write would be refused', async () => {
    const narrow = await world({ snapshot: { isPrivate: true } })
    narrow.turn(scheduled('with-person'))
    expect(await narrow.refusal()).toBeUndefined()
    const headless = await world({ channel: 'cron:with-person' })
    headless.turn(scheduled('with-person', true))
    expect(await headless.refusal()).toBeUndefined()
  })

  it.each(Object.entries(NOBODY_ROUNDS))('%s: no, even in an internal public channel', async (_, msg) => {
    const w = await world({ snapshot: PUBLIC })
    w.turn(msg)
    expect(await w.refusal()).toBe(SUGGEST_KNOWLEDGE_REFUSALS.nobody)
  })

  it("a follow-up's check: no, and its tool set never carries the tool", async () => {
    const w = await world({ snapshot: PUBLIC, thread: checkCoordinate('delivery-1') })
    w.turn(TYPED)
    expect(await w.refusal()).toBe(SUGGEST_KNOWLEDGE_REFUSALS.check)
    const offered = [...KNOWLEDGE_TOOLS, SUGGEST_KNOWLEDGE_TOOL]
    expect(checkTools(offered).map((t) => t.name)).not.toContain('suggestKnowledge')
    expect(researchTools(offered).map((t) => t.name)).not.toContain('suggestKnowledge')
  })

  it('a refused call says why and stages nothing', async () => {
    const w = await world({ snapshot: PUBLIC })
    w.turn(NOBODY_ROUNDS["a hook's run"])
    await expect(w.suggest()).rejects.toThrow(SUGGEST_KNOWLEDGE_REFUSALS.nobody)
    expect(await w.store.knowledgeSuggestions.inventory([AGENT])).toEqual([])
  })
})

describe('the tool is offered toward a Control Plane that indexes it', () => {
  it('rides with organization knowledge only when asked for', () => {
    const names = (opts: Parameters<typeof toolsForIntegrations>[1]) =>
      toolsForIntegrations([], opts).map((t) => t.name)
    expect(names({ organizationKnowledge: true })).not.toContain('suggestKnowledge')
    expect(names({ suggestKnowledge: true })).not.toContain('suggestKnowledge')
    expect(names({ organizationKnowledge: true, suggestKnowledge: true })).toContain('suggestKnowledge')
  })

  it('keeps its description compact', () => {
    expect(SUGGEST_KNOWLEDGE_TOOL.description.length).toBeLessThanOrEqual(450)
    expect(SUGGEST_KNOWLEDGE_TOOL.description).toContain('asked to share')
  })

  it('parses a revision only with both id and revision', async () => {
    const deps = { suggestKnowledge: vi.fn(async () => ({ status: 'pending_review', message: 'ok' })) }
    const ctx = { agentId: AGENT, thread: THREAD, tools: [] } as unknown as SessionContext
    const call = (args: Record<string, unknown>) =>
      executeTool(ctx, 'suggestKnowledge', args, deps as unknown as OpsDeps)
    await expect(call({ title: 'T', content: 'x', id: '7c1e0000-0000-4000-8000-000000000001' })).rejects.toThrow(
      'both id and revision'
    )
    await call({
      title: ' T ',
      content: 'x',
      tags: ['a', ' a ', 'b'],
      id: '7c1e0000-0000-4000-8000-000000000001',
      revision: 3
    })
    expect(deps.suggestKnowledge).toHaveBeenLastCalledWith(ctx, {
      title: 'T',
      content: 'x',
      tags: ['a', 'b'],
      target: { id: '7c1e0000-0000-4000-8000-000000000001', revision: 3 }
    })
  })
})

describe('staging and sync (§16.1, §7.2)', () => {
  it('stages the body, answers at once, and syncs under (sourceAgentId, sessionId, candidateId)', async () => {
    const w = await world({ snapshot: PUBLIC })
    w.turn(TYPED)
    expect(await w.suggest({ summary: 'How we release', tags: ['release'] })).toEqual({
      status: 'pending_review',
      message: expect.any(String)
    })
    await vi.waitFor(() => expect(w.sync).toHaveBeenCalled())
    const [req, orgId] = w.sync.mock.calls.at(-1)!
    expect(orgId).toBe(ORG)
    // The frame the daemon sends parses against the wire contract.
    const [item] = OrganizationSuggestionsSyncReq.parse(req).suggestions
    expect(item).toMatchObject({
      source: 'agent',
      sourceAgentId: AGENT,
      dreamId: 'session-outward-1',
      sessionIds: ['session-outward-1'],
      kind: 'knowledge',
      operation: 'create',
      title: 'Release process',
      summary: 'How we release',
      tags: ['release'],
      state: 'proposed',
      digest: `sha256:${createHash('sha256').update('# Release\nCut from main.').digest('hex')}`
    })

    // The Control Plane reads the body back through the same seam a Dream candidate's goes through.
    const runner = { organizationSuggestionRead: vi.fn(), organizationSuggestionReview: vi.fn() }
    const reader = createDreamReader(runner as unknown as DreamRunner, w.store.knowledgeSuggestions)
    const chunk = await reader.organizationSuggestionRead({
      sourceAgentId: AGENT,
      dreamId: 'session-outward-1',
      candidateId: item!.candidateId,
      source: 'agent',
      kind: 'knowledge',
      offset: 0,
      limit: 131_072
    })
    expect(runner.organizationSuggestionRead).not.toHaveBeenCalled()
    expect(chunk).toMatchObject({ exists: true, digest: item!.digest, truncated: false })
    expect(JSON.parse(Buffer.from(chunk.data, 'base64').toString('utf8'))).toEqual({
      kind: 'knowledge',
      content: '# Release\nCut from main.',
      summary: 'How we release',
      tags: ['release']
    })

    // The owner's decision lands and nothing of it stays here.
    await reader.organizationSuggestionReview({
      sourceAgentId: AGENT,
      dreamId: 'session-outward-1',
      candidateId: item!.candidateId,
      source: 'agent',
      state: 'accepted'
    })
    expect(runner.organizationSuggestionReview).not.toHaveBeenCalled()
    expect(await w.store.knowledgeSuggestions.inventory([AGENT])).toEqual([])
  })

  it("says whether the suggestion waits for review or is published without one, by the agent's switch (§16.2)", async () => {
    const w = await world({ snapshot: PUBLIC })
    w.turn(TYPED)
    await expect(w.suggest({ title: 'Reviewed' })).resolves.toEqual(SUGGEST_KNOWLEDGE_ANSWERS.review)
    w.daemon.agents.set(AGENT, { ...w.daemon.agents.get(AGENT), autoPublishKnowledge: true })
    await expect(w.suggest({ title: 'Published' })).resolves.toEqual({
      status: 'publishing_without_review',
      message: expect.stringContaining('without review')
    })
    // Either way it is staged and indexed the same: the Control Plane decides what is published.
    expect(await w.store.knowledgeSuggestions.inventory([AGENT])).toHaveLength(2)
  })

  it('suggests a revision of an existing entry against the id and revision it names', async () => {
    const w = await world({ channel: 'D1', conversationKind: 'dm' })
    w.turn(TYPED)
    await w.suggest({ target: { id: '7c1e0000-0000-4000-8000-000000000001', revision: 3 } })
    const [item] = await w.store.knowledgeSuggestions.inventory([AGENT])
    expect(item).toMatchObject({
      operation: 'update',
      targetId: '7c1e0000-0000-4000-8000-000000000001',
      targetRevision: 3
    })
  })

  it('refuses past 50 pending suggestions of its own, and takes more once one is decided', async () => {
    const w = await world({ snapshot: PUBLIC })
    w.turn(TYPED)
    for (let i = 0; i < MAX_PENDING_KNOWLEDGE_SUGGESTIONS; i += 1) await w.suggest({ title: `Entry ${i}` })
    await expect(w.suggest({ title: 'One too many' })).rejects.toThrow(SUGGEST_KNOWLEDGE_REFUSALS.cap)
    const pending = await w.store.knowledgeSuggestions.inventory([AGENT])
    expect(pending).toHaveLength(MAX_PENDING_KNOWLEDGE_SUGGESTIONS)
    // Another agent's suggestions are its own count.
    await w.store.knowledgeSuggestions.stage(
      OTHER_AGENT,
      'session-2',
      pending[0]!,
      { kind: 'knowledge', content: 'x' },
      50
    )
    await w.store.knowledgeSuggestions.settle(AGENT, pending[0]!.dreamId, pending[0]!.candidateId)
    await expect(w.suggest({ title: 'Room again' })).resolves.toMatchObject({ status: 'pending_review' })
  })

  it("applies a decision for an agent's suggestion from the sync, and a Dream's to the runner", async () => {
    const w = await world({ snapshot: PUBLIC })
    await staged(w.store)
    const [item] = await w.store.knowledgeSuggestions.inventory([AGENT])
    const dream = { sourceAgentId: AGENT, dreamId: 'dream-1', candidateId: '5d5d5d5d-0000-4000-8000-000000000001' }
    w.sync.mockResolvedValue({
      decisions: [
        {
          sourceAgentId: AGENT,
          dreamId: item!.dreamId,
          candidateId: item!.candidateId,
          source: 'agent',
          state: 'rejected'
        },
        { ...dream, state: 'accepted' }
      ]
    })
    await w.daemon.syncOrganizationSuggestions()
    expect(await w.store.knowledgeSuggestions.inventory([AGENT])).toEqual([])
    expect(w.review).toHaveBeenCalledTimes(1)
    expect(w.review).toHaveBeenCalledWith({ ...dream, state: 'accepted' })
  })

  it("a tool call syncs only its own agent's suggestions; a full sync only the agents this member serves", async () => {
    const w = await world({ snapshot: PUBLIC })
    w.daemon.agents.set(OTHER_AGENT, { id: OTHER_AGENT, integrations: [] })
    w.daemon.agents.set(UNSERVED_AGENT, { id: UNSERVED_AGENT, integrations: [] })
    w.daemon.servesAgent = (agentId: string) => agentId !== UNSERVED_AGENT
    for (const agentId of [OTHER_AGENT, UNSERVED_AGENT]) await staged(w.store, agentId)
    w.turn(TYPED)
    await w.suggest()
    await vi.waitFor(() => expect(w.sync).toHaveBeenCalled())
    const sent = () => w.sync.mock.calls.flatMap(([req]) => req.suggestions.map((s) => s.sourceAgentId))
    expect(sent()).toEqual([AGENT])

    w.sync.mockClear()
    await w.daemon.syncOrganizationSuggestions()
    expect(sent().sort()).toEqual([AGENT, OTHER_AGENT].sort())
  })

  it('sends no agent-written suggestion toward a Control Plane that does not index them', async () => {
    const w = await world({ snapshot: PUBLIC })
    await staged(w.store)
    w.daemon.cpClient.supportsServerFeature = (feature: string) => feature === ORGANIZATION_KNOWLEDGE_FEATURE
    await w.daemon.syncOrganizationSuggestions()
    expect(w.sync.mock.calls.flatMap(([req]) => req.suggestions)).toEqual([])
  })
})
