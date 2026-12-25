// The confirmation asked before the bot joins a public channel (#2979): its card's request, its answers and how it reads settled.
import type { RequestPermissionRequest } from '@agentclientprotocol/sdk/unstable'
import type { ReadAsker } from '../assistant/place-access.js'

/** How long a join confirmation waits: an API caller's answer window, the one fixed wait a live turn gives a person it asked. */
export const JOIN_ASK_TIMEOUT_MS = 10 * 60_000

/** The wait as a card and a tool result say it. */
export const JOIN_ASK_WAIT_TEXT = `${JOIN_ASK_TIMEOUT_MS / 60_000} minutes`

/** A console asker's chat account on the bot a card goes through, so they answer it there as themselves. */
export interface JoinLinkedAsker {
  readonly integrationId: string
  readonly userId: string
  readonly consoleUserId: string
}

/** What a card asks the person behind the turn, its two answers, and how it reads settled. */
export interface AskWords {
  readonly toolCallId: string
  readonly question: string
  readonly yes: string
  readonly no: string
  readonly settledYes: string
  readonly settledNo: string
  readonly expired: string
}

/** One question of the daemon's own to the people behind a turn, answered by them alone whatever the runtime's or the agent's approval mode is. */
export interface PersonAsk {
  readonly askers: readonly ReadAsker[]
  readonly linked?: readonly JoinLinkedAsker[]
  readonly words: AskWords
  /** Kept on the row, so a restart can tell the session nothing was done. */
  readonly stored: StoredJoinAsk | StoredNotice
}

/** What the bot would join, what for, and who may answer: the people behind the turn. */
export interface JoinAsk {
  readonly channel: string
  /** The channel's display name, without `#`. */
  readonly name: string
  readonly purpose: 'read' | 'post'
  readonly askers: readonly ReadAsker[]
  /** The tool call that asked, which a restart's notice names. */
  readonly tool?: string
  readonly linked?: readonly JoinLinkedAsker[]
}

/** How the ask ended: join, a person declined, nobody answered in time, or no card could reach anyone behind the turn. */
export type JoinOutcome = 'join' | 'declined' | 'expired' | 'unavailable'

/** A card is up: whom it asked, and the thread the asking turn replied in, absent at a conversation's top level. */
export type JoinOffered = (to: string | null, thread?: string) => void

/** The ask's end, with the person behind the turn who answered it. */
export interface JoinAnswer {
  outcome: JoinOutcome
  by?: ReadAsker
}

/** What a join card's row keeps, so a restart's sweep can tell the session the call did nothing. */
export interface StoredJoinAsk {
  tool?: string
  name: string
  purpose: JoinAsk['purpose']
  /** The thread the asking turn replied in, where the session is told. */
  thread?: string
}

/** What any other ask's row keeps: the message its session gets when a restart ended it. */
export interface StoredNotice {
  notice: string
  thread?: string
}

/** A stored ask, or undefined for any other row or an unreadable one. */
export function parseStoredJoinAsk(raw: string | null | undefined): StoredJoinAsk | StoredNotice | undefined {
  if (!raw) return undefined
  try {
    const value = JSON.parse(raw) as Partial<StoredJoinAsk> & Partial<StoredNotice>
    const thread = typeof value.thread === 'string' ? { thread: value.thread } : {}
    if (typeof value.notice === 'string') return { notice: value.notice, ...thread }
    if (typeof value.name !== 'string' || (value.purpose !== 'read' && value.purpose !== 'post')) return undefined
    return {
      name: value.name,
      purpose: value.purpose,
      ...(typeof value.tool === 'string' ? { tool: value.tool } : {}),
      ...thread
    }
  } catch {
    return undefined
  }
}

/** The two answers' ids, the same whatever the card asks. */
export const JOIN_OPTION = 'join'
export const DONT_JOIN_OPTION = 'dont-join'

/** The card's request, in the permission card's shape every surface already renders: its question and two answers. */
export function askRequestParams(sessionId: string, words: AskWords): RequestPermissionRequest {
  return {
    sessionId,
    toolCall: { toolCallId: words.toolCallId, title: words.question },
    options: [
      { optionId: JOIN_OPTION, name: words.yes, kind: 'allow_once' },
      { optionId: DONT_JOIN_OPTION, name: words.no, kind: 'reject_once' }
    ]
  }
}

/** A join confirmation's words. */
export function joinWords(agentName: string, ask: JoinAsk): AskWords {
  const what = ask.purpose === 'read' ? 'read it' : 'post there'
  return {
    toolCallId: `join:${ask.channel}`,
    question: `Let ${agentName} join #${ask.name} to ${what}?`,
    yes: 'Join',
    no: 'Don’t join',
    settledYes: `Joined #${ask.name}`,
    settledNo: 'Not joined',
    expired: JOIN_EXPIRED_TEXT
  }
}

/** How a card reads once nobody answered in time. */
export const JOIN_EXPIRED_TEXT = `Not joined — nobody answered within ${JOIN_ASK_WAIT_TEXT}`

/** What a click from anyone but a person behind the turn is told, only them. */
export const JOIN_ANSWER_REFUSED = 'Only the person who asked the agent can answer this.'

/** Whether a console decision comes from a person behind the turn. */
export function joinDecidedByAsker(ask: Pick<PersonAsk, 'askers'>, decidedBy: string | undefined): boolean {
  return ask.askers.some((asker) => asker.kind === 'console' && decidedBy === `user:${asker.userId}`)
}
