import { describe, expect, it } from 'vitest'
import { FakeClock } from '../../test/fakes/fake-clock.js'
import {
  HANDBOOK_INDEX_SWEEP_INTERVAL_MS,
  HANDBOOK_INDEX_SWEEP_MARGIN_MS,
  HandbookIndexSweeper
} from './handbook-index-sweeper.js'

type Call = { since?: Date; after?: string; limit?: number; now?: Date }

function fakeRepo(batches: { pages: number; last: string | null }[]) {
  const calls: Call[] = []
  return {
    calls,
    indexStalePages: async (input: Call = {}) => {
      calls.push(input)
      return batches.shift() ?? { pages: 0, last: null }
    }
  }
}

const START = Date.parse('2026-12-19T12:00:00Z')

describe('HandbookIndexSweeper', () => {
  it('reads every page on its first pass, batch after batch by id, and stops at a short batch', async () => {
    const repo = fakeRepo([
      { pages: 2, last: 'b' },
      { pages: 2, last: 'd' },
      { pages: 1, last: 'e' }
    ])
    const sweeper = new HandbookIndexSweeper(repo, new FakeClock(START), undefined, { intervalMs: 1000, batch: 2 })
    await sweeper.tick()
    sweeper.stop()
    expect(repo.calls.map((call) => [call.since, call.after, call.limit])).toEqual([
      [undefined, undefined, 2],
      [undefined, 'b', 2],
      [undefined, 'd', 2]
    ])
    expect(repo.calls[0]!.now).toEqual(new Date(START))
  })

  it('looks only at pages written since the pass before, less a margin, on every later pass', async () => {
    const repo = fakeRepo([])
    const clock = new FakeClock(START)
    const sweeper = new HandbookIndexSweeper(repo, clock)
    await sweeper.tick()
    clock.advance(HANDBOOK_INDEX_SWEEP_INTERVAL_MS - 1)
    expect(repo.calls).toHaveLength(1)
    clock.advance(1)
    await Promise.resolve()
    sweeper.stop()
    expect(repo.calls).toHaveLength(2)
    expect(repo.calls[1]!.since).toEqual(new Date(START - HANDBOOK_INDEX_SWEEP_MARGIN_MS))
  })

  it('logs a pass that fails and runs the next one', async () => {
    const errors: unknown[] = []
    let failed = false
    const repo = {
      calls: 0,
      async indexStalePages() {
        this.calls++
        if (!failed) {
          failed = true
          throw new Error('database is away')
        }
        return { pages: 0, last: null }
      }
    }
    const clock = new FakeClock(START)
    const sweeper = new HandbookIndexSweeper(repo, clock, { info: () => {}, error: (obj) => errors.push(obj) })
    await sweeper.tick()
    expect(errors).toHaveLength(1)
    await sweeper.tick()
    expect(repo.calls).toBe(2)
    // A stopped sweeper arms nothing.
    sweeper.stop()
    clock.advance(HANDBOOK_INDEX_SWEEP_INTERVAL_MS * 3)
    expect(repo.calls).toBe(2)
  })
})
