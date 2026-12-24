import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@/lib/api'
import { ArtifactFetchError } from '@/lib/artifact-download'
import { failurePasses, loadFailureOf, within } from './load-failure'

describe('loadFailureOf', () => {
  it.each([
    [new TypeError('Failed to fetch'), 'unreachable'],
    [new DOMException('late', 'TimeoutError'), 'unreachable'],
    ...[408, 429, 500, 502, 503, 504].map((status) => [new ApiError('x', status), 'server'] as const),
    // An expired signature: the next read signs again.
    [new ArtifactFetchError('a.txt', 403), 'server'],
    [new ArtifactFetchError('a.txt', 503), 'server'],
    [new ApiError('moved', 409, 'ARTIFACT_SHARE_REVISION_CHANGED'), 'server']
  ] as const)('waits out %s', (error, failure) => {
    expect(loadFailureOf(error)).toBe(failure)
    expect(failurePasses(loadFailureOf(error))).toBe(true)
  })

  it.each([
    [new ApiError('x', 404), 'gone'],
    [new ArtifactFetchError('a.txt', 404), 'gone'],
    [new ApiError('x', 403), 'denied'],
    [new ApiError('x', 400), 'refused']
  ] as const)('takes %s as final', (error, failure) => {
    expect(loadFailureOf(error)).toBe(failure)
    expect(failurePasses(loadFailureOf(error))).toBe(false)
  })
})

describe('within', () => {
  beforeEach(() => void vi.useFakeTimers())
  afterEach(() => void vi.useRealTimers())

  it('fails a read nobody answers', async () => {
    const read = within(new Promise<never>(() => undefined), 1_000).catch(loadFailureOf)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(await read).toBe('unreachable')
  })

  it('leaves no timer behind an answered one', async () => {
    expect(await within(Promise.resolve('ok'), 1_000)).toBe('ok')
    expect(vi.getTimerCount()).toBe(0)
  })
})
