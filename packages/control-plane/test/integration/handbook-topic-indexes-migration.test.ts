// The Handbook's indexes (organization-handbook.md §7): many topic pages per organization, one row per record kind, a topic's slug unique per organization.
import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { prisma } from '../setup.db.js'
import { DEFAULT_ORG_ID } from '../../prisma/seed.js'

const DIGEST = `sha256:${'a'.repeat(64)}`
type Kind = 'entry' | 'organization' | 'channels' | 'people' | 'topic'

async function page(kind: Kind, extra: { orgId?: string; slug?: string; description?: string } = {}): Promise<string> {
  const row = await prisma.organizationKnowledge.create({
    data: {
      orgId: extra.orgId ?? DEFAULT_ORG_ID,
      title: `${kind}-${randomUUID().slice(0, 8)}`,
      kind,
      ...(extra.slug ? { slug: extra.slug } : {}),
      ...(extra.description ? { description: extra.description } : {}),
      revisions: { create: { revision: 1, content: '# Page', digest: DIGEST, source: 'manual' } }
    }
  })
  return row.id
}

const UNIQUE_VIOLATION = { code: 'P2002' }

describe('Handbook topic indexes', () => {
  it('stores two topics in one organization, each with its slug and description', async () => {
    const releases = await page('topic', { slug: 'releases', description: 'How and when releases go out' })
    const onCall = await page('topic', { slug: 'on-call', description: 'Who is paged and when' })

    const rows = await prisma.organizationKnowledge.findMany({
      where: { id: { in: [releases, onCall] } },
      orderBy: { slug: 'asc' }
    })
    expect(rows.map((row) => [row.kind, row.slug, row.description])).toEqual([
      ['topic', 'on-call', 'Who is paged and when'],
      ['topic', 'releases', 'How and when releases go out']
    ])
  })

  it('keeps a topic slug unique in its organization and free in another', async () => {
    const other = await prisma.org.create({ data: { slug: `handbook-${randomUUID().slice(0, 8)}` } })
    await page('topic', { slug: 'releases' })

    await expect(page('topic', { slug: 'releases' })).rejects.toMatchObject(UNIQUE_VIOLATION)
    await expect(page('topic', { orgId: other.id, slug: 'releases' })).resolves.toEqual(expect.any(String))
    // The slug index covers topics alone: an ordinary entry may carry the same text.
    await expect(page('entry', { slug: 'releases' })).resolves.toEqual(expect.any(String))
  })

  it('keeps each record kind to one row per organization, with topics present', async () => {
    await page('topic', { slug: 'releases' })
    await page('topic', { slug: 'on-call' })
    for (const kind of ['organization', 'channels', 'people'] as const) {
      await page(kind)
      await expect(page(kind)).rejects.toMatchObject(UNIQUE_VIOLATION)
    }
    const other = await prisma.org.create({ data: { slug: `handbook-${randomUUID().slice(0, 8)}` } })
    await expect(page('people', { orgId: other.id })).resolves.toEqual(expect.any(String))
  })

  it('leaves ordinary entries unlimited', async () => {
    await page('entry')
    await expect(page('entry')).resolves.toEqual(expect.any(String))
  })

  it('replaced the broad record-kind index with the two narrow ones', async () => {
    const indexes = await prisma.$queryRaw<{ indexname: string; indexdef: string }[]>`
      SELECT indexname, indexdef FROM pg_indexes
      WHERE schemaname = current_schema() AND tablename = 'organization_knowledge'`
    const byName = new Map(indexes.map((index) => [index.indexname, index.indexdef]))

    expect(byName.has('organization_knowledge_record_kind_key')).toBe(false)
    expect(byName.get('organization_knowledge_core_kind_key')).toMatch(/UNIQUE INDEX .*"orgId", kind\).*WHERE/)
    expect(byName.get('organization_knowledge_core_kind_key')).toMatch(/organization.*channels.*people/)
    expect(byName.get('organization_knowledge_topic_slug_key')).toMatch(/UNIQUE INDEX .*"orgId", slug\).*topic/)
  })
})
