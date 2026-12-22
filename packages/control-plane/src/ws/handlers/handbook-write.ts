// The Handbook's writes, pool and outcomes over the daemon socket (organization-handbook.md §6, §8), behind `handbook-write-v1`.
import { HANDBOOK_WRITE_FEATURE, isFrame } from '@agentconnect.md/protocol'
import { DaemonId } from '../../domain/ids.js'
import { chosenKnowledgeEntryIds } from '../../organization-knowledge/agent-scope.js'
import type { HandbookReader } from '../../organization-knowledge/handbook-map.js'
import type { HandbookWrites } from '../../organization-knowledge/handbook-writes.js'
import type { AgentRecord } from '../../persistence/ports.js'
import type { Handler } from './index.js'
import { servingRequester } from './organization-knowledge.js'

/** The writing agent: served by this connection, whose daemon advertises the write side; null once refused. */
async function handbookWriter(
  frame: { id: string; orgId?: string | undefined; payload: { agentId: string } },
  conn: Parameters<Handler>[1],
  deps: Parameters<Handler>[2]
): Promise<{ agent: AgentRecord; writes: HandbookWrites; reader: HandbookReader } | null> {
  // oxlint-disable-next-line eslint-js/no-restricted-syntax -- the authenticated connection's own daemon row
  const daemon = await deps.registry.getUnscoped(DaemonId(conn.daemonId))
  if (!daemon?.capabilities.features.includes(HANDBOOK_WRITE_FEATURE)) {
    conn.sendError(frame.id, 'SCOPE_DENIED', 'daemon did not advertise the Handbook write side', false)
    return null
  }
  if (!deps.handbookWrites) {
    conn.sendError(frame.id, 'INTERNAL', 'the Handbook write side is unavailable', true)
    return null
  }
  // The organization and the agent are proved here, never taken from a model (§8).
  const agent = await servingRequester(frame.payload.agentId, frame.orgId, daemon, conn, deps)
  if (!agent) {
    conn.sendError(frame.id, 'SCOPE_DENIED', 'requesting agent is not served by this daemon', false)
    return null
  }
  const entryIds = chosenKnowledgeEntryIds(agent)
  return {
    agent,
    writes: deps.handbookWrites,
    reader: { agentId: String(agent.id), ...(entryIds ? { entryIds } : {}) }
  }
}

/** A batch of observations and evidence; the reply gives each item's outcome, and says when learning is off. */
export const handleHandbookObserve: Handler = async (frame, conn, deps) => {
  if (!isFrame('handbook/observe')(frame)) return
  const got = await handbookWriter(frame, conn, deps)
  if (!got) return
  conn.replyTo(
    frame,
    'handbook/observe/ok',
    await got.writes.observe(got.agent.orgId, got.reader, frame.payload, new Date(deps.clock.now()))
  )
}

/** The pending observations this agent's Handbook pass is served. */
export const handleHandbookPool: Handler = async (frame, conn, deps) => {
  if (!isFrame('handbook/pool')(frame)) return
  const got = await handbookWriter(frame, conn, deps)
  if (!got) return
  conn.replyTo(
    frame,
    'handbook/pool/ok',
    await got.writes.served(got.agent.orgId, got.reader, frame.payload, new Date(deps.clock.now()))
  )
}

/** The statuses of this agent's own observations since its cursor; never a sentence. */
export const handleHandbookOutcomes: Handler = async (frame, conn, deps) => {
  if (!isFrame('handbook/outcomes')(frame)) return
  const got = await handbookWriter(frame, conn, deps)
  if (!got) return
  const outcomes = await got.writes.outcomes(got.agent.orgId, got.reader.agentId, frame.payload)
  if (!outcomes) {
    conn.sendError(frame.id, 'BAD_PAYLOAD', 'the cursor is not one this feed gave', false)
    return
  }
  conn.replyTo(frame, 'handbook/outcomes/ok', outcomes)
}
