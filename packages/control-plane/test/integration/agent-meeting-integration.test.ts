// An agent's Google Meeting integration over real Postgres (google-meeting-service.md §10.2, §14).
import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import type { AgentSpec, AgentUpsert, CollabRoutesSnapshot } from '@agentconnect.md/protocol'
import { prisma } from '../setup.db.js'
import { buildHttpApp, type HttpApp } from '../fakes/build-http.js'
import { seedAgent, seedDaemon } from '../fixtures/seed.js'
import type { ControlSender } from '../../src/orchestrator/outbound.js'
import { PgAgentMeetingIntegrationRepo, PgOrgSessionPolicyRepo, PgUserRepo } from '../../src/persistence/index.js'
import { DEFAULT_ORG_ID, DEFAULT_OWNER_ID } from '../../prisma/seed.js'

const ORG = `/api/v1/orgs/${DEFAULT_ORG_ID}`
const DAEMON = 'd0d0d0d0-dddd-4ddd-8ddd-0000000e0a01'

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

function appWith(opts: { service: boolean; userId?: string }): { app: HttpApp; spy: SpyControl } {
  const spy = new SpyControl()
  const app = buildHttpApp(
    prisma,
    { DEFAULT_OWNER_ID: opts.userId ?? DEFAULT_OWNER_ID, MEETINGS_ENABLED: true },
    undefined,
    spy as unknown as ControlSender,
    opts.service ? { agentMeetingIntegration: new PgAgentMeetingIntegrationRepo(prisma) } : {}
  )
  opened.push(app)
  return { app, spy }
}

const url = (agentId: string) => `${ORG}/agents/${agentId}/meeting-integration`
const get = (app: HttpApp, agentId: string) => app.app.inject({ method: 'GET', url: url(agentId) })
const put = (app: HttpApp, agentId: string, payload: Record<string, unknown>) =>
  app.app.inject({ method: 'PUT', url: url(agentId), payload })
const remove = (app: HttpApp, agentId: string) => app.app.inject({ method: 'DELETE', url: url(agentId) })
const revision = async (id: string) =>
  (await prisma.agent.findUniqueOrThrow({ where: { id }, select: { configRevision: true } })).configRevision

async function agent(name: string, runtimeOverrides?: Record<string, unknown>): Promise<string> {
  if (!(await prisma.daemon.findUnique({ where: { id: DAEMON } }))) await seedDaemon(prisma, DAEMON)
  const agentId = randomUUID()
  await seedAgent(prisma, agentId, { daemonId: DAEMON, name, ...(runtimeOverrides ? { runtimeOverrides } : {}) })
  return agentId
}

describe("an agent's Google Meeting integration (google-meeting-service.md §14)", () => {
  it('does not exist on a deployment without a meeting service', async () => {
    const agentId = await agent('meet-none')
    const { app } = appWith({ service: false })
    for (const res of [
      await get(app, agentId),
      await put(app, agentId, { acceptNotice: true }),
      await remove(app, agentId)
    ]) {
      expect(res.statusCode).toBe(404)
      expect(res.json()).toMatchObject({ code: 'MEETINGS_NOT_ENABLED' })
    }
  })

  it('is added with the notice, defaults to an account join, changes join mode, and is removed', async () => {
    const agentId = await agent('meet-add')
    const { app } = appWith({ service: true })
    expect((await get(app, agentId)).json()).toEqual({ integration: null, included: true })

    const refused = await put(app, agentId, { joinMode: 'anonymous' })
    expect(refused.statusCode).toBe(409)
    expect(refused.json()).toMatchObject({ code: 'MEETING_NOTICE_REQUIRED' })
    expect((await get(app, agentId)).json()).toEqual({ integration: null, included: true })

    const added = await put(app, agentId, { acceptNotice: true })
    expect(added.statusCode).toBe(200)
    expect(added.json()).toMatchObject({ integration: { joinMode: 'account', addedByUserId: DEFAULT_OWNER_ID } })
    const first = (added.json() as { integration: { noticeAcceptedAt: string } }).integration.noticeAcceptedAt

    // A change needs no notice again, and keeps the first confirmation.
    const changed = await put(app, agentId, { joinMode: 'anonymous' })
    expect(changed.statusCode).toBe(200)
    expect(changed.json()).toMatchObject({ integration: { joinMode: 'anonymous', noticeAcceptedAt: first } })

    expect((await remove(app, agentId)).statusCode).toBe(204)
    expect((await get(app, agentId)).json()).toEqual({ integration: null, included: true })
    expect((await remove(app, agentId)).statusCode).toBe(204)
    // Adding again takes the notice again.
    expect((await put(app, agentId, {})).statusCode).toBe(409)
  })

  it('records which notice was confirmed, and takes the current one from an agent that has an earlier one', async () => {
    const agentId = await agent('meet-notice')
    const { app } = appWith({ service: true })
    // A page from before the current notice says no version: it showed the first.
    const added = (await put(app, agentId, { acceptNotice: true })).json() as { integration: Record<string, unknown> }
    expect(added.integration.noticeOutdated).toBe(true)
    const versionOf = async () => await prisma.agentMeetingIntegration.findUniqueOrThrow({ where: { agentId } })
    expect(await versionOf()).toMatchObject({ noticeVersion: 1 })
    expect((await put(app, agentId, { joinMode: 'anonymous' })).json()).toMatchObject({
      integration: { noticeOutdated: true }
    })
    const confirmed = await put(app, agentId, { acceptNotice: true, noticeVersion: 2 })
    expect(confirmed.json()).toMatchObject({ integration: { joinMode: 'anonymous', noticeOutdated: false } })
    expect(await versionOf()).toMatchObject({ noticeVersion: 2, addedByUserId: DEFAULT_OWNER_ID })
    // An older one never takes its place, and one that does not exist is refused.
    await put(app, agentId, { acceptNotice: true })
    expect(await versionOf()).toMatchObject({ noticeVersion: 2 })
    expect((await put(app, agentId, { acceptNotice: true, noticeVersion: 3 })).statusCode).toBe(400)
  })

  it('is added and removed only by an editor of the agent', async () => {
    const agentId = await agent('meet-rbac')
    const users = new PgUserRepo(prisma)
    const email = 'meeting-collaborator@example.test'
    const { userId } = await users.provisionOidcUser({ oidcSubject: 'meeting-collab', email, emailVerified: true })
    await users.addMemberByEmail(DEFAULT_ORG_ID, email, 'collaborator')
    // The member may chat with the agent but not edit it.
    await prisma.agent.update({ where: { id: agentId }, data: { orgAccess: 'chat' } })
    const { app } = appWith({ service: true, userId })
    expect((await get(app, agentId)).statusCode).toBe(200)
    expect((await put(app, agentId, { acceptNotice: true })).statusCode).toBe(403)
    expect((await remove(app, agentId)).statusCode).toBe(403)
    expect(await prisma.agentMeetingIntegration.count()).toBe(0)
  })

  it("ships the agent's meetings only while it has the integration, ignoring the first build's setting", async () => {
    const agentId = await agent('meet-on')
    const firstBuild = await agent('meet-old', { meetings: { enabled: true, location: null, notes: true } })
    const { app, spy } = appWith({ service: true })
    const start = await revision(agentId)

    await put(app, agentId, { acceptNotice: true })
    expect(spy.specOf(agentId)?.meetings).toMatchObject({ location: { kind: 'daemon' }, displayName: 'meet-on' })
    // Adding ships the changed spec at a new revision, or a daemon would refuse it at the old one.
    expect(spy.specOf(agentId)?.configRevision).toBe(String(start + 1n))

    // A join-mode change is read at grant time, so nothing is shipped for it.
    const sent = spy.upserts.length
    await put(app, agentId, { joinMode: 'anonymous' })
    expect(spy.upserts).toHaveLength(sent)
    expect(await revision(agentId)).toBe(start + 1n)

    await remove(app, agentId)
    expect(spy.specOf(agentId)?.meetings).toBeNull()
    expect(spy.specOf(agentId)?.configRevision).toBe(String(start + 2n))

    // The first build's switch alone does not make an agent a notetaker where a meeting service runs.
    expect(spy.specOf(firstBuild)).toBeUndefined()
    await prisma.agent.update({ where: { id: firstBuild }, data: { displayName: 'Old' } })
    expect(await prisma.agentMeetingIntegration.findUnique({ where: { agentId: firstBuild } })).toBeNull()
  })

  it('is refused while the plan leaves meetings out, keeps its row and revision, and can still be removed', async () => {
    const agentId = await agent('meet-plan')
    const { app } = appWith({ service: true })
    const policies = new PgOrgSessionPolicyRepo(prisma)
    const plan = (revision: number, features: string[]) =>
      policies.apply(DEFAULT_ORG_ID, {
        revision,
        monthlySessionLimit: null,
        historyRetentionDays: null,
        enforce: false,
        features
      })

    await plan(1, ['email'])
    const refused = await put(app, agentId, { acceptNotice: true })
    expect(refused.statusCode).toBe(403)
    expect(refused.json()).toMatchObject({ code: 'FEATURE_NOT_INCLUDED', details: { feature: 'meetings' } })
    expect((await get(app, agentId)).json()).toEqual({ integration: null, included: false })

    await plan(2, ['email', 'meetings'])
    expect((await put(app, agentId, { acceptNotice: true })).json()).toMatchObject({ included: true })
    const added = await revision(agentId)

    await plan(3, [])
    expect((await put(app, agentId, { joinMode: 'anonymous' })).statusCode).toBe(403)
    expect((await get(app, agentId)).json()).toMatchObject({ integration: { joinMode: 'account' }, included: false })
    expect(await revision(agentId)).toBe(added)
    expect((await remove(app, agentId)).statusCode).toBe(204)
  })

  it('goes away with the agent', async () => {
    const agentId = await agent('meet-gone')
    const { app } = appWith({ service: true })
    await put(app, agentId, { acceptNotice: true })
    await prisma.agent.delete({ where: { id: agentId } })
    expect(await prisma.agentMeetingIntegration.count()).toBe(0)
  })
})
