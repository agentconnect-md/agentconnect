/** A `schedule` session against real Postgres (session-visibility.md §4.6): whoever can see its schedule when it is read sees it, through the list SQL and the single read alike. */
import { describe, it, expect, afterEach } from 'vitest'
import { randomUUID } from 'node:crypto'
import { prisma } from '../setup.db.js'
import { seedAgent, seedDaemon } from '../fixtures/seed.js'
import { buildHttpApp, type HttpApp } from '../fakes/build-http.js'
import { PgUserRepo } from '../../src/persistence/repositories/user.repo.js'
import { PgSessionRepo } from '../../src/persistence/repositories/session.repo.js'
import { PgCronRepo } from '../../src/persistence/repositories/cron.repo.js'
import { CronMissing } from '../../src/persistence/errors.js'
import { DEFAULT_ORG_ID } from '../../prisma/seed.js'
import { AgentId, CronId, OrgId, SessionId } from '../../src/domain/ids.js'
import type { OrgMemberRole } from '../../src/persistence/ports.js'

const ORG = `/api/v1/orgs/${DEFAULT_ORG_ID}`
const users = () => new PgUserRepo(prisma)
const sessions = () => new PgSessionRepo(prisma)
const crons = () => new PgCronRepo(prisma)
const opened: HttpApp[] = []

afterEach(async () => {
  await Promise.all(opened.splice(0).map((a) => a.close()))
})

async function makeUser(sub: string, role: OrgMemberRole): Promise<string> {
  const email = `${sub}@corp.example.test`
  const { userId } = await users().provisionOidcUser({ oidcSubject: sub, email, emailVerified: true })
  await users().addMemberByEmail(DEFAULT_ORG_ID, email, role)
  return userId
}

function appAs(userId: string): HttpApp {
  const app = buildHttpApp(prisma, { DEFAULT_OWNER_ID: userId })
  opened.push(app)
  return app
}

/** What the list and the single read say about one session for one member; the two must agree. */
async function sees(userId: string, agentId: string, sessionId: string): Promise<boolean> {
  const app = appAs(userId)
  const list = (
    await app.app.inject({ method: 'GET', url: `${ORG}/sessions?view=flat&agentId=${agentId}` })
  ).json() as { sessions: Array<{ sessionId: string }> }
  const listed = list.sessions.some((s) => s.sessionId === sessionId)
  const detail = await app.app.inject({ method: 'GET', url: `${ORG}/sessions/${sessionId}` })
  expect(detail.statusCode === 200).toBe(listed)
  if (detail.statusCode !== 200) expect(detail.statusCode).toBe(404)
  return listed
}

async function seedSchedule(agentId: string, sharing: { visibility: 'org' | 'restricted'; sharedWith?: string[] }) {
  const id = randomUUID()
  await prisma.cronDef.create({
    data: {
      id,
      orgId: DEFAULT_ORG_ID,
      agentId,
      schedule: '0 9 * * *',
      timezone: 'UTC',
      trigger: 'consolidate the week',
      visibility: sharing.visibility,
      sharedWith: sharing.sharedWith ?? []
    }
  })
  return id
}

/** A run of `cronId` as ingest records it, and optionally a delegation child of it. */
async function seedRun(agentId: string, cronId: string | null, opts: { child?: boolean } = {}) {
  const runId = `s-schedule-${randomUUID()}`
  await sessions().recordMilestone({
    sessionId: SessionId(runId),
    agentId: AgentId(agentId),
    phase: 'start',
    platform: 'slack',
    channel: `cron:${cronId ?? 'gone'}`,
    triggeredBy: `cron:${cronId ?? 'gone'}`,
    at: new Date(),
    classification: { visibility: 'schedule', ownerIdentity: null, source: 'default', cronId }
  })
  if (!opts.child) return { runId }
  const childId = `s-schedule-child-${randomUUID()}`
  const child = await sessions().recordMilestone({
    sessionId: SessionId(childId),
    parentSessionId: SessionId(runId),
    agentId: AgentId(agentId),
    phase: 'start',
    platform: 'slack',
    channel: 'a2a:parent',
    at: new Date(),
    classification: { inherit: true }
  })
  expect(child.session).toMatchObject({ visibility: 'schedule', cronId })
  return { runId, childId }
}

const row = (id: string) => sessions().get(OrgId(DEFAULT_ORG_ID), SessionId(id))

describe('a schedule session', () => {
  it('is seen by whoever can see its schedule, every role included, and by no one else', async () => {
    const tag = randomUUID().slice(0, 8)
    const selected = await makeUser(`sc-selected-${tag}`, 'collaborator')
    const selectedViewer = await makeUser(`sc-viewer-${tag}`, 'viewer')
    const member = await makeUser(`sc-member-${tag}`, 'collaborator')
    const owner = await makeUser(`sc-owner-${tag}`, 'owner')
    const daemonId = await seedDaemon(prisma, randomUUID())
    const agentId = await seedAgent(prisma, randomUUID(), { daemonId })
    const restricted = await seedSchedule(agentId, { visibility: 'restricted', sharedWith: [selected, selectedViewer] })
    const everyone = await seedSchedule(agentId, { visibility: 'org' })
    const { runId: hidden } = await seedRun(agentId, restricted)
    const { runId: open } = await seedRun(agentId, everyone)

    for (const userId of [selected, selectedViewer, owner]) expect(await sees(userId, agentId, hidden)).toBe(true)
    expect(await sees(member, agentId, hidden)).toBe(false)
    for (const userId of [selected, selectedViewer, member, owner]) expect(await sees(userId, agentId, open)).toBe(true)

    const detail = (id: string) =>
      appAs(owner)
        .app.inject({ method: 'GET', url: `${ORG}/sessions/${id}` })
        .then((res) => res.json() as { visibility: string; scheduleAudience?: string; canChangeVisibility: boolean })
    expect(await detail(hidden)).toMatchObject({
      visibility: 'schedule',
      scheduleAudience: 'selected',
      canChangeVisibility: false
    })
    expect(await detail(open)).toMatchObject({ visibility: 'schedule', scheduleAudience: 'everyone' })
  })

  it('follows a member selected and removed, and a switch each way, to earlier runs and their children', async () => {
    const tag = randomUUID().slice(0, 8)
    const first = await makeUser(`sc-first-${tag}`, 'collaborator')
    const later = await makeUser(`sc-later-${tag}`, 'collaborator')
    const daemonId = await seedDaemon(prisma, randomUUID())
    const agentId = await seedAgent(prisma, randomUUID(), { daemonId })
    const cronId = await seedSchedule(agentId, { visibility: 'restricted', sharedWith: [first] })
    const { runId, childId } = await seedRun(agentId, cronId, { child: true })
    const both = [runId, childId!]
    const revs = async () => Promise.all(both.map(async (id) => (await row(id))!.visibilityRev))

    for (const id of both) expect(await sees(later, agentId, id)).toBe(false)
    const before = await revs()

    // Selecting someone changes who reads, not the memory gate: no revision moves.
    await crons().setSharing(OrgId(DEFAULT_ORG_ID), CronId(cronId), {
      visibility: 'restricted',
      sharedWith: [first, later]
    })
    for (const id of both) expect(await sees(later, agentId, id)).toBe(true)
    await crons().setSharing(OrgId(DEFAULT_ORG_ID), CronId(cronId), { visibility: 'restricted', sharedWith: [later] })
    for (const id of both) expect(await sees(first, agentId, id)).toBe(false)
    expect(await revs()).toEqual(before)

    // A switch to Everyone opens the earlier runs and bumps every row naming the schedule in the same transaction.
    await crons().setSharing(OrgId(DEFAULT_ORG_ID), CronId(cronId), { visibility: 'org', sharedWith: [] })
    for (const id of both) expect(await sees(first, agentId, id)).toBe(true)
    expect(await revs()).toEqual(before.map((rev) => rev + 1))
    const outstanding = await sessions().scheduleVisibilityPage(OrgId(DEFAULT_ORG_ID), cronId, 10)
    expect(outstanding.map((entry) => entry.sessionId).sort()).toEqual([...both].sort())
    expect(outstanding.every((entry) => entry.scheduleEveryone && !entry.sharedMemoryExcluded)).toBe(true)

    await crons().setSharing(OrgId(DEFAULT_ORG_ID), CronId(cronId), { visibility: 'restricted', sharedWith: [later] })
    for (const id of both) expect(await sees(first, agentId, id)).toBe(false)
    expect(await revs()).toEqual(before.map((rev) => rev + 2))
  })

  it('keeps its memory gate excluded from the first turn while Selected, and open only while Everyone', async () => {
    const member = await makeUser(`sc-gate-${randomUUID().slice(0, 8)}`, 'collaborator')
    const daemonId = await seedDaemon(prisma, randomUUID())
    const agentId = await seedAgent(prisma, randomUUID(), { daemonId })
    const selected = await seedSchedule(agentId, { visibility: 'restricted', sharedWith: [member] })
    const everyone = await seedSchedule(agentId, { visibility: 'org' })
    const { runId: closed } = await seedRun(agentId, selected)
    const { runId: open } = await seedRun(agentId, everyone)
    const { runId: orphan } = await seedRun(agentId, null)

    const snapshot = await sessions().visibilitySnapshotForAgents([agentId], 10)
    const gate = (id: string) => snapshot.find((entry) => entry.sessionId === id)
    expect(gate(closed)).toMatchObject({ scheduleEveryone: false, sharedMemoryExcluded: true })
    expect(gate(open)).toMatchObject({ scheduleEveryone: true, sharedMemoryExcluded: false })
    expect(gate(orphan)).toMatchObject({ scheduleEveryone: false, sharedMemoryExcluded: true })
    const replayed = (await sessions().privateVisibilityPage([agentId], 10)).map((entry) => entry.sessionId)
    expect(replayed.sort()).toEqual([closed, orphan].sort())
  })

  it('settles its runs when the schedule is deleted: Everyone’s become org, Selected’s stay for owners only', async () => {
    const tag = randomUUID().slice(0, 8)
    const selected = await makeUser(`sc-del-selected-${tag}`, 'collaborator')
    const owner = await makeUser(`sc-del-owner-${tag}`, 'owner')
    const daemonId = await seedDaemon(prisma, randomUUID())
    const agentId = await seedAgent(prisma, randomUUID(), { daemonId })
    const restricted = await seedSchedule(agentId, { visibility: 'restricted', sharedWith: [selected] })
    const everyone = await seedSchedule(agentId, { visibility: 'org' })
    const hidden = await seedRun(agentId, restricted, { child: true })
    const open = await seedRun(agentId, everyone, { child: true })
    const revBefore = (await row(hidden.runId))!.visibilityRev

    expect(await crons().remove(OrgId(DEFAULT_ORG_ID), CronId(restricted), AgentId(agentId))).toBe(true)
    for (const id of [hidden.runId, hidden.childId!]) {
      expect(await row(id)).toMatchObject({ visibility: 'schedule', cronId: null })
      expect(await sees(selected, agentId, id)).toBe(false)
      expect(await sees(owner, agentId, id)).toBe(true)
    }
    // The gate is untouched: it was excluded and stays so.
    expect((await row(hidden.runId))!.visibilityRev).toBe(revBefore)
    const ownerDetail = await appAs(owner).app.inject({ method: 'GET', url: `${ORG}/sessions/${hidden.runId}` })
    expect(ownerDetail.json()).toMatchObject({ scheduleAudience: 'owners' })

    expect(await crons().remove(OrgId(DEFAULT_ORG_ID), CronId(everyone), AgentId(agentId))).toBe(true)
    for (const id of [open.runId, open.childId!]) {
      expect(await row(id)).toMatchObject({ visibility: 'org', cronId: null })
      expect(await sees(selected, agentId, id)).toBe(true)
    }
  })

  it('settles a one-time schedule’s run when it is retired after that run', async () => {
    const tag = randomUUID().slice(0, 8)
    const selected = await makeUser(`sc-once-${tag}`, 'collaborator')
    const daemonId = await seedDaemon(prisma, randomUUID())
    const agentId = await seedAgent(prisma, randomUUID(), { daemonId })
    const cronId = await seedSchedule(agentId, { visibility: 'restricted', sharedWith: [selected] })
    const { runId } = await seedRun(agentId, cronId)
    // Retirement deletes keyed on the definition that fired, as `retireFinished` does.
    expect(
      await crons().remove(OrgId(DEFAULT_ORG_ID), CronId(cronId), AgentId(agentId), {
        schedule: '0 9 * * *',
        timezone: 'UTC'
      })
    ).toBe(true)
    expect(await row(runId)).toMatchObject({ visibility: 'schedule', cronId: null })
    expect(await sees(selected, agentId, runId)).toBe(false)
  })

  it('leaves a run whose trigger names no schedule to organization owners', async () => {
    const tag = randomUUID().slice(0, 8)
    const member = await makeUser(`sc-none-member-${tag}`, 'collaborator')
    const owner = await makeUser(`sc-none-owner-${tag}`, 'owner')
    const daemonId = await seedDaemon(prisma, randomUUID())
    const agentId = await seedAgent(prisma, randomUUID(), { daemonId })
    const { runId } = await seedRun(agentId, null)
    expect(await sees(member, agentId, runId)).toBe(false)
    expect(await sees(owner, agentId, runId)).toBe(true)
  })

  it('is reclassified by no one, and a new schedule never takes an id its runs still name', async () => {
    const tag = randomUUID().slice(0, 8)
    const owner = await makeUser(`sc-fixed-owner-${tag}`, 'owner')
    const daemonId = await seedDaemon(prisma, randomUUID())
    const agentId = await seedAgent(prisma, randomUUID(), { daemonId })
    const cronId = await seedSchedule(agentId, { visibility: 'org' })
    const { runId } = await seedRun(agentId, cronId)

    expect(await sessions().setVisibility(OrgId(DEFAULT_ORG_ID), SessionId(runId), 'private')).toMatchObject({
      forbidden: true,
      affected: []
    })
    const put = await appAs(owner).app.inject({
      method: 'PUT',
      url: `${ORG}/sessions/${runId}/visibility`,
      payload: { visibility: 'private' }
    })
    expect(put.statusCode).toBeGreaterThanOrEqual(400)
    expect((await row(runId))?.visibility).toBe('schedule')

    // A run that raced the delete still names the old id; recreating that id would hand it the new schedule's audience.
    await prisma.cronDef.delete({ where: { id: cronId } })
    await expect(
      crons().upsert({
        cronId: CronId(cronId),
        orgId: OrgId(DEFAULT_ORG_ID),
        agentId: AgentId(agentId),
        schedule: '0 9 * * *',
        timezone: 'UTC',
        trigger: 'recreated'
      })
    ).rejects.toBeInstanceOf(CronMissing)
  })
})
