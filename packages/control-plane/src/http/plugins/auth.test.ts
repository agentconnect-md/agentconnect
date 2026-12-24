import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import Fastify from 'fastify'
import { exportJWK, generateKeyPair, SignJWT } from 'jose'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { WebchatMcpGrantTokenCodec } from '../../registry/webchatMcpGrantToken.js'
import { INTERNAL_INVOCATION_AUTH_HEADER, InternalInvocationAuth } from '../mcp/internal-invocation-auth.js'
import type { InvocationContext } from '../mcp/remote-grant-authenticator.js'
import { z } from 'zod'
import { ErrorDto } from '../dto/index.js'
import { humanAuthPlugin, type EnsureIdentityFresh, type HumanAuthOptions, type VerifyApiKey } from './auth.js'
import { installZod } from './zod.js'

const CONTEXT: InvocationContext = {
  invocationId: '11111111-1111-4111-8111-111111111111',
  grantId: '22222222-2222-4222-8222-222222222222',
  conversationId: '33333333-3333-4333-8333-333333333333',
  authorityGeneration: 1,
  agentId: '44444444-4444-4444-8444-444444444444',
  daemonId: '55555555-5555-4555-8555-555555555555',
  orgId: 'org-1',
  userId: 'user-1',
  startedAt: new Date(0),
  requestHash: '0'.repeat(64),
  method: 'tools/call'
}

const apps: ReturnType<typeof Fastify>[] = []

async function appWithAuth(internal: InternalInvocationAuth, verifyApiKey: VerifyApiKey) {
  const app = Fastify({ logger: false })
  apps.push(app)
  await app.register(humanAuthPlugin, {
    DEFAULT_OWNER_ID: 'dev-owner',
    verifyApiKey,
    internalInvocationAuth: internal
  })
  app.get('/api/v1/probe', { preHandler: app.humanAuth }, async (req) => ({
    principal: req.principal,
    apiKeyOrgId: req.apiKeyOrgId,
    apiKeyScopes: req.apiKeyScopes,
    delegatedInvocation: req.delegatedInvocation
  }))
  await app.ready()
  return app
}

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()))
})

describe('humanAuthPlugin internal invocation seam', () => {
  it('authorizes an issued in-process nonce at the start of human auth and skips personal auth', async () => {
    const internal = new InternalInvocationAuth()
    const verifyApiKey = vi.fn<VerifyApiKey>(async () => {
      throw new Error('must not run')
    })
    const app = await appWithAuth(internal, verifyApiKey)

    const response = await internal.run(CONTEXT, async () => {
      const nonce = internal.issue('GET', '/api/v1/probe')!
      return app.inject({
        method: 'GET',
        url: '/api/v1/probe',
        headers: {
          authorization: 'Bearer copied-network-credential',
          [INTERNAL_INVOCATION_AUTH_HEADER]: nonce
        }
      })
    })

    expect(response.statusCode).toBe(200)
    expect(response.json()).toEqual({
      principal: { userId: CONTEXT.userId },
      apiKeyOrgId: CONTEXT.orgId,
      apiKeyScopes: ['mcp:read', 'mcp:write'],
      delegatedInvocation: {
        invocationId: CONTEXT.invocationId,
        grantId: CONTEXT.grantId,
        agentId: CONTEXT.agentId,
        conversationId: CONTEXT.conversationId
      }
    })
    expect(verifyApiKey).not.toHaveBeenCalled()
  })

  it('makes a copied internal header useless outside the issuing async-local run', async () => {
    const internal = new InternalInvocationAuth()
    const verifyApiKey = vi.fn<VerifyApiKey>(async () => null)
    const app = await appWithAuth(internal, verifyApiKey)
    let copied = ''
    await internal.run(CONTEXT, async () => {
      copied = internal.issue('GET', '/api/v1/probe')!
    })

    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/probe',
      headers: {
        authorization: 'Bearer copied-network-credential',
        [INTERNAL_INVOCATION_AUTH_HEADER]: copied
      }
    })

    expect(response.statusCode).toBe(401)
    expect(verifyApiKey).toHaveBeenCalledWith('copied-network-credential')
  })

  it('does not give unrelated inherited work authority without its own nonce', async () => {
    const internal = new InternalInvocationAuth()
    const verifyApiKey = vi.fn<VerifyApiKey>(async () => null)
    const app = await appWithAuth(internal, verifyApiKey)

    const response = await internal.run(CONTEXT, () =>
      app.inject({
        method: 'GET',
        url: '/api/v1/probe',
        headers: { authorization: 'Bearer unrelated-work' }
      })
    )

    expect(response.statusCode).toBe(401)
    expect(verifyApiKey).toHaveBeenCalledWith('unrelated-work')
  })

  it('never accepts a route assertion as general human authentication', async () => {
    const internal = new InternalInvocationAuth()
    const verifyApiKey = vi.fn<VerifyApiKey>(async () => null)
    const app = await appWithAuth(internal, verifyApiKey)
    const assertion = new WebchatMcpGrantTokenCodec('test-pepper-that-is-at-least-thirty-two-characters').mint()
      .plaintext

    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/probe',
      headers: { authorization: `Bearer ${assertion}` }
    })

    expect(response.statusCode).toBe(401)
    expect(verifyApiKey).toHaveBeenCalledWith(assertion)
  })
})

/** An app with the given plugin options and one probed route behind humanAuth. */
async function appWithOptions(options: Partial<HumanAuthOptions>) {
  const app = Fastify({ logger: false })
  apps.push(app)
  await app.register(humanAuthPlugin, { DEFAULT_OWNER_ID: 'dev-owner', ...options })
  app.get('/api/v1/probe', { preHandler: app.humanAuth }, async (req) => ({ principal: req.principal }))
  await app.ready()
  return app
}

describe('humanAuthPlugin identity warm trigger (api-key path)', () => {
  const acceptKey: VerifyApiKey = async () => ({
    userId: 'user-1',
    orgId: 'org-1',
    apiKeyId: 'key-1',
    scopes: [],
    permission: 'full',
    selection: { allAgents: false, agentIds: [] }
  })

  it('fires with the resolved principal after api-key auth (the trigger resolves the sub itself)', async () => {
    const warm = vi.fn<EnsureIdentityFresh>()
    const app = await appWithOptions({ verifyApiKey: acceptKey, ensureIdentityFresh: warm })

    const response = await app.inject({ method: 'GET', url: '/api/v1/probe', headers: { authorization: 'Bearer k3y' } })

    expect(response.statusCode).toBe(200)
    expect(warm).toHaveBeenCalledWith({ userId: 'user-1' })
  })

  it('does not fire when the api key is rejected', async () => {
    const warm = vi.fn<EnsureIdentityFresh>()
    const app = await appWithOptions({ verifyApiKey: async () => null, ensureIdentityFresh: warm })

    const response = await app.inject({ method: 'GET', url: '/api/v1/probe', headers: { authorization: 'Bearer bad' } })

    expect(response.statusCode).toBe(401)
    expect(warm).not.toHaveBeenCalled()
  })

  it('a throwing trigger never fails the request', async () => {
    const warm = vi.fn<EnsureIdentityFresh>(() => {
      throw new Error('warm exploded')
    })
    const app = await appWithOptions({ verifyApiKey: acceptKey, ensureIdentityFresh: warm })

    const response = await app.inject({ method: 'GET', url: '/api/v1/probe', headers: { authorization: 'Bearer k3y' } })

    expect(response.statusCode).toBe(200)
    expect(warm).toHaveBeenCalledTimes(1)
  })
})

describe('humanAuthPlugin interactiveOnly routes', () => {
  const fullKey: VerifyApiKey = async () => ({
    userId: 'user-1',
    orgId: 'org-1',
    apiKeyId: 'key-1',
    scopes: [],
    permission: 'full',
    selection: { allAgents: false, agentIds: [] }
  })

  async function appWithInteractiveRoute(internal: InternalInvocationAuth) {
    const app = Fastify({ logger: false })
    apps.push(app)
    await app.register(humanAuthPlugin, {
      DEFAULT_OWNER_ID: 'dev-owner',
      verifyApiKey: fullKey,
      internalInvocationAuth: internal
    })
    const reply = async (req: { principal?: unknown }) => ({ principal: req.principal })
    app.post('/api/v1/interactive', { preHandler: app.humanAuth, config: { interactiveOnly: true } }, reply)
    app.post('/api/v1/probe', { preHandler: app.humanAuth }, reply)
    await app.ready()
    return app
  }

  it('refuses a full API key with 403 but admits it on an unmarked route', async () => {
    const app = await appWithInteractiveRoute(new InternalInvocationAuth())
    const headers = { authorization: 'Bearer k3y' }

    const refused = await app.inject({ method: 'POST', url: '/api/v1/interactive', headers })
    expect(refused.statusCode).toBe(403)
    expect(refused.json()).toMatchObject({ message: 'interactive sign-in required' })
    expect((await app.inject({ method: 'POST', url: '/api/v1/probe', headers })).statusCode).toBe(200)
  })

  it('refuses a delegated invocation', async () => {
    const internal = new InternalInvocationAuth()
    const app = await appWithInteractiveRoute(internal)

    const response = await internal.run(CONTEXT, async () => {
      const nonce = internal.issue('POST', '/api/v1/interactive')!
      return app.inject({
        method: 'POST',
        url: '/api/v1/interactive',
        headers: { [INTERNAL_INVOCATION_AUTH_HEADER]: nonce }
      })
    })

    expect(response.statusCode).toBe(403)
  })

  it('admits a signed-in principal', async () => {
    const app = await appWithInteractiveRoute(new InternalInvocationAuth())

    const response = await app.inject({ method: 'POST', url: '/api/v1/interactive' })

    expect(response.statusCode).toBe(200)
    expect(response.json()).toEqual({ principal: { userId: 'dev-owner' } })
  })
})

describe('humanAuthPlugin interactiveOnly device form', () => {
  const oauthToken: VerifyApiKey = async (token) => ({
    userId: 'user-1',
    orgId: 'org-1',
    apiKeyId: token === 'personal' ? 'key-personal' : `key-${token}`,
    scopes: token === 'personal' ? [] : ['mcp:read'],
    permission: 'full',
    selection: { allAgents: false, agentIds: [] }
  })
  const devices = new Map([['key-phone', 'device-1']])

  async function appWithDeviceRoute(internal = new InternalInvocationAuth()) {
    const app = Fastify({ logger: false })
    apps.push(app)
    await app.register(humanAuthPlugin, {
      DEFAULT_OWNER_ID: 'dev-owner',
      verifyApiKey: oauthToken,
      appDeviceOf: async (apiKeyId) => devices.get(apiKeyId) ?? null,
      internalInvocationAuth: internal
    })
    const reply = async (req: { principal?: unknown; appDeviceId?: string }) => ({
      principal: req.principal,
      appDeviceId: req.appDeviceId ?? null
    })
    app.post('/api/v1/watch', { preHandler: app.humanAuth, config: { interactiveOnly: { appDevice: 'view' } } }, reply)
    app.post('/api/v1/interactive', { preHandler: app.humanAuth, config: { interactiveOnly: true } }, reply)
    await app.ready()
    return app
  }

  it('admits an app device grant and names the device, leaving the mode to the route', async () => {
    const app = await appWithDeviceRoute()

    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/watch',
      headers: { authorization: 'Bearer phone' }
    })

    expect(response.statusCode).toBe(200)
    expect(response.json()).toEqual({ principal: { userId: 'user-1' }, appDeviceId: 'device-1' })
  })

  it.each([
    ['a device on a plain interactiveOnly route', 'phone', '/api/v1/interactive?mode=view'],
    ['a personal key', 'personal', '/api/v1/watch?mode=view'],
    ['an OAuth token of no device', 'connector', '/api/v1/watch?mode=view']
  ])('refuses %s', async (_name, token, url) => {
    const app = await appWithDeviceRoute()

    const response = await app.inject({ method: 'POST', url, headers: { authorization: `Bearer ${token}` } })

    expect(response.statusCode).toBe(403)
    expect(response.json()).toMatchObject({ message: 'interactive sign-in required' })
  })

  it('refuses a delegated invocation', async () => {
    const internal = new InternalInvocationAuth()
    const app = await appWithDeviceRoute(internal)

    const response = await internal.run(CONTEXT, async () => {
      const nonce = internal.issue('POST', '/api/v1/watch?mode=view')!
      return app.inject({
        method: 'POST',
        url: '/api/v1/watch?mode=view',
        headers: { [INTERNAL_INVOCATION_AUTH_HEADER]: nonce }
      })
    })

    expect(response.statusCode).toBe(403)
  })

  it('admits a signed-in principal without a device', async () => {
    const app = await appWithDeviceRoute()

    const response = await app.inject({ method: 'POST', url: '/api/v1/watch' })

    expect(response.statusCode).toBe(200)
    expect(response.json()).toEqual({ principal: { userId: 'dev-owner' }, appDeviceId: null })
  })
})

describe('humanAuthPlugin identity warm trigger (oidc path)', () => {
  // A loopback OIDC issuer: discovery + JWKS, and a signer for bearers — the same
  // shape the OIDC integration tests use, without any database behind it.
  let oidcServer: Server
  let oidcIssuer = ''
  let mintBearer: (subject: string, claims?: Record<string, unknown>) => Promise<string>

  beforeAll(async () => {
    const { privateKey, publicKey } = await generateKeyPair('RS256')
    const jwk = { ...(await exportJWK(publicKey)), alg: 'RS256', kid: 'warm-test', use: 'sig' }
    oidcServer = createServer((req, res) => {
      res.setHeader('content-type', 'application/json')
      if (req.url === '/.well-known/openid-configuration') {
        res.end(JSON.stringify({ issuer: oidcIssuer, jwks_uri: `${oidcIssuer}/jwks` }))
        return
      }
      if (req.url === '/jwks') {
        res.end(JSON.stringify({ keys: [jwk] }))
        return
      }
      res.statusCode = 404
      res.end('{}')
    })
    await new Promise<void>((resolve, reject) => {
      oidcServer.once('error', reject)
      oidcServer.listen(0, '127.0.0.1', resolve)
    })
    const { port } = oidcServer.address() as AddressInfo
    oidcIssuer = `http://127.0.0.1:${port}`
    mintBearer = (subject, claims = {}) =>
      new SignJWT(claims)
        .setProtectedHeader({ alg: 'RS256', kid: 'warm-test' })
        .setIssuer(oidcIssuer)
        .setSubject(subject)
        .setIssuedAt()
        .setExpirationTime('10m')
        .sign(privateKey)
  })

  afterAll(
    () =>
      new Promise<void>((resolve, reject) => {
        oidcServer.close((err) => (err ? reject(err) : resolve()))
      })
  )

  it('fires with the local principal and the verified subject', async () => {
    const warm = vi.fn<EnsureIdentityFresh>()
    const app = await appWithOptions({
      OIDC_ISSUER: oidcIssuer,
      resolveUser: async ({ oidcSubject }) => ({ userId: `local-${oidcSubject}` }),
      ensureIdentityFresh: warm
    })

    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/probe',
      headers: { authorization: `Bearer ${await mintBearer('sub-42')}` }
    })

    expect(response.statusCode).toBe(200)
    expect(warm).toHaveBeenCalledWith({ userId: 'local-sub-42', oidcSubject: 'sub-42' })
  })

  it('does not vouch for an address its token says is unverified, in the bearer or in the id-token hint', async () => {
    const resolveUser = vi.fn(async ({ oidcSubject }: { oidcSubject: string }) => ({ userId: `local-${oidcSubject}` }))
    const app = await appWithOptions({ OIDC_ISSUER: oidcIssuer, resolveUser })
    const probe = (headers: Record<string, string>) => app.inject({ method: 'GET', url: '/api/v1/probe', headers })
    const email = 'dana@example.test'

    await probe({ authorization: `Bearer ${await mintBearer('sub-plain', { email })}` })
    await probe({ authorization: `Bearer ${await mintBearer('sub-unverified', { email, email_verified: false })}` })
    await probe({
      authorization: `Bearer ${await mintBearer('sub-hinted')}`,
      'x-ac-id-token': await mintBearer('sub-hinted', { email, email_verified: false })
    })
    expect(resolveUser.mock.calls.map(([input]) => input)).toMatchObject([
      { oidcSubject: 'sub-plain', email, emailVerified: true },
      { oidcSubject: 'sub-unverified', email, emailVerified: false },
      { oidcSubject: 'sub-hinted', email, emailVerified: false }
    ])
  })

  it('provisions a remembered subject again when it signs in through an SSO connector not yet seen for it', async () => {
    const resolveUser = vi.fn(async ({ oidcSubject }: { oidcSubject: string }) => ({ userId: `local-${oidcSubject}` }))
    const app = await appWithOptions({ OIDC_ISSUER: oidcIssuer, resolveUser })
    const probe = async (claims?: Record<string, unknown>) =>
      app.inject({
        method: 'GET',
        url: '/api/v1/probe',
        headers: { authorization: `Bearer ${await mintBearer('sub-sso', claims)}` }
      })

    await probe()
    await probe()
    await probe({ sso_connector_id: 'connector-a' })
    await probe({ sso_connector_id: 'connector-a' })
    // Another session of the same account without a connector does not provision again.
    await probe()
    expect(
      resolveUser.mock.calls.map(([input]) => (input as { ssoConnectorId?: string | null }).ssoConnectorId)
    ).toEqual([null, 'connector-a'])
  })

  it('surfaces the verified ADMIN role on the human principal', async () => {
    const app = await appWithOptions({ OIDC_ISSUER: oidcIssuer, resolveUser: async () => ({ userId: 'local-sub-42' }) })

    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/probe',
      headers: { authorization: `Bearer ${await mintBearer('sub-42', { roles: ['ADMIN'] })}` }
    })

    expect(response.statusCode).toBe(200)
    expect(response.json().principal).toEqual({ userId: 'local-sub-42', isAdmin: true })
  })

  it('a throwing trigger does not 401 a valid token', async () => {
    const warm = vi.fn<EnsureIdentityFresh>(() => {
      throw new Error('warm exploded')
    })
    const app = await appWithOptions({ OIDC_ISSUER: oidcIssuer, ensureIdentityFresh: warm })

    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/probe',
      headers: { authorization: `Bearer ${await mintBearer('sub-42')}` }
    })

    expect(response.statusCode).toBe(200)
    expect(warm).toHaveBeenCalledTimes(1)
  })

  it('refuses a subject with no linked sign-in identity before provisioning it, and remembers the refusal', async () => {
    const resolveUser = vi.fn(async () => ({ userId: 'local-bare' }))
    const admitSubject = vi.fn(async () => false)
    const app = await appWithOptions({ OIDC_ISSUER: oidcIssuer, admitSubject, resolveUser })
    const headers = { authorization: `Bearer ${await mintBearer('bare')}` }

    const response = await app.inject({ method: 'GET', url: '/api/v1/probe', headers })
    const again = await app.inject({ method: 'GET', url: '/api/v1/probe', headers })

    expect(response.statusCode).toBe(403)
    expect(response.json().code).toBe('SIGN_IN_IDENTITY_REQUIRED')
    expect(again.json().code).toBe('SIGN_IN_IDENTITY_REQUIRED')
    expect(admitSubject).toHaveBeenCalledTimes(1)
    expect(resolveUser).not.toHaveBeenCalled()
  })

  it('admits an account that holds only an address from a session that redeemed its link, and from no other', async () => {
    const resolveUser = vi.fn(async () => ({ userId: 'local-mail' }))
    const admitSubject = vi.fn(async () => ({ signInLink: 'Member@Example.test' }))
    const app = await appWithOptions({ OIDC_ISSUER: oidcIssuer, admitSubject, resolveUser })
    const probe = async (claims: Record<string, unknown>) =>
      app.inject({
        method: 'GET',
        url: '/api/v1/probe',
        headers: { authorization: `Bearer ${await mintBearer('mail-only', claims)}` }
      })

    // A session that signed in some other way reaches nothing, and provisions nothing.
    const other = await probe({})
    expect(other.statusCode).toBe(403)
    expect(other.json().code).toBe('SIGN_IN_LINK_REQUIRED')
    expect((await probe({ sign_in_link_email: 'someone-else@example.test' })).statusCode).toBe(403)
    expect(resolveUser).not.toHaveBeenCalled()

    // The session that redeemed the link is admitted, though the other was refused a moment ago.
    expect((await probe({ sign_in_link_email: 'member@example.test' })).statusCode).toBe(200)
    expect(resolveUser).toHaveBeenCalledTimes(1)

    // What that session provisioned does not carry over to the other.
    expect((await probe({})).statusCode).toBe(403)
    expect((await probe({ sign_in_link_email: 'member@example.test' })).statusCode).toBe(200)
    expect(resolveUser).toHaveBeenCalledTimes(1)
  })

  it('keeps the rule for a subject its memo no longer holds', async () => {
    const admitSubject = vi.fn(async (sub: string) => ({ signInLink: `${sub}@example.test` }))
    const app = await appWithOptions({ OIDC_ISSUER: oidcIssuer, admitSubject, maxLinkOnlySubjects: 1 })
    const probe = async (sub: string, claims: Record<string, unknown> = {}) =>
      app.inject({
        method: 'GET',
        url: '/api/v1/probe',
        headers: { authorization: `Bearer ${await mintBearer(sub, claims)}` }
      })
    expect((await probe('first', { sign_in_link_email: 'first@example.test' })).statusCode).toBe(200)
    // A second subject takes the one place in the memo.
    expect((await probe('second', { sign_in_link_email: 'second@example.test' })).statusCode).toBe(200)
    // The first is read again, and a session without its link is still refused.
    expect((await probe('first')).statusCode).toBe(403)
    expect(admitSubject).toHaveBeenCalledTimes(3)
  })

  it('holds a session that waited on another’s admission to the rule, though the memo dropped the subject meanwhile', async () => {
    let provision: (() => void) | undefined
    const resolveUser = vi.fn(async ({ oidcSubject }: { oidcSubject: string }) => {
      if (oidcSubject === 'waited') await new Promise<void>((resolve) => (provision = resolve))
      return { userId: `local-${oidcSubject}` }
    })
    const admitSubject = vi.fn(async (sub: string) => ({ signInLink: `${sub}@example.test` }))
    const app = await appWithOptions({ OIDC_ISSUER: oidcIssuer, admitSubject, resolveUser, maxLinkOnlySubjects: 1 })
    const probe = async (sub: string, claims: Record<string, unknown> = {}) =>
      app.inject({
        method: 'GET',
        url: '/api/v1/probe',
        headers: { authorization: `Bearer ${await mintBearer(sub, claims)}` }
      })
    // The session with the link is admitted and is being provisioned; one without it waits on the same result.
    const withLink = probe('waited', { sign_in_link_email: 'waited@example.test' })
    await vi.waitFor(() => expect(provision).toBeDefined())
    const without = probe('waited')
    await new Promise((resolve) => setTimeout(resolve, 20))
    // Another subject takes the one place in the memo before the provisioning ends.
    expect((await probe('other', { sign_in_link_email: 'other@example.test' })).statusCode).toBe(200)
    provision!()
    expect((await withLink).statusCode).toBe(200)
    expect((await without).statusCode).toBe(403)
  })

  it('admits both sessions apart when they arrive together at first sight', async () => {
    let release: (() => void) | undefined
    const admitSubject = vi.fn(async () => {
      await new Promise<void>((resolve) => (release = resolve))
      return { signInLink: 'member@example.test' }
    })
    const app = await appWithOptions({ OIDC_ISSUER: oidcIssuer, admitSubject })
    const probe = async (claims: Record<string, unknown>) =>
      app.inject({
        method: 'GET',
        url: '/api/v1/probe',
        headers: { authorization: `Bearer ${await mintBearer('mail-race', claims)}` }
      })
    // The session without the link is seen first, and the one with it waits on the same check.
    const without = probe({})
    await vi.waitFor(() => expect(release).toBeDefined())
    const first = release!
    const withLink = probe({ sign_in_link_email: 'member@example.test' })
    await new Promise((resolve) => setTimeout(resolve, 20))
    first()
    expect((await without).statusCode).toBe(403)
    await vi.waitFor(() => expect(admitSubject).toHaveBeenCalledTimes(2))
    release!()
    expect((await withLink).statusCode).toBe(200)
  })

  it('reads an account again after a while, so one that linked a sign-in identity is admitted by it', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      const admitSubject = vi
        .fn<(sub: string) => Promise<true | { signInLink: string }>>()
        .mockResolvedValueOnce({ signInLink: 'member@example.test' })
        .mockResolvedValue(true)
      const app = await appWithOptions({ OIDC_ISSUER: oidcIssuer, admitSubject })
      const headers = { authorization: `Bearer ${await mintBearer('mail-later')}` }
      expect((await app.inject({ method: 'GET', url: '/api/v1/probe', headers })).statusCode).toBe(403)
      expect((await app.inject({ method: 'GET', url: '/api/v1/probe', headers })).statusCode).toBe(403)
      expect(admitSubject).toHaveBeenCalledTimes(1)
      vi.setSystemTime(Date.now() + 61_000)
      expect((await app.inject({ method: 'GET', url: '/api/v1/probe', headers })).statusCode).toBe(200)
      expect(admitSubject).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('answers with the reason a refusal names, on the remembered refusal too', async () => {
    const refusal = { code: 'SSO_ADDRESS_REQUIRED', message: 'no address', details: { attributes: ['mail'] } }
    const admitSubject = vi.fn(async () => refusal)
    const app = await appWithOptions({ OIDC_ISSUER: oidcIssuer, admitSubject })
    const headers = { authorization: `Bearer ${await mintBearer('outside')}` }

    for (const response of [
      await app.inject({ method: 'GET', url: '/api/v1/probe', headers }),
      await app.inject({ method: 'GET', url: '/api/v1/probe', headers })
    ]) {
      expect(response.statusCode).toBe(403)
      expect(response.json()).toMatchObject(refusal)
    }
    expect(admitSubject).toHaveBeenCalledTimes(1)
  })

  it('keeps a refusal’s details on a route whose 403 is serialized through the error schema', async () => {
    const refusal = { code: 'SSO_ADDRESS_REQUIRED', message: 'no address', details: { attributes: ['mail'] } }
    const app = Fastify({ logger: false })
    apps.push(app)
    installZod(app)
    await app.register(humanAuthPlugin, {
      DEFAULT_OWNER_ID: 'dev-owner',
      OIDC_ISSUER: oidcIssuer,
      admitSubject: async () => refusal
    })
    app.get(
      '/api/v1/declared',
      { preHandler: app.humanAuth, schema: { response: { 200: z.object({ ok: z.boolean() }), 403: ErrorDto } } },
      async () => ({ ok: true })
    )
    await app.ready()

    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/declared',
      headers: { authorization: `Bearer ${await mintBearer('declared')}` }
    })
    expect(response.statusCode).toBe(403)
    expect(response.json()).toMatchObject(refusal)
  })

  it('answers 503 when the identity check fails and checks again on the next request', async () => {
    const admitSubject = vi
      .fn<(sub: string) => Promise<boolean>>()
      .mockRejectedValueOnce(new Error('logto down'))
      .mockResolvedValue(true)
    const app = await appWithOptions({ OIDC_ISSUER: oidcIssuer, admitSubject })
    const headers = { authorization: `Bearer ${await mintBearer('sub-42')}` }

    expect((await app.inject({ method: 'GET', url: '/api/v1/probe', headers })).statusCode).toBe(503)
    expect((await app.inject({ method: 'GET', url: '/api/v1/probe', headers })).statusCode).toBe(200)
    expect((await app.inject({ method: 'GET', url: '/api/v1/probe', headers })).statusCode).toBe(200)
    expect(admitSubject).toHaveBeenCalledTimes(2)
  })

  it('does not fire when the bearer is rejected', async () => {
    const warm = vi.fn<EnsureIdentityFresh>()
    const app = await appWithOptions({ OIDC_ISSUER: oidcIssuer, ensureIdentityFresh: warm })

    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/probe',
      headers: { authorization: 'Bearer not.a.jwt' }
    })

    expect(response.statusCode).toBe(401)
    expect(warm).not.toHaveBeenCalled()
  })
})
