/**
 * PgSessionRepo — converged session milestones (design §3.8, §3.14).
 *
 * METADATA ONLY: there is no body column to write. `recordMilestone` upserts on
 * `sessionId`, advancing `phase` and keeping the latest `link`/`summary`; the
 * `end` phase stamps `endedAt`. The launch tie (`launchId`) is set on create.
 */
import {
  CODE_HOST_PROVIDERS,
  isCodeHostProvider,
  GENERIC_HOOK_KIND,
  SUBSESSION_COORDINATE_PREFIX,
  isCoordinatorCoordinate,
  type CodeHostProvider,
  type Platform,
  type SessionStayedHomeReason
} from '@agentconnect.md/protocol'
import { permissionChanges } from './lifecycle-audit.js'
import type { SessionNotesSource } from '../../authorization/artifact-policy.js'
import {
  Prisma,
  type ExternalScope,
  type SessionExternalAccessPolicy,
  type SessionMeta
} from '../../generated/prisma/client.js'
import { withAmbientTx, type PrismaLike } from '../prisma.js'
import { lockResourceWriteMemberships } from '../resource-membership-lock.js'
import { lockSessionLineage } from '../session-lineage-lock.js'
import { admitAtMilestone, countSessionStart, sessionAdmitted } from '../org-session-count.js'
import type { SessionPolicyEnforcementOptions } from '../org-session-count.js'
import {
  PUSH_TRIGGERS_OFF,
  enqueueOrgPushTriggers,
  enqueueReadPushTriggers,
  type PushTriggerPolicy
} from '../push-trigger.js'
import { fromDbHookKind, isStoredHookKind } from '../hook-kind.js'
import { SESSION_KINDS } from '../ports.js'
import type {
  HookKind,
  SessionRepo,
  SessionMilestoneResult,
  SessionVisibilityChange,
  SessionVisibilityState,
  SessionMetaRecord,
  SessionListRecord,
  SessionFilterQuery,
  SessionPageQuery,
  SessionPageRecord,
  ConversationKey,
  ConversationPageRecord,
  SessionFacetQuery,
  SessionFacetRecord,
  SessionFacetIndex,
  SessionConversationRecord,
  EventSessionInput,
  SessionUsageCounts,
  SessionQuery,
  SessionPhase,
  ActivityState,
  SessionVisibility,
  VisibilitySource,
  ExternalResolution,
  ExternalScopeRecord,
  SessionExternalAccessPolicyRecord,
  ExternalAccessPolicyState,
  ExecutorObservation,
  ExecutorHint,
  SessionKind
} from '../ports.js'
import { AgentId, BotId, DaemonId, LaunchId, OrgId, SessionId } from '../../domain/ids.js'
import { sessionKeyStr, type SessionKey } from '../../domain/sessionKey.js'
import { takesCurrentSession } from '../../domain/webchat-current-session.js'
import { sharedMemoryExcluded } from '../../domain/session-visibility.js'
import { sessionViewerSql } from './session-access-sql.js'
import { UNREAD_ACTIVITY_SQL } from '../unread.js'

/** Webchat conversation ids are CP-minted UUIDs; any other `channel` shape can
 *  never name a `webchat_conversation` row, so the fence path skips it. */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** The member list a row takes with its parent's audience: only a direct `private` parent's carries (§4.5). */
function inheritedSharedWith(parent: {
  visibility: string
  externalProvider: string | null
  sharedWith: readonly string[]
}): string[] {
  return parent.visibility === 'private' && parent.externalProvider === null ? [...parent.sharedWith] : []
}

/** A member list as stored: unique and sorted, so two lists compare equal in SQL by value. */
function normalizeSharedWith(ids: readonly string[]): string[] {
  return [...new Set(ids)].sort()
}

/** A conversation's earliest-started member, as the routes pick its representative outside webchat. */
function earliestStarted<T extends Pick<SessionMeta, 'id' | 'startedAt'>>(rows: readonly T[]): T | undefined {
  return [...rows].sort((a, b) => a.startedAt.getTime() - b.startedAt.getTime() || a.id.localeCompare(b.id))[0]
}

/** The title a session is shown by: a person's rename when set, else the daemon's own (session-concept.md §1.2). */
function presentedTitle(s: Pick<SessionMeta, 'title' | 'manualTitle'>): string | null {
  return s.manualTitle ?? s.title
}

/** The sender the daemon opens a meeting's session as (daemon `SYSTEM_SENDERS.meeting`). */
const MEETING_SENDER = 'meeting'
const USER_IDENTITY_PREFIX = 'user:'

/** Who started a row: a console join is opened by the daemon and started by the member who owns it (google-meeting-service.md §14). Keep in step with `consoleJoinSql`. */
function starterOf(
  s: Pick<SessionMeta, 'platform' | 'parentSessionId' | 'triggeredBy' | 'triggeredByName' | 'ownerIdentity'>
): Pick<SessionMetaRecord, 'triggeredBy' | 'triggeredByName' | 'startedByOwner'> {
  const consoleJoin = s.platform === 'webchat' && s.triggeredBy === MEETING_SENDER && s.parentSessionId === null
  if (!consoleJoin || !s.ownerIdentity?.startsWith(USER_IDENTITY_PREFIX))
    return { triggeredBy: s.triggeredBy, triggeredByName: s.triggeredByName }
  const owner = s.ownerIdentity.slice(USER_IDENTITY_PREFIX.length)
  return { triggeredBy: owner, triggeredByName: null, startedByOwner: owner }
}

function toRecord(s: SessionMeta): SessionMetaRecord {
  return {
    id: SessionId(s.id),
    parentSessionId: s.parentSessionId ? SessionId(s.parentSessionId) : null,
    taskParentSessionId: s.taskParentSessionId ? SessionId(s.taskParentSessionId) : null,
    agentId: AgentId(s.agentId),
    launchId: s.launchId ? LaunchId(s.launchId) : null,
    platform: (s.platform as Platform | null) ?? null,
    channel: s.channel,
    thread: s.thread,
    tenantScope: s.tenantScope,
    phase: s.phase as SessionPhase,
    link: s.link,
    summary: s.summary,
    title: presentedTitle(s),
    status: s.status,
    lastActivityAt: s.lastActivityAt,
    ...starterOf(s),
    channelName: s.channelName,
    hookKind: s.hookKind ? fromDbHookKind(s.hookKind) : null,
    threadUrl: s.threadUrl,
    runtime: s.runtime,
    model: s.model,
    effort: s.effort,
    fastMode: s.fastMode,
    permissionMode: s.permissionMode,
    outputMode: s.outputMode,
    daemonId: s.daemonId ? DaemonId(s.daemonId) : null,
    contentSetId: s.contentSetId,
    contentStoreId: s.contentStoreId,
    workspaceIsolation: s.workspaceIsolation as 'shared' | 'session' | null,
    executorDaemonId: s.executorDaemonId ? DaemonId(s.executorDaemonId) : null,
    stayedHomeReason: (s.stayedHomeReason as SessionStayedHomeReason | null) ?? null,
    activityState: s.activityState as ActivityState,
    orgId: OrgId(s.orgId),
    visibility: s.visibility as SessionVisibility,
    ownerIdentity: s.ownerIdentity,
    sharedWith: s.sharedWith,
    visibilitySource: s.visibilitySource as VisibilitySource,
    visibilityRev: s.visibilityRev,
    visibilityAckedRev: s.visibilityAckedRev,
    externalProvider: s.externalProvider,
    externalScopeId: s.externalScopeId,
    externalResolution: (s.externalResolution as ExternalResolution | null) ?? null,
    legacyUnresolved: s.legacyUnresolved,
    classifiedPolicyRev: s.classifiedPolicyRev,
    cronId: s.cronId ?? null,
    notesSource: (s.notesSource as SessionNotesSource | null) ?? null,
    meeting: s.meeting,
    renamed: s.manualTitle !== null,
    contentPurgedAt: s.contentPurgedAt,
    contentPurgedReason: s.contentPurgedReason,
    startedAt: s.startedAt,
    endedAt: s.endedAt
  }
}

/** Whether `s`, a `schedule` row, names a schedule of its organization set to Everyone now (§4.6). */
const SCHEDULE_EVERYONE_SQL = Prisma.sql`EXISTS (
  SELECT 1 FROM "cron_def" c
  WHERE c."id" = s."cronId" AND c."orgId" = s."orgId" AND c."visibility" = 'org'::"ResourceVisibility"
)`

/** The §5.1 gate columns of `session_meta s`. */
const GATE_COLUMNS = Prisma.sql`s."id", s."orgId", s."agentId", s."visibility", s."visibilityRev",
  (s."visibility" = 'schedule'::"SessionVisibility" AND ${SCHEDULE_EVERYONE_SQL}) AS "scheduleEveryone"`

type GateRow = {
  id: string
  orgId: string
  agentId: string
  visibility: string
  visibilityRev: number
  scheduleEveryone: boolean
}

function gateStateOf(r: GateRow): SessionVisibilityState {
  const visibility = r.visibility as SessionVisibility
  return {
    orgId: OrgId(r.orgId),
    agentId: AgentId(r.agentId),
    sessionId: SessionId(r.id),
    visibility,
    // Keep in step with `toPush`: `private`, `editors`, and a `schedule` row not set to Everyone exclude memory (§5.1).
    sharedMemoryExcluded: sharedMemoryExcluded(visibility, r.scheduleEveryone),
    visibilityRev: r.visibilityRev,
    scheduleEveryone: r.scheduleEveryone
  }
}

function toExternalScopeRecord(scope: ExternalScope): ExternalScopeRecord {
  return {
    id: scope.id,
    orgId: OrgId(scope.orgId),
    provider: scope.provider,
    realmKey: scope.realmKey,
    resourceKind: scope.resourceKind,
    resourceKey: scope.resourceKey,
    credentialKind: scope.credentialKind,
    credentialId: scope.credentialId,
    aclRevision: scope.aclRevision,
    revokedAt: scope.revokedAt
  }
}

function toExternalPolicyRecord(policy: SessionExternalAccessPolicy): SessionExternalAccessPolicyRecord {
  return {
    orgId: OrgId(policy.orgId),
    provider: policy.provider,
    state: policy.state as ExternalAccessPolicyState,
    currentRev: policy.currentRev,
    readFenceRev: policy.readFenceRev
  }
}

function usageKey(agentId: string, sessionId: string): string {
  return `${agentId}:${sessionId}`
}

function usageCounts(u: {
  lastActivityAt: Date
  totalTokens: number
  inputTokens: number
  outputTokens: number
  thoughtTokens: number
  cachedReadTokens: number
  cachedWriteTokens: number
  contextUsed: number | null
  contextSize: number | null
  costAmount: Prisma.Decimal // NUMERIC(38,18) — the session views only display it
  costCurrency: string | null
}): SessionUsageCounts {
  return {
    reportedAt: u.lastActivityAt.toISOString(),
    totalTokens: u.totalTokens,
    inputTokens: u.inputTokens,
    outputTokens: u.outputTokens,
    thoughtTokens: u.thoughtTokens,
    cachedReadTokens: u.cachedReadTokens,
    cachedWriteTokens: u.cachedWriteTokens,
    ...(u.contextUsed !== null ? { contextUsed: u.contextUsed } : {}),
    ...(u.contextSize !== null ? { contextSize: u.contextSize } : {}),
    ...(!u.costAmount.isZero() || u.costCurrency ? { costAmount: u.costAmount.toNumber() } : {}),
    ...(u.costCurrency ? { costCurrency: u.costCurrency } : {})
  }
}

const HOOK_TRIGGER_PREFIX = 'hook:'

function platformWhere(platform: Platform): Prisma.SessionMetaWhereInput {
  // Pre-platform session rows were Slack sessions; preserve the list contract.
  return platform === 'slack' ? { OR: [{ platform: 'slack' }, { platform: null }] } : { platform }
}

function sessionWhere(q: SessionQuery): Prisma.SessionMetaWhereInput {
  const filters: Prisma.SessionMetaWhereInput[] = []
  if (q.agentId) filters.push({ agentId: q.agentId })
  else if (q.agentIds) filters.push({ agentId: { in: q.agentIds } })
  if (q.platform) filters.push(platformWhere(q.platform))
  if (q.channel) filters.push({ channel: q.channel })
  return filters.length === 0 ? {} : { AND: filters }
}

function cursorWhere(cursor: NonNullable<SessionQuery['cursor']>): Prisma.SessionMetaWhereInput {
  const activityAt = new Date(cursor.activityMs)
  const startedAt = new Date(cursor.startedMs)
  return {
    OR: [
      { lastActivityAt: { lt: activityAt } },
      { lastActivityAt: activityAt, startedAt: { lt: startedAt } },
      { lastActivityAt: activityAt, startedAt, id: { lt: cursor.id } }
    ]
  }
}

function pagedWhere(q: SessionQuery): Prisma.SessionMetaWhereInput {
  const base = sessionWhere(q)
  return q.cursor ? { AND: [base, cursorWhere(q.cursor)] } : base
}

function queryAgentIds(q: SessionQuery): string[] {
  if (q.agentId) return [q.agentId]
  return q.agentIds ?? []
}

// Default row alias for the predicate builders. The conversation grouping
// query (listConversationPage) applies the SAME predicate to an inner probe
// row, so every builder takes the alias as a parameter.
const S = Prisma.raw('s')

/** Whether a row is a console join its member owns, as `starterOf` reads it; literals, since DISTINCT ON and ORDER BY must match. */
const consoleJoinSql = (a: Prisma.Sql): Prisma.Sql => Prisma.sql`(
  ${a}."triggeredBy" = 'meeting' AND ${a}."platform" = 'webchat'
  AND ${a}."parentSessionId" IS NULL AND ${a}."ownerIdentity" LIKE 'user:%'
)`

/** Rows that are not a meeting's own session, for My chats and its unread count (google-meeting-service.md §14). */
export const withoutMeetingsSql = (a: Prisma.Sql = S): Prisma.Sql => Prisma.sql`NOT ${a}."meeting"`

/** `starterOf`'s `triggeredBy`, in SQL. */
const starterSql = (a: Prisma.Sql): Prisma.Sql =>
  Prisma.sql`CASE WHEN ${consoleJoinSql(a)} THEN substr(${a}."ownerIdentity", 6) ELSE ${a}."triggeredBy" END`

function platformSql(platform: Platform, a: Prisma.Sql = S): Prisma.Sql {
  return platform === 'slack'
    ? Prisma.sql`(${a}."platform" = 'slack' OR ${a}."platform" IS NULL)`
    : Prisma.sql`${a}."platform" = ${platform}`
}

function hookTriggerSql(hookIds: string[], a: Prisma.Sql = S): Prisma.Sql {
  if (hookIds.length === 0) return Prisma.sql`FALSE`
  const triggers = hookIds.map((id) => `${HOOK_TRIGGER_PREFIX}${id}`)
  return Prisma.sql`
    (
      ${a}."triggeredBy" IN (${Prisma.join(triggers)})
      OR (
        ${a}."platform" = 'hook'
        AND
        (
          ${a}."triggeredBy" IS NULL
          OR ${a}."triggeredBy" = ${HOOK_TRIGGER_PREFIX}
          OR ${a}."triggeredBy" NOT LIKE ${`${HOOK_TRIGGER_PREFIX}%`}
        )
        AND ${a}."channel" IN (${Prisma.join(hookIds)})
      )
    )
  `
}

/** The hook definition a reported session fires from. `triggeredBy` is authoritative;
 *  the channel fallback covers legacy headless hook rows that predate that identity. */
function hookIdOfEvent(ev: EventSessionInput): string | null {
  const fromTrigger = ev.triggeredBy?.startsWith(HOOK_TRIGGER_PREFIX)
    ? ev.triggeredBy.slice(HOOK_TRIGGER_PREFIX.length)
    : ''
  const id = fromTrigger || (ev.platform === 'hook' ? (ev.channel ?? '') : '')
  return UUID_RE.test(id) ? id : null
}

/** One code host's hook sessions: by the row's own kind snapshot, or the live hook ids for rows that predate it. */
function codeHostHookSql(provider: CodeHostProvider, hookIds: string[], a: Prisma.Sql = S): Prisma.Sql {
  // A host whose kind no row can store has no hook sessions, and casting its name to the enum would fail the query.
  if (!isStoredHookKind(provider)) return Prisma.sql`FALSE`
  return Prisma.sql`
    ${a}."platform" = 'hook'
    AND (
      ${a}."hookKind" = ${provider}::"HookKind"
      OR (${a}."hookKind" IS NULL AND ${hookTriggerSql(hookIds, a)})
    )
  `
}

/** Hook sessions that belong to NO code host — a snapshot naming one is excluded on its
 *  own, and pre-snapshot rows are excluded by promoted id, or a GitLab session would be
 *  counted twice: once as gitlab, once as a webhook. */
function genericHookSql(codeHostHookIds: string[], a: Prisma.Sql = S): Prisma.Sql {
  const byId =
    codeHostHookIds.length === 0
      ? Prisma.sql`TRUE`
      : Prisma.sql`
          (${a}."triggeredBy" IS NULL OR ${a}."triggeredBy" NOT IN (${Prisma.join(
            codeHostHookIds.map((id) => `${HOOK_TRIGGER_PREFIX}${id}`)
          )}))
          AND (
            (${a}."triggeredBy" LIKE ${`${HOOK_TRIGGER_PREFIX}%`} AND ${a}."triggeredBy" <> ${HOOK_TRIGGER_PREFIX})
            OR ${a}."channel" IS NULL
            OR ${a}."channel" NOT IN (${Prisma.join(codeHostHookIds)})
          )
        `
  return Prisma.sql`
    ${a}."platform" = 'hook'
    AND (
      ${a}."hookKind" = ${GENERIC_HOOK_KIND}::"HookKind"
      OR (${a}."hookKind" IS NULL AND ${byId})
    )
  `
}

/** Every promoted code-host hook id, in one list, for the generic-hook exclusion. */
function allCodeHostHookIds(q: Pick<SessionFilterQuery, 'codeHostHookIds'>): string[] {
  return CODE_HOST_PROVIDERS.flatMap((provider) => q.codeHostHookIds?.[provider] ?? [])
}

function integrationSql(q: SessionFilterQuery, a: Prisma.Sql = S): Prisma.Sql | null {
  if (!q.integration) return null
  // Each code host reads its own promoted ids; asking the shared provider list means a
  // new host is filterable here without an arm of its own.
  if (isCodeHostProvider(q.integration))
    return codeHostHookSql(q.integration, q.codeHostHookIds?.[q.integration] ?? [], a)
  if (q.integration === 'hook') return genericHookSql(allCodeHostHookIds(q), a)
  return platformSql(q.integration, a)
}

// "Conversations these agents took part in", one EXISTS per requested agent. No
// single row can be owned by two agents, so the predicate has to be asked of the
// row's CONVERSATION instead — each agent must have its own row under the same
// §5.1 key. The probe re-applies the caller's visibility predicate: a session
// only they cannot see must never be what makes a conversation qualify.
//
// One agent produces nothing — `agentId IN (…)` already implies it — so every
// existing single-agent query keeps its exact plan. Rows with a NULL channel or
// thread (cron/hook/dream singletons) drop out on their own: the key join
// compares those columns with `=`, which no NULL satisfies, and a conversation
// of one can never hold a second participant anyway.
function conversationParticipantsSql(q: SessionFilterQuery, a: Prisma.Sql, probePrefix: string): Prisma.Sql[] {
  const wanted = q.conversationAgentIds ?? []
  if (wanted.length < 2) return []
  return wanted.map((agentId, index) => {
    const p = Prisma.raw(`${probePrefix}${index}`)
    const viewerArm = sessionViewerSql(q.viewer, p)
    return Prisma.sql`
      EXISTS (
        SELECT 1
        FROM "session_meta" AS ${p}
        WHERE ${p}."agentId" = ${agentId}
          AND ${conversationKeyJoinSql(p, a)}
          ${viewerArm ? Prisma.sql`AND ${viewerArm}` : Prisma.empty}
      )
    `
  })
}

/** The rows of the asked kinds; null when every kind is asked for. */
function sessionKindSql(kinds: readonly SessionKind[] | undefined, a: Prisma.Sql): Prisma.Sql | null {
  if (!kinds || SESSION_KINDS.every((kind) => kinds.includes(kind))) return null
  const subsession = `${SUBSESSION_COORDINATE_PREFIX}%`
  // A threaded task runs on its platform thread rather than a `subsession:` one; the session that owns it marks it a task.
  // A meeting's session is a conversation, however it was started (google-meeting-service.md §14).
  const arms: Record<SessionKind, Prisma.Sql> = {
    conversation: Prisma.sql`((${a}."meeting" OR ((${a}."thread" IS NULL OR ${a}."thread" NOT LIKE ${subsession}) AND ${a}."taskParentSessionId" IS NULL)) AND ${a}."platform" IS DISTINCT FROM 'dream')`,
    task: Prisma.sql`(NOT ${a}."meeting" AND (${a}."thread" LIKE ${subsession} OR ${a}."taskParentSessionId" IS NOT NULL))`,
    dream: Prisma.sql`${a}."platform" = 'dream'`
  }
  return Prisma.sql`(${Prisma.join(
    kinds.map((kind) => arms[kind]),
    ' OR '
  )})`
}

function pageWhereSql(
  q: SessionFilterQuery,
  includeCursor: boolean,
  a: Prisma.Sql = S,
  // Distinct per alias: the emit-at-max probe nests one `pageWhereSql` inside
  // another, and reusing a name there would shadow the outer participant probe.
  probePrefix = 'cp'
): Prisma.Sql {
  const filters: Prisma.Sql[] = [Prisma.sql`${a}."agentId" IN (${Prisma.join(queryAgentIds(q))})`]
  const viewerArm = sessionViewerSql(q.viewer, a)
  if (viewerArm) filters.push(viewerArm)
  if (q.platform) filters.push(platformSql(q.platform, a))
  const integration = integrationSql(q, a)
  if (integration) filters.push(integration)
  if (q.channel) filters.push(Prisma.sql`${a}."channel" = ${q.channel}`)
  // Two arms rather than `starterSql`, so the trigger index serves the first.
  const startedBy = q.triggeredBy?.length
    ? [
        Prisma.sql`(${a}."triggeredBy" IN (${Prisma.join(q.triggeredBy)}) AND ${consoleJoinSql(a)} IS NOT TRUE)`,
        Prisma.sql`(${consoleJoinSql(a)} AND ${a}."ownerIdentity" IN (${Prisma.join(
          q.triggeredBy.map((id) => `${USER_IDENTITY_PREFIX}${id}`)
        )}))`
      ]
    : []
  // The partial GIN index on non-empty lists serves this arm.
  const sharedWith = q.orSharedWith
    ? [Prisma.sql`(${a}."sharedWith" <> '{}' AND ${a}."sharedWith" @> ARRAY[${q.orSharedWith}]::text[])`]
    : []
  if (startedBy.length || sharedWith.length)
    filters.push(Prisma.sql`(${Prisma.join([...startedBy, ...sharedWith], ' OR ')})`)
  if (q.withoutMeetings) filters.push(withoutMeetingsSql(a))
  if (q.activityState) filters.push(Prisma.sql`${a}."activityState" = ${q.activityState}::"ActivityState"`)
  const kinds = sessionKindSql(q.kinds, a)
  if (kinds) filters.push(kinds)
  if (q.hookTriggerIds) {
    const repository = hookTriggerSql(q.hookTriggerIds, a)
    const installation = q.hookTriggerInstallationChannel
    filters.push(
      installation && installation.hookIds.length > 0
        ? Prisma.sql`(${repository} OR (${a}."triggeredBy" IN (${Prisma.join(
            installation.hookIds.map((id) => `${HOOK_TRIGGER_PREFIX}${id}`)
          )}) AND ${a}."channel" = ${installation.channel}))`
        : repository
    )
  }
  filters.push(...conversationParticipantsSql(q, a, probePrefix))
  if (includeCursor && q.cursor) {
    filters.push(Prisma.sql`
      (${a}."lastActivityAt", ${a}."startedAt", ${a}."id") < (
        ${new Date(q.cursor.activityMs)},
        ${new Date(q.cursor.startedMs)},
        ${q.cursor.id}
      )
    `)
  }
  return Prisma.sql`WHERE ${Prisma.join(filters, ' AND ')}`
}

/** One CASE arm per code host, built from the shared provider list so a new host projects
 *  its own facet value without an arm written by hand. Every provider gets an arm whether
 *  or not it still has live hooks: a snapshot alone is enough to classify a row. */
function integrationFacetSql(codeHostHookIds: Partial<Record<CodeHostProvider, string[]>>): Prisma.Sql {
  const arms = CODE_HOST_PROVIDERS.map(
    (provider) => Prisma.sql`WHEN ${codeHostHookSql(provider, codeHostHookIds[provider] ?? [])} THEN ${provider}`
  )
  return Prisma.sql`
    CASE
      ${Prisma.join(arms, ' ')}
      WHEN s."platform" IS NULL THEN 'slack'
      ELSE s."platform"
    END
  `
}

/** Conversation-key equality between two aliased session rows
 *  (merged-conversation-view.md §5.1): legacy NULL platform reads as 'slack'
 *  (mirroring `platformWhere`), tenant scope matches NULL-safely. Callers only
 *  apply this to rows whose channel/thread are both present. */
function conversationKeyJoinSql(a: Prisma.Sql, b: Prisma.Sql): Prisma.Sql {
  return Prisma.sql`
    COALESCE(${a}."platform", 'slack') = COALESCE(${b}."platform", 'slack')
    AND ${a}."tenantScope" IS NOT DISTINCT FROM ${b}."tenantScope"
    AND ${a}."channel" = ${b}."channel"
    AND ${a}."thread" = ${b}."thread"
  `
}

/** In-process mirror of `conversationKeyJoinSql` for bucketing fetched rows.
 *  NUL-joined like the §5.1 codec — a printable separator could collide on
 *  parts that contain it. */
function conversationKeyOf(row: Pick<SessionMeta, 'platform' | 'tenantScope' | 'channel' | 'thread'>): string {
  return [row.platform ?? 'slack', row.tenantScope ?? '', row.channel ?? '', row.thread ?? ''].join('\u0000')
}

const SESSION_ORDER: Prisma.SessionMetaOrderByWithRelationInput[] = [
  { lastActivityAt: 'desc' },
  { startedAt: 'desc' },
  { id: 'desc' }
]

type SessionFacetDbRow = {
  id: string
  agentId: string
  platform: string | null
  channel: string | null
  triggeredBy: string | null
  channelName: string | null
  triggeredByName: string | null
  hookKind: HookKind | null
  lastActivityAt: Date
  startedAt: Date
}

type SessionTriggerFacetDbRow = SessionFacetDbRow & Pick<SessionMeta, 'parentSessionId' | 'ownerIdentity'>

type SessionAgentFacetDbRow = { agentId: string }

type ResolvedSessionClassification = {
  visibility: SessionVisibility
  ownerIdentity: string | null
  /** Taken with a parent's private audience; empty otherwise (§4.5). */
  sharedWith: string[]
  source: VisibilitySource
  /** Internal, never a column: this row classified ITSELF while its parent was absent or still
   *  `inherited_pending`, so no parent state could be consumed under the lock. Such a row owes a
   *  post-commit recheck — the parent may have inserted and finished its own descendant scan
   *  while this one was invisible to it. */
  parentUnsettled?: boolean
  externalProvider: string | null
  externalScopeId: string | null
  externalResolution: ExternalResolution | null
  // A freshly classified candidate is never legacy: enablement is what stamps
  // the mark, and an A2A child copies it from the parent whose audience it takes.
  legacyUnresolved: boolean
  classifiedPolicyRev: bigint | null
  /** The schedule a `schedule` row follows; a delegation child copies its parent's (§4.6). */
  cronId: string | null
}

function toTriggerFacetRecord({
  parentSessionId,
  ownerIdentity,
  ...row
}: SessionTriggerFacetDbRow): SessionFacetRecord {
  return { ...toFacetRecord(row), ...starterOf({ ...row, parentSessionId, ownerIdentity }) }
}

function toFacetRecord(row: SessionFacetDbRow): SessionFacetRecord {
  return {
    ...row,
    id: SessionId(row.id),
    agentId: AgentId(row.agentId),
    platform: (row.platform as Platform | null) ?? null
  }
}

export class PgSessionRepo implements SessionRepo {
  private readonly sessionPolicyEnforcement: boolean

  constructor(
    private readonly db: PrismaLike,
    options: SessionPolicyEnforcementOptions = {},
    private readonly pushTriggers: PushTriggerPolicy = PUSH_TRIGGERS_OFF
  ) {
    this.sessionPolicyEnforcement = options.enforcement ?? true
  }

  private async hydrate(rows: SessionMeta[]): Promise<SessionListRecord[]> {
    if (rows.length === 0) return []
    const usages = await this.db.sessionUsage.findMany({
      where: { OR: rows.map((row) => ({ agentId: row.agentId, sessionId: row.id })) }
    })
    const usageBySession = new Map(usages.map((usage) => [usageKey(usage.agentId, usage.sessionId), usage]))
    return rows.map((row) => {
      const usage = usageBySession.get(usageKey(row.agentId, row.id))
      return { ...toRecord(row), usage: usage ? usageCounts(usage) : null }
    })
  }

  /**
   * Resolve the row's §4.2 classification, taking the shared parent lock when it
   * inherits (§4.5). `FOR SHARE` is what serializes a child insert against a
   * concurrent §4.3 tightening cascade (which holds `FOR UPDATE` on the same
   * parent): either we wait and then read the parent as already-private, or we
   * commit first and the cascade's post-lock re-scan finds us.
   *
   * The lookup is by session id ALONE — an A2A parent legitimately belongs to a
   * different agent, and often to a different daemon.
   */
  private async resolveClassification(
    tx: PrismaLike,
    ev: EventSessionInput,
    orgId: OrgId
  ): Promise<ResolvedSessionClassification> {
    const classification = ev.classification
    const direct =
      !classification || classification.inherit === true
        ? null
        : {
            ...classification,
            cronId: classification.visibility === 'schedule' ? (classification.cronId ?? null) : null,
            sharedWith: [],
            externalProvider: null,
            externalScopeId: null,
            externalResolution: null,
            legacyUnresolved: false,
            classifiedPolicyRev: null
          }
    // The parent under `FOR SHARE`, read for EVERY row that keeps a parent link — not only
    // the inheriting ones. A row that classifies itself must still land in the state a §4.3
    // tightening would have left it in: the cascade re-scans each level only after locking
    // it, so a child that merely waited on the lock and then ignored what it read would
    // commit `org` after the cascade finished, and the outcome would depend on which
    // committed first. `applyParentTightening` below is that convergence.
    const parent = ev.parentSessionId
      ? await tx.$queryRaw<
          Array<{
            visibility: string
            ownerIdentity: string | null
            sharedWith: string[]
            visibilitySource: string
            externalProvider: string | null
            externalScopeId: string | null
            externalResolution: string | null
            legacyUnresolved: boolean
            classifiedPolicyRev: bigint | null
            cronId: string | null
          }>
        >(
          Prisma.sql`
            SELECT "visibility", "ownerIdentity", "sharedWith", "visibilitySource",
                   "externalProvider", "externalScopeId", "externalResolution",
                   "legacyUnresolved", "classifiedPolicyRev", "cronId"::text AS "cronId"
            FROM "session_meta"
            WHERE "id" = ${ev.parentSessionId} AND "orgId" = ${orgId}
            FOR SHARE
          `
        )
      : []
    // A parent that is settled-private has either been tightened (§4.3) or was private from
    // birth; either way the cascade rewrites this row's level the moment it runs, so ingest
    // applies the same rewrite now. Tightening only — it never widens a row, and a parent
    // still holding the `inherited_pending` placeholder is NOT evidence of privacy (copying
    // it would strand this row private when the real ancestor settles `org`).
    const parentSettled = parent.length === 1 && parent[0]!.visibilitySource !== 'inherited_pending'
    const parentTightened = parentSettled && parent[0]!.visibility === 'private'
    // Only meaningful for a row that classifies itself; the inheriting path below marks the same
    // situation `inherited_pending` and is rechecked by `settleFromParent`.
    const parentUnsettled = ev.parentSessionId !== undefined && !parentSettled
    const applyParentTightening = (row: ResolvedSessionClassification): ResolvedSessionClassification =>
      !parentTightened
        ? row
        : row.externalProvider !== null
          ? // The cascade quarantines a shared descendant instead of hiding it: the audience is
            // immutable, so its resolution is invalidated and it reads to nobody.
            {
              ...row,
              visibility: 'external',
              ownerIdentity: null,
              sharedWith: [],
              externalResolution: 'invalid',
              source: 'inherited'
            }
          : {
              ...row,
              visibility: 'private',
              ownerIdentity: parent[0]!.ownerIdentity,
              sharedWith: inheritedSharedWith(parent[0]!),
              source: 'inherited',
              cronId: null
            }
    if (ev.externalCandidate) {
      const candidate = ev.externalCandidate
      await tx.$executeRaw(Prisma.sql`
        INSERT INTO "session_external_access_policy" ("orgId", "provider", "updatedAt")
        VALUES (${orgId}, ${candidate.provider}, CURRENT_TIMESTAMP)
        ON CONFLICT ("orgId", "provider") DO NOTHING
      `)
      // Serialize candidate creation with owner enable/disable. If ingest wins,
      // the transition's bulk UPDATE sees this row; if the transition wins,
      // classification observes its committed revision and state. Without the
      // lock a settled `org` row could land below an enable read fence forever.
      // A share lock: it still waits on the transition's `FOR UPDATE`, but concurrent ingests no longer queue behind each other.
      const policies = await tx.$queryRaw<SessionExternalAccessPolicy[]>(Prisma.sql`
        SELECT * FROM "session_external_access_policy"
        WHERE "orgId" = ${orgId} AND "provider" = ${candidate.provider}
        FOR SHARE
      `)
      const policy = policies[0]!
      let scopeId: string | null = null
      let resolution = candidate.resolution
      if (candidate.resolution === 'settled' && candidate.scope) {
        const scope = candidate.scope
        // Keep a bot that still serves this conversation; replaying another bot's sessions is not an ACL change.
        const rows = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
          INSERT INTO "external_scope" (
            "orgId", "provider", "realmKey", "resourceKind", "resourceKey",
            "credentialKind", "credentialId", "createdAt", "updatedAt"
          ) VALUES (
            ${orgId}, ${candidate.provider}, ${scope.realmKey}, ${scope.resourceKind},
            ${scope.resourceKey}, ${scope.credentialKind ?? null},
            COALESCE((
              SELECT saved."credentialId"
              FROM "external_scope" saved
              JOIN "bot" b ON b."id"::text = saved."credentialId" AND b."orgId" = saved."orgId"
              JOIN "bot_secret" secret ON secret."botId" = b."id"
              WHERE saved."orgId" = ${orgId} AND saved."provider" = ${candidate.provider}
                AND saved."realmKey" = ${scope.realmKey} AND saved."resourceKind" = ${scope.resourceKind}
                AND saved."resourceKey" = ${scope.resourceKey} AND saved."revokedAt" IS NULL
                AND saved."credentialKind" = 'bot' AND ${scope.credentialKind ?? null} = 'bot'
                AND b."platform"::text = saved."provider" AND b."revokedAt" IS NULL
                AND EXISTS (
                  SELECT 1 FROM "integration" i
                  JOIN "integration_channel" c ON c."integrationId" = i."id"
                  WHERE i."botId" = b."id" AND i."orgId" = saved."orgId" AND i."status" = 'active'
                    AND c."channelId" = saved."resourceKey"
                )
            ), ${scope.credentialId ?? null}), CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
          )
          ON CONFLICT ("orgId", "provider", "realmKey", "resourceKind", "resourceKey")
          DO UPDATE SET
            "aclRevision" = CASE
              WHEN "external_scope"."credentialKind" IS DISTINCT FROM EXCLUDED."credentialKind"
                OR "external_scope"."credentialId" IS DISTINCT FROM EXCLUDED."credentialId"
              THEN "external_scope"."aclRevision" + 1
              ELSE "external_scope"."aclRevision"
            END,
            "credentialKind" = EXCLUDED."credentialKind",
            "credentialId" = EXCLUDED."credentialId",
            "revokedAt" = NULL,
            "updatedAt" = CURRENT_TIMESTAMP
          RETURNING "id"
        `)
        scopeId = rows[0]?.id ?? null
        if (!scopeId) resolution = 'invalid'
      } else if (candidate.resolution === 'settled') {
        resolution = 'invalid'
      }
      const base = direct ?? { visibility: 'org' as const, ownerIdentity: null, source: 'default' as const }
      return applyParentTightening({
        ...base,
        cronId: null,
        // A provider-bound row never takes a member list.
        sharedWith: [],
        ...(parentUnsettled ? { parentUnsettled } : {}),
        // A Feishu/Lark p2p conversation is both a private direct session and a
        // provider-bound candidate. Keep its owner-only baseline while sync is
        // disabled; enabling the policy atomically switches every candidate to
        // the live external audience below.
        visibility: policy.state === 'disabled' ? base.visibility : 'external',
        externalProvider: candidate.provider,
        externalScopeId: scopeId,
        externalResolution: resolution,
        legacyUnresolved: false,
        classifiedPolicyRev: policy.currentRev
      })
    }
    if (direct) return applyParentTightening({ ...direct, ...(parentUnsettled ? { parentUnsettled } : {}) })
    if (!classification) {
      return {
        visibility: 'org',
        ownerIdentity: null,
        sharedWith: [],
        source: 'default',
        externalProvider: null,
        externalScopeId: null,
        externalResolution: null,
        legacyUnresolved: false,
        classifiedPolicyRev: null,
        cronId: null
      }
    }
    // Parent not here yet (it may live on another daemon, or simply arrive
    // later): start private + unowned and mark the row for one-time settlement.
    //
    // A parent that IS here but is itself `inherited_pending` only holds the same
    // placeholder, so copying it as `inherited` would look settled and drop this
    // row out of the settlement scan — leaving a deep chain that arrives
    // root-last stuck private forever. Stay pending; the recursive settlement
    // below reaches us when the real ancestor lands.
    const unsettledParent = parent.length !== 1 || parent[0]!.visibilitySource === 'inherited_pending'
    if (unsettledParent) {
      return {
        visibility: 'private',
        ownerIdentity: null,
        sharedWith: [],
        source: 'inherited_pending',
        externalProvider: null,
        externalScopeId: null,
        externalResolution: null,
        legacyUnresolved: false,
        classifiedPolicyRev: null,
        cronId: null
      }
    }
    return {
      visibility: parent[0]!.visibility as SessionVisibility,
      ownerIdentity: parent[0]!.ownerIdentity,
      sharedWith: inheritedSharedWith(parent[0]!),
      source: 'inherited',
      // A delegation child of a schedule's run follows the same schedule (§4.6).
      cronId: parent[0]!.cronId,
      externalProvider: parent[0]!.externalProvider,
      externalScopeId: parent[0]!.externalScopeId,
      externalResolution: parent[0]!.externalResolution as ExternalResolution | null,
      // Inherit the parent's provenance too: a child of a legacy-unresolvable
      // parent can never resolve either, and must not read as a new failure.
      legacyUnresolved: parent[0]!.legacyUnresolved,
      classifiedPolicyRev: parent[0]!.classifiedPolicyRev
    }
  }

  /**
   * §4.5 settlement: copy a settled session's visibility onto the descendants
   * that arrived before it.
   *
   * Recursive by level, because a whole chain can be waiting: a grandchild whose
   * own parent was still `inherited_pending` when it arrived is pending too, so
   * settling one level unblocks the next. Every level is the same CAS on
   * `visibilitySource`, which is what keeps it conditional and one-time — a
   * descendant its owner has meanwhile re-classified is `explicit` and left
   * alone: reconciliation never overwrites a human decision.
   */
  private async settlePendingChildren(tx: PrismaLike, parent: SessionMetaRecord): Promise<SessionMetaRecord[]> {
    const settled: SessionMetaRecord[] = []
    const seen = new Set<string>([parent.id])
    let frontier: string[] = [parent.id]
    while (frontier.length > 0) {
      const rows = await tx.$queryRaw<SessionMeta[]>(Prisma.sql`
        UPDATE "session_meta" SET
          "visibility" = ${parent.visibility}::"SessionVisibility",
          "ownerIdentity" = ${parent.ownerIdentity},
          "sharedWith" = ${inheritedSharedWith(parent)}::text[],
          "externalProvider" = ${parent.externalProvider},
          "externalScopeId" = ${parent.externalScopeId}::uuid,
          "externalResolution" = ${parent.externalResolution}::"ExternalResolution",
          "legacyUnresolved" = ${parent.legacyUnresolved},
          "classifiedPolicyRev" = ${parent.classifiedPolicyRev},
          "cronId" = ${parent.cronId}::uuid,
          "visibilitySource" = 'inherited'::"VisibilitySource",
          "visibilityRev" = "visibilityRev" + 1,
          "updatedAt" = CURRENT_TIMESTAMP
        WHERE "parentSessionId" = ANY(${frontier}::text[])
          AND "orgId" = ${parent.orgId}
          AND "visibilitySource" = 'inherited_pending'::"VisibilitySource"
        RETURNING *
      `)
      const next = rows.map((row) => row.id).filter((id) => !seen.has(id))
      for (const id of next) seen.add(id)
      settled.push(...rows.map(toRecord))
      frontier = next
    }
    return settled
  }

  /** Settle migration-marked descendants when a legacy shared root supplies its
   * first trusted scope after upgrade. Only pending rows from the same org and
   * provider move; explicit/private or contradictory rows stay fail-closed. */
  private async settleExternalDescendants(tx: PrismaLike, parent: SessionMetaRecord): Promise<SessionMetaRecord[]> {
    if (
      parent.externalProvider === null ||
      parent.externalScopeId === null ||
      parent.externalResolution !== 'settled'
    ) {
      return []
    }
    const rows = await tx.$queryRaw<SessionMeta[]>(Prisma.sql`
      WITH RECURSIVE descendants AS (
        SELECT child."id"
        FROM "session_meta" child
        WHERE child."parentSessionId" = ${parent.id} AND child."orgId" = ${parent.orgId}
          AND child."visibilitySource" IN ('inherited', 'inherited_pending')
        UNION
        SELECT child."id"
        FROM "session_meta" child
        JOIN descendants prior ON child."parentSessionId" = prior."id"
        WHERE child."orgId" = ${parent.orgId}
          AND child."visibilitySource" IN ('inherited', 'inherited_pending')
      )
      UPDATE "session_meta" s SET
        "visibility" = ${parent.visibility}::"SessionVisibility",
        "ownerIdentity" = NULL,
        "sharedWith" = '{}',
        "externalScopeId" = ${parent.externalScopeId}::uuid,
        "externalResolution" = 'settled'::"ExternalResolution",
        "classifiedPolicyRev" = ${parent.classifiedPolicyRev},
        "visibilityRev" = s."visibilityRev" + 1,
        "updatedAt" = CURRENT_TIMESTAMP
      FROM descendants d
      WHERE s."id" = d."id"
        AND s."orgId" = ${parent.orgId}
        AND s."externalProvider" = ${parent.externalProvider}
        AND s."externalResolution" = 'pending'::"ExternalResolution"
      RETURNING s.*
    `)
    return rows.map(toRecord)
  }

  /**
   * The other half of settlement: a child whose parent commits between our own
   * classification read and our commit stays `inherited_pending` forever unless
   * we re-check. Same CAS, so it is a no-op once anything else has settled the
   * row. Runs in its own transaction after the milestone commits.
   */
  private async settleFromParent(
    orgId: OrgId,
    sessionId: SessionId,
    parentSessionId: SessionId
  ): Promise<SessionMetaRecord[]> {
    return withAmbientTx(this.db, async (tx) => {
      // Same-org hop (see `setVisibility`): a parent claimed across the tenancy
      // boundary reads as absent, which is exactly the "parent not here yet"
      // case this settlement already handles by staying pending.
      const parent = await tx.$queryRaw<Array<ResolvedSessionClassification & { visibilitySource: string }>>(
        Prisma.sql`
          SELECT "visibility", "ownerIdentity", "sharedWith", "visibilitySource",
                 "externalProvider", "externalScopeId", "externalResolution",
                 "legacyUnresolved", "classifiedPolicyRev", "cronId"::text AS "cronId"
          FROM "session_meta"
          WHERE "id" = ${parentSessionId} AND "orgId" = ${orgId}
          FOR SHARE
        `
      )
      // Nothing to settle from a parent that is itself still waiting.
      if (parent.length !== 1 || parent[0]!.visibilitySource === 'inherited_pending') return []
      const rows = await tx.$queryRaw<SessionMeta[]>(Prisma.sql`
        UPDATE "session_meta" SET
          "visibility" = ${parent[0]!.visibility}::"SessionVisibility",
          "ownerIdentity" = ${parent[0]!.ownerIdentity},
          "sharedWith" = ${inheritedSharedWith(parent[0]!)}::text[],
          "externalProvider" = ${parent[0]!.externalProvider},
          "externalScopeId" = ${parent[0]!.externalScopeId}::uuid,
          "externalResolution" = ${parent[0]!.externalResolution}::"ExternalResolution",
          -- Provenance travels with the audience on BOTH inheritance paths, or a
          -- child that settles here after its parent was stamped legacy would
          -- look like a post-enable failure and degrade the policy for good.
          "legacyUnresolved" = ${parent[0]!.legacyUnresolved},
          "classifiedPolicyRev" = ${parent[0]!.classifiedPolicyRev},
          "cronId" = ${parent[0]!.cronId}::uuid,
          "visibilitySource" = 'inherited'::"VisibilitySource",
          "visibilityRev" = "visibilityRev" + 1,
          "updatedAt" = CURRENT_TIMESTAMP
        WHERE "id" = ${sessionId}
          AND "orgId" = ${orgId}
          AND "visibilitySource" = 'inherited_pending'::"VisibilitySource"
        RETURNING *
      `)
      if (rows.length !== 1) return []
      const self = toRecord(rows[0]!)
      // We just settled — anything that was waiting on US can settle now too, and a private
      // outcome converges the descendants that classified themselves (see `upsertMilestone`).
      const settled = await this.settlePendingChildren(tx, self)
      if (self.visibility === 'private') {
        settled.push(...(await this.tightenDescendants(tx, self, { includeExplicit: false })))
      }
      return [self, ...settled]
    })
  }

  async recordMilestone(ev: EventSessionInput): Promise<SessionMilestoneResult> {
    const { parentUnsettled, ...result } = await withAmbientTx(this.db, async (tx) => this.upsertMilestone(tx, ev))
    if (!result.recorded || !result.session) return result
    // Out-of-order arrival: our parent may have landed while we were writing.
    // Settling ourselves can in turn settle descendants that were waiting on us,
    // so they join the set the caller owes a §5.1 gate push.
    if (result.session.visibilitySource === 'inherited_pending' && result.session.parentSessionId) {
      const [self, ...descendants] = await this.settleFromParent(
        result.session.orgId,
        result.session.id,
        result.session.parentSessionId
      )
      if (self) return { ...result, session: self, settled: [...result.settled, ...descendants] }
      return result
    }
    // The same window for a row that classified ITSELF: our parent could have inserted AND
    // finished its descendant scan while this row was still invisible to it, so neither side
    // would revisit us. Re-run the parent's tightening now that we are committed — it is
    // idempotent, and a non-private parent leaves this row's own classification alone.
    if (parentUnsettled && result.session.parentSessionId) {
      const converged = await this.convergeFromParent(result.session.orgId, result.session.parentSessionId)
      if (converged.length > 0) {
        const self = converged.find((row) => row.id === result.session!.id)
        return {
          ...result,
          ...(self ? { session: self } : {}),
          settled: [...result.settled, ...converged.filter((row) => row.id !== result.session!.id)]
        }
      }
    }
    return result
  }

  /**
   * Post-commit half of §4.2 direct-destination convergence, mirroring `settleFromParent` for
   * rows that classify themselves: tightening only, never inheritance. Runs the parent's own
   * descendant rewrite, so it also catches siblings that raced through the same window.
   */
  private async convergeFromParent(orgId: OrgId, parentSessionId: SessionId): Promise<SessionMetaRecord[]> {
    return withAmbientTx(this.db, async (tx) => {
      // The parent may still be committing; the fence makes this recheck observe it.
      await lockSessionLineage(tx, [parentSessionId])
      const parent = await tx.$queryRaw<
        Array<{ visibility: string; ownerIdentity: string | null; sharedWith: string[]; visibilitySource: string }>
      >(
        Prisma.sql`
          SELECT "visibility", "ownerIdentity", "sharedWith", "visibilitySource"
          FROM "session_meta"
          WHERE "id" = ${parentSessionId} AND "orgId" = ${orgId}
          FOR SHARE
        `
      )
      // Still absent, still a placeholder, or not private: nothing to converge — and when it
      // settles later, its own milestone runs this rewrite from the other side.
      if (parent.length !== 1 || parent[0]!.visibilitySource === 'inherited_pending') return []
      if (parent[0]!.visibility !== 'private') return []
      return await this.tightenDescendants(
        tx,
        { id: parentSessionId, orgId, ownerIdentity: parent[0]!.ownerIdentity, sharedWith: parent[0]!.sharedWith },
        { includeExplicit: false }
      )
    })
  }

  private async upsertMilestone(
    tx: PrismaLike,
    ev: EventSessionInput
  ): Promise<SessionMilestoneResult & { parentUnsettled?: boolean }> {
    const endedAt = ev.phase === 'end' ? ev.at : undefined
    const lastActivityAt = ev.lastActivityAt ?? ev.at
    // No reply yet is stored as the epoch, so it never reads unread; null keeps an older daemon's activity rule.
    const lastReplyAt = ev.lastReplyAt === undefined ? null : (ev.lastReplyAt ?? new Date(0))
    // §4.2/§4.5 lineage fence, ahead of every row lock in this transaction: this row and its
    // parent may both be uncommitted, and no row lock can serialize two rows that do not exist
    // yet (`lockSessionLineage`). Own id included because this row may itself be a parent.
    await lockSessionLineage(tx, [ev.sessionId, ev.parentSessionId])
    // Webchat current-session fence: lock the durable conversation row BEFORE
    // the session upsert. Pointer maintenance (below), authorization reads
    // (which lock the same conversation row FOR UPDATE), and any concurrent
    // replacement-session insert all serialize here, in one lock order
    // (conversation → session_meta).
    const webchatConversationId =
      ev.platform === 'webchat' && ev.channel && UUID_RE.test(ev.channel) ? ev.channel : null
    if (webchatConversationId) {
      // Any participant's session serializes on the conversation row, removed members included (the lock only orders writes).
      await tx.$queryRaw(Prisma.sql`
        SELECT c."id" FROM "webchat_conversation" AS c
        WHERE c."id" = ${webchatConversationId}::uuid
          AND (
            c."agentId" = ${ev.agentId}::uuid
            OR EXISTS (
              SELECT 1 FROM "webchat_conversation_agent" AS p
              WHERE p."conversationId" = c."id" AND p."agentId" = ${ev.agentId}::uuid
            )
          )
        FOR UPDATE
      `)
    }
    const agent = await tx.agent.findUnique({ where: { id: ev.agentId }, select: { orgId: true } })
    if (!agent) return { recorded: false, session: null, settled: [] }
    const orgId = OrgId(agent.orgId)
    // Under an enforced limit a never-admitted id is admitted here first, as `session/admit` would; the lineage fence orders the two.
    const refused = await admitAtMilestone(tx, orgId, ev.agentId, ev.sessionId, this.sessionPolicyEnforcement)
    if (refused) return { recorded: false, session: null, settled: [], refused }
    const cls = await this.resolveClassification(tx, ev, orgId)
    // A legacy daemon row has no durable source binding. The migration marks
    // its Slack shape `pending`; a later trusted milestone may bind or settle it
    // exactly once. An explicit DIRECT row remains immutable, while an already
    // marked external candidate no longer treats its legacy visibility source as
    // ownership authority.
    const rebound = cls.externalProvider
      ? (
          await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
            UPDATE "session_meta" SET
              "visibility" = ${cls.visibility}::"SessionVisibility",
              "ownerIdentity" = NULL,
              "sharedWith" = '{}',
              "externalProvider" = ${cls.externalProvider},
              "externalScopeId" = ${cls.externalScopeId}::uuid,
              "externalResolution" = ${cls.externalResolution}::"ExternalResolution",
              "classifiedPolicyRev" = ${cls.classifiedPolicyRev},
              "visibilityRev" = "visibilityRev" + 1,
              "updatedAt" = CURRENT_TIMESTAMP
            WHERE "id" = ${ev.sessionId}
              AND "agentId" = ${ev.agentId}
              AND ("channel" IS NULL OR "channel" = ${ev.channel ?? null})
              AND (
                (
                  "externalProvider" IS NULL
                  AND "visibilitySource" <> 'explicit'::"VisibilitySource"
                  AND "visibility" = 'org'::"SessionVisibility"
                )
                OR (
                  "externalProvider" = ${cls.externalProvider}
                  AND "externalResolution" = 'pending'::"ExternalResolution"
                  AND ${cls.externalResolution === 'settled'}
                  AND ${cls.externalScopeId !== null}
                  AND ("externalScopeId" IS NULL OR "externalScopeId" = ${cls.externalScopeId}::uuid)
                )
              )
            RETURNING "id"
          `)
        ).length === 1
      : false
    const rows = await tx.$queryRaw<Array<SessionMeta & { firstRecord: boolean }>>(Prisma.sql`
      INSERT INTO "session_meta" (
        "id", "parentSessionId", "taskParentSessionId", "agentId", "launchId", "platform", "channel",
        "thread", "tenantScope", "phase", "link", "summary", "title", "status",
        "lastActivityAt", "lastReplyAt", "triggeredBy", "channelName", "triggeredByName", "hookKind",
        "threadUrl", "runtime", "model", "effort", "fastMode",
        "permissionMode", "outputMode", "daemonId", "contentSetId", "contentStoreId", "workspaceIsolation",
        "executorDaemonId", "stayedHomeReason", "orgId", "visibility",
        "ownerIdentity", "sharedWith", "visibilitySource", "externalProvider",
        "externalScopeId", "externalResolution", "legacyUnresolved",
        "classifiedPolicyRev", "cronId", "notesSource", "meeting", "startedAt", "endedAt", "updatedAt"
      ) VALUES (
        ${ev.sessionId}, ${ev.parentSessionId ?? null}, ${ev.taskParentSessionId ?? null}, ${ev.agentId},
        ${ev.launchId ?? null}, ${ev.platform ?? null}, ${ev.channel ?? null},
        ${ev.thread ?? null}, ${ev.transportScope ?? null}, ${ev.phase}::"SessionPhase", ${ev.link ?? null},
        ${ev.summary ?? null}, ${ev.title ?? null}, ${ev.status ?? null},
        ${lastActivityAt}, ${lastReplyAt}, ${ev.triggeredBy ?? null}, ${ev.channelName ?? null},
        ${ev.triggeredByName ?? null},
        -- Snapshot the hook KIND beside the trigger id, resolved in this same statement.
        -- The definition can be deleted and recreated; the session's own source cannot.
        (SELECT h."kind" FROM "hook_def" h WHERE h."id" = ${hookIdOfEvent(ev)}::uuid),
        ${ev.threadUrl ?? null},
        ${ev.runtime ?? null}, ${ev.model ?? null}, ${ev.effort ?? null},
        ${ev.fastMode ?? null}, ${ev.permissionMode ?? null},
        ${ev.outputMode ?? null}, ${ev.daemonId ?? null},
        -- Read from the reporting daemon's membership in this same statement, so the store the
        -- bodies are going to can never drift from the daemon it describes. The org-less pool's
        -- members provably share one data-plane store; an org set's member counts only when it
        -- reports a shared store, whose id is stamped beside it.
        (
          SELECT msm."setId" FROM "member_set_member" msm
          JOIN "member_set" ms ON ms."id" = msm."setId"
          JOIN "daemon" d ON d."id" = msm."daemonId"
          WHERE msm."daemonId" = ${ev.daemonId ?? null}::uuid
            AND (ms."orgId" IS NULL OR d."capabilities"->>'contentStore' IS NOT NULL)
        ),
        (
          SELECT (d."capabilities"->>'contentStore')::uuid FROM "daemon" d
          WHERE d."id" = ${ev.daemonId ?? null}::uuid
        ),
        ${ev.workspaceIsolation ?? null}::"WorkspaceIsolation",
        ${ev.executorDaemonId ?? null}::uuid, ${ev.stayedHomeReason ?? null},
        ${orgId},
        ${cls.visibility}::"SessionVisibility", ${cls.ownerIdentity}, ${cls.sharedWith}::text[],
        ${cls.source}::"VisibilitySource", ${cls.externalProvider},
        ${cls.externalScopeId}::uuid, ${cls.externalResolution}::"ExternalResolution",
        ${cls.legacyUnresolved}, ${cls.classifiedPolicyRev}, ${cls.cronId}::uuid,
        ${ev.notesSource ? JSON.stringify(ev.notesSource) : null}::jsonb, ${ev.meeting ?? false}, ${ev.at},
        ${endedAt ?? null}, CURRENT_TIMESTAMP
      )
      -- Visibility remains first-wins here. The narrow legacy pending → trusted
      -- external transition, when applicable, happened in the guarded UPDATE
      -- above and cannot overwrite an explicit or private row.
      ON CONFLICT ("id") DO UPDATE SET
        "parentSessionId" = COALESCE(
          "session_meta"."parentSessionId",
          EXCLUDED."parentSessionId"
        ),
        -- Unlike its lineage, a task's owner moves and clears: absent keeps it, null clears it.
        "taskParentSessionId" = CASE
          WHEN ${ev.taskParentSessionId !== undefined} THEN EXCLUDED."taskParentSessionId"
          ELSE "session_meta"."taskParentSessionId"
        END,
        "phase" = CASE
          WHEN "session_meta"."phase" IN ('problem', 'end') THEN "session_meta"."phase"
          WHEN EXCLUDED."phase" IN ('problem', 'end') THEN EXCLUDED."phase"
          WHEN "session_meta"."phase" = 'plan' AND EXCLUDED."phase" = 'start'
            THEN "session_meta"."phase"
          ELSE EXCLUDED."phase"
        END,
        "lastActivityAt" = EXCLUDED."lastActivityAt",
        -- A reply time never moves back; a report without one (an older daemon) returns the row to activity.
        "lastReplyAt" = CASE
          WHEN EXCLUDED."lastReplyAt" IS NULL THEN NULL
          ELSE GREATEST("session_meta"."lastReplyAt", EXCLUDED."lastReplyAt")
        END,
        "platform" = COALESCE(EXCLUDED."platform", "session_meta"."platform"),
        "channel" = COALESCE(EXCLUDED."channel", "session_meta"."channel"),
        "thread" = COALESCE(EXCLUDED."thread", "session_meta"."thread"),
        "tenantScope" = COALESCE(EXCLUDED."tenantScope", "session_meta"."tenantScope"),
        "link" = COALESCE(EXCLUDED."link", "session_meta"."link"),
        "summary" = COALESCE(EXCLUDED."summary", "session_meta"."summary"),
        "title" = COALESCE(EXCLUDED."title", "session_meta"."title"),
        "status" = COALESCE(EXCLUDED."status", "session_meta"."status"),
        "triggeredBy" = COALESCE(EXCLUDED."triggeredBy", "session_meta"."triggeredBy"),
        "channelName" = COALESCE(EXCLUDED."channelName", "session_meta"."channelName"),
        "triggeredByName" = COALESCE(
          EXCLUDED."triggeredByName",
          "session_meta"."triggeredByName"
        ),
        -- First non-null wins: a snapshot is a record of what fired the session, so a
        -- later report can fill it in but never rewrite it.
        "hookKind" = COALESCE("session_meta"."hookKind", EXCLUDED."hookKind"),
        "threadUrl" = COALESCE(EXCLUDED."threadUrl", "session_meta"."threadUrl"),
        "runtime" = COALESCE(EXCLUDED."runtime", "session_meta"."runtime"),
        "model" = CASE
          WHEN ${ev.model !== undefined} THEN EXCLUDED."model"
          ELSE "session_meta"."model"
        END,
        "effort" = COALESCE(EXCLUDED."effort", "session_meta"."effort"),
        "fastMode" = COALESCE(EXCLUDED."fastMode", "session_meta"."fastMode"),
        "permissionMode" = COALESCE(
          EXCLUDED."permissionMode",
          "session_meta"."permissionMode"
        ),
        "outputMode" = COALESCE(EXCLUDED."outputMode", "session_meta"."outputMode"),
        -- Content ownership is pinned by the first authenticated daemon that
        -- reports the session. A later milestone must not move daemon-local
        -- transcript/worktree provenance when the agent itself is reassigned.
        "daemonId" = COALESCE("session_meta"."daemonId", EXCLUDED."daemonId"),
        -- Filled only while the reporter IS the recorded content owner, so a milestone from a
        -- daemon that merely serves the agent now cannot claim this session's rows for its store.
        -- Null is a REAL value here (a private store), which is why this is not a COALESCE.
        "contentSetId" = CASE
          WHEN "session_meta"."daemonId" IS DISTINCT FROM EXCLUDED."daemonId"
            THEN "session_meta"."contentSetId"
          ELSE COALESCE("session_meta"."contentSetId", EXCLUDED."contentSetId")
        END,
        "contentStoreId" = CASE
          WHEN "session_meta"."daemonId" IS DISTINCT FROM EXCLUDED."daemonId"
            THEN "session_meta"."contentStoreId"
          ELSE COALESCE("session_meta"."contentStoreId", EXCLUDED."contentStoreId")
        END,
        "workspaceIsolation" = COALESCE(
          EXCLUDED."workspaceIsolation",
          "session_meta"."workspaceIsolation"
        ),
        -- One verdict in two columns: the half a report carries replaces the other; a report with neither leaves both.
        "executorDaemonId" = CASE
          WHEN EXCLUDED."executorDaemonId" IS NOT NULL THEN EXCLUDED."executorDaemonId"
          WHEN EXCLUDED."stayedHomeReason" IS NOT NULL THEN NULL
          ELSE "session_meta"."executorDaemonId"
        END,
        "stayedHomeReason" = CASE
          WHEN EXCLUDED."executorDaemonId" IS NOT NULL THEN NULL
          WHEN EXCLUDED."stayedHomeReason" IS NOT NULL THEN EXCLUDED."stayedHomeReason"
          ELSE "session_meta"."stayedHomeReason"
        END,
        "endedAt" = COALESCE(EXCLUDED."endedAt", "session_meta"."endedAt"),
        -- "notesSource" and "meeting" are set on insert only: a session is either from its first report or never.
        "updatedAt" = CURRENT_TIMESTAMP
      WHERE "session_meta"."agentId" = EXCLUDED."agentId"
      -- xmax is 0 only on a tuple this statement inserted; the ON CONFLICT update stamps it.
      RETURNING *, (xmax = 0) AS "firstRecord"
    `)
    if (rows.length !== 1) return { recorded: false, session: null, settled: [] }
    const session = toRecord(rows[0]!)
    const firstRecord = rows[0]!.firstRecord
    if (webchatConversationId && takesCurrentSession(webchatConversationId, session.thread)) {
      // Advance the pointer by identity alone; the startedAt guard keeps an older session's late re-emit from stealing it back.
      await tx.$executeRaw(Prisma.sql`
        UPDATE "webchat_conversation" AS c
        SET "currentSessionId" = ${session.id},
            "currentSessionRev" = c."currentSessionRev" + 1
        WHERE c."id" = ${webchatConversationId}::uuid
          AND c."agentId" = ${ev.agentId}::uuid
          AND c."currentSessionId" IS DISTINCT FROM ${session.id}
          AND (c."coordinatorResetBefore" IS NULL OR c."coordinatorResetBefore" < ${session.startedAt})
          AND NOT EXISTS (
            SELECT 1 FROM "session_meta" AS cur
            WHERE cur."id" = c."currentSessionId" AND cur."startedAt" >= ${session.startedAt}
          )
      `)
      // The reporting participant's own pointer (§3.1); a removed member's late event never reinstalls one.
      await tx.$executeRaw(Prisma.sql`
        UPDATE "webchat_conversation_agent" AS p
        SET "currentSessionId" = ${session.id},
            "currentSessionRev" = p."currentSessionRev" + 1
        WHERE p."conversationId" = ${webchatConversationId}::uuid
          AND p."agentId" = ${ev.agentId}::uuid
          AND p."removedAt" IS NULL
          AND p."currentSessionId" IS DISTINCT FROM ${session.id}
          AND NOT EXISTS (
            SELECT 1 FROM "webchat_conversation" AS c WHERE c."id" = p."conversationId"
              AND c."coordinatorResetBefore" >= ${session.startedAt}
          )
          AND NOT EXISTS (
            SELECT 1 FROM "session_meta" AS cur
            WHERE cur."id" = p."currentSessionId" AND cur."startedAt" >= ${session.startedAt}
          )
      `)
    }
    // A row that is itself waiting has only placeholder values, so it must not
    // settle anything: stamping a descendant `inherited` from a pending parent
    // would drop it out of the scan when the real ancestor finally lands.
    const settled =
      session.visibilitySource === 'inherited_pending' ? [] : await this.settlePendingChildren(tx, session)
    // Settlement alone only rewrites `inherited_pending` descendants, so a descendant that
    // classified ITSELF (a direct destination, §4.2) would stay org-visible under a private
    // parent purely because it arrived first. Converge it the way a §4.3 tighten would — its
    // own explicit re-classification survives, and a non-private parent changes nothing.
    if (session.visibility === 'private' && session.visibilitySource !== 'inherited_pending') {
      settled.push(...(await this.tightenDescendants(tx, session, { includeExplicit: false })))
    }
    if (rebound) settled.push(...(await this.settleExternalDescendants(tx, session)))
    // Keep the durable policy state aligned with the actual unresolved set.
    // A trusted retry may settle the final historical candidate after enable;
    // conversely, a new pending/invalid candidate must surface degradation.
    // resolveClassification share-locks the policy row until this transaction
    // commits, so a concurrent enable/disable cannot interleave.
    if (
      cls.externalProvider !== null &&
      cls.visibility === 'external' &&
      (cls.externalResolution !== 'settled' || rebound)
    ) {
      // Degradation is per row, not a count: history the migration could not bind
      // never settles, so counting it as a fault would pin the policy to
      // 'degraded' forever — and a count also lets a legacy row settling cancel
      // out a live post-enable failure, silently clearing the fault while it is
      // still there. Only an unresolved row that is NOT marked legacy degrades.
      // Same row predicate as `countExternalUnresolved`, so the state signal and
      // the owner-facing `hiddenSessions` diagnostic never disagree about which
      // rows are hidden.
      // Two ingests that both hold the share lock and both wait to write here would deadlock, so one
      // that is not alone on the row leaves the state to the next event that finds it free.
      const free = await tx.$queryRaw<Array<{ provider: string }>>(Prisma.sql`
        SELECT "provider" FROM "session_external_access_policy"
        WHERE "orgId" = ${orgId} AND "provider" = ${cls.externalProvider}
        FOR NO KEY UPDATE SKIP LOCKED
      `)
      if (free.length > 0)
        await tx.$executeRaw(Prisma.sql`
        UPDATE "session_external_access_policy" p
        SET "state" = CASE
              WHEN EXISTS (
                SELECT 1 FROM "session_meta" s
                WHERE s."orgId" = p."orgId"
                  AND s."externalProvider" = p."provider"
                  AND s."visibility" = 'external'::"SessionVisibility"
                  AND s."externalResolution" IN (
                    'pending'::"ExternalResolution", 'invalid'::"ExternalResolution"
                  )
                  AND NOT s."legacyUnresolved"
              ) THEN 'degraded'::"ExternalAccessPolicyState"
              ELSE 'enabled'::"ExternalAccessPolicyState"
            END,
            "updatedAt" = CURRENT_TIMESTAMP
        WHERE p."orgId" = ${orgId}
          AND p."provider" = ${cls.externalProvider}
          AND p."state" <> 'disabled'::"ExternalAccessPolicyState"
      `)
    }
    // Last statement, so the org's month row stays locked only until commit (org-session-policy.md).
    // An admitted session counted at admission; admit takes this id's lineage fence first too, so the check cannot race.
    // In this transaction, so an outbox replay of a committed milestone (a no-op) cannot lose it (mobile-push.md §3.2).
    if (session.platform === 'webchat' || session.taskParentSessionId) {
      await enqueueOrgPushTriggers(tx, this.pushTriggers, session.orgId, [session.taskParentSessionId ?? session.id])
    }
    if (firstRecord && !(await sessionAdmitted(tx, session.id))) await countSessionStart(tx, session.orgId)
    return { recorded: true, session, settled, ...(cls.parentUnsettled ? { parentUnsettled: true } : {}) }
  }

  async setActivityState(sessionId: SessionId, agentId: AgentId, state: ActivityState): Promise<boolean> {
    if (!this.pushTriggers.enabled) {
      const result = await this.db.sessionMeta.updateMany({
        where: { id: sessionId, agentId },
        data: { activityState: state }
      })
      return result.count === 1
    }
    return withAmbientTx(this.db, async (tx) => {
      const rows = await tx.$queryRaw<Array<{ orgId: string; taskParentSessionId: string | null; moved: boolean }>>(
        Prisma.sql`
          UPDATE "session_meta" AS s SET "activityState" = ${state}::"ActivityState", "updatedAt" = CURRENT_TIMESTAMP
          FROM (SELECT "id", "activityState" FROM "session_meta" WHERE "id" = ${sessionId} FOR UPDATE) AS prev
          WHERE s."id" = prev."id" AND s."agentId" = ${agentId}
          RETURNING s."orgId", s."taskParentSessionId", (prev."activityState" IS DISTINCT FROM s."activityState") AS "moved"
        `
      )
      const row = rows[0]
      if (!row) return false
      // Only the awaiting edge changes who is shown an approval (mobile-push.md §3.2).
      if (row.moved) {
        await enqueueOrgPushTriggers(tx, this.pushTriggers, row.orgId, [row.taskParentSessionId ?? sessionId])
      }
      return true
    })
  }

  async clearAwaitingPermissionForDaemon(daemonId: DaemonId): Promise<Array<{ id: SessionId; agentId: AgentId }>> {
    return withAmbientTx(this.db, async (tx) => {
      const rows = await tx.sessionMeta.findMany({
        where: { daemonId, activityState: 'awaiting_permission' },
        select: { id: true, agentId: true, orgId: true, taskParentSessionId: true }
      })
      if (rows.length === 0) return []
      await tx.sessionMeta.updateMany({
        where: { id: { in: rows.map((row) => row.id) }, activityState: 'awaiting_permission' },
        data: { activityState: 'idle' }
      })
      const byOrg = new Map<string, string[]>()
      for (const row of rows) {
        byOrg.set(row.orgId, [...(byOrg.get(row.orgId) ?? []), row.taskParentSessionId ?? row.id])
      }
      for (const [orgId, roots] of byOrg) await enqueueOrgPushTriggers(tx, this.pushTriggers, orgId, roots)
      return rows.map((row) => ({ id: SessionId(row.id), agentId: AgentId(row.agentId) }))
    })
  }

  async listPage(q: SessionPageQuery): Promise<SessionPageRecord> {
    if (queryAgentIds(q).length === 0) {
      return { sessions: [], total: q.includeTotal ? 0 : null, hasMore: false }
    }
    const pageWhere = pageWhereSql(q, true)
    const countWhere = pageWhereSql(q, false)
    const [rows, totalRows] = await Promise.all([
      this.db.$queryRaw<SessionMeta[]>(Prisma.sql`
        SELECT s.*
        FROM "session_meta" AS s
        ${pageWhere}
        ORDER BY s."lastActivityAt" DESC, s."startedAt" DESC, s."id" DESC
        LIMIT ${q.limit + 1}
      `),
      q.includeTotal
        ? this.db.$queryRaw<Array<{ count: bigint }>>(Prisma.sql`
            SELECT COUNT(*) AS count
            FROM "session_meta" AS s
            ${countWhere}
          `)
        : Promise.resolve(null)
    ])
    const total = totalRows ? Number(totalRows[0]?.count ?? 0n) : null
    const hasMore = rows.length > q.limit
    return {
      sessions: await this.hydrate(hasMore ? rows.slice(0, q.limit) : rows),
      total,
      hasMore
    }
  }

  async listConversationPage(q: SessionPageQuery): Promise<ConversationPageRecord> {
    if (queryAgentIds(q).length === 0) {
      return { conversations: [], total: q.includeTotal ? 0 : null, hasMore: false }
    }
    const N = Prisma.raw('n')
    const pageWhere = pageWhereSql(q, true)
    // The probe runs the caller's OWN predicate (org/agents/viewer/filters) on
    // the inner row — a newer row the caller cannot see must not suppress a
    // conversation they can (merged-conversation-view.md §5.2). Cursor excluded:
    // the probe asks about the whole authorized row set, not the current page.
    const probeWhere = pageWhereSql({ ...q, cursor: undefined }, false, N, 'cn')
    const countWhere = pageWhereSql(q, false)
    // Emit-at-max: a row yields its conversation only when no same-key row is
    // strictly greater under the full page tuple. Rows without a groupable key
    // (NULL channel or thread — cron/hook/dream and legacy shapes) are
    // singleton conversations and always emit.
    const emitAtMax = Prisma.sql`
      (
        s."channel" IS NULL OR s."thread" IS NULL
        OR NOT EXISTS (
          SELECT 1 FROM "session_meta" AS n
          ${probeWhere}
            AND ${conversationKeyJoinSql(N, S)}
            AND (n."lastActivityAt", n."startedAt", n."id") > (s."lastActivityAt", s."startedAt", s."id")
        )
      )
    `
    const [reps, totalRows] = await Promise.all([
      this.db.$queryRaw<SessionMeta[]>(Prisma.sql`
        SELECT s.*
        FROM "session_meta" AS s
        ${pageWhere} AND ${emitAtMax}
        ORDER BY s."lastActivityAt" DESC, s."startedAt" DESC, s."id" DESC
        LIMIT ${q.limit + 1}
      `),
      q.includeTotal
        ? this.db.$queryRaw<Array<{ count: bigint }>>(Prisma.sql`
            SELECT
              (
                SELECT COUNT(*) FROM (
                  SELECT DISTINCT COALESCE(s."platform", 'slack'), s."tenantScope", s."channel", s."thread"
                  FROM "session_meta" AS s
                  ${countWhere} AND s."channel" IS NOT NULL AND s."thread" IS NOT NULL
                ) AS grouped
              )
              + (
                SELECT COUNT(*) FROM "session_meta" AS s
                ${countWhere} AND (s."channel" IS NULL OR s."thread" IS NULL)
              ) AS count
          `)
        : Promise.resolve(null)
    ])
    const hasMore = reps.length > q.limit
    const page = hasMore ? reps.slice(0, q.limit) : reps
    const groupable = page.filter((r) => r.channel !== null && r.thread !== null)
    const membersByKey = new Map<string, SessionMeta[]>()
    if (groupable.length > 0) {
      // Membership is read over `memberAgentIds` — every agent the caller may see
      // when that is wider than the filter. Who took part is a property of the
      // conversation, and a client that learned it from the filtered rows would
      // lose a member the moment the filter hid it. The participant arm goes with
      // it: these rows are already inside a qualifying conversation, so re-testing
      // it here would only cost a probe per row. Which conversations qualify, and
      // in what order, stays on `agentIds` above.
      const memberWhere = pageWhereSql(
        {
          ...q,
          ...(q.memberAgentIds ? { agentIds: q.memberAgentIds, agentId: undefined } : {}),
          conversationAgentIds: undefined,
          cursor: undefined
        },
        false
      )
      const keyTuples = groupable.map(
        (r) => Prisma.sql`(${r.platform ?? 'slack'}, ${r.tenantScope ?? ''}, ${r.channel}, ${r.thread})`
      )
      const members = await this.db.$queryRaw<SessionMeta[]>(Prisma.sql`
        SELECT s.*
        FROM "session_meta" AS s
        ${memberWhere}
          AND s."channel" IS NOT NULL AND s."thread" IS NOT NULL
          AND (COALESCE(s."platform", 'slack'), COALESCE(s."tenantScope", ''), s."channel", s."thread")
            IN (${Prisma.join(keyTuples)})
        ORDER BY s."lastActivityAt" DESC, s."startedAt" DESC, s."id" DESC
      `)
      for (const row of members) {
        const key = conversationKeyOf(row)
        const bucket = membersByKey.get(key)
        if (bucket) bucket.push(row)
        else membersByKey.set(key, [row])
      }
    }
    // Collapse each conversation to the current session per agent: rows arrive
    // newest-first, so the first row seen for an agentId wins and superseded
    // ACP session rows drop out. The representative is by construction the
    // group's first row.
    const selected = new Set<string>(queryAgentIds(q))
    const collapsed = page.map((rep) => {
      const rows =
        rep.channel !== null && rep.thread !== null ? (membersByKey.get(conversationKeyOf(rep)) ?? [rep]) : [rep]
      const perAgent: SessionMeta[] = []
      const seen = new Set<string>()
      for (const row of rows) {
        if (seen.has(row.agentId)) continue
        seen.add(row.agentId)
        perAgent.push(row)
      }
      // `rows` are the returned ones; membership is the whole collapse. They part
      // company only under an agent filter, which is exactly when the difference
      // matters.
      return { rep, rows: perAgent.filter((row) => selected.has(row.agentId)), members: perAgent }
    })
    const hydrated = await this.hydrate(collapsed.flatMap((c) => c.rows))
    const byId = new Map(hydrated.map((rec) => [rec.id, rec]))
    // A multi-agent webchat conversation is titled by its primary participant (webchat-multi-agents.md §8), whoever spoke last.
    const multiAgent = collapsed.filter(
      (c) => c.rep.platform === 'webchat' && c.members.length > 1 && UUID_RE.test(c.rep.channel ?? '')
    )
    const primaries = new Map<string, string>()
    if (multiAgent.length > 0) {
      const rows = await this.db.$queryRaw<Array<{ conversationId: string; agentId: string }>>(Prisma.sql`
        SELECT p."conversationId"::text AS "conversationId", p."agentId"::text AS "agentId"
        FROM "webchat_conversation_agent" p
        JOIN "webchat_conversation" c ON c."id" = p."conversationId"
        WHERE p."role" = 'primary' AND p."removedAt" IS NULL
          AND (c."id", c."orgId") IN (${Prisma.join(multiAgent.map((c) => Prisma.sql`(${c.rep.channel}::uuid, ${c.rep.orgId})`))})
      `)
      for (const row of rows) primaries.set(row.conversationId, row.agentId)
    }
    const titleOf = (c: (typeof collapsed)[number]): { title: string | null } | Record<string, never> => {
      const primary = c.rep.platform === 'webchat' && c.rep.channel ? primaries.get(c.rep.channel) : undefined
      const row = primary ? c.members.find((member) => member.agentId === primary) : undefined
      if (row) return { title: presentedTitle(row) }
      // Elsewhere the conversation page renames its earliest-started member (the routes' representative), whose rename titles the row.
      const first = c.members.length > 1 ? earliestStarted(c.members) : undefined
      return first?.manualTitle ? { title: first.manualTitle } : {}
    }
    return {
      conversations: collapsed.map((c) => ({
        key: {
          platform: c.rep.platform ?? 'slack',
          tenantScope: c.rep.tenantScope,
          channel: c.rep.channel,
          thread: c.rep.thread
        },
        sessions: c.rows.map((row) => byId.get(SessionId(row.id))!).filter(Boolean),
        memberSessionIds: c.members.map((row) => row.id),
        ...titleOf(c)
      })),
      total: totalRows ? Number(totalRows[0]?.count ?? 0n) : null,
      hasMore
    }
  }

  async listConversationMembers(q: SessionFacetQuery, key: ConversationKey): Promise<SessionListRecord[]> {
    if (queryAgentIds(q).length === 0 || key.channel === null || key.thread === null) return []
    const where = pageWhereSql(q, false)
    const rows = await this.db.$queryRaw<SessionMeta[]>(Prisma.sql`
      SELECT s.*
      FROM "session_meta" AS s
      ${where}
        AND COALESCE(s."platform", 'slack') = ${key.platform}
        AND COALESCE(s."tenantScope", '') = ${key.tenantScope ?? ''}
        AND s."channel" = ${key.channel}
        AND s."thread" = ${key.thread}
      ORDER BY s."lastActivityAt" DESC, s."startedAt" DESC, s."id" DESC
    `)
    const perAgent: SessionMeta[] = []
    const seen = new Set<string>()
    for (const row of rows) {
      if (seen.has(row.agentId)) continue
      seen.add(row.agentId)
      perAgent.push(row)
    }
    return this.hydrate(perAgent)
  }

  async markRead(userId: string, sessionIds: SessionId[], at: Date): Promise<void> {
    if (sessionIds.length === 0) return
    const write = async (tx: PrismaLike) => {
      await tx.$executeRaw`
        INSERT INTO "session_read_state" ("userId", "sessionId", "readAt")
        SELECT ${userId}, id, ${at} FROM unnest(${sessionIds}::text[]) AS id
        ON CONFLICT ("userId", "sessionId")
        DO UPDATE SET "readAt" = GREATEST("session_read_state"."readAt", EXCLUDED."readAt")`
      // Only conversations with a notice for this member re-evaluate, so ordinary marking costs one indexed read.
      await enqueueReadPushTriggers(tx, this.pushTriggers, userId, sessionIds)
    }
    if (!this.pushTriggers.enabled) return write(this.db)
    await withAmbientTx(this.db, write)
  }

  async unreadAmong(userId: string, sessionIds: string[]): Promise<Set<string>> {
    if (sessionIds.length === 0) return new Set()
    // A session is unread once its agent replied after the member last read it, a coordinator's tasks included.
    const rows = await this.db.$queryRaw<{ id: string }[]>`
      SELECT s."id"
      FROM "session_read_state" r
      JOIN "session_meta" s ON s."id" = r."sessionId"
      WHERE r."userId" = ${userId}
        AND s."id" = ANY(${sessionIds}::text[])
        AND ${UNREAD_ACTIVITY_SQL} > r."readAt"`
    return new Set(rows.map((row) => row.id))
  }

  async pullRequestLinkedAmong(orgId: OrgId, sessionIds: string[]): Promise<Set<string>> {
    if (sessionIds.length === 0) return new Set()
    const rows = await this.db.$queryRaw<{ sessionId: string }[]>`
      SELECT r."sessionId"
      FROM "hook_run" r
      WHERE r."orgId" = ${orgId}
        AND r."sessionId" = ANY(${sessionIds}::text[])
        AND r."subjectKind" = 'pull_request'
        AND r."pullNumber" IS NOT NULL
      UNION
      SELECT p."sessionId"
      FROM "session_pull_request" p
      WHERE p."orgId" = ${orgId}
        AND p."sessionId" = ANY(${sessionIds}::text[])
        AND p."provider" = 'github'`
    return new Set(rows.map((row) => row.sessionId))
  }

  async orgHasAny(orgId: OrgId): Promise<boolean> {
    const row = await this.db.sessionMeta.findFirst({ where: { orgId }, select: { id: true } })
    return row !== null
  }

  async orgHasOwnDaemonReply(orgId: OrgId): Promise<boolean> {
    // Output tokens stand in only where no reply time is reported; the epoch is webchat's explicit "no reply yet".
    const rows = await this.db.$queryRaw<Array<{ answered: boolean }>>`
      SELECT EXISTS (
        SELECT 1
        FROM "daemon" d
        JOIN "session_meta" s ON s."daemonId" = d."id" AND s."orgId" = d."orgId"
        LEFT JOIN "session_usage" u ON u."agentId" = s."agentId" AND u."sessionId" = s."id"
        WHERE d."orgId" = ${orgId}
          AND (s."lastReplyAt" > to_timestamp(0) OR (s."lastReplyAt" IS NULL AND u."outputTokens" > 0))
      ) AS "answered"`
    return rows[0]?.answered === true
  }

  async latestSessionIdForAgent(orgId: OrgId, agentId: AgentId): Promise<SessionId | null> {
    // Same tie-break as every session listing, so "latest" means one thing across the CP.
    const row = await this.db.sessionMeta.findFirst({
      where: { orgId, agentId },
      orderBy: [{ lastActivityAt: 'desc' }, { startedAt: 'desc' }, { id: 'desc' }],
      select: { id: true }
    })
    return row ? SessionId(row.id) : null
  }

  async executorForKey(agentId: AgentId, key: SessionKey): Promise<ExecutorHint | null> {
    // An observation is at least as fresh as the prepare that ran the session, so it answers whenever there is one, null included.
    const hint = await this.db.sessionExecutorHint.findUnique({
      where: { agentId_sessionKey: { agentId, sessionKey: sessionKeyStr(key) } },
      select: { executorDaemonId: true, strategy: true }
    })
    if (hint)
      return hint.executorDaemonId
        ? { executorDaemonId: DaemonId(hint.executorDaemonId), strategy: hint.strategy }
        : null
    // Keys last seen before observations were kept: newest row wins, the same tie-break as every session listing.
    const row = await this.db.sessionMeta.findFirst({
      where: {
        agentId,
        platform: key.platform,
        channel: key.channel,
        thread: key.thread ?? null,
        executorDaemonId: { not: null }
      },
      orderBy: [{ lastActivityAt: 'desc' }, { startedAt: 'desc' }, { id: 'desc' }],
      select: { executorDaemonId: true }
    })
    return row?.executorDaemonId ? { executorDaemonId: DaemonId(row.executorDaemonId), strategy: null } : null
  }

  async recordExecutorObservation(o: ExecutorObservation): Promise<void> {
    // A report wins a tie: it comes from the holder after the prepare it describes, never before.
    const newer = o.source === 'report' ? Prisma.sql`<=` : Prisma.sql`<`
    const sessionKey = sessionKeyStr(o.key)
    // Stayed home only overwrites: a key that never ran remote needs no row, and one would exist for every session otherwise.
    if (o.executorDaemonId === null) {
      await this.db.$executeRaw(Prisma.sql`
        UPDATE "session_executor_hint" SET "executorDaemonId" = NULL, "observedAt" = ${o.at}
        WHERE "agentId" = ${o.agentId}::uuid AND "sessionKey" = ${sessionKey} AND "observedAt" ${newer} ${o.at}
      `)
      return
    }
    // A session keeps its birth strategy wherever it moves, so an observation without one keeps the recorded one.
    await this.db.$executeRaw(Prisma.sql`
      INSERT INTO "session_executor_hint" ("agentId", "sessionKey", "executorDaemonId", "strategy", "observedAt")
      VALUES (${o.agentId}::uuid, ${sessionKey}, ${o.executorDaemonId}::uuid, ${o.strategy ?? null}, ${o.at})
      ON CONFLICT ("agentId", "sessionKey") DO UPDATE
        SET "executorDaemonId" = EXCLUDED."executorDaemonId", "observedAt" = EXCLUDED."observedAt",
          "strategy" = COALESCE(EXCLUDED."strategy", "session_executor_hint"."strategy")
        WHERE "session_executor_hint"."observedAt" ${newer} EXCLUDED."observedAt"
    `)
  }

  async listFacets(q: SessionFacetQuery): Promise<SessionFacetIndex> {
    if (queryAgentIds(q).length === 0) return { agents: [], integrations: [], channels: [], triggers: [] }

    const agentQuery = { ...q }
    delete agentQuery.agentId
    // The agent facet answers "who else could I pick", so it drops the agent
    // filter in BOTH its forms — leaving the participant arm would only ever
    // return the agents already selected.
    delete agentQuery.conversationAgentIds
    const integrationQuery = { ...q }
    delete integrationQuery.integration
    const channelQuery = { ...q }
    delete channelQuery.channel
    delete channelQuery.platform
    const triggerQuery = { ...q }
    delete triggerQuery.triggeredBy
    delete triggerQuery.hookTriggerIds
    delete triggerQuery.hookTriggerInstallationChannel

    const integrationFacet = integrationFacetSql(q.codeHostHookIds ?? {})
    const [agents, integrations, channels, triggers] = await Promise.all([
      this.db.$queryRaw<SessionAgentFacetDbRow[]>(Prisma.sql`
        SELECT DISTINCT s."agentId"
        FROM "session_meta" AS s
        ${pageWhereSql(agentQuery, false)}
        ORDER BY s."agentId"
      `),
      this.db.$queryRaw<SessionFacetDbRow[]>(Prisma.sql`
        SELECT
          "id", "agentId", "platform", "channel", "triggeredBy",
          "channelName", "triggeredByName", "hookKind", "lastActivityAt", "startedAt"
        FROM (
          SELECT DISTINCT ON ("facetValue")
            "id", "agentId", "platform", "channel", "triggeredBy",
            "channelName", "triggeredByName", "hookKind", "lastActivityAt", "startedAt"
          FROM (
            SELECT
              s."id", s."agentId", s."platform", s."channel", s."triggeredBy",
              s."channelName", s."triggeredByName", s."hookKind", s."lastActivityAt", s."startedAt",
              ${integrationFacet} AS "facetValue"
            FROM "session_meta" AS s
            ${pageWhereSql(integrationQuery, false)}
          ) AS filtered
          ORDER BY "facetValue", "lastActivityAt" DESC, "startedAt" DESC, "id" DESC
        ) AS latest
        ORDER BY "lastActivityAt" DESC, "startedAt" DESC, "id" DESC
      `),
      this.db.$queryRaw<SessionFacetDbRow[]>(Prisma.sql`
        SELECT
          "id", "agentId", "platform", "channel", "triggeredBy",
          "channelName", "triggeredByName", "hookKind", "lastActivityAt", "startedAt"
        FROM (
          SELECT DISTINCT ON (s."channel")
            s."id", s."agentId", s."platform", s."channel", s."triggeredBy",
            s."channelName", s."triggeredByName", s."hookKind", s."lastActivityAt", s."startedAt"
          FROM "session_meta" AS s
          ${pageWhereSql(channelQuery, false)}
            AND s."channel" IS NOT NULL
            AND s."channel" <> ''
          ORDER BY s."channel", s."lastActivityAt" DESC, s."startedAt" DESC, s."id" DESC
        ) AS latest
        ORDER BY "lastActivityAt" DESC, "startedAt" DESC, "id" DESC
      `),
      this.db.$queryRaw<SessionTriggerFacetDbRow[]>(Prisma.sql`
        SELECT
          "id", "agentId", "platform", "channel", "triggeredBy",
          "channelName", "triggeredByName", "hookKind", "lastActivityAt", "startedAt",
          "parentSessionId", "ownerIdentity"
        FROM (
          SELECT DISTINCT ON (${starterSql(S)})
            s."id", s."agentId", s."platform", s."channel", s."triggeredBy",
            s."channelName", s."triggeredByName", s."hookKind", s."parentSessionId", s."ownerIdentity", s."lastActivityAt", s."startedAt"
          FROM "session_meta" AS s
          ${pageWhereSql(triggerQuery, false)}
            AND s."triggeredBy" IS NOT NULL
            AND s."triggeredBy" <> ''
          ORDER BY ${starterSql(S)}, s."lastActivityAt" DESC, s."startedAt" DESC, s."id" DESC
        ) AS latest
        ORDER BY "lastActivityAt" DESC, "startedAt" DESC, "id" DESC
      `)
    ])
    return {
      agents: agents.map((row) => AgentId(row.agentId)),
      integrations: integrations.map(toFacetRecord),
      channels: channels.map(toFacetRecord),
      triggers: triggers.map(toTriggerFacetRecord)
    }
  }

  async conversationsIn(q: SessionFacetQuery, channels: readonly string[]): Promise<SessionConversationRecord[]> {
    if (channels.length === 0 || queryAgentIds(q).length === 0) return []
    const rows = await this.db.$queryRaw<
      { channel: string; platform: string; channelName: string | null }[]
    >(Prisma.sql`
      SELECT
        s."channel",
        COALESCE(s."platform", 'slack') AS "platform",
        (array_agg(s."channelName" ORDER BY s."lastActivityAt" DESC, s."startedAt" DESC, s."id" DESC)
          FILTER (WHERE s."channelName" IS NOT NULL))[1] AS "channelName"
      FROM "session_meta" AS s
      ${pageWhereSql(q, false)}
        AND s."channel" IN (${Prisma.join([...new Set(channels)])})
      GROUP BY s."channel", COALESCE(s."platform", 'slack')
    `)
    return rows.map((row) => ({ channel: row.channel, platform: row.platform, channelName: row.channelName }))
  }

  async list(q: SessionQuery): Promise<SessionListRecord[]> {
    const rows = await this.db.sessionMeta.findMany({
      where: pagedWhere(q),
      orderBy: SESSION_ORDER,
      ...(q.limit ? { take: q.limit } : {})
    })
    return this.hydrate(rows)
  }

  async get(orgId: OrgId, id: SessionId): Promise<SessionMetaRecord | null> {
    // The org filter rides the unique lookup (extended where): a cross-org id
    // is indistinguishable from a missing row (org-scoped-data-layer.md §3).
    const s = await this.db.sessionMeta.findUnique({ where: { id, orgId } })
    return s ? toRecord(s) : null
  }

  async setManualTitle(orgId: OrgId, id: SessionId, title: string | null): Promise<SessionMetaRecord | null> {
    // Activity order is untouched: a rename is not activity in the conversation.
    const { count } = await this.db.sessionMeta.updateMany({ where: { id, orgId }, data: { manualTitle: title } })
    return count === 0 ? null : this.get(orgId, id)
  }

  async latestConversationSession(
    orgId: OrgId,
    agentId: AgentId | readonly AgentId[],
    conversation: { platform: string; tenantScope: string | null; channel: string }
  ): Promise<SessionMetaRecord | null> {
    const { platform, tenantScope, channel } = conversation
    const agentIds: AgentId[] = typeof agentId === 'string' ? [agentId] : [...agentId]
    if (agentIds.length === 0) return null
    // A legacy null platform is Slack, as in conversationKeyJoinSql.
    const platformWhere = platform === 'slack' ? { OR: [{ platform }, { platform: null }] } : { platform }
    const s = await this.db.sessionMeta.findFirst({
      where: { orgId, agentId: { in: agentIds }, channel, tenantScope, parentSessionId: null, ...platformWhere },
      orderBy: [{ startedAt: 'desc' }, { id: 'desc' }]
    })
    return s ? toRecord(s) : null
  }

  async getUnscoped(id: SessionId): Promise<SessionMetaRecord | null> {
    const s = await this.db.sessionMeta.findUnique({ where: { id } })
    return s ? toRecord(s) : null
  }

  async markContentPurged(
    agentId: AgentId,
    sessionIds: SessionId[],
    reason: string,
    at: Date,
    recordedBy?: DaemonId
  ): Promise<{ marked: SessionId[]; alreadyPurged: number }> {
    if (sessionIds.length === 0) return { marked: [], alreadyPurged: 0 }
    // `contentPurgedAt: null` in the predicate is what makes the stamp first-wins
    // under at-least-once delivery: a duplicate report matches nothing and the
    // console keeps showing the date the content actually went away. RETURNING
    // (via updateManyAndReturn) reports exactly what this call changed, so the
    // handler can distinguish "newly purged" from "already known" for its log.
    const rows = await this.db.sessionMeta.updateManyAndReturn({
      where: {
        id: { in: sessionIds },
        agentId,
        contentPurgedAt: null,
        ...(recordedBy !== undefined ? { daemonId: recordedBy } : {})
      },
      data: { contentPurgedAt: at, contentPurgedReason: reason },
      select: { id: true }
    })
    const marked = rows.map((row) => SessionId(row.id))
    // Everything the reporter claimed that this call did not stamp: a row already
    // purged, or one bound to another agent (a session id is only a purge claim
    // for the agent it is bound to). Counted together deliberately — the daemon
    // is told nothing either way, since both outcomes settle the same receipt.
    return { marked, alreadyPurged: sessionIds.length - marked.length }
  }

  async listExternalScopes(q: SessionFilterQuery): Promise<ExternalScopeRecord[]> {
    if (queryAgentIds(q).length === 0) return []
    // Over the MEMBERSHIP agents, not the filtered ones. The scopes resolved here
    // become the viewer snapshot every later query is authorized against, so a
    // scope missed here is a row the membership query cannot admit — a member
    // dropped for having been filtered out, not for being invisible.
    const unrestricted = {
      ...q,
      ...(q.memberAgentIds ? { agentIds: q.memberAgentIds, agentId: undefined } : {})
    }
    delete unrestricted.viewer
    delete unrestricted.cursor
    const rows = await this.db.$queryRaw<ExternalScope[]>(Prisma.sql`
      SELECT DISTINCT scope.*
      FROM "session_meta" s
      JOIN "external_scope" scope
        ON scope."id" = s."externalScopeId"
       AND scope."orgId" = s."orgId"
       AND scope."provider" = s."externalProvider"
      ${pageWhereSql(unrestricted, false)}
        AND s."visibility" = 'external'::"SessionVisibility"
        AND s."externalResolution" = 'settled'::"ExternalResolution"
        AND scope."revokedAt" IS NULL
      ORDER BY scope."id"
    `)
    return rows.map(toExternalScopeRecord)
  }

  async getExternalScopes(ids: string[]): Promise<ExternalScopeRecord[]> {
    if (ids.length === 0) return []
    const rows = await this.db.externalScope.findMany({ where: { id: { in: ids } } })
    return rows.map(toExternalScopeRecord)
  }

  async externalScopeName(orgId: OrgId, provider: string, scopeId: string): Promise<string | null> {
    const named = await this.db.sessionMeta.findFirst({
      where: {
        orgId,
        platform: provider,
        externalProvider: provider,
        externalScopeId: scopeId,
        externalResolution: 'settled',
        channelName: { not: null },
        externalScope: { is: { orgId, provider, resourceKind: { in: ['channel', 'conversation'] }, revokedAt: null } }
      },
      select: { channelName: true },
      orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }]
    })
    return named?.channelName?.trim() || null
  }

  async getExternalAccessPolicy(orgId: OrgId, provider: string): Promise<SessionExternalAccessPolicyRecord | null> {
    const policy = await this.db.sessionExternalAccessPolicy.findUnique({
      where: { orgId_provider: { orgId, provider } }
    })
    return policy ? toExternalPolicyRecord(policy) : null
  }

  async countExternalUnresolved(orgId: OrgId, provider: string): Promise<number> {
    return this.db.sessionMeta.count({
      where: {
        orgId,
        externalProvider: provider,
        visibility: 'external',
        externalResolution: { in: ['pending', 'invalid'] }
      }
    })
  }

  async setExternalAccessEnabled(
    orgId: OrgId,
    provider: string,
    enabled: boolean
  ): Promise<{
    policy: SessionExternalAccessPolicyRecord
    hiddenSessions: number
    affected: SessionMetaRecord[]
  }> {
    return withAmbientTx(this.db, async (tx) => {
      await tx.sessionExternalAccessPolicy.upsert({
        where: { orgId_provider: { orgId, provider } },
        create: { orgId, provider },
        update: {}
      })
      const locked = await tx.$queryRaw<SessionExternalAccessPolicy[]>(Prisma.sql`
        SELECT * FROM "session_external_access_policy"
        WHERE "orgId" = ${orgId} AND "provider" = ${provider}
        FOR UPDATE
      `)
      const current = locked[0]!
      const alreadyEnabled = current.state !== 'disabled'
      if (enabled === alreadyEnabled) {
        const hiddenSessions = await tx.sessionMeta.count({
          where: {
            orgId,
            externalProvider: provider,
            visibility: 'external',
            externalResolution: { in: ['pending', 'invalid'] }
          }
        })
        return { policy: toExternalPolicyRecord(current), hiddenSessions, affected: [] }
      }
      const targetRev = current.currentRev + 1n
      if (!enabled) {
        const policy = await tx.sessionExternalAccessPolicy.update({
          where: { orgId_provider: { orgId, provider } },
          data: { state: 'disabled', currentRev: targetRev }
        })
        const hiddenSessions = await tx.sessionMeta.count({
          where: {
            orgId,
            externalProvider: provider,
            visibility: 'external',
            externalResolution: { in: ['pending', 'invalid'] }
          }
        })
        return { policy: toExternalPolicyRecord(policy), hiddenSessions, affected: [] }
      }

      // Fence first in this transaction. Every supported candidate below is
      // then classified at the target revision before the transition commits;
      // unresolved legacy history remains external and therefore unreadable.
      await tx.sessionExternalAccessPolicy.update({
        where: { orgId_provider: { orgId, provider } },
        data: {
          state: 'enabling',
          currentRev: targetRev,
          readFenceRev: current.readFenceRev ?? targetRev
        }
      })
      const affectedRows = await tx.$queryRaw<SessionMeta[]>(Prisma.sql`
        UPDATE "session_meta"
        SET "visibility" = 'external'::"SessionVisibility",
            "classifiedPolicyRev" = ${targetRev},
            "visibilityRev" = "visibilityRev" + 1,
            "updatedAt" = CURRENT_TIMESTAMP
        WHERE "orgId" = ${orgId}
          AND "externalProvider" = ${provider}
          AND (
            "visibility" <> 'external'::"SessionVisibility"
            OR "classifiedPolicyRev" IS DISTINCT FROM ${targetRev}
          )
        RETURNING *
      `)
      const hiddenSessions = await tx.sessionMeta.count({
        where: {
          orgId,
          externalProvider: provider,
          visibility: 'external',
          externalResolution: { in: ['pending', 'invalid'] }
        }
      })
      // Whatever is unresolved at this instant is history the migration could not
      // bind — expected and hidden, but not a fault. Mark those rows so only a
      // candidate that fails to resolve LATER degrades the policy. Marking the
      // rows (rather than remembering how many there were) is what keeps a live
      // failure visible after a legacy row settles. The count itself stays
      // reportable as `hiddenSessions`. Re-enabling re-stamps from scratch: a row
      // that settled in between is cleared by the same statement.
      await tx.$executeRaw(Prisma.sql`
        UPDATE "session_meta"
        SET "legacyUnresolved" = "externalResolution" IN (
              'pending'::"ExternalResolution", 'invalid'::"ExternalResolution"
            )
        WHERE "orgId" = ${orgId}
          AND "externalProvider" = ${provider}
      `)
      const policy = await tx.sessionExternalAccessPolicy.update({
        where: { orgId_provider: { orgId, provider } },
        data: { state: 'enabled' }
      })
      return {
        policy: toExternalPolicyRecord(policy),
        hiddenSessions,
        affected: affectedRows.map(toRecord)
      }
    })
  }

  async taskLockedSessions(
    orgId: OrgId,
    agentId: AgentId
  ): Promise<
    Array<{ id: SessionId; daemonId: string | null; contentSetId: string | null; contentStoreId: string | null }>
  > {
    const rows = await this.db.sessionMeta.findMany({
      where: { orgId, agentId, taskParentSessionId: { not: null } },
      select: { id: true, daemonId: true, contentSetId: true, contentStoreId: true },
      orderBy: { id: 'asc' }
    })
    return rows.map((row) => ({ ...row, id: SessionId(row.id) }))
  }

  async releaseTaskLocks(orgId: OrgId, agentId: AgentId, sessionIds: readonly SessionId[]): Promise<number> {
    if (sessionIds.length === 0) return 0
    const { count } = await this.db.sessionMeta.updateMany({
      where: { orgId, agentId, id: { in: [...sessionIds] }, taskParentSessionId: { not: null } },
      data: { taskParentSessionId: null }
    })
    return count
  }

  async listChildren(
    parentSessionId: SessionId,
    agentIds: AgentId[],
    viewer?: SessionFilterQuery['viewer']
  ): Promise<SessionMetaRecord[]> {
    if (agentIds.length === 0) return []
    const viewerArm = sessionViewerSql(viewer)
    const rows = viewerArm
      ? await this.db.$queryRaw<SessionMeta[]>(Prisma.sql`
          SELECT s.* FROM "session_meta" s
          WHERE (s."parentSessionId" = ${parentSessionId} OR s."taskParentSessionId" = ${parentSessionId})
            AND s."agentId" IN (${Prisma.join(agentIds)})
            AND ${viewerArm}
          ORDER BY s."startedAt" ASC, s."id" ASC
        `)
      : await this.db.sessionMeta.findMany({
          // A threaded task is its owner's child too, by the owner it has now (auto-session-mode.md §6.2).
          where: {
            OR: [{ parentSessionId }, { taskParentSessionId: parentSessionId }],
            agentId: { in: agentIds }
          },
          orderBy: [{ startedAt: 'asc' }, { id: 'asc' }]
        })
    return rows.map(toRecord)
  }

  /** §4.3 reclassification and member list with the §4.5 cascades, each scanned lock-then-scan to a fixpoint. */
  async setVisibility(
    orgId: OrgId,
    sessionId: SessionId,
    visibility: SessionVisibility,
    authorize?: (row: {
      visibility: SessionVisibility
      ownerIdentity: string | null
      externalProvider: string | null
      thread: string | null
      platform: string
      taskParentSessionId: string | null
    }) => boolean,
    requested?: { sharedWith?: readonly string[]; actorUserId: string }
  ): Promise<SessionVisibilityChange> {
    return withAmbientTx(this.db, async (tx) => {
      // Membership before any session lock, as member removal takes them, so a departed id is dropped or pruned after.
      const sharedWith = requested?.sharedWith
        ? (await lockResourceWriteMemberships(tx, { orgId, visibility: 'org', ...requested })).sharedWith
        : undefined
      // Same fence as ingest, before this transaction's first row lock: the cascade below scans
      // for children, and a child whose row is still uncommitted is invisible to that scan.
      await lockSessionLineage(tx, [sessionId])
      const locked = await tx.$queryRaw<
        Array<{
          visibility: string
          ownerIdentity: string | null
          externalProvider: string | null
          thread: string | null
          platform: string
          agentId: string
          taskParentSessionId: string | null
          sharedWith: string[]
        }>
      >(Prisma.sql`
        SELECT "visibility", "ownerIdentity", "externalProvider", "thread", "platform", "agentId", "taskParentSessionId",
               "sharedWith"
        FROM "session_meta" WHERE "id" = ${sessionId} AND "orgId" = ${orgId} FOR UPDATE
      `)
      // The org fence rides the row-lock read, so a cross-org id takes the same
      // silent no-op exit as a missing row — never the `forbidden: true` the
      // immutable-audience guard below would answer, which would confirm it
      // exists (org-scoped-data-layer.md §3).
      if (locked.length !== 1) return { affected: [] }
      const current = {
        visibility: locked[0]!.visibility as SessionVisibility,
        ownerIdentity: locked[0]!.ownerIdentity,
        externalProvider: locked[0]!.externalProvider,
        thread: locked[0]!.thread,
        platform: locked[0]!.platform,
        // A task adopted after the route's read is locked by the time this write holds the row (auto-session-mode.md §6.2).
        taskParentSessionId: locked[0]!.taskParentSessionId
      }
      // Re-authorize against the LOCKED row, not the one the route read. An
      // ancestor cascade committing in between can re-own this session, and the
      // former owner's in-flight request must not still widen it.
      if (authorize && !authorize(current)) return { affected: [], forbidden: true }
      // Shared inputs, an agent's editors and a schedule's audience have no owner to change them; keep this guard even for callers that omit `authorize`.
      if (
        current.externalProvider !== null ||
        visibility === 'external' ||
        current.visibility === 'editors' ||
        visibility === 'editors' ||
        current.visibility === 'schedule' ||
        visibility === 'schedule'
      ) {
        return { affected: [], forbidden: true }
      }
      const storedList = normalizeSharedWith(locked[0]!.sharedWith)
      const list = sharedWith === undefined ? storedList : normalizeSharedWith(sharedWith)
      const listChanged = list.length !== storedList.length || list.some((userId, i) => userId !== storedList[i])
      const ownerIdentity = current.ownerIdentity
      const wholeLineage = current.platform === 'webchat' && isCoordinatorCoordinate(current.thread)
      if (current.visibility === visibility && !listChanged) return { affected: [] }
      const changes = permissionChanges(
        { visibility: current.visibility, sharedWith: storedList },
        { visibility, sharedWith: list }
      )
      await tx.auditEvent.create({
        data: {
          orgId,
          agentId: locked[0]!.agentId,
          actorUserId: requested?.actorUserId,
          kind: 'session_visibility_change',
          details: { sessionId, platform: current.platform },
          changes
        }
      })
      if (current.visibility === visibility) {
        // A list change leaves the capture gate as it was: no revision, no push (§5.1).
        const root = await tx.$queryRaw<SessionMeta[]>(Prisma.sql`
          UPDATE "session_meta" SET
            "sharedWith" = ${list}::text[],
            -- A row that took its parent's audience keeps its owner's own list from then on (§4.5).
            "visibilitySource" = CASE
              WHEN "visibility" = 'private'::"SessionVisibility" AND "visibilitySource" = 'inherited'::"VisibilitySource"
                THEN 'explicit'::"VisibilitySource"
              ELSE "visibilitySource"
            END,
            "updatedAt" = CURRENT_TIMESTAMP
          WHERE "id" = ${sessionId} AND "orgId" = ${orgId}
          RETURNING *
        `)
        const listed = root.map(toRecord)
        // An `org` row keeps its list for a later tightening; only a private one's reaches its lineage.
        if (visibility !== 'private') return { affected: [], listed }
        const affected = await this.tightenDescendants(
          tx,
          { id: sessionId, orgId, ownerIdentity, sharedWith: list },
          { includeExplicit: false, listed }
        )
        return { affected, listed }
      }
      const target = await tx.$queryRaw<SessionMeta[]>(Prisma.sql`
        UPDATE "session_meta" SET
          "visibility" = ${visibility}::"SessionVisibility",
          "sharedWith" = ${list}::text[],
          "visibilitySource" = 'explicit'::"VisibilitySource",
          "visibilityRev" = "visibilityRev" + 1,
          "updatedAt" = CURRENT_TIMESTAMP
        WHERE "id" = ${sessionId} AND "orgId" = ${orgId}
        RETURNING *
      `)
      const affected = target.map(toRecord)
      if (visibility === 'org') {
        affected.push(
          ...(await this.widenDescendants(tx, {
            id: sessionId,
            orgId,
            agentId: locked[0]!.agentId,
            ownerIdentity,
            wholeLineage
          }))
        )
        return { affected }
      }
      // A human tightening overrides a descendant's own re-classification — privacy wins — except a
      // webchat coordinator's: a row its owner changed is independent of it, with everything below.
      const listed: SessionMetaRecord[] = []
      affected.push(
        ...(await this.tightenDescendants(
          tx,
          { id: sessionId, orgId, ownerIdentity: current.ownerIdentity, sharedWith: list },
          { includeExplicit: !wholeLineage, listed }
        ))
      )
      return listed.length > 0 ? { affected, listed } : { affected }
    })
  }

  /** A widening's reach: a webchat coordinator's whole private lineage short of rows changed on their own, else the session's own background tasks. */
  private async widenDescendants(
    tx: PrismaLike,
    root: { id: string; orgId: string; agentId: string; ownerIdentity: string | null; wholeLineage: boolean }
  ): Promise<SessionMetaRecord[]> {
    const { id, orgId, agentId, ownerIdentity, wholeLineage } = root
    // A row its owner changed is independent of the coordinator, with everything below it.
    const ownTask = wholeLineage
      ? Prisma.sql`AND "visibilitySource" <> 'explicit'::"VisibilitySource"`
      : Prisma.sql`AND "agentId" = ${agentId} AND "thread" LIKE ${`${SUBSESSION_COORDINATE_PREFIX}%`} AND "visibilitySource" = 'inherited'::"VisibilitySource"`
    const affected: SessionMetaRecord[] = []
    const seen = new Set<string>([id])
    let frontier: string[] = [id]
    while (frontier.length > 0) {
      // Only the root owner's own rows widen, and only through them: another owner's private child is theirs.
      const children = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
        SELECT "id" FROM "session_meta"
        WHERE "parentSessionId" = ANY(${frontier}::text[]) AND "orgId" = ${orgId}
          AND "externalProvider" IS NULL AND "ownerIdentity" IS NOT DISTINCT FROM ${ownerIdentity}
          ${ownTask}
        ORDER BY "id"
        FOR UPDATE
      `)
      const next = children.map((c) => c.id).filter((childId) => !seen.has(childId))
      if (next.length === 0) break
      for (const childId of next) seen.add(childId)
      const rows = await tx.$queryRaw<SessionMeta[]>(Prisma.sql`
        UPDATE "session_meta" SET
          "visibility" = 'org'::"SessionVisibility",
          "visibilitySource" = 'inherited'::"VisibilitySource",
          "visibilityRev" = "visibilityRev" + 1,
          "updatedAt" = CURRENT_TIMESTAMP
        WHERE "id" = ANY(${next}::text[]) AND "orgId" = ${orgId} AND "visibility" = 'private'::"SessionVisibility"
        RETURNING *
      `)
      affected.push(...rows.map(toRecord))
      frontier = wholeLineage ? next : []
    }
    return affected
  }

  /**
   * The §4.3 descendant rewrite, shared with §4.5 settlement: privacy travels DOWN a lineage.
   * A plain descendant takes the root's owner — including one already private, whose transcript
   * holds text copied from the root and must not keep a different owner's access. A shared
   * descendant's audience is immutable, so it is quarantined (`invalid`) rather than hidden.
   *
   * Lock-then-scan per level: a concurrent child insert either waits on the level's lock or is
   * caught by the next scan. `parentSessionId` is a daemon-reported free string with NO foreign
   * key, so a session in another organization can name this one as its parent — every hop is
   * confined to the root's org, or a tighten here would rewrite and push another tenant's row
   * (org-scoped-data-layer.md §3: the fence is per-hop, not just per-root).
   *
   * `includeExplicit` separates the callers. A human tightening (§4.3) overrides a descendant's
   * own decision; convergence on data ARRIVAL must not, because widening a child stays its
   * owner's own decision (§4.5) and would otherwise be undone by the parent's next milestone.
   * Idempotent either way — the predicate matches only rows that still differ. A kept explicit row
   * also keeps its subtree: what lies below it follows that decision, not the root's.
   */
  private async tightenDescendants(
    tx: PrismaLike,
    root: { id: string; orgId: string; ownerIdentity: string | null; sharedWith: readonly string[] },
    { includeExplicit, listed }: { includeExplicit: boolean; listed?: SessionMetaRecord[] }
  ): Promise<SessionMetaRecord[]> {
    const { id, orgId, ownerIdentity } = root
    const sharedWith = normalizeSharedWith(root.sharedWith)
    const keepExplicit = includeExplicit
      ? Prisma.empty
      : Prisma.sql`AND "visibilitySource" <> 'explicit'::"VisibilitySource"`
    const affected: SessionMetaRecord[] = []
    const seen = new Set<string>([id])
    let frontier: string[] = [id]
    while (frontier.length > 0) {
      const children = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
        SELECT "id" FROM "session_meta"
        WHERE "parentSessionId" = ANY(${frontier}::text[]) AND "orgId" = ${orgId}
          ${keepExplicit}
        ORDER BY "id"
        FOR UPDATE
      `)
      const next = children.map((c) => c.id).filter((childId) => !seen.has(childId))
      if (next.length === 0) break
      for (const childId of next) seen.add(childId)
      const rows = await tx.$queryRaw<SessionMeta[]>(Prisma.sql`
        UPDATE "session_meta" SET
          "visibility" = CASE
            WHEN "externalProvider" IS NULL THEN 'private'::"SessionVisibility"
            ELSE 'external'::"SessionVisibility"
          END,
          "ownerIdentity" = CASE
            WHEN "externalProvider" IS NULL THEN ${ownerIdentity}
            ELSE NULL
          END,
          "sharedWith" = CASE
            WHEN "externalProvider" IS NULL THEN ${sharedWith}::text[]
            ELSE '{}'
          END,
          "externalResolution" = CASE
            WHEN "externalProvider" IS NULL THEN "externalResolution"
            ELSE 'invalid'::"ExternalResolution"
          END,
          "visibilitySource" = 'inherited'::"VisibilitySource",
          "visibilityRev" = "visibilityRev" + 1,
          "updatedAt" = CURRENT_TIMESTAMP
        WHERE "id" = ANY(${next}::text[])
          AND "orgId" = ${orgId}
          AND (
            ("externalProvider" IS NULL AND "visibility" <> 'private'::"SessionVisibility")
            OR ("externalProvider" IS NULL AND "ownerIdentity" IS DISTINCT FROM ${ownerIdentity})
            OR ("externalProvider" IS NOT NULL AND "visibility" <> 'external'::"SessionVisibility")
            OR ("externalProvider" IS NOT NULL AND "externalResolution" <> 'invalid'::"ExternalResolution")
            OR "visibilitySource" <> 'inherited'::"VisibilitySource"
          )
          ${keepExplicit}
        RETURNING *
      `)
      affected.push(...rows.map(toRecord))
      // A row already holding the root's private audience takes its list too; the capture gate is unchanged, so no revision.
      const relisted = await tx.$queryRaw<SessionMeta[]>(Prisma.sql`
        UPDATE "session_meta" SET
          "sharedWith" = ${sharedWith}::text[],
          "updatedAt" = CURRENT_TIMESTAMP
        WHERE "id" = ANY(${next}::text[])
          AND "orgId" = ${orgId}
          AND "externalProvider" IS NULL
          AND "sharedWith" IS DISTINCT FROM ${sharedWith}::text[]
          ${keepExplicit}
        RETURNING *
      `)
      listed?.push(...relisted.map(toRecord))
      frontier = next
    }
    return affected
  }

  async recordVisibilityAck(sessionId: SessionId, visibilityRev: number): Promise<void> {
    await this.db.$executeRaw(Prisma.sql`
      UPDATE "session_meta"
      SET "visibilityAckedRev" = GREATEST("visibilityAckedRev", ${visibilityRev})
      WHERE "id" = ${sessionId}
    `)
  }

  async visibilitySnapshotForAgents(
    agentIds: readonly string[],
    limit: number,
    includeExternal = true
  ): Promise<SessionVisibilityState[]> {
    if (agentIds.length === 0) return []
    // Keyed on the AGENTS the daemon serves, not on `session_meta.daemonId` — that column names
    // the member that first reported the session and is null once that member is reaped, so a new
    // duty holder would page zero rows and keep the gates it was never sent (#1029).
    //
    // Unacknowledged revisions FIRST, newest-active after. A session tightened
    // while this daemon was offline is by definition unacked, so it replays no
    // matter how old it is — a plain newest-first window would drop it past the
    // cap and leave the daemon capturing with a stale `org` gate forever.
    const rows = await this.db.$queryRaw<GateRow[]>(Prisma.sql`
      SELECT ${GATE_COLUMNS}
      FROM "session_meta" s
      WHERE s."agentId" = ANY(${[...agentIds]}::uuid[])
        AND (${includeExternal} OR s."externalProvider" IS NULL)
      ORDER BY (s."visibilityAckedRev" < s."visibilityRev") DESC,
               s."lastActivityAt" DESC, s."startedAt" DESC, s."id" DESC
      LIMIT ${limit}
    `)
    return rows.map(gateStateOf)
  }

  async scheduleVisibilityPage(
    orgId: OrgId,
    cronId: string,
    limit: number,
    afterId?: string
  ): Promise<SessionVisibilityState[]> {
    // Only what is outstanding: a switch bumped every row naming the schedule in one UPDATE, and each ack drops one out.
    const rows = await this.db.$queryRaw<GateRow[]>(Prisma.sql`
      SELECT ${GATE_COLUMNS}
      FROM "session_meta" s
      WHERE s."orgId" = ${orgId}
        AND s."cronId" = ${cronId}::uuid
        AND s."visibility" = 'schedule'::"SessionVisibility"
        AND s."visibilityAckedRev" < s."visibilityRev"
        ${afterId ? Prisma.sql`AND s."id" > ${afterId}` : Prisma.empty}
      ORDER BY s."id"
      LIMIT ${limit}
    `)
    return rows.map(gateStateOf)
  }

  async privateVisibilityPage(
    agentIds: readonly string[],
    limit: number,
    includeExternal = true,
    afterId?: string
  ): Promise<SessionVisibilityState[]> {
    if (agentIds.length === 0) return []
    // Every excluded gate, overwriting a stale open one an earlier holder left; blind to the ack watermark, which is per session, not per daemon.
    const rows = await this.db.$queryRaw<GateRow[]>(Prisma.sql`
      SELECT ${GATE_COLUMNS}
      FROM "session_meta" s
      WHERE s."agentId" = ANY(${[...agentIds]}::uuid[])
        AND (
          s."visibility" IN ('private'::"SessionVisibility", 'editors'::"SessionVisibility")
          OR (s."visibility" = 'schedule'::"SessionVisibility" AND NOT ${SCHEDULE_EVERYONE_SQL})
        )
        AND (${includeExternal} OR s."externalProvider" IS NULL)
        ${afterId ? Prisma.sql`AND s."id" > ${afterId}` : Prisma.empty}
      ORDER BY s."id"
      LIMIT ${limit}
    `)
    return rows.map(gateStateOf)
  }

  async countUnackedVisibilityForAgents(agentIds: readonly string[], includeExternal = true): Promise<number> {
    if (agentIds.length === 0) return 0
    // Same predicate as the snapshot above, or the counter reports a convergence that never
    // happened for a member whose served set the recorded column does not describe.
    const rows = await this.db.$queryRaw<Array<{ n: bigint }>>(Prisma.sql`
      SELECT COUNT(*)::bigint AS n FROM "session_meta"
      WHERE "agentId" = ANY(${[...agentIds]}::uuid[])
        AND (${includeExternal} OR "externalProvider" IS NULL)
        AND "visibilityAckedRev" < "visibilityRev"
    `)
    return Number(rows[0]?.n ?? 0)
  }

  /** The session plus every descendant, for the §5.1 cutover state of a cascade. */
  async visibilitySubtree(sessionId: SessionId, limit: number): Promise<SessionMetaRecord[]> {
    const rows = await this.db.$queryRaw<SessionMeta[]>(Prisma.sql`
      WITH RECURSIVE subtree AS (
        SELECT * FROM "session_meta" WHERE "id" = ${sessionId}
        UNION
        -- Same-org hop only: parentSessionId carries no foreign key, so an
        -- unconstrained walk would hand the visibility push another tenant's rows.
        SELECT child.* FROM "session_meta" child
        JOIN subtree ON child."parentSessionId" = subtree."id" AND child."orgId" = subtree."orgId"
      )
      SELECT * FROM subtree LIMIT ${limit}
    `)
    return rows.map(toRecord)
  }

  async findThreadOwner(botId: BotId, channel: string, thread: string): Promise<{ agentId: string } | null> {
    // Most-recently-active session on this bot's (channel, thread). The AGENT is the answer; who
    // serves it right now is the placement resolver's, so this asks nothing about placement at
    // all. Requiring a non-null `agent.daemonId` here excluded every pool agent — placed, but
    // naming no machine — so the pull-on-miss fallback below never fired for one.
    // The session's own daemonId is provenance only and may be null after its reporting daemon is
    // deleted; routing follows current agent placement.
    // NOTE: do NOT filter on `endedAt` — a session emits `phase:'end'` (→ `endedAt`) at the end
    // of EVERY turn, so an idle-between-turns session (the normal state of a thread's owner
    // between messages) has `endedAt` set yet is still the valid target; the daemon resumes it on
    // delivery. Filtering `endedAt: null` here made the affinity fallback miss essentially every
    // real thread (incl. a case-2a spawned session after its one headless turn).
    const row = await this.db.sessionMeta.findFirst({
      where: { channel, thread, agent: { integrations: { some: { botId, status: 'active' } } } },
      orderBy: [{ lastActivityAt: 'desc' }, { startedAt: 'desc' }],
      select: { agentId: true }
    })
    return row ? { agentId: row.agentId } : null
  }
}
