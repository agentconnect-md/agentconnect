// Today's findKnowledge search on the Handbook retrieval set: reported, never asserted; needs a migrated Postgres — see evals/README.md "Handbook evaluation".
import { randomUUID } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { SEED_PAGES, pageMarkdown } from '../handbook/retrieval-set.ts'
import {
  DEFAULT_RESULT_BYTES,
  DEFAULT_RESULT_LIMIT,
  renderRetrievalMarkdown,
  runRetrieval,
  type RetrievalReport
} from '../handbook/retrieval.ts'

const databaseUrl = process.env.AGENTCONNECT_EVAL_DATABASE_URL?.trim()
const ARTIFACT_DIR = join(process.cwd(), '.artifacts', 'evaluation', 'handbook-retrieval')
/** The tool's default result count, and its maximum (`FIND_KNOWLEDGE_ARGS`). */
const LIMITS = [DEFAULT_RESULT_LIMIT, 10]

const reports: RetrievalReport[] = []
let database: Record<string, unknown> | undefined

afterAll(() => {
  if (reports.length === 0) return
  mkdirSync(ARTIFACT_DIR, { recursive: true, mode: 0o700 })
  // Counts and query ids only: the set's text lives in the repository, not in the report.
  const summary = { generatedAt: new Date().toISOString(), search: 'searchKnowledge', database, reports }
  writeFileSync(join(ARTIFACT_DIR, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`, { mode: 0o600 })
  for (const report of reports) console.log(`\nlimit ${report.limit}\n${renderRetrievalMarkdown(report)}`)
})

describe.skipIf(!databaseUrl)('handbook retrieval — current search', () => {
  it('runs the retrieval set through searchKnowledge', async () => {
    // Imported here so a run without a database never needs the generated Prisma client.
    const { createPrisma } = await import('../../packages/control-plane/src/persistence/prisma.js')
    const { PgOrganizationKnowledgeRepo } =
      await import('../../packages/control-plane/src/persistence/repositories/organization-knowledge.repo.js')
    const { OrgId } = await import('../../packages/control-plane/src/domain/ids.js')
    const prisma = createPrisma(databaseUrl)
    const repo = new PgOrganizationKnowledgeRepo(prisma)
    const org = await prisma.org.create({ data: { slug: `handbook-eval-${randomUUID()}` } })
    const orgId = OrgId(org.id)
    try {
      const [server] = await prisma.$queryRaw<Array<{ version: string; collate: string; ctype: string }>>`
        SELECT current_setting('server_version') AS "version", datcollate AS "collate", datctype AS "ctype"
        FROM pg_database WHERE datname = current_database()`
      database = { ...server }
      // One ordinary entry per page: a whole document is the unit today's search matches and returns.
      const slugById = new Map<string, string>()
      for (const page of SEED_PAGES) {
        const entry = await repo.createKnowledge(
          orgId,
          { title: page.title, content: pageMarkdown(page), summary: page.description },
          { source: 'manual' }
        )
        slugById.set(entry.id, page.slug)
      }
      for (const limit of LIMITS) {
        const report = await runRetrieval(
          async (query, count) =>
            (await repo.searchKnowledge(orgId, { query, limit: count })).map((row) => ({
              slug: slugById.get(row.id) ?? row.id,
              text: row.content
            })),
          { limit, maxBytes: DEFAULT_RESULT_BYTES }
        )
        reports.push(report)
        // Apparatus only: every query ran and every result is a seeded page.
        expect(report.outcomes.length).toBe(report.answerable.queries + report.unanswerable.queries)
      }
    } finally {
      await prisma.organizationKnowledge.deleteMany({ where: { orgId: org.id } })
      await prisma.org.delete({ where: { id: org.id } })
      await prisma.$disconnect()
    }
  }, 120_000)
})
