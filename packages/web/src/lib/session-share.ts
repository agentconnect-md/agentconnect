import { mutate } from 'swr'
import { ApiError, putSessionVisibility, type MemberDto } from '@/lib/api'
import type { Agent } from '@/lib/data'

/** Whether a member may use an agent, so a session of it can be shared with them. */
export function memberCanUseAgent(
  member: Pick<MemberDto, 'userId' | 'role'>,
  agent: Pick<Agent, 'visibility' | 'sharedWith'> | undefined
): boolean {
  return member.role === 'owner' || agent?.visibility === 'org' || (agent?.sharedWith ?? []).includes(member.userId)
}

type Put = (sessionId: string, people: string[]) => Promise<unknown>
type Wait = (ms: number) => Promise<void>

// The people each new conversation is shared with, by its local id, and the sessions already shared.
const pending = new Map<string, { people: string[]; done: Set<string> }>()
// A session's row lands when its daemon reports the first turn, so a 404 waits for it.
const RETRY_MS = [500, 1000, 2000, 3000, 5000, 8000, 13000]

/** Remembers whom a conversation started from the composer is shared with, until its sessions exist. */
export function stagePendingShare(conversationId: string, people: readonly string[]): void {
  if (people.length) pending.set(conversationId, { people: [...people], done: new Set() })
}

/** Shares a session of a staged conversation with its people, once, through the owner's visibility write. */
export function applyPendingShare(
  conversationId: string,
  sessionId: string,
  put: Put = (id, people) => putSessionVisibility(id, 'private', people),
  wait: Wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
): Promise<void> | undefined {
  const entry = pending.get(conversationId)
  if (!entry || entry.done.has(sessionId)) return undefined
  entry.done.add(sessionId)
  return (async () => {
    for (let attempt = 0; ; attempt += 1) {
      try {
        await put(sessionId, entry.people)
        void mutate((key) => Array.isArray(key) && key[2] === 'session-detail' && key[3] === sessionId)
        return
      } catch (error) {
        const delay = RETRY_MS[attempt]
        if (!(error instanceof ApiError && error.status === 404) || delay === undefined) {
          console.warn('[session-share] could not share the new session', sessionId, error)
          return
        }
        await wait(delay)
      }
    }
  })()
}
