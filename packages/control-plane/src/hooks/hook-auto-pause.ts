/** Pauses a hook whose runs keep failing to start a session (webhook-triggers-and-github-events.md, Automatic Pause). */
import type { Clock } from '../domain/clock.js'
import type { HookId } from '../domain/ids.js'
import type { AuditRepo, HookRecord, HookRepo } from '../persistence/ports.js'

/** Consecutive failures with one reason before a hook pauses. */
export const HOOK_PAUSE_STREAK = 20
/** The least time a streak must cover, so one short outage's burst of deliveries pauses nothing. */
export const HOOK_PAUSE_MIN_SPAN_MS = 60 * 60_000
/** Run reasons that mean no session could start; a pause has no automatic resume yet, so reasons that clear by themselves stay out. */
export const HOOK_PAUSE_REASONS: ReadonlySet<string> = new Set(['session_start_failed'])

export interface HookAutoPauseDeps {
  hooks: Pick<HookRepo, 'pauseAfterFailureStreak'>
  /** Re-converge the relay pool on the paused hook. */
  broadcast(hook: HookRecord): Promise<void>
  audit?: Pick<AuditRepo, 'append'>
  clock: Clock
  log?: { warn(obj: unknown, msg?: string): void }
}

export class HookAutoPause {
  constructor(private readonly deps: HookAutoPauseDeps) {}

  /** Judge the streak one failed run may have completed; true when it paused the hook. Never throws. */
  async afterFailedRun(hookId: HookId, reason: string | undefined): Promise<boolean> {
    if (reason === undefined || !HOOK_PAUSE_REASONS.has(reason)) return false
    try {
      const hook = await this.deps.hooks.pauseAfterFailureStreak(hookId, {
        reason,
        threshold: HOOK_PAUSE_STREAK,
        minSpanMs: HOOK_PAUSE_MIN_SPAN_MS,
        at: new Date(this.deps.clock.now())
      })
      if (!hook) return false
      void this.deps.audit
        ?.append({
          kind: 'hook_change',
          orgId: hook.orgId,
          ...(hook.agentId ? { agentId: hook.agentId } : {}),
          frameType: 'rc/hook-assign',
          message: `hook ${hook.id} paused after ${hook.paused?.streak ?? HOOK_PAUSE_STREAK} consecutive ${reason} runs`,
          details: { hookId: hook.id, kind: hook.kind, paused: true, reason }
        })
        .catch(() => {})
      await this.deps.broadcast(hook)
      return true
    } catch (err) {
      this.deps.log?.warn({ hookId, err }, 'hook auto-pause: streak check failed')
      return false
    }
  }
}
