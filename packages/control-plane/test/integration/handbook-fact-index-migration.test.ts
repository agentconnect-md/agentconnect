// The Handbook's read-side tables (organization-handbook.md §7): the fact index, its locations, reads by day, and the rule that a topic row has a slug.
import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { prisma } from '../setup.db.js'
import { seedAgent, seedDaemon } from '../fixtures/seed.js'
import { DEFAULT_ORG_ID } from '../../prisma/seed.js'

const DIGEST = `sha256:${'a'.repeat(64)}`
const DAEMON = 'd0d0d0d0-dddd-4ddd-8ddd-dddddddd7b01'

async function page(kind: 'entry' | 'topic' | 'people', slug?: string | null): Promise<string> {
  const row = await prisma.organizationKnowledge.create({
    data: {
      orgId: DEFAULT_ORG_ID,
      title: `${kind}-${randomUUID().slice(0, 8)}`,
      kind,
      ...(slug !== undefined ? { slug } : {}),
      revisions: { create: { revision: 1, content: '# Page', digest: DIGEST, source: 'manual' } }
    }
  })
  return row.id
}

async function fact(pageId: string, subject: string, key: string): Promise<string> {
  const row = await prisma.handbookFact.create({
    data: {
      pageId,
      subject,
      key,
      text: 'Production releases are cut on Tuesdays',
      source: '#release-train',
      date: new Date('2026-12-10T00:00:00Z'),
      takesEvidence: true
    }
  })
  return row.id
}

const columns = async (table: string) =>
  (
    await prisma.$queryRaw<{ column_name: string }[]>`
      SELECT column_name FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name = ${table} ORDER BY column_name`
  ).map((row) => row.column_name)

describe('the Handbook fact tables', () => {
  it('carry the columns the data model names, and none of the write side has a table yet', async () => {
    expect(await columns('handbook_fact')).toEqual(
      [
        'id',
        'pageId',
        'subject',
        'key',
        'text',
        'source',
        'date',
        'takesEvidence',
        'status',
        'protectedBy',
        'retiredAt',
        'retiredBy',
        'firstSeenAt',
        'lastConfirmedAt',
        'lastReadAt'
      ].sort()
    )
    expect(await columns('handbook_fact_location')).toEqual(['factId', 'line', 'revision'])
    expect(await columns('handbook_use')).toEqual(['agentId', 'day', 'pageId', 'reads'])
    for (const table of ['handbook_observation', 'handbook_evidence', 'handbook_import_item'])
      expect(await columns(table)).toEqual([])
  })

  it('start a fact active with no history, and hold one fact per page, subject and key', async () => {
    const pageId = await page('topic', 'releases')
    const id = await fact(pageId, '', 'key-1')
    expect(await prisma.handbookFact.findUniqueOrThrow({ where: { id } })).toMatchObject({
      status: 'active',
      protectedBy: null,
      retiredAt: null,
      retiredBy: null,
      lastConfirmedAt: null,
      lastReadAt: null
    })
    await expect(fact(pageId, '', 'key-1')).rejects.toMatchObject({ code: 'P2002' })
    // The same line under another subject, or on another page, is another fact.
    await expect(fact(pageId, 'Cadence', 'key-1')).resolves.toEqual(expect.any(String))
    await expect(fact(await page('topic', 'on-call'), '', 'key-1')).resolves.toEqual(expect.any(String))
  })

  it('remove a page\u2019s facts, locations and reads with the page, and an agent\u2019s reads with the agent', async () => {
    await seedDaemon(prisma, DAEMON)
    const agentId = randomUUID()
    await seedAgent(prisma, agentId, { daemonId: DAEMON })
    const kept = await page('topic', 'kept')
    const gone = await page('topic', 'gone')
    const factId = await fact(gone, '', 'key-1')
    await prisma.handbookFactLocation.create({ data: { factId, revision: 1, line: 3 } })
    const day = new Date('2026-12-19T00:00:00Z')
    await prisma.handbookUse.createMany({
      data: [
        { pageId: gone, agentId, day, reads: 2 },
        { pageId: kept, agentId, day, reads: 1 }
      ]
    })

    await prisma.organizationKnowledge.delete({ where: { id: gone } })
    expect(await prisma.handbookFact.count({ where: { pageId: gone } })).toBe(0)
    expect(await prisma.handbookFactLocation.count({ where: { factId } })).toBe(0)
    expect(await prisma.handbookUse.count()).toBe(1)

    await prisma.agent.delete({ where: { id: agentId } })
    expect(await prisma.handbookUse.count()).toBe(0)
  })

  it('count one row per page, agent and day', async () => {
    await seedDaemon(prisma, DAEMON)
    const agentId = randomUUID()
    await seedAgent(prisma, agentId, { daemonId: DAEMON })
    const pageId = await page('topic', 'releases')
    const day = new Date('2026-12-19T00:00:00Z')
    await prisma.handbookUse.create({ data: { pageId, agentId, day, reads: 1 } })
    await expect(prisma.handbookUse.create({ data: { pageId, agentId, day, reads: 1 } })).rejects.toMatchObject({
      code: 'P2002'
    })
    await expect(
      prisma.handbookUse.create({ data: { pageId, agentId, day: new Date('2026-12-20T00:00:00Z'), reads: 1 } })
    ).resolves.toMatchObject({ reads: 1 })
  })
})

describe('a topic row and its slug', () => {
  it('is refused without a slug or with an empty one, and stored with one', async () => {
    await expect(page('topic')).rejects.toThrow(/organization_knowledge_topic_slug_check/)
    await expect(page('topic', '')).rejects.toThrow(/organization_knowledge_topic_slug_check/)
    await expect(page('topic', 'releases')).resolves.toEqual(expect.any(String))
  })

  it('cannot lose its slug or become a topic without one', async () => {
    const topic = await page('topic', 'releases')
    await expect(prisma.organizationKnowledge.update({ where: { id: topic }, data: { slug: null } })).rejects.toThrow(
      /organization_knowledge_topic_slug_check/
    )
    const entry = await page('entry')
    await expect(
      prisma.organizationKnowledge.update({ where: { id: entry }, data: { kind: 'topic' } })
    ).rejects.toThrow(/organization_knowledge_topic_slug_check/)
  })

  it('leaves every other kind free of a slug', async () => {
    await expect(page('entry')).resolves.toEqual(expect.any(String))
    await expect(page('people')).resolves.toEqual(expect.any(String))
  })
})
