// Meeting invites the agent was sent (meeting-notetaker.md §7): one row per calendar event, or per occurrence of a series once it is due, joined at its start by the invite sweep.
import type { ReadAsker } from '../assistant/place-access.js'
import type { StoreQueryResult } from './store-database.js'

export const MEETING_INVITE_SCHEMA = `
      CREATE TABLE IF NOT EXISTS meeting_invite (
        agentId TEXT NOT NULL,
        uid TEXT NOT NULL,
        code TEXT NOT NULL,
        startAt INTEGER NOT NULL,
        endAt INTEGER NOT NULL,
        title TEXT,
        organizer TEXT,
        attendeesJson TEXT NOT NULL,
        sequence INTEGER NOT NULL,
        requesterJson TEXT NOT NULL,
        requesterName TEXT,
        conversationJson TEXT NOT NULL,
        sessionKey TEXT NOT NULL,
        state TEXT NOT NULL,
        meetingId TEXT,
        hosted TEXT,
        createdAt INTEGER NOT NULL,
        updatedAt INTEGER NOT NULL,
        PRIMARY KEY (agentId, uid)
      );
      CREATE INDEX IF NOT EXISTS meeting_invite_due ON meeting_invite (state, startAt);
      CREATE INDEX IF NOT EXISTS meeting_invite_meeting ON meeting_invite (meetingId);
`

/** `scheduled` until its join; then `joined`, or `cancelled`, `skipped` (no Meetings, or it ended unjoined) or `failed` (the join was refused). */
export type MeetingInviteState = 'scheduled' | 'joined' | 'cancelled' | 'skipped' | 'failed'

/** The conversation the invite arrived in, where the join's notices and notes link go. */
export interface MeetingInviteConversation {
  integrationId?: string
  platform: string
  channel: string
  thread?: string
  transportScope?: string
  isDm: boolean
  isGroupDm?: boolean
  /** The invite's own message, which the notices answer. */
  messageId?: string
  /** The invite's subject, which names a session a notice opens there when the event has no title. */
  subject?: string
}

export interface MeetingInviteRow {
  agentId: string
  uid: string
  code: string
  startAt: number
  endAt: number
  title: string | null
  organizer: string | null
  attendees: string[]
  sequence: number
  /** The member who sent it; null for someone outside the organization under Anyone. */
  requester: ReadAsker | null
  requesterName: string | null
  conversation: MeetingInviteConversation
  sessionKey: string
  state: MeetingInviteState
  meetingId: string | null
  /** Whose meeting it is (google-meeting-service.md §13); null on a row of an older daemon. */
  hosted: 'ours' | 'other' | null
  createdAt: number
  updatedAt: number
}

export interface MeetingInviteDatabase {
  query(sql: string, params: unknown[]): Promise<StoreQueryResult>
}

const COLUMNS =
  'agentId, uid, code, startAt, endAt, title, organizer, attendeesJson, sequence, requesterJson, requesterName, ' +
  'conversationJson, sessionKey, state, meetingId, hosted, createdAt, updatedAt'

const optStr = (value: unknown): string | null => (typeof value === 'string' ? value : null)
const inList = (values: readonly unknown[]) => values.map(() => '?').join(', ')

function rowOf(raw: unknown): MeetingInviteRow {
  const row = raw as Record<string, unknown>
  return {
    agentId: String(row.agentId),
    uid: String(row.uid),
    code: String(row.code),
    startAt: Number(row.startAt),
    endAt: Number(row.endAt),
    title: optStr(row.title),
    organizer: optStr(row.organizer),
    attendees: JSON.parse(String(row.attendeesJson)) as string[],
    sequence: Number(row.sequence),
    requester: JSON.parse(String(row.requesterJson)) as ReadAsker | null,
    requesterName: optStr(row.requesterName),
    conversation: JSON.parse(String(row.conversationJson)) as MeetingInviteConversation,
    sessionKey: String(row.sessionKey),
    state: String(row.state) as MeetingInviteState,
    meetingId: optStr(row.meetingId),
    hosted: row.hosted === 'ours' || row.hosted === 'other' ? row.hosted : null,
    createdAt: Number(row.createdAt),
    updatedAt: Number(row.updatedAt)
  }
}

export class MeetingInvites {
  constructor(private readonly db: MeetingInviteDatabase) {}

  async get(agentId: string, uid: string): Promise<MeetingInviteRow | undefined> {
    const { rows } = await this.db.query(`SELECT ${COLUMNS} FROM meeting_invite WHERE agentId = ? AND uid = ?`, [
      agentId,
      uid
    ])
    return rows[0] ? rowOf(rows[0]) : undefined
  }

  /** The invite whose join started this meeting. */
  async byMeeting(agentId: string, meetingId: string): Promise<MeetingInviteRow | undefined> {
    const { rows } = await this.db.query(
      `SELECT ${COLUMNS} FROM meeting_invite WHERE agentId = ? AND meetingId = ? ORDER BY updatedAt DESC`,
      [agentId, meetingId]
    )
    return rows[0] ? rowOf(rows[0]) : undefined
  }

  /** The rows of an agent's events, which are few: a series has one only for an occurrence that is due or just over. */
  async ofAgent(agentId: string): Promise<MeetingInviteRow[]> {
    const { rows } = await this.db.query(`SELECT ${COLUMNS} FROM meeting_invite WHERE agentId = ?`, [agentId])
    return rows.map(rowOf)
  }

  /** Give a row another key; false when a row has that key already. */
  async rename(agentId: string, uid: string, to: string): Promise<boolean> {
    if (await this.get(agentId, to)) return false
    await this.db.query('UPDATE meeting_invite SET uid = ? WHERE agentId = ? AND uid = ?', [to, agentId, uid])
    return true
  }

  /** Take an update that leaves the meeting and its start as they are, while the join is where it was read; false once it moved on. */
  async describe(row: MeetingInviteRow, was: MeetingInviteState): Promise<boolean> {
    const { changes } = await this.db.query(
      `UPDATE meeting_invite SET endAt = ?, title = ?, organizer = ?, attendeesJson = ?, sequence = ?,
         requesterJson = ?, requesterName = ?, conversationJson = ?, sessionKey = ?, updatedAt = ?
        WHERE agentId = ? AND uid = ? AND state = ?`,
      [
        row.endAt,
        row.title,
        row.organizer,
        JSON.stringify(row.attendees),
        row.sequence,
        JSON.stringify(row.requester),
        row.requesterName,
        JSON.stringify(row.conversation),
        row.sessionKey,
        row.updatedAt,
        row.agentId,
        row.uid,
        was
      ]
    )
    return changes > 0
  }

  /** Write the event's row whole, replacing the one stored for the same event. */
  async put(row: MeetingInviteRow): Promise<void> {
    const values = [
      row.agentId,
      row.uid,
      row.code,
      row.startAt,
      row.endAt,
      row.title,
      row.organizer,
      JSON.stringify(row.attendees),
      row.sequence,
      JSON.stringify(row.requester),
      row.requesterName,
      JSON.stringify(row.conversation),
      row.sessionKey,
      row.state,
      row.meetingId,
      row.hosted,
      row.createdAt,
      row.updatedAt
    ]
    const updates = COLUMNS.split(',')
      .map((column) => column.trim())
      .filter((column) => column !== 'agentId' && column !== 'uid' && column !== 'createdAt')
      .map((column) => `${column} = excluded.${column}`)
    await this.db.query(
      `INSERT INTO meeting_invite (${COLUMNS}) VALUES (${inList(values)})
       ON CONFLICT (agentId, uid) DO UPDATE SET ${updates.join(', ')}`,
      values
    )
  }

  /** Move a row on from `scheduled` while it still names the event that was read, for the person and the mail it was read with; false once it moved on or was replaced. */
  async settle(
    invite: MeetingInviteRow,
    state: Exclude<MeetingInviteState, 'scheduled'>,
    meetingId: string | null,
    now: number
  ): Promise<boolean> {
    const { changes } = await this.db.query(
      `UPDATE meeting_invite SET state = ?, meetingId = COALESCE(?, meetingId), requesterJson = ?, requesterName = ?,
         conversationJson = ?, sessionKey = ?, updatedAt = ?
        WHERE agentId = ? AND uid = ? AND state = 'scheduled' AND code = ? AND startAt = ? AND endAt = ?`,
      [
        state,
        meetingId,
        JSON.stringify(invite.requester),
        invite.requesterName,
        JSON.stringify(invite.conversation),
        invite.sessionKey,
        now,
        invite.agentId,
        invite.uid,
        invite.code,
        invite.startAt,
        invite.endAt
      ]
    )
    return changes > 0
  }

  /** Say that the event of a join still to come, or of a meeting that runs, was called off; the row stays that meeting's. */
  async cancel(agentId: string, uid: string, now: number): Promise<void> {
    await this.db.query(
      `UPDATE meeting_invite SET state = 'cancelled', updatedAt = ?
        WHERE agentId = ? AND uid = ? AND state IN ('scheduled', 'joined')`,
      [now, agentId, uid]
    )
  }

  /** Scheduled invites of these agents whose join is due by `dueBy`, earliest first. */
  async due(agentIds: readonly string[], dueBy: number): Promise<MeetingInviteRow[]> {
    if (agentIds.length === 0) return []
    const { rows } = await this.db.query(
      `SELECT ${COLUMNS} FROM meeting_invite
        WHERE state = 'scheduled' AND startAt <= ? AND agentId IN (${inList(agentIds)}) ORDER BY startAt`,
      [dueBy, ...agentIds]
    )
    return rows.map(rowOf)
  }

  /** The earliest start of any scheduled invite, a past one still waiting included, or undefined for none. */
  async nextStart(): Promise<number | undefined> {
    const { rows } = await this.db.query(
      `SELECT MIN(startAt) AS startAt FROM meeting_invite WHERE state = 'scheduled'`,
      []
    )
    const at = (rows[0] as { startAt?: unknown } | undefined)?.startAt
    return at === null || at === undefined ? undefined : Number(at)
  }

  /** Invites whose event ended before `before` go (§7 retention). */
  async prune(before: number): Promise<number> {
    return (await this.db.query('DELETE FROM meeting_invite WHERE endAt < ?', [before])).changes
  }

  async delete(agentId: string, uid: string): Promise<void> {
    await this.db.query('DELETE FROM meeting_invite WHERE agentId = ? AND uid = ?', [agentId, uid])
  }

  async deleteForAgent(agentId: string): Promise<number> {
    return (await this.db.query('DELETE FROM meeting_invite WHERE agentId = ?', [agentId])).changes
  }
}
