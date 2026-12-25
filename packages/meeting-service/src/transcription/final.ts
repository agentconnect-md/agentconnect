// The final transcript (google-meeting-service.md §7.2, §12.6): the live segments in time order, missed utterances retried from the recording, `transcript.json`, and the `ready` event.
import type { MeetingTranscriptFile, MeetingTranscriptIssue } from '@agentconnect.md/protocol'
import type { Clock } from '../clock.js'
import { errorName } from '../errors.js'
import type { ObjectStore } from '../files/object-store.js'
import { Recordings } from '../files/recordings.js'
import { hadSound, soundOf } from '../files/sound.js'
import type { Meeting, RecordingFile, TranscriptSegment } from '../generated/prisma/client.js'
import { countTranscription } from '../meetings/usage.js'
import type { PrismaClient } from '../persistence/prisma.js'
import { speakerContext } from './context.js'
import { callsAgent, spokenCommand } from './mention.js'
import type { Credentials } from './credentials.js'
import { cutInside, durationMs, readOggOpus, type OggOpus } from './ogg.js'
import { transcriptIssueOf, type TranscriptionClient } from './openai.js'

/** Tries of settling the transcript; on the last, a retry that still fails becomes a gap (§12.8). */
export const FINAL_TRIES = 3
/** Waits after the end before the pass starts, for the runner's last upload to complete. */
export const SETTLE_MS = 30_000
/** A missed row younger than this may still be on its way through the live pass, so settling waits for it. */
export const LIVE_SETTLE_MS = 3 * 60_000
/** How long a failed pass waits before the next try. */
export const RETRY_AFTER_MS = 2 * 60_000
/** An attempt in the call whose file never arrived is given up on after this, as the open-upload sweep does. */
export const MISSING_FILE_GRACE_MS = 30 * 60_000
/** A free stretch of a missed utterance shorter than this is not worth a call. */
export const MIN_RETRY_MS = 300
const MEETINGS_PER_RUN = 5

export const TRANSCRIPT_CONTENT_TYPE = 'application/json'
/** The ready transaction holds the meeting's lock through one object write. */
const READY_TX_TIMEOUT_MS = 60_000

export interface Span {
  startMs: number
  endMs: number
}

/** Of the attempts that recorded audio in the call: whole only when each left a whole file; a part missing or cut short makes it partial. */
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

/** Splits `span` into the stretches no other span overlaps (`free`) and the ones some other span does (`overlapped`). */
export function splitByOverlap(span: Span, others: readonly Span[]): { free: Span[]; overlapped: Span[] } {
  const hits = others
    .filter((o) => o.startMs < span.endMs && o.endMs > span.startMs)
    .map((o) => ({ startMs: Math.max(o.startMs, span.startMs), endMs: Math.min(o.endMs, span.endMs) }))
    .sort((a, b) => a.startMs - b.startMs)
  const overlapped: Span[] = []
  for (const hit of hits) {
    const last = overlapped[overlapped.length - 1]
    if (last && hit.startMs <= last.endMs) last.endMs = Math.max(last.endMs, hit.endMs)
    else overlapped.push({ ...hit })
  }
  const free: Span[] = []
  let at = span.startMs
  for (const o of overlapped) {
    if (o.startMs > at) free.push({ startMs: at, endMs: o.startMs })
    at = Math.max(at, o.endMs)
  }
  if (at < span.endMs) free.push({ startMs: at, endMs: span.endMs })
  return { free, overlapped }
}

/** What the retry made of one missed row: its recovered speech and its gaps. */
interface Recovered {
  rowId: bigint
  speech: (Pick<TranscriptSegment, 'startMs' | 'endMs' | 'speaker' | 'namedBy'> & { text: string })[]
  gaps: Span[]
}

export interface FinalizerDeps {
  prisma: PrismaClient
  clock: Clock
  store: ObjectStore
  /** Absent where no key is configured: missed utterances become gaps. */
  transcription?: { credentials: Credentials; client: TranscriptionClient; model: string }
  /** MEETING_S3_KEPT_TAGGING, given to the transcript of a meeting that already has notes. */
  keptTagging?: string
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
    const without = await prisma.meetingAttempt.findMany({
      where: { meetingId: meeting.id, inCallAt: { not: null }, files: { none: { kind: 'audio' } } },
      select: { audioSpans: true, files: { where: { kind: 'video', state: 'ready' }, select: { id: true }, take: 1 } }
    })
    // One that recorded neither audio nor a shared screen sends no file (§7.5).
    return without.some((attempt) => hadSound(attempt, meeting) || attempt.files.length > 0)
  }

  private async finalize(meeting: Meeting): Promise<boolean> {
    const { prisma, clock, transcription } = this.deps
    if (meeting.transcriptState !== 'final') {
      const young = await prisma.transcriptSegment.count({
        where: {
          meetingId: meeting.id,
          version: 'live',
          kind: 'missed',
          createdAt: { gt: new Date(clock.now().getTime() - LIVE_SETTLE_MS) }
        }
      })
      if (young > 0) return false
      const claim = meeting.finalizeAttempts + 1
      const claimed = await prisma.meeting.updateMany({
        where: { id: meeting.id, readyAt: null, finalizeAttempts: meeting.finalizeAttempts },
        data: { finalizeAttempts: { increment: 1 } }
      })
      if (claimed.count === 0) return false
      const { rows: recovered, issue } = await this.recover(meeting, claim >= FINAL_TRIES)
      // A replica that claimed a later try while this one ran wins; this one's work is dropped.
      if (!(await this.storeFinal(meeting.id, claim, recovered, issue))) {
        await transcription?.credentials.release(meeting.id)
        return false
      }
    }
    const standing = await prisma.meeting.findUniqueOrThrow({ where: { id: meeting.id } })
    const done = await this.ready(meeting.id, standing.finalizeAttempts)
    await transcription?.credentials.release(meeting.id)
    return done
  }

  /** Retries each missed utterance from the recording where no other utterance overlaps it; the rest becomes gaps, and so does a failed call on the last try. */
  private async recover(
    meeting: Meeting,
    lastTry: boolean
  ): Promise<{ rows: Recovered[]; issue: MeetingTranscriptIssue | null }> {
    const { prisma, transcription } = this.deps
    const live = await prisma.transcriptSegment.findMany({
      where: { meetingId: meeting.id, version: 'live', kind: { in: ['speech', 'missed'] } },
      orderBy: { startMs: 'asc' }
    })
    const missed = live.filter((row) => row.kind === 'missed')
    if (missed.length === 0) return { rows: [], issue: null }
    const failure: { issue: MeetingTranscriptIssue | null } = { issue: null }
    const files = await prisma.recordingFile.findMany({
      where: { meetingId: meeting.id, kind: 'audio', state: { in: ['ready', 'partial'] } },
      include: { attempt: true },
      orderBy: { part: 'asc' }
    })
    // Said while audio was off, there is nothing to try again (§7.5).
    const silent = files.flatMap((file) => {
      const sound = soundOf(file.attempt, file)
      const whole = { startMs: file.startMs ?? 0, endMs: file.endMs ?? Number.MAX_SAFE_INTEGER }
      return sound ? splitByOverlap(whole, sound).free : []
    })
    const recordings = new Map<string, OggOpus | null>()
    const out: Recovered[] = []
    for (const row of missed) {
      const { free, overlapped } = splitByOverlap(row, [...live.filter((other) => other.id !== row.id), ...silent])
      const done: Recovered = { rowId: row.id, speech: [], gaps: [...overlapped] }
      for (const span of free) {
        if (span.endMs - span.startMs < MIN_RETRY_MS) continue
        const got = transcription ? await this.retry(meeting, row, span, files, recordings, lastTry, failure) : null
        if (!got) {
          done.gaps.push(span)
          continue
        }
        // Only whole pages inside the stretch were sent; the edges they leave are gaps.
        if (got.startMs > span.startMs) done.gaps.push({ startMs: span.startMs, endMs: got.startMs })
        if (got.text) done.speech.push({ ...got, speaker: row.speaker, namedBy: row.namedBy })
        if (got.endMs < span.endMs) done.gaps.push({ startMs: got.endMs, endMs: span.endMs })
      }
      out.push(done)
    }
    // Gaps no call was made for keep the live pass's reason; a transcript with none left has no issue.
    const gaps = out.some((row) => row.gaps.length > 0)
    const before = meeting.transcriptIssue as MeetingTranscriptIssue | null
    return { rows: out, issue: failure.issue ?? (gaps ? before : null) }
  }

  /** One free stretch of a missed utterance, from the whole pages of the part that holds it; null when none does, or the last try failed. */
  private async retry(
    meeting: Meeting,
    row: TranscriptSegment,
    span: Span,
    files: RecordingFile[],
    recordings: Map<string, OggOpus | null>,
    lastTry: boolean,
    failure: { issue: MeetingTranscriptIssue | null }
  ): Promise<{ startMs: number; endMs: number; text: string } | null> {
    const { prisma, clock } = this.deps
    const { credentials, client, model } = this.deps.transcription!
    for (const file of files) {
      if (!recordings.has(file.id)) recordings.set(file.id, await this.recording(meeting, file, lastTry))
      const ogg = recordings.get(file.id)
      if (!ogg) continue
      const fileStart = file.startMs ?? 0
      if (span.startMs < fileStart || span.startMs >= fileStart + durationMs(ogg)) continue
      const piece = cutInside(ogg, span.startMs - fileStart, span.endMs - fileStart)
      if (!piece) return null
      try {
        const context = await speakerContext(prisma, meeting, row.speaker, span.startMs)
        const key = await credentials.keyFor({
          meetingId: meeting.id,
          orgId: meeting.orgId,
          agentId: meeting.agentId,
          sessionId: meeting.sessionId
        })
        const text = await client.text({ key, model, audio: piece.data, ...context })
        await countTranscription(prisma, meeting, 1, piece.endMs - piece.startMs, clock.now())
        return { startMs: fileStart + piece.startMs, endMs: fileStart + piece.endMs, text }
      } catch (error) {
        if (!lastTry) throw error
        failure.issue = transcriptIssueOf(error)
        this.log('retry-gave-up', { meeting: meeting.id, error: errorName(error) })
        return null
      }
    }
    return null
  }

  /** A part read and parsed; one that cannot be is retried on a later try, and on the last its stretches are gaps. */
  private async recording(meeting: Meeting, file: RecordingFile, lastTry: boolean): Promise<OggOpus | null> {
    try {
      return readOggOpus(await this.read(file.objectKey))
    } catch (error) {
      if (!lastTry) throw error
      this.log('recording-unreadable', { meeting: meeting.id, part: file.part, error: errorName(error) })
      return null
    }
  }

  private async read(key: string): Promise<Buffer> {
    const res = await this.deps.store.get(key)
    return Buffer.from(await res.arrayBuffer())
  }

  /** Writes the final version under the claimed try only: live speech, chat and gaps, and what the retry made of rows still missed, in time order. */
  private async storeFinal(
    meetingId: string,
    claim: number,
    recovered: Recovered[],
    issue: MeetingTranscriptIssue | null
  ): Promise<boolean> {
    const { prisma, clock } = this.deps
    return prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM meeting WHERE id = ${meetingId}::uuid FOR UPDATE`
      const fresh = await tx.meeting.findUniqueOrThrow({ where: { id: meetingId } })
      if (fresh.readyAt || fresh.finalizeAttempts !== claim || this.expired(fresh)) return false
      const live = await tx.transcriptSegment.findMany({ where: { meetingId, version: 'live' } })
      // A row the live pass filled in meanwhile is its speech now, and the retry's text for it is dropped.
      const stillMissed = new Set(live.filter((row) => row.kind === 'missed').map((row) => row.id))
      const rows = [
        ...live
          .filter((row) => row.kind !== 'missed')
          .map((row) => ({
            startMs: row.startMs,
            endMs: row.endMs,
            kind: row.kind,
            speaker: row.speaker,
            namedBy: row.namedBy,
            text: row.text,
            mentioned: row.mentioned,
            own: row.own,
            messageId: row.messageId,
            liveSeq: row.seq,
            gapReason: row.gapReason
          })),
        ...recovered
          .filter((r) => stillMissed.has(r.rowId))
          .flatMap((r) => [
            ...r.speech.map((s) => ({
              ...s,
              kind: 'speech' as const,
              mentioned: callsAgent(spokenCommand(s.text, fresh.agentName, fresh.screenAllowed).rest, fresh.spokenName),
              gapReason: null
            })),
            ...r.gaps.map((g) => ({
              ...g,
              kind: 'gap' as const,
              speaker: null,
              namedBy: null,
              text: null,
              mentioned: false,
              gapReason: 'transcription_failed'
            }))
          ])
      ].sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs)
      const now = clock.now()
      await tx.transcriptSegment.deleteMany({ where: { meetingId, version: 'final' } })
      await tx.transcriptSegment.createMany({
        data: rows.map((row, i) => ({ ...row, meetingId, version: 'final', seq: i + 1, createdAt: now }))
      })
      await tx.meeting.update({ where: { id: meetingId }, data: { transcriptState: 'final', transcriptIssue: issue } })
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
        // A video that began since the uploads were looked at comes first; none can begin while this lock is held.
        if (await tx.recordingFile.count({ where: { meetingId, kind: 'video', state: 'uploading' } })) return false
        const version = meeting.transcriptState === 'final' ? 'final' : 'live'
        const [segments, participants, audio, inCall] = await Promise.all([
          tx.transcriptSegment.findMany({
            where: { meetingId, version, kind: { not: 'missed' } },
            orderBy: { seq: 'asc' }
          }),
          tx.meetingParticipant.findMany({ where: { meetingId }, orderBy: { firstSeenAt: 'asc' } }),
          tx.recordingFile.findMany({ where: { meetingId, kind: 'audio' } }),
          tx.meetingAttempt.findMany({
            where: { meetingId, inCallAt: { not: null } },
            select: { id: true, audioSpans: true }
          })
        ])
        const body = Buffer.from(
          JSON.stringify({
            meetingId,
            version,
            segments: segments.map((s) =>
              s.kind === 'gap'
                ? { startMs: s.startMs, endMs: s.endMs, gap: s.gapReason }
                : {
                    startMs: s.startMs,
                    endMs: s.endMs,
                    ...(s.speaker ? { speaker: s.speaker } : {}),
                    text: s.text,
                    ...(s.kind === 'chat' ? { chat: true as const, ...(s.own ? { own: true as const } : {}) } : {})
                  }
            ),
            participants: participants.map((p) => p.name)
          } satisfies MeetingTranscriptFile)
        )
        const objectKey = `${Recordings.meetingPrefix(meeting.orgId, meetingId)}transcript.json`
        // Written while the lock is held, so nothing overwrites the object after `ready`.
        await store.put(objectKey, body, TRANSCRIPT_CONTENT_TYPE)
        if (meeting.recordingKeptAt && this.deps.keptTagging) await store.retag(objectKey, this.deps.keptTagging)
        // A file with nothing but silence is there for the shared screens only.
        const recorded = inCall.filter((attempt) => hadSound(attempt, meeting))
        const silent = new Set(inCall.filter((attempt) => !recorded.includes(attempt)).map((attempt) => attempt.id))
        const recordingState = recordingStateOf(
          audio.filter((file) => !file.attemptId || !silent.has(file.attemptId)),
          recorded
        )
        const now = clock.now()
        await tx.recordingFile.upsert({
          where: { meetingId_kind_part_seq: { meetingId, kind: 'transcript', part: 1, seq: 0 } },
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
