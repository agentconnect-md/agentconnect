import { describe, expect, it, vi } from 'vitest'
import { FakeClock } from '../../test/fakes/fake-clock.js'
import { SuggestionCloser, SUGGESTION_CLOSE_INTERVAL_MS } from './suggestion-closer.js'

describe('SuggestionCloser', () => {
  it('closes at start and again on its interval, for rows an older replica wrote since', async () => {
    const clock = new FakeClock()
    const closePendingSuggestions = vi.fn(async () => 0)
    const closer = new SuggestionCloser({ closePendingSuggestions }, clock)
    closer.start()
    await vi.waitFor(() => expect(closePendingSuggestions).toHaveBeenCalledTimes(1))
    await Promise.resolve()
    clock.advance(SUGGESTION_CLOSE_INTERVAL_MS)
    await vi.waitFor(() => expect(closePendingSuggestions).toHaveBeenCalledTimes(2))
    closer.stop()
    clock.advance(SUGGESTION_CLOSE_INTERVAL_MS * 2)
    expect(closePendingSuggestions).toHaveBeenCalledTimes(2)
  })

  it('keeps its interval after a failed pass', async () => {
    const clock = new FakeClock()
    const closePendingSuggestions = vi.fn(async () => 0).mockRejectedValueOnce(new Error('database away'))
    const error = vi.fn()
    const closer = new SuggestionCloser({ closePendingSuggestions }, clock, { info: vi.fn(), error })
    await closer.tick()
    expect(error).toHaveBeenCalledOnce()
    clock.advance(SUGGESTION_CLOSE_INTERVAL_MS)
    await vi.waitFor(() => expect(closePendingSuggestions).toHaveBeenCalledTimes(2))
    closer.stop()
  })
})
