// One browser slot (google-meeting-service.md §5.1, §5.5, §7, §12.3–§12.7): runs one attempt at a time, records it, applies the leave rules, and reports.
import { systemClock, type Clock, type TimerHandle } from '@agentconnect.md/connection'
import type { AttemptReason, AttemptState, AttemptStep, SlotStart } from '@agentconnect.md/protocol'
import type { AudioChunk } from '../audio.js'
import type { CaptionBatch } from '../captions.js'
import { MeetingChatError, type JoinMeetingOptions, type MeetingJoin } from '../join.js'
import { LeaveRules } from '../leave.js'
import { REMOVED } from '../meet-ui.js'
import type { JoinFailureReason, JoinStatus } from '../status.js'
import type { NumberedFrame, SlotCommand } from './link.js'
import { CAPTION_WAIT_MS, CaptionNames } from './names.js'
import type { OpenMedia, Recording, SlotMedia } from './media.js'
import type { FileUpload } from './upload.js'

/** The name a guest join would show; a signed-in join shows the account's and ignores it. */
export const NOTETAKER_NAME = 'AgentConnect Notetaker'
/** How often the participant panel and the level are read in the call (§7.4). */
export const OBSERVE_MS = 10_000
/** How often the leave rules are checked, apart from the page read, so silence and the cap hold even when the page stalls. */
export const RULES_MS = 5000
/** How long an ordinary end waits for its file to be stored before it reports; the upload goes on afterwards. */
export const FINISH_WAIT_MS = 10 * 60_000

/** How often utterances waiting for their caption names are looked at. */
export const NAME_CHECK_MS = 500

/** How long a second sign-in waits for the service's ticket before going on without one. */
export const REAUTH_TICKET_WAIT_MS = 15_000

/** What a join library failure becomes on the wire; `crash` asks the service to rejoin in place (§5.5). */
export const JOIN_FAILURE_REASONS: Record<JoinFailureReason, AttemptReason | 'crash'> = {
  sign_in_failed: 'sign_in_failed',
  idp_unreachable: 'idp_unreachable',
  refused: 'refused',
  // A signed-in join is never offered the guest path, so a meeting closed to guests reads as a refusal.
  no_guests: 'refused',
  denied: 'denied',
  admit_timeout: 'waiting_timeout',
  invalid_meeting: 'meeting_not_found',
  browser_lost: 'crash',
  // No browser or display in the image: nothing a rejoin would fix.
  unsupported: 'browser_crashed',
  // A page that never offered a way in, or a sign-in page that did not load.
  internal: 'join_timeout',
  // A daemon's or a Computer's reasons; the runner's join never produces them.
  computer_unavailable: 'browser_crashed',
  computer_stopped: 'browser_crashed',
  daemon_stopped: 'browser_crashed',
  no_credential: 'browser_crashed',
  transcription_failed: 'browser_crashed'
}

/** The part of a file upload the slot drives. */
export type Upload = Pick<FileUpload, 'write' | 'finish'>

const CHAT_CODES = { chat_disabled: 'chat_disabled', not_in_call: 'not_in_call', chat_failed: 'failed' } as const

export interface SlotOptions {
  send: (frame: NumberedFrame, data?: Buffer) => void
  join: (options: JoinMeetingOptions) => MeetingJoin
  media: OpenMedia
  upload: (attemptId: string) => Upload
  // Deletes what the browser left in the slot's temporary directories.
  sweep: () => void
  clock?: Clock
  chromeArgs?: readonly string[]
  observeMs?: number
  finishWaitMs?: number
  log?: (event: string, fields?: Record<string, unknown>) => void
}

interface Attempt {
  id: string
  start: SlotStart
  state: AttemptState
  step?: AttemptStep
  join?: MeetingJoin
  media?: SlotMedia
  recording?: Recording
  recordingStartedAt?: number
  // When the start arrived: the service's clock offset is the meeting's time at that moment.
  receivedAt: number
  upload?: Upload
  rules?: LeaveRules
  leave?: AttemptReason
  crash?: 'browser' | 'recorder'
  // The join is over: a late leave or crash no longer changes what is reported.
  done?: boolean
  joinTimer?: TimerHandle
  observeTimer?: TimerHandle
  rulesTimer?: TimerHandle
  // A reauth waiting for the service's answer.
  ticket?: (ticket: string | undefined) => void
  // With utterances: the caption speakers, and the utterances waiting for them in order (§7.2).
  names?: CaptionNames
  waiting: { chunk: AudioChunk; cutAt: number }[]
  nameTimer?: TimerHandle
}

export class SlotRunner {
  private current: Attempt | undefined
  private queued: SlotStart | undefined
  private last: { attemptId: string; state: AttemptState } | undefined
  private readonly seen: string[] = []
  private readonly chats: string[] = []
  private stopping = false
  private running: Promise<void> = Promise.resolve()
  private readonly clock: Clock

  constructor(private readonly options: SlotOptions) {
    this.clock = options.clock ?? systemClock
  }

  /** The attempt the hello names: the one running, else the last until another starts, so its final frame is never read as a crash (§5.4). */
  attempt(): { attemptId: string; state: AttemptState } | undefined {
    const current = this.current
    return current ? { attemptId: current.id, state: current.state } : this.last
  }

  heartbeat(): { attemptId?: string; state: AttemptState | 'idle' } {
    const current = this.current
    return current ? { attemptId: current.id, state: current.state } : { state: 'idle' }
  }

  /** Resolves once the slot is idle. */
  idle(): Promise<void> {
    return this.running
  }

  handle(command: SlotCommand): void {
    switch (command.type) {
      case 'slot/start':
        this.started(command)
        return
      case 'slot/leave':
        this.leaveCommand(command.attemptId, command.reason)
        return
      case 'slot/chat':
        // The service re-sends pending work on a new socket; a line is posted once, and its result is already queued.
        if (this.chats.includes(command.chatId)) return
        this.chats.push(command.chatId)
        if (this.chats.length > 64) this.chats.shift()
        void this.chat(command.attemptId, command.chatId, command.text)
        return
      case 'slot/ticket':
        if (this.current?.id === command.attemptId) this.current.ticket?.(command.ticket)
        return
      case 'runner/drain':
        // The service stops placing on a draining pod; a start it still sends, such as a rejoin in place, is run.
        this.log('drain')
        return
    }
  }

  /** Leaves the call on shutdown without a final report: the service reads the pod's loss from the cluster (§5.3). */
  async shutdown(): Promise<void> {
    this.stopping = true
    this.queued = undefined
    const current = this.current
    if (current) {
      current.leave ??= 'pod_lost'
      void current.join?.leave()
    }
    await this.running
  }

  private started(start: SlotStart): void {
    if (this.stopping) return
    if (this.current?.id === start.attemptId || this.queued?.attemptId === start.attemptId) return
    if (this.seen.includes(start.attemptId)) {
      this.log('start-repeated', { attempt: start.attemptId })
      return
    }
    this.seen.push(start.attemptId)
    if (this.seen.length > 32) this.seen.shift()
    if (this.current) {
      if (this.queued) this.log('start-replaced', { attempt: this.queued.attemptId })
      this.queued = start
      return
    }
    this.run(start)
  }

  private run(start: SlotStart): void {
    const attempt: Attempt = {
      id: start.attemptId,
      start,
      state: 'assigned',
      receivedAt: this.clock.now(),
      waiting: [],
      // Utterances are named from the captions; a service that still asks for fixed chunks gets them unnamed.
      ...(start.limits.utteranceSilenceMs ? { names: new CaptionNames() } : {})
    }
    this.current = attempt
    this.running = this.attemptRun(attempt)
      .catch((error: unknown) => this.log('attempt-error', { attempt: attempt.id, error: message(error) }))
      .finally(() => {
        this.current = undefined
        const next = this.queued
        this.queued = undefined
        if (next && !this.stopping) this.run(next)
      })
  }

  private leaveCommand(attemptId: string, reason: AttemptReason): void {
    if (this.queued?.attemptId === attemptId) {
      // Never started: its end is reported at once.
      this.queued = undefined
      this.options.send({ type: 'slot/state', attemptId, state: 'ended', reason, at: this.clock.now() })
      return
    }
    const current = this.current
    if (current?.id !== attemptId) return
    this.leave(current, reason)
  }

  private leave(attempt: Attempt, reason: AttemptReason): void {
    if (attempt.leave || attempt.crash || attempt.done) return
    attempt.leave = reason
    this.log('leaving', { attempt: attempt.id, reason })
    void attempt.join?.leave()
  }

  private async chat(attemptId: string, chatId: string, text: string): Promise<void> {
    const current = this.current
    const result = (ok: boolean, code?: 'chat_disabled' | 'not_in_call' | 'failed') =>
      this.options.send({
        type: 'slot/chat/result',
        attemptId,
        chatId,
        ok,
        ...(code ? { code } : {})
      })
    if (current?.id !== attemptId || current.state !== 'in_call' || !current.join || current.leave) {
      result(false, 'not_in_call')
      return
    }
    try {
      await current.join.sendChat(text)
      result(true)
    } catch (error) {
      result(false, error instanceof MeetingChatError ? CHAT_CODES[error.code] : 'failed')
    }
  }

  private report(attempt: Attempt, state: AttemptState, reason?: AttemptReason, step?: AttemptStep): void {
    attempt.state = state
    attempt.step = step
    this.options.send({
      type: 'slot/state',
      attemptId: attempt.id,
      state,
      ...(step ? { step } : {}),
      ...(reason ? { reason } : {}),
      at: this.clock.now()
    })
  }

  private async attemptRun(attempt: Attempt): Promise<void> {
    const { start } = attempt
    const limits = start.limits
    this.log('start', { attempt: attempt.id, part: start.part, anonymous: !start.account })
    // An anonymous start has no account, so the bot joins as a guest without signing in (§9.4).
    const signIn =
      start.account && start.idpUrl && start.ticket && start.idpSpki
        ? {
            email: start.account.email,
            idpUrl: start.idpUrl,
            ticket: start.ticket,
            idpSpki: start.idpSpki,
            timeoutMs: limits.signInTimeoutMs,
            nextTicket: () => this.nextTicket(attempt)
          }
        : undefined
    this.report(attempt, signIn ? 'signing_in' : 'joining', undefined, 'browser')
    try {
      attempt.media = await this.options.media(attempt.id)
    } catch (error) {
      this.log('media-failed', { attempt: attempt.id, error: message(error) })
      attempt.crash = 'recorder'
    }
    let status: JoinStatus | undefined
    if (attempt.media && !attempt.leave) {
      attempt.joinTimer = this.clock.setTimeout(() => {
        if (attempt.state === 'signing_in' || attempt.state === 'joining') this.leave(attempt, 'join_timeout')
      }, limits.joinTimeoutMs)
      const join = this.options.join({
        code: start.meetingUrl,
        displayName: NOTETAKER_NAME,
        ...(signIn ? { signIn } : { attempts: 1 }),
        devtools: 'pipe',
        size: limits.display,
        env: attempt.media.env,
        chromeArgs: this.options.chromeArgs ?? [],
        admitTimeoutMs: limits.waitingTimeoutMs,
        onSignedIn: () => {
          if (attempt.state === 'signing_in') this.report(attempt, 'joining', undefined, 'opening')
        },
        onStep: (step) => this.stepped(attempt, step),
        onStatus: (next) => this.moved(attempt, next),
        ...(attempt.names
          ? {
              onCaptions: (batch: CaptionBatch) => {
                attempt.names?.add(batch)
                this.release(attempt, false)
              },
              captionSilenceLeave: false
            }
          : {}),
        log: (event, fields) => this.log(`join-${event}`, { attempt: attempt.id, ...fields })
      })
      attempt.join = join
      status = await join.ended.catch((error: unknown) => {
        // The join's promise never rejects; were it to, the browser is treated as lost.
        this.log('join-error', { attempt: attempt.id, error: message(error) })
        return undefined
      })
    }
    await this.finish(attempt, status)
  }

  /** Asks the service for one more ticket for this attempt; undefined when it refuses or does not answer in time. */
  private nextTicket(attempt: Attempt): Promise<string | undefined> {
    return new Promise((resolve) => {
      const timer = this.clock.setTimeout(() => answer(undefined), REAUTH_TICKET_WAIT_MS)
      const answer = (ticket: string | undefined) => {
        if (attempt.ticket !== answer) return
        attempt.ticket = undefined
        this.clock.clearTimeout(timer)
        resolve(ticket)
      }
      attempt.ticket = answer
      this.options.send({ type: 'slot/reauth', attemptId: attempt.id, at: this.clock.now() })
    })
  }

  // A finer step within signing in or joining, reported once each; a state change clears it.
  private stepped(attempt: Attempt, step: AttemptStep): void {
    if (attempt.done || attempt.step === step) return
    if (step === 'sign_in' ? attempt.state !== 'signing_in' : attempt.state !== 'joining') return
    this.report(attempt, attempt.state, undefined, step)
  }

  private moved(attempt: Attempt, status: JoinStatus): void {
    // Google turned the knock into a sign-in: no waiting room until one shows again.
    if (status.state === 'joining' && attempt.state === 'waiting') {
      this.report(attempt, 'joining')
      return
    }
    if (status.state === 'waiting' && attempt.state !== 'waiting') {
      this.stopJoinTimer(attempt)
      this.report(attempt, 'waiting')
    } else if (status.state === 'in_call' && attempt.state !== 'in_call') {
      this.stopJoinTimer(attempt)
      this.report(attempt, 'in_call')
      try {
        this.record(attempt)
      } catch (error) {
        this.log('recording-failed', { attempt: attempt.id, error: message(error) })
        attempt.crash = 'recorder'
        void attempt.join?.leave()
      }
    }
  }

  private stopJoinTimer(attempt: Attempt): void {
    if (attempt.joinTimer !== undefined) this.clock.clearTimeout(attempt.joinTimer)
    attempt.joinTimer = undefined
  }

  // From admission: record the sink, read the panel and the level, and apply the leave rules (§7.1, §7.4).
  private record(attempt: Attempt): void {
    const { limits } = attempt.start
    const startedAt = this.clock.now()
    // A meeting admitted before keeps its first admission for the duration cap; a rejoin's time away counts (§5.5).
    const offset = attempt.start.clockOffsetMs
    attempt.rules = new LeaveRules(startedAt, limits, offset > 0 ? attempt.receivedAt - offset : startedAt)
    attempt.recordingStartedAt = startedAt
    attempt.upload = this.options.upload(attempt.id)
    const recording = attempt.media!.recording({
      chunkMs: limits.chunkMs,
      ...(limits.utteranceSilenceMs && limits.utteranceMaxMs
        ? {
            utterances: {
              silenceMs: limits.utteranceSilenceMs,
              maxMs: limits.utteranceMaxMs,
              thresholdDb: limits.silenceThresholdDb
            }
          }
        : {}),
      onChunk: (chunk) => this.chunk(attempt, chunk),
      onFile: (data) => attempt.upload?.write(data),
      onLevel: (at, db) => attempt.rules?.level(at, db),
      onCrash: (detail) => {
        if (attempt.leave || attempt.crash || attempt.done) return
        this.log('recorder-crashed', { attempt: attempt.id, detail })
        attempt.crash = 'recorder'
        void attempt.join?.leave()
      }
    })
    attempt.recording = recording
    recording.start()
    // The joining line goes out with the first recorded audio, once per meeting; the bot stays if it cannot be posted (§21 decision 3).
    if (offset === 0 && attempt.start.notice)
      attempt.join?.sendChat(attempt.start.notice).then(
        () => this.log('notice-posted', { attempt: attempt.id }),
        (error: unknown) => this.log('notice-failed', { attempt: attempt.id, error: message(error) })
      )
    this.observeLater(attempt)
    this.checkLater(attempt)
  }

  private checkLater(attempt: Attempt): void {
    attempt.rulesTimer = this.clock.setTimeout(() => {
      attempt.rulesTimer = undefined
      if (this.current !== attempt || attempt.leave || attempt.crash || attempt.done) return
      if (this.applyRules(attempt, false)) return
      this.checkLater(attempt)
    }, RULES_MS)
  }

  // Leaves when a rule says so; true when it did. `alone` waits for a fresh panel read, so a stale count never ends a call.
  private applyRules(attempt: Attempt, alone: boolean): boolean {
    const why = attempt.rules?.check(this.clock.now(), alone)
    if (why) this.leave(attempt, why)
    return !!why
  }

  private chunk(attempt: Attempt, chunk: AudioChunk): void {
    if (chunk.data.length === 0) return
    if (!attempt.names) return this.sendAudio(attempt, chunk, undefined)
    attempt.waiting.push({ chunk, cutAt: this.clock.now() })
    this.release(attempt, false)
  }

  // Sends the waiting utterances, in order, once their captions have settled or the wait is over; `all` sends the rest at once.
  private release(attempt: Attempt, all: boolean): void {
    const names = attempt.names
    if (!names) return
    for (let head = attempt.waiting[0]; head; head = attempt.waiting[0]) {
      const end = head.chunk.startedAt + head.chunk.durationMs
      if (!all && !names.settledThrough(end) && this.clock.now() - head.cutAt < CAPTION_WAIT_MS) break
      attempt.waiting.shift()
      this.sendAudio(attempt, head.chunk, names.name(head.chunk.startedAt, end))
    }
    if (attempt.nameTimer !== undefined || !attempt.waiting.length || all) return
    attempt.nameTimer = this.clock.setTimeout(() => {
      attempt.nameTimer = undefined
      this.release(attempt, false)
    }, NAME_CHECK_MS)
  }

  private sendAudio(attempt: Attempt, chunk: AudioChunk, speaker: string | undefined): void {
    const startMs = Math.max(0, Math.round(chunk.startedAt - (attempt.recordingStartedAt ?? chunk.startedAt)))
    this.options.send(
      {
        type: 'slot/audio',
        attemptId: attempt.id,
        // Counts from 1; a chunk lost to an encode failure or a capture break is a gap in seq.
        seq: chunk.seq,
        startMs,
        durationMs: chunk.durationMs,
        bytes: chunk.data.length,
        source: 'mixed',
        ...(speaker ? { speaker: { name: speaker, by: 'captions' as const } } : {})
      },
      chunk.data
    )
  }

  private observeLater(attempt: Attempt): void {
    attempt.observeTimer = this.clock.setTimeout(() => void this.observe(attempt), this.options.observeMs ?? OBSERVE_MS)
  }

  private async observe(attempt: Attempt): Promise<void> {
    attempt.observeTimer = undefined
    if (this.current !== attempt || attempt.state !== 'in_call' || attempt.leave || attempt.crash) return
    const read = await attempt.join!.participants()
    const title = await attempt.join!.title().catch(() => undefined)
    if (this.current !== attempt || attempt.leave || attempt.crash) return
    const at = this.clock.now()
    const levelDb = attempt.recording?.level() ?? -100
    attempt.rules!.observe(at, read.count)
    this.options.send({
      type: 'slot/observation',
      attemptId: attempt.id,
      at,
      count: read.count,
      participants: read.names,
      levelDb,
      ...(title ? { title } : {})
    })
    if (this.applyRules(attempt, true)) return
    this.observeLater(attempt)
  }

  // Ends an attempt: recorder stopped, file stored, the end reported, then everything it made deleted (§12.5, §12.7).
  private async finish(attempt: Attempt, status: JoinStatus | undefined): Promise<void> {
    attempt.done = true
    this.stopJoinTimer(attempt)
    if (attempt.observeTimer !== undefined) this.clock.clearTimeout(attempt.observeTimer)
    if (attempt.rulesTimer !== undefined) this.clock.clearTimeout(attempt.rulesTimer)
    await attempt.recording
      ?.stop()
      .catch((error: unknown) => this.log('recording-stop-failed', { error: message(error) }))
    if (attempt.nameTimer !== undefined) this.clock.clearTimeout(attempt.nameTimer)
    attempt.nameTimer = undefined
    this.release(attempt, true)
    const outcome = this.outcome(attempt, status)
    const upload = attempt.upload
    if (outcome.crash) {
      // The rejoin is not held up by the upload, which goes on in the background.
      this.options.send({ type: 'slot/crashed', attemptId: attempt.id, what: outcome.crash, at: this.clock.now() })
      attempt.state = 'failed'
      void upload?.finish()
    } else if (outcome.state) {
      if (upload) await this.waitFor(upload.finish(), this.options.finishWaitMs ?? FINISH_WAIT_MS)
      this.report(attempt, outcome.state, outcome.reason)
    } else if (upload) {
      // Shutting down: what fits in the grace period is stored.
      await this.waitFor(upload.finish(), 20_000)
    }
    this.log('ended', { attempt: attempt.id, ...outcome })
    await attempt.media?.close().catch((error: unknown) => this.log('media-close-failed', { error: message(error) }))
    try {
      this.options.sweep()
    } catch (error) {
      this.log('sweep-failed', { error: message(error) })
    }
    this.last = { attemptId: attempt.id, state: attempt.state }
  }

  private outcome(
    attempt: Attempt,
    status: JoinStatus | undefined
  ): { crash?: 'browser' | 'recorder'; state?: 'ended' | 'failed'; reason?: AttemptReason } {
    if (attempt.crash) return { crash: attempt.crash }
    if (this.stopping && attempt.leave === 'pod_lost') return {}
    if (attempt.leave === 'join_timeout') return { state: 'failed', reason: 'join_timeout' }
    if (attempt.leave) return { state: 'ended', reason: attempt.leave }
    if (!status) return { crash: 'browser' }
    if (status.state === 'ended')
      return { state: 'ended', reason: REMOVED.test(status.detail ?? '') ? 'removed' : 'meeting_ended' }
    const mapped = JOIN_FAILURE_REASONS[status.reason ?? 'internal']
    return mapped === 'crash' ? { crash: 'browser' } : { state: 'failed', reason: mapped }
  }

  private async waitFor(work: Promise<unknown>, ms: number): Promise<void> {
    let timer: TimerHandle | undefined
    await Promise.race([work, new Promise<void>((resolve) => (timer = this.clock.setTimeout(resolve, ms)))])
    if (timer !== undefined) this.clock.clearTimeout(timer)
  }

  private log(event: string, fields: Record<string, unknown> = {}): void {
    try {
      this.options.log?.(event, fields)
    } catch {
      // Logging never breaks the slot.
    }
  }
}

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error))
