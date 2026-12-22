import { describe, expect, it } from 'vitest'
import { step, type MeetingFacts } from './state.js'

const opts = { rejoinMax: 3 }
const at = (state: MeetingFacts['state'], extra: Partial<MeetingFacts> = {}): MeetingFacts => ({
  state,
  admitted: state === 'in_call' || state === 'rejoining',
  restarts: 0,
  ...extra
})

describe('the meeting state machine (§11)', () => {
  it('follows the attempt to the waiting room and into the call, with admitted once', () => {
    expect(step(at('joining'), { state: 'signing_in' }, opts)).toEqual({ kind: 'none' })
    expect(step(at('joining'), { state: 'waiting' }, opts)).toEqual({ kind: 'move', to: 'waiting' })
    expect(step(at('waiting'), { state: 'in_call' }, opts)).toEqual({
      kind: 'move',
      to: 'in_call',
      event: 'admitted',
      firstAdmission: true
    })
    expect(step(at('joining'), { state: 'in_call' }, opts)).toMatchObject({ to: 'in_call', event: 'admitted' })
    expect(step(at('rejoining'), { state: 'in_call' }, opts)).toEqual({ kind: 'move', to: 'in_call' })
    expect(step(at('rejoining'), { state: 'waiting' }, opts)).toEqual({ kind: 'none' })
    expect(step(at('waiting'), { state: 'joining' }, opts)).toEqual({ kind: 'move', to: 'joining' })
    expect(step(at('joining'), { state: 'joining' }, opts)).toEqual({ kind: 'none' })
    expect(step(at('in_call'), { state: 'joining' }, opts)).toEqual({ kind: 'none' })
  })

  it('fails a join with its reason, and a timeout for anything unknown', () => {
    for (const reason of ['refused', 'meeting_not_found', 'join_timeout', 'denied', 'waiting_timeout'] as const)
      expect(step(at('waiting'), { state: 'failed', reason }, opts)).toEqual({
        kind: 'move',
        to: 'failed',
        reason,
        event: 'failed'
      })
    expect(step(at('joining'), { state: 'failed' }, opts)).toMatchObject({ to: 'failed', reason: 'join_timeout' })
  })

  it('ends a meeting asked to leave wherever its bot is, before admission too', () => {
    for (const state of ['joining', 'waiting', 'in_call', 'rejoining'] as const)
      for (const reason of ['left', 'operator_ended'] as const)
        for (const reported of ['ended', 'failed'] as const)
          expect(step(at(state), { state: reported, reason }, opts)).toEqual({
            kind: 'move',
            to: 'ended',
            reason,
            event: 'ended'
          })
  })

  it('tries the next account after a failed sign-in, marking the account only when Google refused it (§15)', () => {
    expect(step(at('joining'), { state: 'failed', reason: 'sign_in_failed' }, opts)).toEqual({
      kind: 'retry',
      markAccount: true
    })
    expect(step(at('joining'), { state: 'failed', reason: 'idp_unreachable' }, opts)).toEqual({
      kind: 'retry',
      markAccount: false
    })
  })

  it('fails a join that lost its sign-in or its network with that reason, never trying another account or marking one', () => {
    for (const reason of ['signed_out', 'network_error'] as const)
      expect(step(at('joining'), { state: 'failed', reason }, opts)).toEqual({
        kind: 'move',
        to: 'failed',
        reason,
        event: 'failed'
      })
    expect(step(at('waiting'), { state: 'failed', reason: 'signed_out' }, opts)).toMatchObject({ reason: 'signed_out' })
  })

  it('ends the call by any leave rule with the ended event', () => {
    for (const reason of [
      'meeting_ended',
      'removed',
      'left',
      'alone',
      'silent',
      'max_duration',
      'operator_ended'
    ] as const)
      expect(step(at('in_call'), { state: 'ended', reason }, opts)).toEqual({
        kind: 'move',
        to: 'ended',
        reason,
        event: 'ended'
      })
  })

  it('restarts a browser that died in the call while restarts are left, then fails (§5.5)', () => {
    expect(step(at('in_call'), { state: 'failed', reason: 'browser_crashed' }, opts)).toEqual({ kind: 'restart' })
    expect(step(at('in_call', { restarts: 3 }), { state: 'failed', reason: 'browser_crashed' }, opts)).toMatchObject({
      to: 'failed',
      reason: 'browser_crashed'
    })
    expect(step(at('rejoining', { restarts: 3 }), { state: 'failed', reason: 'pod_lost' }, opts)).toMatchObject({
      reason: 'pod_lost'
    })
    expect(step(at('rejoining'), { state: 'ended', reason: 'meeting_ended' }, opts)).toMatchObject({
      to: 'ended',
      reason: 'meeting_ended'
    })
  })

  it('changes nothing once the meeting is over', () => {
    expect(step(at('ended'), { state: 'in_call' }, opts)).toEqual({ kind: 'none' })
    expect(step(at('failed'), { state: 'failed' }, opts)).toEqual({ kind: 'none' })
  })
})
