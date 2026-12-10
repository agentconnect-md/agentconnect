import type { FastifyRequest, FastifyServerOptions } from 'fastify'

type LoggerOption = FastifyServerOptions['logger']

/** Fastify's default request serializer minus the query string, where callbacks carry OAuth codes, states and tokens. */
export function serializeRequestWithoutQuery(req: FastifyRequest) {
  return {
    method: req.method,
    url: req.url.split('?', 1)[0],
    host: req.host,
    remoteAddress: req.ip,
    remotePort: req.socket?.remotePort
  }
}

/** The caller's logger option with request logs reduced to the path; `false` and `undefined` pass through. */
export function withRequestLogWithoutQuery(logger: LoggerOption): LoggerOption {
  if (!logger) return logger
  const options = logger === true ? {} : logger
  return { ...options, serializers: { ...options.serializers, req: serializeRequestWithoutQuery } }
}
