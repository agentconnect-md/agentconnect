// The six agent tools and the daemon's own calls, keepRecording, turnScreen and turnAudio (google-meeting-service.md §8.2, §8.4, §8.5, §9.2); each answers its output or throws a ToolError.
import {
  MEETING_LIVE_STATES,
  MeetingCallNow,
  TRANSCRIPT_GAP_REASONS,
  type GetMeetingOutput,
  type GetRecordingOutput,
  type KeepRecordingOutput,
  type MeetingRecord,
  type MeetingServiceState,
  type MeetingSessionTokenClaims,
  type MeetingToolErrorCode,
  type ReadTranscriptOutput,
  type TurnScreenInput,
  type TurnScreenOutput
} from '@agentconnect.md/protocol'
import type { Secrets } from '../auth/secrets.js'
import type { Clock } from '../clock.js'
import { signDownloadUrl } from '../files/downloads.js'
import { KeepUnavailableError, type KeptRecordings } from '../files/kept.js'
import { soundOf } from '../files/sound.js'
import type { Meeting, MeetingAttempt } from '../generated/prisma/client.js'
import { CHAT_DELIVERY_WINDOW_MS, chatRefusal, signedChat, type ChatLimits } from '../meetings/chat.js'
import { joinTries, type Kick, type Meetings } from '../meetings/meetings.js'
import type { PrismaClient } from '../persistence/prisma.js'
import type { RunnerHub } from '../runner/hub.js'
import { isKept, isReadyAudio } from '../scheduler/retention.js'

export const DEFAULT_TRANSCRIPT_LIMIT = 200
const CHAT_POLL_MS = 150
/** How long the console waits for the runner to use a switch: it posts its line first (§7.6). */
export const SWITCH_WAIT_MS = 10_000

export class ToolError extends Error {
  constructor(
    readonly code: MeetingToolErrorCode,
    message: string
  ) {
    super(message)
    this.name = 'ToolError'
  }
}

export interface MeetingToolsDeps {
  prisma: PrismaClient
  clock: Clock
  meetings: Meetings
  secrets: Secrets
  kick: Kick
  publicUrl: string
  downloadTtlSec: number
  unreachableSec: number
  chat: ChatLimits
  chatResultTimeoutMs?: number
  /** Reaches the runner's switches for audio and shared screens (§7.6). */
  turn: RunnerHub['turn']
  switchWaitMs?: number
  /** Absent where no object store is configured; `keepRecording` then answers `kept: false`. */
  kept?: KeptRecordings
}

/** Which of a meeting's two switches. */
export type Switch = 'audio' | 'screen'

const iso = (at: Date | null): string | undefined => at?.toISOString()
const isLive = (state: string): boolean => (MEETING_LIVE_STATES as readonly string[]).includes(state)

export class MeetingTools {
  constructor(private readonly deps: MeetingToolsDeps) {}

  async joinMeeting(
    caller: MeetingSessionTokenClaims,
    input: { url: string; record?: MeetingRecord | undefined; idempotencyKey?: string | undefined }
  ): Promise<{ meetingId: string; state: MeetingServiceState; created: boolean; record: MeetingRecord }> {
    // The protocol schema guarantees a join token carries these three.
    const answer = await this.deps.meetings.join({
      orgId: caller.org,
      agentId: caller.agt,
      sessionId: caller.ses,
      requesterUserId: caller.usr!,
      agentName: caller.agn!,
      ...(caller.spn ? { spokenName: caller.spn } : {}),
      ...(caller.cht ? { chatKept: true } : {}),
      routeTicket: caller.rte!,
      joinMode: caller.jm ?? 'account',
      url: input.url,
      ...(input.record ? { record: input.record } : {}),
      ...(caller.scr ? { screenAllowed: true } : {}),
      ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {})
    })
    if (answer.ok) {
      const { id, state, record } = answer.meeting
      return { meetingId: id, state, created: answer.created, record }
    }
    switch (answer.code) {
      case 'invalid_url':
        throw new ToolError('invalid_url', 'Not a Google Meet link.')
      case 'already_joined':
        throw new ToolError(
          'already_joined',
          "The organization's notetaker is already in this meeting from another conversation."
        )
      case 'busy':
        throw new ToolError('busy', 'No meeting browser or account is free right now; try again in a few minutes.')
      case 'no_account':
        throw new ToolError('no_account', 'No meeting account is available.')
    }
  }

  async getMeeting(caller: MeetingSessionTokenClaims, meetingId: string): Promise<GetMeetingOutput> {
    const meeting = await this.owned(caller, meetingId)
    const videos = meeting.screenAllowed
      ? await this.deps.prisma.recordingFile.findMany({
          where: { meetingId: meeting.id, kind: 'video' },
          select: { state: true }
        })
      : []
    const tries = meeting.admittedAt ? undefined : (await joinTries(this.deps.prisma, [meeting.id])).get(meeting.id)
    return {
      meetingId: meeting.id,
      code: meeting.meetingCode,
      ...(meeting.title ? { title: meeting.title } : {}),
      state: meeting.state,
      ...(meeting.reason && (meeting.state === 'ended' || meeting.state === 'failed')
        ? { reason: meeting.reason }
        : {}),
      createdAt: meeting.createdAt.toISOString(),
      ...(meeting.admittedAt ? { admittedAt: iso(meeting.admittedAt) } : {}),
      ...(meeting.endedAt ? { endedAt: iso(meeting.endedAt) } : {}),
      ...(meeting.readyAt ? { readyAt: iso(meeting.readyAt) } : {}),
      ...(tries ? { tries } : {}),
      restarts: meeting.restarts,
      // A final pass that failed falls back to the live text (§12.8).
      transcript: meeting.transcriptState === 'failed' ? 'live' : meeting.transcriptState,
      record: meeting.record,
      recording: meeting.recordingState === 'failed' ? 'none' : meeting.recordingState,
      audio: { on: meeting.audioOn && meeting.state === 'in_call' },
      ...(meeting.screenAllowed
        ? {
            screens: {
              on: meeting.screenOn,
              files: videos.filter((file) => file.state === 'ready').length,
              partial: videos.some((file) => file.state === 'failed')
            }
          }
        : {}),
      ...(await this.callNow(meeting))
    }
  }

  /** Who is in the call, shares and speaks: only from a browser that is in the call and still heard from. */
  private async callNow(meeting: Meeting): Promise<Pick<GetMeetingOutput, 'call'>> {
    if (meeting.state !== 'in_call' || !meeting.currentAttemptId) return {}
    const attempt = await this.deps.prisma.meetingAttempt.findUnique({
      where: { id: meeting.currentAttemptId },
      select: { state: true, callNow: true }
    })
    const call = MeetingCallNow.safeParse(attempt?.callNow)
    return attempt?.state === 'in_call' && call.success && (await this.runnerReachable(meeting.currentAttemptId))
      ? { call: call.data }
      : {}
  }

  async leaveMeeting(caller: MeetingSessionTokenClaims, meetingId: string): Promise<{ state: MeetingServiceState }> {
    const meeting = await this.owned(caller, meetingId)
    if (!isLive(meeting.state)) throw new ToolError('not_in_call', 'The meeting is not live.')
    const left = await this.deps.meetings.leave(meeting.id, 'left')
    if (!left || !isLive(left.state)) throw new ToolError('not_in_call', 'The meeting is not live.')
    // The leave is stored and reaches the runner when it is back; the caller learns it has not gone yet (§5.4).
    if (left.currentAttemptId && !(await this.runnerReachable(left.currentAttemptId)))
      throw new ToolError('unavailable', 'The meeting browser cannot be reached now; it will leave once it is back.')
    return { state: left.state }
  }

  /** The console's switches (§14): asks the runner and answers how the switch stands once it acted, or did not in time. */
  async turnFromConsole(
    caller: MeetingSessionTokenClaims,
    what: Switch,
    on: boolean,
    meetingId?: string
  ): Promise<{ meetingId: string; on: boolean }> {
    const meeting = await this.deps.prisma.meeting.findFirst({
      where: { orgId: caller.org, agentId: caller.agt, sessionId: caller.ses, ...(meetingId ? { id: meetingId } : {}) },
      orderBy: { createdAt: 'desc' },
      include: { attempts: { where: { state: 'in_call' } } }
    })
    if (!meeting) throw new ToolError('not_in_call', 'The notetaker is not in a call.')
    return { meetingId: meeting.id, on: (await this.askRunner(meeting, what, on, { by: 'console' })).on }
  }

  /** A switch as the session that answers in the call uses it, for somebody who asked at `askedAtMs` (§7.6). */
  async turnFor(caller: MeetingSessionTokenClaims, what: Switch, input: TurnScreenInput): Promise<TurnScreenOutput> {
    await this.owned(caller, input.meetingId)
    const meeting = await this.deps.prisma.meeting.findUnique({
      where: { id: input.meetingId },
      include: { attempts: { where: { state: 'in_call' } } }
    })
    return await this.askRunner(meeting, what, input.on, { by: 'agent', askedAtMs: input.askedAtMs })
  }

  /** Asks the runner to use a switch, and answers how it stands once the runner acted, or did not in time. */
  private async askRunner(
    meeting: (Meeting & { attempts: MeetingAttempt[] }) | null,
    what: Switch,
    on: boolean,
    { by, askedAtMs }: { by: 'console' | 'agent'; askedAtMs?: number }
  ): Promise<TurnScreenOutput> {
    const attempt = meeting?.attempts.find((a) => a.id === meeting.currentAttemptId)
    if (!meeting || !attempt || meeting.state !== 'in_call')
      throw new ToolError('not_in_call', 'The notetaker is not in a call.')
    if (what === 'screen' && !meeting.screenAllowed)
      throw new ToolError('forbidden', 'This meeting does not record shared screens.')
    const stands = (now: Pick<Meeting, 'audioOn' | 'screenOn'>) => (what === 'audio' ? now.audioOn : now.screenOn)
    // Asked for before this browser was in the call: its restart touched the switch since.
    const spokenAt = askedAtMs === undefined ? undefined : askedAtMs - attempt.clockOffsetMs
    if (spokenAt !== undefined && spokenAt < 0) return { on: stands(meeting), changed: false }
    await this.deps.turn(attempt.podId, attempt.slot, {
      type: what === 'audio' ? 'slot/audio/switch' : 'slot/screen',
      attemptId: attempt.id,
      on,
      by,
      ...(spokenAt === undefined ? {} : { spokenAt })
    })
    const deadline = Date.now() + (this.deps.switchWaitMs ?? SWITCH_WAIT_MS)
    for (;;) {
      const now = stands(
        await this.deps.prisma.meeting.findUniqueOrThrow({
          where: { id: meeting.id },
          select: { audioOn: true, screenOn: true }
        })
      )
      if (now === on || Date.now() >= deadline) return { on: now, changed: now !== stands(meeting) }
      await new Promise((resolve) => setTimeout(resolve, CHAT_POLL_MS))
    }
  }

  async readTranscript(
    caller: MeetingSessionTokenClaims,
    input: { meetingId: string; after?: number | undefined; limit?: number | undefined }
  ): Promise<ReadTranscriptOutput> {
    const meeting = await this.owned(caller, input.meetingId)
    this.notExpired(meeting)
    const version = meeting.transcriptState === 'final' ? 'final' : 'live'
    const limit = input.limit ?? DEFAULT_TRANSCRIPT_LIMIT
    const rows = await this.deps.prisma.transcriptSegment.findMany({
      where: {
        meetingId: meeting.id,
        version,
        // A missed row is an utterance still on its way, or one retried after the call (§7.2).
        kind: { not: 'missed' },
        ...(input.after !== undefined ? { seq: { gt: input.after } } : {})
      },
      orderBy: { seq: 'asc' },
      take: limit + 1
    })
    const page = rows.slice(0, limit)
    const participants = await this.deps.prisma.meetingParticipant.findMany({
      where: { meetingId: meeting.id },
      orderBy: [{ firstSeenAt: 'asc' }, { name: 'asc' }],
      select: { name: true }
    })
    return {
      version,
      segments: page.map((row) =>
        row.kind === 'gap'
          ? {
              seq: row.seq,
              startMs: row.startMs,
              endMs: row.endMs,
              gap: gapReason(row.gapReason)
            }
          : {
              seq: row.seq,
              startMs: row.startMs,
              endMs: row.endMs,
              ...(row.speaker ? { speaker: row.speaker } : {}),
              text: row.text ?? '',
              ...(row.kind === 'chat' ? { chat: true as const, ...(row.own ? { own: true as const } : {}) } : {}),
              ...(row.mentioned ? { mentioned: true as const } : {}),
              ...(row.liveSeq !== null ? { liveSeq: row.liveSeq } : {})
            }
      ),
      ...(rows.length > limit && page.length > 0 ? { next: page[page.length - 1]!.seq } : {}),
      participants: participants.map((p) => p.name)
    }
  }

  async getRecording(caller: MeetingSessionTokenClaims, meetingId: string): Promise<GetRecordingOutput> {
    const meeting = await this.owned(caller, meetingId)
    this.notExpired(meeting)
    if (!meeting.readyAt) throw new ToolError('not_ready', 'The recording is not ready yet.')
    const key = this.deps.secrets.downloadKey()
    if (!key) throw new ToolError('unavailable', 'Downloads are not configured.')
    const files = await this.deps.prisma.recordingFile.findMany({
      where: { meetingId: meeting.id, state: { in: ['ready', 'partial'] } },
      include: { attempt: true },
      orderBy: [{ kind: 'asc' }, { part: 'asc' }, { startMs: 'asc' }, { seq: 'asc' }]
    })
    // A file with nothing but silence is there for the shared screens' player only (§7.5).
    const listed = files
      .map((file) => ({ file, sound: file.kind === 'audio' ? soundOf(file.attempt, file) : undefined }))
      .filter(({ sound }) => sound?.length !== 0)
    const exp = Math.floor(this.deps.clock.now().getTime() / 1000) + this.deps.downloadTtlSec
    const expiresAt = new Date(exp * 1000).toISOString()
    return {
      partial: meeting.recordingState === 'partial' || listed.some(({ file }) => file.state === 'partial'),
      files: listed.map(({ file, sound }) => ({
        kind: file.kind,
        part: file.part,
        ...(file.share !== null ? { share: file.share } : {}),
        ...(file.presenter ? { presenter: file.presenter } : {}),
        ...(file.kind !== 'transcript' && file.startMs !== null ? { startMs: file.startMs } : {}),
        ...(file.kind !== 'transcript' && file.endMs !== null ? { endMs: file.endMs } : {}),
        ...(sound ? { sound } : {}),
        url: signDownloadUrl(this.deps.publicUrl, file.id, exp, key),
        contentType: file.contentType,
        bytes: Number(file.bytes),
        expiresAt
      }))
    }
  }

  /** The daemon's call for saveMeetingNotes (§8.4): from the admission on, the owner session keeps the recording and transcript shown beside its notes. */
  async keepRecording(caller: MeetingSessionTokenClaims, meetingId: string): Promise<KeepRecordingOutput> {
    const meeting = await this.owned(caller, meetingId)
    if (!meeting.admittedAt) throw new ToolError('not_ready', 'The notetaker is not in the call yet.')
    const held = (await this.deps.prisma.recordingFile.findMany({ where: { meetingId: meeting.id } })).filter(isKept)
    // Until it is ready its files are still to come; a meeting whose recording failed still has a transcript to keep beside its notes.
    const over =
      !!meeting.readyAt || !!meeting.purgedAt || (!!meeting.expiresAt && meeting.expiresAt <= this.deps.clock.now())
    if (over && held.length === 0) throw new ToolError('expired', 'The recording and the transcript have been deleted.')
    const files = held.filter(isReadyAudio).length
    // A deployment that cannot keep files says so as a result, so the caller never mistakes an outage for a passed check.
    if (!this.deps.kept) return { kept: false, files }
    try {
      return { kept: true, files: await this.deps.kept.keep(meeting.id) }
    } catch (error) {
      if (error instanceof KeepUnavailableError) return { kept: false, files }
      throw error
    }
  }

  async sendChat(
    caller: MeetingSessionTokenClaims,
    input: { meetingId: string; text: string }
  ): Promise<{ sent: true; at: string }> {
    await this.owned(caller, input.meetingId)
    const { prisma, clock } = this.deps
    // The rate is checked and spent under the meeting's row lock, so two replicas cannot both send.
    const queued = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM meeting WHERE id = ${input.meetingId}::uuid FOR UPDATE`
      const meeting = await tx.meeting.findUniqueOrThrow({ where: { id: input.meetingId } })
      const now = clock.now()
      const text = signedChat(meeting.agentName, input.text)
      const refusal = chatRefusal(meeting, text, now, this.deps.chat)
      if (refusal) return { ok: false as const, refusal }
      await tx.meeting.update({
        where: { id: meeting.id },
        data: { chatSentCount: { increment: 1 }, lastChatAt: now }
      })
      const chat = await tx.chatMessage.create({
        data: {
          meetingId: meeting.id,
          kind: 'agent',
          text,
          state: 'queued',
          createdAt: now
        }
      })
      const attempt = meeting.currentAttemptId
        ? await tx.meetingAttempt.findUnique({ where: { id: meeting.currentAttemptId } })
        : null
      return { ok: true as const, chatId: chat.id, attempt }
    })
    if (!queued.ok) throw chatError(queued.refusal, this.deps.chat.maxChars)
    const deadline =
      Date.now() + Math.min(this.deps.chatResultTimeoutMs ?? CHAT_DELIVERY_WINDOW_MS, CHAT_DELIVERY_WINDOW_MS)
    // The kick is best effort: a runner's next heartbeat also delivers the message, and the wait below withdraws it either way.
    if (queued.attempt) void this.deps.kick(queued.attempt.podId, queued.attempt.slot).catch(() => undefined)
    return this.awaitChat(queued.chatId, deadline)
  }

  /** Waits for the runner's result, which any replica may store; a message never confirmed is withdrawn. */
  private async awaitChat(chatId: string, deadline: number): Promise<{ sent: true; at: string }> {
    for (;;) {
      const chat = await this.deps.prisma.chatMessage.findUnique({ where: { id: chatId } })
      if (chat?.state === 'sent') return { sent: true, at: (chat.sentAt ?? this.deps.clock.now()).toISOString() }
      if (chat?.state === 'failed') {
        if (chat.failCode === 'chat_disabled') throw new ToolError('chat_disabled', 'The host has turned chat off.')
        if (chat.failCode === 'not_in_call') throw new ToolError('not_in_call', 'The meeting is not live.')
        throw new ToolError('unavailable', 'The message could not be posted.')
      }
      if (Date.now() >= deadline) {
        await this.deps.prisma.chatMessage.updateMany({
          where: { id: chatId, state: 'queued' },
          data: { state: 'failed', failCode: 'timeout' }
        })
        throw new ToolError('unavailable', 'The meeting browser did not confirm the message.')
      }
      await new Promise((resolve) => setTimeout(resolve, CHAT_POLL_MS))
    }
  }

  /** The meeting when the caller's session owns it (§3.2): another organization or agent finds nothing, another session is refused. */
  private async owned(caller: MeetingSessionTokenClaims, meetingId: string): Promise<Meeting> {
    const meeting = await this.deps.meetings.get(meetingId)
    if (!meeting || meeting.orgId !== caller.org || meeting.agentId !== caller.agt)
      throw new ToolError('not_found', 'No such meeting.')
    if (meeting.sessionId !== caller.ses)
      throw new ToolError('forbidden', 'Only the conversation that started this meeting may use it.')
    return meeting
  }

  private notExpired(meeting: Meeting): void {
    const now = this.deps.clock.now()
    if (meeting.purgedAt || (meeting.expiresAt && meeting.expiresAt <= now))
      throw new ToolError('expired', "The meeting's recording and transcript have been deleted.")
  }

  private async runnerReachable(attemptId: string): Promise<boolean> {
    const attempt = await this.deps.prisma.meetingAttempt.findUnique({ where: { id: attemptId } })
    if (!attempt) return true
    const slot = await this.deps.prisma.podSlot.findUnique({
      where: { podId_slot: { podId: attempt.podId, slot: attempt.slot } }
    })
    const seen = this.deps.clock.now().getTime() - this.deps.unreachableSec * 1000
    return !!slot?.lastSeenAt && slot.lastSeenAt.getTime() >= seen
  }
}

function chatError(refusal: 'not_in_call' | 'too_long' | 'rate_limited', maxChars: number): ToolError {
  switch (refusal) {
    case 'not_in_call':
      return new ToolError('not_in_call', 'The meeting is not live.')
    case 'too_long':
      return new ToolError(
        'too_long',
        `The message is over ${maxChars} characters, the agent's name in front of it included.`
      )
    case 'rate_limited':
      return new ToolError('rate_limited', 'Too many messages; wait before sending another.')
  }
}

/** A stored gap's reason as the tool names it; an unknown one reads as a restart. The end of a lost call reads as not transcribed, which tells the agent that its notes miss a part (§8.5). */
export const gapReason = (reason: string | null): (typeof TRANSCRIPT_GAP_REASONS)[number] =>
  reason === 'call_lost'
    ? 'transcription_failed'
    : (TRANSCRIPT_GAP_REASONS as readonly (string | null)[]).includes(reason)
      ? (reason as (typeof TRANSCRIPT_GAP_REASONS)[number])
      : 'browser_restarted'
