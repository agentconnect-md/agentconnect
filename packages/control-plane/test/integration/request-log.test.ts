/** The request log records paths only: OAuth callbacks carry one-time codes and states in the query string. */
import { afterEach, describe, expect, it } from 'vitest'
import { prisma } from '../setup.db.js'
import { buildApp, type App } from '../../src/app.js'
import { AppConfigSchema } from '../../src/config/env.js'
import { FakeClock } from '../fakes/fake-clock.js'
import { MemorySecretsProvider } from '../../src/secrets/providers/memory.js'

const CODE = 'authorization-code-that-must-not-be-logged'
const STATE = 'oauth-state-that-must-not-be-logged'
const ISSUER = 'https://auth.example.test'

let running: App | undefined
afterEach(async () => {
  await running?.shutdown()
  running = undefined
})

function start(): { app: App; log: string[] } {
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
    fastify: { logger: { level: 'info', stream: { write: (line: string) => void log.push(line) } } }
  })
  return { app: running, log }
}

describe('the Control Plane request log', () => {
  it.each(['/v1', '/api/v1'])('records the MCP OAuth callback under %s without its query string', async (prefix) => {
    const { app, log } = start()
    const path = `${prefix}/mcp-providers/oauth/callback`

    const res = await app.http.inject({
      method: 'GET',
      url: `${path}?state=${STATE}&code=${CODE}&iss=${encodeURIComponent(ISSUER)}`
    })

    expect(res.statusCode).toBe(302)
    const incoming = log.map((line) => JSON.parse(line)).find((entry) => entry.msg === 'incoming request')
    expect(incoming?.req).toMatchObject({ method: 'GET', url: path })
    expect(log.join('')).not.toContain(CODE)
    expect(log.join('')).not.toContain(STATE)
  })
})
