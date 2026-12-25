// The switch for audio (google-meeting-service.md §7.5): whether the call's sound is kept now, and what the bot says about it.
import type { Clock } from '@agentconnect.md/connection'
import type { RecordingSwitchBy } from '@agentconnect.md/protocol'
import { MeetingChatError } from '../join.js'

export const AUDIO_LINES = {
  on: 'Audio recording started. Type "stop audio" to stop.',
  off: (screens: boolean) =>
    `Audio recording stopped. I'm still ${screens ? 'recording shared screens and transcribing' : 'transcribing'}.`,
  both: "Recording stopped. I'm still transcribing."
} as const

/** How often audio can be turned on during a meeting. */
export const AUDIO_ONS_MAX = 10

export interface AudioSwitchOptions {
  clock: Clock
  // How often it was turned on before, in this meeting's earlier browsers.
  ons: number
  // Whether shared screens are recorded, for what a line says goes on.
  screens: () => boolean
  // Posts one line in the chat; with `seen` it rejects unless the line then shows there.
  post: (line: string, seen: boolean) => Promise<void>
  onTurned: (on: boolean, by: RecordingSwitchBy) => void
  log: (event: string, fields?: Record<string, unknown>) => void
}

export class AudioSwitch {
  /** On, or going on once its line is in the chat. */
  wanted = false
  /** Whether the sound is kept now. */
  recording = false
  /** When it was last asked to go on. */
  startedAt = -Infinity
  /** How often it was turned on during the meeting. */
  ons: number
  // Changes with every use, so a line posted for an older one starts nothing.
  private use = 0
  private touchedAt: number
  private closed = false
  // The service has it as on.
  private reported = false

  constructor(private readonly options: AudioSwitchOptions) {
    this.touchedAt = options.clock.now()
    this.ons = options.ons
  }

  /** The call is over: nothing more is posted or turned on; the sound is kept as it was until the recorder stops. */
  close(): void {
    this.closed = true
    this.use++
  }

  /** How it stands for the meeting's next browser; undefined while a line after a restart is not seen yet. */
  get stands(): boolean | undefined {
    return this.wanted && !this.recording && this.reported ? undefined : this.recording
  }

  /** The bot is in the call and audio is recorded: from now on, or with `tell` only once its line is seen. */
  async begin(tell: boolean): Promise<void> {
    this.touchedAt = this.options.clock.now()
    if (!tell) {
      this.wanted = true
      return this.record('join')
    }
    this.reported = true
    if ((await this.start('join')) === 'failed') this.stopped('fault')
  }

  /** Uses the switch. `at` is when a spoken command was said. */
  async turn(on: boolean, by: RecordingSwitchBy, at?: number): Promise<void> {
    if (!on) {
      if (this.off(by, at)) await this.say(AUDIO_LINES.off(this.options.screens()))
      return
    }
    if (!this.touch(true, by, at)) return
    this.startedAt = this.touchedAt
    if (this.wanted) return
    if (this.ons >= AUDIO_ONS_MAX) return this.options.log('audio-ons-used-up', { by })
    if ((await this.start(by)) === 'on') this.ons++
  }

  /** Stops at once and says nothing; true when that changed something. */
  off(by: RecordingSwitchBy, at?: number): boolean {
    if (!this.touch(false, by, at) || !this.wanted) return false
    this.wanted = false
    this.recording = false
    this.use++
    this.stopped(by)
    return true
  }

  // Records once the line is seen; `late` when somebody used the switch meanwhile.
  private async start(by: RecordingSwitchBy): Promise<'on' | 'failed' | 'late'> {
    this.wanted = true
    const use = ++this.use
    try {
      await this.options.post(AUDIO_LINES.on, true)
    } catch (error) {
      this.options.log('audio-line-failed', { by, error: codeOf(error) })
      if (use !== this.use) return 'late'
      this.wanted = false
      // It may be there after all, and then says what is not so.
      if (error instanceof MeetingChatError && error.code === 'chat_unseen')
        await this.say(AUDIO_LINES.off(this.options.screens()))
      return 'failed'
    }
    if (use !== this.use) return 'late'
    this.record(by)
    return 'on'
  }

  private record(by: RecordingSwitchBy): void {
    this.recording = true
    this.reported = true
    this.options.onTurned(true, by)
  }

  private stopped(by: RecordingSwitchBy): void {
    if (!this.reported) return
    this.reported = false
    this.options.onTurned(false, by)
  }

  // False when something touched the switch after this was said.
  private touch(on: boolean, by: RecordingSwitchBy, at: number | undefined): boolean {
    if (this.closed) return false
    if (at !== undefined && at <= this.touchedAt) {
      this.options.log('audio-command-late', { on, by })
      return false
    }
    this.touchedAt = at ?? this.options.clock.now()
    return true
  }

  private async say(line: string): Promise<void> {
    await this.options
      .post(line, false)
      .catch((error: unknown) => this.options.log('audio-line-failed', { error: codeOf(error) }))
  }
}

export const codeOf = (error: unknown): string => (error instanceof MeetingChatError ? error.code : 'failed')
