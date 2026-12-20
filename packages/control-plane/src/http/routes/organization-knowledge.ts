import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import {
  ORGANIZATION_KNOWLEDGE_FEATURE,
  ORGANIZATION_SUGGESTION_REVIEW_FEATURE,
  KNOWLEDGE_SUGGEST_FEATURE
} from '@agentconnect.md/protocol'
import type { ZodTypeProvider } from '../plugins/zod.js'
import { Tag } from '../plugins/openapi.js'
import type { HttpDeps } from '../deps.js'
import { ctxOf, denyNonOwner, orgOf } from '../rbac.js'
import { actRefused, handbookViewerOf, memberReadsKnowledge } from '../handbook-access.js'
import { topicShapeRefusal } from '../../organization-knowledge/handbook-page-text.js'
import { viewerReadsTopic } from '../../organization-knowledge/handbook-viewer.js'
import { AgentId, DaemonId, type OrgId } from '../../domain/ids.js'
import { NoConnection } from '../../orchestrator/outbound.js'
import { ProtocolError } from '../../domain/errors.js'
import { ConnectionClosed } from '../../ws/registry.js'
import { packageSkillBundle, SkillBundleValidationError } from '../../organization-knowledge/skill-bundle.js'
import {
  organizationSuggestionSnapshotToken,
  suggestionContentMatches
} from '../../organization-knowledge/suggestion-snapshot.js'
import { OptedOutError } from '../../persistence/repositories/organization-record.repo.js'
import {
  changedPeopleKeys,
  isRecordKind,
  isTopicKind,
  recordShapeRefusal,
  removedPeopleKeys
} from '../../organization-knowledge/record.js'
import type {
  OrganizationRecordKind,
  ManagedSkillRecord,
  ManagedSkillRevisionRecord,
  OrganizationKnowledgeRecord,
  OrganizationKnowledgeRevisionRecord,
  OrganizationSuggestionRecord
} from '../../persistence/ports.js'
import {
  CreateOrganizationKnowledgeBody,
  ErrorDto,
  IdParam,
  ManagedSkillDto,
  ManagedSkillListDto,
  ManagedSkillRevisionListDto,
  OrganizationKnowledgeDto,
  OrganizationKnowledgeListDto,
  OrganizationKnowledgeRevisionListDto,
  OrganizationSuggestionContentDto,
  OrganizationSuggestionDto,
  OrganizationSuggestionListDto,
  OrganizationSuggestionListQuery,
  ReviewOrganizationSuggestionBody,
  SetOrganizationArtifactArchivedBody,
  UpdateOrganizationKnowledgeBody
} from '../dto/index.js'

const IncludeArchivedQuery = z.object({ includeArchived: z.stringbool().default(false) })

export function knowledgeDto(row: OrganizationKnowledgeRecord, canManage: boolean) {
  return {
    id: row.id,
    title: row.title,
    content: row.content,
    summary: row.summary,
    tags: row.tags,
    currentRevision: row.currentRevision,
    digest: row.digest,
    source: row.source,
    writerKind: row.writerKind,
    sourceAgentId: row.sourceAgentId,
    sourceDreamId: row.sourceDreamId,
    sourceSessionIds: row.sourceSessionIds,
    createdByUserId: row.createdByUserId,
    reviewedByUserId: row.reviewedByUserId,
    autoPublished: row.autoPublished === true,
    kind: row.kind,
    visibility: row.visibility,
    readers: row.readers,
    archivedAt: row.archivedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    revisionCreatedAt: row.revisionCreatedAt.toISOString(),
    canManage
  }
}

function skillDto(row: ManagedSkillRecord, canManage: boolean) {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    currentRevision: row.currentRevision,
    digest: row.digest,
    compressedBytes: row.compressedBytes,
    expandedBytes: row.expandedBytes,
    fileCount: row.fileCount,
    manifest: row.manifest,
    archivedAt: row.archivedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    canManage
  }
}

function suggestionDto(row: OrganizationSuggestionRecord, sourceAgentName: string | null, contentAvailable: boolean) {
  return {
    id: row.id,
    sourceAgentId: row.sourceAgentId,
    sourceAgentName,
    sourceDaemonId: row.sourceDaemonId,
    dreamId: row.dreamId,
    candidateId: row.candidateId,
    source: row.source,
    autoPublish: row.autoPublish,
    kind: row.kind,
    operation: row.operation,
    targetArtifactId: row.targetArtifactId,
    targetRevision: row.targetRevision,
    title: row.title,
    summary: row.summary,
    tags: row.tags,
    digest: row.digest,
    contentBytes: row.contentBytes,
    sessionIds: row.sessionIds,
    state: row.state,
    contentAvailable,
    reviewedAt: row.reviewedAt?.toISOString() ?? null,
    reviewReason: row.reviewReason,
    acceptedArtifactId: row.acceptedArtifactId,
    acceptedArtifactRevision: row.acceptedArtifactRevision,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString()
  }
}

function knowledgeRevisionDto(row: OrganizationKnowledgeRevisionRecord) {
  return {
    knowledgeId: row.knowledgeId,
    revision: row.revision,
    content: row.content,
    summary: row.summary,
    tags: row.tags,
    digest: row.digest,
    source: row.source,
    writerKind: row.writerKind,
    sourceAgentId: row.sourceAgentId,
    sourceDreamId: row.sourceDreamId,
    sourceSessionIds: row.sourceSessionIds,
    createdByUserId: row.createdByUserId,
    reviewedByUserId: row.reviewedByUserId,
    autoPublished: row.autoPublished === true,
    createdAt: row.createdAt.toISOString()
  }
}

function skillRevisionDto(row: ManagedSkillRevisionRecord) {
  return {
    managedSkillId: row.managedSkillId,
    revision: row.revision,
    digest: row.digest,
    compressedBytes: row.compressedBytes,
    expandedBytes: row.expandedBytes,
    fileCount: row.fileCount,
    manifest: row.manifest,
    source: row.source,
    sourceAgentId: row.sourceAgentId,
    sourceDreamId: row.sourceDreamId,
    sourceSessionIds: row.sourceSessionIds,
    createdByUserId: row.createdByUserId,
    reviewedByUserId: row.reviewedByUserId,
    createdAt: row.createdAt.toISOString()
  }
}

function missing(reply: FastifyReply, message = 'organization artifact not found') {
  return reply.code(404).send({ error: 'Not Found', statusCode: 404, message })
}

function unavailable(reply: FastifyReply) {
  return reply.code(503).send({
    error: 'Service Unavailable',
    statusCode: 503,
    message: 'the source daemon is offline or has paused organization-suggestion review; content remains staged there'
  })
}

async function suggestionReviewAvailable(
  deps: HttpDeps,
  orgId: OrgId,
  sourceDaemonId: string | null,
  sourceAgentId: string,
  source: OrganizationSuggestionRecord['source'] = 'dream'
): Promise<boolean> {
  if (!sourceDaemonId) return false
  const live = deps.liveness.get(sourceDaemonId)
  if (live?.reachable !== true || live.state !== 'READY') return false
  const [daemon, agent] = await Promise.all([
    deps.registry.getAvailable(orgId, DaemonId(sourceDaemonId)),
    deps.repos.agent.get(orgId, AgentId(sourceAgentId))
  ])
  if (!agent) return false
  // The staged bytes sit on the member that dreamt them, so ask the delivery seam whether it still
  // serves the agent — `agent.daemonId` alone misses a duty holder, and a pool agent names nobody.
  const serving = await deps.agentDelivery.daemonsFor(agent)
  return (
    serving.includes(sourceDaemonId) &&
    daemon?.capabilities.features.includes(ORGANIZATION_KNOWLEDGE_FEATURE) === true &&
    daemon.capabilities.features.includes(ORGANIZATION_SUGGESTION_REVIEW_FEATURE) &&
    // An agent's suggestion is read and decided with `source`, which only a daemon still advertising it takes.
    (source !== 'agent' || daemon.capabilities.features.includes(KNOWLEDGE_SUGGEST_FEATURE))
  )
}

function suggestionReadUnavailable(err: unknown): boolean {
  return err instanceof NoConnection || err instanceof ConnectionClosed || err instanceof ProtocolError
}

export function organizationKnowledgeRoutes(deps: HttpDeps) {
  return async function organizationKnowledgeRoutesPlugin(app: FastifyInstance): Promise<void> {
    const r = app.withTypeProvider<ZodTypeProvider>()
    const repo = deps.repos.organizationKnowledge

    // An owner's edit or clear of a record entry: its shape checked, its title kept, People's removals marked (§5.16).
    const updateRecordEntry = async (
      req: FastifyRequest,
      reply: FastifyReply,
      existing: OrganizationKnowledgeRecord,
      kind: OrganizationRecordKind,
      expectedRevision: number,
      content: string
    ) => {
      const record = deps.repos.organizationRecord
      if (!record) return unavailable(reply)
      const refusal = recordShapeRefusal(kind, content)
      if (refusal) return reply.code(400).send({ error: 'Bad Request', statusCode: 400, message: refusal })
      const people = kind === 'people'
      const removed = people ? removedPeopleKeys(existing.content, content) : []
      if (people) {
        const optedOut = new Set(await record.optOut(orgOf(req)))
        if (changedPeopleKeys(existing.content, content).some((key) => optedOut.has(key)))
          return reply.code(409).send({
            error: 'Conflict',
            statusCode: 409,
            message: 'a person who removed their entry stays out of People until they write it themselves'
          })
      }
      let written: Awaited<ReturnType<typeof record.write>>
      try {
        written = await record.write(orgOf(req), kind, {
          baseRevision: expectedRevision,
          content,
          provenance: { source: 'manual', ...(ctxOf(req).userId ? { createdByUserId: ctxOf(req).userId } : {}) },
          optOut: { mark: removed, lift: [] },
          now: new Date()
        })
      } catch (err) {
        if (!(err instanceof OptedOutError)) throw err
        return reply.code(409).send({ error: 'Conflict', statusCode: 409, message: err.message })
      }
      if (written.outcome !== 'written')
        return reply.code(409).send({
          error: 'Conflict',
          statusCode: 409,
          message: 'knowledge changed since it was loaded; refresh before publishing'
        })
      if (people)
        await deps.repos.audit
          .append({
            kind: 'memory_change',
            orgId: orgOf(req),
            ...(req.principal ? { actorUserId: req.principal.userId } : {}),
            frameType: 'knowledge/people',
            message: removed.length ? 'people entries cleared' : 'people edited',
            details: { operation: removed.length ? 'clear' : 'edit', knowledgeId: existing.id, removed: removed.length }
          })
          .catch((err: unknown) => req.log.warn({ err }, 'knowledge: audit append failed'))
      return knowledgeDto(written.entry, true)
    }

    const fanOutManagedSkill = async (orgId: OrgId, managedSkillId: string): Promise<void> => {
      const agents = (await deps.repos.agent.list(orgId)).filter((agent) =>
        agent.managedSkills.includes(managedSkillId)
      )
      await Promise.all(
        agents.map((agent) =>
          deps.agentDelivery.upsert(agent, (err, daemonId) => {
            app.log.warn({ err, agentId: agent.id, daemonId }, 'managed-skill fan-out deferred to reconnect roster')
          })
        )
      )
    }

    r.get(
      '/knowledge',
      {
        schema: {
          tags: [Tag.Knowledge],
          summary: 'List accepted organization knowledge',
          description:
            'Lists the current accepted knowledge revision of every entry, visible to every member of the organization. A Handbook topic page narrowed to chosen agents is listed only for an owner and for a member who can see one of those agents.',
          operationId: 'listOrganizationKnowledge',
          querystring: IncludeArchivedQuery,
          response: { 200: OrganizationKnowledgeListDto, 503: ErrorDto }
        }
      },
      async (req, reply) => {
        if (!repo) return unavailable(reply)
        const rows = await repo.listKnowledge(orgOf(req), req.query.includeArchived)
        const canManage = ctxOf(req).role === 'owner'
        // A topic page narrowed to chosen agents is listed for a member who can see one of them.
        const viewer = rows.some((row) => row.kind === 'topic') ? await handbookViewerOf(deps, req) : undefined
        return rows
          .filter((row) => row.kind !== 'topic' || !viewer || viewerReadsTopic(viewer, row))
          .map((row) => knowledgeDto(row, canManage))
      }
    )

    r.post(
      '/knowledge',
      {
        schema: {
          tags: [Tag.Knowledge],
          summary: 'Publish organization knowledge manually',
          description:
            'Publishes the first immutable revision of an owner-authored organization knowledge entry. `visibility` and `readers` say which agents read it; every agent does by default.',
          operationId: 'createOrganizationKnowledge',
          body: CreateOrganizationKnowledgeBody,
          response: { 201: OrganizationKnowledgeDto, 403: ErrorDto, 503: ErrorDto }
        }
      },
      async (req, reply) => {
        if (denyNonOwner(req, reply)) return
        if (!repo) return unavailable(reply)
        const { visibility, readers, ...body } = req.body
        // Readers are kept to the organization's agents, as the visibility route keeps them.
        const known = new Set((await deps.repos.agent.list(orgOf(req))).map((agent) => String(agent.id)))
        const row = await repo.createKnowledge(
          orgOf(req),
          {
            ...body,
            ...(visibility
              ? { visibility: { visibility, readers: [...new Set(readers ?? [])].filter((id) => known.has(id)) } }
              : {})
          },
          { source: 'manual', createdByUserId: ctxOf(req).userId }
        )
        return reply.code(201).send(knowledgeDto(row, true))
      }
    )

    r.get(
      '/knowledge/:id',
      {
        schema: {
          tags: [Tag.Knowledge],
          summary: 'Get organization knowledge',
          description: 'Returns the current accepted revision of one organization knowledge entry.',
          operationId: 'getOrganizationKnowledge',
          params: IdParam,
          response: { 200: OrganizationKnowledgeDto, 404: ErrorDto, 503: ErrorDto }
        }
      },
      async (req, reply) => {
        if (!repo) return unavailable(reply)
        const row = await repo.getKnowledge(orgOf(req), req.params.id)
        if (!row || !(await memberReadsKnowledge(deps, req, row))) return missing(reply)
        return knowledgeDto(row, ctxOf(req).role === 'owner')
      }
    )

    r.patch(
      '/knowledge/:id',
      {
        schema: {
          tags: [Tag.Knowledge],
          summary: 'Publish a new immutable knowledge revision',
          description:
            "Publishes an owner-authored revision using optimistic revision fencing. An organization record entry (About, Channels, People) keeps its title and must fit its shape; 400 names the line that failed. Removing a person from People keeps them out of it until they write their entry themselves, and a person who did so cannot be written back (409); owner changes to People are audited without content. A Handbook topic page is written as the person's revision (publication `manual`): every line must be a heading or a fact line that ends in its source and date, and the page holds at most 16 KB (400 otherwise); a line left as it was keeps its fact and whose it was, a line the person added, changed or brought back becomes theirs, which evidence can dispute but never retire, and a line they removed is retired as theirs, which the automation does not add back. `description` sets the line the topic map shows. An archived topic refuses the edit (409).",
          operationId: 'updateOrganizationKnowledge',
          params: IdParam,
          body: UpdateOrganizationKnowledgeBody,
          response: {
            200: OrganizationKnowledgeDto,
            400: ErrorDto,
            403: ErrorDto,
            404: ErrorDto,
            409: ErrorDto,
            503: ErrorDto
          }
        }
      },
      async (req, reply) => {
        if (denyNonOwner(req, reply)) return
        if (!repo) return unavailable(reply)
        const existing = await repo.getKnowledge(orgOf(req), req.params.id)
        if (!existing) return missing(reply)
        const { expectedRevision, description, ...body } = req.body
        if (isTopicKind(existing.kind)) {
          if (!deps.repos.handbookActs) return unavailable(reply)
          const refusal = topicShapeRefusal(body.content)
          if (refusal) return reply.code(400).send({ error: 'Bad Request', statusCode: 400, message: refusal })
          // The topic's lock is taken and the revision checked under it, so the edit and a promotion never write over each other.
          const edited = await deps.repos.handbookActs.editTopic(
            orgOf(req),
            existing.id,
            {
              expectedRevision,
              title: body.title,
              content: body.content,
              ...(description !== undefined ? { description } : {})
            },
            ctxOf(req).userId,
            new Date(deps.clock.now())
          )
          if (!edited.ok) return actRefused(reply, edited)
          const row = await repo.getKnowledge(orgOf(req), existing.id)
          return row ? knowledgeDto(row, true) : missing(reply)
        }
        if (description !== undefined)
          return reply.code(400).send({
            error: 'Bad Request',
            statusCode: 400,
            message: 'only a Handbook topic page has a description'
          })
        if (isRecordKind(existing.kind))
          return updateRecordEntry(req, reply, existing, existing.kind, expectedRevision, body.content)
        const row = await repo.updateKnowledge(orgOf(req), req.params.id, expectedRevision, body, {
          source: 'manual',
          createdByUserId: ctxOf(req).userId
        })
        if (!row) {
          return reply.code(409).send({
            error: 'Conflict',
            statusCode: 409,
            message: 'knowledge changed since it was loaded; refresh before publishing'
          })
        }
        return knowledgeDto(row, true)
      }
    )

    r.get(
      '/knowledge/:id/revisions',
      {
        schema: {
          tags: [Tag.Knowledge],
          summary: 'List immutable organization knowledge revisions',
          description: 'Lists every immutable revision and its provenance, newest first.',
          operationId: 'listOrganizationKnowledgeRevisions',
          params: IdParam,
          response: { 200: OrganizationKnowledgeRevisionListDto, 404: ErrorDto, 503: ErrorDto }
        }
      },
      async (req, reply) => {
        if (!repo) return unavailable(reply)
        const existing = await repo.getKnowledge(orgOf(req), req.params.id)
        if (!existing || !(await memberReadsKnowledge(deps, req, existing))) return missing(reply)
        return (await repo.listKnowledgeRevisions(existing.id)).map(knowledgeRevisionDto)
      }
    )

    r.post(
      '/knowledge/:id/archive',
      {
        schema: {
          tags: [Tag.Knowledge],
          summary: 'Archive or restore organization knowledge',
          description:
            "Archives or restores an organization knowledge entry without deleting its revisions. The organization record's entries refuse it (409). An archived Handbook topic page leaves the topic list, the map and search; no observation is taken for it and none becomes a fact on it, and what waits for it is held until the topic is restored or the observation expires.",
          operationId: 'archiveOrganizationKnowledge',
          params: IdParam,
          body: SetOrganizationArtifactArchivedBody,
          response: { 200: OrganizationKnowledgeDto, 403: ErrorDto, 404: ErrorDto, 409: ErrorDto, 503: ErrorDto }
        }
      },
      async (req, reply) => {
        if (denyNonOwner(req, reply)) return
        if (!repo) return unavailable(reply)
        const existing = await repo.getKnowledge(orgOf(req), req.params.id)
        if (!existing) return missing(reply)
        // The record's entries are what the assistant-mode agents write; a clear empties one instead.
        if (isRecordKind(existing.kind))
          return reply.code(409).send({
            error: 'Conflict',
            statusCode: 409,
            message: 'the organization record is not archived; clear an entry instead'
          })
        if (isTopicKind(existing.kind)) {
          if (!deps.repos.handbookActs) return unavailable(reply)
          // Under the topic's lock, where a promotion reads the archive state it must respect.
          const archived = await deps.repos.handbookActs.setArchived(
            orgOf(req),
            existing.id,
            req.body.archived,
            ctxOf(req).userId,
            new Date(deps.clock.now())
          )
          if (!archived.ok) return actRefused(reply, archived)
          const after = await repo.getKnowledge(orgOf(req), existing.id)
          return after ? knowledgeDto(after, true) : missing(reply)
        }
        const row = await repo.setKnowledgeArchived(orgOf(req), req.params.id, req.body.archived, ctxOf(req).userId)
        return knowledgeDto(row, true)
      }
    )

    r.get(
      '/managed-skills',
      {
        schema: {
          tags: [Tag.Knowledge],
          summary: 'List accepted managed Agent Skills bundles',
          description: 'Lists current centrally approved managed Agent Skills bundles for the organization.',
          operationId: 'listManagedSkills',
          querystring: IncludeArchivedQuery,
          response: { 200: ManagedSkillListDto, 503: ErrorDto }
        }
      },
      async (req, reply) => {
        if (!repo) return unavailable(reply)
        const rows = await repo.listManagedSkills(orgOf(req), req.query.includeArchived)
        const canManage = ctxOf(req).role === 'owner'
        return rows.map((row) => skillDto(row, canManage))
      }
    )

    r.get(
      '/managed-skills/:id',
      {
        schema: {
          tags: [Tag.Knowledge],
          summary: 'Get a managed Agent Skills bundle',
          description: 'Returns the current approved metadata for one managed Agent Skills bundle.',
          operationId: 'getManagedSkill',
          params: IdParam,
          response: { 200: ManagedSkillDto, 404: ErrorDto, 503: ErrorDto }
        }
      },
      async (req, reply) => {
        if (!repo) return unavailable(reply)
        const row = await repo.getManagedSkill(orgOf(req), req.params.id)
        if (!row) return missing(reply, 'managed skill not found')
        return skillDto(row, ctxOf(req).role === 'owner')
      }
    )

    r.get(
      '/managed-skills/:id/revisions',
      {
        schema: {
          tags: [Tag.Knowledge],
          summary: 'List immutable managed skill revisions',
          description: 'Lists every immutable managed-skill revision with bundle metadata and provenance.',
          operationId: 'listManagedSkillRevisions',
          params: IdParam,
          response: { 200: ManagedSkillRevisionListDto, 404: ErrorDto, 503: ErrorDto }
        }
      },
      async (req, reply) => {
        if (!repo) return unavailable(reply)
        const existing = await repo.getManagedSkill(orgOf(req), req.params.id)
        if (!existing) return missing(reply, 'managed skill not found')
        return (await repo.listManagedSkillRevisions(existing.id)).map(skillRevisionDto)
      }
    )

    r.post(
      '/managed-skills/:id/archive',
      {
        schema: {
          tags: [Tag.Knowledge],
          summary: 'Archive or restore a managed Agent Skills bundle',
          description: 'Archives or restores a managed skill and reconciles agents that enable it.',
          operationId: 'archiveManagedSkill',
          params: IdParam,
          body: SetOrganizationArtifactArchivedBody,
          response: { 200: ManagedSkillDto, 403: ErrorDto, 404: ErrorDto, 503: ErrorDto }
        }
      },
      async (req, reply) => {
        if (denyNonOwner(req, reply)) return
        if (!repo) return unavailable(reply)
        const existing = await repo.getManagedSkill(orgOf(req), req.params.id)
        if (!existing) return missing(reply, 'managed skill not found')
        const row = await repo.setManagedSkillArchived(orgOf(req), req.params.id, req.body.archived, ctxOf(req).userId)

        // Reconcile every enabling placed agent. Offline/error fan-out is best
        // effort; register/ok remains the durable reconnect backstop.
        await fanOutManagedSkill(orgOf(req), row.id)
        return skillDto(row, true)
      }
    )

    r.get(
      '/knowledge-suggestions',
      {
        schema: {
          tags: [Tag.Knowledge],
          summary: 'List retained Dream suggestions',
          description: 'Lists owner-reviewable suggestion metadata, from a Dream or written by an agent in a turn.',
          operationId: 'listOrganizationKnowledgeSuggestions',
          querystring: OrganizationSuggestionListQuery,
          response: { 200: OrganizationSuggestionListDto, 403: ErrorDto, 503: ErrorDto }
        }
      },
      async (req, reply) => {
        if (denyNonOwner(req, reply)) return
        if (!repo) return unavailable(reply)
        const rows = await repo.listSuggestions(orgOf(req), req.query)
        const names = new Map<string, string | null>()
        await Promise.all(
          [...new Set(rows.map((row) => row.sourceAgentId))].map(async (id) => {
            const agent = await deps.repos.agent.get(orgOf(req), AgentId(id))
            names.set(id, agent?.displayName ?? agent?.name ?? null)
          })
        )
        const availability = new Map<string, boolean>()
        const availabilityKey = (daemonId: string, agentId: string, source: string) =>
          `${daemonId}:${agentId}:${source}`
        await Promise.all(
          [
            ...new Map(
              rows.flatMap((row) =>
                row.sourceDaemonId
                  ? [[availabilityKey(row.sourceDaemonId, row.sourceAgentId, row.source), row] as const]
                  : []
              )
            ).entries()
          ].map(async ([key, row]) => {
            availability.set(
              key,
              await suggestionReviewAvailable(deps, orgOf(req), row.sourceDaemonId, row.sourceAgentId, row.source)
            )
          })
        )
        return rows.map((row) =>
          suggestionDto(
            row,
            names.get(row.sourceAgentId) ?? null,
            row.state === 'pending' &&
              row.sourceDaemonId !== null &&
              availability.get(availabilityKey(row.sourceDaemonId, row.sourceAgentId, row.source)) === true
          )
        )
      }
    )

    r.get(
      '/knowledge-suggestions/:id/content',
      {
        schema: {
          tags: [Tag.Knowledge],
          summary: 'Read one daemon-local suggestion body',
          description: 'Reads and verifies the staged body and returns a token binding the inspected snapshot.',
          operationId: 'readOrganizationKnowledgeSuggestion',
          params: IdParam,
          response: {
            200: OrganizationSuggestionContentDto,
            403: ErrorDto,
            404: ErrorDto,
            409: ErrorDto,
            503: ErrorDto
          }
        }
      },
      async (req, reply) => {
        if (denyNonOwner(req, reply)) return
        if (!repo) return unavailable(reply)
        const suggestion = await repo.getSuggestion(orgOf(req), req.params.id)
        if (!suggestion) return missing(reply, 'suggestion not found')
        if (suggestion.state !== 'pending') {
          return reply.code(409).send({ error: 'Conflict', statusCode: 409, message: 'suggestion is already reviewed' })
        }
        if (!suggestion.sourceDaemonId) return unavailable(reply)
        if (
          !(await suggestionReviewAvailable(
            deps,
            orgOf(req),
            suggestion.sourceDaemonId,
            suggestion.sourceAgentId,
            suggestion.source
          ))
        ) {
          return unavailable(reply)
        }
        try {
          const content = await deps.control.organizationSuggestionRead(
            suggestion.sourceDaemonId,
            {
              sourceAgentId: suggestion.sourceAgentId,
              dreamId: suggestion.dreamId,
              candidateId: suggestion.candidateId,
              ...(suggestion.source === 'agent' ? { source: 'agent' as const } : {}),
              kind: suggestion.kind
            },
            orgOf(req)
          )
          if (!content.exists || !content.body || !suggestionContentMatches(suggestion, content.digest, content.body)) {
            return reply.code(409).send({
              error: 'Conflict',
              statusCode: 409,
              message: 'the staged suggestion is missing or no longer matches its metadata'
            })
          }
          return content.body.kind === 'knowledge'
            ? {
                kind: 'knowledge' as const,
                digest: content.digest,
                snapshotToken: organizationSuggestionSnapshotToken(suggestion),
                content: content.body.content,
                summary: suggestion.summary,
                tags: suggestion.tags
              }
            : {
                kind: 'skill' as const,
                digest: content.digest,
                snapshotToken: organizationSuggestionSnapshotToken(suggestion),
                files: content.body.files
              }
        } catch (err) {
          if (suggestionReadUnavailable(err)) {
            app.log.warn({ err, suggestionId: suggestion.id }, 'organization suggestion content read unavailable')
            return unavailable(reply)
          }
          throw err
        }
      }
    )

    r.post(
      '/knowledge-suggestions/:id/review',
      {
        schema: {
          tags: [Tag.Knowledge],
          summary: 'Accept or reject one suggestion',
          description: 'Records an owner decision; acceptance requires the exact token returned during inspection.',
          operationId: 'reviewOrganizationKnowledgeSuggestion',
          params: IdParam,
          body: ReviewOrganizationSuggestionBody,
          response: {
            200: OrganizationSuggestionDto,
            400: ErrorDto,
            403: ErrorDto,
            404: ErrorDto,
            409: ErrorDto,
            503: ErrorDto
          }
        }
      },
      async (req, reply) => {
        if (denyNonOwner(req, reply)) return
        if (!repo) return unavailable(reply)
        const suggestion = await repo.getSuggestion(orgOf(req), req.params.id)
        if (!suggestion) return missing(reply, 'suggestion not found')
        if (suggestion.state !== 'pending') {
          return reply.code(409).send({ error: 'Conflict', statusCode: 409, message: 'suggestion is already reviewed' })
        }

        if (req.body.decision === 'reject') {
          // A rejection installs nothing, so it does not wait for the source daemon: a later sync carries it there (§7.4).
          const rejected = await repo.rejectSuggestion(orgOf(req), suggestion.id, ctxOf(req).userId, req.body.reason)
          if (rejected.state !== 'rejected') {
            return reply.code(409).send({
              error: 'Conflict',
              statusCode: 409,
              message: 'suggestion was reviewed concurrently; refresh before retrying'
            })
          }
          if (
            suggestion.sourceDaemonId &&
            (await suggestionReviewAvailable(
              deps,
              orgOf(req),
              suggestion.sourceDaemonId,
              suggestion.sourceAgentId,
              suggestion.source
            ))
          ) {
            void deps.control
              .organizationSuggestionReview(
                suggestion.sourceDaemonId,
                {
                  sourceAgentId: suggestion.sourceAgentId,
                  dreamId: suggestion.dreamId,
                  candidateId: suggestion.candidateId,
                  ...(suggestion.source === 'agent' ? { source: 'agent' as const } : {}),
                  state: 'rejected'
                },
                orgOf(req)
              )
              .catch((err) =>
                app.log.warn(
                  { err, suggestionId: suggestion.id, decision: 'rejected' },
                  'organization suggestion decision convergence deferred'
                )
              )
          }
          const agent = await deps.repos.agent.get(orgOf(req), AgentId(suggestion.sourceAgentId))
          return suggestionDto(rejected, agent?.displayName ?? agent?.name ?? null, false)
        }

        if (req.body.snapshotToken !== organizationSuggestionSnapshotToken(suggestion)) {
          return reply.code(409).send({
            error: 'Conflict',
            statusCode: 409,
            message: 'suggestion metadata changed after it was inspected; refresh and inspect it again'
          })
        }

        if (!suggestion.sourceDaemonId) return unavailable(reply)
        if (
          !(await suggestionReviewAvailable(
            deps,
            orgOf(req),
            suggestion.sourceDaemonId,
            suggestion.sourceAgentId,
            suggestion.source
          ))
        ) {
          return unavailable(reply)
        }
        let content
        try {
          content = await deps.control.organizationSuggestionRead(
            suggestion.sourceDaemonId,
            {
              sourceAgentId: suggestion.sourceAgentId,
              dreamId: suggestion.dreamId,
              candidateId: suggestion.candidateId,
              ...(suggestion.source === 'agent' ? { source: 'agent' as const } : {}),
              kind: suggestion.kind
            },
            orgOf(req)
          )
        } catch (err) {
          if (suggestionReadUnavailable(err)) {
            app.log.warn({ err, suggestionId: suggestion.id }, 'organization suggestion acceptance read unavailable')
            return unavailable(reply)
          }
          throw err
        }
        if (!content.exists || !content.body || !suggestionContentMatches(suggestion, content.digest, content.body)) {
          return reply.code(409).send({
            error: 'Conflict',
            statusCode: 409,
            message: 'the staged suggestion is missing or no longer matches its metadata'
          })
        }

        let result
        try {
          if (suggestion.kind === 'knowledge' && content.body.kind === 'knowledge') {
            result = await repo.acceptKnowledgeSuggestion(
              orgOf(req),
              suggestion.id,
              {
                title: suggestion.title,
                content: content.body.content,
                summary: suggestion.summary,
                tags: suggestion.tags
              },
              req.body.snapshotToken,
              ctxOf(req).userId
            )
          } else if (suggestion.kind === 'skill' && content.body.kind === 'skill') {
            const bundle = packageSkillBundle(content.body.files, suggestion.title)
            result = await repo.acceptSkillSuggestion(
              orgOf(req),
              suggestion.id,
              { ...bundle, name: suggestion.title, candidateDigest: content.digest },
              req.body.snapshotToken,
              ctxOf(req).userId
            )
          } else {
            return reply.code(409).send({ error: 'Conflict', statusCode: 409, message: 'suggestion kind mismatch' })
          }
        } catch (err) {
          if (err instanceof SkillBundleValidationError) {
            return reply.code(400).send({ error: 'Bad Request', statusCode: 400, message: err.message })
          }
          throw err
        }

        if (result.outcome !== 'accepted') {
          const reason =
            result.outcome === 'not_pending'
              ? 'suggestion is already reviewed'
              : result.outcome === 'metadata_changed'
                ? 'suggestion metadata changed while it was inspected; refresh and inspect it again'
                : result.outcome === 'stale_target'
                  ? 'the target has a newer revision; regenerate the suggestion'
                  : result.outcome === 'target_missing'
                    ? 'the target entry no longer exists, or is About, Channels or People, which agents write through their memory files'
                    : 'a managed skill with this name already exists'
          return reply.code(409).send({ error: 'Conflict', statusCode: 409, message: reason })
        }

        if (suggestion.kind === 'skill' && result.suggestion.acceptedArtifactId) {
          await fanOutManagedSkill(orgOf(req), result.suggestion.acceptedArtifactId)
        }

        void deps.control
          .organizationSuggestionReview(
            suggestion.sourceDaemonId,
            {
              sourceAgentId: suggestion.sourceAgentId,
              dreamId: suggestion.dreamId,
              candidateId: suggestion.candidateId,
              ...(suggestion.source === 'agent' ? { source: 'agent' as const } : {}),
              state: 'accepted'
            },
            orgOf(req)
          )
          .catch((err) =>
            app.log.warn(
              { err, suggestionId: suggestion.id, decision: 'accepted' },
              'organization suggestion decision convergence deferred'
            )
          )
        const agent = await deps.repos.agent.get(orgOf(req), AgentId(suggestion.sourceAgentId))
        return suggestionDto(result.suggestion, agent?.displayName ?? agent?.name ?? null, false)
      }
    )
  }
}
