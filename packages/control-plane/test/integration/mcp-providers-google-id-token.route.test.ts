/** `auth: google_id_token`: the operator's target list decides who may register it, and the relay gets the bearer token. */
import { describe, it, expect, afterEach } from 'vitest'
import { prisma } from '../setup.db.js'
import { buildHttpApp, type HttpApp } from '../fakes/build-http.js'
import { SystemClock } from '../../src/domain/clock.js'
import { McpGoogleIdTokenService, withGoogleIdTokens } from '../../src/mcp-google/id-token.js'
import { PgMcpProviderRepo } from '../../src/persistence/repositories/mcp.repo.js'
import { buildApp, type App } from '../../src/app.js'
import { loadConfig } from '../../src/config/env.js'
import { MemorySecretsProvider } from '../../src/secrets/providers/memory.js'
import { DEFAULT_ORG_ID } from '../../prisma/seed.js'

const BASE = `/api/v1/orgs/${DEFAULT_ORG_ID}/mcp-providers`
const URL_OK = 'https://mcp.example.com/mcp'
const TOKEN = `h.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url')}.s`
const opened: HttpApp[] = []
afterEach(async () => {
  await Promise.all(opened.splice(0).map((a) => a.close()))
})

function makeApp() {
  const providers = new PgMcpProviderRepo(prisma)
  const google = new McpGoogleIdTokenService({
    targets: [{ orgId: DEFAULT_ORG_ID, host: 'mcp.example.com', audience: 'client-1' }],
    providers,
    pushBinding: async () => {},
    clock: new SystemClock(),
    fetch: async () => new Response(TOKEN)
  })
  const app = buildHttpApp(prisma, undefined, undefined, undefined, {
    mcpGoogleIdTokens: google,
    mcpTokenResolver: withGoogleIdTokens(
      { resolve: async () => ({ ok: false, reason: 'not_connected' }) },
      providers,
      google
    )
  })
  opened.push(app)
  const bound: Array<{ headers?: unknown }> = []
  app.relayReg.add({
    relayId: 'relay-google',
    send: (frame: string, body: unknown) => {
      if (frame === 'rc/mcp-assign') bound.push(body as { headers?: unknown })
    },
    close: () => {}
  } as never)
  return { app, bound }
}

const create = (app: HttpApp, payload: Record<string, unknown>) =>
  app.app.inject({ method: 'POST', url: BASE, payload: { auth: 'google_id_token', url: URL_OK, ...payload } })

describe('MCP providers with auth google_id_token', () => {
  it('lists the hosts, binds an allowed server with the bearer token, and keeps it on edit', async () => {
    const { app, bound } = makeApp()
    const hosts = await app.app.inject({ method: 'GET', url: `${BASE}/google-id-token` })
    expect(hosts.json()).toEqual({ hosts: ['mcp.example.com'] })

    const created = await create(app, { name: 'internal' })
    expect(created.statusCode).toBe(201)
    expect(created.json().auth).toBe('google_id_token')
    const bearer = [{ name: 'Authorization', value: `Bearer ${TOKEN}` }]
    expect(bound.at(-1)?.headers).toEqual(bearer)

    const patched = await app.app.inject({
      method: 'PATCH',
      url: `${BASE}/${created.json().id}`,
      payload: { url: 'https://mcp.example.com/other' }
    })
    expect(patched.statusCode).toBe(200)
    expect(bound.at(-1)?.headers).toEqual(bearer)
  })

  it('refuses an unlisted host, static headers, and an edit that would move the token elsewhere', async () => {
    const { app, bound } = makeApp()
    expect((await create(app, { name: 'evil', url: 'https://evil.example.com/mcp' })).statusCode).toBe(400)
    expect((await create(app, { name: 'mixed', headers: [{ name: 'x-api-key', value: 'k' }] })).statusCode).toBe(400)
    expect(bound).toEqual([])

    const { id } = (await create(app, { name: 'internal' })).json()
    const patch = (payload: Record<string, unknown>) =>
      app.app.inject({ method: 'PATCH', url: `${BASE}/${id}`, payload })
    expect((await patch({ url: 'https://evil.example.com/mcp' })).statusCode).toBe(400)
    expect((await patch({ headers: [{ name: 'x-api-key', value: 'k' }] })).statusCode).toBe(400)
    expect((await patch({ headers: [] })).statusCode).toBe(200)
  })
})

describe('the composed app', () => {
  let running: App | undefined
  afterEach(async () => {
    await running?.shutdown()
    running = undefined
  })

  it('mints from the metadata server for a target in the environment', async () => {
    const asked: string[] = []
    running = buildApp({
      prisma,
      config: loadConfig({
        ...process.env,
        API_KEY_PEPPER: 'p'.repeat(32),
        CP_MCP_GOOGLE_ID_TOKEN_TARGETS: JSON.stringify([
          { orgId: DEFAULT_ORG_ID, host: 'mcp.example.com', audience: 'client-1' }
        ])
      }),
      secretsProvider: new MemorySecretsProvider(),
      googleMetadataFetch: async (url) => {
        asked.push(new URL(String(url)).searchParams.get('audience')!)
        return new Response(TOKEN)
      }
    })
    const res = await running.http.inject({
      method: 'POST',
      url: BASE,
      payload: { name: 'composed', url: URL_OK, auth: 'google_id_token' }
    })
    expect(res.statusCode).toBe(201)
    expect(asked).toEqual(['client-1'])
  })
})
