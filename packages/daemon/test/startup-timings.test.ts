import { describe, expect, it } from 'vitest'
import {
  collectStartupTimings,
  formatStartupTimings,
  recordStartupStep,
  startupTimingsNow,
  timeStartupStep,
  type StartupTimings
} from '../src/session/startup-timings.js'

function fakeClock() {
  let at = 0
  return { now: () => at, advance: (ms: number) => (at += ms) }
}

describe('startup timings', () => {
  it('sums repeated steps and reports the unattributed remainder', async () => {
    const clock = fakeClock()
    let seen: StartupTimings | undefined
    const result = await collectStartupTimings(
      (timings) => (seen = timings),
      async () => {
        clock.advance(5)
        await timeStartupStep('clone', async () => void clock.advance(100))
        await timeStartupStep('checkout', async () => void clock.advance(40))
        await timeStartupStep('clone', async () => void clock.advance(20))
        recordStartupStep('queue', 7)
        return 'cwd'
      },
      clock.now
    )
    expect(result).toBe('cwd')
    expect(seen?.ok).toBe(true)
    expect(seen?.totalMs).toBe(165)
    expect([...seen!.steps]).toEqual([
      ['clone', 120],
      ['checkout', 40],
      ['queue', 7]
    ])
    expect(formatStartupTimings(seen!)).toBe('clone 120ms, checkout 40ms, queue 7ms, other 0ms')
  })

  it('reports a failed preparation with the steps it reached, and keeps the error', async () => {
    const clock = fakeClock()
    let seen: StartupTimings | undefined
    await expect(
      collectStartupTimings(
        (timings) => (seen = timings),
        () =>
          timeStartupStep('clone', async () => {
            clock.advance(30)
            throw new Error('clone failed')
          }),
        clock.now
      )
    ).rejects.toThrow('clone failed')
    expect(seen).toMatchObject({ ok: false, totalMs: 30 })
    expect(seen?.steps.get('clone')).toBe(30)
  })

  it('is transparent outside a collector', async () => {
    recordStartupStep('queue', 5)
    expect(startupTimingsNow()).toBeUndefined()
    await expect(timeStartupStep('clone', async () => 1)).resolves.toBe(1)
  })

  it('keeps concurrent preparations apart', async () => {
    const reports: Record<string, StartupTimings> = {}
    await Promise.all(
      ['a', 'b'].map((name) =>
        collectStartupTimings(
          (timings) => (reports[name] = timings),
          async () => {
            await Promise.resolve()
            await timeStartupStep(name, async () => undefined)
          }
        )
      )
    )
    expect([...reports.a!.steps.keys()]).toEqual(['a'])
    expect([...reports.b!.steps.keys()]).toEqual(['b'])
  })
})
