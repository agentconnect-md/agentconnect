// The public surface of meeting-api (§9.2, §9.6, §14): `POST /mcp` for daemons, `GET /v1/files/:fileId` for agents' downloads, and a session's meeting status for the console.
import { Readable } from 'node:stream'
import type { FastifyInstance, FastifyReply } from 'fastify'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/server'
import { MEETING_SESSION_STATUS_PATH, type MeetingSessionStatus, type MeetingTokenKey } from '@agentconnect.md/protocol'
import type { Secrets } from '../auth/secrets.js'
import { bearerToken, verifySessionToken } from '../auth/session-token.js'
import type { Clock } from '../clock.js'
import { FILES_PATH, verifyDownload } from '../files/downloads.js'
import { ObjectStoreError, type ObjectStore } from '../files/object-store.js'
import { createMeetingMcpServer, type ToolCallLog } from '../mcp/server.js'
import type { MeetingTools } from '../mcp/tools.js'
import type { PrismaClient } from '../persistence/prisma.js'

export const MCP_PATH = '/mcp'
/** A tool call's body is small; this bounds what an unauthenticated caller can make the service read. */
export const MCP_BODY_LIMIT = 64 * 1024
const MCP_RESPONSE_HEADERS = ['content-type', 'mcp-protocol-version', 'mcp-session-id']
const RANGE = /^bytes=\d*-\d*$/
type MeetingSessionReason = NonNullable<MeetingSessionStatus['meeting']>['reason']

export interface AgentRoutesDeps {
  prisma: PrismaClient
  clock: Clock
  secrets: Secrets
  tools: MeetingTools
  store: ObjectStore
  log: (event: string, fields?: Record<string, unknown>) => void
}

const unauthorized = (reply: FastifyReply) =>
  reply
    .code(401)
    .header('www-authenticate', 'Bearer')
    .send({ statusCode: 401, error: 'Unauthorized', code: 'unauthorized', message: 'a valid meeting session token' })

export function registerAgentRoutes(http: FastifyInstance, deps: AgentRoutesDeps): void {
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

  // The newest meeting of the token's session and what its browser is doing; states and times only (§14).
  http.get(MEETING_SESSION_STATUS_PATH, async (req, reply) => {
    let keys: MeetingTokenKey[]
    try {
      keys = deps.secrets.tokenKeys()
    } catch {
      return reply.code(503).send({ statusCode: 503, error: 'Service Unavailable', code: 'unavailable' })
    }
    const caller = verifySessionToken(bearerToken(req.headers.authorization), keys, deps.clock.now().getTime())
    if (!caller) return unauthorized(reply)
    const meeting = await deps.prisma.meeting.findFirst({
      where: { orgId: caller.org, agentId: caller.agt, sessionId: caller.ses },
      orderBy: { createdAt: 'desc' }
    })
    const attempt = meeting?.currentAttemptId
      ? await deps.prisma.meetingAttempt.findUnique({
          where: { id: meeting.currentAttemptId },
          select: { state: true }
        })
      : null
    const final = meeting?.state === 'ended' || meeting?.state === 'failed'
    const status: MeetingSessionStatus = {
      meeting: meeting
        ? {
            meetingId: meeting.id,
            state: meeting.state,
            ...(final && meeting.reason ? { reason: meeting.reason as NonNullable<MeetingSessionReason> } : {}),
            ...(attempt && !final ? { attempt: attempt.state } : {}),
            createdAt: meeting.createdAt.toISOString(),
            ...(meeting.admittedAt ? { admittedAt: meeting.admittedAt.toISOString() } : {}),
            ...(meeting.endedAt ? { endedAt: meeting.endedAt.toISOString() } : {})
          }
        : null
    }
    return reply.header('cache-control', 'no-store').send(status)
  })

  http.get(`${FILES_PATH}/:fileId`, async (req, reply) => {
    const { fileId } = req.params as { fileId: string }
    const query = req.query as { exp?: string; sig?: string }
    const key = (() => {
      try {
        return deps.secrets.downloadKey()
      } catch {
        return undefined
      }
    })()
    if (!key) return reply.code(503).send({ statusCode: 503, error: 'Service Unavailable', code: 'unavailable' })
    if (!verifyDownload(fileId, query.exp, query.sig, key, deps.clock.now().getTime()))
      return reply.code(403).send({ statusCode: 403, error: 'Forbidden', code: 'bad_signature' })
    const file = /^[0-9a-f-]{36}$/i.test(fileId)
      ? await deps.prisma.recordingFile.findUnique({ where: { id: fileId }, include: { meeting: true } })
      : null
    const now = deps.clock.now()
    const purged =
      !file ||
      file.state === 'deleted' ||
      !!file.meeting.purgedAt ||
      (!!file.meeting.expiresAt && file.meeting.expiresAt <= now)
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
      deps.log('download-failed', { error: error instanceof Error ? error.message : String(error) })
      return reply.code(503).send({ statusCode: 503, error: 'Service Unavailable', code: 'unavailable' })
    }
    const name = file.objectKey.slice(file.objectKey.lastIndexOf('/') + 1)
    reply
      .code(object.status)
      .header('content-type', file.contentType)
      .header('content-disposition', `attachment; filename="${name.replace(/[^\w.-]/g, '_')}"`)
      .header('accept-ranges', 'bytes')
      .header('cache-control', 'private, no-store')
    const length = object.headers.get('content-length')
    if (length !== null) void reply.header('content-length', length)
    else if (object.status === 200) void reply.header('content-length', String(file.bytes))
    const contentRange = object.headers.get('content-range')
    if (contentRange !== null) void reply.header('content-range', contentRange)
    if (!object.body) return reply.send(Buffer.alloc(0))
    return reply.send(Readable.fromWeb(object.body as import('node:stream/web').ReadableStream))
  })
}
