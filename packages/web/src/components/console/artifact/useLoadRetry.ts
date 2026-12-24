'use client'

// Reads that open an artifact, tried again by themselves while waiting can help (artifacts.md §11.8).
import { useCallback, useEffect, useRef, useState } from 'react'
import { failurePasses, loadFailureOf, type LoadFailure } from '@/lib/load-failure'
import { useEmbedded } from './artifact-report'

/** The pauses between tries, about a minute and a half in all. */
export const RETRY_MS = [1_000, 2_000, 4_000, 8_000, 15_000, 30_000, 30_000] as const
/** No further try is made this long after the first failure, however slowly each one failed. */
export const RETRY_LIMIT_MS = 120_000
/** The least time between a failure and the try a returning network or tab brings. */
const WAKE_GAP_MS = 2_000
const WAKE_MS = 300

/** What a viewer says once trying has stopped; `retry` is absent where it cannot help. */
export interface LoadProblem {
  failure: LoadFailure
  retry?: () => void
}

const shown = () => document.visibilityState !== 'hidden'
/** Spread over ±20%, so consoles that failed together do not return together. */
const spread = (ms: number) => ms * (0.8 + Math.random() * 0.4)

/** Tries `reload` again after `error`; null while it still may succeed, which a viewer shows as loading. */
export function useLoadRetry({
  error,
  busy,
  reload
}: {
  /** The last read's error, kept while the next one runs; undefined once there is something to show. */
  error: unknown
  busy: boolean
  reload: () => void
}): LoadProblem | null {
  // An embedder hears of a failure at once and offers its own way to try again.
  const automatic = !useEmbedded()
  const failure = error === undefined ? null : loadFailureOf(error)
  const passes = failure !== null && failurePasses(failure)
  const [stopped, setStopped] = useState(false)
  const [woken, setWoken] = useState(0)
  const series = useRef({ error: undefined as unknown, pending: false, failures: 0, since: 0, last: 0, wake: false })
  const latest = useRef(reload)
  useEffect(() => {
    latest.current = reload
  })

  useEffect(() => {
    const run = series.current
    if (error === undefined) {
      series.current = { error: undefined, pending: false, failures: 0, since: 0, last: 0, wake: false }
      setStopped(false)
      return
    }
    if (busy) run.pending = true
    if (!passes || busy || stopped || !automatic) return
    // A read may fail twice with one error object, so a finished read counts as well as a new error.
    if (run.pending || run.error !== error) {
      const now = Date.now()
      if (run.failures === 0) run.since = now
      run.error = error
      run.pending = false
      run.failures++
      run.last = now
      run.wake = false
    }
    const pause = RETRY_MS[run.failures - 1]
    if (!run.wake && (pause === undefined || Date.now() - run.since >= RETRY_LIMIT_MS)) return setStopped(true)
    // A tab nobody looks at asks for nothing; showing it wakes the read.
    if (!shown()) return
    const wait = run.wake ? Math.max(WAKE_MS, run.last + WAKE_GAP_MS - Date.now()) : spread(pause!)
    const timer = window.setTimeout(() => {
      // The tab may have been hidden, or the limit reached, during the pause; showing the tab starts over.
      if (!shown()) return
      if (!run.wake && Date.now() - run.since >= RETRY_LIMIT_MS) return setStopped(true)
      latest.current()
    }, wait)
    return () => window.clearTimeout(timer)
  }, [error, passes, busy, stopped, automatic, woken])

  useEffect(() => {
    if (!passes || !automatic) return
    const wake = () => {
      if (!shown()) return
      series.current = { ...series.current, failures: 0, wake: true }
      setStopped(false)
      setWoken((n) => n + 1)
    }
    window.addEventListener('online', wake)
    document.addEventListener('visibilitychange', wake)
    return () => {
      window.removeEventListener('online', wake)
      document.removeEventListener('visibilitychange', wake)
    }
  }, [passes, automatic])

  const retry = useCallback(() => {
    series.current = { ...series.current, failures: 0 }
    setStopped(false)
    latest.current()
  }, [])
  if (failure === null) return null
  if (!passes) return { failure }
  return stopped || (!automatic && !busy) ? { failure, retry } : null
}

export interface Loaded<T> {
  data: T | undefined
  /** The last read's error, also while the next one runs. */
  error: unknown
  problem: LoadProblem | null
  reload: () => void
}

/** Runs `load`, again whenever it changes, with `useLoadRetry`; null loads nothing. */
export function useLoaded<T>(load: ((signal: AbortSignal) => Promise<T>) | null): Loaded<T> {
  const [run, setRun] = useState(0)
  const [settled, setSettled] = useState<{ load: typeof load; run: number; data?: T; error?: unknown } | null>(null)
  useEffect(() => {
    if (!load) return
    const controller = new AbortController()
    const settle = (result: { data?: T; error?: unknown }) => {
      if (!controller.signal.aborted) setSettled({ load, run, ...result })
    }
    load(controller.signal).then(
      (data) => settle({ data }),
      (error: unknown) => settle({ error: error ?? new Error('unknown failure') })
    )
    return () => controller.abort()
  }, [load, run])
  // A new `load` is pending on its first render, before the effect can run it.
  const held = settled?.load === load ? settled : null
  const reload = useCallback(() => setRun((n) => n + 1), [])
  const problem = useLoadRetry({ error: held?.error, busy: load !== null && held?.run !== run, reload })
  return { data: held?.data, error: held?.error, problem, reload }
}
