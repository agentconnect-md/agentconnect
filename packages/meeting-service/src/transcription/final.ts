// The final transcript (google-meeting-service.md §7.2, §12.6): the whole audio with speakers, `transcript.json`, and the `ready` event.
import type { Clock } from '../clock.js'
import { errorName } from '../errors.js'
import type { ObjectStore } from '../files/object-store.js'
import { Recordings } from '../files/recordings.js'
import type { Meeting, RecordingFile } from '../generated/prisma/client.js'
import { countTranscription } from '../meetings/usage.js'
import type { PrismaClient } from '../persistence/prisma.js'
import type { Credentials } from './credentials.js'
import { cut, durationMs, pieces, readOggOpus, type OggOpus } from './ogg.js'
import type { DiarizedSegment, SpeakerReference, TranscriptionClient } from './openai.js'

/** Tries of the final pass before the live text stands as the transcript (§12.8). */
export const FINAL_TRIES = 3
/** A piece of a long meeting sent in one request, well inside the model's limit on one input. */
export const PIECE_MS = 20 * 60_000
/** Waits after the end before the pass starts, for the runner's last upload to complete. */
export const SETTLE_MS = 30_000
/** The live text stands only once the live pass has had time to finish the last chunks, retries included. */
export const LIVE_SETTLE_MS = 5 * 60_000
/** How long a failed pass waits before the next try. */
export const RETRY_AFTER_MS = 2 * 60_000
/** An attempt in the call whose file never arrived is given up on after this, as the open-upload sweep does. */
export const MISSING_FILE_GRACE_MS = 30 * 60_000
/** The most reference clips the diarizing model takes. */
export const MAX_REFERENCES = 4
/** A reference clip is cut from a segment at least this long, and at most this much of it. */
const CLIP_MIN_MS = 3_000
const CLIP_MAX_MS = 7_000
const MEETINGS_PER_RUN = 5

export const TRANSCRIPT_CONTENT_TYPE = 'application/json'
/** The ready transaction holds the meeting's lock through one object write. */
const READY_TX_TIMEOUT_MS = 60_000

interface Span {
  startMs: number
  endMs: number
}

/** Whole only when every attempt in the call left a whole file; a part missing or cut short makes it partial. */
export function recordingStateOf(
  audio: readonly Pick<RecordingFile, 'state' | 'attemptId'>[],
  inCall: readonly { id: string }[]
): 'none' | 'ready' | 'partial' | 'failed' {
  const usable = audio.filter((file) => file.state === 'ready' || file.state === 'partial')
  if (usable.length === 0) return audio.length === 0 ? 'none' : 'failed'
  const covered = new Set(usable.map((file) => file.attemptId))
  const whole =
    usable.length === audio.length &&
    usable.every((file) => file.state === 'ready') &&
    inCall.every((attempt) => covered.has(attempt.id))
  return whole ? 'ready' : 'partial'
}

export interface FinalSegment {
  startMs: number
  endMs: number
  speaker: string
  text: string
}

/** Labels a piece's segments "Speaker N" and puts them on the meeting's clock; a label that names a reference keeps it. */
export function placeSegments(
  segments: readonly DiarizedSegment[],
  offsetMs: number,
  known: ReadonlySet<string>,
  next: number
): { placed: FinalSegment[]; next: number } {
  const labels = new Map<string, string>()
  const placed: FinalSegment[] = []
  for (const segment of segments) {
    const text = segment.text.trim()
    if (!text) continue
    let speaker = known.has(segment.speaker) ? segment.speaker : labels.get(segment.speaker)
    if (!speaker) {
      speaker = `Speaker ${next++}`
      labels.set(segment.speaker, speaker)
    }
    const startMs = offsetMs + Math.round(segment.start * 1000)
    placed.push({ startMs, endMs: Math.max(startMs, offsetMs + Math.round(segment.end * 1000)), speaker, text })
  }
  return { placed, next }
}

/** Where to cut a speaker's reference clip within a piece: from their longest segment, if one is long enough. */
export function referenceWindow(
  segments: readonly FinalSegment[],
  speaker: string
): { fromMs: number; toMs: number } | null {
  let best: FinalSegment | undefined
  for (const segment of segments)
    if (segment.speaker === speaker && (!best || segment.endMs - segment.startMs > best.endMs - best.startMs))
      best = segment
  if (!best || best.endMs - best.startMs < CLIP_MIN_MS) return null
  return { fromMs: best.startMs, toMs: Math.min(best.endMs, best.startMs + CLIP_MAX_MS) }
}

interface Reference {
  clip: Buffer
  heardMs: number
}

/** The speakers heard last, up to the model's limit. */
export function chooseReferences(refs: ReadonlyMap<string, Reference>, max = MAX_REFERENCES): SpeakerReference[] {
  return [...refs]
    .sort((a, b) => b[1].heardMs - a[1].heardMs)
    .slice(0, max)
    .map(([name, ref]) => ({ name, clip: ref.clip }))
}

export interface FinalizerDeps {
  prisma: PrismaClient
  clock: Clock
  store: ObjectStore
  /** Absent where no key is configured: the live text stands at once. */
  transcription?: { credentials: Credentials; client: TranscriptionClient; model: string }
  log?: (event: string, fields?: Record<string, unknown>) => void
}

export class Finalizer {
  /** When this process last failed a meeting's pass; a new leader tries at once. */
  private readonly failedAt = new Map<string, number>()

  constructor(private readonly deps: FinalizerDeps) {}

  /** Finalizes the admitted meetings that ended and whose uploads are settled; returns how many went `ready`. */
  async run(): Promise<number> {
    const now = this.deps.clock.now().getTime()
    const due = await this.deps.prisma.meeting.findMany({
      where: {
        state: { in: ['ended', 'failed'] },
        admittedAt: { not: null },
        readyAt: null,
        purgedAt: null,
        endedAt: { lte: new Date(now - SETTLE_MS) },
        // An expired meeting is retention's, and must not take a turn from one that can still go ready.
        OR: [{ expiresAt: null }, { expiresAt: { gt: new Date(now) } }]
      },
      orderBy: { endedAt: 'asc' },
      take: MEETINGS_PER_RUN * 4
    })
    let ready = 0
    let tried = 0
    for (const meeting of due) {
      if (tried >= MEETINGS_PER_RUN) break
      if (now - (this.failedAt.get(meeting.id) ?? 0) < RETRY_AFTER_MS) continue
      if (await this.uploadsOpen(meeting, now)) continue
      tried++
      try {
        if (await this.finalize(meeting)) ready++
        this.failedAt.delete(meeting.id)
      } catch (error) {
        this.failedAt.set(meeting.id, now)
        this.log('final-failed', { meeting: meeting.id, error: errorName(error) })
        // The next try is minutes away; it asks for a key of its own.
        await this.deps.transcription?.credentials.release(meeting.id)
      }
    }
    return ready
  }

  /** Revokes every key this process holds. */
  async stop(): Promise<void> {
    await this.deps.transcription?.credentials.close()
  }

  /** An upload still open, or an attempt in the call whose file has not arrived within the grace. */
  private async uploadsOpen(meeting: Meeting, now: number): Promise<boolean> {
    const { prisma } = this.deps
    if (await prisma.recordingFile.count({ where: { meetingId: meeting.id, state: 'uploading' } })) return true
    if (now - meeting.endedAt!.getTime() >= MISSING_FILE_GRACE_MS) return false
    const missing = await prisma.meetingAttempt.count({
      where: { meetingId: meeting.id, inCallAt: { not: null }, files: { none: { kind: 'audio' } } }
    })
    return missing > 0
  }

  private async finalize(meeting: Meeting): Promise<boolean> {
    const { prisma, transcription } = this.deps
    const files = await prisma.recordingFile.findMany({
      where: { meetingId: meeting.id, kind: 'audio', state: { in: ['ready', 'partial'] } },
      orderBy: { part: 'asc' }
    })
    if (
      transcription &&
      files.length > 0 &&
      meeting.transcriptState !== 'final' &&
      meeting.finalizeAttempts < FINAL_TRIES
    ) {
      const claim = meeting.finalizeAttempts + 1
      const claimed = await prisma.meeting.updateMany({
        where: { id: meeting.id, readyAt: null, finalizeAttempts: meeting.finalizeAttempts },
        data: { finalizeAttempts: { increment: 1 } }
      })
      if (claimed.count === 0) return false
      try {
        const { speech, covered } = await this.diarize(meeting, files)
        // A replica that claimed a later try while this one ran wins; this one's work is dropped.
        if (!(await this.storeFinal(meeting.id, claim, speech, covered))) {
          await transcription.credentials.release(meeting.id)
          return false
        }
      } catch (error) {
        if (meeting.finalizeAttempts + 1 < FINAL_TRIES) throw error
        // The last try failed: the live text stays as the transcript, and `ready` still goes (§7.2).
        this.log('final-gave-up', { meeting: meeting.id, error: errorName(error) })
      }
    }
    const standing = await prisma.meeting.findUniqueOrThrow({ where: { id: meeting.id } })
    if (
      transcription &&
      standing.transcriptState !== 'final' &&
      this.deps.clock.now().getTime() - meeting.endedAt!.getTime() < LIVE_SETTLE_MS
    )
      return false
    const done = await this.ready(meeting.id, standing.finalizeAttempts)
    await transcription?.credentials.release(meeting.id)
    return done
  }

  /** The whole audio, part by part and piece by piece, with labels carried from one piece to the next by reference clips. */
  private async diarize(
    meeting: Meeting,
    files: RecordingFile[]
  ): Promise<{ speech: FinalSegment[]; covered: Span[] }> {
    const { credentials, client, model } = this.deps.transcription!
    const payer = {
      meetingId: meeting.id,
      orgId: meeting.orgId,
      agentId: meeting.agentId,
      sessionId: meeting.sessionId
    }
    const refs = new Map<string, Reference>()
    const out: FinalSegment[] = []
    const covered: Span[] = []
    let next = 1
    for (const file of files) {
      const ogg = readOggOpus(await this.read(file.objectKey))
      const partStart = file.startMs ?? 0
      covered.push({ startMs: partStart, endMs: partStart + durationMs(ogg) })
      for (const piece of pieces(ogg, PIECE_MS)) {
        const references = chooseReferences(refs)
        const segments = await client.diarize({
          key: await credentials.keyFor(payer),
          model,
          audio: piece.data,
          references
        })
        await countTranscription(this.deps.prisma, meeting, 1, piece.endMs - piece.startMs, this.deps.clock.now())
        const known = new Set(references.map((ref) => ref.name))
        const placed = placeSegments(segments, partStart + piece.startMs, known, next)
        next = placed.next
        out.push(...placed.placed)
        this.remember(refs, ogg, partStart, placed.placed)
      }
    }
    return { speech: out, covered }
  }

  /** Keeps, for each speaker of a piece, a clip and when they were last heard. */
  private remember(refs: Map<string, Reference>, ogg: OggOpus, partStart: number, placed: FinalSegment[]): void {
    for (const speaker of new Set(placed.map((segment) => segment.speaker))) {
      const heardMs = Math.max(...placed.filter((s) => s.speaker === speaker).map((s) => s.endMs))
      const window = referenceWindow(placed, speaker)
      const clip = window ? cut(ogg, window.fromMs - partStart, window.toMs - partStart) : null
      const length = clip ? durationMs(readOggOpus(clip.data)) : 0
      if (clip && length >= 2_000 && length <= 10_000) refs.set(speaker, { clip: clip.data, heardMs })
      else {
        const known = refs.get(speaker)
        if (known) known.heardMs = heardMs
      }
    }
  }

  private async read(key: string): Promise<Buffer> {
    const res = await this.deps.store.get(key)
    return Buffer.from(await res.arrayBuffer())
  }

  /** Replaces the final version, under the claimed try only: the speakers' segments, the live gaps, and live speech no recording covers. */
  private async storeFinal(
    meetingId: string,
    claim: number,
    speech: FinalSegment[],
    covered: Span[]
  ): Promise<boolean> {
    const { prisma, clock } = this.deps
    return prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM meeting WHERE id = ${meetingId}::uuid FOR UPDATE`
      const fresh = await tx.meeting.findUniqueOrThrow({ where: { id: meetingId } })
      if (fresh.readyAt || fresh.finalizeAttempts !== claim || this.expired(fresh)) return false
      const live = await tx.transcriptSegment.findMany({
        where: { meetingId, version: 'live' },
        orderBy: { seq: 'asc' }
      })
      const kept = live.filter(
        (s) => s.kind === 'gap' || !covered.some((c) => s.startMs < c.endMs && s.endMs > c.startMs)
      )
      const rows = [
        ...speech.map((s) => ({ ...s, kind: 'speech' as const, gapReason: null })),
        ...kept.map((s) => ({
          startMs: s.startMs,
          endMs: s.endMs,
          kind: s.kind,
          speaker: null,
          text: s.text,
          gapReason: s.gapReason
        }))
      ].sort((a, b) => a.startMs - b.startMs)
      const now = clock.now()
      await tx.transcriptSegment.deleteMany({ where: { meetingId, version: 'final' } })
      await tx.transcriptSegment.createMany({
        data: rows.map((row, i) => ({ ...row, meetingId, version: 'final', seq: i + 1, createdAt: now }))
      })
      await tx.meeting.update({ where: { id: meetingId }, data: { transcriptState: 'final' } })
      return true
    })
  }

  /** Under the meeting's lock: writes `transcript.json` from the transcript that stands and marks the meeting ready, once, unless a later try was claimed. */
  private async ready(meetingId: string, attempts: number): Promise<boolean> {
    const { prisma, clock, store } = this.deps
    return prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM meeting WHERE id = ${meetingId}::uuid FOR UPDATE`
        const meeting = await tx.meeting.findUniqueOrThrow({ where: { id: meetingId } })
        if (meeting.readyAt || meeting.finalizeAttempts !== attempts || this.expired(meeting)) return false
        const version = meeting.transcriptState === 'final' ? 'final' : 'live'
        const [segments, participants, audio, inCall] = await Promise.all([
          tx.transcriptSegment.findMany({ where: { meetingId, version }, orderBy: { seq: 'asc' } }),
          tx.meetingParticipant.findMany({ where: { meetingId }, orderBy: { firstSeenAt: 'asc' } }),
          tx.recordingFile.findMany({ where: { meetingId, kind: 'audio' } }),
          tx.meetingAttempt.findMany({ where: { meetingId, inCallAt: { not: null } }, select: { id: true } })
        ])
        const body = Buffer.from(
          JSON.stringify({
            meetingId,
            version,
            segments: segments.map((s) =>
              s.kind === 'gap'
                ? { startMs: s.startMs, endMs: s.endMs, gap: s.gapReason }
                : { startMs: s.startMs, endMs: s.endMs, ...(s.speaker ? { speaker: s.speaker } : {}), text: s.text }
            ),
            participants: participants.map((p) => p.name)
          })
        )
        const objectKey = `${Recordings.meetingPrefix(meeting.orgId, meetingId)}transcript.json`
        // Written while the lock is held, so nothing overwrites the object after `ready`.
        await store.put(objectKey, body, TRANSCRIPT_CONTENT_TYPE)
        const recordingState = recordingStateOf(audio, inCall)
        const now = clock.now()
        await tx.recordingFile.upsert({
          where: { meetingId_kind_part: { meetingId, kind: 'transcript', part: 1 } },
          create: {
            meetingId,
            kind: 'transcript',
            part: 1,
            objectKey,
            contentType: TRANSCRIPT_CONTENT_TYPE,
            bytes: body.length,
            state: 'ready',
            createdAt: now,
            completedAt: now
          },
          update: { bytes: body.length, state: 'ready', completedAt: now }
        })
        const seq = meeting.lastEventSeq + 1
        await tx.meeting.update({
          where: { id: meetingId },
          data: { readyAt: now, recordingState, lastEventSeq: seq }
        })
        await tx.eventOutbox.create({ data: { meetingId, seq, kind: 'ready', createdAt: now, nextAttemptAt: now } })
        this.log('meeting-ready', { meeting: meetingId, transcript: version, recording: recordingState })
        return true
      },
      { timeout: READY_TX_TIMEOUT_MS }
    )
  }

  /** Past retention nothing more is written, checked under the lock retention's purge takes (§10.4). */
  private expired(meeting: Meeting): boolean {
    return !!meeting.purgedAt || (!!meeting.expiresAt && meeting.expiresAt <= this.deps.clock.now())
  }

  private log(event: string, fields: Record<string, unknown> = {}): void {
    this.deps.log?.(event, fields)
  }
}
