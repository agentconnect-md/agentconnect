// The daemon's Handbook writes toward the Control Plane (organization-handbook.md §8): batches that outlast an outage, each item's result, the pool and the outcome feed.
import {
  HANDBOOK_OUTCOMES_MAX_ITEMS,
  HANDBOOK_POOL_MAX_ITEMS,
  type HandbookObservationItem,
  type HandbookObserveOk,
  type HandbookObserveReq,
  type HandbookObserveResult,
  type HandbookOutcomesOk,
  type HandbookOutcomeStatus,
  type HandbookPoolItem,
  type HandbookPoolOk,
  type HandbookTurn
} from '@agentconnect.md/protocol'
import type { HandbookLedger, HandbookOutcomeRow } from '../store/handbook-ledger.js'

/** The three write frames; each rejects when the Control Plane is out of reach or refuses the frame. */
export interface HandbookWirePort {
  /** Whether the frames may be sent now: the operator's switch is on and a connected Control Plane serves them. */
  available(): boolean
  observe(req: HandbookObserveReq): Promise<HandbookObserveOk>
  pool(req: { agentId: string; limit: number }): Promise<HandbookPoolOk>
  outcomes(req: { agentId: string; cursor?: string; limit: number }): Promise<HandbookOutcomesOk>
}

export interface HandbookWriterDeps {
  wire: HandbookWirePort
  ledger: HandbookLedger
  now(): number
  newId(): string
  log: { info(message: string): void; warn(message: string): void }
}

/** What became of one batch: its items' results, or that it waits for the Control Plane. */
export type HandbookBatchOutcome =
  { sent: true; learning: boolean; results: HandbookObserveResult[] } | { sent: false; held: boolean; reason: string }

/** Feed pages read in one pull, so an agent long away catches up over several Dreams instead of one long read. */
const MAX_OUTCOME_PAGES = 5

/** How long a reply saying learning is off stops a turn's statements before one is sent again to ask. */
export const HANDBOOK_LEARNING_RECHECK_MS = 10 * 60_000

/** Frame refusals that a retry cannot change; anything else is treated as an outage. */
const PERMANENT_CODES: readonly string[] = ['BAD_PAYLOAD', 'SCOPE_DENIED', 'UNAUTHORIZED', 'NOT_FOUND']

/** Why a send failed, as a log may say it: an error's code or name, never its message. */
function reasonOf(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code
  return typeof code === 'string' ? code : err instanceof Error ? err.name : 'unknown'
}

/** One line for the log: outcomes and reasons by count, never a sentence. */
export function describeResults(results: readonly HandbookObserveResult[]): string {
  const counts = new Map<string, number>()
  for (const result of results) {
    const label = result.reason ? `${result.outcome} (${result.reason})` : result.outcome
    counts.set(label, (counts.get(label) ?? 0) + 1)
  }
  return [...counts].map(([label, count]) => `${label} ${count}`).join(', ') || 'nothing'
}

export class HandbookWriter {
  /** One flush at a time: two would send the same held batch twice. */
  private flushing: Promise<void> | undefined

  /** When a reply last said an agent's organization has learning off; any reply saying it is on clears it. */
  private readonly learningOff = new Map<string, number>()

  constructor(private readonly deps: HandbookWriterDeps) {}

  private noteLearning(agentId: string, learning: boolean): void {
    if (learning) this.learningOff.delete(agentId)
    else this.learningOff.set(agentId, this.deps.now())
  }

  /** Whether a reply said learning is off recently enough that asking again is not due. */
  private learningStopped(agentId: string): boolean {
    const at = this.learningOff.get(agentId)
    return at !== undefined && this.deps.now() - at <= HANDBOOK_LEARNING_RECHECK_MS
  }

  /** Send one checked batch from a Dream's Handbook pass; it is held first, so an outage or a restart loses nothing. */
  async submit(agentId: string, items: HandbookObservationItem[]): Promise<HandbookBatchOutcome> {
    if (items.length === 0) return { sent: true, learning: true, results: [] }
    const batch = { batchId: this.deps.newId(), agentId, items, createdAt: this.deps.now() }
    await this.deps.ledger.hold(batch)
    return await this.send(batch)
  }

  /** Send what an outage left behind for these agents, oldest first; stops at the first batch that still cannot go. */
  flush(agentIds: readonly string[]): Promise<void> {
    this.flushing ??= (async () => {
      try {
        if (!this.deps.wire.available()) return
        for (const batch of await this.deps.ledger.held(agentIds, this.deps.now())) {
          const outcome = await this.send(batch)
          if (!outcome.sent && outcome.held) return
        }
      } catch (err) {
        this.deps.log.warn(`handbook: held observations not sent (${reasonOf(err)})`)
      } finally {
        this.flushing = undefined
      }
    })()
    return this.flushing
  }

  private async send(batch: {
    batchId: string
    agentId: string
    items: HandbookObservationItem[]
  }): Promise<HandbookBatchOutcome> {
    if (!this.deps.wire.available()) return { sent: false, held: true, reason: 'unavailable' }
    let reply: HandbookObserveOk
    try {
      reply = await this.deps.wire.observe({ agentId: batch.agentId, items: batch.items })
    } catch (err) {
      const reason = reasonOf(err)
      const permanent = PERMANENT_CODES.includes(reason)
      // A frame the Control Plane refuses whole would be refused again; an outage keeps the batch for the reconnect.
      if (permanent) await this.deps.ledger.release(batch.batchId)
      this.deps.log.warn(
        `handbook: agent "${batch.agentId}" batch of ${batch.items.length} ${permanent ? 'refused' : 'held'} (${reason})`
      )
      return { sent: false, held: !permanent, reason }
    }
    await this.deps.ledger.release(batch.batchId)
    this.noteLearning(batch.agentId, reply.learning)
    await this.note(batch.agentId, batch.items, reply.items)
    this.deps.log.info(
      reply.learning
        ? `handbook: agent "${batch.agentId}" sent ${batch.items.length}: ${describeResults(reply.items)}`
        : `handbook: agent "${batch.agentId}" sent ${batch.items.length}; the organization has Handbook learning off, nothing was taken`
    )
    return { sent: true, learning: reply.learning, results: reply.items }
  }

  /** One live turn's statement (§6.3), sent at once and never held; nothing is sent while a recent reply said learning is off. */
  async state(
    agentId: string,
    turn: HandbookTurn,
    item: HandbookObservationItem
  ): Promise<{ learning: boolean; result: HandbookObserveResult | undefined }> {
    if (this.learningStopped(agentId)) return { learning: false, result: undefined }
    const reply = await this.deps.wire.observe({ agentId, turn, items: [item] })
    this.noteLearning(agentId, reply.learning)
    await this.note(agentId, [item], reply.items)
    return { learning: reply.learning, result: reply.items.find((result) => result.key === item.key) }
  }

  /** Keep the status each result gave an observation of this agent's own, so the feed's later changes have a row to change. */
  private async note(
    agentId: string,
    items: readonly HandbookObservationItem[],
    results: readonly HandbookObserveResult[]
  ): Promise<void> {
    const rows: HandbookOutcomeRow[] = []
    for (const result of results) {
      const item = items.find((candidate) => candidate.key === result.key)
      // Only a new statement is the agent's own observation; a confirm reaches somebody else's.
      if (!item || item.kind !== 'observe' || !result.observationId) continue
      if (result.outcome !== 'effective' && result.outcome !== 'pending') continue
      rows.push({
        observationId: result.observationId,
        topic: item.topic,
        status: result.outcome,
        factId: result.factId ?? null
      })
    }
    if (rows.length) await this.deps.ledger.record(agentId, rows, null, this.deps.now()).catch(() => {})
  }

  /** The pool entries one agent's Handbook pass may see; undefined when learning is off or the pool cannot be read, and the pass then does not run. */
  async pool(agentId: string): Promise<HandbookPoolItem[] | undefined> {
    if (!this.deps.wire.available()) return undefined
    try {
      const reply = await this.deps.wire.pool({ agentId, limit: HANDBOOK_POOL_MAX_ITEMS })
      this.noteLearning(agentId, reply.learning)
      return reply.learning ? reply.observations : undefined
    } catch (err) {
      this.deps.log.warn(`handbook: agent "${agentId}" pool not read (${reasonOf(err)})`)
      return undefined
    }
  }

  /** Read the outcome feed from the cursor this daemon holds into the ledger; an empty page settles nothing, since the feed may answer late. */
  async pullOutcomes(agentId: string): Promise<void> {
    if (!this.deps.wire.available()) return
    try {
      for (let page = 0; page < MAX_OUTCOME_PAGES; page += 1) {
        const cursor = await this.deps.ledger.cursor(agentId)
        const reply = await this.deps.wire.outcomes({
          agentId,
          ...(cursor ? { cursor } : {}),
          limit: HANDBOOK_OUTCOMES_MAX_ITEMS
        })
        await this.deps.ledger.record(agentId, reply.items, reply.cursor, this.deps.now())
        // A page that moves the cursor nowhere would be read again for ever.
        if (!reply.more || !reply.cursor || reply.cursor === cursor) return
      }
    } catch (err) {
      this.deps.log.warn(`handbook: agent "${agentId}" outcomes not read (${reasonOf(err)})`)
    }
  }
}

/** A status in the words a model is given. */
export const OUTCOME_WORDS: Record<HandbookOutcomeStatus, string> = {
  effective: 'took effect',
  retired: 'refuted',
  disputed: 'disputed',
  expired: 'expired',
  pending: 'held'
}

const OUTCOME_ORDER: readonly HandbookOutcomeStatus[] = ['effective', 'disputed', 'retired', 'expired', 'pending']
/** Topics one note lists; the rest are one closing count. */
const MAX_OUTCOME_TOPICS = 40

/** The outcomes of an agent's earlier observations as a memory pass reads them: topics and statuses by count, never a sentence (§4.3). */
export function renderOutcomeNote(rows: readonly HandbookOutcomeRow[]): string | undefined {
  if (rows.length === 0) return undefined
  const byTopic = new Map<string, Map<HandbookOutcomeStatus, number>>()
  for (const row of rows) {
    // A topic's name is the one piece of text here; one that is not a plain single line is counted without it.
    const topic = /^[^\u0000-\u001f\u007f\u2028\u2029]{1,128}$/.test(row.topic) ? row.topic : '(unnamed)'
    const counts = byTopic.get(topic) ?? new Map<HandbookOutcomeStatus, number>()
    counts.set(row.status, (counts.get(row.status) ?? 0) + 1)
    byTopic.set(topic, counts)
  }
  const topics = [...byTopic]
  const lines = topics.slice(0, MAX_OUTCOME_TOPICS).map(([topic, counts]) => {
    const said = OUTCOME_ORDER.filter((status) => counts.has(status)).map(
      (status) => `${counts.get(status)} ${OUTCOME_WORDS[status]}`
    )
    return `- ${topic}: ${said.join(', ')}`
  })
  const more = topics.length - MAX_OUTCOME_TOPICS
  return [...lines, ...(more > 0 ? [`- and ${more} more topics`] : [])].join('\n')
}
