/**
 * `http/routes/sessions.ts` (design §2.1) — the console's session views.
 *
 * The CP stores session metadata only (sessions are created on the daemon path;
 * transcripts/attachments/tool bodies stay daemon-local). So the list is a DB
 * read, while transcript views remain on-demand daemon pulls:
 *
 * - `GET /sessions` lists CP-stored session metadata synced by daemon
 *   `event/session` snapshots. Transcript bodies still stay daemon-local.
 * - `GET /sessions/:id/messages` pulls one transcript page from a daemon that can
 *   serve it — the recorded one, else a member of the shared store the session was
 *   written to — and proxies it through. Bodies transit the CP live for display
 *   only, never persisted (body-locality §1/§12).
 */
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import type { ZodTypeProvider } from '../plugins/zod.js'
import type { HttpDeps } from '../deps.js'
import { AgentId, DaemonId, HookId, OrgId, SessionId } from '../../domain/ids.js'
import { orgOf, ctxOf, denyNonOwner, denyViewerWrite } from '../rbac.js'
import { decodeConversationKey, encodeConversationKey } from '../conversation-key.js'
import {
  canChangeSessionVisibility,
  canView,
  canViewSession,
  ownsSession,
  type SubsessionFacts
} from '../../authorization/policy.js'
import {
  AUTO_MERGE_FEATURE,
  AutoMergeErrorReason,
  CODE_HOST_PROVIDERS,
  EMAIL_STARTED_OWNER_PREFIX,
  isCodeHostHookKind,
  isCoordinatorCoordinate,
  isSessionIdentityPlatform,
  isSubsessionCoordinate,
  SANDBOX_KEEP_ALIVE_FEATURE,
  SESSION_THREAD_READS_FEATURE,
  TRANSCRIPT_IMAGE_MAX_COUNT,
  WEBCHAT_IMAGES_FEATURE,
  continuableSession,
  type SessionHistoryPage,
  type SessionThreadPage,
  type SessionThreadSummary,
  type SharedImageResolveOk,
  type CodeHostProvider,
  type HookKind
} from '@agentconnect.md/protocol'
import type { ResolvableAgent } from '../../orchestrator/placementResolver.js'
import { makeSessionAccessResolver } from '../session-access.js'
import { withMeetingTitles } from '../meeting-titles.js'
import { makeSenderIdentityResolver, withSenderIdentity, type SenderIdentity } from '../sender-identity.js'
import { maySendInSession } from '../session-send-access.js'
import { resolveShareSet } from '../sharing.js'
import { ownerUserId } from '../../push/recipients.js'
import { credentialKindOf } from '../plugins/auth.js'
import {
  threadSummaryFor,
  threadTaskSessionIds,
  type ThreadSummaryView,
  type ThreadTaskAccess
} from '../../domain/thread-read.js'
import {
  resolveContinuationHost,
  type ContinuationAttachments,
  type ContinuationHostRefusal
} from '../session-continuation.js'
import { Tag } from '../plugins/openapi.js'
import { refuseUnfundedCloudPlacement } from '../org-standing.js'
import { NoConnection } from '../../orchestrator/outbound.js'
import { autoMergeSetRequest } from '../../orchestrator/autoMerge.js'
import { ConnectionClosed } from '../../ws/registry.js'
import { sessionContentReaders } from '../../domain/session-content.js'
import { visibilityStateOf } from '../../orchestrator/visibilityPush.js'
import type { PullRequestView } from '../../github/pull-request-view.service.js'
import type {
  ConversationCoordinate,
  ConversationKey,
  CronRecord,
  SessionMetaRecord,
  SessionKind
} from '../../persistence/ports.js'
import { SESSION_KINDS } from '../../persistence/ports.js'
import { GithubApiError } from '../../github/api.js'
import { GitCredDeniedError } from '../../github/service.js'
import { ProtocolError } from '../../domain/errors.js'
import { convergeOrgPlatform } from '../../orchestrator/integrationPush.js'
import {
  SessionListPageDto,
  ActivityStateEnum,
  SessionFacetsDto,
  SessionDetailDto,
  SessionHistoryDto,
  SessionThreadMessagesDto,
  SharedImageOriginalDto,
  SessionToolBodyQueryDto,
  SessionToolBodyChunkDto,
  ErrorDto,
  IdParam,
  SessionPullRequestDto,
  SessionPullRequestQueryDto,
  SessionPullRequestAutoMergeBodyDto,
  SessionPullRequestAutoMergeDto,
  SessionPullRequestMergeBodyDto,
  SessionPullRequestMergeDto,
  SessionSandboxKeepAliveDto,
  type SessionPullRequestDtoT,
  SetSessionVisibilityBody,
  SetSessionTitleBody,
  SessionTitleDto,
  MarkSessionsReadBody,
  SessionVisibilityDto,
  SetSessionExternalAccessBody,
  SessionExternalAccessDto
} from '../dto/index.js'

const SharedImageParams = z.object({ id: z.string(), attachmentId: z.string().uuid() })

/** The daemon holding the session predates the read, so the frame is never sent; the message is the 409's. */
class DaemonFeatureMissing extends Error {}

const SESSION_PLATFORM_IDS = [
  'slack',
  'telegram',
  'webchat',
  'discord',
  'feishu',
  'hook',
  'dream',
  'qq',
  'googlechat',
  'dingtalk',
  'msteams',
  'wechat',
  'wecom',
  'email',
  'mattermost'
] as const

const SessionFilterQueryDto = z.object({
  // Repeatable: `?agentId=a` scopes to one agent's rows (unchanged), while
  // `?agentId=a&agentId=b` asks for the CONVERSATIONS both took part in and
  // returns each of their sessions in those threads. Fastify's querystring
  // parser hands repeated keys over as an array.
  agentId: z.union([z.string(), z.array(z.string()).min(1)]).optional(),
  platform: z.enum(SESSION_PLATFORM_IDS).optional(),
  // The integration axis is every routing platform plus each code host, which the facet
  // projection promotes out of the generic hook bucket. Derived from the shared provider
  // list, so a promoted host is selectable the moment it can be emitted.
  integration: z.enum([...SESSION_PLATFORM_IDS, ...CODE_HOST_PROVIDERS]).optional(),
  channel: z.string().optional(),
  triggeredBy: z.string().optional(),
  mine: z
    .enum(['true'])
    .optional()
    .describe(
      'Only the sessions the caller started or that are shared with them by name, without the sessions of meetings. Takes the place of `triggeredBy`.'
    ),
  githubRepoId: z
    .string()
    .regex(/^[1-9]\d*$/)
    .optional(),
  kind: z
    .union([z.enum(SESSION_KINDS), z.array(z.enum(SESSION_KINDS)).min(1)])
    .optional()
    .describe(
      'Repeatable. Filters rows, totals, and facets to the given session kinds: `conversation` (which a meeting’s own session always is), `task` (delegated tasks, follow-ups including getting-to-know tasks, approved proposals, and threaded tasks), and `dream` (isolated memory dream sessions). Omit to include all kinds.'
    )
})

const SessionQueryDto = SessionFilterQueryDto.extend({
  cursor: z.string().optional(),
  limit: z.coerce.number().int().positive().max(200).default(50),
  // merged-conversation-view.md §5.2: the grouped list is the DEFAULT response
  // shape; `view=flat` returns the raw session rows (the pre-grouped shape).
  view: z.enum(['grouped', 'flat']).default('grouped'),
  // §5.2 key-addressed member resolver: resolves one conversation's current
  // visible member sessions without paging the grouped list.
  conversationKey: z.string().min(1).max(512).optional(),
  // Live wait state (slack-approval-dm.md §7): the console bell asks for `awaiting_permission`.
  activityState: ActivityStateEnum.optional()
})

type SessionCursor = { activityMs: number; startedMs: number; id: string }
type SessionPageRow = Awaited<ReturnType<HttpDeps['repos']['session']['listPage']>>['sessions'][number]
type SessionFacetIndex = Awaited<ReturnType<HttpDeps['repos']['session']['listFacets']>>
type HookSessionRow = Pick<SessionPageRow, 'agentId' | 'platform' | 'channel' | 'triggeredBy' | 'hookKind'>
type HookSessionMetadata = {
  agentId: string | null
  kind: HookKind
  name: string
  repoId: bigint | null
}

/** The kind filter as a de-duplicated list, or undefined when it is unset. */
function requestedKinds(query: z.infer<typeof SessionFilterQueryDto>): SessionKind[] | undefined {
  const raw = query.kind
  if (raw === undefined) return undefined
  return [...new Set(Array.isArray(raw) ? raw : [raw])]
}

/** The agent filter as a de-duplicated list, whichever form it arrived in. One id
 *  scopes to that agent's sessions; several ask for the conversations all of them
 *  took part in (merged-conversation-view.md §5.1 grouping). */
function requestedAgentIds(query: z.infer<typeof SessionFilterQueryDto>): string[] {
  const raw = query.agentId
  if (raw === undefined) return []
  return [...new Set(Array.isArray(raw) ? raw : [raw])].filter((id) => id.length > 0)
}

const HOOK_TRIGGER_PREFIX = 'hook:'
const HookIdString = z.string().uuid()

/** The `triggeredBy` values one filter pick stands for: a member's sessions are filed under their user id, bare or named, on older rows their email, and the chat accounts they linked. */
async function triggeredByFilter(
  deps: HttpDeps,
  orgId: OrgId,
  value: string | undefined
): Promise<string[] | undefined> {
  if (!value) return undefined
  const member = (await deps.repos.user.listMembers(orgId)).find((m) => m.userId === value || m.email === value)
  if (!member) return [value]
  const linked = await makeSenderIdentityResolver(deps).sendersOf(orgId, member.userId)
  // Mail files a member's session under `user:` and their id (email-integration.md §5.3).
  const named = `${EMAIL_STARTED_OWNER_PREFIX}${member.userId}`
  return [...new Set([member.userId, named, ...(member.email ? [member.email] : []), ...linked])]
}

/** Which code-host hook definitions this request has to resolve, keyed by provider. A
 *  repository filter stays GitHub-only — the numeric repo id is GitHub's alone; otherwise
 *  each host's ids are read when the facet projection classifies everything, when that
 *  host is the requested integration, or when `hook` needs to exclude it. Iterating the
 *  shared provider list is what keeps this seam level with the facet projection: a host
 *  that can be emitted as a facet is resolved here too, so it can also be selected. */
async function codeHostHookFilters(
  deps: HttpDeps,
  orgId: OrgId,
  query: z.infer<typeof SessionFilterQueryDto>,
  classifyAll: boolean
): Promise<{
  codeHostHookIds: Partial<Record<CodeHostProvider, HookId[]>>
  repoHookIds?: HookId[]
  repoInstallation?: { hookIds: HookId[]; channel: string }
}> {
  if (query.githubRepoId) {
    const githubHooks = await deps.repos.hook.listForOrgKind(orgId, 'github')
    return {
      codeHostHookIds: { github: githubHooks.map((hook) => hook.id) },
      repoHookIds: githubHooks.filter((hook) => hook.repoId?.toString() === query.githubRepoId).map((hook) => hook.id),
      // An installation row has no repository of its own; its sessions carry the event's repository in their channel.
      repoInstallation: {
        hookIds: githubHooks.filter((hook) => hook.installationId != null).map((hook) => hook.id),
        channel: `github:${query.githubRepoId}`
      }
    }
  }
  const wanted = (provider: CodeHostProvider) =>
    classifyAll || query.integration === provider || query.integration === 'hook'
  const codeHostHookIds: Partial<Record<CodeHostProvider, HookId[]>> = {}
  await Promise.all(
    CODE_HOST_PROVIDERS.filter(wanted).map(async (provider) => {
      codeHostHookIds[provider] = await deps.repos.hook.listIdsForOrgKind(orgId, provider)
    })
  )
  return { codeHostHookIds }
}

function hookIdForSession(s: HookSessionRow): string | null {
  const triggerId = s.triggeredBy?.startsWith(HOOK_TRIGGER_PREFIX)
    ? s.triggeredBy.slice(HOOK_TRIGGER_PREFIX.length)
    : ''
  // Anchored hooks run on their delivery integration (for example Slack), so
  // `triggeredBy: hook:<id>` is authoritative. The channel fallback is only for
  // legacy headless hook sessions that predate that trigger identity.
  const id = triggerId || (s.platform === 'hook' ? s.channel : '') || ''
  return HookIdString.safeParse(id).success ? id : null
}

function agentDisplayName(agent: { name: string; displayName?: string | null }): string {
  return agent.displayName?.trim() || agent.name
}

function sessionRelation(
  s: {
    id: string
    agentId: string
    platform: string | null
    thread: string | null
    title: string | null
    taskParentSessionId?: string | null
  },
  agentNames: ReadonlyMap<string, string>
) {
  return {
    id: s.id,
    agentId: s.agentId,
    agentName: agentNames.get(s.agentId) ?? null,
    platform: s.platform ?? 'slack',
    title: s.title,
    // A threaded task runs in its own platform thread, so its owner, not its thread, is what makes it a task.
    subsession: isSubsessionCoordinate(s.thread) || !!s.taskParentSessionId
  }
}

/** A conversation is titled by one of its sessions, so it takes that session's title for this caller. */
function conversationTitle(
  c: { title?: string | null; sessions: readonly { id: string; title: string | null; meeting?: boolean }[] },
  shown: ReadonlyMap<string, { title: string | null }>
): string | null {
  const from = c.sessions.find((session) => session.meeting && session.title === c.title)
  return (from ? shown.get(from.id)?.title : c.title) ?? null
}

function hookMetadataForSession(metadata: Map<string, HookSessionMetadata>, session: HookSessionRow) {
  return metadata.get(hookIdForSession(session) ?? '')
}

async function hookMetadataForSessions(
  deps: HttpDeps,
  sessions: HookSessionRow[],
  orgId: OrgId
): Promise<Map<string, HookSessionMetadata>> {
  const ids = [...new Set(sessions.map(hookIdForSession).filter((id): id is string => Boolean(id)))]
  const metadata = new Map<string, HookSessionMetadata>()
  // The batch read is org-fenced (org-scoped-data-layer.md §3), so foreign ids
  // are simply absent — no post-filter needed.
  for (const hook of await deps.repos.hook.getMany(orgId, ids.map(HookId))) {
    metadata.set(hook.id, { agentId: hook.agentId, kind: hook.kind, name: hook.name, repoId: hook.repoId })
  }
  return metadata
}

function encodeSessionCursor(s: { id: string; startedAt: Date; lastActivityAt: Date }): string {
  return Buffer.from(
    JSON.stringify({
      activityMs: s.lastActivityAt.getTime(),
      startedMs: s.startedAt.getTime(),
      id: s.id
    } satisfies SessionCursor),
    'utf8'
  ).toString('base64url')
}

function decodeSessionCursor(raw: string): SessionCursor | null {
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as Partial<SessionCursor>
    if (
      typeof parsed.activityMs !== 'number' ||
      !Number.isFinite(parsed.activityMs) ||
      typeof parsed.startedMs !== 'number' ||
      !Number.isFinite(parsed.startedMs) ||
      typeof parsed.id !== 'string' ||
      parsed.id.length === 0
    ) {
      return null
    }
    return { activityMs: parsed.activityMs, startedMs: parsed.startedMs, id: parsed.id }
  } catch {
    return null
  }
}

/** A hook session's own source kind. The creation-time snapshot is authoritative — the
 *  definition it fired from may have been deleted since, and a session's history must not
 *  change when that happens. Only rows written before the snapshot existed read the live
 *  hook, and a hook that no longer resolves leaves them with no kind at all. */
function sessionHookKind(s: HookSessionRow, hook: HookSessionMetadata | undefined): HookKind | null {
  return s.hookKind ?? hook?.kind ?? null
}

/** A hook session's integration facet. EVERY code host is promoted out of the generic
 *  hook bucket so each gets a first-class entry the console can filter by; only the
 *  generic kind keeps the raw `hook` platform. The predicate is derived from the shared
 *  hook-kind vocabulary, so a new host is promoted here without a code change, and the
 *  value matches the client's own `sessionPlatform` classification. */
function sessionIntegration(s: HookSessionRow, hook: HookSessionMetadata | undefined): string {
  const platform = s.platform ?? 'slack'
  if (platform !== 'hook') return platform
  const kind = sessionHookKind(s, hook)
  return kind && isCodeHostHookKind(kind) ? kind : platform
}

/** Display name for a hook source with no name of its own; total, so a new code host cannot inherit "Webhook". */
const HOOK_KIND_LABEL: Record<HookKind, string> = {
  webhook: 'Webhook',
  github: 'GitHub',
  gitlab: 'GitLab',
  gitea: 'Gitea',
  'azure-devops': 'Azure DevOps'
}

/** A channel id is only unique within its platform, so the label cache keys on both.
 *  The space is safe: no platform conversation id we store contains one. */
function conversationNameKey(platform: string | null, channel: string): string {
  return `${platform ?? 'slack'} ${channel}`
}

/** A conversation's stable representative: the webchat primary's row when visible, else the earliest-started row — never activity order. */
async function conversationRepresentativeId(
  deps: HttpDeps,
  orgId: OrgId,
  key: ConversationKey,
  rows: ReadonlyArray<{ id: string; agentId: string; startedAt: Date }>
): Promise<string | undefined> {
  if (rows.length === 0) return undefined
  if (key.platform === 'webchat' && key.channel) {
    const roster = await deps.repos.webchatConversation.participants(orgId, key.channel)
    const primary = roster.find((participant) => participant.role === 'primary')
    const primaryRow = primary && rows.find((row) => row.agentId === primary.agentId)
    if (primaryRow) return primaryRow.id
  }
  return [...rows].sort((a, b) => a.startedAt.getTime() - b.startedAt.getTime() || a.id.localeCompare(b.id))[0]!.id
}

/** Names for rows the daemon never labeled: a chat conversation from the org's channel directory, an agent chat API conversation from its key. */
async function channelNamesForSessions(
  deps: HttpDeps,
  sessions: readonly (HookSessionRow & { channelName: string | null })[],
  orgId: OrgId
): Promise<Map<string, string>> {
  const wanted = new Map<string, ConversationCoordinate>()
  const webchat = new Set<string>()
  for (const s of sessions) {
    const platform = s.platform ?? 'slack'
    if (s.channelName || !s.channel) continue
    // A webchat session's `channel` is its conversation id; another session-identity platform's names no conversation.
    if (platform === 'webchat') webchat.add(s.channel)
    else if (!isSessionIdentityPlatform(platform))
      wanted.set(conversationNameKey(platform, s.channel), { platform, channelId: s.channel })
  }
  const names = new Map<string, string>()
  if (wanted.size > 0) {
    for (const row of await deps.repos.integrationChannel.namesForOrg(orgId, [...wanted.values()])) {
      names.set(conversationNameKey(row.platform, row.channelId), row.name)
    }
  }
  if (webchat.size > 0) {
    for (const [conversationId, name] of await deps.repos.webchatConversation.apiKeyNames(orgId, [...webchat])) {
      names.set(conversationNameKey('webchat', conversationId), name)
    }
  }
  return names
}

function sessionDisplayMetadata(
  s: HookSessionRow & { channelName: string | null; triggeredByName: string | null },
  hook: HookSessionMetadata | undefined,
  channelNames: ReadonlyMap<string, string>
) {
  // Hook kind remains valid after reassignment, but the current name only
  // describes historical rows while the hook still belongs to the same agent.
  const hookName = hook?.agentId === s.agentId ? hook.name : undefined
  // A row with neither a snapshot nor a resolvable hook has no kind to name, so it stays generic.
  const kind = sessionHookKind(s, hook)
  const sourceLabel = HOOK_KIND_LABEL[kind ?? 'webhook']
  return {
    channelName:
      s.platform === 'hook'
        ? (hookName ?? s.channelName ?? null)
        : (s.channelName ??
          (s.channel ? (channelNames.get(conversationNameKey(s.platform, s.channel)) ?? null) : null)),
    triggeredByName: s.triggeredBy?.startsWith(HOOK_TRIGGER_PREFIX)
      ? (hookName ?? s.triggeredByName ?? sourceLabel)
      : (s.triggeredByName ?? null)
  }
}

/** The console member behind a session's trigger, with their name for a row that has none. */
interface TriggerUser {
  userId: string
  name?: string
}

function sessionFacets(
  index: SessionFacetIndex,
  hookMetadata: Map<string, HookSessionMetadata>,
  agentNames: ReadonlyMap<string, string>,
  channelNames: ReadonlyMap<string, string>,
  triggerUsers: ReadonlyMap<string, TriggerUser>
) {
  const integrations = new Set<string>()
  const facetAgentNames: Record<string, string> = {}
  const channels = new Map<
    string,
    { value: string; platform: string; integration: string; name: string | null; triggeredByName: string | null }
  >()
  const triggers = new Map<
    string,
    {
      value: string
      integration: string
      name: string | null
      hookKind: HookKind | null
      githubRepoId: string | null
      userId?: string
    }
  >()

  const integrationRows = [...index.integrations].sort(
    (a, b) =>
      b.lastActivityAt.getTime() - a.lastActivityAt.getTime() ||
      b.startedAt.getTime() - a.startedAt.getTime() ||
      b.id.localeCompare(a.id)
  )
  for (const agentId of index.agents) {
    const name = agentNames.get(agentId)
    if (name) facetAgentNames[agentId] = name
  }
  for (const session of integrationRows) {
    const hook = hookMetadataForSession(hookMetadata, session)
    integrations.add(sessionIntegration(session, hook))
  }
  for (const session of index.channels) {
    const channel = session.channel!
    const hook = hookMetadataForSession(hookMetadata, session)
    const display = sessionDisplayMetadata(session, hook, channelNames)
    channels.set(channel, {
      value: channel,
      platform: session.platform ?? 'slack',
      integration: sessionIntegration(session, hook),
      name: display.channelName,
      triggeredByName: display.triggeredByName
    })
  }
  for (const session of index.triggers) {
    const triggeredBy = session.triggeredBy!
    const hook = hookMetadataForSession(hookMetadata, session)
    const display = sessionDisplayMetadata(session, hook, channelNames)
    const githubRepoId = hook?.kind === 'github' ? (hook.repoId?.toString() ?? null) : null
    const user = triggerUsers.get(session.id)
    triggers.set(triggeredBy, {
      value: triggeredBy,
      integration: sessionIntegration(session, hook),
      name: display.triggeredByName ?? user?.name ?? null,
      hookKind: sessionHookKind(session, hook),
      githubRepoId,
      ...(user ? { userId: user.userId } : {})
    })
  }

  return {
    agents: index.agents,
    agentNames: facetAgentNames,
    integrations: [...integrations],
    channels: [...channels.values()],
    triggers: [...triggers.values()]
  }
}

type ScheduleAudience = 'everyone' | 'selected' | 'owners'

/** The setting of each `schedule` row's schedule now, keyed by schedule id (session-visibility.md §4.6). */
async function scheduleSettingsOf(
  deps: HttpDeps,
  rows: readonly { visibility: string; cronId: string | null }[],
  orgId: OrgId
): Promise<Map<string, CronRecord['visibility']>> {
  const ids = [...new Set(rows.flatMap((row) => (row.visibility === 'schedule' && row.cronId ? [row.cronId] : [])))]
  if (ids.length === 0) return new Map()
  return new Map((await deps.repos.cron.getMany(orgId, ids)).map((cron) => [cron.id as string, cron.visibility]))
}

/** Who a `schedule` row's schedule shows it to; a row with no schedule left is organization owners'. */
function scheduleAudienceOf(
  s: { visibility: string; cronId: string | null },
  settings: ReadonlyMap<string, CronRecord['visibility']>
): { scheduleAudience?: ScheduleAudience } {
  if (s.visibility !== 'schedule') return {}
  const setting = s.cronId ? settings.get(s.cronId) : undefined
  return { scheduleAudience: setting === 'org' ? 'everyone' : setting === 'restricted' ? 'selected' : 'owners' }
}

function sessionDto(
  s: SessionPageRow,
  hookMetadata: Map<string, HookSessionMetadata>,
  agentNames: ReadonlyMap<string, string>,
  channelNames: ReadonlyMap<string, string>,
  triggerUsers: ReadonlyMap<string, TriggerUser>,
  schedules: ReadonlyMap<string, CronRecord['visibility']>,
  unread?: ReadonlySet<string>,
  pullRequests?: ReadonlySet<string>
) {
  const hook = hookMetadataForSession(hookMetadata, s)
  const display = sessionDisplayMetadata(s, hook, channelNames)
  const triggerUser = triggerUsers.get(s.id)
  return {
    sessionId: s.id,
    sessionKey: {
      platform: s.platform ?? 'slack',
      channel: s.channel ?? '',
      ...(s.thread !== null ? { thread: s.thread } : {})
    },
    agentId: s.agentId,
    agentName: agentNames.get(s.agentId) ?? null,
    title: s.title ?? null,
    status: s.status ?? null,
    lastActivityAt: s.lastActivityAt.toISOString(),
    usage: s.usage ?? null,
    triggeredBy: s.triggeredBy ?? null,
    hookKind: sessionHookKind(s, hook),
    channelName: display.channelName,
    triggeredByName: display.triggeredByName ?? triggerUser?.name ?? null,
    ...(triggerUser ? { triggeredByUserId: triggerUser.userId } : {}),
    threadUrl: s.threadUrl ?? null,
    runtime: s.runtime ?? null,
    model: s.model ?? null,
    effort: s.effort ?? null,
    fastMode: s.fastMode ?? null,
    permissionMode: s.permissionMode ?? null,
    outputMode: s.outputMode ?? null,
    daemonId: s.daemonId ?? null,
    contentSetId: s.contentSetId ?? null,
    workspaceIsolation: s.workspaceIsolation ?? null,
    visibility: s.visibility,
    ...scheduleAudienceOf(s, schedules),
    externalProvider: s.externalProvider,
    externalResolution: s.externalResolution,
    contentPurgedAt: s.contentPurgedAt ? s.contentPurgedAt.toISOString() : null,
    activityState: s.activityState,
    ...(s.meeting ? { meeting: true as const } : {}),
    ...(unread?.has(s.id) ? { unread: true } : {}),
    ...(pullRequests ? { pullRequestLinked: pullRequests.has(s.id) } : {})
  }
}

function feishuRegionForSession(
  session: { externalProvider: string | null; externalScopeId: string | null },
  scopes: readonly { id: string; provider: string; realmKey: string }[]
): 'feishu' | 'lark' | null {
  if (session.externalProvider !== 'feishu' || !session.externalScopeId) return null
  const scope = scopes.find((candidate) => candidate.id === session.externalScopeId && candidate.provider === 'feishu')
  const region = scope?.realmKey.split(':', 1)[0]
  return region === 'feishu' || region === 'lark' ? region : null
}

const TranscriptPageQuery = z.object({
  cursor: z.string().optional(),
  after: z
    .string()
    .regex(/^\d+$/)
    .refine((value) => Number.isSafeInteger(Number(value)))
    .optional(),
  limit: z.coerce.number().int().positive().max(200).optional()
})
const cursorOrAfter = ({ cursor, after }: { cursor?: string; after?: string }) =>
  cursor === undefined || after === undefined

const SessionHistoryQueryDto = TranscriptPageQuery.extend({
  // webchat-threads.md §8: a coordinator page's main timeline, with its thread footers.
  view: z.enum(['roots']).optional()
}).refine(cursorOrAfter, { message: 'cursor and after are mutually exclusive' })

const SessionThreadQueryDto = TranscriptPageQuery.refine(cursorOrAfter, {
  message: 'cursor and after are mutually exclusive'
})
const SessionThreadParams = z.object({ id: z.string(), rootId: z.string().min(1).max(200) })

// HookRun.reviewEvent -> the panel's review vocabulary. An unrecognized event maps to nothing rather than to a guess.
function agentReviewOf(event: string | null): 'approved' | 'changes_requested' | 'commented' | null {
  if (event === 'APPROVE') return 'approved'
  if (event === 'REQUEST_CHANGES') return 'changes_requested'
  if (event === 'COMMENT') return 'commented'
  return null
}

/** What the EDGE said about its watcher, or null when nobody could be asked (no live daemon, or one
 *  too old to serve the frame) — which the panel draws differently from a confident "not armed". */
export interface AutoMergeOverlay {
  /** Whether an arm from the session being read names that session, so its watcher is placed by it. */
  sessionPlaced: boolean
  armed: boolean
  placement?: 'sandbox' | 'daemon'
  waitingOn?: string
  lastError?: string
}

// Service view -> HTTP body, 1:1 plus the caller's write capability and the edge's watcher state;
// degradation judgements are the service's.
function toSessionPullRequestDto(
  view: PullRequestView,
  canArmAutoMerge: boolean,
  canMerge: boolean,
  autoMerge: AutoMergeOverlay | null,
  // How this PR was found. Defaulted to the run, which is the only source that existed before §12.6.
  link: {
    linkedBy: 'run' | 'head-branch'
    linkBranch: string | null
    linkScope: 'session' | 'shared' | null
    linkAmbiguous: boolean
  } = {
    linkedBy: 'run',
    linkBranch: null,
    linkScope: null,
    linkAmbiguous: false
  }
): SessionPullRequestDtoT {
  return {
    ...link,
    provider: 'github',
    headOid: view.headOid,
    canArmAutoMerge,
    canMerge,
    autoMergeArmed: autoMerge ? autoMerge.armed : null,
    autoMergePlacement: autoMerge?.placement ?? null,
    autoMergeWaitingOn: autoMerge?.waitingOn ?? null,
    autoMergeError: autoMerge?.lastError ?? null,
    autoMergeSessionPlaced: autoMerge?.sessionPlaced ?? false,
    repoFullName: view.repoFullName,
    pullNumber: view.pullNumber,
    title: view.title,
    body: view.body,
    state: view.state,
    isDraft: view.isDraft,
    url: view.url,
    headRef: view.headRef,
    baseRef: view.baseRef,
    additions: view.additions,
    deletions: view.deletions,
    reviewDecision: view.reviewDecision,
    checks: view.checks,
    checksTruncated: view.checksTruncated,
    reviews: view.reviews,
    threads: view.threads,
    unresolvedCount: view.unresolvedCount,
    threadsTruncated: view.threadsTruncated,
    degraded: view.degraded,
    degradedReason: view.degradedReason,
    agentReview: view.agentReview
  }
}

export function sessionRoutes(deps: HttpDeps) {
  return async function sessionRoutesPlugin(app: FastifyInstance): Promise<void> {
    const r = app.withTypeProvider<ZodTypeProvider>()

    // Session reads are authorized by the Session audience, independently from
    // the owning Agent's Team visibility. Passing this gate grants transcript
    // access only; Agent configuration and workspace routes keep their own Agent
    // resource gate. The repo arm and this in-app check must stay two spellings
    // of one rule — both come from `canViewSession`, fed the SAME identity set:
    // console identity plus provider-plugin contributions.
    const sessionAccess = makeSessionAccessResolver(deps)
    const senderIdentity = makeSenderIdentityResolver(deps)
    // Every sender a page names: its rows' and its thread footers' authors.
    const pageSenders = (messages: readonly { sender: string }[], threads: readonly ThreadSummaryView[]): string[] => [
      ...messages.map((m) => m.sender),
      ...threads.flatMap((t) => [...t.participants.map((p) => p.sender), ...(t.lastReply ? [t.lastReply.sender] : [])])
    ]
    // The console member behind each session's trigger, by session id: one lookup per platform among the rows.
    const triggerUsersOf = async (
      req: FastifyRequest,
      rows: readonly {
        id: string
        platform: string | null
        triggeredBy: string | null
        triggeredByName: string | null
        startedByOwner?: string
      }[]
    ): Promise<Map<string, TriggerUser>> => {
      const byPlatform = new Map<string, string[]>()
      for (const row of rows) {
        if (!row.platform || !row.triggeredBy) continue
        byPlatform.set(row.platform, [...(byPlatform.get(row.platform) ?? []), row.triggeredBy])
      }
      const who = new Map(
        await Promise.all(
          [...byPlatform].map(
            async ([platform, senders]) => [platform, await senderIdentity.resolve(req, platform, senders)] as const
          )
        )
      )
      const users = new Map<string, TriggerUser>()
      const unnamed = new Set<string>()
      const owners = new Set<string>()
      for (const row of rows) {
        const sender = row.platform && row.triggeredBy ? who.get(row.platform)?.get(row.triggeredBy) : undefined
        const userId = row.startedByOwner ?? sender?.userId
        if (!userId) continue
        if (row.startedByOwner) owners.add(userId)
        users.set(row.id, { userId })
        if (!row.triggeredByName) unnamed.add(userId)
      }
      // A name that cannot be read leaves its rows unnamed and fails nothing.
      const members = await Promise.all(
        [...unnamed].map(async (userId) => {
          const member = await deps.repos.user.activeMember(orgOf(req), userId).catch(() => null)
          // A console chat keeps the name of a member who has left, so a console join does too.
          return member ?? (owners.has(userId) ? await deps.repos.user.getProfile(userId).catch(() => null) : null)
        })
      )
      const names = new Map(members.flatMap((m) => (m ? [[m.userId, m.displayName ?? m.email] as const] : [])))
      for (const user of users.values()) {
        const name = names.get(user.userId)
        if (name) user.name = name
      }
      return users
    }
    const threadWithIdentity = (t: ThreadSummaryView, who: ReadonlyMap<string, SenderIdentity>) => ({
      ...t,
      participants: t.participants.map((p) => withSenderIdentity(p, who)),
      ...(t.lastReply ? { lastReply: withSenderIdentity(t.lastReply, who) } : {})
    })
    const viewerForQuery = async (req: FastifyRequest, query: Parameters<typeof sessionAccess.forQuery>[1]) => {
      const access = await sessionAccess.forQuery(req, query)
      return {
        access,
        viewer: {
          userId: ctxOf(req).userId,
          role: ctxOf(req).role,
          identitySet: [...access.identitySet],
          externalAccess: access.externalAccess
        }
      }
    }

    // Only webchat is read here; a channel session is read on its own platform, so it never counts as unread.
    const unreadOf = (req: FastifyRequest, sessions: readonly { id: string; platform: string | null }[]) =>
      deps.repos.session.unreadAmong(
        ctxOf(req).userId,
        sessions.filter((session) => session.platform === 'webchat').map((session) => session.id)
      )
    // The cheap "has a pull request" hint (mobile-pr-panel.md §5.5): nothing to link without a GitHub App.
    const pullRequestsOf = (req: FastifyRequest, sessions: readonly { id: string }[]) =>
      deps.pullRequestView
        ? deps.repos.session.pullRequestLinkedAmong(
            orgOf(req),
            sessions.map((session) => session.id)
          )
        : Promise.resolve(new Set<string>())
    const getOrgViewableSession = async (req: FastifyRequest, sessionId: string) => {
      const session = await deps.repos.session.get(orgOf(req), SessionId(sessionId))
      if (!session) return null
      const access = await sessionAccess.forSessions(req, [session])
      if (!canViewSession(session, ctxOf(req), access.identitySet, access.externalAccess, access)) return null
      return { session, access }
    }

    // assistant-mode.md §5.6: the lineage that recognises an agent's own background work, read only on its coordinate.
    const subsessionFacts = async (
      req: FastifyRequest,
      session: SessionMetaRecord
    ): Promise<{ subsession?: SubsessionFacts; webchatCoordinatorTaskOf?: string | null }> => {
      const onSubsession = isSubsessionCoordinate(session.thread)
      const owningId = session.taskParentSessionId ?? (onSubsession ? session.parentSessionId : null)
      if (!owningId)
        return onSubsession
          ? { subsession: { parentSessionId: null, parentAgentId: null, agentId: session.agentId } }
          : {}
      const owning = await deps.repos.session.get(orgOf(req), SessionId(owningId))
      // auto-session-mode.md §10: a webchat coordinator's task is its owner's to change, like the coordinator itself.
      const webchatCoordinatorTaskOf =
        owning?.platform === 'webchat' && isCoordinatorCoordinate(owning.thread) ? owning.id : null
      if (!onSubsession) return { webchatCoordinatorTaskOf }
      const parent =
        session.parentSessionId === owningId
          ? owning
          : session.parentSessionId
            ? await deps.repos.session.get(orgOf(req), SessionId(session.parentSessionId))
            : null
      return {
        subsession: {
          parentSessionId: session.parentSessionId,
          parentAgentId: parent?.agentId ?? null,
          agentId: session.agentId
        },
        webchatCoordinatorTaskOf
      }
    }

    // Daemon-local session content, read through a daemon that can still serve it. The recorded
    // daemon owns it, but a pool member is replaceable: retiring one deletes its row and nulls the
    // session's `daemonId`, while every peer on the store it wrote to reads the same rows. So:
    // recorded daemon first, then the members of THIS session's `contentSetId` — nobody at all
    // when that store was private, which is how a move keeps answering 503 rather than serving a
    // false empty page from a machine that never held the session.
    type ContentRead<T> = { ok: true; value: T } | { ok: false; reason: 'unplaced' | 'offline' }
    const readSessionContent = async <T>(
      req: FastifyRequest,
      session: { daemonId: string | null; contentSetId: string | null; contentStoreId: string | null },
      read: (daemonId: string) => Promise<T>
    ): Promise<ContentRead<T>> => {
      const readers = sessionContentReaders({
        recordedDaemonId: session.daemonId,
        sharedStoreMembers: await deps.repos.memberSet.sharedStoreMemberIdsOf(session)
      })
      if (readers.length === 0) return { ok: false, reason: session.daemonId ? 'offline' : 'unplaced' }
      // EVERY failure moves to the next holder of the same store, not just an unreachable socket:
      // during a rollout the readers span two images, and one that answers an error is no more
      // authoritative about rows its peers hold than one whose socket died. A read that no holder
      // answered still fails LOUD on the last real error — only an unreachable set is a 503 —
      // so a bug that breaks the read everywhere is never dressed up as unavailability.
      let failure: unknown
      for (const daemonId of readers) {
        try {
          return { ok: true, value: await read(daemonId) }
        } catch (err) {
          if (!(err instanceof NoConnection) && !(err instanceof ConnectionClosed)) {
            failure = err
            req.log.warn({ err, daemonId }, 'session content read failed on a holder of the store; trying the next one')
          }
        }
      }
      if (failure !== undefined) throw failure
      return { ok: false, reason: 'offline' }
    }

    // The two 503s the content proxies answer with when nothing served the read.
    const contentUnavailable = (reason: 'unplaced' | 'offline') => ({
      error: 'Service Unavailable',
      statusCode: 503 as const,
      message: reason === 'unplaced' ? 'session has no recorded daemon' : 'owning daemon is offline'
    })

    // Version skew: an older daemon drops an unknown REQ, or ignores a field it predates, so the frame is never sent to it.
    const requireDaemonFeature = async (req: FastifyRequest, daemonId: string, feature: string, message: string) => {
      const daemon = await deps.registry.getAvailable(orgOf(req), DaemonId(daemonId))
      if (!daemon?.capabilities.features.includes(feature)) throw new DaemonFeatureMissing(message)
    }
    const featureMissing = (err: DaemonFeatureMissing) => ({
      error: 'Conflict',
      statusCode: 409 as const,
      message: err.message,
      code: 'DAEMON_FEATURE_MISSING'
    })
    const threadReadsMissing = "this agent's daemon does not serve thread reads"

    // webchat-threads.md §7.1: each held task's session the CP has a row for, and whether the caller may view it (of the session's own agent only).
    const threadTaskAccess = async (
      req: FastifyRequest,
      agentId: string,
      summaries: readonly SessionThreadSummary[]
    ): Promise<ThreadTaskAccess> => {
      const ids = threadTaskSessionIds(summaries)
      if (ids.length === 0) return new Map()
      const rows = (await Promise.all(ids.map((id) => deps.repos.session.get(orgOf(req), SessionId(id))))).filter(
        (row): row is SessionMetaRecord => row !== null
      )
      const ofAgent = rows.filter((row) => row.agentId === agentId)
      const access = await sessionAccess.forSessions(req, ofAgent)
      return new Map(
        rows.map((row) => [
          String(row.id),
          row.agentId === agentId && canViewSession(row, ctxOf(req), access.identitySet, access.externalAccess, access)
        ])
      )
    }

    const accessProviders = {
      slack: 'Slack',
      github: 'GitHub',
      gitlab: 'GitLab',
      feishu: 'Feishu/Lark',
      telegram: 'Telegram',
      discord: 'Discord',
      googlechat: 'Google Chat',
      msteams: 'Microsoft Teams',
      mattermost: 'Mattermost'
    } as const
    type ExternalAccessProvider = keyof typeof accessProviders
    const externalAccessAvailable = (provider: ExternalAccessProvider) =>
      deps.sessionAccessPlugins?.find((plugin) => plugin.provider === provider)?.available === true

    const externalAccessDto = async (orgId: OrgId, provider: ExternalAccessProvider, includeDiagnostics: boolean) => {
      const [policy, hiddenSessions] = await Promise.all([
        deps.repos.session.getExternalAccessPolicy(orgId, provider),
        includeDiagnostics ? deps.repos.session.countExternalUnresolved(orgId, provider) : Promise.resolve(undefined)
      ])
      return {
        provider,
        available: externalAccessAvailable(provider),
        enabled: policy?.state !== undefined && policy.state !== 'disabled',
        state: policy?.state ?? ('disabled' as const),
        currentRevision: (policy?.currentRev ?? 0n).toString(),
        readFenceRevision: policy?.readFenceRev?.toString() ?? null,
        ...(hiddenSessions !== undefined ? { hiddenSessions } : {})
      }
    }

    const registerExternalAccessRoutes = (provider: ExternalAccessProvider) => {
      const label = accessProviders[provider]
      const operationLabel = label.replace(/[^A-Za-z]/g, '')
      r.get(
        `/session-access/${provider}`,
        {
          schema: {
            tags: [Tag.Sessions],
            summary: `Get ${label} session access sync`,
            description: `Check whether ${label} sessions use the provider's current audience for console access. Returns sync availability, policy state, and revision information.`,
            operationId: `get${operationLabel}SessionAccess`,
            response: { 200: SessionExternalAccessDto }
          }
        },
        async (req) => externalAccessDto(orgOf(req), provider, ctxOf(req).role === 'owner')
      )

      r.put(
        `/session-access/${provider}`,
        {
          schema: {
            tags: [Tag.Sessions],
            summary: `Set ${label} session access sync`,
            description: `Owner-only setting. When enabled, ${label} sessions follow the provider's current audience; unresolved history remains hidden.`,
            operationId: `set${operationLabel}SessionAccess`,
            body: SetSessionExternalAccessBody,
            response: { 200: SessionExternalAccessDto, 403: ErrorDto, 409: ErrorDto }
          }
        },
        async (req, reply) => {
          if (denyNonOwner(req, reply)) return
          if (req.body.enabled && !externalAccessAvailable(provider)) {
            return reply.code(409).send({
              error: 'Conflict',
              statusCode: 409,
              message: `${label} session access requires OIDC and linked-identity configuration`
            })
          }
          const result = await deps.repos.session.setExternalAccessEnabled(orgOf(req), provider, req.body.enabled)
          if (result.affected.length > 0) void deps.visibilityPush?.notifySessions(result.affected)
          // Who may act in chat follows the sync, so the platform's integrations are re-pushed with it.
          void convergeOrgPlatform(deps, orgOf(req), provider, req.log).catch(() => {})
          return {
            provider,
            available: externalAccessAvailable(provider),
            enabled: result.policy.state !== 'disabled',
            state: result.policy.state,
            currentRevision: result.policy.currentRev.toString(),
            readFenceRevision: result.policy.readFenceRev?.toString() ?? null,
            hiddenSessions: result.hiddenSessions
          }
        }
      )
    }

    for (const provider of Object.keys(accessProviders) as ExternalAccessProvider[])
      registerExternalAccessRoutes(provider)

    r.get(
      '/sessions/facets',
      {
        schema: {
          tags: [Tag.Sessions],
          summary: 'List session filter facets',
          description:
            'Lists each distinct session filter facet after applying every other active filter visible to the caller. `kind` narrows every facet to those kinds of session, as it does on `listSessions`.',
          operationId: 'listSessionFacets',
          querystring: SessionFilterQueryDto,
          response: { 200: SessionFacetsDto }
        }
      },
      async (req) => {
        const orgAgents = await deps.repos.agent.list(orgOf(req))
        const orgAgentIds = orgAgents.map((agent) => agent.id)
        const agentNames = new Map(orgAgents.map((agent) => [agent.id, agentDisplayName(agent)]))
        const requested = requestedAgentIds(req.query)
        if (requested.some((id) => !new Set<string>(orgAgentIds).has(id))) {
          return { agents: [], agentNames: {}, integrations: [], channels: [], triggers: [] }
        }
        const { codeHostHookIds, repoHookIds, repoInstallation } = await codeHostHookFilters(
          deps,
          orgOf(req),
          req.query,
          true
        )
        // `mine` reads the caller's own sessions and those shared with them, but no meeting's: the home's My chats.
        const mine = req.query.mine === 'true'
        const kinds = requestedKinds(req.query)
        const triggeredBy = await triggeredByFilter(deps, orgOf(req), mine ? ctxOf(req).userId : req.query.triggeredBy)
        // A multi-agent request narrows to the qualifying CONVERSATIONS and then
        // reads facets off every member row the caller can see, rather than only
        // the selected agents' rows: a facet answers "what else can I narrow by",
        // and a conversation's channel is the same whichever member you read.
        const query = {
          agentIds: orgAgentIds,
          ...(requested.length === 1 ? { agentId: AgentId(requested[0]!) } : {}),
          ...(requested.length > 1 ? { conversationAgentIds: requested.map(AgentId) } : {}),
          ...(req.query.platform ? { platform: req.query.platform } : {}),
          ...(req.query.integration ? { integration: req.query.integration } : {}),
          ...(req.query.channel ? { channel: req.query.channel } : {}),
          ...(triggeredBy ? { triggeredBy } : {}),
          ...(mine ? { orSharedWith: ctxOf(req).userId, withoutMeetings: true as const } : {}),
          ...(kinds ? { kinds } : {}),
          codeHostHookIds,
          ...(repoHookIds ? { hookTriggerIds: repoHookIds } : {}),
          ...(repoInstallation ? { hookTriggerInstallationChannel: repoInstallation } : {})
        }
        // Each facet drops its own active filter, so its external-audience
        // snapshot must span the same org-agent superset.
        const { viewer } = await viewerForQuery(req, { agentIds: orgAgentIds.map(AgentId) })
        const index = await deps.repos.session.listFacets({ ...query, viewer })
        const metadataRows = [...index.integrations, ...index.channels, ...index.triggers]
        const [hookMetadata, channelNames, triggerUsers] = await Promise.all([
          hookMetadataForSessions(deps, metadataRows, orgOf(req)),
          channelNamesForSessions(deps, metadataRows, orgOf(req)),
          triggerUsersOf(req, index.triggers)
        ])
        return sessionFacets(index, hookMetadata, agentNames, channelNames, triggerUsers)
      }
    )

    r.get(
      '/sessions',
      {
        schema: {
          tags: [Tag.Sessions],
          summary: 'List sessions',
          description:
            'Lists CP-stored session metadata synced by daemon event/session snapshots; transcript bodies remain ' +
            'daemon-local. Returns one row per CONVERSATION by default (merged-conversation-view.md §5.2) — sessions ' +
            'sharing a thread group into `conversations`, each carrying its current member sessions. `view=flat` ' +
            'returns the raw `sessions` rows (the pre-grouped shape); `conversationKey` resolves one conversation’s ' +
            'members directly. `kind` (repeatable: `conversation`, `task`, `dream`) keeps only those kinds of session in ' +
            'the page and its total.',
          operationId: 'listSessions',
          querystring: SessionQueryDto,
          response: { 200: SessionListPageDto, 400: ErrorDto }
        }
      },
      async (req, reply) => {
        const grouped = req.query.view !== 'flat'
        const cursor = req.query.cursor ? decodeSessionCursor(req.query.cursor) : undefined
        if (req.query.cursor && !cursor) {
          return reply.code(400).send({ error: 'Bad Request', statusCode: 400, message: 'invalid session cursor' })
        }
        const conversationKey = req.query.conversationKey ? decodeConversationKey(req.query.conversationKey) : undefined
        if (req.query.conversationKey && (!conversationKey || conversationKey.channel === null)) {
          return reply.code(400).send({ error: 'Bad Request', statusCode: 400, message: 'invalid conversation key' })
        }

        // Agent Team visibility does not narrow Session reads. Agent names are a
        // session-scoped display projection only; the Agent endpoints remain
        // resource-gated, so a hidden owner still has no Agent/Workspace link.
        const orgAgents = await deps.repos.agent.list(orgOf(req))
        const orgAgentIds = orgAgents.map((agent) => agent.id)
        const orgAgentIdSet = new Set<string>(orgAgentIds)
        const agentNames = new Map(orgAgents.map((agent) => [agent.id, agentDisplayName(agent)]))
        // Every requested id must still name an Agent in this org. Unknown and
        // cross-org ids make the whole answer empty rather than being dropped.
        const requested = requestedAgentIds(req.query)
        const selectedAgentIds =
          requested.length > 0
            ? requested.every((id) => orgAgentIdSet.has(id))
              ? requested.map(AgentId)
              : []
            : orgAgentIds
        // Org-level session facts, bare booleans (first page only). Computed over the
        // FULL org — including sessions the caller can't see — which is safe precisely
        // because it is a bare boolean; the getting-started conversation step derives
        // from it so a collaborator in an active org isn't asked to run a redundant chat.
        const orgFacts =
          cursor || conversationKey
            ? {}
            : {
                orgHasSessions: await deps.repos.session.orgHasAny(orgOf(req)),
                orgHasOwnDaemonReply: await deps.repos.session.orgHasOwnDaemonReply(orgOf(req))
              }
        if (selectedAgentIds.length === 0) {
          return {
            ...(grouped || conversationKey ? { conversations: [] } : { sessions: [] }),
            total: cursor ? null : 0,
            nextCursor: null,
            ...orgFacts
          }
        }

        // Each code host is a semantic subtype of hook sessions. Resolve definitions
        // only when integration classification or a repository-wide trigger filter needs them.
        const { codeHostHookIds, repoHookIds, repoInstallation } = await codeHostHookFilters(
          deps,
          orgOf(req),
          req.query,
          false
        )
        // `mine` reads the caller's own sessions and those shared with them, but no meeting's: the home's My chats.
        const mine = req.query.mine === 'true'
        const kinds = requestedKinds(req.query)
        const triggeredBy = await triggeredByFilter(deps, orgOf(req), mine ? ctxOf(req).userId : req.query.triggeredBy)
        // Two or more selected agents ask for the threads they SHARE. The rows stay
        // scoped to those agents (`agentIds`), so `?agentId=a` keeps returning
        // exactly what it always did. Every branch below reads this one binding —
        // a path that took `agentIds` alone would silently answer the wider
        // "either agent" question under the same query string.
        const conversationAgentIds = requested.length > 1 ? selectedAgentIds : undefined
        // Membership is read over everything the caller may see, so a grouped row
        // still names the participants an agent filter kept out of its `sessions`.
        // It reaches the query before the viewer is resolved, because the scopes
        // that authorize those extra members have to be resolved with it.
        const memberAgentIds = requested.length > 0 ? orgAgentIds : undefined
        const query = {
          agentIds: selectedAgentIds,
          ...(conversationAgentIds ? { conversationAgentIds } : {}),
          ...(memberAgentIds ? { memberAgentIds } : {}),
          ...(req.query.platform ? { platform: req.query.platform } : {}),
          ...(req.query.integration ? { integration: req.query.integration } : {}),
          ...(req.query.channel ? { channel: req.query.channel } : {}),
          ...(triggeredBy ? { triggeredBy } : {}),
          ...(mine ? { orSharedWith: ctxOf(req).userId, withoutMeetings: true as const } : {}),
          ...(req.query.activityState ? { activityState: req.query.activityState } : {}),
          ...(kinds ? { kinds } : {}),
          ...(Object.keys(codeHostHookIds).length > 0 ? { codeHostHookIds } : {}),
          ...(repoHookIds ? { hookTriggerIds: repoHookIds } : {}),
          ...(repoInstallation ? { hookTriggerInstallationChannel: repoInstallation } : {}),
          ...(cursor ? { cursor } : {}),
          limit: req.query.limit,
          includeTotal: !cursor
        }
        const { viewer, access } = await viewerForQuery(req, query)

        // §5.2 key-addressed resolver: a bounded metadata-only member lookup for
        // a direct conversation load — the paginated list is not a key lookup.
        if (conversationKey) {
          // Resolved over the MEMBERSHIP agents and split here, so the key form
          // reports the same membership the grouped page does — the two must not
          // disagree about who took part just because one of them was addressed
          // by key. The participant arm still rides along: addressing a
          // conversation by key must not widen the same repeated `agentId` into an
          // `IN` filter, or a key that holds A but not B would answer with A's
          // members when the caller asked for a conversation the two of them share.
          const members = await deps.repos.session.listConversationMembers(
            { agentIds: memberAgentIds ?? selectedAgentIds, conversationAgentIds, viewer },
            conversationKey
          )
          const selected = new Set<string>(selectedAgentIds)
          const rows = await withMeetingTitles(
            deps,
            req,
            members.filter((session) => selected.has(session.agentId))
          )
          const [hookMetadata, channelNames, representativeSessionId, triggerUsers, schedules, pullRequests] =
            await Promise.all([
              hookMetadataForSessions(deps, rows, orgOf(req)),
              channelNamesForSessions(deps, rows, orgOf(req)),
              conversationRepresentativeId(deps, orgOf(req), conversationKey, rows),
              triggerUsersOf(req, rows),
              scheduleSettingsOf(deps, rows, orgOf(req)),
              pullRequestsOf(req, rows)
            ])
          return {
            conversations:
              rows.length > 0
                ? [
                    {
                      key: encodeConversationKey(conversationKey),
                      platform: conversationKey.platform,
                      channel: conversationKey.channel,
                      thread: conversationKey.thread,
                      sessions: rows.map((session) =>
                        sessionDto(
                          session,
                          hookMetadata,
                          agentNames,
                          channelNames,
                          triggerUsers,
                          schedules,
                          undefined,
                          pullRequests
                        )
                      ),
                      memberSessionIds: members.map((session) => session.id),
                      ...(representativeSessionId ? { representativeSessionId } : {})
                    }
                  ]
                : [],
            total: rows.length > 0 ? 1 : 0,
            nextCursor: null,
            accessSyncDegraded: access.degraded,
            accessIssues: access.accessIssues
          }
        }

        if (!grouped) {
          const page = await deps.repos.session.listPage({ ...query, viewer })
          const listed = await withMeetingTitles(deps, req, page.sessions)
          const [hookMetadata, channelNames, triggerUsers, unread, schedules, pullRequests] = await Promise.all([
            hookMetadataForSessions(deps, page.sessions, orgOf(req)),
            channelNamesForSessions(deps, page.sessions, orgOf(req)),
            triggerUsersOf(req, page.sessions),
            unreadOf(req, page.sessions),
            scheduleSettingsOf(deps, page.sessions, orgOf(req)),
            pullRequestsOf(req, page.sessions)
          ])
          const nextCursor = page.hasMore ? encodeSessionCursor(page.sessions[page.sessions.length - 1]!) : null
          return {
            sessions: listed.map((session) =>
              sessionDto(session, hookMetadata, agentNames, channelNames, triggerUsers, schedules, unread, pullRequests)
            ),
            total: page.total,
            nextCursor,
            accessSyncDegraded: access.degraded,
            accessIssues: access.accessIssues,
            ...orgFacts
          }
        }

        const page = await deps.repos.session.listConversationPage({ ...query, viewer })
        const allRows = await withMeetingTitles(
          deps,
          req,
          page.conversations.flatMap((c) => c.sessions)
        )
        const rowById = new Map(allRows.map((row) => [row.id, row]))
        const [hookMetadata, channelNames, triggerUsers, unread, schedules, pullRequests] = await Promise.all([
          hookMetadataForSessions(deps, allRows, orgOf(req)),
          channelNamesForSessions(deps, allRows, orgOf(req)),
          triggerUsersOf(req, allRows),
          unreadOf(req, allRows),
          scheduleSettingsOf(deps, allRows, orgOf(req)),
          pullRequestsOf(req, allRows)
        ])
        // The grouped cursor is the last conversation's REPRESENTATIVE row —
        // emit-at-max makes resumption stateless (§5.2).
        const lastRep = page.conversations[page.conversations.length - 1]?.sessions[0]
        const nextCursor = page.hasMore && lastRep ? encodeSessionCursor(lastRep) : null
        return {
          conversations: page.conversations.map((c) => ({
            key: encodeConversationKey(c.key),
            platform: c.key.platform,
            channel: c.key.channel,
            thread: c.key.thread,
            sessions: c.sessions.map((session) =>
              sessionDto(
                rowById.get(session.id)!,
                hookMetadata,
                agentNames,
                channelNames,
                triggerUsers,
                schedules,
                unread,
                pullRequests
              )
            ),
            memberSessionIds: c.memberSessionIds,
            ...(c.title !== undefined ? { title: conversationTitle(c, rowById) } : {})
          })),
          total: page.total,
          nextCursor,
          accessSyncDegraded: access.degraded,
          accessIssues: access.accessIssues,
          ...orgFacts
        }
      }
    )

    r.put(
      '/sessions/read-state',
      {
        schema: {
          tags: [Tag.Sessions],
          summary: 'Mark sessions read',
          description:
            'Records that the caller has these sessions open now: each one’s activity up to this moment is read for them, on every device, and a later reply by a webchat session’s agent lists it with `unread: true` (a daemon that does not report replies: any later activity). Send the member sessions of the conversation on screen, again whenever it shows new activity and once more on leaving it. The mark never moves back, and ids the caller cannot view are skipped. Stores ids and a timestamp only.',
          operationId: 'markSessionsRead',
          body: MarkSessionsReadBody,
          response: { 204: z.null() }
        }
      },
      async (req, reply) => {
        const rows = await Promise.all(
          [...new Set(req.body.sessionIds)].map((id) => deps.repos.session.get(orgOf(req), SessionId(id)))
        )
        const sessions = rows.filter((row) => row !== null)
        const access = await sessionAccess.forSessions(req, sessions)
        const viewable = sessions.filter((session) =>
          canViewSession(session, ctxOf(req), access.identitySet, access.externalAccess, access)
        )
        await deps.repos.session.markRead(
          ctxOf(req).userId,
          viewable.map((session) => SessionId(session.id)),
          new Date(deps.clock.now())
        )
        return reply.code(204).send(null)
      }
    )

    // Deep-link detail (…/sessions/:id): served from CP-stored SessionMeta (synced
    // via the `event/session` EVT), so the page resolves even when the daemon is
    // offline. Metadata only — the transcript stays a `/messages` daemon pull.
    // 404 for an unknown session OR one outside the Session's own audience.
    r.get(
      '/sessions/:id',
      {
        schema: {
          tags: [Tag.Sessions],
          summary: 'Get session metadata',
          description:
            'Returns CP-stored session metadata plus visible parent, sibling, and child session links; transcript bodies remain daemon-local.',
          operationId: 'getSession',
          params: IdParam,
          response: { 200: SessionDetailDto, 404: ErrorDto }
        }
      },
      async (req, reply) => {
        const owned = await getOrgViewableSession(req, req.params.id)
        if (!owned) {
          return reply.code(404).send({ error: 'Not Found', statusCode: 404, message: 'session not found' })
        }
        const { access } = owned
        const [s] = (await withMeetingTitles(deps, req, [owned.session])) as [SessionMetaRecord]
        // Relationships may cross agents (and daemons). Enumerate Agents only to
        // keep the metadata query org-scoped and to project display names; each
        // linked Session is independently filtered by its own audience below.
        const orgAgents = await deps.repos.agent.list(orgOf(req))
        const orgAgentIds = orgAgents.map((agent) => agent.id)
        const orgAgentIdSet = new Set<string>(orgAgentIds)
        const agentNames = new Map(orgAgents.map((agent) => [agent.id, agentDisplayName(agent)]))
        const ctx = ctxOf(req)
        // A threaded task's parent is the session owning it now, which its lineage does not record (auto-session-mode.md §6.2).
        const parentId = s.parentSessionId ?? s.taskParentSessionId ?? null
        const [parent, children, siblingCandidates, usage, webchatRoster, hookMetadata, channelNames] =
          await Promise.all([
            parentId ? deps.repos.session.get(orgOf(req), parentId) : Promise.resolve(null),
            deps.repos.session.listChildren(SessionId(s.id), orgAgentIds),
            parentId ? deps.repos.session.listChildren(parentId, orgAgentIds) : Promise.resolve([]),
            deps.repos.sessionUsage.get(s.agentId, s.id),
            // A webchat session's channel IS its conversation id; the roster feeds
            // the adopted-session composer/header, which has no relay socket.
            s.platform === 'webchat' && s.channel
              ? deps.repos.webchatConversation.participants(orgOf(req), s.channel)
              : Promise.resolve([]),
            hookMetadataForSessions(deps, [s], orgOf(req)),
            channelNamesForSessions(deps, [s], orgOf(req))
          ])
        // A roster shrunk to one by removal stays explicit, so the console never falls back to its historical members (§3.1a).
        const reportRoster =
          webchatRoster.length > 1 ||
          (webchatRoster.length === 1 &&
            (await deps.repos.webchatConversation.hasRemovedParticipants(orgOf(req), s.channel ?? '')))
        const hook = hookMetadataForSession(hookMetadata, s)
        const display = sessionDisplayMetadata(s, hook, channelNames)
        const owningAgent = orgAgents.find((agent) => agent.id === s.agentId)
        // Who may send in the session may also rename it (session-concept.md §1.2).
        const maySend = !!owningAgent && (await maySendInSession(deps, req, s, { parent, agent: owningAgent }))
        // Continuation gate (webchat-cross-integration-continuation.md §6.5): the mint route's checks, as one flag and a bounded reason.
        const continuation = await (async (): Promise<{
          reason: ContinuationHostRefusal | 'unauthorized' | 'content_purged' | 'unsupported_platform' | null
          attachments: ContinuationAttachments
        }> => {
          if (!owningAgent || !maySend) return { reason: 'unauthorized', attachments: null }
          if (s.contentPurgedAt) return { reason: 'content_purged', attachments: null }
          if (!continuableSession(s)) return { reason: 'unsupported_platform', attachments: null }
          const host = await resolveContinuationHost(deps, s, owningAgent)
          return host.ok ? { reason: null, attachments: host.attachments } : { reason: host.reason, attachments: null }
        })()
        const continuationUnavailableReason = continuation.reason
        const siblings = siblingCandidates.filter((candidate) => candidate.id !== s.id)
        const related = [...(parent ? [parent] : []), ...siblings, ...children]
        const relatedAccess = await sessionAccess.forSessions(req, related)
        const parentVisible =
          parent !== null &&
          orgAgentIdSet.has(parent.agentId) &&
          canViewSession(parent, ctx, relatedAccess.identitySet, relatedAccess.externalAccess, relatedAccess)
        // A hidden parent is indistinguishable from no parent. Keep its sibling
        // branch hidden too, otherwise the response would still reveal the
        // relationship through the parent's other children.
        const visibleSiblings = parentVisible
          ? siblings.filter((sibling) =>
              canViewSession(sibling, ctx, relatedAccess.identitySet, relatedAccess.externalAccess, relatedAccess)
            )
          : []
        const visibleChildren = children.filter((child) =>
          canViewSession(child, ctx, relatedAccess.identitySet, relatedAccess.externalAccess, relatedAccess)
        )
        const accessIssues = [
          ...new Map(
            [...access.accessIssues, ...relatedAccess.accessIssues].map((issue) => [
              `${issue.provider}:${issue.region ?? ''}:${issue.reason}`,
              issue
            ])
          ).values()
        ]
        const triggerUser = (await triggerUsersOf(req, [s])).get(s.id)
        const linked = await withMeetingTitles(deps, req, [
          ...(parentVisible ? [parent] : []),
          ...visibleSiblings,
          ...visibleChildren
        ])
        const linkedById = new Map(linked.map((session) => [session.id, session]))
        const relation = (session: SessionMetaRecord) => sessionRelation(linkedById.get(session.id)!, agentNames)
        return {
          id: s.id,
          parentSession: parentVisible ? relation(parent) : null,
          // A task's page is its owner's expanded view; a threaded task is one by its owner, not its thread.
          task: isSubsessionCoordinate(s.thread) || !!s.taskParentSessionId,
          ...(s.meeting ? { meeting: true as const } : {}),
          siblingSessions: visibleSiblings.map(relation),
          childSessions: visibleChildren.map(relation),
          agentId: s.agentId,
          agentName: agentNames.get(s.agentId) ?? null,
          launchId: s.launchId,
          platform: s.platform,
          channel: s.channel,
          thread: s.thread,
          phase: s.phase,
          link: s.link,
          summary: s.summary,
          title: s.title,
          status: s.status,
          lastActivityAt: s.lastActivityAt.toISOString(),
          usage,
          triggeredBy: s.triggeredBy,
          hookKind: sessionHookKind(s, hook),
          channelName: display.channelName,
          triggeredByName: display.triggeredByName ?? triggerUser?.name ?? null,
          ...(triggerUser ? { triggeredByUserId: triggerUser.userId } : {}),
          threadUrl: s.threadUrl,
          tenantScope: s.tenantScope ?? null,
          participants: reportRoster
            ? webchatRoster.map((p) => ({
                agentId: p.agentId,
                name: agentNames.get(p.agentId) ?? null,
                primary: p.role === 'primary'
              }))
            : null,
          runtime: s.runtime,
          model: s.model,
          effort: s.effort,
          fastMode: s.fastMode,
          permissionMode: s.permissionMode,
          outputMode: s.outputMode,
          daemonId: s.daemonId,
          contentSetId: s.contentSetId ?? null,
          workspaceIsolation: s.workspaceIsolation,
          executorDaemonId: s.executorDaemonId ?? null,
          stayedHomeReason: s.stayedHomeReason ?? null,
          activityState: s.activityState,
          visibility: s.visibility,
          ...scheduleAudienceOf(s, await scheduleSettingsOf(deps, [s], orgOf(req))),
          externalProvider: s.externalProvider,
          externalResolution: s.externalResolution,
          feishuRegion: feishuRegionForSession(s, access.externalScopes),
          sharedWith: s.sharedWith,
          ownerUserId: ownerUserId(s.ownerIdentity),
          // The §5.1 cutover state: CP read gates apply at commit, but the memory
          // boundary only takes effect once every affected daemon has acked.
          visibilityState: await visibilityStateOf(deps.visibilityPush, deps.repos, [s.id]),
          canChangeVisibility: canChangeSessionVisibility(
            { ...s, ...(await subsessionFacts(req, s)) },
            ctx,
            access.identitySet
          ),
          canContinue: continuationUnavailableReason === null,
          canRename: maySend,
          continuationUnavailableReason,
          continuationAttachments: continuation.attachments,
          ownsConversation: s.platform === 'webchat' && ownsSession(s, access.identitySet),
          accessSyncDegraded: access.degraded || relatedAccess.degraded,
          accessIssues,
          contentPurgedAt: s.contentPurgedAt ? s.contentPurgedAt.toISOString() : null,
          contentPurgedReason: s.contentPurgedReason ?? null,
          startedAt: s.startedAt.toISOString(),
          endedAt: s.endedAt ? s.endedAt.toISOString() : null
        }
      }
    )

    // Replay view: a page of the session's history, proxied live from a daemon holding it (recorded daemon first); the CP stores no bodies.
    r.get(
      '/sessions/:id/messages',
      {
        schema: {
          tags: [Tag.Sessions],
          summary: 'Get session messages',
          description:
            "Proxies a page of the session's chat history live from a daemon holding it — the recording daemon, or a member of the shared store it was written to; 503 when none is reachable. With `view=roots` it reads a coordinator page's main timeline: the session's rows without the coordinator's posts in threads, each reply in a thread marked with its root's id in `thread`, and `threads`, the footers of the threads those rows start or reply in (and, on a page after `after`, those that changed). A footer of a thread a task holds keeps its excerpts and the task's title only where the caller may view that task's session, and says so in `readable`. 409 `DAEMON_FEATURE_MISSING` when `view=roots` reaches a daemon that cannot serve it. Nothing is stored by this call.",
          operationId: 'getSessionMessages',
          params: IdParam,
          querystring: SessionHistoryQueryDto,
          response: { 200: SessionHistoryDto, 404: ErrorDto, 409: ErrorDto, 503: ErrorDto }
        }
      },
      async (req, reply) => {
        const owned = await getOrgViewableSession(req, req.params.id)
        if (!owned) {
          return reply.code(404).send({ error: 'Not Found', statusCode: 404, message: 'session not found' })
        }
        const { session } = owned
        // Retention GC (#485): nothing is left to proxy, so answer the empty page rather than a misleading 503.
        const roots = req.query.view === 'roots'
        if (session.contentPurgedAt) {
          return {
            sessionId: session.id,
            messages: [],
            nextCursor: null,
            liveCursor: null,
            liveMore: false,
            ...(roots ? { threads: [] } : {})
          }
        }
        let read: Awaited<ReturnType<typeof readSessionContent<SessionHistoryPage>>>
        try {
          read = await readSessionContent(req, session, async (daemonId) => {
            if (roots) await requireDaemonFeature(req, daemonId, SESSION_THREAD_READS_FEATURE, threadReadsMissing)
            return await deps.control.sessionHistory(daemonId, session.orgId, {
              agentId: session.agentId,
              sessionId: session.id,
              ...(req.query.cursor !== undefined ? { cursor: req.query.cursor } : {}),
              ...(req.query.after !== undefined ? { after: req.query.after } : {}),
              limit: req.query.limit ?? 50,
              imagesPerMessage: TRANSCRIPT_IMAGE_MAX_COUNT,
              ...(roots ? { view: 'roots' as const } : {})
            })
          })
        } catch (err) {
          if (err instanceof DaemonFeatureMissing) return reply.code(409).send(featureMissing(err))
          throw err
        }
        if (!read.ok) return reply.code(503).send(contentUnavailable(read.reason))
        // Access can be revoked while the daemon answers, so re-run the predicate before any body leaves the CP.
        if (!(await getOrgViewableSession(req, req.params.id))) {
          return reply.code(404).send({ error: 'Not Found', statusCode: 404, message: 'session not found' })
        }
        const page = read.value
        const threads = roots ? (page.threads ?? []) : undefined
        const taskAccess: ThreadTaskAccess = threads ? await threadTaskAccess(req, session.agentId, threads) : new Map()
        const footers = threads?.map((t) => threadSummaryFor(t, taskAccess))
        const who = await senderIdentity.resolve(req, session.platform, pageSenders(page.messages, footers ?? []))
        return {
          sessionId: page.sessionId,
          messages: page.messages.map((m) => withSenderIdentity(m, who)),
          nextCursor: page.nextCursor ?? null,
          liveCursor: page.liveCursor ?? null,
          liveMore: page.liveMore ?? false,
          ...(footers ? { threads: footers.map((t) => threadWithIdentity(t, who)) } : {})
        }
      }
    )

    // One thread's record (webchat-threads.md §8), read through the session that received its root and authorized by §7.1.
    r.get(
      '/sessions/:id/threads/:rootId/messages',
      {
        schema: {
          tags: [Tag.Sessions],
          summary: "Get a thread's messages",
          description:
            "Proxies a page of one thread's record live from a daemon holding the session that received its root, `rootId` (a Slack `ts` or a webchat `postId`): the root, then the thread's messages oldest first, from people and agents, the holding task's turns, and observations nobody addressed to an agent; the reading session's own turns stay in its main timeline. Paged like `getSessionMessages` (`cursor` back, `after` forward), and `summary` is the thread's footer. Whoever may view the session may read an unowned thread; a thread a task holds is read only by who may view that task's session, and anyone else gets its footer without excerpts or title (`readable: false`) and no messages. 404 when the session never received that root, or the id names a reply. 409 `DAEMON_FEATURE_MISSING` when its daemon cannot serve thread reads; 503 when none is reachable. Nothing is stored by this call.",
          operationId: 'getSessionThreadMessages',
          params: SessionThreadParams,
          querystring: SessionThreadQueryDto,
          response: { 200: SessionThreadMessagesDto, 404: ErrorDto, 409: ErrorDto, 503: ErrorDto }
        }
      },
      async (req, reply) => {
        const notFound = { error: 'Not Found', statusCode: 404, message: 'thread not found' }
        const owned = await getOrgViewableSession(req, req.params.id)
        if (!owned) {
          return reply.code(404).send({ error: 'Not Found', statusCode: 404, message: 'session not found' })
        }
        const { session } = owned
        if (session.contentPurgedAt) return reply.code(404).send(notFound)
        let read: Awaited<ReturnType<typeof readSessionContent<SessionThreadPage>>>
        try {
          read = await readSessionContent(req, session, async (daemonId) => {
            await requireDaemonFeature(req, daemonId, SESSION_THREAD_READS_FEATURE, threadReadsMissing)
            return await deps.control.sessionThread(daemonId, session.orgId, {
              agentId: session.agentId,
              sessionId: session.id,
              rootId: req.params.rootId,
              ...(req.query.cursor !== undefined ? { cursor: req.query.cursor } : {}),
              ...(req.query.after !== undefined ? { after: req.query.after } : {}),
              limit: req.query.limit ?? 50,
              imagesPerMessage: TRANSCRIPT_IMAGE_MAX_COUNT
            })
          })
        } catch (err) {
          if (err instanceof DaemonFeatureMissing) return reply.code(409).send(featureMissing(err))
          throw err
        }
        if (!read.ok) return reply.code(503).send(contentUnavailable(read.reason))
        // Re-run the session's predicate, then the held task's, before any body leaves the CP.
        if (!(await getOrgViewableSession(req, req.params.id))) {
          return reply.code(404).send({ error: 'Not Found', statusCode: 404, message: 'session not found' })
        }
        const page = read.value
        if (!page.summary) return reply.code(404).send(notFound)
        const summary = threadSummaryFor(page.summary, await threadTaskAccess(req, session.agentId, [page.summary]))
        const who = await senderIdentity.resolve(
          req,
          session.platform,
          pageSenders(summary.readable ? page.messages : [], [summary])
        )
        if (!summary.readable) {
          return {
            sessionId: page.sessionId,
            rootId: page.rootId,
            messages: [],
            nextCursor: null,
            liveCursor: null,
            liveMore: false,
            summary: threadWithIdentity(summary, who)
          }
        }
        return {
          sessionId: page.sessionId,
          rootId: page.rootId,
          messages: page.messages.map((m) => withSenderIdentity(m, who)),
          nextCursor: page.nextCursor ?? null,
          liveCursor: page.liveCursor ?? null,
          liveMore: page.liveMore ?? false,
          summary: threadWithIdentity(summary, who)
        }
      }
    )

    // Shared-image original (webchat-generated-images.md §5): the owning daemon reports state and signs a GET under this read's ticket.
    r.post(
      '/sessions/:id/shared-images/:attachmentId/original',
      {
        schema: {
          tags: [Tag.Sessions],
          summary: "Resolve a shared image's original",
          description:
            "Asks a daemon holding the session for one shared image's original: its delivery state and, when the transfer cache still holds it, a short-lived signed download URL. 409 when that daemon predates shared images; 503 when none is reachable.",
          operationId: 'resolveSessionSharedImageOriginal',
          params: SharedImageParams,
          response: { 200: SharedImageOriginalDto, 404: ErrorDto, 409: ErrorDto, 503: ErrorDto }
        }
      },
      async (req, reply) => {
        const owned = await getOrgViewableSession(req, req.params.id)
        const sharedImages = deps.sharedImages
        if (!owned || owned.session.contentPurgedAt || !sharedImages) {
          return reply.code(404).send({ error: 'Not Found', statusCode: 404, message: 'session not found' })
        }
        const { session } = owned
        let read: Awaited<ReturnType<typeof readSessionContent<SharedImageResolveOk>>>
        try {
          read = await readSessionContent(req, session, async (daemonId) => {
            await requireDaemonFeature(
              req,
              daemonId,
              WEBCHAT_IMAGES_FEATURE,
              "this agent's daemon does not support shared-image originals"
            )
            return await sharedImages.resolve({
              orgId: session.orgId,
              daemonId,
              agentId: session.agentId,
              sessionId: session.id,
              attachmentId: req.params.attachmentId
            })
          })
        } catch (err) {
          if (err instanceof DaemonFeatureMissing) return reply.code(409).send(featureMissing(err))
          if (err instanceof ProtocolError && err.code === 'NO_SESSION') {
            return reply.code(404).send({ error: 'Not Found', statusCode: 404, message: 'shared image not found' })
          }
          throw err
        }
        if (!read.ok) return reply.code(503).send(contentUnavailable(read.reason))
        // Revalidate visibility before a signed URL leaves the CP, as the history read does for bodies.
        if (!(await getOrgViewableSession(req, req.params.id))) {
          return reply.code(404).send({ error: 'Not Found', statusCode: 404, message: 'session not found' })
        }
        return read.value
      }
    )

    // Full-body view resolves the same content readers as history. The console pages by
    // offset until nextOffset is null. 503 when no reader is reachable.
    r.get(
      '/sessions/:id/tool-body',
      {
        schema: {
          tags: [Tag.Sessions],
          summary: 'Get a tool-call body',
          description:
            "Proxies one byte slice of a tool call's untruncated ToolBody JSON live from a daemon holding the session; the console pages by offset until nextOffset is null. 503 when none is reachable.",
          operationId: 'getSessionToolBody',
          params: IdParam,
          querystring: SessionToolBodyQueryDto,
          response: { 200: SessionToolBodyChunkDto, 404: ErrorDto, 503: ErrorDto }
        }
      },
      async (req, reply) => {
        const owned = await getOrgViewableSession(req, req.params.id)
        if (!owned) {
          return reply.code(404).send({ error: 'Not Found', statusCode: 404, message: 'session not found' })
        }
        const { session } = owned
        const read = await readSessionContent(req, session, (daemonId) =>
          deps.control.sessionToolBody(daemonId, session.orgId, {
            agentId: session.agentId,
            sessionId: session.id,
            toolCallId: req.query.toolCallId,
            offset: req.query.offset ?? 0
          })
        )
        if (!read.ok) return reply.code(503).send(contentUnavailable(read.reason))
        if (!(await getOrgViewableSession(req, req.params.id))) {
          return reply.code(404).send({ error: 'Not Found', statusCode: 404, message: 'session not found' })
        }
        const chunk = read.value
        return {
          sessionId: chunk.sessionId,
          toolCallId: chunk.toolCallId,
          data: chunk.data,
          totalBytes: chunk.totalBytes,
          nextOffset: chunk.nextOffset ?? null
        }
      }
    )

    // A person's rename, kept apart from the daemon's title so its updates never overwrite it (session-concept.md §1.2).
    r.put(
      '/sessions/:id/title',
      {
        schema: {
          tags: [Tag.Sessions],
          summary: 'Rename a session',
          description:
            "Sets the title the console shows for a session, up to 200 characters after trimming; an empty title clears the rename so the session's automatic title shows again. Allowed for whoever may send messages in the session (never an organization viewer; on a private session only its owner and listed members). The rename survives later updates from the agent's daemon and is shown wherever the console names the session; the chat thread and the agent keep the automatic title. 404 when the caller cannot view the session, 403 when they can view it but may not send in it.",
          operationId: 'setSessionTitle',
          params: IdParam,
          body: SetSessionTitleBody,
          response: { 200: SessionTitleDto, 403: ErrorDto, 404: ErrorDto }
        }
      },
      async (req, reply) => {
        const owned = await getOrgViewableSession(req, req.params.id)
        if (!owned) {
          return reply.code(404).send({ error: 'Not Found', statusCode: 404, message: 'session not found' })
        }
        if (!(await maySendInSession(deps, req, owned.session))) {
          return reply
            .code(403)
            .send({ error: 'Forbidden', statusCode: 403, message: 'not allowed to rename this session' })
        }
        const manual = req.body.title === '' ? null : req.body.title
        const renamed = await deps.repos.session.setManualTitle(orgOf(req), SessionId(owned.session.id), manual)
        if (!renamed) {
          return reply.code(404).send({ error: 'Not Found', statusCode: 404, message: 'session not found' })
        }
        const [shown] = await withMeetingTitles(deps, req, [renamed])
        return { id: renamed.id, title: shown!.title, manual: manual !== null }
      }
    )

    // §4.3 reclassification and member list of an owned direct session; provider-bound rows are refused, and only a tightening moves the capture gate (§5.1).
    r.put(
      '/sessions/:id/visibility',
      {
        schema: {
          tags: [Tag.Sessions],
          summary: 'Set session visibility and members',
          description:
            "Reclassifies a session as private or org-visible and sets the organization members it is shared with while private. Allowed only for the session's recorded owner (identity match) — roles grant no reclassification rights. `sharedWith` is intersected with current organization members and drops the owner; if omitted, the stored list is kept. A listed member may read and continue the private session as any member may an org-visible one, and the list follows the session's private audience to its descendants. Tightening cascades to descendant sessions and stops future agent-memory capture once the owning daemons acknowledge; memory already distilled is not retracted.",
          operationId: 'setSessionVisibility',
          params: IdParam,
          body: SetSessionVisibilityBody,
          response: { 200: SessionVisibilityDto, 403: ErrorDto, 404: ErrorDto }
        }
      },
      async (req, reply) => {
        const owned = await getOrgViewableSession(req, req.params.id)
        if (!owned) {
          return reply.code(404).send({ error: 'Not Found', statusCode: 404, message: 'session not found' })
        }
        const ctx = ctxOf(req)
        const identitySet = owned.access.identitySet
        const facts = await subsessionFacts(req, owned.session)
        if (!canChangeSessionVisibility({ ...owned.session, ...facts }, ctx, identitySet)) {
          return reply
            .code(403)
            .send({ error: 'Forbidden', statusCode: 403, message: 'not allowed to change this session visibility' })
        }
        // The check above read an unlocked row. Re-run it inside the write's
        // transaction: an ancestor cascade committing in between can re-own this
        // session, and the former owner's parked request must not still apply —
        // ownership is judged against the LOCKED row.
        // The list holds current members only, never the owner, who already sees the session.
        const sharedWith = req.body.sharedWith
          ? (await resolveShareSet(deps.repos.user, orgOf(req), req.body.sharedWith)).filter((id) => id !== ctx.userId)
          : undefined
        const { affected, listed, forbidden } = await deps.repos.session.setVisibility(
          orgOf(req),
          SessionId(req.params.id),
          req.body.visibility,
          (row) => canChangeSessionVisibility({ ...row, ...facts }, ctx, identitySet),
          { sharedWith, actorUserId: ctx.userId }
        )
        if (forbidden) {
          return reply
            .code(403)
            .send({ error: 'Forbidden', statusCode: 403, message: 'not allowed to change this session visibility' })
        }
        // Read gates apply at commit; the daemons learn asynchronously.
        if (affected.length > 0) void deps.visibilityPush?.notifySessions(affected)
        const rewritten = [...affected, ...(listed ?? [])]
        const current = rewritten.find((s) => s.id === owned.session.id) ?? owned.session
        return {
          id: current.id,
          visibility: current.visibility,
          visibilityRev: current.visibilityRev,
          sharedWith: current.sharedWith,
          cascadedSessionIds: [...new Set(rewritten.filter((s) => s.id !== current.id).map((s) => s.id))],
          state: await visibilityStateOf(
            deps.visibilityPush,
            deps.repos,
            affected.length > 0 ? affected.map((s) => s.id) : [current.id]
          )
        }
      }
    )

    // §12.6's second identity source, shared by the PR read and the auto-merge write: the pull request
    // this session's OWN head branch has, for a session no pull-request run owns — plus the agent whose
    // grant those writes ride, which for a branch link is the session's own agent rather than a run's.
    const branchPullRequestLink = async (req: FastifyRequest, session: SessionMetaRecord, force: boolean) => {
      const links = deps.sessionPullRequestLink
      if (!links) return null
      const agent = await deps.repos.agent.get(orgOf(req), session.agentId)
      if (!agent) return null
      const link = await links.resolve(agent, session, force)
      return link ? { ...link, agent } : null
    }

    // The write arms' identity, in the GET's order: the owning run's PR, else the branch link — plus the
    // agent whose grant the write rides (the RUN's agent for a run link, the SESSION's for a branch link).
    const pullRequestWriteLink = async (req: FastifyRequest, session: SessionMetaRecord) => {
      const run = await deps.repos.hook.latestPullRequestRunForSession(orgOf(req), session.id)
      if (run?.pullNumber && run.repoId && run.repoFullName && run.sourceInstallationId) {
        return {
          repoId: run.repoId,
          repoFullName: run.repoFullName,
          pullNumber: run.pullNumber,
          installationId: run.sourceInstallationId,
          agent: run.agentId ? await deps.repos.agent.get(orgOf(req), AgentId(run.agentId)) : null
        }
      }
      return branchPullRequestLink(req, session, false)
    }

    // The pull-request writes' caller gate: whoever may send this session's agent a message, never an org viewer.
    const mayWritePullRequest = async (req: FastifyRequest, session: SessionMetaRecord) =>
      ctxOf(req).role !== 'viewer' && (await maySendInSession(deps, req, session))
    const PULL_REQUEST_HEAD_MOVED = {
      error: 'Conflict',
      statusCode: 409,
      message: 'new commits were pushed since this pull request was shown — review it again',
      code: 'PULL_REQUEST_HEAD_MOVED'
    }
    const PULL_REQUEST_WRITE_FORBIDDEN = {
      error: 'Forbidden',
      statusCode: 403,
      message: 'only someone who may send messages in this session can merge its pull request',
      code: 'PULL_REQUEST_MERGE_FORBIDDEN'
    }
    // Who merged or armed what, and with which credential; never content, never a token.
    const auditPullRequestWrite = (
      req: FastifyRequest,
      session: SessionMetaRecord,
      kind: 'pull_request_merge' | 'pull_request_auto_merge',
      target: { repoFullName: string; pullNumber: number; agentId: AgentId },
      details: Record<string, unknown>
    ) =>
      deps.repos.audit
        .append({
          kind,
          orgId: orgOf(req),
          agentId: target.agentId,
          sessionId: session.id,
          ...(req.principal ? { actorUserId: req.principal.userId } : {}),
          message: `${target.repoFullName}#${target.pullNumber}`,
          details: {
            repoFullName: target.repoFullName,
            pullNumber: target.pullNumber,
            credential: credentialKindOf(req),
            ...(req.apiKeyId ? { apiKeyId: req.apiKeyId } : {}),
            ...details
          }
        })
        .catch((err: unknown) => req.log.warn({ err }, 'pull request: audit append failed'))

    /**
     * Ask the edge what its merge-when-ready watcher holds for this pull request.
     *
     * A live read on every panel poll, because the armed set is in memory at the edge and there is
     * no row anywhere to read instead — that is the design, not a gap: a sandbox that was reclaimed
     * or a daemon that restarted is genuinely no longer watching, and the box must go back to
     * unchecked. null (not `false`) whenever nobody could be asked, so the panel can say "unknown"
     * rather than assert a state it never heard.
     */
    const autoMergeOverlay = async (
      req: FastifyRequest,
      agent: (ResolvableAgent & { id: AgentId }) | null,
      repoFullName: string,
      pullNumber: number,
      session: { id: string; agentId: string }
    ): Promise<AutoMergeOverlay | null> => {
      // The member SERVING the agent, never its placement column: a set placement names no machine,
      // and the watcher lives wherever the agent is being served right now (#2199).
      if (!agent) return null
      const daemonId = await deps.placementResolver.servingDaemon(agent)
      if (!daemonId) return null
      const daemon = await deps.registry.getAvailable(orgOf(req), DaemonId(daemonId))
      if (!daemon?.capabilities.features.includes(AUTO_MERGE_FEATURE)) return null
      const target = { agentId: agent.id, repoFullName, prNumber: pullNumber }
      // Exactly when this session's own arm would name it, by the arm's own rule: only then is its session wake the pod that refuses.
      const sessionPlaced =
        autoMergeSetRequest(target, true, session, daemon.capabilities.features).sessionId !== undefined
      try {
        const state = await deps.control.autoMergeState(daemonId, orgOf(req), target)
        return {
          sessionPlaced,
          armed: state.armed,
          ...(state.placement ? { placement: state.placement } : {}),
          ...(state.waitingOn ? { waitingOn: state.waitingOn } : {}),
          ...(state.lastError ? { lastError: state.lastError } : {})
        }
      } catch {
        // An offline or refusing daemon costs the panel its toggle state and nothing else — the
        // whole pull request read must not fail over a control's decoration.
        return null
      }
    }

    // The session's PR (§3.4): identity from the owning run — or, with no run, from the session
    // worktree's own head branch (§12.6) — and live state from GitHub; a GitHub failure is DATA
    // (`degraded`), and only a session neither source can name a PR for 404s (hides the tab).
    r.get(
      '/sessions/:id/pull-request',
      {
        schema: {
          tags: [Tag.Sessions],
          summary: 'Get the session’s pull request',
          description:
            'This session’s pull request: identity (code host `provider`, repo, number, url, head/base) plus live state (checks, current reviews, unresolved review threads) proxied from GitHub in one GraphQL read. Identity comes from the owning hook run where one exists (`linkedBy: run`, which also carries the review facts a rate-limited answer falls back on); otherwise from the head branch of the checkout this session works in (`linkedBy: head-branch`, `linkBranch`, `linkScope`), so a pull request the agent opened mid-conversation is linked too — `linkScope: shared` means the branch came from the agent’s primary checkout, which every session on a shared-workspace agent works in, so the pull request is real but not exclusively this session’s; `linkAmbiguous` says the branch has more than one open pull request and this is the first of them. `canMerge` says whether the caller may merge or arm merge-when-ready here — anyone who may send messages in this session, never an organization viewer — apart from `canArmAutoMerge`, which says whether the owning agent’s repository access allows it. `autoMergeSessionPlaced` says whether an arm from this session names it — the pull request’s agent is this session’s and the serving daemon places arms by session — which is the one case in which this session’s own wake starts the pod a sleeping arm is refused for. GitHub being rate limited, denying the installation, or unreachable is data — `degraded` names which, identity survives, and the live lists are empty — because a panel that still names its PR beats an empty one. 404 when neither source names a pull request (no run and no pull request for that branch, a purged session, a workspace that is not a checkout, no daemon serving the agent) or when the deployment has no GitHub App configured; the console then draws its branch state and a create action instead. Review thread bodies are user content: proxied, never stored.',
          operationId: 'getSessionPullRequest',
          params: IdParam,
          querystring: SessionPullRequestQueryDto,
          response: { 200: SessionPullRequestDto, 404: ErrorDto }
        }
      },
      async (req, reply) => {
        const absent = () =>
          reply.code(404).send({ error: 'Not Found', statusCode: 404, message: 'pull request not found' })
        // Session audience first: thread bodies are content, unreadable for a session the caller cannot open.
        const owned = await getOrgViewableSession(req, req.params.id)
        if (!owned) return absent()
        const view = deps.pullRequestView
        if (!view) return absent()
        const run = await deps.repos.hook.latestPullRequestRunForSession(orgOf(req), owned.session.id)
        const canMerge = await mayWritePullRequest(req, owned.session)
        // No run, or a legacy row that predates repo/installation capture (nothing to mint against):
        // fall back to the branch. A PR the agent opened from a conversation creates no HookRun at all,
        // which is the whole reason this arm exists — the run stays the PREFERRED source, because it
        // also carries the review facts (subject, draft, recorded review) a branch lookup cannot know.
        if (!run?.pullNumber || !run.repoId || !run.repoFullName || !run.sourceInstallationId) {
          const link = await branchPullRequestLink(req, owned.session, req.query.refresh === true)
          if (!link) return absent()
          const canArmBranch = deps.github
            ? await deps.github.canArmAutoMerge(link.agent, link.repoId, link.repoFullName)
            : false
          return toSessionPullRequestDto(
            await view.view(
              {
                orgId: orgOf(req),
                installationId: link.installationId,
                repoId: link.repoId,
                repoFullName: link.repoFullName,
                pullNumber: link.pullNumber
              },
              req.query.refresh === true
            ),
            canArmBranch,
            canMerge,
            await autoMergeOverlay(req, link.agent, link.repoFullName, link.pullNumber, owned.session),
            {
              linkedBy: 'head-branch',
              linkBranch: link.branch,
              linkScope: link.scope,
              linkAmbiguous: link.ambiguous
            }
          )
        }
        // The subject's own open/draft facts feed the degraded arm, so a rate-limited panel still names them.
        const subject = run.projectionId
          ? (await deps.repos.hook.listReviewSubjects(run.projectionId)).find((s) => s.pullNumber === run.pullNumber)
          : undefined
        // The caller's write capability, Postgres-only: per-run like the overlay facts, so never cached.
        const agent = run.agentId ? await deps.repos.agent.get(orgOf(req), AgentId(run.agentId)) : null
        const canArm =
          agent && deps.github ? await deps.github.canArmAutoMerge(agent, run.repoId, run.repoFullName) : false
        return toSessionPullRequestDto(
          await view.view(
            {
              orgId: orgOf(req),
              installationId: run.sourceInstallationId,
              repoId: run.repoId,
              repoFullName: run.repoFullName,
              pullNumber: run.pullNumber,
              ...(subject ? { knownIsOpen: subject.isOpen } : {}),
              ...(run.isDraft !== null ? { knownIsDraft: run.isDraft } : {}),
              ...(agentReviewOf(run.reviewEvent) ? { knownAgentReview: agentReviewOf(run.reviewEvent)! } : {})
            },
            req.query.refresh === true
          ),
          canArm,
          // The write also needs the run's agent visible to the caller, so the panel agrees with it.
          canMerge && agent !== null && canView(agent, ctxOf(req)),
          await autoMergeOverlay(req, agent, run.repoFullName, run.pullNumber, owned.session)
        )
      }
    )

    // ── POST /sessions/:id/pull-request/auto-merge ───────────────────────────
    // The M6 write: arm/disarm GitHub auto-merge under the owning agent's clamped grant. The token is
    // minted per call and never stored; the view cache is dropped so the next read shows the new state.
    r.post(
      '/sessions/:id/pull-request/auto-merge',
      {
        schema: {
          tags: [Tag.Sessions],
          summary: 'Arm or disarm auto-merge on the session’s pull request',
          description:
            'Arms or disarms merge-when-ready (squash) for this session’s pull request. The watcher runs at the EDGE — in a sandbox pod when the agent’s work runs in pods (an isolated session’s own pod when armed from a session that has one, on a daemon advertising `auto-merge-session-v1`; otherwise the agent’s), else in the owning daemon’s process — and polls GitHub until the pull request is open, undrafted, conflict-free, with no failing or running check and no requested changes, then squash-merges the head it judged. It is deliberately NOT GitHub’s own auto-merge: `enablePullRequestAutoMerge` refuses every pull request that is not BLOCKED, so on a repository without required status checks it can never be armed at all. A pull request is watched in one place however many sessions name it: arming one already watched returns that watcher’s state, and disarming finds it wherever it runs. Nothing is persisted: the armed set is in memory at the edge, so a reclaimed sandbox, a retired session’s pod or a restarted daemon forgets it and the box reads back unchecked. The caller must be someone who may send messages in this session (the session-continuation rule) and not an organization viewer, else 403 (`PULL_REQUEST_MERGE_FORBIDDEN` when the session is the reason); arming also needs the owning agent’s clamped grant to carry `pull_requests: write`, so a read- or comment-tier agent is refused (403). Every arm and disarm is audited with the caller and credential kind; idempotent — asking for the state it is already in returns that state. 404 mirrors the GET. 409 with a `code` for every refusal the edge names: `AUTO_MERGE_SANDBOX_ASLEEP` (the pod the watcher belongs in is down — an isolated session’s own, else the agent’s — so start that sandbox first), `AUTO_MERGE_ALREADY_MERGEABLE` (the pull request can be merged now, and arming would merge it on the first tick with no confirmation — use the Merge route, which the console confirms), `AUTO_MERGE_UNSUPPORTED_IMAGE` (a sandbox from an image predating the watcher — resume it), `DAEMON_FEATURE_MISSING`, `NO_DAEMON`. 503 when the daemon is unreachable.',
          operationId: 'setSessionPullRequestAutoMerge',
          params: IdParam,
          body: SessionPullRequestAutoMergeBodyDto,
          response: {
            200: SessionPullRequestAutoMergeDto,
            403: ErrorDto,
            404: ErrorDto,
            409: ErrorDto,
            503: ErrorDto
          }
        }
      },
      async (req, reply) => {
        const absent = () =>
          reply.code(404).send({ error: 'Not Found', statusCode: 404, message: 'pull request not found' })
        if (denyViewerWrite(req, reply)) return reply
        const owned = await getOrgViewableSession(req, req.params.id)
        if (!owned) return absent()
        if (!(await mayWritePullRequest(req, owned.session))) return reply.code(403).send(PULL_REQUEST_WRITE_FORBIDDEN)
        const github = deps.github
        if (!github) return absent()
        const linked = await pullRequestWriteLink(req, owned.session)
        if (!linked) return absent()
        const agent = linked.agent
        if (!agent) {
          return reply
            .code(403)
            .send({ error: 'Forbidden', statusCode: 403, message: 'the owning agent no longer exists' })
        }
        // A run's agent writes with its own grant, so the caller must be able to see that agent too.
        if (!canView(agent, ctxOf(req))) return reply.code(403).send(PULL_REQUEST_WRITE_FORBIDDEN)
        // The capability gate is unchanged even though the CP performs no mutation here: the edge
        // merges under this same clamped grant, so a read- or comment-tier agent must be refused at
        // the door rather than arming a watcher whose merge would be denied a minute later.
        if (!(await github.canArmAutoMerge(agent, linked.repoId, linked.repoFullName))) {
          return reply.code(403).send({
            error: 'Forbidden',
            statusCode: 403,
            message: 'the owning agent’s repository access is below write tier'
          })
        }
        // Same resolution as the panel's read (#2199): a set-placed agent is served by its duty
        // holder, and only an agent nothing serves has no daemon to arm.
        const servingDaemonId = await deps.placementResolver.servingDaemon(agent)
        if (!servingDaemonId) {
          return reply
            .code(409)
            .send({ error: 'Conflict', statusCode: 409, message: 'no daemon serves this agent', code: 'NO_DAEMON' })
        }
        const daemon = await deps.registry.getAvailable(orgOf(req), servingDaemonId)
        if (!daemon?.capabilities.features.includes(AUTO_MERGE_FEATURE)) {
          return reply.code(409).send({
            error: 'Conflict',
            statusCode: 409,
            message: 'this agent’s daemon does not serve merge-when-ready; upgrade its daemon',
            code: 'DAEMON_FEATURE_MISSING'
          })
        }
        try {
          // An arm names this session so a pod-per-session daemon watches it in the session's own pod; the watcher stays keyed by the pull request.
          const frame = autoMergeSetRequest(
            { agentId: agent.id, repoFullName: linked.repoFullName, prNumber: linked.pullNumber },
            req.body.enabled,
            { id: owned.session.id, agentId: owned.session.agentId },
            daemon.capabilities.features
          )
          const state = await deps.control.autoMergeSet(servingDaemonId, orgOf(req), frame)
          await auditPullRequestWrite(
            req,
            owned.session,
            'pull_request_auto_merge',
            { repoFullName: linked.repoFullName, pullNumber: linked.pullNumber, agentId: agent.id },
            { operation: req.body.enabled ? 'arm' : 'disarm', armed: state.armed }
          )
          return {
            armed: state.armed,
            placement: state.placement ?? null,
            waitingOn: state.waitingOn ?? null,
            error: state.lastError ?? null
          }
        } catch (err) {
          const failure = autoMergeEdgeFailureOf(err)
          if (!failure) throw err
          return reply.code(failure.statusCode).send(failure)
        }
      }
    )

    // ── POST /sessions/:id/pull-request/merge ────────────────────────────────
    // The direct merge: the same identity and the same clamped write grant as auto-merge, but the
    // mutation is mergePullRequest — one press merges now rather than arming GitHub to merge later.
    r.post(
      '/sessions/:id/pull-request/merge',
      {
        schema: {
          tags: [Tag.Sessions],
          summary: 'Merge the session’s pull request',
          description:
            'Merges this session’s pull request (squash) — the same identity the GET resolves, from the owning run or the session branch — using an installation token clamped to the owning agent’s repository tier (the write requires `pull_requests: write`, so a read- or comment-tier agent is refused 403). The caller must be someone who may send messages in this session and not an organization viewer, else 403 (`PULL_REQUEST_MERGE_FORBIDDEN` when the session is the reason); each merge is audited with the caller and credential kind. Idempotent: an already-merged pull request succeeds without a mutation. `expectedHeadOid` (the GET’s `headOid` the caller was shown) pins the merge to that head: 409 `PULL_REQUEST_HEAD_MOVED` when the pull request’s head is another commit now (from the CP’s read or GitHub’s own refusal; a read that cannot see the head answers the plain 409 “head unavailable” instead); without it the merge pins the head of the CP’s current projection, which may be up to 20 s old or newer than what the caller saw. 404 mirrors the GET; 409 relays GitHub declining the merge (not mergeable, checks failing); 429 is GitHub rate limiting; 502 is GitHub unreachable.',
          operationId: 'mergeSessionPullRequest',
          params: IdParam,
          body: SessionPullRequestMergeBodyDto,
          response: {
            200: SessionPullRequestMergeDto,
            403: ErrorDto,
            404: ErrorDto,
            409: ErrorDto,
            429: ErrorDto,
            502: ErrorDto
          }
        }
      },
      async (req, reply) => {
        const absent = () =>
          reply.code(404).send({ error: 'Not Found', statusCode: 404, message: 'pull request not found' })
        if (denyViewerWrite(req, reply)) return reply
        const owned = await getOrgViewableSession(req, req.params.id)
        if (!owned) return absent()
        if (!(await mayWritePullRequest(req, owned.session))) return reply.code(403).send(PULL_REQUEST_WRITE_FORBIDDEN)
        const view = deps.pullRequestView
        const github = deps.github
        if (!view || !github) return absent()
        const linked = await pullRequestWriteLink(req, owned.session)
        if (!linked) return absent()
        const agent = linked.agent
        if (!agent) {
          return reply
            .code(403)
            .send({ error: 'Forbidden', statusCode: 403, message: 'the owning agent no longer exists' })
        }
        // A run's agent writes with its own grant, so the caller must be able to see that agent too.
        if (!canView(agent, ctxOf(req))) return reply.code(403).send(PULL_REQUEST_WRITE_FORBIDDEN)
        try {
          const cred = await github.mintAutoMergeForAgent(agent, linked.repoId, linked.repoFullName)
          const key = {
            orgId: orgOf(req),
            installationId: linked.installationId,
            repoId: linked.repoId,
            repoFullName: linked.repoFullName,
            pullNumber: linked.pullNumber
          }
          const expected = req.body?.expectedHeadOid
          // Pin the head the caller was shown when they name it, else the cached projection's; GitHub refuses a later push either way.
          // Moved means a read that HAS a head names another one; a degraded read has none and says nothing.
          const moved = (p: PullRequestView) =>
            expected !== undefined && p.state !== 'merged' && p.headOid !== null && p.headOid !== expected
          let projection = await view.view(key)
          // A cached head that differs may only be stale, so one fresh read decides before refusing.
          if (moved(projection)) projection = await view.view(key, true)
          if (moved(projection)) return reply.code(409).send(PULL_REQUEST_HEAD_MOVED)
          const pin = projection.headOid ? (expected ?? projection.headOid) : null
          if (!pin) {
            return reply.code(409).send({
              error: 'Conflict',
              statusCode: 409,
              message: 'pull request head unavailable — refresh and retry'
            })
          }
          const merged = await view.merge(
            { repoId: linked.repoId, repoFullName: linked.repoFullName, pullNumber: linked.pullNumber },
            cred.token,
            pin
          )
          await auditPullRequestWrite(
            req,
            owned.session,
            'pull_request_merge',
            { repoFullName: linked.repoFullName, pullNumber: linked.pullNumber, agentId: agent.id },
            { headOid: pin, headNamedByCaller: expected !== undefined, method: 'squash' }
          )
          return merged
        } catch (err) {
          const failure = prWriteFailureOf(err)
          if (!failure) throw err
          // GitHub's own refusal of a pinned head that moved after the CP's read is the same answer.
          if (failure.statusCode === 409 && /head branch was modified/i.test(failure.message)) {
            return reply.code(409).send(PULL_REQUEST_HEAD_MOVED)
          }
          return reply.code(failure.statusCode).send(failure)
        }
      }
    )

    // ── POST /sessions/:id/sandbox-keep-alive ────────────────────────────────
    // An open console page renewing its lease on the agent's pod. The CP relays and stores nothing:
    // the daemon decides whether to hold, and the lease lapses on its own once the page stops asking.
    r.post(
      '/sessions/:id/sandbox-keep-alive',
      {
        schema: {
          tags: [Tag.Sessions],
          summary: 'Hold this session’s sandbox while its page is open',
          description:
            'Renews an open console page’s lease on the agent’s sandbox pod, so the idle sweep does not suspend work the page is watching. The DAEMON decides whether to hold, from facts the console cannot assert: uncommitted files in this session’s worktree, or an armed merge-when-ready watcher — which for a cluster agent is a process inside the pod it was armed in, so a suspend would silently disarm it. The answer says which reasons applied and for how long the hold stands; the console renews inside that window while its document is visible, and the hold lapses within one TTL when the page closes, the tab goes to the background, or the machine sleeps. Nothing is persisted, there is nothing to release, and a suspended pod is never woken by this call (`asleep: true`). `placement: daemon` means the agent runs no sandbox at all, which is an answer rather than an error. 404 mirrors the session reads; 409 when no daemon serves the agent or it is too old to hold a lease; 402 (`ORG_SUSPENDED`, the key server’s message) for a managed pool agent when the organization may not run Cloud compute; 503 when its daemon is unreachable, or a pool agent’s organization standing cannot be confirmed (`ORG_STANDING_UNAVAILABLE`).',
          operationId: 'keepSessionSandboxAlive',
          params: IdParam,
          response: { 200: SessionSandboxKeepAliveDto, 402: ErrorDto, 404: ErrorDto, 409: ErrorDto, 503: ErrorDto }
        }
      },
      async (req, reply) => {
        const absent = () => reply.code(404).send({ error: 'Not Found', statusCode: 404, message: 'session not found' })
        const owned = await getOrgViewableSession(req, req.params.id)
        if (!owned) return absent()
        const agent = await deps.repos.agent.get(orgOf(req), owned.session.agentId)
        if (!agent) return absent()
        if (!agent.daemonId) {
          return reply
            .code(409)
            .send({ error: 'Conflict', statusCode: 409, message: 'no daemon serves this agent', code: 'NO_DAEMON' })
        }
        const daemon = await deps.registry.getAvailable(orgOf(req), DaemonId(agent.daemonId))
        if (!daemon?.capabilities.features.includes(SANDBOX_KEEP_ALIVE_FEATURE)) {
          return reply.code(409).send({
            error: 'Conflict',
            statusCode: 409,
            message: 'this agent’s daemon does not hold sandboxes for an open page; upgrade its daemon',
            code: 'DAEMON_FEATURE_MISSING'
          })
        }
        // Holding a pool pod keeps Cloud compute running, so it needs an org that may run it.
        if (await refuseUnfundedCloudPlacement(deps, orgOf(req), agent, reply)) return
        try {
          const held = await deps.control.sandboxKeepAlive(agent.daemonId, orgOf(req), {
            agentId: agent.id,
            sessionId: owned.session.id
          })
          return {
            held: held.held,
            reasons: held.reasons,
            ttlMs: held.ttlMs ?? null,
            placement: held.placement ?? null,
            asleep: held.asleep === true
          }
        } catch (err) {
          const failure = autoMergeEdgeFailureOf(err)
          if (!failure) throw err
          return reply.code(failure.statusCode).send(failure)
        }
      }
    )
  }
}

// GitHub/clamp failures onto HTTP, as DATA: capability and installation denials are 403, rate limits
// 429, GitHub down 502 — and GitHub declining the write itself (clean status, not mergeable, closed PR)
// is a 409, not a 5xx. Null means "not ours" and the caller rethrows.
/**
 * A merge-when-ready failure at the EDGE, as a status the console can act on.
 *
 * `unsupported-image` is a 409 rather than a 503: the daemon answered, and the answer is that this
 * agent's runtime image predates the in-sandbox watcher — a resume onto the current image fixes it,
 * where "try again later" would be a lie. An unknown agent is a stale placement (409 too: the
 * console's own read will re-resolve it), and an offline or refusing daemon is a 503.
 */
function autoMergeEdgeFailureOf(
  err: unknown
): { error: string; statusCode: 409 | 503; message: string; code?: string } | null {
  if (err instanceof ProtocolError && err.code === 'BAD_PAYLOAD') {
    const reason = AutoMergeErrorReason.safeParse(err.details?.reason)
    if (reason.success) {
      return {
        error: 'Conflict',
        statusCode: 409,
        message: err.message,
        code: `AUTO_MERGE_${reason.data.toUpperCase().replaceAll('-', '_')}`
      }
    }
  }
  if (err instanceof NoConnection || (err instanceof Error && err.message === 'connection closed')) {
    return { error: 'Service Unavailable', statusCode: 503, message: 'owning daemon is offline' }
  }
  if (err instanceof ProtocolError) {
    return { error: 'Service Unavailable', statusCode: 503, message: `daemon rejected the request: ${err.message}` }
  }
  return null
}

function prWriteFailureOf(err: unknown): { error: string; statusCode: 403 | 409 | 429 | 502; message: string } | null {
  const failure = (statusCode: 403 | 409 | 429 | 502, error: string) => ({
    error,
    statusCode,
    message: err instanceof Error ? err.message : String(err)
  })
  if (err instanceof GitCredDeniedError) {
    return err.code === 'RATE_LIMITED' ? failure(429, 'Too Many Requests') : failure(403, 'Forbidden')
  }
  if (err instanceof GithubApiError) {
    if (err.code === 'RATE_LIMITED') return failure(429, 'Too Many Requests')
    if (err.code === 'LEASE_DENIED') return failure(403, 'Forbidden')
    if (err.status === 0 || err.status >= 500) return failure(502, 'Bad Gateway')
    return failure(409, 'Conflict')
  }
  return null
}
