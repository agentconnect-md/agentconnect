// Indexes the Handbook pages whose current revision the fact index has not seen (organization-handbook.md §7): the core entries that predate it, and a revision written by a replica that does. Armed by `startBackground()`, never in tests.
import type { Clock, TimerHandle } from '../domain/clock.js'
import type { HandbookRepo } from '../persistence/ports.js'

export const HANDBOOK_INDEX_SWEEP_INTERVAL_MS = 10 * 60 * 1000
/** A later pass looks only at pages written since the last one began, less this margin for clocks that differ. */
export const HANDBOOK_INDEX_SWEEP_MARGIN_MS = 5 * 60 * 1000
export const HANDBOOK_INDEX_SWEEP_BATCH = 500

export interface HandbookSweeperLog {
  info(obj: unknown, msg?: string): void
  error(obj: unknown, msg?: string): void
}

export class HandbookIndexSweeper {
  private timer: TimerHandle | undefined
  private stopped = false
  private lastPassAt: number | undefined

  constructor(
    private readonly repo: Pick<HandbookRepo, 'indexStalePages'>,
    private readonly clock: Clock,
    private readonly log?: HandbookSweeperLog,
    private readonly cfg = { intervalMs: HANDBOOK_INDEX_SWEEP_INTERVAL_MS, batch: HANDBOOK_INDEX_SWEEP_BATCH }
  ) {}

  /** Run the first pass over every page now and arm the periodic one. */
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
    const startedAt = this.clock.now()
    try {
      const since =
        this.lastPassAt === undefined ? undefined : new Date(this.lastPassAt - HANDBOOK_INDEX_SWEEP_MARGIN_MS)
      let pages = 0
      let after: string | undefined
      // A page with no fact line is looked at on every pass, so batches go by id and never repeat one.
      for (;;) {
        const batch = await this.repo.indexStalePages({
          ...(since ? { since } : {}),
          ...(after ? { after } : {}),
          limit: this.cfg.batch,
          now: new Date(this.clock.now())
        })
        pages += batch.pages
        if (batch.pages < this.cfg.batch || batch.last === null || this.stopped) break
        after = batch.last
      }
      this.lastPassAt = startedAt
      if (pages > 0) this.log?.info({ pages }, 'handbook-index-sweeper: indexed pages')
    } catch (err) {
      this.log?.error({ err }, 'handbook-index-sweeper: pass failed')
    } finally {
      if (!this.stopped) this.timer = this.clock.setTimeout(() => void this.tick(), this.cfg.intervalMs)
    }
  }
}
