// The live pass (google-meeting-service.md §7.2): each utterance or chunk transcribed with its speaker, stored on the meeting's clock, and the event that tells the agent: `speech`, or `mentioned` where it cannot answer.
import { MEETING_LIVE_STATES, type SlotAudioTurn, type SlotScreenTurn } from '@agentconnect.md/protocol'
import type { Clock } from '../clock.js'
import { countTranscription } from '../meetings/usage.js'
import type { Db, PrismaClient } from '../persistence/prisma.js'
import type { AudioChunk, AudioSink, MissedAudio, RunnerHub } from '../runner/hub.js'
import type { Credentials } from './credentials.js'
import { speakerContext } from './context.js'
import { mentionDue, mentions, callsAgent, spokenCommand } from './mention.js'
import { TranscribeError, transcriptIssueOf, type TranscriptionClient } from './openai.js'
import { errorName } from '../errors.js'

/** An utterance is retried this many times after its first call, then left missed for after the call (§12.8). */
export const LIVE_RETRIES = 3
/** Utterances waiting per meeting; older ones are dropped first and stay missed, retried after the call from the recording. */
export const LIVE_BACKLOG = 24
/** A command understood this long after it was said no longer uses a switch (§7.6). */
export const COMMAND_LATE_MS = 60_000
/** A meeting's key unused this long is revoked; the next chunk asks for a new one. */
export const KEY_IDLE_MS = 5 * 60_000

export interface LiveTranscriberDeps {
  prisma: PrismaClient
  clock: Clock
  credentials: Credentials
  client: TranscriptionClient
  model: string
  mentionMinIntervalSec: number
  /** Reaches the runner's switches for audio and shared screens. */
  turn?: RunnerHub['turn']
  /** Waits between tries; tests pass a short one. */
  retryDelayMs?: (retry: number) => number
  log?: (event: string, fields?: Record<string, unknown>) => void
}

/** A queued utterance and the missed row that holds its place until it is transcribed. */
interface Queued {
  chunk: AudioChunk
  rowId: bigint
}

interface Queue {
  chunks: Queued[]
  running?: Promise<void>
}

export class LiveTranscriber implements AudioSink {
  private readonly queues = new Map<string, Queue>()
  private stopped = false

  constructor(private readonly deps: LiveTranscriberDeps) {}

  /** Records the utterance as missed, then queues it and returns: transcription never holds up the runner's audio, and a crash leaves the row for after the call. */
  async accept(chunk: AudioChunk): Promise<void> {
    if (this.stopped) return
    const rowId = await this.hold(chunk)
    if (rowId === null || this.stopped) return
    let queue = this.queues.get(chunk.meetingId)
    if (!queue) {
      queue = { chunks: [] }
      this.queues.set(chunk.meetingId, queue)
    }
    queue.chunks.push({ chunk, rowId })
    if (queue.chunks.length > LIVE_BACKLOG) {
      queue.chunks.shift()
      this.log('live-chunk-dropped', { meeting: chunk.meetingId, reason: 'backlog' })
    }
    if (!queue.running) queue.running = this.drain(chunk.meetingId, queue)
  }

  /** A dropped utterance keeps its place as a missed row, retried after the call (§5.4). */
  async missed(audio: MissedAudio): Promise<void> {
    if (!this.stopped) await this.hold(audio)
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

  /** Drops what is queued and revokes the keys at once; what was not transcribed stays missed for after the call. */
  async stop(): Promise<void> {
    this.stopped = true
    for (const queue of this.queues.values()) queue.chunks.length = 0
    await this.deps.credentials.close()
  }

  private async drain(meetingId: string, queue: Queue): Promise<void> {
    try {
      for (let next = queue.chunks.shift(); next; next = queue.chunks.shift()) {
        try {
          await this.transcribe(next)
        } catch (error) {
          this.log('live-chunk-failed', { meeting: meetingId, seq: next.chunk.seq, error: errorName(error) })
        }
      }
    } finally {
      queue.running = undefined
      if (queue.chunks.length === 0) this.queues.delete(meetingId)
      else queue.running = this.drain(meetingId, queue)
    }
  }

  /** The missed row that stands for the utterance until it is transcribed; null when it is a replay, or the meeting is gone. */
  private async hold(chunk: MissedAudio): Promise<bigint | null> {
    const { prisma, clock } = this.deps
    const speaker = chunk.speaker?.name ?? null
    return prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM meeting WHERE id = ${chunk.meetingId}::uuid FOR UPDATE`
      const meeting = await tx.meeting.findUnique({ where: { id: chunk.meetingId } })
      if (!meeting || meeting.purgedAt) return null
      // An utterance replayed after a crash is held once.
      const twin = await tx.transcriptSegment.findFirst({
        where: {
          meetingId: meeting.id,
          version: 'live',
          kind: { in: ['speech', 'missed'] },
          startMs: chunk.startMs,
          endMs: chunk.startMs + chunk.durationMs,
          speaker
        },
        select: { id: true }
      })
      if (twin) return null
      const row = await tx.transcriptSegment.create({
        data: {
          meetingId: meeting.id,
          version: 'live',
          seq: await nextSeq(tx, meeting.id),
          kind: 'missed',
          startMs: chunk.startMs,
          endMs: chunk.startMs + chunk.durationMs,
          speaker,
          namedBy: chunk.speaker?.by ?? null,
          createdAt: clock.now()
        },
        select: { id: true }
      })
      return row.id
    })
  }

  private async transcribe({ chunk, rowId }: Queued): Promise<void> {
    const { prisma, credentials, client } = this.deps
    const meeting = await prisma.meeting.findUnique({ where: { id: chunk.meetingId } })
    if (!meeting || meeting.purgedAt) return
    const context = await speakerContext(prisma, meeting, chunk.speaker?.name ?? null, chunk.startMs)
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
        text = await client.text({ key, model: this.deps.model, audio: chunk.data, ...context })
      } catch (error) {
        this.log('live-call-failed', {
          meeting: meeting.id,
          seq: chunk.seq,
          retry,
          refused: error instanceof TranscribeError && error.refused,
          error: errorName(error)
        })
        if (retry >= LIVE_RETRIES || this.stopped) {
          this.log('live-chunk-missed', { meeting: meeting.id, seq: chunk.seq })
          // A finished transcript has settled what is missing, so a late failure never marks it.
          await prisma.meeting.updateMany({
            where: { id: meeting.id, readyAt: null, transcriptState: { not: 'final' } },
            data: { transcriptIssue: transcriptIssueOf(error) }
          })
          return
        }
        await sleep((this.deps.retryDelayMs ?? defaultDelay)(retry))
      }
    }
    await this.store(chunk, rowId, text)
  }

  /** Turns the held row into speech, or removes it when nothing was said, and, under the meeting's lock, decides the event, so replicas share one allowance. */
  private async store(chunk: AudioChunk, rowId: bigint, text: string): Promise<void> {
    const { prisma, clock } = this.deps
    let used: { podId: string; slot: number; turns: (SlotScreenTurn | SlotAudioTurn)[] } | undefined
    const told = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM meeting WHERE id = ${chunk.meetingId}::uuid FOR UPDATE`
      const meeting = await tx.meeting.findUnique({ where: { id: chunk.meetingId } })
      if (!meeting) return false
      const now = clock.now()
      // Counted before anything else: the call was answered, and billed.
      await countTranscription(tx, meeting, 1, chunk.durationMs, now)
      if (meeting.transcriptIssue && meeting.transcriptState !== 'final')
        await tx.meeting.update({ where: { id: meeting.id }, data: { transcriptIssue: null } })
      // The row is the utterance's only while it is still missed; the after-call retry may have taken it.
      const held = await tx.transcriptSegment.findFirst({ where: { id: rowId, kind: 'missed' }, select: { id: true } })
      if (!held) return false
      if (!text) {
        await tx.transcriptSegment.delete({ where: { id: rowId } })
        return false
      }
      const live = (MEETING_LIVE_STATES as readonly string[]).includes(meeting.state)
      // A command for a switch is nobody's question; any other use of a name still counts.
      const spoken = spokenCommand(text, meeting.agentName, meeting.screenAllowed)
      const { audio, screen, both } = spoken.turn
      const asked = callsAgent(spoken.rest, meeting.spokenName)
      const endMs = chunk.startMs + chunk.durationMs
      if (
        (audio !== undefined || screen !== undefined) &&
        meeting.state === 'in_call' &&
        meeting.admittedAt &&
        meeting.currentAttemptId
      ) {
        const attempt = await tx.meetingAttempt.findUnique({ where: { id: meeting.currentAttemptId } })
        // Of an utterance only its ends are known, so a start counts from the first and a stop from the last: in doubt nothing is recorded.
        const spokenAt = (on: boolean) => (on ? chunk.startMs : endMs) - (attempt?.clockOffsetMs ?? 0)
        const lateMs = now.getTime() - meeting.admittedAt.getTime() - endMs
        if (attempt?.state === 'in_call' && lateMs <= COMMAND_LATE_MS) {
          const turn = (on: boolean) => ({ attemptId: attempt.id, on, by: 'voice' as const, spokenAt: spokenAt(on) })
          const turns: (SlotScreenTurn | SlotAudioTurn)[] = [
            ...(audio === undefined
              ? []
              : [{ type: 'slot/audio/switch' as const, ...turn(audio), ...(both ? { screens: both } : {}) }]),
            ...(screen === undefined || both ? [] : [{ type: 'slot/screen' as const, ...turn(screen) }])
          ].filter((t) => t.spokenAt >= 0)
          used = { podId: attempt.podId, slot: attempt.slot, turns }
        }
      }
      // Numbered when the text lands, so a reader paging by `seq` never passes a row that fills in later.
      await tx.transcriptSegment.update({
        where: { id: rowId },
        data: { kind: 'speech', text, mentioned: asked, seq: await nextSeq(tx, meeting.id), createdAt: now }
      })
      const kind = meeting.spokenName ? 'speech' : 'mentioned'
      const due =
        kind === 'speech'
          ? spoken.rest.trim() !== ''
          : mentions(spoken.rest, meeting.agentName) &&
            mentionDue(meeting.lastMentionAt, now, this.deps.mentionMinIntervalSec)
      if (meeting.transcriptState === 'none')
        await tx.meeting.update({ where: { id: meeting.id }, data: { transcriptState: 'live' } })
      if (!live || !due) return false
      if (kind === 'speech') await queueSpeech(tx, meeting, now)
      else {
        const seq = meeting.lastEventSeq + 1
        await tx.meeting.update({ where: { id: meeting.id }, data: { lastEventSeq: seq, lastMentionAt: now } })
        await tx.eventOutbox.create({
          data: { meetingId: meeting.id, seq, kind, createdAt: now, nextAttemptAt: now }
        })
      }
      return kind
    })
    // Only the rare one is logged: speech has an event every few seconds.
    if (told === 'mentioned') this.log('mentioned', { meeting: chunk.meetingId })
    for (const turn of used?.turns ?? []) {
      this.log('command-spoken', { meeting: chunk.meetingId, what: turn.type, on: turn.on })
      await this.deps.turn?.(used!.podId, used!.slot, turn)
    }
  }

  private log(event: string, fields: Record<string, unknown> = {}): void {
    this.deps.log?.(event, fields)
  }
}

/** The next live `seq` of a meeting, under its lock. */
export async function nextSeq(tx: Db, meetingId: string): Promise<number> {
  const last = await tx.transcriptSegment.aggregate({ where: { meetingId, version: 'live' }, _max: { seq: true } })
  return (last._max.seq ?? 0) + 1
}

/** Tells the agent, under the meeting's lock, that something was said or typed; one `speech` not sent yet stands for all until it goes, since the round reads everything (§8.5). */
export async function queueSpeech(
  tx: Db,
  meeting: { id: string; state: string; lastEventSeq: number },
  now: Date
): Promise<void> {
  if (!(MEETING_LIVE_STATES as readonly string[]).includes(meeting.state)) return
  const moved = await tx.eventOutbox.updateMany({
    where: { meetingId: meeting.id, kind: 'speech', attempts: 0, deliveredAt: null, droppedReason: null },
    data: { createdAt: now }
  })
  if (moved.count > 0) return
  const seq = meeting.lastEventSeq + 1
  await tx.meeting.update({ where: { id: meeting.id }, data: { lastEventSeq: seq } })
  await tx.eventOutbox.create({
    data: { meetingId: meeting.id, seq, kind: 'speech', createdAt: now, nextAttemptAt: now }
  })
}

const defaultDelay = (retry: number): number => 1000 * 2 ** retry
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
