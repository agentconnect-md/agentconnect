// The daemon's durable Handbook write state (organization-handbook.md §8): checked batches waiting for the Control Plane, the outcome cursor, and each observation's latest status.
import type { HandbookObservationItem, HandbookOutcomeStatus } from '@agentconnect.md/protocol'
import type { StoreQueryResult } from './store-database.js'

export const HANDBOOK_LEDGER_SCHEMA = `
      CREATE TABLE IF NOT EXISTS handbook_outbox (
        batchId TEXT PRIMARY KEY,
        agentId TEXT NOT NULL,
        items TEXT NOT NULL,              -- JSON HandbookObservationItem[]: checked and masked, exactly what is sent
        createdAt INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS handbook_outbox_agent ON handbook_outbox (agentId, createdAt);
      CREATE TABLE IF NOT EXISTS handbook_cursors (
        agentId TEXT PRIMARY KEY,
        feedCursor TEXT NOT NULL,         -- the cursor the outcome feed last gave this agent
        updatedAt INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS handbook_outcomes (
        agentId TEXT NOT NULL,
        observationId TEXT NOT NULL,
        topic TEXT NOT NULL,
        status TEXT NOT NULL,             -- pending | effective | disputed | retired | expired; never a sentence
        factId TEXT,
        changedAt INTEGER NOT NULL,
        told INTEGER NOT NULL DEFAULT 0,  -- 1 once a completed memory pass was given this status
        PRIMARY KEY (agentId, observationId)
      );
`

/** Batches one agent may hold while the Control Plane is out of reach; the oldest goes first. */
export const HANDBOOK_OUTBOX_MAX_BATCHES = 20
/** How long a held batch is worth sending: past it the evidence's sessions may be gone and the sentence stale. */
export const HANDBOOK_OUTBOX_MAX_AGE_MS = 7 * 24 * 60 * 60_000

export interface HandbookLedgerDatabase {
  query(sql: string, params: unknown[]): Promise<StoreQueryResult>
}

export interface HandbookOutboxBatch {
  batchId: string
  agentId: string
  items: HandbookObservationItem[]
  createdAt: number
}

/** One observation's latest status as the outcome feed gave it. */
export interface HandbookOutcomeRow {
  observationId: string
  topic: string
  status: HandbookOutcomeStatus
  factId: string | null
}

const STATUSES: readonly string[] = ['pending', 'effective', 'disputed', 'retired', 'expired']

export class HandbookLedger {
  constructor(private readonly db: HandbookLedgerDatabase) {}

  /** Hold one checked batch until the Control Plane answers for it; an agent past its cap loses its oldest. */
  async hold(batch: HandbookOutboxBatch): Promise<void> {
    await this.db.query('INSERT INTO handbook_outbox (batchId, agentId, items, createdAt) VALUES (?, ?, ?, ?)', [
      batch.batchId,
      batch.agentId,
      JSON.stringify(batch.items),
      batch.createdAt
    ])
    const { rows } = await this.db.query(
      'SELECT batchId FROM handbook_outbox WHERE agentId = ? ORDER BY createdAt DESC, batchId DESC',
      [batch.agentId]
    )
    for (const row of (rows as { batchId: string }[]).slice(HANDBOOK_OUTBOX_MAX_BATCHES))
      await this.release(row.batchId)
  }

  /** The batches still held for these agents, oldest first; one past its age is dropped here instead of returned. */
  async held(agentIds: readonly string[], now: number): Promise<HandbookOutboxBatch[]> {
    if (agentIds.length === 0) return []
    await this.db.query(
      `DELETE FROM handbook_outbox WHERE createdAt < ? AND agentId IN (${agentIds.map(() => '?').join(', ')})`,
      [now - HANDBOOK_OUTBOX_MAX_AGE_MS, ...agentIds]
    )
    const { rows } = await this.db.query(
      `SELECT batchId, agentId, items, createdAt FROM handbook_outbox
       WHERE agentId IN (${agentIds.map(() => '?').join(', ')}) ORDER BY createdAt ASC, batchId ASC`,
      [...agentIds]
    )
    return (rows as { batchId: string; agentId: string; items: string; createdAt: number | string }[]).flatMap(
      (row) => {
        try {
          const items = JSON.parse(row.items) as HandbookObservationItem[]
          return Array.isArray(items)
            ? [{ batchId: row.batchId, agentId: row.agentId, items, createdAt: Number(row.createdAt) }]
            : []
        } catch {
          return []
        }
      }
    )
  }

  /** Forget a batch: the Control Plane answered for it, or it can never be taken. */
  async release(batchId: string): Promise<void> {
    await this.db.query('DELETE FROM handbook_outbox WHERE batchId = ?', [batchId])
  }

  /** The cursor the outcome feed last gave this agent. */
  async cursor(agentId: string): Promise<string | undefined> {
    const { rows } = await this.db.query('SELECT feedCursor FROM handbook_cursors WHERE agentId = ?', [agentId])
    const cursor = (rows[0] as { feedCursor?: unknown } | undefined)?.feedCursor
    return typeof cursor === 'string' && cursor ? cursor : undefined
  }

  /** Record one page of the feed: each observation's latest status, then the cursor that follows the page. */
  async record(
    agentId: string,
    items: readonly HandbookOutcomeRow[],
    cursor: string | null,
    at: number
  ): Promise<void> {
    for (const item of items) {
      if (!STATUSES.includes(item.status)) continue
      // A status that did not change keeps whether a memory pass was told of it.
      await this.db.query(
        `INSERT INTO handbook_outcomes (agentId, observationId, topic, status, factId, changedAt, told)
         VALUES (?, ?, ?, ?, ?, ?, 0)
         ON CONFLICT (agentId, observationId)
         DO UPDATE SET topic = excluded.topic, factId = excluded.factId, changedAt = excluded.changedAt,
           told = CASE WHEN handbook_outcomes.status = excluded.status THEN handbook_outcomes.told ELSE 0 END,
           status = excluded.status`,
        [agentId, item.observationId, item.topic, item.status, item.factId, at]
      )
    }
    if (cursor)
      await this.db.query(
        `INSERT INTO handbook_cursors (agentId, feedCursor, updatedAt) VALUES (?, ?, ?)
         ON CONFLICT (agentId) DO UPDATE SET feedCursor = excluded.feedCursor, updatedAt = excluded.updatedAt`,
        [agentId, cursor, at]
      )
  }

  /** The statuses no completed memory pass was given yet, oldest change first. */
  async untold(agentId: string): Promise<HandbookOutcomeRow[]> {
    const { rows } = await this.db.query(
      `SELECT observationId, topic, status, factId FROM handbook_outcomes
       WHERE agentId = ? AND told = 0 ORDER BY changedAt ASC, observationId ASC`,
      [agentId]
    )
    return (rows as { observationId: string; topic: string; status: string; factId: string | null }[]).map((row) => ({
      observationId: row.observationId,
      topic: row.topic,
      status: row.status as HandbookOutcomeStatus,
      factId: row.factId ?? null
    }))
  }

  /** Mark these statuses told; one that changed since it was read stays untold. */
  async markTold(agentId: string, told: readonly HandbookOutcomeRow[]): Promise<void> {
    for (const row of told)
      await this.db.query(
        'UPDATE handbook_outcomes SET told = 1 WHERE agentId = ? AND observationId = ? AND status = ?',
        [agentId, row.observationId, row.status]
      )
  }

  /** Remove everything held for an agent that is gone. */
  async deleteForAgent(agentId: string): Promise<void> {
    for (const table of ['handbook_outbox', 'handbook_cursors', 'handbook_outcomes'])
      await this.db.query(`DELETE FROM ${table} WHERE agentId = ?`, [agentId])
  }
}
