// The sends a page still holds queued, mirrored in this tab's sessionStorage so a reload gives their text back to the reply box or composer instead of dropping it.
import { randomUuid } from '@/lib/random-uuid'
import { composerDraftKey } from '@/lib/composer-draft'

// Named before the conversation's composer joined, so a page loaded across that deploy still finds what it left.
const KEY = 'ac.unsentThreadReplies'

interface Entry {
  queueId: string
  /** A thread's root postId, which names the reply box the text returns to. */
  thread?: string
  /** The conversation composer's draft key, for a send that names no thread. */
  composer?: string
  text: string
  /** The page life that queued it: only a later life may take it back, since this one still holds it queued. */
  life: string
}

let life = randomUuid()

/** Start a new page life, so sends an earlier provider left queued read as unsent. */
export function renewUnsentLife(): void {
  life = randomUuid()
}

function read(): Entry[] {
  try {
    const parsed: unknown = JSON.parse(globalThis.sessionStorage?.getItem(KEY) ?? '[]')
    return Array.isArray(parsed)
      ? parsed.filter(
          (entry): entry is Entry =>
            typeof entry?.queueId === 'string' &&
            (typeof entry.thread === 'string' || typeof entry.composer === 'string') &&
            typeof entry.text === 'string' &&
            typeof entry.life === 'string'
        )
      : []
  } catch {
    return []
  }
}

function write(entries: Entry[]): void {
  try {
    const storage = globalThis.sessionStorage
    if (!storage) return
    if (entries.length) storage.setItem(KEY, JSON.stringify(entries))
    else storage.removeItem(KEY)
  } catch {
    /* storage unavailable: a queued send stays in memory only */
  }
}

/** Remember a send as it is queued: a thread's reply, or what the conversation's composer sent on `sessionId`; one with no text has nothing to give back. */
export function noteQueuedTurn(
  queued: { queueId: string; thread?: string; composer?: boolean; text: string },
  sessionId: string
): void {
  if (!queued.text.trim()) return
  const at = queued.thread
    ? { thread: queued.thread }
    : queued.composer
      ? { composer: composerDraftKey(sessionId) }
      : null
  if (!at) return
  write([
    ...read().filter((entry) => entry.queueId !== queued.queueId),
    { queueId: queued.queueId, ...at, text: queued.text, life }
  ])
}

/** Forget a send the moment it leaves the queue, sent or cancelled, so a reload cannot offer it again. */
export function forgetQueuedTurn(queueId: string): void {
  const entries = read()
  if (entries.some((entry) => entry.queueId === queueId)) write(entries.filter((entry) => entry.queueId !== queueId))
}

/** Take the texts an earlier page life left queued where `matches` says, oldest first; each is handed out once and never sent from here. */
function take(matches: (entry: Entry) => boolean): string[] {
  const entries = read()
  const unsent = entries.filter((entry) => matches(entry) && entry.life !== life)
  if (unsent.length) write(entries.filter((entry) => !unsent.includes(entry)))
  return unsent.map((entry) => entry.text)
}

/** What an earlier page left queued in a thread. */
export function takeUnsentThreadReplies(thread: string): string[] {
  return take((entry) => entry.thread === thread)
}

/** What an earlier page left queued on a conversation's composer. */
export function takeUnsentComposerTurns(sessionId: string): string[] {
  const key = composerDraftKey(sessionId)
  return take((entry) => entry.composer === key)
}
