// What a meeting's in-call session may look up (google-meeting-service.md §8.5): the tools it is offered, and the check each call passes.
import { z } from 'zod'
import { historyTsMs, withinWindow } from '../assistant/getting-to-know.js'
import { memoryRefToTopic } from '../memory/frontmatter.js'
import { MEMBERS_DIRECTORY_FILE } from '../memory/members-directory.js'
import { memoryTopicName } from '../memory/store.js'
import { CODE_HOST_LOOKUP_TOOLS } from '../mcp/ops/code-host-research.js'
import { ToolArgumentError, optionalBoundedInt, optionalString, parseArgs, requiredString } from '../mcp/ops/args.js'
import type { SessionContext } from '../mcp/ops/context.js'
import type { PlatformChannelHistoryPage, PlatformThreadMessage, PlatformThreadWindow } from '../platforms/contract.js'
import { callMeetingOf } from '../session/subsession-coordinate.js'
import { obj, type ToolDescriptor } from '../tool-schema/descriptor.js'
import { CALL_DOCUMENT_TOOLS, fetchCallDocument, listCallDocuments, type CallDocumentsPort } from './call-documents.js'

/** The oldest message a lookup reads. */
export const CALL_HISTORY_WINDOW_MS = 30 * 24 * 60 * 60_000
/** The most messages of one channel a meeting reads. */
export const CALL_HISTORY_MAX_MESSAGES = 500
const HISTORY_PAGE = 50
/** Channels whose audience is confirmed at once. */
const CONFIRMED_AT_ONCE = 8

/** Said in the conversation whenever a tool turns lookups on. */
export const LOOKUPS_ON_LINE =
  "Internal information is allowed in this meeting. Anyone in the call, guests included, can ask about this agent's workspace, repositories and memory, documents shared with your organization, and public Slack channels. Everyone in the call and in this conversation sees the answers."

export const LOOKUPS_OFF = 'Internal information is not allowed in this meeting. Say so in your answer.'

const LIST_CHANNELS_ARGS = z.object({})
const CHANNEL_HISTORY_ARGS = z.object({
  channel: requiredString('channel'),
  limit: optionalBoundedInt('limit', 1, 200),
  cursor: optionalString('cursor')
})
const THREAD_HISTORY_ARGS = z.object({
  channel: requiredString('channel'),
  thread: requiredString('thread'),
  limit: optionalBoundedInt('limit', 1, 200)
})

const channelProperty = { type: 'string', minLength: 1, description: 'The channel’s id or name from listChannels.' }
const limitProperty = { type: 'integer', minimum: 1, maximum: 200, description: 'How many messages, 50 when absent.' }

export const CALL_CHANNEL_TOOLS: ToolDescriptor[] = [
  {
    name: 'listChannels',
    description: 'List the public channels you may read for a question asked in this meeting. Read-only.',
    inputSchema: obj({})
  },
  {
    name: 'getChannelHistory',
    description:
      'Read the newest messages of one channel listChannels names, of the last 30 days. Pass `cursor` as the ' +
      '`nextCursor` it returned for older ones. Read-only.',
    inputSchema: obj(
      { channel: channelProperty, limit: limitProperty, cursor: { type: 'string', description: 'The next page.' } },
      ['channel']
    )
  },
  {
    name: 'getThreadHistory',
    description: 'Read one thread of a channel listChannels names, of the last 30 days. Read-only.',
    inputSchema: obj(
      {
        channel: channelProperty,
        thread: { type: 'string', minLength: 1, description: 'The `ts` of the thread’s first message.' },
        limit: limitProperty
      },
      ['channel', 'thread']
    )
  }
]

const KNOWLEDGE_LOOKUPS = ['findKnowledge', 'listKnowledge']
/** The agent's shared memory, and never a write of it. */
const CALL_MEMORY_TOOLS: ToolDescriptor[] = [
  {
    name: 'listMemoryEntries',
    description:
      'List the entries of your long-term memory. Follow `nextCursor` for the next page; read one with getMemoryEntry. Read-only.',
    inputSchema: obj({
      cursor: { type: 'string', description: 'The next page.' },
      limit: { type: 'integer', minimum: 1, maximum: 100, description: 'How many entries, 20 when absent.' }
    })
  },
  {
    name: 'getMemoryEntry',
    description:
      'Read one entry by the `ref` listMemoryEntries returned. Pass `cursor` as its `nextContentCursor` for the rest of a long one. Read-only.',
    inputSchema: obj(
      {
        ref: { type: 'string', minLength: 1, description: 'The entry’s `ref`.' },
        cursor: { type: 'string', description: 'The rest of a long entry.' }
      },
      ['ref']
    )
  },
  {
    name: 'readMemory',
    description:
      'Read the index of your long-term memory, or one of the files it names. Start here for what you may have learned before. Read-only.',
    inputSchema: obj({ path: { type: 'string', description: 'A file the index names; the index when absent.' } })
  }
]
const LOOKUP_NAMES: ReadonlySet<string> = new Set([
  ...KNOWLEDGE_LOOKUPS,
  ...[...CALL_CHANNEL_TOOLS, ...CODE_HOST_LOOKUP_TOOLS, ...CALL_MEMORY_TOOLS, ...CALL_DOCUMENT_TOOLS].map(
    (tool) => tool.name
  )
])

/** The lookups an in-call session is offered, while they are on. */
export function callLookupTools(at: {
  /** The knowledge and memory tools a session of this agent gets. */
  tools: readonly ToolDescriptor[]
  /** A platform of the agent's can confirm a channel internal. */
  channels: boolean
  /** A repository is in reach. */
  codeHosts: boolean
  /** The Control Plane reads documents as the organization. */
  documents: boolean
}): ToolDescriptor[] {
  return [
    ...at.tools.filter((tool) => KNOWLEDGE_LOOKUPS.includes(tool.name)),
    ...(at.channels ? CALL_CHANNEL_TOOLS : []),
    ...(at.codeHosts ? CODE_HOST_LOOKUP_TOOLS : []),
    ...CALL_MEMORY_TOOLS.filter((tool) => at.tools.some(({ name }) => name === tool.name)),
    ...(at.documents ? CALL_DOCUMENT_TOOLS : [])
  ]
}

/** A channel the agent's bot is in, by the bot that is. */
export interface CallChannel {
  integrationId: string
  channel: string
  name?: string
}

export interface CallLookupsPort {
  /** Whether the requester has lookups on for the meeting now. */
  on(agentId: string, meetingId: string): Promise<boolean>
  /** The channels the agent's bots are in, private and shared ones included. */
  channels(agentId: string): CallChannel[]
  /** Whether a channel is public and confirmed to hold only the organization's members. */
  internal(agentId: string, at: CallChannel): Promise<boolean>
  history(
    at: CallChannel,
    page: { limit: number; cursor?: string; oldest: string }
  ): Promise<PlatformChannelHistoryPage>
  thread(at: CallChannel, thread: string, limit: number, window: PlatformThreadWindow): Promise<PlatformThreadMessage[]>
  /** Count `count` more messages of a channel against the meeting's `most`; how many of them it may still have. */
  take(agentId: string, meetingId: string, channel: string, count: number, most: number): Promise<number>
  /** The documents, asked as the organization; undefined toward a Control Plane that would read them as a person. */
  documents(ctx: SessionContext): CallDocumentsPort | undefined
  now(): number
}

/** Runs an in-call session's tool calls; it alone decides, whatever the prompt says or the runtime sends. */
export class CallLookups {
  /** What the live round of a session looked up, by its coordinates. */
  private readonly rounds = new Map<string, string[]>()

  constructor(private readonly port: CallLookupsPort) {}

  /** Start noting what the round of this session's thread looks up; the list fills as its calls are made. */
  round(agentId: string, meetingId: string): string[] {
    const sources: string[] = []
    this.rounds.set(roundKey(agentId, meetingId), sources)
    return sources
  }

  /** The session that answers is closed. */
  forget(agentId: string, meetingId: string): void {
    this.rounds.delete(roundKey(agentId, meetingId))
  }

  async run(
    ctx: SessionContext,
    name: string,
    args: Record<string, unknown>,
    // The registered handler of the tools this session shares with others.
    registered: (as?: SessionContext) => Promise<unknown>
  ): Promise<unknown> {
    const meetingId = callMeetingOf(ctx.thread)
    if (!LOOKUP_NAMES.has(name) || meetingId === undefined)
      throw new Error(`${name} is not available to questions asked in a meeting`)
    // Read again at each call, so turning it off applies at once.
    if (!(await this.port.on(ctx.agentId, meetingId))) throw new Error(LOOKUPS_OFF)
    try {
      const result = await this.lookUp(ctx, meetingId, name, args, registered)
      // Turned off while the source answered: what came back is not handed over.
      if (!(await this.port.on(ctx.agentId, meetingId))) throw new Error(LOOKUPS_OFF)
      return result
    } catch (error) {
      if (error instanceof ToolArgumentError) throw new Error(`${name}: ${error.issues.join('; ')}`)
      throw error
    }
  }

  private async lookUp(
    ctx: SessionContext,
    meetingId: string,
    name: string,
    args: Record<string, unknown>,
    registered: (as?: SessionContext) => Promise<unknown>
  ): Promise<unknown> {
    const { agentId } = ctx
    // Noted once it was read, so a refused or failed call is not shown as looked up.
    const note = (source: string) => void this.rounds.get(roundKey(agentId, meetingId))?.push(source)
    switch (name) {
      case 'listChannels': {
        parseArgs(LIST_CHANNELS_ARGS, args)
        const channels = (await this.open(agentId)).map(({ channel: id, name }) => ({ id, name }))
        note('the list of channels')
        return { channels }
      }
      case 'getChannelHistory': {
        const { channel, limit, cursor } = parseArgs(CHANNEL_HISTORY_ARGS, args)
        const at = await this.channel(agentId, channel)
        const since = this.port.now() - CALL_HISTORY_WINDOW_MS
        const page = await this.port.history(at, {
          limit: limit ?? HISTORY_PAGE,
          oldest: String(since / 1000),
          ...(cursor ? { cursor } : {})
        })
        note(channelLabel(at))
        const { rows, ended } = await this.bounded(agentId, meetingId, at, page.messages, since)
        return {
          channel: at.name ?? at.channel,
          messages: rows.map(shown),
          ...(!ended && page.hasMore && page.nextCursor ? { nextCursor: page.nextCursor } : {})
        }
      }
      case 'getThreadHistory': {
        const { channel, thread, limit } = parseArgs(THREAD_HISTORY_ARGS, args)
        const at = await this.channel(agentId, channel)
        const since = this.port.now() - CALL_HISTORY_WINDOW_MS
        const messages = await this.port.thread(at, thread, limit ?? HISTORY_PAGE, { throwOnError: true })
        note(channelLabel(at))
        const { rows } = await this.bounded(
          agentId,
          meetingId,
          at,
          messages.filter((message) => !message.chrome),
          since
        )
        return { channel: at.name ?? at.channel, thread, messages: rows.map(shown) }
      }
      case 'listArtifacts':
      case 'fetchArtifact': {
        const documents = this.port.documents(ctx)
        if (!documents) throw new Error('documents cannot be read here')
        if (name === 'listArtifacts') {
          const listed = await listCallDocuments(args, documents)
          note('the list of documents')
          return listed
        }
        const { title, result } = await fetchCallDocument(args, documents)
        note(`the document "${title}"`)
        return result
      }
      case 'listMemoryEntries':
      case 'getMemoryEntry':
      case 'readMemory': {
        const result = withoutPeople(await registered(sharedMemory(ctx, name, args)))
        note("the agent's memory")
        return result
      }
      default: {
        const result = await registered()
        note(sourceOf(name, args, result))
        return result
      }
    }
  }

  private async open(agentId: string): Promise<CallChannel[]> {
    const all = this.port.channels(agentId)
    const open: CallChannel[] = []
    for (let i = 0; i < all.length; i += CONFIRMED_AT_ONCE) {
      const batch = all.slice(i, i + CONFIRMED_AT_ONCE)
      const verdicts = await Promise.all(batch.map((at) => this.port.internal(agentId, at)))
      open.push(...batch.filter((_, n) => verdicts[n]))
    }
    return open
  }

  /** The one open channel an id or a name means; a closed one reads like one that does not exist. */
  private async channel(agentId: string, given: string): Promise<CallChannel> {
    const name = given.replace(/^#/, '').trim().toLowerCase()
    const meant = this.port
      .channels(agentId)
      .filter((at) => at.channel === given.trim() || (at.name !== undefined && at.name.toLowerCase() === name))
    const verdicts = await Promise.all(meant.map((at) => this.port.internal(agentId, at)))
    const open = meant.filter((_, n) => verdicts[n])
    if (open.length === 0)
      throw new Error(`there is no channel "${given}" to read here; listChannels names the ones there are`)
    if (open.length > 1) throw new Error(`"${given}" names several channels; pass an id from listChannels`)
    return open[0]!
  }

  /** The rows inside the window and what is left of the meeting's share of this channel. */
  private async bounded<T extends { ts: string }>(
    agentId: string,
    meetingId: string,
    at: CallChannel,
    messages: readonly T[],
    since: number
  ): Promise<{ rows: T[]; ended: boolean }> {
    const { kept, ended } = withinWindow(messages, since)
    const channel = `${at.integrationId}/${at.channel}`
    const left = await this.port.take(agentId, meetingId, channel, kept.length, CALL_HISTORY_MAX_MESSAGES)
    const rows = kept.slice(0, left)
    return { rows, ended: ended || rows.length < kept.length }
  }
}

const sourceOf = (name: string, args: Record<string, unknown>, result: unknown): string => {
  switch (name) {
    case 'listPullRequests':
      return `pull requests of ${(result as { repository: string }).repository}`
    case 'readCodeHostRepository':
      return `the repository ${String(args.repository)}`
    case 'listCodeHostRepositories':
      return 'the list of repositories'
    default:
      return 'organization knowledge'
  }
}

/** The session bound to the shared layer as outsiders read it, whatever its runtime asks for. */
function sharedMemory(ctx: SessionContext, name: string, args: Record<string, unknown>): SessionContext {
  if (args.layer !== undefined) throw new Error(`${name}: layer is not available here; only the shared memory is read`)
  if (name === 'readMemory' && typeof args.path === 'string' && isPeople(args.path)) throw new Error(PEOPLE_LEFT_OUT)
  return {
    ...ctx,
    memoryBinding: { source: 'tool', scope: { agentId: ctx.agentId, withOutsiders: true }, layer: 'shared' }
  }
}

const PEOPLE_LEFT_OUT = 'what is recorded about people is not read in a call'
// As the store resolves the name, and in any case, since a disk may ignore it.
const isPeople = (path: string): boolean =>
  memoryTopicName(memoryRefToTopic(path)).toLowerCase() === MEMBERS_DIRECTORY_FILE

/** The people file is left out of a listing and refused as an entry (assistant-mode.md §5.16). */
function withoutPeople(result: unknown): unknown {
  const read = result as { entries?: { label: string }[]; entry?: { label: string } } | null
  if (read?.entry && isPeople(read.entry.label)) throw new Error(PEOPLE_LEFT_OUT)
  return read?.entries ? { ...read, entries: read.entries.filter((entry) => !isPeople(entry.label)) } : result
}

const roundKey = (agentId: string, meetingId: string): string => `${agentId}\u001f${meetingId}`

const channelLabel = (at: CallChannel): string => (at.name ? `#${at.name.replace(/^#/, '')}` : at.channel)

/** One message as a question needs it: who, when and what, with no id but the one a thread is read by. */
function shown(message: {
  sender: string
  senderName?: string
  ts: string
  text: string
  threadTs?: string
  replyCount?: number
}) {
  const at = historyTsMs(message.ts)
  return {
    from: message.senderName ?? message.sender,
    ...(at === undefined ? {} : { at: new Date(at).toISOString() }),
    ts: message.ts,
    text: message.text,
    ...(message.replyCount ? { replies: message.replyCount } : {})
  }
}
