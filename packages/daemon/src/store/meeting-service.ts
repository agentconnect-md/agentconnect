// The meeting service's daemon-side state (google-meeting-service.md §8.1, §8.3): the meetings each session started, and each routing ticket's wakes.
import type { StoreQueryResult } from './store-database.js'

export const MEETING_SERVICE_SCHEMA = `
      CREATE TABLE IF NOT EXISTS meeting_service_session (
        sessionKey TEXT NOT NULL,
        meetingId TEXT NOT NULL,
        agentId TEXT NOT NULL,
        createdAt INTEGER NOT NULL,
        PRIMARY KEY (sessionKey, meetingId)
      );
      CREATE INDEX IF NOT EXISTS meeting_service_session_agent ON meeting_service_session (agentId);
      CREATE TABLE IF NOT EXISTS meeting_service_ticket (
        ticketId TEXT PRIMARY KEY,
        agentId TEXT NOT NULL,
        highestSeq INTEGER NOT NULL,
        woken TEXT NOT NULL,
        mentionedAt INTEGER,
        updatedAt INTEGER NOT NULL
      );
`

/** What a routing ticket has delivered: the highest `seq`, the once-only kinds already woken, and the last `mentioned` wake. */
export interface MeetingTicketRow {
  ticketId: string
  agentId: string
  highestSeq: number
  woken: string[]
  mentionedAt: number | null
  updatedAt: number
}

export interface MeetingServiceDatabase {
  query(sql: string, params: unknown[]): Promise<StoreQueryResult>
}

export class MeetingServiceState {
  constructor(private readonly db: MeetingServiceDatabase) {}

  /** Remember a meeting `joinMeeting` returned to this session; a repeat is a no-op. */
  async remember(agentId: string, sessionKey: string, meetingId: string, now: number): Promise<void> {
    await this.db.query(
      `INSERT INTO meeting_service_session (sessionKey, meetingId, agentId, createdAt) VALUES (?, ?, ?, ?)
       ON CONFLICT (sessionKey, meetingId) DO NOTHING`,
      [sessionKey, meetingId, agentId, now]
    )
  }

  /** The meetings this session started since `since`, oldest first. */
  async meetingsOf(agentId: string, sessionKey: string, since: number): Promise<string[]> {
    const { rows } = await this.db.query(
      `SELECT meetingId FROM meeting_service_session WHERE sessionKey = ? AND agentId = ? AND createdAt >= ?
        ORDER BY createdAt, meetingId`,
      [sessionKey, agentId, since]
    )
    return rows.map((row) => String((row as { meetingId: unknown }).meetingId))
  }

  async ticket(ticketId: string): Promise<MeetingTicketRow | undefined> {
    const { rows } = await this.db.query(
      'SELECT ticketId, agentId, highestSeq, woken, mentionedAt, updatedAt FROM meeting_service_ticket WHERE ticketId = ?',
      [ticketId]
    )
    const row = rows[0] as Record<string, unknown> | undefined
    if (!row) return undefined
    return {
      ticketId: String(row.ticketId),
      agentId: String(row.agentId),
      highestSeq: Number(row.highestSeq),
      woken: JSON.parse(String(row.woken)) as string[],
      mentionedAt: row.mentionedAt === null || row.mentionedAt === undefined ? null : Number(row.mentionedAt),
      updatedAt: Number(row.updatedAt)
    }
  }

  async putTicket(row: MeetingTicketRow): Promise<void> {
    await this.db.query(
      `INSERT INTO meeting_service_ticket (ticketId, agentId, highestSeq, woken, mentionedAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (ticketId) DO UPDATE SET highestSeq = excluded.highestSeq, woken = excluded.woken,
         mentionedAt = excluded.mentionedAt, updatedAt = excluded.updatedAt`,
      [row.ticketId, row.agentId, row.highestSeq, JSON.stringify(row.woken), row.mentionedAt, row.updatedAt]
    )
  }

  /** Drop tickets untouched since `ticketsBefore` and remembered meetings older than `meetingsBefore`. */
  async prune(ticketsBefore: number, meetingsBefore: number): Promise<void> {
    await this.db.query('DELETE FROM meeting_service_ticket WHERE updatedAt < ?', [ticketsBefore])
    await this.db.query('DELETE FROM meeting_service_session WHERE createdAt < ?', [meetingsBefore])
  }

  async deleteForAgent(agentId: string): Promise<void> {
    await this.db.query('DELETE FROM meeting_service_session WHERE agentId = ?', [agentId])
    await this.db.query('DELETE FROM meeting_service_ticket WHERE agentId = ?', [agentId])
  }
}
