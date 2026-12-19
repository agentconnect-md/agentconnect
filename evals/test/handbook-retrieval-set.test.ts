// Contract for the Handbook retrieval set: every query is the kind of query its class says it is; no search runs here.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  RETRIEVAL_QUERIES,
  SEED_PAGES,
  factLine,
  pageMarkdown,
  pageOfFact,
  seedFact,
  type RetrievalQuery,
  type SeedFact
} from '../handbook/retrieval-set.ts'
import {
  clampToBudget,
  renderRetrievalMarkdown,
  runRetrieval,
  scoreQuery,
  type RetrievalHit
} from '../handbook/retrieval.ts'
import { SEARCH_MATCH, SEARCH_ORDER, SEARCH_SOURCE, SEARCH_SQL, normalizeSql } from '../handbook/search-baseline.ts'

const FACTS: SeedFact[] = SEED_PAGES.flatMap((page) => page.facts)
const lower = (text: string) => text.toLowerCase()
const has = (text: string, part: string) => lower(text).includes(lower(part))
const ofClass = (...classes: RetrievalQuery['class'][]) =>
  RETRIEVAL_QUERIES.filter((item) => classes.includes(item.class))
const containing = (predicate: (text: string) => boolean) =>
  FACTS.filter((item) => predicate(item.text))
    .map((item) => item.id)
    .sort()
/** Page titles and descriptions that would match the query without any fact doing so. */
const headingsMatching = (text: string) =>
  SEED_PAGES.filter((page) => has(page.title, text) || has(page.description, text)).map((page) => page.slug)

describe('handbook retrieval set', () => {
  it('has unique ids and answers that exist', () => {
    expect(new Set(FACTS.map((item) => item.id)).size).toBe(FACTS.length)
    expect(new Set(SEED_PAGES.map((page) => page.slug)).size).toBe(SEED_PAGES.length)
    expect(new Set(RETRIEVAL_QUERIES.map((item) => item.id)).size).toBe(RETRIEVAL_QUERIES.length)
    for (const item of RETRIEVAL_QUERIES) {
      for (const id of item.answers) expect(seedFact(id).id).toBe(id)
      expect(item.answers.length > 0, item.id).toBe(item.class !== 'no-answer')
    }
  })

  it('covers both languages in the classes §12 names', () => {
    const count = (language: 'en' | 'zh', queryClass: RetrievalQuery['class']) =>
      RETRIEVAL_QUERIES.filter((item) => item.language === language && item.class === queryClass).length
    expect(count('zh', 'two-character')).toBeGreaterThanOrEqual(8)
    expect(count('en', 'natural')).toBeGreaterThanOrEqual(8)
    expect(count('zh', 'natural')).toBeGreaterThanOrEqual(8)
    expect(count('en', 'no-answer')).toBeGreaterThanOrEqual(2)
    expect(count('zh', 'no-answer')).toBeGreaterThanOrEqual(2)
  })

  it('names every fact that contains a verbatim query, and no heading does', () => {
    for (const item of ofClass('keyword', 'phrase', 'two-character', 'mixed-script')) {
      expect(
        containing((text) => has(text, item.query)),
        item.id
      ).toEqual([...item.answers].sort())
      const answerPages = item.answers.map((id) => pageOfFact(id).slug)
      expect(
        headingsMatching(item.query).filter((slug) => !answerPages.includes(slug)),
        item.id
      ).toEqual([])
    }
  })

  it('puts each two-character query inside a longer run of text with no word boundary', () => {
    for (const item of ofClass('two-character')) {
      expect(item.query, item.id).toMatch(/^\p{Script=Han}{2}$/u)
      for (const id of item.answers) {
        const run = seedFact(id)
          .text.split(/\s+/)
          .find((part) => part.includes(item.query))
        expect(run, item.id).toBeDefined()
        expect([...run!].length, item.id).toBeGreaterThanOrEqual(6)
        expect(run, item.id).not.toBe(item.query)
      }
    }
  })

  it('keeps the terms of a scattered query in the answer and the whole query out of every page', () => {
    for (const item of ofClass('scattered-terms')) {
      const terms = item.query.split(/\s+/)
      expect(terms.length, item.id).toBeGreaterThanOrEqual(2)
      expect(
        containing((text) => terms.every((term) => has(text, term))),
        item.id
      ).toEqual([...item.answers].sort())
      for (const page of SEED_PAGES) expect(has(pageMarkdown(page), item.query), item.id).toBe(false)
    }
  })

  it('asks natural questions whose words are not all in the answer', () => {
    for (const item of ofClass('natural')) {
      for (const page of SEED_PAGES) expect(has(pageMarkdown(page), item.query), item.id).toBe(false)
      const bare = item.query.replace(/[?？。，,.!！]/g, '')
      for (const id of item.answers) {
        const page = lower(pageMarkdown(pageOfFact(id)))
        const pieces =
          item.language === 'en'
            ? lower(bare).split(/\s+/)
            : [...bare].slice(0, -1).map((character, index) => character + [...bare][index + 1]!)
        expect(
          pieces.some((piece) => !page.includes(piece)),
          `${item.id} against ${id}`
        ).toBe(true)
      }
    }
  })

  it('has nothing in the seed for a no-answer query', () => {
    for (const item of ofClass('no-answer')) {
      const bare = item.query.replace(/[?？]/g, '')
      for (const page of SEED_PAGES) expect(has(pageMarkdown(page), bare), item.id).toBe(false)
    }
  })

  it('is synthetic: reserved hosts and placeholder repositories only', () => {
    const everything = [...SEED_PAGES.map(pageMarkdown), ...RETRIEVAL_QUERIES.map((item) => item.query)].join('\n')
    for (const [host] of everything.matchAll(/(?<=https?:\/\/|@)[a-z0-9.-]+\.[a-z]{2,}/gi)) {
      expect(host.endsWith('example.test'), host).toBe(true)
    }
    for (const [repository] of everything.matchAll(/\b[\w-]+\/[\w-]+\b(?= (?:docs|runbook|CONTRIBUTING))/g)) {
      expect(repository).toBe('example-org/example-service')
    }
  })

  it('writes each fact as one line with its source and date', () => {
    for (const item of FACTS) expect(factLine(item)).toMatch(/^- .+ \(.+, \d{4}-\d{2}-\d{2}\)$/)
    for (const page of SEED_PAGES) expect(Buffer.byteLength(pageMarkdown(page))).toBeLessThan(16 * 1024)
  })
})

describe('handbook retrieval scoring', () => {
  const hit = (slug: string): RetrievalHit => ({
    slug,
    text: pageMarkdown(SEED_PAGES.find((page) => page.slug === slug)!)
  })
  const item = RETRIEVAL_QUERIES.find((entry) => entry.id === 'en-kw-3')!

  it('ranks the answering page and checks the fact is in the returned text', () => {
    expect(scoreQuery(item, [hit('on-call'), hit('release-process')])).toMatchObject({
      results: 2,
      rank: 2,
      factDelivered: true
    })
    expect(scoreQuery(item, [hit('on-call')])).toMatchObject({ rank: 0, factDelivered: false })
    expect(scoreQuery(item, [])).toMatchObject({ results: 0, rank: 0, factDelivered: false })
  })

  it('cuts results to the shared byte budget on a character boundary', () => {
    const kept = clampToBudget([hit('customer-support'), hit('release-process')], 40)
    expect(kept).toHaveLength(1)
    expect(Buffer.byteLength(kept[0]!.text)).toBeLessThanOrEqual(40)
    expect(kept[0]!.text).not.toContain('\uFFFD')
    // The page is found, but the fact was cut off before it reached the caller.
    expect(scoreQuery(item, clampToBudget([hit('release-process')], 40))).toMatchObject({
      rank: 1,
      factDelivered: false
    })
  })

  it('counts a perfect search as perfect and an empty one as empty', async () => {
    const perfect = await runRetrieval(async (text) => {
      const entry = RETRIEVAL_QUERIES.find((candidate) => candidate.query === text)!
      return entry.answers.map((id) => hit(pageOfFact(id).slug))
    })
    expect(perfect.answerable).toMatchObject({
      queries: perfect.answerable.queries,
      top1: perfect.answerable.queries,
      found: perfect.answerable.queries,
      factDelivered: perfect.answerable.queries,
      empty: 0
    })
    expect(perfect.unanswerable.empty).toBe(perfect.unanswerable.queries)

    const nothing = await runRetrieval(async () => [])
    expect(nothing.answerable).toMatchObject({ found: 0, empty: nothing.answerable.queries })
    const markdown = renderRetrievalMarkdown(nothing)
    expect(markdown).toContain('| all | all with an answer |')
    for (const entry of RETRIEVAL_QUERIES) expect(markdown).not.toContain(entry.query)
  })
})

describe('handbook search baseline copy', () => {
  it('still matches the query the repository runs', () => {
    const source = normalizeSql(readFileSync(join(process.cwd(), SEARCH_SOURCE), 'utf8'))
    // A failure here means searchKnowledge changed: update the copy in evals/handbook/search-baseline.ts and measure again.
    expect(source).toContain(normalizeSql(SEARCH_MATCH))
    expect(source).toContain(normalizeSql(SEARCH_ORDER))
  })

  it('binds every parameter of the copy to a psql variable', () => {
    expect(SEARCH_SQL).not.toContain('${')
    expect(SEARCH_SQL).toContain(`k."title" ILIKE ('%' || :'q' || '%')`)
    expect(SEARCH_SQL).toContain(`WHEN k."title" ILIKE (:'q' || '%') THEN 1`)
    expect(SEARCH_SQL).toContain(`websearch_to_tsquery('simple', :'q')`)
  })
})
