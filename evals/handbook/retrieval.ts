// Scores a search over the Handbook retrieval set; the search is passed in, so today's whole-document search and a later line search share one scorer.
import { RETRIEVAL_QUERIES, pageOfFact, seedFact, type QueryClass, type RetrievalQuery } from './retrieval-set.ts'

/** One search hit: the page it belongs to and the text the caller would be given for it. */
export interface RetrievalHit {
  slug: string
  text: string
}

export type RetrievalSearch = (query: string, limit: number) => Promise<RetrievalHit[]>

/** `findKnowledge` defaults: five results (`FIND_KNOWLEDGE_ARGS`) inside 8192 bytes (`findKnowledge` in `mcp/ops/knowledge.ts`). */
export const DEFAULT_RESULT_LIMIT = 5
export const DEFAULT_RESULT_BYTES = 8192

export interface QueryOutcome {
  id: string
  language: 'en' | 'zh'
  class: QueryClass
  /** Results returned. */
  results: number
  /** 1-based rank of the first answering page, or 0 when none was returned. */
  rank: number
  /** An answering fact's own text is inside the bytes the caller receives. */
  factDelivered: boolean
}

export interface RetrievalGroup {
  language: 'en' | 'zh'
  class: QueryClass
  queries: number
  /** Queries whose answering page is the first result. */
  top1: number
  /** Queries whose answering page is among the results. */
  found: number
  factDelivered: number
  /** Queries that returned no result at all. */
  empty: number
}

export interface RetrievalReport {
  limit: number
  maxBytes: number
  outcomes: QueryOutcome[]
  groups: RetrievalGroup[]
  /** Totals over the queries that have an answer. */
  answerable: { queries: number; top1: number; found: number; factDelivered: number; empty: number }
  /** Queries with no answer in the seed: `empty` of them correctly returned nothing. */
  unanswerable: { queries: number; empty: number }
}

/** Cuts the results the way `handleKnowledgeSearch` does: in rank order, to a shared byte budget, on a UTF-8 boundary. */
export function clampToBudget(hits: readonly RetrievalHit[], maxBytes: number): RetrievalHit[] {
  const kept: RetrievalHit[] = []
  let remaining = maxBytes
  for (const hit of hits) {
    if (remaining <= 0) break
    const bytes = Buffer.from(hit.text, 'utf8')
    let end = Math.min(bytes.byteLength, remaining)
    while (end > 0 && end < bytes.byteLength && (bytes[end]! & 0xc0) === 0x80) end -= 1
    const text = bytes.subarray(0, end).toString('utf8')
    remaining -= Buffer.byteLength(text)
    kept.push({ slug: hit.slug, text })
  }
  return kept
}

export function scoreQuery(item: RetrievalQuery, hits: readonly RetrievalHit[]): QueryOutcome {
  const pages = new Set(item.answers.map((id) => pageOfFact(id).slug))
  const rank = hits.findIndex((hit) => pages.has(hit.slug)) + 1
  const factDelivered = item.answers.some((id) => hits.some((hit) => hit.text.includes(seedFact(id).text)))
  return { id: item.id, language: item.language, class: item.class, results: hits.length, rank, factDelivered }
}

export function summarizeRetrieval(
  outcomes: readonly QueryOutcome[],
  limit: number,
  maxBytes: number
): RetrievalReport {
  const groups = new Map<string, RetrievalGroup>()
  for (const outcome of outcomes) {
    const key = `${outcome.language}/${outcome.class}`
    const group = groups.get(key) ?? {
      language: outcome.language,
      class: outcome.class,
      queries: 0,
      top1: 0,
      found: 0,
      factDelivered: 0,
      empty: 0
    }
    group.queries += 1
    if (outcome.rank === 1) group.top1 += 1
    if (outcome.rank > 0) group.found += 1
    if (outcome.factDelivered) group.factDelivered += 1
    if (outcome.results === 0) group.empty += 1
    groups.set(key, group)
  }
  const answerable = outcomes.filter((outcome) => outcome.class !== 'no-answer')
  const unanswerable = outcomes.filter((outcome) => outcome.class === 'no-answer')
  return {
    limit,
    maxBytes,
    outcomes: [...outcomes],
    groups: [...groups.values()],
    answerable: {
      queries: answerable.length,
      top1: answerable.filter((outcome) => outcome.rank === 1).length,
      found: answerable.filter((outcome) => outcome.rank > 0).length,
      factDelivered: answerable.filter((outcome) => outcome.factDelivered).length,
      empty: answerable.filter((outcome) => outcome.results === 0).length
    },
    unanswerable: {
      queries: unanswerable.length,
      empty: unanswerable.filter((outcome) => outcome.results === 0).length
    }
  }
}

/** Runs every query of the set through `search` and scores what comes back. */
export async function runRetrieval(
  search: RetrievalSearch,
  options: { limit?: number; maxBytes?: number; queries?: readonly RetrievalQuery[] } = {}
): Promise<RetrievalReport> {
  const limit = options.limit ?? DEFAULT_RESULT_LIMIT
  const maxBytes = options.maxBytes ?? DEFAULT_RESULT_BYTES
  const outcomes: QueryOutcome[] = []
  for (const item of options.queries ?? RETRIEVAL_QUERIES) {
    outcomes.push(scoreQuery(item, clampToBudget(await search(item.query, limit), maxBytes)))
  }
  return summarizeRetrieval(outcomes, limit, maxBytes)
}

const share = (count: number, total: number) => (total === 0 ? 'n/a' : `${count}/${total}`)

/** The report as a Markdown table: counts only, no query or fact text. */
export function renderRetrievalMarkdown(report: RetrievalReport): string {
  const rows = report.groups
    .filter((group) => group.class !== 'no-answer')
    .map(
      (group) =>
        `| ${group.language} | ${group.class} | ${group.queries} | ${group.found} | ${group.top1} | ${group.factDelivered} | ${group.empty} |`
    )
  const total = report.answerable
  return [
    `| Language | Query class | Queries | Page found (top ${report.limit}) | Page first | Fact in returned text | No result |`,
    '| --- | --- | --- | --- | --- | --- | --- |',
    ...rows,
    `| all | all with an answer | ${total.queries} | ${total.found} | ${total.top1} | ${total.factDelivered} | ${total.empty} |`,
    '',
    `Queries with no answer in the seed that correctly returned nothing: ${share(report.unanswerable.empty, report.unanswerable.queries)}.`
  ].join('\n')
}
