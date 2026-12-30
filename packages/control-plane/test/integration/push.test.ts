// Mobile push (mobile-push.md): registration routes, each trigger hook, the worker's reconcile and outbox, and lifecycle.
import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import { prisma } from '../setup.db.js'
import { buildHttpApp, type HttpApp } from '../fakes/build-http.js'
import { FakeClock } from '../fakes/fake-clock.js'
import { seedAgent, seedDaemon } from '../fixtures/seed.js'
import { DEFAULT_ORG_ID, DEFAULT_OWNER_ID } from '../../prisma/seed.js'
import {
  PgAgentRepo,
  PgCapabilityRequestRepo,
  PgCronRepo,
  PgMcpProviderRepo,
  PgSessionRepo
} from '../../src/persistence/index.js'
import { requestPushAudience } from '../../src/capability/push-audience.js'
import { PgOAuthRepo } from '../../src/persistence/repositories/oauth.repo.js'
import { PgUserRepo } from '../../src/persistence/repositories/user.repo.js'
import { PgPushRepo, PushRegistrationRefused } from '../../src/persistence/repositories/push.repo.js'
import { PgWebchatMcpDelegationRepo } from '../../src/persistence/repositories/webchat-mcp-delegation.repo.js'
import { PgWebchatMcpOperationRepo } from '../../src/persistence/repositories/webchat-mcp-operation.repo.js'
import type { PushTriggerPolicy } from '../../src/persistence/push-trigger.js'
import { PlaintextSecretCipher } from '../../src/secrets/cipher.js'
import { PushService } from '../../src/push/service.js'
import { PushWorker, DEVICE_ALERT_CAP } from '../../src/push/worker.js'
import { PgPushStatusRepo } from '../../src/persistence/repositories/push-status.repo.js'
import type { PushDeliveryOutcome } from '../../src/observability/push-metrics.js'
import type { PushMessage, PushProvider } from '../../src/push/model.js'
import type { PushDeviceAddress, PushSendResult, PushTransport } from '../../src/push/transport.js'
import { AgentId, DaemonId, OrgId, SessionId } from '../../src/domain/ids.js'

const ORG = `/api/v1/orgs/${DEFAULT_ORG_ID}`
const APP_ID = 'com.example.app'
const GRACE = 8_000
const T0 = Date.parse('2026-12-03T10:00:00.000Z')

class FakeTransport implements PushTransport {
  constructor(readonly provider: PushProvider = 'fcm') {}
  sent: Array<{ device: PushDeviceAddress; message: PushMessage }> = []
  answers: PushSendResult[] = []
  accepts(appId: string): boolean {
    return appId === APP_ID
  }
  async send(device: PushDeviceAddress, message: PushMessage): Promise<PushSendResult> {
    const answer = this.answers.shift() ?? { status: 'sent' }
    if (answer.status === 'sent') this.sent.push({ device, message })
    return answer
  }
}

function harness(opts: { apns?: boolean } = {}) {
  const clock = new FakeClock(T0)
  const transport = new FakeTransport()
  const apns = new FakeTransport('apns')
  const transports = new Map<PushProvider, PushTransport>([['fcm', transport]])
  if (opts.apns) transports.set('apns', apns)
  const policy: PushTriggerPolicy = { enabled: true, graceMs: GRACE, now: () => clock.now() }
  const repo = new PgPushRepo(prisma)
  const session = new PgSessionRepo(prisma, {}, policy)
  const agents = new PgAgentRepo(prisma)
  const cipher = new PlaintextSecretCipher()
  const service = new PushService({
    mode: 'direct',
    transports,
    repo,
    cipher,
    clock,
    agents
  })
  const status = new PgPushStatusRepo(prisma)
  const results: Array<[string, PushDeliveryOutcome]> = []
  const lags: number[] = []
  const metrics = {
    deliveryResult: (provider: string, result: PushDeliveryOutcome) => results.push([provider, result]),
    triggerLag: (ms: number) => lags.push(ms)
  }
  const requests = new PgCapabilityRequestRepo(prisma, policy)
  const audienceDeps = {
    requests,
    agents,
    members: new PgUserRepo(prisma),
    mcpProviders: new PgMcpProviderRepo(prisma),
    crons: new PgCronRepo(prisma)
  }
  const worker = new PushWorker({
    repo,
    agents,
    session,
    transports,
    cipher,
    clock,
    random: () => 1,
    status,
    metrics,
    requests: { audience: (id, now) => requestPushAudience(audienceDeps, id, now) }
  })
  const register = (userId: string, installationId = randomUUID(), events?: Record<string, boolean>) =>
    service.register({ orgId: DEFAULT_ORG_ID, userId }, installationId, {
      provider: 'fcm',
      platform: 'android',
      appId: APP_ID,
      token: `token-${installationId}`,
      ...(events ? { events } : {})
    })
  /** Run the worker after `ms`: evaluation and delivery happen in one tick. */
  const after = async (ms: number) => {
    clock.advance(ms)
    await worker.tick()
  }
  const operations = new PgWebchatMcpOperationRepo(prisma, policy)
  return {
    clock,
    transport,
    apns,
    repo,
    session,
    operations,
    requests,
    service,
    worker,
    register,
    after,
    status,
    results,
    lags
  }
}

/** A webchat conversation with a live MCP grant whose current session is a fresh webchat session of `agentId`. */
async function mcpConversation(h: ReturnType<typeof harness>, agentId: string, daemonId: string, ownerId: string) {
  const conversationId = randomUUID()
  await prisma.webchatConversation.create({
    data: { id: conversationId, orgId: DEFAULT_ORG_ID, agentId, userId: ownerId }
  })
  const now = new Date(h.clock.now())
  const authority = (await new PgWebchatMcpDelegationRepo(prisma).establish({
    conversationId,
    userId: ownerId,
    orgId: OrgId(DEFAULT_ORG_ID),
    agentId: AgentId(agentId),
    expectedPlacement: { placementKind: 'daemon', daemonId, setId: null },
    now,
    expiresAt: new Date(now.getTime() + 3_600_000)
  }))!
  const grant = await prisma.webchatMcpAccessGrant.create({
    data: {
      authorityId: authority.id,
      descriptorInstanceId: randomUUID(),
      grantRevision: 1,
      tokenHash: `peppered:${conversationId}`,
      status: 'active',
      pendingExpiresAt: new Date(now.getTime() + 3_600_000),
      expiresAt: new Date(now.getTime() + 3_600_000),
      activatedAt: now
    }
  })
  const sessionId = await webchatSession(agentId, ownerId)
  await prisma.sessionMeta.update({ where: { id: sessionId }, data: { channel: conversationId } })
  await prisma.webchatConversation.update({
    where: { id: conversationId },
    data: { currentSessionId: sessionId, currentSessionRev: 1 }
  })
  let n = 0
  /** Ask for one MCP write confirmation, as the remote MCP route does. */
  const ask = async (ttlMs = 10 * 60_000) => {
    n += 1
    const at = new Date(h.clock.now())
    const created = await h.operations.createOrReplay({
      conversationId,
      grantId: grant.id,
      authorityGeneration: authority.generation,
      userId: ownerId,
      jsonRpcRequestId: `r:${n}`,
      requestHash: `request-${n}`,
      toolName: 'updateAgent',
      canonicalArguments: { id: agentId, displayName: `Name ${n}` },
      intentHash: `intent-${n}`,
      confirmationExpiresAt: new Date(at.getTime() + ttlMs),
      now: at
    })
    if (created.kind !== 'created') throw new Error(`expected a created operation, got ${created.kind}`)
    return created.operation.id
  }
  return { conversationId, sessionId, ask }
}

async function member(role: 'owner' | 'collaborator' | 'viewer' = 'collaborator'): Promise<string> {
  const user = await prisma.user.create({ data: { email: `m-${randomUUID()}@example.test` } })
  await prisma.membership.create({ data: { orgId: DEFAULT_ORG_ID, userId: user.id, role } })
  return user.id
}

async function webchatSession(
  agentId: string,
  ownerId: string,
  opts: {
    title?: string
    lastActivityAt?: Date
    taskParentSessionId?: string
    visibility?: 'private' | 'org' | 'editors'
    meeting?: boolean
    parentSessionId?: string
    triggeredBy?: string
  } = {}
): Promise<string> {
  const id = randomUUID()
  await prisma.sessionMeta.create({
    data: {
      id,
      agentId,
      orgId: DEFAULT_ORG_ID,
      platform: 'webchat',
      channel: randomUUID(),
      phase: 'start',
      visibility: opts.visibility ?? 'private',
      ownerIdentity: `user:${ownerId}`,
      title: opts.title ?? 'Ship the 1.4 notes',
      lastActivityAt: opts.lastActivityAt ?? new Date(T0 - 60_000),
      ...(opts.taskParentSessionId ? { taskParentSessionId: opts.taskParentSessionId } : {}),
      ...(opts.meeting ? { meeting: true } : {}),
      ...(opts.parentSessionId ? { parentSessionId: opts.parentSessionId } : {}),
      ...(opts.triggeredBy ? { triggeredBy: opts.triggeredBy } : {})
    }
  })
  return id
}

/** A milestone that moves the session's activity, as `event/session` records it. */
async function milestone(
  h: ReturnType<typeof harness>,
  agentId: string,
  sessionId: string,
  at = new Date(h.clock.now()),
  lastReplyAt?: Date | null
) {
  const result = await h.session.recordMilestone({
    sessionId: SessionId(sessionId),
    agentId: AgentId(agentId),
    phase: 'start',
    platform: 'webchat',
    at,
    lastActivityAt: at,
    ...(lastReplyAt !== undefined ? { lastReplyAt } : {})
  } as Parameters<PgSessionRepo['recordMilestone']>[0])
  expect(result.recorded).toBe(true)
}

async function seedPushAgent(opts: Parameters<typeof seedAgent>[2] = {}): Promise<string> {
  const id = randomUUID()
  await seedAgent(prisma, id, { name: `push-${id.slice(0, 8)}`, ...opts })
  await prisma.agent.update({ where: { id }, data: { displayName: 'Release bot' } })
  return id
}

/** Membership removal dates its farewells by the wall clock; move them onto the harness clock. */
const farewellsAtT0 = () =>
  prisma.pushFarewell.updateMany({
    data: { nextAttemptAt: new Date(T0), expiresAt: new Date(T0 + 24 * 60 * 60_000) }
  })

let running: HttpApp | undefined
afterEach(async () => {
  await running?.close()
  running = undefined
})

describe('push device routes', () => {
  it('registers, refreshes, lists without the token, and removes a device', async () => {
    const h = harness()
    running = buildHttpApp(prisma, undefined, undefined, undefined, { push: h.service })
    const id = randomUUID()
    const put = (body: Record<string, unknown>) =>
      running!.app.inject({ method: 'PUT', url: `${ORG}/me/push-devices/${id}`, payload: body })
    const first = await put({ provider: 'fcm', platform: 'android', appId: APP_ID, token: 'secret-token-1' })
    expect(first.statusCode).toBe(200)
    expect(first.json()).toEqual({
      installationId: id,
      delivery: 'on',
      events: { replies: true, approvals: true, allApprovals: false, requests: true }
    })
    // A token rotation updates the same row; omitted events keep the stored ones.
    await put({
      provider: 'fcm',
      platform: 'android',
      appId: APP_ID,
      token: 'secret-token-2',
      events: { replies: false }
    })
    const again = await put({
      provider: 'fcm',
      platform: 'android',
      appId: APP_ID,
      token: 'secret-token-3',
      appVersion: '1.2.0'
    })
    expect(again.json().events).toEqual({ replies: false, approvals: true, allApprovals: false, requests: true })
    const rows = await prisma.pushDevice.findMany()
    expect(rows).toHaveLength(1)
    expect(rows[0]!.token).toBe('secret-token-3')

    const list = await running.app.inject({ method: 'GET', url: `${ORG}/me/push-devices` })
    expect(list.statusCode).toBe(200)
    expect(list.body).not.toContain('secret-token')
    expect(list.json().devices).toMatchObject([{ installationId: id, provider: 'fcm', appVersion: '1.2.0' }])

    expect((await running.app.inject({ method: 'DELETE', url: `${ORG}/me/push-devices/${id}` })).statusCode).toBe(204)
    expect((await running.app.inject({ method: 'DELETE', url: `${ORG}/me/push-devices/${id}` })).statusCode).toBe(204)
    expect(await prisma.pushDevice.count()).toBe(0)
  })

  it('answers off for APNs, an unknown app, or a deployment without push, and keeps nothing', async () => {
    const h = harness()
    running = buildHttpApp(prisma, undefined, undefined, undefined, { push: h.service })
    const id = randomUUID()
    await h.register(DEFAULT_OWNER_ID, id)
    const apns = await running.app.inject({
      method: 'PUT',
      url: `${ORG}/me/push-devices/${id}`,
      payload: { provider: 'apns', platform: 'ios', appId: APP_ID, apnsEnvironment: 'sandbox', token: 'ab12' }
    })
    expect(apns.json()).toMatchObject({ delivery: 'off', reason: 'not_configured' })
    expect(await prisma.pushDevice.count()).toBe(0)
    const other = await running.app.inject({
      method: 'PUT',
      url: `${ORG}/me/push-devices/${randomUUID()}`,
      payload: { provider: 'fcm', platform: 'android', appId: 'com.example.other', token: 'x' }
    })
    expect(other.json()).toMatchObject({ delivery: 'off', reason: 'unsupported_app' })
    const invalid = await running.app.inject({
      method: 'PUT',
      url: `${ORG}/me/push-devices/${randomUUID()}`,
      payload: { provider: 'apns', platform: 'ios', appId: APP_ID, token: 'ab12' }
    })
    expect(invalid.statusCode).toBe(400)
    await running.close()

    running = buildHttpApp(prisma)
    const off = await running.app.inject({
      method: 'PUT',
      url: `${ORG}/me/push-devices/${randomUUID()}`,
      payload: { provider: 'fcm', platform: 'android', appId: APP_ID, token: 'x' }
    })
    expect(off.json()).toMatchObject({ delivery: 'off', reason: 'not_configured' })
  })

  it('accepts an iOS device once APNs is configured and sends to it with its APNs environment', async () => {
    const h = harness({ apns: true })
    running = buildHttpApp(prisma, undefined, undefined, undefined, { push: h.service })
    const id = randomUUID()
    const registered = await running.app.inject({
      method: 'PUT',
      url: `${ORG}/me/push-devices/${id}`,
      payload: { provider: 'apns', platform: 'ios', appId: APP_ID, apnsEnvironment: 'sandbox', token: 'ab12' }
    })
    expect(registered.json()).toMatchObject({ installationId: id, delivery: 'on' })
    expect(await prisma.pushDevice.findMany()).toMatchObject([{ provider: 'apns', apnsEnvironment: 'sandbox' }])

    const agentId = await seedPushAgent()
    const sessionId = await webchatSession(agentId, DEFAULT_OWNER_ID)
    await h.session.markRead(DEFAULT_OWNER_ID, [SessionId(sessionId)], new Date(T0 - 30_000))
    await milestone(h, agentId, sessionId)
    await h.after(GRACE)
    expect(h.transport.sent).toHaveLength(0)
    expect(h.apns.sent).toMatchObject([
      {
        device: { provider: 'apns', platform: 'ios', appId: APP_ID, apnsEnvironment: 'sandbox', token: 'ab12' },
        message: { type: 'alert', kind: 'reply', key: `conv:${sessionId}` }
      }
    ])
  })

  it('removes at send time a device registered under an app the configuration no longer lists', async () => {
    const h = harness({ apns: true })
    await h.service.register({ orgId: DEFAULT_ORG_ID, userId: DEFAULT_OWNER_ID }, randomUUID(), {
      provider: 'apns',
      platform: 'ios',
      appId: APP_ID,
      apnsEnvironment: 'production',
      token: 'ab12'
    })
    h.apns.accepts = () => false
    const agentId = await seedPushAgent()
    const sessionId = await webchatSession(agentId, DEFAULT_OWNER_ID)
    await h.session.markRead(DEFAULT_OWNER_ID, [SessionId(sessionId)], new Date(T0 - 30_000))
    await milestone(h, agentId, sessionId)
    await h.after(GRACE)
    expect(h.apns.sent).toHaveLength(0)
    expect(await prisma.pushDevice.count()).toBe(0)
  })

  it('counts the badge: unread own chats, approvals the caller may answer, and confirmations', async () => {
    const h = harness()
    running = buildHttpApp(prisma, undefined, undefined, undefined, { push: h.service })
    const agentId = await seedPushAgent()
    const unread = await webchatSession(agentId, DEFAULT_OWNER_ID, { lastActivityAt: new Date(T0) })
    await prisma.sessionReadState.create({
      data: { userId: DEFAULT_OWNER_ID, sessionId: unread, readAt: new Date(T0 - 1_000) }
    })
    const read = await webchatSession(agentId, DEFAULT_OWNER_ID, { lastActivityAt: new Date(T0 - 5_000) })
    await prisma.sessionReadState.create({ data: { userId: DEFAULT_OWNER_ID, sessionId: read, readAt: new Date(T0) } })
    const other = await member()
    const awaiting = await webchatSession(agentId, other, { visibility: 'org' })
    await prisma.sessionMeta.update({ where: { id: awaiting }, data: { activityState: 'awaiting_permission' } })
    // Another member's private chat is not the caller's to open, so its approval is not counted, as in the bell.
    const hidden = await webchatSession(agentId, other)
    await prisma.sessionMeta.update({ where: { id: hidden }, data: { activityState: 'awaiting_permission' } })
    const res = await running.app.inject({ method: 'GET', url: `${ORG}/me/attention` })
    expect(res.json()).toEqual({ unreadMyChats: 1, pendingApprovals: 1, pendingConfirmations: 0, badge: 2 })
  })

  it('leaves unread meetings out of the count, as My chats does, and keeps the chat that asked for one', async () => {
    const h = harness()
    await h.register(DEFAULT_OWNER_ID)
    running = buildHttpApp(prisma, undefined, undefined, undefined, { push: h.service })
    const agentId = await seedPushAgent()
    const own = { lastActivityAt: new Date(T0), triggeredBy: DEFAULT_OWNER_ID }
    const asking = await webchatSession(agentId, DEFAULT_OWNER_ID, own)
    const joined = await webchatSession(agentId, DEFAULT_OWNER_ID, { ...own, meeting: true, triggeredBy: 'meeting' })
    const asked = await webchatSession(agentId, DEFAULT_OWNER_ID, { ...own, meeting: true, parentSessionId: asking })
    const chat = await webchatSession(agentId, DEFAULT_OWNER_ID, own)
    const opened = [asking, joined, asked, chat].map((id) => SessionId(id))
    await h.session.markRead(DEFAULT_OWNER_ID, opened, new Date(T0 - 1_000))
    // Every one of them reads unread, so only the meeting rule tells them apart.
    expect(await h.session.unreadAmong(DEFAULT_OWNER_ID, opened)).toEqual(new Set(opened))

    const get = async <T>(path: string) =>
      (await running!.app.inject({ method: 'GET', url: `${ORG}${path}` })).json() as T
    const list = await get<{ sessions: { sessionId: string; unread?: boolean }[] }>(
      '/sessions?platform=webchat&mine=true&kind=conversation&view=flat'
    )
    const listed = list.sessions.filter((session) => session.unread).map((session) => session.sessionId)
    expect(listed.sort()).toEqual([asking, chat].sort())
    expect(await get('/me/attention')).toEqual({
      unreadMyChats: 2,
      pendingApprovals: 0,
      pendingConfirmations: 0,
      badge: 2
    })

    // The badge a push carries is the same count.
    await milestone(h, agentId, chat)
    await h.after(GRACE)
    expect(h.transport.sent.map((sent) => sent.message)).toMatchObject([{ key: `conv:${chat}`, badge: 2 }])

    // Reading the asking chat leaves the other one, whatever the meetings still hold.
    await h.session.markRead(DEFAULT_OWNER_ID, [SessionId(asking)], new Date(h.clock.now()))
    expect(await get('/me/attention')).toMatchObject({ unreadMyChats: 1, badge: 1 })
  })
})

describe('push triggers and worker', () => {
  it('pushes "replied" once a milestone leaves the owner’s chat unread past the grace period', async () => {
    const h = harness()
    await h.register(DEFAULT_OWNER_ID)
    const agentId = await seedPushAgent()
    const sessionId = await webchatSession(agentId, DEFAULT_OWNER_ID)
    await h.session.markRead(DEFAULT_OWNER_ID, [SessionId(sessionId)], new Date(T0 - 30_000))

    await milestone(h, agentId, sessionId)
    const trigger = await prisma.pushTrigger.findUniqueOrThrow({ where: { subject: `session:${sessionId}` } })
    expect(trigger.dueAt.getTime()).toBe(T0 + GRACE)
    // A repeat inside the burst never postpones the trigger.
    await h.after(3_000)
    await milestone(h, agentId, sessionId)
    expect(
      (await prisma.pushTrigger.findUniqueOrThrow({ where: { subject: `session:${sessionId}` } })).dueAt.getTime()
    ).toBe(T0 + GRACE)
    expect(h.transport.sent).toHaveLength(0)

    await h.after(GRACE)
    expect(h.transport.sent).toHaveLength(1)
    expect(h.transport.sent[0]!.message).toEqual({
      type: 'alert',
      kind: 'reply',
      orgId: DEFAULT_ORG_ID,
      key: `conv:${sessionId}`,
      target: { kind: 'conversation', id: sessionId },
      agent: 'Release bot',
      title: 'Ship the 1.4 notes',
      badge: 1
    })
    expect(await prisma.pushTrigger.count()).toBe(0)
    expect(await prisma.pushDelivery.count()).toBe(0)
    expect(await prisma.pushNotice.findMany()).toMatchObject([{ userId: DEFAULT_OWNER_ID, kind: 'reply' }])

    // More activity on a chat already shown as unread sends nothing new.
    await milestone(h, agentId, sessionId)
    await h.after(GRACE)
    expect(h.transport.sent).toHaveLength(1)
  })

  it('pushes "replied" only for the agent that replied in a two-agent conversation', async () => {
    const h = harness()
    await h.register(DEFAULT_OWNER_ID)
    const a = await seedPushAgent()
    const b = await seedPushAgent()
    await prisma.agent.update({ where: { id: b }, data: { displayName: 'Second bot' } })
    const replied = await webchatSession(a, DEFAULT_OWNER_ID)
    const silent = await webchatSession(b, DEFAULT_OWNER_ID, { title: 'Another title' })
    await h.session.markRead(DEFAULT_OWNER_ID, [SessionId(replied), SessionId(silent)], new Date(T0 - 30_000))

    // A's reply wakes B, whose turn ends without a post: B's activity moves, its last reply does not.
    await milestone(h, a, replied, new Date(h.clock.now()), new Date(h.clock.now()))
    await h.after(2_000)
    await milestone(h, b, silent, new Date(h.clock.now()), new Date(T0 - 4 * 60 * 60_000))
    await h.after(GRACE)

    expect(h.transport.sent.map(({ message }) => message)).toEqual([
      expect.objectContaining({ kind: 'reply', key: `conv:${replied}`, agent: 'Release bot', badge: 1 })
    ])
    expect(await h.session.unreadAmong(DEFAULT_OWNER_ID, [replied, silent])).toEqual(new Set([replied]))
  })

  it('waits for the reply, not the turn start, when the daemon reports replies', async () => {
    const h = harness()
    await h.register(DEFAULT_OWNER_ID)
    const agentId = await seedPushAgent()
    const sessionId = await webchatSession(agentId, DEFAULT_OWNER_ID)
    await h.session.markRead(DEFAULT_OWNER_ID, [SessionId(sessionId)], new Date(T0 - 30_000))
    // The turn starts; the agent has never posted here.
    await milestone(h, agentId, sessionId, new Date(h.clock.now()), null)
    await h.after(GRACE)
    expect(h.transport.sent).toHaveLength(0)
    await milestone(h, agentId, sessionId, new Date(h.clock.now()), new Date(h.clock.now()))
    await h.after(GRACE)
    expect(h.transport.sent.map(({ message }) => message)).toEqual([expect.objectContaining({ kind: 'reply' })])
    // An older snapshot replayed late never moves the reply back.
    await milestone(h, agentId, sessionId, new Date(h.clock.now()), new Date(T0))
    expect((await prisma.sessionMeta.findUniqueOrThrow({ where: { id: sessionId } })).lastReplyAt?.getTime()).toBe(
      T0 + GRACE
    )
  })

  it("titles a member session's push with its conversation's, the primary participant's", async () => {
    const h = harness()
    await h.register(DEFAULT_OWNER_ID)
    const primary = await seedPushAgent()
    const memberAgent = await seedPushAgent()
    const primarySession = await webchatSession(primary, DEFAULT_OWNER_ID, { title: 'Primary title' })
    const memberSession = await webchatSession(memberAgent, DEFAULT_OWNER_ID, { title: 'Member title' })
    const conversationId = randomUUID()
    await prisma.webchatConversation.create({
      data: { id: conversationId, orgId: DEFAULT_ORG_ID, agentId: primary, userId: DEFAULT_OWNER_ID }
    })
    await prisma.webchatConversationAgent.createMany({
      data: [
        {
          conversationId,
          agentId: primary,
          role: 'primary',
          ord: 0,
          currentSessionId: primarySession,
          addedByUserId: DEFAULT_OWNER_ID
        },
        {
          conversationId,
          agentId: memberAgent,
          role: 'member',
          ord: 1,
          currentSessionId: memberSession,
          addedByUserId: DEFAULT_OWNER_ID
        }
      ]
    })
    await prisma.sessionMeta.updateMany({
      where: { id: { in: [primarySession, memberSession] } },
      data: { channel: conversationId }
    })
    await h.session.markRead(DEFAULT_OWNER_ID, [SessionId(memberSession)], new Date(T0 - 30_000))
    await milestone(h, memberAgent, memberSession)
    await h.after(GRACE)
    expect(h.transport.sent.map(({ message }) => message)).toEqual([
      expect.objectContaining({ kind: 'reply', key: `conv:${memberSession}`, title: 'Primary title' })
    ])
  })

  it("keeps a private primary's title from a recipient of a published member session", async () => {
    const h = harness()
    const owner = await member()
    const editor = await member()
    await h.register(editor)
    const primary = await seedPushAgent()
    const memberAgent = await seedPushAgent({ visibility: 'restricted', sharedWith: [editor] })
    const primarySession = await webchatSession(primary, owner, { title: 'Private primary title' })
    const memberSession = await webchatSession(memberAgent, owner, { title: 'Member title', visibility: 'org' })
    const conversationId = randomUUID()
    await prisma.webchatConversation.create({
      data: { id: conversationId, orgId: DEFAULT_ORG_ID, agentId: primary, userId: owner }
    })
    await prisma.webchatConversationAgent.createMany({
      data: [
        {
          conversationId,
          agentId: primary,
          role: 'primary',
          ord: 0,
          currentSessionId: primarySession,
          addedByUserId: owner
        },
        {
          conversationId,
          agentId: memberAgent,
          role: 'member',
          ord: 1,
          currentSessionId: memberSession,
          addedByUserId: owner
        }
      ]
    })
    await prisma.sessionMeta.updateMany({
      where: { id: { in: [primarySession, memberSession] } },
      data: { channel: conversationId }
    })
    // The member session was published; its approval routes to the editor it is shared with, who cannot open the primary's.
    await h.session.setActivityState(SessionId(memberSession), AgentId(memberAgent), 'awaiting_permission')
    await h.after(GRACE)
    expect(h.transport.sent.map(({ message }) => message)).toEqual([
      expect.objectContaining({ kind: 'approval', title: 'Member title' })
    ])
  })

  it('sends nothing to a member who reads the chat within the grace period', async () => {
    const h = harness()
    await h.register(DEFAULT_OWNER_ID)
    const agentId = await seedPushAgent()
    const sessionId = await webchatSession(agentId, DEFAULT_OWNER_ID)
    await h.session.markRead(DEFAULT_OWNER_ID, [SessionId(sessionId)], new Date(T0 - 30_000))
    await milestone(h, agentId, sessionId)
    await h.after(2_000)
    await h.session.markRead(DEFAULT_OWNER_ID, [SessionId(sessionId)], new Date(h.clock.now()))
    await h.after(GRACE)
    expect(h.transport.sent).toHaveLength(0)
    expect(await prisma.pushTrigger.count()).toBe(0)
  })

  it('clears a delivered notification when the chat is read on another device', async () => {
    const h = harness()
    await h.register(DEFAULT_OWNER_ID)
    const agentId = await seedPushAgent()
    const sessionId = await webchatSession(agentId, DEFAULT_OWNER_ID)
    await h.session.markRead(DEFAULT_OWNER_ID, [SessionId(sessionId)], new Date(T0 - 30_000))
    await milestone(h, agentId, sessionId)
    await h.after(GRACE)
    expect(h.transport.sent).toHaveLength(1)

    // Marking a chat with no notice writes no trigger; this one has one and is evaluated at once.
    await h.session.markRead(DEFAULT_OWNER_ID, [SessionId(sessionId)], new Date(h.clock.now()))
    const trigger = await prisma.pushTrigger.findUniqueOrThrow({ where: { subject: `session:${sessionId}` } })
    expect(trigger.dueAt.getTime()).toBe(h.clock.now())
    await h.after(0)
    expect(h.transport.sent[1]!.message).toEqual({
      type: 'background',
      orgId: DEFAULT_ORG_ID,
      clear: [`conv:${sessionId}`],
      badge: 0
    })
    expect(await prisma.pushNotice.count()).toBe(0)
  })

  it('writes no trigger for an organization without devices, nor for a channel session', async () => {
    const h = harness()
    const agentId = await seedPushAgent()
    const sessionId = await webchatSession(agentId, DEFAULT_OWNER_ID)
    await milestone(h, agentId, sessionId)
    expect(await prisma.pushTrigger.count()).toBe(0)
    await h.register(DEFAULT_OWNER_ID)
    const slack = randomUUID()
    await prisma.sessionMeta.create({
      data: {
        id: slack,
        agentId,
        orgId: DEFAULT_ORG_ID,
        platform: 'slack',
        channel: 'C1',
        phase: 'start',
        lastActivityAt: new Date(T0)
      }
    })
    await h.session.recordMilestone({
      sessionId: SessionId(slack),
      agentId: AgentId(agentId),
      phase: 'start',
      platform: 'slack',
      channel: 'C1',
      at: new Date(T0)
    } as Parameters<PgSessionRepo['recordMilestone']>[0])
    expect(await prisma.pushTrigger.count()).toBe(0)
  })

  it('files a task session’s milestone under the conversation it belongs to', async () => {
    const h = harness()
    await h.register(DEFAULT_OWNER_ID)
    const agentId = await seedPushAgent()
    const root = await webchatSession(agentId, DEFAULT_OWNER_ID)
    const task = await webchatSession(agentId, DEFAULT_OWNER_ID, { taskParentSessionId: root })
    await h.session.markRead(DEFAULT_OWNER_ID, [SessionId(root)], new Date(T0 - 30_000))
    await milestone(h, agentId, task)
    expect(await prisma.pushTrigger.findMany({ select: { subject: true } })).toEqual([{ subject: `session:${root}` }])
    await h.after(GRACE)
    expect(h.transport.sent).toMatchObject([{ message: { kind: 'reply', target: { id: root } } }])
  })

  it('pushes an approval to the one routed member, opt-ins too, and clears it when answered', async () => {
    const h = harness()
    const owner = await member()
    const editor = await member()
    const optIn = await member()
    await h.register(owner)
    await h.register(editor)
    await h.register(optIn, randomUUID(), { allApprovals: true })
    const agentId = await seedPushAgent({ visibility: 'restricted', sharedWith: [editor, optIn] })
    const sessionId = await webchatSession(agentId, owner, { visibility: 'org' })

    // The owner is neither an editor nor allowed to approve in chat, so the route falls to the first editor shared with.
    expect(await h.session.setActivityState(SessionId(sessionId), AgentId(agentId), 'awaiting_permission')).toBe(true)
    await h.after(GRACE)
    const approvals = h.transport.sent.map((s) => [s.device.token, s.message])
    expect(approvals).toHaveLength(2)
    const recipients = await prisma.pushNotice.findMany({ select: { userId: true, kind: true } })
    expect(recipients.map((r) => r.userId).sort()).toEqual([editor, optIn].sort())
    expect(h.transport.sent[0]!.message).toMatchObject({
      type: 'alert',
      kind: 'approval',
      agent: 'Release bot',
      badge: 1
    })

    await h.session.setActivityState(SessionId(sessionId), AgentId(agentId), 'thinking')
    await h.after(GRACE)
    expect(h.transport.sent.slice(2).map((s) => s.message.type)).toEqual(['background', 'background'])
    expect(await prisma.pushNotice.count()).toBe(0)
  })

  it('routes an approval to the chat owner where people in chat may approve', async () => {
    const h = harness()
    const owner = await member()
    await h.register(owner)
    await h.register(DEFAULT_OWNER_ID)
    const agentId = await seedPushAgent({ runtimeOverrides: { chatActions: 'approve' } })
    const sessionId = await webchatSession(agentId, owner)
    await h.session.setActivityState(SessionId(sessionId), AgentId(agentId), 'awaiting_permission')
    await h.after(GRACE)
    expect(await prisma.pushNotice.findMany({ select: { userId: true } })).toEqual([{ userId: owner }])
  })

  it('keeps a private chat’s approval to members who may open it: nobody else, an Owner included', async () => {
    const h = harness()
    // A viewer may not answer, and nobody else may open the chat.
    const owner = await member('viewer')
    await h.register(owner)
    await h.register(DEFAULT_OWNER_ID, randomUUID(), { allApprovals: true })
    const agentId = await seedPushAgent()
    const sessionId = await webchatSession(agentId, owner)
    await h.session.setActivityState(SessionId(sessionId), AgentId(agentId), 'awaiting_permission')
    await h.after(GRACE)
    expect(h.transport.sent).toHaveLength(0)
    expect(await prisma.pushNotice.count()).toBe(0)
  })

  it('falls back to the first organization owner', async () => {
    const h = harness()
    const owner = await member('viewer')
    await h.register(owner)
    await h.register(DEFAULT_OWNER_ID)
    // A viewer the agent is shared with cannot edit it, and nobody created it in the console.
    const agentId = await seedPushAgent({ visibility: 'restricted', sharedWith: [owner] })
    const sessionId = await webchatSession(agentId, owner, { visibility: 'org' })
    await h.session.setActivityState(SessionId(sessionId), AgentId(agentId), 'awaiting_permission')
    await h.after(GRACE)
    expect(await prisma.pushNotice.findMany({ select: { userId: true } })).toEqual([{ userId: DEFAULT_OWNER_ID }])
  })

  it('absorbs the reconnect flap of a closed connection and keeps the approval shown', async () => {
    const h = harness()
    await h.register(DEFAULT_OWNER_ID)
    const daemonId = randomUUID()
    await seedDaemon(prisma, daemonId)
    const agentId = await seedPushAgent()
    const sessionId = await webchatSession(agentId, DEFAULT_OWNER_ID)
    await prisma.sessionMeta.update({ where: { id: sessionId }, data: { daemonId } })
    await h.session.setActivityState(SessionId(sessionId), AgentId(agentId), 'awaiting_permission')
    await h.after(GRACE)
    expect(h.transport.sent).toHaveLength(1)

    const cleared = await h.session.clearAwaitingPermissionForDaemon(DaemonId(daemonId))
    expect(cleared).toHaveLength(1)
    await h.after(50)
    await h.session.setActivityState(SessionId(sessionId), AgentId(agentId), 'awaiting_permission')
    await h.after(GRACE)
    expect(h.transport.sent).toHaveLength(1)
    expect(await prisma.pushNotice.findMany({ select: { kind: true } })).toEqual([{ kind: 'approval' }])
  })

  it('leaves the title out when the organization hides titles', async () => {
    const h = harness()
    await prisma.org.update({ where: { id: DEFAULT_ORG_ID }, data: { pushHideTitles: true } })
    await h.register(DEFAULT_OWNER_ID)
    const agentId = await seedPushAgent()
    const sessionId = await webchatSession(agentId, DEFAULT_OWNER_ID)
    await h.session.setActivityState(SessionId(sessionId), AgentId(agentId), 'awaiting_permission')
    await h.after(GRACE)
    expect(h.transport.sent[0]!.message).not.toHaveProperty('title')
  })

  it('honours a device that turned a kind off', async () => {
    const h = harness()
    await h.register(DEFAULT_OWNER_ID, randomUUID(), { replies: false })
    const agentId = await seedPushAgent()
    const sessionId = await webchatSession(agentId, DEFAULT_OWNER_ID)
    await h.session.markRead(DEFAULT_OWNER_ID, [SessionId(sessionId)], new Date(T0 - 30_000))
    await milestone(h, agentId, sessionId)
    await h.after(GRACE)
    expect(h.transport.sent).toHaveLength(0)
    expect(await prisma.pushNotice.count()).toBe(0)
  })

  it('falls back to "replied" for a member whose devices turned approvals off', async () => {
    const h = harness()
    await h.register(DEFAULT_OWNER_ID, randomUUID(), { approvals: false })
    const agentId = await seedPushAgent()
    const sessionId = await webchatSession(agentId, DEFAULT_OWNER_ID)
    await h.session.markRead(DEFAULT_OWNER_ID, [SessionId(sessionId)], new Date(T0 - 30_000))
    await milestone(h, agentId, sessionId)
    await h.session.setActivityState(SessionId(sessionId), AgentId(agentId), 'awaiting_permission')
    await h.after(GRACE)
    expect(h.transport.sent).toMatchObject([{ message: { type: 'alert', kind: 'reply' } }])
  })

  it('caps alerts per device and sends the badge-only form above it', async () => {
    const h = harness()
    await h.register(DEFAULT_OWNER_ID)
    const agentId = await seedPushAgent()
    const sessions: string[] = []
    for (let i = 0; i <= DEVICE_ALERT_CAP; i++) sessions.push(await webchatSession(agentId, DEFAULT_OWNER_ID))
    for (const id of sessions) await h.session.setActivityState(SessionId(id), AgentId(agentId), 'awaiting_permission')
    await h.after(GRACE)
    const types = h.transport.sent.map((s) => s.message.type)
    expect(types.filter((t) => t === 'alert')).toHaveLength(DEVICE_ALERT_CAP)
    expect(types.filter((t) => t === 'background')).toHaveLength(1)
  })
})

describe('push: MCP write confirmations', () => {
  async function setup(h: ReturnType<typeof harness>) {
    const daemonId = randomUUID()
    await seedDaemon(prisma, daemonId)
    const agentId = randomUUID()
    await seedAgent(prisma, agentId, { daemonId, name: `push-${agentId.slice(0, 8)}` })
    await prisma.agent.update({ where: { id: agentId }, data: { displayName: 'Release bot' } })
    return { agentId, ...(await mcpConversation(h, agentId, daemonId, DEFAULT_OWNER_ID)) }
  }

  it('pushes "wants to make a change" to the conversation owner and clears it when denied', async () => {
    const h = harness()
    await h.register(DEFAULT_OWNER_ID)
    const { conversationId, sessionId, ask } = await setup(h)
    const operationId = await ask()
    await h.after(GRACE)
    expect(h.transport.sent).toHaveLength(1)
    expect(h.transport.sent[0]!.message).toEqual({
      type: 'alert',
      kind: 'confirm',
      orgId: DEFAULT_ORG_ID,
      key: `conv:${sessionId}`,
      target: { kind: 'conversation', id: sessionId },
      agent: 'Release bot',
      title: 'Ship the 1.4 notes',
      badge: 1
    })
    // The tool's name and arguments never leave the Control Plane.
    expect(JSON.stringify(h.transport.sent[0]!.message)).not.toContain('updateAgent')
    // The alert lives no longer than the confirmation can still be answered.
    expect(await prisma.pushNotice.findMany({ select: { kind: true, userId: true } })).toEqual([
      { kind: 'confirm', userId: DEFAULT_OWNER_ID }
    ])

    expect(await h.operations.deny(operationId, conversationId, DEFAULT_OWNER_ID, new Date(h.clock.now()))).toBe(true)
    await h.after(0)
    expect(h.transport.sent[1]!.message).toMatchObject({ type: 'background', clear: [`conv:${sessionId}`], badge: 0 })
    expect(await prisma.pushNotice.count()).toBe(0)
  })

  it('clears the push once the confirmation is approved', async () => {
    const h = harness()
    await h.register(DEFAULT_OWNER_ID)
    const { conversationId, ask } = await setup(h)
    const operationId = await ask()
    await h.after(GRACE)
    const claimedAt = new Date(h.clock.now())
    const claimed = await h.operations.claimForApproval({
      operationId,
      conversationId,
      userId: DEFAULT_OWNER_ID,
      executionAttemptId: randomUUID(),
      claimedAt,
      recoveryDeadline: new Date(claimedAt.getTime() + 60_000)
    })
    expect(claimed?.status).toBe('executing')
    await h.after(0)
    expect(h.transport.sent.map((s) => s.message.type)).toEqual(['alert', 'background'])
    expect(await prisma.pushNotice.count()).toBe(0)
  })

  it('clears the push when the reaper expires the confirmation, and caps the alert at its expiry', async () => {
    const h = harness()
    await h.register(DEFAULT_OWNER_ID)
    const { sessionId, ask } = await setup(h)
    await ask(60_000)
    h.clock.advance(GRACE)
    await h.worker.evaluate(sessionId)
    const delivery = await prisma.pushDelivery.findFirst({ where: { pushType: 'alert' } })
    expect(delivery!.expiresAt.getTime()).toBe(T0 + 60_000)
    await h.after(0)
    h.clock.advance(60_000)
    expect((await h.operations.reap(new Date(h.clock.now()))).markedStale).toBe(1)
    await h.after(0)
    expect(h.transport.sent.map((s) => s.message.type)).toEqual(['alert', 'background'])
    expect(await prisma.pushNotice.count()).toBe(0)
  })

  it('lets an approval in the same conversation outrank the confirmation, and honours approvals turned off', async () => {
    const h = harness()
    await h.register(DEFAULT_OWNER_ID)
    const { agentId, sessionId, ask } = await setup(h)
    await ask()
    await h.session.setActivityState(SessionId(sessionId), AgentId(agentId), 'awaiting_permission')
    await h.after(GRACE)
    expect(h.transport.sent).toMatchObject([{ message: { type: 'alert', kind: 'approval', badge: 2 } }])

    const quiet = harness()
    await prisma.pushDevice.deleteMany()
    await quiet.register(DEFAULT_OWNER_ID, randomUUID(), { approvals: false, replies: false })
    const other = await setup(quiet)
    await other.ask()
    await quiet.after(GRACE)
    expect(quiet.transport.sent).toHaveLength(0)
  })
})

describe('push outbox', () => {
  it('drops an alert waiting to be retried once the approval is answered, and sends only the clear', async () => {
    const h = harness()
    h.transport.answers = [{ status: 'retry', retryAfterMs: 60_000 }]
    await h.register(DEFAULT_OWNER_ID)
    const agentId = await seedPushAgent()
    const sessionId = await webchatSession(agentId, DEFAULT_OWNER_ID)
    await h.session.setActivityState(SessionId(sessionId), AgentId(agentId), 'awaiting_permission')
    await h.after(GRACE)
    await h.session.setActivityState(SessionId(sessionId), AgentId(agentId), 'thinking')
    await h.after(GRACE)
    await h.after(60_000)
    expect(h.transport.sent.map((s) => s.message.type)).toEqual(['background'])
    expect(await prisma.pushDelivery.count()).toBe(0)
  })

  it('holds a clear behind an alert in flight on another replica, which then drops the superseded alert', async () => {
    const h = harness()
    h.transport.answers = [{ status: 'retry', retryAfterMs: 1_000 }]
    await h.register(DEFAULT_OWNER_ID)
    const agentId = await seedPushAgent()
    const sessionId = await webchatSession(agentId, DEFAULT_OWNER_ID)
    await h.session.setActivityState(SessionId(sessionId), AgentId(agentId), 'awaiting_permission')
    await h.after(GRACE)
    // Another replica claims the retried alert and is about to send it.
    h.clock.advance(1_000)
    const other = randomUUID()
    const now = new Date(h.clock.now())
    const [inFlight] = await h.repo.claimDeliveries(other, now, new Date(now.getTime() + 30_000), 10)
    expect(inFlight?.payload.type).toBe('alert')

    await h.session.setActivityState(SessionId(sessionId), AgentId(agentId), 'thinking')
    await h.after(GRACE)
    expect(h.transport.sent).toHaveLength(0)
    expect(await h.repo.claimState(inFlight!.id, other, new Date(h.clock.now()))).toBe('superseded')
    await h.repo.deleteDelivery(inFlight!.id)
    await h.after(0)
    expect(h.transport.sent.map((s) => s.message.type)).toEqual(['background'])
  })

  async function oneApproval(h: ReturnType<typeof harness>) {
    await h.register(DEFAULT_OWNER_ID)
    const agentId = await seedPushAgent()
    const sessionId = await webchatSession(agentId, DEFAULT_OWNER_ID)
    await h.session.setActivityState(SessionId(sessionId), AgentId(agentId), 'awaiting_permission')
  }

  it('deletes a device the provider no longer knows', async () => {
    const h = harness()
    h.transport.answers = [{ status: 'unregistered' }]
    await oneApproval(h)
    await h.after(GRACE)
    expect(await prisma.pushDevice.count()).toBe(0)
    expect(await prisma.pushDelivery.count()).toBe(0)
    expect(await prisma.pushNotice.count()).toBe(0)
  })

  it('retries with backoff, honouring Retry-After', async () => {
    const h = harness()
    h.transport.answers = [{ status: 'retry', retryAfterMs: 5_000 }, { status: 'retry' }]
    await oneApproval(h)
    await h.after(GRACE)
    const first = await prisma.pushDelivery.findFirstOrThrow()
    expect(first.attempts).toBe(1)
    expect(first.nextAttemptAt.getTime()).toBe(h.clock.now() + 5_000)
    await h.after(5_000)
    const second = await prisma.pushDelivery.findFirstOrThrow()
    expect(second.attempts).toBe(2)
    expect(second.nextAttemptAt.getTime()).toBe(h.clock.now() + 2_000)
    await h.after(2_000)
    expect(h.transport.sent).toHaveLength(1)
    expect(await prisma.pushDelivery.count()).toBe(0)
  })

  it('pauses the transport on refused credentials and keeps the row', async () => {
    const h = harness()
    h.transport.answers = [{ status: 'credentials', message: 'auth' }]
    await oneApproval(h)
    await h.after(GRACE)
    const row = await prisma.pushDelivery.findFirstOrThrow()
    expect(row.attempts).toBe(0)
    expect(row.nextAttemptAt.getTime()).toBe(h.clock.now() + 5 * 60_000)
    await h.after(5 * 60_000)
    expect(h.transport.sent).toHaveLength(1)
  })

  it('drops a message past its expiry instead of sending it', async () => {
    const h = harness()
    h.transport.answers = [{ status: 'credentials', message: 'auth' }]
    await oneApproval(h)
    await h.after(GRACE)
    await h.after(2 * 60 * 60_000)
    expect(h.transport.sent).toHaveLength(0)
    expect(await prisma.pushDelivery.count()).toBe(0)
  })
})

describe('push: capability requests', () => {
  /** An agent's request for a setting, raised from a conversation with nobody present unless `askers` says otherwise. */
  async function request(h: ReturnType<typeof harness>, agentId: string, opts: { nobody?: boolean } = {}) {
    const id = randomUUID()
    const at = new Date(h.clock.now())
    const created = await h.requests.create({
      id,
      orgId: OrgId(DEFAULT_ORG_ID),
      agentId: AgentId(agentId),
      kind: 'agent-settings',
      target: 'model',
      want: { model: 'large' },
      summary: 'Model: large',
      reason: 'the task needs a larger model',
      createdAt: at,
      expiresAt: new Date(at.getTime() + 7 * 24 * 3_600_000),
      origin: {
        sessionId: randomUUID(),
        sessionKey: 'webchat:example',
        platform: opts.nobody === false ? 'webchat' : 'cron',
        placeLabel: null,
        external: false,
        askers:
          opts.nobody === false
            ? { people: [{ kind: 'member', platform: 'webchat', integrationId: 'w', userId: 'u' }], nobody: false }
            : { people: [], nobody: true }
      }
    } as Parameters<PgCapabilityRequestRepo['create']>[0])
    expect(created).not.toBeNull()
    return created!
  }

  it('tells the responsible editor of a request nobody saw, and clears it when settled', async () => {
    const h = harness()
    const creator = await member()
    await h.register(creator)
    const agentId = await seedPushAgent({ createdByUserId: creator })
    const row = await request(h, agentId)
    await h.after(GRACE)
    expect(h.transport.sent).toHaveLength(1)
    expect(h.transport.sent[0]!.message).toEqual({
      type: 'alert',
      kind: 'request',
      orgId: DEFAULT_ORG_ID,
      key: `req:${row.id}`,
      target: { kind: 'capabilityRequest', id: row.id },
      agent: 'Release bot',
      badge: 0
    })
    // What the agent asked for and why stay on the server.
    expect(JSON.stringify(h.transport.sent[0]!.message)).not.toContain('large')

    await h.requests.settle(row.id, row.generation, {
      status: 'declined',
      outcome: null,
      differs: false,
      note: null,
      settledBy: null,
      settledRevision: null,
      at: new Date(h.clock.now())
    })
    await h.after(0)
    expect(h.transport.sent[1]!.message).toMatchObject({ type: 'background', clear: [`req:${row.id}`] })
    expect(await prisma.pushNotice.count()).toBe(0)
  })

  it('pushes a forwarded request to its target only, and honours requests turned off', async () => {
    const h = harness()
    const creator = await member()
    const target = await member()
    const quiet = await member()
    await h.register(creator)
    await h.register(target)
    await h.register(quiet, randomUUID(), { requests: false })
    const agentId = await seedPushAgent({
      visibility: 'restricted',
      sharedWith: [target, quiet],
      createdByUserId: creator
    })
    // Someone was in the conversation and saw the card: nobody is told until it is forwarded.
    const row = await request(h, agentId, { nobody: false })
    await h.after(GRACE)
    expect(h.transport.sent).toHaveLength(0)

    await h.requests.recordForward(row.id, row.generation, target, new Date(h.clock.now()))
    await h.requests.recordForward(row.id, row.generation, quiet, new Date(h.clock.now()))
    await h.after(0)
    expect(h.transport.sent.map((s) => s.message)).toMatchObject([{ type: 'alert', kind: 'request' }])
    expect(await prisma.pushNotice.findMany({ select: { userId: true, kind: true } })).toEqual([
      { userId: target, kind: 'request' }
    ])
  })
})

describe('push status and metrics', () => {
  it('publishes the boot view, marks refused credentials, and recovers on the next delivery', async () => {
    const h = harness()
    await prisma.pushProviderStatus.create({ data: { provider: 'apns', state: 'ready', updatedAt: new Date(T0) } })
    await h.status.publishBoot([{ provider: 'fcm', state: 'ready' }], new Date(T0))
    expect(await h.status.list()).toMatchObject([{ provider: 'fcm', state: 'ready', detail: null }])

    await h.register(DEFAULT_OWNER_ID)
    const agentId = await seedPushAgent()
    const sessionId = await webchatSession(agentId, DEFAULT_OWNER_ID)
    h.transport.answers.push({ status: 'credentials', message: 'Google rejected the service-account key' })
    await h.session.setActivityState(SessionId(sessionId), AgentId(agentId), 'awaiting_permission')
    await h.after(GRACE)
    expect(await h.status.list()).toMatchObject([
      {
        provider: 'fcm',
        state: 'refused',
        detail: 'Google rejected the service-account key',
        lastFailureAt: new Date(T0 + GRACE)
      }
    ])
    expect(h.results).toEqual([['fcm', 'credentials']])
    expect(h.lags).toEqual([0])

    // The pause ends and the held alert goes through: the provider reads ready again.
    await h.after(5 * 60_000)
    expect(h.transport.sent).toHaveLength(1)
    expect(await h.status.list()).toMatchObject([{ provider: 'fcm', state: 'ready', detail: null }])
    expect(h.results).toEqual([
      ['fcm', 'credentials'],
      ['fcm', 'sent']
    ])
  })

  it('counts registered devices per provider', async () => {
    const h = harness()
    await h.register(DEFAULT_OWNER_ID)
    await h.register(DEFAULT_OWNER_ID)
    expect(await h.repo.devicesByProvider()).toEqual([{ provider: 'fcm', count: 2 }])
  })
})

describe('push lifecycle', () => {
  it('removes a member’s devices and notices when they leave the organization', async () => {
    const h = harness()
    const leaving = await member()
    await h.register(leaving)
    await prisma.pushNotice.create({
      data: {
        orgId: DEFAULT_ORG_ID,
        userId: leaving,
        key: 'conv:x',
        kind: 'reply',
        sessionId: 'x',
        notifiedAt: new Date(T0)
      }
    })
    await new PgUserRepo(prisma).removeMember(DEFAULT_ORG_ID, leaving, DEFAULT_OWNER_ID)
    expect(await prisma.pushDevice.count()).toBe(0)
    expect(await prisma.pushNotice.count()).toBe(0)
    // The phone still gets one signed-out push that clears what it shows (mobile-devices-qr-login.md §7.3).
    await farewellsAtT0()
    await h.after(0)
    expect(h.transport.sent).toHaveLength(1)
    expect(h.transport.sent[0]!.device.token).toMatch(/^token-/)
    expect(h.transport.sent[0]!.message).toEqual({
      type: 'background',
      orgId: DEFAULT_ORG_ID,
      clear: ['conv:x'],
      badge: 0,
      signedOut: true,
      at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/)
    })
    expect(await prisma.pushFarewell.count()).toBe(0)
  })

  it('retries a farewell the provider throttles, and drops one for an app no longer configured', async () => {
    const h = harness()
    const leaving = await member()
    await h.register(leaving)
    await prisma.pushDevice.create({
      data: {
        orgId: DEFAULT_ORG_ID,
        userId: leaving,
        installationId: randomUUID(),
        provider: 'fcm',
        platform: 'android',
        appId: 'com.example.retired',
        token: 'old-token',
        events: {},
        lastSeenAt: new Date(T0)
      }
    })
    h.transport.answers = [{ status: 'retry', retryAfterMs: 5_000 }]
    await new PgUserRepo(prisma).removeMember(DEFAULT_ORG_ID, leaving, DEFAULT_OWNER_ID)
    expect(await prisma.pushFarewell.count()).toBe(2)
    await farewellsAtT0()
    await h.after(0)
    const left = await prisma.pushFarewell.findFirstOrThrow()
    expect(left).toMatchObject({ appId: APP_ID, attempts: 1 })
    expect(left.nextAttemptAt.getTime()).toBe(h.clock.now() + 5_000)
    await h.after(5_000)
    expect(h.transport.sent.map((m) => m.message)).toMatchObject([{ signedOut: true }])
    expect(await prisma.pushFarewell.count()).toBe(0)
  })

  it('refuses a registration made with a personal API key, whose revocation would not reach the device', async () => {
    const h = harness()
    const key = await prisma.apiKey.create({
      data: {
        principalType: 'user',
        orgId: DEFAULT_ORG_ID,
        userId: DEFAULT_OWNER_ID,
        hash: randomUUID(),
        displayTail: '…test'
      }
    })
    await expect(
      h.service.register({ orgId: DEFAULT_ORG_ID, userId: DEFAULT_OWNER_ID, apiKeyId: key.id }, randomUUID(), {
        provider: 'fcm',
        platform: 'android',
        appId: APP_ID,
        token: 't1'
      })
    ).rejects.toBeInstanceOf(PushRegistrationRefused)
    expect(await prisma.pushDevice.count()).toBe(0)
  })

  it('removes the devices a revoked OAuth grant registered', async () => {
    const h = harness()
    const grant = await prisma.oAuthGrant.create({
      data: { userId: DEFAULT_OWNER_ID, orgId: DEFAULT_ORG_ID, clientId: 'client-1', scopes: ['mcp:read'] }
    })
    const key = await prisma.apiKey.create({
      data: {
        principalType: 'oauth',
        orgId: DEFAULT_ORG_ID,
        userId: DEFAULT_OWNER_ID,
        oauthGrantId: grant.id,
        hash: randomUUID(),
        displayTail: '…test',
        scopes: ['mcp:read']
      }
    })
    const viaGrant = randomUUID()
    await h.service.register({ orgId: DEFAULT_ORG_ID, userId: DEFAULT_OWNER_ID, apiKeyId: key.id }, viaGrant, {
      provider: 'fcm',
      platform: 'android',
      appId: APP_ID,
      token: 't1'
    })
    const viaConsole = randomUUID()
    await h.register(DEFAULT_OWNER_ID, viaConsole)
    expect((await prisma.pushDevice.findFirstOrThrow({ where: { installationId: viaGrant } })).oauthGrantId).toBe(
      grant.id
    )
    await new PgOAuthRepo(prisma).revokeGrant(grant.id, new Date(T0))
    expect((await prisma.pushDevice.findMany()).map((d) => d.installationId)).toEqual([viaConsole])
    // The app's own sign-out asks for no farewell; it clears its notifications itself.
    expect(await prisma.pushFarewell.count()).toBe(0)
  })

  it('queues a farewell to the registrations of a grant revoked from the console', async () => {
    const h = harness()
    const grant = await prisma.oAuthGrant.create({
      data: { userId: DEFAULT_OWNER_ID, orgId: DEFAULT_ORG_ID, clientId: 'client-1', scopes: ['mcp:read'] }
    })
    const key = await prisma.apiKey.create({
      data: {
        principalType: 'oauth',
        orgId: DEFAULT_ORG_ID,
        userId: DEFAULT_OWNER_ID,
        oauthGrantId: grant.id,
        hash: randomUUID(),
        displayTail: '…test',
        scopes: ['mcp:read']
      }
    })
    await h.service.register({ orgId: DEFAULT_ORG_ID, userId: DEFAULT_OWNER_ID, apiKeyId: key.id }, randomUUID(), {
      provider: 'fcm',
      platform: 'android',
      appId: APP_ID,
      token: 'grant-token'
    })
    await h.register(DEFAULT_OWNER_ID)
    await new PgOAuthRepo(prisma).revokeGrant(grant.id, new Date(T0), { farewell: true })
    const farewells = await prisma.pushFarewell.findMany()
    expect(farewells.map((f) => f.token)).toEqual(['grant-token'])
    await h.after(0)
    expect(h.transport.sent).toMatchObject([
      {
        device: { token: 'grant-token' },
        message: { type: 'background', clear: [], badge: 0, signedOut: true, at: new Date(T0).toISOString() }
      }
    ])
  })

  it('drops a farewell once the member signed the same phone in to the organization again', async () => {
    const h = harness()
    const leaving = await member()
    const first = randomUUID()
    await h.register(leaving, first)
    h.transport.answers = [{ status: 'retry', retryAfterMs: 5_000 }]
    await new PgUserRepo(prisma).removeMember(DEFAULT_ORG_ID, leaving, DEFAULT_OWNER_ID)
    await farewellsAtT0()
    await prisma.pushFarewell.updateMany({ data: { createdAt: new Date(T0) } })
    await h.after(0)
    expect(await prisma.pushFarewell.count()).toBe(1)
    // Back in the organization, the same phone token registers under a new account.
    await prisma.membership.create({ data: { orgId: DEFAULT_ORG_ID, userId: leaving, role: 'collaborator' } })
    await h.service.register({ orgId: DEFAULT_ORG_ID, userId: leaving }, randomUUID(), {
      provider: 'fcm',
      platform: 'android',
      appId: APP_ID,
      token: `token-${first}`
    })
    await h.after(5_000)
    expect(h.transport.sent).toHaveLength(0)
    expect(await prisma.pushFarewell.count()).toBe(0)
  })
})
