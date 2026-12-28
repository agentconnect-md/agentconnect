// The relay's waiting voice calls (webchat-voice-input.md §4.2): one entry for each forwarded `transcribe`, so its answer reaches the connection that asked and no other.
import { randomUUID } from 'node:crypto'
import type { Clock, TimerHandle } from '@agentconnect.md/connection'
import type { RdChat, WebchatVoiceOutcome, WebchatVoiceReason } from '@agentconnect.md/protocol'

/** How long the relay waits for the answer once the daemon has acked; the daemon gives up at 25 seconds from the same ack. */
export const VOICE_ANSWER_TIMEOUT_MS = 30_000

/** The browser connection a call's answer is handed to. */
export interface VoiceCallSink {
  onVoiceResult(callId: string, outcome: WebchatVoiceOutcome): void
}

interface Entry {
  sink: VoiceCallSink
  /** The `callId` the browser used, put back on the answer. */
  callId: string
  chatId: string
  /** The daemon link the op was sent on; an answer from any other is dropped. */
  link: object
  timer?: TimerHandle
}

export class WebchatVoiceCalls {
  // Keyed by an id the relay mints: a browser's `callId` is not unique across connections, nor over time.
  private readonly byId = new Map<string, Entry>()
  private readonly bySink = new Map<VoiceCallSink, string>()

  constructor(private readonly clock: Clock) {}

  /** Record a call about to go out on `link` and mint the id it goes under; undefined while this connection's one call waits. */
  open(sink: VoiceCallSink, callId: string, chatId: string, link: object): string | undefined {
    if (this.bySink.has(sink)) return undefined
    const id = randomUUID()
    this.byId.set(id, { sink, callId, chatId, link })
    this.bySink.set(sink, id)
    return id
  }

  /** The op is being sent on another link, the duty holder's; its answer comes from there. */
  moveTo(id: string, link: object): void {
    const entry = this.byId.get(id)
    if (entry) entry.link = link
  }

  /** The daemon admitted the call: its 25 seconds run from here, and so do the relay's 30. */
  acked(id: string): void {
    const entry = this.byId.get(id)
    if (!entry || entry.timer !== undefined) return
    entry.timer = this.clock.setTimeout(() => this.fail(id, 'failed'), VOICE_ANSWER_TIMEOUT_MS)
  }

  /** Answer a waiting call from the relay itself; a call already answered is left alone. */
  fail(id: string, reason: WebchatVoiceReason): void {
    const entry = this.take(id)
    entry?.sink.onVoiceResult(entry.callId, { ok: false, reason })
  }

  /** A daemon's `transcribe_result`: to its entry's connection, with the browser's `callId` back on it, or nowhere. */
  answer(chat: RdChat, link: object | undefined): void {
    const event = chat.event.kind === 'output' ? chat.event.output.event : undefined
    if (event?.kind !== 'transcribe_result') return
    const entry = this.byId.get(event.callId)
    if (!entry || entry.link !== link || entry.chatId !== chat.chatId) return
    this.take(event.callId)
    entry.sink.onVoiceResult(entry.callId, event.outcome)
  }

  /** The browser connection closed: its call is forgotten, and a late answer finds no entry. */
  closeSink(sink: VoiceCallSink): void {
    const id = this.bySink.get(sink)
    if (id !== undefined) this.take(id)
  }

  /** A daemon link closed: every call waiting on it is answered `failed`, since its answer can no longer come. */
  closeLink(link: object): void {
    for (const [id, entry] of [...this.byId]) if (entry.link === link) this.fail(id, 'failed')
  }

  size(): number {
    return this.byId.size
  }

  /** Remove an entry and stop its clock; the id is never used again. */
  private take(id: string): Entry | undefined {
    const entry = this.byId.get(id)
    if (!entry) return undefined
    this.byId.delete(id)
    this.bySink.delete(entry.sink)
    if (entry.timer !== undefined) this.clock.clearTimeout(entry.timer)
    return entry
  }
}
