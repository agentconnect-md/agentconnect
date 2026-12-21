// The organization's learning switch as the daemon knows it (organization-handbook.md §6.3, §6.4).
import { describe, expect, it, vi } from 'vitest'
import {
  HANDBOOK_LEARNING_BUDGET_MS,
  HANDBOOK_LEARNING_FRESH_MS,
  HANDBOOK_LEARNING_RECHECK_MS,
  HandbookLearning
} from '../src/handbook/learning.js'

function setup(answer: boolean | undefined = true) {
  let now = 1_000_000
  const ask = vi.fn(async (_agentId: string, _budgetMs: number): Promise<boolean | undefined> => answer)
  return { learning: new HandbookLearning({ ask, now: () => now }), ask, advance: (ms: number) => (now += ms) }
}

describe('the learning switch', () => {
  it('counts as off until a reply says it is on, and is each agent’s own', async () => {
    const { learning, ask } = setup()
    expect(learning.on('a')).toBe(false)
    expect(learning.stopped('a')).toBe(false)
    await learning.refresh('a')
    expect(ask).toHaveBeenCalledWith('a', HANDBOOK_LEARNING_BUDGET_MS)
    expect(learning.on('a')).toBe(true)
    expect(learning.on('b')).toBe(false)
  })

  it('is asked once by turns that start together, and again when the answer is no longer fresh', async () => {
    const { learning, ask, advance } = setup(false)
    await Promise.all([learning.refresh('a'), learning.refresh('a')])
    await learning.refresh('a')
    expect(ask).toHaveBeenCalledTimes(1)
    expect(learning.on('a')).toBe(false)
    ask.mockResolvedValue(true)
    advance(HANDBOOK_LEARNING_FRESH_MS)
    await learning.refresh('a')
    expect(ask).toHaveBeenCalledTimes(2)
    expect(learning.on('a')).toBe(true)
  })

  it('keeps the last answer when a question fails, and is off when a Control Plane does not say', async () => {
    const { learning, ask, advance } = setup()
    await learning.refresh('a')
    advance(HANDBOOK_LEARNING_FRESH_MS)
    ask.mockRejectedValueOnce(new Error('timeout'))
    await learning.refresh('a')
    expect(learning.on('a')).toBe(true)
    const silent = setup(undefined)
    silent.ask.mockResolvedValue(undefined)
    await silent.learning.refresh('a')
    expect(silent.learning.on('a')).toBe(false)
    expect(silent.learning.stopped('a')).toBe(false)
  })

  it('drops an on that another reply left once a Control Plane does not say, and keeps an off', async () => {
    const { learning, ask, advance } = setup()
    ask.mockResolvedValue(undefined)
    learning.note('a', true)
    expect(learning.on('a')).toBe(true)
    await learning.refresh('a')
    expect(learning.on('a')).toBe(false)
    learning.note('a', false)
    advance(HANDBOOK_LEARNING_FRESH_MS)
    await learning.refresh('a')
    expect(learning.stopped('a')).toBe(true)
  })

  it('stops statements after an off answer until the recheck window passes or a reply says on', () => {
    const { learning, advance } = setup()
    learning.note('a', false)
    expect(learning.stopped('a')).toBe(true)
    advance(HANDBOOK_LEARNING_RECHECK_MS + 1)
    expect(learning.stopped('a')).toBe(false)
    learning.note('a', false)
    learning.note('a', true)
    expect(learning.stopped('a')).toBe(false)
  })
})
