import { createHash, randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import { ORGANIZATION_KNOWLEDGE_FEATURE, type AgentUpsert } from '@agentconnect.md/protocol'
import { prisma } from '../setup.db.js'
import { DEF_ORG, seedAgent, seedDaemon } from '../fixtures/seed.js'
import { buildHttpApp, type HttpApp } from '../fakes/build-http.js'
import { PgUserRepo } from '../../src/persistence/repositories/user.repo.js'
import type { ControlSender } from '../../src/orchestrator/outbound.js'
import { AgentId } from '../../src/domain/ids.js'
import { DEFAULT_ORG_ID } from '../../prisma/seed.js'
import type { DaemonLiveness } from '../../src/ports.js'
import type { OrgMemberRole } from '../../src/persistence/ports.js'

const ORG = `/api/v1/orgs/${DEFAULT_ORG_ID}`
const DAEMON = 'd0d0d0d0-dddd-4ddd-8ddd-dddddddddddd'
const OLD_DAEMON = 'e0e0e0e0-eeee-4eee-8eee-eeeeeeeeeeee'

const opened: HttpApp[] = []

afterEach(async () => {
  await Promise.all(opened.splice(0).map((app) => app.close()))
})

function digest(value: string): string {
  return `sha256:${createHash('sha256').update(value).digest('hex')}`
}

function app(options: { userId?: string; control?: KnowledgeControl; connected?: boolean } = {}): HttpApp {
  const liveness: DaemonLiveness = {
    get: (daemonId) =>
      options.connected && daemonId === DAEMON ? { state: 'READY', reachable: true, sessionEpoch: 1 } : undefined
  }
  const built = buildHttpApp(
    prisma,
    options.userId ? { DEFAULT_OWNER_ID: options.userId } : undefined,
    liveness,
    options.control as unknown as ControlSender | undefined
  )
  opened.push(built)
  return built
}

async function makeUser(sub: string, role: OrgMemberRole): Promise<string> {
  const users = new PgUserRepo(prisma)
  const email = `${sub}@knowledge.test`
  const { userId } = await users.provisionOidcUser({ oidcSubject: sub, email, emailVerified: true })
  await users.addMemberByEmail(DEFAULT_ORG_ID, email, role)
  return userId
}

class KnowledgeControl {
  readonly upserts: Array<{ daemonId: string; request: AgentUpsert }> = []

  async agentUpsert(daemonId: string, request: AgentUpsert): Promise<void> {
    this.upserts.push({ daemonId, request })
  }
}

describe('organization knowledge REST lifecycle', () => {
  it('publishes immutable revisions, searches current content, archives, and lets every member read', async () => {
    const owner = app()
    const oversizedUtf8 = await owner.app.inject({
      method: 'POST',
      url: `${ORG}/knowledge`,
      // 70k emoji are under Zod's character-count ceiling but over the product's
      // 256 KiB UTF-8 byte limit.
      payload: { title: 'Too large', content: '😀'.repeat(70_000), tags: [] }
    })
    expect(oversizedUtf8.statusCode).toBe(400)

    const created = await owner.app.inject({
      method: 'POST',
      url: `${ORG}/knowledge`,
      payload: {
        title: 'Incident response',
        content: '# Incident response\nPage the primary on-call.',
        summary: 'How to page the primary on-call',
        tags: ['operations', 'on-call']
      }
    })
    expect(created.statusCode).toBe(201)
    const first = created.json() as {
      id: string
      currentRevision: number
      digest: string
      canManage: boolean
      createdByUserId: string | null
      reviewedByUserId: string | null
    }
    expect(first).toMatchObject({ currentRevision: 1, canManage: true, reviewedByUserId: null })
    expect(first.createdByUserId).toBeTruthy()
    expect(first.digest).toBe(digest('# Incident response\nPage the primary on-call.'))

    const updated = await owner.app.inject({
      method: 'PATCH',
      url: `${ORG}/knowledge/${first.id}`,
      payload: {
        expectedRevision: 1,
        title: 'Incident response',
        content: '# Incident response\nPage the primary, then the incident commander.',
        summary: 'Escalation order',
        tags: ['operations']
      }
    })
    expect(updated.statusCode).toBe(200)
    expect(updated.json()).toMatchObject({ id: first.id, currentRevision: 2, source: 'manual' })

    const stale = await owner.app.inject({
      method: 'PATCH',
      url: `${ORG}/knowledge/${first.id}`,
      payload: {
        expectedRevision: 1,
        title: 'Stale edit',
        content: 'must not publish',
        tags: []
      }
    })
    expect(stale.statusCode).toBe(409)

    const revisions = await owner.app.inject({ method: 'GET', url: `${ORG}/knowledge/${first.id}/revisions` })
    expect(revisions.statusCode).toBe(200)
    expect((revisions.json() as Array<{ revision: number; content: string }>).map((row) => row.revision)).toEqual([
      2, 1
    ])

    const repo = owner.deps.repos.organizationKnowledge!
    expect(
      (await repo.searchKnowledge(DEF_ORG, { query: 'incident commander', limit: 5 })).map((row) => row.id)
    ).toEqual([first.id])
    expect(
      (await repo.searchKnowledge(DEF_ORG, { query: 'incident', tags: ['operations'], limit: 5 })).map((row) => row.id)
    ).toEqual([first.id])
    expect(
      await repo.searchKnowledge(DEF_ORG, { query: 'incident', tags: ['operations', 'missing'], limit: 5 })
    ).toEqual([])

    const viewerId = await makeUser('knowledge-viewer', 'viewer')
    const viewer = app({ userId: viewerId })
    const readable = await viewer.app.inject({ method: 'GET', url: `${ORG}/knowledge/${first.id}` })
    expect(readable.statusCode).toBe(200)
    expect(readable.json()).toMatchObject({ id: first.id, currentRevision: 2, canManage: false })
    expect(
      (
        await viewer.app.inject({
          method: 'POST',
          url: `${ORG}/knowledge`,
          payload: { title: 'Forbidden', content: 'viewer write', tags: [] }
        })
      ).statusCode
    ).toBe(403)

    expect(
      (
        await owner.app.inject({
          method: 'POST',
          url: `${ORG}/knowledge/${first.id}/archive`,
          payload: { archived: true }
        })
      ).statusCode
    ).toBe(200)
    expect((await owner.app.inject({ method: 'GET', url: `${ORG}/knowledge` })).json()).toEqual([])
    expect((await owner.app.inject({ method: 'GET', url: `${ORG}/knowledge?includeArchived=false` })).json()).toEqual(
      []
    )
    expect(await repo.searchKnowledge(DEF_ORG, { query: 'incident commander', limit: 5 })).toEqual([])
    expect(
      (await owner.app.inject({ method: 'GET', url: `${ORG}/knowledge?includeArchived=true` })).json()
    ).toHaveLength(1)
    const restored = await owner.app.inject({
      method: 'POST',
      url: `${ORG}/knowledge/${first.id}/archive`,
      payload: { archived: false }
    })
    expect(restored.statusCode).toBe(200)
    expect(restored.json()).toMatchObject({ currentRevision: 2, archivedAt: null })
    expect(
      (await repo.searchKnowledge(DEF_ORG, { query: 'incident commander', limit: 5 })).map((row) => row.id)
    ).toEqual([first.id])
  })
})

/** A row an earlier release left in the queue. */
async function seedSuggestion(state: 'pending' | 'rejected' = 'pending'): Promise<string> {
  const sourceAgentId = randomUUID()
  await seedAgent(prisma, sourceAgentId, { name: `writer-${sourceAgentId.slice(0, 8)}` })
  const row = await prisma.organizationSuggestion.create({
    data: {
      orgId: DEFAULT_ORG_ID,
      sourceAgentId,
      sourceDaemonId: DAEMON,
      dreamId: 'dream-1',
      candidateId: randomUUID(),
      kind: 'knowledge',
      operation: 'create',
      title: 'Escalation path',
      digest: digest('body'),
      contentBytes: 4,
      sessionIds: ['session-1'],
      createdAt: new Date('2026-12-01T00:00:00.000Z'),
      ...(state === 'rejected' ? { state, reviewedAt: new Date('2026-12-02T00:00:00.000Z') } : {})
    }
  })
  return row.id
}

describe('the closed suggestion queue (organization-handbook.md §8)', () => {
  it('lists what is left, offers none for reading, and publishes nothing on an acceptance', async () => {
    const owner = app({ connected: true })
    const id = await seedSuggestion()

    const listed = await owner.app.inject({ method: 'GET', url: `${ORG}/knowledge-suggestions?state=pending` })
    expect(listed.statusCode).toBe(200)
    expect(listed.json()).toMatchObject([{ id, state: 'pending', contentAvailable: false }])
    const read = await owner.app.inject({ method: 'GET', url: `${ORG}/knowledge-suggestions/${id}/content` })
    expect(read.statusCode).toBe(409)
    const accepted = await owner.app.inject({
      method: 'POST',
      url: `${ORG}/knowledge-suggestions/${id}/review`,
      payload: { decision: 'accept', snapshotToken: digest('token') }
    })
    expect(accepted.statusCode).toBe(409)
    expect(accepted.json()).toMatchObject({ message: expect.stringContaining('no longer takes suggestions') })
    expect(await prisma.organizationKnowledge.count()).toBe(0)
  })

  it('still lets an owner, and nobody else, reject a pending one', async () => {
    const owner = app()
    const id = await seedSuggestion()
    const reject = (from: HttpApp) =>
      from.app.inject({
        method: 'POST',
        url: `${ORG}/knowledge-suggestions/${id}/review`,
        payload: { decision: 'reject', reason: 'not useful' }
      })
    expect((await reject(app({ userId: await makeUser('suggestion-viewer', 'viewer') }))).statusCode).toBe(403)
    const rejected = await reject(owner)
    expect(rejected.statusCode).toBe(200)
    expect(rejected.json()).toMatchObject({ id, state: 'rejected', reviewReason: 'not useful' })
    expect((await reject(owner)).statusCode).toBe(409)
  })

  it('answers 404 for an unknown suggestion', async () => {
    const url = `${ORG}/knowledge-suggestions/${randomUUID()}/content`
    expect((await app().app.inject({ method: 'GET', url })).statusCode).toBe(404)
  })
})

/** A managed skill accepted while a Dream could still propose one. */
async function seedManagedSkill(): Promise<string> {
  const archive = Uint8Array.from(Buffer.from('zip bytes'))
  const row = await prisma.managedSkill.create({
    data: {
      orgId: DEFAULT_ORG_ID,
      name: 'deploy-check',
      description: 'Validate a deployment before promotion.',
      revisions: {
        create: {
          revision: 1,
          archive,
          digest: digest('zip bytes'),
          compressedBytes: archive.byteLength,
          expandedBytes: 120,
          fileCount: 3,
          manifest: {
            name: 'deploy-check',
            files: [{ path: 'SKILL.md' }, { path: 'references/policy.md' }, { path: 'scripts/check.sh' }]
          },
          source: 'dream'
        }
      }
    }
  })
  return row.id
}

describe('managed organization skills', () => {
  it('lists, reads and archives an existing skill, and enables it explicitly per agent', async () => {
    await seedDaemon(prisma, DAEMON, {
      capabilities: { platforms: [], runtimes: ['claude'], acp: true, features: [ORGANIZATION_KNOWLEDGE_FEATURE] }
    })
    const control = new KnowledgeControl()
    const owner = app({ control, connected: true })
    const repo = owner.deps.repos.organizationKnowledge!
    const skillId = await seedManagedSkill()

    const managed = await owner.app.inject({ method: 'GET', url: `${ORG}/managed-skills/${skillId}` })
    expect(managed.statusCode).toBe(200)
    expect(managed.json()).toMatchObject({
      id: skillId,
      name: 'deploy-check',
      description: 'Validate a deployment before promotion.',
      currentRevision: 1,
      fileCount: 3,
      manifest: {
        name: 'deploy-check',
        files: [{ path: 'SKILL.md' }, { path: 'references/policy.md' }, { path: 'scripts/check.sh' }]
      }
    })
    const revisions = await owner.app.inject({ method: 'GET', url: `${ORG}/managed-skills/${skillId}/revisions` })
    expect(revisions.statusCode).toBe(200)
    expect(revisions.json()).toMatchObject([{ managedSkillId: skillId, revision: 1, source: 'dream' }])
    expect((await repo.getManagedSkillRevision(skillId, 1))!.archive.byteLength).toBeGreaterThan(0)

    const unknown = await owner.app.inject({
      method: 'POST',
      url: `${ORG}/agents`,
      payload: { name: 'unknown-skill-agent', runtime: 'claude', managedSkills: [randomUUID()] }
    })
    expect(unknown.statusCode).toBe(400)

    const createdAgent = await owner.app.inject({
      method: 'POST',
      url: `${ORG}/agents`,
      payload: { name: 'managed-skill-agent', runtime: 'claude', daemonId: DAEMON, managedSkills: [skillId] }
    })
    expect(createdAgent.statusCode).toBe(201)
    const agentDto = createdAgent.json() as { id: string; managedSkills: string[] }
    expect(agentDto.managedSkills).toEqual([skillId])
    const agent = await owner.deps.repos.agent.get(DEF_ORG, AgentId(agentDto.id))
    expect((await owner.deps.agentSpecs.assemble(agent!)).managedSkills).toEqual([
      {
        id: skillId,
        name: 'deploy-check',
        revision: 1,
        digest: (managed.json() as { digest: string }).digest
      }
    ])

    await seedDaemon(prisma, OLD_DAEMON, {
      capabilities: { platforms: [], runtimes: ['claude'], acp: true, features: [] }
    })
    const createOnOldDaemon = await owner.app.inject({
      method: 'POST',
      url: `${ORG}/agents`,
      payload: {
        name: 'old-daemon-managed-skill',
        runtime: 'claude',
        daemonId: OLD_DAEMON,
        managedSkills: [skillId]
      }
    })
    expect(createOnOldDaemon.statusCode).toBe(409)
    expect(createOnOldDaemon.json()).toMatchObject({ message: expect.stringContaining('organization knowledge') })

    const oldDaemonAgent = await owner.app.inject({
      method: 'POST',
      url: `${ORG}/agents`,
      payload: { name: 'old-daemon-agent', runtime: 'claude', daemonId: OLD_DAEMON }
    })
    expect(oldDaemonAgent.statusCode).toBe(201)
    expect(
      (
        await owner.app.inject({
          method: 'PATCH',
          url: `${ORG}/agents/${(oldDaemonAgent.json() as { id: string }).id}`,
          payload: { managedSkills: [skillId] }
        })
      ).statusCode
    ).toBe(409)

    control.upserts.length = 0
    expect(
      (
        await owner.app.inject({
          method: 'POST',
          url: `${ORG}/managed-skills/${skillId}/archive`,
          payload: { archived: true }
        })
      ).statusCode
    ).toBe(200)
    // The agent that enabled it is told at once, and gets it back on a restore.
    expect(control.upserts).toMatchObject([
      { daemonId: DAEMON, request: { agentId: agentDto.id, spec: { managedSkills: [] } } }
    ])
    expect(
      (await owner.deps.agentSpecs.assemble((await owner.deps.repos.agent.get(DEF_ORG, AgentId(agentDto.id)))!))
        .managedSkills
    ).toEqual([])
    expect(
      (
        await owner.app.inject({
          method: 'PATCH',
          url: `${ORG}/agents/${agentDto.id}`,
          payload: { managedSkills: [skillId] }
        })
      ).statusCode
    ).toBe(400)
    expect((await owner.app.inject({ method: 'GET', url: `${ORG}/managed-skills` })).json()).toEqual([])
    expect(
      (await owner.app.inject({ method: 'GET', url: `${ORG}/managed-skills?includeArchived=false` })).json()
    ).toEqual([])
    expect(
      (await owner.app.inject({ method: 'GET', url: `${ORG}/managed-skills?includeArchived=true` })).json()
    ).toHaveLength(1)
    expect(
      (
        await owner.app.inject({
          method: 'POST',
          url: `${ORG}/managed-skills/${skillId}/archive`,
          payload: { archived: false }
        })
      ).statusCode
    ).toBe(200)
    expect(control.upserts[1]).toMatchObject({
      request: { agentId: agentDto.id, spec: { managedSkills: [{ id: skillId, name: 'deploy-check', revision: 1 }] } }
    })
  })
})
