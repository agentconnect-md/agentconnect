// A hook whose runs keep failing for one cause is paused, and resumed by hand or when its cause clears.
import { describe, it, expect, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import type { AnyFrame } from '@agentconnect.md/protocol'
import { prisma } from '../setup.db.js'
import { seedDaemon, seedAgent } from '../fixtures/seed.js'
import { FakeClock } from '../fakes/fake-clock.js'
import { PgHookRepo } from '../../src/persistence/repositories/hook.repo.js'
import { PgAgentRepo, PgMemberSetRepo } from '../../src/persistence/index.js'
import { handleHookReport } from '../../src/ws/handlers/index.js'
import { HookPauseService } from '../../src/hooks/hook-pause.js'
import { AgentId, HookId, OrgId } from '../../src/domain/ids.js'
import type { HookRecord } from '../../src/persistence/ports.js'
import type { DaemonConnection } from '../../src/ws/connection.js'
import type { DaemonWsDeps } from '../../src/ws/deps.js'
import { DEFAULT_ORG_ID } from '../../prisma/seed.js'

const DAEMON = 'd1d1d1d1-dddd-4ddd-8ddd-dddddddddddd'
const HOUR = 60 * 60 * 1000
const T0 = Date.parse('2026-07-01T00:00:00.000Z')

const repo = () => new PgHookRepo(prisma)

async function placedHook(): Promise<{ agentId: string; hookId: string }> {
  if ((await prisma.daemon.count({ where: { id: DAEMON } })) === 0) await seedDaemon(prisma, DAEMON)
  const agentId = randomUUID()
  await seedAgent(prisma, agentId, { daemonId: DAEMON })
  const hookId = randomUUID()
  await repo().upsert({
    hookId: HookId(hookId),
    orgId: OrgId(DEFAULT_ORG_ID),
    agentId: AgentId(agentId),
    kind: 'webhook',
    name: 'ci',
    sessionMode: 'perDelivery',
    urlToken: `whk_${randomUUID().replace(/-/g, '')}`,
    targetPlatform: 'slack'
  })
  return { agentId, hookId }
}

function pauser(clock: FakeClock) {
  const converged: HookRecord[] = []
  const svc = new HookPauseService({
    hooks: repo(),
    agents: new PgAgentRepo(prisma),
    memberSets: new PgMemberSetRepo(prisma),
    converge: async (hook) => {
      converged.push(hook)
    },
    clock
  })
  return { svc, converged }
}

type Outcome = { status: 'success' } | { status: 'failed'; reason: string }

/** One delivery started at `startedAtMs`, closed through the real `hook/report` handler unless left open; its key. */
async function run(
  svc: HookPauseService,
  hook: { agentId: string; hookId: string },
  startedAtMs: number,
  outcome: Outcome | { status: 'open' }
): Promise<string> {
  const deliveryKey = randomUUID()
  await repo().recordDelivery(HookId(hook.hookId), {
    deliveryKey,
    firedAt: new Date(startedAtMs),
    status: 'accepted'
  })
  if (outcome.status !== 'open') await close(svc, hook, deliveryKey, outcome)
  return deliveryKey
}

async function close(
  svc: HookPauseService,
  hook: { agentId: string; hookId: string },
  deliveryKey: string,
  outcome: Outcome
): Promise<void> {
  const frame = {
    v: 1,
    id: randomUUID(),
    ts: new Date().toISOString(),
    type: 'hook/report',
    payload: { hookId: hook.hookId, agentId: hook.agentId, deliveryKey, ...outcome }
  } as AnyFrame
  const conn = { daemonId: DAEMON, orgId: DEFAULT_ORG_ID, replyTo: vi.fn(), sendError: vi.fn() }
  const deps = { hook: repo(), clock: new FakeClock(T0), hookPause: svc } as unknown as DaemonWsDeps
  await handleHookReport(frame, conn as unknown as DaemonConnection, deps)
  expect(conn.sendError).not.toHaveBeenCalled()
}

const startFailed = { status: 'failed', reason: 'session_start_failed' } as const
const pausedOf = async (hookId: string) =>
  prisma.hookDef.findUniqueOrThrow({ where: { id: hookId }, select: { pausedReason: true, pausedAt: true } })

describe('hook pause — a streak of runs that cannot start (real Postgres)', () => {
  it('pauses on the tenth failure with one reason once the first is a day old, and converges once', async () => {
    const hook = await placedHook()
    const clock = new FakeClock(T0 + 30 * HOUR)
    const { svc, converged } = pauser(clock)

    for (let i = 0; i < 9; i++) await run(svc, hook, T0 + i * 3 * HOUR, startFailed)
    expect(await pausedOf(hook.hookId)).toEqual({ pausedReason: null, pausedAt: null })

    await run(svc, hook, T0 + 27 * HOUR, startFailed)
    expect(await pausedOf(hook.hookId)).toEqual({
      pausedReason: 'session_start_failed',
      pausedAt: new Date(T0 + 30 * HOUR)
    })
    expect(converged.map((h) => h.pausedReason)).toEqual(['session_start_failed'])

    // Already paused: a late report changes nothing.
    await run(svc, hook, T0 + 28 * HOUR, startFailed)
    expect(converged).toHaveLength(1)
  })

  it('does not pause a burst until its first failure is a day old', async () => {
    const hook = await placedHook()
    const clock = new FakeClock(T0 + HOUR)
    const { svc } = pauser(clock)

    for (let i = 0; i < 12; i++) await run(svc, hook, T0 + i * 60_000, startFailed)
    expect((await pausedOf(hook.hookId)).pausedReason).toBeNull()

    clock.advance(24 * HOUR)
    await run(svc, hook, T0 + 25 * HOUR, startFailed)
    expect((await pausedOf(hook.hookId)).pausedReason).toBe('session_start_failed')
  })

  it('restarts the streak at a success or another reason; an open run neither counts nor breaks it', async () => {
    const hook = await placedHook()
    const clock = new FakeClock(T0 + 40 * HOUR)
    const { svc } = pauser(clock)

    for (let i = 0; i < 5; i++) await run(svc, hook, T0 + i * HOUR, startFailed)
    await run(svc, hook, T0 + 5 * HOUR, { status: 'success' })
    for (let i = 0; i < 8; i++) await run(svc, hook, T0 + (6 + i) * HOUR, startFailed)
    await run(svc, hook, T0 + 14 * HOUR, { status: 'failed', reason: 'sandbox_mount_unavailable' })
    for (let i = 0; i < 9; i++) await run(svc, hook, T0 + (15 + i) * HOUR, startFailed)
    expect((await pausedOf(hook.hookId)).pausedReason).toBeNull()

    await run(svc, hook, T0 + 24 * HOUR, { status: 'open' })
    await run(svc, hook, T0 + 25 * HOUR, startFailed)
    expect((await pausedOf(hook.hookId)).pausedReason).toBe('session_start_failed')
  })

  it('never pauses for a failure a later delivery can get past', async () => {
    const hook = await placedHook()
    const { svc } = pauser(new FakeClock(T0 + 40 * HOUR))

    for (let i = 0; i < 12; i++) await run(svc, hook, T0 + i * 3 * HOUR, { status: 'failed', reason: 'superseded' })
    expect((await pausedOf(hook.hookId)).pausedReason).toBeNull()
  })

  it('holds nothing started before Resume against the hook; a new day-long streak after it pauses again', async () => {
    const hook = await placedHook()
    const clock = new FakeClock(T0 + 30 * HOUR)
    const { svc } = pauser(clock)
    for (let i = 0; i < 10; i++) await run(svc, hook, T0 + i * 3 * HOUR, startFailed)
    const straggler = await run(svc, hook, T0 + 28 * HOUR, { status: 'open' })
    expect((await pausedOf(hook.hookId)).pausedReason).toBe('session_start_failed')

    clock.advance(HOUR)
    await svc.resume(OrgId(DEFAULT_ORG_ID), HookId(hook.hookId))
    // A run admitted before Resume fails late: the cause may already be fixed, so it does not pause again.
    await close(svc, hook, straggler, startFailed)
    expect((await pausedOf(hook.hookId)).pausedReason).toBeNull()

    clock.advance(29 * HOUR)
    for (let i = 0; i < 9; i++) await run(svc, hook, T0 + (32 + i * 3) * HOUR, startFailed)
    expect((await pausedOf(hook.hookId)).pausedReason).toBeNull()
    await run(svc, hook, T0 + 59 * HOUR, startFailed)
    expect((await pausedOf(hook.hookId)).pausedReason).toBe('session_start_failed')
  })

  it('resumes by hand within its organization only, and lists pauses by reason', async () => {
    const hook = await placedHook()
    const clock = new FakeClock(T0 + 40 * HOUR)
    const { svc, converged } = pauser(clock)
    await prisma.hookDef.update({
      where: { id: hook.hookId },
      data: { pausedReason: 'provider_auth_required', pausedAt: new Date(T0) }
    })

    expect((await repo().listPaused(['provider_auth_required'])).map((h) => h.id)).toEqual([hook.hookId])
    expect(await repo().listPaused(['session_limit_reached'])).toEqual([])
    expect(await svc.resume(OrgId('org_someone_else0000000000000'), HookId(hook.hookId))).toBeNull()
    expect(
      await repo().resume(OrgId(DEFAULT_ORG_ID), HookId(hook.hookId), new Date(), { reason: 'out_of_credits' })
    ).toBeNull()

    const resumed = await svc.resume(OrgId(DEFAULT_ORG_ID), HookId(hook.hookId), undefined)
    expect(resumed).toMatchObject({
      id: hook.hookId,
      pausedReason: null,
      pausedAt: null,
      resumedAt: new Date(T0 + 40 * HOUR)
    })
    expect(converged.map((h) => h.id)).toEqual([hook.hookId])
    expect(await svc.resume(OrgId(DEFAULT_ORG_ID), HookId(hook.hookId))).toBeNull()
  })

  it('resumes a session-limit pause once a new month starts, and leaves other causes alone', async () => {
    const limited = await placedHook()
    const signedOut = await placedHook()
    await prisma.hookDef.update({
      where: { id: limited.hookId },
      data: { pausedReason: 'session_limit_reached', pausedAt: new Date('2026-07-20T00:00:00Z') }
    })
    await prisma.hookDef.update({
      where: { id: signedOut.hookId },
      data: { pausedReason: 'provider_auth_required', pausedAt: new Date('2026-07-20T00:00:00Z') }
    })
    const clock = new FakeClock(Date.parse('2026-07-31T23:00:00Z'))
    const { svc, converged } = pauser(clock)

    expect(await svc.sweep()).toBe(0)
    clock.advance(2 * HOUR)
    expect(await svc.sweep()).toBe(1)
    expect(converged.map((h) => h.id)).toEqual([limited.hookId])
    expect((await pausedOf(limited.hookId)).pausedReason).toBeNull()
    expect((await pausedOf(signedOut.hookId)).pausedReason).toBe('provider_auth_required')
  })
})
