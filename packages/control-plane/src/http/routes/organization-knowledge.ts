import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import type { ZodTypeProvider } from '../plugins/zod.js'
import { Tag } from '../plugins/openapi.js'
import type { HttpDeps } from '../deps.js'
import { ctxOf, denyNonOwner, orgOf } from '../rbac.js'
import { actRefused, handbookViewerOf, memberReadsKnowledge } from '../handbook-access.js'
import { topicShapeRefusal } from '../../organization-knowledge/handbook-page-text.js'
import { viewerReadsTopic } from '../../organization-knowledge/handbook-viewer.js'
import type { OrgId } from '../../domain/ids.js'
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
  OrganizationKnowledgeRevisionRecord
} from '../../persistence/ports.js'
import {
  ErrorDto,
  IdParam,
  ManagedSkillDto,
  ManagedSkillListDto,
  ManagedSkillRevisionListDto,
  OrganizationKnowledgeDto,
  OrganizationKnowledgeListDto,
  OrganizationKnowledgeRevisionListDto,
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
    message: 'organization knowledge is unavailable'
  })
}

/** A document is read, archived and restored, and nothing writes one (organization-handbook.md §10). */
function documentsClosed(reply: FastifyReply) {
  return reply.code(409).send({
    error: 'Conflict',
    statusCode: 409,
    message: 'documents are read-only: they can be read, archived and restored, but not created or edited'
  })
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

    // An answer for API clients and consoles loaded before documents became read-only; it goes with the deprecation window.
    r.post(
      '/knowledge',
      {
        schema: {
          tags: [Tag.Knowledge],
          summary: 'Create a document (no longer possible)',
          description:
            'Always refused (409), and nothing is stored: documents are read-only. What the organization knows is written as facts on Handbook topic pages.',
          operationId: 'createOrganizationKnowledge',
          response: { 409: ErrorDto }
        }
      },
      async (_req, reply) => documentsClosed(reply)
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
            "Publishes an owner-authored revision of an organization record entry or a Handbook topic page, using optimistic revision fencing. A document is read-only and refuses every edit (409), its archive state and its versions unchanged. An organization record entry (About, Channels, People) keeps its title and must fit its shape; 400 names the line that failed. Removing a person from People keeps them out of it until they write their entry themselves, and a person who did so cannot be written back (409); owner changes to People are audited without content. A Handbook topic page is written as the person's revision (publication `manual`): every line must be a heading or a fact line that ends in its source and date, and the page holds at most 16 KB (400 otherwise); a line left as it was keeps its fact and whose it was, a line the person added, changed or brought back becomes theirs, which evidence can dispute but never retire, and a line they removed is retired as theirs, which the automation does not add back. `description` sets the line the topic map shows. An archived topic refuses the edit (409).",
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
        if (!isRecordKind(existing.kind)) return documentsClosed(reply)
        if (description !== undefined)
          return reply.code(400).send({
            error: 'Bad Request',
            statusCode: 400,
            message: 'only a Handbook topic page has a description'
          })
        return updateRecordEntry(req, reply, existing, existing.kind, expectedRevision, body.content)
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
  }
}
