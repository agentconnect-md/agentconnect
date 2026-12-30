// The public surface of meeting-api (§9.2, §9.6, §14): `POST /mcp` for daemons, `GET /v1/files/:fileId` for agents' downloads, `GET /v1/live/:meetingId` for the transcript during the call, and a session's meeting status for the console.
import { Readable } from 'node:stream'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/server'
import {
  MEETING_LIVE_STATES,
  AttemptStep,
  MEETING_AGENT_MEETINGS_MAX,
  MEETING_AGENT_MEETINGS_PATH,
  MEETING_LIVE_PAGE_MAX,
  MEETING_LIVE_PATH,
  MEETING_SCREEN_FILES_MAX,
  MEETING_SESSION_AUDIO_PATH,
  MEETING_SESSION_SCREEN_PATH,
  MEETING_SESSION_STATUS_PATH,
  MEETING_STATUS_SCOPE,
  MeetingDirectJoinBody,
  MeetingScreenBody,
  MeetingTranscriptIssue,
  type MeetingAgentMeetings,
  type MeetingDirectJoinResult,
  type MeetingLeaveResult,
  type MeetingLiveRead,
  type MeetingRecordingRead,
  type MeetingScreenResult,
  type MeetingSessionStatus,
  type MeetingStatusItem,
  type MeetingTranscriptRead,
  type MeetingTokenKey
} from '@agentconnect.md/protocol'
import type { Secrets } from '../auth/secrets.js'
import { bearerToken, verifySessionToken } from '../auth/session-token.js'
import type { Clock } from '../clock.js'
import { errorName } from '../errors.js'
import { joinTries } from '../meetings/meetings.js'
import type { Meeting, MeetingAttempt, RecordingFile } from '../generated/prisma/client.js'
import { FILES_PATH, signDownloadUrl, signLiveUrl, verifySigned } from '../files/downloads.js'
import { hadSound, soundOf } from '../files/sound.js'
import { isKept, isReadyAudio } from '../scheduler/retention.js'
import { ObjectStoreError, type ObjectStore } from '../files/object-store.js'
import { createMeetingMcpServer, type ToolCallLog } from '../mcp/server.js'
import { gapReason, ToolError, type MeetingTools } from '../mcp/tools.js'
import type { PrismaClient } from '../persistence/prisma.js'

export const MCP_PATH = '/mcp'
/** A tool call's body is small; this bounds what an unauthenticated caller can make the service read. */
export const MCP_BODY_LIMIT = 64 * 1024
const MCP_RESPONSE_HEADERS = ['content-type', 'mcp-protocol-version', 'mcp-session-id']
const RANGE = /^bytes=\d*-\d*$/
const isFinal = (state: Meeting['state']): boolean => state === 'ended' || state === 'failed'

export interface AgentRoutesDeps {
  prisma: PrismaClient
  clock: Clock
  secrets: Secrets
  tools: MeetingTools
  store: ObjectStore
  /** MEETING_PUBLIC_URL and the download URLs' lifetime, for the recording read (§8.4). */
  publicUrl: string
  downloadTtlSec: number
  log: (event: string, fields?: Record<string, unknown>) => void
}

const unauthorized = (reply: FastifyReply) =>
  reply
    .code(401)
    .header('www-authenticate', 'Bearer')
    .send({ statusCode: 401, error: 'Unauthorized', code: 'unauthorized', message: 'a valid meeting session token' })

export function registerAgentRoutes(http: FastifyInstance, deps: AgentRoutesDeps): void {
  /** The verified caller of a status read, or undefined once the reply carries the refusal. */
  const statusCaller = (header: string | string[] | undefined, reply: FastifyReply) => {
    let keys: MeetingTokenKey[]
    try {
      keys = deps.secrets.tokenKeys()
    } catch {
      void reply.code(503).send({ statusCode: 503, error: 'Service Unavailable', code: 'unavailable' })
      return undefined
    }
    const caller = verifySessionToken(bearerToken(header), keys, deps.clock.now().getTime())
    if (!caller) void unauthorized(reply)
    return caller ?? undefined
  }

  /** The key of signed URLs, or undefined while it cannot be read. */
  const downloadKey = (): Buffer | undefined => {
    try {
      return deps.secrets.downloadKey()
    } catch {
      return undefined
    }
  }

  /** The meeting a `status` token of its organization names in the path, or undefined once the reply carries the refusal. */
  const statusMeeting = async (req: FastifyRequest, reply: FastifyReply): Promise<Meeting | undefined> => {
    const caller = statusCaller(req.headers.authorization, reply)
    if (!caller) return undefined
    if (caller.scp !== MEETING_STATUS_SCOPE) {
      void unauthorized(reply)
      return undefined
    }
    const { meetingId } = req.params as { meetingId: string }
    const meeting = /^[0-9a-f-]{36}$/i.test(meetingId)
      ? await deps.prisma.meeting.findUnique({ where: { id: meetingId } })
      : null
    if (meeting && meeting.orgId === caller.org) return meeting
    void reply.code(404).send({ statusCode: 404, error: 'Not Found', code: 'not_found' })
    return undefined
  }

  /** The meetings of which any audio was recorded, also when it is deleted now (§7.5). */
  const audioKept = async (meetings: Meeting[]): Promise<Set<string>> => {
    const attempts = await deps.prisma.meetingAttempt.findMany({
      where: { meetingId: { in: meetings.map((m) => m.id) }, inCallAt: { not: null } },
      select: { meetingId: true, audioSpans: true }
    })
    const byId = new Map(meetings.map((m) => [m.id, m]))
    return new Set(attempts.filter((a) => hadSound(a, byId.get(a.meetingId)!)).map((a) => a.meetingId))
  }

  /** The meetings of which a shared screen was recorded, also when it is deleted now (§7.6). */
  const screensKept = async (meetings: Meeting[]): Promise<Set<string>> => {
    const videos = await deps.prisma.recordingFile.findMany({
      where: { meetingId: { in: meetings.map((m) => m.id) }, kind: 'video', endMs: { not: null } },
      distinct: ['meetingId'],
      select: { meetingId: true }
    })
    return new Set(videos.map((video) => video.meetingId))
  }

  /** Each meeting with its current attempt's state and step while it is live, and when its session took `ready`; states, times, code and name only. */
  const statusItems = async (meetings: Meeting[]): Promise<MeetingStatusItem[]> => {
    const ids = meetings.flatMap((m) => (m.currentAttemptId && !isFinal(m.state) ? [m.currentAttemptId] : []))
    const attempts = ids.length
      ? await deps.prisma.meetingAttempt.findMany({
          where: { id: { in: ids } },
          select: { id: true, state: true, step: true }
        })
      : []
    const byId = new Map(attempts.map((a) => [a.id, a]))
    const [kept, screens] = await Promise.all([audioKept(meetings), screensKept(meetings)])
    const tries = await joinTries(
      deps.prisma,
      meetings.filter((m) => !m.admittedAt).map((m) => m.id)
    )
    // Where the bot lost a call it could not come back to: when its last browser in the call was gone (§5.5).
    const lost = meetings.filter((m) => m.state === 'failed' && m.admittedAt).map((m) => m.id)
    const losses = lost.length
      ? await deps.prisma.meetingAttempt.groupBy({
          by: ['meetingId'],
          where: { meetingId: { in: lost }, inCallAt: { not: null } },
          _max: { endedAt: true }
        })
      : []
    const lostAt = new Map(losses.map((row) => [row.meetingId, row._max.endedAt]))
    return meetings.map((meeting) => {
      const final = isFinal(meeting.state)
      const attempt = !final && meeting.currentAttemptId ? byId.get(meeting.currentAttemptId) : undefined
      const issue = meeting.transcriptIssue ? MeetingTranscriptIssue.safeParse(meeting.transcriptIssue) : undefined
      const step = attempt?.step ? AttemptStep.safeParse(attempt.step) : undefined
      return {
        meetingId: meeting.id,
        state: meeting.state,
        ...(final && meeting.reason ? { reason: meeting.reason as NonNullable<MeetingStatusItem['reason']> } : {}),
        ...(attempt ? { attempt: attempt.state } : {}),
        ...(step?.success ? { step: step.data } : {}),
        ...(tries.has(meeting.id) ? { tries: tries.get(meeting.id) } : {}),
        code: meeting.meetingCode,
        ...(meeting.title ? { title: meeting.title } : {}),
        ...(issue?.success ? { transcriptIssue: issue.data } : {}),
        record: meeting.record,
        ...(meeting.screenAllowed ? { screenOn: meeting.screenOn } : {}),
        audioOn: meeting.audioOn && meeting.state === 'in_call',
        audioKept: kept.has(meeting.id),
        screensKept: screens.has(meeting.id),
        createdAt: meeting.createdAt.toISOString(),
        ...(meeting.admittedAt ? { admittedAt: meeting.admittedAt.toISOString() } : {}),
        ...(meeting.endedAt ? { endedAt: meeting.endedAt.toISOString() } : {}),
        ...(lostAt.get(meeting.id) ? { lostAt: lostAt.get(meeting.id)!.toISOString() } : {}),
        ...(meeting.readyAt ? { readyAt: meeting.readyAt.toISOString() } : {}),
        ...(meeting.readyDeliveredAt ? { readyDeliveredAt: meeting.readyDeliveredAt.toISOString() } : {})
      }
    })
  }

  void http.register(async (scope) => {
    // The MCP transport reads the body itself, so this scope keeps it as bytes.
    scope.removeAllContentTypeParsers()
    scope.addContentTypeParser('*', { parseAs: 'buffer', bodyLimit: MCP_BODY_LIMIT }, (_req, body, done) =>
      done(null, body)
    )
    scope.post(MCP_PATH, async (req, reply) => {
      let keys: MeetingTokenKey[]
      try {
        keys = deps.secrets.tokenKeys()
      } catch {
        return reply.code(503).send({ statusCode: 503, error: 'Service Unavailable', code: 'unavailable' })
      }
      const caller = verifySessionToken(bearerToken(req.headers.authorization), keys, deps.clock.now().getTime())
      if (!caller) return unauthorized(reply)
      const headers = new Headers()
      for (const [name, value] of Object.entries(req.headers)) {
        if (name === 'authorization' || value === undefined) continue
        headers.set(name, Array.isArray(value) ? value.join(', ') : value)
      }
      const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0)
      const logCall: ToolCallLog = (fields) => deps.log('tool-call', fields)
      const server = createMeetingMcpServer(caller, deps.tools, logCall)
      const transport = new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true
      })
      try {
        await server.connect(transport)
        const response = await transport.handleRequest(
          new Request(`http://meeting-api.invalid${MCP_PATH}`, {
            method: 'POST',
            headers,
            ...(body.length > 0 ? { body } : {})
          })
        )
        const bytes = Buffer.from(await response.arrayBuffer())
        reply.code(response.status)
        for (const name of MCP_RESPONSE_HEADERS) {
          const value = response.headers.get(name)
          if (value !== null) void reply.header(name, value)
        }
        return reply.send(bytes)
      } finally {
        void server.close().catch(() => undefined)
      }
    })
    // Stateless: there is no stream to open and no session to delete.
    scope.route({
      method: ['GET', 'DELETE'],
      url: MCP_PATH,
      handler: async (_req, reply) =>
        reply.code(405).header('allow', 'POST').send({ statusCode: 405, error: 'Method Not Allowed' })
    })
  })

  const sounds = (file: RecordingFile & { attempt: MeetingAttempt | null }) => {
    const sound = soundOf(file.attempt, file)
    return sound ? { sound } : {}
  }

  // The newest meeting of the token's session and what its browser is doing; states, times and Meet's name for it (§14).
  http.get(MEETING_SESSION_STATUS_PATH, async (req, reply) => {
    const caller = statusCaller(req.headers.authorization, reply)
    if (!caller) return reply
    const meeting = await deps.prisma.meeting.findFirst({
      where: { orgId: caller.org, agentId: caller.agt, sessionId: caller.ses },
      orderBy: { createdAt: 'desc' }
    })
    const [item] = meeting ? await statusItems([meeting]) : []
    const status: MeetingSessionStatus = { meeting: item ?? null }
    return reply.header('cache-control', 'no-store').send(status)
  })

  // The console's switches, with the session's `use` token; the bot posts its line in the call as for a command (§7.6, §14).
  for (const [path, what] of [
    [MEETING_SESSION_SCREEN_PATH, 'screen'],
    [MEETING_SESSION_AUDIO_PATH, 'audio']
  ] as const)
    http.post(path, async (req, reply) => {
      const caller = statusCaller(req.headers.authorization, reply)
      if (!caller) return reply
      if (caller.scp !== 'use') return unauthorized(reply)
      const body = MeetingScreenBody.safeParse(req.body)
      if (!body.success) return reply.code(400).send({ statusCode: 400, error: 'Bad Request', code: 'invalid' })
      try {
        const turned = await deps.tools.turnFromConsole(caller, what, body.data.on, body.data.meetingId)
        deps.log(`console-${what}`, { meeting: turned.meetingId, asked: body.data.on, on: turned.on })
        return reply.header('cache-control', 'no-store').send({ on: turned.on } satisfies MeetingScreenResult)
      } catch (error) {
        if (!(error instanceof ToolError)) throw error
        return reply.code(409).send({ statusCode: 409, error: error.message, code: error.code })
      }
    })

  // The agent's newest meetings across its sessions, for the console's list; only a CP-signed `status` token reads them (§14).
  http.get(MEETING_AGENT_MEETINGS_PATH, async (req, reply) => {
    const caller = statusCaller(req.headers.authorization, reply)
    if (!caller) return reply
    if (caller.scp !== MEETING_STATUS_SCOPE) return unauthorized(reply)
    const meetings = await deps.prisma.meeting.findMany({
      where: { orgId: caller.org, agentId: caller.agt },
      orderBy: { createdAt: 'desc' },
      take: MEETING_AGENT_MEETINGS_MAX
    })
    const items = await statusItems(meetings)
    const body: MeetingAgentMeetings = {
      meetings: items.map((item, i) => ({
        ...item,
        sessionId: meetings[i]!.sessionId,
        requesterUserId: meetings[i]!.requesterUserId
      }))
    }
    return reply.header('cache-control', 'no-store').send(body)
  })

  // A meeting's audio with fresh URLs for the console's recording page; only a CP-signed `status` token of its organization reads it (§8.4).
  http.get(`${MEETING_AGENT_MEETINGS_PATH}/:meetingId/recording`, async (req, reply) => {
    const meeting = await statusMeeting(req, reply)
    if (!meeting) return reply
    const now = deps.clock.now()
    const expired = !!meeting.purgedAt || (!!meeting.expiresAt && meeting.expiresAt <= now)
    const stored = await deps.prisma.recordingFile.findMany({
      where: { meetingId: meeting.id, kind: { in: ['audio', 'video'] } },
      include: { attempt: true },
      orderBy: [{ part: 'asc' }, { startMs: 'asc' }, { seq: 'asc' }]
    })
    const audio = stored.filter((file) => file.kind === 'audio')
    const files = audio.filter(isReadyAudio)
    const kept = (await audioKept([meeting])).has(meeting.id)
    const video = stored.filter((file) => file.kind === 'video')
    const videos = video.filter((file) => file.state === 'ready').slice(0, MEETING_SCREEN_FILES_MAX)
    const live = !meeting.readyAt && (MEETING_LIVE_STATES as readonly string[]).includes(meeting.state)
    const preparing =
      (kept || (live && meeting.audioOn) || video.length > 0) &&
      files.length === 0 &&
      !expired &&
      (live || audio.some((file) => file.state === 'uploading'))
    // Files with nothing but silence are only there to play shared screens beside (§7.5).
    const nothing = videos.length === 0 && (files.length === 0 || !kept)
    const gone = !preparing && (nothing || (expired && !meeting.recordingKeptAt))
    const key = downloadKey()
    if (!key && !gone)
      return reply.code(503).send({ statusCode: 503, error: 'Service Unavailable', code: 'unavailable' })
    const exp = Math.floor(now.getTime() / 1000) + deps.downloadTtlSec
    const expiresAt = new Date(exp * 1000).toISOString()
    const body: MeetingRecordingRead = {
      meetingId: meeting.id,
      agentId: meeting.agentId,
      sessionId: meeting.sessionId,
      state: meeting.state,
      code: meeting.meetingCode,
      ...(meeting.title ? { title: meeting.title } : {}),
      ...(meeting.endedAt ? { endedAt: meeting.endedAt.toISOString() } : {}),
      requesterUserId: meeting.requesterUserId,
      kept: !!meeting.recordingKeptAt,
      partial: meeting.recordingState === 'partial' || files.some((file) => file.state === 'partial'),
      gone,
      record: meeting.record,
      audioKept: kept,
      screensKept: (await screensKept([meeting])).has(meeting.id),
      ...(preparing ? { preparing } : {}),
      files: (gone || !key ? [] : files).map((file) => ({
        part: file.part,
        ...(file.startMs !== null ? { startMs: file.startMs } : {}),
        ...(file.endMs !== null ? { endMs: file.endMs } : {}),
        ...sounds(file),
        contentType: file.contentType,
        bytes: Number(file.bytes),
        url: signDownloadUrl(deps.publicUrl, file.id, exp, key!),
        expiresAt
      })),
      ...(gone || !key || video.length === 0
        ? {}
        : {
            screens: {
              partial: video.some((file) => file.state === 'failed'),
              files: videos.map((file) => ({
                part: file.part,
                share: file.share!,
                ...(file.presenter ? { presenter: file.presenter } : {}),
                startMs: file.startMs!,
                endMs: file.endMs!,
                contentType: file.contentType,
                bytes: Number(file.bytes),
                url: signDownloadUrl(deps.publicUrl, file.id, exp, key!),
                expiresAt
              }))
            }
          })
    }
    return reply.header('cache-control', 'no-store').send(body)
  })

  // Where the console reads a meeting's transcript for the panel beside its notes, as it grows and then the final file; the CP admits whoever can view the notes (§8.4).
  http.get(`${MEETING_AGENT_MEETINGS_PATH}/:meetingId/transcript`, async (req, reply) => {
    const meeting = await statusMeeting(req, reply)
    if (!meeting) return reply
    const now = deps.clock.now()
    const expired = !!meeting.purgedAt || (!!meeting.expiresAt && meeting.expiresAt <= now)
    const ready = await deps.prisma.recordingFile.findFirst({
      where: { meetingId: meeting.id, kind: 'transcript', state: 'ready' }
    })
    // Kept as long as the meeting's notes, like its recording; a transcript purged before that rule is gone.
    const gone = expired && !(ready && meeting.recordingKeptAt)
    const file = gone ? null : ready
    const key = downloadKey()
    const live = !gone && !file && !!meeting.admittedAt
    if ((file || live) && !key)
      return reply.code(503).send({ statusCode: 503, error: 'Service Unavailable', code: 'unavailable' })
    const exp = Math.floor(now.getTime() / 1000) + deps.downloadTtlSec
    const expiresAt = new Date(exp * 1000).toISOString()
    const body: MeetingTranscriptRead = {
      meetingId: meeting.id,
      agentId: meeting.agentId,
      sessionId: meeting.sessionId,
      gone,
      ...(meeting.admittedAt ? { startedAt: meeting.admittedAt.toISOString() } : {}),
      ...(live && key ? { live: { url: signLiveUrl(deps.publicUrl, meeting.id, exp, key), expiresAt } } : {}),
      ...(file && key ? { file: { url: signDownloadUrl(deps.publicUrl, file.id, exp, key), expiresAt } } : {})
    }
    return reply.header('cache-control', 'no-store').send(body)
  })

  // A quick join: the CP sends the bot for a session it has only fixed the id of, with a `join` token of its own (§9.1, §14). The link is never logged.
  http.post(MEETING_AGENT_MEETINGS_PATH, async (req, reply) => {
    const caller = statusCaller(req.headers.authorization, reply)
    if (!caller) return reply
    if (caller.scp !== 'join') return unauthorized(reply)
    const body = MeetingDirectJoinBody.safeParse(req.body)
    const answer = await (async (): Promise<MeetingDirectJoinResult> => {
      if (!body.success) return { ok: false, code: 'invalid_url', message: 'Not a Google Meet link.' }
      try {
        return { ok: true, ...(await deps.tools.joinMeeting(caller, body.data)) }
      } catch (error) {
        if (!(error instanceof ToolError)) throw error
        return { ok: false, code: error.code, message: error.message }
      }
    })()
    deps.log('quick-join', answer.ok ? { meeting: answer.meetingId, state: answer.state } : { refused: answer.code })
    return reply.header('cache-control', 'no-store').send(answer)
  })

  // The console's End call: the owner session's `use` token makes the bot leave, or stop joining, as `leaveMeeting` does (§14).
  http.post(`${MEETING_AGENT_MEETINGS_PATH}/:meetingId/leave`, async (req, reply) => {
    const caller = statusCaller(req.headers.authorization, reply)
    if (!caller) return reply
    if (caller.scp !== 'use') return unauthorized(reply)
    const { meetingId } = req.params as { meetingId: string }
    if (!/^[0-9a-f-]{36}$/i.test(meetingId))
      return reply.code(404).send({ statusCode: 404, error: 'Not Found', code: 'not_found' })
    try {
      const left = await deps.tools.leaveMeeting(caller, meetingId)
      deps.log('console-leave', { meeting: meetingId, state: left.state })
      return reply.send({ state: left.state, reached: true } satisfies MeetingLeaveResult)
    } catch (error) {
      if (!(error instanceof ToolError)) throw error
      if (error.code === 'unavailable') {
        const meeting = await deps.prisma.meeting.findUnique({ where: { id: meetingId }, select: { state: true } })
        return reply.code(202).send({ state: meeting!.state, reached: false } satisfies MeetingLeaveResult)
      }
      const status = error.code === 'not_in_call' ? 409 : 404
      return reply.code(status).send({ statusCode: status, error: error.message, code: error.code })
    }
  })

  // The transcript as it grows, page by page, straight to the console's page; the signed URL is the only credential (§9.6).
  http.get(`${MEETING_LIVE_PATH}/:meetingId`, async (req, reply) => {
    const { meetingId } = req.params as { meetingId: string }
    const { exp, sig, after = '0' } = req.query as { exp?: string; sig?: string; after?: string }
    // On every answer: the page has to tell a 403, which asks for a new URL, from a lost connection.
    void reply.header('access-control-allow-origin', '*').header('cache-control', 'no-store')
    const key = downloadKey()
    if (!key) return reply.code(503).send({ statusCode: 503, error: 'Service Unavailable', code: 'unavailable' })
    const now = deps.clock.now()
    if (!verifySigned('live', meetingId, exp, sig, key, now.getTime()))
      return reply.code(403).send({ statusCode: 403, error: 'Forbidden', code: 'bad_signature' })
    if (!/^\d{1,9}$/.test(after))
      return reply.code(400).send({ statusCode: 400, error: 'Bad Request', code: 'invalid' })
    const meeting = await deps.prisma.meeting.findUnique({ where: { id: meetingId } })
    if (!meeting?.admittedAt || meeting.purgedAt || (meeting.expiresAt && meeting.expiresAt <= now))
      return reply.code(410).send({ statusCode: 410, error: 'Gone', code: 'expired' })
    const rows = await deps.prisma.transcriptSegment.findMany({
      where: { meetingId, version: 'live', kind: { not: 'missed' }, seq: { gt: Number(after) } },
      orderBy: { seq: 'asc' },
      take: MEETING_LIVE_PAGE_MAX
    })
    const body: MeetingLiveRead = {
      startedAt: meeting.admittedAt.toISOString(),
      over: isFinal(meeting.state),
      segments: rows.map(({ seq, startMs, endMs, ...row }) =>
        row.kind === 'gap'
          ? { seq, startMs, endMs, gap: row.gapReason === 'call_lost' ? row.gapReason : gapReason(row.gapReason) }
          : {
              seq,
              startMs,
              endMs,
              ...(row.speaker ? { speaker: row.speaker } : {}),
              text: row.text ?? '',
              ...(row.kind === 'chat' ? { chat: true as const, ...(row.own ? { own: true as const } : {}) } : {})
            }
      ),
      next: rows.at(-1)?.seq ?? Number(after)
    }
    return reply.send(body)
  })

  http.get(`${FILES_PATH}/:fileId`, async (req, reply) => {
    const { fileId } = req.params as { fileId: string }
    const query = req.query as { exp?: string; sig?: string }
    const key = downloadKey()
    if (!key) return reply.code(503).send({ statusCode: 503, error: 'Service Unavailable', code: 'unavailable' })
    if (!verifySigned('file', fileId, query.exp, query.sig, key, deps.clock.now().getTime()))
      return reply.code(403).send({ statusCode: 403, error: 'Forbidden', code: 'bad_signature' })
    const file = /^[0-9a-f-]{36}$/i.test(fileId)
      ? await deps.prisma.recordingFile.findUnique({ where: { id: fileId }, include: { meeting: true } })
      : null
    const now = deps.clock.now()
    // What a meeting's notes keep outlives its retention (§8.4).
    const kept = !!file?.meeting.recordingKeptAt && isKept(file)
    const purged =
      !file ||
      file.state === 'deleted' ||
      (!kept && (!!file.meeting.purgedAt || (!!file.meeting.expiresAt && file.meeting.expiresAt <= now)))
    if (purged) return reply.code(410).send({ statusCode: 410, error: 'Gone', code: 'expired' })
    if (file.state !== 'ready' && file.state !== 'partial')
      return reply.code(404).send({ statusCode: 404, error: 'Not Found', code: 'not_found' })
    const range = typeof req.headers.range === 'string' && RANGE.test(req.headers.range) ? req.headers.range : undefined
    let object: Response
    try {
      object = await deps.store.get(file.objectKey, range)
    } catch (error) {
      if (error instanceof ObjectStoreError && error.status === 404)
        return reply.code(410).send({ statusCode: 410, error: 'Gone', code: 'expired' })
      if (error instanceof ObjectStoreError && error.status === 416)
        return reply
          .code(416)
          .header('content-range', `bytes */${file.bytes}`)
          .send({ statusCode: 416, error: 'Range Not Satisfiable' })
      deps.log('download-failed', { file: fileId, error: errorName(error) })
      return reply.code(503).send({ statusCode: 503, error: 'Service Unavailable', code: 'unavailable' })
    }
    const name = file.objectKey.slice(file.objectKey.lastIndexOf('/') + 1)
    reply
      .code(object.status)
      .header('content-type', file.contentType)
      .header('content-disposition', `attachment; filename="${name.replace(/[^\w.-]/g, '_')}"`)
      .header('accept-ranges', 'bytes')
      .header('cache-control', 'private, no-store')
    // The console's page reads the transcript from its own origin; the signed URL is the only credential.
    if (file.kind === 'transcript') void reply.header('access-control-allow-origin', '*')
    const length = object.headers.get('content-length')
    if (length !== null) void reply.header('content-length', length)
    else if (object.status === 200) void reply.header('content-length', String(file.bytes))
    const contentRange = object.headers.get('content-range')
    if (contentRange !== null) void reply.header('content-range', contentRange)
    if (!object.body) return reply.send(Buffer.alloc(0))
    return reply.send(Readable.fromWeb(object.body as import('node:stream/web').ReadableStream))
  })
}
