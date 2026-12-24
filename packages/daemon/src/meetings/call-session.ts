// The daemon's side of a meeting's in-call session (google-meeting-service.md §8.5): asking it one round, telling its owner conversation, and closing it.
import { parseOrgRefusal } from '@agentconnect.md/protocol'
import type { NormalizedMessage } from '../messages/normalized.js'
import { SYSTEM_SENDER_NAME, SYSTEM_SENDERS } from '../messages/system-senders.js'
import { startFailureDetail } from '../daemon/text.js'
import type { CallMeta } from '../daemon/turn-types.js'
import { sessionWakeFields } from '../session/reply-route.js'
import { callCoordinate, isCallSessionKey } from '../session/subsession-coordinate.js'
import { sessionKey, type SessionRecord } from '../store/local-store.js'
import type { CallAnswer } from './call-rounds.js'

/** The title a meeting's in-call session is listed under. */
export const CALL_SESSION_TITLE = 'Questions in the call'

/** The logical key of a meeting's in-call session, beside its owner session. */
export function callSessionKey(owner: SessionRecord, meetingId: string): string {
  return sessionKey(
    owner.platform,
    owner.channel,
    callCoordinate(meetingId),
    owner.agentId,
    owner.transportScope ?? undefined
  )
}

/** One round's message to the in-call session: the daemon's own, posted nowhere. */
export function callRoundMessage(
  owner: SessionRecord,
  meetingId: string,
  prompt: string,
  at: { deliveryId: string; ts: string }
): NormalizedMessage {
  return {
    msgId: at.deliveryId,
    traceId: at.deliveryId,
    transcriptTs: at.ts,
    source: 'system',
    platform: owner.platform,
    channel: owner.channel,
    thread: callCoordinate(meetingId),
    ...(owner.transportScope ? { transportScope: owner.transportScope } : {}),
    sender: { id: SYSTEM_SENDERS.meeting, name: SYSTEM_SENDER_NAME, isBot: true },
    text: prompt,
    initialSessionTitle: CALL_SESSION_TITLE,
    headless: true,
    isDm: false,
    mentionedBots: [],
    trigger: 'auto'
  }
}

/** The owner conversation as the message a record line answers. */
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

export interface CallSessionPort {
  /** Run one turn of the in-call session: the ACP session id once it ended, null when it was refused or stopped. */
  dispatch(
    msg: NormalizedMessage,
    callMeta: CallMeta,
    turn: { onReply(text: string, cut: boolean): void; onTurnStarted(): void }
  ): Promise<string | null>
  stop(key: string): Promise<unknown>
  /** A failure as a person may read it, the agent's secrets masked. */
  reason(agentId: string, error: unknown): string
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(timer: unknown): void
}

/** Live turns of in-call sessions, so closing one waits for its turn to end. */
export class CallSessions {
  private readonly turns = new Map<string, { done: Promise<CallAnswer>; stop(): void }>()

  constructor(private readonly port: CallSessionPort) {}

  /** Ask one question, stopped after `timeoutMs`; the answer never waits for the stopped turn to wind down. */
  async ask(key: string, msg: NormalizedMessage, callMeta: CallMeta, timeoutMs: number): Promise<CallAnswer> {
    let text = ''
    let started = false
    let cut = false
    let dispatched = false
    let stopped = false
    const stopTurn = () => void this.port.stop(key).catch(() => undefined)
    const stop = () => {
      stopped = true
      if (dispatched) stopTurn()
    }
    // A turn stopped for its time is let end first, or this one would be dropped with it.
    const turn = (this.turns.get(key)?.done ?? Promise.resolve())
      .then(async () => {
        // One stopped while it waited never runs.
        if (stopped) return null
        dispatched = true
        return await this.port.dispatch(msg, callMeta, {
          onReply: (reply, early) => ([text, cut] = [reply, early]),
          onTurnStarted: () => {
            started = true
            // A stop that came before there was a turn to stop is made again.
            if (stopped) stopTurn()
          }
        })
      })
      .then(
        (sessionId): CallAnswer =>
          // Codex ends its turn when a patch is refused, so what it said before that is no answer.
          cut
            ? {
                kind: 'failed',
                reason: 'the agent stopped before it answered, as when it asks for a tool it may not use.'
              }
            : sessionId !== null
              ? { kind: 'reply', text, sources: [] }
              : {
                  kind: 'failed',
                  reason: started || stopped ? 'it was stopped.' : 'the agent is not taking work now.'
                },
        (error: unknown): CallAnswer => {
          const reason = this.port.reason(callMeta.callFrom, error)
          const refusal = parseOrgRefusal(reason)
          // An organization out of credits is told each time, as a failing model is; a session that cannot open, once.
          return started || refusal
            ? { kind: 'failed', reason: refusal?.sentence ?? startFailureDetail(reason) }
            : { kind: 'closed', reason: startFailureDetail(reason) }
        }
      )
    const entry = { done: turn, stop }
    this.turns.set(key, entry)
    void turn.finally(() => {
      if (this.turns.get(key) === entry) this.turns.delete(key)
    })
    let timer: unknown
    const timeout = new Promise<CallAnswer>((resolve) => {
      timer = this.port.setTimeout(() => {
        resolve({ kind: 'timeout', sources: [] })
        stop()
      }, timeoutMs)
    })
    try {
      return await Promise.race([turn, timeout])
    } finally {
      this.port.clearTimeout(timer)
    }
  }

  /** Stop the session's turn, if one runs, and wait for its end. */
  async quiet(key: string): Promise<void> {
    if (!isCallSessionKey(key)) return
    const turn = this.turns.get(key)
    if (!turn) return
    turn.stop()
    await turn.done
  }
}
