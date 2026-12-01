// The thread replies a page still holds queued, mirrored in this tab's sessionStorage so a reload gives their text back to the reply box instead of dropping it.
import { randomUuid } from '@/lib/random-uuid'

const KEY = 'ac.unsentThreadReplies'

interface Entry {
  queueId: string
  /** The thread's root postId, which names the reply box the text returns to. */
  thread: string
  text: string
  /** The page life that queued it: only a later life may take it back, since this one still holds it queued. */
  life: string
}

let life = randomUuid()

/** Start a new page life, so replies an earlier provider left queued read as unsent. */
export function renewUnsentThreadReplyLife(): void {
  life = randomUuid()
}

function read(): Entry[] {
  try {
    const parsed: unknown = JSON.parse(globalThis.sessionStorage?.getItem(KEY) ?? '[]')
    return Array.isArray(parsed)
      ? parsed.filter(
          (entry): entry is Entry =>
            typeof entry?.queueId === 'string' &&
            typeof entry.thread === 'string' &&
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
    /* storage unavailable: a queued reply stays in memory only */
  }
}

/** Remember a reply as it is queued; one with no text has nothing a reply box could take back. */
export function noteQueuedThreadReply(queued: { queueId: string; thread?: string; text: string }): void {
  if (!queued.thread || !queued.text.trim()) return
  write([
    ...read().filter((entry) => entry.queueId !== queued.queueId),
    { queueId: queued.queueId, thread: queued.thread, text: queued.text, life }
  ])
}

/** Forget a reply the moment it leaves the queue, sent or cancelled, so a reload cannot offer it again. */
export function forgetQueuedThreadReply(queueId: string): void {
  const entries = read()
  if (entries.some((entry) => entry.queueId === queueId)) write(entries.filter((entry) => entry.queueId !== queueId))
}

/** Take the texts an earlier page life left queued in a thread, oldest first; each is handed out once and never sent from here. */
export function takeUnsentThreadReplies(thread: string): string[] {
  const entries = read()
  const unsent = entries.filter((entry) => entry.thread === thread && entry.life !== life)
  if (unsent.length) write(entries.filter((entry) => !unsent.includes(entry)))
  return unsent.map((entry) => entry.text)
}
