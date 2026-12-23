import { describe, expect, it } from 'vitest'
import { LoadMeter } from '../../src/runner/load.js'

const stat = (usage: number, periods: number, throttled: number, us: number) =>
  `usage_usec ${usage}\nuser_usec 1\nsystem_usec 1\nnr_periods ${periods}\nnr_throttled ${throttled}\nthrottled_usec ${us}\n`
const receiver = (i: number, at: number, received: number, concealed = 0, removed = 0, inserted = 0) => ({
  i,
  at,
  received,
  concealed,
  removed,
  inserted
})

describe('the load the runner logs', () => {
  it('says what was used and throttled, and how much of the clock was played, since the last reading', () => {
    const stats = [stat(1_000_000, 100, 5, 400_000), stat(5_750_000, 150, 45, 2_900_000)]
    const meter = new LoadMeter(() => stats.shift())
    expect(meter.read(0, [receiver(0, 100, 48_000)])).toEqual({ audio: [] })
    // Five seconds: 0.95 core, 40 of 50 periods throttled, and 3.75 s of sound played.
    expect(meter.read(5000, [receiver(0, 5100, 48_000 + 180_000, 4800, 2400, 480), receiver(1, 5100, 9)])).toEqual({
      ms: 5000,
      cores: 0.95,
      periods: 50,
      throttled: 40,
      throttledMs: 2500,
      audio: [{ i: 0, ms: 5000, played: 3750, concealed: 100, removed: 50, inserted: 10 }]
    })
  })

  it('says nothing of a receiver without a new reading or whose counters began anew', () => {
    const meter = new LoadMeter(() => undefined)
    meter.read(0, [receiver(0, 100, 48_000), receiver(1, 100, 48_000)])
    expect(meter.read(5000, [receiver(0, 100, 48_000), receiver(1, 5100, 480)])).toEqual({ audio: [] })
  })
})
