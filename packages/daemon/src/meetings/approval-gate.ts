// What a meeting's session may do on its own, and what a member approves first (google-meeting-service.md §8.5): our tools and MCP servers' alike.
import { MEETING_APPROVAL_ARGS_MAX } from '@agentconnect.md/protocol'
import { CHECK_READ_TOOLS } from '../assistant/follow-up-checks.js'
import { MEETING_NOTES_TOOL } from '../mcp/ops/artifacts.js'
import type { SessionContext } from '../mcp/ops/context.js'
import { MEMORY_TOOL_ACCESS_MODES } from '../mcp/ops/memory.js'
import { isAttachmentReadTool } from '../platforms/read-ports.js'
import { NO_RESPONSE_SENTINEL } from '../session/no-response.js'
import type { ApprovalContent, ApprovalTool, HeldTool } from '../store/meeting-approvals.js'
import type { MeetingHosted, MeetingSession } from '../store/meeting-service.js'
import { CALL_AUDIO_TOOL, CALL_STATE_TOOL, CALL_VIDEO_TOOL, OTHER_ANSWER } from './call-prompt.js'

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

/** This meeting's own: its notes, and the switches for audio and shared screens (§7.5, §7.6). */
const OWN: ReadonlySet<string> = new Set([MEETING_NOTES_TOOL, CALL_VIDEO_TOOL, CALL_AUDIO_TOOL])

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

/** Whether somebody from outside is in the call, as far as it is known. */
export type Outsiders = 'none' | 'some' | 'unknown'

/** How the call stands: over, with when it ended, or on. */
export type CallNow = { over: true; endedAt?: number } | { over: false; outsiders: Outsiders }

/** Whether an answer or a change needs a member's approval during the call. */
export function needsApproval(hosted: MeetingHosted, outsiders: Outsiders): boolean {
  return hosted !== 'ours' || outsiders !== 'none'
}

/** How long before the call's end it may have been read last that nobody from outside was there. */
const END_READ_MS = 60_000
const ALONE_MAX = 256

export interface MeetingGatePort {
  /** The meeting a session is in; undefined for every other session. */
  sessionAt(agentId: string, sessionKey: string): Promise<MeetingSession | undefined>
  /** How the call stands now; a read that fails says `unknown`. */
  callNow(session: MeetingSession): Promise<CallNow>
  now(): number
  /** Whether a person's own message started the session's running turn. */
  personStarted(sessionKey: string): boolean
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

const CALL_OVER = 'Not done: this needs approval from a member, and the call is over, so nobody can give it now.'

export class MeetingToolGate {
  /** When a call was last read to need no approval, by its session; a restart forgets it, so approval counts as needed. */
  private readonly alone = new Map<string, number>()

  constructor(private readonly port: MeetingGatePort) {}

  /** Whether an answer needs approval before it is posted. */
  async answerNeedsApproval(session: MeetingSession): Promise<boolean> {
    return (await this.verdict(session)) === 'ask'
  }

  /** What a change comes to now: after the call only a person's turn is free, or any when no approval was needed at the end. */
  private async verdict(session: MeetingSession): Promise<'free' | 'ask' | 'refuse'> {
    const call = await this.port.callNow(session)
    const key = session.sessionKey
    if (call.over) {
      if (this.port.personStarted(key)) return 'free'
      const alone = this.alone.get(key)
      return alone !== undefined && call.endedAt !== undefined && call.endedAt - alone <= END_READ_MS
        ? 'free'
        : 'refuse'
    }
    this.alone.delete(key)
    if (needsApproval(session.hosted, call.outsiders)) return 'ask'
    this.alone.set(key, this.port.now())
    if (this.alone.size > ALONE_MAX) this.alone.delete(this.alone.keys().next().value!)
    return 'free'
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
    if (rule === 'free') return undefined
    const verdict = await this.verdict(session)
    if (verdict === 'free') return undefined
    if (rule === 'person')
      throw new Error(`${name} acts for the person who asks, and in a meeting nobody can be told apart for certain.`)
    if (verdict === 'refuse') throw new Error(CALL_OVER)
    if (!hosted) await rehearse()
    const tool = hosted ? { name: hosted.tool, server: hosted.server, args } : { name, args }
    return await this.hold(session, { kind: 'tool', tool })
  }

  /** One call of an MCP server's tool, on its way through the proxy; `readOnly` is asked only when it matters. */
  async mcp(
    at: { agentId: string; sessionKey: string },
    tool: ApprovalTool & { server: string },
    /** The runtime's own review let it through, where the agent's setting asks for one. */
    reviewed: boolean,
    readOnly: () => Promise<boolean>
  ): Promise<{ refused: string } | { held: HeldCall } | undefined> {
    const session = await this.port.sessionAt(at.agentId, at.sessionKey)
    if (!session) return undefined
    const verdict = await this.verdict(session)
    if (verdict === 'free' || (await readOnly())) return undefined
    if (verdict === 'refuse') return { refused: CALL_OVER }
    try {
      return { held: await this.hold(session, { kind: 'tool', tool, ...(reviewed ? { reviewed } : {}) }) }
    } catch (error) {
      return { refused: error instanceof Error ? error.message : String(error) }
    }
  }

  private async hold(session: MeetingSession, content: HeldTool): Promise<HeldCall> {
    if (JSON.stringify(content.tool.args).length > MEETING_APPROVAL_ARGS_MAX) throw new Error(TOO_LONG)
    const approvalId = await this.port.ask(session, content)
    if (approvalId === undefined) throw new Error(NO_PAGE)
    return {
      status: 'awaiting_approval',
      approvalId,
      message: `Not done yet: a member of the organization has to approve it first, and the chat says so. Do not call it again, and say nothing about it in the meeting: your reply to this round is not posted, so reply exactly ${NO_RESPONSE_SENTINEL}. Only when something else was asked in it too, reply with "${OTHER_ANSWER} " and the answer to that alone. A later round tells you what came of it.`
    }
  }
}
