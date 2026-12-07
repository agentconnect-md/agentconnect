// organization-knowledge.md §16.3: a suggestion marked at its first insert is published after the sync that carries it, with no reviewer.
import { createHash, randomUUID } from 'node:crypto'
import { describe, it, expect, vi } from 'vitest'
import {
  KNOWLEDGE_SUGGEST_FEATURE,
  ORGANIZATION_KNOWLEDGE_FEATURE,
  ORGANIZATION_SUGGESTION_REVIEW_FEATURE,
  type OrganizationSuggestionContentBody
} from '@agentconnect.md/protocol'
import { prisma } from '../setup.db.js'
import { buildWsHarness } from '../fakes/build-ws.js'
import { seedDaemon } from '../fixtures/seed.js'
import { DEFAULT_ORG_ID } from '../../prisma/seed.js'
import { AgentId, OrgId } from '../../src/domain/ids.js'
import { PgAgentRepo } from '../../src/persistence/repositories/agent.repo.js'
import { PgOrganizationKnowledgeRepo } from '../../src/persistence/repositories/organization-knowledge.repo.js'
import { AUTO_PUBLISH_DAILY_LIMIT, KnowledgeAutoPublisher } from '../../src/organization-knowledge/auto-publish.js'
import { organizationSuggestionSnapshotToken } from '../../src/organization-knowledge/suggestion-snapshot.js'

const DAEMON = 'd1111111-1111-4111-8111-111111111111'
const ORG = OrgId(DEFAULT_ORG_ID)
const sha = (text: string) => `sha256:${createHash('sha256').update(text).digest('hex')}`

type SyncItem = Parameters<PgOrganizationKnowledgeRepo['syncSuggestions']>[2][number]

/** An agent placed on this member, with its switch as given. */
async function seedAgent(autoPublishKnowledge: boolean): Promise<string> {
  if (!(await prisma.daemon.findUnique({ where: { id: DAEMON } }))) await seedDaemon(prisma, DAEMON)
  const id = randomUUID()
  await prisma.agent.create({
    data: {
      id,
      orgId: DEFAULT_ORG_ID,
      name: `writer-${id.slice(0, 8)}`,
      runtime: 'claude',
      daemonId: DAEMON,
      autoPublishKnowledge
    }
  })
  return id
}

interface Staged {
  item: Record<string, unknown> & { candidateId: string; dreamId: string; sourceAgentId: string }
  body: Extract<OrganizationSuggestionContentBody, { kind: 'knowledge' }>
}

/** A knowledge suggestion an agent wrote, as the daemon indexes it and holds its body. */
function written(
  sourceAgentId: string,
  content: string,
  over: Partial<{ title: string; targetId: string; targetRevision: number; source: 'agent' | 'dream' }> = {}
): Staged {
  const source = over.source ?? 'agent'
  return {
    item: {
      sourceAgentId,
      dreamId: source === 'agent' ? 'session-outward-1' : 'dream-1',
      candidateId: randomUUID(),
      kind: 'knowledge',
      ...(over.targetId
        ? { operation: 'update', targetId: over.targetId, targetRevision: over.targetRevision }
        : { operation: 'create' }),
      title: over.title ?? 'Escalation path',
      digest: sha(content),
      contentBytes: Buffer.byteLength(content),
      state: 'proposed',
      sessionIds: ['session-outward-1'],
      createdAt: '2026-12-01T00:00:00.000Z',
      ...(source === 'agent' ? { source: 'agent' } : {})
    },
    body: { kind: 'knowledge', content }
  }
}

/** A member serving the agents, answering body reads from `bodies` and acknowledging decisions. */
async function member(h: ReturnType<typeof buildWsHarness>, bodies: Map<string, OrganizationSuggestionContentBody>) {
  const { stub } = h.connect()
  const token = await h.mintToken(DAEMON, { approved: true })
  stub.inject('auth', { apiKey: token, daemonId: DAEMON, agentVersion: '1.4.0' })
  await stub.expectFrame('auth/ok')
  stub.inject('register', {
    host: 'member-1',
    capabilities: {
      platforms: [],
      runtimes: ['claude'],
      acp: true,
      features: [ORGANIZATION_KNOWLEDGE_FEATURE, ORGANIZATION_SUGGESTION_REVIEW_FEATURE, KNOWLEDGE_SUGGEST_FEATURE]
    },
    maxAgents: 8,
    localState: { assignments: [], crons: [], leases: [], agents: [], integrations: [], stagedAgents: [] }
  })
  await stub.expectFrame('register/ok')
  stub.respondTo('knowledge/suggestion/read', (req) => {
    const ask = req.payload as { sourceAgentId: string; dreamId: string; candidateId: string }
    const body = bodies.get(ask.candidateId)
    const raw = body ? Buffer.from(JSON.stringify(body)) : Buffer.alloc(0)
    return {
      type: 'knowledge/suggestion/content',
      orgId: DEFAULT_ORG_ID,
      payload: {
        sourceAgentId: ask.sourceAgentId,
        dreamId: ask.dreamId,
        candidateId: ask.candidateId,
        digest: body ? sha(body.kind === 'knowledge' ? body.content : '') : sha(''),
        exists: body !== undefined,
        size: raw.byteLength,
        offset: 0,
        nextOffset: raw.byteLength,
        data: raw.toString('base64'),
        truncated: false
      }
    }
  })
  stub.respondTo('knowledge/suggestion/review', () => ({ type: 'ack', orgId: DEFAULT_ORG_ID, payload: { ok: true } }))
  return stub
}

async function sync(stub: Awaited<ReturnType<typeof member>>, staged: Staged[]) {
  stub.inject('knowledge/suggestions/sync', { suggestions: staged.map((s) => s.item) }, { orgId: DEFAULT_ORG_ID })
  await stub.settled()
}

const rowOf = (s: Staged) =>
  prisma.organizationSuggestion.findUniqueOrThrow({
    where: {
      sourceAgentId_dreamId_candidateId: {
        sourceAgentId: s.item.sourceAgentId,
        dreamId: s.item.dreamId,
        candidateId: s.item.candidateId
      }
    }
  })

/** Wait until the publisher has finished with a row: accepted, or every read for it answered. */
async function published(s: Staged) {
  await vi.waitFor(async () => expect((await rowOf(s)).state).toBe('accepted'))
  return rowOf(s)
}

describe('the mark, decided once at first insert (§16.3)', () => {
  it('marks a knowledge suggestion of an agent whose switch is on, and never one inserted while it was off', async () => {
    const h = buildWsHarness(prisma)
    const on = await seedAgent(true)
    const off = await seedAgent(false)
    const stub = await member(h, new Map())
    const a = written(on, '# On')
    const b = written(off, '# Off')
    await sync(stub, [a, b])
    expect((await rowOf(a)).autoPublish).toBe(true)
    expect((await rowOf(b)).autoPublish).toBe(false)

    // Flipping either switch afterwards changes neither mark: a replayed inventory does not decide again.
    await prisma.agent.update({ where: { id: off }, data: { autoPublishKnowledge: true } })
    await prisma.agent.update({ where: { id: on }, data: { autoPublishKnowledge: false } })
    await sync(stub, [a, b])
    expect((await rowOf(a)).autoPublish).toBe(true)
    expect((await rowOf(b)).autoPublish).toBe(false)
  })

  it('does not publish the backlog an owner was reviewing when the switch is turned on', async () => {
    const h = buildWsHarness(prisma)
    const agent = await seedAgent(false)
    const backlog = written(agent, '# Waiting for review')
    const stub = await member(h, new Map([[backlog.item.candidateId, backlog.body]]))
    await sync(stub, [backlog])
    await prisma.agent.update({ where: { id: agent }, data: { autoPublishKnowledge: true } })
    await sync(stub, [backlog])
    expect(await rowOf(backlog)).toMatchObject({ state: 'pending', autoPublish: false })
    expect(stub.sent.some((f) => f.type === 'knowledge/suggestion/read')).toBe(false)
  })
})

describe('acceptance without a reviewer (§16.3)', () => {
  it('publishes a create to this agent alone, records no reviewer, and tells the daemon', async () => {
    const h = buildWsHarness(prisma)
    const agent = await seedAgent(true)
    const s = written(agent, '# Escalations\nPage the on-call.')
    const stub = await member(h, new Map([[s.item.candidateId, s.body]]))
    await sync(stub, [s])

    const row = await published(s)
    expect(row).toMatchObject({ autoPublish: true, reviewedByUserId: null, acceptedArtifactRevision: 1 })
    const entry = await prisma.organizationKnowledge.findUniqueOrThrow({
      where: { id: row.acceptedArtifactId! },
      include: { revisions: true }
    })
    expect(entry).toMatchObject({ visibility: 'selected', readers: [agent], kind: 'entry' })
    expect(entry.revisions).toMatchObject([
      { revision: 1, source: 'agent', sourceAgentId: agent, reviewedByUserId: null, content: s.body.content }
    ])
    await vi.waitFor(() =>
      expect(stub.lastSent('knowledge/suggestion/review')?.payload).toEqual({
        sourceAgentId: agent,
        dreamId: s.item.dreamId,
        candidateId: s.item.candidateId,
        source: 'agent',
        state: 'accepted'
      })
    )
    // The reads mark the revision as published without review.
    const repo = new PgOrganizationKnowledgeRepo(prisma)
    expect((await repo.getKnowledge(ORG, entry.id))?.autoPublished).toBe(true)
    expect((await repo.listKnowledgeRevisions(entry.id)).map((r) => r.autoPublished)).toEqual([true])
  })

  it("publishes its Dream's knowledge candidates too", async () => {
    const h = buildWsHarness(prisma)
    const agent = await seedAgent(true)
    const s = written(agent, '# From a Dream', { source: 'dream' })
    const stub = await member(h, new Map([[s.item.candidateId, s.body]]))
    await sync(stub, [s])
    const row = await published(s)
    expect(row.source).toBe('dream')
    const revision = await prisma.organizationKnowledgeRevision.findFirstOrThrow({
      where: { knowledgeId: row.acceptedArtifactId! }
    })
    expect(revision).toMatchObject({ source: 'dream', reviewedByUserId: null })
  })

  it('leaves the row pending when the body cannot be read or does not match, and tries again on the next sync', async () => {
    const h = buildWsHarness(prisma)
    const agent = await seedAgent(true)
    const missing = written(agent, '# Gone')
    const altered = written(agent, '# Indexed')
    const bodies = new Map<string, OrganizationSuggestionContentBody>([
      [altered.item.candidateId, { kind: 'knowledge', content: '# Something else' }]
    ])
    const stub = await member(h, bodies)
    await sync(stub, [missing, altered])
    await vi.waitFor(() =>
      expect(stub.sent.filter((f) => f.type === 'knowledge/suggestion/read').length).toBeGreaterThanOrEqual(2)
    )
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect((await rowOf(missing)).state).toBe('pending')
    expect((await rowOf(altered)).state).toBe('pending')
    expect(await prisma.organizationKnowledge.count()).toBe(0)

    // The next sync is the retry.
    bodies.set(missing.item.candidateId, missing.body)
    await sync(stub, [missing, altered])
    await published(missing)
    expect((await rowOf(altered)).state).toBe('pending')
  })

  it('gives what is still waiting to an owner when the switch is turned off, so turning it on again publishes none of it', async () => {
    const h = buildWsHarness(prisma)
    const agent = await seedAgent(true)
    const waiting = written(agent, '# Waiting on its body')
    const bodies = new Map<string, OrganizationSuggestionContentBody>()
    const stub = await member(h, bodies)
    await sync(stub, [waiting])
    await vi.waitFor(() => expect(stub.sent.some((f) => f.type === 'knowledge/suggestion/read')).toBe(true))
    expect(await rowOf(waiting)).toMatchObject({ state: 'pending', autoPublish: true })

    const agents = new PgAgentRepo(prisma)
    await agents.update(ORG, AgentId(agent), { autoPublishKnowledge: false })
    expect(await rowOf(waiting)).toMatchObject({ state: 'pending', autoPublish: false })
    await agents.update(ORG, AgentId(agent), { autoPublishKnowledge: true }, { mayTurnOnAutoPublishKnowledge: true })

    bodies.set(waiting.item.candidateId, waiting.body)
    const reads = stub.sent.filter((f) => f.type === 'knowledge/suggestion/read').length
    await sync(stub, [waiting])
    expect(stub.sent.filter((f) => f.type === 'knowledge/suggestion/read')).toHaveLength(reads)
    expect(await rowOf(waiting)).toMatchObject({ state: 'pending', autoPublish: false })
  })

  it('reads no body for an agent whose switch is off now, and leaves its marked rows for an owner', async () => {
    const h = buildWsHarness(prisma)
    const agent = await seedAgent(true)
    const s = written(agent, '# Marked')
    const stub = await member(h, new Map())
    await prisma.agent.update({ where: { id: agent }, data: { autoPublishKnowledge: false } })
    await sync(stub, [s])
    expect(await rowOf(s)).toMatchObject({ state: 'pending', autoPublish: false })

    // Marked while on, then switched off: the inventory's next answer skips it.
    await prisma.organizationSuggestion.update({ where: { id: (await rowOf(s)).id }, data: { autoPublish: true } })
    await sync(stub, [s])
    expect(stub.sent.some((f) => f.type === 'knowledge/suggestion/read')).toBe(false)
    expect((await rowOf(s)).state).toBe('pending')
  })
})

describe('the transaction that publishes (§16.3)', () => {
  const repo = () => new PgOrganizationKnowledgeRepo(prisma)
  const NOW = new Date('2026-12-02T12:00:00.000Z')
  const limit = { now: NOW, since: new Date(NOW.getTime() - 24 * 60 * 60 * 1000), max: AUTO_PUBLISH_DAILY_LIMIT }

  /** Index `s` straight through the repo, as a sync from this member would. */
  async function index(s: Staged) {
    const [row] = await repo().syncSuggestions(ORG, DAEMON, [s.item as unknown as SyncItem])
    return row!
  }

  async function publish(s: Staged) {
    const row = await index(s)
    const body = s.body as { content: string }
    return repo().publishKnowledgeSuggestion(
      ORG,
      row.id,
      { title: row.title, content: body.content, summary: row.summary, tags: row.tags },
      organizationSuggestionSnapshotToken(row),
      limit
    )
  }

  it('rechecks the switch and the snapshot inside it, and rejects nothing', async () => {
    const agent = await seedAgent(true)
    const moved = written(agent, '# Moved')
    const row = await index(moved)
    const result = await repo().publishKnowledgeSuggestion(
      ORG,
      row.id,
      { title: row.title, content: '# Moved', summary: null, tags: [] },
      `sha256:${'0'.repeat(64)}`,
      limit
    )
    expect(result.outcome).toBe('metadata_changed')

    await prisma.agent.update({ where: { id: agent }, data: { autoPublishKnowledge: false } })
    expect((await publish(written(agent, '# Off now'))).outcome).toBe('switch_off')
    expect(await prisma.organizationSuggestion.count({ where: { state: { not: 'pending' } } })).toBe(0)
  })

  it(`publishes at most ${AUTO_PUBLISH_DAILY_LIMIT} of one agent's suggestions in any 24 hours`, async () => {
    const agent = await seedAgent(true)
    const other = await seedAgent(true)
    const at = (hoursAgo: number) => new Date(NOW.getTime() - hoursAgo * 60 * 60 * 1000)
    await prisma.organizationSuggestion.createMany({
      data: Array.from({ length: AUTO_PUBLISH_DAILY_LIMIT }, (_, i) => ({
        orgId: DEFAULT_ORG_ID,
        sourceAgentId: agent,
        dreamId: 'session-old',
        candidateId: randomUUID(),
        source: 'agent' as const,
        autoPublish: true,
        kind: 'knowledge' as const,
        operation: 'create' as const,
        title: `Earlier ${i}`,
        digest: sha(`${i}`),
        contentBytes: 1,
        sessionIds: ['session-old'],
        state: 'accepted' as const,
        reviewedAt: at(i === 0 ? 25 : 1),
        acceptedArtifactId: randomUUID(),
        acceptedArtifactRevision: 1
      }))
    })
    // One of the fifty fell out of the window, so one more fits; then the limit holds.
    expect((await publish(written(agent, '# Fits'))).outcome).toBe('accepted')
    const over = await publish(written(agent, '# Over'))
    expect(over.outcome).toBe('daily_limit')
    expect(over.suggestion).toMatchObject({ state: 'pending', autoPublish: false })
    // Another agent's count is its own.
    expect((await publish(written(other, '# Other agent'))).outcome).toBe('accepted')

    // Past the limit a row waits for an owner for good: the window moving on publishes nothing held.
    const later = new Date(NOW.getTime() + 25 * 60 * 60 * 1000)
    const held = await repo().publishKnowledgeSuggestion(
      ORG,
      over.suggestion.id,
      { title: over.suggestion.title, content: '# Over', summary: null, tags: [] },
      organizationSuggestionSnapshotToken(over.suggestion),
      { now: later, since: NOW, max: AUTO_PUBLISH_DAILY_LIMIT }
    )
    expect(held).toMatchObject({ outcome: 'switch_off', suggestion: { state: 'pending' } })

    // The publisher skips the read once the agent is at its limit, and holds the row too.
    const read = vi.fn()
    const publisher = (now: Date) =>
      new KnowledgeAutoPublisher({
        repo: repo(),
        control: { organizationSuggestionRead: read, organizationSuggestionReview: vi.fn() },
        clock: { now: () => now.getTime() },
        log: { warn: () => undefined }
      })
    const also = await index(written(agent, '# Also over'))
    expect(await publisher(NOW).publish(ORG, DAEMON, also)).toBe('daily_limit')
    const after = (await repo().getSuggestion(ORG, also.id))!
    expect(after).toMatchObject({ state: 'pending', autoPublish: false })
    await publisher(later).afterSync(ORG, DAEMON, [after])
    expect(read).not.toHaveBeenCalled()
    expect((await repo().getSuggestion(ORG, also.id))?.state).toBe('pending')
  })

  it('updates only an entry this agent published without review, visible to it, that no person has revised since', async () => {
    const agent = await seedAgent(true)
    const other = await seedAgent(true)
    const created = await publish(written(agent, '# v1'))
    const entryId = created.suggestion.acceptedArtifactId!

    // Its own entry, every revision its own automatic one: the update lands and keeps the visibility.
    const update = await publish(written(agent, '# v2', { targetId: entryId, targetRevision: 1 }))
    expect(update.outcome).toBe('accepted')
    expect(await prisma.organizationKnowledge.findUniqueOrThrow({ where: { id: entryId } })).toMatchObject({
      currentRevision: 2,
      visibility: 'selected',
      readers: [agent]
    })

    // A stale update stays pending.
    expect((await publish(written(agent, '# stale', { targetId: entryId, targetRevision: 1 }))).outcome).toBe(
      'stale_target'
    )
    // Another agent's entry stays pending, even one it reads.
    await prisma.organizationKnowledge.update({ where: { id: entryId }, data: { readers: [agent, other] } })
    expect((await publish(written(other, '# theirs', { targetId: entryId, targetRevision: 2 }))).outcome).toBe(
      'not_automatic_target'
    )
    // Hidden from this agent, it stays pending too, and for an owner even once the agent reads the entry again.
    await prisma.organizationKnowledge.update({ where: { id: entryId }, data: { readers: [other] } })
    const hidden = await publish(written(agent, '# hidden', { targetId: entryId, targetRevision: 2 }))
    expect(hidden.outcome).toBe('not_automatic_target')
    expect(hidden.suggestion.autoPublish).toBe(false)
    await prisma.organizationKnowledge.update({ where: { id: entryId }, data: { readers: [agent] } })
    const retried = await repo().publishKnowledgeSuggestion(
      ORG,
      hidden.suggestion.id,
      { title: hidden.suggestion.title, content: '# hidden', summary: null, tags: [] },
      organizationSuggestionSnapshotToken(hidden.suggestion),
      limit
    )
    expect(retried).toMatchObject({ outcome: 'switch_off', suggestion: { state: 'pending' } })

    // A person's revision in between returns its later updates to review.
    const manual = await repo().updateKnowledge(
      ORG,
      entryId,
      2,
      { title: 'Escalation path', content: '# owner text' },
      { source: 'manual', createdByUserId: 'owner-1' }
    )
    expect(manual?.currentRevision).toBe(3)
    expect((await repo().getKnowledge(ORG, entryId))?.autoPublished).toBe(false)
    const after = await publish(written(agent, '# v4', { targetId: entryId, targetRevision: 3 }))
    expect(after.outcome).toBe('not_automatic_target')
    expect(after.suggestion.state).toBe('pending')
  })

  it('updates its own entry while it reads only chosen entries, and not once that entry is widened without being chosen', async () => {
    const agent = await seedAgent(true)
    await prisma.agent.update({ where: { id: agent }, data: { knowledgeScope: 'selected', knowledgeEntryIds: [] } })
    const created = await publish(written(agent, '# v1'))
    const entryId = created.suggestion.acceptedArtifactId!

    // Its own entry names it as a reader, so its narrowed scope still reads it.
    expect((await publish(written(agent, '# v2', { targetId: entryId, targetRevision: 1 }))).outcome).toBe('accepted')
    // Widened to every agent but not chosen, the agent no longer reads it, and its update waits for an owner.
    await prisma.organizationKnowledge.update({ where: { id: entryId }, data: { visibility: 'all', readers: [] } })
    expect((await publish(written(agent, '# v3', { targetId: entryId, targetRevision: 2 }))).outcome).toBe(
      'not_automatic_target'
    )
  })

  it("reads an owner's own acceptance of a marked suggestion as reviewed, so later updates wait for review", async () => {
    const agent = await seedAgent(true)
    const s = written(agent, '# reviewed')
    const row = await index(s)
    expect(row.autoPublish).toBe(true)
    const accepted = await repo().acceptKnowledgeSuggestion(
      ORG,
      row.id,
      { title: row.title, content: '# reviewed', summary: null, tags: [] },
      organizationSuggestionSnapshotToken(row),
      'owner-1'
    )
    expect(accepted.suggestion).toMatchObject({ state: 'accepted', autoPublish: false })
    const entryId = accepted.suggestion.acceptedArtifactId!
    expect((await repo().getKnowledge(ORG, entryId))?.autoPublished).toBe(false)
    expect((await prisma.organizationKnowledge.findUniqueOrThrow({ where: { id: entryId } })).visibility).toBe('all')
    expect((await publish(written(agent, '# next', { targetId: entryId, targetRevision: 1 }))).outcome).toBe(
      'not_automatic_target'
    )
  })
})
