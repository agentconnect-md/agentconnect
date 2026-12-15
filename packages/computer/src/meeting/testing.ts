// Test fakes for the meeting manager: a join the test drives instead of a browser, and audio without PulseAudio.
import { PassThrough } from 'node:stream'
import type { CaptionBatch, JoinMeetingOptions, JoinStatus, MeetingJoin } from '@agentconnect.md/meeting'
import type { AuditRecord } from '../audit.js'
import { ChunkStore, type AudioRead, type MeetingAudioSession, type RunningProcess } from './audio.js'
import { MeetingManager, type MeetingLaunch } from './manager.js'

/** A join the test drives: `emit` reports a status, `leave` and `finish` end it. */
export class FakeJoin implements MeetingJoin {
  current: JoinStatus = { state: 'joining', attempts: 1 }
  chats: string[] = []
  chatFails = false
  leaves = 0
  readonly ended: Promise<JoinStatus>
  private resolve!: (status: JoinStatus) => void

  constructor(readonly options: JoinMeetingOptions) {
    this.ended = new Promise((resolve) => (this.resolve = resolve))
    // As the module does: a failed beforeLaunch ends the join before any browser.
    options
      .beforeLaunch?.()
      .catch((error: Error) => this.finish({ state: 'failed', reason: 'internal', detail: error.message }))
  }

  status(): JoinStatus {
    return { ...this.current }
  }

  emit(patch: Partial<JoinStatus>): void {
    this.current = { ...this.current, ...patch }
    this.options.onStatus?.(this.status())
  }

  finish(patch: Partial<JoinStatus>): JoinStatus {
    this.emit({ ...patch, endedAt: new Date().toISOString() })
    this.resolve(this.status())
    return this.status()
  }

  async sendChat(text: string): Promise<void> {
    if (this.chatFails) throw new Error('the meeting chat is not available')
    this.chats.push(text)
  }

  async leave(): Promise<JoinStatus> {
    this.leaves++
    if (this.current.state !== 'ended' && this.current.state !== 'failed')
      this.finish({ state: 'ended', detail: 'left' })
    return this.ended
  }
}

/** A child process the test feeds and ends. */
export class FakeProcess implements RunningProcess {
  readonly stdout = new PassThrough()
  readonly exited: Promise<number | null>
  killed = 0
  private resolve!: (code: number | null) => void

  constructor(readonly args: string[] = []) {
    this.exited = new Promise((resolve) => (this.resolve = resolve))
  }

  write(data: Buffer): void {
    this.stdout.emit('data', data)
  }

  exit(code: number | null): void {
    this.stdout.end()
    this.resolve(code)
  }

  kill(): void {
    this.killed++
    this.exit(null)
  }
}

/** A meeting's audio that holds what the test adds and records how it is used. */
export class FakeAudio implements MeetingAudioSession {
  readonly env = { PULSE_SERVER: 'unix:/run/agentconnect/pulse/native', PULSE_SINK: 'meeting_fake' }
  readonly ready: Promise<void>
  readonly store = new ChunkStore()
  readonly batches: CaptionBatch[] = []
  captures = 0
  closes = 0
  private captions: CaptionBatch['captions'] = []

  constructor(
    readonly meetingId: string,
    fail?: Error
  ) {
    this.ready = fail ? Promise.reject(fail) : Promise.resolve()
    this.ready.catch(() => undefined)
  }

  /** Adds a 10 s chunk of `seq` (reserving any seqs before it as gaps). */
  chunk(seq: number): void {
    while (this.store.reserve() < seq);
    this.store.add({
      seq,
      startedAt: Date.UTC(2026, 11, 15, 10) + seq * 10_000,
      durationMs: 10_000,
      data: Buffer.from(`ogg-${seq}`)
    })
  }

  startCapture(): void {
    this.captures++
  }

  addCaptions(batch: CaptionBatch): void {
    this.batches.push(batch)
    this.captions.push(...batch.captions)
  }

  read(after: number): AudioRead {
    const { chunks, more } = this.store.read(after)
    const captions = this.captions.splice(0)
    return { chunks, captions, more }
  }

  async close(): Promise<void> {
    this.closes++
  }
}

export function harness(
  options: { launch?: MeetingLaunch; halted?: () => string | undefined; audio?: boolean | Error } = {}
) {
  const joins: FakeJoin[] = []
  const audios: FakeAudio[] = []
  const records: AuditRecord[] = []
  const lines: string[] = []
  const launch = options.launch ?? {
    options: { chrome: '/usr/bin/google-chrome-stable', chromeArgs: ['--no-sandbox'] }
  }
  const meetings = new MeetingManager({
    launch: () => launch,
    halted: options.halted ?? (() => undefined),
    audit: (record) => records.push(record),
    log: (line) => lines.push(line),
    ...(options.audio
      ? {
          audio: (meetingId: string) => {
            const audio = new FakeAudio(meetingId, options.audio instanceof Error ? options.audio : undefined)
            audios.push(audio)
            return audio
          }
        }
      : {}),
    join: (joinOptions) => {
      const join = new FakeJoin(joinOptions)
      joins.push(join)
      return join
    }
  })
  return { meetings, joins, audios, records, lines }
}
