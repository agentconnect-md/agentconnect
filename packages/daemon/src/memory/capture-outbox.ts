import { createHash } from 'node:crypto'
import { canonicalAgentMemoryKey } from './keys.js'
import type { LocalStore, MemoryCaptureOutboxRow, MemoryCaptureOutboxStats } from '../store/local-store.js'
import { defaultMemoryCaptureMetrics, type MemoryCaptureMetrics } from './capture-metrics.js'

export const MEMORY_CAPTURE_INPUT_MAX_BYTES = 16 * 1024
export const MEMORY_CAPTURE_OUTPUT_MAX_BYTES = 32 * 1024
export const MEMORY_CAPTURE_MAX_ACTIVE_ITEMS = 10_000
export const MEMORY_CAPTURE_MAX_ACTIVE_BYTES = 64 * 1024 * 1024
export const MEMORY_CAPTURE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1_000

const RETRY_BASE_MS = 1_000
const RETRY_MAX_MS = 60_000
const UNAVAILABLE_RETRY_MS = 5_000
const MAX_CAPTURE_ATTEMPTS = 8
const DRAIN_BATCH = 100

/** The bounded turn a target receives. */
export interface CapturedTurn {
  turnId: string
  sessionId?: string
  input: string
  output: string
}

/** Where the pump delivers, one connection per target. */
export interface MemoryCaptureTargets {
  /** Only these connections' rows are this member's to send. */
  connectionIds(): readonly string[]
  /** Undefined while the target is out of reach: the row is deferred without spending an attempt. A capture must be safe to repeat. */
  captureFor(connectionId: string): ((turn: CapturedTurn) => Promise<void>) | undefined
}

export interface EnqueueMemoryCapture extends CapturedTurn {
  agentId: string
  connectionId: string
  connectionRevision: number
  pluginId: string
}

export type EnqueueMemoryCaptureResult =
  { status: 'inserted' | 'duplicate'; operationId: string } | { status: 'full' | 'conflict'; operationId: string }

export interface MemoryCaptureOutboxOptions {
  now?: () => number
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>
  clearTimer?: (timer: ReturnType<typeof setTimeout>) => void
  metrics?: MemoryCaptureMetrics
  log?: { warn(message: string): void }
  maxActiveItems?: number
  maxActiveBytes?: number
  retryBaseMs?: number
  retryMaxMs?: number
  unavailableRetryMs?: number
  maxCaptureAttempts?: number
  maxAgeMs?: number
}

function boundedIdentity(prefix: string, value: string): string {
  if (value.length > 0 && value.length <= 512) return value
  return `${prefix}:${createHash('sha256').update(value).digest('hex')}`
}

function utf8Head(buf: Buffer, maxBytes: number): string {
  return buf
    .subarray(0, maxBytes)
    .toString('utf8')
    .replace(/\uFFFD+$/, '')
}

function utf8Tail(buf: Buffer, maxBytes: number): string {
  return buf
    .subarray(Math.max(0, buf.length - maxBytes))
    .toString('utf8')
    .replace(/^\uFFFD+/, '')
}

/** Preserve both the opening and conclusion of a response while bounding the
 * copied daemon-local payload on UTF-8 codepoint boundaries. */
export function boundedCaptureText(text: string, maxBytes: number): string {
  const buf = Buffer.from(text)
  if (buf.length <= maxBytes) return text
  const marker = '\n[…capture truncated…]\n'
  const markerBytes = Buffer.byteLength(marker)
  if (maxBytes <= markerBytes) return utf8Head(buf, maxBytes)
  const contentBytes = maxBytes - markerBytes
  const headBytes = Math.ceil(contentBytes / 2)
  return `${utf8Head(buf, headBytes)}${marker}${utf8Tail(buf, contentBytes - headBytes)}`
}

function operationIdFor(input: Pick<EnqueueMemoryCapture, 'agentId' | 'connectionId' | 'turnId'>): string {
  const digest = createHash('sha256')
    .update(input.agentId)
    .update('\0')
    .update(input.connectionId)
    .update('\0')
    .update(input.turnId)
    .digest('hex')
  return `ac:capture:${digest}`
}

function payloadHashFor(input: {
  pluginId: string
  connectionRevision: number
  manifestDigest: string | null
  config: string
  scopeKey: string
  sessionId: string | null
  input: string
  output: string
  idempotency: 'operation-id' | 'none'
}): string {
  return `sha256:${createHash('sha256').update(JSON.stringify(input)).digest('hex')}`
}

function retryDelay(attempts: number, baseMs: number, maxMs: number): number {
  return Math.min(maxMs, baseMs * 2 ** Math.max(0, attempts - 1))
}

/** Durable, single-writer capture pump: the user reply is delivered before `enqueue`, and this worker sends the turn afterward. */
export class MemoryCaptureOutbox {
  private readonly now: () => number
  private readonly setTimer: NonNullable<MemoryCaptureOutboxOptions['setTimer']>
  private readonly clearTimer: NonNullable<MemoryCaptureOutboxOptions['clearTimer']>
  private readonly metrics: MemoryCaptureMetrics
  private timer?: ReturnType<typeof setTimeout>
  private inFlight?: Promise<void>
  /** The post-drain scheduling read. Tracked so `stop()` never leaves it running past close. */
  private scheduling?: Promise<void>
  private running = false
  private wakeRequested = false

  constructor(
    private readonly store: LocalStore,
    private readonly targets: MemoryCaptureTargets,
    private readonly options: MemoryCaptureOutboxOptions = {}
  ) {
    this.now = options.now ?? Date.now
    this.setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms))
    this.clearTimer = options.clearTimer ?? clearTimeout
    this.metrics = options.metrics ?? defaultMemoryCaptureMetrics
  }

  async start(): Promise<void> {
    if (this.running) return
    this.running = true
    const now = this.now()
    this.observeRecovery(await this.store.recoverMemoryCaptures(now, false, this.targets.connectionIds()))
    await this.expire(now)
    await this.observe(now)
    this.wake()
  }

  async stop(): Promise<void> {
    this.running = false
    if (this.timer) {
      this.clearTimer(this.timer)
      this.timer = undefined
    }
    await this.inFlight
    await this.scheduling
  }

  async enqueue(input: EnqueueMemoryCapture): Promise<EnqueueMemoryCaptureResult> {
    const now = this.now()
    await this.expire(now)
    const operationId = operationIdFor(input)
    const existing = await this.store.getMemoryCapture(operationId)
    const boundedInput = boundedCaptureText(input.input, MEMORY_CAPTURE_INPUT_MAX_BYTES)
    const boundedOutput = boundedCaptureText(input.output, MEMORY_CAPTURE_OUTPUT_MAX_BYTES)
    const config = '{}'
    const idempotency = 'operation-id'
    const scopeKey = canonicalAgentMemoryKey(input.agentId)
    const sessionId = input.sessionId ? boundedIdentity('session', input.sessionId) : null
    const manifestDigest = null
    const payloadHash = payloadHashFor({
      pluginId: input.pluginId,
      connectionRevision: input.connectionRevision,
      manifestDigest,
      config,
      scopeKey,
      sessionId,
      input: boundedInput,
      output: boundedOutput,
      idempotency
    })
    const row: MemoryCaptureOutboxRow = {
      operationId,
      turnId: boundedIdentity('turn', input.turnId),
      agentId: input.agentId,
      connectionId: input.connectionId,
      connectionRevision: input.connectionRevision,
      pluginId: input.pluginId,
      manifestDigest,
      config,
      scopeKey,
      sessionId,
      input: boundedInput,
      output: boundedOutput,
      payloadHash,
      payloadBytes: Buffer.byteLength(boundedInput) + Buffer.byteLength(boundedOutput) + Buffer.byteLength(config),
      idempotency,
      state: 'pending',
      attempts: 0,
      backendOperationId: null,
      reasonCode: null,
      nextAttemptAt: now,
      createdAt: now,
      updatedAt: now
    }
    if (!existing) {
      const stats = await this.store.memoryCaptureStats(this.targets.connectionIds())
      const maxItems = this.options.maxActiveItems ?? MEMORY_CAPTURE_MAX_ACTIVE_ITEMS
      const maxBytes = this.options.maxActiveBytes ?? MEMORY_CAPTURE_MAX_ACTIVE_BYTES
      if (stats.activeCount >= maxItems || stats.activeBytes + row.payloadBytes > maxBytes) {
        await this.observe(now)
        return { status: 'full', operationId }
      }
    }
    const status = await this.store.appendMemoryCapture(row)
    await this.observe(now)
    if (status === 'inserted') this.wake()
    return { status, operationId }
  }

  async snapshot(): Promise<MemoryCaptureOutboxStats> {
    return await this.store.memoryCaptureStats(this.targets.connectionIds())
  }

  wake(): void {
    if (!this.running) return
    if (this.timer) {
      this.clearTimer(this.timer)
      this.timer = undefined
    }
    if (this.inFlight) {
      this.wakeRequested = true
      return
    }
    this.timer = this.setTimer(() => {
      this.timer = undefined
      this.inFlight = this.drain().finally(async () => {
        this.inFlight = undefined
        if (this.wakeRequested) {
          this.wakeRequested = false
          this.wake()
        } else {
          this.scheduling = this.scheduleNext().finally(() => (this.scheduling = undefined))
        }
      })
    }, 0)
    this.timer.unref?.()
  }

  private async drain(): Promise<void> {
    for (let i = 0; this.running && i < DRAIN_BATCH; i += 1) {
      const now = this.now()
      await this.expire(now)
      const row = await this.store.nextDueMemoryCapture(now, this.targets.connectionIds())
      if (!row) break
      await this.sendPending(row)
    }
    await this.observe(this.now())
  }

  private async scheduleNext(): Promise<void> {
    if (!this.running || this.timer || this.inFlight) return
    const connectionIds = this.targets.connectionIds()
    const dueAt = await this.store.nextMemoryCaptureDueAt(connectionIds)
    const maintenanceAt = await this.store.nextMemoryCaptureMaintenanceAt(
      this.options.maxAgeMs ?? MEMORY_CAPTURE_MAX_AGE_MS,
      connectionIds
    )
    const nextAt =
      dueAt === undefined ? maintenanceAt : maintenanceAt === undefined ? dueAt : Math.min(dueAt, maintenanceAt)
    if (nextAt === undefined) return
    // Re-check after the awaited reads: a wake may have armed a drain meanwhile.
    if (!this.running || this.timer || this.inFlight) return
    const delay = Math.max(0, nextAt - this.now())
    this.timer = this.setTimer(() => {
      this.timer = undefined
      this.wake()
    }, delay)
    this.timer.unref?.()
  }

  private async sendPending(row: MemoryCaptureOutboxRow): Promise<void> {
    const capture = this.targets.captureFor(row.connectionId)
    const now = this.now()
    if (!capture) {
      await this.store.deferPendingMemoryCapture(
        row.operationId,
        now + (this.options.unavailableRetryMs ?? UNAVAILABLE_RETRY_MS),
        now,
        'connection_unavailable'
      )
      return
    }
    const claimed = await this.store.claimMemoryCapture(row.operationId, now)
    if (!claimed) return
    if (claimed.attempts > (this.options.maxCaptureAttempts ?? MAX_CAPTURE_ATTEMPTS)) {
      await this.finish(claimed, 'failed', 'retry_exhausted')
      return
    }
    try {
      await capture({
        turnId: claimed.turnId,
        ...(claimed.sessionId ? { sessionId: claimed.sessionId } : {}),
        input: claimed.input,
        output: claimed.output
      })
    } catch {
      const failedAt = this.now()
      const delay = retryDelay(
        claimed.attempts,
        this.options.retryBaseMs ?? RETRY_BASE_MS,
        this.options.retryMaxMs ?? RETRY_MAX_MS
      )
      await this.store.retryMemoryCapture(claimed.operationId, failedAt + delay, failedAt, 'capture_retry')
      this.metrics.captureState('retry', {
        ageMs: Math.max(0, failedAt - claimed.createdAt),
        reason: 'capture_retry'
      })
      return
    }
    await this.finish(claimed, 'completed', 'capture_completed')
  }

  private async finish(
    row: Pick<MemoryCaptureOutboxRow, 'operationId' | 'createdAt'>,
    state: 'completed' | 'failed',
    reasonCode: 'capture_completed' | 'retry_exhausted'
  ): Promise<void> {
    const now = this.now()
    if (await this.store.finishMemoryCapture(row.operationId, state, now, reasonCode)) {
      this.metrics.captureState(state, { ageMs: Math.max(0, now - row.createdAt), reason: reasonCode })
      if (state !== 'completed') {
        // Metadata only. Never include errors or turn text.
        this.options.log?.warn(`memory capture ${row.operationId} ended ${state} (${reasonCode})`)
      }
    }
  }

  private async observe(now: number): Promise<void> {
    this.metrics.outbox(await this.store.memoryCaptureStats(this.targets.connectionIds()), now)
  }

  private async expire(now: number): Promise<void> {
    const connectionIds = this.targets.connectionIds()
    this.observeRecovery(await this.store.recoverMemoryCaptures(now, true, connectionIds))
    // Only the state change is this loop's; the terminal row it leaves is the retention
    // rule table's to collect (store/retention.ts).
    // Unscoped, so a row whose target no longer exists is still emptied at the age limit.
    const expired = await this.store.expireMemoryCaptures(
      now - (this.options.maxAgeMs ?? MEMORY_CAPTURE_MAX_AGE_MS),
      now
    )
    if (expired > 0) this.metrics.captureState('failed', { count: expired, reason: 'retention_expired' })
  }

  private observeRecovery(recovered: { retried: number; ambiguous: number }): void {
    if (recovered.retried > 0) {
      this.metrics.captureState('retry', { count: recovered.retried, reason: 'restart_retry' })
    }
    if (recovered.ambiguous > 0) {
      this.metrics.captureState('ambiguous', { count: recovered.ambiguous, reason: 'restart_after_send' })
    }
  }
}
