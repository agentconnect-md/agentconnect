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
  /** The person who started the join; null for an invite from someone outside the organization (§7). */
  requester: ReadAsker | null
  requesterName: string | null
  /** The session that started the join: its key, and the outward id its grant and notices name. */
  sessionKey: string
  sessionId: string
  location: MeetingLocation
  displayName: string
  instructions: string | null
  /** The calendar event's title, which names its notes; null outside an invite (§6). */
  title: string | null
  /** An invite's organizer and attendee addresses, sent with its notes; null outside an invite (§6). */
  attendees: string[] | null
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

/** One stretch of a meeting's transcript: a transcribed chunk, or a gap (null text) where audio was lost or not transcribed. */
export interface MeetingTranscriptRow {
  meetingId: string
  seq: number
  startedAt: number
  endedAt: number
  speaker: string | null
  text: string | null
}

/** A meeting's notes: owed once its transcript is complete, covered once a run ends, and whether its conversation was given the link. */
export interface MeetingNotesRow {
  meetingId: string
  agentId: string
  artifactId: string | null
  attempts: number
  coveredAt: number | null
  notifiedAt: number | null
  createdAt: number
  updatedAt: number
}

/** How a meeting's notes run ended, as the record keeps it. */
export type MeetingNotesOutcome =
  { kind: 'covered'; artifactId: string | null } | { kind: 'failed'; final?: boolean } | { kind: 'gone' }

/** Runs for one meeting's notes before they are given up. */
export const MEETING_NOTES_MAX_ATTEMPTS = 3

export interface MeetingDatabase {
  query(sql: string, params: unknown[]): Promise<StoreQueryResult>
}

const COLUMNS =
  'meetingId, agentId, orgId, code, requesterJson, requesterName, sessionKey, sessionId, locationJson, displayName, ' +
  'instructions, title, attendeesJson, state, reason, detail, attempts, knockedAt, joinedAt, endedAt, notifiedAt, ownerId, createdAt, updatedAt'

const optNum = (value: unknown): number | null => (value === null || value === undefined ? null : Number(value))
const optStr = (value: unknown): string | null => (typeof value === 'string' ? value : null)

function transcriptRowOf(raw: unknown): MeetingTranscriptRow {
  const row = raw as Record<string, unknown>
  return {
    meetingId: String(row.meetingId),
    seq: Number(row.seq),
    startedAt: Number(row.startedAt),
    endedAt: Number(row.endedAt),
    speaker: optStr(row.speaker),
    text: optStr(row.text)
  }
}

const NOTES_COLUMNS = 'meetingId, agentId, artifactId, attempts, coveredAt, notifiedAt, createdAt, updatedAt'

function notesRowOf(raw: unknown): MeetingNotesRow {
  const row = raw as Record<string, unknown>
  return {
    meetingId: String(row.meetingId),
    agentId: String(row.agentId),
    artifactId: optStr(row.artifactId),
    attempts: Number(row.attempts ?? 0),
    coveredAt: optNum(row.coveredAt),
    notifiedAt: optNum(row.notifiedAt),
    createdAt: Number(row.createdAt),
    updatedAt: Number(row.updatedAt)
  }
}

const inList = (values: readonly string[]) => values.map(() => '?').join(', ')

function rowOf(raw: unknown): MeetingRecord {
  const row = raw as Record<string, unknown>
  return {
    meetingId: String(row.meetingId),
    agentId: String(row.agentId),
    orgId: optStr(row.orgId),
    code: String(row.code),
    requester: JSON.parse(String(row.requesterJson)) as ReadAsker | null,
    requesterName: optStr(row.requesterName),
    sessionKey: String(row.sessionKey),
    sessionId: String(row.sessionId),
    location: JSON.parse(String(row.locationJson)) as MeetingLocation,
    displayName: String(row.displayName),
    instructions: optStr(row.instructions),
    title: optStr(row.title),
    attendees: typeof row.attendeesJson === 'string' ? (JSON.parse(row.attendeesJson) as string[]) : null,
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
  private readonly deletedListeners: ((meetingIds: readonly string[]) => void)[] = []

  constructor(private readonly db: MeetingDatabase) {}

  /** Told the meetings a delete took away, after it took, so what they hold off the store goes too. */
  onDeleted(listener: (meetingIds: readonly string[]) => void): void {
    this.deletedListeners.push(listener)
  }

  /** The meetings a delete outside this class took away. */
  deleted(meetingIds: readonly string[]): void {
    if (meetingIds.length === 0) return
    for (const listener of this.deletedListeners) {
      try {
        listener(meetingIds)
      } catch {
        // A listener's failure is its own.
      }
    }
  }

  /** Whether a meeting may still need its recording: it is live, its notes are not yet owed, or they are owed and not given up. */
  async keepsRecording(meetingId: string, since: number): Promise<boolean> {
    const { rows } = await this.db.query(
      `SELECT 1 AS kept FROM meeting m LEFT JOIN meeting_notes n ON n.meetingId = m.meetingId
        WHERE m.meetingId = ? AND (m.${LIVE_SQL}
          OR (n.meetingId IS NULL AND m.joinedAt IS NOT NULL AND m.updatedAt >= ?)
          OR (n.meetingId IS NOT NULL AND n.coveredAt IS NULL AND n.attempts < ? AND n.createdAt >= ?))`,
      [meetingId, since, MEETING_NOTES_MAX_ATTEMPTS, since]
    )
    return rows.length > 0
  }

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
      record.title,
      record.attendees ? JSON.stringify(record.attendees) : null,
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

  /** Append one stretch of the transcript; a seq already written is kept. */
  async appendTranscript(row: MeetingTranscriptRow): Promise<void> {
    await this.db.query(
      `INSERT INTO meeting_transcript (meetingId, seq, startedAt, endedAt, speaker, text) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (meetingId, seq) DO NOTHING`,
      [row.meetingId, row.seq, row.startedAt, row.endedAt, row.speaker, row.text]
    )
  }

  /** Transcript rows, gaps included, newest first, before `beforeSeq` when given. */
  async transcript(meetingId: string, beforeSeq: number | undefined, limit: number): Promise<MeetingTranscriptRow[]> {
    const { rows } = await this.db.query(
      `SELECT meetingId, seq, startedAt, endedAt, speaker, text FROM meeting_transcript
        WHERE meetingId = ?${beforeSeq === undefined ? '' : ' AND seq < ?'} ORDER BY seq DESC LIMIT ?`,
      beforeSeq === undefined ? [meetingId, limit] : [meetingId, beforeSeq, limit]
    )
    return rows.map(transcriptRowOf)
  }

  /** The transcript is complete, so the meeting's notes are owed; a second call changes nothing. */
  async transcriptComplete(meeting: Pick<MeetingRecord, 'meetingId' | 'agentId'>, now: number): Promise<void> {
    await this.db.query(
      `INSERT INTO meeting_notes (${NOTES_COLUMNS}) VALUES (?, ?, NULL, 0, NULL, NULL, ?, ?)
       ON CONFLICT (meetingId) DO NOTHING`,
      [meeting.meetingId, meeting.agentId, now, now]
    )
  }

  async notes(meetingId: string): Promise<MeetingNotesRow | undefined> {
    const { rows } = await this.db.query(`SELECT ${NOTES_COLUMNS} FROM meeting_notes WHERE meetingId = ?`, [meetingId])
    return rows[0] ? notesRowOf(rows[0]) : undefined
  }

  /** Notes of these agents still to run: not covered, attempts left, and a failed one only after `retryBefore`. */
  async notesOwed(filter: { agentIds: readonly string[]; since: number; retryBefore: number }) {
    if (filter.agentIds.length === 0) return []
    const { rows } = await this.db.query(
      `SELECT ${NOTES_COLUMNS} FROM meeting_notes
        WHERE agentId IN (${inList(filter.agentIds)}) AND coveredAt IS NULL AND attempts < ? AND createdAt >= ?
          AND (attempts = 0 OR updatedAt <= ?)
        ORDER BY createdAt`,
      [...filter.agentIds, MEETING_NOTES_MAX_ATTEMPTS, filter.since, filter.retryBefore]
    )
    return rows.map(notesRowOf)
  }

  /** Written notes whose conversation has not yet been given the link. */
  async linksOwed(filter: { agentIds: readonly string[]; since: number }): Promise<MeetingNotesRow[]> {
    if (filter.agentIds.length === 0) return []
    const { rows } = await this.db.query(
      `SELECT ${NOTES_COLUMNS} FROM meeting_notes
        WHERE agentId IN (${inList(filter.agentIds)}) AND artifactId IS NOT NULL AND coveredAt >= ? AND notifiedAt IS NULL
        ORDER BY coveredAt`,
      [...filter.agentIds, filter.since]
    )
    return rows.map(notesRowOf)
  }

  /** Record how a notes run ended. */
  async notesRan(meetingId: string, outcome: MeetingNotesOutcome, now: number): Promise<void> {
    if (outcome.kind === 'covered') {
      await this.db.query(
        'UPDATE meeting_notes SET coveredAt = ?, artifactId = COALESCE(?, artifactId), updatedAt = ? WHERE meetingId = ?',
        [now, outcome.artifactId, now, meetingId]
      )
      return
    }
    const attempts = outcome.kind === 'failed' && outcome.final ? String(MEETING_NOTES_MAX_ATTEMPTS) : 'attempts + 1'
    const forget = outcome.kind === 'gone' ? ', artifactId = NULL' : ''
    await this.db.query(`UPDATE meeting_notes SET attempts = ${attempts}${forget}, updatedAt = ? WHERE meetingId = ?`, [
      now,
      meetingId
    ])
  }

  async notesNotified(meetingId: string, at: number): Promise<void> {
    await this.db.query('UPDATE meeting_notes SET notifiedAt = ? WHERE meetingId = ?', [at, meetingId])
  }

  /** Final meetings that reached the call, whose notes were never made owed: a stop or a lapsed member cut their transcript short. */
  async uncompleted(filter: {
    ownerId?: string
    notOwnerId?: string
    agentIds?: readonly string[]
    since: number
  }): Promise<MeetingRecord[]> {
    const where = [
      `state IN ('ended', 'failed')`,
      'joinedAt IS NOT NULL',
      'updatedAt >= ?',
      'NOT EXISTS (SELECT 1 FROM meeting_notes n WHERE n.meetingId = meeting.meetingId)'
    ]
    const params: unknown[] = [filter.since]
    if (filter.ownerId !== undefined) {
      where.push('ownerId = ?')
      params.push(filter.ownerId)
    }
    if (filter.notOwnerId !== undefined) {
      where.push('(ownerId IS NULL OR ownerId <> ?)')
      params.push(filter.notOwnerId)
    }
    if (filter.agentIds) {
      if (filter.agentIds.length === 0) return []
      where.push(`agentId IN (${inList(filter.agentIds)})`)
      params.push(...filter.agentIds)
    }
    const { rows } = await this.db.query(
      `SELECT ${COLUMNS} FROM meeting WHERE ${where.join(' AND ')} ORDER BY createdAt`,
      params
    )
    return rows.map(rowOf)
  }

  /** The agent's meetings go, with their transcripts and notes records. */
  async deleteForAgent(agentId: string): Promise<number> {
    const { rows } = await this.db.query('SELECT meetingId FROM meeting WHERE agentId = ?', [agentId])
    await this.db.query(
      'DELETE FROM meeting_transcript WHERE meetingId IN (SELECT meetingId FROM meeting WHERE agentId = ?)',
      [agentId]
    )
    await this.db.query('DELETE FROM meeting_notes WHERE agentId = ?', [agentId])
    const changes = (await this.db.query('DELETE FROM meeting WHERE agentId = ?', [agentId])).changes
    this.deleted(rows.map((row) => String((row as { meetingId: unknown }).meetingId)))
    return changes
  }
}
