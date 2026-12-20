// Who reads a Handbook page, and the topic map rendered for one reader inside its budget (organization-handbook.md §5.1, §5.2).
import type { KnowledgeReader, OrganizationKnowledgeKind } from '../persistence/ports.js'
import { readerReads } from './agent-scope.js'

/** A conversation's audience as its daemon knows it; `unknown` is read as people from outside (§5.1). */
export type HandbookAudience = 'members' | 'outsiders' | 'unknown'

/** The map's standing-context budget (§5.1). */
export const TOPIC_MAP_BUDGET_BYTES = 4 * 1024
/** How far back reads count when the map is ordered (§5.2). */
export const TOPIC_MAP_READ_WINDOW_DAYS = 30

export type HandbookReader = Pick<KnowledgeReader, 'agentId' | 'entryIds'>

/** Whether a reader gets a page: its visibility and the agent's own scope, and for a topic page or People only among the organization's members (§5.1). */
export function handbookPageReadable(
  page: { id: string; kind: OrganizationKnowledgeKind; visibility: 'all' | 'selected'; readers: readonly string[] },
  reader: HandbookReader,
  audience: HandbookAudience
): boolean {
  if ((page.kind === 'topic' || page.kind === 'people') && audience !== 'members') return false
  return readerReads(page, reader)
}

/** One topic page as the map lists it. */
export interface MapTopic {
  id: string
  slug: string
  title: string
  description: string | null
  /** Facts in the current revision that are neither retired nor stale. */
  factCount: number
  changedAt: Date
  /** This reader's reads in the window; 0 when no reader is named. */
  readerReads: number
  /** Every agent's reads in the window. */
  orgReads: number
  /** Since when an owner keeps the topic above the cut-off (§9.2); null when it is not pinned. */
  pinnedAt: Date | null
  visibility: 'all' | 'selected'
  readers: readonly string[]
}

export interface RenderedTopicMap<T extends MapTopic = MapTopic> {
  /** The audience holds people from outside or is unknown: no map is given. */
  withheld: boolean
  text: string
  bytes: number
  budgetBytes: number
  /** Every topic the reader may read, in the map's order. */
  topics: T[]
  /** How many of `topics`, from the first, have a line; the rest are found by search only. */
  shown: number
}

const bytes = (text: string) => Buffer.byteLength(text, 'utf8')

/** The map's order for one reader (§5.2, §9.2): the pinned topics, earliest pin first, then its own most read, then the organization's, then the most recently changed. */
export function orderTopicsForReader<T extends MapTopic>(topics: readonly T[]): T[] {
  return [...topics].sort(
    (a, b) =>
      Number(b.pinnedAt !== null) - Number(a.pinnedAt !== null) ||
      (a.pinnedAt?.getTime() ?? 0) - (b.pinnedAt?.getTime() ?? 0) ||
      b.readerReads - a.readerReads ||
      b.orgReads - a.orgReads ||
      b.changedAt.getTime() - a.changedAt.getTime() ||
      (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0)
  )
}

/** One topic's line: its name, its description, its fact count. */
export function topicMapLine(topic: Pick<MapTopic, 'slug' | 'description' | 'factCount'>): string {
  const description = topic.description?.replace(/\s+/g, ' ').trim()
  const count = `${topic.factCount} ${topic.factCount === 1 ? 'fact' : 'facts'}`
  return description ? `- ${topic.slug}: ${description} (${count})` : `- ${topic.slug} (${count})`
}

/** The closing line for the topics the budget left out (§5.2). */
export function topicMapFoldLine(count: number): string {
  return `and ${count} more ${count === 1 ? 'topic' : 'topics'}; use \`findKnowledge\``
}

/** Whether the pinned topics' lines fit the budget beside the fold line for every other topic: what a reader of all of them would need (§9.2). */
export function pinnedTopicsFit(
  topics: readonly Pick<MapTopic, 'slug' | 'description' | 'factCount' | 'pinnedAt'>[],
  budgetBytes = TOPIC_MAP_BUDGET_BYTES
): boolean {
  const pinned = topics.filter((topic) => topic.pinnedAt !== null)
  const rest = topics.length - pinned.length
  const lines = [...pinned.map(topicMapLine), ...(rest > 0 ? [topicMapFoldLine(rest)] : [])]
  return bytes(lines.join('\n')) <= budgetBytes
}

/** Render one reader's map: whole lines in the reader's order until the budget runs out, then one fold line; pins come first, so when they alone do not fit, the earliest hold their lines and the later ones are folded with the rest. */
export function renderTopicMap<T extends MapTopic>(input: {
  topics: readonly T[]
  reader: HandbookReader
  audience: HandbookAudience
  budgetBytes?: number
}): RenderedTopicMap<T> {
  const budgetBytes = input.budgetBytes ?? TOPIC_MAP_BUDGET_BYTES
  if (input.audience !== 'members') return { withheld: true, text: '', bytes: 0, budgetBytes, topics: [], shown: 0 }
  const topics = orderTopicsForReader(
    input.topics.filter((topic) => handbookPageReadable({ ...topic, kind: 'topic' }, input.reader, input.audience))
  )
  const lines = topics.map(topicMapLine)
  // The longest prefix of whole lines that fits with the fold line for the rest.
  const prefix = [0]
  for (const line of lines) prefix.push(prefix[prefix.length - 1]! + bytes(line) + 1)
  for (let shown = lines.length; shown >= 0; shown--) {
    const rest = lines.length - shown
    const size = rest === 0 ? Math.max(0, prefix[shown]! - 1) : prefix[shown]! + bytes(topicMapFoldLine(rest))
    if (size > budgetBytes) continue
    const text = [...lines.slice(0, shown), ...(rest > 0 ? [topicMapFoldLine(rest)] : [])].join('\n')
    return { withheld: false, text, bytes: bytes(text), budgetBytes, topics, shown }
  }
  return { withheld: false, text: '', bytes: 0, budgetBytes, topics, shown: 0 }
}
