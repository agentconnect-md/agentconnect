import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { LocalStore } from '../src/store/local-store.js'
import { MemoryCaptureOutbox } from '../src/memory/capture-outbox.js'
import type { MemoryCaptureMetrics } from '../src/memory/capture-metrics.js'
import {
  MANAGED_DISTILL_PLUGIN_ID,
  managedDistillCapture,
  managedDistillConnectionId,
  managedDistillTargets
} from '../src/memory/managed-distill-outbox.js'

const metrics: MemoryCaptureMetrics = {
  captureState: vi.fn(),
  outbox: vi.fn()
}

async function store(): Promise<LocalStore> {
  return await LocalStore.open(join(mkdtempSync(join(tmpdir(), 'ac-managed-distill-')), 'local.sqlite'))
}

describe('managed distillation through the capture outbox', () => {
  it('waits without spending attempts while the sandbox is down, then distills once it is bound', async () => {
    let bound = false
    const distill = vi.fn(async () => {})
    const db = await store()
    const outbox = new MemoryCaptureOutbox(
      db,
      managedDistillTargets({ agentIds: () => ['bot-a'], reachable: () => bound, distill }),
      { metrics, unavailableRetryMs: 5 }
    )
    outbox.start()
    const queued = await outbox.enqueue(
      managedDistillCapture({ agentId: 'bot-a', turnId: 'turn-1', sessionId: 'sess-1', input: 'hi', output: 'hello' })
    )
    expect(queued.status).toBe('inserted')
    // Deferred, not attempted: the pump found the home out of reach and kept the row pending.
    await vi.waitFor(async () =>
      expect((await db.getMemoryCapture(queued.operationId))?.reasonCode).toBe('connection_unavailable')
    )
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(distill).not.toHaveBeenCalled()
    expect(await db.getMemoryCapture(queued.operationId)).toMatchObject({
      state: 'pending',
      attempts: 0,
      connectionId: managedDistillConnectionId('bot-a'),
      pluginId: MANAGED_DISTILL_PLUGIN_ID
    })

    // The sandbox binds: the daemon wakes the pump, and the deferred turn is distilled exactly once.
    bound = true
    outbox.wake()
    await vi.waitFor(async () => expect((await db.getMemoryCapture(queued.operationId))?.state).toBe('completed'))
    expect(distill).toHaveBeenCalledTimes(1)
    expect(distill).toHaveBeenCalledWith('bot-a', {
      turnId: 'turn-1',
      sessionId: 'sess-1',
      input: 'hi',
      output: 'hello'
    })
    // The same turn enqueued again is the same operation.
    expect(
      (
        await outbox.enqueue(
          managedDistillCapture({
            agentId: 'bot-a',
            turnId: 'turn-1',
            sessionId: 'sess-1',
            input: 'hi',
            output: 'hello'
          })
        )
      ).status
    ).toBe('duplicate')
    await outbox.stop()
    await db.close()
  })

  it('drains only the agents this member holds', () => {
    const targets = managedDistillTargets({
      agentIds: () => ['bot-a'],
      reachable: (agentId) => agentId === 'bot-a',
      distill: async () => {}
    })
    expect(targets.connectionIds()).toEqual([managedDistillConnectionId('bot-a')])
    expect(targets.captureFor(managedDistillConnectionId('bot-a'))).toBeTypeOf('function')
    expect(targets.captureFor(managedDistillConnectionId('bot-b'))).toBeUndefined()
  })
})
