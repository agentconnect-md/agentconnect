// The Handbook's read side (organization-handbook.md §5, §7, §9): the fact index beside every revision, its rebuild, line search, reads by day, and the console's three reads.
import { createHash, randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import { PrismaPg } from '@prisma/adapter-pg'
import { prisma } from '../setup.db.js'
import { seedAgent, seedDaemon } from '../fixtures/seed.js'
import { buildHttpApp, type HttpApp } from '../fakes/build-http.js'
import { FakeClock } from '../fakes/fake-clock.js'
import { OrgId } from '../../src/domain/ids.js'
import { PrismaClient } from '../../src/generated/prisma/client.js'
import type { HandbookRepo } from '../../src/persistence/ports.js'
import { DEFAULT_ORG_ID } from '../../prisma/seed.js'
import { HandbookReads } from '../../src/organization-knowledge/handbook.js'
import { HandbookIndexSweeper } from '../../src/organization-knowledge/handbook-index-sweeper.js'
import { PgHandbookRepo, TopicPageTooLargeError } from '../../src/persistence/repositories/handbook.repo.js'
import { PgOrganizationKnowledgeRepo } from '../../src/persistence/repositories/organization-knowledge.repo.js'
import { PgOrganizationRecordRepo } from '../../src/persistence/repositories/organization-record.repo.js'

const ORG = `/api/v1/orgs/${DEFAULT_ORG_ID}`
const DEF_ORG = OrgId(DEFAULT_ORG_ID)
const DAEMON = 'd0d0d0d0-dddd-4ddd-8ddd-dddddddd7c02'
const sha = (text: string) => `sha256:${createHash('sha256').update(text).digest('hex')}`

const TUESDAY = '- Production releases are cut on Tuesdays (#release-train, 2026-12-10)'
const STAGING =
  '- The staging database is reset every night (example-org/example-service runbook, 2026-11-30) (inferred)'
const RELEASES = `# Releases\n\n${TUESDAY}\n\n## Environments\n${STAGING}\n`
const PEOPLE = [
  '# People',
  '',
  '## Alice (@alice on Slack) `user:user-alice`',
  'Role: release manager (self, 2026-10-02)',
  'Works on: the release train (#release-train, 2026-12-01)',
  '',
  '## Bob (@bob on Slack) `user:user-bob`',
  'Role: release manager (self, 2026-10-03)',
  ''
].join('\n')
const ABOUT = '# About\nExample builds release tooling for small teams (self, 2026-10-01)\n'

const repo = new PgHandbookRepo(prisma)
const reads = new HandbookReads(repo)
const record = new PgOrganizationRecordRepo(prisma)
const PROMOTION = { source: 'promotion' as const }

let running: HttpApp | undefined
afterEach(async () => {
  await running?.close()
  running = undefined
})

function app(): HttpApp {
  running = buildHttpApp(prisma)
  return running
}

async function agent(data: { knowledgeScope?: 'all' | 'selected'; knowledgeEntryIds?: string[] } = {}) {
  if (!(await prisma.daemon.findUnique({ where: { id: DAEMON } }))) await seedDaemon(prisma, DAEMON)
  const id = randomUUID()
  await seedAgent(prisma, id, { daemonId: DAEMON })
  if (data.knowledgeScope) await prisma.agent.update({ where: { id }, data })
  return id
}

async function topic(slug: string, content = RELEASES, description = `About ${slug}`) {
  const page = await repo.putTopicPage(DEF_ORG, { slug, title: slug, description, content }, PROMOTION)
  return page!
}

/** An agent's write of a record entry, as the record frames make it. */
async function writeRecord(kind: 'organization' | 'channels' | 'people', content: string) {
  const sourceAgentId = await agent()
  const current = await record.read(DEF_ORG, kind, { sourceAgentId })
  const written = await record.write(DEF_ORG, kind, {
    baseRevision: current!.entry.currentRevision,
    content,
    provenance: { source: 'agent', sourceAgentId, writerKind: 'conversation' },
    optOut: { mark: [], lift: [] },
    now: new Date('2026-12-19T10:00:00Z')
  })
  if (written.outcome !== 'written') throw new Error(`record write: ${written.outcome}`)
  return written.entry
}

/** A revision written with no index beside it, as a replica that predates the index writes one. */
async function unindexedRevision(pageId: string, content: string): Promise<void> {
  const page = await prisma.organizationKnowledge.findUniqueOrThrow({ where: { id: pageId } })
  const revision = page.currentRevision + 1
  await prisma.organizationKnowledgeRevision.create({
    data: { knowledgeId: pageId, revision, content, digest: sha(content), source: 'agent' }
  })
  await prisma.organizationKnowledge.update({ where: { id: pageId }, data: { currentRevision: revision } })
}

/** An agent People names as a reader, as an assistant-mode agent is. */
async function peopleReader(): Promise<string> {
  const id = await agent()
  const people = await prisma.organizationKnowledge.findFirstOrThrow({ where: { kind: 'people' } })
  await prisma.organizationKnowledge.update({ where: { id: people.id }, data: { readers: [...people.readers, id] } })
  return id
}

const facts = (pageId: string) =>
  prisma.handbookFact.findMany({ where: { pageId }, orderBy: [{ text: 'asc' }, { subject: 'asc' }] })
const locations = async (pageId: string) =>
  (
    await prisma.handbookFactLocation.findMany({
      where: { fact: { pageId } },
      orderBy: [{ revision: 'asc' }, { line: 'asc' }]
    })
  ).map((row) => `${row.revision}:${row.line}:${row.factId}`)
const search = (query: string, agentId: string, audience: 'members' | 'outsiders' | 'unknown' = 'members') =>
  reads.search(DEF_ORG, query, { agentId }, audience, 10)

describe('a topic page in the repository', () => {
  it('is stored with its slug and description, and its fact lines are indexed in the same write', async () => {
    const page = await topic('releases', RELEASES, 'How and when releases go out')
    expect(page).toMatchObject({
      kind: 'topic',
      slug: 'releases',
      description: 'How and when releases go out',
      currentRevision: 1,
      source: 'promotion',
      publication: 'unknown'
    })
    expect(await repo.listFacts(DEF_ORG, page.id)).toMatchObject([
      {
        line: 3,
        subject: '',
        text: 'Production releases are cut on Tuesdays',
        source: '#release-train',
        date: '2026-12-10',
        status: 'active',
        takesEvidence: true,
        protectedBy: null
      },
      {
        line: 6,
        subject: 'Environments',
        text: 'The staging database is reset every night',
        source: 'example-org/example-service runbook',
        date: '2026-11-30'
      }
    ])
    expect(await repo.getTopic(DEF_ORG, { slug: 'releases' })).toMatchObject({ id: page.id })
    expect(await repo.getTopic(DEF_ORG, { slug: 'Releases' })).toBeNull()
  })

  it('keeps each fact id across revisions: a marker change, a reworded line, a line that leaves and returns', async () => {
    const page = await topic('releases')
    const [tuesday, staging] = await facts(page.id)

    await topic('releases', RELEASES.replace(TUESDAY, `${TUESDAY} (disputed)`))
    expect(await prisma.handbookFact.findUniqueOrThrow({ where: { id: tuesday!.id } })).toMatchObject({
      status: 'disputed'
    })

    const at = new Date('2026-12-19T12:00:00Z')
    await repo.putTopicPage(
      DEF_ORG,
      { slug: 'releases', title: 'releases', content: RELEASES.replace('Tuesdays', 'Wednesdays') },
      PROMOTION,
      at
    )
    expect(await prisma.handbookFact.findUniqueOrThrow({ where: { id: tuesday!.id } })).toMatchObject({
      status: 'retired',
      retiredAt: at,
      retiredBy: 'evidence'
    })
    const current = await repo.listFacts(DEF_ORG, page.id)
    expect(current.map((fact) => fact.text)).toEqual([
      'Production releases are cut on Wednesdays',
      'The staging database is reset every night'
    ])
    expect(current[0]!.id).not.toBe(tuesday!.id)
    expect(current[1]!.id).toBe(staging!.id)

    // A person restores the first revision: the old fact is active again and theirs.
    const restored = await repo.putTopicPage(
      DEF_ORG,
      { slug: 'releases', title: 'releases', content: RELEASES, expectedRevision: 3 },
      { source: 'manual', createdByUserId: 'user-owner' }
    )
    expect(restored).toMatchObject({ currentRevision: 4, publication: 'manual' })
    expect(await prisma.handbookFact.findUniqueOrThrow({ where: { id: tuesday!.id } })).toMatchObject({
      status: 'active',
      retiredAt: null,
      retiredBy: null,
      protectedBy: 'user-owner'
    })
    expect(await prisma.handbookFact.findUniqueOrThrow({ where: { id: staging!.id } })).toMatchObject({
      protectedBy: null
    })
    expect(await prisma.handbookFact.count({ where: { pageId: page.id } })).toBe(3)
  })

  it('refuses a stale revision and a page over 16 KB, and writes nothing', async () => {
    const page = await topic('releases')
    expect(
      await repo.putTopicPage(
        DEF_ORG,
        { slug: 'releases', title: 'releases', content: `${RELEASES}more\n`, expectedRevision: 7 },
        PROMOTION
      )
    ).toBeNull()
    await expect(
      repo.putTopicPage(DEF_ORG, { slug: 'big', title: 'Big', content: `# Big\n${'x'.repeat(16 * 1024)}` }, PROMOTION)
    ).rejects.toBeInstanceOf(TopicPageTooLargeError)
    expect(await prisma.organizationKnowledge.count({ where: { kind: 'topic' } })).toBe(1)
    expect(await prisma.organizationKnowledgeRevision.count({ where: { knowledgeId: page.id } })).toBe(1)
  })

  it('keeps one organization out of another', async () => {
    const other = await prisma.org.create({ data: { slug: `handbook-${randomUUID().slice(0, 8)}` } })
    const page = await topic('releases')
    const foreign = await repo.putTopicPage(
      OrgId(other.id),
      { slug: 'releases', title: 'Releases', content: RELEASES },
      PROMOTION
    )
    expect(foreign!.id).not.toBe(page.id)
    expect(await repo.getTopic(OrgId(other.id), { id: page.id })).toBeNull()
    expect(await repo.listFacts(OrgId(other.id), page.id)).toEqual([])
    expect((await repo.listTopics(OrgId(other.id), { since: new Date(0) })).map((t) => t.id)).toEqual([foreign!.id])
    await repo.recordRead(OrgId(other.id), page.id, await agent(), new Date('2026-12-19T00:00:00Z'))
    expect(await prisma.handbookUse.count()).toBe(0)
  })
})

describe('the core entries in the fact index', () => {
  it('index every write of About, Channels and People for search only, under the person on People', async () => {
    const people = await writeRecord('people', PEOPLE)
    const rows = await repo.listFacts(DEF_ORG, people.id)
    expect(rows.map((fact) => [fact.line, fact.subject, fact.text, fact.takesEvidence])).toEqual([
      [4, 'user:user-alice', 'Role: release manager', false],
      [5, 'user:user-alice', 'Works on: the release train', false],
      [8, 'user:user-bob', 'Role: release manager', false]
    ])
    const channels = await writeRecord(
      'channels',
      '# Channels\n- [slack] release-train: release decisions (#release-train, 2026-10-17)\n'
    )
    expect(await repo.listFacts(DEF_ORG, channels.id)).toMatchObject([
      { text: '[slack] release-train: release decisions', takesEvidence: false }
    ])
    // The record's first revisions hold a title alone, so they index nothing.
    const about = await prisma.organizationKnowledge.findFirstOrThrow({ where: { kind: 'organization' } })
    expect(await prisma.handbookFact.count({ where: { pageId: about.id } })).toBe(0)
  })

  it('delete a row when its line leaves the entry, and keep the ids of the lines that stay', async () => {
    const people = await writeRecord('people', PEOPLE)
    const before = await facts(people.id)
    const bob = before.find((fact) => fact.subject === 'user:user-bob')!

    // Alice removes her card.
    await writeRecord('people', PEOPLE.slice(0, PEOPLE.indexOf('## Alice')) + PEOPLE.slice(PEOPLE.indexOf('## Bob')))
    const after = await facts(people.id)
    expect(after.map((fact) => fact.id)).toEqual([bob.id])
    expect(after.every((fact) => fact.status === 'active' && fact.retiredAt === null)).toBe(true)
    expect(await search('release manager', await peopleReader())).toMatchObject([
      { id: bob.id, section: 'Bob (@bob on Slack)' }
    ])
    // People goes to the agents it names, and the line search gives it to no other.
    expect(await search('release manager', await agent())).toEqual([])
  })
})

describe('a rebuild of the fact index', () => {
  it('derives the locations again and changes no id, status or protection, however often it runs', async () => {
    const page = await topic('releases')
    await topic('releases', RELEASES.replace(TUESDAY, `${TUESDAY} (disputed)`))
    await repo.putTopicPage(
      DEF_ORG,
      {
        slug: 'releases',
        title: 'releases',
        content: `${RELEASES}- Hotfixes ship any day (#release-train, 2026-12-18)\n`
      },
      { source: 'manual', createdByUserId: 'user-owner' }
    )
    const people = await writeRecord('people', PEOPLE)
    const snapshot = async () => ({
      facts: [...(await facts(page.id)), ...(await facts(people.id))],
      locations: [...(await locations(page.id)), ...(await locations(people.id))]
    })
    const before = await snapshot()
    expect(before.facts.find((fact) => fact.text === 'Hotfixes ship any day')).toMatchObject({
      protectedBy: 'user-owner'
    })

    await prisma.handbookFactLocation.deleteMany()
    const first = await repo.rebuild(DEF_ORG)
    expect(first.pages).toBe(4)
    expect(await snapshot()).toEqual(before)
    expect(await repo.rebuild(DEF_ORG)).toEqual(first)
    expect(await snapshot()).toEqual(before)
  })

  it('fills an empty index from the revisions, with a retired fact for a topic line that left', async () => {
    const page = await topic('releases')
    await topic('releases', RELEASES.replace(`${TUESDAY}\n`, ''))
    await prisma.handbookFact.deleteMany()

    await repo.rebuild(DEF_ORG, page.id)
    expect((await facts(page.id)).map((fact) => [fact.text, fact.status])).toEqual([
      ['Production releases are cut on Tuesdays', 'retired'],
      ['The staging database is reset every night', 'active']
    ])
    expect((await repo.listFacts(DEF_ORG, page.id)).map((fact) => fact.text)).toEqual([
      'The staging database is reset every night'
    ])
  })
})

describe('a revision written without the index', () => {
  it('shows no line of that page until it is indexed, then the new lines and none that left', async () => {
    const people = await writeRecord('people', PEOPLE)
    const reader = await peopleReader()
    expect((await search('train', reader)).map((hit) => hit.text)).toEqual(['Works on: the release train'])

    await unindexedRevision(
      people.id,
      '# People\n\n## Bob (@bob on Slack) `user:user-bob`\nAsk about: deploy windows (self, 2026-12-12)\n'
    )
    // The removed line must not be served from the old revision's rows.
    expect(await search('train', reader)).toEqual([])
    expect(await search('deploy windows', reader)).toEqual([])
    expect(await repo.listFacts(DEF_ORG, people.id)).toEqual([])

    const sweeper = new HandbookIndexSweeper(repo, new FakeClock(Date.parse('2026-12-19T12:00:00Z')))
    await sweeper.tick()
    sweeper.stop()
    expect((await search('deploy windows', reader)).map((hit) => hit.text)).toEqual(['Ask about: deploy windows'])
    expect(await search('train', reader)).toEqual([])
    expect(await prisma.handbookFact.count({ where: { pageId: people.id } })).toBe(1)
  })

  it('is found in id order across batches, and a page with no fact line does not stop the pass', async () => {
    await writeRecord('people', PEOPLE)
    await prisma.handbookFact.deleteMany()
    const first = await repo.indexStalePages({ limit: 2 })
    expect(first.pages).toBe(2)
    const second = await repo.indexStalePages({ limit: 2, after: first.last! })
    expect(second.pages).toBe(1)
    expect(await prisma.handbookFact.count()).toBe(3)
    // About and Channels hold a title alone, so they are looked at again and written nothing.
    expect((await repo.indexStalePages()).pages).toBe(2)
    expect(await prisma.handbookFact.count()).toBe(3)
  })
})

describe('line search over the fact index', () => {
  it('finds lines by any term, ranked, with each line\u2019s page and section', async () => {
    const page = await topic('releases')
    await writeRecord('organization', ABOUT)
    const reader = await agent()

    const hits = await search('When is the staging database reset?', reader)
    expect(hits[0]).toMatchObject({
      text: 'The staging database is reset every night',
      source: 'example-org/example-service runbook',
      date: '2026-11-30',
      status: 'active',
      section: 'Environments',
      page: { id: page.id, kind: 'topic', slug: 'releases' }
    })
    expect((await search('release tooling', reader)).map((hit) => [hit.page.kind, hit.section])).toContainEqual([
      'organization',
      null
    ])
    expect(await search('parental leave policy', reader)).toEqual([])
  })

  it('finds a two-character Chinese term inside a longer sentence through the database', async () => {
    await topic(
      'fabu',
      '# 发布\n\n- 生产环境的发布在每周二进行 (#release-train, 2026-12-10)\n- 值班工程师通过事故频道收到告警 (#ops, 2026-12-02)\n'
    )
    const reader = await agent()
    expect((await search('发布', reader)).map((hit) => hit.text)).toEqual(['生产环境的发布在每周二进行'])
    expect((await search('生产环境什么时候发布', reader))[0]).toMatchObject({ text: '生产环境的发布在每周二进行' })
    expect((await search('值班', reader)).map((hit) => hit.text)).toEqual(['值班工程师通过事故频道收到告警'])
  })

  it('leaves out a retired line and shows a disputed one with its status', async () => {
    await topic('releases')
    await topic('releases', `# Releases\n\n${STAGING} (disputed)\n`)
    const reader = await agent()
    expect(await search('production releases Tuesdays', reader)).toEqual([])
    expect(await search('staging database', reader)).toMatchObject([{ status: 'disputed' }])
  })

  it("applies each page's readers and the agent's own scope", async () => {
    const page = await topic('releases')
    const reader = await agent()
    const outsider = await agent()
    await prisma.organizationKnowledge.update({
      where: { id: page.id },
      data: { visibility: 'selected', readers: [reader] }
    })
    expect(await search('staging database', reader)).toHaveLength(1)
    expect(await search('staging database', outsider)).toEqual([])

    await prisma.organizationKnowledge.update({ where: { id: page.id }, data: { visibility: 'all', readers: [] } })
    const narrowed = { agentId: outsider, entryIds: [] as string[] }
    expect(await reads.search(DEF_ORG, 'staging database', narrowed, 'members', 10)).toEqual([])
    expect(
      await reads.search(DEF_ORG, 'staging database', { ...narrowed, entryIds: [page.id] }, 'members', 10)
    ).toHaveLength(1)
  })

  it('withholds topic pages and People with people from outside or an unknown audience, and keeps About', async () => {
    await topic('releases')
    await writeRecord('people', PEOPLE)
    await writeRecord('organization', ABOUT)
    const reader = await peopleReader()
    expect((await search('release', reader)).map((hit) => hit.page.kind).sort()).toEqual([
      'organization',
      'people',
      'people',
      'people',
      'topic'
    ])
    for (const audience of ['outsiders', 'unknown'] as const)
      expect((await search('release', reader, audience)).map((hit) => hit.page.kind)).toEqual(['organization'])
  })

  it('leaves the document search as it was, beside it', async () => {
    const page = await topic('releases')
    const found = await new PgOrganizationKnowledgeRepo(prisma).searchKnowledge(DEF_ORG, {
      query: 'staging database',
      limit: 5
    })
    expect(found.map((row) => [row.id, row.kind, row.content])).toEqual([[page.id, 'topic', RELEASES]])
  })
})

/** The repository with one write landing right after the named read returns, as a concurrent edit does. */
function withEditAfter(method: 'listPages' | 'searchFacts', edit: () => Promise<unknown>): HandbookRepo {
  let pending: (() => Promise<unknown>) | undefined = edit
  return new Proxy(repo, {
    get(target, prop) {
      const value: unknown = Reflect.get(target, prop, target)
      if (typeof value !== 'function') return value
      return async (...args: unknown[]) => {
        const out: unknown = await (value as (...a: unknown[]) => Promise<unknown>).apply(target, args)
        if (prop === method && pending) {
          const run = pending
          pending = undefined
          await run()
        }
        return out
      }
    }
  })
}

/** A client whose next read of a knowledge row is followed by a write before its next statement, which is where a concurrent edit can land. */
function clientWithEditAfterPageRow(edit: () => Promise<unknown>): PrismaClient {
  const base = new PrismaPg({ connectionString: process.env.DATABASE_URL! })
  let pending: (() => Promise<unknown>) | undefined = edit
  return new PrismaClient({
    adapter: {
      provider: base.provider,
      adapterName: base.adapterName,
      connect: async () => {
        const adapter = await base.connect()
        return new Proxy(adapter, {
          get(target, prop) {
            const value: unknown = Reflect.get(target, prop, target)
            if (typeof value !== 'function') return value
            if (prop !== 'queryRaw') return value.bind(target)
            return async (query: { sql: string }) => {
              const out: unknown = await (value as (q: unknown) => Promise<unknown>).call(target, query)
              if (pending && /FROM "public"\."organization_knowledge" /.test(query.sql)) {
                const run = pending
                pending = undefined
                await run()
              }
              return out
            }
          }
        })
      }
    }
  })
}

describe('an edit that lands in the middle of a read', () => {
  it('leaves a People line under its own person when another card moves up into its place', async () => {
    await writeRecord('people', PEOPLE)
    const reader = await peopleReader()
    // Alice's card goes, so Bob's heading now stands above the line number her fact had.
    const racing = new HandbookReads(
      withEditAfter('searchFacts', () =>
        writeRecord('people', PEOPLE.slice(0, PEOPLE.indexOf('## Alice')) + PEOPLE.slice(PEOPLE.indexOf('## Bob')))
      )
    )
    const hits = await racing.search(DEF_ORG, 'train', { agentId: reader }, 'members', 10)
    expect(hits.map((hit) => [hit.text, hit.section])).toEqual([
      ['Works on: the release train', 'Alice (@alice on Slack)']
    ])
    // The next search reads the entry as it now stands.
    expect(await search('train', reader)).toEqual([])
  })

  it('gives no line of a page whose readers were narrowed, and its text changed, after the reader was let in', async () => {
    const page = await topic('releases')
    const reader = await agent()
    const other = await agent()
    const racing = new HandbookReads(
      withEditAfter('listPages', () =>
        repo.putTopicPage(
          DEF_ORG,
          {
            slug: 'releases',
            title: 'releases',
            content: `${RELEASES}- The acquisition closes in March (#leadership, 2026-12-18)\n`,
            visibility: { visibility: 'selected', readers: [other] }
          },
          PROMOTION
        )
      )
    )
    expect(await racing.search(DEF_ORG, 'acquisition closes', { agentId: reader }, 'members', 10)).toEqual([])
    expect(await racing.search(DEF_ORG, 'staging database', { agentId: reader }, 'members', 10)).toEqual([])
    expect((await search('acquisition closes', other)).map((hit) => hit.page.id)).toEqual([page.id])
  })

  it('reads a topic page whole from the revision its reader list belongs to', async () => {
    const page = await topic('releases')
    const reader = await agent()
    const other = await agent()
    const secret = `${RELEASES}- The acquisition closes in March (#leadership, 2026-12-18)\n`
    const client = clientWithEditAfterPageRow(() =>
      repo.putTopicPage(
        DEF_ORG,
        {
          slug: 'releases',
          title: 'releases',
          content: secret,
          visibility: { visibility: 'selected', readers: [other] }
        },
        PROMOTION
      )
    )
    try {
      const racing = new HandbookReads(new PgHandbookRepo(client))
      const read = await racing.topic(DEF_ORG, 'releases', { agentId: reader }, 'members')
      // The reader was let in by revision 1's reader list, so revision 1 is what it gets.
      expect(read).toMatchObject({ status: 'ok', page: { id: page.id, currentRevision: 1, content: RELEASES } })
      expect(await racing.topic(DEF_ORG, 'releases', { agentId: reader }, 'members')).toEqual({ status: 'not_found' })
      expect(await racing.topic(DEF_ORG, 'releases', { agentId: other }, 'members')).toMatchObject({
        status: 'ok',
        page: { currentRevision: 2, content: secret }
      })
    } finally {
      await client.$disconnect()
    }
  })

  it('lists a topic page\u2019s facts at the revision whose text it shows', async () => {
    const page = await topic('releases')
    const moved = `# Releases\n\n## Environments\n${STAGING}\n\n## Cadence\n${TUESDAY}\n`
    const before = await repo.getTopic(DEF_ORG, { id: page.id })
    await topic('releases', moved)
    // Moving a line to another section retires its fact; the revision it stood in still lists it, as it is now.
    expect(
      (await repo.listFacts(DEF_ORG, page.id, before!.currentRevision)).map((fact) => [fact.line, fact.status])
    ).toEqual([
      [3, 'retired'],
      [6, 'active']
    ])
    expect((await repo.listFacts(DEF_ORG, page.id)).map((fact) => [fact.line, fact.text])).toEqual([
      [4, 'The staging database is reset every night'],
      [7, 'Production releases are cut on Tuesdays']
    ])
  })
})

describe('reads by day', () => {
  it('count one row per page, agent and day, and feed the map\u2019s order', async () => {
    const releases = await topic('releases')
    const onCall = await topic('on-call', '# On call\n- The primary is paged first (#ops, 2026-12-01)\n')
    const reader = await agent()
    const other = await agent()
    const day = new Date('2026-12-19T08:00:00Z')

    await repo.recordRead(DEF_ORG, onCall.id, reader, day)
    await repo.recordRead(DEF_ORG, onCall.id, reader, new Date('2026-12-19T23:59:00Z'))
    await repo.recordRead(DEF_ORG, onCall.id, reader, new Date('2026-12-20T00:01:00Z'))
    for (let i = 0; i < 5; i++) await repo.recordRead(DEF_ORG, releases.id, other, day)
    // A read before the window counts for nobody.
    await repo.recordRead(DEF_ORG, releases.id, reader, new Date('2026-10-01T00:00:00Z'))

    expect(
      (
        await prisma.handbookUse.findMany({ where: { agentId: reader, pageId: onCall.id }, orderBy: { day: 'asc' } })
      ).map((row) => [row.day.toISOString().slice(0, 10), row.reads])
    ).toEqual([
      ['2026-12-19', 2],
      ['2026-12-20', 1]
    ])
    const now = new Date('2026-12-20T12:00:00Z')
    const map = await reads.map(DEF_ORG, { agentId: reader }, 'members', now)
    expect(map.topics.map((t) => [t.slug, t.readerReads, t.orgReads])).toEqual([
      ['on-call', 3, 3],
      ['releases', 0, 5]
    ])
    expect((await reads.map(DEF_ORG, { agentId: other }, 'members', now)).topics.map((t) => t.slug)).toEqual([
      'releases',
      'on-call'
    ])
    expect((await reads.topics(DEF_ORG, now)).map((t) => [t.slug, t.orgReads])).toEqual([
      ['releases', 5],
      ['on-call', 3]
    ])
  })
})

describe('the console\u2019s Handbook reads', () => {
  it('lists topics most read first with their counts', async () => {
    const releases = await topic('releases', RELEASES.replace(TUESDAY, `${TUESDAY} (disputed)`), 'How releases go out')
    await topic('on-call', '# On call\n- The primary is paged first (#ops, 2026-12-01)\n')
    // The core entries are pages of the Handbook and no topic.
    await writeRecord('people', PEOPLE)
    const reader = await agent()
    await repo.recordRead(DEF_ORG, releases.id, reader, new Date())

    const reply = await app().app.inject({ method: 'GET', url: `${ORG}/handbook/topics` })
    expect(reply.statusCode).toBe(200)
    expect(reply.json()).toMatchObject([
      {
        id: releases.id,
        slug: 'releases',
        title: 'releases',
        description: 'How releases go out',
        visibility: 'all',
        currentRevision: 1,
        factCount: 2,
        disputedCount: 1,
        staleCount: 0,
        reads: 1
      },
      { slug: 'on-call', factCount: 1, disputedCount: 0, sources: [{ source: '#ops', facts: 1 }], reads: 0 }
    ])
    expect(reply.json()).toHaveLength(2)
    // Every counted fact stands under exactly one source.
    const [first] = reply.json() as { factCount: number; sources: { source: string; facts: number }[] }[]
    expect(first!.sources).toContainEqual({ source: '#release-train', facts: 1 })
    expect(first!.sources.reduce((sum, entry) => sum + entry.facts, 0)).toBe(first!.factCount)
  })

  it('reads one topic page with each fact\u2019s status, source and date', async () => {
    const page = await topic('releases', RELEASES.replace(TUESDAY, `${TUESDAY} (disputed)`))
    const a = app()
    const reply = await a.app.inject({ method: 'GET', url: `${ORG}/handbook/topics/${page.id}` })
    expect(reply.statusCode).toBe(200)
    expect(reply.json()).toMatchObject({
      id: page.id,
      slug: 'releases',
      content: RELEASES.replace(TUESDAY, `${TUESDAY} (disputed)`),
      source: 'promotion',
      factCount: 2,
      disputedCount: 1,
      facts: [
        {
          line: 3,
          section: '',
          text: 'Production releases are cut on Tuesdays',
          source: '#release-train',
          date: '2026-12-10',
          status: 'disputed',
          protectedBy: null,
          lastConfirmedAt: null
        },
        {
          line: 6,
          section: 'Environments',
          text: 'The staging database is reset every night',
          source: 'example-org/example-service runbook',
          date: '2026-11-30',
          status: 'active'
        }
      ]
    })
    const [first] = (reply.json() as { facts: { id: string }[] }).facts
    expect(first!.id).toBe((await facts(page.id))[0]!.id)
    // A console read is no agent's read.
    expect(await prisma.handbookUse.count()).toBe(0)
  })

  it('answers 404 for an id that is no topic of this organization and 400 for one that is no id', async () => {
    const other = await prisma.org.create({ data: { slug: `handbook-${randomUUID().slice(0, 8)}` } })
    const foreign = await repo.putTopicPage(OrgId(other.id), { slug: 'x', title: 'X', content: RELEASES }, PROMOTION)
    const people = await writeRecord('people', PEOPLE)
    const a = app()
    for (const id of [foreign!.id, people.id, randomUUID()])
      expect((await a.app.inject({ method: 'GET', url: `${ORG}/handbook/topics/${id}` })).statusCode).toBe(404)
    expect((await a.app.inject({ method: 'GET', url: `${ORG}/handbook/topics/not-an-id` })).statusCode).toBe(400)
  })

  it('renders the map for a picked reader, with where its budget ran out', async () => {
    for (let i = 0; i < 80; i++)
      await topic(
        `topic-${String(i).padStart(2, '0')}`,
        RELEASES,
        `What the team agreed about subject number ${i}, in one line`
      )
    const favourite = await repo.getTopic(DEF_ORG, { slug: 'topic-77' })
    const reader = await agent()
    await repo.recordRead(DEF_ORG, favourite!.id, reader, new Date())
    const a = app()

    const reply = await a.app.inject({ method: 'GET', url: `${ORG}/handbook/map?agentId=${reader}` })
    expect(reply.statusCode).toBe(200)
    const map = reply.json() as {
      text: string
      bytes: number
      budgetBytes: number
      shown: number
      withheld: boolean
      topics: { slug: string; inMap: boolean; readerReads: number }[]
    }
    expect(map).toMatchObject({ agentId: reader, audience: 'members', withheld: false, budgetBytes: 4096 })
    expect(map.bytes).toBe(Buffer.byteLength(map.text))
    expect(map.bytes).toBeLessThanOrEqual(4096)
    expect(map.topics).toHaveLength(80)
    expect(map.topics[0]).toMatchObject({ slug: 'topic-77', readerReads: 1, inMap: true })
    expect(map.shown).toBeLessThan(80)
    expect(map.topics.filter((t) => t.inMap)).toHaveLength(map.shown)
    expect(map.topics.findIndex((t) => !t.inMap)).toBe(map.shown)
    const lines = map.text.split('\n')
    expect(lines[0]).toBe('- topic-77: What the team agreed about subject number 77, in one line (2 facts)')
    expect(lines[lines.length - 1]).toBe(`and ${80 - map.shown} more topics; use \`findKnowledge\``)

    // Another agent has read nothing, so its map starts elsewhere: the cut belongs to a reader.
    const other = await agent()
    const theirs = (
      await a.app.inject({ method: 'GET', url: `${ORG}/handbook/map?agentId=${other}` })
    ).json() as typeof map
    expect(theirs.topics[0]!.slug).toBe('topic-77')
    expect(theirs.topics[0]!.readerReads).toBe(0)
  })

  it('gives a narrowed agent only its pages, withholds the map from outside audiences, and needs a reader', async () => {
    const releases = await topic('releases')
    await topic('on-call', '# On call\n- The primary is paged first (#ops, 2026-12-01)\n')
    const narrowed = await agent({ knowledgeScope: 'selected', knowledgeEntryIds: [releases.id] })
    const a = app()
    const get = async (query: string) => a.app.inject({ method: 'GET', url: `${ORG}/handbook/map?${query}` })

    const map = (await get(`agentId=${narrowed}`)).json() as { text: string; topics: { slug: string }[] }
    expect(map.topics.map((t) => t.slug)).toEqual(['releases'])
    expect(map.text).toBe('- releases: About releases (2 facts)')

    for (const audience of ['outsiders', 'unknown']) {
      const withheld = await get(`agentId=${narrowed}&audience=${audience}`)
      expect(withheld.json()).toMatchObject({ withheld: true, text: '', bytes: 0, shown: 0, topics: [] })
    }
    expect((await get('')).statusCode).toBe(400)
    expect((await get(`agentId=${randomUUID()}`)).statusCode).toBe(404)
  })

  it('documents the three reads', async () => {
    const reply = await app().app.inject({ method: 'GET', url: '/api/v1/openapi.json' })
    const doc = reply.json() as {
      paths: Record<string, { get?: { operationId?: string; tags?: string[]; summary?: string; description?: string } }>
    }
    const expected: [string, string][] = [
      ['/orgs/{orgId}/handbook/topics', 'listHandbookTopics'],
      ['/orgs/{orgId}/handbook/topics/{id}', 'getHandbookTopic'],
      ['/orgs/{orgId}/handbook/map', 'renderHandbookMap']
    ]
    for (const [path, operationId] of expected) {
      const op = Object.entries(doc.paths).find(([key]) => key.endsWith(path))?.[1]?.get
      expect(op, path).toMatchObject({ operationId, tags: ['Organization knowledge'] })
      expect(op?.summary).toBeTruthy()
      expect(op?.description).toBeTruthy()
    }
  })
})
