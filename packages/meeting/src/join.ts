// The join: a DOM-polling state machine over one browser per attempt, as a guest retried on a refusal (§2.3, §2.4) or signed in once.
import { CaptionWatch, type CaptionBatch } from './captions.js'
import { ChatWatch, type SeenCommand } from './chat-watch.js'
import { PAGE_MARKS_SCRIPT, readPageMarks, type PageMarks } from './page-marks.js'
import { findChrome, launchChrome, type DevtoolsChannel } from './chrome.js'
import { HumanInput, systemClock, uniform, type Clock, type Rng } from './input.js'
import { meetJoinUrl, parseMeetCode } from './meet-code.js'
import { CallWatch } from './page-network.js'
import {
  CALL_OVERLAYS,
  CALL_WORDS,
  CAMERA_OFF,
  CHAT,
  CHAT_FIELD,
  CHAT_OFF,
  CHAT_SEND,
  GUEST,
  JOIN,
  LEAVE,
  MIC_OFF,
  NAME_FIELD,
  OVERLAYS,
  PEOPLE,
  REFUSED,
  SIGN_IN_CONFIRM,
  SIGN_IN_EMAIL,
  SIGN_IN_SCROLL,
  SIGN_IN_SECURITY_ASK,
  SIGN_IN_WELCOME,
  SIGN_IN_NEXT,
  SWITCH_HERE,
  WAITING,
  deniedReason,
  find,
  firstShown,
  matches,
  meetingTitle,
  participantCount,
  type Matcher
} from './meet-ui.js'
import {
  CdpMeetPage,
  fillScript,
  originAndPath,
  pressScript,
  type Control,
  type MeetPage,
  type PageLocation,
  type PageSnapshot
} from './page.js'
import {
  ALONE_SCRIPT,
  PEOPLE_SCRIPT,
  UNKNOWN_PARTICIPANTS,
  panelShown,
  participantRead,
  type ParticipantRead
} from './people.js'
import {
  GOOGLE_COOKIE_URLS,
  GOOGLE_SIGN_IN_URL,
  IDP_REFUSED,
  SIGN_IN_TICKET_COOKIE,
  SIGN_IN_TIMEOUT_MS,
  checkSignIn,
  hasGoogleSession,
  hostOf,
  type SignInOptions
} from './sign-in.js'
import { DETAIL_MAX, isFinal, type JoinFailureReason, type JoinStatus } from './status.js'
import { findXvfb, startXvfb, type ScreenSize, type XvfbHandle } from './xvfb.js'

/** One browser for one attempt, with a fresh profile. */
export interface BrowserSession {
  page: MeetPage
  close(): Promise<void>
}

/** Opens a browser per attempt; `dispose` releases what outlives attempts, such as the display. */
export interface BrowserLauncher {
  open(attempt: number): Promise<BrowserSession>
  dispose(): Promise<void>
}

/** A launch that cannot work here: no Chrome, or neither Xvfb nor a desktop session. */
export class UnsupportedError extends Error {
  override name = 'UnsupportedError'
}

/** Why a chat line was not posted; `chat_disabled` is the host having turned chat off, `chat_unseen` a line sent that did not show in the chat. */
export type ChatErrorCode = 'chat_disabled' | 'not_in_call' | 'chat_failed' | 'chat_unseen'

export class MeetingChatError extends Error {
  override name = 'MeetingChatError'
  constructor(
    readonly code: ChatErrorCode,
    message: string
  ) {
    super(message)
  }
}

/** A script for the page's own world and the expression that drains what it queued. */
export interface PageScript {
  source: string
  // Read before each drain, so that it can carry commands to the page.
  drain: string | (() => string)
  onDrain: (value: unknown) => void
  everyMs?: number
}

export interface JoinMeetingOptions {
  // A Meet code or `https://meet.google.com/<code>` link; the browser opens only the URL rebuilt from the code.
  code: string
  // The guest's name; a signed-in join shows the account's and ignores it.
  displayName: string
  // Given, the browser signs in to Google as this account first and joins as it, once, never as a guest.
  signIn?: SignInOptions
  // The browser; found by findChrome when absent.
  chrome?: string
  // An X display to use instead of starting a private Xvfb (Linux); without one and without Xvfb, a desktop session's.
  display?: string
  // Extra environment for the browser: PULSE_SINK and PULSE_SERVER send the call's audio to a sink the caller records.
  env?: NodeJS.ProcessEnv
  // Extra browser switches, e.g. a proxy; the launcher's own switches are dropped.
  chromeArgs?: readonly string[]
  // DevTools on a loopback port (default) or on Chrome's pipe, where several browsers share one pod's loopback.
  devtools?: DevtoolsChannel
  // The size of the display and window.
  size?: ScreenSize
  // The bot was in this meeting before and its browser is gone, so Meet's "Switch here" takes over from a dead one.
  rejoin?: boolean
  // Whether the page plays no sound track any more; meanwhile the page is looked at more often, for the words a call ends with.
  soundGone?: () => boolean
  // Aborting leaves the meeting, as leave() does.
  signal?: AbortSignal
  admitTimeoutMs?: number
  loadTimeoutMs?: number
  attempts?: number
  // The wait after a refusal, times 1 to 1.5.
  retryDelayMs?: number
  onStatus?: (status: JoinStatus) => void
  // A signed-in join calls this once the browser holds a Google session, before it opens the meeting.
  onSignedIn?: () => void
  // Told where the browser is within its state: at Google's sign-in, opening the meeting, or on Meet's join screen.
  onStep?: (step: JoinStep) => void
  // Given, the join turns Meet's captions on in the call and hands over the settled blocks, for speaker names.
  onCaptions?: (batch: CaptionBatch) => void
  // False when the caller applies its own silence rule, so caption quiet never ends the call.
  captionSilenceLeave?: boolean
  // Given, the join watches the page for the typed commands of the recording switches and hands over which one showed, never a text.
  onChatCommand?: (seen: SeenCommand) => void
  // Given, scripts registered for every document before Meet opens, and the queue each keeps drained while the page lives.
  pageScripts?: readonly PageScript[]
  // Awaited before the first browser starts, e.g. while the caller creates the sink of `env`; a rejection fails the join.
  beforeLaunch?: () => Promise<void>
  // Told the process group of each display and browser started, so a caller can stop them if it dies before they do.
  onChild?: (child: { kind: 'display' | 'browser'; pid: number }) => void
  log?: (event: string, fields?: Record<string, unknown>) => void
  // Test seams.
  launcher?: BrowserLauncher
  rng?: Rng
  clock?: Clock
}

/** A running join. */
export interface MeetingJoin {
  status(): JoinStatus
  // Posts one line in the meeting chat; rejects with a MeetingChatError unless posted, and with `seen` unless it then shows in the chat.
  sendChat(text: string, options?: { seen?: boolean }): Promise<void>
  // Whether nobody could type in the chat, as when the host turned it off, read from the chat panel; undefined when it cannot be read now.
  chatOff(): Promise<boolean | undefined>
  // Reads the participant panel, opening it and keeping it open; unknown outside the call or while chat has the side panel.
  participants(): Promise<ParticipantRead>
  // Counts the marks and chat messages the page shows now, for the log; presses nothing, and null outside the call or when the page cannot be read.
  marks?(): Promise<PageMarks | null>
  // The meeting's name as Meet's tab shows it in the call; undefined outside it or when the tab shows only the code.
  title(): Promise<string | undefined>
  // Lays the page out at another size than its window's, or at the window's again; a shared screen arrives no larger than its place in the page.
  resizePage(size: ScreenSize | null): Promise<void>
  // Leaves the call (or abandons the join), closes the browser and stops the display; resolves with the final status.
  leave(): Promise<JoinStatus>
  // Resolves with the final status once everything is closed; never rejects.
  readonly ended: Promise<JoinStatus>
}

/** Where the browser is within its state, finer than the state itself, for the console's status (§14). */
export type JoinStep = 'sign_in' | 'opening' | 'prejoin'

export const JOIN_DEFAULTS = {
  admitTimeoutMs: 10 * 60_000,
  loadTimeoutMs: 90_000,
  attempts: 3,
  retryDelayMs: 60_000
} as const

const TICK_MS = 1000
const CALL_TICK_MS = 2000
// The Leave button gone this many in-call ticks in a row means the call is over.
const CALL_GONE_TICKS = 8
/** How often the page is looked at once its sound is gone, and for how long: a lost call's last words may show only briefly. */
const LAST_LOOK_TICK_MS = 250
// How often the wait between two ticks asks whether the sound is gone, which reads no page.
const SOUND_TICK_MS = 100
export const LAST_LOOK_MS = 30_000
/** Different pages logged as a call goes, at most. */
const CALL_PAGES_LOGGED = 20
/** The agent leaves once the People count has read 1, the agent alone, for this long in a row. */
export const ALONE_LEAVE_MS = 2 * 60_000
/** The agent leaves once readable captions have carried no words for this long without a break. */
export const SILENCE_LEAVE_MS = 10 * 60_000
const DEVICE_TRIES = 4
const CLICK_TRIES = 5
/** The presses a sign-in makes on Google's own pages, scrolls included, and the time each adds before giving up. */
const SIGN_IN_STEPS_MAX = 8
const SIGN_IN_CONFIRM_GRACE_MS = 15_000
/** How long a sign-in that holds a session waits to land on Meet, Google's continue URL, before opening the meeting anyway. */
const SIGN_IN_LANDING_MS = 15_000
const MEET_HOST = 'meet.google.com'
const ACCOUNTS_HOST = 'accounts.google.com'
/** How long the meeting tab may sit on Google's sign-in pages, mid-redirect, before the join fails. */
const OFF_MEET_GRACE_MS = 5000
/** How long the meeting tab stays on Meet's home page before the code counts as unknown. */
const MEET_HOME_SETTLE_MS = 5_000
/** Sign-ins again after the first, before admission: Google's chooser or "Verify it's you" may show more than once. */
export const REAUTHS_MAX = 2
/** Loads of one page, the first included, when the browser's network hiccups. */
export const LOAD_TRIES = 3
/** The wait before the next load grows by this much each time. */
const LOAD_RETRY_MS = 1500
const NET_ERROR = /net::ERR_[A-Z0-9_]+/
/** Chrome's load errors that may pass on another try: a dropped, changed or slow network, or a certificate verifier swapped mid-load; never a certificate it refused. */
export const TRANSIENT_LOAD =
  /^net::ERR_(CERT_VERIFIER_CHANGED|NETWORK_CHANGED|CONNECTION_(RESET|CLOSED|ABORTED|TIMED_OUT|FAILED)|TIMED_OUT|EMPTY_RESPONSE|HTTP2_PROTOCOL_ERROR|QUIC_PROTOCOL_ERROR|NAME_NOT_RESOLVED|INTERNET_DISCONNECTED|ADDRESS_UNREACHABLE|NETWORK_IO_SUSPENDED|SOCKET_NOT_CONNECTED)$/

/** Meet's own home page, where it sends a signed-in browser whose code names no meeting. */
const onMeetHome = (where: PageLocation | null): boolean => {
  if (!where || hostOf(where.url) !== MEET_HOST) return false
  return /^\/(home|landing)?\/?$/.test(new URL(where.url).pathname)
}
/** Whether the tab shows the meeting itself, by its code in Meet's path. */
const onMeeting = (where: PageLocation | null, code: string): boolean =>
  !!where && hostOf(where.url) === MEET_HOST && new URL(where.url).pathname.split('/')[1]?.toLowerCase() === code
const PANEL_SETTLE_MS = 500
/** How long a line may take to show in the chat once it was sent. */
const CHAT_SEEN_MS = 5000
/** How long the field may still hold a line that was sent before it counts as not sent. */
const CHAT_HELD_MS = 1000
/** How often the chat is read while a line waits on it: people wait for that line. */
const CHAT_TICK_MS = 100
/** How long the chat panel may take to show its field. */
const CHAT_OPEN_MS = 5000
/** How long it must have been open before a disabled field means the host turned chat off. */
const CHAT_OFF_MS = 1000

/** How often the page shows a line, whatever its spaces and line breaks. */
export const linesShownScript = (line: string): string => `(() => {
  const bare = (text) => text.replace(/\\s+/g, '');
  return bare(document.body ? document.body.innerText : '').split(bare(${JSON.stringify(line)})).length - 1;
})()`

/** Whether a field still has the line in it, whatever its spaces. */
const holds = (field: Control, line: string): boolean => {
  const bare = (text: string): string => text.replace(/\s+/g, '')
  return bare(field.value ?? '').includes(bare(line).slice(0, 200))
}

/** Meet shows its chat control or field disabled: the host turned chat off. */
const chatDisabled = (snapshot: PageSnapshot): boolean =>
  snapshot.controls.some((control) => control.disabled && (matches(CHAT, control) || matches(CHAT_FIELD, control)))

interface Final {
  kind: 'final'
  state: 'ended' | 'failed'
  reason?: JoinFailureReason
  detail?: string
}
/** One line on its way into the chat. */
interface ChatPost {
  // The chat may have the side panel, so it has to be given back.
  opened: boolean
  // How often the chat showed the line before the page script sent it; absent until it did.
  before?: number
}
type Outcome = { kind: 'refused'; detail: string } | Final

const failed = (reason: JoinFailureReason, detail?: string): Final => ({
  kind: 'final',
  state: 'failed',
  reason,
  ...(detail ? { detail } : {})
})
const ended = (detail?: string): Final => ({ kind: 'final', state: 'ended', ...(detail ? { detail } : {}) })

/** Where a sign-in stopped, without the query or fragment that can carry a ticket or an address, and what the page offered. */
export function stoppedAt(where: PageLocation | null, snapshot?: PageSnapshot | null): string {
  if (!where) return ''
  let page: string
  try {
    const url = new URL(where.url)
    page = url.protocol === 'http:' || url.protocol === 'https:' ? `${url.origin}${url.pathname}` : url.protocol
  } catch {
    return ''
  }
  const title = where.title?.replace(/\s+/g, ' ').trim().slice(0, 120)
  const quoted = (items: string[]) => items.map((item) => `"${item}"`).join(', ')
  const headings = (snapshot?.headings ?? []).slice(0, 4)
  const buttons = [
    ...new Set(
      (snapshot?.controls ?? [])
        .filter((control) => control.role === 'button')
        .map((control) => (control.text || control.label).slice(0, 40))
        .filter(Boolean)
    )
  ].slice(0, 8)
  // Links only from Google's sign-in pages, where they name the bot's own account; a meeting page's could name people.
  const links = hostOf(where.url) === ACCOUNTS_HOST ? named(snapshot, 'link', 40, 8) : []
  return (
    `; stopped at ${page}${title ? ` ("${title}")` : ''}` +
    (headings.length ? `; headings ${quoted(headings)}` : '') +
    (buttons.length ? `; buttons ${quoted(buttons)}` : '') +
    (links.length ? `; links ${quoted(links)}` : '')
  )
}

/** The distinct names of a snapshot's controls of one role. */
const named = (snapshot: PageSnapshot | null | undefined, role: Control['role'], length: number, most: number) =>
  [
    ...new Set(
      (snapshot?.controls ?? [])
        .filter((control) => control.role === role)
        .map((control) => (control.text || control.label).slice(0, length))
        .filter(Boolean)
    )
  ].slice(0, most)

/** The call toolbar's height from the bottom edge. */
const TOOLBAR_BAND_PX = 96
/** A snapshot stops at this many controls, so a toolbar read past it is cut short. */
const SNAPSHOT_CONTROLS_MAX = 400
/** Words of Meet's own controls a log may carry; any other word, a participant's name say, is logged as "…". */
const CONTROL_WORDS = new Set(
  (
    'a add all and activities alt apps are ask call camera caption captions chat close cmd contribute controls ctrl ' +
    'd details e effects everyone for gemini hand here hide host in info information invite is join joined leave ' +
    'list lower manage meeting microphone more notes now of off on open options other others panel participant ' +
    'participants people pin present raise reaction reactions remove screen see send settings share shift show ' +
    'the this to turn unpin view with you your again back home rejoin reload retry return switch'
  ).split(' ')
)
const PEOPLE_WORD = /\b(people|participants?|everyone)\b/i

/** A control's label with every word outside CONTROL_WORDS elided, so the log names Meet's controls and never a person. */
export function controlWords(text: string): string {
  const words = text
    .slice(0, 80)
    .split(/\s+/)
    .filter(Boolean)
    .map((word) => {
      const bare = word.toLowerCase().replace(/[^\p{L}\p{N}+]/gu, '')
      return bare === '' || /^[\d+]+$/.test(bare) || CONTROL_WORDS.has(bare) ? word : '…'
    })
  return words.join(' ').replace(/…( …)+/g, '…')
}

/** Why the People control may not have been found: the toolbar's controls and any People-like control, in Meet's words only. */
export function peopleEvidence(snapshot: PageSnapshot | null | undefined): Record<string, unknown> {
  if (!snapshot) return { snapshot: false }
  const label = (control: Control) =>
    `${control.role}: ${controlWords(control.label || control.text)}${control.disabled ? ' (disabled)' : ''}`
  const toolbar = snapshot.controls.filter((control) => control.rect.y >= snapshot.viewport.height - TOOLBAR_BAND_PX)
  const peopleLike = snapshot.controls.filter((control) => PEOPLE_WORD.test(`${control.label} ${control.text}`))
  return {
    controls: snapshot.controls.length,
    capped: snapshot.controls.length >= SNAPSHOT_CONTROLS_MAX,
    toolbar: [...new Set(toolbar.map(label))].slice(0, 24),
    peopleLike: [...new Set(peopleLike.map(label))].slice(0, 6)
  }
}

/** The origin and path a Google page continues to, never its query. */
export function continueTarget(url: string): string | undefined {
  try {
    const next = new URL(url).searchParams.get('continue')
    if (!next) return undefined
    const target = new URL(next)
    return `${target.origin}${target.pathname}`
  } catch {
    return undefined
  }
}

/** Query parameters of a Google sign-in page that name its flow and never an account. */
const FLOW_PARAMS = ['flowName', 'flowEntry', 'service', 'passive', 'authuser', 'hl'] as const

/** What a Google sign-in page showed, for the log: no field values and only flow parameters, so nothing but the bot's own name and email. */
export function googlePage(where: PageLocation, snapshot: PageSnapshot): Record<string, unknown> {
  const page = stoppedAt(where).replace(/^; stopped at /, '')
  const target = continueTarget(where.url)
  const query = new URL(where.url).searchParams
  const flow = Object.fromEntries(
    FLOW_PARAMS.filter((name) => query.has(name)).map((name) => [name, query.get(name)!.slice(0, 40)])
  )
  // The names of its query parameters, never their values: whether Google carried a way back to Meet.
  const params = [...new Set(query.keys())].slice(0, 20)
  return {
    page,
    ...(Object.keys(flow).length ? { flow } : {}),
    ...(params.length ? { params } : {}),
    headings: (snapshot.headings ?? []).slice(0, 4),
    buttons: named(snapshot, 'button', 60, 10),
    links: named(snapshot, 'link', 60, 10),
    ...(target ? { continue: target } : {})
  }
}

/** The bot's own entry on Google's account chooser: the one control naming its email, only while nothing is asked of the account. */
export function accountEntry(where: PageLocation | null, snapshot: PageSnapshot, email: string): Matcher | undefined {
  if (!where || hostOf(where.url) !== ACCOUNTS_HOST) return undefined
  if (!/accountchooser/i.test(new URL(where.url).pathname)) return undefined
  if (SIGN_IN_SECURITY_ASK.test(snapshot.text) || snapshot.entryField) return undefined
  if (snapshot.controls.some((control) => control.role === 'textbox')) return undefined
  // The whole address, so another account that merely contains it is never taken for the bot's.
  const address = new RegExp(`(?<![\\w.%+-])${email.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-]|\\.\\w)`, 'i')
  const entries = snapshot.controls.filter(
    (control) => !control.disabled && matches({ role: control.role, name: address }, control)
  )
  if (!entries.length) return undefined
  // A link nested in the entry names the email too: the innermost is pressed, and it must lie inside every other.
  const area = (control: Control) => control.rect.width * control.rect.height
  const inner = entries.reduce((a, b) => (area(b) < area(a) ? b : a))
  if (!entries.every((control) => inside(inner.rect, control.rect))) return undefined
  // The matcher names the address itself, so the control found and the one under the pointer must both carry it.
  return { role: inner.role, name: address }
}

/** Google's "Verify it's you" for the signed-in account (`confirmidentifier`): its one Next, never when anything is asked of the account. */
export function identityConfirm(where: PageLocation | null, snapshot: PageSnapshot): Matcher | undefined {
  if (!where || hostOf(where.url) !== ACCOUNTS_HOST) return undefined
  if (!/\/confirmidentifier$/i.test(new URL(where.url).pathname)) return undefined
  if (SIGN_IN_SECURITY_ASK.test(snapshot.text) || snapshot.entryField) return undefined
  if (snapshot.controls.some((control) => control.role === 'textbox')) return undefined
  const nexts = snapshot.controls.filter((control) => !control.disabled && matches(SIGN_IN_NEXT, control))
  return nexts.length === 1 ? SIGN_IN_NEXT : undefined
}

/** Google's own words for asking an account's password, besides its challenge pages. */
const PASSWORD_ASK = /\b(enter|wrong|forgot) (your )?password\b/i

/** Google asking the account itself for a password, a code, a phone or a second factor: never pressed through or tried again (§6). */
export function accountChallenge(where: PageLocation | null, snapshot: PageSnapshot): boolean {
  if (!where || hostOf(where.url) !== ACCOUNTS_HOST) return false
  if (/\/challenge(\/|$)/i.test(new URL(where.url).pathname)) return true
  return SIGN_IN_SECURITY_ASK.test(snapshot.text) || PASSWORD_ASK.test(snapshot.text)
}

/** Where a sign-in page after the first sign-in lets the bot sign in again: its account on the chooser, or Next on "Verify it's you". */
export function reauthEntry(where: PageLocation | null, snapshot: PageSnapshot, email: string): Matcher | undefined {
  return accountEntry(where, snapshot, email) ?? identityConfirm(where, snapshot)
}

const inside = (a: Control['rect'], b: Control['rect']): boolean =>
  a.x >= b.x && a.y >= b.y && a.x + a.width <= b.x + b.width && a.y + a.height <= b.y + b.height

/** The button a sign-in may press on Google's SAML account confirmation or a new account's welcome: the one way on, or Scroll down to reach it; never when anything is asked of the account. */
export function confirmStep(where: PageLocation | null, snapshot: PageSnapshot): Matcher | undefined {
  if (!where || hostOf(where.url) !== 'accounts.google.com') return undefined
  const known =
    new URL(where.url).pathname.startsWith('/speedbump/samlconfirmaccount') ||
    (snapshot.headings ?? []).some((heading) => SIGN_IN_WELCOME.test(heading))
  if (!known || SIGN_IN_SECURITY_ASK.test(snapshot.text)) return undefined
  if (snapshot.entryField || snapshot.controls.some((control) => control.role === 'textbox')) return undefined
  const count = (matcher: Matcher) =>
    snapshot.controls.filter((control) => !control.disabled && matches(matcher, control)).length
  const confirms = count(SIGN_IN_CONFIRM)
  if (confirms === 1) return SIGN_IN_CONFIRM
  return confirms === 0 && count(SIGN_IN_SCROLL) === 1 ? SIGN_IN_SCROLL : undefined
}

/** Starts joining a Google Meet, as a signed-out guest or signed in; returns at once with a handle to the running join. */
export function joinMeeting(options: JoinMeetingOptions): MeetingJoin {
  return new JoinRunner(options)
}

/** Whether a desktop session can show the meeting's browser: macOS, Windows, or Linux with an X or Wayland display. */
export function desktopSession(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  if (platform === 'darwin' || platform === 'win32') return true
  return platform === 'linux' && !!(env.DISPLAY || env.WAYLAND_DISPLAY)
}

/** Where the meeting's browser shows: a given X display, a private Xvfb when installed, else the desktop session. */
export function meetingDisplay(options: {
  display?: string
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
}): 'given' | 'xvfb' | 'desktop' | undefined {
  if (options.display) return 'given'
  const platform = options.platform ?? process.platform
  const env = options.env ?? process.env
  if (platform === 'linux' && findXvfb(env)) return 'xvfb'
  return desktopSession(platform, env) ? 'desktop' : undefined
}

/** The browser launcher of a real join: Chrome on a fresh profile, on a private Xvfb when installed, else on the desktop. */
export function chromeLauncher(
  options: Pick<JoinMeetingOptions, 'chrome' | 'display' | 'env' | 'chromeArgs' | 'onChild' | 'devtools' | 'size'> & {
    trustedSpki?: readonly string[]
  }
): BrowserLauncher {
  const told = (kind: 'display' | 'browser', pid: number | undefined): void => {
    if (pid === undefined) return
    try {
      options.onChild?.({ kind, pid })
    } catch {
      // A listener's failure is its own.
    }
  }
  let xvfb: XvfbHandle | undefined
  return {
    async open() {
      const path = options.chrome ?? findChrome()
      if (!path) throw new UnsupportedError('no Chrome, Chromium or Edge is installed')
      const where = meetingDisplay({ display: options.display })
      if (!where) throw new UnsupportedError('neither Xvfb nor a desktop session is available')
      let display = options.display
      if (where === 'xvfb') {
        if (!xvfb || xvfb.exited) {
          try {
            xvfb = await startXvfb({ size: options.size })
            told('display', xvfb.pid)
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new UnsupportedError('Xvfb is not installed')
            throw error
          }
        }
        display = xvfb.display
      }
      const desktop = where === 'desktop'
      const chrome = await launchChrome({
        path,
        display,
        desktop,
        env: options.env,
        extraArgs: options.chromeArgs,
        size: options.size,
        devtools: options.devtools,
        trustedSpki: options.trustedSpki
      }).catch((error: NodeJS.ErrnoException) => {
        throw error.code === 'ENOENT' || error.code === 'EACCES' ? new UnsupportedError(`cannot run ${path}`) : error
      })
      told('browser', chrome.pid)
      try {
        const connection = await chrome.connect()
        chrome.onExit(() => connection.close())
        const page = await CdpMeetPage.attach(connection)
        return {
          page,
          close: async () => {
            await connection.send('Browser.close').catch(() => undefined)
            connection.close()
            await chrome.close()
          }
        }
      } catch (error) {
        await chrome.close()
        throw error
      }
    },
    async dispose() {
      await xvfb?.stop()
      xvfb = undefined
    }
  }
}

class JoinRunner implements MeetingJoin {
  readonly ended: Promise<JoinStatus>
  private current: JoinStatus = { state: 'joining', attempts: 0 }
  private readonly stopping = new AbortController()
  private readonly clock: Clock
  private readonly rng: Rng
  private readonly name: string
  private page: MeetPage | undefined
  private hand: HumanInput | undefined
  private queue: Promise<unknown> = Promise.resolve()
  // The participant panel is kept open once a read or a signed-in join opened it.
  private keepPeople = false
  private peopleMissingLogged = false
  // Chat has the side panel: a head count read meanwhile is unknown.
  private switching = false
  // Google sign-in pages already logged.
  private readonly googlePages = new Set<string>()
  // Google's chooser came back after a sign-in again: Meet asking once more is the same loop, so the join stops rather than sign in again.
  private chooserLooped = false
  // Signed in, Meet's poll is watched until the bot is in the call, and the knock's time kept for its 401s (§12.3).
  private stopNet: (() => Promise<void>) | undefined
  private knockedAt: number | undefined
  private inCallAt: number | undefined
  // The pages logged as the call goes.
  private readonly callPages = new Set<string>()

  constructor(private readonly options: JoinMeetingOptions) {
    this.clock = options.clock ?? systemClock
    this.rng = options.rng ?? Math.random
    this.name = options.displayName.replace(/\s+/g, ' ').trim().slice(0, 64)
    if (options.signal?.aborted) this.stopping.abort()
    else options.signal?.addEventListener('abort', () => this.stopping.abort(), { once: true })
    // Started on the next tick, so no status reaches onStatus before joinMeeting has returned the handle.
    this.ended = Promise.resolve().then(() => this.run())
  }

  status(): JoinStatus {
    return { ...this.current }
  }

  async leave(): Promise<JoinStatus> {
    this.stopping.abort()
    return this.ended
  }

  async sendChat(text: string, options: { seen?: boolean } = {}): Promise<void> {
    const line = [...text.replace(/\s+/g, ' ').trim()].slice(0, 500).join('')
    if (!line) throw new MeetingChatError('chat_failed', 'the chat line is empty')
    const askedAt = this.clock.now()
    // Answered once the line is posted; the panel goes back after that, still ahead of any other page work.
    await new Promise<void>((resolve, reject) => {
      const work = async (): Promise<void> => {
        const page = this.page
        const hand = this.hand
        if (this.current.state !== 'in_call' || !page || !hand || this.leaving)
          throw new MeetingChatError('not_in_call', 'not in the call')
        this.switching = true
        const chat: ChatPost = { opened: false }
        const times: Record<string, number> = {}
        const mark = (part: string): void => void (times[part] = this.clock.now() - askedAt)
        mark('queuedMs')
        try {
          let shown = await this.postLine(page, hand, line, true, chat, mark)
          if (shown === 'unsent') {
            this.log('chat-script-failed', { ...times })
            shown = await this.postLine(page, hand, line, false, chat, mark)
          }
          this.log('chat-posted', { length: line.length, shown, ...times })
          if (shown !== 'seen' && options.seen)
            throw new MeetingChatError('chat_unseen', 'the line did not show in the meeting chat')
          if (shown === 'unsent') throw new MeetingChatError('chat_failed', 'the line stayed in the chat field')
          resolve()
        } finally {
          if (chat.opened) await this.afterChat(page).catch(() => undefined)
          this.switching = false
        }
      }
      this.exclusive(work).then(resolve, reject)
    })
  }

  // Posts a line and looks for it in the chat: `scripted` by the page script at once, or else with a person's moves and pauses. `unsent` only when it is sure not to be there.
  private async postLine(
    page: MeetPage,
    hand: HumanInput,
    line: string,
    scripted: boolean,
    chat: ChatPost,
    mark: (part: string) => void
  ): Promise<'seen' | 'unseen' | 'unsent'> {
    try {
      await this.openChat(page, scripted, () => (chat.opened = true))
    } catch (error) {
      if (scripted && error instanceof MeetingChatError && error.code === 'chat_failed') return 'unsent'
      throw error
    }
    mark('openMs')
    chat.opened = true
    const before = chat.before ?? (await this.linesShown(page, line))
    if (scripted) {
      if ((await page.evaluateIsolated(fillScript(CHAT_FIELD.name, line))) !== true) return 'unsent'
      mark('textMs')
      chat.before = before
      // With no button to click, the field has the focus and takes a real Enter.
      if (!(await this.press(page, CHAT_SEND))) await hand.pressKey('Enter')
    } else if (chat.before !== undefined) {
      // The script put the line in and sent it, perhaps late: Enter sends what is still there and never a second copy.
      if (await this.click(CHAT_FIELD)) await hand.pressKey('Enter')
    } else {
      if (!(await this.click(CHAT_FIELD)))
        throw new MeetingChatError('chat_failed', 'the meeting chat could not be focused')
      // The page script may have left the line there.
      if ((await this.chatField(page))?.value?.trim()) await hand.clearField()
      // In one step: key by key, a long answer outlasts the service's wait for it (§8.2).
      await hand.insert(line)
      mark('textMs')
      await this.pauseBetween(80, 200)
      await hand.pressKey('Enter')
    }
    mark('sentMs')
    const sentAt = this.clock.now()
    for (;;) {
      const field = await this.chatField(page)
      const held = !!field && holds(field, line)
      if (field && !held && (await this.linesShown(page, line)) > before) {
        mark('seenMs')
        return 'seen'
      }
      const waited = this.clock.now() - sentAt
      if (held && waited >= CHAT_HELD_MS) return 'unsent'
      if (waited >= CHAT_SEEN_MS) return 'unseen'
      await this.clock.sleep(CHAT_TICK_MS)
    }
  }

  // Clicks a control from inside the page: only for the chat in a call, where speed counts more than looking like a person.
  private async press(page: MeetPage, matcher: Matcher): Promise<boolean> {
    return (await page.evaluateIsolated(pressScript(matcher.role, matcher.name))) === true
  }

  private async chatField(page: MeetPage): Promise<Control | undefined> {
    const snapshot = await page.snapshot()
    return (snapshot && find(snapshot, CHAT_FIELD)) || undefined
  }

  // Shows the chat panel with a field that takes messages, or rejects with why there is none; `onClicked` once the panel was asked for.
  private async openChat(page: MeetPage, scripted: boolean, onClicked: () => void): Promise<void> {
    let snapshot = await page.snapshot()
    if (!snapshot || !find(snapshot, CHAT_FIELD)) {
      if (snapshot && chatDisabled(snapshot)) throw new MeetingChatError('chat_disabled', 'the host turned chat off')
      if (!snapshot || !find(snapshot, CHAT))
        throw new MeetingChatError('chat_failed', 'the meeting chat is not available')
      if (!(await (scripted ? this.press(page, CHAT) : this.click(CHAT))))
        throw new MeetingChatError('chat_failed', 'the meeting chat could not be opened')
      onClicked()
      const clicked = this.clock.now()
      const waited = (): number => this.clock.now() - clicked
      // A field that is still loading can look disabled, so that counts only after a while.
      const off = (): boolean => !!snapshot && waited() >= CHAT_OFF_MS && chatDisabled(snapshot)
      while (!(snapshot && find(snapshot, CHAT_FIELD)) && !off() && waited() < CHAT_OPEN_MS) {
        await this.clock.sleep(CHAT_TICK_MS)
        snapshot = await page.snapshot()
      }
    }
    // An enabled field wins over page text, which also carries chat history and captions.
    if (snapshot && find(snapshot, CHAT_FIELD)) return
    if (snapshot && (chatDisabled(snapshot) || CHAT_OFF.test(snapshot.text)))
      throw new MeetingChatError('chat_disabled', 'the host turned chat off')
    throw new MeetingChatError('chat_failed', 'the meeting chat does not take messages')
  }

  private async linesShown(page: MeetPage, line: string): Promise<number> {
    const count = await page.evaluateIsolated(linesShownScript(line))
    return typeof count === 'number' ? count : 0
  }

  async chatOff(): Promise<boolean | undefined> {
    if (this.switching || this.current.state !== 'in_call') return undefined
    return this.exclusive(async () => {
      if (this.current.state !== 'in_call' || !this.page || this.leaving) return undefined
      const page = this.page
      if (!(await page.snapshot())) return undefined
      // Meet can leave the toolbar's button enabled over a panel nobody can write in, so the panel itself is read.
      this.switching = true
      let opened = false
      try {
        await this.openChat(page, false, () => (opened = true))
        return false
      } catch (error) {
        if (error instanceof MeetingChatError) return true
        throw error
      } finally {
        if (opened) await this.afterChat(page).catch(() => undefined)
        this.switching = false
      }
    })
  }

  async title(): Promise<string | undefined> {
    const page = this.page
    if (this.current.state !== 'in_call' || !page || this.leaving) return undefined
    const code = parseMeetCode(this.options.code)
    const where = await page.location().catch(() => null)
    // The address is read before the title, so it is read again: a page that left the meeting meanwhile names nothing.
    if (!code || !onMeeting(where, code) || !onMeeting(await page.location().catch(() => null), code)) return undefined
    return meetingTitle(where?.title, code)
  }

  async marks(): Promise<PageMarks | null> {
    const page = this.page
    if (this.current.state !== 'in_call' || !page || this.leaving) return null
    return readPageMarks(await page.evaluateIsolated(PAGE_MARKS_SCRIPT).catch(() => null))
  }

  async resizePage(size: ScreenSize | null): Promise<void> {
    await this.page?.resize?.(size)
  }

  async participants(): Promise<ParticipantRead> {
    if (this.switching || this.current.state !== 'in_call') return UNKNOWN_PARTICIPANTS
    return this.exclusive(async () => {
      const page = this.page
      if (this.current.state !== 'in_call' || !page || this.leaving) return UNKNOWN_PARTICIPANTS
      this.keepPeople = true
      let value = await page.evaluateIsolated(PEOPLE_SCRIPT)
      if (!panelShown(value)) value = (await this.openPeople(page)) ? await page.evaluateIsolated(PEOPLE_SCRIPT) : null
      const read = participantRead(value)
      if (read.count !== null) return read
      // With no panel, the toolbar's badge or Meet's own alone line still gives a count, though no names.
      const snapshot = await page.snapshot()
      const badge = snapshot ? participantCount(snapshot) : undefined
      if (badge !== undefined) return { count: badge, names: null }
      return (await page.evaluateIsolated(ALONE_SCRIPT)) === true ? { count: 1, names: null } : read
    }).catch(() => UNKNOWN_PARTICIPANTS)
  }

  // Back to the participant panel when it is kept open; otherwise, or when it will not open, the chat is closed as a person would.
  private async afterChat(page: MeetPage): Promise<void> {
    await this.clock.sleep(PANEL_SETTLE_MS)
    if (this.keepPeople) {
      if (await this.openPeople(page, true)) return
      this.log('people-not-reopened')
    }
    // A field left open would take the captions shortcut's keystroke; one already gone needs no click, which would reopen it.
    const before = await page.snapshot()
    if (!before) return this.log('chat-left-open')
    if (!find(before, CHAT_FIELD)) return
    const after = (await this.click(CHAT)) ? await page.snapshot() : null
    if (!after || find(after, CHAT_FIELD)) this.log('chat-left-open')
  }

  // Opens the participant panel unless it shows; Meet shows one side panel at a time, so this also leaves chat.
  private async openPeople(page: MeetPage, scripted = false): Promise<boolean> {
    if (panelShown(await page.evaluateIsolated(PEOPLE_SCRIPT))) return true
    const clicked = await (scripted ? this.press(page, PEOPLE) : this.click(PEOPLE))
    if (clicked)
      for (let i = 0; i < 3; i++) {
        await this.clock.sleep(PANEL_SETTLE_MS)
        if (panelShown(await page.evaluateIsolated(PEOPLE_SCRIPT))) return true
      }
    // Once per call, so the first read that fails says what the page offered instead.
    if (!this.peopleMissingLogged) {
      this.peopleMissingLogged = true
      this.log('people-panel-missing', { clicked, ...peopleEvidence(await page.snapshot()) })
    }
    return false
  }

  private get leaving(): boolean {
    return this.stopping.signal.aborted
  }

  private async run(): Promise<JoinStatus> {
    const code = parseMeetCode(this.options.code)
    if (!code) return this.finish(failed('invalid_meeting', 'not a Google Meet link'))
    if (!this.name) return this.finish(failed('internal', 'the display name is empty'))
    const prepared = await this.options.beforeLaunch?.().then(
      () => undefined,
      (error: unknown) => failed('internal', error instanceof Error ? error.message : String(error))
    )
    if (prepared) return this.finish(prepared)
    const signIn = this.options.signIn
    if (signIn) {
      const checked = checkSignIn(signIn)
      if ('problem' in checked) return this.finish(failed('internal', checked.problem))
    }
    const launcher = this.options.launcher ?? chromeLauncher({ ...this.options, trustedSpki: signIn?.idpSpki })
    // A refusal is retried only as a guest, whose retries belong to the anonymous path.
    const attempts = signIn ? 1 : Math.max(1, Math.floor(this.options.attempts ?? JOIN_DEFAULTS.attempts))
    let outcome: Outcome = failed('refused')
    try {
      for (let attempt = 1; attempt <= attempts; attempt++) {
        if (this.leaving) {
          outcome = ended('left before joining')
          break
        }
        this.update({ state: 'joining', attempts: attempt, detail: undefined, knockedAt: undefined })
        outcome = await this.attempt(launcher, attempt, code)
        if (outcome.kind === 'final') break
        this.log('refused', { attempt, text: outcome.detail })
        if (attempt === attempts) {
          outcome = failed('refused', attempts > 1 ? `refused ${attempts} times: ${outcome.detail}` : outcome.detail)
          break
        }
        const delay = (this.options.retryDelayMs ?? JOIN_DEFAULTS.retryDelayMs) * uniform(this.rng, 1, 1.5)
        this.update({ detail: `refused; trying again in ${Math.round(delay / 1000)} s with a fresh browser` })
        await this.clock.sleep(delay, this.stopping.signal)
      }
    } catch (error) {
      outcome =
        error instanceof UnsupportedError
          ? failed('unsupported', error.message)
          : failed('browser_lost', error instanceof Error ? error.message : String(error))
    } finally {
      await launcher.dispose().catch(() => undefined)
    }
    return this.finish(outcome)
  }

  private async attempt(launcher: BrowserLauncher, attempt: number, code: string): Promise<Outcome> {
    const session = await launcher.open(attempt)
    let stopDrain: (() => Promise<void>) | undefined
    try {
      this.page = session.page
      stopDrain = await this.installScripts(session.page)
      this.hand = new HumanInput(session.page.input, { rng: this.rng, clock: this.clock })
      await this.hand.place()
      if (this.options.signIn) {
        this.options.onStep?.('sign_in')
        const signedIn = await this.signIn(session.page, this.hand, this.options.signIn)
        if (signedIn) return signedIn
      }
      this.options.onStep?.('opening')
      await this.watchPoll(session.page)
      const opened = await this.load(session.page, meetJoinUrl(code), 'the meeting page')
      if (opened) return opened
      this.log('opened', { attempt })
      return await this.joinLoop(session.page, this.hand)
    } finally {
      await stopDrain?.()
      await this.endPollWatch()
      await this.exclusive(async () => {
        this.page = undefined
        this.hand = undefined
      })
      await session.close().catch(() => undefined)
    }
  }

  // Signed in, each 401 on Meet's own calls is logged in one line, as Meet's page may leave for the account chooser after it, in the call too.
  private async watchPoll(page: MeetPage): Promise<void> {
    this.knockedAt = undefined
    this.inCallAt = undefined
    if (!this.options.signIn || !page.watchNetwork) return
    const poll = new CallWatch((call) => {
      const now = this.clock.now()
      this.log('meet-401', {
        call,
        ...(this.knockedAt === undefined ? {} : { afterKnockMs: now - this.knockedAt }),
        ...(this.inCallAt === undefined ? {} : { inCallMs: now - this.inCallAt })
      })
    })
    try {
      const watching = await page.watchNetwork((method, params) => poll.take(method, params))
      this.stopNet = () => watching.stop()
    } catch (error) {
      this.log('network-watch-failed', { message: error instanceof Error ? error.message : String(error) })
    }
  }

  private async endPollWatch(): Promise<void> {
    const stop = this.stopNet
    this.stopNet = undefined
    await stop?.().catch(() => undefined)
  }

  private async installScripts(page: MeetPage): Promise<() => Promise<void>> {
    const stops: (() => Promise<void>)[] = []
    for (const script of this.options.pageScripts ?? []) {
      const stop = await this.installScript(page, script)
      if (stop) stops.push(stop)
    }
    return async () => void (await Promise.all(stops.map((stop) => stop())))
  }

  // Registers the page script before anything loads and drains it until stopped; a failure is logged and the join goes on without it.
  private async installScript(page: MeetPage, script: PageScript): Promise<(() => Promise<void>) | undefined> {
    if (!page.addScriptOnNewDocument || !page.evaluateMain) return undefined
    try {
      await page.addScriptOnNewDocument(script.source)
      this.log('page-script-installed')
    } catch (error) {
      this.log('page-script-failed', { message: error instanceof Error ? error.message : String(error) })
      return undefined
    }
    const stop = new AbortController()
    const drain = async (): Promise<void> => {
      const value = await page.evaluateMain!(typeof script.drain === 'string' ? script.drain : script.drain()).catch(
        () => null
      )
      if (value === null || value === undefined) return
      try {
        script.onDrain(value)
      } catch {
        // A listener's failure is its own.
      }
    }
    const loop = (async () => {
      while (!stop.signal.aborted && !page.closed) {
        await this.clock.sleep(script.everyMs ?? 250, stop.signal)
        if (!stop.signal.aborted && !page.closed) await drain()
      }
    })()
    // The last drain takes what the page queued as the call ended.
    return async () => {
      stop.abort()
      await loop
      if (!page.closed) await drain()
    }
  }

  // The ticket cookie on the IdP's host, Google's sign-in page, the bot's email, then a Google session cookie (google-meeting-service.md §12.3).
  private async signIn(page: MeetPage, hand: HumanInput, signIn: SignInOptions): Promise<Final | undefined> {
    // Checked before the browser started.
    const idp = new URL(signIn.idpUrl)
    try {
      await page.setCookie({
        name: SIGN_IN_TICKET_COOKIE,
        value: signIn.ticket,
        url: `${idp.origin}/`,
        httpOnly: true,
        secure: true,
        sameSite: 'Lax'
      })
    } catch (error) {
      return failed('internal', `the sign-in ticket could not be set: ${(error as Error).message}`)
    }
    const opened = await this.load(page, GOOGLE_SIGN_IN_URL, "Google's sign-in page")
    if (opened) return opened
    this.log('sign-in-opened')
    const timeoutMs = signIn.timeoutMs ?? SIGN_IN_TIMEOUT_MS
    let deadline = this.clock.now() + timeoutMs
    let submitted = false
    let steps = 0
    let sessionAt: number | undefined
    for (;;) {
      await this.clock.sleep(TICK_MS, this.stopping.signal)
      if (this.leaving) return ended('left before joining')
      if (page.closed) return failed('browser_lost', 'the browser closed while signing in')
      const where = await page.location()
      // Google carries the session over to Meet on its way to the continue URL, so the sign-in is done once the browser lands there.
      if (hasGoogleSession(await page.cookies(GOOGLE_COOKIE_URLS).catch(() => []))) {
        sessionAt ??= this.clock.now()
        // A session that drops before landing still fails, at the later of the deadline and the landing wait.
        deadline = Math.max(deadline, sessionAt + SIGN_IN_LANDING_MS)
        if (hostOf(where?.url ?? '') === MEET_HOST || this.clock.now() - sessionAt >= SIGN_IN_LANDING_MS) {
          this.log('signed-in', hostOf(where?.url ?? '') === MEET_HOST ? {} : { landed: false })
          try {
            this.options.onSignedIn?.()
          } catch {
            // A listener's failure is its own.
          }
          return undefined
        }
      }
      // Kept apart from a failed sign-in, so an IdP that is down never marks the account unhealthy (§15).
      if (where?.unreachableUrl && hostOf(where.unreachableUrl) === idp.host)
        return failed('idp_unreachable', 'the browser could not reach the IdP')
      if (this.clock.now() > deadline) {
        const seen = await page.snapshot()
        return failed(
          'sign_in_failed',
          `no Google session after ${Math.round(timeoutMs / 1000)} s${stoppedAt(where, seen)}`
        )
      }
      const snapshot = await page.snapshot()
      if (!snapshot) continue
      if (where && hostOf(where.url) === idp.host && IDP_REFUSED.test(snapshot.text))
        return failed('sign_in_failed', `the IdP refused the sign-in${stoppedAt(where)}`)
      if (submitted && accountChallenge(where, snapshot)) return this.challenged(where, snapshot)
      // Google's own steps after the IdP: one way on, nothing added to the account, a few at most.
      const step = submitted && steps < SIGN_IN_STEPS_MAX ? confirmStep(where, snapshot) : undefined
      if (step) {
        await this.pauseBetween(400, 1000)
        if (await this.confirm(step)) {
          steps++
          this.log('sign-in-confirmed', {
            page: stoppedAt(where).replace(/^; stopped at /, ''),
            button: step === SIGN_IN_SCROLL ? 'scroll' : 'confirm'
          })
          deadline = Math.max(deadline, this.clock.now() + SIGN_IN_CONFIRM_GRACE_MS)
        }
        continue
      }
      const field = find(snapshot, SIGN_IN_EMAIL)
      if (submitted || !field) continue
      await this.pauseBetween(400, 1000)
      if (!(await this.click(SIGN_IN_EMAIL))) continue
      if (field.value) await hand.clearField()
      await hand.type(signIn.email)
      await this.clock.sleep(300)
      const typed = await page.snapshot()
      if (!typed || find(typed, SIGN_IN_EMAIL)?.value !== signIn.email) {
        this.log('sign-in-email-mistyped')
        await hand.clearField()
        continue
      }
      await this.pauseBetween(300, 900)
      if (find(typed, SIGN_IN_NEXT)) submitted = await this.click(SIGN_IN_NEXT)
      else {
        await hand.pressKey('Enter')
        submitted = true
      }
      if (submitted) this.log('sign-in-email-sent')
    }
  }

  // The bot's entry on Google's account chooser or Next on "Verify it's you", with a fresh ticket on the IdP's host for when Google asks the IdP again; once back on Meet the join looks for the waiting room again (§12.3).
  private async signInAgain(page: MeetPage, signIn: SignInOptions, entry: Matcher): Promise<Final | undefined> {
    const idp = new URL(signIn.idpUrl)
    const ticket = await this.setNextTicket(page, signIn, idp)
    if (typeof ticket !== 'boolean') return ticket
    this.log('reauth-started', { ticket })
    await this.pauseBetween(400, 1000)
    const pressedAt = (await page.location())?.url
    const chosen = await this.pressEntry(entry, signIn.email)
    if (!chosen)
      return failed(
        'signed_out',
        `the way on from Google's sign-in page could not be pressed${stoppedAt(await page.location(), await page.snapshot())}`
      )
    this.log('reauth-account-chosen')
    const timeoutMs = signIn.timeoutMs ?? SIGN_IN_TIMEOUT_MS
    let deadline = this.clock.now() + timeoutMs
    let viaIdp = false
    let leftEntry = false
    let steps = 0
    for (;;) {
      await this.clock.sleep(TICK_MS, this.stopping.signal)
      if (this.leaving) return ended('left before joining')
      if (page.closed) return failed('browser_lost', 'the browser closed while signing in again')
      const where = await page.location()
      const host = hostOf(where?.url ?? '')
      if (host === MEET_HOST) {
        this.log('reauth-back-on-meet', { viaIdp })
        return undefined
      }
      if (where?.unreachableUrl && hostOf(where.unreachableUrl) === idp.host)
        return failed('idp_unreachable', 'the browser could not reach the IdP')
      if (host === idp.host) viaIdp = true
      const snapshot = await page.snapshot()
      if (this.clock.now() > deadline) {
        const how = viaIdp ? ' and the IdP answered' : ''
        return failed(
          'signed_out',
          `Google did not return to Meet after the bot signed in again${how}${stoppedAt(where, snapshot)}`
        )
      }
      if (!snapshot || !where) continue
      if (host === idp.host && IDP_REFUSED.test(snapshot.text))
        return failed('signed_out', `the IdP refused the second sign-in${stoppedAt(where)}`)
      if (accountChallenge(where, snapshot)) return this.challenged(where, snapshot)
      if (host === ACCOUNTS_HOST) await this.noteGooglePage(page, where, snapshot)
      // Google's chooser back after the press looped on test without reaching Meet: open the meeting again instead (§12.3).
      const entryAgain = reauthEntry(where, snapshot, signIn.email)
      if (!entryAgain || where.url !== pressedAt) leftEntry = true
      if (leftEntry && entryAgain) {
        this.chooserLooped = true
        const session = hasGoogleSession(await page.cookies(GOOGLE_COOKIE_URLS).catch(() => []))
        this.log('reauth-chooser-again', { viaIdp, session, page: googlePage(where, snapshot).page })
        return undefined
      }
      const step = steps < SIGN_IN_STEPS_MAX ? confirmStep(where, snapshot) : undefined
      if (!step) continue
      await this.pauseBetween(400, 1000)
      if (await this.confirm(step)) {
        steps++
        this.log('reauth-confirmed', {
          page: stoppedAt(where).replace(/^; stopped at /, ''),
          button: step === SIGN_IN_SCROLL ? 'scroll' : 'confirm'
        })
        deadline = Math.max(deadline, this.clock.now() + SIGN_IN_CONFIRM_GRACE_MS)
      }
    }
  }

  // One more ticket from the service as the IdP's cookie: whether one was set, or the end of the join.
  private async setNextTicket(page: MeetPage, signIn: SignInOptions, idp: URL): Promise<boolean | Final> {
    const ticket = await signIn.nextTicket?.().catch(() => undefined)
    if (this.leaving) return ended('left before joining')
    if (!ticket) return false
    try {
      await page.setCookie({
        name: SIGN_IN_TICKET_COOKIE,
        value: ticket,
        url: `${idp.origin}/`,
        httpOnly: true,
        secure: true,
        sameSite: 'Lax'
      })
    } catch (error) {
      return failed('signed_out', `the second sign-in ticket could not be set: ${(error as Error).message}`)
    }
    return true
  }

  // The bot's entry, pressed once only while the page still offers that same entry.
  private pressEntry(entry: Matcher, email: string): Promise<boolean> {
    return this.pressChecked(entry, (where, snapshot) => {
      const still = reauthEntry(where, snapshot, email)
      return still?.role === entry.role && still.name.source === entry.name.source
    })
  }

  // Logged as an account problem, so the service marks the account and tries nothing more with it (§6).
  private challenged(where: PageLocation | null, snapshot: PageSnapshot): Final {
    this.log('account-challenged', where && hostOf(where.url) === ACCOUNTS_HOST ? googlePage(where, snapshot) : {})
    return failed(
      'account_challenged',
      `Google asked the account for more than its sign-in${stoppedAt(where, snapshot)}`
    )
  }

  // Loads a page, trying again a few times on a network hiccup; a load that still fails is a network problem, never a refused certificate retried.
  private async load(page: MeetPage, url: string, what: string): Promise<Final | undefined> {
    for (let attempt = 1; ; attempt++) {
      const error = await page.navigate(url).then(
        () => undefined,
        (caught: unknown) => (caught instanceof Error ? caught : new Error(String(caught)))
      )
      if (!error) return undefined
      const code = NET_ERROR.exec(error.message)?.[0]
      if (!code || !TRANSIENT_LOAD.test(code) || attempt >= LOAD_TRIES)
        return failed(code ? 'network_error' : 'internal', `${what} did not load: ${error.message}`)
      this.log('load-retried', { what, error: code, attempt })
      await this.clock.sleep(LOAD_RETRY_MS * attempt, this.stopping.signal)
      if (this.leaving) return ended('left before joining')
    }
  }

  // Each Google sign-in page the meeting tab shows, logged once with the history that led there.
  private async noteGooglePage(page: MeetPage, where: PageLocation, snapshot: PageSnapshot): Promise<void> {
    const seen = googlePage(where, snapshot)
    const key = JSON.stringify(seen)
    if (this.googlePages.has(key)) return
    this.googlePages.add(key)
    const trail = (await page.trail?.().catch(() => [])) ?? []
    this.log('google-page', { ...seen, ...(trail.length ? { trail } : {}) })
  }

  // What stands in the tab as a call goes, each different page once: where it is, which of Meet's own words it shows and its buttons in those words, never a code, a name or a text.
  private async noteCallPage(page: MeetPage, snapshot: PageSnapshot | null): Promise<void> {
    const where = await page.location().catch(() => null)
    const code = parseMeetCode(this.options.code)
    const stands = code && onMeeting(where, code) ? 'meeting' : where ? originAndPath(where.url) : null
    const seen = {
      page: stands, // Not `at`, which is the log line's own time.
      read: !!snapshot,
      leave: !!snapshot && !!find(snapshot, LEAVE),
      says: snapshot ? CALL_WORDS.flatMap((words) => words.exec(snapshot.text)?.[0] ?? []) : [],
      buttons: [
        ...new Set(
          (snapshot?.controls ?? [])
            .filter((control) => control.role === 'button')
            .map((control) => controlWords(control.label || control.text))
        )
      ].slice(0, 16)
    }
    const key = JSON.stringify(seen)
    if (this.callPages.has(key) || this.callPages.size >= CALL_PAGES_LOGGED) return
    this.callPages.add(key)
    this.log('call-page', seen)
  }

  // Once a second, handle whatever is showing by priority, with no fixed coordinates or order (§2.4).
  private async joinLoop(page: MeetPage, hand: HumanInput): Promise<Outcome> {
    const loadTimeout = this.options.loadTimeoutMs ?? JOIN_DEFAULTS.loadTimeoutMs
    let deadline = this.clock.now() + loadTimeout
    let named = false
    let asked = false
    let waiting = false
    let nextIdle = 0
    let homeSince: number | undefined
    let offMeetSince: number | undefined
    let reauths = 0
    let prejoin = false
    const signIn = this.options.signIn
    const deviceTries = new Map<Matcher, number>()
    for (;;) {
      await this.clock.sleep(TICK_MS, this.stopping.signal)
      if (this.leaving) return ended(waiting ? 'left the waiting room' : 'left before joining')
      if (page.closed) return failed('browser_lost', 'the browser closed')
      const now = this.clock.now()
      const snapshot = await page.snapshot()
      if (!snapshot) {
        if (now > deadline) return failed('internal', 'the meeting page did not load')
        continue
      }
      const refused = REFUSED.exec(snapshot.text)
      if (refused) return { kind: 'refused', detail: refused[0] }
      const denied = deniedReason(snapshot.text)
      if (denied) return failed(denied.reason, denied.detail)
      const where = await page.location()
      // Google's sign-in pages in the meeting tab: the knock asked for the account again (google-meeting-service.md §12.3).
      if (where && hostOf(where.url) === ACCOUNTS_HOST) {
        offMeetSince ??= now
        await this.noteGooglePage(page, where, snapshot)
        if (waiting) {
          waiting = false
          this.update({ state: 'joining', knockedAt: undefined })
        }
        if (signIn && accountChallenge(where, snapshot)) return this.challenged(where, snapshot)
        const entry =
          signIn && reauths < REAUTHS_MAX && !this.chooserLooped
            ? reauthEntry(where, snapshot, signIn.email)
            : undefined
        if (signIn && entry) {
          reauths++
          const back = await this.signInAgain(page, signIn, entry)
          if (back) return back
          // Google may continue to Meet's home page rather than the meeting, which would read as a link not found.
          const code = parseMeetCode(this.options.code)
          const landed = await page.location()
          if (code && !onMeeting(landed, code)) {
            const reopened = await this.load(page, meetJoinUrl(code), 'the meeting page')
            if (reopened) return reopened
            this.log('reopened-after-reauth')
          }
          homeSince = undefined
          asked = false
          prejoin = false
          offMeetSince = undefined
          deadline = this.clock.now() + loadTimeout
          continue
        }
        if (now - offMeetSince < OFF_MEET_GRACE_MS) continue
        const when = asked ? 'after asking to join' : 'after opening the meeting'
        const again = this.chooserLooped
          ? ", again after Google's chooser came back and the meeting was opened again"
          : reauths
            ? ', again after signing in again'
            : ''
        return failed('signed_out', `Google asked the bot to sign in ${when}${again}${stoppedAt(where, snapshot)}`)
      }
      offMeetSince = undefined
      homeSince = onMeetHome(where) ? (homeSince ?? now) : undefined
      if (homeSince !== undefined && now - homeSince >= MEET_HOME_SETTLE_MS)
        return failed(
          'invalid_meeting',
          `Meet opened its home page instead of the meeting${stoppedAt(where, snapshot)}`
        )
      const waitingText = WAITING.test(snapshot.text)
      if (!waitingText && find(snapshot, LEAVE)) return this.inCall(page, hand)
      if (waitingText) {
        if (!waiting) {
          waiting = true
          deadline = now + (this.options.admitTimeoutMs ?? JOIN_DEFAULTS.admitTimeoutMs)
          nextIdle = now + uniform(this.rng, 6000, 14_000)
          this.update({ state: 'waiting', knockedAt: this.iso(now) })
        }
        if (now > deadline) return failed('admit_timeout', 'no one admitted the agent in time')
        if (now >= nextIdle) {
          await hand.drift(snapshot.viewport)
          nextIdle = this.clock.now() + uniform(this.rng, 6000, 14_000)
        }
        continue
      }
      if (now > deadline) {
        const why = asked ? 'no waiting room after asking to join' : 'the join page offered no way in'
        return failed('internal', `${why}${stoppedAt(where, snapshot)}`)
      }
      const way = this.options.rejoin && find(snapshot, SWITCH_HERE) ? SWITCH_HERE : JOIN
      if (!prejoin && (find(snapshot, way) || find(snapshot, NAME_FIELD) || find(snapshot, GUEST))) {
        prejoin = true
        this.options.onStep?.('prejoin')
      }
      const overlay = firstShown(snapshot, OVERLAYS)
      if (overlay) {
        await this.pauseBetween(800, 2200)
        if (await this.click(overlay))
          this.log('dismissed', { overlay: overlay.name.source, headings: (snapshot.headings ?? []).slice(0, 3) })
        continue
      }
      // Signed in, Meet asks for no name; a guest path means the session did not hold.
      if (this.options.signIn && (find(snapshot, GUEST) || find(snapshot, NAME_FIELD)))
        return reauths
          ? failed('signed_out', 'Meet offered to join as a guest after the bot signed in again')
          : failed('sign_in_failed', 'Meet offered to join as a guest: the browser is not signed in')
      if (find(snapshot, GUEST)) {
        await this.pauseBetween(800, 2200)
        if (await this.click(GUEST)) this.log('continue-as-guest')
        continue
      }
      const field = find(snapshot, NAME_FIELD)
      if (field && !named) {
        await this.pauseBetween(400, 1000)
        if (await this.click(NAME_FIELD)) {
          if (field.value) await hand.clearField()
          await hand.type(this.name)
          await this.clock.sleep(500)
          const typed = await page.snapshot()
          named = (typed && find(typed, NAME_FIELD)?.value) === this.name
          this.log('named', { ok: named })
          if (!named) await hand.clearField()
        }
        continue
      }
      if (asked) continue
      const device = [MIC_OFF, CAMERA_OFF].find(
        (matcher) => find(snapshot, matcher) && (deviceTries.get(matcher) ?? 0) < DEVICE_TRIES
      )
      if (device) {
        deviceTries.set(device, (deviceTries.get(device) ?? 0) + 1)
        await this.pauseBetween(400, 1000)
        if (await this.click(device)) this.log('device-off', { device: device === MIC_OFF ? 'microphone' : 'camera' })
        continue
      }
      const join = find(snapshot, way)
      if (join && (named || !field)) {
        await this.pauseBetween(300, 900)
        if (await this.click(way)) {
          asked = true
          deadline = this.clock.now() + loadTimeout
          this.log('join-clicked', { label: join.text || join.label })
          this.knockedAt = this.clock.now()
          await this.clock.sleep(2500)
        }
      }
    }
  }

  // In the call: watch for its end, dismiss prompts, drift now and then, read captions, and leave on request, alone or in silence (§4.3).
  private async inCall(page: MeetPage, hand: HumanInput): Promise<Outcome> {
    const joinedAt = this.clock.now()
    this.inCallAt = joinedAt
    // Signed in with no page script to list who is in the call, the head count is read from the participant panel (§7.4).
    const panel = !!this.options.signIn && !this.options.pageScripts?.length
    if (panel) this.keepPeople = true
    this.update({ state: 'in_call', joinedAt: this.iso(joinedAt), detail: undefined })
    this.log('in-call')
    if (panel && !(await this.exclusive(() => this.openPeople(page)).catch(() => false))) this.log('people-not-opened')
    const { onChatCommand } = this.options
    const chat = onChatCommand
      ? new ChatWatch(page, { deliver: onChatCommand, log: (event, fields) => this.log(event, fields) })
      : undefined
    await chat?.tick()
    const onCaptions = this.options.onCaptions
    const captions = onCaptions
      ? new CaptionWatch(page, {
          clock: this.clock,
          askAt: joinedAt + uniform(this.rng, 3000, 6000),
          deliver: onCaptions,
          log: (event, fields) => this.log(event, fields)
        })
      : undefined
    const hands = {
      click: (matcher: Matcher) => this.click(matcher),
      shortcut: async () => {
        await this.pauseBetween(400, 1000)
        await hand.type('c')
      }
    }
    // The blocks still on screen are handed over before the page goes.
    const finishing = async (): Promise<void> => {
      await captions?.finish().catch(() => undefined)
    }
    const closing = async (outcome: Outcome): Promise<Outcome> => {
      await finishing()
      return outcome
    }
    const hangUp = async (): Promise<void> => {
      await finishing()
      if (!page.closed && (await this.click(LEAVE))) await this.clock.sleep(2500)
    }
    const leaving = async (detail: string): Promise<Outcome> => {
      this.log('leaving', { why: detail })
      await hangUp()
      return ended(detail)
    }
    // The words with which Meet's page says that the call is over: they count once the controls or the sound are gone, as nothing shown in a running call may end it (§7.4).
    const endingOf = (snapshot: PageSnapshot | null): string | undefined =>
      snapshot?.ending && (!find(snapshot, LEAVE) || this.options.soundGone?.()) ? snapshot.ending : undefined
    let gone = 0
    let offMeetSince: number | undefined
    let lastWords: string | undefined
    let soundGoneAt: number | undefined
    // Waits for the next tick; with the page's sound gone it looks for the words a call ends with meanwhile (§5.5).
    const rest = async (): Promise<void> => {
      const { soundGone } = this.options
      if (!soundGone) return this.clock.sleep(CALL_TICK_MS, this.stopping.signal)
      const until = this.clock.now() + CALL_TICK_MS
      while (!this.leaving && !page.closed && !lastWords && this.clock.now() < until) {
        const now = this.clock.now()
        soundGoneAt = soundGone() ? (soundGoneAt ?? now) : undefined
        const looking = soundGoneAt !== undefined && now - soundGoneAt < LAST_LOOK_MS
        if (looking) {
          const snapshot = await page.snapshot()
          lastWords = endingOf(snapshot)
          await this.noteCallPage(page, snapshot)
        }
        if (!lastWords) await this.clock.sleep(looking ? LAST_LOOK_TICK_MS : SOUND_TICK_MS, this.stopping.signal)
      }
    }
    // The controls are gone and Meet said nothing: only a tab that stands on Google's sign-in page is a lost call, never a page that leaves it open (§7.4).
    const without = async (snapshot: PageSnapshot | null): Promise<Outcome | undefined> => {
      gone++
      await this.noteCallPage(page, snapshot)
      const where = await page.location().catch(() => null)
      if (this.options.signIn && where && hostOf(where.url) === ACCOUNTS_HOST) {
        offMeetSince ??= this.clock.now()
        if (this.clock.now() - offMeetSince < OFF_MEET_GRACE_MS) return undefined
        if (snapshot) await this.noteGooglePage(page, where, snapshot)
        return closing(failed('call_lost', `Meet left the call for Google's sign-in page${stoppedAt(where)}`))
      }
      offMeetSince = undefined
      if (gone < CALL_GONE_TICKS) return undefined
      return closing(ended(snapshot ? 'the call controls disappeared' : 'the call page stopped answering'))
    }
    let aloneSince: number | undefined
    let nextIdle = this.clock.now() + uniform(this.rng, 8000, 20_000)
    for (;;) {
      await rest()
      if (this.leaving) {
        await this.exclusive(hangUp).catch(() => undefined)
        return ended('left the call')
      }
      if (page.closed) return failed('browser_lost', 'the browser closed during the call')
      const outcome = await this.exclusive(async (): Promise<Outcome | undefined> => {
        if (lastWords) return closing(ended(lastWords))
        await chat?.tick()
        const snapshot = await page.snapshot()
        const over = endingOf(snapshot)
        if (over) return closing(ended(over))
        if (!snapshot || !find(snapshot, LEAVE)) return without(snapshot)
        gone = 0
        offMeetSince = undefined
        // Only a count that reads 1 keeps the alone clock running; a higher or unread one stops it.
        const seenAt = this.clock.now()
        aloneSince = participantCount(snapshot) === 1 ? (aloneSince ?? seenAt) : undefined
        const overlay = firstShown(snapshot, CALL_OVERLAYS)
        if (overlay) {
          await this.pauseBetween(800, 2200)
          if (await this.click(overlay)) this.log('dismissed', { overlay: overlay.name.source })
        } else if (this.clock.now() >= nextIdle) {
          await hand.drift(snapshot.viewport)
          nextIdle = this.clock.now() + uniform(this.rng, 8000, 20_000)
        }
        await captions?.tick(snapshot, hands)
        // Decided after this tick's caption read, so words spoken just now keep the agent in.
        const now = this.clock.now()
        if (!this.options.signIn && aloneSince !== undefined && now - aloneSince >= ALONE_LEAVE_MS)
          return leaving('everyone else left')
        const quietSince = this.options.captionSilenceLeave === false ? undefined : captions?.quietSince()
        if (quietSince !== undefined && now - quietSince >= SILENCE_LEAVE_MS)
          return leaving(`nobody has spoken for ${SILENCE_LEAVE_MS / 60_000} minutes`)
        return undefined
      })
      if (outcome) return outcome
    }
  }

  /** Moves to a control and presses only if that control is under the pointer when the hand arrives. */
  private async click(matcher: Matcher): Promise<boolean> {
    const page = this.page
    const hand = this.hand
    if (!page || !hand) return false
    for (let i = 0; i < CLICK_TRIES; i++) {
      const snapshot = await page.snapshot()
      const control = snapshot && find(snapshot, matcher)
      if (!control) return false
      const at = await hand.moveInto(control.rect)
      const hit = await page.controlAt(at.x, at.y)
      if (hit && matches(matcher, hit)) {
        await hand.press()
        return true
      }
    }
    return false
  }

  // Like click, but the page must still be one to click through right before each press, since it can change meanwhile.
  private confirm(step: Matcher): Promise<boolean> {
    return this.pressChecked(step, (where, snapshot) => confirmStep(where, snapshot) === step)
  }

  // Presses what the matcher names only while the page still passes the check, read again right before the press.
  private async pressChecked(
    matcher: Matcher,
    check: (where: PageLocation | null, snapshot: PageSnapshot) => boolean
  ): Promise<boolean> {
    const page = this.page
    const hand = this.hand
    if (!page || !hand) return false
    const still = async () => {
      const snapshot = await page.snapshot()
      return snapshot && check(await page.location(), snapshot) ? snapshot : null
    }
    for (let i = 0; i < CLICK_TRIES; i++) {
      const snapshot = await still()
      const control = snapshot && find(snapshot, matcher)
      if (!control) return false
      const at = await hand.moveInto(control.rect)
      const hit = await page.controlAt(at.x, at.y)
      if (hit && matches(matcher, hit) && (await still())) {
        await hand.press()
        return true
      }
    }
    return false
  }

  private pauseBetween(lo: number, hi: number): Promise<void> {
    return this.clock.sleep(uniform(this.rng, lo, hi))
  }

  // Runs page work one piece at a time, so a chat line never interleaves with the watcher's input.
  private exclusive<T>(work: () => Promise<T>): Promise<T> {
    const result = this.queue.then(work, work)
    this.queue = result.catch(() => undefined)
    return result
  }

  private finish(outcome: Outcome): JoinStatus {
    const final = outcome.kind === 'final' ? outcome : failed('refused', outcome.detail)
    this.update({
      state: final.state,
      reason: final.reason,
      detail: final.detail,
      endedAt: this.iso(this.clock.now())
    })
    this.log(final.state, { reason: final.reason, detail: final.detail })
    return this.status()
  }

  private update(patch: Partial<JoinStatus>): void {
    if (isFinal(this.current.state)) return
    const next: JoinStatus = { ...this.current, ...patch }
    for (const key of Object.keys(next) as (keyof JoinStatus)[]) if (next[key] === undefined) delete next[key]
    if (next.detail) next.detail = next.detail.slice(0, DETAIL_MAX)
    this.current = next
    try {
      this.options.onStatus?.(this.status())
    } catch {
      // A listener's failure is its own.
    }
  }

  private log(event: string, fields: Record<string, unknown> = {}): void {
    try {
      this.options.log?.(event, fields)
    } catch {
      // Logging never breaks the join.
    }
  }

  private iso(ms: number): string {
    return new Date(ms).toISOString()
  }
}
