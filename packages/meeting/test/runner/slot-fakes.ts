// Fakes for the slot: a join the test moves by hand, an attempt's media with a recording it drives, and an upload it watches.
import { writeFileSync } from 'node:fs'
import { PassThrough } from 'node:stream'
import { FakeClock } from '@agentconnect.md/connection'
import type { SlotStart } from '@agentconnect.md/protocol'
import type { Span } from '../../src/audio.js'
import type { JoinMeetingOptions, JoinStep, MeetingJoin } from '../../src/join.js'
import type { PageMarks } from '../../src/page-marks.js'
import type { ParticipantRead } from '../../src/people.js'
import type { NumberedFrame } from '../../src/runner/link.js'
import type { OpenMedia, Recording, RecordingHooks } from '../../src/runner/media.js'
import { SlotRunner, type SlotOptions, type Upload } from '../../src/runner/slot.js'
import type { JoinStatus } from '../../src/status.js'

export const A1 = '6c1f9a2e-3b4d-4e5f-8a9b-0c1d2e3f4a5b'
export const A2 = '7d2a0b3f-4c5e-4f60-9bac-1d2e3f4a5b6c'
export const CHAT = '8e3b1c40-5d6f-4071-8cbd-2e3f4a5b6c7d'

export const startFrame = (attemptId = A1): SlotStart => ({
  type: 'slot/start',
  attemptId,
  meetingUrl: 'https://meet.google.com/abc-defg-hij',
  account: { email: 'notetaker@bots.example.test' },
  ticket: 'tkt_0123456789abcdef',
  idpUrl: 'https://meeting-idp.example.test',
  idpSpki: ['c3BraQ=='],
  notices: {
    audio: "I'm Helper's notetaker agent, recording audio and transcribing this meeting",
    both: "I'm Helper's notetaker agent, recording audio and shared screens",
    screen: "I'm Helper's notetaker agent, recording shared screens without sound",
    none: "I'm Helper's notetaker agent, transcribing this meeting"
  },
  record: 'audio',
  audio: { on: true, ons: 0 },
  limits: {
    joinTimeoutMs: 120_000,
    waitingTimeoutMs: 600_000,
    signInTimeoutMs: 30_000,
    aloneLeaveMs: 120_000,
    silenceLeaveMs: 600_000,
    silenceThresholdDb: -50,
    maxDurationMs: 4 * 3_600_000,
    chunkMs: 10_000,
    display: { width: 1280, height: 720 }
  },
  part: 1,
  clockOffsetMs: 0
})

export class FakeJoin implements MeetingJoin {
  readonly ended: Promise<JoinStatus>
  leaves = 0
  people: ParticipantRead = { count: 3, names: ['Ada', 'Grace', 'AgentConnect Notetaker'] }
  name: string | undefined
  chat: (text: string) => Promise<void> = async () => undefined
  private current: JoinStatus = { state: 'joining', attempts: 1 }
  private resolve!: (status: JoinStatus) => void

  constructor(readonly options: JoinMeetingOptions) {
    this.ended = new Promise((resolve) => (this.resolve = resolve))
  }

  status(): JoinStatus {
    return { ...this.current }
  }

  signedIn(): void {
    this.options.onSignedIn?.()
  }

  move(state: 'joining' | 'waiting' | 'in_call'): void {
    this.current = { ...this.current, state }
    this.options.onStatus?.(this.status())
  }

  end(status: Partial<JoinStatus> & Pick<JoinStatus, 'state'>): void {
    this.current = { ...this.current, ...status }
    this.resolve(this.status())
  }

  async resizePage(): Promise<void> {}

  off: boolean | undefined = false
  async chatOff(): Promise<boolean | undefined> {
    return this.off
  }

  async leave(): Promise<JoinStatus> {
    this.leaves++
    this.end({ state: 'ended', detail: 'left the call' })
    return this.ended
  }

  readonly seen: string[] = []
  sendChat(text: string, options: { seen?: boolean } = {}): Promise<void> {
    if (options.seen) this.seen.push(text)
    return this.chat(text)
  }

  async participants(): Promise<ParticipantRead> {
    return this.people
  }

  shownMarks: PageMarks | null = null
  async marks(): Promise<PageMarks | null> {
    return this.shownMarks
  }

  async title(): Promise<string | undefined> {
    return this.name
  }

  step(step: JoinStep): void {
    this.options.onStep?.(step)
  }
}

export class FakeRecording implements Recording {
  started = 0
  stopped = 0
  levelDb = -30
  released: Span[][] = []
  // Whether the sink is quiet, so that the mixed audio can be held again.
  quiet = true
  holds = 0
  constructor(readonly hooks: RecordingHooks) {}
  release(sent: Span[]): void {
    this.released.push(sent)
  }
  hold(): boolean {
    if (this.quiet) this.holds++
    return this.quiet
  }
  start(): void {
    this.started++
  }
  level(): number {
    return this.levelDb
  }
  async stop(): Promise<void> {
    this.stopped++
  }
}

export class FakeUpload implements Upload {
  readonly data: string[] = []
  finished = 0
  begun = false
  begin(): void {
    this.begun = true
  }
  write(data: Buffer): void {
    this.data.push(data.toString())
  }
  async settled(): Promise<void> {}
  async finish(): Promise<boolean> {
    this.finished++
    return true
  }
}

// An ffmpeg that writes one part per recording and joins by writing the output file.
export class FakeFfmpeg {
  static all: FakeFfmpeg[] = []
  readonly stdin = new PassThrough()
  readonly stdout = new PassThrough()
  readonly exited: Promise<number | null>
  exit!: (code: number | null) => void
  constructor(readonly args: readonly string[]) {
    this.exited = new Promise((resolve) => (this.exit = resolve))
    const out = args.at(-1)!
    this.stdin.resume()
    this.stdin.on('end', () => {
      if (args.includes('segment')) {
        writeFileSync(out.replace('%d', '0'), 'raw')
        this.stdout.write(`${out.replace('%d', '0')},0.000000,20.000000\n`)
      } else writeFileSync(out, 'joined')
      setImmediate(() => this.exit(0))
    })
    FakeFfmpeg.all.push(this)
  }
  kill(): void {
    this.exit(null)
  }
}

export const flush = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve))
}

export function slotHarness(options: Partial<SlotOptions> = {}) {
  const clock = new FakeClock(1_700_000_000_000)
  const sent: { frame: NumberedFrame; data?: Buffer }[] = []
  const joins: FakeJoin[] = []
  const recordings: FakeRecording[] = []
  const uploads: FakeUpload[] = []
  const closed: string[] = []
  const events: string[] = []
  let sweeps = 0
  let encodeFails = false
  const media: OpenMedia = async (attemptId) => ({
    dir: `/tmp/meeting-runner/${attemptId.slice(0, 8)}`,
    env: { PULSE_SERVER: 'unix:/tmp/meeting-runner/x/pulse/native', PULSE_SINK: `meeting_${attemptId.slice(0, 8)}` },
    recording: (hooks) => {
      const recording = new FakeRecording(hooks)
      recordings.push(recording)
      return recording
    },
    encode: async (pcm) => {
      if (encodeFails) throw new Error('opusenc failed')
      return Buffer.from(`ogg:${pcm.length}`)
    },
    close: async () => {
      closed.push(attemptId)
      events.push('media-closed')
    }
  })
  const slot = new SlotRunner({
    send: (frame, data) => {
      sent.push({ frame, ...(data ? { data } : {}) })
      events.push(frame.type === 'slot/state' ? `state:${frame.state}` : frame.type)
    },
    join: (joinOptions) => {
      const join = new FakeJoin(joinOptions)
      joins.push(join)
      return join
    },
    media,
    upload: () => {
      const upload = new FakeUpload()
      const finish = upload.finish.bind(upload)
      upload.finish = () => {
        events.push('upload-finished')
        return finish()
      }
      uploads.push(upload)
      return upload
    },
    uploadVideo: async () => true,
    sweep: () => void sweeps++,
    clock,
    chromeArgs: ['--no-sandbox'],
    ...options
  })
  const frames = (type?: string) => sent.map((s) => s.frame).filter((f) => !type || f.type === type)
  const states = () =>
    frames('slot/state').map((f) => {
      const s = f as Extract<NumberedFrame, { type: 'slot/state' }>
      return s.reason ? `${s.state}:${s.reason}` : s.state
    })
  // Advances the fake clock in steps, letting the slot's awaits run between them.
  const advance = async (ms: number, step = 1000) => {
    for (let done = 0; done < ms; done += step) {
      clock.advance(Math.min(step, ms - done))
      await flush()
    }
  }
  return {
    slot,
    clock,
    sent,
    joins,
    recordings,
    uploads,
    closed,
    events,
    sweeps: () => sweeps,
    frames,
    states,
    advance,
    failEncodes: () => void (encodeFails = true)
  }
}
