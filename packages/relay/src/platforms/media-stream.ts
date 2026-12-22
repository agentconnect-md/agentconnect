// A provider's file passed through the relay to a daemon: its bytes are bounded and never kept.
import { Readable, Transform, pipeline } from 'node:stream'
import type { ReadableStream as WebReadableStream } from 'node:stream/web'
import type { FastifyReply } from 'fastify'
import type { Logger } from '../log.js'

/** What redeeming a media ticket opened: the provider's response and the ticket's byte bound, or the status that refuses it. */
export type OpenedMedia = { response: Response; maxBytes: number } | { status: number }

// Fails the stream once it passes the ticket's bound, so a body that lied about its length is cut off.
function bounded(maxBytes: number): Transform {
  let seen = 0
  return new Transform({
    transform(chunk: Buffer, _encoding, done) {
      seen += chunk.length
      if (seen > maxBytes) done(new Error('the attachment exceeds the ticket bound'))
      else done(null, chunk)
    }
  })
}

/** Answer a media route with what its ticket opened; `source` names the provider in the log. */
export async function sendMedia(
  reply: FastifyReply,
  opened: OpenedMedia,
  source: string,
  log: Logger
): Promise<FastifyReply> {
  if ('status' in opened) return reply.code(opened.status).send()
  const { response, maxBytes } = opened
  if (!response.ok || !response.body) {
    await response.body?.cancel().catch(() => {})
    log.warn(`${source} media: the provider answered ${response.status}`)
    return reply.code(response.status === 404 || response.status === 403 ? response.status : 502).send()
  }
  const length = Number(response.headers.get('content-length'))
  if (Number.isFinite(length) && length > maxBytes) {
    await response.body.cancel().catch(() => {})
    return reply.code(413).send()
  }
  // A pipeline carries an upstream failure to the response and tears down the provider's body on a bound failure or a client disconnect.
  const body = bounded(maxBytes)
  pipeline(Readable.fromWeb(response.body as WebReadableStream<Uint8Array>), body, (err) => {
    if (err) log.warn(`${source} media: download stopped (${err.message})`)
  })
  return reply
    .header('content-type', response.headers.get('content-type') ?? 'application/octet-stream')
    .header('cache-control', 'no-store')
    .send(body)
}
