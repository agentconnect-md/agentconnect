import {
  HANDBOOK_FEATURE,
  isFrame,
  KNOWLEDGE_RECORD_FEATURE,
  KNOWLEDGE_SUGGEST_FEATURE,
  ORGANIZATION_KNOWLEDGE_FEATURE,
  ORGANIZATION_SUGGESTION_REVIEW_FEATURE,
  parseOrganizationFile
} from '@agentconnect.md/protocol'
import { AgentId, DaemonId, OrgId } from '../../domain/ids.js'
import { PLACEMENT_ONLY } from '../../orchestrator/placementResolver.js'
import type { DaemonView } from '../../ports.js'
import { chosenKnowledgeEntryIds, readerReads } from '../../organization-knowledge/agent-scope.js'
import type { AgentRecord, KnowledgeReader } from '../../persistence/ports.js'
import {
  OptedOutError,
  RECORD_TITLES,
  recordKindOfFile
} from '../../persistence/repositories/organization-record.repo.js'
import type { Handler } from './index.js'

async function featureDaemon(
  frameId: string,
  conn: Parameters<Handler>[1],
  deps: Parameters<Handler>[2]
): Promise<DaemonView | null> {
  // Install-wide read: the connection's OWN daemon row, whose org is null on a pool member,
  // so no org fence exists to apply (org-scoped-data-layer.md §4).
  // eslint-disable-next-line no-restricted-syntax -- the authenticated connection's own daemon row
  const daemon = await deps.registry.getUnscoped(DaemonId(conn.daemonId))
  if (!daemon || !daemon.capabilities.features.includes(ORGANIZATION_KNOWLEDGE_FEATURE)) {
    conn.sendError(frameId, 'SCOPE_DENIED', 'daemon did not advertise organization knowledge support', false)
    return null
  }
  return daemon
}

function clampUtf8(text: string, maxBytes: number): { content: string; truncated: boolean; bytes: number } {
  const source = Buffer.from(text, 'utf8')
  if (source.byteLength <= maxBytes) return { content: text, truncated: false, bytes: source.byteLength }
  let end = Math.max(0, maxBytes)
  while (end > 0 && (source[end]! & 0xc0) === 0x80) end -= 1
  const content = source.subarray(0, end).toString('utf8')
  return { content, truncated: true, bytes: Buffer.byteLength(content) }
}

/** The requester an organization read may be served for: in the frame's org, and served by this
 *  connection right now. Authority is the live seam — placement PLUS the duty leases this member
 *  holds — because a pool agent names no machine and `agent.daemonId` would refuse every read from
 *  the very member running it. */
export async function servingRequester(
  requesterAgentId: string,
  frameOrgId: string | undefined,
  daemon: DaemonView,
  conn: Parameters<Handler>[1],
  deps: Parameters<Handler>[2]
) {
  const orgId = frameOrgId ? OrgId(frameOrgId) : daemon.orgId
  if (!orgId) return null
  const requester = await deps.agent.get(orgId, AgentId(requesterAgentId))
  if (!requester) return null
  const resolver = deps.placementResolver ?? PLACEMENT_ONLY
  return (await resolver.mayAct(requester, conn.daemonId)) ? requester : null
}

/** The requester as a knowledge reader: its id, the audience flag, and the entries it narrowed itself to (§15.3, §17). */
function readerOf(requester: AgentRecord, withOutsiders: boolean): KnowledgeReader {
  const entryIds = chosenKnowledgeEntryIds(requester)
  return { agentId: String(requester.id), withOutsiders, ...(entryIds ? { entryIds } : {}) }
}

/** On-demand search. Organization membership is derived from the served
 * requester, never from daemon-supplied org input. */
export const handleKnowledgeSearch: Handler = async (frame, conn, deps) => {
  if (!isFrame('knowledge/search')(frame)) return
  const daemon = await featureDaemon(frame.id, conn, deps)
  if (!daemon) return
  const repo = deps.organizationKnowledge
  if (!repo) {
    conn.sendError(frame.id, 'INTERNAL', 'organization knowledge is unavailable', true)
    return
  }
  const requester = await servingRequester(frame.payload.requesterAgentId, frame.orgId, daemon, conn, deps)
  if (!requester) {
    conn.sendError(frame.id, 'SCOPE_DENIED', 'requesting agent is not served by this daemon', false)
    return
  }

  const rows = await repo.searchKnowledge(requester.orgId, {
    query: frame.payload.query,
    ...(frame.payload.tags !== undefined ? { tags: frame.payload.tags } : {}),
    limit: frame.payload.limit,
    reader: readerOf(requester, frame.payload.withOutsiders === true)
  })
  let remaining = frame.payload.maxBytes
  const items = []
  for (const row of rows) {
    if (remaining <= 0) break
    const body = clampUtf8(row.content, remaining)
    remaining -= body.bytes
    items.push({
      id: row.id,
      title: row.title,
      summary: row.summary,
      tags: row.tags,
      revision: row.currentRevision,
      updatedAt: row.updatedAt.toISOString(),
      content: body.content,
      truncated: body.truncated
    })
  }
  conn.replyTo(frame, 'knowledge/search/ok', { items })
}

/** List recent org knowledge (query-less) the requester's org can see — the
 * browse companion to search, so a dreamer can enumerate what already exists
 * before proposing new. Org scope comes from the served requester. */
export const handleKnowledgeList: Handler = async (frame, conn, deps) => {
  if (!isFrame('knowledge/list')(frame)) return
  const daemon = await featureDaemon(frame.id, conn, deps)
  if (!daemon) return
  const repo = deps.organizationKnowledge
  if (!repo) {
    conn.sendError(frame.id, 'INTERNAL', 'organization knowledge is unavailable', true)
    return
  }
  const requester = await servingRequester(frame.payload.requesterAgentId, frame.orgId, daemon, conn, deps)
  if (!requester) {
    conn.sendError(frame.id, 'SCOPE_DENIED', 'requesting agent is not served by this daemon', false)
    return
  }
  const tags = frame.payload.tags
  const reader = readerOf(requester, frame.payload.withOutsiders === true)
  const rows = (await repo.listKnowledge(requester.orgId, false, reader))
    .filter((row) => tags === undefined || tags.every((t) => row.tags.includes(t)))
    .slice(0, frame.payload.limit)
  let remaining = frame.payload.maxBytes
  const items = []
  for (const row of rows) {
    if (remaining <= 0) break
    const body = clampUtf8(row.content, remaining)
    remaining -= body.bytes
    items.push({
      id: row.id,
      title: row.title,
      summary: row.summary,
      tags: row.tags,
      revision: row.currentRevision,
      updatedAt: row.updatedAt.toISOString(),
      content: body.content,
      truncated: body.truncated
    })
  }
  conn.replyTo(frame, 'knowledge/list/ok', { items })
}

/** The record's agent: served by this connection, advertising the record, and in assistant mode (§15.2); null once refused. `handbookRead` admits any agent whose daemon advertises the Handbook (organization-handbook.md §5.1). */
async function recordAgent(
  frame: { id: string; orgId?: string | undefined; payload: { agentId: string } },
  conn: Parameters<Handler>[1],
  deps: Parameters<Handler>[2],
  handbookRead = false
) {
  // eslint-disable-next-line no-restricted-syntax -- the authenticated connection's own daemon row
  const daemon = await deps.registry.getUnscoped(DaemonId(conn.daemonId))
  if (!daemon?.capabilities.features.includes(KNOWLEDGE_RECORD_FEATURE)) {
    conn.sendError(frame.id, 'SCOPE_DENIED', 'daemon did not advertise the organization record', false)
    return null
  }
  if (!deps.organizationRecord) {
    conn.sendError(frame.id, 'INTERNAL', 'the organization record is unavailable', true)
    return null
  }
  const agent = await servingRequester(frame.payload.agentId, frame.orgId, daemon, conn, deps)
  if (!agent) {
    conn.sendError(frame.id, 'SCOPE_DENIED', 'requesting agent is not served by this daemon', false)
    return null
  }
  const assistant = agent.assistantMode?.enabled === true
  if (!assistant && !handbookRead) {
    conn.sendError(
      frame.id,
      'SCOPE_DENIED',
      'only an assistant-mode agent reads People and writes the organization record',
      false
    )
    return null
  }
  if (!assistant && !daemon.capabilities.features.includes(HANDBOOK_FEATURE)) {
    conn.sendError(frame.id, 'SCOPE_DENIED', 'daemon did not advertise the Handbook', false)
    return null
  }
  return { agent, assistant, record: deps.organizationRecord }
}

const NOT_A_READER = 'People is not visible to this agent; an owner chooses which agents read it'

/** Whether an agent reads an entry: every agent under `all`, the listed ones under `selected` (§15.1). */
function readsEntry(entry: { visibility: string; readers: string[] }, agentId: string): boolean {
  return entry.visibility === 'all' || entry.readers.includes(agentId)
}

/** One record entry: for an assistant-mode agent's memory tools, created with the record when the organization has none; About or Channels as they stand for any other agent. */
export const handleKnowledgeRecordRead: Handler = async (frame, conn, deps) => {
  if (!isFrame('knowledge/record/read')(frame)) return
  const kind = recordKindOfFile(frame.payload.file)
  const got = await recordAgent(frame, conn, deps, kind !== 'people')
  if (!got) return
  const agentId = String(got.agent.id)
  // Only an assistant-mode agent's read creates the record; any other agent reads what is there.
  const read = await got.record.read(got.agent.orgId, kind, got.assistant ? { sourceAgentId: agentId } : undefined)
  if (!read) {
    if (got.assistant) conn.sendError(frame.id, 'INTERNAL', 'the organization record could not be created', true)
    else conn.sendError(frame.id, 'SCOPE_DENIED', 'the organization has no record yet', false)
    return
  }
  // The agent's own scope comes from its row, never from the frame (organization-knowledge.md §17).
  const entryIds = chosenKnowledgeEntryIds(got.agent)
  if (!readerReads(read.entry, { agentId, ...(entryIds ? { entryIds } : {}) })) {
    const refusal =
      kind === 'people' ? NOT_A_READER : `${RECORD_TITLES[kind]} is not among the entries this agent reads`
    conn.sendError(frame.id, 'SCOPE_DENIED', refusal, false)
    return
  }
  conn.replyTo(frame, 'knowledge/record/ok', {
    id: read.entry.id,
    revision: read.entry.currentRevision,
    updatedAt: read.entry.revisionCreatedAt.toISOString(),
    content: read.entry.content,
    // The opt-out keys serve the record's writers, so only an assistant-mode agent is sent them.
    ...(got.assistant ? { optOut: read.optOut } : {})
  })
}

/** A revision-checked write of one record entry; the daemon ran every person rule, so the Control Plane checks the shape again and the revision. */
export const handleKnowledgeRecordWrite: Handler = async (frame, conn, deps) => {
  if (!isFrame('knowledge/record/write')(frame)) return
  const got = await recordAgent(frame, conn, deps)
  if (!got) return
  const { file, content, baseRevision, writerKind, optOut } = frame.payload
  const shape = parseOrganizationFile(file, content)
  if (!shape.ok) {
    conn.sendError(frame.id, 'BAD_PAYLOAD', shape.refusal, false)
    return
  }
  // An agent People is not visible to neither reads it nor writes it, so no conflict answer carries its text either.
  const current = await got.record.read(got.agent.orgId, recordKindOfFile(file), {
    sourceAgentId: String(got.agent.id)
  })
  if (current && !readsEntry(current.entry, String(got.agent.id))) {
    conn.sendError(frame.id, 'SCOPE_DENIED', NOT_A_READER, false)
    return
  }
  let written: Awaited<ReturnType<typeof got.record.write>>
  try {
    written = await got.record.write(got.agent.orgId, recordKindOfFile(file), {
      baseRevision,
      content,
      provenance: { source: 'agent', sourceAgentId: String(got.agent.id), writerKind },
      optOut,
      now: new Date(deps.clock.now())
    })
  } catch (err) {
    if (!(err instanceof OptedOutError)) throw err
    conn.sendError(frame.id, 'SCOPE_DENIED', `${err.message}. Nothing was saved.`, false)
    return
  }
  if (written.outcome === 'missing') {
    conn.sendError(frame.id, 'INTERNAL', 'the organization record could not be created', true)
    return
  }
  if (written.outcome === 'conflict') {
    conn.replyTo(frame, 'knowledge/record/conflict', {
      id: written.entry.id,
      revision: written.entry.currentRevision,
      updatedAt: written.entry.revisionCreatedAt.toISOString(),
      content: written.entry.content,
      optOut: written.optOut
    })
    return
  }
  conn.replyTo(frame, 'knowledge/record/ok', {
    id: written.entry.id,
    revision: written.entry.currentRevision,
    updatedAt: written.entry.revisionCreatedAt.toISOString()
  })
}

/** List or search accepted organization skills (metadata only) the requester's
 * org can see, so a dreamer can enumerate existing skills and choose
 * update-vs-create. `query` filters by name/description; absent ⇒ list. */
export const handleOrgSkills: Handler = async (frame, conn, deps) => {
  if (!isFrame('skills/org')(frame)) return
  const daemon = await featureDaemon(frame.id, conn, deps)
  if (!daemon) return
  const repo = deps.organizationKnowledge
  if (!repo) {
    conn.sendError(frame.id, 'INTERNAL', 'organization skills are unavailable', true)
    return
  }
  const requester = await servingRequester(frame.payload.requesterAgentId, frame.orgId, daemon, conn, deps)
  if (!requester) {
    conn.sendError(frame.id, 'SCOPE_DENIED', 'requesting agent is not served by this daemon', false)
    return
  }
  const q = frame.payload.query?.toLowerCase()
  const rows = (await repo.listManagedSkills(requester.orgId, false))
    .filter((s) => q === undefined || s.name.toLowerCase().includes(q) || s.description.toLowerCase().includes(q))
    .slice(0, frame.payload.limit)
  conn.replyTo(frame, 'skills/org/ok', {
    items: rows.map((s) => ({
      id: s.id,
      name: s.name,
      description: s.description,
      revision: s.currentRevision,
      updatedAt: s.updatedAt.toISOString()
    }))
  })
}

/** Reconnect/completion inventory upsert. Only agents this member currently SERVES may
 * publish metadata; CP review state stays authoritative. */
export const handleOrganizationSuggestionsSync: Handler = async (frame, conn, deps) => {
  if (!isFrame('knowledge/suggestions/sync')(frame)) return
  const daemon = await featureDaemon(frame.id, conn, deps)
  if (!daemon) return
  const orgId = frame.orgId ? OrgId(frame.orgId) : daemon.orgId
  if (!orgId) {
    conn.sendError(frame.id, 'SCOPE_DENIED', 'organization is required', false)
    return
  }
  const repo = deps.organizationKnowledge
  if (!repo) {
    conn.sendError(frame.id, 'INTERNAL', 'organization knowledge is unavailable', true)
    return
  }
  // Authority is the live seam, never `agent.daemonId`: a pool agent names no machine, so
  // placement equality would silently empty the inventory of the very members that dream.
  const resolver = deps.placementResolver ?? PLACEMENT_ONLY
  const claimed = new Set(
    frame.payload.suggestions
      .filter((suggestion) => suggestion.state === 'proposed')
      .map((suggestion) => suggestion.sourceAgentId)
  )
  const allowed = new Set<string>()
  const switchedOn = new Set<string>()
  for (const agent of await deps.agent.list(orgId)) {
    if (!claimed.has(String(agent.id))) continue
    if (!(await resolver.mayAct(agent, conn.daemonId))) continue
    allowed.add(String(agent.id))
    if (agent.autoPublishKnowledge) switchedOn.add(String(agent.id))
  }
  // An agent-written suggestion is indexed only from a daemon that takes its decisions back (§16.1).
  const agentWritten = daemon.capabilities.features.includes(KNOWLEDGE_SUGGEST_FEATURE)
  const proposed = frame.payload.suggestions.filter(
    (suggestion) =>
      suggestion.state === 'proposed' &&
      allowed.has(suggestion.sourceAgentId) &&
      (suggestion.source !== 'agent' || (agentWritten && suggestion.kind === 'knowledge'))
  )
  const records = await repo.syncSuggestions(orgId, conn.daemonId, proposed)
  const decides = daemon.capabilities.features.includes(ORGANIZATION_SUGGESTION_REVIEW_FEATURE)
  conn.replyTo(frame, 'knowledge/suggestions/sync/ok', {
    decisions: decides
      ? records
          .filter((row) => row.state !== 'pending')
          .map((row) => ({
            sourceAgentId: row.sourceAgentId,
            dreamId: row.dreamId,
            candidateId: row.candidateId,
            ...(row.source === 'agent' ? { source: 'agent' as const } : {}),
            state: row.state as 'accepted' | 'rejected'
          }))
      : []
  })
  // §16.3: answered, the inventory's marked rows of agents still switched on are published without review.
  const marked = records.filter(
    (row) => row.autoPublish && row.state === 'pending' && switchedOn.has(row.sourceAgentId)
  )
  if (decides && marked.length > 0 && deps.knowledgeAutoPublish) {
    void deps.knowledgeAutoPublish
      .afterSync(orgId, conn.daemonId, marked)
      .catch((err: unknown) =>
        deps.log.warn?.({ err, daemonId: conn.daemonId }, 'organization suggestion automatic publication failed')
      )
  }
}

/** Download one immutable ZIP revision only for an agent that explicitly has
 * the managed skill enabled. */
export const handleManagedSkillRead: Handler = async (frame, conn, deps) => {
  if (!isFrame('managed-skill/read')(frame)) return
  const daemon = await featureDaemon(frame.id, conn, deps)
  if (!daemon) return
  const repo = deps.organizationKnowledge
  if (!repo) {
    conn.sendError(frame.id, 'INTERNAL', 'managed skills are unavailable', true)
    return
  }
  const requester = await servingRequester(frame.payload.requesterAgentId, frame.orgId, daemon, conn, deps)
  if (!requester || !requester.managedSkills.includes(frame.payload.managedSkillId)) {
    conn.sendError(frame.id, 'SCOPE_DENIED', 'managed skill is not enabled for this agent', false)
    return
  }
  // The managed-skill id comes from the daemon's frame, so it is fenced on the REQUESTER's org —
  // the one thing this handler has already proved (this connection serves the agent). The revision
  // fences through that parent (§3.6).
  const skill = await repo.getManagedSkill(requester.orgId, frame.payload.managedSkillId)
  const revision = await repo.getManagedSkillRevision(frame.payload.managedSkillId, frame.payload.revision)
  if (!skill || skill.archivedAt !== null || !revision) {
    conn.sendError(frame.id, 'BAD_PAYLOAD', 'managed skill revision not found', false)
    return
  }
  if (frame.payload.offset > revision.archive.byteLength) {
    conn.sendError(frame.id, 'BAD_PAYLOAD', 'managed skill offset exceeds archive size', false)
    return
  }
  const end = Math.min(revision.archive.byteLength, frame.payload.offset + frame.payload.limit)
  const data = revision.archive.subarray(frame.payload.offset, end)
  conn.replyTo(frame, 'managed-skill/chunk', {
    managedSkillId: frame.payload.managedSkillId,
    revision: frame.payload.revision,
    digest: revision.digest,
    size: revision.archive.byteLength,
    offset: frame.payload.offset,
    nextOffset: end,
    data: Buffer.from(data).toString('base64'),
    truncated: end < revision.archive.byteLength
  })
}
