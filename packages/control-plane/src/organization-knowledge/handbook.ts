// What a reader gets from the Handbook (organization-handbook.md §5): the topic map, a topic page by name, and fact lines by search.
import type { OrgId } from '../domain/ids.js'
import type {
  HandbookFactRecord,
  HandbookPageRow,
  HandbookRepo,
  HandbookTopicRow,
  OrganizationKnowledgeRecord
} from '../persistence/ports.js'
import {
  handbookPageReadable,
  renderTopicMap,
  TOPIC_MAP_READ_WINDOW_DAYS,
  type HandbookAudience,
  type HandbookReader,
  type RenderedTopicMap
} from './handbook-map.js'
import { rankFactLines, searchLikePatterns, searchTerms } from './handbook-search.js'

/** How many candidate lines the database hands to the ranking. */
const SEARCH_CANDIDATES = 500

export type HandbookTopicRead =
  { status: 'ok'; page: OrganizationKnowledgeRecord } | { status: 'not_found' } | { status: 'withheld' }

/** One line a search found, with its page and the heading it stands under. */
export interface HandbookLineHit extends HandbookFactRecord {
  page: HandbookPageRow
  section: string | null
  score: number
}

/** The first day reads count from, for a map rendered at `now`. */
export function readWindowStart(now: Date): Date {
  return new Date(now.getTime() - TOPIC_MAP_READ_WINDOW_DAYS * 24 * 60 * 60 * 1000)
}

/** The heading a line stands under: the nearest "##" or deeper heading above it, without its marks. */
export function sectionAt(content: string, line: number): string | null {
  const lines = content.split('\n')
  for (let i = Math.min(line, lines.length) - 2; i >= 0; i--) {
    const heading = /^#{2,6}\s+(.*?)\s*$/.exec(lines[i]!.replace(/\r$/, ''))
    if (heading) return heading[1]!.replace(/\s*`[^`\s]+`\s*$/, '') || null
  }
  return null
}

export class HandbookReads {
  constructor(private readonly repo: HandbookRepo) {}

  /** One reader's topic map; withheld unless the audience is the organization's members (§5.1, §5.2). */
  async map(
    orgId: OrgId,
    reader: HandbookReader,
    audience: HandbookAudience,
    now: Date
  ): Promise<RenderedTopicMap<HandbookTopicRow>> {
    if (audience !== 'members') return renderTopicMap<HandbookTopicRow>({ topics: [], reader, audience })
    const topics = await this.repo.listTopics(orgId, { since: readWindowStart(now), agentId: reader.agentId })
    return renderTopicMap({ topics, reader, audience })
  }

  /** Every topic page, most read by the organization first; no reader, so no cut-off (§9.2). */
  async topics(orgId: OrgId, now: Date): Promise<HandbookTopicRow[]> {
    const topics = await this.repo.listTopics(orgId, { since: readWindowStart(now) })
    return topics.sort(
      (a, b) =>
        b.orgReads - a.orgReads ||
        b.changedAt.getTime() - a.changedAt.getTime() ||
        (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0)
    )
  }

  /** A topic page whole, by name, for one reader; a page the reader does not read answers as a missing one. */
  async topic(
    orgId: OrgId,
    slug: string,
    reader: HandbookReader,
    audience: HandbookAudience
  ): Promise<HandbookTopicRead> {
    if (audience !== 'members') return { status: 'withheld' }
    const page = await this.repo.getTopic(orgId, { slug })
    if (!page || !handbookPageReadable(page, reader, audience)) return { status: 'not_found' }
    return { status: 'ok', page }
  }

  /** Fact lines that answer a query, across the core entries and topic pages the reader gets (§5.3). */
  async search(
    orgId: OrgId,
    query: string,
    reader: HandbookReader,
    audience: HandbookAudience,
    limit: number
  ): Promise<HandbookLineHit[]> {
    const pages = (await this.repo.listPages(orgId)).filter((page) => handbookPageReadable(page, reader, audience))
    const byId = new Map(pages.map((page) => [page.id, page]))
    const candidates = await this.repo.searchFacts(orgId, {
      pageIds: [...byId.keys()],
      patterns: searchLikePatterns(searchTerms(query)),
      limit: SEARCH_CANDIDATES
    })
    const ranked = rankFactLines(query, candidates, limit)
    const contents = await this.repo.pageContents(orgId, [...new Set(ranked.map((line) => line.pageId))])
    return ranked.flatMap((line) => {
      const page = byId.get(line.pageId)
      return page ? [{ ...line, page, section: sectionAt(contents.get(line.pageId) ?? '', line.line) }] : []
    })
  }

  /** The facts of a topic page's current revision, for the console. */
  facts(orgId: OrgId, pageId: string): Promise<HandbookFactRecord[]> {
    return this.repo.listFacts(orgId, pageId)
  }

  topicById(orgId: OrgId, id: string): Promise<OrganizationKnowledgeRecord | null> {
    return this.repo.getTopic(orgId, { id })
  }

  /** Count an agent's read of a topic page on the day of `now` (§5.3). */
  recordRead(orgId: OrgId, pageId: string, agentId: string, now: Date): Promise<void> {
    return this.repo.recordRead(orgId, pageId, agentId, now)
  }
}
