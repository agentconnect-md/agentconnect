// The Handbook's line search on the retrieval set (organization-handbook.md §5.3, §12): it needs no database, so it runs in CI and holds the measured counts.
import { describe, expect, it } from 'vitest'
import { rankFactLines } from '../../packages/control-plane/src/organization-knowledge/handbook-search.js'
import { SEED_PAGES } from '../handbook/retrieval-set.ts'
import { renderRetrievalMarkdown, runRetrieval } from '../handbook/retrieval.ts'

const LINES = SEED_PAGES.flatMap((page) =>
  page.facts.map((fact) => ({ slug: page.slug, text: fact.text, date: fact.date }))
)

describe('handbook retrieval — line search', () => {
  it.each([5, 10])('finds what the whole-document search misses, at a limit of %i', async (limit) => {
    const report = await runRetrieval(async (query, count) => rankFactLines(query, LINES, count), { limit })
    console.log(`\nlimit ${limit}\n${renderRetrievalMarkdown(report)}`)
    // The whole-document search found 36 of these 65.
    expect(report.answerable.queries).toBe(65)
    expect(report.answerable.found).toBeGreaterThan(36)
  })
})
