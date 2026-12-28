// Google Meeting status, recent list and recording page for the console (google-meeting-service.md §8.4, §14): read through to the service, never stored.
import { randomUUID } from 'node:crypto'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import {
  MEETING_DIRECT_JOIN_FEATURE,
  MEETING_LIVE_STATES,
  MEETING_LOOKUPS_FEATURE,
  MEETING_SESSION_FEATURE,
  MEETING_TRANSCRIBE_ONLY_FEATURE,
  MeetingHost,
  MeetingJoinMode,
  MeetingRecord,
  MeetingRecordingFile,
  MeetingRecordingRead,
  MeetingSessionStatus,
  MeetingStatusItem,
  MEETING_TITLE_MAX
} from '@agentconnect.md/protocol'
import { parseMeetCode } from '@agentconnect.md/protocol/meetings'
import type { ZodTypeProvider } from '../plugins/zod.js'
import type { HttpDeps } from '../deps.js'
import { AgentId, SessionId } from '../../domain/ids.js'
import { isPlaced } from '../../domain/placement.js'
import type { AgentRecord, WebchatSessionReservation } from '../../persistence/ports.js'
import type { MeetingJoinAnswer } from '../../meeting-service/grants.js'
import { OrgFeature } from '../../registry/orgFeatures.js'
import { standingRefusalBody } from '../org-standing.js'
import { orgOf, ctxOf } from '../rbac.js'
import { canContinueSession, canView, canViewSession } from '../../authorization/policy.js'
import { makeSessionAccessResolver } from '../session-access.js'
import { MEETINGS_NOT_ENABLED, MEETINGS_NOT_INCLUDED } from '../../agents/meetings.js'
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
        // The notes' title, for whoever may view them; Meet's own name is not passed on.
        title: z.string().optional(),
        invitedBy: z.string().max(256).optional(),
        canLeave: z.boolean().optional(),
        // The console join's conversation has not started yet, so there is no session to open.
        sessionPending: z.boolean().optional()
      })
    )
    .max(RECENT_MEETINGS_MAX),
  // Set while a join would be refused for want of credits, or while the agent's daemon can join without keeping audio.
  outOfCredits: z.boolean().optional(),
  transcribeOnly: z.boolean().optional(),
  // Set while the agent's daemon can look internal information up for a question in a call.
  lookups: z.boolean().optional(),
  // Set while a join may ask for shared screens to be recorded.
  screens: z.boolean().optional(),
  // Set while the agent's daemon goes by who hosts the meeting, so a join should say it.
  hosted: z.boolean().optional()
})
const MeetingJoinBody = z.object({
  url: z.string().min(1).max(2048),
  record: MeetingRecord.optional(),
  joinMode: MeetingJoinMode.optional(),
  allowLookups: z.boolean().optional(),
  hosted: MeetingHost.optional()
})
const MeetingJoined = z.object({
  meetingId: z.string().uuid(),
  sessionId: z.string(),
  state: MeetingStatusItem.shape.state,
  record: MeetingRecord
})
/** Why the console could not send the bot, as its card words it. */
export const MEETING_JOIN_REFUSALS = {
  invalidLink: 'MEETING_LINK_INVALID',
  notEnabled: 'MEETING_INTEGRATION_MISSING',
  alreadyJoined: 'MEETING_ALREADY_JOINED',
  busy: 'MEETING_BUSY',
  noAccount: 'MEETING_NO_ACCOUNT',
  paused: 'AGENT_PAUSED',
  notPlaced: 'NO_DAEMON',
  outdated: 'DAEMON_FEATURE_MISSING',
  transcribeOnly: 'MEETING_TRANSCRIBE_ONLY_UNAVAILABLE',
  screens: 'MEETING_SCREENS_UNAVAILABLE'
} as const
const MeetingLeaveParams = z.object({ sessionId: z.string().min(1).max(256), meetingId: z.string().uuid() })
const MeetingLeaveAnswer = z.object({ state: MeetingStatusItem.shape.state, reached: z.boolean() })
const MeetingSwitch = z.object({ on: z.boolean() })
const SWITCH_CALLERS =
  "The caller must be able to continue the session, or have sent the notetaker from the console for a session that has not started yet. The answer's `on` is the switch as it then stands: unchanged when the notetaker could not post its line. 404 when the caller cannot continue the session, or with `code: MEETINGS_NOT_ENABLED` when the deployment has no meeting service; 503 when the service cannot be reached."
/** The two switches of a live meeting (§7.5, §7.6). */
const MEETING_SWITCHES = [
  {
    what: 'audio',
    summary: 'Record the audio of a Google Meeting, or stop',
    description: `Turns the recording of audio on or off in a Google Meeting this session's agent is in, as \`start audio\` and \`stop audio\` in the meeting's chat do, whatever the meeting was to keep at first. The notetaker says so in the meeting's chat before anything is recorded; the call is transcribed either way. ${SWITCH_CALLERS} 409 while the notetaker is not in this meeting.`,
    operationId: 'setSessionMeetingAudio'
  },
  {
    what: 'screen',
    summary: 'Record the shared screens of a Google Meeting, or stop',
    description: `Turns the recording of shared screens on or off in a Google Meeting this session's agent is in, as \`start video\` and \`stop video\` in the meeting's chat do. The notetaker says so in the meeting's chat first; the audio goes on or stays off as it is. ${SWITCH_CALLERS} 409 while the notetaker is not in this meeting, or where it may not record shared screens.`,
    operationId: 'setSessionMeetingScreen'
  }
] as const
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
  preparing: z.boolean().optional(),
  record: MeetingRecord.optional(),
  audioKept: z.boolean().optional(),
  files: z.array(MeetingRecordingFile).max(64),
  screens: MeetingRecordingRead.shape.screens,
  sessionId: z.string().optional(),
  notesArtifactId: z.string().uuid().optional()
})
const SignedUrl = z.object({ url: z.string().url(), expiresAt: z.string() })
const MeetingTranscriptBase = z.object({ meetingId: z.string().uuid(), startedAt: z.string() })
// During the call `live` alone, then the final file.
const MeetingTranscript = z.union([
  MeetingTranscriptBase.extend(SignedUrl.shape),
  MeetingTranscriptBase.extend({ live: SignedUrl })
])
const notEnabled = {
  error: 'Not Found',
  statusCode: 404,
  message: 'this deployment has no meeting service',
  code: MEETINGS_NOT_ENABLED
}
const unavailable = { error: 'Service Unavailable', statusCode: 503, message: 'the meeting service did not answer' }

const conflict = (code: string, message: string) => ({ error: 'Conflict', statusCode: 409, message, code })

/** A refused join as an answer; null when the service could not say, which reads as unavailable. */
function joinRefusal(refused: Extract<MeetingJoinAnswer, { ok: false }>) {
  switch (refused.code) {
    case 'org_suspended':
      return standingRefusalBody({ code: refused.code, message: refused.message })
    case 'invalid_url':
      return {
        error: 'Bad Request',
        statusCode: 400,
        message: refused.message,
        code: MEETING_JOIN_REFUSALS.invalidLink
      }
    case 'not_enabled':
      return conflict(MEETING_JOIN_REFUSALS.notEnabled, refused.message)
    case 'already_joined':
      return conflict(MEETING_JOIN_REFUSALS.alreadyJoined, refused.message)
    case 'busy':
      return conflict(MEETING_JOIN_REFUSALS.busy, refused.message)
    case 'no_account':
      return conflict(MEETING_JOIN_REFUSALS.noAccount, refused.message)
    default:
      return null
  }
}

export function sessionMeetingRoutes(deps: HttpDeps) {
  return async function sessionMeetingRoutesPlugin(app: FastifyInstance): Promise<void> {
    const r = app.withTypeProvider<ZodTypeProvider>()
    const sessionAccess = makeSessionAccessResolver(deps)
    // What the agent's daemon can do, or undefined while it is away.
    const daemonFeatures = async (agent: AgentRecord): Promise<readonly string[] | undefined> => {
      const daemonId = await deps.placementResolver.dispatchDaemon(agent)
      const daemon = daemonId ? deps.daemonConns.get(daemonId) : undefined
      return daemon?.state === 'READY' ? (daemon.capabilities?.features ?? []) : undefined
    }
    const isLive = (state: string) => (MEETING_LIVE_STATES as readonly string[]).includes(state)
    // Who sent the bot in, as the console names an organization member; a chat user with no account goes unnamed.
    const invitedBy = async (orgId: string, requester: string | undefined): Promise<string | undefined> => {
      if (!requester || requester.includes(':')) return undefined
      const member = await deps.repos.user.activeMember(orgId, requester).catch(() => null)
      return member ? (member.displayName ?? member.email ?? undefined) : undefined
    }

    // Until its session exists, a console join is only its own sender's (§14); once one has existed, the session's rules decide alone.
    const pendingFor = async (
      req: FastifyRequest,
      sessionIds: readonly string[]
    ): Promise<Map<string, WebchatSessionReservation>> => {
      const { userId } = ctxOf(req)
      const found = await deps.repos.webchatConversation.reservations(sessionIds)
      const own = found.filter((r) => r.pending && r.orgId === orgOf(req) && r.userId === userId)
      // An agent the caller may no longer view is out of reach here too.
      const kept = await Promise.all(
        own.map(async (r) => {
          const agent = await deps.repos.agent.get(orgOf(req), r.agentId)
          return agent && canView(agent, ctxOf(req)) ? [r] : []
        })
      )
      return new Map(kept.flat().map((r) => [r.sessionId as string, r]))
    }

    // The agent and daemon of a session whose bot the caller may command: one they can continue, or their own console join that has not opened yet.
    const continuable = async (
      req: FastifyRequest,
      sessionId: string
    ): Promise<{ agentId: string; daemonId: string | null } | null> => {
      const session = await deps.repos.session.get(orgOf(req), SessionId(sessionId))
      if (!session) {
        const pending = (await pendingFor(req, [sessionId])).get(sessionId)
        return pending ? { agentId: pending.agentId, daemonId: null } : null
      }
      const access = await sessionAccess.forSessions(req, [session])
      return canContinueSession(session, ctxOf(req), access.identitySet, access.externalAccess, access)
        ? { agentId: session.agentId, daemonId: session.daemonId ?? null }
        : null
    }

    r.post(
      '/agents/:agentId/meetings',
      {
        schema: {
          tags: [Tag.Agents],
          summary: 'Send an agent to a Google Meeting',
          description:
            "Sends the agent's notetaker to a Google Meeting at once, without waiting for the agent. A new private conversation of the caller's own is fixed for the meeting; the agent opens it when the bot gets in, or when it could not, and writes the notes there after the call. `sessionId` names that conversation, which does not exist until then: `GET /sessions/:sessionId/meeting` already answers for it, to the caller only. The caller must be able to view the agent. The link is used for the join and is neither stored nor logged. `record` is what the meeting keeps: `audio`, the default, for the recording and the transcript, `screen` for what is shared on screen too, or `none` for the transcript alone, where speech that cannot be transcribed live is lost. The answer's `record` is what the meeting really keeps: `audio` after asking for `none` means that the notetaker is recording, and the caller can end the call; `audio` after `screen` means that shared screens are not recorded. `joinMode` is how this one bot joins: `account`, the default, signs in with an AgentConnect Google account; `anonymous` joins as a guest, whom the host has to admit and Google may refuse. `allowLookups` (off by default) lets the agent look up, for a question anyone asks in the call, what is open to the whole organization: its knowledge, public channels confirmed to hold only its members, and the titles and states of pull requests; everyone in the call sees the answers. It stays off where the agent's daemon cannot do it. `hosted` is who hosts the meeting: `ours`, this organization, or `other`, somebody else. An agent that answers in the call then needs a member's approval for each answer and each change: with `ours` only while somebody from outside the organization is in the call, with `other` or without `hosted` always. 400 `MEETING_LINK_INVALID` for anything but a Google Meet link; 402 `ORG_SUSPENDED` when the organization may not start one, as while it is out of credits; 403 `FEATURE_NOT_INCLUDED` when its plan does not include meetings; 404 with `code: MEETINGS_NOT_ENABLED` when the deployment has no meeting service; 409 with `code` `MEETING_INTEGRATION_MISSING` (the agent does not have the Google Meeting integration), `MEETING_ALREADY_JOINED` (the organization's notetaker is already in that meeting), `MEETING_BUSY`, `MEETING_NO_ACCOUNT`, `AGENT_PAUSED`, `NO_DAEMON` (the agent runs nowhere), `DAEMON_FEATURE_MISSING` (its daemon must be updated first), `MEETING_TRANSCRIBE_ONLY_UNAVAILABLE` (`record: none` while the agent's daemon is away or must be updated, or its notetaker cannot do it) or `MEETING_SCREENS_UNAVAILABLE` (`record: screen` where the deployment does not record shared screens); 503 when the service did not answer, in which case the bot may still have been sent.",
          operationId: 'joinAgentMeeting',
          params: AgentMeetingsParams,
          body: MeetingJoinBody,
          response: {
            201: MeetingJoined,
            400: ErrorDto,
            402: ErrorDto,
            403: ErrorDto,
            404: ErrorDto,
            409: ErrorDto,
            503: ErrorDto
          }
        }
      },
      async (req, reply) => {
        const join = deps.meetingJoin
        if (!join) return reply.code(404).send(notEnabled)
        const orgId = orgOf(req)
        const agent = await deps.repos.agent.get(orgId, AgentId(req.params.agentId))
        if (!agent || !canView(agent, ctxOf(req)))
          return reply.code(404).send({ error: 'Not Found', statusCode: 404, message: 'agent not found' })
        if (deps.orgFeatures && !(await deps.orgFeatures.has(orgId, OrgFeature.Meetings)))
          return reply.code(403).send(MEETINGS_NOT_INCLUDED)
        if (!parseMeetCode(req.body.url))
          return reply.code(400).send({
            error: 'Bad Request',
            statusCode: 400,
            message: 'not a Google Meet link',
            code: MEETING_JOIN_REFUSALS.invalidLink
          })
        if (agent.pause === true)
          return reply.code(409).send(conflict(MEETING_JOIN_REFUSALS.paused, 'this agent is paused'))
        if (!isPlaced(agent))
          return reply.code(409).send(conflict(MEETING_JOIN_REFUSALS.notPlaced, 'this agent has no daemon to run on'))
        // A daemon that is away takes the events when it is back; one that is here must know how.
        const features = await daemonFeatures(agent)
        if (features && !features.includes(MEETING_DIRECT_JOIN_FEATURE))
          return reply
            .code(409)
            .send(conflict(MEETING_JOIN_REFUSALS.outdated, "this agent's daemon must be updated before it can do this"))
        // An older daemon would tell the member that this meeting is recorded, so one that is away counts as older (§7.5).
        const noAudio = req.body.record === 'none'
        const cannotTranscribeOnly = conflict(
          MEETING_JOIN_REFUSALS.transcribeOnly,
          'this agent cannot join without recording audio right now'
        )
        if (noAudio && !features?.includes(MEETING_TRANSCRIBE_ONLY_FEATURE))
          return reply.code(409).send(cannotTranscribeOnly)
        if (req.body.record === 'screen' && !deps.meetingScreens)
          return reply
            .code(409)
            .send(conflict(MEETING_JOIN_REFUSALS.screens, 'this deployment does not record shared screens'))
        const conversationId = randomUUID()
        const sessionId = SessionId(randomUUID())
        const { userId } = ctxOf(req)
        const conversations = deps.repos.webchatConversation
        await conversations.reserve({ conversationId, orgId, agentId: agent.id, userId }, sessionId)
        let answer: MeetingJoinAnswer
        try {
          answer = await join(orgId, agent, sessionId, userId, req.body, features)
        } catch (err) {
          // The bot may be on its way, so the conversation stays and the meeting shows in the list if it is.
          req.log.warn({ err, agentId: agent.id, sessionId }, 'meeting join: the outcome is unknown')
          return reply.code(503).send(unavailable)
        }
        if (!answer.ok) {
          await conversations.discardReservation(conversationId)
          req.log.info({ agentId: agent.id, refused: answer.code }, 'meeting join refused')
          const refused = joinRefusal(answer) ?? (noAudio ? cannotTranscribeOnly : unavailable)
          return reply.code(refused.statusCode as 400 | 402 | 409 | 503).send(refused)
        }
        req.log.info({ agentId: agent.id, sessionId, meetingId: answer.meetingId }, 'meeting join')
        return reply
          .code(201)
          .send({ meetingId: answer.meetingId, sessionId, state: answer.state, record: answer.record })
      }
    )

    r.get(
      '/sessions/:sessionId/meeting',
      {
        schema: {
          tags: [Tag.Sessions],
          summary: "Get a session's Google Meeting status",
          description:
            "The newest Google Meeting the session's agent was asked to join from this session, as the meeting service reports it now: the meeting's state, what its bot is doing before it is admitted (`attempt`: assigned, signing_in, joining, waiting), why it failed or ended, and when. `meeting` is null when the session has asked for none. The caller must be able to view the session, or have sent the notetaker from the console for a session that has not started yet. Nothing is stored. 404 with `code: MEETINGS_NOT_ENABLED` when the deployment has no meeting service; 503 when the service cannot be reached.",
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
        const pending = session ? undefined : (await pendingFor(req, [req.params.sessionId])).get(req.params.sessionId)
        if (!session && !pending) return reply.code(404).send(notFound)
        if (session) {
          const access = await sessionAccess.forSessions(req, [session])
          if (!canViewSession(session, ctxOf(req), access.identitySet, access.externalAccess, access)) {
            return reply.code(404).send(notFound)
          }
          // A session no daemon ever held has asked the service for nothing.
          if (!session.daemonId) return { meeting: null }
        }
        const agentId = session?.agentId ?? pending!.agentId
        try {
          return await read(orgOf(req), agentId, session?.daemonId ?? null, req.params.sessionId)
        } catch (err) {
          req.log.warn({ err, sessionId: req.params.sessionId }, 'meeting status read failed')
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
            "The agent's newest Google Meetings, at most 5, among those whose sessions the caller can view and those the caller sent the notetaker to from the console whose session has not started yet (`sessionPending`), as the meeting service reports them now. Each carries its state, what its bot is doing before it is admitted (`attempt`, and `step` within it: starting the browser, at the sign-in, opening the meeting, on the join screen), `tries` while it has not got in (how many browsers it has used; 2 or more when the service is trying, or tried, again), why it failed or ended, the meeting code, `notesArtifactId` and `title`, the notes and their title, once they exist and if the caller can view them (`title` is absent while the meeting has no name yet), when it was asked for, admitted and ended, `readyAt` when its final transcript was ready, `transcriptIssue` while its speech is not being transcribed (out_of_credits, failed), and `readyDeliveredAt` when the session took the `ready` event, after which the agent writes its notes there, and `record`, what the meeting was to keep at first. `outOfCredits` is true while a join would be refused because the organization is out of credits, and absent while that is not known. `transcribeOnly` is true while the agent can join with `record: none`, `screens` while it can with `record: screen`, `lookups` while a join can allow internal lookups, and `hosted` while a join should say who hosts the meeting. A meeting that may record shared screens has `screenOn`: whether it records them now. `audioOn` is whether audio is recorded now, and `audioKept` and `screensKept` whether any audio or shared screen was. Nothing is stored. 404 with `code: MEETINGS_NOT_ENABLED` when the deployment has no meeting service; 503 when the service cannot be reached.",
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
        let outOfCredits: boolean | undefined
        let features: readonly string[] | undefined
        try {
          ;[listed, outOfCredits, features] = await Promise.all([
            read(orgOf(req), agent.id),
            deps.meetingOutOfCredits?.(orgOf(req)),
            daemonFeatures(agent)
          ])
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
        const missing = ids.filter((_, i) => !found[i])
        const pending = missing.length ? await pendingFor(req, missing) : new Map<string, WebchatSessionReservation>()
        const isPending = (sessionId: string) => pending.get(sessionId)?.agentId === agent.id
        const shown = listed.meetings
          .filter((m) => visible.has(m.sessionId) || isPending(m.sessionId))
          .slice(0, RECENT_MEETINGS_MAX)
        // A meeting links to its notes from the moment they exist, when the caller can view them (§8.4).
        const notesOf = async (m: (typeof shown)[number]) =>
          deps.artifacts
            ? await deps.artifacts.viewableMeetingNotes(orgOf(req), ctxOf(req), agent.id, m.meetingId).catch(() => null)
            : null
        const notes = await Promise.all(shown.map(notesOf))
        const names = await Promise.all(shown.map((m) => invitedBy(orgOf(req), m.requesterUserId)))
        const bySession = new Map(sessions.map((s) => [s.id as string, s]))
        // End call is the owner session's leave, so it is offered to whoever may continue that conversation (§3.2).
        const canLeave = (m: (typeof shown)[number]) => {
          if (isPending(m.sessionId)) return !!deps.meetingLeave && isLive(m.state)
          const session = bySession.get(m.sessionId)
          return (
            !!deps.meetingLeave &&
            !!session &&
            isLive(m.state) &&
            canContinueSession(session, ctxOf(req), access.identitySet, access.externalAccess, access)
          )
        }
        return {
          meetings: shown.map(({ requesterUserId: _requester, title: _meetName, ...m }, i) => ({
            ...m,
            ...(notes[i] ? { notesArtifactId: notes[i].artifactId } : {}),
            ...(notes[i]?.title ? { title: notes[i].title } : {}),
            ...(names[i] ? { invitedBy: names[i] } : {}),
            ...(canLeave(shown[i]!) ? { canLeave: true } : {}),
            ...(isPending(m.sessionId) ? { sessionPending: true } : {})
          })),
          ...(outOfCredits ? { outOfCredits: true } : {}),
          ...(features?.includes(MEETING_TRANSCRIBE_ONLY_FEATURE) ? { transcribeOnly: true } : {}),
          ...(features?.includes(MEETING_LOOKUPS_FEATURE) ? { lookups: true } : {}),
          ...(deps.meetingScreens ? { screens: true } : {}),
          ...(features?.includes(MEETING_SESSION_FEATURE) ? { hosted: true } : {})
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
            "The meeting's audio parts with download URLs signed now and valid for 15 minutes, for the player the console shows beside the meeting's notes and on its recording page. `files` is empty and `preparing` true while no part is ready yet. `screens` has the shared screens that were recorded, one file for about 10 minutes of each share, with its presenter, its place on the meeting's clock and the call's sound; `screens.partial` says that one was lost. An audio file only a part of which was recorded has `sound`, the stretches with sound on the meeting's clock, empty where it has none. `record` is what the meeting was to keep at first; `audioKept` is false for a meeting of which no audio was ever recorded, which answers no file unless shared screens were. The caller must be able to view the session that started the meeting, or the meeting's notes. `kept` is true while the meeting's notes keep the recording past the meeting's retention. `sessionId` and `notesArtifactId` are present when the caller can view them, and `title` is the notes' title, absent while the meeting has no name yet. Nothing is stored. 404 when the meeting does not exist or the caller can view neither, or with `code: MEETINGS_NOT_ENABLED` when the deployment has no meeting service; 410 when the recording was deleted; 503 when the service cannot be reached.",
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
        // Where nothing ever was recorded, nothing was deleted; a service without the switch says it by `record` alone.
        const recorded = found.audioKept === undefined ? found.record !== 'none' : found.audioKept || found.screensKept
        if (found.gone && recorded)
          return reply.code(410).send({ error: 'Gone', statusCode: 410, message: 'the recording was deleted' })
        const name = await invitedBy(orgOf(req), found.requesterUserId)
        reply.header('cache-control', 'no-store')
        return {
          meetingId: found.meetingId,
          state: found.state,
          ...(found.code ? { code: found.code } : {}),
          ...(notes?.title ? { title: notes.title } : {}),
          ...(found.endedAt ? { endedAt: found.endedAt } : {}),
          ...(name ? { invitedBy: name } : {}),
          kept: found.kept,
          partial: found.partial,
          ...(found.preparing ? { preparing: true } : {}),
          ...(found.record ? { record: found.record } : {}),
          ...(found.audioKept !== undefined ? { audioKept: found.audioKept } : {}),
          files: found.files,
          ...(found.screens ? { screens: found.screens } : {}),
          ...(seesSession ? { sessionId: found.sessionId } : {}),
          ...(notes ? { notesArtifactId: notes.artifactId } : {})
        }
      }
    )

    r.get(
      '/meetings/:meetingId/transcript',
      {
        schema: {
          tags: [Tag.Agents],
          summary: "Get a Google Meeting's transcript",
          description:
            "Where to read the meeting's transcript, for the panel the console shows beside the meeting's notes. During the call, and until the final transcript is ready, `live.url` answers what was said and typed after the `after` it is asked with, and is signed again by asking here again before `live.expiresAt`. After that the final transcript is a JSON file at `url`, signed now and valid for 15 minutes, whose `segments` each carry `startMs` and `endMs` counted from `startedAt`, and either `text` with the `speaker` when known or `gap` for a span that was not transcribed. The transcript itself never passes through this API and nothing is stored. The caller must be able to view the meeting's notes. 404 when the meeting does not exist, has no transcript yet or no notes the caller can view, or with `code: MEETINGS_NOT_ENABLED` when the deployment has no meeting service; 410 once the transcript was deleted; 503 when the service cannot be reached.",
          operationId: 'getMeetingTranscript',
          params: MeetingRecordingParams,
          response: { 200: MeetingTranscript, 404: ErrorDto, 410: ErrorDto, 503: ErrorDto }
        }
      },
      async (req, reply) => {
        const read = deps.meetingTranscript
        if (!read) return reply.code(404).send(notEnabled)
        const notFound = { error: 'Not Found', statusCode: 404, message: 'meeting not found' }
        let found
        try {
          found = await read(orgOf(req), req.params.meetingId)
        } catch (err) {
          req.log.warn({ err }, 'meeting transcript read failed')
          return reply.code(503).send(unavailable)
        }
        if (!found) return reply.code(404).send(notFound)
        const notes = await deps.artifacts?.viewableMeetingNotes(orgOf(req), ctxOf(req), found.agentId, found.meetingId)
        if (!notes) return reply.code(404).send(notFound)
        if (found.gone)
          return reply.code(410).send({ error: 'Gone', statusCode: 410, message: 'the transcript was deleted' })
        const { meetingId, startedAt, file, live } = found
        if (!startedAt || !(file ?? live)) return reply.code(404).send(notFound)
        reply.header('cache-control', 'no-store')
        return file ? { meetingId, startedAt, ...file } : { meetingId, startedAt, live: live! }
      }
    )

    r.post(
      '/sessions/:sessionId/meetings/:meetingId/leave',
      {
        schema: {
          tags: [Tag.Sessions],
          summary: "End a Google Meeting bot's call",
          description:
            "Makes the agent's notetaker leave a Google Meeting this session started, or stop joining one it has not got into yet, as the session's own `leaveMeeting` tool does. The meeting goes on for everyone else. The caller must be able to continue the session, or have sent the notetaker from the console for a session that has not started yet. `reached` is false while the bot's browser is out of reach; the leave is stored and goes out when it is back. 404 when the session did not start the meeting or the caller cannot continue it, or with `code: MEETINGS_NOT_ENABLED` when the deployment has no meeting service; 409 once the meeting is over; 503 when the service cannot be reached.",
          operationId: 'leaveSessionMeeting',
          params: MeetingLeaveParams,
          response: { 200: MeetingLeaveAnswer, 404: ErrorDto, 409: ErrorDto, 503: ErrorDto }
        }
      },
      async (req, reply) => {
        const leave = deps.meetingLeave
        if (!leave) return reply.code(404).send(notEnabled)
        const notFound = { error: 'Not Found', statusCode: 404, message: 'meeting not found' }
        const sessionId = req.params.sessionId
        const owner = await continuable(req, sessionId)
        if (!owner) return reply.code(404).send(notFound)
        let left
        try {
          left = await leave(orgOf(req), owner.agentId, owner.daemonId, sessionId, req.params.meetingId)
        } catch (err) {
          req.log.warn({ err, sessionId }, 'meeting leave failed')
          return reply.code(503).send(unavailable)
        }
        if (left === null) return reply.code(404).send(notFound)
        if (left === 'not_live')
          return reply.code(409).send({ error: 'Conflict', statusCode: 409, message: 'the meeting is already over' })
        req.log.info({ sessionId, meetingId: req.params.meetingId, reached: left.reached }, 'meeting leave')
        return left
      }
    )

    for (const { what, ...docs } of MEETING_SWITCHES)
      r.post(
        `/sessions/:sessionId/meetings/:meetingId/${what}`,
        {
          schema: {
            tags: [Tag.Sessions],
            ...docs,
            params: MeetingLeaveParams,
            body: MeetingSwitch,
            response: { 200: MeetingSwitch, 404: ErrorDto, 409: ErrorDto, 503: ErrorDto }
          }
        },
        async (req, reply) => {
          const turn = deps.meetingSwitch
          if (!turn) return reply.code(404).send(notEnabled)
          const { sessionId, meetingId } = req.params
          const owner = await continuable(req, sessionId)
          if (!owner) return reply.code(404).send({ error: 'Not Found', statusCode: 404, message: 'meeting not found' })
          let turned
          try {
            turned = await turn(what, orgOf(req), owner.agentId, owner.daemonId, sessionId, meetingId, req.body.on)
          } catch (err) {
            req.log.warn({ err, sessionId, what }, 'meeting switch failed')
            return reply.code(503).send(unavailable)
          }
          if (turned === 'not_in_call')
            return reply.code(409).send({
              error: 'Conflict',
              statusCode: 409,
              message: `the notetaker cannot record ${what === 'audio' ? 'audio' : 'screens'} in this meeting now`
            })
          req.log.info({ sessionId, meetingId, what, asked: req.body.on, on: turned.on }, 'meeting switch')
          return turned
        }
      )
  }
}
