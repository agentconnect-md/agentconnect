// `joinMeeting`, `getMeeting` and `leaveMeeting` (meeting-notetaker.md §5): the agent's Google Meet notetaker.
import { parseMeetCode } from '@agentconnect.md/protocol'
import { z } from 'zod'
import { obj, type ToolDescriptor } from '../../tool-schema/descriptor.js'
import { parseArgs, requiredString } from './args.js'
import type { SessionContext, ToolHandler } from './context.js'
import {
  isCheckCoordinate,
  isGettingToKnowCoordinate,
  isResearchCoordinate
} from '../../session/subsession-coordinate.js'
import { isCoordinatorCoordinate } from '../../session/append-coordinate.js'
import { isNotesCoordinate } from '../../notes/coordinate.js'

/** The most characters a meeting's instructions may hold. */
export const MEETING_INSTRUCTIONS_MAX = 2_000

export interface MeetingToolDeps {
  meetings?: {
    /** Whether this session may call the tools now; each call re-checks it, and joinMeeting checks the credential. */
    offered(ctx: SessionContext): boolean
    join(ctx: SessionContext, args: { code: string; instructions?: string | undefined }): Promise<unknown>
    get(ctx: SessionContext, meetingId: string): Promise<unknown>
    leave(ctx: SessionContext, meetingId: string): Promise<unknown>
  }
}

const MEET_LINK_MESSAGE = 'argument url must be a Google Meet link like https://meet.google.com/abc-defg-hij'

export const JOIN_MEETING_ARGS = z
  .object({
    url: requiredString('url').max(2048, MEET_LINK_MESSAGE),
    instructions: z
      .string('argument instructions must be a string')
      .max(MEETING_INSTRUCTIONS_MAX, `argument instructions must be at most ${MEETING_INSTRUCTIONS_MAX} characters`)
      .nullish()
      .transform((value) => value?.trim() || undefined)
  })
  .transform((args, ctx) => {
    const code = parseMeetCode(args.url)
    if (!code) {
      ctx.addIssue({ code: 'custom', message: MEET_LINK_MESSAGE })
      return z.NEVER
    }
    return { code, instructions: args.instructions }
  })

export const MEETING_REF_ARGS = z.object({
  meetingId: requiredString('meetingId').max(64, 'argument meetingId must be the meetingId joinMeeting returned')
})

export const JOIN_MEETING_TOOL: ToolDescriptor = {
  name: 'joinMeeting',
  description:
    'Send your notetaker into a Google Meet call to transcribe it, for the person who asked. Only a Google Meet link ' +
    '(https://meet.google.com/abc-defg-hij) is accepted; other meeting links are not supported. It returns at once ' +
    'with a meetingId while the notetaker joins as a guest, which the host must admit from the waiting room; poll ' +
    'getMeeting with that meetingId to follow it. Tell the person that organization owners and the members who ' +
    'attended can read the meeting’s notes. A meeting that already has your notetaker returns that one. To join ' +
    'later, take a followUp that calls joinMeeting when it comes back, at or a minute before the start time.',
  inputSchema: obj(
    {
      url: {
        type: 'string',
        minLength: 1,
        description: 'The Google Meet link, e.g. https://meet.google.com/abc-defg-hij.'
      },
      instructions: {
        type: 'string',
        maxLength: MEETING_INSTRUCTIONS_MAX,
        description: 'Optional asks for this meeting’s notes, e.g. "focus on the release plan".'
      }
    },
    ['url']
  )
}

export const GET_MEETING_TOOL: ToolDescriptor = {
  name: 'getMeeting',
  description:
    'Read a meeting your notetaker joined: its state (joining, waiting for the host to admit it, in_call, ended, ' +
    'or failed with a reason and a detail), and once it is over the link to its notes in Notes when they are ' +
    'written. Any of your conversations may read it.',
  inputSchema: obj(
    { meetingId: { type: 'string', minLength: 1, description: 'The meetingId joinMeeting returned.' } },
    ['meetingId']
  )
}

export const LEAVE_MEETING_TOOL: ToolDescriptor = {
  name: 'leaveMeeting',
  description:
    'Make your notetaker leave a meeting and stop transcribing. Only the person who asked for it or an ' +
    'organization owner can have it leave.',
  inputSchema: obj(
    { meetingId: { type: 'string', minLength: 1, description: 'The meetingId joinMeeting returned.' } },
    ['meetingId']
  )
}

/** The daemon's own tool beside the meeting service's: whether a meeting may look internal information up (google-meeting-service.md §8.5). */
export const MEETING_LOOKUPS_TOOL = 'setMeetingLookups'

export const MEETING_TOOLS: ToolDescriptor[] = [JOIN_MEETING_TOOL, GET_MEETING_TOOL, LEAVE_MEETING_TOOL]

/** Whether a session at this coordinate may have the tools: never a check, research, getting-to-know task, coordinator or notes run. */
export function meetingCoordinateAllowed(thread: string): boolean {
  return !(
    isCheckCoordinate(thread) ||
    isResearchCoordinate(thread) ||
    isGettingToKnowCoordinate(thread) ||
    isCoordinatorCoordinate(thread) ||
    isNotesCoordinate(thread)
  )
}

/** The tools a session is offered: only for an agent whose meetings are offered (§5), outside the narrowed sessions. */
export function meetingToolsFor(offered: boolean, at: { thread: string }): ToolDescriptor[] {
  return offered && meetingCoordinateAllowed(at.thread) ? MEETING_TOOLS : []
}

function portOf(ctx: SessionContext, deps: MeetingToolDeps, name: string) {
  const port = deps.meetings
  if (!port?.offered(ctx)) throw new Error(`${name} is not available in this session`)
  return port
}

export const joinMeeting: ToolHandler<MeetingToolDeps> = async (ctx, args, deps) => {
  const parsed = parseArgs(JOIN_MEETING_ARGS, args)
  return await portOf(ctx, deps, 'joinMeeting').join(ctx, parsed)
}

export const getMeeting: ToolHandler<MeetingToolDeps> = async (ctx, args, deps) => {
  const { meetingId } = parseArgs(MEETING_REF_ARGS, args)
  return await portOf(ctx, deps, 'getMeeting').get(ctx, meetingId)
}

export const leaveMeeting: ToolHandler<MeetingToolDeps> = async (ctx, args, deps) => {
  const { meetingId } = parseArgs(MEETING_REF_ARGS, args)
  return await portOf(ctx, deps, 'leaveMeeting').leave(ctx, meetingId)
}
