import { describe, expect, it, vi } from 'vitest'
import type { MeetingApprovalsResult } from '@agentconnect.md/protocol'
import { FakeClock } from '../../test/fakes/fake-clock.js'
import { MEETING_APPROVALS_SHARED_MS, MeetingApprovalReads } from './approval-reads.js'

const world = () => {
  const clock = new FakeClock()
  const ask = vi.fn(async (): Promise<MeetingApprovalsResult> => ({ ok: true, approvals: [] }))
  return { clock, ask, reads: new MeetingApprovalReads(clock) }
}

describe('MeetingApprovalReads', () => {
  it('lets go of an answer after 2 seconds, though nobody asks again', async () => {
    const { clock, ask, reads } = world()
    await reads.read('a', ask)
    clock.advance(MEETING_APPROVALS_SHARED_MS - 1)
    await reads.read('a', ask)
    expect([ask.mock.calls.length, reads.size]).toEqual([1, 1])
    clock.advance(1)
    expect(reads.size).toBe(0)
  })

  it('keeps an answer read after a decision for its own 2 seconds', async () => {
    const { clock, ask, reads } = world()
    await reads.read('a', ask)
    clock.advance(1_500)
    reads.drop('a')
    expect(reads.size).toBe(0)
    await reads.read('a', ask)
    clock.advance(1_999)
    expect(reads.size).toBe(1)
    clock.advance(1)
    expect(reads.size).toBe(0)
  })
})
