// The typed commands of the two switches (google-meeting-service.md §7.6): read on Meet's data channel and in the page, and each message counted once.
import type { Clock } from '@agentconnect.md/connection'
import { RECORDING_COMMANDS, type RecordingCommand } from '@agentconnect.md/protocol'
import type { SeenCommand } from '../chat-watch.js'

/** How long a start that the bot itself posted is not taken for somebody's command. */
const OWN_LINE_MS = 30_000
/** A command read on the channel and one shown in the page are the same message when they come this close. */
const SAME_MS = 10_000
/** The page can draw a message again: a start shown again this soon is not a new one, and a stop only when at once, so in doubt the recording stops. */
const START_AGAIN_MS = 15_000
const STOP_AGAIN_MS = 2000
/** How many commands shown outside the chat are logged. */
const IGNORED_LOGGED = 5

export const isStart = (command: RecordingCommand): boolean => command.startsWith('start')

const fold = (text: string): string =>
  text
    .normalize('NFKC')
    .trim()
    .replace(/[.!。]$/, '')
    .trimEnd()
    .replace(/\s+/g, ' ')
    .toLowerCase()

/** The command a whole chat message is, if any. */
export function typedCommand(text: string): RecordingCommand | undefined {
  const said = fold(text)
  return (Object.keys(RECORDING_COMMANDS) as RecordingCommand[]).find((command) =>
    (RECORDING_COMMANDS[command] as readonly string[]).includes(said)
  )
}

export interface ChatCommandsOptions {
  clock: Clock
  // Carries a command out; `at` is when it showed in the page.
  onCommand: (command: RecordingCommand, at?: number) => void
  // When what a stop command stops was last asked to go on.
  startedAt: (command: RecordingCommand) => number
  // How much came on the channel that carries the chat, for the log.
  channel: () => { messages: number; chat: number }
  log: (event: string, fields?: Record<string, unknown>) => void
}

export class ChatCommands {
  private readonly ids = new Set<string>()
  // The bot's own lines, which may come back on the channel.
  private own: { text: string; at: number }[] = []
  private ownRead = false
  private otherRead = false
  private ignored = 0
  private closed = false
  private readonly counts = { own: 0, others: 0, commands: 0, shown: 0 }
  // The commands of the last seconds, by where they were found; `paired` once the other place had them too.
  private commands: { command: RecordingCommand; at: number; shown: boolean; paired?: true }[] = []

  constructor(private readonly options: ChatCommandsOptions) {}

  close(): void {
    if (!this.closed) this.options.log('chat-commands', { ...this.options.channel(), ...this.counts })
    this.closed = true
  }

  /** The bot is about to post a line. */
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
      this.options.log('chat-own-line-read')
    }
    if (!own && !this.otherRead) {
      this.otherRead = true
      this.options.log('chat-other-line-read')
    }
    this.counts[own ? 'own' : 'others']++
    const command = message.texts.map(typedCommand).find((found) => found !== undefined)
    // A start the bot posted for the agent is nobody's command; a stop always counts.
    if (!command || (isStart(command) && own)) return
    if (message.id) {
      if (this.ids.has(message.id)) return
      this.ids.add(message.id)
    }
    this.found(command, now, 'channel')
  }

  /** A command that showed in the page: what the channel missed still counts. */
  shown({ command, at, place }: SeenCommand): void {
    if (this.closed) return
    const now = this.options.clock.now()
    if (place === 'other') {
      if (this.ignored++ < IGNORED_LOGGED) this.options.log('chat-command-ignored', { command, place })
      return
    }
    if (isStart(command) && this.own.some((line) => now - line.at < OWN_LINE_MS && typedCommand(line.text) === command))
      return
    const again = isStart(command) ? START_AGAIN_MS : STOP_AGAIN_MS
    if (
      this.commands.some(
        (c) => c.shown && c.command === command && Math.abs(at - c.at) < again && !this.restarted(command, c.at, at)
      )
    )
      return
    this.found(command, Math.min(at, now), place)
  }

  // Each message is found on the channel, in the page, or in both, and counts once.
  private found(command: RecordingCommand, at: number, place: 'channel' | 'popup' | 'panel'): void {
    const shown = place !== 'channel'
    this.counts[shown ? 'shown' : 'commands']++
    this.commands = this.commands.filter((c) => at - c.at < START_AGAIN_MS)
    const same = this.commands.find(
      (c) =>
        c.shown !== shown &&
        c.command === command &&
        !c.paired &&
        Math.abs(at - c.at) < SAME_MS &&
        !this.restarted(command, c.at, at)
    )
    if (same) same.paired = true
    this.commands.push({ command, at, shown, ...(same ? { paired: true } : {}) })
    this.options.log('chat-command', { command, place, again: !!same, ...this.options.channel() })
    if (!same) this.options.onCommand(command, shown ? at : undefined)
  }

  // Whether a stop came after a start that itself came after an earlier stop, so in doubt it is a new one.
  private restarted(command: RecordingCommand, before: number, at: number): boolean {
    if (isStart(command)) return false
    const startedAt = this.options.startedAt(command)
    return startedAt > before && startedAt < at
  }
}
