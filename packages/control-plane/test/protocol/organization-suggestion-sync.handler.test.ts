// The shutdown of the suggestion queue (organization-handbook.md §8): an older daemon's candidates get a terminal decision and index nothing.
import { randomUUID } from 'node:crypto'
import { describe, it, expect, vi } from 'vitest'
import {
  KNOWLEDGE_SUGGEST_FEATURE,
  ORGANIZATION_KNOWLEDGE_FEATURE,
  ORGANIZATION_SUGGESTION_REVIEW_FEATURE
} from '@agentconnect.md/protocol'
import { prisma } from '../setup.db.js'
import { buildWsHarness } from '../fakes/build-ws.js'
import { DEFAULT_ORG_ID } from '../../prisma/seed.js'
import { poolSetId } from '../fakes/member-set.js'
import {
  PgOrganizationKnowledgeRepo,
  SUGGESTIONS_CLOSED_REASON
} from '../../src/persistence/repositories/organization-knowledge.repo.js'
import { OrgId } from '../../src/domain/ids.js'

const DAEMON = 'd1111111-1111-4111-8111-111111111111'
const OTHER = 'd2222222-2222-4222-8222-222222222222'
const AUTH_ID = '99999999-9999-4999-8999-999999999999'
const REG_ID = '88888888-8888-4888-8888-888888888888'

/** A pool agent: placed, but naming no machine. Only the ledger can say who serves it. */
async function seedPoolAgent(): Promise<string> {
  const id = randomUUID()
  await prisma.agent.create({
    data: {
      id,
      orgId: DEFAULT_ORG_ID,
      name: `dreamer-${id.slice(0, 8)}`,
      runtime: 'claude',
      placementKind: 'set',
      setId: await poolSetId(prisma)
    }
  })
  return id
}

async function seedLease(holder: string, agentId: string, expiresAt: Date): Promise<void> {
  const groupId = randomUUID()
  await prisma.dutyGroup.create({ data: { id: groupId, orgId: DEFAULT_ORG_ID, holder, term: 1n, expiresAt } })
  await prisma.dutyGroupMember.create({ data: { kind: 'agent', refId: agentId, groupId, orgId: DEFAULT_ORG_ID } })
}

/** An install-wide (frame-mode) member advertising the organization-knowledge surface. */
async function readyMember(
  h: ReturnType<typeof buildWsHarness>,
  features = [ORGANIZATION_KNOWLEDGE_FEATURE, ORGANIZATION_SUGGESTION_REVIEW_FEATURE],
  token?: string
) {
  const { stub } = h.connect()
  const saToken = token ?? (await h.mintPoolMember(DAEMON))
  stub.inject('auth', { serviceAccountToken: saToken, daemonId: DAEMON, agentVersion: '1.4.0' }, { id: AUTH_ID })
  await stub.expectFrame('auth/ok')
  stub.inject(
    'register',
    {
      host: 'member-1',
      capabilities: {
        platforms: [],
        runtimes: ['claude'],
        acp: true,
        features
      },
      maxAgents: 8,
      localState: { assignments: [], crons: [], leases: [], agents: [], integrations: [], stagedAgents: [] }
    },
    { id: REG_ID }
  )
  await stub.expectFrame('register/ok')
  return stub
}

function suggestion(sourceAgentId: string) {
  return {
    sourceAgentId,
    dreamId: `dream-${sourceAgentId.slice(0, 8)}`,
    candidateId: randomUUID(),
    kind: 'knowledge',
    operation: 'create',
    title: 'Staged on the member that dreamt it',
    digest: `sha256:${'a'.repeat(64)}`,
    contentBytes: 24,
    state: 'proposed',
    sessionIds: ['session-1'],
    createdAt: '2026-08-01T00:00:00.000Z'
  }
}

type Item = ReturnType<typeof suggestion> & { source?: string; targetId?: string; targetRevision?: number }
type Decision = { sourceAgentId: string; dreamId: string; candidateId: string; source?: string; state: string }

/** What an older daemon that writes suggestions in a turn advertises. */
const OLDER_DAEMON = [ORGANIZATION_KNOWLEDGE_FEATURE, ORGANIZATION_SUGGESTION_REVIEW_FEATURE, KNOWLEDGE_SUGGEST_FEATURE]

async function sync(stub: Awaited<ReturnType<typeof readyMember>>, suggestions: Item[]): Promise<Decision[]> {
  const id = stub.inject('knowledge/suggestions/sync', { suggestions }, { orgId: DEFAULT_ORG_ID })
  const reply = await vi.waitFor(() => {
    const found = stub.sent.find((f) => f.type === 'knowledge/suggestions/sync/ok' && f.corr === id)
    if (!found) throw new Error('no sync reply yet')
    return found
  })
  return (reply.payload as { decisions: Decision[] }).decisions
}

/** A pool agent this member serves. */
async function servedAgent(h: ReturnType<typeof buildWsHarness>, autoPublishKnowledge = false): Promise<string> {
  const id = await seedPoolAgent()
  await seedLease(DAEMON, id, new Date(h.clock.now() + 120_000))
  if (autoPublishKnowledge) await prisma.agent.update({ where: { id }, data: { autoPublishKnowledge } })
  return id
}

/** A row an earlier release indexed. */
function heldRow(item: Item, over: Record<string, unknown> = {}) {
  return prisma.organizationSuggestion.create({
    data: {
      orgId: DEFAULT_ORG_ID,
      sourceAgentId: item.sourceAgentId,
      sourceDaemonId: DAEMON,
      dreamId: item.dreamId,
      candidateId: item.candidateId,
      source: item.source === 'agent' ? 'agent' : 'dream',
      kind: item.kind as 'knowledge' | 'skill',
      operation: item.operation as 'create' | 'update',
      targetArtifactId: item.targetId ?? null,
      targetRevision: item.targetRevision ?? null,
      title: item.title,
      digest: item.digest,
      contentBytes: item.contentBytes,
      sessionIds: item.sessionIds,
      createdAt: new Date(item.createdAt),
      ...over
    }
  })
}

/** What an accepted row carries. */
const accepted = () => ({
  state: 'accepted',
  reviewedAt: new Date('2026-12-01T00:00:00.000Z'),
  acceptedArtifactId: randomUUID(),
  acceptedArtifactRevision: 1
})

const decisionOf = (item: Item, state: string): Decision => ({
  sourceAgentId: item.sourceAgentId,
  dreamId: item.dreamId,
  candidateId: item.candidateId,
  ...(item.source === 'agent' ? { source: 'agent' } : {}),
  state
})

describe('an older daemon against a Control Plane that closed the suggestion queue', () => {
  it.each([false, true])(
    'is told its Dream candidate is rejected, and nothing is indexed (switch on: %s)',
    async (on) => {
      const h = buildWsHarness(prisma)
      const agentId = await servedAgent(h, on)
      const stub = await readyMember(h, OLDER_DAEMON)
      const item = suggestion(agentId)

      expect(await sync(stub, [item])).toEqual([decisionOf(item, 'rejected')])
      await stub.settled()
      expect(await prisma.organizationSuggestion.count()).toBe(0)
      expect(await prisma.organizationKnowledge.count()).toBe(0)
      // Nothing reads the staged body either: the older daemon deletes it on the decision.
      expect(stub.sent.filter((f) => f.type.startsWith('knowledge/suggestion/'))).toEqual([])
    }
  )

  it('rejects an update of a document and a skill candidate, and leaves the document as it was', async () => {
    const h = buildWsHarness(prisma)
    const agentId = await servedAgent(h, true)
    const entry = await prisma.organizationKnowledge.create({
      data: {
        orgId: DEFAULT_ORG_ID,
        title: 'Runbook',
        revisions: {
          create: { revision: 1, content: 'Step one.', digest: `sha256:${'b'.repeat(64)}`, source: 'manual' }
        }
      }
    })
    const stub = await readyMember(h, OLDER_DAEMON)
    const revision: Item = {
      ...suggestion(agentId),
      dreamId: 'session-1',
      source: 'agent',
      operation: 'update',
      targetId: entry.id,
      targetRevision: 1
    }
    const skill: Item = { ...suggestion(agentId), kind: 'skill', title: 'deploy-helper' }

    expect(await sync(stub, [revision])).toEqual([decisionOf(revision, 'rejected')])
    expect(await sync(stub, [skill])).toEqual([decisionOf(skill, 'rejected')])
    await stub.settled()
    expect(await prisma.organizationKnowledge.findUniqueOrThrow({ where: { id: entry.id } })).toMatchObject({
      currentRevision: 1,
      title: 'Runbook'
    })
    expect(await prisma.managedSkill.count()).toBe(0)
  })

  it('closes the row it already held, also when the daemon reconnects later', async () => {
    const h = buildWsHarness(prisma)
    const agentId = await servedAgent(h, true)
    const item = suggestion(agentId)
    const row = await heldRow(item, { autoPublish: true })

    const token = await h.mintPoolMember(DAEMON)
    const first = await readyMember(h, OLDER_DAEMON, token)
    expect(await sync(first, [item])).toEqual([decisionOf(item, 'rejected')])
    expect(await prisma.organizationSuggestion.findUniqueOrThrow({ where: { id: row.id } })).toMatchObject({
      state: 'rejected',
      reviewedByUserId: null
    })
    // The daemon lost the reply and sends the candidate again on its next connection.
    const again = await readyMember(h, OLDER_DAEMON, token)
    expect(await sync(again, [item])).toEqual([decisionOf(item, 'rejected')])
  })

  it('still reports an acceptance made before the shutdown', async () => {
    const h = buildWsHarness(prisma)
    const agentId = await servedAgent(h)
    const item = suggestion(agentId)
    await heldRow(item, accepted())
    const stub = await readyMember(h, OLDER_DAEMON)

    expect(await sync(stub, [item])).toEqual([decisionOf(item, 'accepted')])
  })

  it('drains a backlog in one sync per candidate, since an older daemon syncs again inside each decision', async () => {
    const h = buildWsHarness(prisma)
    const agentId = await servedAgent(h)
    const stub = await readyMember(h, OLDER_DAEMON)
    let proposed: Item[] = Array.from({ length: 12 }, () => suggestion(agentId))
    let syncs = 0
    // DreamRunner.organizationSuggestionReview awaits a whole new sync after every decision it applies.
    const daemonSync = async (): Promise<void> => {
      syncs += 1
      for (const decision of await sync(stub, proposed)) {
        proposed = proposed.filter((item) => item.candidateId !== decision.candidateId)
        await daemonSync()
      }
    }
    await daemonSync()

    expect(proposed).toEqual([])
    expect(syncs).toBe(13)
  })

  it('answers every suggestion an agent wrote in a turn at once, which causes no further sync', async () => {
    const h = buildWsHarness(prisma)
    const agentId = await servedAgent(h)
    const stub = await readyMember(h, OLDER_DAEMON)
    const items: Item[] = [1, 2, 3].map(() => ({ ...suggestion(agentId), dreamId: 'session-1', source: 'agent' }))

    expect(await sync(stub, items)).toEqual(items.map((item) => decisionOf(item, 'rejected')))
  })

  it('decides only for agents this member serves now', async () => {
    const h = buildWsHarness(prisma)
    const foreign = await seedPoolAgent()
    const lapsed = await seedPoolAgent()
    await prisma.daemon.create({ data: { id: OTHER, orgId: null, maxAgents: 8, status: 'ready' } })
    await seedLease(OTHER, foreign, new Date(h.clock.now() + 120_000))
    await seedLease(DAEMON, lapsed, new Date(h.clock.now() - 60_000))
    const elsewhere = suggestion(foreign)
    const held = await heldRow(elsewhere, { sourceDaemonId: OTHER })
    const stub = await readyMember(h, OLDER_DAEMON)

    expect(await sync(stub, [elsewhere, suggestion(lapsed)])).toEqual([])
    expect((await prisma.organizationSuggestion.findUniqueOrThrow({ where: { id: held.id } })).state).toBe('pending')
  })

  it('decides for a machine-placed agent this member is the placement of', async () => {
    const h = buildWsHarness(prisma)
    const stub = await readyMember(h, OLDER_DAEMON)
    const agentId = randomUUID()
    await prisma.agent.create({
      data: { id: agentId, orgId: DEFAULT_ORG_ID, name: 'pinned-dreamer', runtime: 'claude', daemonId: DAEMON }
    })
    const item = suggestion(agentId)
    expect(await sync(stub, [item])).toEqual([decisionOf(item, 'rejected')])
  })

  it('sends no decision to a daemon whose staged review is held, and still closes the row', async () => {
    const h = buildWsHarness(prisma)
    const agentId = await servedAgent(h)
    const item = suggestion(agentId)
    const row = await heldRow(item)
    const stub = await readyMember(h, [ORGANIZATION_KNOWLEDGE_FEATURE])

    expect(await sync(stub, [item])).toEqual([])
    expect((await prisma.organizationSuggestion.findUniqueOrThrow({ where: { id: row.id } })).state).toBe('rejected')
  })

  it('does not settle a turn suggestion for a daemon that does not advertise them', async () => {
    const h = buildWsHarness(prisma)
    const agentId = await servedAgent(h)
    const stub = await readyMember(h)
    expect(await sync(stub, [{ ...suggestion(agentId), source: 'agent' }])).toEqual([])
  })
})

describe('closing the rows the Control Plane holds', () => {
  it('rejects every pending row in every organization and leaves decided ones alone', async () => {
    const agentId = await seedPoolAgent()
    const now = new Date('2026-12-20T00:00:00.000Z')
    const pending = await heldRow(suggestion(agentId), { autoPublish: true })
    const turn = await heldRow({ ...suggestion(agentId), source: 'agent' })
    const published = await heldRow(suggestion(agentId), { ...accepted(), autoPublish: true })
    const owned = await heldRow(suggestion(agentId), {
      state: 'rejected',
      reviewedAt: new Date('2026-12-01T00:00:00.000Z'),
      reviewReason: 'not useful'
    })
    const repo = new PgOrganizationKnowledgeRepo(prisma)

    expect(await repo.closePendingSuggestions(now)).toBe(2)
    expect(await repo.closePendingSuggestions(now)).toBe(0)
    const stateOf = async (id: string) => prisma.organizationSuggestion.findUniqueOrThrow({ where: { id } })
    expect(await stateOf(pending.id)).toMatchObject({
      state: 'rejected',
      reviewedAt: now,
      reviewedByUserId: null,
      reviewReason: SUGGESTIONS_CLOSED_REASON
    })
    expect(await stateOf(turn.id)).toMatchObject({ state: 'rejected' })
    // The acceptance still says the revision was published without review (§7.1).
    expect(await stateOf(published.id)).toMatchObject({ state: 'accepted', autoPublish: true })
    expect(await stateOf(owned.id)).toMatchObject({ reviewReason: 'not useful' })
  })

  it('settles only inside the organization it is given', async () => {
    const item = suggestion(await seedPoolAgent())
    const row = await heldRow(item)
    const repo = new PgOrganizationKnowledgeRepo(prisma)
    await repo.settleSuggestions(OrgId('org-elsewhere'), [item], new Date())
    expect((await prisma.organizationSuggestion.findUniqueOrThrow({ where: { id: row.id } })).state).toBe('pending')
  })
})
