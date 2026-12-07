import {
  HOOK_DELIVERY_REASON_DAEMON_DRAINING,
  HOOK_DELIVERY_REASON_DAEMON_NOT_HOLDER,
  HOOK_DELIVERY_REASON_DAEMON_OFFLINE,
  HOOK_DELIVERY_REASON_REVIEW_REQUEST_REQUIRED,
  HOOK_REPORT_REASON_AGENT_HANDOVER,
  HOOK_REPORT_REASON_HOOK_CHANGED,
  HOOK_REPORT_REASON_PROVIDER_AUTH_REQUIRED,
  HOOK_REPORT_REASON_PROVIDER_QUOTA_EXHAUSTED,
  HOOK_REPORT_REASON_SANDBOX_MOUNT_UNAVAILABLE,
  HOOK_REPORT_REASON_SESSION_SOURCE_MISMATCH
} from '@agentconnect.md/protocol'
import { describe, expect, it } from 'vitest'
import {
  hookRuntimeProjectionState,
  hookIncompleteCheckGuidance,
  hookIncompleteCheckLabel
} from './projection-state.js'

describe('hookRuntimeProjectionState', () => {
  it('blocks merging when the agent finishes without a formal review verdict', () => {
    expect(hookRuntimeProjectionState({ status: 'failed', reason: HOOK_REPORT_REASON_PROVIDER_QUOTA_EXHAUSTED })).toBe(
      'failure'
    )
    expect(hookRuntimeProjectionState({ status: 'failed', reason: HOOK_REPORT_REASON_PROVIDER_AUTH_REQUIRED })).toBe(
      'failure'
    )
    expect(hookRuntimeProjectionState({ status: 'failed', reason: 'session_start_failed' })).toBe('failure')
    expect(hookRuntimeProjectionState({ status: 'failed', reason: 'turn_failed' })).toBe('failure')
    expect(hookRuntimeProjectionState({ status: 'failed', reason: "You've hit your usage limit" })).toBe('failure')
    expect(hookRuntimeProjectionState({ status: 'success' })).toBe('failure')
  })

  it('projects definite pre-dispatch unavailability without exposing topology', () => {
    expect(hookRuntimeProjectionState({ status: 'failed', reason: HOOK_DELIVERY_REASON_DAEMON_OFFLINE })).toBe(
      'failure'
    )
    for (const reason of [
      HOOK_DELIVERY_REASON_DAEMON_OFFLINE,
      HOOK_DELIVERY_REASON_DAEMON_DRAINING,
      HOOK_DELIVERY_REASON_DAEMON_NOT_HOLDER
    ]) {
      expect(hookIncompleteCheckLabel(reason)).toBe('Agent unavailable')
    }
    expect(hookIncompleteCheckLabel(HOOK_DELIVERY_REASON_REVIEW_REQUEST_REQUIRED)).toBe(
      'Review requires a maintainer request'
    )
    expect(hookIncompleteCheckLabel(HOOK_DELIVERY_REASON_REVIEW_REQUEST_REQUIRED, 'example-app')).toBe(
      'Comment @example-app to start the review'
    )
    expect(hookIncompleteCheckLabel('session_start_failed')).toBe('Review could not be completed')
    expect(hookIncompleteCheckLabel(HOOK_REPORT_REASON_PROVIDER_QUOTA_EXHAUSTED)).toBe(
      'Review could not be completed: provider usage limit reached'
    )
    expect(hookRuntimeProjectionState({ status: 'failed', reason: HOOK_REPORT_REASON_SESSION_SOURCE_MISMATCH })).toBe(
      'failure'
    )
    expect(hookIncompleteCheckLabel(HOOK_REPORT_REASON_SESSION_SOURCE_MISMATCH, 'example-app')).toBe(
      'Review could not start: its session belongs to another source'
    )
    expect(hookIncompleteCheckGuidance(HOOK_REPORT_REASON_SESSION_SOURCE_MISMATCH)).toBeNull()
    expect(hookRuntimeProjectionState({ status: 'failed', reason: 'dispatch_timeout' })).toBe('failure')
    expect(hookRuntimeProjectionState({ status: 'failed', reason: 'rejected:paused' })).toBe('failure')
  })

  it('names a broken daemon mount configuration without exposing the host path', () => {
    expect(hookRuntimeProjectionState({ status: 'failed', reason: HOOK_REPORT_REASON_SANDBOX_MOUNT_UNAVAILABLE })).toBe(
      'failure'
    )
    expect(hookIncompleteCheckLabel(HOOK_REPORT_REASON_SANDBOX_MOUNT_UNAVAILABLE, 'example-app')).toBe(
      "Review could not start: the agent's daemon sandbox mount configuration is broken"
    )
    const guidance = hookIncompleteCheckGuidance(HOOK_REPORT_REASON_SANDBOX_MOUNT_UNAVAILABLE, 'example-app')
    expect(guidance).toContain('`sandbox.mounts`')
    expect(guidance).toContain('daemon log')
    expect(guidance).toContain('restart the daemon')
    expect(guidance).toContain('Then comment `@example-app`')
    expect(guidance).not.toMatch(/\/home|\/srv|\/var/)
    expect(hookIncompleteCheckGuidance('session_start_failed')).toBeNull()
  })

  it('tells an interrupted review apart from a stop, and says how to run it again', () => {
    // The whole point of the distinct reason: a turn the infrastructure killed judged nothing, so
    // the maintainer gets an entry point instead of the generic "could not be completed".
    expect(hookRuntimeProjectionState({ status: 'failed', reason: HOOK_REPORT_REASON_AGENT_HANDOVER })).toBe('failure')
    expect(hookIncompleteCheckLabel(HOOK_REPORT_REASON_AGENT_HANDOVER)).toBe(
      'Review was interrupted before it finished'
    )
    expect(hookIncompleteCheckLabel(HOOK_REPORT_REASON_AGENT_HANDOVER, 'example-app')).toBe(
      'Comment @example-app to retry the interrupted review'
    )
    // A user stop keeps the generic wording — there is nothing to retry on the maintainer's behalf.
    expect(hookIncompleteCheckLabel('stop')).toBe('Review could not be completed')
    expect(hookIncompleteCheckGuidance('stop')).toBeNull()

    const guidance = hookIncompleteCheckGuidance(HOOK_REPORT_REASON_AGENT_HANDOVER, 'example-app')
    expect(guidance).toContain('How to run this review again')
    expect(guidance).toContain('@example-app')
    expect(guidance).toContain('**Request review**')
    // Never the internal reason, and never the topology behind it.
    expect(guidance).not.toContain(HOOK_REPORT_REASON_AGENT_HANDOVER)
    expect(guidance).not.toMatch(/daemon|lease|duty/i)
    // Without a configured App slug the button is still the reachable path.
    expect(hookIncompleteCheckGuidance(HOOK_REPORT_REASON_AGENT_HANDOVER)).toContain('**Request review**')
    expect(hookIncompleteCheckGuidance(HOOK_REPORT_REASON_AGENT_HANDOVER)).not.toContain('comment `@')
  })

  it('says a review did not run because its settings changed, and how to run it again', () => {
    expect(hookRuntimeProjectionState({ status: 'failed', reason: HOOK_REPORT_REASON_HOOK_CHANGED })).toBe('failure')
    expect(hookIncompleteCheckLabel(HOOK_REPORT_REASON_HOOK_CHANGED, 'example-app')).toBe(
      'Review did not run: the review settings changed'
    )
    const guidance = hookIncompleteCheckGuidance(HOOK_REPORT_REASON_HOOK_CHANGED, 'example-app')
    expect(guidance).toContain('How to run this review again')
    expect(guidance).toContain('@example-app')
    expect(guidance).toContain('**Request review**')
    expect(guidance).not.toContain(HOOK_REPORT_REASON_HOOK_CHANGED)
    expect(guidance).not.toMatch(/daemon|barrier|revision/i)
  })

  it('names every role that can actually start a review, on both guidance paths', () => {
    // This copy is the Checks tab, where a triage collaborator decides whether the button is for
    // them. Copy that undersells the gate turns the feature off in the only place it is read.
    for (const reason of [HOOK_DELIVERY_REASON_REVIEW_REQUEST_REQUIRED, HOOK_REPORT_REASON_AGENT_HANDOVER]) {
      const guidance = hookIncompleteCheckGuidance(reason, 'example-app')
      expect(guidance).toContain('triage, write, or admin access')
      expect(guidance).not.toMatch(/needs write or admin/)
    }
  })

  it('keeps an active run pending', () => {
    expect(hookRuntimeProjectionState({ status: 'running' })).toBeNull()
  })
})
