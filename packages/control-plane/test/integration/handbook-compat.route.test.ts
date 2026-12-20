// The readers-first release (organization-handbook.md §7, §7.1): a topic page and a `promotion` revision are read as what they are, a person's edit of one is `manual`, and every write records who stood behind it.
import { createHash, randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import { prisma } from '../setup.db.js'
import { seedAgent, seedDaemon } from '../fixtures/seed.js'
import { buildHttpApp, type HttpApp } from '../fakes/build-http.js'
import { OrgId } from '../../src/domain/ids.js'
import { DEFAULT_ORG_ID } from '../../prisma/seed.js'
import { PgOrganizationKnowledgeRepo } from '../../src/persistence/repositories/organization-knowledge.repo.js'
import {
  ensureOrganizationRecord,
  lockOrganizationRecord,
  PgOrganizationRecordRepo
} from '../../src/persistence/repositories/organization-record.repo.js'

const ORG = `/api/v1/orgs/${DEFAULT_ORG_ID}`
const DEF_ORG = OrgId(DEFAULT_ORG_ID)
const DAEMON = 'd0d0d0d0-dddd-4ddd-8ddd-dddddddd7a11'
const sha = (text: string) => `sha256:${createHash('sha256').update(text).digest('hex')}`
const TOPIC_TEXT = '# Releases\n\n- Production releases are cut on Tuesdays (#release-train, 2026-12-10)'
const PEOPLE_TEXT =
  '# People\n\n## Alice (@alice on Slack) `user:user-alice`\nRole: release manager (self, 2026-10-02)\n'

let running: HttpApp | undefined
afterEach(async () => {
  await running?.close()
  running = undefined
})

function app(): HttpApp {
  running = buildHttpApp(prisma)
  return running
}

/** A topic page as a later release will write it: its slug, its description, one `promotion` revision. */
async function topic(slug = 'releases'): Promise<string> {
  const row = await prisma.organizationKnowledge.create({
    data: {
      orgId: DEFAULT_ORG_ID,
      title: 'Releases',
      kind: 'topic',
      slug,
      description: 'How and when releases go out',
      revisions: { create: { revision: 1, content: TOPIC_TEXT, digest: sha(TOPIC_TEXT), source: 'promotion' } }
    }
  })
  return row.id
}

async function record(): Promise<void> {
  await prisma.$transaction(async (tx) => {
    await lockOrganizationRecord(tx, DEFAULT_ORG_ID)
    await ensureOrganizationRecord(tx, DEFAULT_ORG_ID, { source: 'agent' })
  })
}

const publications = async (knowledgeId: string) =>
  (
    await prisma.organizationKnowledgeRevision.findMany({
      where: { knowledgeId },
      orderBy: { revision: 'asc' },
      select: { publication: true }
    })
  ).map((row) => row.publication)

async function agent(autoPublishKnowledge = false): Promise<string> {
  if (!(await prisma.daemon.findUnique({ where: { id: DAEMON } }))) await seedDaemon(prisma, DAEMON)
  const id = randomUUID()
  await seedAgent(prisma, id, { daemonId: DAEMON })
  if (autoPublishKnowledge) await prisma.agent.update({ where: { id }, data: { autoPublishKnowledge: true } })
  return id
}

describe('a topic page over REST', () => {
  it('is listed, read and shown with its revisions as a topic, not as a record entry', async () => {
    const id = await topic()
    const a = app()

    const list = await a.app.inject({ method: 'GET', url: `${ORG}/knowledge` })
    expect(list.statusCode).toBe(200)
    expect((list.json() as { id: string; kind: string }[]).find((row) => row.id === id)).toMatchObject({
      kind: 'topic',
      source: 'promotion',
      content: TOPIC_TEXT,
      autoPublished: false
    })
    const one = await a.app.inject({ method: 'GET', url: `${ORG}/knowledge/${id}` })
    expect(one.statusCode).toBe(200)
    expect(one.json()).toMatchObject({ kind: 'topic', source: 'promotion' })
    const revisions = await a.app.inject({ method: 'GET', url: `${ORG}/knowledge/${id}/revisions` })
    expect(revisions.statusCode).toBe(200)
    expect(revisions.json()).toMatchObject([{ revision: 1, source: 'promotion' }])
    // Unlike About and Channels, a topic's visibility is not fixed.
    const visibility = await a.app.inject({ method: 'GET', url: `${ORG}/knowledge/${id}/visibility` })
    expect(visibility.json()).toMatchObject({ visibility: 'all', canManage: true })
  })

  it("takes a person's revision as `manual` and an archive, which the readers-first release refused", async () => {
    const id = await topic()
    const a = app()
    const content = `${TOPIC_TEXT}\n- Hotfixes ship from the release branch (#release-train, 2026-12-11)\n`

    const patched = await a.app.inject({
      method: 'PATCH',
      url: `${ORG}/knowledge/${id}`,
      payload: { expectedRevision: 1, title: 'Releases', content, tags: [] }
    })
    expect(patched.statusCode, patched.body).toBe(200)
    expect(patched.json()).toMatchObject({ kind: 'topic', source: 'manual', content })
    expect((await publications(id)).at(-1)).toBe('manual')
    const archived = await a.app.inject({
      method: 'POST',
      url: `${ORG}/knowledge/${id}/archive`,
      payload: { archived: true }
    })
    expect(archived.statusCode, archived.body).toBe(200)

    const row = await prisma.organizationKnowledge.findUniqueOrThrow({ where: { id }, include: { revisions: true } })
    expect(row.currentRevision).toBe(2)
    expect(row.archivedAt).not.toBeNull()
    expect(row.revisions).toHaveLength(2)
  })
})

describe('record and entry behavior with topics present', () => {
  it('keeps the organization record at its three entries and its own write path', async () => {
    await record()
    await topic('releases')
    await topic('on-call')
    const a = app()

    const read = await a.app.inject({ method: 'GET', url: `${ORG}/knowledge/organization` })
    expect(read.statusCode).toBe(200)
    const entries = (read.json() as { entries: { id: string; kind: string }[] }).entries
    expect(entries.map((entry) => entry.kind).sort()).toEqual(['channels', 'organization', 'people'])

    // A record entry keeps its title and its shape check, and a person's edit is `manual`.
    const people = entries.find((entry) => entry.kind === 'people')!
    const edited = await a.app.inject({
      method: 'PATCH',
      url: `${ORG}/knowledge/${people.id}`,
      payload: { expectedRevision: 1, title: 'Renamed', content: PEOPLE_TEXT, tags: [] }
    })
    expect(edited.statusCode).toBe(200)
    expect(edited.json()).toMatchObject({ kind: 'people', title: 'People', currentRevision: 2, source: 'manual' })
    const misshapen = await a.app.inject({
      method: 'PATCH',
      url: `${ORG}/knowledge/${people.id}`,
      payload: { expectedRevision: 2, title: 'People', content: '# People\n\nnot an entry', tags: [] }
    })
    expect(misshapen.statusCode).toBe(400)
    const archived = await a.app.inject({
      method: 'POST',
      url: `${ORG}/knowledge/${people.id}/archive`,
      payload: { archived: true }
    })
    expect(archived.json()).toMatchObject({ message: expect.stringContaining('organization record is not archived') })
    // The record's first revision is an agent's direct write, which no suggestion stands behind.
    expect(await publications(people.id)).toEqual(['unknown', 'manual'])
  })

  it('records an agent’s record write as unknown and a person’s as manual', async () => {
    await record()
    const writer = await agent()
    const repo = new PgOrganizationRecordRepo(prisma)
    const about = (await repo.read(DEF_ORG, 'organization'))!.entry

    const byAgent = await repo.write(DEF_ORG, 'organization', {
      baseRevision: about.currentRevision,
      content: '# About\n\nAn example organization.',
      provenance: { source: 'agent', sourceAgentId: writer, writerKind: 'research' },
      optOut: { mark: [], lift: [] },
      now: new Date()
    })
    expect(byAgent).toMatchObject({ outcome: 'written', entry: { publication: 'unknown', source: 'agent' } })
    const byPerson = await repo.write(DEF_ORG, 'organization', {
      baseRevision: about.currentRevision + 1,
      content: '# About\n\nAn example organization, edited.',
      provenance: { source: 'manual' },
      optOut: { mark: [], lift: [] },
      now: new Date()
    })
    expect(byPerson).toMatchObject({ outcome: 'written', entry: { publication: 'manual', source: 'manual' } })
  })

  it('publishes, revises and restores an ordinary entry as before, each revision manual', async () => {
    await topic()
    const a = app()
    const first = '# Incident response\nPage the primary on-call.'
    const created = await a.app.inject({
      method: 'POST',
      url: `${ORG}/knowledge`,
      payload: { title: 'Incident response', content: first, tags: [] }
    })
    expect(created.statusCode).toBe(201)
    const { id } = created.json() as { id: string }
    expect(created.json()).toMatchObject({ kind: 'entry', source: 'manual', currentRevision: 1 })

    const revised = await a.app.inject({
      method: 'PATCH',
      url: `${ORG}/knowledge/${id}`,
      payload: { expectedRevision: 1, title: 'Incident response', content: `${first}\nThen the commander.`, tags: [] }
    })
    expect(revised.statusCode).toBe(200)
    // A restore is the first revision's text published again by a person.
    const restored = await a.app.inject({
      method: 'PATCH',
      url: `${ORG}/knowledge/${id}`,
      payload: { expectedRevision: 2, title: 'Incident response', content: first, tags: [] }
    })
    expect(restored.json()).toMatchObject({ currentRevision: 3, digest: sha(first), source: 'manual' })
    const archived = await a.app.inject({
      method: 'POST',
      url: `${ORG}/knowledge/${id}/archive`,
      payload: { archived: true }
    })
    expect(archived.statusCode).toBe(200)

    expect(await publications(id)).toEqual(['manual', 'manual', 'manual'])
    expect((await prisma.organizationKnowledge.findUniqueOrThrow({ where: { id } })).kind).toBe('entry')
  })
})

describe('what an agent reads with topics present', () => {
  it('leaves topic pages and People out with people from outside, in list and in search', async () => {
    await record()
    const id = await topic()
    const reader = await agent()
    const people = await prisma.organizationKnowledge.findFirstOrThrow({
      where: { orgId: DEFAULT_ORG_ID, kind: 'people' }
    })
    await prisma.organizationKnowledge.update({ where: { id: people.id }, data: { readers: [reader] } })
    const repo = new PgOrganizationKnowledgeRepo(prisma)
    const kinds = (rows: { kind: string }[]) => rows.map((row) => row.kind).sort()

    const inside = await repo.listKnowledge(DEF_ORG, false, { agentId: reader })
    expect(kinds(inside)).toEqual(['channels', 'organization', 'people', 'topic'])
    expect(inside.find((row) => row.id === id)).toMatchObject({
      slug: 'releases',
      description: 'How and when releases go out',
      source: 'promotion',
      publication: 'unknown'
    })
    const outside = await repo.listKnowledge(DEF_ORG, false, { agentId: reader, withOutsiders: true })
    expect(kinds(outside)).toEqual(['channels', 'organization'])

    const found = await repo.searchKnowledge(DEF_ORG, { query: 'Tuesdays', limit: 10, reader: { agentId: reader } })
    expect(found.map((row) => [row.id, row.kind, row.slug, row.source])).toEqual([
      [id, 'topic', 'releases', 'promotion']
    ])
    const withheld = await repo.searchKnowledge(DEF_ORG, {
      query: 'Tuesdays',
      limit: 10,
      reader: { agentId: reader, withOutsiders: true }
    })
    expect(withheld).toEqual([])
  })
})

describe('a revision published from a suggestion before the queue closed', () => {
  it('still reads as published without review, from the suggestion row that says so', async () => {
    const writer = await agent(true)
    const candidateId = randomUUID()
    const text = 'published without review'
    const entry = await prisma.organizationKnowledge.create({
      data: {
        orgId: DEFAULT_ORG_ID,
        title: 'Escalation path',
        revisions: {
          create: {
            revision: 1,
            content: text,
            digest: sha(text),
            source: 'dream',
            publication: 'automatic',
            sourceAgentId: writer,
            sourceDreamId: 'dream-1',
            sourceCandidateId: candidateId
          }
        }
      }
    })
    await prisma.organizationSuggestion.create({
      data: {
        orgId: DEFAULT_ORG_ID,
        sourceAgentId: writer,
        dreamId: 'dream-1',
        candidateId,
        kind: 'knowledge',
        operation: 'create',
        title: 'Escalation path',
        digest: sha(text),
        contentBytes: Buffer.byteLength(text),
        sessionIds: ['session-1'],
        createdAt: new Date('2026-12-01T00:00:00.000Z'),
        autoPublish: true,
        state: 'accepted',
        reviewedAt: new Date('2026-12-01T00:00:00.000Z'),
        acceptedArtifactId: entry.id,
        acceptedArtifactRevision: 1
      }
    })
    const repo = new PgOrganizationKnowledgeRepo(prisma)
    await repo.closePendingSuggestions(new Date())

    expect(await publications(entry.id)).toEqual(['automatic'])
    expect((await repo.listKnowledgeRevisions(entry.id)).map((row) => row.autoPublished)).toEqual([true])
    expect(await repo.getKnowledge(DEF_ORG, entry.id)).toMatchObject({ autoPublished: true })
  })
})
