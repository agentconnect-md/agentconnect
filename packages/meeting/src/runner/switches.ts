// The two switches of a call together (google-meeting-service.md §7.5, §7.6): who uses them, and one line for a stop of both.
import type { RecordingCommand, RecordingSwitchBy } from '@agentconnect.md/protocol'
import type { SeenCommand } from '../chat-watch.js'
import { AUDIO_LINES, AudioSwitch, codeOf, type AudioSwitchOptions } from './audio-switch.js'
import { ChatCommands, isStart, type ChatCommandsOptions } from './chat-commands.js'
import { SCREEN_LINES, ScreenSwitch, type ScreenSwitchOptions } from './screen-switch.js'

export interface SwitchesOptions
  extends Pick<ChatCommandsOptions, 'clock' | 'channel' | 'log'>, Pick<AudioSwitchOptions, 'post'> {
  audio: Pick<AudioSwitchOptions, 'ons' | 'onTurned'>
  // Absent where shared screens may not be recorded.
  screen?: Omit<ScreenSwitchOptions, 'clock' | 'log' | 'post' | 'audio'>
}

export class Switches {
  readonly audio: AudioSwitch
  readonly screen: ScreenSwitch | undefined
  private readonly commands: ChatCommands

  constructor(private readonly options: SwitchesOptions) {
    const { clock, log, channel } = options
    const post = this.post.bind(this)
    this.audio = new AudioSwitch({ ...options.audio, clock, log, post, screens: () => !!this.screen?.wanted })
    this.screen =
      options.screen && new ScreenSwitch({ ...options.screen, clock, log, post, audio: () => this.audio.wanted })
    this.commands = new ChatCommands({
      clock,
      log,
      channel,
      onCommand: (command, at) => void this.command(command, 'chat', at),
      startedAt: (command) =>
        Math.max(
          command === 'stop_video' ? -Infinity : this.audio.startedAt,
          command === 'stop_audio' ? -Infinity : (this.screen?.startedAt ?? -Infinity)
        )
    })
  }

  close(): void {
    this.commands.close()
    this.audio.close()
    this.screen?.close()
  }

  chat(message: { id?: string; texts: string[] }): void {
    this.commands.chat(message)
  }

  shown(seen: SeenCommand): void {
    this.commands.shown(seen)
  }

  /** The bot is about to post a line. */
  posting(text: string): void {
    this.commands.posting(text)
  }

  /** Carries a command out; `at` is when it was given, if that was not now. */
  async command(command: RecordingCommand, by: RecordingSwitchBy, at?: number): Promise<void> {
    if (command === 'stop_all') return this.stopAll(by, at)
    const on = isStart(command)
    if (command.endsWith('audio')) return this.audio.turn(on, by, at)
    await this.screen?.turn(on, by, at === undefined ? {} : { at })
  }

  /** Stops whichever is on, and both with one line. */
  async stopAll(by: RecordingSwitchBy, at?: number): Promise<void> {
    if (!this.audio.wanted || !this.screen?.wanted) {
      await Promise.all([this.audio.turn(false, by, at), this.screen?.turn(false, by, at === undefined ? {} : { at })])
      return
    }
    const audio = this.audio.off(by, at)
    const screen = this.screen.off(by, at)
    if (audio && screen) await this.say(AUDIO_LINES.both)
    else if (audio) await this.say(AUDIO_LINES.off(true))
    else if (screen) await this.say(SCREEN_LINES.off(true))
  }

  private async post(line: string, seen: boolean): Promise<void> {
    this.posting(line)
    await this.options.post(line, seen)
  }

  private async say(line: string): Promise<void> {
    await this.post(line, false).catch((error: unknown) =>
      this.options.log('audio-line-failed', { error: codeOf(error) })
    )
  }
}
