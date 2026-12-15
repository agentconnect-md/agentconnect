// `computer-meeting-v1` on `/mcp`: the only tools a meeting token reaches, each for the one meeting it names (§4.1).
import { McpServer } from '@modelcontextprotocol/server'
import {
  COMPUTER_MEETING_TOOLS,
  type MeetingAudio,
  type MeetingAudioArgs,
  type MeetingRefArgs,
  type MeetingStartArgs,
  type MeetingStatus
} from '@agentconnect.md/protocol/meetings'
import { withCallContext } from '../audit.js'
import type { McpPrincipal } from '../mcp-access.js'
import { COMPUTER_DAEMON_VERSION } from '../version.js'
import type { MeetingManager } from './manager.js'

const INSTRUCTIONS =
  'These tools join, read, record and leave one Google Meet call that this Computer runs in a browser of its own; the meetingId must be the one this grant names.'

const reply = (result: MeetingStatus | MeetingAudio) => ({
  content: [{ type: 'text' as const, text: JSON.stringify(result) }],
  structuredContent: result
})

// A MeetingFailureReason the agent's daemon reads as such; `denied` would mean the host denied entry.
const refused = (message: string) => ({
  isError: true,
  content: [{ type: 'text' as const, text: JSON.stringify({ error: 'computer_unavailable', message }) }]
})

/** The MCP server of a meeting token: the meeting tools and nothing else. */
export function createMeetingMcpServer(options: {
  meetings: MeetingManager
  // The token's `mtg` claim.
  meetingId: string
  client: string
  agent?: { agentId: string; sessionId: string }
}): McpServer {
  const { meetings, meetingId, client, agent } = options
  const server = new McpServer(
    { name: 'agentconnect-computer', version: COMPUTER_DAEMON_VERSION },
    { instructions: INSTRUCTIONS }
  )
  // A call for another meeting is refused; the manager counts each one for this meeting as a renewed grant.
  const forThisMeeting =
    <A extends { meetingId: string }>(
      handler: (args: A) => MeetingStatus | MeetingAudio | Promise<MeetingStatus | MeetingAudio>
    ) =>
    async (args: A) => {
      if (args.meetingId !== meetingId) return refused('this grant names another meeting')
      return withCallContext({ ...agent }, async () => reply(await handler(args)))
    }
  const [start, state, leave, audio] = COMPUTER_MEETING_TOOLS
  server.registerTool(
    start.name,
    {
      description: start.description,
      inputSchema: start.args,
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true }
    },
    forThisMeeting((args: MeetingStartArgs) => meetings.start(args, { client, ...(agent ? { agent } : {}) }))
  )
  server.registerTool(
    state.name,
    {
      description: state.description,
      inputSchema: state.args,
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false }
    },
    forThisMeeting((args: MeetingRefArgs) => meetings.state(args.meetingId))
  )
  server.registerTool(
    leave.name,
    {
      description: leave.description,
      inputSchema: leave.args,
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true }
    },
    forThisMeeting((args: MeetingRefArgs) => meetings.leave(args.meetingId))
  )
  server.registerTool(
    audio.name,
    {
      description: audio.description,
      inputSchema: audio.args,
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false }
    },
    forThisMeeting((args: MeetingAudioArgs) => meetings.audio(args))
  )
  return server
}

/** A meeting token gets the meeting tools only; every other principal gets what `create` builds. */
export function meetingAware(
  create: (principal: McpPrincipal) => McpServer,
  meetings: MeetingManager
): (principal: McpPrincipal) => McpServer {
  return (principal) =>
    principal.meeting
      ? createMeetingMcpServer({
          meetings,
          meetingId: principal.meeting,
          client: principal.client,
          ...(principal.agent ? { agent: principal.agent } : {})
        })
      : create(principal)
}
