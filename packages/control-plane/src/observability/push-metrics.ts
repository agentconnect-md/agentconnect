// Mobile push metrics (mobile-push.md §3.4): labels carry a provider and an outcome only, never a token, user, session or title.
import { metrics, type BatchObservableResult } from '@opentelemetry/api'

export type PushDeliveryOutcome = 'sent' | 'unregistered' | 'retry' | 'credentials' | 'rejected' | 'expired' | 'error'

/** What the worker reports; tests pass a recorder. */
export interface PushMetrics {
  deliveryResult(provider: string, result: PushDeliveryOutcome): void
  triggerLag(ms: number): void
}

const meter = metrics.getMeter('@agentconnect.md/control-plane-push', '1.0.0')

const deliveryResults = meter.createCounter('agentconnect.push.delivery.result', {
  unit: '{delivery}',
  description:
    'Provider answers to push deliveries by provider and result: sent, unregistered (device removed), retry, credentials (transport paused), rejected, expired (dropped unsent) or error'
})
const triggerLag = meter.createHistogram('agentconnect.push.trigger.lag', {
  unit: 'ms',
  description: 'How long a due push trigger waited for a worker to evaluate it, after its grace period'
})

export const pushMetrics: PushMetrics = {
  deliveryResult(provider, result) {
    deliveryResults.add(1, { provider, result })
  },
  triggerLag(ms) {
    triggerLag.record(Math.max(0, ms))
  }
}

export interface PushDeviceMetricsHandle {
  /** Unregister the callback; runs before Prisma disconnects. */
  stop(): void
}

/** `agentconnect.push.devices.active{provider}`: one indexed count per collection. */
export function registerPushDeviceMetrics(deps: {
  devicesByProvider(): Promise<Array<{ provider: string; count: number }>>
  log?: { warn(obj: unknown, msg?: string): void }
}): PushDeviceMetricsHandle {
  const gauge = meter.createObservableGauge('agentconnect.push.devices.active', {
    unit: '{device}',
    description: 'Registered push devices by provider, across every organization'
  })
  let stopped = false
  const callback = async (result: BatchObservableResult): Promise<void> => {
    if (stopped) return
    let rows: Array<{ provider: string; count: number }>
    try {
      rows = await deps.devicesByProvider()
    } catch (err) {
      deps.log?.warn({ err }, 'push-metrics: device count failed, skipping this collection')
      return
    }
    if (stopped) return
    for (const row of rows) result.observe(gauge, row.count, { provider: row.provider })
  }
  meter.addBatchObservableCallback(callback, [gauge])
  return {
    stop() {
      stopped = true
      meter.removeBatchObservableCallback(callback, [gauge])
    }
  }
}
