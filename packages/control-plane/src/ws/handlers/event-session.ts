/**
 * `event/session` handler — session metadata sync (dashboard + deep links).
 *
 * `event/session` remains the rolling-compatible fire-and-forget EVT;
 * `event/session-sync` is the same latest-wins payload as a correlated request
 * whose ACK means the metadata transaction committed. Sessions are created on
 * the Slack/Discord→daemon path; the daemon reports each one's converged
 * milestone here and the CP upserts one `SessionMeta` row per `sessionId`.
 * This is what makes a session
 * deep-link (`…/sessions/:id`) resolvable from CP-stored metadata, even when the
 * daemon is offline. Metadata only — list/detail fields and sessionKey echo —
 * never the message stream (that stays daemon-local, §1/§12).
 *
 * Trust boundary: the reported agent must still be placed on the authenticated
 * daemon, and an existing sessionId remains bound to its first agent.
 */
import { chatAuthorityOf } from '../../orchestrator/placement.js'
import { PLACEMENT_ONLY } from '../../orchestrator/placementResolver.js'
import {
  isFrame,
  SESSION_LIMIT_REACHED,
  type EventSession,
  type NotesMeetingRequester
} from '@agentconnect.md/protocol'
import type { SessionNotesSource } from '../../authorization/artifact-policy.js'
import {
  AgentId,
  BotId,
  CronId,
  DaemonId,
  HookId,
  IntegrationId,
  LaunchId,
  OrgId,
  SessionId
} from '../../domain/ids.js'
import {
  classifySession,
  scheduleIdOfTrigger,
  type SessionClassificationInput
} from '../../domain/session-visibility.js'
import type { MilestoneAdmissionRefusal } from '../../persistence/ports.js'
import { resolveEmailAttendees } from '../../orchestrator/emailMembers.js'
import type { DaemonWsDeps } from '../deps.js'
import { frameOrgId } from './frame-org.js'
import type { Handler } from './index.js'
import { runForReportingAgent } from './reporting-agent.js'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * Resolve the ownership lookups the §4.2 classification needs, then classify.
 *
 * Both lookups fail closed by construction: they return `null` on a miss and
 * `classifySession` keeps the row `private` with no owner rather than widening
 * it (session-visibility.md §4.2). The webchat lookup is additionally scoped to
 * the reporting agent — a conversation id is only an owner claim for the agent
 * it was minted against.
 */
async function classificationInput(
  p: EventSession,
  orgId: OrgId,
  agentId: AgentId,
  deps: DaemonWsDeps
): Promise<SessionClassificationInput> {
  const webchatOwnerUserId =
    // An A2A child uses a daemon-minted `a2a:<caller>` channel even when the
    // parent transport is webchat. Its audience comes exclusively from the
    // parent lineage, so treating that synthetic coordinate as a CP-minted
    // webchat UUID both adds no authority and can make the UUID-backed lookup
    // reject the whole durable metadata snapshot.
    !p.parentSessionId && p.platform === 'webchat' && p.channel
      ? ((await deps.webchatConversation?.findOwner(p.channel, agentId)) ?? null)
      : null
  const launchOwnerUserId = p.launchCorrelationId
    ? ((await deps.launch?.ownerByCorrelationId(p.launchCorrelationId)) ?? null)
    : null
  // Without the user port the owner reads as a person, which keeps the row private.
  const ownerUserId = webchatOwnerUserId ?? launchOwnerUserId
  const ownerIsServiceAccount = ownerUserId ? ((await deps.user?.isServiceAccount(ownerUserId)) ?? false) : false
  const platformNamesPeople = await dmPlatformNamesPeople(p, orgId, deps)
  const bound = await boundOwner(p, orgId, agentId, deps)
  const outsiderAudience = typeof bound === 'object' && bound !== null ? bound.outsider : undefined
  const boundOwnerUserId = outsiderAudience ? null : (bound as string | null | undefined)
  const scheduleCronId = await scheduleOfRun(p, orgId, agentId, deps)
  return {
    ...(p.platform !== undefined ? { platform: p.platform } : {}),
    ...(p.conversationKind !== undefined ? { conversationKind: p.conversationKind } : {}),
    ...(p.transportScope !== undefined ? { transportScope: p.transportScope } : {}),
    ...(p.triggeredBy !== undefined ? { triggeredBy: p.triggeredBy } : {}),
    ...(p.parentSessionId !== undefined ? { parentSessionId: p.parentSessionId } : {}),
    ...(p.directDestination !== undefined ? { directDestination: p.directDestination } : {}),
    ...(p.launchCorrelationId !== undefined ? { launchCorrelationId: p.launchCorrelationId } : {}),
    webchatOwnerUserId,
    launchOwnerUserId,
    ownerIsServiceAccount,
    ...(platformNamesPeople !== undefined ? { platformNamesPeople } : {}),
    ...(boundOwnerUserId !== undefined && p.conversationKind === 'dm' ? { dmOwnerUserId: boundOwnerUserId } : {}),
    ...(boundOwnerUserId !== undefined && p.conversationKind === 'group_dm'
      ? { groupOwnerUserId: boundOwnerUserId }
      : {}),
    ...(outsiderAudience ? { outsiderAudience } : {}),
    ...(scheduleCronId !== undefined ? { scheduleCronId } : {}),
    ...(p.notesSource !== undefined && !p.parentSessionId ? { notesRun: true } : {})
  }
}

/** A root notes run's source: an archive whose integration is the reporting agent's here, or (meetings on) a meeting; otherwise none is recorded. */
async function notesSourceOf(
  p: EventSession,
  orgId: OrgId,
  agentId: AgentId,
  deps: DaemonWsDeps
): Promise<SessionNotesSource | undefined> {
  const source = p.notesSource
  if (!source || p.parentSessionId) return undefined
  if (source.kind === 'meeting') {
    // The daemon holds the meeting, so the run's agent is the reporting one; with the switch off nothing is filed (§8.1).
    if (deps.meetingsEnabled !== true) return undefined
    const member = source.requester ? await requesterMember(source.requester, orgId, agentId, deps, p.sessionId) : null
    const attendees = source.attendees?.length ? await attendeeMembers(source.attendees, orgId, deps, p.sessionId) : []
    const memberUserIds = [...new Set([...(member ? [member] : []), ...attendees])]
    return { kind: 'meeting', meetingId: source.meetingId, memberUserIds }
  }
  try {
    const integration = await deps.integration.get(orgId, IntegrationId(source.integrationId))
    if (integration?.agentId === agentId && integration.orgId === orgId) return source
  } catch (err) {
    deps.log.warn?.(
      { err, orgId, sessionId: p.sessionId },
      'event/session: reading the integration of a notes run failed'
    )
  }
  return undefined
}

/** The member a meeting's requester is: a console user of this organization, or the one member who linked that chat identity; else nobody (meeting-notetaker.md §6). */
async function requesterMember(
  requester: NotesMeetingRequester,
  orgId: OrgId,
  agentId: AgentId,
  deps: DaemonWsDeps,
  sessionId: string
): Promise<string | null> {
  if (!deps.readAccess) return null
  const asker =
    requester.kind === 'console'
      ? { consoleUserId: requester.userId }
      : { integrationId: requester.integrationId, memberId: requester.userId }
  try {
    const answer = await deps.readAccess({ agentId, asker, sessionIds: [] }, orgId)
    return answer.asker === 'linked' ? (answer.consoleUserId ?? null) : null
  } catch (err) {
    deps.log.warn?.({ err, orgId, sessionId }, 'event/session: resolving a meeting requester failed')
    return null
  }
}

/** The members an invite's addresses name, resolved only for a run not yet recorded, since only its first report files the source (meeting-notetaker.md §6). */
async function attendeeMembers(
  addresses: readonly string[],
  orgId: OrgId,
  deps: DaemonWsDeps,
  sessionId: string
): Promise<string[]> {
  if (!deps.user) return []
  try {
    if (await deps.session.get(orgId, SessionId(sessionId))) return []
    return await resolveEmailAttendees(orgId, addresses, deps.user)
  } catch (err) {
    deps.log.warn?.({ err, orgId, sessionId }, 'event/session: resolving a meeting’s attendees failed')
    return []
  }
}

/** The schedule a root run's `cron:<id>` trigger names, when it is one of the reporting agent's in this organization; null when a run of ours names none, undefined otherwise (§4.6). */
async function scheduleOfRun(
  p: EventSession,
  orgId: OrgId,
  agentId: AgentId,
  deps: DaemonWsDeps
): Promise<string | null | undefined> {
  const cronId = p.parentSessionId ? null : scheduleIdOfTrigger(p.triggeredBy)
  if (cronId === null) return undefined
  // A schedule the daemon owns has no row here and no audience to read, so its run stays `org`; only one of ours fails closed.
  const missing = p.controlPlaneSchedule ? null : undefined
  if (!UUID_RE.test(cronId)) return missing
  try {
    const cron = await deps.cron.get(orgId, CronId(cronId))
    return cron?.agentId === agentId ? cron.id : missing
  } catch (err) {
    // An unread schedule leaves the run to organization owners, never to the organization.
    deps.log.warn?.({ err, orgId, sessionId: p.sessionId }, 'event/session: reading the schedule of a run failed')
    return null
  }
}

/** The member the agent's own bot binds the sender of a root IM DM to, or of a group conversation where the platform gives that to its opener, or the audience for a sender the platform answered is outside the organization; undefined where the platform binds no one, null when nothing matched or the read failed. */
async function boundOwner(
  p: EventSession,
  orgId: OrgId,
  agentId: AgentId,
  deps: DaemonWsDeps
): Promise<string | { outsider: 'org' | 'editors' } | null | undefined> {
  if (p.parentSessionId || !p.platform || !p.triggeredBy) return undefined
  const provider = deps.platforms?.get(p.platform)
  if (!provider?.dmOwnerMember) return undefined
  if (p.conversationKind !== 'dm' && !(p.conversationKind === 'group_dm' && provider.groupOwnedByOpener))
    return undefined
  try {
    for (const integration of await deps.integration.listForAgent(agentId)) {
      if (integration.platform !== p.platform || integration.orgId !== orgId) continue
      const bot = await deps.bot?.get(orgId, BotId(integration.botId))
      const member = bot ? await provider.dmOwnerMember(bot, p.triggeredBy) : null
      if (member) return member
      // Only an answer that the sender is outside the organization places the session by the platform's setting; a failed read stays private.
      const outsider = bot ? await provider.outsiderSession?.(bot, p.triggeredBy) : null
      if (outsider)
        return 'ownerUserId' in outsider ? outsider.ownerUserId : { outsider: 'org' in outsider ? 'org' : 'editors' }
    }
  } catch (err) {
    deps.log.warn?.({ err, orgId, sessionId: p.sessionId }, 'event/session: reading the bot binding of a sender failed')
  }
  return null
}

/** Whether a root IM DM's platform names its people, the same test chat actions use; undefined (stay private) when it cannot be read. */
async function dmPlatformNamesPeople(p: EventSession, orgId: OrgId, deps: DaemonWsDeps): Promise<boolean | undefined> {
  if (p.conversationKind !== 'dm' || p.parentSessionId || !p.platform || !deps.platforms) return undefined
  try {
    return (await chatAuthorityOf(deps.platforms, deps.session, { orgId, platform: p.platform })) === 'editors'
  } catch (err) {
    deps.log.warn?.({ err, orgId, sessionId: p.sessionId }, 'event/session: reading the DM platform sync state failed')
    return undefined
  }
}

async function externalCandidate(p: EventSession, orgId: OrgId, agentId: AgentId, deps: DaemonWsDeps) {
  const origin = p.externalOrigin
  // Older daemons classified these conversations locally before their platform supported permission sync.
  if (
    !origin &&
    (!p.parentSessionId || p.directDestination) &&
    !p.launchCorrelationId &&
    p.platform &&
    p.channel &&
    deps.platforms?.get(p.platform)?.legacySessionAudience?.(p.channel)
  ) {
    return { provider: p.platform, resolution: 'pending' as const }
  }
  if (!origin) {
    // A2A children inherit their audience from the parent and never claim a legacy hook scope.
    if (p.parentSessionId) return undefined
    const triggerId = p.triggeredBy?.startsWith('hook:')
      ? p.triggeredBy.slice('hook:'.length)
      : p.platform === 'hook'
        ? p.channel
        : undefined
    // The frame's org and reporting agent fence the claimed hook.
    const hook = triggerId && UUID_RE.test(triggerId) ? await deps.hook.get(orgId, HookId(triggerId)) : null
    if (hook?.kind === 'gitlab' && hook.agentId === agentId)
      return { provider: 'gitlab', resolution: 'pending' as const }
    if (p.platform === 'hook' && p.thread?.startsWith('gitlab:'))
      return { provider: 'gitlab', resolution: 'pending' as const }
    if (p.sourceBindingKind === 'local') return undefined
    const legacyGithub = hook?.kind === 'github' && hook.agentId === agentId
    if (legacyGithub) return { provider: 'github', resolution: 'pending' as const }

    // During a homogeneous upgrade every new daemon reports the trusted source
    // tuple. Keep mixed-version ingest fail-closed too: an older root Slack
    // channel/group-DM milestone is a durable unresolved candidate, never an
    // ordinary org row once the owner enables the read fence. A2A children are
    // excluded here because their audience is inherited from the parent.
    const legacySharedSlack =
      !p.parentSessionId &&
      (p.platform === 'slack' || p.platform === undefined) &&
      p.channel !== undefined &&
      (p.conversationKind === 'channel' ||
        p.conversationKind === 'group_dm' ||
        (p.conversationKind === undefined && !p.channel.startsWith('D')))
    return legacySharedSlack ? { provider: 'slack', resolution: 'pending' as const } : undefined
  }
  const pending = { provider: origin.provider, resolution: 'pending' as const }
  if (origin.provider === 'gitlab') {
    const [run, hook] = await Promise.all([
      deps.hook.getRun(HookId(origin.hookId), origin.deliveryKey),
      deps.hook.get(orgId, HookId(origin.hookId))
    ])
    if (!run || !hook || !deps.gitlabProjectBinding || !deps.gitlabBaseUrl) return pending
    if (
      run.orgId !== orgId ||
      run.agentId !== agentId ||
      hook.agentId !== agentId ||
      hook.kind !== 'gitlab' ||
      hook.repoId?.toString() !== origin.resourceKey ||
      run.configRevision !== hook.configRevision ||
      origin.realmKey !== deps.gitlabBaseUrl
    ) {
      return { provider: 'gitlab', resolution: 'invalid' as const }
    }
    const binding = await deps.gitlabProjectBinding.byProject(orgId, BigInt(origin.resourceKey))
    if (!binding) return pending
    return {
      provider: 'gitlab',
      resolution: 'settled' as const,
      scope: {
        realmKey: deps.gitlabBaseUrl,
        resourceKind: 'repository',
        resourceKey: origin.resourceKey,
        credentialKind: 'gitlab_project_binding',
        credentialId: binding.id
      }
    }
  }
  if (origin.provider === 'github') {
    const run = await deps.hook.getRun(HookId(origin.hookId), origin.deliveryKey)
    if (!run || !deps.githubInstallation) return pending
    if (
      run.agentId !== agentId ||
      run.repoId?.toString() !== origin.resourceKey ||
      run.repoFullName !== origin.repoFullName ||
      run.sourceInstallationId?.toString() !== origin.sourceInstallationId
    ) {
      return { provider: 'github', resolution: 'invalid' as const }
    }
    const installation = await deps.githubInstallation.getByInstallationId(BigInt(origin.sourceInstallationId))
    if (!installation) return pending
    if (installation.orgId !== run.orgId) {
      return { provider: 'github', resolution: 'invalid' as const }
    }
    return {
      provider: 'github',
      resolution: 'settled' as const,
      scope: {
        realmKey: 'github.com',
        resourceKind: 'repository',
        resourceKey: origin.resourceKey,
        credentialKind: 'github_installation',
        credentialId: installation.id
      }
    }
  }
  if (!origin.integrationId || !origin.realmKey) return pending
  // The integration a reporting daemon named as the origin of a session it already proved it
  // owns, fenced on the frame's org; the ownership checks below still bind it to the agent.
  const integration = await deps.integration.get(orgId, IntegrationId(origin.integrationId))
  if (
    !integration ||
    integration.agentId !== agentId ||
    integration.platform !== origin.provider ||
    integration.status !== 'active'
  ) {
    return { provider: origin.provider, resolution: 'invalid' as const }
  }
  // The bot behind an integration row this resolver already matched against the reporting agent.
  const bot = await deps.bot?.get(orgId, BotId(integration.botId))
  const provider = deps.platforms?.get(origin.provider)
  const realmKey = bot ? await provider?.sessionAudienceRealm?.(bot) : null
  if (
    !bot ||
    bot.orgId !== integration.orgId ||
    bot.platform !== origin.provider ||
    bot.revokedAt !== null ||
    !realmKey ||
    realmKey !== origin.realmKey ||
    origin.resourceKey !== (provider?.sessionAudienceResource?.(p) ?? p.channel)
  ) {
    return { provider: origin.provider, resolution: 'invalid' as const }
  }
  return {
    provider: origin.provider,
    resolution: 'settled' as const,
    scope: {
      realmKey,
      resourceKind: origin.resourceKind,
      resourceKey: origin.resourceKey,
      credentialKind: 'bot',
      credentialId: bot.id
    }
  }
}

/** The verdict also lands on the executor hint, where it outranks any prepare it postdates (session-executors.md §7). */
async function recordReportedExecutor(p: EventSession, agentId: AgentId, deps: DaemonWsDeps): Promise<void> {
  if (p.platform === undefined || p.channel === undefined) return
  const executorDaemonId =
    p.executorDaemonId !== undefined
      ? DaemonId(p.executorDaemonId)
      : p.stayedHomeReason !== undefined
        ? null
        : undefined
  if (executorDaemonId === undefined) return
  try {
    await deps.session.recordExecutorObservation({
      agentId,
      key: { platform: p.platform, channel: p.channel, ...(p.thread !== undefined ? { thread: p.thread } : {}) },
      executorDaemonId,
      at: new Date(p.ts),
      source: 'report'
    })
  } catch (err) {
    // Advisory: the milestone itself is committed, and the next report carries the verdict again.
    deps.log.error({ err, agentId, sessionId: p.sessionId }, 'event/session: recording the executor hint failed')
  }
}

/** A turn that ended holds no Computer: release the leases its session took by the end, both on the daemon clock (§4.4). */
async function releaseComputerLeases(p: EventSession, agentId: AgentId, deps: DaemonWsDeps): Promise<void> {
  if (!deps.computerLeases) return
  try {
    await deps.computerLeases.sessionEnded(p.sessionId, agentId, Date.parse(p.ts))
  } catch (err) {
    // Advisory: an unreleased lease still runs out at its idle limit.
    deps.log.error({ err, agentId, sessionId: p.sessionId }, 'event/session: releasing computer leases failed')
  }
}

async function recordEventSession(
  p: EventSession,
  orgId: OrgId,
  agentId: AgentId,
  daemonId: DaemonId,
  deps: DaemonWsDeps,
  /** Live events poke the access warmer; durable replays do not. */
  warmer?: DaemonWsDeps['sessionAccessWarmer'],
  /** Lifecycle snapshots may capture only their own session's PR. */
  pullRequestFeedback?: DaemonWsDeps['pullRequestFeedback']
): Promise<MilestoneAdmissionRefusal | undefined> {
  const [input, candidate, notesSource] = await Promise.all([
    classificationInput(p, orgId, agentId, deps),
    // A notes run is organization owners' whatever conversation it names, so it claims no shared audience.
    p.notesSource && !p.parentSessionId ? undefined : externalCandidate(p, orgId, agentId, deps),
    notesSourceOf(p, orgId, agentId, deps)
  ])
  // A run delivered into a provider-bound conversation keeps that conversation's audience, whatever its schedule's.
  const classification = classifySession({ ...input, ...(candidate ? { externalDestination: true } : {}) })
  const { recorded, session, settled, refused } = await deps.session.recordMilestone({
    sessionId: SessionId(p.sessionId),
    ...(p.parentSessionId !== undefined ? { parentSessionId: SessionId(p.parentSessionId) } : {}),
    ...(p.taskParentSessionId !== undefined
      ? { taskParentSessionId: p.taskParentSessionId === null ? null : SessionId(p.taskParentSessionId) }
      : {}),
    agentId,
    ...(p.launchId !== undefined ? { launchId: LaunchId(p.launchId) } : {}),
    phase: p.phase,
    ...(p.platform !== undefined ? { platform: p.platform } : {}),
    ...(p.channel !== undefined ? { channel: p.channel } : {}),
    ...(p.thread !== undefined ? { thread: p.thread } : {}),
    ...(p.link !== undefined ? { link: p.link } : {}),
    ...(p.summary !== undefined ? { summary: p.summary } : {}),
    ...(p.title !== undefined ? { title: p.title } : {}),
    ...(p.status !== undefined ? { status: p.status } : {}),
    ...(p.lastActivityAt !== undefined ? { lastActivityAt: new Date(p.lastActivityAt) } : {}),
    ...(p.lastReplyAt !== undefined ? { lastReplyAt: p.lastReplyAt === null ? null : new Date(p.lastReplyAt) } : {}),
    ...(p.triggeredBy !== undefined ? { triggeredBy: p.triggeredBy } : {}),
    ...(p.channelName !== undefined ? { channelName: p.channelName } : {}),
    ...(p.triggeredByName !== undefined ? { triggeredByName: p.triggeredByName } : {}),
    ...(p.threadUrl !== undefined ? { threadUrl: p.threadUrl } : {}),
    ...(p.runtime !== undefined ? { runtime: p.runtime } : {}),
    ...(p.observedModel !== undefined ? { model: p.observedModel } : p.model !== undefined ? { model: p.model } : {}),
    ...(p.effort !== undefined ? { effort: p.effort } : {}),
    ...(p.fastMode !== undefined ? { fastMode: p.fastMode } : {}),
    ...(p.permissionMode !== undefined ? { permissionMode: p.permissionMode } : {}),
    ...(p.outputMode !== undefined ? { outputMode: p.outputMode } : {}),
    ...(p.workspaceIsolation !== undefined ? { workspaceIsolation: p.workspaceIsolation } : {}),
    // One verdict: a report naming an executor drops any reason it also carried.
    ...(p.executorDaemonId !== undefined
      ? { executorDaemonId: DaemonId(p.executorDaemonId) }
      : p.stayedHomeReason !== undefined
        ? { stayedHomeReason: p.stayedHomeReason }
        : {}),
    ...(p.conversationKind !== undefined ? { conversationKind: p.conversationKind } : {}),
    ...(p.transportScope !== undefined ? { transportScope: p.transportScope } : {}),
    ...(p.launchCorrelationId !== undefined ? { launchCorrelationId: p.launchCorrelationId } : {}),
    ...(candidate ? { externalCandidate: candidate } : {}),
    classification,
    ...(notesSource ? { notesSource } : {}),
    ...(p.meeting && !p.parentSessionId ? { meeting: true as const } : {}),
    // The reporting daemon comes from the AUTHENTICATED connection, not the
    // frame payload.
    daemonId,
    at: new Date(p.ts)
  })
  if (refused) return refused
  if (!recorded) return
  await recordReportedExecutor(p, agentId, deps)
  // An A2A child and a schedule's run start excluded until the CP confirms their gate, as does a settled child; the ack watermark makes it one push per revision (§5.1).
  const unknownToDaemon =
    session && (session.parentSessionId || scheduleIdOfTrigger(session.triggeredBy) !== null || session.notesSource)
  const confirm = [...settled, ...(unknownToDaemon ? [session] : [])].filter(
    (s) => s.visibilityAckedRev < s.visibilityRev
  )
  if (confirm.length > 0) void deps.visibilityPush?.notifySessions(confirm)
  if (session) await pullRequestFeedback?.trackSession(session)
  // Publish only after the metadata commit. Browser subscribers use this as an
  // invalidation signal and immediately re-read `/sessions`; publishing first
  // would race that GET against the upsert and leave the new row invisible.
  deps.events.publish(daemonId, p)
  // A failed or interrupted turn ends with `problem` instead of `end`.
  if (p.phase === 'end' || p.phase === 'problem') await releaseComputerLeases(p, agentId, deps)
  // A finished session waits on nobody: clear a wait its daemon never got to release (§7).
  if (p.phase === 'end' && session?.activityState === 'awaiting_permission') {
    if (await deps.session.setActivityState(SessionId(p.sessionId), agentId, 'idle')) {
      deps.events.publishState(daemonId, { agentId: p.agentId, sessionId: p.sessionId, state: 'idle', ts: p.ts })
    }
  }
  // Fire-and-forget §4.1 activity poke, after commit-then-publish: external
  // sessions only, carrying nothing but the committed scope coordinates.
  if (session?.visibility === 'external' && session.externalScopeId) {
    warmer?.poke(session.orgId, session.externalScopeId)
  }
}

export const handleEventSession: Handler = async (frame, conn, deps) => {
  if (!isFrame('event/session')(frame)) return
  const orgId = frameOrgId(frame, conn)
  if (!orgId) return
  const p = frame.payload
  const agentId = AgentId(p.agentId)
  const daemonId = DaemonId(conn.daemonId)
  await runForReportingAgent(orgId, agentId, daemonId, deps, async () => {
    const refused = await recordEventSession(
      p,
      orgId,
      agentId,
      daemonId,
      deps,
      deps.sessionAccessWarmer,
      deps.pullRequestFeedback
    )
    // A one-way frame has no reply to refuse with, so the drop is only logged.
    if (refused) deps.log.warn?.({ daemonId, agentId, sessionId: p.sessionId, reason: refused.reason }, REFUSED_LOG)
  })
}

const REFUSED_LOG = 'event/session: dropped a new session its organization session limit refused'

/** Durable variant. Lease contention is retryable; a deleted/moved agent is a
 * permanent rejection and is ACKed so the old daemon can collect its outbox. */
export const handleEventSessionSync: Handler = async (frame, conn, deps) => {
  if (!isFrame('event/session-sync')(frame)) return
  const orgId = frameOrgId(frame, conn)
  if (!orgId) {
    conn.sendError(frame.id, 'SCOPE_DENIED', 'organization is required', false)
    return
  }
  const p = frame.payload
  const agentId = AgentId(p.agentId)
  const daemonId = DaemonId(conn.daemonId)
  const release = deps.agentMutations.tryBeginMutation(agentId)
  if (!release) {
    conn.sendError(frame.id, 'INTERNAL', 'agent placement is mutating; retry the session snapshot', true)
    return
  }
  try {
    const agent = await deps.agent.get(orgId, agentId)
    if (agent && (await (deps.placementResolver ?? PLACEMENT_ONLY).mayAct(agent, daemonId))) {
      const refused = await recordEventSession(p, orgId, agentId, daemonId, deps, undefined, deps.pullRequestFeedback)
      if (refused) deps.log.warn?.({ daemonId, agentId, sessionId: p.sessionId, reason: refused.reason }, REFUSED_LOG)
      // At the limit the row may be accepted next month, so it is refused rather than collected; another agent's id never is.
      if (refused?.reason === 'session_limit_reached') {
        conn.sendError(frame.id, 'RATE_LIMITED', 'the organization reached its monthly session limit', false, {
          reason: SESSION_LIMIT_REACHED,
          limit: refused.limit,
          used: refused.used,
          resetsAt: refused.resetsAt.toISOString()
        })
        return
      }
    }
    // ACK only after recordEventSession's transaction has committed. An agent
    // placed elsewhere (or deleted) can never accept this daemon's stale row, so
    // retaining it forever would be worse than collecting it.
    conn.replyTo(frame, 'ack', { ok: true })
  } catch (err) {
    deps.log.error(
      { err, daemonId, agentId, sessionId: p.sessionId },
      'event/session-sync: session snapshot durability failed'
    )
    conn.sendError(frame.id, 'INTERNAL', 'session snapshot failed to persist', true)
  } finally {
    release()
  }
}
