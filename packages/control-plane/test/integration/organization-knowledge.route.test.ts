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

/** A document published before documents became read-only, with two revisions. */
async function seedDocument(archived = false): Promise<string> {
  const texts = [
    '# Incident response\nPage the primary on-call.',
    '# Incident response\nPage the primary, then the incident commander.'
  ]
  const row = await prisma.organizationKnowledge.create({
    data: {
      orgId: DEFAULT_ORG_ID,
      title: 'Incident response',
      currentRevision: 2,
      ...(archived ? { archivedAt: new Date('2026-12-01T00:00:00.000Z') } : {}),
      revisions: {
        create: texts.map((content, index) => ({
          revision: index + 1,
          content,
          tags: ['operations'],
          digest: digest(content),
          source: 'manual' as const
        }))
      }
    }
  })
  return row.id
}

const stored = (id: string) =>
  prisma.organizationKnowledge.findUniqueOrThrow({
    where: { id },
    include: { revisions: { orderBy: { revision: 'asc' } } }
  })

describe('documents are read-only (organization-handbook.md §10)', () => {
  const body = { title: 'Runbook', content: 'Step one.', tags: [] }

  it('creates none, for an owner or a member, whatever the body holds', async () => {
    const owner = app()
    const member = app({ userId: await makeUser('document-writer', 'collaborator') })
    for (const from of [owner, member])
      for (const payload of [body, {}, { ...body, visibility: 'selected', readers: [] }]) {
        const refused = await from.app.inject({ method: 'POST', url: `${ORG}/knowledge`, payload })
        expect(refused.statusCode).toBe(409)
        expect(refused.json()).toMatchObject({ message: expect.stringContaining('documents are read-only') })
      }
    expect(await prisma.organizationKnowledge.count()).toBe(0)
  })

  it.each([false, true])('edits none, nor brings back an earlier version (archived: %s)', async (archived) => {
    const owner = app()
    const id = await seedDocument(archived)
    const before = await stored(id)
    const edits = [
      { ...body, expectedRevision: 2 },
      { ...body, expectedRevision: 1 },
      { title: before.title, content: before.revisions[0]!.content, expectedRevision: 2 },
      { ...body, expectedRevision: 2, description: 'a line for the map' }
    ]
    for (const payload of edits) {
      const refused = await owner.app.inject({ method: 'PATCH', url: `${ORG}/knowledge/${id}`, payload })
      expect(refused.statusCode).toBe(409)
      expect(refused.json()).toMatchObject({ message: expect.stringContaining('documents are read-only') })
    }
    expect(await stored(id)).toEqual(before)
  })

  it('keeps an edit an owner’s to attempt, and an unknown entry unknown', async () => {
    const id = await seedDocument()
    const payload = { ...body, expectedRevision: 2 }
    const viewer = app({ userId: await makeUser('document-viewer', 'viewer') })
    const attempt = (from: HttpApp, target: string) =>
      from.app.inject({ method: 'PATCH', url: `${ORG}/knowledge/${target}`, payload })
    expect((await attempt(viewer, id)).statusCode).toBe(403)
    expect((await attempt(app(), randomUUID())).statusCode).toBe(404)
  })

  it('still lists, reads and searches them, with their history, and archives and restores them', async () => {
    const owner = app()
    const id = await seedDocument()
    const viewer = app({ userId: await makeUser('knowledge-viewer', 'viewer') })
    const readable = await viewer.app.inject({ method: 'GET', url: `${ORG}/knowledge/${id}` })
    expect(readable.statusCode).toBe(200)
    expect(readable.json()).toMatchObject({ id, currentRevision: 2, canManage: false })
    const revisions = await owner.app.inject({ method: 'GET', url: `${ORG}/knowledge/${id}/revisions` })
    expect((revisions.json() as Array<{ revision: number }>).map((row) => row.revision)).toEqual([2, 1])

    const repo = owner.deps.repos.organizationKnowledge!
    const found = async (query: string, tags?: string[]) =>
      (await repo.searchKnowledge(DEF_ORG, { query, limit: 5, ...(tags ? { tags } : {}) })).map((row) => row.id)
    expect(await found('incident commander')).toEqual([id])
    expect(await found('incident', ['operations'])).toEqual([id])
    expect(await found('incident', ['operations', 'missing'])).toEqual([])

    const archive = (archived: boolean) =>
      owner.app.inject({ method: 'POST', url: `${ORG}/knowledge/${id}/archive`, payload: { archived } })
    const listed = async (query = '') =>
      ((await owner.app.inject({ method: 'GET', url: `${ORG}/knowledge${query}` })).json() as { id: string }[]).map(
        (row) => row.id
      )
    expect((await archive(true)).statusCode).toBe(200)
    expect(await listed()).toEqual([])
    expect(await listed('?includeArchived=false')).toEqual([])
    expect(await listed('?includeArchived=true')).toEqual([id])
    expect(await found('incident commander')).toEqual([])
    const restored = await archive(false)
    expect(restored.statusCode).toBe(200)
    expect(restored.json()).toMatchObject({ currentRevision: 2, archivedAt: null })
    expect(await found('incident commander')).toEqual([id])
  })
})

describe('the suggestion routes (organization-handbook.md §10)', () => {
  it('are gone, and leave the rows behind them alone', async () => {
    const owner = app({ connected: true })
    const sourceAgentId = randomUUID()
    await seedAgent(prisma, sourceAgentId, { name: 'writer' })
    const { id } = await prisma.organizationSuggestion.create({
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
        state: 'rejected',
        reviewedAt: new Date('2026-12-02T00:00:00.000Z'),
        createdAt: new Date('2026-12-01T00:00:00.000Z')
      }
    })
    const base = `${ORG}/knowledge-suggestions`
    expect((await owner.app.inject({ method: 'GET', url: base })).statusCode).toBe(404)
    expect((await owner.app.inject({ method: 'GET', url: `${base}/${id}/content` })).statusCode).toBe(404)
    expect(
      (await owner.app.inject({ method: 'POST', url: `${base}/${id}/review`, payload: { decision: 'reject' } }))
        .statusCode
    ).toBe(404)
    expect(await prisma.organizationSuggestion.count()).toBe(1)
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
