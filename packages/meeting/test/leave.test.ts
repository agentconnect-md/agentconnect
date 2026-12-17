import { describe, expect, it } from 'vitest'
import { LEAVE_DEFAULTS, LeaveRules } from '../src/leave.js'
import { FakeClock } from './fakes.js'

const SEC = 1000
const MIN = 60 * SEC
const LOUD = -20
const QUIET = -70

// Runs the rules every 10 s as the runner does: a head count read and the sink's level each tick.
async function play(
  rules: LeaveRules,
  clock: FakeClock,
  ticks: number,
  read: (at: number) => { count: number | null; db: number }
) {
  for (let i = 0; i < ticks; i++) {
    await clock.sleep(10 * SEC)
    const now = clock.now()
    const { count, db } = read(now)
    rules.observe(now, count)
    rules.level(now, db)
    const reason = rules.check(now)
    if (reason) return { reason, after: now }
  }
  return undefined
}

describe('LeaveRules', () => {
  it('defaults to 2 minutes alone, 10 minutes silent, -50 dB and 4 hours', () => {
    expect(LEAVE_DEFAULTS).toEqual({
      aloneLeaveMs: 2 * MIN,
      silenceLeaveMs: 10 * MIN,
      silenceThresholdDb: -50,
      maxDurationMs: 4 * 60 * MIN
    })
  })

  it('leaves alone after two minutes of reading one row while it is quiet', async () => {
    const clock = new FakeClock()
    const joined = clock.now()
    const rules = new LeaveRules(joined)
    const talk = (at: number) => at - joined < 5 * MIN
    const left = await play(rules, clock, 100, (at) => ({ count: talk(at) ? 3 : 1, db: talk(at) ? LOUD : QUIET }))
    // The first read of one at 5:00, then two minutes.
    expect(left).toEqual({ reason: 'alone', after: joined + 5 * MIN + 2 * MIN })
  })

  it('restarts the alone clock on sound: a list misread as one row never leaves while someone speaks', async () => {
    const clock = new FakeClock()
    const joined = clock.now()
    const rules = new LeaveRules(joined)
    expect(await play(rules, clock, 60, () => ({ count: 1, db: LOUD }))).toBeUndefined()
    // Once quiet, two minutes from the last sound.
    const left = await play(rules, clock, 100, () => ({ count: 1, db: QUIET }))
    expect(left).toEqual({ reason: 'alone', after: joined + 10 * MIN + 2 * MIN })
  })

  it('stops the alone clock while the count is unknown, then starts it afresh', async () => {
    const clock = new FakeClock()
    const joined = clock.now()
    const rules = new LeaveRules(joined)
    // One row, then unknown every minute: the clock never runs two minutes.
    const flaky = await play(rules, clock, 30, (at) => ({ count: (at - joined) % MIN === 0 ? null : 1, db: LOUD }))
    expect(flaky).toBeUndefined()
    const zero = await play(rules, clock, 30, (at) => ({ count: (at - joined) % MIN === 0 ? 0 : 1, db: LOUD }))
    expect(zero).toBeUndefined()
  })

  it('leaves silent after ten minutes without a level above the threshold, whatever the count', async () => {
    const clock = new FakeClock()
    const joined = clock.now()
    const rules = new LeaveRules(joined)
    const left = await play(rules, clock, 200, (at) => ({ count: null, db: at - joined <= 3 * MIN ? LOUD : QUIET }))
    expect(left).toEqual({ reason: 'silent', after: joined + 3 * MIN + 10 * MIN })
    // A level at the threshold is not sound.
    const edge = new LeaveRules(joined, { silenceThresholdDb: -50 })
    edge.level(joined + MIN, -50)
    expect(edge.check(joined + 10 * MIN)).toBe('silent')
  })

  it('leaves at the cap, ahead of every other rule', async () => {
    const clock = new FakeClock()
    const joined = clock.now()
    const rules = new LeaveRules(joined, { maxDurationMs: 30 * MIN })
    const left = await play(rules, clock, 1000, () => ({ count: 5, db: LOUD }))
    expect(left).toEqual({ reason: 'max_duration', after: joined + 30 * MIN })
    rules.observe(joined + 40 * MIN, 1)
    expect(rules.check(joined + 50 * MIN)).toBe('max_duration')
  })

  it('takes custom limits', () => {
    const rules = new LeaveRules(0, { aloneLeaveMs: 30 * SEC })
    rules.observe(10 * SEC, 1)
    expect(rules.check(39 * SEC)).toBeUndefined()
    expect(rules.check(40 * SEC)).toBe('alone')
  })

  it('leaves alone only when asked right after a panel read', () => {
    const rules = new LeaveRules(0, { aloneLeaveMs: 30 * SEC })
    rules.observe(10 * SEC, 1)
    expect(rules.check(45 * SEC, false)).toBeUndefined()
    expect(rules.check(45 * SEC)).toBe('alone')
  })
})
