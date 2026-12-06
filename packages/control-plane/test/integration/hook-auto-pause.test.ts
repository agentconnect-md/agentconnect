// A hook pauses after a streak of session-start failures, counts what the relay withholds, and resumes with a fresh streak (#4197).
import { describe, it, expect, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import { prisma } from '../setup.db.js'
import { seedDaemon, seedAgent } from '../fixtures/seed.js'
import { PgHookRepo } from '../../src/persistence/repositories/hook.repo.js'
import { handleHookReport } from '../../src/ws/handlers/index.js'
import { HookAutoPause, HOOK_PAUSE_MIN_SPAN_MS, HOOK_PAUSE_STREAK } from '../../src/hooks/hook-auto-pause.js'
import { AgentId, HookId, OrgId } from '../../src/domain/ids.js'
import { systemClock } from '../../src/domain/clock.js'
import type { DaemonConnection } from '../../src/ws/connection.js'
import type { DaemonWsDeps } from '../../src/ws/deps.js'
import type { HookRecord } from '../../src/persistence/ports.js'
import type { AnyFrame } from '@agentconnect.md/protocol'
import { DEFAULT_ORG_ID } from '../../prisma/seed.js'

const DAEMON = 'd1d1d1d1-dddd-4ddd-8ddd-dddddddddddd'
const T0 = Date.parse('2026-07-03T09:00:00.000Z')
/** Spaces a full streak across exactly the least span that may pause. */
const STEP_MS = HOOK_PAUSE_MIN_SPAN_MS / (HOOK_PAUSE_STREAK - 1)

const repo = () => new PgHookRepo(prisma)

async function placedHook(): Promise<{ agentId: string; hookId: string }> {
  await seedDaemon(prisma, DAEMON)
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

/** One delivery through the real stores: the relay's accept, then the daemon's completion through the real handler. */
async function run(
  h: { agentId: string; hookId: string },
  n: number,
  at: number,
  outcome: { status: 'success' | 'failed'; reason?: string },
  broadcast: (hook: HookRecord) => Promise<void> = async () => {}
): Promise<void> {
  const deliveryKey = `d-${n}`
  await repo().recordDelivery(HookId(h.hookId), { deliveryKey, firedAt: new Date(at), status: 'accepted' })
  const frame = {
    v: 1,
    id: randomUUID(),
    ts: new Date().toISOString(),
    type: 'hook/report',
    payload: { hookId: h.hookId, agentId: h.agentId, deliveryKey, ...outcome }
  } as AnyFrame
  const hookAutoPause = new HookAutoPause({ hooks: repo(), broadcast, clock: systemClock })
  const deps = { hook: repo(), clock: systemClock, hookAutoPause } as unknown as DaemonWsDeps
  const conn = { daemonId: DAEMON, orgId: DEFAULT_ORG_ID, replyTo: vi.fn(), sendError: vi.fn() }
  await handleHookReport(frame, conn as unknown as DaemonConnection, deps)
  expect(conn.sendError).not.toHaveBeenCalled()
}

const START_FAILED = { status: 'failed', reason: 'session_start_failed' } as const
const paused = async (hookId: string) => (await repo().getUnscoped(HookId(hookId)))!.paused ?? null

describe('hook automatic pause', () => {
  it('pauses on the run that completes the streak, records why, and re-converges the pool once', async () => {
    const h = await placedHook()
    const broadcast = vi.fn(async (_hook: HookRecord) => {})
    for (let n = 0; n < HOOK_PAUSE_STREAK - 1; n++) await run(h, n, T0 + n * STEP_MS, START_FAILED, broadcast)
    expect(await paused(h.hookId)).toBeNull()
    expect(broadcast).not.toHaveBeenCalled()

    await run(h, HOOK_PAUSE_STREAK - 1, T0 + (HOOK_PAUSE_STREAK - 1) * STEP_MS, START_FAILED, broadcast)

    expect(await paused(h.hookId)).toMatchObject({
      reason: 'session_start_failed',
      streak: HOOK_PAUSE_STREAK,
      deliveries: 0
    })
    expect(broadcast).toHaveBeenCalledTimes(1)
    expect(broadcast.mock.calls[0]![0]).toMatchObject({ id: h.hookId, enabled: true })
  })

  it('does not pause a burst that fits inside one short outage', async () => {
    const h = await placedHook()
    for (let n = 0; n < HOOK_PAUSE_STREAK * 2; n++) await run(h, n, T0 + n * 1_000, START_FAILED)
    expect(await paused(h.hookId)).toBeNull()
  })

  it('starts the streak again after a successful run', async () => {
    const h = await placedHook()
    for (let n = 0; n < HOOK_PAUSE_STREAK - 1; n++) await run(h, n, T0 + n * STEP_MS, START_FAILED)
    await run(h, HOOK_PAUSE_STREAK - 1, T0 + (HOOK_PAUSE_STREAK - 1) * STEP_MS, { status: 'success' })
    await run(h, HOOK_PAUSE_STREAK, T0 + HOOK_PAUSE_STREAK * STEP_MS, START_FAILED)
    expect(await paused(h.hookId)).toBeNull()
  })

  it('does not count a failure with another cause toward the streak', async () => {
    const h = await placedHook()
    for (let n = 0; n < HOOK_PAUSE_STREAK - 1; n++) await run(h, n, T0 + n * STEP_MS, START_FAILED)
    await run(h, HOOK_PAUSE_STREAK - 1, T0 + (HOOK_PAUSE_STREAK - 1) * STEP_MS, {
      status: 'failed',
      reason: 'cancelled'
    })
    await run(h, HOOK_PAUSE_STREAK, T0 + HOOK_PAUSE_STREAK * STEP_MS, START_FAILED)
    expect(await paused(h.hookId)).toBeNull()
  })

  it('counts deliveries withheld while paused without writing runs, and ignores them once resumed', async () => {
    const h = await placedHook()
    for (let n = 0; n < HOOK_PAUSE_STREAK; n++) await run(h, n, T0 + n * STEP_MS, START_FAILED)
    const before = await prisma.hookRun.count({ where: { hookId: h.hookId } })

    await repo().countPausedDelivery(HookId(h.hookId))
    await repo().countPausedDelivery(HookId(h.hookId))
    expect(await paused(h.hookId)).toMatchObject({ deliveries: 2 })
    expect(await prisma.hookRun.count({ where: { hookId: h.hookId } })).toBe(before)

    const resumed = await repo().resume(OrgId(DEFAULT_ORG_ID), HookId(h.hookId), new Date())
    expect(resumed).toMatchObject({ enabled: true, paused: null })
    await repo().countPausedDelivery(HookId(h.hookId))
    expect((await prisma.hookDef.findUniqueOrThrow({ where: { id: h.hookId } })).pausedDeliveries).toBe(0)
  })

  it('needs a whole new streak after a resume', async () => {
    const h = await placedHook()
    for (let n = 0; n < HOOK_PAUSE_STREAK; n++) await run(h, n, T0 + n * STEP_MS, START_FAILED)
    const resumedAt = T0 + HOOK_PAUSE_STREAK * STEP_MS
    await repo().resume(OrgId(DEFAULT_ORG_ID), HookId(h.hookId), new Date(resumedAt))

    for (let n = 1; n < HOOK_PAUSE_STREAK; n++) await run(h, 100 + n, resumedAt + n * STEP_MS, START_FAILED)
    expect(await paused(h.hookId)).toBeNull()
    await run(h, 200, resumedAt + HOOK_PAUSE_STREAK * STEP_MS, START_FAILED)
    expect(await paused(h.hookId)).toMatchObject({ streak: HOOK_PAUSE_STREAK })
  })

  it('leaves a hook its owner disabled alone', async () => {
    const h = await placedHook()
    for (let n = 0; n < HOOK_PAUSE_STREAK - 1; n++) await run(h, n, T0 + n * STEP_MS, START_FAILED)
    await prisma.hookDef.update({ where: { id: h.hookId }, data: { enabled: false } })
    await run(h, HOOK_PAUSE_STREAK - 1, T0 + (HOOK_PAUSE_STREAK - 1) * STEP_MS, START_FAILED)
    expect(await paused(h.hookId)).toBeNull()
  })
})
