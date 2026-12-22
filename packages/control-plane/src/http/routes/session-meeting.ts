// Google Meeting status, recent list and recording page for the console (google-meeting-service.md §8.4, §14): read through to the service, never stored.
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import {
  MEETING_LIVE_STATES,
  MeetingRecordingFile,
  MeetingSessionStatus,
  MeetingStatusItem,
  MEETING_TITLE_MAX
} from '@agentconnect.md/protocol'
import type { ZodTypeProvider } from '../plugins/zod.js'
import type { HttpDeps } from '../deps.js'
import { AgentId, SessionId } from '../../domain/ids.js'
import { orgOf, ctxOf } from '../rbac.js'
import { canContinueSession, canView, canViewSession } from '../../authorization/policy.js'
import { makeSessionAccessResolver } from '../session-access.js'
import { MEETINGS_NOT_ENABLED } from '../../agents/meetings.js'
import { ErrorDto } from '../dto/index.js'
import { Tag } from '../plugins/openapi.js'

const SessionMeetingParams = z.object({ sessionId: z.string().min(1).max(256) })
const AgentMeetingsParams = z.object({ agentId: z.string().uuid() })
/** The most meetings the console lists under quick join. */
export const RECENT_MEETINGS_MAX = 5
const AgentMeetings = z.object({
  meetings: z
    .array(
      MeetingStatusItem.extend({
        sessionId: z.string(),
        notesArtifactId: z.string().uuid().optional(),
        invitedBy: z.string().max(256).optional(),
        canLeave: z.boolean().optional()
      })
    )
    .max(RECENT_MEETINGS_MAX)
})
const MeetingLeaveParams = z.object({ sessionId: z.string().min(1).max(256), meetingId: z.string().uuid() })
const MeetingLeaveAnswer = z.object({ state: MeetingStatusItem.shape.state, reached: z.boolean() })
const MeetingRecordingParams = z.object({ meetingId: z.string().uuid() })
const MeetingRecording = z.object({
  meetingId: z.string().uuid(),
  state: MeetingStatusItem.shape.state,
  code: z.string().max(64).optional(),
  title: z.string().max(MEETING_TITLE_MAX).optional(),
  endedAt: z.string().optional(),
  invitedBy: z.string().max(256).optional(),
  kept: z.boolean(),
  partial: z.boolean(),
  files: z.array(MeetingRecordingFile).max(64),
  sessionId: z.string().optional(),
  notesArtifactId: z.string().uuid().optional()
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
    const isLive = (state: string) => (MEETING_LIVE_STATES as readonly string[]).includes(state)
    // Who sent the bot in, as the console names an organization member; a chat user with no account goes unnamed.
    const invitedBy = async (orgId: string, requester: string | undefined): Promise<string | undefined> => {
      if (!requester || requester.includes(':')) return undefined
      const member = await deps.repos.user.activeMember(orgId, requester).catch(() => null)
      return member ? (member.displayName ?? member.email ?? undefined) : undefined
    }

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
        const shown = listed.meetings.filter((m) => visible.has(m.sessionId)).slice(0, RECENT_MEETINGS_MAX)
        // A finished meeting links to its notes when the caller can view them (§8.4).
        const notesOf = async (m: (typeof shown)[number]) =>
          m.readyAt && deps.artifacts
            ? await deps.artifacts.viewableMeetingNotes(orgOf(req), ctxOf(req), agent.id, m.meetingId).catch(() => null)
            : null
        const notes = await Promise.all(shown.map(notesOf))
        const names = await Promise.all(shown.map((m) => invitedBy(orgOf(req), m.requesterUserId)))
        const bySession = new Map(sessions.map((s) => [s.id as string, s]))
        // End call is the owner session's leave, so it is offered to whoever may continue that conversation (§3.2).
        const canLeave = (m: (typeof shown)[number]) => {
          const session = bySession.get(m.sessionId)
          return (
            !!deps.meetingLeave &&
            !!session &&
            isLive(m.state) &&
            canContinueSession(session, ctxOf(req), access.identitySet, access.externalAccess, access)
          )
        }
        return {
          meetings: shown.map(({ requesterUserId: _requester, ...m }, i) => ({
            ...m,
            ...(notes[i] ? { notesArtifactId: notes[i].artifactId } : {}),
            ...(names[i] ? { invitedBy: names[i] } : {}),
            ...(canLeave(shown[i]!) ? { canLeave: true } : {})
          }))
        }
      }
    )

    r.get(
      '/meetings/:meetingId/recording',
      {
        schema: {
          tags: [Tag.Agents],
          summary: "Get a Google Meeting's recording",
          description:
            "The meeting's audio parts with download URLs signed now and valid for 15 minutes, for the console's recording page that a meeting's notes link to. The caller must be able to view the session that started the meeting, or the meeting's notes. `kept` is true while the meeting's notes keep the recording past the meeting's retention. `sessionId` and `notesArtifactId` are present when the caller can view them. Nothing is stored. 404 when the meeting does not exist or the caller can view neither, or with `code: MEETINGS_NOT_ENABLED` when the deployment has no meeting service; 410 once the recording was deleted; 503 when the service cannot be reached.",
          operationId: 'getMeetingRecording',
          params: MeetingRecordingParams,
          response: { 200: MeetingRecording, 404: ErrorDto, 410: ErrorDto, 503: ErrorDto }
        }
      },
      async (req, reply) => {
        const read = deps.meetingRecording
        if (!read) return reply.code(404).send(notEnabled)
        const notFound = { error: 'Not Found', statusCode: 404, message: 'meeting not found' }
        let found
        try {
          found = await read(orgOf(req), req.params.meetingId)
        } catch (err) {
          req.log.warn({ err }, 'meeting recording read failed')
          return reply.code(503).send(unavailable)
        }
        if (!found) return reply.code(404).send(notFound)
        const session = await deps.repos.session.get(orgOf(req), SessionId(found.sessionId))
        const access = session ? await sessionAccess.forSessions(req, [session]) : undefined
        const seesSession =
          !!session &&
          !!access &&
          session.agentId === found.agentId &&
          canViewSession(session, ctxOf(req), access.identitySet, access.externalAccess, access)
        const notes = deps.artifacts
          ? await deps.artifacts.viewableMeetingNotes(orgOf(req), ctxOf(req), found.agentId, found.meetingId)
          : null
        if (!seesSession && !notes) return reply.code(404).send(notFound)
        if (found.gone)
          return reply.code(410).send({ error: 'Gone', statusCode: 410, message: 'the recording was deleted' })
        const name = await invitedBy(orgOf(req), found.requesterUserId)
        reply.header('cache-control', 'no-store')
        return {
          meetingId: found.meetingId,
          state: found.state,
          ...(found.code ? { code: found.code } : {}),
          ...(found.title ? { title: found.title } : {}),
          ...(found.endedAt ? { endedAt: found.endedAt } : {}),
          ...(name ? { invitedBy: name } : {}),
          kept: found.kept,
          partial: found.partial,
          files: found.files,
          ...(seesSession ? { sessionId: found.sessionId } : {}),
          ...(notes ? { notesArtifactId: notes.artifactId } : {})
        }
      }
    )

    r.post(
      '/sessions/:sessionId/meetings/:meetingId/leave',
      {
        schema: {
          tags: [Tag.Sessions],
          summary: "End a Google Meeting bot's call",
          description:
            "Makes the agent's notetaker leave a Google Meeting this session started, or stop joining one it has not got into yet, as the session's own `leaveMeeting` tool does. The meeting goes on for everyone else. The caller must be able to continue the session. `reached` is false while the bot's browser is out of reach; the leave is stored and goes out when it is back. 404 when the session did not start the meeting or the caller cannot continue it, or with `code: MEETINGS_NOT_ENABLED` when the deployment has no meeting service; 409 once the meeting is over; 503 when the service cannot be reached.",
          operationId: 'leaveSessionMeeting',
          params: MeetingLeaveParams,
          response: { 200: MeetingLeaveAnswer, 404: ErrorDto, 409: ErrorDto, 503: ErrorDto }
        }
      },
      async (req, reply) => {
        const leave = deps.meetingLeave
        if (!leave) return reply.code(404).send(notEnabled)
        const notFound = { error: 'Not Found', statusCode: 404, message: 'meeting not found' }
        const session = await deps.repos.session.get(orgOf(req), SessionId(req.params.sessionId))
        if (!session) return reply.code(404).send(notFound)
        const access = await sessionAccess.forSessions(req, [session])
        if (!canContinueSession(session, ctxOf(req), access.identitySet, access.externalAccess, access))
          return reply.code(404).send(notFound)
        let left
        try {
          left = await leave(orgOf(req), session.agentId, session.daemonId ?? null, session.id, req.params.meetingId)
        } catch (err) {
          req.log.warn({ err, sessionId: session.id }, 'meeting leave failed')
          return reply.code(503).send(unavailable)
        }
        if (left === null) return reply.code(404).send(notFound)
        if (left === 'not_live')
          return reply.code(409).send({ error: 'Conflict', statusCode: 409, message: 'the meeting is already over' })
        req.log.info({ sessionId: session.id, meetingId: req.params.meetingId, reached: left.reached }, 'meeting leave')
        return left
      }
    )
  }
}
