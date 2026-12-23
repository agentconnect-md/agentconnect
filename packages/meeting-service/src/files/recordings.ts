// Recording uploads (§9.4): a runner sends its audio file in growing parts; each is stored as it comes, and joined into one object at the end.
import type { Clock } from '../clock.js'
import type { RunnerIdentity } from '../k8s/token-review.js'
import type { PrismaClient } from '../persistence/prisma.js'
import type { ObjectStore } from './object-store.js'

export const AUDIO_CONTENT_TYPE = 'audio/ogg'
/** The most parts one file may arrive in. */
export const MAX_PARTS = 10_000

export class UploadError extends Error {
  constructor(
    readonly status: 403 | 404 | 409 | 400 | 503,
    message: string
  ) {
    super(message)
    this.name = 'UploadError'
  }
}

const pad = (n: number): string => String(n).padStart(5, '0')

export class Recordings {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly store: ObjectStore,
    private readonly clock: Clock
  ) {}

  /** Where a meeting's files live under the service's prefix (§7.3). */
  static meetingPrefix(orgId: string, meetingId: string): string {
    return `${encodeURIComponent(orgId)}/${meetingId}/`
  }

  /** One part the runner sent of an audio file, before the parts are joined. */
  static partKey(prefix: string, part: number, n: number): string {
    return `${prefix}parts/audio-${part}/${pad(n)}`
  }

  /** Every key a meeting's rows say it wrote: each file, each part an audio file was sent in, and the transcript. */
  static objectKeys(
    orgId: string,
    meetingId: string,
    files: ReadonlyArray<{ kind: string; part: number; objectKey: string; parts: unknown }>
  ): string[] {
    const prefix = Recordings.meetingPrefix(orgId, meetingId)
    const keys = new Set([`${prefix}transcript.json`])
    for (const file of files) {
      keys.add(file.objectKey)
      if (file.kind !== 'audio' || !Array.isArray(file.parts)) continue
      for (const n of file.parts) if (Number.isInteger(n)) keys.add(Recordings.partKey(prefix, file.part, n as number))
    }
    return [...keys]
  }

  private async attemptOf(attemptId: string, identity: RunnerIdentity) {
    const attempt = await this.prisma.meetingAttempt.findUnique({
      where: { id: attemptId },
      include: { pod: true, meeting: true }
    })
    if (!attempt) throw new UploadError(404, 'no such attempt')
    if (attempt.pod.podName !== identity.podName || (attempt.pod.podUid && attempt.pod.podUid !== identity.podUid))
      throw new UploadError(403, 'not this pod')
    if (attempt.slot !== identity.slot) throw new UploadError(403, 'not this slot')
    if (attempt.meeting.purgedAt) throw new UploadError(409, 'purged')
    if (attempt.meeting.record === 'none') throw new UploadError(409, 'this meeting keeps no audio')
    return attempt
  }

  /** Stores one part; a part sent twice replaces itself. */
  async putPart(attemptId: string, n: number, body: Buffer, identity: RunnerIdentity): Promise<void> {
    if (!Number.isInteger(n) || n < 1 || n > MAX_PARTS) throw new UploadError(400, 'bad part number')
    const attempt = await this.attemptOf(attemptId, identity)
    const prefix = Recordings.meetingPrefix(attempt.meeting.orgId, attempt.meetingId)
    const file = await this.prisma.recordingFile.upsert({
      where: { meetingId_kind_part: { meetingId: attempt.meetingId, kind: 'audio', part: attempt.part } },
      create: {
        meetingId: attempt.meetingId,
        attemptId: attempt.id,
        kind: 'audio',
        part: attempt.part,
        startMs: attempt.clockOffsetMs,
        objectKey: `${prefix}audio-${attempt.part}.ogg`,
        contentType: AUDIO_CONTENT_TYPE,
        state: 'uploading'
      },
      update: {}
    })
    if (file.state !== 'uploading') throw new UploadError(409, 'already complete')
    await this.store.put(Recordings.partKey(prefix, attempt.part, n), body, 'application/octet-stream')
    await this.prisma.$executeRaw`
      UPDATE recording_file
      SET parts = (SELECT coalesce(jsonb_agg(DISTINCT p ORDER BY p), '[]'::jsonb) FROM jsonb_array_elements(parts || to_jsonb(${n}::int)) p)
      WHERE id = ${file.id}::uuid`
    await this.prisma.meeting.updateMany({
      where: { id: attempt.meetingId, recordingState: 'none' },
      data: { recordingState: 'recording' }
    })
  }

  /** The runner's last word on a file; `parts` is how many it sent. */
  async complete(attemptId: string, parts: number, identity: RunnerIdentity): Promise<void> {
    const attempt = await this.attemptOf(attemptId, identity)
    const file = await this.prisma.recordingFile.findUnique({
      where: { meetingId_kind_part: { meetingId: attempt.meetingId, kind: 'audio', part: attempt.part } }
    })
    if (!file) throw new UploadError(404, 'nothing uploaded')
    await this.finish(file.id, parts)
  }

  /** Joins the parts that arrived into the file; missing ones make it `partial`. Also run for an attempt that ended without completing (§10.4). */
  async finish(fileId: string, declared?: number): Promise<void> {
    const file = await this.prisma.recordingFile.findUnique({
      where: { id: fileId },
      include: { meeting: true, attempt: true }
    })
    if (!file || file.state !== 'uploading') return
    const have = (file.parts as number[]).filter((n) => Number.isInteger(n)).sort((a, b) => a - b)
    const prefix = Recordings.meetingPrefix(file.meeting.orgId, file.meetingId)
    const sources = have.map((n) => Recordings.partKey(prefix, file.part, n))
    if (sources.length === 0) {
      await this.prisma.recordingFile.update({
        where: { id: file.id },
        data: { state: 'failed', completedAt: this.clock.now() }
      })
      return
    }
    const bytes = await this.store.concat(file.objectKey, sources, file.contentType)
    const whole = declared !== undefined && have.length === declared && have.every((n, i) => n === i + 1)
    const admitted = file.meeting.admittedAt
    const endedAt = file.attempt?.endedAt ?? this.clock.now()
    await this.prisma.recordingFile.update({
      where: { id: file.id },
      data: {
        state: whole ? 'ready' : 'partial',
        bytes,
        completedAt: this.clock.now(),
        ...(admitted ? { endMs: Math.max(file.startMs ?? 0, endedAt.getTime() - admitted.getTime()) } : {})
      }
    })
    for (const source of sources) await this.store.delete(source).catch(() => undefined)
  }
}
