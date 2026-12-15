import { AsyncLocalStorage } from 'node:async_hooks'

/** The closed step vocabulary, so the names stay bounded if they later label a metric. */
export type StartupStep =
  | 'queue'
  | 'channel'
  | 'credential'
  | 'cache-plan'
  | 'clone'
  | 'derive'
  | 'git-config'
  | 'bundle-refs'
  | 'fsck'
  | 'submodules'
  | 'branch'
  | 'checkout'
  | 'skills'

export interface StartupTimings {
  totalMs: number
  /** Wall time per step name, summed over repeats and concurrent roots, in first-seen order. */
  steps: ReadonlyMap<StartupStep, number>
  ok: boolean
}

type Now = () => number
const context = new AsyncLocalStorage<{ steps: Map<StartupStep, number>; now: Now }>()

// One collector per preparation: steps timed anywhere beneath `work` land in it; a synchronous throw from `work` passes through unreported.
export function collectStartupTimings<T>(
  report: (timings: StartupTimings) => void,
  work: () => Promise<T>,
  now: Now = () => performance.now()
): Promise<T> {
  const steps = new Map<StartupStep, number>()
  const started = now()
  const settle = (ok: boolean) => report({ totalMs: now() - started, steps, ok })
  return context.run({ steps, now }, work).then(
    (result) => {
      settle(true)
      return result
    },
    (err: unknown) => {
      settle(false)
      throw err
    }
  )
}

/** Add a measured duration to the enclosing collector; a no-op outside one. */
export function recordStartupStep(name: StartupStep, durationMs: number): void {
  const store = context.getStore()
  if (store) store.steps.set(name, (store.steps.get(name) ?? 0) + durationMs)
}

/** Time one leaf step; steps must not nest, or the summary's remainder goes wrong. */
export async function timeStartupStep<T>(name: StartupStep, work: () => Promise<T>): Promise<T> {
  const store = context.getStore()
  if (!store) return await work()
  const started = store.now()
  try {
    return await work()
  } finally {
    store.steps.set(name, (store.steps.get(name) ?? 0) + store.now() - started)
  }
}

/** The clock of the enclosing collector, for a duration measured across a callback boundary. */
export function startupTimingsNow(): number | undefined {
  return context.getStore()?.now()
}

/** `clone 2100ms, checkout 4300ms, other 120ms`; `other` is the unattributed remainder, floored at zero since concurrent roots sum. */
export function formatStartupTimings(timings: StartupTimings): string {
  const parts = [...timings.steps].map(([name, ms]) => `${name} ${Math.round(ms)}ms`)
  const attributed = [...timings.steps.values()].reduce((sum, ms) => sum + ms, 0)
  parts.push(`other ${Math.round(Math.max(0, timings.totalMs - attributed))}ms`)
  return parts.join(', ')
}
