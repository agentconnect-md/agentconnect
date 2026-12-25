// What of a meeting's audio was recorded, for its players and the lines below them (google-meeting-service.md §7.5). Times are milliseconds on the meeting's clock.
import type { MeetingRecordingDto } from '@/lib/api'

type AudioFile = Pick<MeetingRecordingDto['files'][number], 'startMs' | 'endMs' | 'sound'>

export interface Stretch {
  startMs: number
  endMs: number
}

/** A stretch without sound shorter than this is only the moment before the switch was first reported. */
const GAP_MIN_MS = 1_000

/** The stretches of a file without sound; `endMs` stands in for a file that names no end. */
export function silencesOf(file: AudioFile, endMs?: number): Stretch[] {
  if (!file.sound) return []
  const end = file.endMs ?? endMs ?? file.sound.at(-1)?.endMs ?? 0
  const gaps: Stretch[] = []
  let from = file.startMs ?? 0
  for (const on of [...file.sound, { startMs: end, endMs: end }]) {
    if (on.startMs - from >= GAP_MIN_MS) gaps.push({ startMs: from, endMs: on.startMs })
    from = Math.max(from, on.endMs)
  }
  return gaps
}

/** What a meeting's files have: sound all through, in a part of them, or none at all. */
export function soundIn(files: readonly AudioFile[]): 'all' | 'some' | 'none' {
  if (files.length > 0 && files.every((file) => file.sound?.length === 0)) return 'none'
  return files.some((file) => file.sound?.length === 0 || silencesOf(file).length > 0) ? 'some' : 'all'
}

/** Whether nothing of a meeting that is over was recorded, by what it was to keep where the service does not say. */
export function transcribedOnly(recording: MeetingRecordingDto): boolean {
  if (recording.preparing || recording.files.length > 0 || recording.screens?.files.length) return false
  if (recording.audioKept === undefined) return recording.record === 'none'
  return !recording.audioKept && (recording.state === 'ended' || recording.state === 'failed')
}
