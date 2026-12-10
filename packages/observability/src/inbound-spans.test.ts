import { createRequire } from 'node:module'
import type { AddressInfo } from 'node:net'
import { connect } from 'node:net'
import { SpanKind, trace } from '@opentelemetry/api'
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from '@opentelemetry/sdk-trace'
import { ATTR_URL_PATH, ATTR_URL_QUERY } from '@opentelemetry/semantic-conventions'
import Fastify, { type FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { otelFastifyPlugin, startOpenTelemetry, type OpenTelemetryHandle } from './index.js'

const CODE = 'synthetic-oauth-code-7f3a'
const STATE = 'synthetic-oauth-state-c91e'
const TOKEN = 'synthetic-hook-token-52d8'

const exporter = new InMemorySpanExporter()
const provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] })
let telemetry: OpenTelemetryHandle
let app: FastifyInstance
let port: number

// A raw socket keeps the test's own client request out of the exported spans.
function get(target: string): Promise<string> {
  return new Promise((resolve, reject) => {
    let response = ''
    const socket = connect(port, '127.0.0.1', () => {
      socket.write(`GET ${target} HTTP/1.1\r\nHost: api.example.test\r\nConnection: close\r\n\r\n`)
    })
    socket.setEncoding('utf8')
    socket.on('data', (chunk: string) => (response += chunk))
    socket.on('end', () => resolve(response))
    socket.on('error', reject)
  })
}

beforeAll(async () => {
  // The SDK reads process.env, where nothing exports, so spans reach only the provider registered here.
  vi.stubEnv('OTEL_TRACES_EXPORTER', 'none')
  vi.stubEnv('OTEL_METRICS_EXPORTER', 'none')
  trace.setGlobalTracerProvider(provider)
  telemetry = startOpenTelemetry({
    serviceName: 'observability-test',
    env: { OTEL_EXPORTER_OTLP_ENDPOINT: 'https://collector.example.test' },
    redactPath: (path) => path.replace(/^\/hooks\/[^/]+/, '/hooks/<redacted>')
  })
  // The HTTP instrumentation patches the shared `http.Server` prototype on the next require.
  createRequire(import.meta.url)('http')

  app = Fastify()
  const plugin = otelFastifyPlugin()
  if (!plugin) throw new Error('the Fastify OpenTelemetry plugin did not start')
  await app.register(plugin)
  app.get('/oauth/callback', async (request) => ({ codeReceived: (request.query as { code?: string }).code === CODE }))
  app.get('/hooks/:token', async () => ({ ok: true }))
  await app.listen({ host: '127.0.0.1', port: 0 })
  port = (app.server.address() as AddressInfo).port
})

afterAll(async () => {
  await app?.close()
  await telemetry?.shutdown()
  await provider.shutdown()
  vi.unstubAllEnvs()
})

describe('inbound HTTP spans', () => {
  it.each([
    ['/oauth/callback', '/oauth/callback'],
    ['/no-such-route', '/no-such-route'],
    [`/hooks/${TOKEN}`, '/hooks/<redacted>']
  ])('export %s as %s, without its query string', async (path, exportedPath) => {
    exporter.reset()
    const response = await get(`${path}?code=${CODE}&state=${STATE}&iss=https%3A%2F%2Fissuer.example.test`)
    if (path === '/oauth/callback') expect(response).toContain('"codeReceived":true')

    await vi.waitFor(() => expect(exporter.getFinishedSpans().some((span) => span.kind === SpanKind.SERVER)).toBe(true))
    const spans = exporter.getFinishedSpans()

    const server = spans.find((span) => span.kind === SpanKind.SERVER)
    expect(server?.attributes[ATTR_URL_PATH]).toBe(exportedPath)
    expect(server?.attributes).not.toHaveProperty(ATTR_URL_QUERY)
    const request = spans.find((span) => span.name === 'request')
    expect(request?.attributes[ATTR_URL_PATH]).toBe(exportedPath)

    const exported = JSON.stringify(
      spans.map((span) => ({ name: span.name, attributes: span.attributes, events: span.events }))
    )
    for (const secret of [CODE, STATE, TOKEN]) expect(exported).not.toContain(secret)
  })
})
