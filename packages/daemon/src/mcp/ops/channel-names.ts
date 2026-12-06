import type { AskDeps } from '../ask.js'
import type { MessageGateway, SessionContext } from './context.js'
import {
  ambiguousIntegrations,
  askOnlyWithChannel,
  resolveGatewayForPlatform,
  resolveIntegrationForPlatform,
  type GatewayDeps
} from './gateway.js'

/** The tools whose `channel` names a conversation the place rules judge; those in `PLATFORM_ROUTED` name it on their `platform`. */
const CHANNEL_TOOLS: ReadonlySet<string> = new Set([
  'getChannelHistory',
  'getThreadHistory',
  'getReactions',
  'listBookmarks',
  'sendMessage',
  'scheduleMessage',
  'addReaction',
  'deleteMessage',
  'addBookmark',
  'removeBookmark',
  'createCanvas'
])
const PLATFORM_ROUTED: ReadonlySet<string> = new Set(['sendMessage', 'getChannelHistory'])

/** What each read routed by `platform` asks a person when it must choose a bot. */
const ROUTED_READS: ReadonlyMap<string, string> = new Map([['getChannelHistory', 'read this channel']])

/** The platform a call acts on, one answer for its name resolution, its read rule and its handler: its `platform` where the tool is routed by one, else this session's. */
export function toolPlatform(ctx: SessionContext, tool: string, args: Record<string, unknown>): string {
  return PLATFORM_ROUTED.has(tool) && typeof args.platform === 'string' ? args.platform : ctx.platform
}

/** The bot a read routed by `platform` acts through, one answer for its read rule and its handler; undefined for any other tool. */
export function routedReadBot(
  ctx: SessionContext,
  deps: AskDeps,
  tool: string,
  args: Record<string, unknown>
): string | undefined {
  const purpose = ROUTED_READS.get(tool)
  if (purpose === undefined) return undefined
  const channel = typeof args.channel === 'string' ? args.channel : undefined
  const named = typeof args.integrationId === 'string' ? args.integrationId : undefined
  return resolveIntegrationForPlatform(
    ctx,
    deps,
    toolPlatform(ctx, tool, args),
    named,
    askOnlyWithChannel(channel, purpose)
  )
}

/** A `channel` given by name becomes its id once, on the bot the call acts as, so the rules and the call see one conversation. */
export async function resolveChannelArg(
  ctx: SessionContext,
  tool: string,
  args: Record<string, unknown>,
  deps: GatewayDeps
): Promise<Record<string, unknown>> {
  const channel = args.channel
  if (!CHANNEL_TOOLS.has(tool) || typeof channel !== 'string' || channel === '') return args
  const platform = toolPlatform(ctx, tool, args)
  const named = typeof args.integrationId === 'string' ? args.integrationId : undefined
  // A bot the call may ask a person to choose resolves nothing, so no name is read off a guessed bot.
  if (named === undefined && ambiguousIntegrations(ctx, platform).length > 0) return args
  let gw: MessageGateway
  try {
    gw = resolveGatewayForPlatform(ctx, deps, platform, named).gw
  } catch {
    // No such bot, or none live: the call itself reports it.
    return args
  }
  const id = await gw.resolveChannelName?.(channel).catch(() => undefined)
  return id ? { ...args, channel: id } : args
}
