/**
 * `RelayBrowserConnection` — the per-socket actor for a browser playground webchat
 * conversation (shared-bot-relay.md §7.2 / §10, webchat-multi-agents.md §5/§6).
 * One socket == one conversation, which may have SEVERAL participant agents on
 * different daemons.
 *
 * It speaks the browser-facing, type-tagged webchat envelope. The browser sends
 * `{text, turnId, thread?, mentions?, targets?, attachments?, runtime?, timeZone?}` (a turn) or
 * `{type:'resume'|'attach'|'set_model'|'set_effort'|'set_permission_mode'|'set_fast'|'new_session'|'cancel'}`,
 * and the relay sends `{type:'ready'|'output'|'done'|'ack'|'resumed'|'attached'|'new_session'|'post'|'resync'|'error'}`.
 * A turn fans out as one pre-addressed `rd/msg(webchat)` per targeted agent's
 * daemon (targets are validated against the verified roster) plus a transcript-only
 * `context` copy to every other participant's daemon; each `rd/chat` chunk a daemon
 * streams back is translated to `{type:'output'|'done'}` (agent-attributed).
 *
 * Daemon placements are resolved once at connect (the token's verified roster); if a
 * participant's daemon has no live rd/* socket on THIS relay its target fails with a
 * per-agent nack.
 */
import { randomUUID } from 'node:crypto'
import { selectTurnTargets } from '@agentconnect.md/activation-policy'
import { attachmentMention } from '@agentconnect.md/message'
import {
  RelayWebchatOp,
  WEBCHAT_UPLOADS_FEATURE,
  RD_WEBCHAT_ATTACH_V1,
  RD_WEBCHAT_THREAD_SCOPE_V1,
  RD_WEBCHAT_VOICE_V1,
  type RdChat,
  type RdWebchatPost,
  type RdWebchatImageUpdate,
  type RdWebchatPromptSuggestion,
  WEBCHAT_IMAGES_FEATURE,
  WEBCHAT_THREADS_FEATURE,
  WEBCHAT_NEW_SESSION_FEATURE,
  WEBCHAT_VOICE_FEATURE,
  CONTINUATION_THREADS_FEATURE,
  WebchatTimeZone,
  WebchatVoiceCallId,
  type WebchatPost,
  type WebchatRemoteMcpEntitlement,
  type WebchatVoiceOutcome,
  type WebchatVoiceReason
} from '@agentconnect.md/protocol'
import type { ServerTransport } from '@agentconnect.md/connection'
import type { RelayDaemonConnection } from './relay-daemon-connection.js'
import type { ChatSink } from './webchat-router.js'
import type { VoiceCallSink, WebchatVoiceCalls } from './webchat-voice.js'
import type { Logger } from './log.js'
import {
  deliverWebchatMsg,
  deliveryFailureDiagnostic,
  resolveWebchatDaemon,
  webchatRdMsg,
  type WebchatConversationBinding,
  type WebchatParticipant
} from './webchat-daemon-bridge.js'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** One conversation participant, as verified by the CP at connect. */
export type BrowserConnParticipant = WebchatParticipant

export interface RelayBrowserConnDeps {
  /** The conversation id (== chatId == sessionKey); fresh or resumed. */
  chatId: string
  /** The primary participant (the token's compatibility agent). */
  agentId: string
  /** The conversation's full verified roster (always includes the primary). */
  participants: BrowserConnParticipant[]
  /** Display handle for the transcript author line (from the verified token). */
  user: string
  /** The author's stable CP principal (from the same verdict). Recipients record it as
   *  the transcript sender, so `user` staying mutable costs nothing. */
  userId?: string
  /** The author's public avatar URL (from the same verdict); a Slack mirror posts under it. */
  userPicture?: string
  /** The author's linked chat identities (from the same verdict); a continuation addresses them on its own platform. */
  userIdentities?: string[]
  /** The author is a person who signed in interactively (from the same verdict); never browser input. */
  signedInPerson?: boolean
  /** Session-targeted continuation: the CP-verified target ACP session id from
   *  the verdict, stamped verbatim onto every rd/msg. Never browser input. */
  targetSessionId?: string
  /** Non-secret MCP entitlement from the verified CP result, never browser input. */
  remoteMcp?: WebchatRemoteMcpEntitlement
  /** Resolve a live rd/* connection to a participant's daemon (absent if it dropped). */
  daemonConnFor: (daemonId: string) => RelayDaemonConnection | undefined
  /** Any live duty-governed pool connection, tried when the recorded daemon is gone (a rollout
   *  replaced it): the member claims the duty on receipt or names the holder (§4.4). */
  rendezvousDaemonConn?: () => { daemonId: string; conn: RelayDaemonConnection } | undefined
  register: (chatId: string, sink: ChatSink) => void
  unregister: (chatId: string, sink: ChatSink) => void
  /** The relay's waiting voice calls, shared with the router that places their answers. */
  voice: WebchatVoiceCalls
  log: Logger
}

/** A parsed browser op plus the relay-level targeting the envelope carried. */
export interface ParsedBrowserOp {
  op: RelayWebchatOp
  /** `turn` only: the agents this turn activates (composer-computed ladder,
   *  webchat-multi-agents.md §4.2). Validated against the roster before fan-out. */
  targets?: string[]
}

function uuidArray(value: unknown, max: number): string[] | undefined {
  if (!Array.isArray(value) || value.length === 0 || value.length > max) return undefined
  const out: string[] = []
  for (const entry of value) {
    if (typeof entry !== 'string' || !UUID_RE.test(entry)) return undefined
    const id = entry.toLowerCase()
    if (!out.includes(id)) out.push(id)
  }
  return out
}

/** A probe's or cancel's scope: a webchat root, `null` for the conversation's root, absent for both; null when malformed. */
function threadScopeOf(thread: unknown): { thread?: string | null } | null {
  if (thread === undefined) return {}
  if (thread === null) return { thread: null }
  return typeof thread === 'string' && UUID_RE.test(thread) ? { thread: thread.toLowerCase() } : null
}

/** A refused frame's `type` and top-level field names, never their values, for the relay log. */
function frameShape(frame: unknown): string {
  if (typeof frame !== 'object' || frame === null || Array.isArray(frame)) return 'not an object'
  const m = frame as Record<string, unknown>
  const name = (s: string): string => (/^[A-Za-z_]{1,32}$/.test(s) ? s : '?')
  const type = typeof m.type === 'string' ? name(m.type) : 'none'
  const keys = Object.keys(m).slice(0, 16).map(name)
  return `type ${type}; fields ${keys.join(',') || 'none'}`
}

/** The `callId` of a frame that is a voice call, whatever else is wrong with it; undefined when it names no call to answer. */
function voiceCallIdOf(frame: unknown): string | undefined {
  if (typeof frame !== 'object' || frame === null) return undefined
  const m = frame as Record<string, unknown>
  // The protocol's own check, not a looser one: the answer rides this id as a turn id the browser decodes.
  const callId = m.type === 'transcribe' ? WebchatVoiceCallId.safeParse(m.callId) : undefined
  return callId?.success ? callId.data : undefined
}

/** Parse a browser envelope into a webchat op (+ targeting), or null if unrecognized. */
export function parseBrowserFrame(
  msg: unknown,
  user: string,
  userId?: string,
  userPicture?: string,
  userIdentities?: string[],
  /** The conversation continues a session, whose coordinator's platform threads a turn may name. */
  continued = false,
  /** The verdict says a person signed in; a turn the browser sends carries it, an MCP App's message never does. */
  signedInPerson = false
): ParsedBrowserOp | null {
  if (typeof msg !== 'object' || msg === null) return null
  const m = msg as Record<string, unknown>
  // A bare message envelope (no type) or {type:'message', ...} is a turn.
  if (
    (m.type === undefined || m.type === 'message') &&
    (typeof m.text === 'string' || Array.isArray(m.attachments) || Array.isArray(m.files))
  ) {
    const mentions = m.mentions !== undefined ? uuidArray(m.mentions, 16) : undefined
    // Only a continued session's turn may name a platform thread; a conversation's own threads are its posts' UUIDs.
    const uuidThread = typeof m.thread === 'string' && UUID_RE.test(m.thread)
    if (m.thread !== undefined && !uuidThread && !continued) return null
    const parsed = RelayWebchatOp.safeParse({
      op: 'turn',
      text: typeof m.text === 'string' ? m.text : '',
      user,
      ...(userId ? { userId } : {}),
      ...(userPicture ? { userPicture } : {}),
      ...(userIdentities?.length ? { userIdentities } : {}),
      ...(signedInPerson ? { signedInPerson } : {}),
      ...(m.turnId !== undefined ? { turnId: m.turnId } : {}),
      // Shape only: a malformed thread refuses the turn rather than posting the reply at the root.
      ...(m.thread !== undefined ? { thread: uuidThread ? (m.thread as string).toLowerCase() : m.thread } : {}),
      ...(mentions ? { mentions } : {}),
      ...(m.attachments !== undefined ? { attachments: m.attachments } : {}),
      // Uploaded-file references only; the bytes went browser → bucket and never cross this socket.
      ...(m.files !== undefined ? { files: m.files } : {}),
      ...(m.runtime !== undefined ? { runtime: m.runtime } : {}),
      ...(m.worktree !== undefined ? { worktree: m.worktree } : {}),
      ...(m.steer === true ? { steer: true } : {}),
      // A malformed zone is left out rather than costing the turn.
      ...(WebchatTimeZone.safeParse(m.timeZone).success ? { timeZone: m.timeZone as string } : {})
    })
    if (!parsed.success || parsed.data.op !== 'turn') return null
    const targets = m.targets !== undefined ? uuidArray(m.targets, 16) : undefined
    return { op: parsed.data, ...(targets ? { targets } : {}) }
  }
  switch (m.type) {
    case 'resume':
      return Number.isInteger(m.afterIndex) &&
        (m.afterIndex as number) >= -1 &&
        typeof m.turnId === 'string' &&
        Number.isSafeInteger(m.generation) &&
        (m.generation as number) >= 1 &&
        (m.agentId === undefined || (typeof m.agentId === 'string' && UUID_RE.test(m.agentId)))
        ? {
            op: {
              op: 'resume',
              turnId: m.turnId,
              ...(typeof m.agentId === 'string' ? { agentId: m.agentId.toLowerCase() } : {}),
              generation: m.generation as number,
              afterIndex: m.afterIndex as number
            }
          }
        : null
    case 'attach': {
      // Cold-load probe: name the live stream for (conversation, agent), in one thread or at the root when `thread` says so.
      const scope = threadScopeOf(m.thread)
      return (m.agentId === undefined || (typeof m.agentId === 'string' && UUID_RE.test(m.agentId))) && scope
        ? {
            op: {
              op: 'attach',
              ...(typeof m.agentId === 'string' ? { agentId: m.agentId.toLowerCase() } : {}),
              ...scope
            }
          }
        : null
    }
    case 'set_model':
      return typeof m.model === 'string' ? { op: { op: 'set_model', model: m.model } } : null
    case 'set_effort':
      return typeof m.effort === 'string' ? { op: { op: 'set_effort', effort: m.effort } } : null
    case 'set_permission_mode':
      return typeof m.permissionMode === 'string'
        ? { op: { op: 'set_permission_mode', permissionMode: m.permissionMode } }
        : null
    case 'set_fast':
      return typeof m.fastMode === 'boolean' ? { op: { op: 'set_fast', fastMode: m.fastMode } } : null
    case 'new_session':
      return { op: { op: 'new_session', ...(userId ? { userId } : {}) } }
    case 'cancel': {
      const scope = threadScopeOf(m.thread)
      return (m.agentId === undefined || (typeof m.agentId === 'string' && UUID_RE.test(m.agentId))) && scope
        ? {
            op: {
              op: 'cancel',
              ...(typeof m.agentId === 'string' ? { agentId: m.agentId.toLowerCase() } : {}),
              ...scope
            }
          }
        : null
    }
    case 'elicitation_choice': {
      // The answer to an in-band elicitation card. `value: null` is Dismiss, an array is a
      // multi-select's chosen list, a number answers a numeric field, and a string is a picked
      // option or typed text; the daemon matches the requestId against its own pending card and
      // re-checks the value against the constraints that card carried.
      const listed = Array.isArray(m.value) && m.value.every((v) => typeof v === 'string')
      const scalar = typeof m.value === 'string' || (typeof m.value === 'number' && Number.isFinite(m.value))
      // A multi-field form card answers with one value per field, keyed by property name; the
      // daemon checks the keys against the card it posted, and each value against that field.
      // An EMPTY record is a real answer — every field optional and left alone — so it is not
      // filtered out here; the zod parse below still bounds how large one may be.
      const record = !!m.value && typeof m.value === 'object' && !Array.isArray(m.value)
      if (typeof m.requestId !== 'string' || (!scalar && !record && m.value !== null && !listed)) return null
      if (m.agentId !== undefined && !(typeof m.agentId === 'string' && UUID_RE.test(m.agentId))) return null
      const parsed = RelayWebchatOp.safeParse({
        op: 'elicitation_choice',
        requestId: m.requestId,
        value: m.value,
        ...(typeof m.agentId === 'string' ? { agentId: m.agentId.toLowerCase() } : {})
      })
      return parsed.success ? { op: parsed.data } : null
    }
    case 'app_rpc': {
      // One MCP App view's request. Only the four host methods the daemon serves reach a wire
      // (webchat-mcp-apps.md §7.3) — the rest of the extension's view→host surface is answered
      // in the browser — and the union below is what admits them. The author is stamped from the
      // relay's OWN verified verdict, never from the frame: the page asking is agent-authored.
      if (typeof m.appId !== 'string' || typeof m.callId !== 'string') return null
      if (m.agentId !== undefined && !(typeof m.agentId === 'string' && UUID_RE.test(m.agentId))) return null
      const parsed = RelayWebchatOp.safeParse({
        op: 'app_rpc',
        appId: m.appId,
        callId: m.callId,
        rpc: m.rpc,
        user,
        ...(userId ? { userId } : {}),
        ...(typeof m.agentId === 'string' ? { agentId: m.agentId.toLowerCase() } : {})
      })
      return parsed.success ? { op: parsed.data } : null
    }
    case 'fill_submit': {
      // A Fill card's answer (computer-form-fill-and-vault.md §6): values pass through to the daemon and are never logged here.
      // The author comes from the relay's verified verdict, so the daemon can check who answered the card.
      if (m.agentId !== undefined && !(typeof m.agentId === 'string' && UUID_RE.test(m.agentId))) return null
      const parsed = RelayWebchatOp.safeParse({
        op: 'fill_submit',
        requestId: m.requestId,
        ...(m.values !== undefined ? { values: m.values } : {}),
        ...(m.cancel === true ? { cancel: true } : {}),
        user,
        ...(userId ? { userId } : {}),
        ...(userIdentities?.length ? { userIdentities } : {}),
        ...(typeof m.agentId === 'string' ? { agentId: m.agentId.toLowerCase() } : {})
      })
      return parsed.success ? { op: parsed.data } : null
    }
    case 'fill_open': {
      // Opens a chat-asked Fill card in the console; the daemon answers only the person who asked.
      if (m.agentId !== undefined && !(typeof m.agentId === 'string' && UUID_RE.test(m.agentId))) return null
      const parsed = RelayWebchatOp.safeParse({
        op: 'fill_open',
        requestId: m.requestId,
        user,
        ...(userId ? { userId } : {}),
        ...(userIdentities?.length ? { userIdentities } : {}),
        ...(typeof m.agentId === 'string' ? { agentId: m.agentId.toLowerCase() } : {})
      })
      return parsed.success ? { op: parsed.data } : null
    }
    case 'transcribe': {
      // One dictated clip (webchat-voice-input.md §4.1). The user is stamped from the relay's own verdict; the schema bounds the clip.
      const parsed = RelayWebchatOp.safeParse({
        op: 'transcribe',
        callId: m.callId,
        audio: m.audio,
        user,
        ...(userId ? { userId } : {})
      })
      return parsed.success ? { op: parsed.data } : null
    }
    case 'app_close': {
      if (typeof m.appId !== 'string') return null
      if (m.agentId !== undefined && !(typeof m.agentId === 'string' && UUID_RE.test(m.agentId))) return null
      const parsed = RelayWebchatOp.safeParse({
        op: 'app_close',
        appId: m.appId,
        ...(typeof m.agentId === 'string' ? { agentId: m.agentId.toLowerCase() } : {})
      })
      return parsed.success ? { op: parsed.data } : null
    }
    default:
      return null
  }
}

/**
 * Which participants one user turn ACTIVATES: since the webchat fold-in this
 * is `@agentconnect.md/activation-policy`'s `selectTurnTargets` — the
 * roster/standing-mention semantics are package-owned policy alongside the
 * platform ladder, and this module is the thin adapter supplying the relay's
 * context (the verified roster and the turn's mentions/targets). Re-exported
 * here so existing consumers (the activation parity suite exercises this
 * exact production seam) keep their import path, mirroring the daemon's
 * `router/routing-table.ts` adapter.
 */
export { selectTurnTargets }

export class RelayBrowserConnection implements ChatSink, VoiceCallSink {
  private closed = false
  private readonly remoteMcp?: Readonly<WebchatRemoteMcpEntitlement>
  private readonly binding: WebchatConversationBinding
  private readonly byAgentId = new Map<string, BrowserConnParticipant>()
  /** Canonical post timestamps for user turns — minted ONCE here (the origin) and
   *  strictly increasing per conversation so every participant copy of a turn
   *  shares one transcript ts (webchat-multi-agents.md §5.1). */
  private lastPostAt = 0

  constructor(
    private readonly transport: ServerTransport,
    private readonly deps: RelayBrowserConnDeps
  ) {
    // Snapshot the verified server-side verdict once. Its fields are primitives, so a
    // frozen shallow copy is a complete immutable binding for this browser transport.
    this.remoteMcp = deps.remoteMcp
      ? Object.freeze({
          authorityId: deps.remoteMcp.authorityId,
          authorityGeneration: deps.remoteMcp.authorityGeneration,
          expiresAt: deps.remoteMcp.expiresAt
        })
      : undefined
    this.binding = {
      chatId: deps.chatId,
      ...(deps.targetSessionId ? { targetSessionId: deps.targetSessionId } : {}),
      ...(this.remoteMcp ? { remoteMcp: this.remoteMcp } : {})
    }
    for (const p of deps.participants) this.byAgentId.set(p.agentId, p)
    // The primary is always addressable even on a pre-roster CP verdict.
    if (!this.byAgentId.has(deps.agentId)) {
      this.byAgentId.set(deps.agentId, { agentId: deps.agentId, primary: true })
    }
  }

  start(): void {
    this.deps.register(this.deps.chatId, this)
    this.deps.log.info(
      `webchat: browser joined conversation ${this.deps.chatId} (${this.byAgentId.size} participant(s)` +
        `${this.deps.targetSessionId ? `, continuing session ${this.deps.targetSessionId}` : ''})`
    )
    // The client correlates its session on this frame (matches the old gateway).
    // `participants` is the verified roster, primary first.
    this.send({
      type: 'ready',
      conversationId: this.deps.chatId,
      agentId: this.deps.agentId,
      features: [
        WEBCHAT_IMAGES_FEATURE,
        WEBCHAT_THREADS_FEATURE,
        WEBCHAT_NEW_SESSION_FEATURE,
        CONTINUATION_THREADS_FEATURE,
        WEBCHAT_UPLOADS_FEATURE,
        // It parses and forwards `transcribe`; whether the daemon serves it is checked on each call.
        WEBCHAT_VOICE_FEATURE,
        // It forwards `thread` on `attach` and `cancel`, each daemon's own capability deciding the rest.
        RD_WEBCHAT_THREAD_SCOPE_V1
      ],
      participants: this.deps.participants.map((p) => ({
        agentId: p.agentId,
        ...(p.primary ? { primary: true } : {})
      }))
    })
    this.transport.onMessage((t) => this.onText(t))
    this.transport.onClose((code, reason) => this.onClose(code, reason))
  }

  /** A reply chunk arrived from the daemon (routed here by chatId) → forward to the browser. */
  onChat(chat: RdChat): void {
    if (chat.event.kind === 'output') this.send({ type: 'output', output: chat.event.output })
    else this.send({ type: 'done', done: chat.event.done })
  }

  /**
   * A participant's completed reply post (`rd/webchat-post`, routed here by
   * conversationId): forward the canonical record to the browser. Peer-daemon
   * context fan-out happens at the router level from the cached roster — NOT
   * here — so it survives the browser closing mid-turn
   * (webchat-multi-agents.md §5.2).
   */
  onPost(p: RdWebchatPost): void {
    if (p.conversationId !== this.deps.chatId) return
    this.send({ type: 'post', post: p.post, ...(p.initiator ? { initiator: p.initiator } : {}) })
  }

  /** A published image's original changed state: forward to this browser only. */
  onImageUpdate(update: RdWebchatImageUpdate): void {
    if (update.conversationId !== this.deps.chatId) return
    this.send({ type: 'image_update', update })
  }

  /** A participant's predicted next prompt: forward to this browser only. */
  onPromptSuggestion(suggestion: RdWebchatPromptSuggestion): void {
    if (suggestion.conversationId !== this.deps.chatId) return
    this.send({ type: 'prompt_suggestion', suggestion })
  }

  /** A voice call's answer, the daemon's or the relay's own: to this browser alone, on the `callId` it sent. */
  onVoiceResult(callId: string, outcome: WebchatVoiceOutcome): void {
    this.send({
      type: 'output',
      output: {
        conversationId: this.deps.chatId,
        turnId: callId,
        index: 0,
        event: { kind: 'transcribe_result', callId, outcome }
      }
    })
  }

  /** A participant's daemon relinked: `rd/chat` it streamed while unlinked is gone, so ask the browser to resume. */
  onDaemonReady(daemonId: string): void {
    const agentIds = [...this.byAgentId.values()].filter((p) => p.daemonId === daemonId).map((p) => p.agentId)
    if (agentIds.length > 0) this.send({ type: 'resync', agentIds })
  }

  private onText(text: string): void {
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      this.deps.log.warn(`webchat: non-JSON frame in ${this.deps.chatId}`)
      this.send({ type: 'error', message: 'invalid frame' })
      return
    }
    const op = parseBrowserFrame(
      parsed,
      this.deps.user,
      this.deps.userId,
      this.deps.userPicture,
      this.deps.userIdentities,
      this.deps.targetSessionId !== undefined,
      this.deps.signedInPerson
    )
    if (!op) {
      // A voice call that fails the schema is answered under its `callId`: a bare error names no call, and the console would pin it on the running turn.
      const callId = voiceCallIdOf(parsed)
      if (callId !== undefined) {
        this.deps.log.warn(`webchat: refused a voice clip in ${this.deps.chatId} (${frameShape(parsed)})`)
        return this.onVoiceResult(callId, { ok: false, reason: 'refused' })
      }
      this.deps.log.warn(`webchat: unrecognized frame in ${this.deps.chatId} (${frameShape(parsed)})`)
      this.send({ type: 'error', message: 'unrecognized frame' })
      return
    }
    void this.sendOp(op)
  }

  private async sendOp(parsed: ParsedBrowserOp): Promise<void> {
    const op = parsed.op
    if (op.op === 'turn') return this.sendTurn(op, parsed.targets)
    if (op.op === 'transcribe') return this.sendTranscribe(op)
    if (op.op === 'cancel' && op.agentId === undefined && this.byAgentId.size > 1) {
      // Conversation-wide cancel fans to every participant's daemon.
      const scope = op.thread !== undefined ? { thread: op.thread } : {}
      for (const p of this.byAgentId.values())
        void this.sendToParticipant(p.agentId, { op: 'cancel', ...scope }, 'cancel')
      return
    }
    // Single-daemon ops: resume/attach/cancel/elicitation_choice/app_*/fill_submit go to the named
    // participant, everything else (set_*, new_session) to the primary — multi-agent conversations
    // expose no runtime override (webchat-multi-agents.md §9.3), so set_* is single-agent.
    const targetAgent =
      op.op === 'resume' ||
      op.op === 'attach' ||
      op.op === 'cancel' ||
      op.op === 'elicitation_choice' ||
      op.op === 'app_rpc' ||
      op.op === 'app_close' ||
      op.op === 'fill_submit' ||
      op.op === 'fill_open'
        ? (op.agentId ?? this.deps.agentId)
        : this.deps.agentId
    await this.sendToParticipant(targetAgent, op, op.op)
  }

  /** Fan one user turn out to its targeted participants + context to the rest. */
  private async sendTurn(op: Extract<RelayWebchatOp, { op: 'turn' }>, requestedTargets?: string[]): Promise<void> {
    const { valid, invalid } = selectTurnTargets([...this.byAgentId.keys()], {
      ...(op.mentions !== undefined ? { mentions: op.mentions } : {}),
      ...(requestedTargets !== undefined ? { requestedTargets } : {})
    })
    const turnId = op.turnId ?? randomUUID()
    this.lastPostAt = Math.max(Date.now(), this.lastPostAt + 1)
    const post = { postId: randomUUID(), at: this.lastPostAt }
    for (const t of invalid) {
      this.send({ type: 'ack', ack: { accepted: false, turnId, agentId: t, reason: 'not_participant' } })
    }
    if (valid.length === 0) return

    const turn: RelayWebchatOp = { ...op, turnId, post }
    await Promise.all(valid.map((agentId) => this.sendToParticipant(agentId, turn, 'turn')))

    // Context copies for the non-targeted participants, so the whole roster sees
    // the conversation at its next activation. Fire-and-forget with postId dedup.
    // Uploaded files stay with the targeted agents; peers get the `[attached: …]` marker the targeted row carries.
    const fileMarker = attachmentMention(op.files)
    const previews = [
      ...(op.attachments ?? []),
      ...(op.files ?? []).flatMap((file) => (file.preview ? [{ ...file.preview, name: file.name }] : []))
    ]
    const contextPost: WebchatPost = {
      postId: post.postId,
      conversationId: this.deps.chatId,
      author: { kind: 'user', user: this.deps.user, ...(this.deps.userId ? { userId: this.deps.userId } : {}) },
      text: fileMarker ? `${op.text}\n${fileMarker}`.trim() : op.text,
      at: post.at,
      // A post's thread is a webchat root; a platform thread stays on the continued turn.
      ...(op.thread && UUID_RE.test(op.thread) ? { thread: op.thread } : {}),
      ...(previews.length ? { attachments: previews } : {})
    }
    for (const p of this.byAgentId.values()) {
      // A continued member session is independent of its peers (#2500), so a turn addressed elsewhere leaves it untouched.
      if (valid.includes(p.agentId) || !p.daemonId || p.targetSessionId) continue
      const conn = this.deps.daemonConnFor(p.daemonId)
      if (!conn) continue
      void conn
        .sendMsg({
          source: 'webchat',
          agentId: p.agentId,
          sessionKey: this.deps.chatId,
          msgId: randomUUID(),
          chatId: this.deps.chatId,
          ...(this.deps.targetSessionId ? { targetSessionId: this.deps.targetSessionId } : {}),
          ...(p.recordedDaemonId ? { recordedDaemonId: p.recordedDaemonId } : {}),
          payload: { op: 'context', post: contextPost }
        })
        .catch((error) => {
          this.deps.log.warn(`relay: webchat context fan-out failed ${deliveryFailureDiagnostic(error)}`)
        })
    }
  }

  /** Forward one dictated clip to the primary agent's daemon under an id of the relay's own; every way it cannot be served is answered here (§4.2). */
  private async sendTranscribe(op: Extract<RelayWebchatOp, { op: 'transcribe' }>): Promise<void> {
    const refuse = (reason: WebchatVoiceReason): void => this.onVoiceResult(op.callId, { ok: false, reason })
    const agentId = this.deps.agentId
    const participant = this.byAgentId.get(agentId)
    const target = resolveWebchatDaemon(this.deps, participant, agentId)
    if (!target) return refuse('failed')
    // An older daemon answers an op it does not know with an error that names no call, so it is not sent one.
    if (!target.conn.supports(RD_WEBCHAT_VOICE_V1)) return refuse('unavailable')
    // Bound to its link at the send, not at the ack: an answer can follow the ack closely.
    const id = this.deps.voice.open(this, op.callId, this.deps.chatId, target.conn)
    if (id === undefined) return refuse('failed')
    const rdMsg = webchatRdMsg(this.binding, agentId, participant, { ...op, callId: id })
    try {
      const { ack } = await deliverWebchatMsg(this.deps, target, rdMsg, participant, RD_WEBCHAT_VOICE_V1, (conn) =>
        this.deps.voice.moveTo(id, conn)
      )
      if (ack.accepted) this.deps.voice.acked(id)
      else this.deps.voice.fail(id, ack.reason === 'unsupported' ? 'unavailable' : 'failed')
    } catch (error) {
      this.deps.log.warn(`relay: webchat voice delivery failed ${deliveryFailureDiagnostic(error)}`)
      this.deps.voice.fail(id, 'failed')
    }
  }

  /** Send one op to one participant's daemon, translating the verdict for the browser. */
  private async sendToParticipant(agentId: string, op: RelayWebchatOp, kind: RelayWebchatOp['op']): Promise<void> {
    const participant = this.byAgentId.get(agentId)
    // A gone recorded member is not a gone agent: a live pool member claims the duty or names the holder.
    const target = resolveWebchatDaemon(this.deps, participant, agentId)
    if (!target) {
      // The attach probe is background discovery: a quiet per-agent refusal, never the error frame.
      if (kind === 'attach') {
        this.send({ type: 'attached', ack: { accepted: false, agentId, reason: 'no_agent' } })
        return
      }
      this.deps.log.warn(
        `webchat: ${kind} for ${agentId} in ${this.deps.chatId} has no live daemon to reach (verdict named ${participant?.daemonId ?? 'none'})`
      )
      // A single-participant conversation keeps the legacy error frame; a multi-agent one degrades per agent.
      if (this.byAgentId.size === 1) {
        this.send({ type: 'error', message: 'agent daemon offline' })
      } else if (kind === 'turn') {
        this.send({
          type: 'ack',
          ack: {
            accepted: false,
            ...(op.op === 'turn' && op.turnId ? { turnId: op.turnId } : {}),
            agentId,
            reason: 'no_agent'
          }
        })
      } else if (kind === 'resume') {
        this.send({ type: 'resumed', ack: { accepted: false, agentId, reason: 'no_agent' } })
      }
      return
    }
    // Fail closed on an older daemon that cannot parse the probe op — refusing
    // here degrades to the pre-attach behavior (the reload recovers at turn end).
    if (kind === 'attach' && !target.conn.supports(RD_WEBCHAT_ATTACH_V1)) {
      this.send({ type: 'attached', ack: { accepted: false, agentId, reason: 'unsupported' } })
      return
    }
    // A daemon that cannot scope acts on the whole conversation: a thread's probe is refused, any cancel still stops, if too much.
    if (
      (op.op === 'attach' || op.op === 'cancel') &&
      op.thread !== undefined &&
      !target.conn.supports(RD_WEBCHAT_THREAD_SCOPE_V1)
    ) {
      if (op.op === 'attach' && op.thread !== null) {
        this.send({ type: 'attached', ack: { accepted: false, agentId, reason: 'unsupported' } })
        return
      }
      const { thread: _scope, ...unscoped } = op
      op = unscoped
    }
    const rdMsg = webchatRdMsg(this.binding, agentId, participant, op)
    try {
      // A `not_holder` refusal is re-sent once to the named holder; a second refusal reaches the browser as-is.
      const { ack, daemonId } = await deliverWebchatMsg(this.deps, target, rdMsg, participant)
      const browserAck = {
        accepted: ack.accepted,
        ...(ack.turnId ? { turnId: ack.turnId } : {}),
        agentId,
        ...(ack.reason ? { reason: ack.reason } : {}),
        ...(ack.detail ? { detail: ack.detail } : {}),
        ...(ack.generation !== undefined ? { generation: ack.generation } : {}),
        ...(ack.steered ? { steered: true } : {}),
        // The post id this turn's message is recorded under, so the browser retires its own copy by it.
        ...(ack.accepted && op.op === 'turn' && op.post ? { postId: op.post.postId } : {})
      }
      // A refusal is the whole story of a stream that "never came back" — name it, and who
      // refused. Attach misses are the normal idle answer, not worth a line.
      if (!ack.accepted && (op.op === 'turn' || op.op === 'resume')) {
        this.deps.log.info(
          `webchat: ${op.op} ${op.turnId ?? '?'} for ${agentId} in ${this.deps.chatId} refused by ${daemonId}: ${ack.reason ?? 'unspecified'}`
        )
      }
      if (kind === 'turn') {
        this.send({ type: 'ack', ack: browserAck })
      } else if (kind === 'resume') {
        this.send({ type: 'resumed', ack: browserAck })
      } else if (kind === 'attach') {
        this.send({ type: 'attached', ack: browserAck })
      } else if (kind === 'new_session') {
        // Request/reply: the composer waits on this verdict to say what happened.
        this.send({ type: 'new_session', ack: browserAck })
      } else if (!ack.accepted && ack.reason && kind.startsWith('set_')) {
        // A refused runtime change says why to this browser alone, so its author learns who may make it.
        this.send({ type: 'refused', refused: { op: kind, agentId, reason: ack.reason } })
      }
    } catch (error) {
      // Lower layers may include the outbound frame in an error. Do not let the opaque
      // remote-MCP entitlement become log content.
      this.deps.log.warn(`relay: webchat op delivery failed ${deliveryFailureDiagnostic(error)}`)
      if (kind === 'attach') {
        this.send({ type: 'attached', ack: { accepted: false, agentId, reason: 'no_agent' } })
      } else if (this.byAgentId.size > 1 && kind === 'turn') {
        this.send({
          type: 'ack',
          ack: {
            accepted: false,
            ...(op.op === 'turn' && op.turnId ? { turnId: op.turnId } : {}),
            agentId,
            reason: 'no_agent'
          }
        })
      } else {
        this.send({ type: 'error', message: 'delivery failed' })
      }
    }
  }

  private send(obj: unknown): void {
    if (this.closed) return
    this.transport.send(JSON.stringify(obj))
  }

  private onClose(code?: number, reason?: string): void {
    this.closed = true
    // The close code is the one fact a "my stream never came back" report needs and nothing else records.
    this.deps.log.info(
      `webchat: browser left conversation ${this.deps.chatId} (close ${code ?? '?'}${reason ? ` ${reason}` : ''})`
    )
    this.deps.unregister(this.deps.chatId, this)
    this.deps.voice.closeSink(this)
    // Best-effort: tell every participant's daemon that the browser conversation closed.
    for (const p of this.byAgentId.values()) {
      if (!p.daemonId) continue
      const daemon = this.deps.daemonConnFor(p.daemonId)
      if (daemon) void this.forwardClose(daemon, p.agentId)
    }
  }

  private async forwardClose(daemon: RelayDaemonConnection, agentId: string): Promise<void> {
    const targetSessionId = this.byAgentId.get(agentId)?.targetSessionId ?? this.deps.targetSessionId
    try {
      await daemon.sendMsg({
        source: 'webchat',
        agentId,
        sessionKey: this.deps.chatId,
        msgId: randomUUID(),
        chatId: this.deps.chatId,
        ...(targetSessionId ? { targetSessionId } : {}),
        ...(this.remoteMcp ? { remoteMcp: this.remoteMcp } : {}),
        payload: { op: 'close' }
      })
    } catch {
      // daemon gone / racing — the daemon reaps idle webchat sessions anyway.
    }
  }
}
