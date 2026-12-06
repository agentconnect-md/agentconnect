/** WeCom's scan-to-create connect against real Postgres: start, claim, the single-read result, and the manual name. */
import { randomUUID } from 'node:crypto'
import { describe, it, expect, afterEach, vi } from 'vitest'
import { prisma } from '../setup.db.js'
import { seedAgent, seedDaemon } from '../fixtures/seed.js'
import { buildHttpApp, type HttpApp } from '../fakes/build-http.js'
import { DEFAULT_ORG_ID } from '../../prisma/seed.js'
import type { WeComDial } from '../../src/platforms/wecom/provider.js'
import type { WeComScanClient, WeComScanResult } from '../../src/platforms/wecom/scan.js'
import type { ControlSender } from '../../src/orchestrator/outbound.js'
import type { IntegrationRemove, IntegrationUpsert } from '@agentconnect.md/protocol'

const ORG = `/api/v1/orgs/${DEFAULT_ORG_ID}`
const DAEMON = 'd4d4d4d4-dddd-4ddd-8ddd-dddddddddddd'
const SCODE = 'scodeExample0001'
const QR_URL = `https://work.weixin.qq.com/ai/qc/c?s=${SCODE}`
const BOT_ID = 'aibot-scanned-example'
const SECRET = 'secret-placeholder-scanned'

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

/** WeCom's scan service: answers `waiting` until `scanned`, then success exactly once. */
class FakeScan implements WeComScanClient {
  generates = 0
  queries = 0
  scanned = false
  taken = false
  gate: Promise<void> | null = null
  async generate() {
    this.generates++
    return { scode: SCODE, qrUrl: QR_URL }
  }
  async queryResult(): Promise<WeComScanResult> {
    this.queries++
    if (this.gate) await this.gate
    if (!this.scanned || this.taken) return { status: 'waiting' }
    this.taken = true
    return { status: 'success', botId: BOT_ID, secret: SECRET }
  }
}

/** A long connection that accepts any credential, for the manual create. */
const acceptingDial: WeComDial = (_url, handlers) => {
  queueMicrotask(() => handlers.open())
  return {
    send: (text) => {
      const frame = JSON.parse(text) as { headers: { req_id: string } }
      queueMicrotask(() => handlers.message(JSON.stringify({ headers: frame.headers, errcode: 0 })))
    },
    close: () => {}
  }
}

function harness() {
  const control = new SpyControl()
  const scan = new FakeScan()
  const app = buildHttpApp(prisma, {}, undefined, control as unknown as ControlSender, {
    weComScanClient: scan,
    weComDial: acceptingDial
  })
  running = app
  return { app, control, scan }
}

async function placedAgent(): Promise<string> {
  await seedDaemon(prisma, DAEMON, {
    capabilities: { platforms: ['wecom'], runtimes: ['claude'], acp: true, features: [] }
  })
  const agentId = randomUUID()
  await seedAgent(prisma, agentId, { daemonId: DAEMON })
  return agentId
}

const start = (app: HttpApp, agentId: string) =>
  app.app.inject({ method: 'POST', url: `${ORG}/integrations/wecom/scan`, payload: { agentId } })

const claim = (app: HttpApp, agentId: string, name?: string) =>
  app.app.inject({
    method: 'POST',
    url: `${ORG}/integrations/wecom/scan/claim`,
    payload: { agentId, scode: SCODE, ...(name ? { name } : {}) }
  })

describe('POST /integrations/wecom/scan', () => {
  it('returns the code, its QR link and when it expires', async () => {
    const agentId = await placedAgent()
    const { app, scan } = harness()
    const res = await start(app, agentId)
    expect(res.statusCode).toBe(201)
    const body = res.json() as { scode: string; qrUrl: string; expiresAt: string }
    expect(body).toMatchObject({ scode: SCODE, qrUrl: QR_URL })
    expect(Date.parse(body.expiresAt)).toBeGreaterThan(Date.now())
    expect(scan.generates).toBe(1)
  })

  it('asks WeCom nothing for an agent the caller cannot reach', async () => {
    await placedAgent()
    const { app, scan } = harness()
    expect((await start(app, randomUUID())).statusCode).toBe(404)
    expect(scan.generates).toBe(0)
  })
})

describe('POST /integrations/wecom/scan/claim', () => {
  it('answers waiting until the code is scanned', async () => {
    const agentId = await placedAgent()
    const { app } = harness()
    const res = await claim(app, agentId)
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ status: 'waiting' })
    expect(await prisma.bot.count()).toBe(0)
  })

  it('installs the scanned bot under the given name and never returns the Secret', async () => {
    const agentId = await placedAgent()
    const { app, scan, control } = harness()
    scan.scanned = true
    const res = await claim(app, agentId, ' Release helper ')
    expect(res.statusCode).toBe(200)
    expect(res.body).not.toContain(SECRET)
    const body = res.json() as { status: string; integrationId: string; botId: string }
    expect(body.status).toBe('completed')
    expect(await prisma.bot.findUnique({ where: { id: body.botId } })).toMatchObject({
      platform: 'wecom',
      name: 'Release helper',
      externalAppId: BOT_ID
    })
    expect(await prisma.integration.findUnique({ where: { id: body.integrationId } })).toMatchObject({
      agentId,
      name: 'Release helper'
    })
    expect(await prisma.botSecret.findUnique({ where: { botId: body.botId } })).toMatchObject({ botToken: SECRET })
    expect(control.upserts[0]).toMatchObject({ platform: 'wecom', config: { botId: BOT_ID, secret: SECRET } })
  })

  it('falls back to the BotID placeholder without a name', async () => {
    const agentId = await placedAgent()
    const { app, scan } = harness()
    scan.scanned = true
    const body = (await claim(app, agentId)).json() as { botId: string }
    expect((await prisma.bot.findUnique({ where: { id: body.botId } }))?.name).toBe(`WeCom · ${BOT_ID}`)
  })

  it('asks WeCom nothing when a check refuses the install', async () => {
    const agentId = await placedAgent()
    const { app, scan } = harness()
    scan.scanned = true
    expect((await claim(app, randomUUID())).statusCode).toBe(404)
    expect((await claim(app, agentId, 'x'.repeat(65))).statusCode).toBe(400)
    expect(scan.queries).toBe(0)
  })

  it('leaves no bot row when the install keeps failing after the bot row is written, so pasting works', async () => {
    const agentId = await placedAgent()
    const { app, scan } = harness()
    const secrets = app.deps.repos.botSecret
    const put = secrets.put.bind(secrets)
    let fails = 0
    secrets.put = async () => {
      fails++
      throw new Error('secret store down')
    }
    scan.scanned = true
    const res = await claim(app, agentId)
    expect(res.statusCode).toBe(502)
    expect(res.body).not.toContain(SECRET)
    expect(res.json()).toMatchObject({ code: 'WECOM_SCAN_INSTALL_FAILED', botId: BOT_ID })
    expect(res.json().message).toContain(BOT_ID)
    expect(fails).toBe(3)
    expect(await prisma.bot.count()).toBe(0)
    expect(await prisma.integration.count()).toBe(0)

    secrets.put = put
    const pasted = await app.app.inject({
      method: 'POST',
      url: `${ORG}/integrations`,
      payload: { platform: 'wecom', agentId, wecom: { botId: BOT_ID, secret: SECRET } }
    })
    expect(pasted.statusCode).toBe(201)
  })

  it('resumes a failed attempt with the same rows and completes', async () => {
    const agentId = await placedAgent()
    const { app, scan } = harness()
    const secrets = app.deps.repos.botSecret
    const put = secrets.put.bind(secrets)
    let calls = 0
    secrets.put = async (...args) => {
      if (++calls === 1) throw new Error('transient')
      return put(...args)
    }
    scan.scanned = true
    const res = await claim(app, agentId, 'Ops bot')
    expect(res.json()).toMatchObject({ status: 'completed' })
    expect(await prisma.bot.count()).toBe(1)
    expect(await prisma.integration.count()).toBe(1)
  })

  it('answers completed when a step after the integration row fails', async () => {
    const agentId = await placedAgent()
    const { app, scan } = harness()
    app.deps.agentDelivery.integrationUpsert = async () => {
      throw new Error('push failed')
    }
    scan.scanned = true
    const res = await claim(app, agentId)
    expect(res.statusCode).toBe(200)
    const body = res.json() as { status: string; integrationId: string; botId: string }
    expect(body.status).toBe('completed')
    expect(await prisma.integration.findUnique({ where: { id: body.integrationId } })).toMatchObject({ agentId })
    expect(await prisma.bot.count()).toBe(1)
  })

  it('deletes nothing when the integration exists but its recovery lookup fails, and says the outcome is unknown', async () => {
    const agentId = await placedAgent()
    const { app, scan } = harness()
    app.deps.agentDelivery.integrationUpsert = async () => {
      throw new Error('push failed')
    }
    const integrations = app.deps.repos.integration
    const get = integrations.get.bind(integrations)
    // Reads succeed until the row is written, then every lookup fails.
    integrations.get = async (...args) => {
      if (await get(...args)) throw new Error('database unreachable')
      return null
    }
    scan.scanned = true
    const res = await claim(app, agentId)
    expect(res.statusCode).toBe(502)
    expect(res.body).not.toContain(SECRET)
    expect(res.json()).toMatchObject({ code: 'WECOM_SCAN_INSTALL_UNKNOWN', botId: BOT_ID })
    const bot = await prisma.bot.findFirst({ where: { externalAppId: BOT_ID } })
    expect(bot).not.toBeNull()
    expect(await prisma.integration.count({ where: { botId: bot!.id } })).toBe(1)
    expect(await prisma.botSecret.findUnique({ where: { botId: bot!.id } })).toMatchObject({ botToken: SECRET })
  })

  it('installs once when two claims of one code race', async () => {
    const agentId = await placedAgent()
    const { app, scan } = harness()
    scan.scanned = true
    let open!: () => void
    scan.gate = new Promise((resolve) => (open = resolve))
    const first = claim(app, agentId)
    // The first claim holds the code only once it is inside its query; a fixed delay cannot promise that on a loaded runner.
    await vi.waitFor(() => expect(scan.queries).toBe(1), { timeout: 10_000 })
    const second = await claim(app, agentId)
    open()
    expect(second.json()).toEqual({ status: 'waiting' })
    expect((await first).json()).toMatchObject({ status: 'completed' })
    expect(scan.queries).toBe(1)
    expect(await prisma.bot.count()).toBe(1)
  })
})

describe('a manual WeCom create with a name', () => {
  it('stores the given name, and still falls back to the placeholder', async () => {
    const agentId = await placedAgent()
    const other = randomUUID()
    await seedAgent(prisma, other, { daemonId: DAEMON })
    const { app } = harness()
    const named = await app.app.inject({
      method: 'POST',
      url: `${ORG}/integrations`,
      payload: { platform: 'wecom', agentId, wecom: { botId: 'aibot-named', secret: 'secret-a', name: 'Ops bot' } }
    })
    expect(named.statusCode).toBe(201)
    const namedDto = named.json() as { botId: string; name: string }
    expect(namedDto.name).toBe('Ops bot')
    expect((await prisma.bot.findUnique({ where: { id: namedDto.botId } }))?.name).toBe('Ops bot')
    const plain = await app.app.inject({
      method: 'POST',
      url: `${ORG}/integrations`,
      payload: { platform: 'wecom', agentId: other, wecom: { botId: 'aibot-plain', secret: 'secret-b' } }
    })
    expect((plain.json() as { name: string }).name).toBe('WeCom · aibot-plain')
  })
})
