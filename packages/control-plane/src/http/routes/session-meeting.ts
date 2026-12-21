// A session's Google Meeting status for the console's quick join (google-meeting-service.md §14): read through to the service, never stored.
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { MeetingSessionStatus } from '@agentconnect.md/protocol'
import type { ZodTypeProvider } from '../plugins/zod.js'
import type { HttpDeps } from '../deps.js'
import { SessionId } from '../../domain/ids.js'
import { orgOf, ctxOf } from '../rbac.js'
import { canViewSession } from '../../authorization/policy.js'
import { makeSessionAccessResolver } from '../session-access.js'
import { MEETINGS_NOT_ENABLED } from '../../agents/meetings.js'
import { ErrorDto } from '../dto/index.js'
import { Tag } from '../plugins/openapi.js'

const SessionMeetingParams = z.object({ sessionId: z.string().min(1).max(256) })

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
        if (!read)
          return reply.code(404).send({
            error: 'Not Found',
            statusCode: 404,
            message: 'this deployment has no meeting service',
            code: MEETINGS_NOT_ENABLED
          })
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
          return reply
            .code(503)
            .send({ error: 'Service Unavailable', statusCode: 503, message: 'the meeting service did not answer' })
        }
      }
    )
  }
}
