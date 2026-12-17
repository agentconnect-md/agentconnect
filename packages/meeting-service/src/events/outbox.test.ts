import { describe, expect, it } from 'vitest'
import { outboxBackoffMs } from './outbox.js'

describe('the outbox backoff (§9.3)', () => {
  it('doubles from five seconds and stops at five minutes', () => {
    expect([1, 2, 3, 4, 5, 6, 7].map(outboxBackoffMs)).toEqual([
      5_000, 10_000, 20_000, 40_000, 80_000, 160_000, 300_000
    ])
    expect(outboxBackoffMs(40)).toBe(300_000)
    expect(outboxBackoffMs(0)).toBe(5_000)
  })
})
