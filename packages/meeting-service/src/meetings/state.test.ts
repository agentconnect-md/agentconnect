import { describe, expect, it } from 'vitest'
import { ACCOUNT_TRIES, GUEST_TRIES, step, type MeetingFacts } from './state.js'

const opts = { rejoinMax: 3 }
const at = (state: MeetingFacts['state'], extra: Partial<MeetingFacts> = {}): MeetingFacts => ({
  state,
  admitted: state === 'in_call' || state === 'rejoining',
  restarts: 0,
  account: 'account-a',
  knocked: state === 'waiting',
  earlier: [],
  ...extra
})
const guest = (state: MeetingFacts['state'], ...reasons: string[]): MeetingFacts =>
  at(state, { account: null, earlier: reasons.map((reason) => ({ accountId: null, reason })) })
const signedIn = (state: MeetingFacts['state'], ...earlier: [string, string][]): MeetingFacts =>
  at(state, { earlier: earlier.map(([accountId, reason]) => ({ accountId, reason })) })
const failed = (reason: string) => ({ kind: 'move', to: 'failed', reason, event: 'failed' })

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

  it('fails a join that will not be tried again with its own reason, browser crashes included', () => {
    expect(step(at('joining'), { state: 'failed', reason: 'browser_crashed' }, opts)).toEqual({ kind: 'again' })
    expect(
      step(signedIn('joining', ['account-a', 'network_error']), { state: 'failed', reason: 'browser_crashed' }, opts)
    ).toEqual(failed('browser_crashed'))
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

  it('comes back from a lost call while restarts are left, but not from a second loss while its account is in another meeting (§5.5)', () => {
    const lost = { state: 'failed', reason: 'call_lost' } as const
    expect(step(at('in_call', { lost: true }), lost, opts)).toEqual({ kind: 'restart' })
    expect(step(at('in_call', { lost: true, lostAgain: true }), lost, opts)).toEqual(failed('call_lost'))
    expect(step(at('in_call', { lost: true, restarts: 3 }), lost, opts)).toEqual(failed('call_lost'))
    // A way back that is used up keeps the reason the call was lost for.
    const rejoining = at('rejoining', { lost: true, restarts: 3 })
    for (const reason of ['join_timeout', 'signed_out', 'sign_in_failed', 'browser_crashed'] as const)
      expect(step(rejoining, { state: 'failed', reason }, opts)).toEqual(failed('call_lost'))
  })

  it('takes a removal, a refusal at the door and the end of the meeting as final on the way back (§7.4)', () => {
    for (const [reason, as] of [
      ['removed', 'removed'],
      ['denied', 'removed'],
      ['meeting_ended', 'meeting_ended']
    ] as const)
      expect(step(at('rejoining', { lost: true }), { state: 'failed', reason }, opts)).toEqual({
        kind: 'move',
        to: 'ended',
        reason: as,
        event: 'ended'
      })
  })

  it('changes nothing once the meeting is over', () => {
    expect(step(at('ended'), { state: 'in_call' }, opts)).toEqual({ kind: 'none' })
    expect(step(at('failed'), { state: 'failed' }, opts)).toEqual({ kind: 'none' })
  })
})

describe('trying a join again (§12.8)', () => {
  it(`gives a guest refused by Google ${GUEST_TRIES} browsers in all`, () => {
    expect(step(guest('joining'), { state: 'failed', reason: 'refused' }, opts)).toEqual({ kind: 'again' })
    expect(step(guest('joining', 'refused'), { state: 'failed', reason: 'refused' }, opts)).toEqual({ kind: 'again' })
    expect(step(guest('joining', 'refused', 'refused'), { state: 'failed', reason: 'refused' }, opts)).toEqual(
      failed('refused')
    )
  })

  it('gives a guest a fresh browser once for a network failure or a browser lost, within the same tries', () => {
    for (const reason of ['network_error', 'browser_crashed'] as const) {
      expect(step(guest('joining'), { state: 'failed', reason }, opts)).toEqual({ kind: 'again' })
      expect(step(guest('waiting', 'refused'), { state: 'failed', reason }, opts)).toEqual({ kind: 'again' })
      expect(step(guest('joining', 'network_error'), { state: 'failed', reason }, opts)).toEqual(failed(reason))
      expect(step(guest('joining', 'browser_crashed'), { state: 'failed', reason }, opts)).toEqual(failed(reason))
      expect(step(guest('joining', 'refused', 'refused'), { state: 'failed', reason }, opts)).toEqual(failed(reason))
    }
    // A refusal after the one network retry is still tried again while browsers are left.
    expect(step(guest('joining', 'network_error'), { state: 'failed', reason: 'refused' }, opts)).toEqual({
      kind: 'again'
    })
  })

  it(`signs in from the start in a fresh browser, ${ACCOUNT_TRIES} in all per account, without marking it first`, () => {
    for (const reason of ['sign_in_failed', 'signed_out', 'network_error', 'browser_crashed'] as const)
      expect(step(signedIn('joining'), { state: 'failed', reason }, opts)).toEqual({ kind: 'again' })
    expect(step(signedIn('waiting'), { state: 'failed', reason: 'signed_out' }, opts)).toEqual({ kind: 'again' })
  })

  it("marks the account only when its last try's sign-in failed too, then tries the next account", () => {
    expect(
      step(signedIn('joining', ['account-a', 'signed_out']), { state: 'failed', reason: 'sign_in_failed' }, opts)
    ).toEqual({ kind: 'retry', markAccount: true })
    // The next account gets its own two tries.
    expect(
      step(
        at('joining', { account: 'account-b', earlier: [{ accountId: 'account-a', reason: 'sign_in_failed' }] }),
        { state: 'failed', reason: 'sign_in_failed' },
        opts
      )
    ).toEqual({ kind: 'again' })
    for (const reason of ['signed_out', 'network_error', 'browser_crashed'] as const)
      expect(step(signedIn('joining', ['account-a', 'sign_in_failed']), { state: 'failed', reason }, opts)).toEqual(
        failed(reason)
      )
    // An IdP that cannot be reached still goes to the next account unmarked.
    expect(step(signedIn('joining'), { state: 'failed', reason: 'idp_unreachable' }, opts)).toEqual({
      kind: 'retry',
      markAccount: false
    })
  })

  it('says that nobody let the bot in, not that its account was signed out, once it had asked to join', () => {
    const last = signedIn('joining', ['account-a', 'signed_out'])
    const signedOut = { state: 'failed', reason: 'signed_out' } as const
    // Before the lobby it is a real sign-in failure.
    expect(step(last, signedOut, opts)).toEqual(failed('signed_out'))
    expect(step({ ...last, knocked: true }, signedOut, opts)).toEqual(failed('waiting_timeout'))
    expect(step({ ...last, state: 'waiting', knocked: true }, signedOut, opts)).toEqual(failed('waiting_timeout'))
    // Any other failure after the knock keeps its own reason, and the next try is placed as before.
    expect(step({ ...last, knocked: true }, { state: 'failed', reason: 'network_error' }, opts)).toEqual(
      failed('network_error')
    )
    expect(step({ ...signedIn('joining'), knocked: true }, signedOut, opts)).toEqual({ kind: 'again' })
  })

  it('never tries again what another browser would not change', () => {
    for (const facts of [guest('joining'), signedIn('joining')])
      for (const reason of ['denied', 'meeting_not_found', 'waiting_timeout', 'join_timeout', 'pod_lost'] as const)
        expect(step(facts, { state: 'failed', reason }, opts)).toEqual(failed(reason))
    for (const facts of [guest('waiting'), signedIn('joining')])
      expect(step(facts, { state: 'ended', reason: 'left' }, opts)).toMatchObject({ to: 'ended', reason: 'left' })
  })

  it('stops at once when Google asks the account for more than its sign-in, and marks it', () => {
    for (const state of ['joining', 'waiting', 'in_call', 'rejoining'] as const)
      expect(step(at(state), { state: 'failed', reason: 'account_challenged' }, opts)).toEqual({
        ...failed('account_challenged'),
        markAccount: true
      })
  })

  it('leaves a restart after admission to its own rules', () => {
    expect(step(at('rejoining'), { state: 'failed', reason: 'sign_in_failed' }, opts)).toEqual({ kind: 'restart' })
    expect(step(at('rejoining', { restarts: 3 }), { state: 'failed', reason: 'signed_out' }, opts)).toMatchObject({
      reason: 'browser_crashed'
    })
  })
})
