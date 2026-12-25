// Recording uploads (§9.4): a runner sends its audio file in growing parts, and each video of a shared screen once it is complete (§7.6); every part is stored as it comes, and joined into one object at the end.
import type { RunnerVideoPart } from '@agentconnect.md/protocol'
import type { Clock } from '../clock.js'
import type { RunnerIdentity } from '../k8s/token-review.js'
import { countScreen } from '../meetings/usage.js'
import type { Meeting, MeetingAttempt, RecordingFile } from '../generated/prisma/client.js'
import type { Db, PrismaClient } from '../persistence/prisma.js'
import type { ObjectStore } from './object-store.js'
import { hadSound } from './sound.js'

export const AUDIO_CONTENT_TYPE = 'audio/ogg'
export const VIDEO_CONTENT_TYPE = 'video/webm'
/** The most parts one file may arrive in. */
export const MAX_PARTS = 10_000
/** Making a file ready may hold the meeting's lock through one tag request to the store. */
const FINISH_TX = { timeout: 30_000 }

export class UploadError extends Error {
  constructor(
    readonly status: 403 | 404 | 409 | 400 | 503,
    message: string
  ) {
    super(message)
    this.name = 'UploadError'
  }
}

/** An uploaded file's name without its ending: `seq` is 0 for the audio, and a video's number within the browser's part. */
const nameOf = (part: number, seq: number): string => (seq === 0 ? `audio-${part}` : `video-${part}-${seq}`)
const pad = (n: number): string => String(n).padStart(5, '0')

export class Recordings {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly store: ObjectStore,
    private readonly clock: Clock,
    /** MEETING_S3_KEPT_TAGGING, given to each file of a meeting that already has notes. */
    private readonly keptTagging?: string
  ) {}

  /** Where a meeting's files live under the service's prefix (§7.3). */
  static meetingPrefix(orgId: string, meetingId: string): string {
    return `${encodeURIComponent(orgId)}/${meetingId}/`
  }

  /** One part the runner sent of a file, before the parts are joined. */
  static partKey(prefix: string, file: { part: number; seq: number }, n: number): string {
    return `${prefix}parts/${nameOf(file.part, file.seq)}/${pad(n)}`
  }

  /** Every key a meeting's rows say it wrote: each file, each part a file was sent in, and the transcript. */
  static objectKeys(
    orgId: string,
    meetingId: string,
    files: ReadonlyArray<{ kind: string; part: number; seq: number; objectKey: string; parts: unknown }>
  ): string[] {
    const prefix = Recordings.meetingPrefix(orgId, meetingId)
    const keys = new Set([`${prefix}transcript.json`])
    for (const file of files) {
      keys.add(file.objectKey)
      if (file.kind === 'transcript' || !Array.isArray(file.parts)) continue
      for (const n of file.parts) if (Number.isInteger(n)) keys.add(Recordings.partKey(prefix, file, n as number))
    }
    return [...keys]
  }

  private async attemptOf(attemptId: string, seq: number, identity: RunnerIdentity) {
    const attempt = await this.prisma.meetingAttempt.findUnique({
      where: { id: attemptId },
      include: { pod: true, meeting: true }
    })
    if (!attempt) throw new UploadError(404, 'no such attempt')
    if (attempt.pod.podName !== identity.podName || (attempt.pod.podUid && attempt.pod.podUid !== identity.podUid))
      throw new UploadError(403, 'not this pod')
    if (attempt.slot !== identity.slot) throw new UploadError(403, 'not this slot')
    if (attempt.meeting.purgedAt) throw new UploadError(409, 'purged')
    if (seq > 0 && !attempt.meeting.screenAllowed) throw new UploadError(409, 'this meeting records no screens')
    return attempt
  }

  /** Stores one part of the audio, or of the video `seq` names; a part sent twice replaces itself. */
  async putPart(attemptId: string, seq: number, n: number, body: Buffer, identity: RunnerIdentity): Promise<void> {
    if (!Number.isInteger(n) || n < 1 || n > MAX_PARTS) throw new UploadError(400, 'bad part number')
    const attempt = await this.attemptOf(attemptId, seq, identity)
    const prefix = Recordings.meetingPrefix(attempt.meeting.orgId, attempt.meetingId)
    const sound = hadSound(attempt, attempt.meeting)
    // Nothing of this attempt was recorded yet; the runner tries again, as its upload can overtake its report (§7.5).
    if (seq === 0 && !sound && !(await this.prisma.recordingFile.count({ where: { attemptId, kind: 'video' } })))
      throw new UploadError(503, 'nothing is recorded yet')
    const kind = seq === 0 ? ('audio' as const) : ('video' as const)
    const upsert = {
      where: { meetingId_kind_part_seq: { meetingId: attempt.meetingId, kind, part: attempt.part, seq } },
      create: {
        meetingId: attempt.meetingId,
        attemptId: attempt.id,
        kind,
        part: attempt.part,
        seq,
        // A video's times come with its end.
        ...(seq === 0 ? { startMs: attempt.clockOffsetMs } : {}),
        objectKey: `${prefix}${nameOf(attempt.part, seq)}.${seq === 0 ? 'ogg' : 'webm'}`,
        contentType: seq === 0 ? AUDIO_CONTENT_TYPE : VIDEO_CONTENT_TYPE,
        state: 'uploading' as const
      },
      update: {}
    }
    // Under the meeting's lock, as going ready is: from then on the session has its list of files, and what its notes keep is settled (§7.3).
    const file = await (seq === 0
      ? this.prisma.recordingFile.upsert(upsert)
      : this.prisma.$transaction(async (tx) => {
          await tx.$queryRaw`SELECT id FROM meeting WHERE id = ${attempt.meetingId}::uuid FOR UPDATE`
          const { readyAt } = await tx.meeting.findUniqueOrThrow({
            where: { id: attempt.meetingId },
            select: { readyAt: true }
          })
          if (readyAt) throw new UploadError(409, 'the meeting is ready')
          return tx.recordingFile.upsert(upsert)
        }))
    if (file.state !== 'uploading') throw new UploadError(409, 'already complete')
    await this.store.put(Recordings.partKey(prefix, file, n), body, 'application/octet-stream')
    await this.prisma.$executeRaw`
      UPDATE recording_file
      SET parts = (SELECT coalesce(jsonb_agg(DISTINCT p ORDER BY p), '[]'::jsonb) FROM jsonb_array_elements(parts || to_jsonb(${n}::int)) p)
      WHERE id = ${file.id}::uuid`
    if (seq > 0 || !sound) return
    await this.prisma.meeting.updateMany({
      where: { id: attempt.meetingId, recordingState: 'none' },
      data: { recordingState: 'recording' }
    })
  }

  /** The runner's last word on a file; `parts` is how many it sent, and a video says what it shows. */
  async complete(
    attemptId: string,
    seq: number,
    parts: number,
    identity: RunnerIdentity,
    video?: RunnerVideoPart
  ): Promise<void> {
    const attempt = await this.attemptOf(attemptId, seq, identity)
    const kind = seq === 0 ? 'audio' : 'video'
    const file = await this.prisma.recordingFile.findUnique({
      where: { meetingId_kind_part_seq: { meetingId: attempt.meetingId, kind, part: attempt.part, seq } }
    })
    if (!file) throw new UploadError(404, 'nothing uploaded')
    await this.finish(file.id, parts, video)
  }

  /** Joins the parts that arrived into the file; missing ones make an audio file `partial` and lose a video. Also run for an attempt that ended without completing (§10.4). */
  async finish(fileId: string, declared?: number, video?: RunnerVideoPart): Promise<void> {
    const file = await this.prisma.recordingFile.findUnique({
      where: { id: fileId },
      include: { meeting: true, attempt: true }
    })
    if (!file || file.state !== 'uploading') return
    const have = (file.parts as number[]).filter((n) => Number.isInteger(n)).sort((a, b) => a - b)
    const prefix = Recordings.meetingPrefix(file.meeting.orgId, file.meetingId)
    const sources = have.map((n) => Recordings.partKey(prefix, file, n))
    if (sources.length === 0) {
      await this.prisma.recordingFile.update({
        where: { id: file.id },
        data: { state: 'failed', completedAt: this.clock.now() }
      })
      return
    }
    const whole = declared !== undefined && have.length === declared && have.every((n, i) => n === i + 1)
    if (file.kind === 'video') return this.finishVideo(file, sources, whole ? video : undefined)
    const bytes = await this.store.concat(file.objectKey, sources, file.contentType)
    const admitted = file.meeting.admittedAt
    const endedAt = file.attempt?.endedAt ?? this.clock.now()
    await this.prisma.$transaction(async (tx) => {
      await this.tagKept(tx, file)
      await tx.recordingFile.update({
        where: { id: file.id },
        data: {
          state: whole ? 'ready' : 'partial',
          bytes,
          completedAt: this.clock.now(),
          ...(admitted ? { endMs: Math.max(file.startMs ?? 0, endedAt.getTime() - admitted.getTime()) } : {})
        }
      })
    }, FINISH_TX)
    for (const source of sources) await this.store.delete(source).catch(() => undefined)
  }

  /** Tags a file about to be ready when its meeting has notes; under the meeting's lock, so a hold set meanwhile finds the file ready instead. */
  private async tagKept(tx: Db, file: { meetingId: string; objectKey: string }): Promise<void> {
    await tx.$queryRaw`SELECT id FROM meeting WHERE id = ${file.meetingId}::uuid FOR UPDATE`
    const meeting = await tx.meeting.findUniqueOrThrow({
      where: { id: file.meetingId },
      select: { recordingKeptAt: true }
    })
    if (meeting.recordingKeptAt && this.keptTagging) await this.store.retag(file.objectKey, this.keptTagging)
  }

  /** A video is whole or lost: one cut short does not play, and one without its last word has no place in the meeting (§7.6). */
  private async finishVideo(
    file: RecordingFile & { meeting: Meeting; attempt: MeetingAttempt | null },
    sources: string[],
    video: RunnerVideoPart | undefined
  ): Promise<void> {
    const now = this.clock.now()
    const bytes = video ? await this.store.concat(file.objectKey, sources, file.contentType) : 0
    await this.prisma.$transaction(async (tx) => {
      if (video) await this.tagKept(tx, file)
      const offset = file.attempt?.clockOffsetMs ?? 0
      const done = await tx.recordingFile.updateMany({
        where: { id: file.id, state: 'uploading' },
        data: video
          ? {
              state: 'ready',
              bytes,
              completedAt: now,
              share: video.share,
              presenter: video.presenter ?? null,
              startMs: offset + video.startMs,
              endMs: offset + Math.max(video.startMs, video.endMs)
            }
          : { state: 'failed', completedAt: now }
      })
      // Two replicas may finish one file; it is metered once.
      if (video && done.count > 0) await countScreen(tx, file.meeting, video.endMs - video.startMs, bytes, now)
    }, FINISH_TX)
    for (const source of sources) await this.store.delete(source).catch(() => undefined)
  }
}
