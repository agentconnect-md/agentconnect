// Which stretches of a meeting's audio files have sound (google-meeting-service.md §7.5): the switch as the runner reported it, on the meeting's clock.
import type { MeetingSound } from '@agentconnect.md/protocol'
import type { Meeting, MeetingAttempt, RecordingFile } from '../generated/prisma/client.js'

/** One stretch with sound on the attempt's clock; the last one is open until audio is turned off or the attempt ends. */
export interface AudioSpan {
  startMs: number
  endMs?: number
}

type Spans = Pick<MeetingAttempt, 'audioSpans'>

/** The attempt's stretches; null on one from before the switch. */
export const spansOf = (attempt: Spans): AudioSpan[] | null =>
  attempt.audioSpans === null ? null : (attempt.audioSpans as unknown as AudioSpan[])

/** The stretches after the runner said that audio is on or off from `at` on; undefined where that changes nothing. */
export function turnedSpans(attempt: Spans, on: boolean, at: number): AudioSpan[] | undefined {
  const spans = spansOf(attempt) ?? []
  const last = spans.at(-1)
  const open = !!last && last.endMs === undefined
  if (open === on) return undefined
  const from = Math.max(at, last?.endMs ?? last?.startMs ?? 0)
  return on ? [...spans, { startMs: from }] : [...spans.slice(0, -1), { startMs: last!.startMs, endMs: from }]
}

/** Whether any audio of the attempt was recorded. */
export const hadSound = (attempt: Spans, meeting: Pick<Meeting, 'record'>): boolean =>
  spansOf(attempt)?.some((span) => span.endMs === undefined || span.endMs > span.startMs) ?? meeting.record !== 'none'

/** The stretches of an audio file with sound, on the meeting's clock; undefined when all of it has. */
export function soundOf(
  attempt: (Spans & Pick<MeetingAttempt, 'clockOffsetMs'>) | null | undefined,
  file: Pick<RecordingFile, 'startMs' | 'endMs'>
): MeetingSound | undefined {
  const spans = attempt ? spansOf(attempt) : null
  if (!spans || (spans.length === 1 && spans[0]!.startMs === 0 && spans[0]!.endMs === undefined)) return undefined
  const offset = file.startMs ?? attempt!.clockOffsetMs
  const end = file.endMs ?? Number.MAX_SAFE_INTEGER
  return spans
    .map((span) => ({
      startMs: offset + span.startMs,
      endMs: Math.min(end, span.endMs === undefined ? end : offset + span.endMs)
    }))
    .filter((span) => span.endMs > span.startMs)
}
