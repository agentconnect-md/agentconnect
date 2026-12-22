import { metrics } from '@opentelemetry/api'
import type { MemoryCaptureOutboxStats } from '../store/local-store.js'

/** Low-cardinality metrics of the durable memory capture outbox. */
export interface MemoryCaptureMetrics {
  captureState(
    state: 'completed' | 'failed' | 'ambiguous' | 'retry',
    observation?: {
      /** Age of this durable operation at the transition. */
      ageMs?: number
      /** Batch transitions recovered/expired by one SQLite statement. */
      count?: number
      /** Fixed daemon-authored code only; never an error string. */
      reason?:
        | 'capture_completed'
        | 'retry_exhausted'
        | 'capture_retry'
        | 'restart_retry'
        | 'restart_after_send'
        | 'retention_expired'
    }
  ): void
  outbox(stats: MemoryCaptureOutboxStats, now: number): void
}

const meter = metrics.getMeter('@agentconnect.md/daemon-memory', '1.0.0')
const captureStates = meter.createCounter('agentconnect.memory.capture.transitions', {
  unit: '{transition}',
  description: 'Memory capture terminal/retry transitions'
})
const captureAge = meter.createHistogram('agentconnect.memory.capture.operation_age', {
  unit: 'ms',
  description: 'Age of a durable memory capture at a state transition'
})
const outboxDepth = meter.createHistogram('agentconnect.memory.outbox.depth', {
  unit: '{operation}',
  description: 'Active memory capture operations'
})
const outboxBytes = meter.createHistogram('agentconnect.memory.outbox.bytes', {
  unit: 'By',
  description: 'Bounded turn payload bytes retained in the active capture outbox'
})
const outboxOldestAge = meter.createHistogram('agentconnect.memory.outbox.oldest_age', {
  unit: 'ms',
  description: 'Age of the oldest active memory capture operation'
})
export const defaultMemoryCaptureMetrics: MemoryCaptureMetrics = {
  captureState(state, observation) {
    const attributes = { state, reason: observation?.reason ?? 'none' }
    captureStates.add(observation?.count ?? 1, attributes)
    if (observation?.ageMs !== undefined) captureAge.record(observation.ageMs, attributes)
  },
  outbox(stats, now) {
    outboxDepth.record(stats.activeCount)
    outboxBytes.record(stats.activeBytes)
    outboxOldestAge.record(stats.oldestActiveAt === undefined ? 0 : Math.max(0, now - stats.oldestActiveAt))
  }
}
