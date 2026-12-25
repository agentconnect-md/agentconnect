// Phones as devices: device sign-in, the Devices routes, revocation and their effects (mobile-devices-qr-login.md §5, §7).
import { describe, it, expect, afterEach, onTestFinished, vi } from 'vitest'
import { randomBytes, createHash, randomUUID } from 'node:crypto'
import { get } from 'node:http'
import { prisma } from '../setup.db.js'
import { buildHttpApp, type HttpApp } from '../fakes/build-http.js'
import { PgUserRepo } from '../../src/persistence/repositories/user.repo.js'
import { PgOAuthRepo } from '../../src/persistence/repositories/oauth.repo.js'
import { PgPushRepo } from '../../src/persistence/repositories/push.repo.js'
import { PgAgentRepo } from '../../src/persistence/index.js'
import { PlaintextSecretCipher } from '../../src/secrets/cipher.js'
import { systemClock } from '../../src/domain/clock.js'
import { PushService } from '../../src/push/service.js'
import type { PushTransport } from '../../src/push/transport.js'
import { DEFAULT_ORG_ID, DEFAULT_OWNER_ID } from '../../prisma/seed.js'
import type { HttpDeps } from '../../src/http/deps.js'

const REDIRECT = 'https://console.example.test/mobile/oauth/callback'
const INSTALL = '0b6c8f8e-6a43-4f7e-9d0c-2f1b7f5c9a11'
const BETA = 'org-beta'

interface Tokens {
  access_token: string
  refresh_token: string
  scope: string
  org_id: string
  org_name: string | null
}

const opened: HttpApp[] = []
afterEach(async () => {
  await Promise.all(opened.splice(0).map((a) => a.close()))
})

async function start(depsOverrides?: Parameters<typeof buildHttpApp>[4]): Promise<string> {
  const app = buildHttpApp(prisma, undefined, undefined, undefined, depsOverrides)
  opened.push(app)
  const addr = await app.app.listen({ port: 0, host: '127.0.0.1' })
  return addr.replace('http://0.0.0.0', 'http://127.0.0.1').replace('[::1]', '127.0.0.1')
}

async function req(
  base: string,
  method: string,
  path: string,
  opts: { json?: unknown; form?: Record<string, string>; bearer?: string } = {}
) {
  const headers: Record<string, string> = {}
  let body: string | undefined
  if (opts.json !== undefined) {
    headers['content-type'] = 'application/json'
    body = JSON.stringify(opts.json)
  } else if (opts.form) {
    headers['content-type'] = 'application/x-www-form-urlencoded'
    body = new URLSearchParams(opts.form).toString()
  }
  if (opts.bearer) headers.authorization = `Bearer ${opts.bearer}`
  const res = await fetch(`${base}${path}`, { method, headers, redirect: 'manual', ...(body ? { body } : {}) })
  const text = await res.text()
  return { status: res.status, location: res.headers.get('location'), json: () => JSON.parse(text) as unknown }
}

async function registerClient(base: string): Promise<string> {
  const res = await req(base, 'POST', '/oauth/register', {
    json: { client_name: 'AgentConnect for Android', redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none' }
  })
  return (res.json() as { client_id: string }).client_id
}

const deviceFields = (installationId = INSTALL) => ({
  installation_id: installationId,
  device_name: 'Pixel 8',
  device_platform: 'android',
  device_model: 'Pixel 8',
  os_version: '15',
  app_id: 'com.example.app',
  app_version: '0.6.0'
})

/** The app's browser sign-in: authorize (device requested or not) → consent → token with device fields. */
async function signIn(
  base: string,
  opts: { clientId?: string; device?: boolean; consentDevice?: boolean; orgId?: string; scope?: string } = {}
) {
  const clientId = opts.clientId ?? (await registerClient(base))
  const verifier = randomBytes(32).toString('base64url')
  const challenge = createHash('sha256').update(verifier).digest('base64url')
  const device = opts.device ?? true
  const authz = await req(
    base,
    'GET',
    `/oauth/authorize?response_type=code&client_id=${clientId}&redirect_uri=${encodeURIComponent(REDIRECT)}` +
      `&code_challenge=${challenge}&code_challenge_method=S256&scope=${encodeURIComponent(opts.scope ?? 'mcp:read mcp:write')}` +
      (device ? '&agentconnect_device=1' : '')
  )
  const consentUrl = new URL(authz.location!)
  const consent = await req(base, 'POST', '/api/v1/oauth/consent', {
    json: {
      clientId,
      redirectUri: REDIRECT,
      codeChallenge: challenge,
      codeChallengeMethod: 'S256',
      scope: opts.scope ?? 'mcp:read mcp:write',
      orgId: opts.orgId ?? DEFAULT_ORG_ID,
      decision: 'allow',
      ...((opts.consentDevice ?? device) ? { device: true } : {})
    }
  })
  const code = new URL((consent.json() as { redirectUrl: string }).redirectUrl).searchParams.get('code')!
  const tok = await req(base, 'POST', '/oauth/token', {
    form: {
      grant_type: 'authorization_code',
      code,
      redirect_uri: REDIRECT,
      client_id: clientId,
      code_verifier: verifier,
      ...deviceFields()
    }
  })
  expect(tok.status).toBe(200)
  return { clientId, consentUrl, tokens: tok.json() as Tokens }
}

const whoami = (base: string, token: string) => req(base, 'GET', '/api/v1/me/devices/current', { bearer: token })
const orgAgents = (base: string, token: string, orgId = DEFAULT_ORG_ID) =>
  req(base, 'GET', `/api/v1/orgs/${orgId}/agents`, { bearer: token })

async function addBetaOrg(): Promise<void> {
  await prisma.org.create({ data: { id: BETA, slug: BETA, name: 'Beta' } })
  await prisma.membership.create({ data: { orgId: BETA, userId: DEFAULT_OWNER_ID, role: 'owner' } })
}

interface DeviceDto {
  id: string
  name: string
  platform: string
  appVersion: string | null
  signInMethod: string
  orgs: Array<{ orgId: string; orgName: string | null; scopes: string[]; method: string; push: string }>
}

const listDevices = async (base: string) =>
  ((await req(base, 'GET', '/api/v1/me/devices')).json() as { devices: DeviceDto[] }).devices

describe('device sign-in through the browser (§5.3)', () => {
  it('makes a device grant only when the consent page showed the notice, and names the organization', async () => {
    const base = await start()
    const { consentUrl, clientId, tokens } = await signIn(base)
    expect(consentUrl.searchParams.get('agentconnect_device')).toBe('1')
    const context = await req(
      base,
      'GET',
      `/api/v1/oauth/consent/context?client_id=${clientId}&scope=mcp:read&agentconnect_device=1`
    )
    expect(context.json()).toMatchObject({ device: true })
    expect(tokens.org_id).toBe(DEFAULT_ORG_ID)
    expect(tokens.org_name).toBeTruthy()

    const device = await prisma.appDevice.findFirstOrThrow()
    expect(device).toMatchObject({ installationId: INSTALL, name: 'Pixel 8', platform: 'android', clientId })
    const grant = await prisma.oAuthGrant.findFirstOrThrow()
    expect(grant).toMatchObject({ deviceId: device.id, method: 'browser', canSwitch: true })
    const audit = await prisma.auditEvent.findFirstOrThrow({ where: { kind: 'device_sign_in' } })
    expect(audit.details).toMatchObject({ deviceId: device.id, method: 'browser', platform: 'android' })
    expect(audit.ipAddress).toBe('127.0.0.1')

    // Refreshed tokens name the organization too.
    const refreshed = await req(base, 'POST', '/oauth/token', {
      form: { grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: clientId }
    })
    expect(refreshed.json()).toMatchObject({ org_id: DEFAULT_ORG_ID })
    expect(await prisma.auditEvent.count({ where: { kind: 'device_sign_in' } })).toBe(1)
  })

  it('ignores device fields on a code whose consent did not show the notice (a connected app)', async () => {
    const base = await start()
    await signIn(base, { device: false, consentDevice: false })
    expect(await prisma.appDevice.count()).toBe(0)
    const grants = (await req(base, 'GET', '/api/v1/oauth/grants')).json() as { grants: Array<{ deviceId: unknown }> }
    expect(grants.grants).toHaveLength(1)
    expect(grants.grants[0]!.deviceId).toBeNull()
  })

  it('keeps one grant per device per organization: signing in again replaces the old one', async () => {
    const base = await start()
    const first = await signIn(base)
    const second = await signIn(base, { clientId: first.clientId })
    expect(await prisma.appDevice.count()).toBe(1)
    expect(await prisma.oAuthGrant.count({ where: { revokedAt: null } })).toBe(1)
    expect((await orgAgents(base, first.tokens.access_token)).status).toBe(401)
    expect((await orgAgents(base, second.tokens.access_token)).status).toBe(200)
    const refresh = await req(base, 'POST', '/oauth/token', {
      form: { grant_type: 'refresh_token', refresh_token: first.tokens.refresh_token, client_id: first.clientId }
    })
    expect(refresh.status).toBe(400)
  })

  it('a second client presenting the same installation id is a different device', async () => {
    const base = await start()
    await signIn(base)
    await signIn(base)
    expect(await prisma.appDevice.count()).toBe(2)
  })
})

describe('Profile → Devices (§5.4)', () => {
  it('lists, renames and signs a device out of one organization, then everywhere', async () => {
    await addBetaOrg()
    const base = await start()
    const acme = await signIn(base)
    const beta = await signIn(base, { clientId: acme.clientId, orgId: BETA, scope: 'mcp:read' })
    expect(beta.tokens.org_name).toBe('Beta')

    let devices = await listDevices(base)
    expect(devices).toHaveLength(1)
    const id = devices[0]!.id
    expect(devices[0]!.orgs.map((o) => [o.orgId, o.scopes])).toEqual([
      [DEFAULT_ORG_ID, ['mcp:read', 'mcp:write']],
      [BETA, ['mcp:read']]
    ])

    const renamed = await req(base, 'PATCH', `/api/v1/me/devices/${id}`, { json: { name: 'Work phone' } })
    expect(renamed.status).toBe(200)
    expect(renamed.json()).toMatchObject({ name: 'Work phone' })

    expect((await req(base, 'DELETE', `/api/v1/me/devices/${id}/orgs/${BETA}`)).status).toBe(204)
    expect((await orgAgents(base, beta.tokens.access_token, BETA)).status).toBe(401)
    expect((await orgAgents(base, acme.tokens.access_token)).status).toBe(200)
    devices = await listDevices(base)
    expect(devices[0]!.orgs.map((o) => o.orgId)).toEqual([DEFAULT_ORG_ID])
    expect((await req(base, 'DELETE', `/api/v1/me/devices/${id}/orgs/${BETA}`)).status).toBe(404)

    expect((await req(base, 'DELETE', `/api/v1/me/devices/${id}`)).status).toBe(204)
    expect((await orgAgents(base, acme.tokens.access_token)).status).toBe(401)
    expect(await listDevices(base)).toEqual([])
    expect(await prisma.appDevice.count()).toBe(0)
    const outs = await prisma.auditEvent.findMany({ where: { kind: 'device_sign_out' } })
    expect(outs.map((a) => (a.details as { by: string }).by)).toEqual(['console', 'console'])
  })

  it('refuses tokens on the management routes and another member’s device', async () => {
    const base = await start()
    const { tokens } = await signIn(base)
    expect((await req(base, 'GET', '/api/v1/me/devices', { bearer: tokens.access_token })).status).toBe(403)
    const id = (await prisma.appDevice.findFirstOrThrow()).id
    expect((await req(base, 'DELETE', `/api/v1/me/devices/${id}`, { bearer: tokens.access_token })).status).toBe(403)
    expect((await req(base, 'DELETE', `/api/v1/me/devices/${randomUUID()}`)).status).toBe(404)
  })

  it('shows push as on for the organization the device registered in, and removes it with the device', async () => {
    const transport: PushTransport = { provider: 'fcm', accepts: () => true, send: async () => ({ status: 'sent' }) }
    const push = new PushService({
      mode: 'direct',
      transports: new Map([['fcm', transport]]),
      repo: new PgPushRepo(prisma),
      cipher: new PlaintextSecretCipher(),
      clock: systemClock,
      agents: new PgAgentRepo(prisma)
    })
    const base = await start({ push })
    const { tokens } = await signIn(base, { scope: 'mcp:read' })
    const put = await req(base, 'PUT', `/api/v1/orgs/${DEFAULT_ORG_ID}/me/push-devices/${randomUUID()}`, {
      bearer: tokens.access_token,
      json: { provider: 'fcm', platform: 'android', appId: 'com.example.app', token: 'registration-token' }
    })
    expect(put.status).toBe(200)
    const device = await prisma.appDevice.findFirstOrThrow()
    expect((await prisma.pushDevice.findFirstOrThrow()).appDeviceId).toBe(device.id)
    expect((await listDevices(base))[0]!.orgs[0]!.push).toBe('on')
    expect((await req(base, 'DELETE', `/api/v1/me/devices/${device.id}`)).status).toBe(204)
    expect(await prisma.pushDevice.count()).toBe(0)
    // Signed out from the console: the phone is sent one signed-out push (mobile-devices-qr-login.md §7.3).
    expect((await prisma.pushFarewell.findFirstOrThrow()).token).toBe('registration-token')
  })

  it('sends no farewell when the app signs itself out', async () => {
    const push = new PushService({
      mode: 'direct',
      transports: new Map([['fcm', { provider: 'fcm', accepts: () => true, send: async () => ({ status: 'sent' }) }]]),
      repo: new PgPushRepo(prisma),
      cipher: new PlaintextSecretCipher(),
      clock: systemClock,
      agents: new PgAgentRepo(prisma)
    })
    const base = await start({ push })
    const { tokens } = await signIn(base)
    await req(base, 'PUT', `/api/v1/orgs/${DEFAULT_ORG_ID}/me/push-devices/${randomUUID()}`, {
      bearer: tokens.access_token,
      json: { provider: 'fcm', platform: 'android', appId: 'com.example.app', token: 'registration-token' }
    })
    expect((await req(base, 'DELETE', '/api/v1/me/devices/current', { bearer: tokens.access_token })).status).toBe(204)
    expect(await prisma.pushDevice.count()).toBe(0)
    expect(await prisma.pushFarewell.count()).toBe(0)
  })
})

describe('the app’s own device (`/me/devices/current`)', () => {
  it('reads and updates the device with a view-only device token, and refuses every other credential', async () => {
    const base = await start()
    const { tokens } = await signIn(base, { scope: 'mcp:read' })
    const got = await whoami(base, tokens.access_token)
    expect(got.status).toBe(200)
    expect(got.json()).toMatchObject({ name: 'Pixel 8', orgId: DEFAULT_ORG_ID })
    const put = await req(base, 'PUT', '/api/v1/me/devices/current', {
      bearer: tokens.access_token,
      json: { appVersion: '0.7.0', osVersion: '16' }
    })
    expect(put.status).toBe(200)
    expect(put.json()).toMatchObject({ appVersion: '0.7.0', osVersion: '16' })

    // A console session, a personal key and a connected app's token are not a device.
    expect((await req(base, 'GET', '/api/v1/me/devices/current')).status).toBe(403)
    const minted = await req(base, 'POST', '/api/v1/me/keys', { json: { orgId: DEFAULT_ORG_ID, name: 'ci' } })
    const personal = (minted.json() as { token: string }).token
    expect((await whoami(base, personal)).status).toBe(403)
    expect((await req(base, 'DELETE', '/api/v1/me/devices/current', { bearer: personal })).status).toBe(403)
    const connected = await signIn(base, { device: false, consentDevice: false })
    expect((await whoami(base, connected.tokens.access_token)).status).toBe(403)
  })

  it('“Sign out of this device” revokes every organization of the device', async () => {
    await addBetaOrg()
    const base = await start()
    const acme = await signIn(base, { scope: 'mcp:read' })
    const beta = await signIn(base, { clientId: acme.clientId, orgId: BETA })
    expect((await req(base, 'DELETE', '/api/v1/me/devices/current', { bearer: acme.tokens.access_token })).status).toBe(
      204
    )
    expect((await orgAgents(base, beta.tokens.access_token, BETA)).status).toBe(401)
    expect(await prisma.appDevice.count()).toBe(0)
    const outs = await prisma.auditEvent.findMany({ where: { kind: 'device_sign_out' } })
    expect(outs.map((a) => (a.details as { by: string }).by)).toEqual(['app', 'app'])
  })
})

describe('RFC 7009 revocation (§7.1)', () => {
  it('is declared in the metadata and revokes a grant by refresh or access token for its own client only', async () => {
    const base = await start()
    const meta = (await req(base, 'GET', '/.well-known/oauth-authorization-server')).json() as Record<string, unknown>
    expect(meta.revocation_endpoint).toMatch(/\/oauth\/revoke$/)

    const { clientId, tokens } = await signIn(base)
    // Another client's request and garbage both answer 200 and change nothing.
    expect(
      (await req(base, 'POST', '/oauth/revoke', { form: { token: tokens.refresh_token, client_id: 'mcp-other' } }))
        .status
    ).toBe(200)
    expect(
      (await req(base, 'POST', '/oauth/revoke', { form: { token: 'not-a-token', client_id: clientId } })).status
    ).toBe(200)
    expect((await orgAgents(base, tokens.access_token)).status).toBe(200)

    const revoked = await req(base, 'POST', '/oauth/revoke', {
      form: { token: tokens.refresh_token, token_type_hint: 'refresh_token', client_id: clientId }
    })
    expect(revoked.status).toBe(200)
    expect((await orgAgents(base, tokens.access_token)).status).toBe(401)
    expect(await prisma.appDevice.count()).toBe(0)

    const again = await signIn(base, { clientId })
    await req(base, 'POST', '/oauth/revoke', { form: { token: again.tokens.access_token, client_id: clientId } })
    const refresh = await req(base, 'POST', '/oauth/token', {
      form: { grant_type: 'refresh_token', refresh_token: again.tokens.refresh_token, client_id: clientId }
    })
    expect(refresh.status).toBe(400)
  })
})

describe('membership end and the reaper (§7.1, §5.4)', () => {
  it('removing the member deletes a device signed in nowhere else, and keeps one signed in elsewhere', async () => {
    await addBetaOrg()
    const base = await start()
    const users = new PgUserRepo(prisma)
    const other = await users.provisionOidcUser({ oidcSubject: 'sub-other', email: 'o@acme.dev', emailVerified: true })
    await users.addMemberByEmail(DEFAULT_ORG_ID, 'o@acme.dev', 'owner')
    const acme = await signIn(base)
    await signIn(base, { clientId: acme.clientId, orgId: BETA })
    await signIn(base, { device: true }) // a second install, Acme only

    await users.removeMember(DEFAULT_ORG_ID, DEFAULT_OWNER_ID, other.userId)
    const left = await prisma.appDevice.findMany()
    expect(left).toHaveLength(1)
    expect(left[0]!.clientId).toBe(acme.clientId)
    const outs = await prisma.auditEvent.findMany({ where: { kind: 'device_sign_out' } })
    expect(outs.every((a) => (a.details as { by: string }).by === 'membership')).toBe(true)
  })

  it('the reaper deletes a device whose grants all expired unused', async () => {
    const base = await start()
    await signIn(base)
    const long = new Date(Date.now() - 40 * 86_400_000)
    await prisma.appDevice.updateMany({ data: { createdAt: long } })
    await prisma.oAuthGrant.updateMany({ data: { rtExpiresAt: long } })
    const reaped = await new PgOAuthRepo(prisma).reapExpired(new Date(Date.now() - 7 * 86_400_000))
    expect(reaped.devices).toBe(1)
    expect(await prisma.appDevice.count()).toBe(0)
    expect(await prisma.auditEvent.count({ where: { kind: 'device_sign_out' } })).toBe(1)
  })
})

describe('an open event stream ends with its key (§7.2)', () => {
  it('ends on the next keepalive after the token is revoked', async () => {
    const base = await start()
    const { clientId, tokens } = await signIn(base)
    // Only intervals are faked: sockets and the database keep real time.
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    onTestFinished(() => void vi.useRealTimers())
    const revoke = async (): Promise<void> => {
      await req(base, 'POST', '/oauth/revoke', { form: { token: tokens.refresh_token, client_id: clientId } })
      vi.advanceTimersByTime(25_000)
    }
    const ended = new Promise<string>((resolve, reject) => {
      const request = get(
        `${base}/api/v1/orgs/${DEFAULT_ORG_ID}/stream`,
        { headers: { authorization: `Bearer ${tokens.access_token}`, accept: 'text/event-stream' } },
        (response) => {
          let body = ''
          response.on('data', (chunk: Buffer) => {
            body += chunk.toString()
            if (body.includes(': connected')) revoke().catch(reject)
          })
          response.on('end', () => resolve(body))
        }
      )
      request.once('error', reject)
    })
    const body = await ended
    expect(body).toContain(': connected')
    expect(body).not.toContain(': keepalive')
  })
})

describe('organization switching by token exchange (§6.2)', () => {
  const EXCHANGE = 'urn:ietf:params:oauth:grant-type:token-exchange'
  const REFRESH = 'urn:ietf:params:oauth:token-type:refresh_token'
  const exchange = (base: string, clientId: string, subject: string, audience: string, scope?: string) =>
    req(base, 'POST', '/oauth/token', {
      form: {
        grant_type: EXCHANGE,
        subject_token: subject,
        subject_token_type: REFRESH,
        client_id: clientId,
        audience,
        ...(scope ? { scope } : {})
      }
    })
  const errorOf = (r: { json: () => unknown }) => (r.json() as { error: string }).error

  it('mints a sibling grant on the same device without rotating the source', async () => {
    await addBetaOrg()
    const base = await start()
    const { clientId, tokens } = await signIn(base, { scope: 'mcp:read' })
    const res = await exchange(base, clientId, tokens.refresh_token, BETA)
    expect(res.status).toBe(200)
    const switched = res.json() as Tokens & { issued_token_type: string }
    expect(switched).toMatchObject({
      org_id: BETA,
      org_name: 'Beta',
      scope: 'mcp:read',
      issued_token_type: 'urn:ietf:params:oauth:token-type:access_token'
    })
    expect((await orgAgents(base, switched.access_token, BETA)).status).toBe(200)
    const grants = await prisma.oAuthGrant.findMany({ orderBy: { createdAt: 'asc' } })
    expect(grants.map((g) => [g.orgId, g.method])).toEqual([
      [DEFAULT_ORG_ID, 'browser'],
      [BETA, 'switch']
    ])
    expect(grants[1]!.deviceId).toBe(grants[0]!.deviceId)
    expect(await prisma.auditEvent.findFirst({ where: { orgId: BETA, kind: 'device_sign_in' } })).toMatchObject({
      ipAddress: '127.0.0.1',
      details: { method: 'switch' }
    })
    expect(await prisma.appDevice.count()).toBe(1)
    // The source keeps working, and its refresh token is still current.
    expect((await orgAgents(base, tokens.access_token)).status).toBe(200)
    const again = await exchange(base, clientId, tokens.refresh_token, BETA)
    expect(again.status).toBe(200)
    expect(await prisma.oAuthGrant.count({ where: { orgId: BETA, revokedAt: null } })).toBe(1)
    // The replaced grant is gone; the new one may switch too, taking over the first organization's slot.
    expect((await orgAgents(base, switched.access_token, BETA)).status).toBe(401)
    const back = await exchange(base, clientId, (again.json() as Tokens).refresh_token, DEFAULT_ORG_ID)
    expect(back.status).toBe(200)
    expect((await orgAgents(base, tokens.access_token)).status).toBe(401)
  })

  it('refuses every subject and target the design rules out', async () => {
    await addBetaOrg()
    await prisma.org.create({ data: { id: 'org-foreign', slug: 'org-foreign' } })
    const base = await start()
    const device = await signIn(base, { scope: 'mcp:read' })
    const connected = await signIn(base, { device: false, consentDevice: false })
    const fieldsOnly = await signIn(base, { device: true, consentDevice: false })

    expect(errorOf(await exchange(base, connected.clientId, connected.tokens.refresh_token, BETA))).toBe(
      'invalid_grant'
    )
    expect(errorOf(await exchange(base, fieldsOnly.clientId, fieldsOnly.tokens.refresh_token, BETA))).toBe(
      'invalid_grant'
    )
    expect(errorOf(await exchange(base, device.clientId, device.tokens.access_token, BETA))).toBe('invalid_grant')
    expect(errorOf(await exchange(base, 'mcp-other', device.tokens.refresh_token, BETA))).toBe('invalid_grant')
    expect(errorOf(await exchange(base, device.clientId, device.tokens.refresh_token, DEFAULT_ORG_ID))).toBe(
      'invalid_target'
    )
    expect(errorOf(await exchange(base, device.clientId, device.tokens.refresh_token, 'org-foreign'))).toBe(
      'invalid_target'
    )
    expect(
      errorOf(await exchange(base, device.clientId, device.tokens.refresh_token, BETA, 'mcp:read mcp:write'))
    ).toBe('invalid_scope')
    // A previous-generation refresh token still refreshes once, but never switches.
    const refreshed = await req(base, 'POST', '/oauth/token', {
      form: { grant_type: 'refresh_token', refresh_token: device.tokens.refresh_token, client_id: device.clientId }
    })
    expect(refreshed.status).toBe(200)
    expect(errorOf(await exchange(base, device.clientId, device.tokens.refresh_token, BETA))).toBe('invalid_grant')
    expect(await prisma.oAuthGrant.count({ where: { orgId: BETA } })).toBe(0)
  })

  it('refuses an organization whose SSO rule the approving session does not meet', async () => {
    await addBetaOrg()
    const rule = { requirement: async (orgId: string) => (orgId === BETA ? { connectorId: 'sso-beta' } : null) }
    const base = await start({ orgSsoSession: rule as unknown as NonNullable<HttpDeps['orgSsoSession']> })
    const { clientId, tokens } = await signIn(base)
    const res = await exchange(base, clientId, tokens.refresh_token, BETA)
    expect(res.json()).toMatchObject({
      error: 'invalid_target',
      error_description: 'organization requires single sign-on'
    })
  })
})
