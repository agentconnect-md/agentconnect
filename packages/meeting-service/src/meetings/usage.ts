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
