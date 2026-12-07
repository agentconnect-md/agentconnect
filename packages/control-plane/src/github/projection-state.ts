import {
  HOOK_DELIVERY_REASON_REVIEW_REQUEST_REQUIRED,
  HOOK_REPORT_REASON_AGENT_HANDOVER,
  HOOK_REPORT_REASON_HOOK_CHANGED,
  HOOK_REPORT_REASON_PROVIDER_AUTH_REQUIRED,
  HOOK_REPORT_REASON_PROVIDER_QUOTA_EXHAUSTED,
  HOOK_REPORT_REASON_SANDBOX_MOUNT_UNAVAILABLE,
  HOOK_REPORT_REASON_SESSION_SOURCE_MISMATCH,
  isRetryableHookDeliveryReason
} from '@agentconnect.md/protocol'
import type { HookRunRecord } from '../persistence/ports.js'

export type ProjectionDesiredState =
  | 'queued'
  | 'preparing'
  | 'in_progress'
  | 'success'
  | 'action_required'
  | 'neutral'
  | 'skipped'
  | 'failure'
  | 'timed_out'

/** A completed review turn without a formal verdict cannot pass a required Check. */
export function hookRuntimeProjectionState(outcome: {
  status: 'running' | 'success' | 'failed'
  reason?: string | null
}): 'failure' | null {
  return outcome.status === 'running' ? null : 'failure'
}

type ProjectionRun = { projectionIntent: string | null; reviewDeclaredAt: Date | null }

/** The Check follows this run's whole lifecycle: a review generation, or a mention review the Agent declared it started. */
export function runOpensReviewGeneration(run: ProjectionRun): boolean {
  return (
    run.projectionIntent === 'revision_event' ||
    (run.projectionIntent === 'review_optional' && run.reviewDeclaredAt !== null)
  )
}

/** A turn that opened no generation projects only a submitted pass/fail: an amendment's, or a mention review never declared. */
export function isVerdictOnlyRun(run: ProjectionRun): boolean {
  return (
    run.projectionIntent === 'review_action_only' ||
    (run.projectionIntent === 'review_optional' && run.reviewDeclaredAt === null)
  )
}

/** What a submitted review asks of the Check; a verdict-only turn's COMMENT + neutral asks nothing. */
export function reviewDesiredState(run: HookRunRecord): ProjectionDesiredState | null {
  if (run.reviewEvent === 'REQUEST_CHANGES') return 'action_required'
  if (run.verdict === 'pass') return 'success'
  if (run.verdict === 'fail') return 'action_required'
  if (isVerdictOnlyRun(run)) return null
  if (run.verdict === 'neutral') return 'neutral'
  return null
}

/** Recompute projection authority from the locked current HookRun. Callers use
 * this to reject lifecycle edges captured before a concurrent recovery/result. */
export function authoritativeHookProjectionState(run: HookRunRecord): ProjectionDesiredState | null {
  const reviewState = run.reviewAttemptState === 'submitted' ? reviewDesiredState(run) : null
  if (reviewState) return reviewState
  if (!runOpensReviewGeneration(run)) return null
  if (run.reviewErrorCode) return 'failure'
  if (run.orphanedAt) return 'timed_out'
  const runtimeState = hookRuntimeProjectionState(run)
  if (runtimeState) return runtimeState
  return run.turnStartedAt ? 'in_progress' : run.preparingAt ? 'preparing' : 'queued'
}

/** Give an incomplete review a useful title without exposing internal topology. */
export function hookIncompleteCheckLabel(reason?: string | null, appSlug?: string): string | null {
  if (isRetryableHookDeliveryReason(reason)) return 'Agent unavailable'
  if (reason === HOOK_DELIVERY_REASON_REVIEW_REQUEST_REQUIRED)
    return appSlug ? `Comment @${appSlug} to start the review` : 'Review requires a maintainer request'
  if (reason === HOOK_REPORT_REASON_AGENT_HANDOVER)
    return appSlug ? `Comment @${appSlug} to retry the interrupted review` : 'Review was interrupted before it finished'
  if (reason === HOOK_REPORT_REASON_PROVIDER_QUOTA_EXHAUSTED)
    return 'Review could not be completed: provider usage limit reached'
  if (reason === HOOK_REPORT_REASON_SESSION_SOURCE_MISMATCH)
    return 'Review could not start: its session belongs to another source'
  if (reason === HOOK_REPORT_REASON_HOOK_CHANGED) return 'Review did not run: the review settings changed'
  if (reason === HOOK_REPORT_REASON_SANDBOX_MOUNT_UNAVAILABLE)
    return "Review could not start: the agent's daemon sandbox mount configuration is broken"
  if (!reason || reason === HOOK_REPORT_REASON_PROVIDER_AUTH_REQUIRED) return null
  return 'Review could not be completed'
}

/** Tell maintainers how to retry an incomplete review on the Check details page. */
export function hookIncompleteCheckGuidance(reason?: string | null, appSlug?: string): string | null {
  const mention = appSlug ? `comment \`@${appSlug}\` on this pull request, or ` : ''
  if (reason === HOOK_REPORT_REASON_AGENT_HANDOVER) {
    return [
      '### How to run this review again',
      'The agent stopped serving this repository before it finished — a restart, an upgrade, or a handover — ' +
        'so no review was produced and nothing in this pull request has been judged. ' +
        `To run it again, ${mention}use the **Request review** button above. ` +
        'Starting a review needs triage, write, or admin access to this repository.'
    ].join('\n\n')
  }
  if (reason === HOOK_REPORT_REASON_HOOK_CHANGED) {
    return [
      '### How to run this review again',
      "This agent's review settings were changed after the review was requested and before it started, " +
        'so the agent did not run and nothing in this pull request has been judged. ' +
        `To review it under the current settings, ${mention}use the **Request review** button above.`
    ].join('\n\n')
  }
  if (reason === HOOK_REPORT_REASON_SANDBOX_MOUNT_UNAVAILABLE) {
    // The daemon's journal names the path; a public Check must not.
    return [
      '### How to fix this',
      "The agent's daemon could not start a sandboxed session because a path in its `sandbox.mounts` " +
        'configuration is missing or unusable on its host, so no agent ran and nothing in this pull request ' +
        'has been judged. Every sandboxed session on that daemon fails the same way until it is fixed. ' +
        "The daemon's operator should find the `sandbox.mounts` error in the daemon log, restore the path or " +
        'correct the configuration, and restart the daemon, which checks its mounts once at startup. ' +
        `Then ${mention}use the **Request review** button above.`
    ].join('\n\n')
  }
  if (reason !== HOOK_DELIVERY_REASON_REVIEW_REQUEST_REQUIRED) return null
  return [
    '### How to start this review',
    'This pull request was opened by someone who cannot start a review here, so no agent ran. ' +
      `To review it, ${mention}use the **Request review** button above. ` +
      'Either path needs triage, write, or admin access to this repository. GitHub Actions ' +
      '**Approve and run workflows** also starts the waiting review when the pull-request workflow begins.'
  ].join('\n\n')
}
