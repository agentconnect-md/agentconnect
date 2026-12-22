import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { LocalStore, type MemoryCaptureOutboxRow } from '../src/store/local-store.js'
import { openTestStore } from './store-support.js'
import {
  MEMORY_CAPTURE_INPUT_MAX_BYTES,
  MEMORY_CAPTURE_OUTPUT_MAX_BYTES,
  MemoryCaptureOutbox,
  boundedCaptureText,
  type CapturedTurn,
  type MemoryCaptureTargets
} from '../src/memory/capture-outbox.js'
import type { MemoryCaptureMetrics } from '../src/memory/capture-metrics.js'

const connectionId = '11111111-1111-4111-8111-111111111111'

async function store(path?: string): Promise<LocalStore> {
  return await openTestStore({ path: path ?? join(mkdtempSync(join(tmpdir(), 'ac-memory-outbox-')), 'local.sqlite') })
}

function targetsFor(capture?: (turn: CapturedTurn) => Promise<void>): MemoryCaptureTargets {
  return { connectionIds: () => [connectionId], captureFor: () => capture }
}

const metrics: MemoryCaptureMetrics = {
  captureState: vi.fn(),
  outbox: vi.fn()
}

function input() {
  return {
    agentId: 'bot-a',
    connectionId,
    connectionRevision: 1,
    pluginId: 'ai.example.memory',
    turnId: 'turn-1',
    sessionId: 'session-1',
    input: 'remember the deploy region',
    output: 'We deploy in sea.'
  }
}

describe('MemoryCaptureOutbox', () => {
  it('persists before send, then empties the completed row and keeps it for deduplication', async () => {
    const capture = vi.fn(async () => {})
    const db = await store()
    const outbox = new MemoryCaptureOutbox(db, targetsFor(capture), { metrics })
    await outbox.start()
    const queued = await outbox.enqueue(input())
    expect(queued.status).toBe('inserted')
    await vi.waitFor(async () => expect((await db.getMemoryCapture(queued.operationId))?.state).toBe('completed'))
    expect(capture).toHaveBeenCalledWith({
      turnId: 'turn-1',
      sessionId: 'session-1',
      input: 'remember the deploy region',
      output: 'We deploy in sea.'
    })
    expect(await db.getMemoryCapture(queued.operationId)).toMatchObject({ input: '', output: '', payloadBytes: 0 })
    expect((await outbox.enqueue(input())).status).toBe('duplicate')
    await outbox.stop()
    await db.close()
  })

  it('retries a failed capture, and gives up after the attempt limit', async () => {
    const db = await store()
    const flaky = vi.fn(async () => {}).mockRejectedValueOnce(new Error('temporary'))
    const outbox = new MemoryCaptureOutbox(db, targetsFor(flaky), { metrics, retryBaseMs: 5, retryMaxMs: 5 })
    await outbox.start()
    const queued = await outbox.enqueue(input())
    await vi.waitFor(async () => expect((await db.getMemoryCapture(queued.operationId))?.state).toBe('completed'))
    expect(flaky).toHaveBeenCalledTimes(2)
    await outbox.stop()

    const failing = vi.fn(async () => {
      throw new Error('permanent')
    })
    const limited = new MemoryCaptureOutbox(db, targetsFor(failing), {
      metrics,
      retryBaseMs: 5,
      retryMaxMs: 5,
      maxCaptureAttempts: 2
    })
    await limited.start()
    const doomed = await limited.enqueue({ ...input(), turnId: 'turn-2' })
    await vi.waitFor(async () =>
      expect(await db.getMemoryCapture(doomed.operationId)).toMatchObject({
        state: 'failed',
        reasonCode: 'retry_exhausted',
        input: '',
        output: ''
      })
    )
    expect(failing).toHaveBeenCalledTimes(2)
    await limited.stop()
    await db.close()
  })

  it('recovers a sending row across restart before its targets are known', async () => {
    const path = join(mkdtempSync(join(tmpdir(), 'ac-memory-restart-')), 'local.sqlite')
    let db = await store(path)
    const base: MemoryCaptureOutboxRow = {
      operationId: 'op-idempotent',
      turnId: 'turn-a',
      agentId: 'bot-a',
      connectionId,
      connectionRevision: 1,
      pluginId: 'ai.example.memory',
      config: '{}',
      scopeKey: 'ac:agent:bot-a',
      input: 'in',
      output: 'out',
      payloadHash: 'sha256:' + 'c'.repeat(64),
      payloadBytes: 5,
      idempotency: 'operation-id',
      state: 'sending',
      attempts: 1,
      nextAttemptAt: 1,
      createdAt: 1,
      updatedAt: 1
    }
    expect(await db.appendMemoryCapture(base)).toBe('inserted')
    expect(
      await db.appendMemoryCapture({
        ...base,
        operationId: 'op-none',
        turnId: 'turn-b',
        idempotency: 'none'
      })
    ).toBe('inserted')
    expect(await db.recoverMemoryCaptures(10, true)).toEqual({ retried: 0, ambiguous: 0 })
    await db.close()

    db = await store(path)
    const outbox = new MemoryCaptureOutbox(
      db,
      { connectionIds: () => [], captureFor: () => undefined },
      { metrics, now: () => 10 }
    )
    await outbox.start()
    expect((await db.getMemoryCapture('op-idempotent'))?.state).toBe('pending')
    expect(await db.getMemoryCapture('op-none')).toMatchObject({
      state: 'ambiguous',
      config: '{}',
      input: '',
      output: '',
      payloadBytes: 0
    })
    await outbox.stop()
    await db.close()
  })

  it('processes only the connections this member holds', async () => {
    const capture = vi.fn(async () => {})
    const db = await store()
    const foreign: MemoryCaptureOutboxRow = {
      operationId: 'foreign-operation',
      turnId: 'foreign-turn',
      agentId: 'bot-b',
      connectionId: '22222222-2222-4222-8222-222222222222',
      connectionRevision: 1,
      pluginId: 'ai.example.memory',
      config: '{}',
      scopeKey: 'ac:agent:bot-b',
      input: 'foreign input',
      output: 'foreign output',
      payloadHash: 'sha256:' + 'd'.repeat(64),
      payloadBytes: 27,
      idempotency: 'operation-id',
      state: 'pending',
      attempts: 0,
      nextAttemptAt: 0,
      createdAt: Date.now(),
      updatedAt: 0
    }
    expect(await db.appendMemoryCapture(foreign)).toBe('inserted')
    const outbox = new MemoryCaptureOutbox(db, targetsFor(capture), {
      metrics
    })
    try {
      await outbox.start()
      const queued = await outbox.enqueue(input())
      await vi.waitFor(async () => expect((await db.getMemoryCapture(queued.operationId))?.state).toBe('completed'))
      expect(await db.getMemoryCapture(foreign.operationId)).toMatchObject({ state: 'pending', nextAttemptAt: 0 })
      expect(capture).toHaveBeenCalledTimes(1)
    } finally {
      await outbox.stop()
      await db.close()
    }
  })

  it('deduplicates stable turns, rejects a full queue, and truncates valid UTF-8', async () => {
    const capture = vi.fn(async () => {})
    const db = await store()
    const outbox = new MemoryCaptureOutbox(db, targetsFor(capture), {
      metrics,
      maxActiveItems: 1
    })
    const large = {
      ...input(),
      input: '€'.repeat(MEMORY_CAPTURE_INPUT_MAX_BYTES),
      output: '™'.repeat(MEMORY_CAPTURE_OUTPUT_MAX_BYTES)
    } as const
    const first = await outbox.enqueue(large)
    expect(first.status).toBe('inserted')
    expect((await outbox.enqueue(large)).status).toBe('duplicate')
    expect((await outbox.enqueue(input())).status).toBe('conflict')
    expect((await outbox.enqueue({ ...input(), turnId: 'turn-2' })).status).toBe('full')
    const row = (await db.getMemoryCapture(first.operationId))!
    expect(Buffer.byteLength(row.input)).toBeLessThanOrEqual(MEMORY_CAPTURE_INPUT_MAX_BYTES)
    expect(Buffer.byteLength(row.output)).toBeLessThanOrEqual(MEMORY_CAPTURE_OUTPUT_MAX_BYTES)
    expect(row.input).not.toContain('\uFFFD')
    expect(row.output).not.toContain('\uFFFD')
    expect(boundedCaptureText('abc', 3)).toBe('abc')
    await db.close()
  })

  it('schedules age expiry even while the queue is otherwise quiet', async () => {
    const db = await store()
    const outbox = new MemoryCaptureOutbox(db, targetsFor(), {
      metrics,
      maxAgeMs: 30,
      unavailableRetryMs: 1_000
    })
    try {
      const queued = await outbox.enqueue(input())
      await outbox.start()
      await vi.waitFor(
        async () => expect((await db.getMemoryCapture(queued.operationId))?.reasonCode).toBe('retention_expired'),
        {
          timeout: 500,
          interval: 5
        }
      )
      // The terminal row it leaves is the retention rule table's to drop, not this loop's.
      expect((await db.getMemoryCapture(queued.operationId))?.state).toBe('failed')
    } finally {
      await outbox.stop()
      await db.close()
    }
  })

  it('empties an aged row whose target no longer exists', async () => {
    const db = await store()
    const queued = await new MemoryCaptureOutbox(db, targetsFor(), { metrics, now: () => 0 }).enqueue(input())
    const outbox = new MemoryCaptureOutbox(db, { connectionIds: () => [], captureFor: () => undefined }, { metrics })
    await outbox.start()
    expect(await db.getMemoryCapture(queued.operationId)).toMatchObject({
      state: 'failed',
      reasonCode: 'retention_expired',
      input: '',
      output: ''
    })
    await outbox.stop()
    await db.close()
  })
})
