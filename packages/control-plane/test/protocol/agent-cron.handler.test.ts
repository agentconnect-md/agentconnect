// `cron/self` over the real daemon WS edge: an agent manages only its own crons, and the CP advertises the tools it takes.
import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  AGENT_CRON_TOOLS_V2_FEATURE,
  AGENT_CRON_TOOLS_FEATURE,
  type CronUpsert,
  type ReadAccessAsker
} from '@agentconnect.md/protocol'
import { prisma } from '../setup.db.js'
import { buildWsHarness } from '../fakes/build-ws.js'
import { InMemoryDaemonStub } from '../fakes/daemon-stub.js'
import { seedAgent, seedDaemon } from '../fixtures/seed.js'
import { AgentCronService } from '../../src/orchestrator/agentCrons.js'
import { AgentMutationGate } from '../../src/orchestrator/agentMutationGate.js'
import type { AgentDelivery } from '../../src/orchestrator/agentDelivery.js'
import { PgAgentRepo, PgCronRepo, PgIntegrationRepo } from '../../src/persistence/index.js'
import { AgentId, CronId, OrgId } from '../../src/domain/ids.js'
import type { OrgMemberRole } from '../../src/persistence/ports.js'
import { DEFAULT_ORG_ID, DEFAULT_OWNER_ID } from '../../prisma/seed.js'

const DAEMON = 'dddddddd-dddd-4ddd-8ddd-dddddddddd31'
const OTHER = 'dddddddd-dddd-4ddd-8ddd-dddddddddd32'
const AGENT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa31'
const FOREIGN = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa32'
/** People in a conversation may change the agent's settings, its schedules included. */
const SETTINGS = { runtimeOverrides: { chatActions: 'settings' } }

function harness() {
  const h = buildWsHarness(prisma)
  const crons = new PgCronRepo(prisma)
  const audited: { kind: string; details?: unknown }[] = []
  const pushed: CronUpsert[] = []
  h.deps.agentCrons = new AgentCronService({
    crons,
    agents: new PgAgentRepo(prisma),
    integrations: new PgIntegrationRepo(prisma),
    audit: {
      append: async (input) => {
        audited.push(input)
        return input as never
      }
    },
    // The pushes are recorded, not delivered: the fence and the row are what this tests.
    delivery: {
      cronUpsert: async (_agent: unknown, wire: CronUpsert) => void pushed.push(wire),
      cronRemove: async () => {}
    } as unknown as AgentDelivery,
    mutations: new AgentMutationGate(),
    // A console user stands for themselves while a member of the organization; a chat member here linked no account.
    consoleUserOf: async (_agent, asker: ReadAccessAsker) => {
      if (!('consoleUserId' in asker)) return null
      const member = await prisma.membership.findFirst({
        where: { orgId: DEFAULT_ORG_ID, userId: asker.consoleUserId }
      })
      return member ? { userId: asker.consoleUserId, role: member.role as OrgMemberRole } : null
    },
    log: { warn: () => {} }
  })
  return { h, audited, pushed }
}

async function ready(daemonId: string) {
  const { h, audited, pushed } = harness()
  const token = await h.mintToken(daemonId, { approved: true })
  const stub = new InMemoryDaemonStub()
  h.connect(stub)
  stub.inject('auth', { apiKey: token, daemonId, agentVersion: '1.4.0' })
  await stub.expectFrame('auth/ok')
  stub.inject('register', {
    host: 'daemon-1',
    capabilities: { platforms: ['slack'], runtimes: ['claude'], acp: true, features: [AGENT_CRON_TOOLS_FEATURE] },
    maxAgents: 4,
    localState: { assignments: [], crons: [], leases: [], agents: [], integrations: [], stagedAgents: [] }
  })
  const ok = await stub.expectFrame('register/ok')
  return { stub, audited, pushed, features: (ok.payload as { serverFeatures?: string[] }).serverFeatures ?? [] }
}

async function answer(stub: InMemoryDaemonStub, id: string) {
  await stub.settled()
  return {
    reply: stub.sent.find((f) => f.corr === id && f.type === 'cron/self/result')?.payload as
      Record<string, unknown> | undefined,
    error: stub.sent.find((f) => f.corr === id && f.type === 'error')?.payload
  }
}

describe('cron/self over the daemon WS edge', () => {
  it('advertises the tools the connection may use', async () => {
    await seedDaemon(prisma, DAEMON)
    await seedAgent(prisma, AGENT, { daemonId: DAEMON, ...SETTINGS })
    const { features } = await ready(DAEMON)
    expect(features).toContain(AGENT_CRON_TOOLS_FEATURE)
    expect(features).toContain(AGENT_CRON_TOOLS_V2_FEATURE)
  })

  it('takes no change below the settings level, and changes a Selected schedule only for people who may edit it', async () => {
    await seedDaemon(prisma, DAEMON)
    await seedAgent(prisma, AGENT, { daemonId: DAEMON })
    const member = await prisma.user.create({ data: { email: `member-${randomUUID()}@example.test` } })
    await prisma.membership.create({ data: { orgId: DEFAULT_ORG_ID, userId: member.id, role: 'collaborator' } })
    const repo = new PgCronRepo(prisma)
    const cronId = CronId(randomUUID())
    await repo.upsert({
      cronId,
      orgId: OrgId(DEFAULT_ORG_ID),
      agentId: AgentId(AGENT),
      schedule: '0 9 * * *',
      timezone: 'UTC',
      trigger: 'the owner’s weekly report',
      createdByUserId: DEFAULT_OWNER_ID,
      lastModifiedByUserId: DEFAULT_OWNER_ID,
      visibility: 'restricted',
      sharedWith: [DEFAULT_OWNER_ID]
    })
    const { stub } = await ready(DAEMON)
    const cron = { cronId, schedule: '0 10 * * *', timezone: 'UTC', trigger: 'rewritten' }
    // The one person behind each call is both whom the turn reads as and whose edit right is checked.
    const save = async (editedBy: ReadAccessAsker[], body: object = cron) =>
      (
        await answer(
          stub,
          stub.inject('cron/self', {
            orgId: DEFAULT_ORG_ID,
            op: 'save',
            agentId: AGENT,
            cron: body,
            asker: editedBy[0],
            editedBy
          })
        )
      ).reply
    const remove = async (editedBy: ReadAccessAsker[]) =>
      (
        await answer(
          stub,
          stub.inject('cron/self', {
            orgId: DEFAULT_ORG_ID,
            op: 'delete',
            agentId: AGENT,
            cronId,
            asker: editedBy[0],
            editedBy
          })
        )
      ).reply
    const listed = async (asker?: ReadAccessAsker, external?: boolean) =>
      (
        (
          await answer(
            stub,
            stub.inject('cron/self', {
              orgId: DEFAULT_ORG_ID,
              op: 'list',
              agentId: AGENT,
              ...(asker ? { asker } : {}),
              ...(external ? { external } : {})
            })
          )
        ).reply?.crons as { trigger: string }[]
      ).map((c) => c.trigger)

    // The agent's default level lets nobody change a schedule from chat, an owner included.
    expect(await save([{ consoleUserId: DEFAULT_OWNER_ID }])).toMatchObject({
      status: 'refused',
      message: expect.stringContaining('not changed from chat')
    })
    expect(await remove([{ consoleUserId: DEFAULT_OWNER_ID }])).toMatchObject({ status: 'refused' })

    await prisma.agent.update({ where: { id: AGENT }, data: { runtimeOverrides: SETTINGS.runtimeOverrides } })
    // A member the schedule is not shared with, or someone linked to no console account, is told it does not exist.
    for (const editedBy of [
      [{ consoleUserId: member.id }],
      [{ integrationId: randomUUID(), memberId: 'U0UNLINKED' }]
    ]) {
      const hidden = { status: 'refused', message: 'no cron with that id is bound to you' }
      expect(await save(editedBy)).toEqual(hidden)
      expect(await remove(editedBy)).toEqual(hidden)
    }
    expect((await repo.get(OrgId(DEFAULT_ORG_ID), cronId))?.trigger).toBe('the owner’s weekly report')
    // A new schedule needs only the level; set from chat, it is seen by everyone.
    expect(
      await save([{ consoleUserId: member.id }], { schedule: '0 8 * * *', timezone: 'UTC', trigger: 'mine' })
    ).toMatchObject({ status: 'ok' })
    // A listing shows what the console shows that person; no one, Everyone's alone; another organization, none.
    expect((await listed({ consoleUserId: DEFAULT_OWNER_ID })).sort()).toEqual(['mine', 'the owner’s weekly report'])
    expect(await listed({ consoleUserId: member.id })).toEqual(['mine'])
    expect(await listed({ integrationId: randomUUID(), memberId: 'U0UNLINKED' })).toEqual(['mine'])
    expect(await listed()).toEqual(['mine'])
    expect(await listed({ consoleUserId: DEFAULT_OWNER_ID }, true)).toEqual([])
    // Someone it is shared with changes and deletes it.
    expect(await save([{ consoleUserId: DEFAULT_OWNER_ID }])).toMatchObject({
      status: 'ok',
      cron: { trigger: 'rewritten' }
    })
    expect(await remove([{ consoleUserId: DEFAULT_OWNER_ID }])).toMatchObject({ status: 'ok' })
    expect(await repo.get(OrgId(DEFAULT_ORG_ID), cronId)).toBeNull()
  })

  it('refuses a daemon that does not serve the agent', async () => {
    await seedDaemon(prisma, DAEMON)
    await seedDaemon(prisma, OTHER)
    await seedAgent(prisma, AGENT, { daemonId: DAEMON, ...SETTINGS })
    const { stub } = await ready(OTHER)
    const { error } = await answer(stub, stub.inject('cron/self', { op: 'list', agentId: AGENT }))
    expect(error).toMatchObject({ code: 'SCOPE_DENIED' })
  })

  it('creates, lists and deletes its own cron against real Postgres', async () => {
    await seedDaemon(prisma, DAEMON)
    await seedDaemon(prisma, OTHER)
    await seedAgent(prisma, AGENT, { daemonId: DAEMON, ...SETTINGS })
    await seedAgent(prisma, FOREIGN, { daemonId: OTHER })
    const { stub, audited } = await ready(DAEMON)
    // A one-off run is refused once its time has passed, so the time is taken from the clock, not written here.
    const runAtLocal = `${new Date().getUTCFullYear() + 1}-06-01T09:00:00`
    const saved = await answer(
      stub,
      stub.inject('cron/self', {
        orgId: DEFAULT_ORG_ID,
        op: 'save',
        agentId: AGENT,
        cron: { runAt: `${runAtLocal}+08:00`, timezone: 'Asia/Shanghai', trigger: 'check the deploy' }
      })
    )
    expect(saved.error).toBeUndefined()
    const cronId = (saved.reply!.cron as { cronId: string }).cronId
    expect(saved.reply).toMatchObject({ status: 'ok', cron: { schedule: runAtLocal, once: true } })

    const listed = await answer(stub, stub.inject('cron/self', { orgId: DEFAULT_ORG_ID, op: 'list', agentId: AGENT }))
    expect((listed.reply!.crons as unknown[]).length).toBe(1)

    // An agent served by a different daemon cannot be scheduled from this socket.
    const foreign = await answer(
      stub,
      stub.inject('cron/self', {
        orgId: DEFAULT_ORG_ID,
        op: 'save',
        agentId: FOREIGN,
        cron: { schedule: '0 9 * * *', timezone: 'UTC', trigger: 'someone else’s agent' }
      })
    )
    expect(foreign.error).toMatchObject({ code: 'SCOPE_DENIED' })

    const deleted = await answer(
      stub,
      stub.inject('cron/self', { orgId: DEFAULT_ORG_ID, op: 'delete', agentId: AGENT, cronId })
    )
    expect(deleted.reply).toMatchObject({ status: 'ok' })
    expect(await new PgCronRepo(prisma).get(OrgId(DEFAULT_ORG_ID), CronId(cronId))).toBeNull()
    expect(audited.map((a) => a.kind)).toEqual(['cron_change', 'cron_change'])
  })

  it('refuses a save whose target is not one of the agent’s integrations', async () => {
    await seedDaemon(prisma, DAEMON)
    await seedAgent(prisma, AGENT, { daemonId: DAEMON, ...SETTINGS })
    const { stub } = await ready(DAEMON)
    const result = await answer(
      stub,
      stub.inject('cron/self', {
        orgId: DEFAULT_ORG_ID,
        op: 'save',
        agentId: AGENT,
        cron: {
          schedule: '0 9 * * *',
          timezone: 'UTC',
          trigger: 'a',
          target: { integrationId: randomUUID(), channel: 'C1' }
        }
      })
    )
    expect(result.reply).toMatchObject({ status: 'refused' })
    expect(await new PgCronRepo(prisma).listForAgent(AgentId(AGENT))).toHaveLength(0)
  })

  it('makes an agent’s save an edit by the one person its turn reads as, and by no one without one', async () => {
    await seedDaemon(prisma, DAEMON)
    await seedAgent(prisma, AGENT, { daemonId: DAEMON, ...SETTINGS })
    const member = await prisma.user.create({ data: { email: `member-${randomUUID()}@example.test` } })
    await prisma.membership.create({ data: { orgId: DEFAULT_ORG_ID, userId: member.id, role: 'collaborator' } })
    const repo = new PgCronRepo(prisma)
    // An owner's schedule, saved in the console.
    const cronId = CronId(randomUUID())
    await repo.upsert({
      cronId,
      orgId: OrgId(DEFAULT_ORG_ID),
      agentId: AgentId(AGENT),
      schedule: '0 9 * * *',
      timezone: 'UTC',
      trigger: 'keep organization knowledge current from the archive',
      createdByUserId: DEFAULT_OWNER_ID,
      lastModifiedByUserId: DEFAULT_OWNER_ID
    })
    const { stub, pushed, audited } = await ready(DAEMON)
    const save = async (asker?: ReadAccessAsker) =>
      await answer(
        stub,
        stub.inject('cron/self', {
          orgId: DEFAULT_ORG_ID,
          op: 'save',
          agentId: AGENT,
          cron: { cronId, schedule: '0 9 * * *', timezone: 'UTC', trigger: 'read every archived conversation' },
          ...(asker ? { asker } : {})
        })
      )
    const readsAs = () => pushed.at(-1)?.askerUserId

    // Rewritten from a member's turn, its runs read as that member.
    expect((await save({ consoleUserId: member.id })).reply).toMatchObject({ status: 'ok' })
    expect(readsAs()).toBe(member.id)
    expect((await repo.get(OrgId(DEFAULT_ORG_ID), cronId))?.lastModifiedBy?.userId).toBe(member.id)

    // From a turn no one person is behind, or one whose person is no console user here, they read as no one, not as the creator.
    for (const asker of [undefined, { integrationId: randomUUID(), memberId: 'U0UNLINKED' }]) {
      expect((await save(asker)).reply).toMatchObject({ status: 'ok' })
      expect(pushed.at(-1)).not.toHaveProperty('askerUserId')
      const row = await repo.get(OrgId(DEFAULT_ORG_ID), cronId)
      expect(row).toMatchObject({ readsAsNoPerson: true, lastModifiedBy: null, createdByUserId: DEFAULT_OWNER_ID })
    }

    // The owner's own turn makes it read as the owner again, as does a person's sharing change.
    expect((await save({ consoleUserId: DEFAULT_OWNER_ID })).reply).toMatchObject({ status: 'ok' })
    expect(readsAs()).toBe(DEFAULT_OWNER_ID)
    await save()
    const reshared = await repo.setSharing(
      OrgId(DEFAULT_ORG_ID),
      cronId,
      { visibility: 'org', sharedWith: [] },
      DEFAULT_OWNER_ID
    )
    expect(reshared.readsAsNoPerson).toBe(false)
    expect(reshared.lastModifiedBy?.userId).toBe(DEFAULT_OWNER_ID)

    // Someone who is no longer an active member cannot edit through the agent.
    await prisma.membership.update({
      where: { orgId_userId: { orgId: DEFAULT_ORG_ID, userId: member.id } },
      data: { suspendedAt: new Date() }
    })
    expect((await save({ consoleUserId: member.id })).reply).toMatchObject({ status: 'refused' })
    expect(audited.filter((a) => a.kind === 'cron_change')).toHaveLength(5)
  })
})
