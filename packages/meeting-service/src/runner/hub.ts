// Runner connections (google-meeting-service.md §9.4): one WebSocket per browser slot, numbered frames acknowledged, work delivered on a kick.
import {
  RUNNER_CLOSE_NOT_CLAIMED,
  RUNNER_CLOSE_REPLAY,
  RUNNER_CLOSE_UNAUTHORIZED,
  RunnerToService,
  SlotAudio,
  meetUrl,
  type AudioSource,
  type AudioSpeaker,
  type RunnerLimits,
  type SlotAudioTurn,
  type SlotScreenTurn,
  type ServiceToRunner
} from '@agentconnect.md/protocol'
import type { Clock } from '../clock.js'
import type { MeetingServiceConfig } from '../config/env.js'
import { newTicket } from '../idp/tickets.js'
import type { RunnerIdentity } from '../k8s/token-review.js'
import { CHAT_DELIVERY_WINDOW_MS, unsignedChat } from '../meetings/chat.js'
import { JOIN_RETRY_WAIT_MS, SIGN_IN_GAP_MS } from '../meetings/state.js'
import type { Meetings } from '../meetings/meetings.js'
import type { Db, PrismaClient } from '../persistence/prisma.js'
import { nextSeq, queueSpeech } from '../transcription/live.js'
import { callsAgent, isTypedCommand } from '../transcription/mention.js'
import type { Notifier } from './notifier.js'

/** The joining line the bot posts in the meeting chat (§6): it names the agent and nobody else, says what is recorded (§7.5, §7.6) and that the chat is kept (§8.2), and, where questions can be answered, how to ask (§8.5). */
export const joiningNotice = (
  agentName: string,
  spokenName: string | null,
  records: { audio: boolean; screen: boolean },
  keepsChat = false
): string => {
  const { audio, screen } = records
  const what =
    audio && screen
      ? 'recording audio and shared screens, and transcribing this meeting. Type "stop video" to stop recording screens.'
      : audio
        ? 'recording audio and transcribing this meeting. Type "stop recording" to stop recording.'
        : screen
          ? 'recording shared screens without sound, and transcribing this meeting. Type "stop video" to stop recording screens.'
          : "transcribing this meeting. I'm not recording audio or video."
  const line = `I'm ${agentName}'s notetaker agent, ${what}`
  if (!spokenName) return line
  const ask = keepsChat ? 'I also keep this chat. To ask me something, say or type' : 'To ask me something, say'
  return `${line} ${ask} "notetaker" or "${spokenName}" and your question. I answer here in the chat, where everyone can see it.`
}

/** An attempt still `assigned` this long after it was placed failed to reach its runner (§5.2). */
export const ASSIGNED_TIMEOUT_MS = 15_000
/** Sign-in tickets one attempt may hold: the first, and the join library's REAUTHS_MAX more when Google asks again after the meeting opened (§12.3). */
export const SIGN_IN_ROUNDS_MAX = 3
/** An IdP serving key recorded within this window is offered to the runner to pin. */
export const SPKI_WINDOW_MS = 10 * 60_000

/** An utterance or chunk the runner dropped: its times and speaker, with no audio (§5.4). */
export interface MissedAudio {
  attemptId: string
  meetingId: string
  seq: number
  startMs: number
  durationMs: number
  source: AudioSource
  speaker?: AudioSpeaker
}

export interface AudioChunk extends MissedAudio {
  data: Buffer
}

/** Where live audio goes; transcription plugs in here (§7.2). */
export interface AudioSink {
  accept(chunk: AudioChunk): Promise<void>
  /** Keeps a dropped utterance's place, to be retried from the recording after the call. */
  missed(audio: MissedAudio): Promise<void>
}

/** The socket surface the hub needs, so tests can drive it without a network. */
export interface RunnerSocket {
  send(frame: ServiceToRunner): void
  close(code: number, reason: string): void
}

interface Slot {
  podId: string
  slot: number
  podIp: string
  socket: RunnerSocket
  started: Set<string>
  left: Set<string>
  chats: Set<string>
  queue: Promise<unknown>
  audio?: { header: SlotAudio; attemptId: string }
}

type SlotAudio = import('zod').infer<typeof SlotAudio>

export interface RunnerHubDeps {
  prisma: PrismaClient
  clock: Clock
  config: MeetingServiceConfig
  meetings: Meetings
  notifier: Notifier
  audio: AudioSink
  log?: (event: string, fields?: Record<string, unknown>) => void
}

/** The chunk length a runner of an older image still reads during a rollout. */
const OLDER_RUNNER_CHUNK_MS = 10_000

export function runnerLimits(config: MeetingServiceConfig): RunnerLimits {
  return {
    joinTimeoutMs: config.MEETING_JOIN_TIMEOUT_SEC * 1000,
    waitingTimeoutMs: config.MEETING_WAITING_TIMEOUT_SEC * 1000,
    signInTimeoutMs: config.MEETING_SIGN_IN_TIMEOUT_SEC * 1000,
    aloneLeaveMs: config.MEETING_ALONE_LEAVE_SEC * 1000,
    silenceLeaveMs: config.MEETING_SILENCE_LEAVE_SEC * 1000,
    silenceThresholdDb: config.MEETING_SILENCE_THRESHOLD_DB,
    maxDurationMs: config.MEETING_MAX_DURATION_SEC * 1000,
    chunkMs: OLDER_RUNNER_CHUNK_MS,
    utteranceSilenceMs: config.MEETING_UTTERANCE_SILENCE_MS,
    utteranceMaxMs: config.MEETING_UTTERANCE_MAX_SEC * 1000,
    speakerAudio: config.MEETING_SPEAKER_AUDIO,
    display: config.MEETING_DISPLAY_SIZE
  }
}

export class RunnerHub {
  private readonly slots = new Map<string, Slot>()
  private unsubscribe: (() => Promise<void>) | undefined
  // Frames and deliveries at work, which a stop waits for, so none writes to the database after it.
  private readonly working = new Set<Promise<unknown>>()

  constructor(private readonly deps: RunnerHubDeps) {}

  async start(): Promise<void> {
    this.unsubscribe = await this.deps.notifier.subscribe((message) => {
      const slot = this.slots.get(key(message.podId, message.slot))
      if (!slot) return
      const turn = message.screen ?? message.audio
      if (turn) slot.socket.send(turn)
      else this.serial(slot, () => this.deliver(slot))
    })
  }

  async stop(): Promise<void> {
    await this.unsubscribe?.()
    await this.deps.notifier.close()
    for (const slot of this.slots.values()) slot.socket.close(1001, 'service stopping')
    this.slots.clear()
    while (this.working.size > 0) await Promise.allSettled(this.working)
  }

  private track(work: Promise<unknown>): void {
    this.working.add(work)
    void work.finally(() => this.working.delete(work)).catch(() => undefined)
  }

  /** Asks whichever replica holds the slot's socket to send what is pending for it. */
  kick = async (podId: string, slot: number): Promise<void> => {
    await this.deps.notifier.publish({ podId, slot })
  }

  /** Asks the runner of a meeting in the call to use the switch for audio or for shared screens (§7.6). */
  turn = async (podId: string, slot: number, turn: SlotScreenTurn | SlotAudioTurn): Promise<void> => {
    await this.deps.notifier.publish({
      podId,
      slot,
      ...(turn.type === 'slot/screen' ? { screen: turn } : { audio: turn })
    })
  }

  /** A connection whose token passed review; it is bound to a slot by its hello. */
  connect(socket: RunnerSocket, identity: RunnerIdentity): RunnerConnection {
    let bound: Slot | undefined
    let pending: Promise<unknown> = Promise.resolve()
    let broken = false
    // A frame that fails stops the connection, so nothing after it is acknowledged and the runner replays from the last ack.
    const run = (work: () => Promise<unknown>) => {
      pending = pending
        .then(() => (broken ? undefined : work()))
        .catch((error: unknown) => {
          broken = true
          this.log('runner-frame-error', { error: message(error) })
          socket.close(RUNNER_CLOSE_REPLAY, 'replay')
        })
      this.track(pending)
    }
    return {
      text: (raw: string) =>
        run(async () => {
          let parsed: RunnerToService
          try {
            parsed = RunnerToService.parse(JSON.parse(raw))
          } catch {
            this.log('runner-frame-invalid')
            return
          }
          if (parsed.type === 'runner/hello') {
            bound = await this.hello(socket, identity, parsed)
            return
          }
          if (!bound) return
          await this.frame(bound, parsed)
        }),
      binary: (data: Buffer) =>
        run(async () => {
          if (bound) await this.audioBytes(bound, data)
        }),
      closed: () => {
        if (bound && this.slots.get(key(bound.podId, bound.slot)) === bound)
          this.slots.delete(key(bound.podId, bound.slot))
      }
    }
  }

  private async hello(
    socket: RunnerSocket,
    identity: RunnerIdentity,
    hello: Extract<RunnerToService, { type: 'runner/hello' }>
  ): Promise<Slot | undefined> {
    const { prisma, clock } = this.deps
    const pod = await prisma.pod.findFirst({
      where: { podName: identity.podName, state: { in: ['starting', 'ready', 'draining'] } }
    })
    // A container's token names its slot; a runner that claims another slot is refused, not told to wait.
    if (hello.slot !== identity.slot) {
      socket.close(RUNNER_CLOSE_UNAUTHORIZED, 'not this slot')
      return undefined
    }
    // A warm pod before its claim is recorded: the runner waits and dials again (§9.4).
    if (!pod || (pod.podUid && pod.podUid !== identity.podUid) || hello.podName !== identity.podName) {
      socket.close(RUNNER_CLOSE_NOT_CLAIMED, 'not claimed')
      return undefined
    }
    const now = clock.now()
    await prisma.pod.update({
      where: { id: pod.id },
      data: {
        podUid: identity.podUid,
        ...(pod.podIp ? {} : { podIp: hello.podIp }),
        ...(hello.nodeName && !pod.nodeName ? { nodeName: hello.nodeName } : {}),
        ...(hello.slots && hello.slots !== pod.slots ? { slots: hello.slots } : {})
      }
    })
    await prisma.podSlot.upsert({
      where: { podId_slot: { podId: pod.id, slot: hello.slot } },
      create: { podId: pod.id, slot: hello.slot, connectedAt: now, lastSeenAt: now },
      update: { connectedAt: now, lastSeenAt: now }
    })
    const previous = this.slots.get(key(pod.id, hello.slot))
    previous?.socket.close(4000, 'replaced')
    const slot: Slot = {
      podId: pod.id,
      slot: hello.slot,
      podIp: pod.podIp ?? hello.podIp,
      socket,
      started: new Set(),
      left: new Set(),
      chats: new Set(),
      queue: Promise.resolve()
    }
    this.slots.set(key(pod.id, hello.slot), slot)
    await this.markPodReady(pod.id)
    await this.reconcile(slot, hello.attempt)
    const ack = await prisma.podSlot.findUnique({ where: { podId_slot: { podId: pod.id, slot: hello.slot } } })
    socket.send({ type: 'runner/ack', n: Number(ack?.runnerAck ?? 0) })
    await this.deliver(slot)
    this.log('runner-connected', { pod: pod.id, slot: hello.slot })
    return slot
  }

  /** A pod is ready once every slot has connected. */
  private async markPodReady(podId: string): Promise<void> {
    const pod = await this.deps.prisma.pod.findUnique({ where: { id: podId }, include: { slotRows: true } })
    if (!pod || pod.state !== 'starting' || pod.slots === 0) return
    if (pod.slotRows.filter((row) => row.connectedAt).length >= pod.slots)
      await this.deps.prisma.pod.updateMany({
        where: { id: podId, state: 'starting' },
        data: { state: 'ready', readyAt: this.deps.clock.now() }
      })
  }

  /** After a reconnect: a live attempt the runner does not name crashed; one it names that already ended is told to leave (§5.4). */
  private async reconcile(slot: Slot, named: { attemptId: string; state: string } | undefined): Promise<void> {
    const live = await this.deps.meetings.pendingFor(slot.podId, slot.slot)
    for (const attempt of live) {
      if (attempt.id === named?.attemptId) slot.started.add(attempt.id)
      else if (attempt.state !== 'assigned')
        await this.deps.meetings.report(attempt.id, { state: 'failed', reason: 'browser_crashed' })
    }
    if (named && !live.some((attempt) => attempt.id === named.attemptId)) {
      slot.socket.send({ type: 'slot/leave', attemptId: named.attemptId, reason: 'stale' })
    }
  }

  private async frame(slot: Slot, frame: RunnerToService): Promise<void> {
    const { prisma, clock } = this.deps
    if (frame.type === 'runner/heartbeat') {
      await prisma.podSlot.update({
        where: { podId_slot: { podId: slot.podId, slot: slot.slot } },
        data: { lastSeenAt: clock.now() }
      })
      // A kick lost while a replica's listener was down is caught up here.
      this.serial(slot, () => this.deliver(slot))
      return
    }
    if (frame.type === 'runner/hello') return
    if (slot.audio) throw new FrameGap('an audio header without its bytes')
    if (frame.type === 'slot/audio') {
      slot.audio = { header: frame, attemptId: frame.attemptId }
      return
    }
    if (!(await this.fresh(slot, frame.n))) return
    // A connection acts only on attempts of its own pod and slot; a frame naming another's is acknowledged and ignored.
    if (await this.foreign(slot, frame)) {
      await this.acknowledge(slot, frame.n)
      return
    }
    switch (frame.type) {
      case 'slot/state':
        if (await this.stale(slot, frame.attemptId, frame.state)) break
        await this.deps.meetings.report(frame.attemptId, {
          state: frame.state,
          ...(frame.step ? { step: frame.step } : {}),
          ...(frame.reason ? { reason: frame.reason } : {}),
          at: frame.at,
          ...(frame.egressIp ? { egressIp: frame.egressIp } : {})
        })
        break
      case 'slot/observation':
        await this.observe(frame)
        break
      case 'slot/reauth':
        await this.reauth(slot, frame.attemptId)
        break
      case 'slot/missed':
        await this.missed(slot, frame)
        break
      case 'slot/screen':
        await this.deps.meetings.screenTurned(frame.attemptId, frame.on)
        this.log('screen-switch', {
          attempt: frame.attemptId,
          on: frame.on,
          by: frame.by,
          ...(frame.reason ? { reason: frame.reason } : {})
        })
        break
      case 'slot/audio/switch':
        await this.deps.meetings.audioTurned(frame.attemptId, frame)
        this.log('audio-switch', { attempt: frame.attemptId, on: frame.on, by: frame.by, at: frame.at })
        break
      case 'slot/screen/asked':
        await this.deps.meetings.screenAsked(frame.attemptId)
        break
      case 'slot/call': {
        const { people, sharing, speaking, outsiders = 'unknown' } = frame
        await prisma.meetingAttempt.updateMany({
          where: { id: frame.attemptId, state: 'in_call' },
          data: { callNow: { people, sharing, speaking, outsiders } }
        })
        break
      }
      case 'slot/crashed':
        await this.deps.meetings.report(frame.attemptId, { state: 'failed', reason: 'browser_crashed' })
        break
      case 'slot/chat/message':
        await this.typed(frame)
        break
      case 'slot/chat/result':
        if (frame.ok) await this.posted(frame.chatId)
        else
          await prisma.chatMessage.updateMany({
            where: { id: frame.chatId, state: 'queued' },
            data: { state: 'failed', failCode: frame.code ?? 'failed' }
          })
        break
    }
    await this.acknowledge(slot, frame.n)
  }

  /** A message in the chat is sent, one `sendChat` gave up on included, and is written once to the transcript as the agent's (§8.2). */
  private async posted(chatId: string): Promise<void> {
    const { prisma, clock } = this.deps
    await prisma.$transaction(async (tx) => {
      const chat = await tx.chatMessage.findUnique({ where: { id: chatId } })
      if (!chat) return
      await tx.$queryRaw`SELECT id FROM meeting WHERE id = ${chat.meetingId}::uuid FOR UPDATE`
      const now = clock.now()
      const sent = await tx.chatMessage.updateMany({
        where: { id: chatId, OR: [{ state: 'queued' }, { state: 'failed', failCode: 'timeout' }] },
        data: { state: 'sent', failCode: null, sentAt: now }
      })
      const meeting = await tx.meeting.findUniqueOrThrow({ where: { id: chat.meetingId } })
      if (sent.count === 0 || chat.kind !== 'agent' || meeting.purgedAt || !meeting.admittedAt) return
      const at = Math.max(0, now.getTime() - meeting.admittedAt.getTime())
      await tx.transcriptSegment.create({
        data: {
          meetingId: meeting.id,
          version: 'live',
          seq: await nextSeq(tx, meeting.id),
          kind: 'chat',
          own: true,
          startMs: at,
          endMs: at,
          speaker: meeting.agentName,
          text: unsignedChat(meeting.agentName, chat.text),
          createdAt: now
        }
      })
      if (meeting.transcriptState === 'none')
        await tx.meeting.update({ where: { id: meeting.id }, data: { transcriptState: 'live' } })
    })
  }

  /** What somebody else typed: written once to the transcript, and told to the agent unless it is a command the runner carries out (§8.2). */
  private async typed(frame: Extract<RunnerToService, { type: 'slot/chat/message' }>): Promise<void> {
    const { prisma, clock } = this.deps
    await prisma.$transaction(async (tx) => {
      const attempt = await tx.meetingAttempt.findUnique({ where: { id: frame.attemptId } })
      if (!attempt) return
      await tx.$queryRaw`SELECT id FROM meeting WHERE id = ${attempt.meetingId}::uuid FOR UPDATE`
      const meeting = await tx.meeting.findUniqueOrThrow({ where: { id: attempt.meetingId } })
      if (!meeting.chatKept || !meeting.admittedAt || meeting.purgedAt || meeting.transcriptState === 'final') return
      const { messageId } = frame
      if (await tx.transcriptSegment.count({ where: { meetingId: meeting.id, version: 'live', messageId } })) return
      const now = clock.now()
      const at = frame.at + attempt.clockOffsetMs
      const command = isTypedCommand(frame.text, meeting.screenAllowed)
      await tx.transcriptSegment.create({
        data: {
          meetingId: meeting.id,
          version: 'live',
          seq: await nextSeq(tx, meeting.id),
          kind: 'chat',
          messageId,
          startMs: at,
          endMs: at,
          speaker: frame.sender ?? null,
          text: frame.text,
          mentioned: !command && callsAgent(frame.text, meeting.spokenName),
          createdAt: now
        }
      })
      if (meeting.transcriptState === 'none')
        await tx.meeting.update({ where: { id: meeting.id }, data: { transcriptState: 'live' } })
      if (!command) await queueSpeech(tx, meeting, now)
    })
  }

  /** Whether a frame names an attempt, or a chat of a meeting, that lives on another pod or slot. */
  private async foreign(slot: Slot, frame: RunnerToService): Promise<boolean> {
    const { prisma } = this.deps
    const mine = { podId: slot.podId, slot: slot.slot }
    if (frame.type === 'slot/chat/result') {
      const chat = await prisma.chatMessage.findUnique({ where: { id: frame.chatId }, select: { meetingId: true } })
      if (!chat) return false
      return (
        (await prisma.meetingAttempt.count({ where: { id: frame.attemptId, meetingId: chat.meetingId, ...mine } })) ===
        0
      )
    }
    if (!('attemptId' in frame) || !frame.attemptId) return false
    const attempt = await prisma.meetingAttempt.findUnique({
      where: { id: frame.attemptId },
      select: { podId: true, slot: true }
    })
    return attempt !== null && (attempt.podId !== mine.podId || attempt.slot !== mine.slot)
  }

  /** A runner still running an attempt the service has ended, such as one that reached it after its 15 seconds, is told to drop it (§5.2). */
  private async stale(slot: Slot, attemptId: string, state: string): Promise<boolean> {
    if (state === 'ended' || state === 'failed') return false
    const attempt = await this.deps.prisma.meetingAttempt.findUnique({ where: { id: attemptId } })
    if (attempt && attempt.state !== 'ended' && attempt.state !== 'failed') return false
    if (!slot.left.has(attemptId)) {
      slot.left.add(attemptId)
      slot.socket.send({ type: 'slot/leave', attemptId, reason: 'stale' })
    }
    return true
  }

  /** One more ticket for a signed-in attempt of this slot that is still joining, and never past the rounds allowed; otherwise an answer without one. */
  private async reauth(slot: Slot, attemptId: string): Promise<void> {
    const { prisma } = this.deps
    const attempt = await prisma.meetingAttempt.findUnique({ where: { id: attemptId }, include: { account: true } })
    const joining =
      attempt?.podId === slot.podId &&
      attempt.slot === slot.slot &&
      ['signing_in', 'joining', 'waiting'].includes(attempt.state)
    const issued = joining ? await prisma.signInTicket.count({ where: { attemptId } }) : 0
    if (!attempt?.account || !joining || issued >= SIGN_IN_ROUNDS_MAX) {
      this.log('reauth-refused', { attempt: attemptId, issued })
      slot.socket.send({ type: 'slot/ticket', attemptId })
      return
    }
    const ticket = await this.issueTicket(slot, attempt.id, attempt.account.id)
    slot.socket.send({ type: 'slot/ticket', attemptId, ticket })
    this.log('reauth-ticket', { attempt: attemptId, round: issued + 1 })
  }

  /** A try after a failed one with the same account, or as a guest again, waits out the rest of the pause since that one ended (§12.8). */
  private async retryWait(
    attempt: { meetingId: string; part: number; accountId: string | null; meeting: { admittedAt: Date | null } },
    now: Date
  ): Promise<{ waitMs?: number }> {
    if (attempt.part === 1 || attempt.meeting.admittedAt) return {}
    const last = await this.deps.prisma.meetingAttempt.findFirst({
      where: { meetingId: attempt.meetingId, part: attempt.part - 1 },
      select: { accountId: true, endedAt: true }
    })
    if (!last?.endedAt || last.accountId !== attempt.accountId) return {}
    const waitMs = last.endedAt.getTime() + JOIN_RETRY_WAIT_MS - now.getTime()
    return waitMs > 0 ? { waitMs } : {}
  }

  /** The attempt whose browser was in the call before this one's, by which a runner knows its own memory of the switch for audio (§7.5). */
  private async attemptBefore(attempt: { meetingId: string; part: number }): Promise<{ after?: string }> {
    if (attempt.part === 1) return {}
    const last = await this.deps.prisma.meetingAttempt.findFirst({
      where: { meetingId: attempt.meetingId, part: attempt.part - 1 },
      select: { id: true }
    })
    return last ? { after: last.id } : {}
  }

  /** A single-use ticket for the attempt's account, bound to the slot's pod address; only its hash is stored (§9.1). */
  private async issueTicket(
    slot: Slot,
    attemptId: string,
    accountId: string,
    waitMs = 0,
    db: Db = this.deps.prisma
  ): Promise<string> {
    const { clock, config } = this.deps
    const { ticket, hash } = newTicket()
    await db.signInTicket.create({
      data: {
        tokenHash: hash,
        attemptId,
        accountId,
        podIp: slot.podIp,
        // A retry's browser starts only after its wait, so the ticket's lifetime counts from then.
        expiresAt: new Date(clock.now().getTime() + waitMs + config.MEETING_TICKET_TTL_SEC * 1000)
      }
    })
    return ticket
  }

  /** A start's ticket, and how long its browser waits so that two sign-ins of one account begin SIGN_IN_GAP_MS apart (§12.3); the account's other tickets say when each was to begin. */
  private async spacedTicket(
    slot: Slot,
    attemptId: string,
    accountId: string,
    retryWaitMs = 0
  ): Promise<{ ticket: string; waitMs?: number }> {
    const { prisma, clock, config } = this.deps
    return prisma.$transaction(async (tx) => {
      // Not a lock on the account's row, which a join placed meanwhile would skip and read as busy.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${accountId}, 0))`
      const last = await tx.signInTicket.findFirst({
        where: { accountId, attemptId: { not: attemptId } },
        orderBy: { expiresAt: 'desc' }
      })
      const began = last ? last.expiresAt.getTime() - config.MEETING_TICKET_TTL_SEC * 1000 : -Infinity
      const waitMs = Math.max(retryWaitMs, began + SIGN_IN_GAP_MS - clock.now().getTime(), 0)
      const ticket = await this.issueTicket(slot, attemptId, accountId, waitMs, tx)
      return { ticket, ...(waitMs > 0 ? { waitMs } : {}) }
    })
  }

  private async audioBytes(slot: Slot, data: Buffer): Promise<void> {
    const pending = slot.audio
    slot.audio = undefined
    if (!pending || data.length !== pending.header.bytes) throw new FrameGap('audio bytes without a matching header')
    const header = pending.header
    if (!(await this.fresh(slot, header.n))) return
    const attempt = await this.deps.prisma.meetingAttempt.findUnique({ where: { id: header.attemptId } })
    if (attempt && attempt.podId === slot.podId && attempt.slot === slot.slot && header.seq > attempt.lastAudioSeq) {
      await this.deps.audio.accept({
        attemptId: attempt.id,
        meetingId: attempt.meetingId,
        seq: header.seq,
        startMs: header.startMs + attempt.clockOffsetMs,
        durationMs: header.durationMs,
        source: header.source ?? 'mixed',
        ...(header.speaker ? { speaker: header.speaker } : {}),
        data
      })
      await this.deps.prisma.meetingAttempt.update({ where: { id: attempt.id }, data: { lastAudioSeq: header.seq } })
    }
    await this.acknowledge(slot, header.n)
  }

  private async missed(slot: Slot, frame: Extract<RunnerToService, { type: 'slot/missed' }>): Promise<void> {
    const attempt = await this.deps.prisma.meetingAttempt.findUnique({ where: { id: frame.attemptId } })
    if (!attempt || attempt.podId !== slot.podId || attempt.slot !== slot.slot || frame.seq <= attempt.lastAudioSeq)
      return
    await this.deps.audio.missed({
      attemptId: attempt.id,
      meetingId: attempt.meetingId,
      seq: frame.seq,
      startMs: frame.startMs + attempt.clockOffsetMs,
      durationMs: frame.durationMs,
      source: frame.source,
      ...(frame.speaker ? { speaker: frame.speaker } : {})
    })
    await this.deps.prisma.meetingAttempt.update({ where: { id: attempt.id }, data: { lastAudioSeq: frame.seq } })
  }

  private async observe(frame: Extract<RunnerToService, { type: 'slot/observation' }>): Promise<void> {
    const attempt = await this.deps.prisma.meetingAttempt.findUnique({ where: { id: frame.attemptId } })
    if (!attempt) return
    if (frame.title)
      await this.deps.prisma.meeting.updateMany({
        where: { id: attempt.meetingId, OR: [{ title: null }, { title: { not: frame.title } }] },
        data: { title: frame.title }
      })
    if (!frame.participants) return
    const at = new Date(frame.at)
    for (const name of new Set(frame.participants.map((n) => n.trim()).filter(Boolean))) {
      await this.deps.prisma.meetingParticipant.upsert({
        where: { meetingId_name: { meetingId: attempt.meetingId, name } },
        create: { meetingId: attempt.meetingId, name, firstSeenAt: at, lastSeenAt: at },
        update: { lastSeenAt: at }
      })
    }
  }

  /** Whether a numbered frame is new; one already stored is only acknowledged again (§9.4). */
  private async fresh(slot: Slot, n: number): Promise<boolean> {
    const row = await this.deps.prisma.podSlot.findUnique({
      where: { podId_slot: { podId: slot.podId, slot: slot.slot } }
    })
    const ack = Number(row?.runnerAck ?? 0)
    if (n <= ack) {
      slot.socket.send({ type: 'runner/ack', n: ack })
      return false
    }
    // The acknowledgement covers every frame up to n, so one may only follow the last stored.
    if (n !== ack + 1) throw new FrameGap(`frame ${n} after ${ack}`)
    return true
  }

  private async acknowledge(slot: Slot, n: number): Promise<void> {
    await this.deps.prisma.podSlot.updateMany({
      where: { podId: slot.podId, slot: slot.slot, runnerAck: { lt: n } },
      data: { runnerAck: n }
    })
    slot.socket.send({ type: 'runner/ack', n })
  }

  /** Sends what is pending for a slot: a start with a fresh ticket, a leave, queued chat. */
  private async deliver(slot: Slot): Promise<void> {
    const { prisma, clock, config } = this.deps
    const attempts = await prisma.meetingAttempt.findMany({
      where: { podId: slot.podId, slot: slot.slot, state: { notIn: ['ended', 'failed'] } },
      include: { meeting: true, account: true }
    })
    for (const attempt of attempts) {
      if (attempt.leaveReason) {
        if (!slot.left.has(attempt.id)) {
          slot.left.add(attempt.id)
          slot.socket.send({ type: 'slot/leave', attemptId: attempt.id, reason: attempt.leaveReason as 'left' })
        }
        continue
      }
      if (attempt.state === 'assigned' && !slot.started.has(attempt.id)) {
        slot.started.add(attempt.id)
        const now = clock.now()
        let wait = await this.retryWait(attempt, now)
        const before = await this.attemptBefore(attempt)
        let signIn = {}
        // An anonymous join has no account, so it gets no ticket and joins as a guest (§9.4).
        if (attempt.account) {
          const { ticket, ...spaced } = await this.spacedTicket(slot, attempt.id, attempt.account.id, wait.waitMs)
          wait = spaced
          const keys = await prisma.idpTlsKey.findMany({
            where: { seenAt: { gte: new Date(now.getTime() - SPKI_WINDOW_MS) } },
            orderBy: { seenAt: 'desc' },
            take: 16
          })
          signIn = {
            account: { email: attempt.account.email },
            ticket,
            idpUrl: config.MEETING_IDP_URL!,
            idpSpki: keys.map((row) => row.spki)
          }
        }
        // Only Meet's own data has the chat, which the runner reads with the speakers' audio (§7.2).
        const { meeting } = attempt
        const keepsChat = meeting.chatKept && config.MEETING_SPEAKER_AUDIO
        const notice = (audio: boolean, screen: boolean) =>
          joiningNotice(meeting.agentName, meeting.spokenName, { audio, screen }, keepsChat)
        slot.socket.send({
          type: 'slot/start',
          attemptId: attempt.id,
          meetingUrl: meetUrl(attempt.meetingCode),
          ...signIn,
          notices: {
            audio: notice(true, false),
            both: notice(true, true),
            screen: notice(false, true),
            none: notice(false, false)
          },
          ...(keepsChat ? { keepChat: true as const } : {}),
          record: meeting.record,
          audio: {
            on: meeting.audioOn,
            ons: meeting.audioOns,
            ...(meeting.audioOn && meeting.admittedAt ? { tell: true as const } : {}),
            ...(meeting.admittedAt ? before : {})
          },
          ...(meeting.screenAllowed
            ? {
                screen: {
                  asked: meeting.screenAskedAt !== null,
                  ons: meeting.screenOns,
                  ...(meeting.screenStopped ? { stopped: true } : {})
                }
              }
            : {}),
          limits: runnerLimits(config),
          part: attempt.part,
          clockOffsetMs: attempt.clockOffsetMs,
          ...wait
        })
        this.log('slot-start', { attempt: attempt.id, pod: slot.podId, slot: slot.slot, ...wait })
      }
      if (attempt.state === 'in_call') {
        // A message past its window was already answered as unavailable, so it is never posted late.
        const fresh = new Date(clock.now().getTime() - CHAT_DELIVERY_WINDOW_MS)
        const chats = await prisma.chatMessage.findMany({
          where: {
            meetingId: attempt.meetingId,
            state: 'queued',
            OR: [{ kind: 'notice' }, { createdAt: { gt: fresh } }]
          },
          orderBy: { createdAt: 'asc' }
        })
        for (const chat of chats) {
          if (slot.chats.has(chat.id)) continue
          slot.chats.add(chat.id)
          slot.socket.send({ type: 'slot/chat', attemptId: attempt.id, chatId: chat.id, text: chat.text })
        }
      }
    }
  }

  private serial(slot: Slot, work: () => Promise<void>): void {
    slot.queue = slot.queue
      .then(work)
      .catch((error: unknown) => this.log('runner-deliver-error', { error: message(error) }))
    this.track(slot.queue)
  }

  private log(event: string, fields: Record<string, unknown> = {}): void {
    this.deps.log?.(event, fields)
  }
}

export interface RunnerConnection {
  text(raw: string): void
  binary(data: Buffer): void
  closed(): void
}

class FrameGap extends Error {
  override name = 'FrameGap'
}

const key = (podId: string, slot: number): string => `${podId}:${slot}`
const message = (error: unknown): string => (error instanceof Error ? error.message : String(error))
