// Where one meeting runs (meeting-notetaker.md §4): a Computer over its channel, or this daemon's own browser.
import type { MeetingAudio, MeetingFailureReason, MeetingStartArgs, MeetingStatus } from '@agentconnect.md/protocol'

/** A failed call: `definite` ends the meeting, otherwise it may pass; `channel` is the Computer's channel refusing it. */
export interface SourceFailure {
  ok: false
  definite: boolean
  reason: MeetingFailureReason
  detail: string
  channel?: boolean
}

export type SourceReply<T> = { ok: true; value: T } | SourceFailure

/** One meeting's join, state, audio and leave, wherever it runs; the service drives it the same way either way. */
export interface MeetingSource {
  /** Readies where it runs, such as waking a pool Computer; a failure ends the meeting. */
  prepare(): Promise<{ ok: true } | { ok: false; reason: MeetingFailureReason; detail: string }>
  /** Starts the join; idempotent per meeting, so one that may not have arrived is sent again. */
  start(args: MeetingStartArgs): Promise<SourceReply<MeetingStatus>>
  state(): Promise<SourceReply<MeetingStatus>>
  /** The audio after seq `after` and the captions settled since the last read. */
  audio(after: number): Promise<SourceReply<MeetingAudio>>
  leave(): Promise<SourceReply<MeetingStatus>>
  /** Releases what the source holds once the meeting is left or over. */
  close(): Promise<void>
}
