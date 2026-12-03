import type { Clock } from '../domain/clock.js'
import type { OrgId } from '../domain/ids.js'
import type { ControlSender } from '../orchestrator/outbound.js'
import type { OrganizationKnowledgeRepo, OrganizationSuggestionRecord } from '../persistence/ports.js'
import { organizationSuggestionSnapshotToken, suggestionContentMatches } from './suggestion-snapshot.js'

/** At most this many of one agent's suggestions are published without review in any window (organization-knowledge.md §16.3). */
export const AUTO_PUBLISH_DAILY_LIMIT = 50
export const AUTO_PUBLISH_WINDOW_MS = 24 * 60 * 60 * 1000

/** What one attempt came to; every outcome but `accepted` leaves the row pending. */
export type AutoPublishOutcome =
  | 'accepted'
  | 'unreadable'
  | 'not_pending'
  | 'metadata_changed'
  | 'stale_target'
  | 'target_missing'
  | 'switch_off'
  | 'daily_limit'
  | 'not_automatic_target'

export interface KnowledgeAutoPublisherDeps {
  repo: Pick<OrganizationKnowledgeRepo, 'publishKnowledgeSuggestion' | 'countAutoPublished' | 'holdForOwner'>
  control: Pick<ControlSender, 'organizationSuggestionRead' | 'organizationSuggestionReview'>
  clock: Pick<Clock, 'now'>
  log: { warn: (obj: Record<string, unknown>, message: string) => void }
}

/** Accepts a sync's pending marked suggestions through §7.3 steps 3–5 with no owner's read (§16.3). */
export class KnowledgeAutoPublisher {
  private readonly inFlight = new Set<string>()

  constructor(private readonly deps: KnowledgeAutoPublisherDeps) {}

  /** After a sync's answer: each pending marked knowledge row this daemon indexed, one at a time; failures wait for the next sync. */
  async afterSync(orgId: OrgId, daemonId: string, rows: readonly OrganizationSuggestionRecord[]): Promise<void> {
    for (const row of rows) {
      if (row.state !== 'pending' || !row.autoPublish || row.kind !== 'knowledge') continue
      if (row.sourceDaemonId !== daemonId || this.inFlight.has(row.id)) continue
      this.inFlight.add(row.id)
      try {
        await this.publish(orgId, daemonId, row)
      } catch (err) {
        this.deps.log.warn({ err, suggestionId: row.id }, 'organization suggestion automatic publication deferred')
      } finally {
        this.inFlight.delete(row.id)
      }
    }
  }

  async publish(orgId: OrgId, daemonId: string, row: OrganizationSuggestionRecord): Promise<AutoPublishOutcome> {
    const now = new Date(this.deps.clock.now())
    const since = new Date(now.getTime() - AUTO_PUBLISH_WINDOW_MS)
    // The cheap read first, so an agent at its limit costs no body read; past it the row waits for an owner.
    if ((await this.deps.repo.countAutoPublished(orgId, row.sourceAgentId, since)) >= AUTO_PUBLISH_DAILY_LIMIT) {
      await this.deps.repo.holdForOwner(orgId, row.id)
      return 'daily_limit'
    }
    const ref = {
      sourceAgentId: row.sourceAgentId,
      dreamId: row.dreamId,
      candidateId: row.candidateId,
      ...(row.source === 'agent' ? { source: 'agent' as const } : {})
    }
    const content = await this.deps.control.organizationSuggestionRead(daemonId, { ...ref, kind: row.kind }, orgId)
    if (
      !content.exists ||
      !content.body ||
      content.body.kind !== 'knowledge' ||
      !suggestionContentMatches(row, content.digest, content.body)
    )
      return 'unreadable'
    const result = await this.deps.repo.publishKnowledgeSuggestion(
      orgId,
      row.id,
      { title: row.title, content: content.body.content, summary: row.summary, tags: row.tags },
      organizationSuggestionSnapshotToken(row),
      { now, since, max: AUTO_PUBLISH_DAILY_LIMIT }
    )
    if (result.outcome !== 'accepted') return result.outcome
    void this.deps.control
      .organizationSuggestionReview(daemonId, { ...ref, state: 'accepted' }, orgId)
      .catch((err: unknown) =>
        this.deps.log.warn({ err, suggestionId: row.id }, 'organization suggestion decision convergence deferred')
      )
    return 'accepted'
  }
}
