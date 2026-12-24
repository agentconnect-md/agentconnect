// What waits for a member's approval in a Google Meeting (google-meeting-service.md §8.5, §9.3): passed between the notes page and the daemon that runs the meeting session, nothing of it stored or logged.
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import {
  MEETING_SESSION_FEATURE,
  MeetingApproval,
  MeetingApprovalDecision,
  MeetingApprovalState,
  type MeetingApprovalRefusal
} from '@agentconnect.md/protocol'
import { MEETINGS_NOT_ENABLED } from '../../agents/meetings.js'
import { canEdit, canView } from '../../authorization/policy.js'
import { chatApprovalsAllowed } from '../../domain/chat-actions.js'
import { ProtocolError } from '../../domain/errors.js'
import { AgentId, type DaemonId } from '../../domain/ids.js'
import { MeetingApprovalReads } from '../../meeting-service/approval-reads.js'
import { NoConnection } from '../../orchestrator/outbound.js'
import { ConnectionClosed } from '../../ws/registry.js'
import type { HttpDeps } from '../deps.js'
import { ErrorDto } from '../dto/index.js'
import { Tag } from '../plugins/openapi.js'
import type { ZodTypeProvider } from '../plugins/zod.js'
import { ctxOf, orgOf } from '../rbac.js'

const MeetingParams = z.object({ meetingId: z.string().uuid() })
const ApprovalParams = MeetingParams.extend({ approvalId: z.string().uuid() })
const DecisionBody = MeetingApprovalDecision.pick({ decision: true, optionId: true }).strict()
const SettledDto = ErrorDto.extend({ state: MeetingApprovalState.optional() })

const [Answer, Tool, Runtime] = MeetingApproval.options
const HIDDEN = { decidedByUserId: true } as const
const SHOWN = { decidedBy: z.string().optional(), mayDecide: z.boolean() }
const ApprovalDto = z.discriminatedUnion('kind', [
  Answer.omit(HIDDEN).extend(SHOWN),
  Tool.omit(HIDDEN).extend(SHOWN),
  Runtime.omit(HIDDEN).extend(SHOWN)
])

/** Why the console could not list or decide, as its box words it. */
export const MEETING_APPROVAL_CODES = {
  notAllowed: 'APPROVAL_NOT_ALLOWED',
  settled: 'APPROVAL_SETTLED'
} as const

const notFound = (message: string) => ({ error: 'Not Found', statusCode: 404 as const, message })
const unavailable = (message: string) => ({ error: 'Service Unavailable', statusCode: 503 as const, message })
const NO_MEETING = notFound('meeting not found')
const OFFLINE = unavailable("the agent's daemon cannot be reached")

/** What the daemon would not do, as an answer; `settled` is worded by the decision, which knows the state. */
function refused(code: Exclude<MeetingApprovalRefusal, 'settled'>, message: string) {
  switch (code) {
    case 'not_found':
      return notFound(message)
    case 'not_allowed':
      return { error: 'Forbidden', statusCode: 403 as const, message, code: MEETING_APPROVAL_CODES.notAllowed }
    case 'unavailable':
      return unavailable(message)
  }
}

/** Whether the daemon could not be asked, or did not answer; anything else is the Control Plane's to report. */
const unreachable = (err: unknown): boolean =>
  err instanceof NoConnection ||
  err instanceof ConnectionClosed ||
  err instanceof ProtocolError ||
  (err instanceof Error && err.message === 'connection closed')

interface Admitted {
  agentId: string
  daemonId: DaemonId
  /** Whether the caller may answer what the agent is set to ask, as in every conversation of that agent (§8.5). */
  agentRule: boolean
  key: string
}

export function meetingApprovalRoutes(deps: HttpDeps) {
  return async function meetingApprovalRoutesPlugin(app: FastifyInstance): Promise<void> {
    const r = app.withTypeProvider<ZodTypeProvider>()
    const reads = new MeetingApprovalReads(deps.clock)

    // Whoever can open the meeting's notes, and the daemon that serves the agent which keeps them.
    const admit = async (req: FastifyRequest, reply: FastifyReply, meetingId: string): Promise<Admitted | null> => {
      if (!deps.meetingRecording) {
        const message = 'this deployment has no meeting service'
        await reply.code(404).send({ ...notFound(message), code: MEETINGS_NOT_ENABLED })
        return null
      }
      const orgId = orgOf(req)
      const me = ctxOf(req)
      const notes = await deps.artifacts?.meetingNotesAgent(orgId, me, meetingId)
      const agent = notes ? await deps.repos.agent.get(orgId, AgentId(notes.agentId)) : null
      if (!notes || !agent) {
        await reply.code(404).send(NO_MEETING)
        return null
      }
      const daemonId = await deps.placementResolver.servingDaemon(agent)
      const daemon = daemonId ? await deps.registry.getAvailable(orgId, daemonId) : null
      if (!daemonId || !daemon?.capabilities.features.includes(MEETING_SESSION_FEATURE)) {
        await reply.code(503).send(OFFLINE)
        return null
      }
      const requester = notes.memberUserIds.includes(me.userId)
      const agentRule = canEdit(agent, me) || (requester && canView(agent, me) && chatApprovalsAllowed(agent))
      return { agentId: agent.id, daemonId, agentRule, key: `${orgId}/${agent.id}/${meetingId}` }
    }

    const nameOf = async (userId: string): Promise<string | undefined> => {
      const profile = await deps.repos.user.getProfile(userId).catch(() => null)
      return profile?.displayName ?? profile?.email ?? undefined
    }

    r.get(
      '/meetings/:meetingId/approvals',
      {
        config: { interactiveOnly: true },
        schema: {
          tags: [Tag.Agents],
          summary: "List a Google Meeting's approval requests",
          description:
            "What the agent in a Google Meeting asks a member of the organization to approve: an answer or a tool while somebody from outside may be in the call, or a request of its runtime. Read from the agent's daemon, the oldest first, with those settled in the last minute; the answer may be 2 seconds old. The caller must be able to view the meeting's notes. `mayDecide` says whether the caller may answer one: always for `answer` and `tool`, and for `runtime` who may answer that agent's requests in every conversation. `decidedBy` is the name of the member who decided. Nothing is stored. 404 when the caller cannot view the notes or there are none, or with `code: MEETINGS_NOT_ENABLED` when the deployment has no meeting service; 503 when the agent's daemon cannot be reached or must be updated.",
          operationId: 'listMeetingApprovals',
          params: MeetingParams,
          response: { 200: z.object({ approvals: z.array(ApprovalDto) }), 403: ErrorDto, 404: ErrorDto, 503: ErrorDto }
        }
      },
      async (req, reply) => {
        const { meetingId } = req.params
        const admitted = await admit(req, reply, meetingId)
        if (!admitted) return reply
        const { agentId, daemonId, agentRule, key } = admitted
        let answer
        try {
          answer = await reads.read(key, () =>
            deps.control.meetingApprovals(daemonId, orgOf(req), { agentId, meetingId })
          )
        } catch (err) {
          if (!unreachable(err)) throw err
          return reply.code(503).send(OFFLINE)
        }
        if (!answer.ok) {
          const refusal = answer.code === 'not_found' ? notFound(answer.message) : unavailable(answer.message)
          return reply.code(refusal.statusCode).send(refusal)
        }
        const deciders = [...new Set(answer.approvals.flatMap((a) => a.decidedByUserId ?? []))]
        const names = new Map(await Promise.all(deciders.map(async (id) => [id, await nameOf(id)] as const)))
        reply.header('cache-control', 'no-store')
        return {
          approvals: answer.approvals.map(({ decidedByUserId, ...approval }) => {
            const decidedBy = decidedByUserId && names.get(decidedByUserId)
            const mayDecide = approval.kind !== 'runtime' || agentRule
            return { ...approval, mayDecide, ...(decidedBy ? { decidedBy } : {}) }
          })
        }
      }
    )

    r.post(
      '/meetings/:meetingId/approvals/:approvalId',
      {
        config: { interactiveOnly: true },
        schema: {
          tags: [Tag.Agents],
          summary: "Decide a Google Meeting's approval request",
          description:
            "Approves or declines one request of `GET /meetings/:meetingId/approvals`; for a `runtime` one, `optionId` names one of its options, which must agree with `decision`. The caller must be able to view the meeting's notes; who decided is recorded. `state` is the request's state after it. 403 `APPROVAL_NOT_ALLOWED` for a `runtime` request the caller may not answer; 404 when there is no such request or the caller cannot view the notes, or with `code: MEETINGS_NOT_ENABLED` when the deployment has no meeting service; 409 `APPROVAL_SETTLED` with its `state` when it was settled before; 503 when the agent's daemon cannot be reached, in which case the decision may still have been taken.",
          operationId: 'decideMeetingApproval',
          params: ApprovalParams,
          body: DecisionBody,
          response: {
            200: z.object({ state: MeetingApprovalState }),
            403: ErrorDto,
            404: ErrorDto,
            409: SettledDto,
            503: ErrorDto
          }
        }
      },
      async (req, reply) => {
        const { meetingId, approvalId } = req.params
        const admitted = await admit(req, reply, meetingId)
        if (!admitted) return reply
        const { agentId, daemonId, agentRule, key } = admitted
        const { userId } = ctxOf(req)
        const userName = await nameOf(userId)
        let answer
        try {
          // Stamped here, never taken from the client.
          answer = await deps.control.meetingApprovalDecision(daemonId, orgOf(req), {
            agentId,
            meetingId,
            approvalId,
            ...req.body,
            userId,
            ...(userName ? { userName } : {}),
            agentRule
          })
        } catch (err) {
          if (!unreachable(err)) throw err
          return reply.code(503).send(OFFLINE)
        } finally {
          reads.drop(key)
        }
        req.log.info(
          { meetingId, approvalId, decision: req.body.decision, ...(answer.ok ? {} : { refused: answer.code }) },
          'meeting approval decision'
        )
        if (answer.ok) return { state: answer.state }
        if (answer.code === 'settled') {
          const settled = { error: 'Conflict', statusCode: 409, code: MEETING_APPROVAL_CODES.settled }
          return reply
            .code(409)
            .send({ ...settled, message: answer.message, ...(answer.state ? { state: answer.state } : {}) })
        }
        const refusal = refused(answer.code, answer.message)
        return reply.code(refusal.statusCode).send(refusal)
      }
    )
  }
}
