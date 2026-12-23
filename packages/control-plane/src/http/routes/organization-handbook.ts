// The Handbook for the console (organization-handbook.md §6.4, §6.5, §7, §9): the topic list, one topic page with its facts, the map as one agent gets it, the learning switch, Recent changes, and a person's undo, retire, restore and pin.
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import type { ZodTypeProvider } from '../plugins/zod.js'
import { Tag } from '../plugins/openapi.js'
import type { HttpDeps } from '../deps.js'
import { ctxOf, denyNonOwner, orgOf } from '../rbac.js'
import { actRefused, handbookViewerOf } from '../handbook-access.js'
import { canView } from '../../authorization/policy.js'
import { AgentId, type OrgId } from '../../domain/ids.js'
import { chosenKnowledgeEntryIds } from '../../organization-knowledge/agent-scope.js'
import { HandbookReads } from '../../organization-knowledge/handbook.js'
import { topicPageFull } from '../../organization-knowledge/handbook-page-text.js'
import { viewerReadsTopic } from '../../organization-knowledge/handbook-viewer.js'
import type {
  HandbookActResult,
  HandbookChangeRecord,
  HandbookLearning,
  HandbookTopicRow,
  HandbookViewer
} from '../../persistence/ports.js'
import {
  ErrorDto,
  HandbookChangeDto,
  HandbookChangeListDto,
  HandbookChangesQuery,
  HandbookLearningDto,
  HandbookLearningPut,
  HandbookMapDto,
  HandbookMapQuery,
  HandbookPinBody,
  HandbookTopicListDto,
  HandbookTopicListQuery,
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
    sources: row.sources,
    reads: row.orgReads,
    archivedAt: row.archivedAt?.toISOString() ?? null,
    pinned: row.pinnedAt !== null,
    pinnedAt: row.pinnedAt?.toISOString() ?? null,
    waiting: row.waiting,
    needsPerson: {
      disputedProtected: row.disputedProtected,
      waitingOnRetired: row.waitingOnRetired,
      full: topicPageFull(row.bytes)
    }
  }
}

/** Who retired a fact, from the index's `user:<id>` or `evidence`. */
function retiredByDto(retiredBy: string | null) {
  if (retiredBy === 'evidence') return { kind: 'evidence' as const }
  return retiredBy?.startsWith('user:') ? { kind: 'person' as const, userId: retiredBy.slice(5) } : null
}

/** One change as the feed lists it; the agent behind an automatic change is named only to a member who can see that agent. */
function changeDto(change: HandbookChangeRecord, viewer: HandbookViewer) {
  const agentSeen = change.agentId !== null && (viewer.all || viewer.agentIds.includes(change.agentId))
  return {
    id: change.id,
    at: change.at.toISOString(),
    kind: change.kind,
    topic: {
      id: change.page.id,
      slug: change.page.slug,
      title: change.page.title,
      archived: change.page.archivedAt !== null
    },
    fact: change.fact,
    revision: change.revision,
    publication: change.publication,
    actor: change.actorUserId
      ? { kind: 'person' as const, userId: change.actorUserId }
      : {
          kind: 'automatic' as const,
          agentId: agentSeen ? change.agentId : null,
          evidence: {
            stated: change.evidence.stated,
            witnesses: change.evidence.witness,
            privateShares: change.evidence.privateShare,
            observed: change.evidence.observed,
            leads: change.evidence.lead
          }
        },
    undoes: change.undoes,
    undone: change.undoneAt ? { at: change.undoneAt.toISOString(), byUserId: change.undoneByUserId } : null,
    undoable: change.undoable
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
    const acts = deps.repos.handbookActs

    r.get(
      '/handbook/topics',
      {
        schema: {
          tags: [Tag.Knowledge],
          summary: 'List Handbook topic pages',
          description:
            "Lists the organization's topic pages with their fact counts, most read by the organization's agents in the last 30 days first, then most recently changed. No reader is named, so the list has no cut-off; the map of one agent is `GET /handbook/map`. Each topic says how many observations wait to join it, as a count only, and what on it waits for a person. A member who is no owner gets the pages open to every agent and those narrowed to an agent they can see.",
          operationId: 'listHandbookTopics',
          querystring: HandbookTopicListQuery,
          response: { 200: HandbookTopicListDto, 503: ErrorDto }
        }
      },
      async (req, reply) => {
        if (!reads) return unavailable(reply)
        const viewer = await handbookViewerOf(deps, req)
        const topics = await reads.topics(orgOf(req), new Date(deps.clock.now()), req.query)
        return topics.filter((topic) => viewerReadsTopic(viewer, topic)).map(topicDto)
      }
    )

    /** One topic page as the console shows it, or undefined when the member does not read it. */
    async function topicPage(req: FastifyRequest, id: string) {
      if (!reads) return undefined
      const found = await reads.topicById(orgOf(req), id, new Date(deps.clock.now()))
      if (!found || !viewerReadsTopic(await handbookViewerOf(deps, req), found.page)) return undefined
      const { page, row } = found
      // The facts are those of the revision whose text is returned, so each line number points into it.
      const facts = await reads.facts(orgOf(req), page.id, page.currentRevision)
      const count = (status: string) => facts.filter((fact) => fact.status === status).length
      const listed = topicDto(row)
      return {
        id: listed.id,
        slug: listed.slug,
        pinned: listed.pinned,
        pinnedAt: listed.pinnedAt,
        waiting: listed.waiting,
        title: page.title,
        description: page.description,
        visibility: page.visibility,
        readers: page.readers,
        currentRevision: page.currentRevision,
        changedAt: page.revisionCreatedAt.toISOString(),
        archivedAt: page.archivedAt?.toISOString() ?? null,
        factCount: count('active') + count('disputed'),
        disputedCount: count('disputed'),
        staleCount: count('stale'),
        needsPerson: {
          ...listed.needsPerson,
          disputedProtected: facts.filter((fact) => fact.status === 'disputed' && fact.protectedBy !== null).length,
          full: topicPageFull(Buffer.byteLength(page.content, 'utf8'))
        },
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
        })),
        retiredFacts: (await reads.retiredFacts(orgOf(req), page.id)).map((fact) => ({
          id: fact.id,
          section: fact.subject,
          text: fact.text,
          source: fact.source,
          date: fact.date,
          retiredAt: fact.retiredAt?.toISOString() ?? null,
          retiredBy: retiredByDto(fact.retiredBy)
        }))
      }
    }

    /** Answer a person's act with the page as it now is. */
    async function afterAct(req: FastifyRequest, reply: FastifyReply, result: HandbookActResult) {
      if (!result.ok) return actRefused(reply, result)
      return (await topicPage(req, result.pageId)) ?? missing(reply, 'Handbook topic not found')
    }

    r.get(
      '/handbook/topics/:id',
      {
        schema: {
          tags: [Tag.Knowledge],
          summary: 'Get a Handbook topic page with its facts',
          description:
            "Returns one topic page, archived or not: its current text and, for each fact line of the current revision, its stable id, status, source and date, with the facts that left the page and can be restored. A fact keeps its id when the page is rewritten around it or its markers change; a reworded line is a new fact. `waiting` counts the observations waiting to join the page, and `needsPerson` says what on it waits for a person. Reading here does not count as an agent's read. A page the calling member does not read answers 404.",
          operationId: 'getHandbookTopic',
          params: TopicParam,
          response: { 200: HandbookTopicPageDto, 404: ErrorDto, 503: ErrorDto }
        }
      },
      async (req, reply) => {
        if (!reads) return unavailable(reply)
        return (await topicPage(req, req.params.id)) ?? missing(reply, 'Handbook topic not found')
      }
    )

    r.put(
      '/handbook/topics/:id/pin',
      {
        schema: {
          tags: [Tag.Knowledge],
          summary: "Pin a Handbook topic above the map's cut-off",
          description:
            "Owners only. A pinned topic stands first in the map of every agent that reads it, before the topics read most, in the order the pins were made, so a topic that is new or rarely needed stays in standing context. Pins share the map's 4 KB budget: a pin is refused (409) when the pinned topics' lines would no longer fit it together. If pinned topics grow past the budget afterwards, the earliest pins keep their lines and the later ones are found by search only, which `GET /handbook/map` shows as `pinned` with `inMap: false`. Pinning writes no revision. An archived topic refuses it (409).",
          operationId: 'pinHandbookTopic',
          params: TopicParam,
          body: HandbookPinBody,
          response: { 200: HandbookTopicPageDto, 403: ErrorDto, 404: ErrorDto, 409: ErrorDto, 503: ErrorDto }
        }
      },
      async (req, reply) => {
        if (denyNonOwner(req, reply)) return
        if (!acts) return unavailable(reply)
        const now = new Date(deps.clock.now())
        return afterAct(
          req,
          reply,
          await acts.setPinned(orgOf(req), req.params.id, req.body.pinned, ctxOf(req).userId, now)
        )
      }
    )

    r.post(
      '/handbook/facts/:id/retire',
      {
        schema: {
          tags: [Tag.Knowledge],
          summary: 'Retire one Handbook fact',
          description:
            "Owners only. Takes the fact's line off its topic page as a new revision with publication `manual`. The fact keeps its id and history and is listed under the page's `retiredFacts`. A fact a person retired is not added back by the automation: an observation that says the same waits, and the topic shows it under `needsPerson`. 409 when the fact is already retired or its topic is archived.",
          operationId: 'retireHandbookFact',
          params: TopicParam,
          response: { 200: HandbookTopicPageDto, 403: ErrorDto, 404: ErrorDto, 409: ErrorDto, 503: ErrorDto }
        }
      },
      async (req, reply) => {
        if (denyNonOwner(req, reply)) return
        if (!acts) return unavailable(reply)
        const now = new Date(deps.clock.now())
        return afterAct(req, reply, await acts.retireFact(orgOf(req), req.params.id, ctxOf(req).userId, now))
      }
    )

    r.post(
      '/handbook/facts/:id/restore',
      {
        schema: {
          tags: [Tag.Knowledge],
          summary: 'Restore a retired Handbook fact',
          description:
            "Owners only. Puts a retired fact's line back on its topic page, under the section it stood in, as a new revision with publication `manual`. The fact keeps its id, is active again and is protected as the caller's: evidence against it marks it disputed and never retires it. Its old evidence stays as history and is not counted again. 409 when the fact is not retired, its topic is archived, or the page has no room for the line.",
          operationId: 'restoreHandbookFact',
          params: TopicParam,
          response: {
            200: HandbookTopicPageDto,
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
        if (!acts) return unavailable(reply)
        const now = new Date(deps.clock.now())
        return afterAct(req, reply, await acts.restoreFact(orgOf(req), req.params.id, ctxOf(req).userId, now))
      }
    )

    r.get(
      '/handbook/changes',
      {
        schema: {
          tags: [Tag.Knowledge],
          summary: 'List recent changes to the Handbook',
          description:
            "Lists what happened to the organization's topic pages, newest first: a fact took effect, was disputed, retired, restored or changed, and a topic was created, edited, archived or restored. Each item names the topic, the fact line with the source label it carries, the publication class, and whose act it was: a person, or the automation with the number of pieces of evidence it rested on by class. It never holds a message, a sentence still waiting in the pool is never listed, and the agent whose submission applied a change is named only to a member who can see that agent. `undoable` marks an automatic change that `POST /handbook/changes/{id}/undo` can still reverse. Pass `cursor` back to read older changes. A member who is no owner gets the changes of the pages open to every agent and of those narrowed to an agent they can see.",
          operationId: 'listHandbookChanges',
          querystring: HandbookChangesQuery,
          response: { 200: HandbookChangeListDto, 503: ErrorDto }
        }
      },
      async (req, reply) => {
        if (!acts) return unavailable(reply)
        const { cursor, limit, topicId } = req.query
        const viewer = await handbookViewerOf(deps, req)
        const rows = await acts.listChanges(orgOf(req), {
          viewer,
          limit: limit + 1,
          ...(cursor ? { before: BigInt(cursor) } : {}),
          ...(topicId ? { pageId: topicId } : {})
        })
        const page = rows.slice(0, limit)
        return {
          items: page.map((change) => changeDto(change, viewer)),
          cursor: page.length > 0 ? String(page[page.length - 1]!.seq) : (cursor ?? null),
          more: rows.length > limit
        }
      }
    )

    r.post(
      '/handbook/changes/:id/undo',
      {
        schema: {
          tags: [Tag.Knowledge],
          summary: 'Undo an automatic change to the Handbook',
          description:
            "Owners only. Reverses one automatic change that is still in place, as the caller's act, in a new revision with publication `manual`. Undoing a `fact_added`, or a `fact_restored` by which evidence brought a retired line back, retires the line as a person's retirement, so the same or new evidence does not add it back. Undoing a `fact_retired` brings the line back where it stood, and undoing a `fact_disputed` clears the marker; either way the line becomes the caller's, the evidence that was counted is history, and later evidence against it can mark it disputed but never retire it. Returns the change with `undone` set. 409 when the change is a person's, was already undone, is not the last change to its line, the line is no longer as the change left it, or the topic is archived.",
          operationId: 'undoHandbookChange',
          params: TopicParam,
          response: { 200: HandbookChangeDto, 403: ErrorDto, 404: ErrorDto, 409: ErrorDto, 503: ErrorDto }
        }
      },
      async (req, reply) => {
        if (denyNonOwner(req, reply)) return
        if (!acts) return unavailable(reply)
        const orgId: OrgId = orgOf(req)
        const result = await acts.undoChange(orgId, req.params.id, ctxOf(req).userId, new Date(deps.clock.now()))
        if (!result.ok) return actRefused(reply, result)
        const [change] = await acts.listChanges(orgId, { viewer: { all: true }, limit: 1, id: req.params.id })
        return change ? changeDto(change, { all: true }) : missing(reply, 'Handbook change not found')
      }
    )

    r.get(
      '/handbook/map',
      {
        schema: {
          tags: [Tag.Knowledge],
          summary: "Render one agent's Handbook topic map",
          description:
            "Renders the topic map exactly as the picked agent receives it: the topics it may read by each page's visibility and the agent's own knowledge scope, in the agent's order (its own most read in 30 days, then the organization's most read, then the most recently changed), as whole lines inside the 4 KB budget with one closing line for the rest. Pinned topics come first, in the order they were pinned; when the pins alone do not fit, the earliest keep their lines and the later ones are folded with the rest. `shown` is where the budget ran out for this reader; there is no cut-off without a reader. 404 for an agent the calling member cannot see. For an audience with people from outside, or an unknown one, the map is withheld.",
          operationId: 'renderHandbookMap',
          querystring: HandbookMapQuery,
          response: { 200: HandbookMapDto, 404: ErrorDto, 503: ErrorDto }
        }
      },
      async (req, reply) => {
        if (!reads) return unavailable(reply)
        const agent = await deps.repos.agent.get(orgOf(req), AgentId(req.query.agentId))
        // The map names the pages this agent reads, so it is rendered only for an agent the member can see.
        if (!agent || !canView(agent, ctxOf(req))) return missing(reply, 'agent not found')
        const entryIds = chosenKnowledgeEntryIds(agent)
        const map = await reads.map(
          orgOf(req),
          { agentId: String(agent.id), ...(entryIds ? { entryIds } : {}) },
          req.query.audience,
          new Date(deps.clock.now())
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
