// One browser slot (google-meeting-service.md §5.1, §5.5, §7, §12.3–§12.7): runs one attempt at a time, records it, applies the leave rules, and reports.
import { join } from 'node:path'
import { systemClock, type Clock, type TimerHandle } from '@agentconnect.md/connection'
import {
  CHAT_MESSAGE_MAX,
  type AttemptReason,
  type AttemptState,
  type AttemptStep,
  type AudioSpeaker,
  type SlotStart
} from '@agentconnect.md/protocol'
import type { AudioChunk, Span } from '../audio.js'
import type { CaptionBatch } from '../captions.js'
import type { SeenCommand } from '../chat-watch.js'
import { MeetingChatError, type JoinMeetingOptions, type MeetingJoin, type PageScript } from '../join.js'
import { LeaveRules } from '../leave.js'
import { REMOVED } from '../meet-ui.js'
import type { JoinFailureReason, JoinStatus } from '../status.js'
import { LateNotice } from './late-notice.js'
import type { NumberedFrame, SlotCommand } from './link.js'
import { LoadMeter } from './load.js'
import { CAPTION_WAIT_MS, CaptionNames } from './names.js'
import type { OpenMedia, Recording, SlotMedia } from './media.js'
import { Screens, type ScreensOptions } from './screens.js'
import { Switches } from './switches.js'
import { drainExpression, drainName, speakerScript } from '../speaker-script.js'
import { SpeakerAudio, type CallChat, type SpeakerUtterance } from './speakers.js'
import type { FileUpload, VideoPart } from './upload.js'
import type { FileHandle } from 'node:fs/promises'

/** The name a guest join would show; a signed-in join shows the account's and ignores it. */
export const NOTETAKER_NAME = 'AgentConnect Notetaker'
/** How often the participant panel and the level are read in the call (§7.4). */
export const OBSERVE_MS = 10_000
/** Lines of each kind an attempt logs on marks and on the chat at most. */
const MARKS_LOGGED = 60
/** How often the leave rules are checked, apart from the page read, so silence and the cap hold even when the page stalls. */
export const RULES_MS = 5000
/** How often load is logged in the call: more closely in the first minute, when the page is busiest. */
export const LOAD_MS = 10_000
export const LOAD_FIRST_MS = 5000
export const LOAD_FIRST_FOR_MS = 60_000
/** How long an ordinary end waits for its file to be stored before it reports; the upload goes on afterwards. */
export const FINISH_WAIT_MS = 10 * 60_000

/** How often utterances waiting for their caption names are looked at. */
export const NAME_CHECK_MS = 500
/** How often speaker audio is checked: quiet sources ended, and the fallback test run (§7.2). */
export const SPEAKER_CHECK_MS = 1000
/** The window of the fallback test, and the sound in it above which speaker audio must cover half. */
export const FALLBACK_WINDOW_MS = 30_000
export const FALLBACK_SOUND_MS = 10_000
/** A second the speaker audio counts as covered when it carried this much audible audio: one short word, as speech is full of pauses. */
export const COVERED_MS = 100
/** After a fallback, the window in which speaker audio must cover RESUME_COVERED of the sound, over FALLBACK_SOUND_MS of it, to be used again. */
export const RESUME_WINDOW_MS = 60_000
export const RESUME_COVERED = 0.8
/** The least time a fallback lasts; it doubles with each further one of the attempt. */
export const RESUME_WAIT_MS = 30_000
/** How long after admission the page script must have answered. */
export const SCRIPT_WAIT_MS = 20_000
/** The sink's mixed audio kept while speaker audio is used, for a fallback to start from. */
export const MIXED_HOLD_MS = 60_000

/** How long a second sign-in waits for the service's ticket before going on without one. */
export const REAUTH_TICKET_WAIT_MS = 15_000

/** What a join library failure becomes on the wire; `crash` asks the service to rejoin in place (§5.5). */
export const JOIN_FAILURE_REASONS: Record<JoinFailureReason, AttemptReason | 'crash'> = {
  sign_in_failed: 'sign_in_failed',
  idp_unreachable: 'idp_unreachable',
  account_challenged: 'account_challenged',
  // Kept apart from a failed first sign-in, so neither marks the account unhealthy.
  network_error: 'network_error',
  signed_out: 'signed_out',
  call_lost: 'call_lost',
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
  internal: 'join_timeout'
}

/** The part of a file upload the slot drives. */
export type Upload = Pick<FileUpload, 'write' | 'begin' | 'begun' | 'finish' | 'settled'>

const CHAT_CODES = {
  chat_disabled: 'chat_disabled',
  not_in_call: 'not_in_call',
  chat_failed: 'failed',
  chat_unseen: 'failed'
} as const

export interface SlotOptions {
  send: (frame: NumberedFrame, data?: Buffer) => void
  // Whether the service is there now; what only holds for the moment is not kept for it.
  connected?: () => boolean
  join: (options: JoinMeetingOptions) => MeetingJoin
  media: OpenMedia
  upload: (attemptId: string) => Upload
  // Sends one finished video file, each of its parts only after the audio that waits.
  uploadVideo: (attemptId: string, n: number, file: FileHandle, part: VideoPart, audio: Upload) => Promise<boolean>
  // What the recording of shared screens runs on; tests pass fakes.
  screens?: Pick<ScreensOptions, 'ffmpeg' | 'memory' | 'disk'>
  // Deletes what the browser left in the slot's temporary directories.
  sweep: () => void
  clock?: Clock
  chromeArgs?: readonly string[]
  observeMs?: number
  finishWaitMs?: number
  // The container's cgroup `cpu.stat`.
  cpuStat?: () => string | undefined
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
  // With a joining line and Meet's list: when to post the line again.
  late?: LateNotice
  leave?: AttemptReason
  crash?: 'browser' | 'recorder'
  // The join is over: a late leave or crash no longer changes what is reported.
  done?: boolean
  joinTimer?: TimerHandle
  observeTimer?: TimerHandle
  rulesTimer?: TimerHandle
  loadTimer?: TimerHandle
  // A reauth waiting for the service's answer.
  ticket?: (ticket: string | undefined) => void
  // Ends the wait before a retry's browser starts, when the attempt is asked to leave.
  wake?: () => void
  // With utterances: the caption speakers, and the utterances waiting for audio or names in order (§7.2).
  names?: CaptionNames
  waiting: Waiting[]
  nameTimer?: TimerHandle
  // The seq of the last utterance sent, counted by the slot once it cuts at pauses.
  seq: number
  // With speaker audio: its sources, and what decides between it and the mixed audio.
  speakers?: SpeakerAudio
  // Given a start that may record shared screens: their recorder, switched off at first (§7.6).
  screens?: Screens
  // What turns the recording of audio and of shared screens on and off, and says so in the chat.
  switches?: Switches
  // The sink's level by wall-clock second, from the last switch between speaker and mixed audio on.
  sinkLevels: Map<number, number>
  speakerTimer?: TimerHandle
  // The speaker utterances sent lately, which a fallback leaves out of the mixed audio.
  spokenSpans: Span[]
  encodes: Set<Promise<void>>
  // Since when the mixed audio is sent in place of the speakers'; unset while theirs is.
  fallbackAt?: number
  fallbacks: number
  // Where the last head count came from, logged when it changes.
  countedFrom?: 'list' | 'panel' | 'none'
  // The last line logged of each kind on people's marks and the chat, and how many there were.
  noted: Map<string, { line: string; lines: number }>
  // The chat messages of others already reported, by Meet's ids.
  typed: Set<string>
  // Who was last reported to be in the call, sharing and speaking.
  callNow?: string
}

/** An utterance or chunk waiting to be sent: its audio once encoded, and its name from Meet or, failing that, the captions. */
interface Waiting {
  startedAt: number
  durationMs: number
  source: 'speaker' | 'mixed'
  cutAt: number
  data?: Buffer
  failed?: boolean
  name?: string
}

export class SlotRunner {
  private current: Attempt | undefined
  private queued: SlotStart | undefined
  private last: { attemptId: string; state: AttemptState } | undefined
  private readonly seen: string[] = []
  private readonly chats: string[] = []
  // The switch for audio as the last attempt left it, for a restart of its meeting in place (§7.5).
  private audioWas: { attemptId: string; on: boolean; ons: number } | undefined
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
      case 'slot/screen':
      case 'slot/audio/switch':
        if (this.current?.id === command.attemptId) this.turn(this.current, command)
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
      current.wake?.()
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
      seq: 0,
      sinkLevels: new Map(),
      spokenSpans: [],
      fallbacks: 0,
      encodes: new Set(),
      noted: new Map(),
      typed: new Set(),
      // Utterances are named from the captions; a service that still asks for fixed chunks gets them unnamed.
      ...(start.limits.utteranceSilenceMs ? { names: new CaptionNames() } : {})
    }
    const { utteranceSilenceMs, utteranceMaxMs, silenceThresholdDb } = start.limits
    if (start.limits.speakerAudio && utteranceSilenceMs && utteranceMaxMs)
      attempt.speakers = new SpeakerAudio({
        limits: { silenceMs: utteranceSilenceMs, maxMs: utteranceMaxMs, thresholdDb: silenceThresholdDb },
        onUtterance: (utterance) => this.spoken(attempt, utterance),
        onChat: (sent: CallChat) => {
          attempt.switches?.chat(sent)
          this.typed(attempt, sent)
        },
        log: (event, fields) => this.log(event, { attempt: attempt.id, ...fields })
      })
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
    attempt.wake?.()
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
    current.switches?.posting(text)
    try {
      await current.join.sendChat(text)
      result(true)
    } catch (error) {
      result(false, error instanceof MeetingChatError ? CHAT_CODES[error.code] : 'failed')
    }
  }

  // Reports what somebody else typed, once, in a meeting that keeps its chat (§8.2).
  private typed(attempt: Attempt, sent: CallChat): void {
    const { recordingStartedAt } = attempt
    if (!attempt.start.keepChat || sent.own || recordingStartedAt === undefined || attempt.done) return
    if (!sent.id || !sent.text?.trim()) {
      this.note(attempt, 'chat-unread', { id: !!sent.id, text: !!sent.text })
      return
    }
    if (attempt.typed.has(sent.id)) return
    attempt.typed.add(sent.id)
    const now = this.clock.now()
    this.options.send({
      type: 'slot/chat/message',
      attemptId: attempt.id,
      messageId: sent.id.slice(0, 256),
      ...(sent.sender ? { sender: sent.sender.slice(0, 256) } : {}),
      text: sent.text.slice(0, CHAT_MESSAGE_MAX),
      at: this.startMs(attempt, Math.min(sent.sentAt ?? now, now))
    })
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
    // A retry starts its browser only after the service's wait, so the last try's browser is gone and Google gets a pause (§12.8).
    if (start.waitMs) await this.pause(attempt, start.waitMs)
    if (attempt.leave) return this.finish(attempt, undefined)
    try {
      attempt.media = await this.options.media(attempt.id)
    } catch (error) {
      this.log('media-failed', { attempt: attempt.id, error: message(error) })
      attempt.crash = 'recorder'
    }
    attempt.screens = this.screens(attempt)
    attempt.switches = this.switches(attempt)
    let status: JoinStatus | undefined
    if (attempt.media && !attempt.leave) {
      attempt.joinTimer = this.clock.setTimeout(() => {
        if (attempt.state === 'signing_in' || attempt.state === 'joining') this.leave(attempt, 'join_timeout')
      }, limits.joinTimeoutMs)
      const joined = this.options.join({
        code: start.meetingUrl,
        displayName: NOTETAKER_NAME,
        ...(signIn ? { signIn } : { attempts: 1 }),
        ...(start.clockOffsetMs > 0 ? { rejoin: true } : {}),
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
        ...(attempt.speakers
          ? {
              pageScripts: [this.pageScript(attempt.speakers), ...(attempt.screens ? [attempt.screens.script] : [])],
              soundGone: () => !!attempt.speakers?.running && attempt.speakers.tracks === 0
            }
          : {}),
        onChatCommand: (seen: SeenCommand) => attempt.switches?.shown(seen),
        log: (event, fields) => this.log(`join-${event}`, { attempt: attempt.id, ...fields })
      })
      attempt.join = joined
      status = await joined.ended.catch((error: unknown) => {
        // The join's promise never rejects; were it to, the browser is treated as lost.
        this.log('join-error', { attempt: attempt.id, error: message(error) })
        return undefined
      })
    }
    await this.finish(attempt, status)
  }

  // Shared screens need Meet's own data (§7.6).
  private screens(attempt: Attempt): Screens | undefined {
    const { speakers, media, start } = attempt
    if (!start.screen || !speakers || !media) return undefined
    return new Screens({
      ...this.options.screens,
      dir: join(media.dir, 'screens'),
      clock: this.clock,
      shares: () => speakers.shares(),
      sharing: () => speakers.sharing(this.clock.now()),
      owner: (streamId) => speakers.owner(streamId),
      receivers: () => speakers.receivers,
      resize: async (size) => attempt.join?.resizePage(size),
      upload: async (n, file, part) => {
        const { upload } = attempt
        const stored = !!upload && (await this.options.uploadVideo(attempt.id, n, file, part, upload))
        // The player's clock is the audio file, so a shared screen needs one also when it is silent (§7.5).
        if (stored) upload.begin()
        return stored
      },
      told: (share) => attempt.switches?.screen?.told(share) ?? false,
      announce: async (share) => (await attempt.switches?.screen?.announce(share)) ?? false,
      onFault: (fault) => attempt.switches?.screen?.fault(fault),
      onMissed: () => attempt.switches?.screen?.missed(),
      log: (event, fields) => this.log(event, { attempt: attempt.id, ...fields })
    })
  }

  private switches(attempt: Attempt): Switches {
    const { speakers, screens, start } = attempt
    const was = this.memory(start)
    return new Switches({
      clock: this.clock,
      channel: () => speakers?.channel ?? { messages: 0, chat: 0 },
      log: (event, fields) => this.log(event, { attempt: attempt.id, ...fields }),
      post: async (line, seen) => {
        if (!attempt.join) throw new MeetingChatError('not_in_call', 'not in the call')
        await attempt.join.sendChat(line, { seen })
      },
      audio: {
        ons: Math.max(start.audio.ons, was?.ons ?? 0),
        onTurned: (on, by) => {
          if (on) attempt.upload?.begin()
          this.options.send({
            type: 'slot/audio/switch',
            attemptId: attempt.id,
            on,
            by,
            at: this.startMs(attempt, this.clock.now())
          })
        }
      },
      ...(speakers && screens
        ? {
            screen: {
              screens,
              ons: start.screen?.ons ?? 0,
              // A join that chose something else than audio alone leaves nothing to ask.
              asks: start.record === 'audio' && !start.screen?.asked,
              chatOff: async () => attempt.join?.chatOff(),
              repeat: () => this.postNotice(attempt, true),
              sharing: () => speakers.sharing(this.clock.now()),
              cameAt: (share) => speakers.presenterCameAt(share),
              onTurned: (on, by, reason) =>
                this.options.send({
                  type: 'slot/screen',
                  attemptId: attempt.id,
                  on,
                  by,
                  ...(reason ? { reason } : {})
                }),
              onAsked: () => this.options.send({ type: 'slot/screen/asked', attemptId: attempt.id })
            }
          }
        : {})
    })
  }

  // What this runner knows of the switch for audio from the attempt before this one; a link can be used again for another call, so only its id tells.
  private memory(start: SlotStart) {
    const was = this.audioWas
    return was && was.attemptId === start.audio.after ? was : undefined
  }

  private turn(attempt: Attempt, command: Extract<SlotCommand, { type: 'slot/screen' | 'slot/audio/switch' }>): void {
    const { switches, recordingStartedAt } = attempt
    if (!switches || attempt.state !== 'in_call' || attempt.leave || attempt.done) return
    if (command.spokenAt !== undefined && recordingStartedAt === undefined) return
    const at = command.spokenAt === undefined ? undefined : recordingStartedAt! + command.spokenAt
    if (command.type === 'slot/screen') void switches.command(command.on ? 'start_video' : 'stop_video', command.by, at)
    else if (command.screens && !command.on) void switches.command('stop_all', command.by, at)
    else void switches.command(command.on ? 'start_audio' : 'stop_audio', command.by, at)
  }

  /** Sleeps until the wait is over or the attempt is asked to leave. */
  private pause(attempt: Attempt, ms: number): Promise<void> {
    this.log('retry-wait', { attempt: attempt.id, ms })
    return new Promise((resolve) => {
      const timer = this.clock.setTimeout(() => done(), ms)
      const done = () => {
        attempt.wake = undefined
        this.clock.clearTimeout(timer)
        resolve()
      }
      attempt.wake = done
    })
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
    // The file holds silence while audio is off, and is sent only once something is recorded (§7.5).
    const upload = (attempt.upload = this.options.upload(attempt.id))
    const { screens } = attempt
    const switches = attempt.switches!
    this.beginAudio(attempt, switches)
    screens?.startAudio(startedAt)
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
      ...(attempt.speakers ? { holdMs: MIXED_HOLD_MS } : {}),
      onChunk: (chunk) => this.chunk(attempt, chunk),
      onFile: (data) => {
        upload.write(data)
        screens?.writeAudio(data)
      },
      sound: () => switches.audio.recording,
      onLevel: (at, db) => {
        attempt.rules?.level(at, db)
        // The level block that ends now covers the second before it.
        if (attempt.speakers) attempt.sinkLevels.set(Math.floor(at / 1000) - 1, db)
      },
      onCrash: (detail) => {
        if (attempt.leave || attempt.crash || attempt.done) return
        this.log('recorder-crashed', { attempt: attempt.id, detail })
        attempt.crash = 'recorder'
        void attempt.join?.leave()
      }
    })
    attempt.recording = recording
    recording.start()
    if (attempt.speakers) attempt.late = new LateNotice()
    // The joining line goes out with the first recorded audio, not on a rejoin; the bot stays if it cannot be posted (§21 decision 3).
    if (offset === 0 && switches.screen && attempt.start.record === 'screen')
      void switches.screen.turn(true, 'join', { post: () => this.postNotice(attempt, false) })
    else if (offset === 0) void this.postNotice(attempt, false).catch(() => undefined)
    else {
      attempt.late?.posted(null, startedAt)
      if (attempt.start.screen?.stopped) switches.screen?.fault('restart')
    }
    switches.screen?.start()
    this.observeLater(attempt)
    this.checkLater(attempt)
    if (attempt.speakers) this.checkSpeakers(attempt, startedAt)
    this.logLoad(attempt, new LoadMeter(this.options.cpuStat), startedAt)
  }

  // After a restart in place this runner knows how audio stood; elsewhere it goes on only once its line is seen (§7.5).
  private beginAudio(attempt: Attempt, switches: Switches): void {
    const { start } = attempt
    const was = this.memory(start)
    if (was) this.log('audio-remembered', { attempt: attempt.id, on: was.on })
    if (was?.on ?? start.audio.on) void switches.audio.begin(!was && !!start.audio.tell)
  }

  // Logs what the call costs and how much of its sound the browser played, by a timer of its own, as a busy page holds the others up.
  private logLoad(attempt: Attempt, meter: LoadMeter, admittedAt: number): void {
    const now = this.clock.now()
    const load = meter.read(now, attempt.speakers?.receivers ?? [])
    if (now > admittedAt)
      this.log('load', { attempt: attempt.id, ...load, sharing: attempt.speakers?.sharing(now) ?? null })
    attempt.loadTimer = this.clock.setTimeout(
      () => {
        attempt.loadTimer = undefined
        if (!attempt.done && this.current === attempt) this.logLoad(attempt, meter, admittedAt)
      },
      now - admittedAt < LOAD_FIRST_FOR_MS ? LOAD_FIRST_MS : LOAD_MS
    )
  }

  // Posts the joining line as it stands now, `late` for people who joined after it; a failure is logged, and rejects for the switch.
  private async postNotice(attempt: Attempt, late: boolean): Promise<void> {
    const { start, switches } = attempt
    const audio = !!switches?.audio.wanted
    const screen = !!switches?.screen?.wanted
    const notice = start.notices[audio ? (screen ? 'both' : 'audio') : screen ? 'screen' : 'none']
    if (!attempt.join) throw new MeetingChatError('not_in_call', 'not in the call')
    switches?.posting(notice)
    try {
      // Screens are recorded only after a line that is there to be read (§7.6).
      await attempt.join.sendChat(notice, { seen: screen })
    } catch (error) {
      this.log('notice-failed', { attempt: attempt.id, late, error: message(error) })
      attempt.late?.failed(error instanceof MeetingChatError && error.code === 'chat_disabled')
      throw error
    }
    this.log('notice-posted', { attempt: attempt.id, late })
    const now = this.clock.now()
    attempt.late?.posted(attempt.speakers?.shownNames(now) ?? null, now)
  }

  private pageScript(speakers: SpeakerAudio): PageScript {
    const name = drainName()
    return {
      source: speakerScript(name),
      drain: drainExpression(name),
      onDrain: (value) => speakers.take(value, this.clock.now())
    }
  }

  // Each second: ends quiet sources, gives speaker audio up for the mixed audio when it is missing or does not cover the sink's sound, and takes it back once it does.
  private checkSpeakers(attempt: Attempt, admittedAt: number): void {
    attempt.speakerTimer = this.clock.setTimeout(() => {
      attempt.speakerTimer = undefined
      const speakers = attempt.speakers
      if (!speakers || attempt.done || this.current !== attempt) return
      const now = this.clock.now()
      speakers.tick(now)
      this.reportCall(attempt, speakers, now)
      if (attempt.fallbackAt !== undefined) this.resume(attempt, speakers, now - attempt.fallbackAt)
      else if (!speakers.running && now - admittedAt >= SCRIPT_WAIT_MS)
        this.fallBack(attempt, speakers, 'script-not-running')
      else {
        const { sound, covered } = this.coverage(attempt, speakers, FALLBACK_WINDOW_MS)
        if (sound * 1000 > FALLBACK_SOUND_MS && covered * 2 < sound)
          this.fallBack(attempt, speakers, 'speaker-audio-silent')
      }
      this.checkSpeakers(attempt, admittedAt)
    }, SPEAKER_CHECK_MS)
  }

  // Tells the service who is in the call, shares and speaks, and whether a visitor is there, when that changed.
  private reportCall(attempt: Attempt, speakers: SpeakerAudio, now: number): void {
    if (attempt.leave || attempt.crash || this.options.connected?.() === false) return
    const call = {
      people: speakers.presence(now).names,
      sharing: speakers.sharing(now) === null ? null : speakers.shares().map((share) => share.presenter ?? null),
      // The mixed audio says nothing of who speaks.
      speaking: speakers.running && attempt.fallbackAt === undefined ? speakers.speaking() : null,
      outsiders: speakers.outsiders(now)
    }
    const callNow = JSON.stringify(call)
    if (callNow === attempt.callNow) return
    attempt.callNow = callNow
    this.options.send({ type: 'slot/call', attemptId: attempt.id, ...call })
  }

  // The window's seconds as [sink level in dB, audible speaker ms], how many had sound, and how many of those speaker audio covers.
  private coverage(attempt: Attempt, speakers: SpeakerAudio, windowMs: number) {
    const last = Math.floor(this.clock.now() / 1000) - 1
    const seconds: [number, number][] = []
    let sound = 0
    let covered = 0
    for (const [second, db] of attempt.sinkLevels) {
      if (second < last - RESUME_WINDOW_MS / 1000) attempt.sinkLevels.delete(second)
      if (second < last - windowMs / 1000 || second > last) continue
      const audible = Math.round(speakers.audibleIn(second))
      seconds.push([db, audible])
      if (!(db > attempt.start.limits.silenceThresholdDb)) continue
      sound++
      if (audible >= COVERED_MS) covered++
    }
    return { sound, covered, seconds }
  }

  // Sends the sink's mixed audio instead: what the speakers' utterances do not cover of the audio held, then all of it.
  private fallBack(attempt: Attempt, speakers: SpeakerAudio, why: string): void {
    const measured = this.coverage(attempt, speakers, FALLBACK_WINDOW_MS)
    // What is in progress is sent under its name, up to a quiet moment where the mixed audio takes over.
    speakers.cutShort()
    attempt.fallbackAt = this.clock.now()
    attempt.fallbacks++
    attempt.sinkLevels.clear()
    this.log('speaker-audio-fallback', {
      attempt: attempt.id,
      why,
      fallbacks: attempt.fallbacks,
      tracks: speakers.tracks,
      ...measured
    })
    attempt.recording?.release(attempt.spokenSpans.splice(0))
  }

  // Goes back to speaker audio once it covers the sound again, at a pause in both, so no word is cut or sent twice.
  private resume(attempt: Attempt, speakers: SpeakerAudio, afterMs: number): void {
    if (afterMs < RESUME_WAIT_MS * 2 ** (attempt.fallbacks - 1)) return
    const measured = this.coverage(attempt, speakers, RESUME_WINDOW_MS)
    if (measured.sound * 1000 <= FALLBACK_SOUND_MS || measured.covered < measured.sound * RESUME_COVERED) return
    if (!speakers.idle || !attempt.recording?.hold()) return
    attempt.fallbackAt = undefined
    attempt.sinkLevels.clear()
    this.log('speaker-audio-resumed', {
      attempt: attempt.id,
      afterMs,
      fallbacks: attempt.fallbacks,
      tracks: speakers.tracks,
      ...measured
    })
  }

  // A speaker's utterance: encoded at once, and sent in its place in line with Meet's name or, failing that, the captions'.
  private spoken(attempt: Attempt, utterance: SpeakerUtterance): void {
    if (attempt.fallbackAt !== undefined || attempt.recordingStartedAt === undefined) return
    const oldest = this.clock.now() - 2 * MIXED_HOLD_MS
    attempt.spokenSpans = attempt.spokenSpans.filter((span) => span.to > oldest)
    attempt.spokenSpans.push({ from: utterance.startedAt, to: utterance.startedAt + utterance.durationMs })
    const item: Waiting = {
      startedAt: utterance.startedAt,
      durationMs: utterance.durationMs,
      source: 'speaker',
      cutAt: this.clock.now(),
      ...(utterance.name ? { name: utterance.name } : {})
    }
    attempt.waiting.push(item)
    const encoding = attempt.media!.encode(utterance.pcm).then(
      (data) => void (item.data = data),
      (error: unknown) => {
        item.failed = true
        this.log('utterance-not-encoded', { attempt: attempt.id, error: message(error) })
      }
    )
    const tracked = encoding.finally(() => {
      attempt.encodes.delete(tracked)
      this.release(attempt, false)
    })
    attempt.encodes.add(tracked)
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
    if (!attempt.names) return this.sendAudio(attempt, chunk.seq, chunk, 'mixed', undefined)
    attempt.waiting.push({
      startedAt: chunk.startedAt,
      durationMs: chunk.durationMs,
      source: 'mixed',
      cutAt: this.clock.now(),
      data: chunk.data
    })
    this.release(attempt, false)
  }

  // Sends the waiting utterances, in order, once their captions have settled or the wait is over; `all` sends the rest at once.
  private release(attempt: Attempt, all: boolean): void {
    const names = attempt.names
    if (!names) return
    for (let head = attempt.waiting[0]; head; head = attempt.waiting[0]) {
      if (!head.data && !head.failed) break
      const end = head.startedAt + head.durationMs
      if (!all && !head.name && !names.settledThrough(end) && this.clock.now() - head.cutAt < CAPTION_WAIT_MS) break
      attempt.waiting.shift()
      const caption = head.name ? undefined : names.name(head.startedAt, end)
      const speaker = head.name
        ? { name: head.name, by: 'meet' as const }
        : caption
          ? { name: caption, by: 'captions' as const }
          : undefined
      if (head.data) this.sendAudio(attempt, ++attempt.seq, { ...head, data: head.data }, head.source, speaker)
      else this.sendMissed(attempt, ++attempt.seq, head, speaker)
    }
    if (attempt.nameTimer !== undefined || !attempt.waiting.length || all) return
    attempt.nameTimer = this.clock.setTimeout(() => {
      attempt.nameTimer = undefined
      this.release(attempt, false)
    }, NAME_CHECK_MS)
  }

  // Counts seq from 1; with fixed chunks a chunk lost to an encode failure or a capture break is a gap in it.
  private sendAudio(
    attempt: Attempt,
    seq: number,
    audio: { startedAt: number; durationMs: number; data: Buffer },
    source: 'speaker' | 'mixed',
    speaker: AudioSpeaker | undefined
  ): void {
    this.options.send(
      {
        type: 'slot/audio',
        attemptId: attempt.id,
        seq,
        startMs: this.startMs(attempt, audio.startedAt),
        durationMs: audio.durationMs,
        bytes: audio.data.length,
        source,
        ...(speaker ? { speaker } : {})
      },
      audio.data
    )
  }

  // An utterance that could not be encoded keeps its place, retried from the recording after the call.
  private sendMissed(attempt: Attempt, seq: number, item: Waiting, speaker: AudioSpeaker | undefined): void {
    this.options.send({
      type: 'slot/missed',
      attemptId: attempt.id,
      seq,
      startMs: this.startMs(attempt, item.startedAt),
      durationMs: item.durationMs,
      source: item.source,
      ...(speaker ? { speaker } : {})
    })
  }

  private startMs(attempt: Attempt, startedAt: number): number {
    return Math.max(0, Math.round(startedAt - (attempt.recordingStartedAt ?? startedAt)))
  }

  private observeLater(attempt: Attempt): void {
    attempt.observeTimer = this.clock.setTimeout(() => void this.observe(attempt), this.options.observeMs ?? OBSERVE_MS)
  }

  private async observe(attempt: Attempt): Promise<void> {
    attempt.observeTimer = undefined
    if (this.current !== attempt || attempt.state !== 'in_call' || attempt.leave || attempt.crash) return
    // Meet's own list, read by the page script with no click; the panel only while that list is unknown.
    const listed = attempt.speakers?.presence(this.clock.now())
    const read = listed && listed.count !== null ? listed : await attempt.join!.participants()
    const title = await attempt.join!.title().catch(() => undefined)
    if (this.current !== attempt || attempt.leave || attempt.crash) return
    const from = read === listed ? 'list' : read.count === null ? 'none' : 'panel'
    if (attempt.countedFrom !== from) {
      attempt.countedFrom = from
      this.log('participants-read', { attempt: attempt.id, from, count: read.count })
    }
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
    void this.noteMarks(attempt)
    if (this.applyRules(attempt, true)) return
    if (attempt.late?.due(attempt.speakers?.shownNames(at) ?? null, at)) {
      if (attempt.switches?.screen) void attempt.switches.screen.repeat()
      else void this.postNotice(attempt, true).catch(() => undefined)
    }
    this.observeLater(attempt)
  }

  // Logs how many people carry which of Meet's marks and how the chat came, when that changed: counts and enum values only (§7.4).
  private async noteMarks(attempt: Attempt): Promise<void> {
    const page = (await attempt.join?.marks?.().catch(() => null)) ?? null
    if (attempt.done) return
    const list = attempt.speakers?.marks(this.clock.now()) ?? null
    this.note(attempt, 'participant-marks', {
      list,
      page: page && { panel: page.panel, outside: page.outside, indicator: page.indicator }
    })
    this.note(attempt, 'chat-read', { ...attempt.speakers?.chatCount.read(), panel: page?.chat ?? null })
  }

  private note(attempt: Attempt, event: string, fields: Record<string, unknown>): void {
    const line = JSON.stringify(fields)
    const last = attempt.noted.get(event)
    if (last?.line === line || (last?.lines ?? 0) >= MARKS_LOGGED) return
    attempt.noted.set(event, { line, lines: (last?.lines ?? 0) + 1 })
    this.log(event, { attempt: attempt.id, ...fields })
  }

  // Ends an attempt: recorder stopped, file stored, the end reported, then everything it made deleted (§12.5, §12.7).
  private async finish(attempt: Attempt, status: JoinStatus | undefined): Promise<void> {
    attempt.done = true
    if (attempt.recordingStartedAt !== undefined && attempt.speakers)
      this.log('chat-read', { attempt: attempt.id, ...attempt.speakers.chatCount.read(), last: true })
    const { switches, start } = attempt
    const on = attempt.recordingStartedAt === undefined ? this.memory(start)?.on : switches?.audio.stands
    if (switches && on !== undefined) this.audioWas = { attemptId: attempt.id, on, ons: switches.audio.ons }
    else this.audioWas = undefined
    switches?.close()
    this.stopJoinTimer(attempt)
    if (attempt.observeTimer !== undefined) this.clock.clearTimeout(attempt.observeTimer)
    if (attempt.rulesTimer !== undefined) this.clock.clearTimeout(attempt.rulesTimer)
    if (attempt.loadTimer !== undefined) this.clock.clearTimeout(attempt.loadTimer)
    await attempt.recording
      ?.stop()
      .catch((error: unknown) => this.log('recording-stop-failed', { error: message(error) }))
    await attempt.screens
      ?.finish()
      .catch((error: unknown) => this.log('screens-stop-failed', { error: message(error) }))
    if (attempt.speakerTimer !== undefined) this.clock.clearTimeout(attempt.speakerTimer)
    if (attempt.fallbackAt === undefined) attempt.speakers?.flush()
    await Promise.all([...attempt.encodes])
    if (attempt.nameTimer !== undefined) this.clock.clearTimeout(attempt.nameTimer)
    attempt.nameTimer = undefined
    this.release(attempt, true)
    const outcome = this.outcome(attempt, status)
    const { upload, screens } = attempt
    const stored = async () => {
      // With audio off throughout, the first video stored is what begins the audio file.
      if (!upload?.begun) await screens?.uploaded()
      await upload?.finish()
      await screens?.uploaded()
    }
    if (outcome.crash) {
      // The rejoin is not held up by the upload, which goes on in the background.
      this.options.send({ type: 'slot/crashed', attemptId: attempt.id, what: outcome.crash, at: this.clock.now() })
      attempt.state = 'failed'
      void stored()
    } else if (outcome.state) {
      // A lost call is rejoined at once, as after a crash, with the upload in the background.
      if (outcome.reason === 'call_lost') void stored()
      else if (upload) await this.waitFor(stored(), this.options.finishWaitMs ?? FINISH_WAIT_MS)
      this.report(attempt, outcome.state, outcome.reason)
    } else if (upload) {
      // Shutting down: what fits in the grace period is stored.
      await this.waitFor(stored(), 20_000)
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
