import { randomUUID } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { prisma } from '../setup.db.js'
import { buildHttpApp, type HttpApp } from '../fakes/build-http.js'
import { FakeClock } from '../fakes/fake-clock.js'
import { LogtoApiError } from '../../src/github/logto-identity.js'
import { PgOrgDomainRepo } from '../../src/persistence/repositories/org-domain.repo.js'
import { PgOrgSsoConnectionRepo } from '../../src/persistence/repositories/org-sso-connection.repo.js'
import type { OrgSsoProtocol } from '../../src/persistence/ports.js'
import { OrgSsoAdmission } from '../../src/org-sso/admission.js'
import { ORG_SSO_TEST_TTL_MS, OrgSsoConnectionService } from '../../src/org-sso/connections.js'
import { OrgSsoDomainService } from '../../src/org-sso/domains.js'
import { OrgSsoIdpRejected, type OrgSsoAccount, type OrgSsoIdp } from '../../src/org-sso/idp.js'
import { ORG_SSO_LOOKUP_TTL_MS, OrgSsoSignInLookup } from '../../src/org-sso/lookup.js'
import { OrgSsoMembership } from '../../src/org-sso/membership.js'
import { OrganizationMemberSource } from '../../src/org-sso/member-source.js'
import { DEFAULT_ORG_ID, DEFAULT_OWNER_ID } from '../../prisma/seed.js'
import { orgFeatures, settleOrgSso } from '../../src/registry/orgFeatures.js'
import { PgUserRepo } from '../../src/persistence/repositories/user.repo.js'

const SSO = `/api/v1/orgs/${DEFAULT_ORG_ID}/sso`
const OWNER_SUBJECT = 'subject-owner'

interface Connector {
  name: string
  protocol: OrgSsoProtocol
  displayName: string
  config: Record<string, unknown> | null
  domains: string[]
}

/** The identity service in memory: connectors by id, and the accounts a sign-in would have produced. */
class FakeIdp implements OrgSsoIdp {
  readonly connectors = new Map<string, Connector>()
  readonly accounts = new Map<
    string,
    Omit<OrgSsoAccount, 'attributeNames' | 'addressAttributes'> & Partial<OrgSsoAccount>
  >()
  rejectWith: string | null = null
  down = false

  private up(): void {
    if (this.down) throw new LogtoApiError('logto unreachable', 0, true)
  }

  async ensureConnector(input: { connectorName: string; protocol: OrgSsoProtocol; displayName: string }) {
    this.up()
    for (const [id, connector] of this.connectors) {
      if (connector.name !== input.connectorName) continue
      if (connector.protocol === input.protocol) return id
      this.connectors.delete(id)
    }
    const id = `connector-${randomUUID().slice(0, 8)}`
    this.connectors.set(id, {
      name: input.connectorName,
      protocol: input.protocol,
      displayName: input.displayName,
      config: null,
      domains: []
    })
    return id
  }

  async connector(id: string) {
    this.up()
    const connector = this.connectors.get(id)
    return connector ? { config: connector.config ?? {} } : ('missing' as const)
  }

  async configure(id: string, input: { displayName: string; config: Record<string, unknown> }) {
    this.up()
    if (this.rejectWith) throw new OrgSsoIdpRejected(this.rejectWith)
    const connector = this.connectors.get(id)
    if (!connector) return 'missing' as const
    Object.assign(connector, input)
    return 'ok' as const
  }

  async setDomains(id: string, domains: readonly string[]) {
    this.up()
    const connector = this.connectors.get(id)
    if (!connector) return 'missing' as const
    connector.domains = [...domains]
    return 'ok' as const
  }

  async deleteConnector(id: string) {
    this.up()
    this.connectors.delete(id)
  }

  async account(subject: string) {
    this.up()
    const account = this.accounts.get(subject)
    return account ? { attributeNames: {}, addressAttributes: {}, ...account } : null
  }

  async deleteAccount(subject: string) {
    this.up()
    this.accounts.delete(subject)
  }

  only(): Connector & { id: string } {
    const [entry, ...rest] = [...this.connectors]
    if (!entry || rest.length > 0) throw new Error(`expected one connector, found ${this.connectors.size}`)
    return { id: entry[0], ...entry[1] }
  }
}

interface ConnectionBody {
  id: string
  protocol: OrgSsoProtocol
  status: 'draft' | 'tested' | 'active'
  tested: boolean
  serviceProvider: Record<string, string>
  settings: Record<string, unknown> | null
  needsConfiguration: boolean
}

const OIDC = {
  protocol: 'oidc',
  issuer: 'https://idp.example.test',
  clientId: 'client-1',
  clientSecret: 'secret-1'
}

let running: HttpApp | undefined
let clock: FakeClock
let idp: FakeIdp
let domains: OrgSsoDomainService
let connections: OrgSsoConnectionService
let admission: OrgSsoAdmission
let lookup: OrgSsoSignInLookup
let membership: OrgSsoMembership
let dns: Map<string, string[]>

beforeEach(async () => {
  clock = new FakeClock(Date.now())
  dns = new Map()
  idp = new FakeIdp()
  domains = new OrgSsoDomainService(new PgOrgDomainRepo(prisma), async (name) => dns.get(name) ?? [], clock)
  const repo = new PgOrgSsoConnectionRepo(prisma)
  connections = new OrgSsoConnectionService({
    connections: repo,
    domains,
    idp,
    clock,
    idpOrigin: 'https://auth.example.test'
  })
  admission = new OrgSsoAdmission({ connections: repo, domains, idp })
  lookup = new OrgSsoSignInLookup({ connections: repo, clock })
  membership = new OrgSsoMembership({ connections: repo, source: new OrganizationMemberSource(domains), idp, clock })
  await prisma.user.update({ where: { id: DEFAULT_OWNER_ID }, data: { oidcSubject: OWNER_SUBJECT } })
})

afterEach(async () => {
  await running?.close()
  running = undefined
})

function start(): HttpApp['app'] {
  running = buildHttpApp(prisma, undefined, undefined, undefined, {
    orgSsoDomains: domains,
    orgSsoConnections: connections,
    orgSsoLookup: lookup,
    orgSsoMembership: membership
  })
  return running.app
}

const post = (app: HttpApp['app'], url: string, payload?: object) =>
  app.inject({ method: 'POST', url, ...(payload ? { payload } : {}) })
const save = (app: HttpApp['app'], payload: object = OIDC) =>
  app.inject({ method: 'PUT', url: `${SSO}/connection`, payload })
const connectionOf = async (app: HttpApp['app']) =>
  ((await app.inject({ method: 'GET', url: SSO })).json() as { connection: ConnectionBody | null }).connection

/** Claim a domain, publish its record and verify it; returns the domain's id. */
async function verifiedDomain(app: HttpApp['app'], domain: string): Promise<string> {
  const body = (await post(app, `${SSO}/domains`, { domain })).json() as {
    id: string
    record: { name: string; value: string }
  }
  dns.set(body.record.name, [body.record.value])
  expect((await post(app, `${SSO}/domains/${body.id}/verify`)).json()).toMatchObject({ check: 'ok' })
  return body.id
}

/** Run a test sign-in that lands on `subject`, an account holding an identity on the organization's connector. */
async function passTest(app: HttpApp['app'], subject = OWNER_SUBJECT, email = 'owner@example.test') {
  clock.advance(1000)
  const test = (await post(app, `${SSO}/connection/test`)).json() as { nonce: string; connectorId: string }
  idp.accounts.set(subject, { primaryEmail: email, connectorIds: [test.connectorId] })
  const res = await post(app, '/api/v1/sso/test-result', { nonce: test.nonce })
  expect(res.json()).toEqual({ tested: true })
}

async function member(role: 'viewer' | 'collaborator') {
  const repo = new PgUserRepo(prisma)
  const email = `${role}@acme.example`
  const { userId } = await repo.provisionOidcUser({ oidcSubject: `subject-${role}`, email, emailVerified: true })
  await repo.addMemberByEmail(DEFAULT_ORG_ID, email, role)
  return userId
}

function startAs(userId: string): HttpApp['app'] {
  const other = buildHttpApp(prisma, { DEFAULT_OWNER_ID: userId }, undefined, undefined, {
    orgSsoDomains: domains,
    orgSsoConnections: connections
  })
  extra.push(other)
  return other.app
}

const extra: HttpApp[] = []
afterEach(async () => {
  for (const app of extra.splice(0)) await app.close()
})

const prepare = (app: HttpApp['app'], protocol: OrgSsoProtocol) =>
  post(app, `${SSO}/connection/service-provider`, { protocol })

describe('organization SSO settings for the console card', () => {
  it('reads the saved settings back for an owner without the secret', async () => {
    const app = start()
    await save(app, { ...OIDC, scope: 'openid email' })
    const res = await app.inject({ method: 'GET', url: SSO })
    expect(res.body).not.toContain('secret-1')
    expect((res.json() as { connection: object }).connection).toMatchObject({
      needsConfiguration: false,
      settings: { issuer: OIDC.issuer, clientId: 'client-1', scope: 'openid email', hasClientSecret: true }
    })
  })

  it('reads SAML settings with missing fields as null', async () => {
    const app = start()
    await save(app, { protocol: 'saml', metadataUrl: 'https://idp.example.test/metadata' })
    expect((await connectionOf(app))?.settings).toEqual({
      metadataUrl: 'https://idp.example.test/metadata',
      metadata: null,
      attributeMapping: {}
    })
  })

  it('reports a connector gone from the identity service as needing configuration', async () => {
    const app = start()
    await save(app)
    idp.connectors.clear()
    expect(await connectionOf(app)).toMatchObject({ needsConfiguration: true, settings: null })
  })

  it('reads an unconfigured connector as empty settings', async () => {
    const app = start()
    await save(app)
    for (const connector of idp.connectors.values()) connector.config = {}
    expect(await connectionOf(app)).toMatchObject({
      needsConfiguration: false,
      settings: { issuer: '', clientId: '', scope: '', hasClientSecret: false }
    })
  })

  it('gives other members the verified domains and the connection without its settings', async () => {
    const app = start()
    await verifiedDomain(app, 'acme.example')
    await post(app, `${SSO}/domains`, { domain: 'pending.acme.example' })
    await save(app)
    for (const role of ['collaborator', 'viewer'] as const) {
      const other = startAs(await member(role))
      idp.down = true
      const res = await other.inject({ method: 'GET', url: SSO })
      idp.down = false
      expect(res.statusCode).toBe(200)
      const body = res.json() as { domains: { domain: string }[]; connection: ConnectionBody }
      expect(body.domains.map((domain) => domain.domain)).toEqual(['acme.example'])
      expect(body.connection).toMatchObject({ protocol: 'oidc', settings: null, needsConfiguration: false })
      expect((await save(other)).statusCode).toBe(403)
      expect((await prepare(other, 'oidc')).statusCode).toBe(403)
    }
  })

  it('returns the service-provider values before the first save, and the same ones after it', async () => {
    const app = start()
    const before = await prepare(app, 'oidc')
    expect(before.statusCode).toBe(200)
    const { serviceProvider } = before.json() as { serviceProvider: { redirectUri: string } }
    expect(serviceProvider.redirectUri).toBe(`https://auth.example.test/callback/${idp.only().id}`)
    expect(await connectionOf(app)).toBeNull()
    expect((await save(app)).json()).toMatchObject({ serviceProvider })
    expect((await prepare(app, 'oidc')).json()).toEqual({ serviceProvider })
    expect(idp.connectors.size).toBe(1)
  })

  it('refuses the other protocol while a connection exists and keeps its connector', async () => {
    const app = start()
    await save(app)
    const kept = idp.only().id
    const res = await prepare(app, 'saml')
    expect(res.statusCode).toBe(409)
    expect(res.json()).toMatchObject({ code: 'SSO_PROTOCOL_MISMATCH' })
    expect(idp.only().id).toBe(kept)
  })

  it('creates a fresh connector for a connection whose connector is gone, which the next save adopts', async () => {
    const app = start()
    await save(app)
    idp.connectors.clear()
    const { serviceProvider } = (await prepare(app, 'oidc')).json() as { serviceProvider: object }
    expect((await save(app)).json()).toMatchObject({ serviceProvider })
  })

  it('keeps the stored secret for a save that leaves it out with the same issuer', async () => {
    const app = start()
    await save(app)
    const { clientSecret: _omit, ...withoutSecret } = OIDC
    const res = await save(app, { ...withoutSecret, clientId: 'client-2' })
    expect(res.statusCode).toBe(200)
    expect(idp.only().config).toMatchObject({ clientId: 'client-2', clientSecret: 'secret-1' })
  })

  it('requires the secret when the issuer changed, without a connection, or when the connector is gone', async () => {
    const app = start()
    const { clientSecret: _omit, ...withoutSecret } = OIDC
    const refused = async (payload: object) => {
      const res = await save(app, payload)
      expect(res.statusCode).toBe(400)
      expect(res.json()).toMatchObject({ code: 'SSO_CLIENT_SECRET_REQUIRED', message: 'enter the client secret' })
    }
    await refused(withoutSecret)
    expect(idp.connectors.size).toBe(0)
    await save(app)
    await refused({ ...withoutSecret, issuer: 'https://other.example.test' })
    expect(idp.only().config).toMatchObject({ issuer: OIDC.issuer, clientSecret: 'secret-1' })
    idp.connectors.clear()
    await refused(withoutSecret)
    expect(idp.connectors.size).toBe(0)
  })

  it('saves a given secret as before, also over a stored one', async () => {
    const app = start()
    await save(app)
    expect((await save(app, { ...OIDC, clientSecret: 'secret-2' })).statusCode).toBe(200)
    expect(idp.only().config).toMatchObject({ clientSecret: 'secret-2' })
  })
})

describe('organization SSO connection', () => {
  it('exists only where the deployment can manage connections', async () => {
    running = buildHttpApp(prisma, undefined, undefined, undefined, { orgSsoDomains: domains })
    expect((await save(running.app)).statusCode).toBe(404)
    expect((await post(running.app, '/api/v1/sso/test-result', { nonce: 'n' })).statusCode).toBe(404)
    expect((await post(running.app, '/api/v1/sign-in/lookup', { email: 'a@example.test' })).statusCode).toBe(404)
    expect(await connectionOf(running.app)).toBeNull()
  })

  it('saves the settings as a draft and returns the values for the identity provider', async () => {
    const app = start()
    const res = await save(app)
    expect(res.statusCode).toBe(200)
    const connector = idp.only()
    expect(connector).toMatchObject({
      name: `org-${DEFAULT_ORG_ID}`,
      protocol: 'oidc',
      displayName: 'SSO',
      domains: [],
      config: {
        issuer: 'https://idp.example.test',
        clientId: 'client-1',
        clientSecret: 'secret-1',
        // The verified domains bound the address, so the provider's own "verified" mark is not asked for.
        trustUnverifiedEmail: true
      }
    })
    expect(res.json()).toMatchObject({
      protocol: 'oidc',
      status: 'draft',
      tested: false,
      serviceProvider: { redirectUri: `https://auth.example.test/callback/${connector.id}` }
    })
    expect(res.json()).toMatchObject({ settings: null, needsConfiguration: false })
    expect(await connectionOf(app)).toEqual({
      ...res.json(),
      settings: expect.objectContaining({ hasClientSecret: true })
    })
    // The secret is forwarded, never kept.
    expect(JSON.stringify(await prisma.orgSsoConnection.findMany())).not.toContain('secret-1')
  })

  it('reports the identity service’s refusal and its absence apart', async () => {
    const app = start()
    idp.rejectWith = 'issuer discovery failed'
    const rejected = await save(app)
    expect(rejected.statusCode).toBe(400)
    expect(rejected.json()).toMatchObject({ code: 'SSO_CONNECTION_REJECTED' })
    expect((rejected.json() as { message: string }).message).toContain('issuer discovery failed')

    idp.rejectWith = null
    idp.down = true
    expect((await save(app)).statusCode).toBe(503)

    const saml = { protocol: 'saml' }
    expect((await save(app, saml)).statusCode).toBe(400)
    expect((await save(app, { ...saml, metadataUrl: 'https://idp.example.test/m', metadata: '<x/>' })).statusCode).toBe(
      400
    )
  })

  it('keeps the protocol while the connection exists, and takes another one after a removal', async () => {
    const app = start()
    await save(app)
    const first = idp.only().id
    const saml = { protocol: 'saml', metadataUrl: 'https://idp.example.test/m' }
    const refused = await save(app, saml)
    expect(refused.statusCode).toBe(409)
    expect(refused.json()).toMatchObject({ code: 'SSO_PROTOCOL_MISMATCH' })
    expect(idp.only()).toMatchObject({ id: first, protocol: 'oidc' })

    expect((await app.inject({ method: 'DELETE', url: `${SSO}/connection` })).statusCode).toBe(204)
    const res = await save(app, saml)
    const second = idp.only()
    expect(second.id).not.toBe(first)
    expect(res.json()).toMatchObject({
      protocol: 'saml',
      status: 'draft',
      serviceProvider: {
        assertionConsumerServiceUrl: `https://auth.example.test/api/authn/single-sign-on/saml/${second.id}`,
        entityId: `https://auth.example.test/enterprise-sso/${second.id}`
      }
    })
  })

  it('tests a sign-in inside a window that binds the verified domains and unbinds them after', async () => {
    const app = start()
    await save(app)
    const refused = await post(app, `${SSO}/connection/test`)
    expect(refused.statusCode).toBe(409)
    expect(refused.json()).toMatchObject({ code: 'SSO_DOMAIN_REQUIRED' })

    await verifiedDomain(app, 'example.test')
    expect(idp.only().domains).toEqual([])
    const test = (await post(app, `${SSO}/connection/test`)).json() as { nonce: string; connectorId: string }
    expect(test.connectorId).toBe(idp.only().id)
    expect(idp.only().domains).toEqual(['example.test'])

    // The account that landed holds no identity on this connector: not a proof, and the window stays open.
    idp.accounts.set(OWNER_SUBJECT, { primaryEmail: 'owner@example.test', connectorIds: [] })
    expect((await post(app, '/api/v1/sso/test-result', { nonce: test.nonce })).json()).toEqual({ tested: false })
    expect((await post(app, '/api/v1/sso/test-result', { nonce: 'not-the-nonce' })).json()).toEqual({ tested: false })
    expect(idp.only().domains).toEqual(['example.test'])

    idp.accounts.set(OWNER_SUBJECT, { primaryEmail: 'owner@example.test', connectorIds: [test.connectorId] })
    clock.advance(1000)
    expect((await post(app, '/api/v1/sso/test-result', { nonce: test.nonce })).json()).toEqual({ tested: true })
    expect(idp.only().domains).toEqual([])
    expect(await connectionOf(app)).toMatchObject({ status: 'tested', tested: true })
    // One nonce proves one test.
    expect((await post(app, '/api/v1/sso/test-result', { nonce: test.nonce })).json()).toEqual({ tested: false })
  })

  it('closes a test window that ran out and stops accepting its nonce', async () => {
    const app = start()
    await save(app)
    await verifiedDomain(app, 'example.test')
    const test = (await post(app, `${SSO}/connection/test`)).json() as { nonce: string; connectorId: string }
    idp.accounts.set(OWNER_SUBJECT, { primaryEmail: 'owner@example.test', connectorIds: [test.connectorId] })

    await connections.sweep()
    expect(idp.only().domains).toEqual(['example.test'])

    clock.advance(ORG_SSO_TEST_TTL_MS)
    expect((await post(app, '/api/v1/sso/test-result', { nonce: test.nonce })).json()).toEqual({ tested: false })
    await connections.sweep()
    expect(idp.only().domains).toEqual([])
    expect(await connectionOf(app)).toMatchObject({ status: 'draft', tested: false })
  })

  it('does not let a test vouch for settings saved after it began', async () => {
    const app = start()
    await save(app)
    await verifiedDomain(app, 'example.test')
    const test = (await post(app, `${SSO}/connection/test`)).json() as { nonce: string; connectorId: string }
    idp.accounts.set(OWNER_SUBJECT, { primaryEmail: 'owner@example.test', connectorIds: [test.connectorId] })

    await save(app, { ...OIDC, clientSecret: 'secret-2' })
    expect(idp.only().domains).toEqual([])
    expect((await post(app, '/api/v1/sso/test-result', { nonce: test.nonce })).json()).toEqual({ tested: false })
    expect(await connectionOf(app)).toMatchObject({ status: 'draft' })
  })

  it('unbinds a test window’s domains when a save inside it is refused', async () => {
    const app = start()
    await save(app)
    await verifiedDomain(app, 'example.test')
    const test = (await post(app, `${SSO}/connection/test`)).json() as { nonce: string; connectorId: string }
    idp.accounts.set(OWNER_SUBJECT, { primaryEmail: 'owner@example.test', connectorIds: [test.connectorId] })

    idp.rejectWith = 'issuer discovery failed'
    expect((await save(app, { ...OIDC, issuer: 'https://wrong.example.test' })).statusCode).toBe(400)
    // The refusal left the unbinding undone; the window is ended on the row, so the background pass finishes it.
    expect(idp.only().domains).toEqual(['example.test'])
    expect((await post(app, '/api/v1/sso/test-result', { nonce: test.nonce })).json()).toEqual({ tested: false })
    await connections.sweep()
    expect(idp.only().domains).toEqual([])
    expect(await prisma.orgSsoConnection.findFirst()).toMatchObject({ testNonceHash: null, testExpiresAt: null })
  })

  it('ends an open test window when the connection is deactivated', async () => {
    const app = start()
    await save(app)
    await verifiedDomain(app, 'example.test')
    const test = (await post(app, `${SSO}/connection/test`)).json() as { nonce: string; connectorId: string }
    idp.accounts.set(OWNER_SUBJECT, { primaryEmail: 'owner@example.test', connectorIds: [test.connectorId] })
    expect(idp.only().domains).toEqual(['example.test'])

    const off = await post(app, `/api/v1/admin/orgs/${DEFAULT_ORG_ID}/sso/connection/deactivate`)
    expect(off.statusCode).toBe(200)
    expect(idp.only().domains).toEqual([])
    expect((await post(app, '/api/v1/sso/test-result', { nonce: test.nonce })).json()).toEqual({ tested: false })
    expect(await prisma.orgSsoConnection.findFirst()).toMatchObject({ testNonceHash: null, testExpiresAt: null })

    // The same holds while active: deactivating during a re-test lifts the restriction at once.
    clock.advance(1000)
    await passTest(app)
    await post(app, `${SSO}/connection/activate`)
    await post(app, `${SSO}/connection/test`)
    expect((await post(app, `${SSO}/connection/deactivate`)).json()).toMatchObject({ status: 'tested' })
    expect(idp.only().domains).toEqual([])
  })

  it('withdraws for a plan without single sign-on, stopping domain joins first and keeping the row active until the identity service unbinds', async () => {
    const app = start()
    await verifiedDomain(app, 'example.test')
    await save(app)
    await passTest(app)
    expect((await post(app, `${SSO}/connection/activate`)).statusCode).toBe(200)
    const toDomain = await app.inject({
      method: 'PUT',
      url: `${SSO}/member-source`,
      payload: { memberSource: 'domain' }
    })
    expect(toDomain.statusCode).toBe(200)
    const repo = new PgOrgDomainRepo(prisma)
    expect(await repo.listOrgsUsingSso()).toEqual([DEFAULT_ORG_ID])
    const settle = {
      features: orgFeatures({ features: async () => [] }),
      bots: { listForOrg: async () => [] },
      syncBot: async () => undefined,
      ssoDomains: domains,
      ssoConnections: connections
    }

    idp.down = true
    await expect(settleOrgSso(settle, DEFAULT_ORG_ID)).rejects.toThrow()
    expect(await repo.memberSource(DEFAULT_ORG_ID)).toBe('invite')
    expect((await prisma.orgSsoConnection.findFirst())?.activatedAt).not.toBeNull()
    expect(idp.only().domains).toEqual(['example.test'])
    // Still active, so the hourly pass selects it again.
    expect(await repo.listOrgsUsingSso()).toEqual([DEFAULT_ORG_ID])

    idp.down = false
    await settleOrgSso(settle, DEFAULT_ORG_ID)
    expect(idp.only().domains).toEqual([])
    expect(await prisma.orgSsoConnection.findFirst()).toMatchObject({ activatedAt: null, enforcedAt: null })
    expect(await repo.listOrgsUsingSso()).toEqual([])
    // The settings and the verified domain stay for an owner whose plan includes it again.
    expect(idp.only().config).not.toBeNull()
    expect(await prisma.orgDomain.count({ where: { verifiedAt: { not: null } } })).toBe(1)
    const audit = await prisma.auditEvent.findMany({
      where: { kind: 'org_sso_change' },
      orderBy: { id: 'desc' },
      take: 2
    })
    expect(audit.map((event) => event.actorUserId)).toEqual([null, null])
  })

  it('activates only a tested connection whose domains still resolve, and binds them', async () => {
    const app = start()
    await save(app)
    await verifiedDomain(app, 'example.test')

    const untested = await post(app, `${SSO}/connection/activate`)
    expect(untested.statusCode).toBe(409)
    expect(untested.json()).toMatchObject({ code: 'SSO_CONNECTION_UNTESTED' })

    await passTest(app)
    const record = [...dns.keys()][0]!
    const value = dns.get(record)!
    dns.delete(record)
    const stale = await post(app, `${SSO}/connection/activate`)
    expect(stale.statusCode).toBe(409)
    expect(stale.json()).toMatchObject({ code: 'SSO_DOMAIN_CHECK_FAILED' })
    expect(idp.only().domains).toEqual([])

    dns.set(record, value)
    const active = await post(app, `${SSO}/connection/activate`)
    expect(active.statusCode).toBe(200)
    expect(active.json()).toMatchObject({ status: 'active', tested: true })
    expect(idp.only().domains).toEqual(['example.test'])

    // A domain verified while the connection is active is bound when it is verified.
    await verifiedDomain(app, 'second.example.test')
    expect(idp.only().domains).toEqual(['example.test', 'second.example.test'])
  })

  it('keeps an active connection active when its settings change, and shows it untested', async () => {
    const app = start()
    await save(app)
    await verifiedDomain(app, 'example.test')
    await passTest(app)
    await post(app, `${SSO}/connection/activate`)

    clock.advance(1000)
    const changed = await save(app, { ...OIDC, clientSecret: 'secret-2' })
    expect(changed.json()).toMatchObject({ status: 'active', tested: false })
    expect(idp.only()).toMatchObject({ domains: ['example.test'], config: { clientSecret: 'secret-2' } })

    // A test on an active connection leaves the domains bound.
    clock.advance(1000)
    await passTest(app)
    expect(idp.only().domains).toEqual(['example.test'])
    expect(await connectionOf(app)).toMatchObject({ status: 'active', tested: true })

    const off = await post(app, `${SSO}/connection/deactivate`)
    expect(off.json()).toMatchObject({ status: 'tested' })
    expect(idp.only().domains).toEqual([])
  })

  it('keeps a verified domain while a connection exists, and frees it once the connection is removed', async () => {
    const app = start()
    const domainId = await verifiedDomain(app, 'example.test')
    const pending = (await post(app, `${SSO}/domains`, { domain: 'pending.example.test' })).json() as { id: string }
    await save(app)

    const kept = await app.inject({ method: 'DELETE', url: `${SSO}/domains/${domainId}` })
    expect(kept.statusCode).toBe(409)
    expect(kept.json()).toMatchObject({ code: 'SSO_DOMAIN_IN_USE' })
    expect((await app.inject({ method: 'DELETE', url: `${SSO}/domains/${pending.id}` })).statusCode).toBe(204)

    expect((await app.inject({ method: 'DELETE', url: `${SSO}/connection` })).statusCode).toBe(204)
    expect(idp.connectors.size).toBe(0)
    expect(await connectionOf(app)).toBeNull()
    expect((await app.inject({ method: 'DELETE', url: `${SSO}/connection` })).statusCode).toBe(404)
    expect((await app.inject({ method: 'DELETE', url: `${SSO}/domains/${domainId}` })).statusCode).toBe(204)
  })

  it('routes an address to its organization’s connector only while the connection is active', async () => {
    const app = start()
    const find = async (email: string) =>
      ((await post(app, '/api/v1/sign-in/lookup', { email })).json() as { connector: unknown }).connector
    await save(app)
    await verifiedDomain(app, 'example.test')
    await passTest(app)
    expect(await find('person@example.test')).toBeNull()

    await post(app, `${SSO}/connection/activate`)
    // The answer comes from a snapshot, so it trails the activation by at most the snapshot's lifetime.
    expect(await find('person@example.test')).toBeNull()
    clock.advance(ORG_SSO_LOOKUP_TTL_MS)
    const connector = { connectorId: idp.only().id }
    expect(await find('person@example.test')).toEqual(connector)
    expect(await find(' Someone.Else@EXAMPLE.test ')).toEqual(connector)
    // By domain alone: a subdomain, another domain and a string that is no address all sign in the other ways.
    expect(await find('person@sub.example.test')).toBeNull()
    expect(await find('person@elsewhere.example.test')).toBeNull()
    expect(await find('example.test')).toBeNull()
    expect((await post(app, '/api/v1/sign-in/lookup', {})).statusCode).toBe(400)

    await post(app, `${SSO}/connection/deactivate`)
    clock.advance(ORG_SSO_LOOKUP_TTL_MS)
    expect(await find('person@example.test')).toBeNull()
  })

  it('gives a deployment administrator the two recovery paths', async () => {
    const app = start()
    await save(app)
    const domainId = await verifiedDomain(app, 'example.test')
    await passTest(app)
    await post(app, `${SSO}/connection/activate`)

    const off = await post(app, `/api/v1/admin/orgs/${DEFAULT_ORG_ID}/sso/connection/deactivate`)
    expect(off.statusCode).toBe(200)
    expect(off.json()).toMatchObject({ status: 'tested' })
    expect(idp.only().domains).toEqual([])
    expect((await post(app, '/api/v1/admin/orgs/no-such-org/sso/connection/deactivate')).statusCode).toBe(404)

    // Releasing a verified domain ends the identities established on its word: the connector goes with it.
    expect((await app.inject({ method: 'DELETE', url: `/api/v1/admin/sso/domains/${domainId}` })).statusCode).toBe(204)
    expect(idp.connectors.size).toBe(0)
    expect((await app.inject({ method: 'GET', url: SSO })).json()).toEqual({
      domains: [],
      memberSource: 'invite',
      connection: null,
      included: true
    })
    expect((await app.inject({ method: 'DELETE', url: `/api/v1/admin/sso/domains/${domainId}` })).statusCode).toBe(404)
  })

  it('audits each change with its actor', async () => {
    const app = start()
    await save(app)
    await verifiedDomain(app, 'example.test')
    await passTest(app)
    await post(app, `${SSO}/connection/activate`)
    await post(app, `${SSO}/connection/deactivate`)
    await app.inject({ method: 'DELETE', url: `${SSO}/connection` })

    const audit = await prisma.auditEvent.findMany({
      where: { orgId: DEFAULT_ORG_ID, kind: 'org_sso_change' },
      orderBy: { id: 'asc' }
    })
    expect(audit.map((event) => [event.actorUserId, (event.details as { action: string }).action])).toEqual([
      [DEFAULT_OWNER_ID, 'connection_created'],
      [DEFAULT_OWNER_ID, 'domain_added'],
      [DEFAULT_OWNER_ID, 'domain_verified'],
      [DEFAULT_OWNER_ID, 'connection_tested'],
      [DEFAULT_OWNER_ID, 'connection_activated'],
      [DEFAULT_OWNER_ID, 'connection_deactivated'],
      [DEFAULT_OWNER_ID, 'connection_removed']
    ])
  })
})

describe('organization SSO sign-in admission', () => {
  let connectorId: string

  beforeEach(async () => {
    const app = start()
    await save(app)
    await verifiedDomain(app, 'example.test')
    connectorId = idp.only().id
  })

  it('admits accounts the organization’s connection may speak for', async () => {
    idp.accounts.set('social-only', { primaryEmail: 'someone@elsewhere.example.test', connectorIds: [] })
    idp.accounts.set('in-domain', { primaryEmail: 'Person@Example.TEST', connectorIds: [connectorId] })
    idp.accounts.set('other-connector', { primaryEmail: 'x@elsewhere.example.test', connectorIds: ['deployment'] })
    idp.accounts.set('no-address-elsewhere', { primaryEmail: null, connectorIds: ['deployment'] })

    for (const subject of ['social-only', 'in-domain', 'other-connector', 'no-address-elsewhere', 'unknown']) {
      expect(await admission.admit(subject)).toBe(true)
    }
    expect(idp.accounts.size).toBe(4)
  })

  it('refuses an account the provider gave no address and removes it when it has nothing here', async () => {
    const long = 'x'.repeat(500)
    idp.accounts.set('no-address', {
      primaryEmail: null,
      connectorIds: [connectorId],
      attributeNames: { [connectorId]: ['mail', long, ...Array.from({ length: 100 }, (_, i) => `a${i}`)] }
    })
    const refused = await admission.admit('no-address')
    expect(refused).toMatchObject({ code: 'SSO_ADDRESS_REQUIRED' })
    // The names were read before the account was removed, and the list is bounded.
    const attributes = refused === true ? [] : refused.details.attributes
    expect(attributes.slice(0, 2)).toEqual(['mail', 'x'.repeat(200)])
    expect(attributes).toHaveLength(50)
    expect(idp.accounts.has('no-address')).toBe(false)

    const refusal = await prisma.auditEvent.findFirst({
      where: { orgId: DEFAULT_ORG_ID, kind: 'org_sso_change', details: { path: ['action'], equals: 'account_refused' } }
    })
    expect(refusal?.details).toMatchObject({ subject: 'no-address', removed: true })
  })

  it('names the attributes that carry an address in the verified domains', async () => {
    const claim = 'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/name'
    idp.accounts.set('misread', {
      primaryEmail: null,
      connectorIds: [connectorId],
      attributeNames: { [connectorId]: ['email', claim, 'personal'] },
      addressAttributes: {
        [connectorId]: [
          { name: claim, domain: 'example.test' },
          { name: 'personal', domain: 'elsewhere.example.test' }
        ]
      }
    })
    const refused = await admission.admit('misread')
    expect(refused === true ? null : refused.details).toEqual({
      attributes: ['email', claim, 'personal'],
      addressAttributes: [claim]
    })
  })

  it('refuses an account outside the verified domains and removes it when it has nothing here', async () => {
    idp.accounts.set('outside', { primaryEmail: 'victim@elsewhere.example.test', connectorIds: [connectorId] })
    expect(await admission.admit('outside')).toEqual({
      code: 'SSO_ADDRESS_REQUIRED',
      message: expect.any(String),
      details: { attributes: [], addressAttributes: [] }
    })
    expect(idp.accounts.has('outside')).toBe(false)

    const refusal = await prisma.auditEvent.findFirst({
      where: { orgId: DEFAULT_ORG_ID, kind: 'org_sso_change', details: { path: ['action'], equals: 'account_refused' } }
    })
    expect(refusal?.details).toMatchObject({ subject: 'outside', removed: true })
    // The address itself is not recorded.
    expect(JSON.stringify(refusal?.details)).not.toContain('victim@')
  })

  it('refuses but keeps an account that already has a local user', async () => {
    idp.accounts.set(OWNER_SUBJECT, { primaryEmail: 'owner@elsewhere.example.test', connectorIds: [connectorId] })
    expect(await admission.admit(OWNER_SUBJECT)).toMatchObject({ code: 'SSO_ADDRESS_REQUIRED' })
    expect(idp.accounts.has(OWNER_SUBJECT)).toBe(true)
  })
})

describe('organization membership by domain', () => {
  let app: HttpApp['app']
  let newcomer: string
  const role = async (userId: string) =>
    (await prisma.membership.findUnique({ where: { orgId_userId: { orgId: DEFAULT_ORG_ID, userId } } }))?.role ?? null
  const setSource = (memberSource: string) =>
    app.inject({ method: 'PUT', url: SSO + '/member-source', payload: { memberSource } })
  const sourceOf = async () =>
    ((await app.inject({ method: 'GET', url: SSO })).json() as { memberSource: string }).memberSource

  beforeEach(async () => {
    app = start()
    newcomer = (await prisma.user.create({ data: { email: 'new@example.test', oidcSubject: 'subject-new' } })).id
    // No connection: the account signed in some other way, and its address is all that counts.
    idp.accounts.set('subject-new', { primaryEmail: 'new@example.test', connectorIds: [] })
  })

  it('takes members by invitation only until an owner says otherwise, and needs a verified domain to', async () => {
    expect(await sourceOf()).toBe('invite')
    const refused = await setSource('domain')
    expect(refused.statusCode).toBe(409)
    expect(refused.json()).toMatchObject({ code: 'SSO_DOMAIN_REQUIRED' })

    await verifiedDomain(app, 'example.test')
    // A verified domain alone grants nothing.
    expect(await membership.join('subject-new', newcomer)).toEqual([])
    expect(await role(newcomer)).toBeNull()

    expect((await setSource('domain')).json()).toEqual({ memberSource: 'domain' })
    expect(await sourceOf()).toBe('domain')
    expect((await setSource('scim')).statusCode).toBe(400)
    const audit = await prisma.auditEvent.findFirst({
      where: {
        orgId: DEFAULT_ORG_ID,
        kind: 'org_sso_change',
        details: { path: ['action'], equals: 'member_source_changed' }
      }
    })
    expect(audit).toMatchObject({ actorUserId: DEFAULT_OWNER_ID, details: { memberSource: 'domain' } })
  })

  it('makes an account with an address on a verified domain a collaborator, once', async () => {
    await verifiedDomain(app, 'example.test')
    await setSource('domain')
    expect(await membership.join('subject-new', newcomer)).toEqual([DEFAULT_ORG_ID])
    expect(await role(newcomer)).toBe('collaborator')
    expect(await membership.join('subject-new', newcomer)).toEqual([])

    const audit = await prisma.auditEvent.findFirst({
      where: { orgId: DEFAULT_ORG_ID, kind: 'org_sso_change', details: { path: ['action'], equals: 'member_joined' } }
    })
    expect(audit).toMatchObject({ actorUserId: newcomer, details: { role: 'collaborator', domain: 'example.test' } })

    // An owner's removal stands: the next sign-in does not bring the member back.
    await prisma.membership.delete({ where: { orgId_userId: { orgId: DEFAULT_ORG_ID, userId: newcomer } } })
    expect(await membership.join('subject-new', newcomer)).toEqual([])
    expect(await role(newcomer)).toBeNull()
  })

  it('joins only an address on a verified domain, and stops when an owner returns to invitations', async () => {
    await post(app, SSO + '/domains', { domain: 'pending.example.test' })
    await verifiedDomain(app, 'example.test')
    await setSource('domain')
    idp.accounts.set('subject-new', { primaryEmail: 'new@elsewhere.example.test', connectorIds: [] })
    expect(await membership.join('subject-new', newcomer)).toEqual([])
    idp.accounts.set('subject-new', { primaryEmail: 'new@pending.example.test', connectorIds: [] })
    expect(await membership.join('subject-new', newcomer)).toEqual([])
    idp.accounts.set('subject-new', { primaryEmail: null, connectorIds: [] })
    expect(await membership.join('subject-new', newcomer)).toEqual([])
    expect(await membership.join('subject-unknown', newcomer)).toEqual([])

    idp.accounts.set('subject-new', { primaryEmail: 'New@Example.TEST', connectorIds: [] })
    await setSource('invite')
    expect(await membership.join('subject-new', newcomer)).toEqual([])
    expect(await role(newcomer)).toBeNull()
  })

  it('returns to invitations when the last verified domain is released', async () => {
    const first = await verifiedDomain(app, 'example.test')
    const second = await verifiedDomain(app, 'second.example.test')
    await setSource('domain')
    expect((await app.inject({ method: 'DELETE', url: SSO + '/domains/' + first })).statusCode).toBe(204)
    expect(await sourceOf()).toBe('domain')
    expect((await app.inject({ method: 'DELETE', url: SSO + '/domains/' + second })).statusCode).toBe(204)
    expect(await sourceOf()).toBe('invite')
  })

  it('leaves an existing member’s role alone and reports no join', async () => {
    await verifiedDomain(app, 'example.test')
    await setSource('domain')
    idp.accounts.set(OWNER_SUBJECT, { primaryEmail: 'owner@example.test', connectorIds: [] })
    const res = await post(app, '/api/v1/sso/join')
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ joined: [] })
    expect(await role(DEFAULT_OWNER_ID)).toBe('owner')
  })
})
