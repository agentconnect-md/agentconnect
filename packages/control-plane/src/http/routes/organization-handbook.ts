// The Handbook for the console (organization-handbook.md §6.4, §9): the topic list, one topic page with its facts, the map as one agent gets it, and the learning switch.
import type { FastifyInstance, FastifyReply } from 'fastify'
import { z } from 'zod'
import type { ZodTypeProvider } from '../plugins/zod.js'
import { Tag } from '../plugins/openapi.js'
import type { HttpDeps } from '../deps.js'
import { ctxOf, denyNonOwner, orgOf } from '../rbac.js'
import { AgentId } from '../../domain/ids.js'
import { chosenKnowledgeEntryIds } from '../../organization-knowledge/agent-scope.js'
import { HandbookReads } from '../../organization-knowledge/handbook.js'
import type { HandbookLearning, HandbookTopicRow } from '../../persistence/ports.js'
import {
  ErrorDto,
  HandbookLearningDto,
  HandbookLearningPut,
  HandbookMapDto,
  HandbookMapQuery,
  HandbookTopicListDto,
  HandbookTopicPageDto
} from '../dto/index.js'

const TopicParam = z.object({ id: z.string().uuid() })

function topicDto(row: HandbookTopicRow) {
  return {
    id: row.id,
    slug: row.slug,
    title: row.title,
    description: row.description,
    visibility: row.visibility,
    readers: row.readers,
    currentRevision: row.currentRevision,
    changedAt: row.changedAt.toISOString(),
    factCount: row.factCount,
    disputedCount: row.disputedCount,
    staleCount: row.staleCount,
    reads: row.orgReads
  }
}

function learningDto(learning: HandbookLearning) {
  return {
    enabled: learning.enabled,
    changedAt: learning.changedAt?.toISOString() ?? null,
    changedByUserId: learning.changedByUserId
  }
}

function unavailable(reply: FastifyReply) {
  return reply.code(503).send({ error: 'Service Unavailable', statusCode: 503, message: 'the Handbook is unavailable' })
}

function missing(reply: FastifyReply, message: string) {
  return reply.code(404).send({ error: 'Not Found', statusCode: 404, message })
}

export function organizationHandbookRoutes(deps: HttpDeps) {
  return async function organizationHandbookRoutesPlugin(app: FastifyInstance): Promise<void> {
    const r = app.withTypeProvider<ZodTypeProvider>()
    const reads = deps.repos.handbook ? new HandbookReads(deps.repos.handbook) : undefined

    r.get(
      '/handbook/topics',
      {
        schema: {
          tags: [Tag.Knowledge],
          summary: 'List Handbook topic pages',
          description:
            "Lists the organization's topic pages with their fact counts, most read by the organization's agents in the last 30 days first, then most recently changed. No reader is named, so the list has no cut-off; the map of one agent is `GET /handbook/map`.",
          operationId: 'listHandbookTopics',
          response: { 200: HandbookTopicListDto, 503: ErrorDto }
        }
      },
      async (req, reply) => {
        if (!reads) return unavailable(reply)
        return (await reads.topics(orgOf(req), new Date())).map(topicDto)
      }
    )

    r.get(
      '/handbook/topics/:id',
      {
        schema: {
          tags: [Tag.Knowledge],
          summary: 'Get a Handbook topic page with its facts',
          description:
            "Returns one topic page: its current text and, for each fact line of the current revision, its stable id, status, source and date. A fact keeps its id when the page is rewritten around it or its markers change; a reworded line is a new fact. Reading here does not count as an agent's read.",
          operationId: 'getHandbookTopic',
          params: TopicParam,
          response: { 200: HandbookTopicPageDto, 404: ErrorDto, 503: ErrorDto }
        }
      },
      async (req, reply) => {
        if (!reads || !deps.repos.handbook) return unavailable(reply)
        const page = await reads.topicById(orgOf(req), req.params.id)
        if (!page) return missing(reply, 'Handbook topic not found')
        // The facts are those of the revision whose text is returned, so each line number points into it.
        const facts = await reads.facts(orgOf(req), page.id, page.currentRevision)
        const count = (status: string) => facts.filter((fact) => fact.status === status).length
        return {
          id: page.id,
          slug: page.slug ?? '',
          title: page.title,
          description: page.description,
          visibility: page.visibility,
          readers: page.readers,
          currentRevision: page.currentRevision,
          changedAt: page.revisionCreatedAt.toISOString(),
          factCount: count('active') + count('disputed'),
          disputedCount: count('disputed'),
          staleCount: count('stale'),
          content: page.content,
          source: page.source,
          createdAt: page.createdAt.toISOString(),
          facts: facts.map((fact) => ({
            id: fact.id,
            line: fact.line,
            section: fact.subject,
            text: fact.text,
            source: fact.source,
            date: fact.date,
            status: fact.status,
            protectedBy: fact.protectedBy,
            firstSeenAt: fact.firstSeenAt.toISOString(),
            lastConfirmedAt: fact.lastConfirmedAt?.toISOString() ?? null
          }))
        }
      }
    )

    r.get(
      '/handbook/map',
      {
        schema: {
          tags: [Tag.Knowledge],
          summary: "Render one agent's Handbook topic map",
          description:
            "Renders the topic map exactly as the picked agent receives it: the topics it may read by each page's visibility and the agent's own knowledge scope, in the agent's order (its own most read in 30 days, then the organization's most read, then the most recently changed), as whole lines inside the 4 KB budget with one closing line for the rest. `shown` is where the budget ran out for this reader; there is no cut-off without a reader. For an audience with people from outside, or an unknown one, the map is withheld.",
          operationId: 'renderHandbookMap',
          querystring: HandbookMapQuery,
          response: { 200: HandbookMapDto, 404: ErrorDto, 503: ErrorDto }
        }
      },
      async (req, reply) => {
        if (!reads) return unavailable(reply)
        const agent = await deps.repos.agent.get(orgOf(req), AgentId(req.query.agentId))
        if (!agent) return missing(reply, 'agent not found')
        const entryIds = chosenKnowledgeEntryIds(agent)
        const map = await reads.map(
          orgOf(req),
          { agentId: String(agent.id), ...(entryIds ? { entryIds } : {}) },
          req.query.audience,
          new Date()
        )
        return {
          agentId: String(agent.id),
          audience: req.query.audience,
          withheld: map.withheld,
          text: map.text,
          bytes: map.bytes,
          budgetBytes: map.budgetBytes,
          shown: map.shown,
          topics: map.topics.map((topic, i) => ({
            ...topicDto(topic),
            readerReads: topic.readerReads,
            inMap: i < map.shown
          }))
        }
      }
    )

    r.get(
      '/handbook/learning',
      {
        schema: {
          tags: [Tag.Knowledge],
          summary: 'Get the Handbook learning switch',
          description:
            "Says whether the organization's Handbook learns by itself. While it is on, agents' Dreams and turns send one-sentence observations, taken from the organization's members-only public channels or shared by a person on their own turn, to the Control Plane, which makes one a fact on a topic page when a person stated it or two independent pieces of evidence stand behind it, with no review. While it is off, nothing is taken into the pool and nothing becomes a fact. An organization that existed before this switch starts with it off; a new one starts with it on.",
          operationId: 'getHandbookLearning',
          response: { 200: HandbookLearningDto, 404: ErrorDto, 503: ErrorDto }
        }
      },
      async (req, reply) => {
        if (!deps.repos.handbookPool) return unavailable(reply)
        const learning = await deps.repos.handbookPool.learning(orgOf(req))
        return learning ? learningDto(learning) : missing(reply, 'organization not found')
      }
    )

    r.put(
      '/handbook/learning',
      {
        schema: {
          tags: [Tag.Knowledge],
          summary: 'Turn Handbook learning on or off',
          description:
            'Owners only. Turning it on lets observations from every agent of the organization reach the Control Plane and take effect as facts without review. Turning it off stops every automatic change at once: observations already waiting stay where they are until they expire, and facts already on topic pages are kept.',
          operationId: 'setHandbookLearning',
          body: HandbookLearningPut,
          response: { 200: HandbookLearningDto, 403: ErrorDto, 404: ErrorDto, 503: ErrorDto }
        }
      },
      async (req, reply) => {
        if (denyNonOwner(req, reply)) return
        if (!deps.repos.handbookPool) return unavailable(reply)
        const learning = await deps.repos.handbookPool.setLearning(
          orgOf(req),
          req.body.enabled,
          ctxOf(req).userId,
          new Date(deps.clock.now())
        )
        return learning ? learningDto(learning) : missing(reply, 'organization not found')
      }
    )
  }
}
