// The tools of a meeting's in-call session that are about the meeting itself (google-meeting-service.md §8.5): how it stands, and the switch for shared screens.
import { z } from 'zod'
import { ToolArgumentError, parseArgs } from '../mcp/ops/args.js'
import { obj, type ToolDescriptor } from '../tool-schema/descriptor.js'
import { CALL_STATE_TOOL, CALL_VIDEO_TOOL, callPeople, recordingLine, type CallState } from './call-prompt.js'

const STATE_ARGS = z.object({})
const VIDEO_ARGS = z.object({ on: z.boolean({ error: 'on must be true or false' }) })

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

/** What is offered about the meeting itself; the switch only where shared screens may be recorded. */
export const callControlTools = (at: { screens: boolean }): ToolDescriptor[] => [
  STATE_TOOL,
  ...(at.screens ? [VIDEO_TOOL] : [])
]

export const isCallControl = (name: string): boolean => name === CALL_STATE_TOOL || name === CALL_VIDEO_TOOL

/** When what a round is asked was said, on the transcript's clock. */
export interface AskedAt {
  from: number
  to: number
}

export interface CallControlsPort {
  state(): Promise<CallState | undefined>
  /** Uses the switch for somebody who asked at `askedAtMs`; the reason when it could not be asked for. */
  turn(on: boolean, askedAtMs: number): Promise<{ on: boolean; changed: boolean } | { refused: string }>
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
    const { on } = parseArgs(VIDEO_ARGS, args)
    if (!port.asked) throw new Error('nobody in the call is asking now')
    // Which line asked is not known, so a start counts from the earliest and a stop from the latest: in doubt the video stays off.
    const turned = await port.turn(on, on ? port.asked.from : port.asked.to)
    if ('refused' in turned) throw new Error(turned.refused)
    return { recordingSharedScreens: turned.on, note: noteOf(on, turned) }
  } catch (error) {
    if (error instanceof ToolArgumentError) throw new Error(`${name}: ${error.issues.join('; ')}`)
    throw error
  }
}

function noteOf(on: boolean, turned: { on: boolean; changed: boolean }): string {
  if (turned.on === on)
    return turned.changed
      ? 'Done, and the call has been told in the chat, also whether audio goes on. Do not say it again.'
      : `It was ${on ? 'on' : 'off'} already. Say so.`
  return on
    ? 'It did not start: somebody may have used the switch since they asked, or the chat could not be told. Say that it did not start.'
    : 'It is not known to have stopped. Say so, and that typing "stop video" in the chat stops it.'
}
