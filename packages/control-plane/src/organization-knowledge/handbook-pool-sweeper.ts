// Keeps the observation pool inside its limits (organization-handbook.md §6.4): deletes what expired, and applies the rule again to observations a limit held back. Armed by `startBackground()`, never in tests.
import type { Clock, TimerHandle } from '../domain/clock.js'
import type { HandbookPoolRepo } from '../persistence/ports.js'
import type { HandbookSweeperLog } from './handbook-index-sweeper.js'

export const HANDBOOK_POOL_SWEEP_INTERVAL_MS = 15 * 60 * 1000
export const HANDBOOK_POOL_SWEEP_BATCH = 200

export class HandbookPoolSweeper {
  private timer: TimerHandle | undefined
  private stopped = false

  constructor(
    private readonly repo: Pick<HandbookPoolRepo, 'expireDue' | 'reconsiderDue'>,
    private readonly clock: Clock,
    private readonly log?: HandbookSweeperLog,
    private readonly cfg = { intervalMs: HANDBOOK_POOL_SWEEP_INTERVAL_MS, batch: HANDBOOK_POOL_SWEEP_BATCH }
  ) {}

  /** Run one pass now and arm the periodic one. */
  start(): void {
    this.stopped = false
    void this.tick()
  }

  /** Cancel the loop on shutdown so no timer outlives the process. */
  stop(): void {
    this.stopped = true
    if (this.timer !== undefined) {
      this.clock.clearTimeout(this.timer)
      this.timer = undefined
    }
  }

  /** One pass, then re-arm; a failure is logged and never kills the loop. Exposed for tests. */
  async tick(): Promise<void> {
    if (this.timer !== undefined) {
      this.clock.clearTimeout(this.timer)
      this.timer = undefined
    }
    try {
      const now = new Date(this.clock.now())
      let expired = 0
      for (;;) {
        const batch = await this.repo.expireDue(now, this.cfg.batch)
        expired += batch
        if (batch < this.cfg.batch || this.stopped) break
      }
      const { considered, promoted } = await this.repo.reconsiderDue(now, this.cfg.batch)
      if (expired > 0 || promoted > 0)
        this.log?.info({ expired, considered, promoted }, 'handbook-pool-sweeper: pool swept')
    } catch (err) {
      this.log?.error({ err }, 'handbook-pool-sweeper: pass failed')
    } finally {
      if (!this.stopped) this.timer = this.clock.setTimeout(() => void this.tick(), this.cfg.intervalMs)
    }
  }
}
