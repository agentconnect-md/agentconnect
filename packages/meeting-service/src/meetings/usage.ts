// The meter (google-meeting-service.md §10.1 `meeting_usage`): time in the call at the end, transcription counted as it is made.
import type { Db } from '../persistence/prisma.js'

interface Metered {
  id: string
  orgId: string
  agentId: string
  admittedAt: Date | null
}

/** Adds answered transcription calls and the audio they carried; the row may come before the meeting ends. */
export async function countTranscription(
  db: Db,
  meeting: Metered,
  calls: number,
  audioMs: number,
  now: Date
): Promise<void> {
  const seconds = Math.round(audioMs / 1000)
  await db.$executeRaw`
    INSERT INTO meeting_usage (meeting_id, org_id, agent_id, admitted_at, ended_at, in_call_seconds, audio_seconds, transcribe_calls)
    VALUES (${meeting.id}::uuid, ${meeting.orgId}, ${meeting.agentId}::uuid, ${meeting.admittedAt ?? now}, NULL, 0, ${seconds}, ${calls})
    ON CONFLICT (meeting_id) DO UPDATE SET
      audio_seconds = meeting_usage.audio_seconds + EXCLUDED.audio_seconds,
      transcribe_calls = meeting_usage.transcribe_calls + EXCLUDED.transcribe_calls`
}

/** Writes the end of an admitted meeting and its time in the call, keeping what transcription counted. */
export async function recordEnd(
  db: Db,
  meeting: Metered & { admittedAt: Date },
  endedAt: Date,
  inCallSeconds: number
): Promise<void> {
  await db.$executeRaw`
    INSERT INTO meeting_usage (meeting_id, org_id, agent_id, admitted_at, ended_at, in_call_seconds, audio_seconds, transcribe_calls)
    VALUES (${meeting.id}::uuid, ${meeting.orgId}, ${meeting.agentId}::uuid, ${meeting.admittedAt}, ${endedAt}, ${inCallSeconds}, 0, 0)
    ON CONFLICT (meeting_id) DO UPDATE SET
      admitted_at = EXCLUDED.admitted_at, ended_at = EXCLUDED.ended_at, in_call_seconds = EXCLUDED.in_call_seconds`
}

export interface UsageFilter {
  orgId?: string
  agentId?: string
  /** Meetings that ended at or after this. */
  since?: Date
  /** Meetings that ended before this. */
  until?: Date
  /** Also meetings still in progress, whose row has no end yet. */
  live?: boolean
}

export interface UsageReport {
  rows: {
    meetingId: string
    orgId: string
    agentId: string
    admittedAt: string
    endedAt: string | null
    inCallSeconds: number
    audioSeconds: number
    transcribeCalls: number
  }[]
  totals: { meetings: number; inCallSeconds: number; audioSeconds: number; transcribeCalls: number }
}

/** The operator's read of the meter (§14): rows by when their meeting ended, oldest first, and their sums. */
export async function readUsage(db: Db, filter: UsageFilter): Promise<UsageReport> {
  const ended = {
    endedAt: {
      not: null,
      ...(filter.since ? { gte: filter.since } : {}),
      ...(filter.until ? { lt: filter.until } : {})
    }
  }
  const rows = await db.meetingUsage.findMany({
    where: {
      ...(filter.orgId ? { orgId: filter.orgId } : {}),
      ...(filter.agentId ? { agentId: filter.agentId } : {}),
      ...(filter.live ? { OR: [ended, { endedAt: null }] } : ended)
    },
    orderBy: [{ endedAt: { sort: 'asc', nulls: 'last' } }, { admittedAt: 'asc' }]
  })
  const totals = { meetings: rows.length, inCallSeconds: 0, audioSeconds: 0, transcribeCalls: 0 }
  for (const row of rows) {
    totals.inCallSeconds += row.inCallSeconds
    totals.audioSeconds += row.audioSeconds
    totals.transcribeCalls += row.transcribeCalls
  }
  return {
    rows: rows.map((row) => ({
      meetingId: row.meetingId,
      orgId: row.orgId,
      agentId: row.agentId,
      admittedAt: row.admittedAt.toISOString(),
      endedAt: row.endedAt?.toISOString() ?? null,
      inCallSeconds: row.inCallSeconds,
      audioSeconds: row.audioSeconds,
      transcribeCalls: row.transcribeCalls
    })),
    totals
  }
}
