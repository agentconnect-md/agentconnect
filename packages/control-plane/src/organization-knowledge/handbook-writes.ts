// What a daemon may write to the Handbook and read back about it (organization-handbook.md §6.3–§6.5, §8): observations with their evidence, the pool one agent is served, and the outcomes of its own observations.
import type {
  HandbookEvidenceRef,
  HandbookObservationItem,
  HandbookObserveOk,
  HandbookObserveReq,
  HandbookObserveResult,
  HandbookOutcomesOk,
  HandbookOutcomesReq,
  HandbookPoolOk,
  HandbookPoolReq
} from '@agentconnect.md/protocol'
import type { OrgId } from '../domain/ids.js'
import type {
  HandbookCountedEvidence,
  HandbookLearning,
  HandbookPoolRepo,
  HandbookRepo,
  HandbookSubmission
} from '../persistence/ports.js'
import { handbookPageReadable, type HandbookReader } from './handbook-map.js'
import { normalizeTopicName } from './handbook-page-text.js'
import {
  conversationOf,
  isWitness,
  outcomeStatus,
  poolServes,
  sessionStanding,
  turnVerdict,
  type SessionFacts
} from './handbook-rule.js'
import { searchLikePatterns, searchTerms } from './handbook-search.js'

/** How many candidates the pool query hands to the reader rule for each entry asked for. */
const POOL_CANDIDATE_FACTOR = 4
const CURSOR = /^(\d{1,19})\.([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/

/** An outcome feed's cursor: the place of the last item returned. */
export function encodeOutcomeCursor(position: { tx: bigint; id: string }): string {
  return `${position.tx}.${position.id}`
}

export function decodeOutcomeCursor(cursor: string): { tx: bigint; id: string } | null {
  const match = CURSOR.exec(cursor)
  return match ? { tx: BigInt(match[1]!), id: match[2]! } : null
}

const today = (now: Date) => now.toISOString().slice(0, 10)

export class HandbookWrites {
  constructor(
    private readonly pool: HandbookPoolRepo,
    private readonly pages: Pick<HandbookRepo, 'listPages'>
  ) {}

  learning(orgId: OrgId): Promise<HandbookLearning | null> {
    return this.pool.learning(orgId)
  }

  setLearning(orgId: OrgId, enabled: boolean, userId: string | null, now: Date): Promise<HandbookLearning | null> {
    return this.pool.setLearning(orgId, enabled, userId, now)
  }

  /** Apply one batch, item by item (§6.4): with learning off nothing is taken, and the reply says so. */
  async observe(orgId: OrgId, reader: HandbookReader, req: HandbookObserveReq, now: Date): Promise<HandbookObserveOk> {
    const refuseAll = (reason: HandbookObserveResult['reason']): HandbookObserveResult[] =>
      req.items.map((item) => ({ key: item.key, outcome: 'refused', counted: 0, ...(reason ? { reason } : {}) }))
    if ((await this.pool.learning(orgId))?.enabled !== true)
      return { learning: false, items: refuseAll('learning_off') }

    const cited = req.items.flatMap((item) => item.evidence.map((piece) => piece.sessionId))
    const rows = await this.pool.sessions(orgId, req.turn ? [req.turn.sessionId, ...cited] : cited)
    const sessions = new Map(rows.map((row) => [row.id, row]))
    // The conversation is the Control Plane's own session row's; evidence whose session it cannot vouch for counts for nothing.
    const counted = (piece: HandbookEvidenceRef): HandbookCountedEvidence[] => {
      const session = sessions.get(piece.sessionId)
      return session && sessionStanding(session, reader.agentId, orgId) === 'ok'
        ? [
            {
              class: piece.class,
              sessionId: session.id,
              messageRef: piece.messageRef,
              conversation: conversationOf(session)
            }
          ]
        : []
    }

    let turnEvidence: HandbookCountedEvidence[] | undefined
    let origin: 'dream' | 'stated' | 'private-share' | 'lead' = 'dream'
    if (req.turn) {
      const session: SessionFacts | undefined = sessions.get(req.turn.sessionId)
      const verdict = turnVerdict(req.turn, sessionStanding(session, reader.agentId, orgId))
      if ('refused' in verdict) return { learning: true, items: refuseAll(verdict.refused) }
      // A statement and a private share rest on the message that started the turn; a lead rests on nothing (§6.3).
      turnEvidence =
        verdict.submit === 'lead' || !session || !req.turn.messageRef
          ? []
          : [
              {
                class: verdict.submit,
                sessionId: session.id,
                messageRef: req.turn.messageRef,
                conversation: conversationOf(session)
              }
            ]
      origin = verdict.submit
      if (verdict.submit !== 'lead' && turnEvidence.length === 0)
        return { learning: true, items: refuseAll('unknown_session') }
    }

    const items: HandbookObserveResult[] = []
    for (const item of req.items) {
      const evidence = turnEvidence ?? item.evidence.flatMap(counted)
      const submission = this.submission(reader, item, evidence, origin, now)
      // A Dream's item needs a witness, except a confirm of a pool entry, which a private share may accompany (§6.2, §6.4).
      const needsWitness = !req.turn && !(item.kind === 'confirm' && item.observationId !== undefined)
      if ((needsWitness && !evidence.some(isWitness)) || (!req.turn && evidence.length === 0)) {
        items.push({ key: item.key, outcome: 'refused', reason: 'no_witness', counted: 0 })
        continue
      }
      items.push({ key: item.key, ...(await this.pool.submit(orgId, submission)) })
    }
    return { learning: true, items }
  }

  private submission(
    reader: HandbookReader,
    item: HandbookObservationItem,
    evidence: readonly HandbookCountedEvidence[],
    origin: 'dream' | 'stated' | 'private-share' | 'lead',
    now: Date
  ): HandbookSubmission {
    const base = { agentId: reader.agentId, reader, now, evidence }
    if (item.kind === 'observe')
      return {
        ...base,
        target: {
          kind: 'new',
          text: item.text,
          topic: item.topic,
          source: item.source,
          date: item.date ?? today(now),
          origin,
          ...(item.topicDescription ? { topicDescription: item.topicDescription } : {}),
          ...(item.replaces ? { replaces: item.replaces } : {})
        }
      }
    if (item.kind === 'confirm')
      return {
        ...base,
        target: item.observationId
          ? { kind: 'observation', id: item.observationId }
          : { kind: 'fact', id: item.factId! }
      }
    return {
      ...base,
      target: {
        kind: 'contradict',
        factId: item.factId,
        ...(item.correction ? { correction: { ...item.correction, date: item.correction.date ?? today(now) } } : {})
      }
    }
  }

  /** The pending observations one agent's Handbook pass is served (§8); none while learning is off. */
  async served(orgId: OrgId, reader: HandbookReader, req: HandbookPoolReq, now: Date): Promise<HandbookPoolOk> {
    if ((await this.pool.learning(orgId))?.enabled !== true) return { learning: false, observations: [] }
    const topics = req.topics?.map(normalizeTopicName)
    const [rows, pages] = await Promise.all([
      this.pool.pending(orgId, {
        agentId: reader.agentId,
        limit: req.limit * POOL_CANDIDATE_FACTOR,
        now,
        ...(topics ? { topics } : {}),
        ...(req.query ? { patterns: searchLikePatterns(searchTerms(req.query)) } : {})
      }),
      // An archived page is not listed, so its name reads as new here; a confirm on it is refused under the topic's lock.
      this.pages.listPages(orgId)
    ])
    const bySlug = new Map(
      pages.flatMap((page) => (page.kind === 'topic' && page.slug ? [[page.slug, page] as const] : []))
    )
    const scopeAll = reader.entryIds === undefined
    const observations = rows
      .filter((row) => {
        const page = bySlug.get(row.topic)
        return poolServes({
          own: row.sourceAgentId === reader.agentId,
          witnesses: row.witnesses,
          topic: page ? (handbookPageReadable(page, reader, 'members') ? 'readable' : 'unreadable') : 'new',
          scopeAll
        })
      })
      .slice(0, req.limit)
      .map((row) => ({
        id: row.id,
        text: row.text,
        topic: row.topic,
        topicDescription: row.topicDescription,
        newTopic: !bySlug.has(row.topic),
        source: row.source,
        date: row.date,
        origin: row.origin,
        own: row.sourceAgentId === reader.agentId,
        replaces: row.replaces,
        witnesses: row.witnesses,
        createdAt: row.createdAt.toISOString(),
        expiresAt: row.expiresAt.toISOString()
      }))
    return { learning: true, observations }
  }

  /** What changed for an agent's own observations since its cursor: statuses only (§4.3, §8); null for a cursor this feed never gave. */
  async outcomes(orgId: OrgId, agentId: string, req: HandbookOutcomesReq): Promise<HandbookOutcomesOk | null> {
    const after = req.cursor === undefined ? undefined : decodeOutcomeCursor(req.cursor)
    if (after === null) return null
    const rows = await this.pool.outcomes(orgId, { agentId, limit: req.limit + 1, ...(after ? { after } : {}) })
    const page = rows.slice(0, req.limit)
    const last = page[page.length - 1]
    return {
      items: page.map((row) => ({
        observationId: row.observationId,
        factId: row.factId,
        topic: row.topic,
        status: outcomeStatus(row.status, row.factStatus)
      })),
      cursor: last ? encodeOutcomeCursor(last.position) : (req.cursor ?? null),
      more: rows.length > req.limit
    }
  }
}
