// The readers-first release (organization-handbook.md §7, §7.1): a topic page and a `promotion` revision are read as what they are, a person's edit of one is `manual`, and every write records who stood behind it.
import { createHash, randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import { prisma } from '../setup.db.js'
import { seedAgent, seedDaemon } from '../fixtures/seed.js'
import { buildHttpApp, type HttpApp } from '../fakes/build-http.js'
import { OrgId } from '../../src/domain/ids.js'
import { DEFAULT_ORG_ID } from '../../prisma/seed.js'
import {
  PgOrganizationKnowledgeRepo,
  RECORD_TARGET_REFUSAL
} from '../../src/persistence/repositories/organization-knowledge.repo.js'
import {
  ensureOrganizationRecord,
  lockOrganizationRecord,
  PgOrganizationRecordRepo
} from '../../src/persistence/repositories/organization-record.repo.js'
import { organizationSuggestionSnapshotToken } from '../../src/organization-knowledge/suggestion-snapshot.js'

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

type SyncItem = Parameters<PgOrganizationKnowledgeRepo['syncSuggestions']>[2][number]

function suggestion(sourceAgentId: string, content: string, over: Partial<SyncItem> = {}): SyncItem {
  return {
    sourceAgentId,
    dreamId: 'dream-1',
    candidateId: randomUUID(),
    kind: 'knowledge',
    operation: 'create',
    title: 'Escalation path',
    digest: sha(content),
    contentBytes: Buffer.byteLength(content),
    state: 'proposed',
    sessionIds: ['session-1'],
    createdAt: '2026-12-01T00:00:00.000Z',
    ...over
  }
}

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

describe('suggestions with topics present', () => {
  it('still refuses a suggestion that targets a record entry, and reads a topic as no target', async () => {
    await record()
    const topicId = await topic()
    const writer = await agent()
    const about = await prisma.organizationKnowledge.findFirstOrThrow({
      where: { orgId: DEFAULT_ORG_ID, kind: 'organization' }
    })
    const repo = new PgOrganizationKnowledgeRepo(prisma)
    const content = '# Releases\n\nRewritten by a suggestion'
    const update = (targetId: string) =>
      suggestion(writer, content, { operation: 'update', targetId, targetRevision: 1, title: 'Releases' })

    const [onRecord, onTopic] = await repo.syncSuggestions(DEF_ORG, DAEMON, [update(about.id), update(topicId)])
    const byTarget = new Map([onRecord!, onTopic!].map((row) => [row.targetArtifactId, row]))
    expect(byTarget.get(about.id)).toMatchObject({ state: 'rejected', reviewReason: RECORD_TARGET_REFUSAL })
    expect(byTarget.get(topicId)).toMatchObject({ state: 'pending', reviewReason: null })

    const pending = byTarget.get(topicId)!
    const accepted = await repo.acceptKnowledgeSuggestion(
      DEF_ORG,
      pending.id,
      { title: 'Releases', content, summary: null, tags: [] },
      organizationSuggestionSnapshotToken(pending)
    )
    expect(accepted.outcome).toBe('target_missing')
    expect((await prisma.organizationKnowledge.findUniqueOrThrow({ where: { id: topicId } })).currentRevision).toBe(1)
  })
})

describe('the accept path records who stood behind the revision', () => {
  const body = (content: string) => ({ title: 'Escalation path', content, summary: null, tags: [] })

  it('writes reviewed for an owner’s acceptance, with a reviewer and without one', async () => {
    const writer = await agent()
    const repo = new PgOrganizationKnowledgeRepo(prisma)
    const [signed, unsigned] = await repo.syncSuggestions(DEF_ORG, DAEMON, [
      suggestion(writer, 'reviewed by an owner'),
      suggestion(writer, 'reviewed with no user recorded')
    ])
    const bySigned = signed!.digest === sha('reviewed by an owner') ? [signed!, unsigned!] : [unsigned!, signed!]

    const withReviewer = await repo.acceptKnowledgeSuggestion(
      DEF_ORG,
      bySigned[0]!.id,
      body('reviewed by an owner'),
      organizationSuggestionSnapshotToken(bySigned[0]!),
      'user-owner'
    )
    const withoutReviewer = await repo.acceptKnowledgeSuggestion(
      DEF_ORG,
      bySigned[1]!.id,
      body('reviewed with no user recorded'),
      organizationSuggestionSnapshotToken(bySigned[1]!)
    )

    expect(withReviewer.outcome).toBe('accepted')
    expect(withoutReviewer.outcome).toBe('accepted')
    expect(await publications(withReviewer.suggestion.acceptedArtifactId!)).toEqual(['reviewed'])
    expect(await publications(withoutReviewer.suggestion.acceptedArtifactId!)).toEqual(['reviewed'])
    const unsignedRevision = await prisma.organizationKnowledgeRevision.findFirstOrThrow({
      where: { knowledgeId: withoutReviewer.suggestion.acceptedArtifactId! }
    })
    expect(unsignedRevision.reviewedByUserId).toBeNull()
  })

  it('writes automatic for a marked acceptance and reviewed for an owner’s revision of that entry', async () => {
    const writer = await agent(true)
    const repo = new PgOrganizationKnowledgeRepo(prisma)
    const now = new Date()
    const limit = { now, since: new Date(now.getTime() - 86_400_000), max: 50 }
    const [first] = await repo.syncSuggestions(DEF_ORG, DAEMON, [suggestion(writer, 'published without review')])
    const published = await repo.publishKnowledgeSuggestion(
      DEF_ORG,
      first!.id,
      body('published without review'),
      organizationSuggestionSnapshotToken(first!),
      limit
    )
    expect(published.outcome).toBe('accepted')
    const entryId = published.suggestion.acceptedArtifactId!

    const [second] = await repo.syncSuggestions(DEF_ORG, DAEMON, [
      suggestion(writer, 'revised without review', { operation: 'update', targetId: entryId, targetRevision: 1 })
    ])
    const revised = await repo.publishKnowledgeSuggestion(
      DEF_ORG,
      second!.id,
      body('revised without review'),
      organizationSuggestionSnapshotToken(second!),
      limit
    )
    expect(revised.outcome).toBe('accepted')
    const [third] = await repo.syncSuggestions(DEF_ORG, DAEMON, [
      suggestion(writer, 'revised by an owner', { operation: 'update', targetId: entryId, targetRevision: 2 })
    ])
    const reviewed = await repo.acceptKnowledgeSuggestion(
      DEF_ORG,
      third!.id,
      body('revised by an owner'),
      organizationSuggestionSnapshotToken(third!),
      'user-owner'
    )
    expect(reviewed.outcome).toBe('accepted')

    expect(await publications(entryId)).toEqual(['automatic', 'automatic', 'reviewed'])
    // The column agrees with what the reader still derives from the suggestion's mark.
    const revisions = await repo.listKnowledgeRevisions(entryId)
    expect(revisions.map((row) => [row.revision, row.publication, row.autoPublished])).toEqual([
      [3, 'reviewed', false],
      [2, 'automatic', true],
      [1, 'automatic', true]
    ])
  })
})
