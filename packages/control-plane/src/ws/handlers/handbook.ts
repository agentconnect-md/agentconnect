// The Handbook's reads over the daemon socket (organization-handbook.md §5, §8), behind `handbook-v1`.
import { HANDBOOK_FEATURE, isFrame } from '@agentconnect.md/protocol'
import { DaemonId } from '../../domain/ids.js'
import { chosenKnowledgeEntryIds } from '../../organization-knowledge/agent-scope.js'
import type { HandbookReads } from '../../organization-knowledge/handbook.js'
import type { HandbookReader } from '../../organization-knowledge/handbook-map.js'
import type { AgentRecord } from '../../persistence/ports.js'
import type { Handler } from './index.js'
import { servingRequester } from './organization-knowledge.js'

/** The reads' agent: served by this connection, whose daemon advertises the Handbook; null once refused. */
async function handbookReader(
  frame: { id: string; orgId?: string | undefined; payload: { agentId: string } },
  conn: Parameters<Handler>[1],
  deps: Parameters<Handler>[2]
): Promise<{ agent: AgentRecord; reads: HandbookReads; reader: HandbookReader } | null> {
  // oxlint-disable-next-line eslint-js/no-restricted-syntax -- the authenticated connection's own daemon row
  const daemon = await deps.registry.getUnscoped(DaemonId(conn.daemonId))
  if (!daemon?.capabilities.features.includes(HANDBOOK_FEATURE)) {
    conn.sendError(frame.id, 'SCOPE_DENIED', 'daemon did not advertise the Handbook', false)
    return null
  }
  if (!deps.handbook) {
    conn.sendError(frame.id, 'INTERNAL', 'the Handbook is unavailable', true)
    return null
  }
  const agent = await servingRequester(frame.payload.agentId, frame.orgId, daemon, conn, deps)
  if (!agent) {
    conn.sendError(frame.id, 'SCOPE_DENIED', 'requesting agent is not served by this daemon', false)
    return null
  }
  // The agent's own scope comes from its row, never from the frame (organization-knowledge.md §17).
  const entryIds = chosenKnowledgeEntryIds(agent)
  return { agent, reads: deps.handbook, reader: { agentId: String(agent.id), ...(entryIds ? { entryIds } : {}) } }
}

/** The topic map rendered for one agent; withheld unless the audience is the organization's members. */
export const handleHandbookMap: Handler = async (frame, conn, deps) => {
  if (!isFrame('handbook/map')(frame)) return
  const got = await handbookReader(frame, conn, deps)
  if (!got) return
  const [map, learning] = await Promise.all([
    got.reads.map(got.agent.orgId, got.reader, frame.payload.audience, new Date(deps.clock.now())),
    deps.handbookWrites?.learning(got.agent.orgId)
  ])
  conn.replyTo(frame, 'handbook/map/ok', {
    withheld: map.withheld,
    text: map.text,
    shown: map.shown,
    total: map.topics.length,
    learning: learning?.enabled === true
  })
}

/** One topic page, whole, by name; a read that returns the page is counted for the agent by day. */
export const handleHandbookTopic: Handler = async (frame, conn, deps) => {
  if (!isFrame('handbook/topic')(frame)) return
  const got = await handbookReader(frame, conn, deps)
  if (!got) return
  const read = await got.reads.topic(got.agent.orgId, frame.payload.slug, got.reader, frame.payload.audience)
  if (read.status !== 'ok') {
    conn.replyTo(frame, 'handbook/topic/ok', { status: read.status })
    return
  }
  const { page } = read
  // A count that fails is logged; the read is still answered.
  await got.reads
    .recordRead(got.agent.orgId, page.id, got.reader.agentId, new Date(deps.clock.now()))
    .catch((err: unknown) => deps.log.warn?.({ err, pageId: page.id }, 'handbook read was not counted'))
  conn.replyTo(frame, 'handbook/topic/ok', {
    status: 'ok',
    page: {
      id: page.id,
      slug: page.slug ?? frame.payload.slug,
      title: page.title,
      description: page.description,
      revision: page.currentRevision,
      updatedAt: page.revisionCreatedAt.toISOString(),
      content: page.content
    }
  })
}

/** Fact lines that answer a query, across the pages the agent reads in this audience. */
export const handleHandbookSearch: Handler = async (frame, conn, deps) => {
  if (!isFrame('handbook/search')(frame)) return
  const got = await handbookReader(frame, conn, deps)
  if (!got) return
  const { query, audience, limit } = frame.payload
  const hits = await got.reads.search(got.agent.orgId, query, got.reader, audience, limit)
  conn.replyTo(frame, 'handbook/search/ok', {
    lines: hits.flatMap((hit) =>
      // A retired line is never read, and a line over the frame's bounds is left to the page read.
      hit.status === 'retired' || hit.text.length > 4096 || hit.source.length > 1024
        ? []
        : [
            {
              factId: hit.id,
              pageId: hit.pageId,
              kind: hit.page.kind as 'organization' | 'channels' | 'people' | 'topic',
              title: hit.page.title,
              slug: hit.page.kind === 'topic' ? hit.page.slug : null,
              section: hit.section?.slice(0, 512) ?? null,
              text: hit.text,
              source: hit.source,
              date: hit.date,
              status: hit.status
            }
          ]
    )
  })
}
