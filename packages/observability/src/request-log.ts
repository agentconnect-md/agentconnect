import type { FastifyReply, FastifyRequest, FastifyServerOptions } from 'fastify'

/** Hides a credential a service carries in its own request paths, such as a webhook token segment. */
export type RedactPath = (path: string) => string

/** A request URL without its query string, where callbacks carry OAuth codes, states and tokens. */
export function pathWithoutQuery(url: string): string {
  const end = url.search(/[?#]/)
  return end === -1 ? url : url.slice(0, end)
}

/** One service's request-log rule: the path only, then the service's own path redaction. */
export function pathOnlyRequestLog(redactPath: RedactPath = (path) => path) {
  const loggedPath = (url: string) => redactPath(pathWithoutQuery(url))
  // Fastify's default request serializer, with the URL reduced by this rule.
  const req = (request: FastifyRequest) => ({
    method: request.method,
    url: loggedPath(request.url),
    host: request.host,
    remoteAddress: request.ip,
    remotePort: request.socket?.remotePort
  })
  return {
    /** The caller's logging options with this rule; a supplied instance gets a child, and logging that is off stays off. */
    serverOptions: (opts: FastifyServerOptions): FastifyServerOptions => {
      const out: FastifyServerOptions = { ...opts }
      if (opts.loggerInstance) out.loggerInstance = opts.loggerInstance.child({}, { serializers: { req } })
      if (opts.logger) {
        const logger = opts.logger === true ? {} : opts.logger
        out.logger = { ...logger, serializers: { ...logger.serializers, req } }
      }
      return out
    },
    /** Fastify's built-in 404 answer without that handler's log line, which records the raw URL. */
    notFound: (request: FastifyRequest, reply: FastifyReply) =>
      reply.code(404).send({
        message: `Route ${request.method}:${loggedPath(request.url)} not found`,
        error: 'Not Found',
        statusCode: 404
      })
  }
}
