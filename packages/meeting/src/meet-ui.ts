// What Meet's English page says and shows, as matched by the join (meeting-notetaker.md §2.4); the URL carries hl=en.
import { MEETING_TITLE_MAX } from '@agentconnect.md/protocol'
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

/** What Meet's page starts a line with once the meeting is over for the bot: removed, ended, left, or its account taken to another window or device. A call that Meet itself lost, as "because of authentication issues", is not among them. */
export const ENDED =
  /^(You['’]ve been removed|One of the participants removed you|You left the (meeting|video call)|The call ended|The video call has ended|Your host ended the meeting|You['’]ve ended the meeting|This meeting has (ended|gone on longer than allowed)|The host['’]s organization policy ended this call|You joined this meeting in another window|Call switched to another device)/i

/** Meet's own words around a call that is lost or over, for the log: only which of these the page shows, never its text. */
export const CALL_WORDS: readonly RegExp[] = [
  /You've been removed/i,
  /You left the meeting/i,
  /The call ended/i,
  /Your host ended the meeting/i,
  /This meeting has ended/i,
  /The video call (has )?ended( because (of )?(authentication issues|an error|a server error|the connection was lost))?/i,
  /in another window/i,
  /switched to another device/i,
  /lost your (network|internet) connection/i,
  /You're offline/i,
  /Reconnecting/i,
  /Trying to (reconnect|rejoin)/i,
  /Something went wrong/i,
  /signed out/i,
  /Return to home screen/i,
  /Switch here/i
]

/** Whether an ended call's detail says the bot was removed rather than the meeting ending. */
export const REMOVED = /^(You['’]ve been removed|One of the participants removed you)/i

/** A control the join looks for: a role and a name matched against its text or label. */
export interface Matcher {
  role: Control['role']
  name: RegExp
}

const button = (name: RegExp): Matcher => ({ role: 'button', name })

// The join button has read "Ask to join", "Ask to join without camera" and "Join now", so it is matched by prefix.
export const JOIN = button(/^(Ask to join|Join now|Join anyway|Join here too)/)
/** Offered while Meet still counts another browser of the account as in the call; pressed on a rejoin only, when that one is dead (google-meeting-service.md §5.5). */
export const SWITCH_HERE = button(/^Switch here/)
export const GUEST = button(/^Continue as guest/)
export const LEAVE = button(/^Leave call$/)
export const NAME_FIELD: Matcher = { role: 'textbox', name: /^(Your name|Enter your name)$/i }
export const MIC_OFF = button(/^Turn off microphone/i)
export const CAMERA_OFF = button(/^Turn off camera/i)
export const CHAT = button(/^Chat with everyone/i)
export const CHAT_FIELD: Matcher = { role: 'textbox', name: /^Send a message/i }
/** The button beside the chat field; it carries the field's own label. */
export const CHAT_SEND = button(/^Send a message/i)
/** The People control of the call's toolbar; its badge counts who is in the call, the agent included. */
export const PEOPLE = button(/^(People|Show everyone|Participants)/i)

/** The host turned chat off; unproven on a live page (google-meeting-service.md §8.2), so it matches the wordings seen in Meet's help. */
export const CHAT_OFF =
  /turned off (chat|messages|sending messages)|(chat|sending messages) (is|has been) turned off|only hosts can send messages/i

/** Google's sign-in page in English (§6.1): the email field, then Next. */
export const SIGN_IN_EMAIL: Matcher = { role: 'textbox', name: /^Email or phone$/i }
export const SIGN_IN_NEXT = button(/^Next$/)

/** The one way on from Google's SAML account confirmation and a new account's welcome or terms page. */
export const SIGN_IN_CONFIRM = button(/^(Continue|Confirm|I understand|I agree|Accept)$/i)
/** A terms page shows its accept button only once scrolled to the end. */
export const SIGN_IN_SCROLL = button(/^Scroll down$/i)
/** Pages that ask for a phone, a recovery address or a second factor: never clicked through. */
export const SIGN_IN_SECURITY_ASK =
  /phone number|recovery (email|phone|address)|2-Step|two-step|second factor|verification code|security key|authenticator|passkey/i
/** A new account's first sign-in pages, by their heading or text. */
export const SIGN_IN_WELCOME = /Welcome to your new account|Terms of Service|Google Workspace Terms/i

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

/** How many are in the call, the agent included, as the People control's badge shows; undefined when it shows no number. */
export function participantCount(snapshot: PageSnapshot): number | undefined {
  const people = find(snapshot, PEOPLE)
  const badge = people && /\d+/.exec(`${people.label} ${people.text}`)
  return badge ? Number(badge[0]) : undefined
}

const MEET_CODE = /^[a-z]{3}-[a-z]{4}-[a-z]{3}$/i
const MEET_ONLY = /^(Google )?Meet$/i

/** The meeting's name from Meet's tab title ("Meet - Weekly sync"); undefined when the tab shows only Meet or the code. */
export function meetingTitle(tab: string | undefined, code: string | undefined): string | undefined {
  const name = (tab ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^(Google )?Meet\s*[-–—:|]\s*/i, '')
    .replace(/\s*[-–—|]\s*(Google )?Meet$/i, '')
    .trim()
  if (!name || MEET_ONLY.test(name) || MEET_CODE.test(name) || name === code) return undefined
  return name.slice(0, MEETING_TITLE_MAX)
}
