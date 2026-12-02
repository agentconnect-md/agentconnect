import { AsyncLocalStorage } from 'node:async_hooks'

export interface StartupTimings {
  totalMs: number
  /** Wall time per step name, summed over repeats and concurrent roots, in first-seen order. */
  steps: ReadonlyMap<string, number>
  ok: boolean
}

type Now = () => number
const context = new AsyncLocalStorage<{ steps: Map<string, number>; now: Now }>()

// One collector per preparation: steps timed anywhere beneath `work` land in it, and `report` runs on success and failure alike.
export async function collectStartupTimings<T>(
  report: (timings: StartupTimings) => void,
  work: () => Promise<T>,
  now: Now = () => performance.now()
): Promise<T> {
  const steps = new Map<string, number>()
  const started = now()
  let ok = false
  try {
    const result = await context.run({ steps, now }, work)
    ok = true
    return result
  } finally {
    report({ totalMs: now() - started, steps, ok })
  }
}

/** Add a measured duration to the enclosing collector; a no-op outside one. */
export function recordStartupStep(name: string, durationMs: number): void {
  const store = context.getStore()
  if (store) store.steps.set(name, (store.steps.get(name) ?? 0) + durationMs)
}

/** Time one leaf step; steps must not nest, or the summary's remainder goes wrong. */
export async function timeStartupStep<T>(name: string, work: () => Promise<T>): Promise<T> {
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
