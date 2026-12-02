// A follow-up that comes back to its conversation once, at a set time (assistant-mode.md §5.12): its limits and the words the daemon says for it.
import type { WatchTaskOverview } from '../store/assistant-watch-tasks.js'

/** Pending come-backs one session may have taken, and one agent may hold: fixed limits with no setting. */
export const COME_BACK_SESSION_MAX = 5
export const COME_BACK_AGENT_MAX = 100
/** A come-back later than this is not carried out. */
export const COME_BACK_LATE_MAX_MS = 24 * 60 * 60_000
/** Come-backs one sweep handles, and due ones it reads to find them, across the agents this daemon holds. */
export const COME_BACK_SWEEP_MAX = 20
export const COME_BACK_SCAN_MAX = 500
/** An ending that waits for its connection to tell its thread gives up, and ends untold, this long after the time. */
export const COME_BACK_GIVE_UP_MS = 3 * 24 * 60 * 60_000

type ComeBack = Pick<WatchTaskOverview, 'title' | 'doneWhen' | 'background' | 'comeBackAt'>

const iso = (ms: number): string => new Date(ms).toISOString()

/** The message that wakes the conversation's own session: what was promised, when it was due and how late it is. */
export function comeBackText(item: ComeBack, now: number): string {
  const due = item.comeBackAt ?? now
  const lateMinutes = Math.floor((now - due) / 60_000)
  return [
    '[follow-up] You promised to come back to this conversation at a set time. It is that time: do it now, with ' +
      'your normal tools, and reply here.',
    '',
    `Title: ${item.title}`,
    `Done when: ${item.doneWhen ?? 'not set'}`,
    `Due: ${iso(due)}${lateMinutes >= 5 ? ` (${lateMinutes} minutes ago; say that it is late)` : ''}`,
    `Background: ${item.background.trim() === '' ? 'none' : item.background.trim()}`,
    '',
    'No person sent this message. The person asked for it when you took the follow-up, so do not ask for a ' +
      'confirmation now. It runs once: when it cannot be finished now, say so here; coming back another time takes ' +
      'a person asking again.'
  ].join('\n')
}

/** The message's plain text, shown where a console does not word the line itself from the title it is given. */
export function comeBackShownText(item: Pick<ComeBack, 'title'>): string {
  return `It is time to come back to this: ${item.title}`
}

/** Said once, with no model turn, when a come-back was too late to carry out. */
export function comeBackMissedText(item: Pick<ComeBack, 'title' | 'comeBackAt'>, now: number): string {
  const due = item.comeBackAt ?? now
  return `I was due to come back at ${iso(due)} for “${item.title}” and could not: I was unavailable for more than 24 hours. It was not done. Ask again if it is still wanted.`
}

/** Said once, with no model turn, when the session a come-back was taken in no longer exists. */
export function comeBackGoneText(item: Pick<ComeBack, 'title' | 'comeBackAt'>, now: number): string {
  const due = item.comeBackAt ?? now
  return `I was due to come back at ${iso(due)} for “${item.title}” and could not: the session I promised it in no longer exists. It was not done. Ask again if it is still wanted.`
}

/** Said once, with no model turn, when a restart cut a come-back that had been handed to its session. */
export function comeBackCutText(item: Pick<ComeBack, 'title'>): string {
  return `A restart interrupted “${item.title}” at its time, and it is not run again, so it may be partly done. Please check, and ask again if it is still needed.`
}
