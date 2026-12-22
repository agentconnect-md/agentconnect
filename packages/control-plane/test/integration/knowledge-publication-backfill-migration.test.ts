// The publication backfill (organization-handbook.md §7.1): who stood behind each existing revision, read off its suggestion before that table goes.
import { createHash, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { prisma } from '../setup.db.js'
import { DEFAULT_ORG_ID, DEFAULT_OWNER_ID } from '../../prisma/seed.js'

const MIGRATION = fileURLToPath(
  new URL(
    '../../prisma/migrations/20270325000003_knowledge_revision_publication_backfill/migration.sql',
    import.meta.url
  )
)
const sha = (text: string) => `sha256:${createHash('sha256').update(text).digest('hex')}`

type Source = 'manual' | 'dream' | 'agent'
interface Ids {
  sourceAgentId: string
  sourceDreamId: string
  sourceCandidateId: string
}
const ids = (): Ids => ({ sourceAgentId: randomUUID(), sourceDreamId: 'dream-1', sourceCandidateId: randomUUID() })

/** An entry holding one revision per item, each as an older release wrote it: `publication` left at its default. */
async function entry(
  revisions: Array<{
    source: Source
    content?: string
    ids?: Ids
    createdByUserId?: string
    reviewedByUserId?: string
  }>,
  orgId = DEFAULT_ORG_ID
): Promise<string> {
  const row = await prisma.organizationKnowledge.create({
    data: {
      orgId,
      title: `Entry ${randomUUID().slice(0, 8)}`,
      currentRevision: revisions.length,
      revisions: {
        create: revisions.map((revision, index) => {
          const content = revision.content ?? `revision ${index + 1}`
          return {
            revision: index + 1,
            content,
            digest: sha(content),
            source: revision.source,
            ...revision.ids,
            createdByUserId: revision.createdByUserId ?? null,
            reviewedByUserId: revision.reviewedByUserId ?? null
          }
        })
      }
    }
  })
  return row.id
}

/** An accepted knowledge suggestion saying it produced `knowledgeId` at `revision`. */
async function accepted(
  from: Ids,
  knowledgeId: string,
  revision: number,
  over: { autoPublish?: boolean; reviewedByUserId?: string; source?: 'dream' | 'agent'; orgId?: string } = {}
): Promise<void> {
  await prisma.organizationSuggestion.create({
    data: {
      orgId: over.orgId ?? DEFAULT_ORG_ID,
      sourceAgentId: from.sourceAgentId,
      dreamId: from.sourceDreamId,
      candidateId: from.sourceCandidateId,
      source: over.source ?? 'dream',
      autoPublish: over.autoPublish ?? false,
      kind: 'knowledge',
      operation: 'create',
      title: 'Suggested',
      digest: sha('suggested'),
      contentBytes: 9,
      sessionIds: ['session-1'],
      state: 'accepted',
      reviewedByUserId: over.reviewedByUserId ?? null,
      reviewedAt: new Date('2026-12-01T00:00:00Z'),
      acceptedArtifactId: knowledgeId,
      acceptedArtifactRevision: revision
    }
  })
}

const backfill = async () => prisma.$executeRawUnsafe(await readFile(MIGRATION, 'utf8'))

async function publications(knowledgeId: string): Promise<string[]> {
  const rows = await prisma.organizationKnowledgeRevision.findMany({
    where: { knowledgeId },
    orderBy: { revision: 'asc' },
    select: { publication: true }
  })
  return rows.map((row) => row.publication)
}

describe('knowledge revision publication backfill', () => {
  it('marks a revision a person wrote as manual', async () => {
    const written = await entry([{ source: 'manual', createdByUserId: DEFAULT_OWNER_ID }])
    // No-auth mode records no user; the revision is still a person's.
    const anonymous = await entry([{ source: 'manual' }])
    expect(await publications(written)).toEqual(['unknown'])

    await backfill()

    expect(await publications(written)).toEqual(['manual'])
    expect(await publications(anonymous)).toEqual(['manual'])
  })

  it('marks an owner’s acceptance as reviewed, with a reviewer and without one', async () => {
    const withReviewer = ids()
    const reviewed = await entry([{ source: 'dream', ids: withReviewer, reviewedByUserId: DEFAULT_OWNER_ID }])
    await accepted(withReviewer, reviewed, 1, { reviewedByUserId: DEFAULT_OWNER_ID })
    // organization-knowledge.md §16.3: a reviewed acceptance can lack a reviewer, so its absence decides nothing.
    const withoutReviewer = ids()
    const unsigned = await entry([{ source: 'dream', ids: withoutReviewer }])
    await accepted(withoutReviewer, unsigned, 1)

    await backfill()

    expect(await publications(reviewed)).toEqual(['reviewed'])
    expect(await publications(unsigned)).toEqual(['reviewed'])
  })

  it('marks a marked acceptance as automatic, a Dream’s and an agent’s', async () => {
    const dreamt = ids()
    const fromDream = await entry([{ source: 'dream', ids: dreamt }])
    await accepted(dreamt, fromDream, 1, { autoPublish: true })
    const wrote = ids()
    const fromAgent = await entry([{ source: 'agent', ids: wrote }])
    await accepted(wrote, fromAgent, 1, { autoPublish: true, source: 'agent' })

    await backfill()

    expect(await publications(fromDream)).toEqual(['automatic'])
    expect(await publications(fromAgent)).toEqual(['automatic'])
  })

  it('reads a restored historical revision as the person’s, and leaves the revision it copied as it was', async () => {
    const first = ids()
    const page = await entry([
      { source: 'dream', ids: first, content: 'the first text' },
      { source: 'manual', createdByUserId: DEFAULT_OWNER_ID, content: 'an edit' },
      // A restore is a person publishing an earlier revision's text again.
      { source: 'manual', createdByUserId: DEFAULT_OWNER_ID, content: 'the first text' }
    ])
    await accepted(first, page, 1, { autoPublish: true })

    await backfill()

    expect(await publications(page)).toEqual(['automatic', 'manual', 'manual'])
  })

  it('classifies each revision of one entry by its own suggestion', async () => {
    const [created, revised] = [ids(), ids()]
    const page = await entry([
      { source: 'dream', ids: created },
      { source: 'dream', ids: revised, reviewedByUserId: DEFAULT_OWNER_ID }
    ])
    await accepted(created, page, 1, { autoPublish: true })
    await accepted(revised, page, 2, { reviewedByUserId: DEFAULT_OWNER_ID })

    await backfill()

    expect(await publications(page)).toEqual(['automatic', 'reviewed'])
  })

  it('leaves a revision unknown where no suggestion matches', async () => {
    const orphan = await entry([{ source: 'dream', ids: ids() }])
    // An assistant-mode agent's direct record write has no suggestion behind it.
    const direct = await entry([{ source: 'agent', ids: undefined }])
    const foreign = ids()
    const other = await prisma.org.create({ data: { slug: `backfill-${randomUUID().slice(0, 8)}` } })
    const crossOrg = await entry([{ source: 'dream', ids: foreign }])
    await accepted(foreign, crossOrg, 1, { orgId: other.id, autoPublish: true })

    await backfill()

    expect(await publications(orphan)).toEqual(['unknown'])
    expect(await publications(direct)).toEqual(['unknown'])
    expect(await publications(crossOrg)).toEqual(['unknown'])
  })

  it('leaves a revision unknown where its sources disagree', async () => {
    // Its suggestion says it produced a different entry.
    const elsewhere = ids()
    const pointsAway = await entry([{ source: 'dream', ids: elsewhere }])
    const target = await entry([{ source: 'manual', createdByUserId: DEFAULT_OWNER_ID }])
    await accepted(elsewhere, target, 1, { autoPublish: true })
    // Two suggestions say they produced it, one reviewed and one automatic.
    const [one, two] = [ids(), ids()]
    const claimedTwice = await entry([{ source: 'dream', ids: one }])
    await accepted(one, claimedTwice, 1, { reviewedByUserId: DEFAULT_OWNER_ID })
    await accepted(two, claimedTwice, 1, { autoPublish: true })
    // The suggestion that names it carries other source ids.
    const otherIds = await entry([{ source: 'dream', ids: ids() }])
    await accepted(ids(), otherIds, 1, { autoPublish: true })
    // The revision says a Dream wrote it and the suggestion says an agent did.
    const mixed = ids()
    const otherSource = await entry([{ source: 'dream', ids: mixed }])
    await accepted(mixed, otherSource, 1, { source: 'agent', autoPublish: true })

    await backfill()

    expect(await publications(pointsAway)).toEqual(['unknown'])
    // A person's revision that a suggestion also claims is not safely the person's.
    expect(await publications(target)).toEqual(['unknown'])
    expect(await publications(claimedTwice)).toEqual(['unknown'])
    expect(await publications(otherIds)).toEqual(['unknown'])
    expect(await publications(otherSource)).toEqual(['unknown'])
  })

  it('changes nothing on a second run and never rewrites a value a writer set', async () => {
    const from = ids()
    const page = await entry([{ source: 'dream', ids: from }, { source: 'manual' }])
    await accepted(from, page, 1, { autoPublish: true })
    // A revision this release wrote already carries its value, whatever the suggestion table says later.
    const kept = await entry([{ source: 'manual' }])
    await prisma.organizationKnowledgeRevision.update({
      where: { knowledgeId_revision: { knowledgeId: kept, revision: 1 } },
      data: { publication: 'reviewed' }
    })

    await backfill()
    expect(await backfill()).toBe(0)

    expect(await publications(page)).toEqual(['automatic', 'manual'])
    expect(await publications(kept)).toEqual(['reviewed'])
  })
})
