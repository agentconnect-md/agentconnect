/** `auth: google_id_token`: the operator's target list decides who may register it, and the relay gets the bearer token. */
import { describe, it, expect, afterEach } from 'vitest'
import { prisma } from '../setup.db.js'
import { buildHttpApp, type HttpApp } from '../fakes/build-http.js'
import { SystemClock } from '../../src/domain/clock.js'
import { McpGoogleIdTokenService, withGoogleIdTokens } from '../../src/mcp-google/id-token.js'
import { replayMcpTo } from '../../src/orchestrator/mcpReplay.js'
import { PgMcpProviderRepo } from '../../src/persistence/repositories/mcp.repo.js'
import { buildApp, type App } from '../../src/app.js'
import { loadConfig } from '../../src/config/env.js'
import { MemorySecretsProvider } from '../../src/secrets/providers/memory.js'
import { DEFAULT_ORG_ID } from '../../prisma/seed.js'

const BASE = `/api/v1/orgs/${DEFAULT_ORG_ID}/mcp-providers`
const URL_OK = 'https://mcp.example.com/mcp'
const URL_B = 'https://other.example.com/mcp'
const EXP = Math.floor(Date.now() / 1000) + 3600
const tokenFor = (aud: string) => `h.${Buffer.from(JSON.stringify({ aud, exp: EXP })).toString('base64url')}.s`
const TOKEN = tokenFor('client-1')
const bearerFor = (aud: string) => [{ name: 'Authorization', value: `Bearer ${tokenFor(aud)}` }]
type Bound = { providerId?: string; upstreamUrl?: string; headers?: unknown }
const opened: HttpApp[] = []
afterEach(async () => {
  await Promise.all(opened.splice(0).map((a) => a.close()))
})

function makeApp() {
  const providers = new PgMcpProviderRepo(prisma)
  const failing = new Set<string>()
  const google = new McpGoogleIdTokenService({
    targets: [
      { orgId: DEFAULT_ORG_ID, host: 'mcp.example.com', audience: 'client-1' },
      { orgId: DEFAULT_ORG_ID, host: 'other.example.com', audience: 'client-2' }
    ],
    providers,
    pushBinding: async () => {},
    clock: new SystemClock(),
    fetch: async (url) => {
      const audience = new URL(String(url)).searchParams.get('audience')!
      if (failing.has(audience)) throw new Error('no metadata server')
      return new Response(tokenFor(audience))
    }
  })
  const app = buildHttpApp(prisma, undefined, undefined, undefined, {
    mcpGoogleIdTokens: google,
    mcpTokenResolver: withGoogleIdTokens({ resolve: async () => ({ ok: false, reason: 'not_connected' }) }, google)
  })
  opened.push(app)
  const bound: Bound[] = []
  const unbound: unknown[] = []
  const relay = {
    relayId: 'relay-google',
    send: (frame: string, body: unknown) => {
      if (frame === 'rc/mcp-assign') bound.push(body as Bound)
      if (frame === 'rc/mcp-unassign') unbound.push(body)
    },
    close: () => {}
  }
  app.relayReg.add(relay as never)
  return { app, bound, unbound, failing, google, relay }
}

const create = (app: HttpApp, payload: Record<string, unknown>) =>
  app.app.inject({ method: 'POST', url: BASE, payload: { auth: 'google_id_token', url: URL_OK, ...payload } })

describe('MCP providers with auth google_id_token', () => {
  it('lists the hosts, binds an allowed server with the bearer token, and keeps it on edit', async () => {
    const { app, bound } = makeApp()
    const hosts = await app.app.inject({ method: 'GET', url: `${BASE}/google-id-token` })
    expect(hosts.json()).toEqual({ hosts: ['mcp.example.com', 'other.example.com'] })

    const created = await create(app, { name: 'internal' })
    expect(created.statusCode).toBe(201)
    expect(created.json().auth).toBe('google_id_token')
    const bearer = bearerFor('client-1')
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

describe('a url change', () => {
  const rename = (app: HttpApp, id: string, url: string) =>
    app.app.inject({ method: 'PATCH', url: `${BASE}/${id}`, payload: { url } })
  const storedUrl = async (app: HttpApp, id: string) =>
    (await app.app.inject({ method: 'GET', url: `${BASE}/${id}` })).json().url

  it('binds the new server with its own token', async () => {
    const { app, bound } = makeApp()
    const { id } = (await create(app, { name: 'internal' })).json()
    expect((await rename(app, id, URL_B)).statusCode).toBe(200)
    expect(bound.at(-1)).toMatchObject({ upstreamUrl: URL_B, headers: bearerFor('client-2') })
  })

  it('is refused, and changes nothing, while the new server has no token', async () => {
    const { app, bound, failing } = makeApp()
    const { id } = (await create(app, { name: 'internal' })).json()
    failing.add('client-2')
    const before = bound.length
    expect((await rename(app, id, URL_B)).statusCode).toBe(503)
    expect(await storedUrl(app, id)).toBe(URL_OK)
    expect(bound).toHaveLength(before)

    expect((await create(app, { name: 'second', url: URL_B })).statusCode).toBe(503)
    const names = (await app.app.inject({ method: 'GET', url: BASE })).json().map((p: { name: string }) => p.name)
    expect(names).toEqual(['internal'])
  })

  it('drops the old binding when the new token is lost between the check and the push', async () => {
    const { app, bound, unbound } = makeApp()
    const { id } = (await create(app, { name: 'internal' })).json()
    const before = bound.length
    app.deps.mcpTokenResolver = { resolve: async () => ({ ok: false, reason: 'unreachable' }) }
    expect((await rename(app, id, URL_B)).statusCode).toBe(200)
    expect(bound).toHaveLength(before)
    expect(unbound).toEqual([{ providerId: id }])
  })

  it('that lands during a relay replay never pairs the old server with the new token', async () => {
    const { app, bound, relay } = makeApp()
    const { id } = (await create(app, { name: 'internal' })).json()
    const { mcpProvider, mcpProviderSecret, mcpGrant } = app.deps.repos
    await replayMcpTo(relay as never, {
      providers: mcpProvider,
      secrets: mcpProviderSecret,
      tokens: app.deps.mcpTokenResolver!,
      grants: {
        activeForProvider: async (...args: Parameters<typeof mcpGrant.activeForProvider>) => {
          expect((await rename(app, id, URL_B)).statusCode).toBe(200)
          return mcpGrant.activeForProvider(...args)
        }
      } as never
    })
    expect(bound.at(-1)).toMatchObject({ upstreamUrl: URL_OK, headers: bearerFor('client-1') })
  })
})

describe('a relay replay without a token', () => {
  it('lets the relay prune its old copy, and binds again once a sweep has a token', async () => {
    const { id } = (await create(makeApp().app, { name: 'internal' })).json()
    const { app, bound, failing, google, relay } = makeApp()
    const { mcpProvider: providers, mcpProviderSecret: secrets, mcpGrant: grants } = app.deps.repos
    const withheld: string[] = []
    const replay = () =>
      replayMcpTo(relay as never, { providers, secrets, grants, tokens: app.deps.mcpTokenResolver! }, (providerId) =>
        withheld.push(providerId)
      )
    failing.add('client-1')
    await replay()
    // A withheld provider keeps its old grant keys on the relay, even one revoked while the relay was away.
    expect({ bound, withheld }).toEqual({ bound: [], withheld: [] })

    failing.clear()
    await google.sweep()
    await replay()
    expect(bound.map((b) => b.providerId)).toEqual([id])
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
