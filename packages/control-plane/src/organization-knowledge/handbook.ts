// What a reader gets from the Handbook (organization-handbook.md §5): the topic map, a topic page by name, and fact lines by search.
import type { OrgId } from '../domain/ids.js'
import type {
  HandbookFactHit,
  HandbookFactRecord,
  HandbookRepo,
  HandbookRetiredFact,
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
import { handbookRevisionKey } from './handbook-facts.js'
import { rankFactLines, searchLikePatterns, searchTerms } from './handbook-search.js'

/** How many candidate lines the database hands to the ranking. */
const SEARCH_CANDIDATES = 500

export type HandbookTopicRead =
  { status: 'ok'; page: OrganizationKnowledgeRecord } | { status: 'not_found' } | { status: 'withheld' }

/** One line a search found, with its page and the heading it stands under in the revision it was found in. */
export interface HandbookLineHit extends HandbookFactHit {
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
    const topics = await this.repo.listTopics(orgId, { since: readWindowStart(now), agentId: reader.agentId, now })
    return renderTopicMap({ topics, reader, audience })
  }

  /** Every topic page, most read by the organization first; no reader, so no cut-off (§9.2). */
  async topics(orgId: OrgId, now: Date, options: { includeArchived?: boolean } = {}): Promise<HandbookTopicRow[]> {
    const topics = await this.repo.listTopics(orgId, { since: readWindowStart(now), now, ...options })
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
    // This list only narrows the statement below; who reads a line is decided on what that statement returns.
    const pages = (await this.repo.listPages(orgId)).filter((page) => handbookPageReadable(page, reader, audience))
    const found = await this.repo.searchFacts(orgId, {
      pageIds: pages.map((page) => page.id),
      patterns: searchLikePatterns(searchTerms(query)),
      limit: SEARCH_CANDIDATES
    })
    // A page edited since the list was read may have new text and fewer readers: each line answers to the page row it came with.
    const candidates = found.filter((line) => handbookPageReadable(line.page, reader, audience))
    const ranked = rankFactLines(query, candidates, limit)
    const contents = await this.repo.revisionContents(
      orgId,
      ranked.map((line) => ({ pageId: line.pageId, revision: line.revision }))
    )
    return ranked.flatMap((line) => {
      // Headings come from the revision the line's place was read in, so a later edit cannot move it under another heading.
      const content = contents.get(handbookRevisionKey(line.pageId, line.revision))
      return content === undefined ? [] : [{ ...line, section: sectionAt(content, line.line) }]
    })
  }

  /** The facts of one revision of a topic page, for the console to show beside that revision's text. */
  facts(orgId: OrgId, pageId: string, revision: number): Promise<HandbookFactRecord[]> {
    return this.repo.listFacts(orgId, pageId, revision)
  }

  /** One topic page for the console, archived or not, with its counts as the topic list gives them. */
  async topicById(
    orgId: OrgId,
    id: string,
    now: Date
  ): Promise<{ page: OrganizationKnowledgeRecord; row: HandbookTopicRow } | null> {
    const page = await this.repo.getTopic(orgId, { id }, { includeArchived: true })
    const [row] = page
      ? await this.repo.listTopics(orgId, { since: readWindowStart(now), now, pageId: id, includeArchived: true })
      : []
    return page && row ? { page, row } : null
  }

  retiredFacts(orgId: OrgId, pageId: string): Promise<HandbookRetiredFact[]> {
    return this.repo.retiredFacts(orgId, pageId)
  }

  /** Count an agent's read of a topic page on the day of `now` (§5.3). */
  recordRead(orgId: OrgId, pageId: string, agentId: string, now: Date): Promise<void> {
    return this.repo.recordRead(orgId, pageId, agentId, now)
  }
}
