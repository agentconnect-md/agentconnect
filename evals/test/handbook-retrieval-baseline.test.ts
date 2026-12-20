// Today's findKnowledge search on the Handbook retrieval set: reported, never asserted; needs a Postgres — see evals/README.md "Handbook evaluation".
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
import { SearchBaseline, psqlTargetFromEnv } from '../handbook/search-baseline.ts'

const target = psqlTargetFromEnv()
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

describe.skipIf(!target)('handbook retrieval — current search', () => {
  it('runs the retrieval set through the copied searchKnowledge query', async () => {
    const baseline = new SearchBaseline(target!)
    baseline.create()
    try {
      database = baseline.describe()
      // One ordinary entry per page: a whole document is the unit today's search matches and returns.
      for (const page of SEED_PAGES) {
        baseline.add({ slug: page.slug, title: page.title, content: pageMarkdown(page), summary: page.description })
      }
      for (const limit of LIMITS) {
        const report = await runRetrieval(async (query, count) => baseline.search(query, count), {
          limit,
          maxBytes: DEFAULT_RESULT_BYTES
        })
        reports.push(report)
        // Apparatus only: every query ran.
        expect(report.outcomes.length).toBe(report.answerable.queries + report.unanswerable.queries)
      }
    } finally {
      baseline.drop()
    }
  }, 300_000)
})
