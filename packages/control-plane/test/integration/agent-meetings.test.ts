// The agent's Meetings setting behind the deployment switch (meeting-notetaker.md §8, §8.1).
import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import type { AgentSpec, AgentUpsert, CollabRoutesSnapshot } from '@agentconnect.md/protocol'
import { prisma } from '../setup.db.js'
import { buildHttpApp, type HttpApp } from '../fakes/build-http.js'
import { seedAgent, seedDaemon } from '../fixtures/seed.js'
import type { ControlSender } from '../../src/orchestrator/outbound.js'
import { PgComputerRepo } from '../../src/persistence/repositories/computer.repo.js'
import { defaultComputerPolicy } from '../../src/domain/computer.js'
import { ComputerId, OrgId } from '../../src/domain/ids.js'
import { DEFAULT_ORG_ID, DEFAULT_OWNER_ID } from '../../prisma/seed.js'

const ORG = `/api/v1/orgs/${DEFAULT_ORG_ID}`
const DAEMON = 'd0d0d0d0-dddd-4ddd-8ddd-dddddddddddd'

class SpyControl {
  readonly upserts: AgentUpsert[] = []
  async agentUpsert(_daemonId: string, u: AgentUpsert): Promise<void> {
    this.upserts.push(u)
  }
  async agentRemove(): Promise<void> {}
  async collaborationRoutes(_daemonId: string, _snapshot: CollabRoutesSnapshot): Promise<void> {}
  specOf(agentId: string): AgentSpec | undefined {
    return this.upserts.filter((u) => u.agentId === agentId).at(-1)?.spec
  }
}

const opened: HttpApp[] = []
afterEach(async () => {
  await Promise.all(opened.splice(0).map((a) => a.close()))
})

function appWith(meetings: boolean): { app: HttpApp; spy: SpyControl } {
  const spy = new SpyControl()
  const app = buildHttpApp(
    prisma,
    { DEFAULT_OWNER_ID, ...(meetings ? { MEETINGS_ENABLED: true } : {}) },
    undefined,
    spy as unknown as ControlSender
  )
  opened.push(app)
  return { app, spy }
}

async function placedAgent(): Promise<string> {
  if (!(await prisma.daemon.findUnique({ where: { id: DAEMON } }))) await seedDaemon(prisma, DAEMON)
  const id = randomUUID()
  await seedAgent(prisma, id, { daemonId: DAEMON, name: `meet-${id.slice(0, 8)}` })
  return id
}

async function computerIn(orgId: string): Promise<string> {
  const created = await new PgComputerRepo(prisma).createManaged({
    id: ComputerId(randomUUID()),
    orgId: OrgId(orgId),
    name: 'Meeting desk',
    ownerUserId: DEFAULT_OWNER_ID,
    allocation: 'manual',
    policy: defaultComputerPolicy(DEFAULT_OWNER_ID),
    agentAccess: { mode: 'none', agents: [] },
    now: new Date()
  })
  return created!.id
}

const patch = (app: HttpApp, agentId: string, payload: Record<string, unknown>) =>
  app.app.inject({ method: 'PATCH', url: `${ORG}/agents/${agentId}`, payload })
const get = async (app: HttpApp, agentId: string) =>
  (await app.app.inject({ method: 'GET', url: `${ORG}/agents/${agentId}` })).json() as Record<string, unknown>

describe('the agent Meetings setting (meeting-notetaker.md §8)', () => {
  it('is refused and hidden while the switch is off, and every spec ships meetings: null', async () => {
    const agentId = await placedAgent()
    const { app, spy } = appWith(false)
    const refused = await patch(app, agentId, { meetings: { enabled: false, location: { kind: 'daemon' } } })
    expect(refused.statusCode).toBe(409)
    expect(refused.json()).toMatchObject({ code: 'MEETINGS_NOT_ENABLED' })
    expect((await patch(app, agentId, { acknowledge: true })).json()).toMatchObject({ code: 'MEETINGS_NOT_ENABLED' })
    expect(await get(app, agentId)).not.toHaveProperty('meetings')
    const saved = await patch(app, agentId, { description: 'notes' })
    expect(saved.statusCode).toBe(200)
    expect(saved.json()).not.toHaveProperty('meetings')
    expect(spy.specOf(agentId)?.meetings).toBeNull()
  })

  it('takes the one-time notice on the first switch-on, keeps it, and projects the spec', async () => {
    const agentId = await placedAgent()
    const { app, spy } = appWith(true)
    expect((await get(app, agentId)).meetings).toBeNull()
    const on = { enabled: true, location: { kind: 'daemon' }, notes: true }
    const unconfirmed = await patch(app, agentId, { meetings: on })
    expect(unconfirmed.statusCode).toBe(409)
    expect(unconfirmed.json()).toMatchObject({ code: 'MEETINGS_NOTICE_REQUIRED' })
    expect((await get(app, agentId)).meetings).toBeNull()

    // Saving it off needs no notice.
    const off = await patch(app, agentId, { meetings: { ...on, enabled: false } })
    expect(off.statusCode).toBe(200)
    expect(off.json().meetings).toEqual({ enabled: false, location: { kind: 'daemon' }, notes: true })
    expect(spy.specOf(agentId)?.meetings).toBeNull()

    const confirmed = await patch(app, agentId, { meetings: on, acknowledge: true })
    expect(confirmed.statusCode).toBe(200)
    const acknowledged = (confirmed.json().meetings as { acknowledged: { userId: string; at: string } }).acknowledged
    expect(acknowledged.userId).toBe(DEFAULT_OWNER_ID)
    expect(spy.specOf(agentId)?.meetings).toEqual({
      location: { kind: 'daemon' },
      displayName: expect.stringMatching(/^meet-/),
      notes: true
    })

    // Later writes keep the first acknowledgement, whatever they send, and need no notice again.
    const forged = { userId: 'someone-else', at: '2030-01-01T00:00:00.000Z' }
    const renamed = await patch(app, agentId, { meetings: { ...on, displayName: 'Scribe', acknowledged: forged } })
    expect(renamed.statusCode).toBe(200)
    expect(renamed.json().meetings).toMatchObject({ displayName: 'Scribe', acknowledged })
    expect(spy.specOf(agentId)?.meetings).toMatchObject({ displayName: 'Scribe' })
    const cleared = await patch(app, agentId, { meetings: null })
    expect(cleared.json().meetings).toEqual({ enabled: false, location: null, notes: true, acknowledged })
    expect(spy.specOf(agentId)?.meetings).toBeNull()
    expect((await patch(app, agentId, { meetings: on })).statusCode).toBe(200)
  })

  it('takes only a Computer of the agent organization as the location', async () => {
    const agentId = await placedAgent()
    const { app, spy } = appWith(true)
    const otherOrg = randomUUID()
    await prisma.org.create({ data: { id: otherOrg, slug: `other-${otherOrg.slice(0, 8)}` } })
    const foreign = await computerIn(otherOrg)
    for (const computerId of [foreign, randomUUID()]) {
      const res = await patch(app, agentId, {
        meetings: { enabled: true, location: { kind: 'computer', computerId } },
        acknowledge: true
      })
      expect(res.statusCode).toBe(400)
    }
    const own = await computerIn(DEFAULT_ORG_ID)
    const res = await patch(app, agentId, {
      meetings: { enabled: true, location: { kind: 'computer', computerId: own } },
      acknowledge: true
    })
    expect(res.statusCode).toBe(200)
    expect(spy.specOf(agentId)?.meetings).toMatchObject({ location: { kind: 'computer', computerId: own } })
  })
})
