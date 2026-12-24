// What waits for a member's approval in a meeting because of who is in the call (google-meeting-service.md §8.5, §10.5): one row per answer or tool.
import type { MeetingApprovalState } from '@agentconnect.md/protocol'
import type { MeetingServiceDatabase } from './meeting-service.js'

export const MEETING_APPROVAL_SCHEMA = `
      CREATE TABLE IF NOT EXISTS meeting_approval (
        id TEXT PRIMARY KEY,
        meetingId TEXT NOT NULL,
        agentId TEXT NOT NULL,
        sessionKey TEXT NOT NULL,
        kind TEXT NOT NULL,
        askedBy TEXT NOT NULL,
        question TEXT NOT NULL,
        content TEXT NOT NULL,
        state TEXT NOT NULL,
        createdAt INTEGER NOT NULL,
        expiresAt INTEGER NOT NULL,
        decidedByUserId TEXT,
        decidedAt INTEGER,
        changedAt INTEGER NOT NULL,
        result TEXT,
        told INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS meeting_approval_meeting ON meeting_approval (meetingId, state);
`

/** A tool as it was asked for: ours without a server, an MCP server's with it. */
export interface ApprovalTool {
  name: string
  server?: string
  args: Record<string, unknown>
}

/** A tool that waits; `reviewed` when the runtime's own review had let it through, where the agent's setting asks for one. */
export type HeldTool = { kind: 'tool'; tool: ApprovalTool; reviewed?: true }

export type ApprovalContent = { kind: 'answer'; text: string } | HeldTool

export interface MeetingApprovalRow {
  id: string
  meetingId: string
  agentId: string
  sessionKey: string
  content: ApprovalContent
  askedBy: string[]
  question: string
  state: MeetingApprovalState
  createdAt: number
  expiresAt: number
  decidedByUserId?: string
  decidedAt?: number
  /** When its state last changed. */
  changedAt: number
  /** Why it failed, or what the tool returned. */
  result?: string
}

/** One agent's meeting. */
export interface MeetingOf {
  agentId: string
  meetingId: string
}

export class MeetingApprovalStore {
  constructor(private readonly db: MeetingServiceDatabase) {}

  async add(row: MeetingApprovalRow): Promise<void> {
    await this.db.query(
      `INSERT INTO meeting_approval
         (id, meetingId, agentId, sessionKey, kind, askedBy, question, content, state, createdAt, expiresAt, changedAt)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        row.id,
        row.meetingId,
        row.agentId,
        row.sessionKey,
        row.content.kind,
        JSON.stringify(row.askedBy),
        row.question,
        JSON.stringify(row.content),
        row.state,
        row.createdAt,
        row.expiresAt,
        row.changedAt
      ]
    )
  }

  async get(at: MeetingOf, id: string): Promise<MeetingApprovalRow | undefined> {
    const { rows } = await this.db.query(
      'SELECT * FROM meeting_approval WHERE id = ? AND agentId = ? AND meetingId = ?',
      [id, at.agentId, at.meetingId]
    )
    return rows[0] ? approvalRow(rows[0] as Record<string, unknown>) : undefined
  }

  /** Those open, and those settled since `since`, the oldest first. */
  async shown(at: MeetingOf, since: number): Promise<MeetingApprovalRow[]> {
    const { rows } = await this.db.query(
      `SELECT * FROM meeting_approval WHERE agentId = ? AND meetingId = ?
          AND (state IN ('pending', 'approved') OR changedAt >= ?)
        ORDER BY createdAt, id`,
      [at.agentId, at.meetingId, since]
    )
    return rows.map((row) => approvalRow(row as Record<string, unknown>))
  }

  /** A member's answer to one that still waits; false when it was settled or ran out before. */
  async decide(
    at: MeetingOf,
    id: string,
    decided: { state: 'approved' | 'declined'; userId: string; now: number }
  ): Promise<boolean> {
    const { changes } = await this.db.query(
      `UPDATE meeting_approval SET state = ?, decidedByUserId = ?, decidedAt = ?, changedAt = ?
        WHERE id = ? AND agentId = ? AND meetingId = ? AND state = 'pending' AND expiresAt > ?`,
      [decided.state, decided.userId, decided.now, decided.now, id, at.agentId, at.meetingId, decided.now]
    )
    return changes > 0
  }

  /** What became of an approved one; false when it was given up before. */
  async finish(id: string, state: 'done' | 'failed', result: string | undefined, now: number): Promise<boolean> {
    const { changes } = await this.db.query(
      `UPDATE meeting_approval SET state = ?, result = ?, changedAt = ? WHERE id = ? AND state = 'approved'`,
      [state, result ?? null, now, id]
    )
    return changes > 0
  }

  /** Those whose time ran out. */
  async expire(at: MeetingOf, now: number): Promise<void> {
    await this.db.query(
      `UPDATE meeting_approval SET state = 'expired', changedAt = ?
        WHERE agentId = ? AND meetingId = ? AND state = 'pending' AND expiresAt <= ?`,
      [now, at.agentId, at.meetingId, now]
    )
  }

  /** Everything that waits, once the call is over. */
  async drop(at: MeetingOf, now: number): Promise<void> {
    await this.db.query(
      `UPDATE meeting_approval SET state = 'dropped', changedAt = ? WHERE agentId = ? AND meetingId = ? AND state = 'pending'`,
      [now, at.agentId, at.meetingId]
    )
  }

  /** Approved ones nothing was heard of since `before`. */
  async stuck(at: MeetingOf, before: number): Promise<string[]> {
    const { rows } = await this.db.query(
      `SELECT id FROM meeting_approval WHERE agentId = ? AND meetingId = ? AND state = 'approved' AND changedAt < ?`,
      [at.agentId, at.meetingId, before]
    )
    return rows.map((row) => String((row as { id: unknown }).id))
  }

  /** The settled ones the agent was not told of yet, the oldest first. */
  async untold(at: MeetingOf): Promise<MeetingApprovalRow[]> {
    const { rows } = await this.db.query(
      `SELECT * FROM meeting_approval WHERE agentId = ? AND meetingId = ? AND told = 0
          AND state NOT IN ('pending', 'approved')
        ORDER BY changedAt, id`,
      [at.agentId, at.meetingId]
    )
    return rows.map((row) => approvalRow(row as Record<string, unknown>))
  }

  async tell(ids: readonly string[]): Promise<void> {
    if (ids.length === 0) return
    await this.db.query(`UPDATE meeting_approval SET told = 1 WHERE id IN (${ids.map(() => '?').join(', ')})`, [...ids])
  }
}

function approvalRow(row: Record<string, unknown>): MeetingApprovalRow {
  return {
    id: String(row.id),
    meetingId: String(row.meetingId),
    agentId: String(row.agentId),
    sessionKey: String(row.sessionKey),
    content: JSON.parse(String(row.content)) as ApprovalContent,
    askedBy: JSON.parse(String(row.askedBy)) as string[],
    question: String(row.question),
    state: String(row.state) as MeetingApprovalState,
    createdAt: Number(row.createdAt),
    expiresAt: Number(row.expiresAt),
    ...(row.decidedByUserId == null ? {} : { decidedByUserId: String(row.decidedByUserId) }),
    ...(row.decidedAt == null ? {} : { decidedAt: Number(row.decidedAt) }),
    changedAt: Number(row.changedAt),
    ...(row.result == null ? {} : { result: String(row.result) })
  }
}
