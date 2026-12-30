// An agent's own crons: only those bound to it, a one-shot stored as wall-clock time and retired after its run.
import { describe, expect, it, vi } from 'vitest'
import { AgentId, CronId, IntegrationId, OrgId } from '../domain/ids.js'
import type { ReadAccessAsker } from '@agentconnect.md/protocol'
import type { AgentRecord, CronRecord, IntegrationRecord, UpsertCronInput, ViewCtx } from '../persistence/ports.js'
import { AgentCronService, wallClockIn, type AgentCronDeps } from './agentCrons.js'

const ORG = OrgId('org-1')
const AGENT = AgentId('3c4d5e6f-7081-4293-a4b5-c6d7e8f90a1b')
const OTHER = AgentId('4d5e6f70-8192-4a3b-b5c6-d7e8f90a1b2c')
const INTEGRATION = IntegrationId('0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d')
const NOW = new Date('2026-11-11T00:00:00Z')
const CRON_A = '7f3a1c56-8a2b-4c3d-9e4f-0a1b2c3d4e5f'
const CRON_B = '8a4b2d67-9b3c-4d4e-8f5a-1b2c3d4e5f6a'

const agent = {
  id: AGENT,
  orgId: ORG,
  lastModifiedAt: NOW,
  chatActions: 'settings',
  visibility: 'org',
  sharedWith: [],
  chatOnly: [],
  orgAccess: 'edit'
} as unknown as AgentRecord

function row(input: UpsertCronInput): CronRecord {
  return {
    id: input.cronId,
    orgId: input.orgId,
    agentId: input.agentId,
    name: input.name ?? null,
    schedule: input.schedule,
    timezone: input.timezone,
    targetPlatform: input.targetPlatform ?? 'slack',
    targetChannel: input.targetChannel ?? null,
    targetIntegrationId: input.targetIntegrationId ?? null,
    trigger: input.trigger,
    enabled: input.enabled ?? true,
    until: input.until ?? null,
    replyInAnchor: input.replyInAnchor ?? false,
    lastRunAt: null,
    createdBy: null,
    createdByUserId: null,
    visibility: 'org',
    sharedWith: [],
    createdAt: NOW,
    lastModifiedAt: NOW,
    lastModifiedBy: null
  } as CronRecord
}

function harness(existing: CronRecord[] = [], consoleUserOf?: AgentCronDeps['consoleUserOf']) {
  const crons = new Map(existing.map((c) => [c.id as string, c]))
  const delivery = { cronUpsert: vi.fn(async () => {}), cronRemove: vi.fn(async () => {}) }
  const service = new AgentCronService({
    ...(consoleUserOf ? { consoleUserOf } : {}),
    crons: {
      get: async (_org, id) => crons.get(id) ?? null,
      upsert: async (input) => {
        const saved = row(input)
        crons.set(saved.id, saved)
        return saved
      },
      remove: async (_org, id, expected, definition) => {
        const row = crons.get(id)
        if (row?.agentId !== expected) return false
        if (definition && (row.schedule !== definition.schedule || row.timezone !== definition.timezone)) return false
        return crons.delete(id)
      },
      listForAgent: async (id) => [...crons.values()].filter((c) => c.agentId === id)
    },
    agents: { get: async () => agent },
    integrations: {
      get: async (_org, id) =>
        id === INTEGRATION ? ({ id, agentId: AGENT, platform: 'slack' } as unknown as IntegrationRecord) : null
    },
    audit: { append: async () => ({}) as never },
    delivery,
    mutations: { tryBeginMutation: () => () => {} },
    now: () => NOW,
    log: { warn: () => {} }
  })
  return { service, crons, delivery }
}

describe('an agent’s own crons', () => {
  it('stores a one-shot as wall-clock time in its timezone and pushes it', async () => {
    const { service, delivery } = harness()
    const result = await service.save(agent, {
      runAt: '2026-11-12T09:00:00+08:00',
      timezone: 'Asia/Shanghai',
      trigger: 'check the deploy',
      target: { integrationId: INTEGRATION, channel: 'C1' }
    })
    expect(result).toMatchObject({
      status: 'ok',
      cron: { schedule: '2026-11-12T09:00:00', once: true, target: { channel: 'C1', integrationId: INTEGRATION } }
    })
    expect(delivery.cronUpsert).toHaveBeenCalledOnce()
    expect(wallClockIn(new Date('2026-11-12T01:00:00Z'), 'America/New_York')).toBe('2026-11-11T20:00:00')
  })

  it('refuses a past runAt, a bad schedule, both or neither, and a foreign integration', async () => {
    const { service, crons } = harness()
    const base = { timezone: 'UTC', trigger: 'p' }
    for (const input of [
      { ...base, runAt: '2026-11-10T00:00:00Z' },
      { ...base, schedule: 'not a cron' },
      { ...base },
      { ...base, schedule: '0 9 * * *', runAt: '2026-11-12T00:00:00Z' },
      { ...base, schedule: '2026-11-12T09:00:00' },
      { ...base, schedule: '0 9 * * *', target: { integrationId: OTHER, channel: 'C1' } },
      { ...base, schedule: '0 9 * * *', timezone: 'Mars/Olympus' }
    ])
      expect((await service.save(agent, input)).status).toBe('refused')
    expect(crons.size).toBe(0)
  })

  it('edits and deletes any cron bound to it, never another agent’s', async () => {
    const mine = row({
      cronId: CronId('7f3a1c56-8a2b-4c3d-9e4f-0a1b2c3d4e5f'),
      orgId: ORG,
      agentId: AGENT,
      schedule: '0 9 * * *',
      timezone: 'UTC',
      trigger: 'a',
      targetChannel: 'C9',
      targetIntegrationId: INTEGRATION
    })
    const theirs = row({
      cronId: CronId('8a4b2d67-9b3c-4d4e-8f5a-1b2c3d4e5f6a'),
      orgId: ORG,
      agentId: OTHER,
      schedule: '0 9 * * *',
      timezone: 'UTC',
      trigger: 'b'
    })
    const { service, crons } = harness([mine, theirs])
    const edited = await service.save(agent, {
      cronId: mine.id,
      schedule: '0 10 * * *',
      timezone: 'UTC',
      trigger: 'a2'
    })
    expect(edited).toMatchObject({ status: 'ok', cron: { schedule: '0 10 * * *', target: { channel: 'C9' } } })
    const headless = await service.save(agent, {
      cronId: mine.id,
      schedule: '0 10 * * *',
      timezone: 'UTC',
      trigger: 'a2',
      target: null
    })
    expect(headless.cron?.target).toBeNull()
    expect(
      (await service.save(agent, { cronId: theirs.id, schedule: '0 10 * * *', timezone: 'UTC', trigger: 'x' })).status
    ).toBe('refused')
    expect((await service.remove(agent, theirs.id)).status).toBe('refused')
    expect((await service.list(agent)).crons?.map((c) => c.cronId)).toEqual([mine.id])
    expect((await service.remove(agent, mine.id)).status).toBe('ok')
    expect([...crons.keys()]).toEqual([theirs.id])
  })

  it('takes no save or delete below the settings level', async () => {
    const mine = row({
      cronId: CronId(CRON_A),
      orgId: ORG,
      agentId: AGENT,
      schedule: '0 9 * * *',
      timezone: 'UTC',
      trigger: 'a'
    })
    for (const level of ['talk', 'approve'] as const) {
      const { service, crons } = harness([mine])
      const below = { ...agent, chatActions: level } as AgentRecord
      expect(await service.save(below, { schedule: '0 9 * * *', timezone: 'UTC', trigger: 'p' })).toMatchObject({
        status: 'refused',
        message: expect.stringContaining('not changed from chat')
      })
      expect((await service.remove(below, mine.id)).status).toBe('refused')
      expect([...crons.keys()]).toEqual([mine.id])
      expect((await service.list(below)).status).toBe('ok')
    }
  })

  describe('what the person the turn reads as may see and change', () => {
    const everyone = row({
      cronId: CronId(CRON_A),
      orgId: ORG,
      agentId: AGENT,
      schedule: '0 9 * * *',
      timezone: 'UTC',
      trigger: 'a'
    })
    const selected = {
      ...row({
        cronId: CronId(CRON_B),
        orgId: ORG,
        agentId: AGENT,
        schedule: '0 9 * * *',
        timezone: 'UTC',
        trigger: 'b'
      }),
      visibility: 'restricted',
      sharedWith: ['u-shared', 'u-shared-viewer']
    } as CronRecord
    const people: Record<string, ViewCtx | null> = {
      'u-shared': { userId: 'u-shared', role: 'collaborator' },
      'u-shared-viewer': { userId: 'u-shared-viewer', role: 'viewer' },
      'u-other': { userId: 'u-other', role: 'collaborator' },
      'u-owner': { userId: 'u-owner', role: 'owner' },
      'u-unlinked': null
    }
    // A chat member stands for the console user they linked; an unlinked one or an outsider for no one; `U-DOWN` cannot be told.
    const resolve = async (_agent: AgentRecord, asker: ReadAccessAsker) => {
      const id = 'consoleUserId' in asker ? asker.consoleUserId : asker.memberId
      if (id === 'U-DOWN') throw new Error('control plane cannot say')
      return people[id] ?? null
    }
    const as = (id: string): ReadAccessAsker => ({ consoleUserId: id })
    const member = (id: string): ReadAccessAsker => ({ integrationId: INTEGRATION, memberId: id })
    const listed = async (asker?: ReadAccessAsker, external?: boolean) =>
      (await harness([everyone, selected], resolve).service.list(agent, asker, external)).crons?.map((c) => c.trigger)

    it('lists what the console shows that person, only Everyone’s for no one, and nothing to another organization', async () => {
      expect(await listed(as('u-owner'))).toEqual(['a', 'b'])
      expect(await listed(as('u-shared'))).toEqual(['a', 'b'])
      expect(await listed(as('u-other'))).toEqual(['a'])
      // An unlinked sender, an outsider, and a turn with no one person behind it.
      expect(await listed(member('u-unlinked'))).toEqual(['a'])
      expect(await listed(member('U-OUTSIDER'))).toEqual(['a'])
      expect(await listed(undefined)).toEqual(['a'])
      expect(await listed(as('u-owner'), true)).toEqual([])
      expect(await harness([everyone, selected], resolve).service.list(agent, member('U-DOWN'))).toMatchObject({
        status: 'refused',
        message: expect.stringContaining('could not be confirmed')
      })
    })

    it('changes a schedule someone cannot see as if it did not exist, and only Everyone’s for no one', async () => {
      const edit = (cron: CronRecord) => ({ cronId: cron.id, schedule: '0 10 * * *', timezone: 'UTC', trigger: 'z' })
      const hidden = { status: 'refused', message: 'no cron with that id is bound to you' }
      for (const asker of [as('u-other'), member('u-unlinked'), undefined]) {
        const { service, crons } = harness([everyone, selected], resolve)
        expect(await service.save(agent, edit(selected), asker)).toEqual(hidden)
        expect(await service.remove(agent, selected.id, asker)).toEqual(hidden)
        expect((await service.save(agent, edit(everyone), asker)).status).toBe('ok')
        expect((await service.remove(agent, everyone.id, asker)).status).toBe('ok')
        expect([...crons.keys()]).toEqual([selected.id])
      }
      const { service } = harness([everyone, selected], resolve)
      expect(await service.save(agent, edit(selected), member('U-DOWN'))).toMatchObject({
        status: 'refused',
        message: expect.stringContaining('could not be confirmed')
      })
    })

    it('changes an existing one only for people the console lets edit it, and creates one for anyone at the level', async () => {
      const edit = { cronId: selected.id, schedule: '0 10 * * *', timezone: 'UTC', trigger: 'z' }
      // Each person the CP can identify must see the schedule, else it reads as absent, and be able to edit it.
      for (const [editedBy, message] of [
        [[as('u-shared'), as('u-other')], 'no cron with that id is bound to you'],
        [[as('u-shared-viewer')], 'can edit this scheduled task in the console']
      ] as const) {
        const { service } = harness([selected], resolve)
        const asker = editedBy.length === 1 ? editedBy[0] : as('u-owner')
        for (const result of [
          await service.save(agent, edit, asker, editedBy),
          await service.remove(agent, selected.id, asker, editedBy)
        ])
          expect(result).toMatchObject({ status: 'refused', message: expect.stringContaining(message) })
      }
      const fresh = harness([selected], resolve)
      const created = await fresh.service.save(
        agent,
        { schedule: '0 8 * * *', timezone: 'UTC', trigger: 'c' },
        as('u-other'),
        [as('u-other')]
      )
      expect(created.status).toBe('ok')
      for (const id of ['u-shared', 'u-owner']) {
        const { service, crons } = harness([selected], resolve)
        expect((await service.save(agent, edit, as(id), [as(id)])).status).toBe('ok')
        expect((await service.remove(agent, selected.id, as(id), [as(id)])).status).toBe('ok')
        expect(crons.size).toBe(0)
      }
    })

    it('creates or changes a schedule only for people who can edit the agent, and deletes as before (§14.12)', async () => {
      const chatOnly = { ...agent, orgAccess: 'chat' } as AgentRecord
      const create = { schedule: '0 8 * * *', timezone: 'UTC', trigger: 'c' }
      const edit = { cronId: everyone.id, schedule: '0 10 * * *', timezone: 'UTC', trigger: 'z' }
      const refusal = { status: 'refused', message: expect.stringContaining('can edit this agent') }
      const { service, crons } = harness([everyone], resolve)
      expect(await service.save(chatOnly, create, as('u-other'), [as('u-other')])).toMatchObject(refusal)
      expect(await service.save(chatOnly, edit, as('u-other'), [as('u-other')])).toMatchObject(refusal)
      expect([...crons.keys()]).toEqual([everyone.id])
      expect((await service.save(chatOnly, create, as('u-owner'), [as('u-owner')])).status).toBe('ok')
      // No one identified behind the turn keeps today's rule, and so does a delete.
      expect((await service.save(chatOnly, create, member('U-OUTSIDER'))).status).toBe('ok')
      expect((await service.remove(chatOnly, everyone.id, as('u-other'), [as('u-other')])).status).toBe('ok')
    })
  })

  it('retires a one-shot after its run, and leaves a recurring cron alone', async () => {
    const once = row({
      cronId: CronId('7f3a1c56-8a2b-4c3d-9e4f-0a1b2c3d4e5f'),
      orgId: ORG,
      agentId: AGENT,
      schedule: '2026-11-12T09:00:00',
      timezone: 'UTC',
      trigger: 'a'
    })
    const daily = row({
      cronId: CronId('8a4b2d67-9b3c-4d4e-8f5a-1b2c3d4e5f6a'),
      orgId: ORG,
      agentId: AGENT,
      schedule: '0 9 * * *',
      timezone: 'UTC',
      trigger: 'b'
    })
    const fired = new Date('2026-11-12T09:00:00Z')
    const { service, crons, delivery } = harness([once, daily])
    await service.retireOneShot(once, fired)
    await service.retireOneShot(daily, fired)
    expect([...crons.keys()]).toEqual([daily.id])
    expect(delivery.cronRemove).toHaveBeenCalledOnce()
  })

  it('saves a schedule with an end, pushes it, and drops the end on an edit that names none', async () => {
    const { service, crons, delivery } = harness()
    const saved = await service.save(agent, {
      schedule: '*/10 * * * *',
      timezone: 'Asia/Shanghai',
      until: '2026-11-11T09:00:00+08:00',
      trigger: 'check the deploy'
    })
    expect(saved).toMatchObject({ status: 'ok', cron: { once: false, until: '2026-11-11T01:00:00.000Z' } })
    expect(delivery.cronUpsert).toHaveBeenCalledWith(
      agent,
      expect.objectContaining({ until: '2026-11-11T01:00:00.000Z' }),
      expect.anything()
    )
    const edited = await service.save(agent, {
      cronId: saved.cron!.cronId,
      schedule: '*/10 * * * *',
      timezone: 'Asia/Shanghai',
      trigger: 'check the deploy'
    })
    expect(edited).toMatchObject({ status: 'ok', cron: { until: null } })
    expect([...crons.values()][0]!.until).toBeNull()
  })

  it('refuses an end no fire comes before, and an end on a one-shot', async () => {
    const { service, crons } = harness()
    const base = { timezone: 'UTC', trigger: 'p' }
    for (const input of [
      { ...base, schedule: '0 9 * * *', until: '2026-11-11T08:59:59Z' },
      { ...base, schedule: '0 9 * * *', until: '2026-11-10T09:00:00Z' },
      { ...base, runAt: '2026-11-12T00:00:00Z', until: '2026-11-13T00:00:00Z' }
    ])
      expect((await service.save(agent, input)).status).toBe('refused')
    // A fire exactly at the end is its last run.
    expect((await service.save(agent, { ...base, schedule: '0 9 * * *', until: '2026-11-11T09:00:00Z' })).status).toBe(
      'ok'
    )
    expect(crons.size).toBe(1)
  })

  it('leaves a schedule with an end in place after its last run, with nothing pushed', async () => {
    const bounded = row({
      cronId: CronId(CRON_A),
      orgId: ORG,
      agentId: AGENT,
      schedule: '*/10 * * * *',
      timezone: 'UTC',
      until: new Date('2026-11-11T01:00:00Z'),
      trigger: 'a'
    })
    const { service, crons, delivery } = harness([bounded])
    await service.retireOneShot(bounded, new Date('2026-11-11T01:00:00Z'))
    expect(crons.size).toBe(1)
    expect(delivery.cronRemove).not.toHaveBeenCalled()
  })

  it('does not retire a one-shot whose definition a concurrent save replaced', async () => {
    const fired = new Date('2026-11-12T09:00:00Z')
    const firedRow = row({
      cronId: CronId('7f3a1c56-8a2b-4c3d-9e4f-0a1b2c3d4e5f'),
      orgId: ORG,
      agentId: AGENT,
      schedule: '2026-11-12T09:00:00',
      timezone: 'UTC',
      trigger: 'a'
    })
    const replacement = row({
      cronId: CronId('7f3a1c56-8a2b-4c3d-9e4f-0a1b2c3d4e5f'),
      orgId: ORG,
      agentId: AGENT,
      schedule: '0 9 * * *',
      timezone: 'UTC',
      trigger: 'replaced'
    })
    // The report read the fired row; a save replaced it before the delete ran.
    const stored = new Map([[replacement.id, replacement]])
    const service = new AgentCronService({
      crons: {
        get: async () => firedRow,
        upsert: async () => firedRow,
        remove: async (_org, id, expected, definition) => {
          const row = stored.get(id)
          if (row?.agentId !== expected) return false
          if (definition && (row.schedule !== definition.schedule || row.timezone !== definition.timezone)) return false
          return stored.delete(id)
        },
        listForAgent: async () => []
      },
      agents: { get: async () => agent },
      integrations: { get: async () => null },
      audit: { append: async () => ({}) as never },
      delivery: { cronUpsert: async () => {}, cronRemove: async () => {} } as unknown as never,
      mutations: { tryBeginMutation: () => () => {} },
      now: () => NOW,
      log: { warn: () => {} }
    })
    await service.retireOneShot(firedRow, fired)
    expect(stored.get(replacement.id)?.schedule).toBe('0 9 * * *')
  })

  it('does not retire a one-shot rescheduled while a run was in flight', async () => {
    const fired = new Date('2026-11-12T09:00:00Z')
    const later = row({
      cronId: CronId('7f3a1c56-8a2b-4c3d-9e4f-0a1b2c3d4e5f'),
      orgId: ORG,
      agentId: AGENT,
      schedule: '2026-11-13T09:00:00',
      timezone: 'Asia/Shanghai',
      trigger: 'moved'
    })
    const { service, crons, delivery } = harness([later])
    await service.retireOneShot(later, fired)
    expect([...crons.keys()]).toEqual([later.id])
    expect(delivery.cronRemove).not.toHaveBeenCalled()
  })
})
