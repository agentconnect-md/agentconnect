// What the Notes watch keeps (notes.md §4.1): per agent and bot when watching started and last looked, and per conversation what its notes cover; never a message.
import type { StoreQueryResult } from './store-database.js'

export const NOTES_RECORD_SCHEMA = `
      CREATE TABLE IF NOT EXISTS notes_watch (
        agentId TEXT NOT NULL,
        integrationId TEXT NOT NULL,
        startedAt INTEGER NOT NULL,
        lookedAt INTEGER NOT NULL,
        PRIMARY KEY (agentId, integrationId)
      );
      CREATE TABLE IF NOT EXISTS notes_conversation (
        agentId TEXT NOT NULL,
        integrationId TEXT NOT NULL,
        conversationId TEXT NOT NULL,
        direct INTEGER NOT NULL DEFAULT 0,
        artifactId TEXT,
        coveredAt INTEGER NOT NULL,
        activityAt INTEGER NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (agentId, integrationId, conversationId)
      );
`

/** When an agent's bot was first watched, and when it last looked (0 before its first look). */
export interface NotesWatchRow {
  startedAt: number
  lookedAt: number
}

/** One conversation: the last activity seen, what its notes cover, and the failed runs for that activity. */
export interface NotesConversationRow {
  agentId: string
  integrationId: string
  conversationId: string
  direct: boolean
  /** The conversation's notes, once a run published them. */
  artifactId: string | null
  coveredAt: number
  activityAt: number
  attempts: number
}

export interface NotesRecordDatabase {
  query(sql: string, params: unknown[]): Promise<StoreQueryResult>
}

const num = (value: unknown): number => Number(value)

export class NotesRecords {
  constructor(private readonly db: NotesRecordDatabase) {}

  /** The bot's watch, started at `now` the first time it is asked for and not yet looked (`lookedAt` 0). */
  async watch(agentId: string, integrationId: string, now: number): Promise<NotesWatchRow> {
    await this.db.query(
      `INSERT INTO notes_watch (agentId, integrationId, startedAt, lookedAt) VALUES (?, ?, ?, 0)
       ON CONFLICT (agentId, integrationId) DO NOTHING`,
      [agentId, integrationId, now]
    )
    const { rows } = await this.db.query(
      'SELECT startedAt, lookedAt FROM notes_watch WHERE agentId = ? AND integrationId = ?',
      [agentId, integrationId]
    )
    const row = rows[0] as { startedAt: unknown; lookedAt: unknown }
    return { startedAt: num(row.startedAt), lookedAt: num(row.lookedAt) }
  }

  async looked(agentId: string, integrationId: string, at: number): Promise<void> {
    await this.db.query('UPDATE notes_watch SET lookedAt = ? WHERE agentId = ? AND integrationId = ?', [
      at,
      agentId,
      integrationId
    ])
  }

  /** Stop watching a bot whose Notes are off, so turning them on again starts afresh. */
  async forgetWatch(agentId: string, integrationId: string): Promise<void> {
    await this.db.query('DELETE FROM notes_watch WHERE agentId = ? AND integrationId = ?', [agentId, integrationId])
  }

  /** Note a conversation's latest activity; a first sighting covers nothing yet, and newer activity resets the attempts. */
  async saw(
    key: { agentId: string; integrationId: string; conversationId: string },
    direct: boolean,
    activityAt: number
  ): Promise<void> {
    await this.db.query(
      `INSERT INTO notes_conversation (agentId, integrationId, conversationId, direct, coveredAt, activityAt, attempts)
       VALUES (?, ?, ?, ?, 0, ?, 0)
       ON CONFLICT (agentId, integrationId, conversationId) DO UPDATE SET
         direct = excluded.direct,
         attempts = CASE WHEN excluded.activityAt > notes_conversation.activityAt THEN 0 ELSE notes_conversation.attempts END,
         activityAt = CASE WHEN excluded.activityAt > notes_conversation.activityAt THEN excluded.activityAt ELSE notes_conversation.activityAt END`,
      [key.agentId, key.integrationId, key.conversationId, direct ? 1 : 0, activityAt]
    )
  }

  /** The agent's conversations with activity its notes do not cover, oldest activity first. */
  async uncovered(agentId: string): Promise<NotesConversationRow[]> {
    const { rows } = await this.db.query(
      `SELECT agentId, integrationId, conversationId, direct, artifactId, coveredAt, activityAt, attempts
       FROM notes_conversation WHERE agentId = ? AND activityAt > coveredAt ORDER BY activityAt, conversationId`,
      [agentId]
    )
    return (rows as Record<string, unknown>[]).map((row) => ({
      agentId: String(row.agentId),
      integrationId: String(row.integrationId),
      conversationId: String(row.conversationId),
      direct: num(row.direct) === 1,
      artifactId: row.artifactId === null || row.artifactId === undefined ? null : String(row.artifactId),
      coveredAt: num(row.coveredAt),
      activityAt: num(row.activityAt),
      attempts: num(row.attempts)
    }))
  }

  /** A run ended without error: its notes now cover the activity it was given, kept as the artifact it published if any. */
  async covered(
    key: { agentId: string; integrationId: string; conversationId: string },
    activityAt: number,
    artifactId?: string
  ): Promise<void> {
    await this.db.query(
      `UPDATE notes_conversation SET coveredAt = ?, attempts = 0,
         artifactId = COALESCE(?, artifactId)
       WHERE agentId = ? AND integrationId = ? AND conversationId = ? AND coveredAt < ?`,
      [activityAt, artifactId ?? null, key.agentId, key.integrationId, key.conversationId, activityAt]
    )
  }

  /** The conversation's notes were deleted: no run is given their id again. */
  async forget(key: { agentId: string; integrationId: string; conversationId: string }): Promise<void> {
    await this.db.query(
      'UPDATE notes_conversation SET artifactId = NULL WHERE agentId = ? AND integrationId = ? AND conversationId = ?',
      [key.agentId, key.integrationId, key.conversationId]
    )
  }

  /** A run for this activity failed, or `attempts` ended its tries; one for newer activity has already reset the count. */
  async failed(
    key: { agentId: string; integrationId: string; conversationId: string },
    activityAt: number,
    attempts?: number
  ): Promise<void> {
    await this.db.query(
      `UPDATE notes_conversation SET attempts = COALESCE(?, attempts + 1)
       WHERE agentId = ? AND integrationId = ? AND conversationId = ? AND activityAt = ?`,
      [attempts ?? null, key.agentId, key.integrationId, key.conversationId, activityAt]
    )
  }

  async deleteForAgent(agentId: string): Promise<number> {
    await this.db.query('DELETE FROM notes_watch WHERE agentId = ?', [agentId])
    return (await this.db.query('DELETE FROM notes_conversation WHERE agentId = ?', [agentId])).changes
  }
}
