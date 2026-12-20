// Which callers' webchat tokens say a person signed in interactively (organization-handbook.md §6.3), through the real human auth.
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import Fastify, { type FastifyInstance } from 'fastify'
import { exportJWK, generateKeyPair, SignJWT } from 'jose'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import {
  API_AHP_V1_FEATURE,
  WEBCHAT_MULTI_AGENT_FEATURE,
  WEBCHAT_SESSION_CONTINUATION_FEATURE
} from '@agentconnect.md/protocol'
import { AgentId, OrgId } from '../../domain/ids.js'
import { WebchatTokenService } from '../../registry/webchatToken.js'
import type { HttpDeps } from '../deps.js'
import { INTERNAL_INVOCATION_AUTH_HEADER, InternalInvocationAuth } from '../mcp/internal-invocation-auth.js'
import { humanAuthPlugin, type VerifyApiKey } from '../plugins/auth.js'
import { installZod } from '../plugins/zod.js'
import { webchatTokenRoutes } from './webchat-token.js'

const ORG = OrgId('org')
const USER = 'user-1'
const AGENT = AgentId('11111111-1111-4111-8111-111111111111')
const CONVERSATION = '22222222-2222-4222-8222-222222222222'
const DAEMON = '33333333-3333-4333-8333-333333333333'
const SESSION = 'existing-session'

const AGENT_PATH = `/orgs/${ORG}/agents/${AGENT}/webchat/token`
const CONVERSATION_PATH = `/orgs/${ORG}/webchat/conversations/token`
const SESSION_PATH = `/orgs/${ORG}/sessions/${SESSION}/webchat/token`

let issuer: Server
let issuerUrl = ''
let signIn: () => Promise<string>
const apps: FastifyInstance[] = []

beforeAll(async () => {
  const { privateKey, publicKey } = await generateKeyPair('RS256')
  const jwk = { ...(await exportJWK(publicKey)), alg: 'RS256', kid: 'test', use: 'sig' }
  issuer = createServer((req, res) => {
    res.setHeader('content-type', 'application/json')
    res.end(
      JSON.stringify(req.url === '/jwks' ? { keys: [jwk] } : { issuer: issuerUrl, jwks_uri: `${issuerUrl}/jwks` })
    )
  })
  await new Promise<void>((resolve) => issuer.listen(0, '127.0.0.1', resolve))
  issuerUrl = `http://127.0.0.1:${(issuer.address() as AddressInfo).port}`
  signIn = () =>
    new SignJWT({})
      .setProtectedHeader({ alg: 'RS256', kid: 'test' })
      .setIssuer(issuerUrl)
      .setSubject('subject-1')
      .setIssuedAt()
      .setExpirationTime('10m')
      .sign(privateKey)
})
afterAll(() => new Promise<void>((resolve) => issuer.close(() => resolve())))
afterEach(async () => {
  for (const app of apps.splice(0)) await app.close()
})

const key =
  (scopes: string[]): VerifyApiKey =>
  async () => ({
    userId: USER,
    orgId: ORG,
    apiKeyId: 'key-1',
    scopes,
    permission: 'full',
    selection: { allAgents: true, agentIds: [] }
  })

async function fixture(opts: { signInConfigured?: boolean; verifyApiKey?: VerifyApiKey } = {}) {
  const app = Fastify()
  apps.push(app)
  installZod(app)
  const internal = new InternalInvocationAuth()
  await app.register(humanAuthPlugin, {
    DEFAULT_OWNER_ID: USER,
    ...(opts.signInConfigured === false ? {} : { OIDC_ISSUER: issuerUrl }),
    resolveUser: async () => ({ userId: USER }),
    verifyApiKey: opts.verifyApiKey ?? (async () => null),
    // Every OAuth key here belongs to an app device, so a device grant is not told apart by luck.
    appDeviceOf: async () => 'device-1',
    internalInvocationAuth: internal
  })
  app.addHook('onRequest', async (req) => {
    req.orgCtx = { orgId: ORG, role: 'owner', userId: USER } as never
  })
  const agent = { id: AGENT, orgId: ORG, visibility: 'org', sharedWith: [], daemonId: DAEMON, placementKind: 'daemon' }
  const tokens = new WebchatTokenService('test-pepper-at-least-32-characters-long')
  const features = [API_AHP_V1_FEATURE, WEBCHAT_SESSION_CONTINUATION_FEATURE, WEBCHAT_MULTI_AGENT_FEATURE]
  const deps = {
    config: { PUBLIC_RELAY_URL: 'https://relay.example.test', AHP_MODE: 'off', WEBCHAT_PROTOCOL: 'legacy' },
    clock: { now: Date.now },
    repos: {
      agent: { get: async (_org: string, id: string) => (id === AGENT ? agent : null) },
      agentApiEntry: { listForAgent: async () => [] },
      user: { getProfile: async () => null },
      session: {
        get: async () => ({
          id: SESSION,
          orgId: ORG,
          agentId: AGENT,
          platform: 'slack',
          daemonId: DAEMON,
          thread: 'thread',
          visibility: 'org',
          ownerIdentity: null,
          externalScopeId: null,
          contentPurgedAt: null
        }),
        getExternalScopes: async () => []
      },
      relay: { listAlive: async () => [{ features: [WEBCHAT_SESSION_CONTINUATION_FEATURE] }] },
      memberSet: { sharedStoreMemberIdsOf: async () => [] },
      webchatConversation: {
        create: async () => {},
        resumeBinding: async () => ({ primaryAgentId: AGENT, ownerUserId: USER, currentSessionIds: [null] }),
        participants: async () => [{ agentId: AGENT }],
        upsertSessionTargeted: async () => ({ conversationId: CONVERSATION })
      }
    },
    placementResolver: { dispatchDaemon: async () => DAEMON },
    daemonConns: { get: () => ({ state: 'READY', capabilities: { features } }) },
    webchatTokens: tokens
  } as unknown as HttpDeps
  await app.register(webchatTokenRoutes(deps), { prefix: '/orgs/:orgId' })
  const mint = async (url: string, payload: object, headers: Record<string, string>) => {
    const response = await app.inject({ method: 'POST', url, payload, headers })
    return {
      status: response.statusCode,
      claims: response.statusCode === 200 ? await tokens.verify(response.json().token) : null
    }
  }
  return { app, internal, tokens, mint }
}

describe('a webchat token says a person signed in interactively', () => {
  it.each([
    ['a conversation with one agent', AGENT_PATH, {}],
    ['a resumed conversation with one agent', AGENT_PATH, { conversationId: CONVERSATION }],
    ['a new conversation', CONVERSATION_PATH, { agentIds: [AGENT] }],
    ['a resumed conversation', CONVERSATION_PATH, { conversationId: CONVERSATION }]
  ])('for a member signed in to the console: %s', async (_name, url, payload) => {
    const f = await fixture()
    const { status, claims } = await f.mint(url, payload, { authorization: `Bearer ${await signIn()}` })
    expect(status).toBe(200)
    expect(claims).toMatchObject({ userId: USER, signedInPerson: true })
  })

  // The request asks for the claim each time: only the credential decides.
  const asked = { signedInPerson: true }

  it.each<[string, string[]]>([
    ['a full API key, a service account’s included', []],
    ['an OAuth token', ['mcp:read', 'mcp:write']],
    ['an app device’s grant', ['mcp:write']]
  ])('never for %s', async (_name, scopes) => {
    const f = await fixture({ verifyApiKey: key(scopes) })
    for (const url of [AGENT_PATH, CONVERSATION_PATH]) {
      const payload = { ...asked, ...(url === CONVERSATION_PATH ? { agentIds: [AGENT] } : {}) }
      const { status, claims } = await f.mint(url, payload, { authorization: 'Bearer opaque' })
      expect(status).toBe(200)
      expect(claims).toMatchObject({ userId: USER })
      expect(claims).not.toHaveProperty('signedInPerson')
    }
  })

  it('never for an agent’s delegated call', async () => {
    const f = await fixture()
    const context = {
      invocationId: 'i',
      grantId: 'g',
      conversationId: CONVERSATION,
      authorityGeneration: 1,
      agentId: AGENT,
      daemonId: DAEMON,
      orgId: ORG,
      userId: USER,
      startedAt: new Date(0),
      requestHash: '0'.repeat(64),
      method: 'tools/call'
    }
    const { status, claims } = await f.internal.run(context as never, async () =>
      f.mint(AGENT_PATH, asked, { [INTERNAL_INVOCATION_AUTH_HEADER]: f.internal.issue('POST', AGENT_PATH)! })
    )
    expect(status).toBe(200)
    expect(claims).toMatchObject({ userId: USER })
    expect(claims).not.toHaveProperty('signedInPerson')
  })

  it('never where sign-in is not configured, when every visitor is given the owner’s identity', async () => {
    const f = await fixture({ signInConfigured: false })
    const { status, claims } = await f.mint(AGENT_PATH, asked, {})
    expect(status).toBe(200)
    expect(claims).toMatchObject({ userId: USER })
    expect(claims).not.toHaveProperty('signedInPerson')
  })

  it('gives a visitor who is not signed in no token at all', async () => {
    const f = await fixture()
    expect(await f.mint(AGENT_PATH, asked, {})).toEqual({ status: 401, claims: null })
  })

  it('never for a token that continues a session, whose place may be a members’ channel', async () => {
    const f = await fixture()
    const { status, claims } = await f.mint(SESSION_PATH, asked, { authorization: `Bearer ${await signIn()}` })
    expect(status).toBe(200)
    expect(claims).toMatchObject({ userId: USER })
    expect(claims).not.toHaveProperty('signedInPerson')
  })
})
