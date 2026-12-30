// What the first notetaker stored of its meetings (google-meeting-service.md §19): nothing writes or reads it, and it is deleted with its session or agent.
import type { StoreQueryResult } from './store-database.js'

/** Kept so the deletes work on every store, and for an older pool member beside this one. */
export const MEETING_SCHEMA = `
      CREATE TABLE IF NOT EXISTS meeting (
        meetingId TEXT PRIMARY KEY,
        agentId TEXT NOT NULL,
        orgId TEXT,
        code TEXT NOT NULL,
        requesterJson TEXT NOT NULL,
        requesterName TEXT,
        sessionKey TEXT NOT NULL,
        sessionId TEXT NOT NULL,
        locationJson TEXT NOT NULL,
        displayName TEXT NOT NULL,
        instructions TEXT,
        title TEXT,
        attendeesJson TEXT,
        state TEXT NOT NULL,
        reason TEXT,
        detail TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        knockedAt INTEGER,
        joinedAt INTEGER,
        endedAt INTEGER,
        notifiedAt INTEGER,
        ownerId TEXT,
        createdAt INTEGER NOT NULL,
        updatedAt INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS meeting_agent_code ON meeting (agentId, code);
      CREATE INDEX IF NOT EXISTS meeting_session ON meeting (sessionKey);
      CREATE TABLE IF NOT EXISTS meeting_transcript (
        meetingId TEXT NOT NULL,
        seq INTEGER NOT NULL,
        startedAt INTEGER NOT NULL,
        endedAt INTEGER NOT NULL,
        speaker TEXT,
        text TEXT,
        PRIMARY KEY (meetingId, seq)
      );
      CREATE TABLE IF NOT EXISTS meeting_notes (
        meetingId TEXT PRIMARY KEY,
        agentId TEXT NOT NULL,
        artifactId TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        coveredAt INTEGER,
        notifiedAt INTEGER,
        createdAt INTEGER NOT NULL,
        updatedAt INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS meeting_notes_agent ON meeting_notes (agentId);
`

export interface MeetingDatabase {
  query(sql: string, params: unknown[]): Promise<StoreQueryResult>
}

export class MeetingRecords {
  constructor(private readonly db: MeetingDatabase) {}

  /** The agent's meetings go, with their transcripts and notes records. */
  async deleteForAgent(agentId: string): Promise<number> {
    await this.db.query(
      'DELETE FROM meeting_transcript WHERE meetingId IN (SELECT meetingId FROM meeting WHERE agentId = ?)',
      [agentId]
    )
    await this.db.query('DELETE FROM meeting_notes WHERE agentId = ?', [agentId])
    return (await this.db.query('DELETE FROM meeting WHERE agentId = ?', [agentId])).changes
  }
}
