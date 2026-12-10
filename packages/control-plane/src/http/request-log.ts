import type { FastifyReply, FastifyRequest, FastifyServerOptions } from 'fastify'

/** A request URL without its query string, where callbacks carry OAuth codes, states and tokens. */
export function pathWithoutQuery(url: string): string {
  return url.split('?', 1)[0] ?? url
}

/** Fastify's default request serializer with the URL reduced to its path. */
export function serializeRequestWithoutQuery(req: FastifyRequest) {
  return {
    method: req.method,
    url: pathWithoutQuery(req.url),
    host: req.host,
    remoteAddress: req.ip,
    remotePort: req.socket?.remotePort
  }
}

/** The caller's logging options with request logs reduced to the path; a supplied instance gets a child, and logging that is off stays off. */
export function withRequestLogWithoutQuery(opts: FastifyServerOptions): FastifyServerOptions {
  const out: FastifyServerOptions = { ...opts }
  if (opts.loggerInstance) {
    out.loggerInstance = opts.loggerInstance.child({}, { serializers: { req: serializeRequestWithoutQuery } })
  }
  if (opts.logger) {
    const logger = opts.logger === true ? {} : opts.logger
    out.logger = { ...logger, serializers: { ...logger.serializers, req: serializeRequestWithoutQuery } }
  }
  return out
}

/** Fastify's built-in 404 answer without that handler's log line, which records the raw URL query and all. */
export function notFoundWithoutQuery(req: FastifyRequest, reply: FastifyReply) {
  return reply.code(404).send({
    message: `Route ${req.method}:${pathWithoutQuery(req.url)} not found`,
    error: 'Not Found',
    statusCode: 404
  })
}
