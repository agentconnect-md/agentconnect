// What a meeting's locked session may look up (google-meeting-service.md §8.5): the tools it is offered, and the check each call passes.
import { z } from 'zod'
import { historyTsMs, withinWindow } from '../assistant/getting-to-know.js'
import { CODE_HOST_LOOKUP_TOOLS } from '../mcp/ops/code-host-research.js'
import { ToolArgumentError, optionalBoundedInt, optionalString, parseArgs, requiredString } from '../mcp/ops/args.js'
import type { SessionContext } from '../mcp/ops/context.js'
import type { PlatformChannelHistoryPage, PlatformThreadMessage, PlatformThreadWindow } from '../platforms/contract.js'
import { callMeetingOf } from '../session/subsession-coordinate.js'
import { obj, type ToolDescriptor } from '../tool-schema/descriptor.js'

/** The oldest message a lookup reads. */
export const CALL_HISTORY_WINDOW_MS = 30 * 24 * 60 * 60_000
/** The most messages of one channel a meeting reads. */
export const CALL_HISTORY_MAX_MESSAGES = 500
const HISTORY_PAGE = 50
/** Channels whose audience is confirmed at once. */
const CONFIRMED_AT_ONCE = 8

/** Said in the conversation whenever a tool turns lookups on. */
export const LOOKUPS_ON_LINE =
  'Internal lookups are on for this meeting. Anyone in the call can ask. Everyone in the call and in this conversation sees the answers.'

export const LOOKUPS_OFF = 'Looking up internal information is not turned on for this meeting. Say so in your answer.'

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
const LOOKUP_NAMES: ReadonlySet<string> = new Set([
  ...KNOWLEDGE_LOOKUPS,
  ...[...CALL_CHANNEL_TOOLS, ...CODE_HOST_LOOKUP_TOOLS].map((tool) => tool.name)
])

/** What the locked session is offered, the same whether lookups are on or off. */
export function callLookupTools(at: {
  /** The knowledge tools a session of this agent gets. */
  tools: readonly ToolDescriptor[]
  /** A platform of the agent's can confirm a channel internal. */
  channels: boolean
  /** A repository is in reach. */
  codeHosts: boolean
}): ToolDescriptor[] {
  return [
    ...at.tools.filter((tool) => KNOWLEDGE_LOOKUPS.includes(tool.name)),
    ...(at.channels ? CALL_CHANNEL_TOOLS : []),
    ...(at.codeHosts ? CODE_HOST_LOOKUP_TOOLS : [])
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
  now(): number
}

/** Runs a locked session's tool calls; it alone decides, whatever the prompt says or the runtime sends. */
export class CallLookups {
  /** Messages read per meeting, bot and channel. */
  private readonly read = new Map<string, number>()
  /** What the live round of a session looked up, by its coordinates. */
  private readonly rounds = new Map<string, string[]>()

  constructor(private readonly port: CallLookupsPort) {}

  /** Start noting what the round of this session's thread looks up; the list fills as its calls are made. */
  round(agentId: string, meetingId: string): string[] {
    const sources: string[] = []
    this.rounds.set(roundKey(agentId, meetingId), sources)
    return sources
  }

  /** The call is over. */
  forget(agentId: string, meetingId: string): void {
    const key = roundKey(agentId, meetingId)
    this.rounds.delete(key)
    for (const read of [...this.read.keys()]) if (read.startsWith(`${key}\u001f`)) this.read.delete(read)
  }

  async run(
    ctx: SessionContext,
    name: string,
    args: Record<string, unknown>,
    // The registered handler of the tools this session shares with others.
    registered: () => Promise<unknown>
  ): Promise<unknown> {
    const meetingId = callMeetingOf(ctx.thread)
    if (!LOOKUP_NAMES.has(name) || meetingId === undefined)
      throw new Error(`${name} is not available to questions asked in a meeting`)
    // Read again at each call, so turning it off applies at once.
    if (!(await this.port.on(ctx.agentId, meetingId))) throw new Error(LOOKUPS_OFF)
    try {
      const result = await this.lookUp(ctx.agentId, meetingId, name, args, registered)
      // Turned off while the source answered: what came back is not handed over.
      if (!(await this.port.on(ctx.agentId, meetingId))) throw new Error(LOOKUPS_OFF)
      return result
    } catch (error) {
      if (error instanceof ToolArgumentError) throw new Error(`${name}: ${error.issues.join('; ')}`)
      throw error
    }
  }

  private async lookUp(
    agentId: string,
    meetingId: string,
    name: string,
    args: Record<string, unknown>,
    registered: () => Promise<unknown>
  ): Promise<unknown> {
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
        const { rows, ended } = this.bounded(agentId, meetingId, at, page.messages, since)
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
        const { rows } = this.bounded(
          agentId,
          meetingId,
          at,
          messages.filter((message) => !message.chrome),
          since
        )
        return { channel: at.name ?? at.channel, thread, messages: rows.map(shown) }
      }
      default: {
        const result = await registered()
        note(
          name === 'listPullRequests'
            ? `pull requests of ${(result as { repository: string }).repository}`
            : name === 'listCodeHostRepositories'
              ? 'the list of repositories'
              : 'organization knowledge'
        )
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
  private bounded<T extends { ts: string }>(
    agentId: string,
    meetingId: string,
    at: CallChannel,
    messages: readonly T[],
    since: number
  ): { rows: T[]; ended: boolean } {
    const { kept, ended } = withinWindow(messages, since)
    const key = `${roundKey(agentId, meetingId)}\u001f${at.integrationId}\u001f${at.channel}`
    const taken = this.read.get(key) ?? 0
    const rows = kept.slice(0, Math.max(0, CALL_HISTORY_MAX_MESSAGES - taken))
    this.read.set(key, taken + rows.length)
    return { rows, ended: ended || rows.length < kept.length }
  }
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
