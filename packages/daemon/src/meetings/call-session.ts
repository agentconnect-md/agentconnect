// The daemon's side of a meeting's session (google-meeting-service.md §8.5): where it is, one round as a turn of it, and the lines the daemon writes itself.
import { CALL_COORDINATE_PREFIX, parseOrgRefusal } from '@agentconnect.md/protocol'
import type { NormalizedMessage } from '../messages/normalized.js'
import { SYSTEM_SENDER_NAME, SYSTEM_SENDERS } from '../messages/system-senders.js'
import { startFailureDetail } from '../daemon/text.js'
import type { CallMeta } from '../daemon/turn-types.js'
import { sessionWakeFields } from '../session/reply-route.js'
import { callCoordinate } from '../session/subsession-coordinate.js'
import { sessionKey, type SessionRecord } from '../store/local-store.js'
import type { CallAnswer } from './call-rounds.js'

/** The title a meeting's session is opened with, which the console shows until the meeting's notes have one. */
export const meetingSessionTitle = (code: string | undefined): string =>
  code ? `Google Meet ${code}` : 'Google Meeting'

/** Where a meeting's session is: its message coordinates. */
export type MeetingPlace = Pick<
  NormalizedMessage,
  'platform' | 'channel' | 'thread' | 'transportScope' | 'isDm' | 'isGroupDm'
>

/** The place of a session opened for a meeting, beside the conversation that asked for it (§8.5). */
export function meetingPlaceBeside(
  asker: Pick<NormalizedMessage, 'platform' | 'channel' | 'transportScope'>,
  id: string
): MeetingPlace {
  return {
    platform: asker.platform,
    channel: asker.channel,
    thread: callCoordinate(id),
    ...(asker.transportScope ? { transportScope: asker.transportScope } : {}),
    isDm: false
  }
}

/** The place of a console join's conversation, which is the meeting's session itself (§14). */
export function consoleMeetingPlace(conversationId: string): MeetingPlace {
  return { platform: 'webchat', channel: conversationId, thread: `webchat:${conversationId}`, isDm: true }
}

export function meetingSessionKey(place: MeetingPlace, agentId: string): string {
  return sessionKey(place.platform, place.channel, place.thread!, agentId, place.transportScope)
}

const BESIDE_KEY = new RegExp(`^([^:]+):(.+):(${CALL_COORDINATE_PREFIX}[^:]+):([^:]+)(?::(.+))?$`)
const CONSOLE_KEY = /^webchat:([^:]+):webchat:\1:/

/** The place a meeting's session key was made from; undefined for a key of any other form. */
export function meetingPlaceOf(key: string): MeetingPlace | undefined {
  const console = CONSOLE_KEY.exec(key)
  if (console) return consoleMeetingPlace(console[1]!)
  const [, platform, channel, thread, , transportScope] = BESIDE_KEY.exec(key) ?? []
  if (!platform || !channel || !thread) return undefined
  return { platform, channel, thread, ...(transportScope ? { transportScope } : {}), isDm: false }
}

/** A message of the daemon's to a meeting's session; only the last turn answers in the conversation. */
export function meetingMessage(
  place: MeetingPlace,
  turn: NonNullable<NormalizedMessage['meetingTurn']>,
  text: string,
  at: { deliveryId: string; ts: string },
  code?: string
): NormalizedMessage {
  return {
    msgId: at.deliveryId,
    traceId: at.deliveryId,
    transcriptTs: at.ts,
    source: 'system',
    ...place,
    sender: { id: SYSTEM_SENDERS.meeting, name: SYSTEM_SENDER_NAME, isBot: true },
    text,
    initialSessionTitle: meetingSessionTitle(code),
    opensMeeting: true,
    meetingTurn: turn,
    ...(turn === 'last' ? {} : { headless: true }),
    mentionedBots: [],
    trigger: 'auto'
  }
}

/** A conversation as the message a line of the daemon's answers there. */
export function ownerMessage(owner: SessionRecord, id: string, ts: string): NormalizedMessage {
  return {
    msgId: id,
    traceId: id,
    transcriptTs: ts,
    source: 'system',
    platform: owner.platform,
    ...sessionWakeFields(owner),
    ...(owner.transportScope ? { transportScope: owner.transportScope } : {}),
    sender: { id: SYSTEM_SENDERS.meeting, name: SYSTEM_SENDER_NAME, isBot: true },
    text: '',
    mentionedBots: [],
    trigger: 'auto'
  }
}

export interface CallTurnsPort {
  /** Run one turn of a meeting's session: the ACP session id once it ended, null when it was refused or stopped. */
  dispatch(
    msg: NormalizedMessage,
    callMeta: CallMeta,
    turn: { onReply(text: string, cut: boolean): Promise<void>; onTurnStarted(): void }
  ): Promise<string | null>
  stop(key: string): Promise<unknown>
  /** Whether the turn is in a tool call that may be changing something. */
  changing(key: string): boolean
  /** A failure as a person may read it, the agent's secrets masked. */
  reason(agentId: string, error: unknown): string
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(timer: unknown): void
}

/** How often a stop looks whether the call it waits for has ended. */
const STOP_POLL_MS = 250

interface CallTurn {
  done: Promise<unknown>
  stop(): void
}

/** The rounds that run now, one at most for each meeting's session. */
export class CallTurns {
  private readonly turns = new Map<string, CallTurn>()

  constructor(private readonly port: CallTurnsPort) {}

  /** Run one round, stopped `timeoutMs` after it began. */
  async ask(
    key: string,
    msg: NormalizedMessage,
    callMeta: CallMeta,
    round: { timeoutMs: number; onStarted(): void; onReply(text: string): Promise<void> }
  ): Promise<CallAnswer> {
    let reply: { text: string; cut: boolean } | undefined
    let started = false
    let stopped = false
    let timedOut = false
    let timer: unknown
    const stopTurn = () => void this.port.stop(key).catch(() => undefined)
    const stop = () => {
      stopped = true
      if (started) stopTurn()
    }
    const turn = this.port
      .dispatch(msg, callMeta, {
        onReply: async (text, cut) => {
          reply = { text, cut }
          if (!cut) await round.onReply(text)
        },
        onTurnStarted: () => {
          started = true
          round.onStarted()
          // A member's turn may run before this one, so the time counts from here.
          timer = this.port.setTimeout(() => {
            timedOut = true
            stop()
          }, round.timeoutMs)
          // A stop that came before there was a turn to stop is made again.
          if (stopped) stopTurn()
        }
      })
      .then(
        (sessionId): CallAnswer => {
          if (sessionId !== null && reply && !reply.cut) return { kind: 'reply', text: reply.text }
          if (timedOut) return { kind: 'timeout' }
          if (stopped) return { kind: 'stopped' }
          // Codex ends its turn when a patch is refused, so what it said before that is no answer.
          if (reply?.cut)
            return {
              kind: 'failed',
              reason: 'the agent stopped before it answered, as when it asks for a tool it may not use.'
            }
          return { kind: 'failed', reason: started ? 'it was stopped.' : 'the agent is not taking work now.' }
        },
        (error: unknown): CallAnswer => {
          if (timedOut) return { kind: 'timeout' }
          const reason = this.port.reason(callMeta.callFrom, error)
          const refusal = parseOrgRefusal(reason)
          // An organization out of credits is told each time, as a failing model is; a session that cannot open, once.
          return started || refusal
            ? { kind: 'failed', reason: refusal?.sentence ?? startFailureDetail(reason) }
            : { kind: 'closed', reason: startFailureDetail(reason) }
        }
      )
      .finally(() => {
        if (timer !== undefined) this.port.clearTimeout(timer)
      })
    const entry: CallTurn = { done: turn, stop }
    this.turns.set(key, entry)
    try {
      return await turn
    } finally {
      if (this.turns.get(key) === entry) this.turns.delete(key)
    }
  }

  /** Stop the session's round, if one runs, once no call in it may be changing something. */
  async quiet(key: string): Promise<void> {
    const turn = this.turns.get(key)
    if (!turn) return
    let ended = false
    const done = turn.done.catch(() => undefined).then(() => void (ended = true))
    while (!ended && this.port.changing(key))
      await Promise.race([done, new Promise<void>((resolve) => this.port.setTimeout(resolve, STOP_POLL_MS))])
    if (!ended) turn.stop()
    await done
  }
}
