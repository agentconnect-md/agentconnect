// The organization's Google Meeting switch over real Postgres (google-meeting-service.md §10.2, §14).
import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import type { AgentSpec, AgentUpsert, CollabRoutesSnapshot } from '@agentconnect.md/protocol'
import { prisma } from '../setup.db.js'
import { buildHttpApp, type HttpApp } from '../fakes/build-http.js'
import { seedAgent, seedDaemon } from '../fixtures/seed.js'
import type { ControlSender } from '../../src/orchestrator/outbound.js'
import { PgMeetingIntegrationRepo, PgUserRepo } from '../../src/persistence/index.js'
import { DEFAULT_ORG_ID, DEFAULT_OWNER_ID } from '../../prisma/seed.js'

const ORG = `/api/v1/orgs/${DEFAULT_ORG_ID}`
const DAEMON = 'd0d0d0d0-dddd-4ddd-8ddd-0000000e0a01'
const MEETINGS_ON = { meetings: { enabled: true, location: null, notes: true } }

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
    opts.service ? { meetingIntegration: new PgMeetingIntegrationRepo(prisma) } : {}
  )
  opened.push(app)
  return { app, spy }
}

const get = (app: HttpApp) => app.app.inject({ method: 'GET', url: `${ORG}/meeting-integration` })
const put = (app: HttpApp, payload: Record<string, unknown>) =>
  app.app.inject({ method: 'PUT', url: `${ORG}/meeting-integration`, payload })

describe('the Google Meeting integration (google-meeting-service.md §14)', () => {
  it('does not exist on a deployment without a meeting service', async () => {
    const { app } = appWith({ service: false })
    for (const res of [await get(app), await put(app, { enabled: true, acceptNotice: true })]) {
      expect(res.statusCode).toBe(404)
      expect(res.json()).toMatchObject({ code: 'MEETINGS_NOT_ENABLED' })
    }
  })

  it('is off until an owner turns it on, and the first time takes the notice', async () => {
    const { app } = appWith({ service: true })
    expect((await get(app)).json()).toEqual({
      enabled: false,
      enabledAt: null,
      enabledByUserId: null,
      noticeAcceptedAt: null,
      canEdit: true
    })
    const refused = await put(app, { enabled: true })
    expect(refused.statusCode).toBe(409)
    expect(refused.json()).toMatchObject({ code: 'MEETING_NOTICE_REQUIRED' })
    expect((await get(app)).json()).toMatchObject({ enabled: false, noticeAcceptedAt: null })

    const on = await put(app, { enabled: true, acceptNotice: true })
    expect(on.statusCode).toBe(200)
    const first = on.json() as { noticeAcceptedAt: string; enabledAt: string }
    expect(on.json()).toMatchObject({ enabled: true, enabledByUserId: DEFAULT_OWNER_ID, canEdit: true })
    expect(first.noticeAcceptedAt).toEqual(first.enabledAt)

    // Off and on again asks nothing more, and the notice keeps its first time.
    expect((await put(app, { enabled: false })).json()).toMatchObject({ enabled: false })
    const again = await put(app, { enabled: true })
    expect(again.statusCode).toBe(200)
    expect(again.json()).toMatchObject({ enabled: true, noticeAcceptedAt: first.noticeAcceptedAt })
  })

  it('is read by every member and turned only by owners', async () => {
    const users = new PgUserRepo(prisma)
    const email = 'meeting-collaborator@example.test'
    const { userId } = await users.provisionOidcUser({ oidcSubject: 'meeting-collab', email, emailVerified: true })
    await users.addMemberByEmail(DEFAULT_ORG_ID, email, 'collaborator')
    const { app } = appWith({ service: true, userId })
    expect((await get(app)).json()).toMatchObject({ enabled: false, canEdit: false })
    expect((await put(app, { enabled: true, acceptNotice: true })).statusCode).toBe(403)
    expect((await get(app)).json()).toMatchObject({ enabled: false, noticeAcceptedAt: null })
  })

  it('ships an agent its meetings only while the organization has it on, with no location needed', async () => {
    await seedDaemon(prisma, DAEMON)
    const agentId = randomUUID()
    const offAgent = randomUUID()
    await seedAgent(prisma, agentId, { daemonId: DAEMON, name: 'meet-on', runtimeOverrides: MEETINGS_ON })
    await seedAgent(prisma, offAgent, { daemonId: DAEMON, name: 'meet-off' })
    const { app, spy } = appWith({ service: true })

    const revision = async (id: string) =>
      (await prisma.agent.findUniqueOrThrow({ where: { id }, select: { configRevision: true } })).configRevision
    const start = await revision(agentId)
    const offStart = await revision(offAgent)

    await put(app, { enabled: true, acceptNotice: true })
    expect(spy.specOf(agentId)?.meetings).toMatchObject({ location: { kind: 'daemon' }, displayName: 'meet-on' })
    // Each toggle ships the changed spec at a new revision, or a daemon would refuse it at the old one.
    expect(spy.specOf(agentId)?.configRevision).toBe(String(start + 1n))
    // An agent with its own switch off is neither bumped nor sent anything.
    expect(spy.specOf(offAgent)).toBeUndefined()
    expect(await revision(offAgent)).toBe(offStart)

    await put(app, { enabled: false })
    expect(spy.specOf(agentId)?.meetings).toBeNull()
    expect(spy.specOf(agentId)?.configRevision).toBe(String(start + 2n))

    // Writing the same state again sends nothing.
    const sent = spy.upserts.length
    await put(app, { enabled: false })
    expect(spy.upserts).toHaveLength(sent)
    expect(await revision(agentId)).toBe(start + 2n)
  })
})
