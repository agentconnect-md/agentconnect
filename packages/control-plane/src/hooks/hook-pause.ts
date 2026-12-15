// Pauses a hook whose runs keep failing for one cause, and resumes it (webhook-triggers-and-github-events.md, Pausing a hook that cannot start).
import {
  HOOK_REPORT_REASON_PROVIDER_AUTH_REQUIRED,
  HOOK_REPORT_REASON_PROVIDER_QUOTA_EXHAUSTED,
  HOOK_REPORT_REASON_SANDBOX_MOUNT_UNAVAILABLE,
  SESSION_LIMIT_REACHED
} from '@agentconnect.md/protocol'
import type { Clock, TimerHandle } from '../domain/clock.js'
import type { AgentId, HookId, OrgId } from '../domain/ids.js'
import { placedOnCloud } from '../http/org-standing.js'
import type { OrgStanding } from '../key-server/org-standing.js'
import type { AgentRecord, HookRecord, HookRepo, MemberSetRepo } from '../persistence/ports.js'

/** Run failures whose cause lies outside the delivery, so every later delivery fails the same way until it clears. */
export const HOOK_PAUSE_REASONS: ReadonlySet<string> = new Set([
  'session_start_failed',
  HOOK_REPORT_REASON_SANDBOX_MOUNT_UNAVAILABLE,
  SESSION_LIMIT_REACHED,
  HOOK_REPORT_REASON_PROVIDER_AUTH_REQUIRED,
  HOOK_REPORT_REASON_PROVIDER_QUOTA_EXHAUSTED
])
/** The pause reason of a provider quota stop on Cloud while the organization may not start Cloud compute. */
export const HOOK_PAUSED_OUT_OF_CREDITS = 'out_of_credits'
/** Failures in a row before a pause. */
export const HOOK_PAUSE_THRESHOLD = 10
/** How long the streak must have lasted, so a burst during a short outage never pauses a hook. */
export const HOOK_PAUSE_MIN_SPAN_MS = 24 * 60 * 60 * 1000
export const HOOK_RESUME_SWEEP_INTERVAL_MS = 10 * 60 * 1000

export interface HookPauseDeps {
  hooks: Pick<HookRepo, 'pauseOnFailureStreak' | 'repausedAs' | 'resume' | 'listPaused'>
  agents: { getUnscoped(agentId: AgentId): Promise<AgentRecord | null> }
  memberSets: Pick<MemberSetRepo, 'get' | 'setIdOf'>
  /** Absent: no install-wide standing gate, so no pause is ever read as out of credits. */
  standing?: OrgStanding
  /** Re-converges the relay pool: a paused hook's rule leaves it, a resumed one's returns. */
  converge(hook: HookRecord): Promise<void>
  clock: Clock
  log?: { info(obj: unknown, msg?: string): void; warn(obj: unknown, msg?: string): void }
}

export class HookPauseService {
  private timer: TimerHandle | undefined
  private stopped = true

  constructor(private readonly deps: HookPauseDeps) {}

  /** After a failed run: pause the hook once its streak for this reason is long and old enough. Never throws. */
  async afterFailedRun(hookId: HookId, reason: string | undefined): Promise<void> {
    if (!reason || !HOOK_PAUSE_REASONS.has(reason)) return
    try {
      const at = new Date(this.deps.clock.now())
      const startedBy = new Date(at.getTime() - HOOK_PAUSE_MIN_SPAN_MS)
      const paused = await this.deps.hooks.pauseOnFailureStreak(
        hookId,
        { reason, threshold: HOOK_PAUSE_THRESHOLD, startedBy },
        at
      )
      if (!paused) return
      const hook =
        reason === HOOK_REPORT_REASON_PROVIDER_QUOTA_EXHAUSTED && (await this.outOfCredits(paused))
          ? ((await this.deps.hooks.repausedAs(paused.id, reason, HOOK_PAUSED_OUT_OF_CREDITS)) ?? paused)
          : paused
      this.deps.log?.info(
        { hookId, orgId: hook.orgId, reason: hook.pausedReason },
        'hook paused: its runs kept failing'
      )
      await this.converge(hook)
    } catch (err) {
      this.deps.log?.warn({ err, hookId }, 'hook pause check failed')
    }
  }

  /** Clear a pause by hand; the record when the hook was paused, else null. */
  async resume(orgId: OrgId, hookId: HookId, userId?: string): Promise<HookRecord | null> {
    const at = new Date(this.deps.clock.now())
    const hook = await this.deps.hooks.resume(orgId, hookId, at, userId ? { userId } : {})
    if (hook) await this.converge(hook)
    return hook
  }

  /** Resume each hook whose cause has cleared: a new UTC month for the session limit, Cloud standing for credits. */
  async sweep(): Promise<number> {
    const now = new Date(this.deps.clock.now())
    let resumed = 0
    for (const hook of await this.deps.hooks.listPaused([SESSION_LIMIT_REACHED, HOOK_PAUSED_OUT_OF_CREDITS])) {
      if (!hook.pausedReason || !(await this.causeCleared(hook, now))) continue
      const fresh = await this.deps.hooks.resume(hook.orgId, hook.id, now, { reason: hook.pausedReason })
      if (!fresh) continue
      resumed++
      this.deps.log?.info(
        { hookId: hook.id, orgId: hook.orgId, reason: hook.pausedReason },
        'hook resumed: its cause cleared'
      )
      await this.converge(fresh)
    }
    return resumed
  }

  start(): void {
    if (!this.stopped) return
    this.stopped = false
    this.arm()
  }

  stop(): void {
    this.stopped = true
    if (this.timer !== undefined) {
      this.deps.clock.clearTimeout(this.timer)
      this.timer = undefined
    }
  }

  private arm(): void {
    if (this.stopped) return
    this.timer = this.deps.clock.setTimeout(() => void this.tick(), HOOK_RESUME_SWEEP_INTERVAL_MS)
  }

  private async tick(): Promise<void> {
    this.timer = undefined
    try {
      await this.sweep()
    } catch (err) {
      this.deps.log?.warn({ err }, 'hook resume sweep failed')
    } finally {
      this.arm()
    }
  }

  private async causeCleared(hook: HookRecord, now: Date): Promise<boolean> {
    if (hook.pausedReason === SESSION_LIMIT_REACHED) {
      const monthStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)
      return hook.pausedAt != null && hook.pausedAt.getTime() < monthStart
    }
    if (hook.pausedReason === HOOK_PAUSED_OUT_OF_CREDITS) {
      return (await this.deps.standing?.check(hook.orgId))?.allowed === true
    }
    return false
  }

  // Only a Cloud placement draws on credits; a self-hosted runtime's quota is its own provider account.
  private async outOfCredits(hook: HookRecord): Promise<boolean> {
    if (!this.deps.standing || !hook.agentId) return false
    const agent = await this.deps.agents.getUnscoped(hook.agentId)
    if (!agent || !(await placedOnCloud(this.deps.memberSets, agent))) return false
    const verdict = await this.deps.standing.check(hook.orgId)
    return !verdict.allowed && verdict.reason === 'suspended'
  }

  private async converge(hook: HookRecord): Promise<void> {
    try {
      await this.deps.converge(hook)
    } catch (err) {
      this.deps.log?.warn({ err, hookId: hook.id }, 'hook pause: relay converge failed')
    }
  }
}
