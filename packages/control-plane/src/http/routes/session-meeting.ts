// Google Meeting status for the console's quick join and recent list (google-meeting-service.md §14): read through to the service, never stored.
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { MeetingSessionStatus, MeetingStatusItem } from '@agentconnect.md/protocol'
import type { ZodTypeProvider } from '../plugins/zod.js'
import type { HttpDeps } from '../deps.js'
import { AgentId, SessionId } from '../../domain/ids.js'
import { orgOf, ctxOf } from '../rbac.js'
import { canView, canViewSession } from '../../authorization/policy.js'
import { makeSessionAccessResolver } from '../session-access.js'
import { MEETINGS_NOT_ENABLED } from '../../agents/meetings.js'
import { ErrorDto } from '../dto/index.js'
import { Tag } from '../plugins/openapi.js'

const SessionMeetingParams = z.object({ sessionId: z.string().min(1).max(256) })
const AgentMeetingsParams = z.object({ agentId: z.string().uuid() })
/** The most meetings the console lists under quick join. */
export const RECENT_MEETINGS_MAX = 5
const AgentMeetings = z.object({
  meetings: z.array(MeetingStatusItem.extend({ sessionId: z.string() })).max(RECENT_MEETINGS_MAX)
})
const notEnabled = {
  error: 'Not Found',
  statusCode: 404,
  message: 'this deployment has no meeting service',
  code: MEETINGS_NOT_ENABLED
}
const unavailable = { error: 'Service Unavailable', statusCode: 503, message: 'the meeting service did not answer' }

export function sessionMeetingRoutes(deps: HttpDeps) {
  return async function sessionMeetingRoutesPlugin(app: FastifyInstance): Promise<void> {
    const r = app.withTypeProvider<ZodTypeProvider>()
    const sessionAccess = makeSessionAccessResolver(deps)

    r.get(
      '/sessions/:sessionId/meeting',
      {
        schema: {
          tags: [Tag.Sessions],
          summary: "Get a session's Google Meeting status",
          description:
            "The newest Google Meeting the session's agent was asked to join from this session, as the meeting service reports it now: the meeting's state, what its bot is doing before it is admitted (`attempt`: assigned, signing_in, joining, waiting), why it failed or ended, and when. `meeting` is null when the session has asked for none. The caller must be able to view the session. Nothing is stored. 404 with `code: MEETINGS_NOT_ENABLED` when the deployment has no meeting service; 503 when the service cannot be reached.",
          operationId: 'getSessionMeeting',
          params: SessionMeetingParams,
          response: { 200: MeetingSessionStatus, 404: ErrorDto, 503: ErrorDto }
        }
      },
      async (req, reply) => {
        const read = deps.meetingSessionStatus
        if (!read) return reply.code(404).send(notEnabled)
        const session = await deps.repos.session.get(orgOf(req), SessionId(req.params.sessionId))
        const notFound = { error: 'Not Found', statusCode: 404, message: 'session not found' }
        if (!session) return reply.code(404).send(notFound)
        const access = await sessionAccess.forSessions(req, [session])
        if (!canViewSession(session, ctxOf(req), access.identitySet, access.externalAccess, access)) {
          return reply.code(404).send(notFound)
        }
        // A session no daemon ever held has asked the service for nothing.
        if (!session.daemonId) return { meeting: null }
        try {
          return await read(orgOf(req), session.agentId, session.daemonId, session.id)
        } catch (err) {
          req.log.warn({ err, sessionId: session.id }, 'meeting status read failed')
          return reply.code(503).send(unavailable)
        }
      }
    )

    r.get(
      '/agents/:agentId/meetings',
      {
        schema: {
          tags: [Tag.Agents],
          summary: "List an agent's recent Google Meetings",
          description:
            "The agent's newest Google Meetings, at most 5, among those whose sessions the caller can view, as the meeting service reports them now. Each carries its state, what its bot is doing before it is admitted (`attempt`, and `step` within it: starting the browser, at the sign-in, opening the meeting, on the join screen), why it failed or ended, the meeting code, the name Meet showed in the call (`title`), when it was asked for, admitted and ended, `readyAt` when its final transcript was ready, and `readyDeliveredAt` when the session took the `ready` event, after which the agent writes its notes there. Nothing is stored. 404 with `code: MEETINGS_NOT_ENABLED` when the deployment has no meeting service; 503 when the service cannot be reached.",
          operationId: 'listAgentMeetings',
          params: AgentMeetingsParams,
          response: { 200: AgentMeetings, 404: ErrorDto, 503: ErrorDto }
        }
      },
      async (req, reply) => {
        const read = deps.meetingAgentMeetings
        if (!read) return reply.code(404).send(notEnabled)
        const agent = await deps.repos.agent.get(orgOf(req), AgentId(req.params.agentId))
        if (!agent || !canView(agent, ctxOf(req)))
          return reply.code(404).send({ error: 'Not Found', statusCode: 404, message: 'agent not found' })
        let listed
        try {
          listed = await read(orgOf(req), agent.id)
        } catch (err) {
          req.log.warn({ err, agentId: agent.id }, 'agent meetings read failed')
          return reply.code(503).send(unavailable)
        }
        const ids = [...new Set(listed.meetings.map((m) => m.sessionId))]
        const found = await Promise.all(ids.map((id) => deps.repos.session.get(orgOf(req), SessionId(id))))
        const sessions = found.flatMap((s) => (s && s.agentId === agent.id ? [s] : []))
        const access = await sessionAccess.forSessions(req, sessions)
        const visible = new Set(
          sessions
            .filter((s) => canViewSession(s, ctxOf(req), access.identitySet, access.externalAccess, access))
            .map((s) => s.id as string)
        )
        return {
          meetings: listed.meetings.filter((m) => visible.has(m.sessionId)).slice(0, RECENT_MEETINGS_MAX)
        }
      }
    )
  }
}
