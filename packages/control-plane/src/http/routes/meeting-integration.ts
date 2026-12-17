// The organization's Google Meeting switch (google-meeting-service.md §10.2, §14): read by members, turned on or off by owners.
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { ZodTypeProvider } from '../plugins/zod.js'
import { Tag } from '../plugins/openapi.js'
import type { HttpDeps } from '../deps.js'
import { ctxOf, denyNonOwner, orgOf } from '../rbac.js'
import { AuthorizationAction, can } from '../../authorization/policy.js'
import type { MeetingIntegrationRecord } from '../../persistence/ports.js'
import { MEETINGS_NOT_ENABLED } from '../../agents/meetings.js'
import {
  ErrorDto,
  MeetingIntegrationDto,
  SetMeetingIntegrationBody,
  type MeetingIntegrationDtoT
} from '../dto/index.js'

/** Turning Google Meeting on the first time needs the one-time notice confirmed with `acceptNotice: true`. */
export const MEETING_NOTICE_REQUIRED = 'MEETING_NOTICE_REQUIRED'

function dtoOf(row: MeetingIntegrationRecord | null, canEdit: boolean): MeetingIntegrationDtoT {
  return {
    enabled: row?.enabled === true,
    enabledAt: row?.enabledAt?.toISOString() ?? null,
    enabledByUserId: row?.enabledByUserId ?? null,
    noticeAcceptedAt: row?.noticeAcceptedAt?.toISOString() ?? null,
    canEdit
  }
}

const notEnabled = (reply: FastifyReply) =>
  reply.code(404).send({
    error: 'Not Found',
    statusCode: 404,
    message: 'this deployment has no meeting service',
    code: MEETINGS_NOT_ENABLED
  })

const isOwner = (req: FastifyRequest) => can(ctxOf(req), { action: AuthorizationAction.OrganizationManage })

export function meetingIntegrationRoutes(deps: HttpDeps) {
  return async function meetingIntegrationRoutesPlugin(app: FastifyInstance): Promise<void> {
    const r = app.withTypeProvider<ZodTypeProvider>()

    r.get(
      '/meeting-integration',
      {
        schema: {
          tags: [Tag.Integrations],
          summary: 'Get the Google Meeting integration',
          description:
            'Whether the organization has Google Meeting on, when and by whom it was last turned on, and when an owner confirmed its one-time notice. While it is on, an agent whose Google Meeting tool is on may join a Google Meet call, record its audio and transcribe it. 404 with `code: MEETINGS_NOT_ENABLED` when the deployment has no meeting service.',
          operationId: 'getMeetingIntegration',
          response: { 200: MeetingIntegrationDto, 404: ErrorDto }
        }
      },
      async (req, reply) => {
        if (!deps.meetingIntegration) return notEnabled(reply)
        return dtoOf(await deps.meetingIntegration.get(orgOf(req)), isOwner(req))
      }
    )

    r.put(
      '/meeting-integration',
      {
        schema: {
          tags: [Tag.Integrations],
          summary: 'Turn the Google Meeting integration on or off',
          description:
            'Turns Google Meeting on or off for the organization; organization owners only (403 otherwise). Turning it on the first time needs `acceptNotice: true`, which records that an owner confirmed the one-time notice; without it the write is refused with 409 `code: MEETING_NOTICE_REQUIRED` and nothing changes. Turning it off refuses new joins: no agent of the organization is offered `joinMeeting` any more, while a meeting in progress runs to its end and the conversation that started it can still read, chat and leave. 404 with `code: MEETINGS_NOT_ENABLED` when the deployment has no meeting service.',
          operationId: 'setMeetingIntegration',
          body: SetMeetingIntegrationBody,
          response: { 200: MeetingIntegrationDto, 403: ErrorDto, 404: ErrorDto, 409: ErrorDto }
        }
      },
      async (req, reply) => {
        const integration = deps.meetingIntegration
        if (!integration) return notEnabled(reply)
        if (denyNonOwner(req, reply)) return reply
        const orgId = orgOf(req)
        const before = await integration.get(orgId)
        const result = await integration.set(orgId, {
          enabled: req.body.enabled,
          userId: req.orgCtx!.userId,
          acceptNotice: req.body.acceptNotice === true,
          now: new Date(deps.clock.now())
        })
        if (result === 'notice_required') {
          return reply.code(409).send({
            error: 'Conflict',
            statusCode: 409,
            message: 'turning Google Meeting on needs the one-time notice confirmed: send acceptNotice: true',
            code: MEETING_NOTICE_REQUIRED
          })
        }
        // The switch rides the spec, so joinMeeting comes and goes with it; a missed daemon repairs from its roster.
        if ((before?.enabled === true) !== result.enabled) {
          const agents = (await deps.repos.agent.list(orgId)).filter((agent) => agent.meetings?.enabled === true)
          await Promise.all(
            agents.map((agent) =>
              deps.agentDelivery.upsert(agent, (err, daemonId) =>
                req.log.warn({ err, orgId, agentId: agent.id, daemonId }, 'meeting integration: agent upsert deferred')
              )
            )
          )
        }
        return dtoOf(result, true)
      }
    )
  }
}
