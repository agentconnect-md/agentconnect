// The meetings an agent joined (meeting-notetaker.md §5): code, requester, where it runs and its state; the holding member settles it.
import type { MeetingFailureReason, MeetingLocation, MeetingState } from '@agentconnect.md/protocol'
import type { ReadAsker } from '../assistant/place-access.js'
import type { StoreQueryResult } from './store-database.js'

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
`

/** The states a meeting can still leave; the others are final. */
export const LIVE_MEETING_STATES: readonly MeetingState[] = ['joining', 'waiting', 'in_call']
const LIVE_SQL = `state IN ('joining', 'waiting', 'in_call')`

export const isLiveMeetingState = (state: MeetingState): boolean => LIVE_MEETING_STATES.includes(state)

export interface MeetingRecord {
  meetingId: string
  agentId: string
  orgId: string | null
  /** The parsed Meet code, the deduplication key. */
  code: string
  requester: ReadAsker
  requesterName: string | null
  /** The session that started the join: its key, and the outward id its grant and notices name. */
  sessionKey: string
  sessionId: string
  location: MeetingLocation
  displayName: string
  instructions: string | null
  state: MeetingState
  reason: MeetingFailureReason | null
  detail: string | null
  attempts: number
  knockedAt: number | null
  joinedAt: number | null
  endedAt: number | null
  /** When the conversation was told the meeting failed; null while it is owed. */
  notifiedAt: number | null
  /** The member holding it in a pool store; null on a private store. */
  ownerId: string | null
  createdAt: number
  updatedAt: number
}

/** What a status report changes. */
export interface MeetingProgress {
  state: MeetingState
  reason?: MeetingFailureReason | null
  detail?: string | null
  attempts?: number
  knockedAt?: number | null
  joinedAt?: number | null
  endedAt?: number | null
}

export interface MeetingDatabase {
  query(sql: string, params: unknown[]): Promise<StoreQueryResult>
}

const COLUMNS =
  'meetingId, agentId, orgId, code, requesterJson, requesterName, sessionKey, sessionId, locationJson, displayName, ' +
  'instructions, state, reason, detail, attempts, knockedAt, joinedAt, endedAt, notifiedAt, ownerId, createdAt, updatedAt'

const optNum = (value: unknown): number | null => (value === null || value === undefined ? null : Number(value))
const optStr = (value: unknown): string | null => (typeof value === 'string' ? value : null)

function rowOf(raw: unknown): MeetingRecord {
  const row = raw as Record<string, unknown>
  return {
    meetingId: String(row.meetingId),
    agentId: String(row.agentId),
    orgId: optStr(row.orgId),
    code: String(row.code),
    requester: JSON.parse(String(row.requesterJson)) as ReadAsker,
    requesterName: optStr(row.requesterName),
    sessionKey: String(row.sessionKey),
    sessionId: String(row.sessionId),
    location: JSON.parse(String(row.locationJson)) as MeetingLocation,
    displayName: String(row.displayName),
    instructions: optStr(row.instructions),
    state: String(row.state) as MeetingState,
    reason: optStr(row.reason) as MeetingFailureReason | null,
    detail: optStr(row.detail),
    attempts: Number(row.attempts ?? 0),
    knockedAt: optNum(row.knockedAt),
    joinedAt: optNum(row.joinedAt),
    endedAt: optNum(row.endedAt),
    notifiedAt: optNum(row.notifiedAt),
    ownerId: optStr(row.ownerId),
    createdAt: Number(row.createdAt),
    updatedAt: Number(row.updatedAt)
  }
}

export class MeetingRecords {
  constructor(private readonly db: MeetingDatabase) {}

  async insert(record: MeetingRecord): Promise<void> {
    await this.db.query(`INSERT INTO meeting (${COLUMNS}) VALUES (${COLUMNS.split(',').map(() => '?')})`, [
      record.meetingId,
      record.agentId,
      record.orgId,
      record.code,
      JSON.stringify(record.requester),
      record.requesterName,
      record.sessionKey,
      record.sessionId,
      JSON.stringify(record.location),
      record.displayName,
      record.instructions,
      record.state,
      record.reason,
      record.detail,
      record.attempts,
      record.knockedAt,
      record.joinedAt,
      record.endedAt,
      record.notifiedAt,
      record.ownerId,
      record.createdAt,
      record.updatedAt
    ])
  }

  async get(agentId: string, meetingId: string): Promise<MeetingRecord | undefined> {
    const { rows } = await this.db.query(`SELECT ${COLUMNS} FROM meeting WHERE agentId = ? AND meetingId = ?`, [
      agentId,
      meetingId
    ])
    return rows[0] ? rowOf(rows[0]) : undefined
  }

  /** The agent's live meeting with this code, the one a repeated join returns. */
  async liveByCode(agentId: string, code: string): Promise<MeetingRecord | undefined> {
    const { rows } = await this.db.query(
      `SELECT ${COLUMNS} FROM meeting WHERE agentId = ? AND code = ? AND ${LIVE_SQL} ORDER BY createdAt DESC`,
      [agentId, code]
    )
    return rows[0] ? rowOf(rows[0]) : undefined
  }

  /** Live meetings, of one holder (null: any holder) and optionally only of these agents. */
  async live(filter: { ownerId?: string | null; notOwnerId?: string; agentIds?: readonly string[] } = {}) {
    const where = [LIVE_SQL]
    const params: unknown[] = []
    if (filter.ownerId !== undefined && filter.ownerId !== null) {
      where.push('ownerId = ?')
      params.push(filter.ownerId)
    }
    if (filter.notOwnerId !== undefined) {
      where.push('(ownerId IS NULL OR ownerId <> ?)')
      params.push(filter.notOwnerId)
    }
    if (filter.agentIds) {
      if (filter.agentIds.length === 0) return []
      where.push(`agentId IN (${filter.agentIds.map(() => '?').join(', ')})`)
      params.push(...filter.agentIds)
    }
    const { rows } = await this.db.query(
      `SELECT ${COLUMNS} FROM meeting WHERE ${where.join(' AND ')} ORDER BY createdAt`,
      params
    )
    return rows.map(rowOf)
  }

  /** Apply a status while the meeting is live; false once it is final or gone, so a late report never reopens it. */
  async progress(meetingId: string, progress: MeetingProgress, now: number): Promise<boolean> {
    const sets = ['state = ?', 'updatedAt = ?']
    const params: unknown[] = [progress.state, now]
    for (const key of ['reason', 'detail', 'attempts', 'knockedAt', 'joinedAt', 'endedAt'] as const) {
      if (progress[key] === undefined) continue
      sets.push(`${key} = ?`)
      params.push(progress[key])
    }
    const { changes } = await this.db.query(
      `UPDATE meeting SET ${sets.join(', ')} WHERE meetingId = ? AND ${LIVE_SQL}`,
      [...params, meetingId]
    )
    return changes > 0
  }

  /** Failed meetings whose conversation is still owed the notice, newest last. */
  async unnotified(filter: { ownerId?: string | null; since: number }): Promise<MeetingRecord[]> {
    const owner = filter.ownerId !== undefined && filter.ownerId !== null
    const { rows } = await this.db.query(
      `SELECT ${COLUMNS} FROM meeting
        WHERE state = 'failed' AND notifiedAt IS NULL AND updatedAt >= ?${owner ? ' AND ownerId = ?' : ''}
        ORDER BY updatedAt`,
      owner ? [filter.since, filter.ownerId] : [filter.since]
    )
    return rows.map(rowOf)
  }

  async notified(meetingId: string, at: number): Promise<void> {
    await this.db.query('UPDATE meeting SET notifiedAt = ? WHERE meetingId = ?', [at, meetingId])
  }

  async deleteForAgent(agentId: string): Promise<number> {
    return (await this.db.query('DELETE FROM meeting WHERE agentId = ?', [agentId])).changes
  }
}
