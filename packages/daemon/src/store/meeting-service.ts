// The meeting service's daemon-side state (google-meeting-service.md §8.1, §8.3): the meetings each session started, and each routing ticket's wakes.
import type { StoreQueryResult } from './store-database.js'

export const MEETING_SERVICE_SCHEMA = `
      CREATE TABLE IF NOT EXISTS meeting_service_session (
        sessionKey TEXT NOT NULL,
        meetingId TEXT NOT NULL,
        agentId TEXT NOT NULL,
        createdAt INTEGER NOT NULL,
        requesterUserId TEXT,
        lookups INTEGER, -- unused, kept for a store an older daemon shares
        askedBySessionKey TEXT,
        hosted TEXT,
        notesArtifactId TEXT,
        PRIMARY KEY (sessionKey, meetingId)
      );
      CREATE INDEX IF NOT EXISTS meeting_service_session_agent ON meeting_service_session (agentId);
      CREATE TABLE IF NOT EXISTS meeting_service_ticket (
        ticketId TEXT PRIMARY KEY,
        agentId TEXT NOT NULL,
        highestSeq INTEGER NOT NULL,
        woken TEXT NOT NULL,
        mentionedAt INTEGER, -- unused, kept for a store an older daemon shares
        callJson TEXT,
        updatedAt INTEGER NOT NULL
      );
`

/** A meeting's rounds (§8.5): the one that is due, how far the transcript was read, and what was already told once. */
export interface MeetingCallState {
  meetingId: string
  /** The outward id of the session the service knows the meeting by. */
  sessionId: string
  requesterUserId: string
  /** When the newest speech no round has read was said; null when no round is due. */
  dueAt: number | null
  /** The last transcript segment a round read. */
  after: number | null
  /** The last segment handled before the runtime lost the session: it reads the transcript from the start, and this much of it is done with. */
  earlier?: number | null
  /** The last segment looked through for a name while only a name starts a round. */
  seen?: number | null
  /** The runtime's session that has read the transcript up to `after`. */
  heardBy?: string
  /** Answers and requests for approval so far; the name is what a store of an older daemon holds. */
  rounds: number
  /** Times the model was asked. */
  asks?: number
  /** When it was last asked. */
  askedAt?: number
  /** Rounds that failed since the last one that did not. */
  failures?: number
  /** Whether the session's model may answer without its name said; absent until a round showed the model. */
  judges?: boolean
  /** A round was stopped for a question: `stopped` until the question's round is over, `untold` until the agent is told. */
  interrupted?: 'stopped' | 'untold' | undefined
  /** When it last answered. */
  answeredAt?: number
  /** When its last message was in the chat, on the transcript's clock. */
  answeredMs?: number | undefined
  told: string[]
}

/** What a routing ticket has delivered: the highest `seq`, the once-only kinds already handled, and its rounds. */
export interface MeetingTicketRow {
  ticketId: string
  agentId: string
  highestSeq: number
  woken: string[]
  call?: MeetingCallState | undefined
  updatedAt: number
}

/** Whose meeting it is, set at the join (§8.5). */
export type MeetingHosted = 'ours' | 'other' | 'unknown'

/** The one session that is in a meeting (§8.5): its row alone has `hosted`. */
export interface MeetingSession {
  agentId: string
  meetingId: string
  sessionKey: string
  hosted: MeetingHosted
  requesterUserId?: string
  /** The conversation that asked for the join; absent for the console's. */
  askedBySessionKey?: string
  /** The notes page, once there is one. */
  notesArtifactId?: string
}

export interface MeetingServiceDatabase {
  query(sql: string, params: unknown[]): Promise<StoreQueryResult>
}

export class MeetingServiceState {
  constructor(private readonly db: MeetingServiceDatabase) {}

  /** Remember for a conversation the meeting it asked for; a repeat changes nothing. */
  async remember(agentId: string, sessionKey: string, meetingId: string, now: number): Promise<void> {
    await this.db.query(
      `INSERT INTO meeting_service_session (sessionKey, meetingId, agentId, createdAt)
       VALUES (?, ?, ?, ?) ON CONFLICT (sessionKey, meetingId) DO NOTHING`,
      [sessionKey, meetingId, agentId, now]
    )
  }

  /** Make this session the meeting's own; a repeat changes nothing. */
  async openSession(session: MeetingSession, now: number): Promise<void> {
    await this.db.query(
      `INSERT INTO meeting_service_session
         (sessionKey, meetingId, agentId, createdAt, requesterUserId, askedBySessionKey, hosted, notesArtifactId)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (sessionKey, meetingId) DO UPDATE SET hosted = excluded.hosted
         WHERE meeting_service_session.hosted IS NULL`,
      [
        session.sessionKey,
        session.meetingId,
        session.agentId,
        now,
        session.requesterUserId ?? null,
        session.askedBySessionKey ?? null,
        session.hosted,
        session.notesArtifactId ?? null
      ]
    )
  }

  /** The meeting's own session; undefined when it has none here. */
  async sessionOf(agentId: string, meetingId: string): Promise<MeetingSession | undefined> {
    const { rows } = await this.db.query(
      `${SESSION_COLUMNS} WHERE agentId = ? AND meetingId = ? AND hosted IS NOT NULL ORDER BY createdAt LIMIT 1`,
      [agentId, meetingId]
    )
    return rows[0] ? sessionRow(rows[0] as Record<string, unknown>) : undefined
  }

  /** The meeting this session is in, when it is a meeting's own. */
  async sessionAt(agentId: string, sessionKey: string): Promise<MeetingSession | undefined> {
    const { rows } = await this.db.query(
      `${SESSION_COLUMNS} WHERE agentId = ? AND sessionKey = ? AND hosted IS NOT NULL ORDER BY createdAt DESC LIMIT 1`,
      [agentId, sessionKey]
    )
    return rows[0] ? sessionRow(rows[0] as Record<string, unknown>) : undefined
  }

  /** When the bot was first sent to a meeting; undefined when no session here started it. */
  async sentAt(agentId: string, meetingId: string): Promise<number | undefined> {
    const { rows } = await this.db.query(
      'SELECT MIN(createdAt) AS at FROM meeting_service_session WHERE agentId = ? AND meetingId = ?',
      [agentId, meetingId]
    )
    const at = (rows[0] as { at: unknown } | undefined)?.at
    return at == null ? undefined : Number(at)
  }

  /** Name a meeting's notes page once it exists; false when it was named before. */
  async nameNotes({ agentId, sessionKey, meetingId }: MeetingSession, artifactId: string): Promise<boolean> {
    const written = await this.db.query(
      `UPDATE meeting_service_session SET notesArtifactId = ?
        WHERE sessionKey = ? AND meetingId = ? AND agentId = ? AND notesArtifactId IS NULL`,
      [artifactId, sessionKey, meetingId, agentId]
    )
    return written.changes > 0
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
    const { rows } = await this.db.query(`${TICKET_COLUMNS} WHERE ticketId = ?`, [ticketId])
    return rows[0] ? ticketRow(rows[0] as Record<string, unknown>) : undefined
  }

  /** The ticket a meeting's rounds run under, once something was said in it. */
  async callTicketOf(agentId: string, meetingId: string): Promise<string | undefined> {
    const { rows } = await this.db.query(`${TICKET_COLUMNS} WHERE agentId = ? AND callJson IS NOT NULL`, [agentId])
    return rows.map((row) => ticketRow(row as Record<string, unknown>)).find((row) => row.call?.meetingId === meetingId)
      ?.ticketId
  }

  /** Record a delivered event; its rounds change only through {@link updateCall}. */
  async putTicket(row: MeetingTicketRow): Promise<void> {
    await this.db.query(
      `INSERT INTO meeting_service_ticket (ticketId, agentId, highestSeq, woken, updatedAt) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (ticketId) DO UPDATE SET highestSeq = excluded.highestSeq, woken = excluded.woken,
         updatedAt = excluded.updatedAt`,
      [row.ticketId, row.agentId, row.highestSeq, JSON.stringify(row.woken), row.updatedAt]
    )
  }

  /** Change a ticket's rounds from what they are now, again when another writer came between; undefined when there is no row or no state. */
  async updateCall(
    ticketId: string,
    change: (call: MeetingCallState) => MeetingCallState,
    initial?: MeetingCallState
  ): Promise<MeetingCallState | undefined> {
    for (;;) {
      const { rows } = await this.db.query('SELECT callJson FROM meeting_service_ticket WHERE ticketId = ?', [ticketId])
      const row = rows[0] as { callJson: string | null } | undefined
      if (!row) return undefined
      const current = row.callJson ? (JSON.parse(row.callJson) as MeetingCallState) : initial
      if (!current) return undefined
      const next = change(current)
      const written = await this.db.query(
        `UPDATE meeting_service_ticket SET callJson = ? WHERE ticketId = ? AND ${row.callJson === null ? 'callJson IS NULL' : 'callJson = ?'}`,
        [JSON.stringify(next), ticketId, ...(row.callJson === null ? [] : [row.callJson])]
      )
      if (written.changes > 0) return next
    }
  }

  /** The tickets with a round due for something said since `since`. */
  async dueCalls(since: number): Promise<MeetingTicketRow[]> {
    const { rows } = await this.db.query(`${TICKET_COLUMNS} WHERE callJson IS NOT NULL AND updatedAt >= ?`, [since])
    return rows
      .map((row) => ticketRow(row as Record<string, unknown>))
      .filter((row) => row.call?.dueAt != null && row.call.dueAt >= since)
  }

  /** Drop tickets untouched since `ticketsBefore` and remembered meetings older than `meetingsBefore`. */
  async prune(ticketsBefore: number, meetingsBefore: number): Promise<void> {
    await this.db.query('DELETE FROM meeting_service_ticket WHERE updatedAt < ?', [ticketsBefore])
    await this.db.query('DELETE FROM meeting_service_session WHERE createdAt < ?', [meetingsBefore])
    await this.db.query('DELETE FROM meeting_approval WHERE createdAt < ?', [meetingsBefore])
  }

  async deleteForAgent(agentId: string): Promise<void> {
    await this.db.query('DELETE FROM meeting_service_session WHERE agentId = ?', [agentId])
    await this.db.query('DELETE FROM meeting_service_ticket WHERE agentId = ?', [agentId])
    await this.db.query('DELETE FROM meeting_approval WHERE agentId = ?', [agentId])
  }
}

const SESSION_COLUMNS =
  'SELECT agentId, meetingId, sessionKey, hosted, requesterUserId, askedBySessionKey, notesArtifactId FROM meeting_service_session'

function sessionRow(row: Record<string, unknown>): MeetingSession {
  const hosted = String(row.hosted)
  return {
    agentId: String(row.agentId),
    meetingId: String(row.meetingId),
    sessionKey: String(row.sessionKey),
    hosted: hosted === 'ours' || hosted === 'other' ? hosted : 'unknown',
    ...(row.requesterUserId ? { requesterUserId: String(row.requesterUserId) } : {}),
    ...(row.askedBySessionKey ? { askedBySessionKey: String(row.askedBySessionKey) } : {}),
    ...(row.notesArtifactId ? { notesArtifactId: String(row.notesArtifactId) } : {})
  }
}

const TICKET_COLUMNS = 'SELECT ticketId, agentId, highestSeq, woken, callJson, updatedAt FROM meeting_service_ticket'

function ticketRow(row: Record<string, unknown>): MeetingTicketRow {
  return {
    ticketId: String(row.ticketId),
    agentId: String(row.agentId),
    highestSeq: Number(row.highestSeq),
    woken: JSON.parse(String(row.woken)) as string[],
    ...(row.callJson ? { call: JSON.parse(String(row.callJson)) as MeetingCallState } : {}),
    updatedAt: Number(row.updatedAt)
  }
}
