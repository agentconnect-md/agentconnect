// What a meeting's session may do on its own, and what a member approves first (google-meeting-service.md §8.5): our tools and MCP servers' alike.
import { MEETING_APPROVAL_ARGS_MAX } from '@agentconnect.md/protocol'
import { CHECK_READ_TOOLS } from '../assistant/follow-up-checks.js'
import { MEETING_NOTES_TOOL } from '../mcp/ops/artifacts.js'
import type { SessionContext } from '../mcp/ops/context.js'
import { MEMORY_TOOL_ACCESS_MODES } from '../mcp/ops/memory.js'
import { isAttachmentReadTool } from '../platforms/read-ports.js'
import type { ApprovalContent, ApprovalTool } from '../store/meeting-approvals.js'
import type { MeetingHosted, MeetingSession } from '../store/meeting-service.js'
import { CALL_STATE_TOOL, CALL_VIDEO_TOOL } from './call-prompt.js'

/** The tools of ours that only read, with memory's and the attachments' reads; one that is not named here needs approval, a new one included. */
const READS: ReadonlySet<string> = new Set([
  ...CHECK_READ_TOOLS,
  'fetchArtifact',
  'getMeeting',
  CALL_STATE_TOOL,
  'getRecording',
  'getToolGuide',
  'listAgents',
  'listArtifactFolders',
  'listArtifacts',
  'listChannelAgents',
  'listCodeHostRepositories',
  'listDecisions',
  'listPullRequests',
  'listSchedules',
  'listTasks',
  'readCodeHostRepository',
  'readConversationHistory',
  'readSkill',
  'readTask',
  'readTranscript',
  'viewSessionStatus',
  // Linear's reads.
  'getDocument',
  'getInitiative',
  'getIssue',
  'getProject',
  'listCycles',
  'listDocuments',
  'listInitiatives',
  'listIssueComments',
  'listIssueLabels',
  'listIssues',
  'listIssueStatuses',
  'listProjects',
  'listTeams',
  'listUsers'
])

/** This meeting's own: its notes, and the switch for shared screens (§7.6). */
const OWN: ReadonlySet<string> = new Set([MEETING_NOTES_TOOL, CALL_VIDEO_TOOL])

/** What acts for the person who asks, whom a meeting's session does not have, so it is refused before anybody is asked to approve it. */
const NEEDS_A_PERSON: ReadonlySet<string> = new Set([
  'createArtifactFolder',
  'deleteArtifact',
  'deleteSchedule',
  'joinMeeting',
  'leaveMeeting',
  'publishArtifact',
  'requestCapability',
  'saveSchedule',
  'sendEmail',
  'setMeetingLookups',
  'shareArtifact',
  'unshareArtifact',
  'withdrawCapabilityRequest'
])

export type ToolRule = 'free' | 'person' | 'approval'

/** What a tool of ours needs in a meeting's session while approval is needed. */
export function toolRule(name: string): ToolRule {
  if (READS.has(name) || OWN.has(name) || MEMORY_TOOL_ACCESS_MODES[name] === 'read' || isAttachmentReadTool(name))
    return 'free'
  return NEEDS_A_PERSON.has(name) ? 'person' : 'approval'
}

/** A tool of an MCP server that the daemon itself hosts, and whether it runs without approval. */
export type HostedTool = { server: string; tool: string; rule: 'free' | 'approval' }

/** How the call stands: over, or on, with what is known of who is in it. */
export type CallNow = { over: true } | { over: false; outsiders: 'none' | 'some' | 'unknown' }

/** Whether an answer or a change needs a member's approval now; nobody listens once the call is over. */
export function needsApproval(hosted: MeetingHosted, call: CallNow): boolean {
  return !call.over && (hosted !== 'ours' || call.outsiders !== 'none')
}

export interface MeetingGatePort {
  /** The meeting a session is in; undefined for every other session. */
  sessionAt(agentId: string, sessionKey: string): Promise<MeetingSession | undefined>
  /** How the call stands now; a read that fails says `unknown`. */
  callNow(session: MeetingSession): Promise<CallNow>
  ask(session: MeetingSession, content: ApprovalContent): Promise<string | undefined>
  sessionKeyOf(ctx: SessionContext): string
  /** A tool of an MCP server the daemon itself hosts; undefined for any other name. */
  hosted(ctx: SessionContext, name: string): Promise<HostedTool | undefined>
}

/** A call held back: what the agent is told in its result's place. */
export interface HeldCall {
  status: 'awaiting_approval'
  approvalId: string
  message: string
}

const NO_PAGE =
  'This needs approval from a member, but the meeting has no notes page to approve it on yet. Try again later.'
const TOO_LONG = `This needs approval from a member, and its arguments are over ${MEETING_APPROVAL_ARGS_MAX.toLocaleString('en-US')} characters, too long for anyone to check. Send less at once.`

export class MeetingToolGate {
  constructor(private readonly port: MeetingGatePort) {}

  /** Whether an answer needs approval before it is posted. */
  async answerNeedsApproval(session: MeetingSession): Promise<boolean> {
    return needsApproval(session.hosted, await this.port.callNow(session))
  }

  /** One call of a tool the daemon runs: undefined lets it run, and a refusal is thrown. */
  async ours(
    ctx: SessionContext,
    name: string,
    args: Record<string, unknown>,
    /** Checks the call as far as it goes without doing anything; throws what the call itself would. */
    rehearse: () => Promise<void>
  ): Promise<HeldCall | undefined> {
    const session = await this.port.sessionAt(ctx.agentId, this.port.sessionKeyOf(ctx))
    if (!session) return undefined
    if (!ctx.tools.some((tool) => tool.name === name)) throw new Error(`${name} is not available in this session`)
    const hosted = await this.port.hosted(ctx, name)
    const rule = hosted?.rule ?? toolRule(name)
    if (rule === 'free' || !(await this.answerNeedsApproval(session))) return undefined
    if (rule === 'person')
      throw new Error(`${name} acts for the person who asks, and in a meeting nobody can be told apart for certain.`)
    if (!hosted) await rehearse()
    return await this.hold(session, hosted ? { name: hosted.tool, server: hosted.server, args } : { name, args })
  }

  /** One call of an MCP server's tool, on its way through the proxy; `readOnly` is asked only when it matters. */
  async mcp(
    at: { agentId: string; sessionKey: string },
    tool: ApprovalTool & { server: string },
    readOnly: () => Promise<boolean>
  ): Promise<{ refused: string } | { held: HeldCall } | undefined> {
    const session = await this.port.sessionAt(at.agentId, at.sessionKey)
    if (!session || !(await this.answerNeedsApproval(session)) || (await readOnly())) return undefined
    try {
      return { held: await this.hold(session, tool) }
    } catch (error) {
      return { refused: error instanceof Error ? error.message : String(error) }
    }
  }

  private async hold(session: MeetingSession, tool: ApprovalTool): Promise<HeldCall> {
    if (JSON.stringify(tool.args).length > MEETING_APPROVAL_ARGS_MAX) throw new Error(TOO_LONG)
    const approvalId = await this.port.ask(session, { kind: 'tool', tool })
    if (approvalId === undefined) throw new Error(NO_PAGE)
    return {
      status: 'awaiting_approval',
      approvalId,
      message:
        'Not done yet: a member of the organization has to approve it first, and the chat says so. Do not call it again; you are told what came of it.'
    }
  }
}
