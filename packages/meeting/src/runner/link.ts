// The runner's link to meeting-api (google-meeting-service.md §9.4): hello, numbered frames kept until acknowledged, and redials by close code.
import {
  Backoff,
  ClientTransport,
  systemClock,
  type Clock,
  type TimerHandle,
  type Transport
} from '@agentconnect.md/connection'
import {
  RUNNER_CLOSE_NOT_CLAIMED,
  RUNNER_CLOSE_REPLAY,
  RUNNER_CLOSE_UNAUTHORIZED,
  ServiceToRunner,
  type AttemptState,
  type RunnerToService
} from '@agentconnect.md/protocol'

type Without<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never

/** A frame the service acknowledges by `n`; the link numbers it. */
export type NumberedFrame = Without<Extract<RunnerToService, { n: number }>, 'n'>
export type HelloFields = Without<Extract<RunnerToService, { type: 'runner/hello' }>, 'type'>
export type HeartbeatFields = { attemptId?: string; state: AttemptState | 'idle' }
/** What the service asks of the slot; acknowledgements stay in the link. */
export type SlotCommand = Exclude<ServiceToRunner, { type: 'runner/ack' }>

export const RUNNER_SUBPROTOCOL = 'agentconnect.meeting-runner.v1'
/** A warm pod's runner dials again this often until its pod is claimed. */
export const NOT_CLAIMED_RETRY_MS = 3000
/** Audio kept while the service is away; older audio keeps only its times and speaker, state frames always stay. */
export const MAX_HELD_AUDIO_MS = 10 * 60_000
/** A hello the service has not acknowledged by then is dialled again. */
export const HELLO_TIMEOUT_MS = 30_000

export type Dial = (url: string, headers: Record<string, string>) => Promise<Transport>

export const dialRunner: Dial = (url, headers) =>
  ClientTransport.dial(url, {
    subprotocol: RUNNER_SUBPROTOCOL,
    path: new URL(url).pathname,
    headers,
    // Inbound frames are small; outbound audio is bounded by the protocol.
    maxPayload: 1024 * 1024
  })

export interface LinkOptions {
  url: string
  token: () => string
  hello: () => HelloFields
  heartbeat: () => HeartbeatFields
  heartbeatMs: number
  onCommand: (command: SlotCommand) => void
  // The service refused the token: the process exits.
  onUnauthorized: () => void
  dial?: Dial
  clock?: Clock
  backoff?: Backoff
  notClaimedRetryMs?: number
  maxAudioMs?: number
  helloTimeoutMs?: number
  log?: (event: string, fields?: Record<string, unknown>) => void
}

interface Entry {
  frame: NumberedFrame
  data?: Buffer
  n?: number
}

export class RunnerLink {
  private readonly pending: Entry[] = []
  // The last acknowledgement the service named; unknown until the first hello is answered.
  private acked: number | undefined
  private next = 0
  private transport: Transport | undefined
  private ready = false
  private stopped = true
  private timer: TimerHandle | undefined
  private beat: TimerHandle | undefined
  private helloTimer: TimerHandle | undefined
  private readonly clock: Clock
  private readonly backoff: Backoff

  constructor(private readonly options: LinkOptions) {
    this.clock = options.clock ?? systemClock
    this.backoff = options.backoff ?? new Backoff({ baseMs: 1000, capMs: 30_000 })
  }

  /** Whether the service has answered this connection's hello. */
  get connected(): boolean {
    return this.ready
  }

  /** Frames not yet acknowledged, oldest first, with the numbers they would carry now. */
  held(): { frame: NumberedFrame; n: number | undefined; bytes?: number }[] {
    return this.pending.map((entry) => ({
      frame: entry.frame,
      n: entry.n,
      ...(entry.data ? { bytes: entry.data.length } : {})
    }))
  }

  start(): void {
    if (!this.stopped) return
    this.stopped = false
    void this.connect()
  }

  /** Closes the link for good; frames not yet acknowledged are dropped with the process. */
  stop(): void {
    this.stopped = true
    this.clear()
    if (this.timer !== undefined) this.clock.clearTimeout(this.timer)
    this.timer = undefined
    const transport = this.transport
    this.transport = undefined
    transport?.close(1000, 'runner stopping')
  }

  /** Queues a numbered frame, with an audio chunk's bytes after it, and sends it now when connected. */
  send(frame: NumberedFrame, data?: Buffer): void {
    const entry: Entry = { frame, ...(data ? { data } : {}), ...(this.acked !== undefined ? { n: ++this.next } : {}) }
    this.pending.push(entry)
    if (frame.type === 'slot/audio') this.capAudio()
    if (this.ready && this.pending.includes(entry)) this.transmit(entry)
  }

  private async connect(): Promise<void> {
    this.timer = undefined
    if (this.stopped) return
    let transport: Transport
    try {
      const token = this.options.token()
      transport = await (this.options.dial ?? dialRunner)(this.options.url, { authorization: `Bearer ${token}` })
    } catch (error) {
      this.log('dial-failed', { error: message(error) })
      this.retry(this.backoff.next())
      return
    }
    if (this.stopped) {
      transport.close(1000, 'runner stopping')
      return
    }
    this.transport = transport
    this.ready = false
    transport.onMessage((text) => this.receive(transport, text))
    transport.onClose((code, reason) => this.closed(transport, code, reason))
    transport.send(JSON.stringify({ type: 'runner/hello', ...this.options.hello() }))
    this.helloTimer = this.clock.setTimeout(() => {
      if (this.transport !== transport || this.ready) return
      this.log('hello-timeout')
      transport.close(4000, 'no acknowledgement')
    }, this.options.helloTimeoutMs ?? HELLO_TIMEOUT_MS)
  }

  private receive(transport: Transport, text: string): void {
    if (this.transport !== transport) return
    let frame: ServiceToRunner
    try {
      frame = ServiceToRunner.parse(JSON.parse(text))
    } catch {
      this.log('frame-invalid')
      return
    }
    if (frame.type !== 'runner/ack') {
      this.options.onCommand(frame)
      return
    }
    if (this.ready) {
      this.acknowledge(frame.n)
      return
    }
    // The hello's answer: frames it covers are stored, the rest follow it in order.
    this.ready = true
    if (this.helloTimer !== undefined) this.clock.clearTimeout(this.helloTimer)
    this.backoff.reset()
    this.renumber(frame.n)
    this.log('linked', { ack: frame.n, resend: this.pending.length })
    for (const entry of [...this.pending]) this.transmit(entry)
    this.heartbeat()
  }

  private renumber(ack: number): void {
    if (this.acked !== undefined) this.acknowledge(ack)
    this.acked = ack
    this.next = ack
    for (const entry of this.pending) entry.n = ++this.next
  }

  private acknowledge(n: number): void {
    this.acked = Math.max(this.acked ?? 0, n)
    let covered = 0
    while (covered < this.pending.length && (this.pending[covered]!.n ?? Infinity) <= n) covered++
    this.pending.splice(0, covered)
  }

  private transmit(entry: Entry): void {
    const transport = this.transport
    if (!transport || entry.n === undefined) return
    transport.send(JSON.stringify({ ...entry.frame, n: entry.n }))
    // The bytes follow their header with nothing between, which a synchronous pair of sends guarantees.
    if (entry.data) transport.sendBinary?.(entry.data)
  }

  private heartbeat(): void {
    if (!this.ready || !this.transport) return
    this.transport.send(JSON.stringify({ type: 'runner/heartbeat', ...this.options.heartbeat() }))
    this.beat = this.clock.setTimeout(() => this.heartbeat(), this.options.heartbeatMs)
  }

  private closed(transport: Transport, code: number, reason: string): void {
    if (this.transport !== transport) return
    this.transport = undefined
    this.ready = false
    this.clear()
    if (this.stopped) return
    this.log('closed', { code, reason })
    if (code === RUNNER_CLOSE_UNAUTHORIZED) {
      this.stopped = true
      this.options.onUnauthorized()
      return
    }
    if (code === RUNNER_CLOSE_NOT_CLAIMED) {
      this.retry(this.options.notClaimedRetryMs ?? NOT_CLAIMED_RETRY_MS)
      return
    }
    // A replay (4422) keeps every unacknowledged frame and backs off like any other close, so a frame that keeps failing never spins.
    if (code === RUNNER_CLOSE_REPLAY) this.log('replay', { from: (this.acked ?? 0) + 1 })
    this.retry(this.backoff.next())
  }

  private retry(ms: number): void {
    if (this.stopped || this.timer !== undefined) return
    this.timer = this.clock.setTimeout(() => void this.connect(), ms)
  }

  private clear(): void {
    if (this.beat !== undefined) this.clock.clearTimeout(this.beat)
    if (this.helloTimer !== undefined) this.clock.clearTimeout(this.helloTimer)
    this.beat = undefined
    this.helloTimer = undefined
  }

  // Turns the oldest audio into slot/missed, its times and speaker without its bytes, until what is held fits; other frames stay (§5.4).
  private capAudio(): void {
    const max = this.options.maxAudioMs ?? MAX_HELD_AUDIO_MS
    let held = 0
    for (const entry of this.pending) if (entry.frame.type === 'slot/audio') held += entry.frame.durationMs
    let dropped = 0
    for (const entry of this.pending) {
      if (held <= max) break
      if (entry.frame.type !== 'slot/audio') continue
      const { type: _type, bytes: _bytes, source, ...rest } = entry.frame
      entry.frame = { type: 'slot/missed', ...rest, source: source ?? 'mixed' }
      delete entry.data
      held -= rest.durationMs
      dropped++
    }
    if (dropped) this.log('audio-dropped', { chunks: dropped })
  }

  private log(event: string, fields: Record<string, unknown> = {}): void {
    try {
      this.options.log?.(event, fields)
    } catch {
      // Logging never breaks the link.
    }
  }
}

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error))
