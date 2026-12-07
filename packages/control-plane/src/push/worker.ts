// The push worker (mobile-push.md §3.3): reconcile due triggers into notices and deliveries, then drain the outbox.
import { randomUUID } from 'node:crypto'
import type { Clock, TimerHandle } from '../domain/clock.js'
import { OrgId } from '../domain/ids.js'
import type { SecretCipher } from '../secrets/cipher.js'
import { orgScope } from '../secrets/scope.js'
import type {
  PgPushRepo,
  PushDeliveryInsert,
  PushDeviceRecord,
  PushFarewellClaim,
  PushNoticeChange,
  PushNoticeRow,
  PushSessionRow,
  PushTriggerClaim
} from '../persistence/repositories/push.repo.js'
import { requestPushSubject } from '../persistence/push-trigger.js'
import {
  NOTICE_RANK,
  conversationKey,
  cut,
  deviceAllows,
  MAX_AGENT_NAME,
  MAX_TITLE,
  type NoticeKind,
  requestKey,
  type PushMessage,
  type PushProvider,
  type PushTarget
} from './model.js'
import { attentionFor, mayAnswer, mayView, ownerUserId, routedApprovalRecipient, type PushAgent } from './recipients.js'
import type { PushTransport } from './transport.js'
import type { PgPushStatusRepo } from '../persistence/repositories/push-status.repo.js'
import { pushMetrics, type PushDeliveryOutcome, type PushMetrics } from '../observability/push-metrics.js'

export const PUSH_TICK_MS = 1_000
const CLAIM_MS = 30_000
const TRIGGER_BATCH = 100
const DELIVERY_BATCH = 50
const SEND_CONCURRENCY = 8
const TRIGGER_MAX_ATTEMPTS = 10
const BACKOFF_BASE_MS = 1_000
const BACKOFF_CAP_MS = 5 * 60_000
const PAUSE_MS = 5 * 60_000
export const ALERT_TTL_MS = 60 * 60_000
export const CLEAR_TTL_MS = 24 * 60 * 60_000
/** §3.4: at most this many alerts per device per window, and one alert per conversation per cooldown. */
export const DEVICE_ALERT_CAP = 20
export const DEVICE_ALERT_WINDOW_MS = 10 * 60_000
export const CONVERSATION_ALERT_COOLDOWN_MS = 60_000
/** §4.3: a registration the app has not refreshed in this long is removed. */
export const DEVICE_STALE_MS = 60 * 24 * 60 * 60_000
const MAINTENANCE_EVERY_TICKS = 60
/** A healthy provider's last delivery is written to its Setup status at most this often per replica (§7.3). */
const STATUS_SENT_EVERY_MS = 10 * 60_000

interface PushLog {
  info(obj: unknown, msg?: string): void
  warn(obj: unknown, msg?: string): void
  error(obj: unknown, msg?: string): void
}

export interface PushWorkerDeps {
  repo: PgPushRepo
  agents: { getUnscoped(id: never): Promise<(PushAgent & { name: string; displayName: string | null }) | null> }
  session: { unreadAmong(userId: string, sessionIds: string[]): Promise<Set<string>> }
  transports: ReadonlyMap<PushProvider, PushTransport>
  cipher: SecretCipher
  clock: Clock
  log?: PushLog
  /** Randomness for backoff jitter; tests pin it. */
  random?: () => number
  /** Who a capability request's push goes to; absent, request triggers clear what was shown (§2.1 `request`). */
  requests?: { audience(requestId: string, now: Date): Promise<RequestPushAudience | null> }
  /** Where credential refusals and recoveries are reported for the Setup Server (§7.3). */
  status?: Pick<PgPushStatusRepo, 'refused' | 'sent'>
  metrics?: PushMetrics
}

/** An open capability request's organization, agent and the members to tell; null once it is no longer open. */
export interface RequestPushAudience {
  orgId: string
  agentId: string
  recipients: string[]
}

/** `until` caps an alert's lifetime at the moment it stops being answerable (a confirmation's expiry). */
type Desired = { kind: NoticeKind; routed: boolean; agent: string; until?: Date }
type Agent = PushAgent & { name: string; displayName: string | null }

export class PushWorker {
  private readonly owner = randomUUID()
  private readonly random: () => number
  private readonly paused = new Map<PushProvider, number>()
  private readonly metrics: PushMetrics
  /** When this replica last wrote a provider's delivery to its status; absent until the first one. */
  private readonly statusSentAt = new Map<PushProvider, number>()
  private timer: TimerHandle | undefined
  private running = false
  private activeTick: Promise<void> | undefined
  private ticks = 0

  constructor(private readonly deps: PushWorkerDeps) {
    this.random = deps.random ?? Math.random
    this.metrics = deps.metrics ?? pushMetrics
  }

  start(): void {
    this.running = true
    this.arm()
  }

  stop(): void {
    this.running = false
    if (this.timer !== undefined) this.deps.clock.clearTimeout(this.timer)
    this.timer = undefined
  }

  async stopAndSettle(): Promise<void> {
    this.stop()
    await this.activeTick
    for (const transport of this.deps.transports.values()) transport.close?.()
  }

  private arm(): void {
    if (!this.running) return
    this.timer = this.deps.clock.setTimeout(() => void this.tick().finally(() => this.arm()), PUSH_TICK_MS)
  }

  /** One pass: evaluate due triggers, send due deliveries, and now and then drop what expired. */
  tick(): Promise<void> {
    if (this.activeTick) return this.activeTick
    const active = this.runTick().finally(() => {
      if (this.activeTick === active) this.activeTick = undefined
    })
    this.activeTick = active
    return active
  }

  private async runTick(): Promise<void> {
    try {
      await this.evaluateDue()
      await this.deliverDue()
      if (this.ticks++ % MAINTENANCE_EVERY_TICKS === 0) await this.maintain()
    } catch (err) {
      this.deps.log?.error({ err }, 'push: worker tick failed')
    }
  }

  private now(): Date {
    return new Date(this.deps.clock.now())
  }

  // ── reconcile ────────────────────────────────────────────────────────────

  private async evaluateDue(): Promise<void> {
    const now = this.now()
    const claims = await this.deps.repo.claimTriggers(
      this.owner,
      now,
      new Date(now.getTime() + CLAIM_MS),
      TRIGGER_BATCH
    )
    for (const claim of claims) {
      this.metrics.triggerLag(now.getTime() - claim.dueAt.getTime())
      try {
        if (claim.subject.startsWith('session:')) await this.evaluate(claim.subject.slice('session:'.length))
        else if (claim.subject.startsWith('request:'))
          await this.evaluateRequest(claim.subject.slice('request:'.length))
        await this.deps.repo.completeTrigger(claim, this.owner)
      } catch (err) {
        this.deps.log?.warn({ err, attempts: claim.attempts }, 'push: trigger evaluation failed')
        await this.deps.repo.failTrigger(claim, this.owner, this.triggerRetryAt(claim)).catch(() => {})
      }
    }
  }

  private triggerRetryAt(claim: PushTriggerClaim): Date | null {
    if (claim.attempts + 1 >= TRIGGER_MAX_ATTEMPTS) return null
    return new Date(this.deps.clock.now() + Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** (claim.attempts + 1)))
  }

  /** Compare what each member should be shown for one conversation with what was delivered, and send the difference. */
  async evaluate(rootId: string): Promise<void> {
    const repo = this.deps.repo
    const now = this.now()
    const [sessions, delivered] = await Promise.all([repo.conversation(rootId), repo.notices(rootId)])
    const root = sessions.find((s) => s.id === rootId)
    const orgId = root?.orgId ?? delivered[0]?.orgId
    if (!orgId) return
    const key = conversationKey(rootId)

    const agents = new Map<string, Agent | null>()
    const agentOf = async (id: string): Promise<Agent | null> => {
      if (!agents.has(id)) agents.set(id, await this.deps.agents.getUnscoped(id as never))
      return agents.get(id) ?? null
    }
    const label = (agent: Agent) => cut(agent.displayName ?? agent.name, MAX_AGENT_NAME)

    // Each member's options, best first (routed approval, opt-in approval, reply); a device's preferences pick among them.
    const options = new Map<string, Desired[]>()
    const offer = (userId: string, option: Desired) => options.set(userId, [...(options.get(userId) ?? []), option])
    const withDevices = root ? await repo.membersWithDevices(orgId) : []
    const candidates = new Map(withDevices.map((m) => [m.userId, m]))
    if (root && withDevices.length > 0) {
      for (const session of sessions.filter((s) => s.activityState === 'awaiting_permission')) {
        const agent = await agentOf(session.agentId)
        if (!agent) continue
        const routed = await routedApprovalRecipient(session, agent, repo)
        if (routed && candidates.has(routed)) offer(routed, { kind: 'approval', routed: true, agent: label(agent) })
        for (const member of candidates.values()) {
          if (member.userId === routed || !mayAnswer(session, agent, member)) continue
          offer(member.userId, { kind: 'approval', routed: false, agent: label(agent) })
        }
      }
      // A confirmation waits on the conversation's owner alone, who must still be able to open it (§2.1).
      for (const pending of await repo.pendingConfirmationsIn(
        sessions.map((s) => s.id),
        now
      )) {
        const session = sessions.find((s) => s.id === pending.sessionId)
        const member = candidates.get(pending.userId)
        const agent = session ? await agentOf(session.agentId) : null
        if (!session || !member || !agent || !mayView(session, agent, member)) continue
        offer(pending.userId, { kind: 'confirm', routed: true, agent: label(agent), until: pending.expiresAt })
      }
      const owner = ownerUserId(root.ownerIdentity)
      if (root.platform === 'webchat' && !root.taskParentSessionId && owner && candidates.has(owner)) {
        const agent = await agentOf(root.agentId)
        if (agent && (await this.deps.session.unreadAmong(owner, [root.id])).has(root.id)) {
          offer(owner, { kind: 'reply', routed: true, agent: label(agent) })
        }
      }
    }

    let hideTitles: Promise<boolean> | undefined
    let primarySession: Promise<PushSessionRow | null> | undefined
    await this.reconcile({
      orgId,
      key,
      subject: rootId,
      target: { kind: 'conversation', id: rootId },
      options,
      delivered,
      agentOf,
      now,
      // The title goes only to a member who may open the conversation; anyone else gets the title-less form (§5.3).
      titleFor: async (userId) => {
        const member = candidates.get(userId)
        const rootAgent = root ? await agentOf(root.agentId) : null
        if (!root || !rootAgent || !member || !mayView(root, rootAgent, member)) return undefined
        if (await (hideTitles ??= repo.hideTitles(orgId))) return undefined
        // A multi-agent chat's member push carries the primary's title (webchat-multi-agents.md §8), to whoever may open that session too.
        const primary = await (primarySession ??= repo.primarySession(root.id))
        const primaryAgent = primary ? await agentOf(primary.agentId) : null
        const shared = primary?.title && primaryAgent && mayView(primary, primaryAgent, member) ? primary.title : null
        const title = shared ?? root.title
        return title ? cut(title, MAX_TITLE) : undefined
      }
    })
  }

  /** A capability request's push (§2.1 `request`): its forward targets and, when nobody was there to see it, its responsible member. */
  async evaluateRequest(requestId: string): Promise<void> {
    const repo = this.deps.repo
    const now = this.now()
    const subject = requestPushSubject(requestId)
    const [audience, delivered] = await Promise.all([
      this.deps.requests?.audience(requestId, now) ?? Promise.resolve(null),
      repo.notices(subject)
    ])
    const orgId = audience?.orgId ?? delivered[0]?.orgId
    if (!orgId) return
    const agents = new Map<string, Agent | null>()
    const agentOf = async (id: string): Promise<Agent | null> => {
      if (!agents.has(id)) agents.set(id, await this.deps.agents.getUnscoped(id as never))
      return agents.get(id) ?? null
    }
    const options = new Map<string, Desired[]>()
    const agent = audience ? await agentOf(audience.agentId) : null
    if (audience && agent) {
      const label = cut(agent.displayName ?? agent.name, MAX_AGENT_NAME)
      for (const userId of audience.recipients) options.set(userId, [{ kind: 'request', routed: true, agent: label }])
    }
    await this.reconcile({
      orgId,
      key: requestKey(requestId),
      subject,
      target: { kind: 'capabilityRequest', id: requestId },
      options,
      delivered,
      agentOf,
      now,
      titleFor: async () => undefined
    })
  }

  /** Send the difference between what each member should be shown under one key and what was delivered. */
  private async reconcile(input: {
    orgId: string
    key: string
    /** What `push_notice.sessionId` holds for this key: a conversation's root, or `request:<id>`. */
    subject: string
    target: PushTarget
    options: Map<string, Desired[]>
    delivered: PushNoticeRow[]
    agentOf(id: string): Promise<Agent | null>
    titleFor(userId: string): Promise<string | undefined>
    now: Date
  }): Promise<void> {
    const { orgId, key, options, delivered, now } = input
    const repo = this.deps.repo
    const current = new Map(delivered.map((n) => [n.userId, n]))
    const users = [...new Set([...options.keys(), ...current.keys()])]
    if (users.length === 0) return
    const devices = await repo.devicesFor(orgId, users)
    const devicesOf = (userId: string) => devices.filter((d) => d.userId === userId)

    // The best option some device of the member admits; none, and the member is shown nothing.
    const desired = new Map<string, Desired>()
    for (const [userId, offered] of options) {
      const sorted = [...offered].sort(
        (a, b) => NOTICE_RANK[b.kind] - NOTICE_RANK[a.kind] || Number(b.routed) - Number(a.routed)
      )
      const pick = sorted.find((want) => devicesOf(userId).some((d) => deviceAllows(d.events, want.kind, want.routed)))
      if (pick) desired.set(userId, pick)
    }
    const changed = users.filter((u) => desired.get(u)?.kind !== current.get(u)?.kind)
    if (changed.length === 0) return

    const badges = await attentionFor({ repo, agent: (id) => input.agentOf(id) }, orgId, changed, now)
    const changes: PushNoticeChange[] = []
    const deliveries: PushDeliveryInsert[] = []
    const windows: Array<{ deviceId: string; at: Date; count: number }> = []

    for (const userId of changed) {
      const want = desired.get(userId)
      const had = current.get(userId)
      const badge = badges.get(userId)?.badge ?? 0
      const background = (clear: string[]): PushMessage => ({ type: 'background', orgId, clear, badge })
      if (!want) {
        changes.push({ op: 'delete', userId, key })
        for (const device of devicesOf(userId)) {
          deliveries.push(this.delivery(device, 'background', key, background([key]), now, CLEAR_TTL_MS))
        }
        continue
      }
      changes.push({ op: 'upsert', userId, key, kind: want.kind, sessionId: input.subject })
      // A downgrade (approval answered, chat still unread) re-alerts only after the cooldown, like any repeat.
      const coolingDown = had !== undefined && now.getTime() - had.notifiedAt.getTime() < CONVERSATION_ALERT_COOLDOWN_MS
      const quietDowngrade = had !== undefined && NOTICE_RANK[want.kind] < NOTICE_RANK[had.kind] && coolingDown
      const title = await input.titleFor(userId)
      for (const device of devicesOf(userId)) {
        if (!deviceAllows(device.events, want.kind, want.routed)) continue
        const window = this.alertWindow(device, now)
        if (coolingDown || quietDowngrade || window.count >= DEVICE_ALERT_CAP) {
          deliveries.push(this.delivery(device, 'background', key, background([]), now, ALERT_TTL_MS))
          continue
        }
        windows.push({ deviceId: device.id, at: window.at, count: window.count + 1 })
        const alert: PushMessage = {
          type: 'alert',
          kind: want.kind,
          orgId,
          key,
          target: input.target,
          agent: want.agent,
          ...(title !== undefined ? { title } : {}),
          badge
        }
        const ttl = want.until ? Math.min(ALERT_TTL_MS, want.until.getTime() - now.getTime()) : ALERT_TTL_MS
        deliveries.push(this.delivery(device, 'alert', key, alert, now, ttl))
      }
    }
    await repo.applyEvaluation(orgId, now, changes, deliveries, windows)
  }

  private alertWindow(device: PushDeviceRecord, now: Date): { at: Date; count: number } {
    if (!device.alertWindowAt || now.getTime() - device.alertWindowAt.getTime() >= DEVICE_ALERT_WINDOW_MS) {
      return { at: now, count: 0 }
    }
    return { at: device.alertWindowAt, count: device.alertWindowCount }
  }

  private delivery(
    device: PushDeviceRecord,
    pushType: 'alert' | 'background',
    collapseId: string,
    payload: PushMessage,
    now: Date,
    ttlMs: number
  ): PushDeliveryInsert {
    return { deviceId: device.id, pushType, collapseId, payload, expiresAt: new Date(now.getTime() + ttlMs) }
  }

  // ── outbox ───────────────────────────────────────────────────────────────

  private async deliverDue(): Promise<void> {
    const now = this.now()
    const claims = await this.deps.repo.claimDeliveries(
      this.owner,
      now,
      new Date(now.getTime() + CLAIM_MS),
      DELIVERY_BATCH
    )
    for (let i = 0; i < claims.length; i += SEND_CONCURRENCY) {
      await Promise.all(claims.slice(i, i + SEND_CONCURRENCY).map((claim) => this.send(claim)))
    }
    const farewells = await this.deps.repo.claimFarewells(
      this.owner,
      now,
      new Date(now.getTime() + CLAIM_MS),
      DELIVERY_BATCH
    )
    for (let i = 0; i < farewells.length; i += SEND_CONCURRENCY) {
      await Promise.all(farewells.slice(i, i + SEND_CONCURRENCY).map((claim) => this.sendFarewell(claim)))
    }
  }

  /** The signed-out push to a registration that no longer exists (mobile-devices-qr-login.md §7.3): one try per answer, never a row to delete. */
  private async sendFarewell(claim: PushFarewellClaim): Promise<void> {
    const repo = this.deps.repo
    const now = this.deps.clock.now()
    try {
      if (claim.expiresAt.getTime() <= now) return await repo.deleteFarewell(claim.id)
      const transport = this.deps.transports.get(claim.device.provider)
      if (!transport || !transport.accepts(claim.device.appId)) return await repo.deleteFarewell(claim.id)
      const pausedUntil = this.paused.get(claim.device.provider)
      if (pausedUntil !== undefined && pausedUntil > now) {
        return await repo.rescheduleFarewell(claim.id, new Date(pausedUntil), false)
      }
      const scope = orgScope(OrgId(claim.device.orgId))
      const token = await this.deps.cipher.open(claim.device.sealedToken, scope)
      // The member signed this phone in to the organization again since: the farewell would clear the new session.
      for (const sealed of await repo.tokensRegisteredSince(claim, claim.createdAt)) {
        if ((await this.deps.cipher.open(sealed, scope)) === token) return await repo.deleteFarewell(claim.id)
      }
      const result = await transport.send(
        {
          provider: claim.device.provider,
          platform: claim.device.platform,
          appId: claim.device.appId,
          apnsEnvironment: claim.device.apnsEnvironment,
          token
        },
        claim.payload,
        claim.expiresAt
      )
      if (result.status === 'credentials') {
        const until = now + PAUSE_MS
        this.paused.set(claim.device.provider, until)
        this.deps.log?.error(
          { provider: claim.device.provider, reason: result.message },
          'push: provider refused our credentials; pausing'
        )
        return await repo.rescheduleFarewell(claim.id, new Date(until), false)
      }
      if (result.status === 'retry') {
        const backoff = Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** claim.attempts)
        const next = now + Math.max(Math.round(backoff * (0.5 + this.random() / 2)), result.retryAfterMs ?? 0)
        if (next >= claim.expiresAt.getTime()) return await repo.deleteFarewell(claim.id)
        return await repo.rescheduleFarewell(claim.id, new Date(next), true)
      }
      if (result.status === 'rejected')
        this.deps.log?.warn({ provider: claim.device.provider, reason: result.message }, 'push: farewell rejected')
      await repo.deleteFarewell(claim.id)
    } catch (err) {
      this.deps.log?.warn({ err, provider: claim.device.provider }, 'push: farewell failed')
      await repo
        .rescheduleFarewell(claim.id, new Date(now + BACKOFF_BASE_MS * 2 ** Math.min(claim.attempts, 8)), true)
        .catch(() => {})
    }
  }

  private async send(claim: Awaited<ReturnType<PgPushRepo['claimDeliveries']>>[number]): Promise<void> {
    const repo = this.deps.repo
    const now = this.deps.clock.now()
    try {
      if (claim.expiresAt.getTime() <= now) {
        this.metrics.deliveryResult(claim.device.provider, 'expired')
        return await repo.deleteDelivery(claim.id)
      }
      const transport = this.deps.transports.get(claim.device.provider)
      if (!transport) return await repo.deleteDelivery(claim.id)
      // A row registered under an app the configuration no longer lists can never be sent to (§4.1).
      if (!transport.accepts(claim.device.appId)) return await repo.deleteDeviceById(claim.device.id)
      const pausedUntil = this.paused.get(claim.device.provider)
      if (pausedUntil !== undefined && pausedUntil > now) {
        return await repo.rescheduleDelivery(claim.id, new Date(pausedUntil), false)
      }
      // A newer evaluation may have superseded this message since it was claimed (§3.3).
      const state = await repo.claimState(claim.id, this.owner, new Date(now))
      if (state === 'lost') return
      if (state === 'superseded') return await repo.deleteDelivery(claim.id)
      const token = await this.deps.cipher.open(claim.device.sealedToken, orgScope(OrgId(claim.device.orgId)))
      const result = await transport.send(
        {
          provider: claim.device.provider,
          platform: claim.device.platform,
          appId: claim.device.appId,
          apnsEnvironment: claim.device.apnsEnvironment,
          token
        },
        claim.payload,
        claim.expiresAt
      )
      this.metrics.deliveryResult(claim.device.provider, result.status)
      switch (result.status) {
        case 'sent':
          await this.reportSent(claim.device.provider, now)
          return await repo.deleteDelivery(claim.id)
        case 'unregistered':
          this.deps.log?.info({ provider: claim.device.provider }, 'push: provider dropped a registration')
          return await repo.deleteDeviceById(claim.device.id)
        case 'rejected':
          this.deps.log?.warn({ provider: claim.device.provider, reason: result.message }, 'push: message rejected')
          return await repo.deleteDelivery(claim.id)
        case 'credentials': {
          const until = now + PAUSE_MS
          this.paused.set(claim.device.provider, until)
          this.deps.log?.error(
            { provider: claim.device.provider, reason: result.message },
            'push: provider refused our credentials; pausing'
          )
          this.statusSentAt.delete(claim.device.provider)
          await this.deps.status?.refused(claim.device.provider, result.message, new Date(now)).catch(() => {})
          return await repo.rescheduleDelivery(claim.id, new Date(until), false)
        }
        case 'retry': {
          const backoff = Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** claim.attempts)
          const jittered = Math.round(backoff * (0.5 + this.random() / 2))
          const next = now + Math.max(jittered, result.retryAfterMs ?? 0)
          if (next >= claim.expiresAt.getTime()) return await repo.deleteDelivery(claim.id)
          return await repo.rescheduleDelivery(claim.id, new Date(next), true)
        }
      }
    } catch (err) {
      this.metrics.deliveryResult(claim.device.provider, 'error' satisfies PushDeliveryOutcome)
      this.deps.log?.warn({ err, provider: claim.device.provider }, 'push: delivery failed')
      await repo
        .rescheduleDelivery(claim.id, new Date(now + BACKOFF_BASE_MS * 2 ** Math.min(claim.attempts, 8)), true)
        .catch(() => {})
    }
  }

  /** The first delivery after boot or a refusal marks the provider ready again; later ones refresh it now and then. */
  private async reportSent(provider: PushProvider, now: number): Promise<void> {
    const last = this.statusSentAt.get(provider)
    if (!this.deps.status || (last !== undefined && now - last < STATUS_SENT_EVERY_MS)) return
    this.statusSentAt.set(provider, now)
    await this.deps.status.sent(provider, new Date(now)).catch(() => {})
  }

  private async maintain(): Promise<void> {
    const now = this.now()
    await this.deps.repo.dropExpiredDeliveries(now)
    await this.deps.repo.dropExpiredFarewells(now)
    const reaped = await this.deps.repo.reapStaleDevices(new Date(now.getTime() - DEVICE_STALE_MS))
    if (reaped > 0) this.deps.log?.info({ reaped }, 'push: removed registrations not seen for 60 days')
  }
}
