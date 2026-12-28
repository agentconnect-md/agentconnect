// Joins scheduled in the console, once or repeating (google-meeting-service.md §14.1).
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import {
  manifestFor,
  MEETING_UPCOMING_FEATURE,
  MeetingHost,
  MeetingJoinMode,
  MeetingRecord
} from '@agentconnect.md/protocol'
import {
  firstMeetingDate,
  MeetingDate,
  meetingInstant,
  MeetingRepeat,
  MeetingTime,
  MeetingZone
} from '@agentconnect.md/protocol/meeting-schedule'
import { parseMeetCode } from '@agentconnect.md/protocol/meetings'
import { MEETINGS_NOT_ENABLED, MEETINGS_NOT_INCLUDED } from '../../agents/meetings.js'
import { canEdit, canView } from '../../authorization/policy.js'
import { AgentId } from '../../domain/ids.js'
import { MEETING_JOIN_REFUSALS, MEETING_LINK_REFUSED } from '../../meeting-service/join.js'
import type {
  AgentRecord,
  MeetingScheduleAsk,
  MeetingScheduleRecord,
  MeetingScheduleRepo,
  MeetingScheduleTimes
} from '../../persistence/ports.js'
import { NoConnection } from '../../orchestrator/outbound.js'
import { OrgFeature } from '../../registry/orgFeatures.js'
import { daemonUnreachable } from '../daemon-unreachable.js'
import type { HttpDeps } from '../deps.js'
import { ErrorDto } from '../dto/index.js'
import { Tag } from '../plugins/openapi.js'
import type { ZodTypeProvider } from '../plugins/zod.js'
import { ctxOf, orgOf } from '../rbac.js'
import { MeetingJoinBody } from './session-meeting.js'

/** The most scheduled joins one agent may have. */
export const MEETING_SCHEDULES_MAX = 50

/** Why a schedule was not saved, beside the codes of the Join button. */
export const MEETING_SCHEDULE_REFUSALS = {
  past: 'MEETING_TIME_PAST',
  full: 'MEETING_SCHEDULES_FULL',
  passed: 'MEETING_OCCURRENCE_PASSED'
} as const

const AgentParams = z.object({ agentId: z.string().uuid() })
const ScheduleParams = AgentParams.extend({ scheduleId: z.string().uuid() })
const ScheduleBody = MeetingJoinBody.extend({
  timezone: MeetingZone,
  date: MeetingDate,
  time: MeetingTime,
  repeat: MeetingRepeat
})
// The next occurrence the caller saw, so a stale page never brings back one that was already joined.
const SkipBody = z.object({ nextAt: z.string().datetime() })
const EditBody = ScheduleBody.extend(SkipBody.shape)
const ScheduleDto = z.object({
  id: z.string().uuid(),
  code: z.string(),
  record: MeetingRecord,
  joinMode: MeetingJoinMode,
  hosted: MeetingHost.optional(),
  allowLookups: z.boolean().optional(),
  timezone: z.string(),
  // The next occurrence, by the clock of `timezone` and as an instant.
  date: z.string(),
  time: z.string(),
  repeat: MeetingRepeat,
  nextAt: z.string(),
  scheduledBy: z.string().max(256).optional(),
  canEdit: z.boolean().optional()
})
// A calendar event the daemon will join; read from it at each request, and neither stored nor logged here.
const InvitedDto = z.object({
  id: z.string(),
  startsAt: z.string(),
  repeats: z.boolean(),
  title: z.string().optional(),
  invitedBy: z.string().max(256).optional()
})
const SchedulesDto = z.object({
  schedules: z.array(ScheduleDto),
  invited: z.array(InvitedDto),
  invitedUnread: z.literal(true).optional()
})

const notFound = (reply: FastifyReply, message: string, code?: string) =>
  reply.code(404).send({ error: 'Not Found', statusCode: 404, message, ...(code ? { code } : {}) })
const conflict = (reply: FastifyReply, code: string, message: string) =>
  reply.code(409).send({ error: 'Conflict', statusCode: 409, message, code })
const passed = (reply: FastifyReply) =>
  conflict(reply, MEETING_SCHEDULE_REFUSALS.passed, 'this is not the next occurrence any more')

const BODY_DOC =
  "`url` and the settings are those of joining now and hold for every occurrence. `date` (`2027-01-05`) and `time` (`10:00`) are the start by the clock of `timezone`, an IANA zone, which every occurrence keeps when the clocks change. `repeat` is `none`, `daily`, `weekdays` (Monday to Friday; from a weekend it starts on the Monday), `weekly` or `biweekly` on the date's day of the week."
const SAVE_ERRORS =
  "400 `MEETING_LINK_INVALID` for anything but a Google Meet link, 400 `MEETING_TIME_PAST` for a start that is over; 403 `FEATURE_NOT_INCLUDED` when the organization's plan does not include meetings; 409 `MEETING_INTEGRATION_MISSING` when the agent does not have Google Meeting."
const NO_SERVICE = '404 with `code: MEETINGS_NOT_ENABLED` when the deployment has no meeting service.'
const WHO_CHANGES =
  'Editors of the agent, and the member who scheduled it (403 otherwise). It is always joined in the name of the member who scheduled it.'

export function meetingScheduleRoutes(deps: HttpDeps) {
  return async function meetingScheduleRoutesPlugin(app: FastifyInstance): Promise<void> {
    const r = app.withTypeProvider<ZodTypeProvider>()

    /** The agent and the schedules, for a caller who may view the agent; otherwise the reply was sent. */
    const reach = async (
      req: FastifyRequest,
      reply: FastifyReply,
      agentId: string
    ): Promise<{ agent: AgentRecord; schedules: MeetingScheduleRepo } | null> => {
      const schedules = deps.meetingSchedules
      const agent = schedules && (await deps.repos.agent.get(orgOf(req), AgentId(agentId)))
      if (agent && canView(agent, ctxOf(req))) return { agent, schedules }
      if (schedules) notFound(reply, 'agent not found')
      else notFound(reply, 'this deployment has no meeting service', MEETINGS_NOT_ENABLED)
      return null
    }
    const mayChange = (req: FastifyRequest, agent: AgentRecord, schedule: MeetingScheduleRecord) =>
      schedule.userId === ctxOf(req).userId || canEdit(agent, ctxOf(req))

    /** The schedule, for a caller who may change it; otherwise the reply was sent. */
    const reachOne = async (
      req: FastifyRequest,
      reply: FastifyReply,
      { agentId, scheduleId }: z.infer<typeof ScheduleParams>
    ) => {
      const found = await reach(req, reply, agentId)
      if (!found) return null
      const schedule = await found.schedules.get(agentId, scheduleId)
      if (!schedule) {
        notFound(reply, 'scheduled meeting not found')
        return null
      }
      if (mayChange(req, found.agent, schedule)) return { ...found, schedule }
      reply.code(403).send({ error: 'Forbidden', statusCode: 403, message: 'cannot change this scheduled meeting' })
      return null
    }

    /** The invited meetings, live from the agent's daemon; unread when that one did not answer and there may be some. */
    const invitedOf = async (
      req: FastifyRequest,
      agent: AgentRecord
    ): Promise<Pick<z.infer<typeof SchedulesDto>, 'invited' | 'invitedUnread'>> => {
      const orgId = orgOf(req)
      const daemonId = await deps.placementResolver.servingDaemon(agent)
      const daemon = daemonId && (await deps.registry.getAvailable(orgId, daemonId))
      try {
        if (!daemonId || !daemon) throw new NoConnection(daemonId ?? 'none')
        if (!daemon.capabilities.features.includes(MEETING_UPCOMING_FEATURE)) return { invited: [] }
        const { events } = await deps.control.meetingUpcoming(daemonId, orgId, { agentId: agent.id })
        const inviters = [...new Set(events.map((event) => event.inviterUserId))]
        const members = new Map(
          await Promise.all(inviters.map(async (id) => [id, await deps.repos.user.activeMember(orgId, id)] as const))
        )
        return {
          invited: events.flatMap(({ inviterUserId, ...event }) => {
            const member = members.get(inviterUserId)
            const invitedBy = member?.displayName ?? member?.email
            // The daemon refuses the join of somebody who is no member any more.
            return member ? [{ ...event, ...(invitedBy ? { invitedBy } : {}) }] : []
          })
        }
      } catch (err) {
        if (!daemonUnreachable(err)) throw err
        const integrations = await deps.repos.integration.listForAgent(AgentId(agent.id))
        const may = integrations.some((integration) => manifestFor(integration.platform).calendarInvites)
        return { invited: [], ...(may ? { invitedUnread: true as const } : {}) }
      }
    }

    const dtoOf = async (req: FastifyRequest, agent: AgentRecord, schedule: MeetingScheduleRecord) => {
      const member = await deps.repos.user.activeMember(orgOf(req), schedule.userId)
      const scheduledBy = member?.displayName ?? member?.email
      return {
        id: schedule.id,
        code: schedule.meetingCode,
        record: schedule.record,
        joinMode: schedule.joinMode,
        ...(schedule.hosted ? { hosted: schedule.hosted } : {}),
        ...(schedule.allowLookups ? { allowLookups: true } : {}),
        timezone: schedule.timezone,
        date: schedule.nextDate,
        time: schedule.startTime,
        repeat: schedule.repeat,
        nextAt: schedule.nextAt.toISOString(),
        ...(scheduledBy ? { scheduledBy } : {}),
        ...(mayChange(req, agent, schedule) ? { canEdit: true } : {})
      }
    }

    /** What to store for a request, or null after a refusal; what may change until the start is checked then. */
    const read = async (
      req: FastifyRequest,
      reply: FastifyReply,
      agent: AgentRecord,
      body: z.infer<typeof ScheduleBody>
    ): Promise<(MeetingScheduleAsk & MeetingScheduleTimes) | null> => {
      if (deps.orgFeatures && !(await deps.orgFeatures.has(orgOf(req), OrgFeature.Meetings))) {
        reply.code(403).send(MEETINGS_NOT_INCLUDED)
        return null
      }
      const meetingCode = parseMeetCode(body.url)
      if (!meetingCode) {
        reply.code(400).send(MEETING_LINK_REFUSED)
        return null
      }
      const nextDate = firstMeetingDate(body.date, body.repeat)
      const nextAt = meetingInstant(nextDate, body.time, body.timezone)
      // Judged by the date that was asked for: every weekday from a past Saturday is a mistake too.
      if (meetingInstant(body.date, body.time, body.timezone) <= deps.clock.now()) {
        reply.code(400).send({
          error: 'Bad Request',
          statusCode: 400,
          message: 'the start is in the past',
          code: MEETING_SCHEDULE_REFUSALS.past
        })
        return null
      }
      if (!(await deps.agentMeetingIntegration?.get(agent.id))) {
        conflict(reply, MEETING_JOIN_REFUSALS.notEnabled, 'this agent does not have the Google Meeting integration')
        return null
      }
      return {
        meetingCode,
        record: body.record ?? 'audio',
        joinMode: body.joinMode ?? 'account',
        hosted: body.hosted ?? null,
        allowLookups: body.allowLookups === true,
        timezone: body.timezone,
        startTime: body.time,
        repeat: body.repeat,
        nextDate,
        nextAt: new Date(nextAt)
      }
    }

    r.get(
      '/agents/:agentId/meeting-schedules',
      {
        schema: {
          tags: [Tag.Agents],
          summary: "List an agent's scheduled Google Meetings",
          description: `The Google Meetings the agent's notetaker was scheduled to join from the console, by next start. \`date\` and \`time\` are the next occurrence by the clock of \`timezone\`, \`nextAt\` is its instant, \`scheduledBy\` the member it is joined for, and \`canEdit\` is true where the caller may change it. The notetaker joins one minute before the start. \`invited\` are the calendar events the agent was invited to by mail and will join, at most 50 by next start, a repeating one once: read from the agent's daemon at each request, stored nowhere, and changed only in the calendar. \`invitedUnread\` is true when the agent has an email address and its daemon did not answer. The caller must be able to view the agent. ${NO_SERVICE}`,
          operationId: 'listAgentMeetingSchedules',
          params: AgentParams,
          response: { 200: SchedulesDto, 404: ErrorDto }
        }
      },
      async (req, reply) => {
        const found = await reach(req, reply, req.params.agentId)
        if (!found) return reply
        const [rows, invited] = await Promise.all([found.schedules.list(found.agent.id), invitedOf(req, found.agent)])
        return { schedules: await Promise.all(rows.map((row) => dtoOf(req, found.agent, row))), ...invited }
      }
    )

    r.post(
      '/agents/:agentId/meeting-schedules',
      {
        schema: {
          tags: [Tag.Agents],
          summary: 'Send an agent to a Google Meeting later',
          description: `Schedules the agent's notetaker to join a Google Meeting one minute before its start, once or repeating. ${BODY_DOC} Each occurrence is a meeting of the caller's own, as after joining now, and what allows a join is checked at that time: one that is refused is listed as \`unsent\` with the agent's recent meetings, and the next one is tried again. The caller must be able to view the agent. ${SAVE_ERRORS} 409 \`MEETING_SCHEDULES_FULL\` when the agent has ${MEETING_SCHEDULES_MAX} already. ${NO_SERVICE}`,
          operationId: 'createAgentMeetingSchedule',
          params: AgentParams,
          body: ScheduleBody,
          response: { 201: ScheduleDto, 400: ErrorDto, 403: ErrorDto, 404: ErrorDto, 409: ErrorDto }
        }
      },
      async (req, reply) => {
        const found = await reach(req, reply, req.params.agentId)
        if (!found) return reply
        const { agent, schedules } = found
        const row = await read(req, reply, agent, req.body)
        if (!row) return reply
        const { userId } = ctxOf(req)
        const created = await schedules.create(
          { ...row, orgId: orgOf(req), agentId: agent.id, userId },
          MEETING_SCHEDULES_MAX
        )
        if (!created)
          return conflict(reply, MEETING_SCHEDULE_REFUSALS.full, 'this agent has too many scheduled meetings')
        req.log.info({ agentId: agent.id, scheduleId: created.id, repeat: created.repeat }, 'meeting scheduled')
        return reply.code(201).send(await dtoOf(req, agent, created))
      }
    )

    r.put(
      '/agents/:agentId/meeting-schedules/:scheduleId',
      {
        schema: {
          tags: [Tag.Agents],
          summary: 'Change a scheduled Google Meeting',
          description: `Replaces a scheduled join as a whole. ${BODY_DOC} The next occurrence is then the first at the date given. \`nextAt\` is the next occurrence before the change, as it was read: 409 \`MEETING_OCCURRENCE_PASSED\` when it is not that any more. An occurrence that is already being joined is not affected. ${WHO_CHANGES} ${SAVE_ERRORS} 404 when the schedule is gone, also after the only occurrence of one that does not repeat. ${NO_SERVICE}`,
          operationId: 'updateAgentMeetingSchedule',
          params: ScheduleParams,
          body: EditBody,
          response: { 200: ScheduleDto, 400: ErrorDto, 403: ErrorDto, 404: ErrorDto, 409: ErrorDto }
        }
      },
      async (req, reply) => {
        const found = await reachOne(req, reply, req.params)
        if (!found) return reply
        const row = await read(req, reply, found.agent, req.body)
        if (!row) return reply
        const updated = await found.schedules.update(found.schedule.id, new Date(req.body.nextAt), row)
        if (!updated) return passed(reply)
        return await dtoOf(req, found.agent, updated)
      }
    )

    r.post(
      '/agents/:agentId/meeting-schedules/:scheduleId/skip',
      {
        schema: {
          tags: [Tag.Agents],
          summary: 'Skip the next occurrence of a scheduled Google Meeting',
          description: `Leaves out the occurrence at \`nextAt\`, which must be the next one of a repeating schedule, and answers the schedule with the one after it. ${WHO_CHANGES} 409 \`MEETING_OCCURRENCE_PASSED\` when that is not its next occurrence any more, or it does not repeat. ${NO_SERVICE}`,
          operationId: 'skipAgentMeetingOccurrence',
          params: ScheduleParams,
          body: SkipBody,
          response: { 200: ScheduleDto, 403: ErrorDto, 404: ErrorDto, 409: ErrorDto }
        }
      },
      async (req, reply) => {
        const found = await reachOne(req, reply, req.params)
        if (!found) return reply
        const skipped = await found.schedules.skip(found.agent.id, found.schedule.id, new Date(req.body.nextAt))
        if (!skipped) return passed(reply)
        return await dtoOf(req, found.agent, skipped)
      }
    )

    r.delete(
      '/agents/:agentId/meeting-schedules/:scheduleId',
      {
        schema: {
          tags: [Tag.Agents],
          summary: 'Delete a scheduled Google Meeting',
          description: `Deletes a scheduled join with all its occurrences to come. A meeting that is already being joined goes on. ${WHO_CHANGES} ${NO_SERVICE}`,
          operationId: 'deleteAgentMeetingSchedule',
          params: ScheduleParams,
          response: { 204: z.null(), 403: ErrorDto, 404: ErrorDto }
        }
      },
      async (req, reply) => {
        const found = await reachOne(req, reply, req.params)
        if (!found) return reply
        await found.schedules.remove(found.agent.id, found.schedule.id)
        return reply.code(204).send(null)
      }
    )
  }
}
