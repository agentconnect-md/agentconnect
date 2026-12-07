/** The WeCom provider against real Postgres: a pasted smart bot, one bot per BotID, and secret replacement without a subscribe. */
import { randomUUID } from 'node:crypto'
import { describe, it, expect, afterEach } from 'vitest'
import { prisma } from '../setup.db.js'
import { seedAgent, seedDaemon } from '../fixtures/seed.js'
import { buildHttpApp, type HttpApp } from '../fakes/build-http.js'
import { DEFAULT_ORG_ID } from '../../prisma/seed.js'
import type { WeComDial } from '../../src/platforms/wecom/provider.js'
import type { ControlSender } from '../../src/orchestrator/outbound.js'
import type { IntegrationRemove, IntegrationUpsert } from '@agentconnect.md/protocol'
import { OrgId, BotId } from '../../src/domain/ids.js'
import { PgBotRepo, PgBotSecretStore } from '../../src/persistence/repositories/integration.repo.js'
import { PgUserRepo } from '../../src/persistence/repositories/user.repo.js'
import { PlaintextSecretCipher } from '../../src/secrets/cipher.js'
import { createArchiveStatusRecorder } from '../../src/orchestrator/archiveStatus.js'
import { createWeComAppStatusRecorder } from '../../src/platforms/wecom/app.js'

const ORG = `/api/v1/orgs/${DEFAULT_ORG_ID}`
const DAEMON = 'd3d3d3d3-dddd-4ddd-8ddd-dddddddddddd'
const BOT_ID = 'aibot-example'
const SECRET = 'secret-placeholder'
const ROTATED = 'secret-placeholder-rotated'

let running: HttpApp | undefined
afterEach(async () => {
  await running?.close()
  running = undefined
})

class SpyControl {
  readonly upserts: IntegrationUpsert[] = []
  async integrationUpsert(_daemonId: string, u: IntegrationUpsert): Promise<void> {
    this.upserts.push(u)
  }
  async integrationRemove(_daemonId: string, _r: IntegrationRemove): Promise<void> {}
}

/** WeCom's long connection, accepting only BOT_ID with SECRET; each subscribe's BotID is recorded. */
function fakeWeCom(subscribes: string[], closes: { count: number }): WeComDial {
  return (_url, handlers) => {
    queueMicrotask(() => handlers.open())
    return {
      send: (text) => {
        const frame = JSON.parse(text) as { headers: { req_id: string }; body: { bot_id: string; secret: string } }
        subscribes.push(frame.body.bot_id)
        const errcode = frame.body.bot_id === BOT_ID && frame.body.secret === SECRET ? 0 : 853000
        queueMicrotask(() => handlers.message(JSON.stringify({ headers: frame.headers, errcode, errmsg: 'example' })))
      },
      close: () => {
        closes.count++
      }
    }
  }
}

function harness() {
  const control = new SpyControl()
  const subscribes: string[] = []
  const closes = { count: 0 }
  const app = buildHttpApp(prisma, {}, undefined, control as unknown as ControlSender, {
    weComDial: fakeWeCom(subscribes, closes)
  })
  running = app
  return { app, control, subscribes, closes }
}

async function placedAgent(): Promise<string> {
  await seedDaemon(prisma, DAEMON, {
    capabilities: { platforms: ['wecom'], runtimes: ['claude'], acp: true, features: [] }
  })
  const agentId = randomUUID()
  await seedAgent(prisma, agentId, { daemonId: DAEMON })
  return agentId
}

const install = (app: HttpApp, agentId: string, secret = SECRET, transport?: 'http') =>
  app.app.inject({
    method: 'POST',
    url: `${ORG}/integrations`,
    payload: {
      platform: 'wecom',
      agentId,
      ...(transport ? { transport } : {}),
      wecom: { botId: BOT_ID, secret }
    }
  })

describe('a WeCom smart bot from POST /integrations', () => {
  it('subscribes once, stores the secret write-only, and pushes the daemon config', async () => {
    const agentId = await placedAgent()
    const { app, control, subscribes, closes } = harness()

    const res = await install(app, agentId)
    expect(res.statusCode).toBe(201)
    expect(res.body).not.toContain(SECRET)
    expect(subscribes).toEqual([BOT_ID])
    expect(closes.count).toBe(1)
    const dto = res.json() as { botId: string; name: string }
    expect(dto.name).toBe(`WeCom · ${BOT_ID}`)

    expect(await prisma.bot.findUnique({ where: { id: dto.botId } })).toMatchObject({
      platform: 'wecom',
      transport: 'socket',
      externalAppId: BOT_ID,
      externalTenantId: '-'
    })
    expect(await prisma.botSecret.findUnique({ where: { botId: dto.botId } })).toMatchObject({
      botToken: SECRET,
      appToken: BOT_ID,
      signingSecret: null
    })
    expect(control.upserts).toHaveLength(1)
    expect(control.upserts[0]).toMatchObject({ platform: 'wecom', config: { botId: BOT_ID, secret: SECRET } })
  })

  it('refuses rejected credentials with their own code, storing nothing', async () => {
    const agentId = await placedAgent()
    const { app } = harness()

    const res = await install(app, agentId, 'wrong-secret')
    expect(res.statusCode).toBe(400)
    expect(res.json().code).toBe('WECOM_CREDENTIALS_INVALID')
    expect(await prisma.bot.count()).toBe(0)
  })

  it('answers unavailable when WeCom cannot be reached, storing nothing', async () => {
    const agentId = await placedAgent()
    const app = buildHttpApp(prisma, {}, undefined, new SpyControl() as unknown as ControlSender)
    running = app

    const res = await install(app, agentId)
    expect(res.statusCode).toBe(503)
    expect(res.json().code).toBe('WECOM_CHECK_UNAVAILABLE')
    expect(await prisma.bot.count()).toBe(0)
  })

  it('refuses a second bot for the same BotID without subscribing again', async () => {
    const agentId = await placedAgent()
    const other = randomUUID()
    await seedAgent(prisma, other, { daemonId: DAEMON })
    const { app, subscribes } = harness()

    expect((await install(app, agentId)).statusCode).toBe(201)
    const dup = await install(app, other)
    expect(dup.statusCode).toBe(409)
    expect(dup.json().code).toBe('WECOM_BOT_ALREADY_INSTALLED')
    expect(dup.json().message).toMatch(/already installed/)
    expect(subscribes).toEqual([BOT_ID])
    expect(await prisma.bot.count({ where: { platform: 'wecom' } })).toBe(1)
  })

  it('reuses an existing bot without subscribing', async () => {
    const agentId = await placedAgent()
    const { app, subscribes } = harness()
    const created = (await install(app, agentId)).json() as { id: string; botId: string }
    expect(
      (await app.app.inject({ method: 'DELETE', url: `${ORG}/integrations/${created.id}` })).statusCode
    ).toBeLessThan(300)

    const reused = await app.app.inject({
      method: 'POST',
      url: `${ORG}/integrations`,
      payload: { platform: 'wecom', agentId, botId: created.botId }
    })
    expect(reused.statusCode).toBe(201)
    expect(subscribes).toEqual([BOT_ID])
  })

  it('refuses the http transport before dialing WeCom', async () => {
    const agentId = await placedAgent()
    const { app, subscribes } = harness()

    expect((await install(app, agentId, SECRET, 'http')).statusCode).toBe(400)
    expect(subscribes).toEqual([])
    expect(await prisma.bot.count()).toBe(0)
  })
})

describe('PUT /bots/:id/wecom/credentials', () => {
  it('stores a replaced secret without subscribing, then re-pushes the daemon config', async () => {
    const agentId = await placedAgent()
    const { app, control, subscribes } = harness()
    const { botId } = (await install(app, agentId)).json() as { botId: string }

    const res = await app.app.inject({
      method: 'PUT',
      url: `${ORG}/bots/${botId}/wecom/credentials`,
      payload: { secret: ROTATED }
    })
    expect(res.statusCode).toBe(200)
    expect(res.body).not.toContain(ROTATED)
    expect(subscribes).toEqual([BOT_ID])
    expect(await prisma.botSecret.findUnique({ where: { botId } })).toMatchObject({
      botToken: ROTATED,
      appToken: BOT_ID
    })
    expect(control.upserts.at(-1)).toMatchObject({ platform: 'wecom', config: { botId: BOT_ID, secret: ROTATED } })
  })

  it('refuses a blank secret', async () => {
    const agentId = await placedAgent()
    const { app } = harness()
    const { botId } = (await install(app, agentId)).json() as { botId: string }
    const res = await app.app.inject({
      method: 'PUT',
      url: `${ORG}/bots/${botId}/wecom/credentials`,
      payload: { secret: '  ' }
    })
    expect(res.statusCode).toBe(400)
  })

  it('answers 404 for a bot it does not know', async () => {
    const { app } = harness()
    const res = await app.app.inject({
      method: 'PUT',
      url: `${ORG}/bots/${randomUUID()}/wecom/credentials`,
      payload: { secret: ROTATED }
    })
    expect(res.statusCode).toBe(404)
  })
})

describe('a WeCom bot\u2019s conversation archive', () => {
  const ARCHIVE = 'https://archive.example.test/base'
  const TOKEN = 'archive-token-placeholder'
  const archiveUrl = (botId: string) => `${ORG}/bots/${botId}/wecom/archive`

  async function installed() {
    const agentId = await placedAgent()
    const h = harness()
    const { botId } = (await install(h.app, agentId)).json() as { botId: string }
    return { ...h, botId }
  }

  const save = (app: HttpApp, botId: string, payload: Record<string, unknown>, headers: Record<string, string> = {}) =>
    app.app.inject({ method: 'PUT', url: archiveUrl(botId), payload, headers })

  it('stores the address and token for an owner, never returns the token, and pushes both to the daemon', async () => {
    const { app, control, botId } = await installed()

    const res = await save(app, botId, { serverUrl: `${ARCHIVE}//`, token: TOKEN })
    expect(res.statusCode).toBe(200)
    expect(res.body).not.toContain(TOKEN)
    expect(res.json()).toEqual({
      serverUrl: ARCHIVE,
      tokenSet: true,
      notes: { enabled: true, quietMinutes: 30 },
      status: null
    })
    expect(control.upserts.at(-1)).toMatchObject({
      platform: 'wecom',
      config: {
        botId: BOT_ID,
        secret: SECRET,
        archive: { serverUrl: ARCHIVE, token: TOKEN, notes: { enabled: true, quietMinutes: 30 } }
      }
    })
    const read = await app.app.inject({ method: 'GET', url: archiveUrl(botId) })
    expect(read.json()).toEqual({
      serverUrl: ARCHIVE,
      tokenSet: true,
      notes: { enabled: true, quietMinutes: 30 },
      status: null
    })
    expect(read.body).not.toContain(TOKEN)
    // The archive stays out of the public bot row and the credential write leaves it alone.
    const listed = await app.app.inject({ method: 'GET', url: `${ORG}/bots` })
    expect(listed.body).not.toContain(ARCHIVE)
    await app.app.inject({ method: 'PUT', url: `${ORG}/bots/${botId}/wecom/credentials`, payload: { secret: ROTATED } })
    expect(control.upserts.at(-1)).toMatchObject({
      config: { secret: ROTATED, archive: { serverUrl: ARCHIVE, token: TOKEN } }
    })
  })

  it('binds the token to its address: a new address needs the token again', async () => {
    const { app, control, botId } = await installed()
    expect((await save(app, botId, { serverUrl: ARCHIVE, token: TOKEN })).statusCode).toBe(200)

    const moved = await save(app, botId, { serverUrl: 'https://other.example.test' })
    expect(moved.statusCode).toBe(400)
    expect(moved.json().code).toBe('WECOM_ARCHIVE_TOKEN_REQUIRED')
    expect(control.upserts.at(-1)).toMatchObject({ config: { archive: { serverUrl: ARCHIVE } } })

    // The same address keeps the stored token.
    expect((await save(app, botId, { serverUrl: ARCHIVE })).statusCode).toBe(200)
    expect(control.upserts.at(-1)).toMatchObject({ config: { archive: { serverUrl: ARCHIVE, token: TOKEN } } })

    const fresh = await save(app, botId, { serverUrl: 'https://other.example.test', token: 'token-two' })
    expect(fresh.statusCode).toBe(200)
    expect(control.upserts.at(-1)).toMatchObject({
      config: { archive: { serverUrl: 'https://other.example.test', token: 'token-two' } }
    })
  })

  it('refuses a first save without a token, and addresses the guard does not allow', async () => {
    const { app, botId } = await installed()
    expect((await save(app, botId, { serverUrl: ARCHIVE })).json().code).toBe('WECOM_ARCHIVE_TOKEN_REQUIRED')
    for (const serverUrl of [
      'ftp://archive.example.test',
      'https://user:pw@archive.example.test',
      'https://archive.example.test/?q=1',
      'http://169.254.169.254',
      'http://[fe80::1]:8080'
    ]) {
      const res = await save(app, botId, { serverUrl, token: TOKEN })
      expect(res.statusCode, serverUrl).toBe(400)
      expect(res.json().code).toBe('WECOM_ARCHIVE_SERVER_URL_INVALID')
    }
    expect((await app.app.inject({ method: 'GET', url: archiveUrl(botId) })).json().tokenSet).toBe(false)
  })

  it('clears both fields and withdraws them from the daemon', async () => {
    const { app, control, botId } = await installed()
    await save(app, botId, { serverUrl: ARCHIVE, token: TOKEN })
    const cleared = await app.app.inject({ method: 'DELETE', url: archiveUrl(botId) })
    expect(cleared.json()).toEqual({ serverUrl: null, tokenSet: false, notes: null, status: null })
    expect(control.upserts.at(-1)?.config).not.toHaveProperty('archive')
  })

  it('keeps its Notes setting with the archive: saved with it, kept when left out, removed with it', async () => {
    const { app, control, botId } = await installed()
    const notes = { enabled: false, quietMinutes: 240 }
    expect((await save(app, botId, { serverUrl: ARCHIVE, token: TOKEN, notes })).json()).toMatchObject({ notes })
    expect(control.upserts.at(-1)).toMatchObject({ config: { archive: { notes } } })
    expect((await save(app, botId, { serverUrl: ARCHIVE })).json()).toMatchObject({ notes })
    const odd = await save(app, botId, { serverUrl: ARCHIVE, notes: { enabled: true, quietMinutes: 45 } })
    expect(odd.statusCode).toBe(400)
    await app.app.inject({ method: 'DELETE', url: archiveUrl(botId) })
    expect((await save(app, botId, { serverUrl: ARCHIVE, token: TOKEN })).json()).toMatchObject({
      notes: { enabled: true, quietMinutes: 30 }
    })
  })

  it('lets only an owner save, and only from an interactive sign-in', async () => {
    const { app, botId } = await installed()
    const minted = await app.app.inject({ method: 'POST', url: '/api/v1/me/keys', payload: { orgId: DEFAULT_ORG_ID } })
    const { apiKey } = minted.json() as { apiKey: string }
    const auth = { authorization: `Bearer ${apiKey}` }
    for (const method of ['PUT', 'DELETE'] as const) {
      const byKey = await app.app.inject({
        method,
        url: archiveUrl(botId),
        headers: auth,
        payload: { serverUrl: ARCHIVE, token: TOKEN }
      })
      expect(byKey.statusCode).toBe(403)
      expect(byKey.json().message).toBe('interactive sign-in required')
    }
    await app.close()
    running = undefined

    const users = new PgUserRepo(prisma)
    const email = 'wecom-archive-collaborator@example.test'
    const { userId } = await users.provisionOidcUser({
      oidcSubject: 'wecom-archive-collaborator',
      email,
      emailVerified: true
    })
    await users.addMemberByEmail(DEFAULT_ORG_ID, email, 'collaborator')
    const collaborator = buildHttpApp(
      prisma,
      { DEFAULT_OWNER_ID: userId },
      undefined,
      new SpyControl() as unknown as ControlSender
    )
    running = collaborator
    expect((await save(collaborator, botId, { serverUrl: ARCHIVE, token: TOKEN })).statusCode).toBe(403)
    expect((await collaborator.app.inject({ method: 'DELETE', url: archiveUrl(botId) })).statusCode).toBe(403)
    expect((await collaborator.app.inject({ method: 'GET', url: archiveUrl(botId) })).json().tokenSet).toBe(false)
  })

  it('shows the status the daemon reported for the current address, and drops one for a replaced address', async () => {
    const { app, botId } = await installed()
    await save(app, botId, { serverUrl: ARCHIVE, token: TOKEN })
    const bots = new PgBotRepo(prisma)
    const recorder = createArchiveStatusRecorder({
      bots,
      secrets: new PgBotSecretStore(prisma, new PlaintextSecretCipher())
    })
    const bot = (await bots.get(OrgId(DEFAULT_ORG_ID), BotId(botId)))!
    const report = {
      integrationIds: [randomUUID()],
      serverUrl: ARCHIVE,
      checkedAt: '2026-12-02T08:15:30.123Z',
      result: {
        ok: true as const,
        status: {
          state: 'failing' as const,
          lastPulledAt: '2026-12-01T08:00:00.000Z',
          errorCode: 'ip_not_allowed',
          gap: { from: '2026-11-20T00:00:00.000Z', to: '2026-11-27T00:00:00.000Z' },
          egressAddresses: ['203.0.113.7']
        }
      }
    }
    expect(await recorder.record(bot, { ...report, serverUrl: 'https://stale.example.test' })).toBe(false)
    expect(await recorder.record(bot, report)).toBe(true)
    expect((await app.app.inject({ method: 'GET', url: archiveUrl(botId) })).json().status).toEqual({
      checkedAt: '2026-12-02T08:15:30.123Z',
      failure: null,
      state: 'failing',
      lastPulledAt: '2026-12-01T08:00:00.000Z',
      errorCode: 'ip_not_allowed',
      gap: { from: '2026-11-20T00:00:00.000Z', to: '2026-11-27T00:00:00.000Z' },
      egressAddresses: ['203.0.113.7']
    })
    // A save starts the new address with no status of its own.
    await save(app, botId, { serverUrl: 'https://other.example.test', token: 'token-two' })
    expect((await app.app.inject({ method: 'GET', url: archiveUrl(botId) })).json().status).toBeNull()
  })
})

describe('a WeCom bot\u2019s app credential', () => {
  const appUrl = (botId: string) => `${ORG}/bots/${botId}/wecom/app`
  const CORP = 'corp-example'
  const APP_SECRET = 'app-secret-placeholder'

  async function installed() {
    const agentId = await placedAgent()
    const h = harness()
    const { botId } = (await install(h.app, agentId)).json() as { botId: string }
    return { ...h, botId }
  }

  const save = (app: HttpApp, botId: string, payload: Record<string, unknown>) =>
    app.app.inject({ method: 'PUT', url: appUrl(botId), payload })

  it('stores the credential for an owner, never returns the secret, and pushes it to that bot only', async () => {
    const { app, control, botId } = await installed()
    expect((await app.app.inject({ method: 'GET', url: appUrl(botId) })).json()).toEqual({
      corpId: null,
      secretSet: false,
      status: null
    })
    const res = await save(app, botId, { corpId: CORP, secret: APP_SECRET })
    expect(res.statusCode).toBe(200)
    expect(res.body).not.toContain(APP_SECRET)
    expect(res.json()).toEqual({ corpId: CORP, secretSet: true, status: null })
    expect(control.upserts.at(-1)).toMatchObject({
      platform: 'wecom',
      config: { botId: BOT_ID, secret: SECRET, app: { corpId: CORP, secret: APP_SECRET } }
    })
    const stored = await prisma.botSecret.findUniqueOrThrow({ where: { botId } })
    expect(stored.appCredential).toContain(CORP)
    // A credential write keeps delivering the bot's app.
    await app.app.inject({ method: 'PUT', url: `${ORG}/bots/${botId}/wecom/credentials`, payload: { secret: ROTATED } })
    expect(control.upserts.at(-1)).toMatchObject({ config: { secret: ROTATED, app: { corpId: CORP } } })
  })

  it('binds the secret to its enterprise id: a new one needs the secret again', async () => {
    const { app, control, botId } = await installed()
    expect((await save(app, botId, { corpId: CORP })).json().code).toBe('WECOM_APP_SECRET_REQUIRED')
    expect((await save(app, botId, { corpId: CORP, secret: APP_SECRET })).statusCode).toBe(200)
    expect((await save(app, botId, { corpId: CORP })).statusCode).toBe(200)
    expect(control.upserts.at(-1)).toMatchObject({ config: { app: { corpId: CORP, secret: APP_SECRET } } })
    const moved = await save(app, botId, { corpId: 'corp-other' })
    expect(moved.statusCode).toBe(400)
    expect(moved.json().code).toBe('WECOM_APP_SECRET_REQUIRED')
    expect((await save(app, botId, { corpId: 'corp other', secret: APP_SECRET })).statusCode).toBe(400)
  })

  it('clears the credential and withdraws it from the daemon', async () => {
    const { app, control, botId } = await installed()
    await save(app, botId, { corpId: CORP, secret: APP_SECRET })
    const cleared = await app.app.inject({ method: 'DELETE', url: appUrl(botId) })
    expect(cleared.json()).toEqual({ corpId: null, secretSet: false, status: null })
    expect(control.upserts.at(-1)?.config).not.toHaveProperty('app')
  })

  it('lets only an owner read or change it, and only from an interactive sign-in', async () => {
    const { app, botId } = await installed()
    const minted = await app.app.inject({ method: 'POST', url: '/api/v1/me/keys', payload: { orgId: DEFAULT_ORG_ID } })
    const { apiKey } = minted.json() as { apiKey: string }
    for (const method of ['GET', 'PUT', 'DELETE'] as const) {
      const byKey = await app.app.inject({
        method,
        url: appUrl(botId),
        headers: { authorization: `Bearer ${apiKey}` },
        ...(method === 'PUT' ? { payload: { corpId: CORP, secret: APP_SECRET } } : {})
      })
      expect(byKey.statusCode).toBe(403)
    }
    await app.close()
    running = undefined
    const users = new PgUserRepo(prisma)
    const email = 'wecom-app-collaborator@example.test'
    const { userId } = await users.provisionOidcUser({
      oidcSubject: 'wecom-app-collaborator',
      email,
      emailVerified: true
    })
    await users.addMemberByEmail(DEFAULT_ORG_ID, email, 'collaborator')
    const collaborator = buildHttpApp(
      prisma,
      { DEFAULT_OWNER_ID: userId },
      undefined,
      new SpyControl() as unknown as ControlSender
    )
    running = collaborator
    expect((await save(collaborator, botId, { corpId: CORP, secret: APP_SECRET })).statusCode).toBe(403)
    expect((await collaborator.app.inject({ method: 'GET', url: appUrl(botId) })).statusCode).toBe(403)
    expect((await collaborator.app.inject({ method: 'DELETE', url: appUrl(botId) })).statusCode).toBe(403)
  })

  it('shows the status reported for the bot\u2019s current credential, and drops one for another', async () => {
    const { app, control, botId } = await installed()
    await save(app, botId, { corpId: CORP, secret: APP_SECRET })
    const bots = new PgBotRepo(prisma)
    const recorder = createWeComAppStatusRecorder({
      bots,
      botSecrets: new PgBotSecretStore(prisma, new PlaintextSecretCipher())
    })
    const bot = (await bots.get(OrgId(DEFAULT_ORG_ID), BotId(botId)))!
    const report = {
      integrationIds: [randomUUID()],
      appId: CORP,
      checkedAt: '2026-12-02T08:15:30.123Z',
      result: { ok: false as const, failure: 'ip_not_allowed' }
    }
    expect(await recorder.record(bot, { ...report, appId: 'corp-other' })).toBe(false)
    expect(await recorder.record(bot, report)).toBe(true)
    expect((await app.app.inject({ method: 'GET', url: appUrl(botId) })).json().status).toEqual({
      checkedAt: '2026-12-02T08:15:30.123Z',
      status: 'ip_not_allowed'
    })
    // The same credential saved again is checked by no daemon anew, so its status stays and nothing is pushed.
    const pushed = control.upserts.length
    for (const again of [{ corpId: CORP }, { corpId: CORP, secret: APP_SECRET }])
      expect((await save(app, botId, again)).json().status).toEqual({
        checkedAt: '2026-12-02T08:15:30.123Z',
        status: 'ip_not_allowed'
      })
    expect(control.upserts).toHaveLength(pushed)
    // A save starts the credential with no status of its own.
    await save(app, botId, { corpId: CORP, secret: 'app-secret-two' })
    expect((await app.app.inject({ method: 'GET', url: appUrl(botId) })).json().status).toBeNull()
  })
})
