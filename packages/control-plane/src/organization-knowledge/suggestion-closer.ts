// Closes the suggestion rows the Control Plane still holds (organization-handbook.md §8 step 2). It repeats because an older replica keeps writing pending rows until a rollout ends. Armed by `startBackground()`, never in tests.
import type { Clock, TimerHandle } from '../domain/clock.js'
import type { OrganizationKnowledgeRepo } from '../persistence/ports.js'
import type { HandbookSweeperLog } from './handbook-index-sweeper.js'

export const SUGGESTION_CLOSE_INTERVAL_MS = 15 * 60 * 1000

export class SuggestionCloser {
  private timer: TimerHandle | undefined
  private stopped = false

  constructor(
    private readonly repo: Pick<OrganizationKnowledgeRepo, 'closePendingSuggestions'>,
    private readonly clock: Clock,
    private readonly log?: HandbookSweeperLog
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
    try {
      const closed = await this.repo.closePendingSuggestions(new Date(this.clock.now()))
      if (closed > 0) this.log?.info({ closed }, 'suggestion-closer: pending organization suggestions closed')
    } catch (err) {
      this.log?.error({ err }, 'suggestion-closer: pass failed')
    } finally {
      if (!this.stopped) this.timer = this.clock.setTimeout(() => void this.tick(), SUGGESTION_CLOSE_INTERVAL_MS)
    }
  }
}
