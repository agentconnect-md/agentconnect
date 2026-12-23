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

/** Adds one stored video of a shared screen (§7.6). */
export async function countScreen(db: Db, meeting: Metered, ms: number, bytes: number, now: Date): Promise<void> {
  const seconds = Math.max(0, Math.round(ms / 1000))
  await db.$executeRaw`
    INSERT INTO meeting_usage (meeting_id, org_id, agent_id, admitted_at, ended_at, in_call_seconds, audio_seconds, transcribe_calls, screen_seconds, screen_bytes)
    VALUES (${meeting.id}::uuid, ${meeting.orgId}, ${meeting.agentId}::uuid, ${meeting.admittedAt ?? now}, NULL, 0, 0, 0, ${seconds}, ${bytes})
    ON CONFLICT (meeting_id) DO UPDATE SET
      screen_seconds = meeting_usage.screen_seconds + EXCLUDED.screen_seconds,
      screen_bytes = meeting_usage.screen_bytes + EXCLUDED.screen_bytes`
}

/** Writes the end of an admitted meeting and its time in the call, keeping what transcription and the videos counted. */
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
    screenSeconds: number
    screenBytes: number
  }[]
  totals: {
    meetings: number
    inCallSeconds: number
    audioSeconds: number
    transcribeCalls: number
    screenSeconds: number
    screenBytes: number
  }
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
  const totals = {
    meetings: rows.length,
    inCallSeconds: 0,
    audioSeconds: 0,
    transcribeCalls: 0,
    screenSeconds: 0,
    screenBytes: 0
  }
  for (const row of rows) {
    totals.inCallSeconds += row.inCallSeconds
    totals.audioSeconds += row.audioSeconds
    totals.transcribeCalls += row.transcribeCalls
    totals.screenSeconds += row.screenSeconds
    totals.screenBytes += Number(row.screenBytes)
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
      transcribeCalls: row.transcribeCalls,
      screenSeconds: row.screenSeconds,
      screenBytes: Number(row.screenBytes)
    })),
    totals
  }
}
