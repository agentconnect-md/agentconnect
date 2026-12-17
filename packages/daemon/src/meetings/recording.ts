// A meeting's whole-call recording on this daemon's disk until its notes carry it (meeting-notetaker.md §4.3, §6): one webm per meeting.
import { appendFileSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'

/** The recording's path in the notes artifact, and its media type. */
export const MEETING_RECORDING_PATH = 'recording.webm'
export const MEETING_RECORDING_MEDIA_TYPE = 'audio/webm'

const NAME = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.webm$/i
const MEETING_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export interface MeetingRecordingsDeps {
  /** The directory the recordings live in, created 0700 with the first one. */
  dir(): string
  log: { info(message: string): void; warn(message: string): void }
}

/** The recordings this daemon holds, by meetingId; every failure is logged, never thrown. */
export class MeetingRecordings {
  // Meetings whose append already failed, so a full disk is one warning, and the rest of that file is not written out of order.
  private readonly broken = new Set<string>()

  constructor(private readonly deps: MeetingRecordingsDeps) {}

  /** Append the next piece of a meeting's recording; the first one holds the webm header. */
  append(meetingId: string, data: Buffer): void {
    const path = this.path(meetingId)
    if (!path || this.broken.has(meetingId) || data.length === 0) return
    try {
      mkdirSync(this.deps.dir(), { recursive: true, mode: 0o700 })
      appendFileSync(path, data, { mode: 0o600 })
    } catch (error) {
      this.broken.add(meetingId)
      this.deps.log.warn(`meetings: ${meetingId} recording not written: ${(error as Error).message}`)
    }
  }

  /** The recording's size, or undefined when there is none. */
  size(meetingId: string): number | undefined {
    const path = this.path(meetingId)
    if (!path) return undefined
    try {
      const stat = statSync(path)
      return stat.isFile() && stat.size > 0 ? stat.size : undefined
    } catch {
      return undefined
    }
  }

  /** The recording's bytes when there is one no larger than `maxBytes`; `tooLarge` with its size otherwise. */
  read(meetingId: string, maxBytes: number): { bytes: Buffer } | { tooLarge: number } | undefined {
    const size = this.size(meetingId)
    if (size === undefined) return undefined
    if (size > maxBytes) return { tooLarge: size }
    try {
      const bytes = readFileSync(this.path(meetingId)!)
      return bytes.length > maxBytes ? { tooLarge: bytes.length } : bytes.length ? { bytes } : undefined
    } catch {
      return undefined
    }
  }

  /** Delete a meeting's recording; one that is not there is fine. */
  remove(meetingId: string): void {
    const path = this.path(meetingId)
    if (!path) return
    this.broken.delete(meetingId)
    try {
      rmSync(path, { force: true })
    } catch (error) {
      this.deps.log.warn(`meetings: ${meetingId} recording not deleted: ${(error as Error).message}`)
    }
  }

  /** Delete every recording `keep` does not answer true for; answers how many went. */
  async sweep(keep: (meetingId: string) => Promise<boolean>): Promise<number> {
    let names: string[]
    try {
      names = readdirSync(this.deps.dir())
    } catch {
      return 0
    }
    let removed = 0
    for (const name of names) {
      const meetingId = NAME.exec(name)?.[1]
      if (!meetingId) continue
      if (await keep(meetingId).catch(() => true)) continue
      this.remove(meetingId)
      removed++
    }
    if (removed) this.deps.log.info(`meetings: deleted ${removed} recording(s) no meeting is owed notes for`)
    return removed
  }

  private path(meetingId: string): string | undefined {
    return MEETING_ID.test(meetingId) ? join(this.deps.dir(), `${meetingId}.webm`) : undefined
  }
}
