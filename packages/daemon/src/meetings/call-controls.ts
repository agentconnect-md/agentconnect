// The tools of a meeting's session that are about the meeting itself (google-meeting-service.md §8.5): how it stands, and the switches for audio and shared screens.
import { z } from 'zod'
import { ToolArgumentError, parseArgs } from '../mcp/ops/args.js'
import { obj, type ToolDescriptor } from '../tool-schema/descriptor.js'
import {
  CALL_AUDIO_TOOL,
  CALL_STATE_TOOL,
  CALL_VIDEO_TOOL,
  callPeople,
  recordingLine,
  type CallState
} from './call-prompt.js'

const STATE_ARGS = z.object({})
const SWITCH_ARGS = z.object({ on: z.boolean({ error: 'on must be true or false' }) })

const STATE_TOOL: ToolDescriptor = {
  name: CALL_STATE_TOOL,
  description:
    'How this meeting stands right now: whether audio and shared screens are recorded, who is in the call, who shares a ' +
    'screen and who is speaking. Names are as the call shows them, not verified. Read-only.',
  inputSchema: obj({})
}

const VIDEO_TOOL: ToolDescriptor = {
  name: CALL_VIDEO_TOOL,
  description:
    'Start or stop recording what people share on their screens in this meeting. Only when somebody in the call asked ' +
    'you to just now. The meeting is told in its chat, before anything is recorded.',
  inputSchema: obj({ on: { type: 'boolean', description: 'true to start, false to stop.' } }, ['on'])
}

const AUDIO_TOOL: ToolDescriptor = {
  name: CALL_AUDIO_TOOL,
  description:
    'Start or stop recording the audio of this meeting; it is transcribed either way. Only when somebody in the call ' +
    'asked you to just now. The meeting is told in its chat, before anything is recorded.',
  inputSchema: obj({ on: { type: 'boolean', description: 'true to start, false to stop.' } }, ['on'])
}

/** The switches a meeting has, as the service last said. */
export interface CallSwitches {
  audio: boolean
  screens: boolean
}

/** What is offered about the meeting itself; a switch only where the meeting has it. */
export const callControlTools = (at: CallSwitches): ToolDescriptor[] => [
  STATE_TOOL,
  ...(at.screens ? [VIDEO_TOOL] : []),
  ...(at.audio ? [AUDIO_TOOL] : [])
]

export const isCallControl = (name: string): boolean =>
  name === CALL_STATE_TOOL || name === CALL_VIDEO_TOOL || name === CALL_AUDIO_TOOL

/** When what a round is asked was said, on the transcript's clock. */
export interface AskedAt {
  from: number
  to: number
}

export interface CallControlsPort {
  state(): Promise<CallState | undefined>
  /** Uses a switch for somebody who asked at `askedAtMs`; the reason when it could not be asked for. */
  turn(
    what: keyof CallSwitches,
    on: boolean,
    askedAtMs: number
  ): Promise<{ on: boolean; changed: boolean } | { refused: string }>
  /** The round being answered; undefined outside one. */
  asked: AskedAt | undefined
}

export async function runCallControl(
  name: string,
  args: Record<string, unknown>,
  port: CallControlsPort
): Promise<unknown> {
  try {
    if (name === CALL_STATE_TOOL) {
      parseArgs(STATE_ARGS, args)
      const state = await port.state()
      return { recording: recordingLine(state), ...callPeople(state) }
    }
    const { on } = parseArgs(SWITCH_ARGS, args)
    if (!port.asked) throw new Error('nobody in the call is asking now')
    // Which line asked is not known, so a start counts from the earliest and a stop from the latest: in doubt nothing is recorded.
    const what = name === CALL_AUDIO_TOOL ? 'audio' : 'screens'
    const turned = await port.turn(what, on, on ? port.asked.from : port.asked.to)
    if ('refused' in turned) throw new Error(turned.refused)
    return {
      [what === 'audio' ? 'recordingAudio' : 'recordingSharedScreens']: turned.on,
      note: noteOf(what, on, turned)
    }
  } catch (error) {
    if (error instanceof ToolArgumentError) throw new Error(`${name}: ${error.issues.join('; ')}`)
    throw error
  }
}

function noteOf(what: keyof CallSwitches, on: boolean, turned: { on: boolean; changed: boolean }): string {
  if (turned.on === on)
    return turned.changed
      ? 'Done, and the call has been told in the chat, also what else is still recorded. Do not say it again.'
      : `It was ${on ? 'on' : 'off'} already. Say so.`
  return on
    ? 'It did not start: somebody may have used the switch since they asked, or the chat could not be told. Say that it did not start.'
    : `It is not known to have stopped. Say so, and that typing "${what === 'audio' ? 'stop audio' : 'stop video'}" in the chat stops it.`
}
