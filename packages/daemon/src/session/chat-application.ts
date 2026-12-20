import type { ChatCallerRole } from '@agentconnect.md/protocol'
import type { LoadedAgent } from '../agents/load-agents.js'
import { chatSettingsAllowed } from '../agents/chat-actions.js'
import { sessionChannelOf, sessionThreadOf, type Attachment, type NormalizedMessage } from '../messages/normalized.js'
import { routeRules } from '../router/routing-table.js'
import type { RoutingRule } from '../router/routing-rule.js'
import { isCoordinatorCoordinate } from './append-coordinate.js'
import { sessionKey, transcriptChannelKey, type LocalStore } from '../store/local-store.js'
import { formatErr } from '../daemon/text.js'
import { attachmentMention, transcriptImageAttachments } from './attachment-block.js'
import { appendChatTextRow } from './chat-transcript.js'

// Stable CP principal and mutable presentation fields supplied by an authenticated ingress.
export interface ChatAuthor {
  id: string
  name: string
  pictureUrl?: string
  timeZone?: string
  /** The author's linked chat identities as `<platform>:<tenant>:<memberId>`, verified by the CP. */
  identities?: string[]
  /** The author's role in the conversation, stamped by the relay from the verified verdict. */
  callerRole?: ChatCallerRole
  /** The Control Plane says this is a person who signed in interactively; absent means unknown. */
  signedInPerson?: true
}

// Protocol adapters decode attachments before entering the shared application boundary.
export interface ChatTurnRequest {
  agentId: string
  conversationId: string
  turnId: string
  text: string
  author: ChatAuthor
  mentions?: string[]
  attachments?: Attachment[]
  post?: { postId: string; at: number }
  // The root postId of the thread the message replies in; absent ⇒ a root (webchat-threads.md §5.1).
  thread?: string
  steer?: boolean
}

export interface PreparedChatTurn {
  agentId: string
  sessionKey: string
  message: NormalizedMessage
  /** A coordinator conversation's turn, which follows the agent's own settings rather than the browser's (auto-session-mode.md §5.4). */
  coordinated?: true
  /** The thread the turn answers in: set when a task holding the message's thread takes it (webchat-threads.md §4). */
  answersIn?: string
}

export type ChatPreparation =
  | { accepted: true; turn: PreparedChatTurn }
  | {
      accepted: false
      reason: 'no_agent' | 'start_failed' | 'paused' | 'busy' | 'draining' | 'unknown_thread'
      detail?: string
    }

// Domain state only: no protocol frames, reply streams, ACP clients, or transport replay windows.
export interface ChatApplicationHost {
  info(message: string): void
  warn(message: string): void
  debug(message: string): void
  store(): LocalStore
  agents(): Map<string, LoadedAgent>
  mergedRules(): RoutingRule[]
  paused(agentId: string): boolean
  startFailure(agentId: string): string | undefined
  safetyDraining(agentId: string): boolean
  draining(): boolean
  agentDraining(agentId: string): boolean
  queueFull(sessionKey: string): boolean
  turnFinalContextRefresh(): boolean
  holdContextForOwnTurn(sessionKey: string, ts: string): void
  /** The coordinate of a member's private coordinator conversation with the agent, undefined for any other conversation (auto-session-mode.md §10). */
  coordinatorCoordinate?(agentId: string, conversationId: string, authorId: string): Promise<string | undefined>
  /** Key a coordinator conversation's message on the task holding its thread; any other stays on the coordinator (webchat-threads.md §4). */
  keyCoordinatorMessage?(agentId: string, msg: NormalizedMessage): Promise<void>
}

// Public protocol choice does not change the durable conversation's existing coordinates.
export function chatSessionKey(conversationId: string, agentId: string): string {
  return sessionKey('webchat', conversationId, `webchat:${conversationId}`, agentId)
}

export class ChatSessionApplication {
  constructor(private readonly host: ChatApplicationHost) {}

  async rememberAuthorName(author: ChatAuthor): Promise<void> {
    if (!author.name || author.id === author.name) return
    try {
      await this.host.store().setDisplayName(author.id, author.name, Date.now())
    } catch (err) {
      this.host.debug(`chat: author name cache write failed: ${formatErr(err)}`)
    }
  }

  canChangeRuntime(agentId: string): boolean {
    return chatSettingsAllowed(this.host.agents().get(agentId))
  }

  async prepareTurn(request: ChatTurnRequest): Promise<ChatPreparation> {
    const { agentId, conversationId, turnId, text, author, mentions, post, attachments, thread } = request
    const result = routeRules(
      { platform: 'webchat', channel: conversationId } as NormalizedMessage,
      this.host.mergedRules(),
      () => null,
      agentId
    )
    if (!result || !this.host.agents().has(result.agentId)) {
      const startFailure = this.host.startFailure(result?.agentId ?? agentId)
      if (startFailure) {
        this.host.warn(`chat: agent "${agentId}" failed to start — rejecting turn (${startFailure})`)
        return { accepted: false, reason: 'start_failed', detail: startFailure }
      }
      this.host.warn(`chat: no agent "${agentId}" on this daemon — rejecting turn`)
      return { accepted: false, reason: 'no_agent' }
    }
    if (this.host.paused(result.agentId)) {
      this.host.info(`chat: agent "${result.agentId}" is paused — rejecting turn`)
      return { accepted: false, reason: 'paused' }
    }
    if (this.host.safetyDraining(result.agentId)) {
      this.host.info(`chat: agent "${result.agentId}" is stopping an interrupted turn — rejecting turn`)
      return { accepted: false, reason: 'busy' }
    }
    if (this.host.draining() || this.host.agentDraining(result.agentId)) {
      this.host.info(`chat: agent "${result.agentId}" is draining — rejecting turn`)
      return { accepted: false, reason: 'draining' }
    }
    await this.rememberAuthorName(author)
    // A member's coordinator conversation keys every message on its coordinator, each one addressed to the agent.
    const coordinate = await this.host.coordinatorCoordinate?.(result.agentId, conversationId, author.id)
    // Only a coordinator conversation has threads, and a reply names a root recorded in it (webchat-threads.md §5.1).
    if (thread !== undefined && !(coordinate && (await this.isRoot(conversationId, thread)))) {
      this.host.info(`chat: thread ${thread} names no root of conversation ${conversationId} — rejecting turn`)
      return { accepted: false, reason: 'unknown_thread' }
    }
    // A coordinator's post is its own message in its physical thread, as a Slack message is; any other keeps one id per conversation.
    const physicalThread = coordinate ? (thread ?? post?.postId) : undefined
    const message: NormalizedMessage = {
      msgId: coordinate && post ? `webchat:${conversationId}:${post.postId}` : `webchat:${conversationId}`,
      traceId: turnId,
      source: 'user',
      platform: 'webchat',
      channel: conversationId,
      ...(coordinate ? { sessionThread: coordinate } : {}),
      ...(physicalThread ? { thread: physicalThread } : {}),
      // Only here: a continuation may stand in a members' channel, where the same proof would make a witness (organization-handbook.md §6.3).
      sender: {
        id: author.id,
        isBot: false,
        name: author.name,
        ...(author.signedInPerson ? { authoredBy: 'person' as const } : {})
      },
      ...(author.timeZone ? { senderTimeZone: author.timeZone } : {}),
      ...(author.callerRole ? { callerRole: author.callerRole } : {}),
      text,
      mentionedBots: mentions ?? [],
      ...(post ? { transcriptTs: String(post.at), transcriptPostId: post.postId } : {}),
      ...(attachments?.length ? { attachments } : {}),
      isDm: true,
      trigger: coordinate || mentions?.includes(agentId) ? 'mention' : 'dm'
    }
    if (!coordinate)
      return {
        accepted: true,
        turn: { agentId: result.agentId, sessionKey: chatSessionKey(conversationId, result.agentId), message }
      }
    await this.host.keyCoordinatorMessage?.(result.agentId, message)
    const key = sessionKey('webchat', sessionChannelOf(message), sessionThreadOf(message), result.agentId)
    // Off the coordinator, a task holding the thread answers in it (webchat-threads.md §4).
    const answersIn = isCoordinatorCoordinate(message.sessionThread) ? undefined : message.thread
    return {
      accepted: true,
      turn: {
        agentId: result.agentId,
        sessionKey: key,
        message,
        coordinated: true,
        ...(answersIn ? { answersIn } : {})
      }
    }
  }

  // A root is recorded in its own thread, or in the conversation's literal one before threads.
  private async isRoot(conversationId: string, postId: string): Promise<boolean> {
    const recorded = await this.host.store().threadForPlatformMessage(transcriptChannelKey(conversationId), postId)
    return recorded === postId || recorded === `webchat:${conversationId}`
  }

  // A synchronous preflight; the existing dispatch gate still decides admission after any persistence wait.
  checkAdmission(turn: PreparedChatTurn): ChatPreparation {
    if (this.host.queueFull(turn.sessionKey)) {
      this.host.warn(`chat: queue full for session ${turn.sessionKey} — rejecting turn`)
      return { accepted: false, reason: 'busy' }
    }
    return { accepted: true, turn }
  }

  // Called after the protocol has accepted a new request, before the daemon's existing dispatch gate.
  recordAdmission(turn: PreparedChatTurn, request: ChatTurnRequest): Promise<void> | undefined {
    const { post, steer } = request
    const msg = turn.message
    const ownTurn = post !== undefined && !!msg.attachments?.some((attachment) => attachment.transfer)
    if (ownTurn) this.host.holdContextForOwnTurn(turn.sessionKey, String(post.at))
    // A steer either joins the live turn or is refused; it must not leave an independent observed row.
    if (!post || !this.host.turnFinalContextRefresh() || steer) return
    return this.recordObservedAdmission(turn, request, post)
  }

  private async recordObservedAdmission(
    turn: PreparedChatTurn,
    request: ChatTurnRequest,
    post: { postId: string; at: number }
  ): Promise<void> {
    const { author, text, conversationId } = request
    const msg = turn.message
    const ownTurn = !!msg.attachments?.some((attachment) => attachment.transfer)
    const observedMention = attachmentMention(msg.attachments)
    const observedAttachments = transcriptImageAttachments(msg.attachments)
    const observedTs = await appendChatTextRow(
      this.host.store(),
      transcriptChannelKey(conversationId, undefined),
      msg.thread ?? `webchat:${conversationId}`,
      String(post.at),
      {
        sender: author.id,
        recipient: turn.agentId,
        admission: { agentId: turn.agentId, sessionKey: turn.sessionKey },
        postId: post.postId,
        text: observedMention ? `${text}\n${observedMention}`.trim() : text,
        ...(observedAttachments.length ? { attachments: observedAttachments } : {})
      }
    )
    // Collision-bumped coordinates must follow the row so queue coalescing cannot deliver it twice.
    msg.transcriptTs = observedTs
    if (ownTurn && observedTs !== String(post.at)) this.host.holdContextForOwnTurn(turn.sessionKey, observedTs)
  }
}
