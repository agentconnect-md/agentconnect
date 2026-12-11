// GET /integrations marks an integration disconnected only on a fresh heartbeat report from a daemon of the org or the pool.
import { describe, it, expect, afterEach } from 'vitest'
import { randomUUID } from 'node:crypto'
import { prisma } from '../setup.db.js'
import { seedDaemon, seedAgent } from '../fixtures/seed.js'
import { buildHttpApp, type HttpApp } from '../fakes/build-http.js'
import { DEFAULT_ORG_ID } from '../../prisma/seed.js'

const ORG = `/api/v1/orgs/${DEFAULT_ORG_ID}`
const DAEMON = 'd1d1d1d1-dddd-4ddd-8ddd-dddddddddddd'
const OTHER_DAEMON = 'd2d2d2d2-dddd-4ddd-8ddd-dddddddddddd'
const GRACE_MS = 45_000

let running: HttpApp | undefined
afterEach(async () => {
  await running?.close()
  running = undefined
})

async function seedIntegration(agentId: string): Promise<string> {
  const botId = randomUUID()
  await prisma.bot.create({ data: { id: botId, orgId: DEFAULT_ORG_ID, platform: 'slack', name: `bot-${botId}` } })
  const id = randomUUID()
  await prisma.integration.create({
    data: { id, orgId: DEFAULT_ORG_ID, agentId, botId, platform: 'slack', name: 'example-bot' }
  })
  return id
}

async function report(daemonId: string, scopes: string[], ageMs = 0): Promise<void> {
  await prisma.daemon.update({
    where: { id: daemonId },
    data: { degradedScopes: scopes, lastSeenAt: new Date(Date.now() - ageMs) }
  })
}

async function listed(): Promise<Map<string, boolean | undefined>> {
  running ??= buildHttpApp(prisma, { DAEMON_OFFLINE_GRACE_MS: GRACE_MS })
  const res = await running.app.inject({ method: 'GET', url: `${ORG}/integrations` })
  expect(res.statusCode).toBe(200)
  return new Map((res.json() as Array<{ id: string; disconnected?: boolean }>).map((i) => [i.id, i.disconnected]))
}

describe('GET /integrations disconnected', () => {
  it('marks the integration a live daemon reports down, and only that one', async () => {
    await seedDaemon(prisma, DAEMON)
    const agentId = randomUUID()
    await seedAgent(prisma, agentId, { daemonId: DAEMON })
    const down = await seedIntegration(agentId)
    const up = await seedIntegration(agentId)
    await report(DAEMON, [agentId, `integration:${down}`])

    const rows = await listed()
    expect(rows.get(down)).toBe(true)
    expect(rows.get(up)).toBeUndefined()

    await report(DAEMON, [])
    expect((await listed()).get(down)).toBeUndefined()
  })

  it('ignores a report older than the offline grace', async () => {
    await seedDaemon(prisma, DAEMON)
    const agentId = randomUUID()
    await seedAgent(prisma, agentId, { daemonId: DAEMON })
    const id = await seedIntegration(agentId)
    await report(DAEMON, [`integration:${id}`], GRACE_MS + 1_000)

    expect((await listed()).get(id)).toBeUndefined()
  })

  it("ignores a daemon of another organization naming this organization's integration", async () => {
    await seedDaemon(prisma, DAEMON)
    await seedDaemon(prisma, OTHER_DAEMON)
    const otherOrg = `org-${randomUUID()}`
    await prisma.org.create({ data: { id: otherOrg, slug: otherOrg } })
    await prisma.daemon.update({ where: { id: OTHER_DAEMON }, data: { orgId: otherOrg } })
    const agentId = randomUUID()
    await seedAgent(prisma, agentId, { daemonId: DAEMON })
    const id = await seedIntegration(agentId)
    await report(OTHER_DAEMON, [`integration:${id}`])

    expect((await listed()).get(id)).toBeUndefined()
  })
})
