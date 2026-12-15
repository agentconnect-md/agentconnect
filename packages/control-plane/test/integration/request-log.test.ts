/** The request log records paths only: OAuth callbacks carry one-time codes and states in the query string. */
import Fastify, { type FastifyServerOptions } from 'fastify'
import { afterEach, describe, expect, it } from 'vitest'
import { prisma } from '../setup.db.js'
import { buildApp, type App } from '../../src/app.js'
import { AppConfigSchema } from '../../src/config/env.js'
import { FakeClock } from '../fakes/fake-clock.js'
import { MemorySecretsProvider } from '../../src/secrets/providers/memory.js'

const CODE = 'authorization-code-that-must-not-be-logged'
const STATE = 'oauth-state-that-must-not-be-logged'
const QUERY = `state=${STATE}&code=${CODE}&iss=${encodeURIComponent('https://auth.example.test')}`

let running: App | undefined
afterEach(async () => {
  await running?.shutdown()
  running = undefined
})

function start(logging: (stream: { write: (line: string) => void }) => FastifyServerOptions) {
  const log: string[] = []
  running = buildApp({
    prisma,
    config: AppConfigSchema.parse({
      DATABASE_URL: 'postgresql://request-log/ignored',
      API_KEY_PEPPER: 'request-log-api-key-pepper-0123456789abcdef',
      SECRETS_PROVIDER: 'memory'
    }),
    clock: new FakeClock(0),
    secretsProvider: new MemorySecretsProvider(),
    fastify: logging({ write: (line) => void log.push(line) })
  })
  return { app: running, log }
}

const loggerOption = (stream: { write: (line: string) => void }) => ({ logger: { level: 'info', stream } })

function expectPathOnly(log: string[], path: string): void {
  const incoming = log.map((line) => JSON.parse(line)).find((entry) => entry.msg === 'incoming request')
  expect(incoming?.req).toMatchObject({ method: 'GET', url: path })
  expect(log.join('')).not.toContain(CODE)
  expect(log.join('')).not.toContain(STATE)
}

describe('the Control Plane request log', () => {
  it.each(['/v1', '/api/v1'])('records the MCP OAuth callback under %s without its query string', async (prefix) => {
    const { app, log } = start(loggerOption)
    const path = `${prefix}/mcp-providers/oauth/callback`

    const res = await app.http.inject({ method: 'GET', url: `${path}?${QUERY}` })

    expect(res.statusCode).toBe(302)
    expectPathOnly(log, path)
  })

  it('records a callback on an unrouted path without its query string', async () => {
    const { app, log } = start(loggerOption)
    const path = '/v1/no-such-provider/oauth/callback'

    const res = await app.http.inject({ method: 'GET', url: `${path}?${QUERY}` })

    expect(res.statusCode).toBe(404)
    expect(res.json()).toEqual({ message: `Route GET:${path} not found`, error: 'Not Found', statusCode: 404 })
    expectPathOnly(log, path)
  })

  it('applies the same rule to a supplied logger instance', async () => {
    const { app, log } = start((stream) => ({ loggerInstance: Fastify({ logger: { level: 'info', stream } }).log }))
    const path = '/v1/mcp-providers/oauth/callback'

    await app.http.inject({ method: 'GET', url: `${path}?${QUERY}` })

    expectPathOnly(log, path)
  })
})
