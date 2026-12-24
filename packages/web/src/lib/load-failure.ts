// Why opening an artifact failed (artifacts.md §11.8): the first two pass by themselves, the rest never do.
import { ApiError } from '@/lib/api'

export type LoadFailure = 'unreachable' | 'server' | 'gone' | 'denied' | 'refused'

/** How long one read may stay unanswered before it counts as failed. */
export const READ_TIMEOUT_MS = 30_000

/** `promise`, or a `TimeoutError` when it has not settled in time. */
export async function within<T>(promise: Promise<T>, ms = READ_TIMEOUT_MS): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new DOMException('no answer in time', 'TimeoutError')), ms)
  })
  try {
    return await Promise.race([promise, late])
  } finally {
    clearTimeout(timer)
  }
}

/** The store's status on a failed file read, known by name so this file needs no import of the reader. */
function storeStatus(error: unknown): number | undefined {
  if (!(error instanceof Error) || error.name !== 'ArtifactFetchError') return undefined
  return (error as Error & { status?: number }).status
}

export function loadFailureOf(error: unknown): LoadFailure {
  const stored = storeStatus(error)
  // The store also refuses an expired or skewed signature, which the next read signs again.
  if (stored !== undefined) return stored === 404 || stored === 410 ? 'gone' : 'server'
  if (error instanceof ApiError) {
    const { status } = error
    // The share page is already reading the newer revision.
    if (error.code === 'ARTIFACT_SHARE_REVISION_CHANGED') return 'server'
    if (status === 404 || status === 410) return 'gone'
    if (status === 401 || status === 403) return 'denied'
    if (status === 0 || status === 408 || status === 425 || status === 429 || status >= 500) return 'server'
    return 'refused'
  }
  // `fetch` rejects with a TypeError when no answer arrived at all.
  if (error instanceof TypeError || (error instanceof DOMException && error.name === 'TimeoutError'))
    return 'unreachable'
  return 'server'
}

/** Whether waiting can help. */
export function failurePasses(failure: LoadFailure): boolean {
  return failure === 'unreachable' || failure === 'server'
}
