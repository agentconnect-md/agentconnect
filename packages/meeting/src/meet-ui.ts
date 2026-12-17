// What Meet's English page says and shows, as matched by the join (meeting-notetaker.md §2.4); the URL carries hl=en.
import type { MeetingFailureReason } from './status.js'
import type { Control, ControlHit, PageSnapshot } from './page.js'

/** Google's check refused the browser: retried with a fresh profile. */
export const REFUSED =
  /You can't join this video call|There is a problem connecting to this video call|problem joining this video call/i

/** Final answers before admission, by the reason they map to. */
export const DENIED: [RegExp, MeetingFailureReason][] = [
  [/denied your request|You've been removed/i, 'denied'],
  [/No one responded to your request/i, 'admit_timeout'],
  [/Your meeting code has expired|Check your meeting code|Invalid video call name/i, 'invalid_meeting']
]

export const WAITING =
  /Asking to be let in|Please wait until a meeting host|You'll join the call when someone lets you in|Waiting for the host to join/i

/** The meeting ended or the agent was removed or left, once in the call; a vanished Leave button also ends it. */
export const ENDED = /You've been removed|You left the meeting|The call ended/i

/** A control the join looks for: a role and a name matched against its text or label. */
export interface Matcher {
  role: Control['role']
  name: RegExp
}

const button = (name: RegExp): Matcher => ({ role: 'button', name })

// The join button has read "Ask to join", "Ask to join without camera" and "Join now", so it is matched by prefix.
export const JOIN = button(/^(Ask to join|Join now|Join anyway|Join here too)/)
export const GUEST = button(/^Continue as guest/)
export const LEAVE = button(/^Leave call$/)
export const NAME_FIELD: Matcher = { role: 'textbox', name: /^(Your name|Enter your name)$/i }
export const MIC_OFF = button(/^Turn off microphone/i)
export const CAMERA_OFF = button(/^Turn off camera/i)
export const CHAT = button(/^Chat with everyone/i)
export const CHAT_FIELD: Matcher = { role: 'textbox', name: /^Send a message/i }
/** The People control of the call's toolbar; its badge counts who is in the call, the agent included. */
export const PEOPLE = button(/^(People|Show everyone)/i)
/** What Meet's stage says while the agent is the only one in the call. */
export const ALONE = /You['’]re the only one here/i

/** Dialogs before the call; the controls under them are not touched until they are gone. */
export const OVERLAYS = [
  /^Continue without (microphone|camera)/,
  /^Got it$/,
  /^Dismiss$/,
  /^Not now$/,
  /^No thanks$/,
  /^Close$/
].map(button)

/** Dialogs dismissed in the call. */
export const CALL_OVERLAYS = [/^Got it$/, /^Dismiss$/, /^Not now$/].map(button)

export const matches = (matcher: Matcher, control: ControlHit): boolean =>
  control.role === matcher.role && (matcher.name.test(control.text) || matcher.name.test(control.label))

/** The first enabled visible control the matcher names. */
export const find = (snapshot: PageSnapshot, matcher: Matcher): Control | undefined =>
  snapshot.controls.find((control) => !control.disabled && matches(matcher, control))

/** The first matcher, in order, that names a visible control. */
export const firstShown = (snapshot: PageSnapshot, matchers: readonly Matcher[]): Matcher | undefined =>
  matchers.find((matcher) => find(snapshot, matcher))

/** The failure a pre-admission page shows, if any. */
export function deniedReason(text: string): { reason: MeetingFailureReason; detail: string } | undefined {
  for (const [pattern, reason] of DENIED) {
    const match = pattern.exec(text)
    if (match) return { reason, detail: match[0] }
  }
  return undefined
}

/** How many are in the call, the agent included: the People badge's number, else 1 on the alone message; undefined when unread. */
export function participantCount(snapshot: PageSnapshot): number | undefined {
  const people = find(snapshot, PEOPLE)
  const badge = people && /\d+/.exec(`${people.label} ${people.text}`)
  if (badge) return Number(badge[0])
  return ALONE.test(snapshot.text) ? 1 : undefined
}
