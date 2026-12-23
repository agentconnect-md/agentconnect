// An agent's Google Meeting integration (google-meeting-service.md §10.2, §14): read by who can see the agent, added, changed and removed by its editors.
import type { FastifyInstance, FastifyReply } from 'fastify'
import { MEETING_NOTICE_VERSION } from '@agentconnect.md/protocol'
import { z } from 'zod'
import type { ZodTypeProvider } from '../plugins/zod.js'
import { Tag } from '../plugins/openapi.js'
import type { HttpDeps } from '../deps.js'
import { ctxOf, denyViewerWrite, orgOf } from '../rbac.js'
import { canEdit, canView } from '../../authorization/policy.js'
import { AgentId, OrgId } from '../../domain/ids.js'
import { OrgFeature } from '../../registry/orgFeatures.js'
import { NoConnection } from '../../orchestrator/outbound.js'
import type { AgentMeetingIntegrationRecord, AgentRecord } from '../../persistence/ports.js'
import { MEETINGS_NOT_ENABLED, MEETINGS_NOT_INCLUDED } from '../../agents/meetings.js'
import {
  AgentMeetingIntegrationDto,
  ErrorDto,
  PutAgentMeetingIntegrationBody,
  type AgentMeetingIntegrationDtoT
} from '../dto/index.js'

/** Adding Google Meeting to an agent needs the one-time notice confirmed with `acceptNotice: true`. */
export const MEETING_NOTICE_REQUIRED = 'MEETING_NOTICE_REQUIRED'

const AgentParams = z.object({ orgId: z.string(), agentId: z.string().uuid() })

function dtoOf(row: AgentMeetingIntegrationRecord | null, included: boolean): AgentMeetingIntegrationDtoT {
  return {
    integration: row
      ? {
          joinMode: row.joinMode,
          noticeAcceptedAt: row.noticeAcceptedAt.toISOString(),
          noticeOutdated: row.noticeVersion < MEETING_NOTICE_VERSION,
          addedByUserId: row.addedByUserId,
          addedAt: row.addedAt.toISOString()
        }
      : null,
    included
  }
}

const notEnabled = (reply: FastifyReply) =>
  reply.code(404).send({
    error: 'Not Found',
    statusCode: 404,
    message: 'this deployment has no meeting service',
    code: MEETINGS_NOT_ENABLED
  })
const notFound = (reply: FastifyReply) =>
  reply.code(404).send({ error: 'Not Found', statusCode: 404, message: 'agent not found' })
const forbidden = (reply: FastifyReply) =>
  reply.code(403).send({ error: 'Forbidden', statusCode: 403, message: 'cannot edit this agent' })

export function agentMeetingIntegrationRoutes(deps: HttpDeps) {
  return async function agentMeetingIntegrationRoutesPlugin(app: FastifyInstance): Promise<void> {
    const r = app.withTypeProvider<ZodTypeProvider>()
    // The spec follows the integration; a daemon this misses repairs from its reconnect roster.
    const deliver = async (orgId: string, agentId: string) => {
      const agent = await deps.repos.agent.get(OrgId(orgId), AgentId(agentId))
      if (!agent) return
      await deps.agentDelivery.upsert(agent, (err, daemonId) => {
        if (err instanceof NoConnection) app.log.debug({ agentId, daemonId }, 'agent/upsert skipped')
        else app.log.warn({ err, agentId, daemonId }, 'agent/upsert after a Google Meeting change failed')
      })
    }
    const visibleAgent = async (orgId: string, agentId: string, req: Parameters<typeof ctxOf>[0]) => {
      const agent = await deps.repos.agent.get(OrgId(orgId), AgentId(agentId))
      return agent && canView(agent, ctxOf(req)) ? agent : null
    }
    const included = async (orgId: string) =>
      !deps.orgFeatures || (await deps.orgFeatures.has(orgId, OrgFeature.Meetings))
    const editable = (agent: AgentRecord, req: Parameters<typeof ctxOf>[0]) => canEdit(agent, ctxOf(req))

    r.get(
      '/agents/:agentId/meeting-integration',
      {
        schema: {
          tags: [Tag.Agents],
          summary: "Get an agent's Google Meeting integration",
          description:
            'Whether the agent has the Google Meeting integration, which makes it a notetaker that may join Google Meet calls, record their audio and transcribe it, and how its bot joins. `integration` is null when the agent does not have it. `included` is false when the organization’s plan does not include meetings: an integration already added stays, and the agent joins no new meeting. 404 with `code: MEETINGS_NOT_ENABLED` when the deployment has no meeting service.',
          operationId: 'getAgentMeetingIntegration',
          params: AgentParams,
          response: { 200: AgentMeetingIntegrationDto, 404: ErrorDto }
        }
      },
      async (req, reply) => {
        const integrations = deps.agentMeetingIntegration
        if (!integrations) return notEnabled(reply)
        const agent = await visibleAgent(orgOf(req), req.params.agentId, req)
        if (!agent) return notFound(reply)
        return dtoOf(await integrations.get(agent.id), await included(orgOf(req)))
      }
    )

    r.put(
      '/agents/:agentId/meeting-integration',
      {
        schema: {
          tags: [Tag.Agents],
          summary: 'Add Google Meeting to an agent, or change how it joins',
          description:
            'Adds the Google Meeting integration to the agent, or changes its `joinMode` when it already has it. `account` (the default) signs the bot in with an AgentConnect Google account; `anonymous` joins as a guest the host has to admit. Adding needs `acceptNotice: true`, which records that the caller confirmed the notice; without it the add is refused with 409 `code: MEETING_NOTICE_REQUIRED` and nothing changes. `noticeVersion` says which notice the person was shown; when `noticeOutdated` is true, confirming the current one lets the agent answer questions in a call again. Editors of the agent only (403 otherwise). 403 `FEATURE_NOT_INCLUDED` when the organization’s plan does not include meetings. 404 with `code: MEETINGS_NOT_ENABLED` when the deployment has no meeting service.',
          operationId: 'putAgentMeetingIntegration',
          params: AgentParams,
          body: PutAgentMeetingIntegrationBody,
          response: { 200: AgentMeetingIntegrationDto, 403: ErrorDto, 404: ErrorDto, 409: ErrorDto }
        }
      },
      async (req, reply) => {
        const integrations = deps.agentMeetingIntegration
        if (!integrations) return notEnabled(reply)
        if (denyViewerWrite(req, reply)) return reply
        const orgId = orgOf(req)
        const agent = await visibleAgent(orgId, req.params.agentId, req)
        if (!agent) return notFound(reply)
        if (!editable(agent, req)) return forbidden(reply)
        if (!(await included(orgId))) return reply.code(403).send(MEETINGS_NOT_INCLUDED)
        const result = await integrations.put(orgId, agent.id, {
          ...(req.body.joinMode ? { joinMode: req.body.joinMode } : {}),
          ...(req.body.acceptNotice ? { noticeVersion: req.body.noticeVersion ?? 1 } : {}),
          userId: req.principal?.userId ?? null,
          now: new Date(deps.clock.now())
        })
        if (result === 'not_found') return notFound(reply)
        if (result === 'notice_required') {
          return reply.code(409).send({
            error: 'Conflict',
            statusCode: 409,
            message: 'adding Google Meeting needs the one-time notice confirmed: send acceptNotice: true',
            code: MEETING_NOTICE_REQUIRED
          })
        }
        if (result.created) await deliver(orgId, agent.id)
        return dtoOf(result.record, true)
      }
    )

    r.delete(
      '/agents/:agentId/meeting-integration',
      {
        schema: {
          tags: [Tag.Agents],
          summary: 'Remove Google Meeting from an agent',
          description:
            'Removes the Google Meeting integration: the agent is no longer offered `joinMeeting`. A meeting in progress runs to its end, and the conversation that started it can still read, chat and leave. Idempotent. Editors of the agent only (403 otherwise). 404 with `code: MEETINGS_NOT_ENABLED` when the deployment has no meeting service.',
          operationId: 'deleteAgentMeetingIntegration',
          params: AgentParams,
          response: { 204: z.null(), 403: ErrorDto, 404: ErrorDto }
        }
      },
      async (req, reply) => {
        const integrations = deps.agentMeetingIntegration
        if (!integrations) return notEnabled(reply)
        if (denyViewerWrite(req, reply)) return reply
        const orgId = orgOf(req)
        const agent = await visibleAgent(orgId, req.params.agentId, req)
        if (!agent) return notFound(reply)
        if (!editable(agent, req)) return forbidden(reply)
        if (await integrations.remove(orgId, agent.id)) await deliver(orgId, agent.id)
        return reply.code(204).send(null)
      }
    )
  }
}
