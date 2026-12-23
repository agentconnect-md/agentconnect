// The switch for shared screens (google-meeting-service.md §7.6): who may be recorded when, what the bot says about it, and the commands typed in the chat.
import type { Clock, TimerHandle } from '@agentconnect.md/connection'
import { SCREEN_COMMANDS, type ScreenSwitchBy } from '@agentconnect.md/protocol'
import { MeetingChatError } from '../join.js'
import type { ScreenFault } from './screens.js'
import type { Share } from './share.js'

export const SCREEN_LINES = {
  ask: 'Should I record the shared screen? Type "start video" here, or say "notetaker, start video". Until then I only record audio.',
  on: 'Video recording started: I record shared screens. A camera may appear by mistake. Type "stop video" to stop.',
  off: "Video recording stopped. I'm still recording audio.",
  fault:
    'Video recording stopped because of a technical problem. I\'m still recording audio. Type "start video" to start it again.',
  missed: "I can't record this shared screen. I'm still recording audio."
} as const

/** How often the switch can be turned on in a meeting. */
export const SCREEN_ONS_MAX = 10
/** How long a share is on before the bot asks about it. */
export const ASK_AFTER_MS = 5000
/** How often it is checked that chat still works while the switch is on, since a stop is typed there. */
export const CHAT_CHECK_MS = 60_000
/** How soon a reading that it does not is checked again, as the page's controls can be hidden for a moment. */
export const CHAT_AGAIN_MS = 5000
/** How long a start that the bot itself posted is not taken for somebody's command. */
const OWN_LINE_MS = 30_000
const TICK_MS = 1000

/** Why the switch went off by itself: the recorder, a browser that was lost, or a line that could not be posted. */
export type SwitchFault = ScreenFault | 'restart' | 'line' | 'chat_off'

export interface ScreenSwitchOptions {
  clock: Clock
  screens: { readonly recording: boolean; turn(on: boolean): void }
  // How often it was turned on before, in this meeting's earlier browsers.
  ons: number
  asks: boolean
  // Posts one line in the chat; with `seen` it rejects unless the line then shows there.
  post: (line: string, seen: boolean) => Promise<void>
  // Posts the joining line again, as it reads while the switch is on.
  repeat: () => Promise<void>
  chatOff: () => Promise<boolean | undefined>
  sharing: () => boolean | null
  // When a share's presenter last came into the call.
  cameAt: (share: Share | undefined) => number
  onTurned: (on: boolean, by: ScreenSwitchBy, reason?: string) => void
  onAsked: () => void
  log: (event: string, fields?: Record<string, unknown>) => void
}

const fold = (text: string): string =>
  text
    .normalize('NFKC')
    .trim()
    .replace(/[.!。]$/, '')
    .trimEnd()
    .replace(/\s+/g, ' ')
    .toLowerCase()

/** What a whole chat message asks of the switch: on, off, or nothing. */
export function typedCommand(text: string): boolean | undefined {
  const said = fold(text)
  if ((SCREEN_COMMANDS.on as readonly string[]).includes(said)) return true
  return (SCREEN_COMMANDS.off as readonly string[]).includes(said) ? false : undefined
}

export class ScreenSwitch {
  /** On, or going on once its line is in the chat. */
  wanted = false
  // Changes with every use, so a line posted for an older one starts nothing.
  private use = 0
  private touchedAt: number
  private used: boolean
  private ons: number
  // When the last line began to be posted that says screens are recorded; whoever came later has not been told.
  private toldAt = -Infinity
  private telling = false
  // A share waits for its presenter to be told.
  private untold = false
  private sharedSince: number | undefined
  private checkAt = 0
  private seemsOff = false
  private missedSaid = false
  private asks: boolean
  private timer: TimerHandle | undefined
  private closed = false
  private readonly ids = new Set<string>()
  // The bot's own lines, which may come back on the channel.
  private own: { text: string; at: number }[] = []
  private ownRead = false

  constructor(private readonly options: ScreenSwitchOptions) {
    this.touchedAt = options.clock.now()
    this.ons = options.ons
    this.used = options.ons > 0
    this.asks = options.asks
  }

  /** In the call: looks at the shares each second. */
  start(): void {
    this.tickLater()
  }

  close(): void {
    this.closed = true
    this.wanted = false
    this.use++
    if (this.timer !== undefined) this.options.clock.clearTimeout(this.timer)
  }

  /** Uses the switch. `at` is when a spoken command was said; `post` says in place of the usual line that it is on. */
  async turn(on: boolean, by: ScreenSwitchBy, more: { at?: number; post?: () => Promise<void> } = {}): Promise<void> {
    if (this.closed) return
    const { clock, screens, log } = this.options
    // Something touched the switch after this was said.
    if (more.at !== undefined && more.at <= this.touchedAt) return log('screen-command-late', { on, by })
    this.touchedAt = more.at ?? clock.now()
    this.used = true
    if (on === this.wanted) return
    if (!on) {
      const was = screens.recording
      this.off()
      if (was) this.options.onTurned(false, by)
      return this.say(SCREEN_LINES.off)
    }
    if (this.ons >= SCREEN_ONS_MAX) return log('screen-ons-used-up', { by })
    this.wanted = true
    const use = ++this.use
    const from = clock.now()
    try {
      await (more.post ?? (() => this.post(SCREEN_LINES.on, true)))()
    } catch (error) {
      log('screen-line-failed', { by, error: codeOf(error) })
      if (use !== this.use) return
      this.wanted = false
      // It may be there after all, and then says what is not so.
      if (error instanceof MeetingChatError && error.code === 'chat_unseen') await this.say(SCREEN_LINES.fault)
      return
    }
    if (use !== this.use) return
    this.ons++
    this.toldAt = from
    this.checkAt = clock.now() + CHAT_CHECK_MS
    this.seemsOff = false
    screens.turn(true)
    this.options.onTurned(true, by)
  }

  /** The switch went off by itself: the recorder's own fault, or one the switch found. */
  fault(reason: SwitchFault): void {
    if (this.closed) return
    this.off()
    this.touchedAt = this.options.clock.now()
    this.options.onTurned(false, 'fault', reason)
    void this.say(SCREEN_LINES.fault)
  }

  /** A share has no stream that could be it, which is said once. */
  missed(): void {
    if (this.missedSaid) return
    this.missedSaid = true
    void this.say(SCREEN_LINES.missed)
  }

  /** Whether the presenter of a share knows that it is recorded; undefined is a stream of no known share, which could be anybody's. */
  told(share: Share | undefined): boolean {
    const told = this.options.cameAt(share) <= this.toldAt
    this.untold ||= !told
    return told
  }

  /** Posts the joining line again for people who came later; while screens are recorded, a failure ends that. */
  async repeat(): Promise<void> {
    const { clock, screens, log } = this.options
    if (this.telling) return
    this.telling = true
    this.untold = false
    const { use } = this
    const from = clock.now()
    try {
      await this.options.repeat()
      if (use === this.use && screens.recording) this.toldAt = from
    } catch (error) {
      log('screen-line-failed', { by: 'repeat', error: codeOf(error) })
      if (use === this.use && this.wanted) this.fault('line')
    } finally {
      this.telling = false
    }
  }

  /** The bot is about to post a line that is not the switch's own. */
  posting(text: string): void {
    const at = this.options.clock.now()
    this.own = [...this.own.filter((line) => at - line.at < OWN_LINE_MS), { text: fold(text), at }]
  }

  /** One message of the call's chat: compared with the commands and forgotten. */
  chat(message: { id?: string; texts: string[] }): void {
    if (this.closed) return
    const now = this.options.clock.now()
    const own = this.own.some((line) => now - line.at < OWN_LINE_MS && message.texts.some((t) => fold(t) === line.text))
    if (own && !this.ownRead) {
      this.ownRead = true
      this.options.log('screen-own-line-read')
    }
    const on = message.texts.map(typedCommand).find((command) => command !== undefined)
    // A start the bot posted for the agent is nobody's command; a stop always counts.
    if (on === undefined || (on && own)) return
    if (message.id) {
      if (this.ids.has(message.id)) return
      this.ids.add(message.id)
    }
    this.options.log('screen-command', { on })
    void this.turn(on, 'chat')
  }

  private off(): void {
    this.wanted = false
    this.use++
    this.options.screens.turn(false)
  }

  private async post(line: string, seen = false): Promise<void> {
    this.posting(line)
    await this.options.post(line, seen)
  }

  private async say(line: string): Promise<void> {
    await this.post(line).catch((error: unknown) => this.options.log('screen-line-failed', { error: codeOf(error) }))
  }

  private tickLater(): void {
    this.timer = this.options.clock.setTimeout(() => {
      this.timer = undefined
      if (this.closed) return
      this.tick()
      this.tickLater()
    }, TICK_MS)
  }

  private tick(): void {
    const { clock, screens } = this.options
    const now = clock.now()
    if (screens.recording) {
      if (this.untold) void this.repeat()
      if (now >= this.checkAt) {
        this.checkAt = now + CHAT_CHECK_MS
        void this.checkChat()
      }
    }
    if (this.options.sharing() !== true) this.sharedSince = undefined
    else if (now - (this.sharedSince ??= now) >= ASK_AFTER_MS) void this.ask()
  }

  // Once per meeting, and not at all once the switch was used.
  private async ask(): Promise<void> {
    if (!this.asks || this.used) return
    this.asks = false
    try {
      await this.post(SCREEN_LINES.ask)
      this.options.onAsked()
    } catch (error) {
      this.options.log('screen-line-failed', { by: 'ask', error: codeOf(error) })
    }
  }

  // Nobody can type a stop where chat is off.
  private async checkChat(): Promise<void> {
    const { use } = this
    const off = await this.options.chatOff().catch(() => undefined)
    if (off === undefined || use !== this.use || !this.wanted) return
    if (off && this.seemsOff) return this.fault('chat_off')
    this.seemsOff = off
    if (off) this.checkAt = this.options.clock.now() + CHAT_AGAIN_MS
  }
}

const codeOf = (error: unknown): string => (error instanceof MeetingChatError ? error.code : 'failed')
