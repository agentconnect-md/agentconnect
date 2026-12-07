// The place rules on the bridge (assistant-mode.md §5.5): every agent's cross-place reads and platform writes are judged by who is asking.
import {
  archivedScope,
  askerMayRead,
  askerUnlinked,
  checkPlaceRead,
  CLOSED_LOOKUPS,
  isPrivateSource,
  NOBODY,
  NOT_POSTED_HERE,
  NOT_POSTED_UNLINKED,
  NOT_SHARED_HERE,
  NOT_SHARED_UNLINKED,
  placeReadMetrics,
  privateSourceNote,
  readRefusal,
  samePlace,
  type PlaceKind,
  type PlaceReadMetrics,
  type PlaceReadTool,
  type PlaceRef,
  type PlaceRefusal,
  type ReadAsker,
  type ReadLookups,
  type SourcePlace,
  type TurnAskers
} from '../../assistant/place-access.js'
import type { InterceptedPost, PostInterception } from '../../assistant/drafts.js'
import type { ArchivedConversationScope } from '../../platforms/contract.js'
import { tellsWorkspaceMembers } from '../../platforms/read-ports.js'
import type { SessionRecord, TranscriptRow, TranscriptSessionScope } from '../../store/local-store.js'
import { isSyntheticA2aChannel } from '../../cp/cp-collab-routes.js'
import { routedReadBot, toolPlatform } from './channel-names.js'
import type { SessionContext } from './context.js'
import { knownIntegrations, type GatewayDeps } from './gateway.js'

/** The slice of the daemon store the place rules read: session rows and this agent's own transcript. */
export interface PlaceStore {
  listSessions(agentId: string): Promise<SessionRecord[]>
  latestSession(agentId: string, channel: string): Promise<SessionRecord | undefined>
  transcriptPageForAgent(
    scope: TranscriptSessionScope,
    beforeSeq: number | null,
    limit: number
  ): Promise<{ rows: TranscriptRow[]; hasMore: boolean }>
  getDisplayNames(ids: string[], transportScope?: string | null): Promise<Map<string, string>>
}

/** One conversation in an integration's snapshot (membership listing and observed chats): its kind, `isPrivate` and name. */
export interface PlaceSnapshotRow {
  kind?: 'channel' | 'im' | 'mpim'
  isPrivate?: boolean
  name?: string
  /** The listing's word on a share with another organization; null when it found none. */
  externalReason?: string | null
}

export interface PlaceAccessDeps extends GatewayDeps {
  /** Whether the agent is in assistant mode now, read per call so a switch applies to open sessions. */
  assistantModeFor?: (agentId: string) => boolean
  /** The agent's integration behind a session's transport scope, for a place it reached through that bot. */
  placeIntegrationFor?: (agentId: string, platform: string, transportScope?: string | null) => string | undefined
  /** The integration's snapshot row for a conversation, so privacy needs no platform call when it is known. */
  placeSnapshot?: (integrationId: string, channel: string) => PlaceSnapshotRow | undefined
  placeStore?: PlaceStore
  /** Whether a write's target is shared with another organization; in assistant mode the platform is asked first (§5.3). */
  targetExternal?: (agentId: string, integrationId: string, channel: string, dm: boolean) => Promise<boolean>
  /** Drafts a post for an internal member's approval; absent ⇒ a post that needs one is refused. */
  draftPost?: (ctx: SessionContext, post: InterceptedPost) => Promise<PostInterception>
  /** Who is asking on the session's live turn; absent ⇒ nobody, so only public sources are read. */
  readAskers?: (ctx: SessionContext) => Promise<TurnAskers>
  /** The live lookups the read rule asks for one agent; absent ⇒ none confirms anything. */
  readLookups?: (agentId: string) => ReadLookups
  /** The post a schedule anchored the live turn to, while the turn is that schedule's alone; absent ⇒ none. */
  scheduleAnchor?: (ctx: SessionContext) => { channel: string; ts: string } | undefined
}

const KIND_STRICTNESS: Record<PlaceKind, number> = { channel: 1, group_dm: 2, dm: 3, webchat: 3 }
const SNAPSHOT_KINDS: Record<NonNullable<PlaceSnapshotRow['kind']>, PlaceKind> = {
  channel: 'channel',
  im: 'dm',
  mpim: 'group_dm'
}

function stricter(a: PlaceKind | undefined, b: PlaceKind | undefined): PlaceKind | undefined {
  if (!a || !b) return a ?? b
  return KIND_STRICTNESS[b] > KIND_STRICTNESS[a] ? b : a
}

/** A place's kind from the conversation kinds its session rows recorded; the strictest one wins. */
export function kindFromRows(platform: string, kinds: Iterable<string | null | undefined>): PlaceKind | undefined {
  if (platform === 'webchat') return 'webchat'
  let kind: PlaceKind | undefined
  for (const recorded of kinds) {
    if (recorded === 'dm' || recorded === 'group_dm' || recorded === 'channel') kind = stricter(kind, recorded)
  }
  return kind
}

const shared = (kind: PlaceKind | undefined): boolean => kind === 'channel' || kind === 'group_dm'

/** Describe a place from its session rows and the snapshot; `getChannelInfo` fills only what they leave open. */
export async function describePlace(
  place: PlaceRef,
  rowKind: PlaceKind | undefined,
  integrationId: string | undefined,
  deps: Pick<PlaceAccessDeps, 'gatewayFor' | 'placeSnapshot'>
): Promise<SourcePlace> {
  const gateway = integrationId ? deps.gatewayFor(integrationId) : undefined
  // The bot's own connection says whether the id names an archived conversation; nothing else can vouch for one.
  const archived = gateway?.isArchivedConversation?.(place.channel) === true
  const snapshot = integrationId && !archived ? deps.placeSnapshot?.(integrationId, place.channel) : undefined
  let kind = stricter(archived ? undefined : rowKind, snapshot?.kind ? SNAPSHOT_KINDS[snapshot.kind] : undefined)
  let isPrivate = snapshot?.isPrivate
  let name = snapshot?.name
  let external = snapshot?.externalReason === undefined ? undefined : snapshot.externalReason !== null
  if (kind === undefined || (shared(kind) && isPrivate === undefined)) {
    const info = gateway ? await gateway.getChannelInfo(place.channel).catch(() => undefined) : undefined
    if (info) {
      kind = stricter(kind, info.isIm ? 'dm' : info.isMpim ? 'group_dm' : 'channel')
      if (isPrivate === undefined && typeof info.isPrivate === 'boolean') isPrivate = info.isPrivate
      name ??= info.name
      // The same answer says whether the conversation is shared with another organization.
      if (info.externalReason !== undefined) external = external === true || info.externalReason !== null
    }
  }
  return {
    platform: place.platform,
    channel: place.channel,
    ...(kind ? { kind } : {}),
    ...(shared(kind) && isPrivate !== undefined ? { private: isPrivate } : {}),
    ...(name ? { name } : {}),
    ...(external !== undefined ? { external } : {}),
    ...(archived ? { archived: true } : {})
  }
}

/** Another conversation as the rules judge it: described, with the agent's newest session there, which a read off the asker's own bot is judged by. */
export async function describeConversation(
  ctx: SessionContext,
  place: PlaceRef,
  bot: string | undefined,
  deps: PlaceAccessDeps
): Promise<SourcePlace> {
  const row = await deps.placeStore?.latestSession(ctx.agentId, place.channel)
  const own = row?.platform === place.platform ? row : undefined
  const rowKind = own ? kindFromRows(place.platform, [own.conversationKind]) : undefined
  return { ...(await describePlace(place, rowKind, bot, deps)), sessions: own?.sessionId ? [own.sessionId] : [] }
}

/** Whether `channel` names an archived conversation on any of the agent's bots on that platform. */
function archivedOnPlatform(ctx: SessionContext, platform: string, channel: string, deps: GatewayDeps): boolean {
  return knownIntegrations(ctx).some(
    (i) => i.platform === platform && deps.gatewayFor(i.id)?.isArchivedConversation?.(channel) === true
  )
}

/** Which archived conversations a listing may include: those every person on the turn reaches; none for a turn no person is behind. */
export async function archivedReadScope(
  ctx: SessionContext,
  deps: Pick<PlaceAccessDeps, 'readAskers' | 'readLookups'>
): Promise<ArchivedConversationScope | undefined> {
  const askers = deps.readAskers ? await deps.readAskers(ctx).catch(() => NOBODY) : NOBODY
  if (askers.nobody || askers.people.length === 0) return undefined
  const lookups = deps.readLookups?.(ctx.agentId) ?? CLOSED_LOOKUPS
  let scope: ArchivedConversationScope | undefined
  for (const asker of askers.people) {
    const reach = await archivedScope(asker, lookups).catch(() => undefined)
    if (!reach) return undefined
    if (reach === 'all') scope ??= 'all'
    // One listing asks for one participant, so people reaching different ones share none of it.
    else if (scope === undefined || scope === 'all') scope = reach
    else if (scope.participant !== reach.participant) return undefined
  }
  return scope
}

/** One of the agent's own bots on that platform, from the trusted session snapshot; undefined for any other id. */
function ownBot(ctx: SessionContext, platform: string, integrationId: unknown): string | undefined {
  return knownIntegrations(ctx).some((i) => i.id === integrationId && i.platform === platform)
    ? (integrationId as string)
    : undefined
}

/** The channel-addressed platform reads that pass the place rule. */
const PLACE_READS: ReadonlyMap<string, PlaceReadTool> = new Map<string, PlaceReadTool>([
  ['getChannelHistory', 'getChannelHistory'],
  ['getThreadHistory', 'getThreadHistory'],
  ['getReactions', 'getReactions'],
  ['listBookmarks', 'listBookmarks']
])

const absent = (value: unknown): boolean => value === undefined || value === null

/** A refused read, `unlinked` when an asker may be told how cross-platform reads open; or one let through with a private source's note. */
export type ReadVerdict =
  { refused: PlaceRefusal; unlinked?: true } | { refused?: undefined; unlinked?: undefined; privateSource?: string }

/** The one choke point every cross-place read passes, for every agent: refused, or let through with a private source's note. */
export async function judgePlaceRead(
  ctx: SessionContext,
  tool: PlaceReadTool,
  source: SourcePlace,
  bot: string | undefined,
  deps: PlaceAccessDeps,
  recorder: PlaceReadMetrics = placeReadMetrics
): Promise<ReadVerdict> {
  const current: PlaceRef = { platform: ctx.platform, channel: ctx.channel }
  if (samePlace(current, source) && source.archived !== true) return {}
  const askers = deps.readAskers ? await deps.readAskers(ctx).catch(() => NOBODY) : NOBODY
  const lookups = deps.readLookups?.(ctx.agentId) ?? CLOSED_LOOKUPS
  const ownBot = source.platform === ctx.platform && bot !== undefined && bot === ctx.integrationId
  const refusal = await checkPlaceRead(
    tool,
    current,
    source,
    askers,
    (asker) => askerMayRead(asker, source, bot, lookups),
    ownBot,
    recorder
  )
  if (refusal)
    return { refused: refusal, ...((await askerUnlinked(askers, lookups)) ? { unlinked: true as const } : {}) }
  return isPrivateSource(source) ? { privateSource: privateSourceNote(source) } : {}
}

/** A channel-addressed platform read passes the read rule; returns the private-source note for its result. */
export async function assertPlaceRead(
  ctx: SessionContext,
  name: string,
  args: Record<string, unknown>,
  deps: PlaceAccessDeps
): Promise<string | undefined> {
  const tool = PLACE_READS.get(name)
  // A malformed channel never reaches the platform: the handler's own argument check refuses it.
  if (!tool || (!absent(args.channel) && typeof args.channel !== 'string')) return undefined
  // Judged on the platform and bot the handler reads through, never ones the call could name without reading there.
  const platform = toolPlatform(ctx, name, args)
  const source: PlaceRef = {
    platform,
    channel: typeof args.channel === 'string' ? args.channel : ctx.channel
  }
  const named = typeof args.integrationId === 'string' ? args.integrationId : ctx.integrationId
  const bot = routedReadBot(ctx, deps, name, args) ?? ownBot(ctx, platform, named)
  const here = samePlace({ platform: ctx.platform, channel: ctx.channel }, source)
  // The session's own conversation is read freely, unless its id names an archived conversation on any of the agent's bots.
  const archived = archivedOnPlatform(ctx, platform, source.channel, deps)
  // A read off the asker's own bot is judged by the console's view of the agent's newest session there.
  const described =
    here && !archived
      ? source
      : { ...(await describeConversation(ctx, source, bot, deps)), ...(archived ? { archived: true } : {}) }
  const verdict = await judgePlaceRead(ctx, tool, described, bot, deps)
  if (verdict.refused) throw new Error(`${tool}: ${verdict.unlinked ? NOT_SHARED_UNLINKED : NOT_SHARED_HERE}`)
  return verdict.privateSource
}

// One accessible share authorizes a file read; possessing its provider ID alone does not.
export async function assertFileRead(
  ctx: SessionContext,
  source: { platform: string; integrationId: string; channels: string[] },
  deps: PlaceAccessDeps,
  tool = 'sendMessage'
): Promise<void> {
  for (const channel of source.channels) {
    if (source.platform === ctx.platform && channel === ctx.channel && source.integrationId !== ctx.integrationId)
      continue
    const described = await describeConversation(
      ctx,
      { platform: source.platform, channel },
      source.integrationId,
      deps
    )
    const verdict = await judgePlaceRead(ctx, 'getChannelHistory', described, source.integrationId, deps)
    if (!verdict.refused) return
  }
  const tail = tool === 'sendMessage' ? ' Nothing was sent.' : ''
  throw new Error(`${tool}: I cannot read that attachment from this conversation.${tail}`)
}

/** send-message-guide.md §9.2: whether a calling turn's people may join an existing session, judged as a read of its conversation. */
export async function judgeSessionParticipation(input: {
  /** The caller's current conversation, which the read rule always lets read itself. */
  callerPlace: PlaceRef
  /** The target session, as its owning daemon recorded it. */
  target: Pick<SessionRecord, 'platform' | 'channel' | 'conversationKind' | 'sessionId'>
  askers: TurnAskers
  /** The target agent's bot behind the session, which a same-bot asker is judged on. */
  bot: string | undefined
  /** The target agent's lookups: the console answers only for that agent's sessions. */
  lookups: ReadLookups
  deps: Pick<PlaceAccessDeps, 'gatewayFor' | 'placeSnapshot'>
  recorder?: PlaceReadMetrics
}): Promise<boolean> {
  const { target, bot, lookups } = input
  const place: PlaceRef = { platform: target.platform, channel: target.channel }
  const described = await describePlace(
    place,
    kindFromRows(target.platform, [target.conversationKind]),
    bot,
    input.deps
  )
  const source: SourcePlace = { ...described, sessions: target.sessionId ? [target.sessionId] : [] }
  const mayRead = (asker: ReadAsker) => askerMayRead(asker, source, bot, lookups)
  // Every peer one agent woke without a channel shares its `a2a:` coordinate, so that is never the caller's own place.
  if (isSyntheticA2aChannel(input.callerPlace.channel) || isSyntheticA2aChannel(target.channel)) {
    const refusal = await readRefusal(source, input.askers, mayRead, false)
    if (refusal) (input.recorder ?? placeReadMetrics).refused('callAgent', refusal)
    return refusal === undefined
  }
  const refusal = await checkPlaceRead(
    'callAgent',
    input.callerPlace,
    source,
    input.askers,
    mayRead,
    false,
    input.recorder
  )
  return refusal === undefined
}

/** Where a platform write lands: a conversation (a direct message by its recipient), something new with these people, or a hosted document. */
export type WriteTarget =
  | { kind: 'conversation'; platform: string; integrationId?: string; channel: string; recipient?: string }
  | { kind: 'new'; platform: string; integrationId?: string; users: readonly string[]; anchoredIn?: string }
  | { kind: 'document'; platform: string; integrationId?: string; documentId: string }

/** What the write rule lets through: `post` goes out now, `draft` waits for an internal member's approval. */
export type WriteVerdict = 'post' | 'draft'

const NOBODY_WRITES =
  'no person started this run, so it writes only to its own conversation. Nothing was sent or changed.'
const DM_OUTSIDE =
  'a direct message goes only to a member of your organization, and this person could not be confirmed as one. ' +
  'Nothing was sent.'
const NEW_OUTSIDE =
  'a new conversation is opened only with members of your organization, and someone named could not be confirmed ' +
  'as one. Nothing was created.'
const EXTERNAL_TARGET =
  'that conversation is shared with another organization, so only a post can go there, and only once an internal ' +
  'member approves it. Nothing was changed.'
const NEW_NOT_MEMBER =
  'something new is made only for full members of this workspace, and not everyone asking could be confirmed as ' +
  'one. Nothing was created or changed.'
const DOCUMENT_UNKNOWN =
  'the conversations this document is in could not be confirmed, so it was not changed. Nothing was changed.'

const ROOM_NOT_ANCHORED =
  'a scheduled run opens a code channel only from its own post in its own conversation, on its own bot, where ' +
  "that conversation isn't shared with another organization, and this could not be confirmed. Nothing was created."
const ROOM_EMPTY =
  'a scheduled run opens a code channel only with at least one person invited, so that it has an owner. Name ' +
  'who should join in `invite`. Nothing was created.'
const ROOM_AUDIENCE =
  'the schedule is anchored to a private conversation, so its code channel takes only members of that ' +
  'conversation, and someone named could not be confirmed as one. Nothing was created.'

const refused = (tool: string, why: string): Error => new Error(`${tool}: ${why}`)

/** A person the platform counts in the organization: a full member of the bot's workspace where it can tell; fails closed. */
async function inOrganization(
  platform: string,
  bot: string | undefined,
  user: string,
  lookups: ReadLookups
): Promise<boolean> {
  if (!tellsWorkspaceMembers(platform)) return true
  return bot !== undefined && (await lookups.fullMember(bot, bareUserId(user)).catch(() => false))
}

const bareUserId = (user: string): string => /^<@([^>]+)>$/.exec(user)?.[1] ?? user

/** Why a room may not be made from the live turn's own schedule anchor, or undefined when it may: its conversation, its bot, not shared outside, someone invited, and no wider than a private anchor; fails closed. */
async function anchoredRoomRefusal(
  ctx: SessionContext,
  target: Extract<WriteTarget, { kind: 'new' }>,
  channel: string,
  bot: string | undefined,
  lookups: ReadLookups,
  deps: PlaceAccessDeps
): Promise<string | undefined> {
  const place = { platform: target.platform, channel }
  // The gate's own proof that the turn is a schedule's alone, never the caller's word for it.
  if (bot === undefined || deps.scheduleAnchor?.(ctx)?.channel !== channel) return ROOM_NOT_ANCHORED
  if (!samePlace({ platform: ctx.platform, channel: ctx.channel }, place)) return ROOM_NOT_ANCHORED
  const described = await describePlace(place, undefined, bot, deps)
  if (described.kind !== 'channel' || described.external === true) return ROOM_NOT_ANCHORED
  const external = deps.targetExternal?.(ctx.agentId, bot, channel, false) ?? Promise.resolve(true)
  if (await external.catch(() => true)) return ROOM_NOT_ANCHORED
  // The anchor's author is the bot, so nobody joins unless the run names them.
  if (target.users.length === 0) return ROOM_EMPTY
  // The platform keeps the anchor's privacy, so a room from one not confirmed public reaches only its members.
  if (described.private === false) return undefined
  for (const user of target.users)
    if (!(await lookups.member(bot, channel, bareUserId(user)).catch(() => false))) return ROOM_AUDIENCE
  return undefined
}

/** Whether an asker could make something new in that bot's workspace: its own full member, or a person linked as one, where the platform can tell. */
async function workspaceMember(
  asker: ReadAsker,
  platform: string,
  bot: string | undefined,
  lookups: ReadLookups
): Promise<boolean> {
  if (bot === undefined) return false
  const userId =
    asker.kind === 'member' && asker.platform === platform && asker.integrationId === bot
      ? asker.userId
      : await lookups.linked(bot, asker).catch(() => null)
  if (userId === null) return false
  return !tellsWorkspaceMembers(platform) || (await lookups.fullMember(bot, userId).catch(() => false))
}

/** Why directory facts about people were not shared: the turn was not confirmed as full members' in an internal conversation. */
export const DIRECTORY_CLOSED =
  'facts about people from the workspace directory are shared only on a turn full members of this workspace ' +
  'started, in a conversation not shared with another organization, and this turn could not be confirmed as one.'

/** Directory facts about people (title, status, deactivation, an email lookup): only when a person is asking, every asker is a full member of that bot's workspace, and the current conversation is not shared outside; fails closed. */
export async function directoryReadAllowed(
  ctx: SessionContext,
  platform: string,
  integrationId: string | undefined,
  deps: PlaceAccessDeps
): Promise<boolean> {
  const bot = ownBot(ctx, platform, integrationId)
  if (bot === undefined) return false
  const askers = deps.readAskers ? await deps.readAskers(ctx).catch(() => NOBODY) : NOBODY
  if (askers.nobody || askers.people.length === 0) return false
  const lookups = deps.readLookups?.(ctx.agentId) ?? CLOSED_LOOKUPS
  for (const asker of askers.people) if (!(await workspaceMember(asker, platform, bot, lookups))) return false
  // A webchat or console conversation has no platform share; its owner is the asker just judged.
  if (ctx.integrationId === undefined) return true
  if (!deps.targetExternal) return false
  return !(await deps.targetExternal(ctx.agentId, ctx.integrationId, ctx.channel, ctx.isDm).catch(() => true))
}

/** The one choke point for every platform write: the current conversation always, elsewhere only where every asker may go; `draft` awaits approval, other refusals throw. */
export async function judgePlaceWrite(
  ctx: SessionContext,
  tool: string,
  target: WriteTarget,
  deps: PlaceAccessDeps,
  post = false
): Promise<WriteVerdict> {
  // An archived conversation is never a send target: refused like a conversation the bot is not in.
  if (target.kind === 'conversation' && archivedOnPlatform(ctx, target.platform, target.channel, deps))
    throw refused(tool, NOT_POSTED_HERE)
  // The current conversation takes every write, shared or not (#2979, B4), as does a held channel the turn is delivered in (auto-session-mode.md §6.8).
  if (
    target.kind === 'conversation' &&
    [ctx.channel, deps.deliveryChannelNow?.(ctx)].some(
      (channel) => channel !== undefined && samePlace({ platform: ctx.platform, channel }, target)
    )
  )
    return 'post'
  const lookups = deps.readLookups?.(ctx.agentId) ?? CLOSED_LOOKUPS
  const bot = ownBot(ctx, target.platform, target.integrationId)
  if (target.kind === 'document') return await judgeDocument(ctx, tool, target, bot, lookups, deps)
  const people = target.kind === 'new' ? target.users : target.recipient !== undefined ? [target.recipient] : []
  for (const user of people) {
    if (!(await inOrganization(target.platform, bot, user, lookups)))
      throw refused(tool, target.kind === 'new' ? NEW_OUTSIDE : DM_OUTSIDE)
  }
  // A room from a schedule's anchor passes the anchor's checks whoever is asking, a schedule's recorded person included.
  const anchoredIn = target.kind === 'new' ? target.anchoredIn : undefined
  if (target.kind === 'new' && anchoredIn !== undefined) {
    const why = await anchoredRoomRefusal(ctx, target, anchoredIn, bot, lookups, deps)
    if (why) throw refused(tool, why)
  }
  const askers = deps.readAskers ? await deps.readAskers(ctx).catch(() => NOBODY) : NOBODY
  // A run no person started writes only to its own conversation, which is an anchored hook's or schedule's target.
  if (askers.nobody || askers.people.length === 0) {
    // Its one other write is a code channel from its own anchor, which the people it invites then own.
    if (anchoredIn !== undefined && askers.people.length === 0) return 'post'
    if (post && deps.assistantModeFor?.(ctx.agentId) === true && deps.draftPost) return 'draft'
    throw refused(tool, NOBODY_WRITES)
  }
  if (target.kind === 'new') {
    for (const asker of askers.people)
      if (!(await workspaceMember(asker, target.platform, bot, lookups))) throw refused(tool, NEW_NOT_MEMBER)
    return 'post'
  }
  // A direct message reaches anyone in the organization; any other conversation, those every asker may see.
  if (target.recipient === undefined) {
    const place = await describeConversation(ctx, target, bot, deps)
    for (const asker of askers.people)
      if (!(await askerMayRead(asker, place, bot, lookups).catch(() => false)))
        throw await closed(tool, askers, lookups)
  }
  const external =
    bot !== undefined &&
    (await (
      deps.targetExternal?.(ctx.agentId, bot, target.channel, target.recipient !== undefined) ?? Promise.resolve(false)
    ).catch(() => true))
  if (!external) return 'post'
  if (post && deps.draftPost) return 'draft'
  throw refused(tool, EXTERNAL_TARGET)
}

/** The opaque refusal, with the sign-in hint for an asker who linked no console account. */
async function closed(tool: string, askers: TurnAskers, lookups: ReadLookups): Promise<Error> {
  return refused(tool, (await askerUnlinked(askers, lookups)) ? NOT_POSTED_UNLINKED : NOT_POSTED_HERE)
}

/** A canvas or a list is written for every conversation it is in, and for the whole workspace where it is open to it. */
async function judgeDocument(
  ctx: SessionContext,
  tool: string,
  target: Extract<WriteTarget, { kind: 'document' }>,
  bot: string | undefined,
  lookups: ReadLookups,
  deps: PlaceAccessDeps
): Promise<WriteVerdict> {
  const gw = bot ? deps.gatewayFor(bot) : undefined
  const reach = gw?.documentReach ? await gw.documentReach(target.documentId).catch(() => undefined) : undefined
  if (!reach?.complete) throw refused(tool, DOCUMENT_UNKNOWN)
  for (const channel of reach.conversations)
    await judgePlaceWrite(
      ctx,
      tool,
      { kind: 'conversation', platform: target.platform, integrationId: bot, channel },
      deps
    )
  // A document in no conversation is new to everyone but its maker, so it is judged as making something new.
  if (reach.workspace || reach.conversations.length === 0)
    await judgePlaceWrite(ctx, tool, { kind: 'new', platform: target.platform, integrationId: bot, users: [] }, deps)
  return 'post'
}

/** Whether `sendMessage` is a platform post: only `postMessage`, never an agent call, a sub-session, or an origin reply. */
export function isPlatformPost(args: Record<string, unknown>): boolean {
  return args.action === 'postMessage' && absent(args.sessionId) && absent(args.toAgent)
}
