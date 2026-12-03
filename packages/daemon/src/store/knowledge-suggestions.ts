// Knowledge an agent suggests in a turn (organization-knowledge.md §16.1): its body staged here until an owner decides, its metadata synced like a Dream candidate's.
import { createHash } from 'node:crypto'
import {
  OrganizationSuggestionContentBody,
  organizationSuggestionCanonical,
  type OrganizationSuggestionChunk,
  type OrganizationSuggestionInfo,
  type OrganizationSuggestionReadReq
} from '@agentconnect.md/protocol'
import type { StoreQueryResult } from './store-database.js'

export const KNOWLEDGE_SUGGESTION_SCHEMA = `
      CREATE TABLE IF NOT EXISTS knowledge_suggestions (
        agentId TEXT NOT NULL,
        candidateId TEXT NOT NULL,
        sessionId TEXT NOT NULL,          -- the outward id of the session that suggested it
        info TEXT NOT NULL,               -- JSON OrganizationSuggestionInfo (metadata only)
        body TEXT NOT NULL,               -- JSON OrganizationSuggestionContentBody, exactly the bytes a read serves
        createdAt TEXT NOT NULL,
        PRIMARY KEY (agentId, candidateId)
      );
      CREATE INDEX IF NOT EXISTS knowledge_suggestions_created ON knowledge_suggestions (createdAt);
`

/** A suggestion as the sync carries it: the session stands where a Dream candidate has its dream. */
export type AgentSuggestionInventoryItem = OrganizationSuggestionInfo & {
  sourceAgentId: string
  dreamId: string
  source: 'agent'
}

export interface KnowledgeSuggestionDatabase {
  query(sql: string, params: unknown[]): Promise<StoreQueryResult>
}

/** Every row is pending: a decision from the Control Plane removes it. */
export class KnowledgeSuggestions {
  constructor(private readonly db: KnowledgeSuggestionDatabase) {}

  /** Stage one suggestion unless the agent already holds `cap` pending ones; false when refused for the cap. */
  async stage(
    agentId: string,
    sessionId: string,
    info: OrganizationSuggestionInfo,
    body: OrganizationSuggestionContentBody,
    cap: number
  ): Promise<boolean> {
    const { changes } = await this.db.query(
      `INSERT INTO knowledge_suggestions (agentId, candidateId, sessionId, info, body, createdAt)
       SELECT ?, ?, ?, ?, ?, ?
       WHERE (SELECT COUNT(*) FROM knowledge_suggestions WHERE agentId = ?) < ?`,
      [agentId, info.candidateId, sessionId, JSON.stringify(info), JSON.stringify(body), info.createdAt, agentId, cap]
    )
    return changes > 0
  }

  /** These agents' pending suggestions' metadata, for the sync; the per-agent cap bounds it. */
  async inventory(agentIds: readonly string[]): Promise<AgentSuggestionInventoryItem[]> {
    if (agentIds.length === 0) return []
    const { rows } = await this.db.query(
      `SELECT agentId, sessionId, info FROM knowledge_suggestions WHERE agentId IN (${agentIds.map(() => '?').join(', ')})
       ORDER BY createdAt ASC, candidateId ASC`,
      [...agentIds]
    )
    return (rows as { agentId: string; sessionId: string; info: string }[]).map((row) => ({
      ...(JSON.parse(row.info) as OrganizationSuggestionInfo),
      sourceAgentId: row.agentId,
      dreamId: row.sessionId,
      source: 'agent' as const
    }))
  }

  /** One slice of a pending suggestion's body, re-verified against its digest; absent once decided or when it no longer matches. */
  async read(req: OrganizationSuggestionReadReq): Promise<OrganizationSuggestionChunk> {
    const { rows } = await this.db.query(
      'SELECT info, body FROM knowledge_suggestions WHERE agentId = ? AND candidateId = ? AND sessionId = ?',
      [req.sourceAgentId, req.candidateId, req.dreamId]
    )
    const row = rows[0] as { info: string; body: string } | undefined
    const info = row ? (JSON.parse(row.info) as OrganizationSuggestionInfo) : undefined
    const absent = {
      sourceAgentId: req.sourceAgentId,
      dreamId: req.dreamId,
      candidateId: req.candidateId,
      digest: info?.digest ?? `sha256:${'0'.repeat(64)}`,
      exists: false as const,
      size: 0,
      offset: 0,
      nextOffset: 0,
      data: '',
      truncated: false
    }
    if (!row || !info || info.kind !== req.kind) return absent
    const raw = Buffer.from(row.body, 'utf8')
    const parsed = OrganizationSuggestionContentBody.safeParse(parseJson(row.body))
    if (!parsed.success || parsed.data.kind !== info.kind) return absent
    const digest = `sha256:${createHash('sha256').update(organizationSuggestionCanonical(parsed.data)).digest('hex')}`
    if (digest !== info.digest) return absent
    if (req.offset > raw.byteLength) throw new RangeError('organization suggestion offset exceeds body size')
    const end = Math.min(raw.byteLength, req.offset + req.limit)
    return {
      ...absent,
      digest,
      exists: true,
      size: raw.byteLength,
      offset: req.offset,
      nextOffset: end,
      data: raw.subarray(req.offset, end).toString('base64'),
      truncated: end < raw.byteLength
    }
  }

  /** The Control Plane decided: nothing of the suggestion is kept, its decision being central. */
  async settle(agentId: string, sessionId: string, candidateId: string): Promise<void> {
    await this.db.query('DELETE FROM knowledge_suggestions WHERE agentId = ? AND candidateId = ? AND sessionId = ?', [
      agentId,
      candidateId,
      sessionId
    ])
  }

  async deleteForAgent(agentId: string): Promise<number> {
    return (await this.db.query('DELETE FROM knowledge_suggestions WHERE agentId = ?', [agentId])).changes
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}
