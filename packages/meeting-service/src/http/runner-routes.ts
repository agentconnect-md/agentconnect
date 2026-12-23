// The runner's endpoints on meeting-api (§9.4): its WebSocket and its uploads, both with its projected token.
import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import { WebSocketServer, type WebSocket } from 'ws'
import { RUNNER_CLOSE_UNAUTHORIZED, runnerFileSeq, RunnerVideoPart, ServiceToRunner } from '@agentconnect.md/protocol'
import { MAX_PARTS, UploadError, type Recordings } from '../files/recordings.js'
import type { ReviewToken, RunnerIdentity } from '../k8s/token-review.js'
import type { RunnerHub } from '../runner/hub.js'

export const RUNNER_WS_PATH = '/v1/runner/ws'
/** A part's largest size: ten minutes of Opus at a generous bitrate. */
export const MAX_PART_BYTES = 16 * 1024 * 1024

const bearer = (header: string | string[] | undefined): string | undefined => {
  const value = Array.isArray(header) ? header[0] : header
  return value?.startsWith('Bearer ') ? value.slice(7).trim() || undefined : undefined
}

/** A runner, no runner, or `unavailable` when the review itself failed, which must not read as a refusal. */
async function identify(
  review: ReviewToken,
  header: string | string[] | undefined
): Promise<RunnerIdentity | null | 'unavailable'> {
  const token = bearer(header)
  return token ? review(token).catch(() => 'unavailable' as const) : null
}

export function registerRunnerRoutes(
  http: FastifyInstance,
  deps: { hub: RunnerHub; recordings: Recordings; review: ReviewToken }
): void {
  http.addContentTypeParser(
    'application/octet-stream',
    { parseAs: 'buffer', bodyLimit: MAX_PART_BYTES },
    (_req, body, done) => done(null, body)
  )
  const runner = async (req: FastifyRequest): Promise<RunnerIdentity> => {
    const identity = await identify(deps.review, req.headers.authorization)
    if (identity === 'unavailable') throw new UploadError(503, 'token review unavailable')
    if (!identity) throw new UploadError(403, 'not a runner')
    return identity
  }
  http.setErrorHandler((error, _req, reply) => {
    if (error instanceof UploadError)
      return reply.code(error.status).send({ statusCode: error.status, code: 'upload', message: error.message })
    return reply.send(error)
  })
  http.put('/v1/runner/attempts/:attemptId/files/:kind/parts/:n', async (req, reply) => {
    const params = req.params as { attemptId: string; kind: string; n: string }
    const seq = runnerFileSeq(params.kind)
    if (seq === undefined) return reply.code(404).send({ statusCode: 404, code: 'kind', message: 'unknown kind' })
    const body = req.body
    if (!Buffer.isBuffer(body))
      return reply.code(400).send({ statusCode: 400, code: 'body', message: 'octet-stream body' })
    await deps.recordings.putPart(params.attemptId, seq, Number(params.n), body, await runner(req))
    return { stored: true }
  })
  http.post('/v1/runner/attempts/:attemptId/files/:kind/complete', async (req, reply) => {
    const params = req.params as { attemptId: string; kind: string }
    const parts = Number((req.body as { parts?: unknown } | undefined)?.parts)
    const seq = runnerFileSeq(params.kind)
    if (seq === undefined) return reply.code(404).send({ statusCode: 404, code: 'kind', message: 'unknown kind' })
    if (!Number.isInteger(parts) || parts < 0 || parts > MAX_PARTS)
      return reply.code(400).send({ statusCode: 400, code: 'parts', message: 'parts must be a count' })
    const video = seq > 0 ? RunnerVideoPart.safeParse(req.body) : undefined
    if (video && !video.success)
      return reply.code(400).send({ statusCode: 400, code: 'video', message: 'a video says its share and times' })
    await deps.recordings.complete(params.attemptId, seq, parts, await runner(req), video?.data)
    return { completed: true }
  })

  const wss = new WebSocketServer({ noServer: true, maxPayload: 8 * 1024 * 1024 })
  http.server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    if (new URL(req.url ?? '/', 'http://x').pathname !== RUNNER_WS_PATH) return
    void identify(deps.review, req.headers.authorization).then((identity) => {
      wss.handleUpgrade(req, socket, head, (ws) => {
        // A review that could not run asks the runner to dial again; only a refused token makes it exit.
        if (identity === 'unavailable') {
          ws.close(1013, 'try again later')
          return
        }
        if (!identity) {
          ws.close(RUNNER_CLOSE_UNAUTHORIZED, 'unauthorized')
          return
        }
        attach(ws, identity, deps.hub)
      })
    })
  })
  http.addHook('onClose', async () => {
    for (const client of wss.clients) client.terminate()
    wss.close()
  })
}

function attach(ws: WebSocket, identity: RunnerIdentity, hub: RunnerHub): void {
  const connection = hub.connect(
    {
      send: (frame) => {
        if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(ServiceToRunner.parse(frame)))
      },
      close: (code, reason) => ws.close(code, reason)
    },
    identity
  )
  ws.on('message', (data, isBinary) => {
    const buffer = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as ArrayBuffer)
    if (isBinary) connection.binary(buffer)
    else connection.text(buffer.toString('utf8'))
  })
  ws.on('close', () => connection.closed())
  ws.on('error', () => ws.terminate())
}
