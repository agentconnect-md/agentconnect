// The live pass (google-meeting-service.md §7.2): each 10 s chunk transcribed on its own, stored on the meeting's clock, and the `mentioned` event.
import { MEETING_LIVE_STATES } from '@agentconnect.md/protocol'
import type { Clock } from '../clock.js'
import { countTranscription } from '../meetings/usage.js'
import type { PrismaClient } from '../persistence/prisma.js'
import type { AudioChunk, AudioSink } from '../runner/hub.js'
import type { Credentials } from './credentials.js'
import { mentionDue, mentions } from './mention.js'
import { TranscribeError, type TranscriptionClient } from './openai.js'
import { errorName } from '../errors.js'

/** A chunk is retried this many times after its first call, then skipped (§12.8). */
export const LIVE_RETRIES = 3
/** Chunks waiting per meeting; older ones are dropped first, since the final pass covers them from the recording. */
export const LIVE_BACKLOG = 12
/** A meeting's key unused this long is revoked; the next chunk asks for a new one. */
export const KEY_IDLE_MS = 5 * 60_000

export interface LiveTranscriberDeps {
  prisma: PrismaClient
  clock: Clock
  credentials: Credentials
  client: TranscriptionClient
  model: string
  mentionMinIntervalSec: number
  /** Waits between tries; tests pass a short one. */
  retryDelayMs?: (retry: number) => number
  log?: (event: string, fields?: Record<string, unknown>) => void
}

interface Queue {
  chunks: AudioChunk[]
  running?: Promise<void>
}

export class LiveTranscriber implements AudioSink {
  private readonly queues = new Map<string, Queue>()
  private stopped = false

  constructor(private readonly deps: LiveTranscriberDeps) {}

  /** Queues the chunk and returns at once: transcription never holds up the runner's audio. */
  async accept(chunk: AudioChunk): Promise<void> {
    if (this.stopped) return
    let queue = this.queues.get(chunk.meetingId)
    if (!queue) {
      queue = { chunks: [] }
      this.queues.set(chunk.meetingId, queue)
    }
    queue.chunks.push(chunk)
    if (queue.chunks.length > LIVE_BACKLOG) {
      queue.chunks.shift()
      this.log('live-chunk-dropped', { meeting: chunk.meetingId, reason: 'backlog' })
    }
    if (!queue.running) queue.running = this.drain(chunk.meetingId, queue)
  }

  /** Resolves once every queued chunk is done; for tests and a clean stop. */
  async settled(): Promise<void> {
    while ([...this.queues.values()].some((queue) => queue.running))
      await Promise.all([...this.queues.values()].map((queue) => queue.running))
  }

  /** Revokes keys of meetings that sent no audio for a while. */
  async releaseIdle(): Promise<void> {
    const cutoff = this.deps.clock.now().getTime() - KEY_IDLE_MS
    for (const [meetingId, usedAt] of this.deps.credentials.held())
      if (usedAt < cutoff && !this.queues.has(meetingId)) await this.deps.credentials.release(meetingId)
  }

  /** Drops what is queued and revokes the keys at once; a call in flight fails, and the final pass covers its audio. */
  async stop(): Promise<void> {
    this.stopped = true
    for (const queue of this.queues.values()) queue.chunks.length = 0
    await this.deps.credentials.close()
  }

  private async drain(meetingId: string, queue: Queue): Promise<void> {
    try {
      for (let chunk = queue.chunks.shift(); chunk; chunk = queue.chunks.shift()) {
        try {
          await this.transcribe(chunk)
        } catch (error) {
          this.log('live-chunk-failed', { meeting: meetingId, seq: chunk.seq, error: errorName(error) })
        }
      }
    } finally {
      queue.running = undefined
      if (queue.chunks.length === 0) this.queues.delete(meetingId)
      else queue.running = this.drain(meetingId, queue)
    }
  }

  private async transcribe(chunk: AudioChunk): Promise<void> {
    const { prisma, credentials, client } = this.deps
    const meeting = await prisma.meeting.findUnique({ where: { id: chunk.meetingId } })
    if (!meeting || meeting.purgedAt) return
    let text: string | undefined
    for (let retry = 0; text === undefined; retry++) {
      if (this.stopped) return
      try {
        const key = await credentials.keyFor({
          meetingId: meeting.id,
          orgId: meeting.orgId,
          agentId: meeting.agentId,
          sessionId: meeting.sessionId
        })
        text = await client.text({ key, model: this.deps.model, audio: chunk.data })
      } catch (error) {
        this.log('live-call-failed', {
          meeting: meeting.id,
          seq: chunk.seq,
          retry,
          refused: error instanceof TranscribeError && error.refused,
          error: errorName(error)
        })
        if (retry >= LIVE_RETRIES || this.stopped) {
          this.log('live-chunk-skipped', { meeting: meeting.id, seq: chunk.seq })
          return
        }
        await sleep((this.deps.retryDelayMs ?? defaultDelay)(retry))
      }
    }
    await this.store(chunk, text)
  }

  /** Stores the segment and, under the meeting's lock, decides the mention, so replicas share one allowance. */
  private async store(chunk: AudioChunk, text: string): Promise<void> {
    const { prisma, clock } = this.deps
    const mentioned = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM meeting WHERE id = ${chunk.meetingId}::uuid FOR UPDATE`
      const meeting = await tx.meeting.findUnique({ where: { id: chunk.meetingId } })
      if (!meeting) return false
      const now = clock.now()
      // Counted before the replay check: a replayed chunk's call was still answered, and billed.
      await countTranscription(tx, meeting, 1, chunk.durationMs, now)
      if (!text) return false
      // A chunk replayed after a crash is stored once.
      const twin = await tx.transcriptSegment.findFirst({
        where: { meetingId: meeting.id, version: 'live', kind: 'speech', startMs: chunk.startMs },
        select: { id: true }
      })
      if (twin) return false
      const last = await tx.transcriptSegment.aggregate({
        where: { meetingId: meeting.id, version: 'live' },
        _max: { seq: true }
      })
      await tx.transcriptSegment.create({
        data: {
          meetingId: meeting.id,
          version: 'live',
          seq: (last._max.seq ?? 0) + 1,
          kind: 'speech',
          startMs: chunk.startMs,
          endMs: chunk.startMs + chunk.durationMs,
          text,
          createdAt: now
        }
      })
      const live = (MEETING_LIVE_STATES as readonly string[]).includes(meeting.state)
      const mention =
        live &&
        mentions(text, meeting.agentName) &&
        mentionDue(meeting.lastMentionAt, now, this.deps.mentionMinIntervalSec)
      const seq = meeting.lastEventSeq + 1
      await tx.meeting.update({
        where: { id: meeting.id },
        data: {
          ...(meeting.transcriptState === 'none' ? { transcriptState: 'live' } : {}),
          ...(mention ? { lastEventSeq: seq, lastMentionAt: now } : {})
        }
      })
      if (mention)
        await tx.eventOutbox.create({
          data: { meetingId: meeting.id, seq, kind: 'mentioned', createdAt: now, nextAttemptAt: now }
        })
      return mention
    })
    if (mentioned) this.log('mentioned', { meeting: chunk.meetingId })
  }

  private log(event: string, fields: Record<string, unknown> = {}): void {
    this.deps.log?.(event, fields)
  }
}

const defaultDelay = (retry: number): number => 1000 * 2 ** retry
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
