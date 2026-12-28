// Recurring invites (google-meeting-service.md §13): what the calendar said of a series and of each occurrence it changed; the joins themselves are meeting_invite rows.
import type { ReadAsker } from '../assistant/place-access.js'
import type { SeriesEvent } from '../meetings/ics.js'
import type { MeetingInviteConversation, MeetingInviteDatabase } from './meeting-invites.js'

// A table of its own needs no schema step, so a daemon rolled back to an earlier version opens the store and leaves it alone.
export const MEETING_SERIES_SCHEMA = `
      CREATE TABLE IF NOT EXISTS meeting_series (
        agentId TEXT NOT NULL,
        uid TEXT NOT NULL,
        occurrence INTEGER NOT NULL, -- the original start of the occurrence this changes; 0 for the series itself
        eventJson TEXT NOT NULL,
        requesterJson TEXT NOT NULL,
        requesterName TEXT,
        conversationJson TEXT NOT NULL,
        sessionKey TEXT NOT NULL,
        nextAt INTEGER, -- the next start of the whole series that has no meeting_invite row yet
        keepUntil INTEGER NOT NULL,
        updatedAt INTEGER NOT NULL,
        PRIMARY KEY (agentId, uid, occurrence)
      );
      CREATE INDEX IF NOT EXISTS meeting_series_next ON meeting_series (nextAt);
`

/** A series, or one occurrence of it that was changed or cancelled, with the mail that said so last. */
export interface MeetingSeriesEntry {
  agentId: string
  uid: string
  event: SeriesEvent
  /** The member who sent it; null for someone outside the organization under Anyone. */
  requester: ReadAsker | null
  requesterName: string | null
  conversation: MeetingInviteConversation
  sessionKey: string
  keepUntil: number
  updatedAt: number
}

const COLUMNS =
  'agentId, uid, occurrence, eventJson, requesterJson, requesterName, conversationJson, sessionKey, keepUntil, updatedAt'

function entryOf(raw: unknown): MeetingSeriesEntry {
  const row = raw as Record<string, unknown>
  return {
    agentId: String(row.agentId),
    uid: String(row.uid),
    event: JSON.parse(String(row.eventJson)) as SeriesEvent,
    requester: JSON.parse(String(row.requesterJson)) as ReadAsker | null,
    requesterName: typeof row.requesterName === 'string' ? row.requesterName : null,
    conversation: JSON.parse(String(row.conversationJson)) as MeetingInviteConversation,
    sessionKey: String(row.sessionKey),
    keepUntil: Number(row.keepUntil),
    updatedAt: Number(row.updatedAt)
  }
}

export class MeetingSeries {
  constructor(private readonly db: MeetingInviteDatabase) {}

  /** The series, if a mail about it came, and every occurrence of it that was changed. */
  async entries(agentId: string, uid: string): Promise<MeetingSeriesEntry[]> {
    const { rows } = await this.db.query(
      `SELECT ${COLUMNS} FROM meeting_series WHERE agentId = ? AND uid = ? ORDER BY occurrence`,
      [agentId, uid]
    )
    return rows.map(entryOf)
  }

  /** Everything kept of an agent's series, each series together. */
  async ofAgent(agentId: string): Promise<MeetingSeriesEntry[]> {
    const { rows } = await this.db.query(
      `SELECT ${COLUMNS} FROM meeting_series WHERE agentId = ? ORDER BY uid, occurrence`,
      [agentId]
    )
    return rows.map(entryOf)
  }

  /** Write what a mail said; the series is due to be looked at from then on, so a daemon that stops here still gets to it. */
  async put(entry: MeetingSeriesEntry): Promise<void> {
    const values = [
      entry.agentId,
      entry.uid,
      entry.event.occurrence ?? 0,
      JSON.stringify(entry.event),
      JSON.stringify(entry.requester),
      entry.requesterName,
      JSON.stringify(entry.conversation),
      entry.sessionKey,
      entry.keepUntil,
      entry.updatedAt,
      entry.updatedAt
    ]
    const columns = `${COLUMNS}, nextAt`
    const updates = columns
      .split(', ')
      .filter((column) => !['agentId', 'uid', 'occurrence'].includes(column))
      .map((column) => `${column} = excluded.${column}`)
    await this.db.query(
      `INSERT INTO meeting_series (${columns}) VALUES (${values.map(() => '?').join(', ')})
       ON CONFLICT (agentId, uid, occurrence) DO UPDATE SET ${updates.join(', ')}`,
      values
    )
  }

  /** Set when the series is looked at next, null once nothing of it is to come; its own row is kept until then at least. */
  async setNext(agentId: string, uid: string, nextAt: number | null, keepUntil: number): Promise<void> {
    await this.db.query('UPDATE meeting_series SET nextAt = ? WHERE agentId = ? AND uid = ?', [nextAt, agentId, uid])
    await this.db.query('UPDATE meeting_series SET keepUntil = ? WHERE agentId = ? AND uid = ? AND occurrence = 0', [
      keepUntil,
      agentId,
      uid
    ])
  }

  /** The series of these agents that have an occurrence due by `dueBy`. */
  async due(agentIds: readonly string[], dueBy: number): Promise<{ agentId: string; uid: string }[]> {
    if (agentIds.length === 0) return []
    const { rows } = await this.db.query(
      `SELECT DISTINCT agentId, uid FROM meeting_series
        WHERE nextAt <= ? AND agentId IN (${agentIds.map(() => '?').join(', ')})`,
      [dueBy, ...agentIds]
    )
    return (rows as Record<string, unknown>[]).map((row) => ({ agentId: String(row.agentId), uid: String(row.uid) }))
  }

  /** The earliest next start of any series, or undefined for none. */
  async nextStart(): Promise<number | undefined> {
    const { rows } = await this.db.query('SELECT MIN(nextAt) AS nextAt FROM meeting_series', [])
    const at = (rows[0] as { nextAt?: unknown } | undefined)?.nextAt
    return at === null || at === undefined ? undefined : Number(at)
  }

  /** Changed occurrences that are over go, and an ended series once no occurrence of it is kept that it still decides about. */
  async prune(now: number): Promise<void> {
    await this.db.query('DELETE FROM meeting_series WHERE occurrence <> 0 AND keepUntil < ?', [now])
    await this.db.query(
      `DELETE FROM meeting_series WHERE occurrence = 0 AND nextAt IS NULL AND keepUntil < ? AND NOT EXISTS (
         SELECT 1 FROM meeting_series changed
          WHERE changed.agentId = meeting_series.agentId AND changed.uid = meeting_series.uid AND changed.occurrence <> 0)`,
      [now]
    )
  }

  async delete({ agentId, uid, event }: MeetingSeriesEntry): Promise<void> {
    await this.db.query('DELETE FROM meeting_series WHERE agentId = ? AND uid = ? AND occurrence = ?', [
      agentId,
      uid,
      event.occurrence ?? 0
    ])
  }

  async deleteForAgent(agentId: string): Promise<void> {
    await this.db.query('DELETE FROM meeting_series WHERE agentId = ?', [agentId])
  }
}
