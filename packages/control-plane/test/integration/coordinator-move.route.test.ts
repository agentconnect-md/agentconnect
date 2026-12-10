import { afterEach, expect, it, vi } from 'vitest'
import { coordinatorConversationId, SESSION_MODE_AUTO_V1_FEATURE } from '@agentconnect.md/protocol'
import { prisma } from '../setup.db.js'
import { seedAgent, seedDaemon, seedSessionMeta, seedDutyGroup } from '../fixtures/seed.js'
import { joinPool } from '../fakes/member-set.js'
import { buildHttpApp, type HttpApp } from '../fakes/build-http.js'
import type { ControlSender } from '../../src/orchestrator/outbound.js'
import { DEFAULT_ORG_ID, DEFAULT_OWNER_ID } from '../../prisma/seed.js'
import { AgentId, OrgId, SessionId, DaemonId } from '../../src/domain/ids.js'

const SOURCE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const TARGET = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const AGENT = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const SESSION = 'coordinator-before-move'
const ORG = `/api/v1/orgs/${DEFAULT_ORG_ID}`
const capabilities = {
  platforms: ['slack'],
  runtimes: ['Claude Code'],
  acp: true,
  features: ['agent-move-v1', SESSION_MODE_AUTO_V1_FEATURE]
}
let running: HttpApp | undefined
afterEach(async () => {
  await running?.close()
  running = undefined
})

async function fixture() {
  // 1. Two ready disposable daemon identities, with all control ACKs stubbed.
  await seedDaemon(prisma, SOURCE, { capabilities })
  await seedDaemon(prisma, TARGET, { capabilities })
  await seedAgent(prisma, AGENT, { daemonId: SOURCE })
  let failTarget = false
  const control = {
    agentDetach: vi.fn(async () => ({ ok: true })),
    agentActivate: vi.fn(async (daemonId: string) => ({ ok: !(failTarget && daemonId === TARGET) })),
    daemonFeatures: () => capabilities.features,
    memoryConnectionUpsert: vi.fn(async () => {}),
    memoryConnectionRemove: vi.fn(async () => {}),
    mcpServerUpsert: vi.fn(async () => {}),
    mcpServerRemove: vi.fn(async () => {})
  }
  const online = new Set([SOURCE, TARGET])
  const live = {
    get: (id: string) =>
      online.has(id) ? { state: 'READY', reachable: true, sessionEpoch: 1, capabilities } : undefined
  }
  running = buildHttpApp(
    prisma,
    { PUBLIC_RELAY_URL: 'https://relay.example.test' },
    live,
    control as unknown as ControlSender
  )
  const open = () =>
    running!.app.inject({
      method: 'POST',
      url: `${ORG}/agents/${AGENT}/webchat/token`,
      payload: { coordinator: true, protocol: 'legacy' }
    })

  // 2. First open creates the fixed conversation; a daemon report supplies its current session.
  const conversationId = coordinatorConversationId(DEFAULT_ORG_ID, DEFAULT_OWNER_ID, AGENT)
  expect((await open()).statusCode).toBe(200)
  await seedSessionMeta(prisma, SESSION, AGENT, {
    platform: 'webchat',
    channel: conversationId,
    thread: 'append:coordinator-1700000000000',
    daemonId: SOURCE,
    visibility: 'private',
    ownerIdentity: `user:${DEFAULT_OWNER_ID}`
  })
  await prisma.webchatConversation.update({ where: { id: conversationId }, data: { currentSessionId: SESSION } })
  await prisma.webchatConversationAgent.updateMany({ where: { conversationId }, data: { currentSessionId: SESSION } })
  const before = await open()
  expect(before.statusCode).toBe(200)
  expect(before.json()).toMatchObject({ conversationId, sessionId: SESSION })

  const move = (daemonId = TARGET) =>
    running!.app.inject({ method: 'PUT', url: `${ORG}/agents/${AGENT}/daemon`, payload: { daemonId } })
  const snapshots = () =>
    Promise.all([
      prisma.webchatConversation.findUniqueOrThrow({ where: { id: conversationId } }),
      prisma.webchatConversationAgent.findFirstOrThrow({ where: { conversationId } })
    ])
  return {
    open,
    move,
    snapshots,
    conversationId,
    control,
    online,
    failTarget: () => {
      failTarget = true
    }
  }
}

async function report(conversationId: string, id: string, startedAt: Date, daemonId = TARGET) {
  await running!.deps.repos.session.recordMilestone({
    sessionId: SessionId(id),
    agentId: AgentId(AGENT),
    daemonId: DaemonId(daemonId),
    phase: 'start',
    platform: 'webchat',
    channel: conversationId,
    thread: `append:coordinator-${startedAt.getTime()}`,
    at: startedAt,
    classification: { visibility: 'private', ownerIdentity: `user:${DEFAULT_OWNER_ID}`, source: 'default' }
  })
}

it('opens one fresh coordinator after a move, preserving history and ordinary continuation fences', async () => {
  const h = await fixture()
  const before = await h.snapshots()
  const moved = await h.move()
  expect(moved.statusCode, moved.body).toBe(200)
  expect(h.control.agentDetach).toHaveBeenCalledWith(
    SOURCE,
    expect.objectContaining({ discardActiveTurns: true }),
    DEFAULT_ORG_ID
  )
  expect(h.control.agentActivate).toHaveBeenCalledWith(
    TARGET,
    expect.objectContaining({ agentId: AGENT }),
    DEFAULT_ORG_ID
  )
  const ordinary = await running!.app.inject({
    method: 'POST',
    url: `${ORG}/agents/${AGENT}/webchat/token`,
    payload: { conversationId: h.conversationId }
  })
  expect(ordinary.statusCode).toBe(409)
  await seedSessionMeta(prisma, 'ordinary-before-move', AGENT, {
    daemonId: SOURCE,
    visibility: 'private',
    ownerIdentity: `user:${DEFAULT_OWNER_ID}`
  })
  const continued = await running!.app.inject({
    method: 'POST',
    url: `${ORG}/sessions/ordinary-before-move/webchat/token`,
    payload: {}
  })
  expect(continued.statusCode, continued.body).toBe(409)
  expect(continued.json().message).toBe('the agent moved since this session ran')
  const opens = await Promise.all([h.open(), h.open(), h.open()])
  for (const response of opens) {
    expect(response.statusCode, response.body).toBe(200)
    expect(response.json()).toMatchObject({ conversationId: h.conversationId, protocol: 'legacy' })
    expect(response.json()).not.toHaveProperty('sessionId')
  }
  const after = await h.snapshots()
  for (const [index, row] of after.entries()) {
    expect(row.currentSessionId).toBeNull()
    expect(row.currentSessionRev).toBe(before[index]!.currentSessionRev + 1)
  }
  expect(after[0].coordinatorResetBefore).not.toBeNull()
  expect(await prisma.webchatConversation.count({ where: { agentId: AGENT } })).toBe(1)
  expect(await prisma.sessionMeta.findUnique({ where: { id: SESSION } })).toMatchObject({ daemonId: SOURCE })
  await report(h.conversationId, 'new-coordinator', new Date(Date.now() + 1000))
  expect((await h.open()).json()).toMatchObject({ sessionId: 'new-coordinator' })
})

it.each(['return', 'rollback', 'placement-failure'] as const)(
  'retires the old local coordinator after a move %s',
  async (kind) => {
    const h = await fixture()
    if (kind === 'return') {
      expect((await h.move()).statusCode).toBe(200)
      expect((await h.move(SOURCE)).statusCode).toBe(200)
    } else {
      if (kind === 'rollback') h.failTarget()
      else
        vi.spyOn(running!.deps.repos.agent, 'movePlacement').mockRejectedValueOnce(new Error('placement write failed'))
      expect((await h.move()).statusCode).toBe(503)
    }
    expect(await prisma.agent.findUnique({ where: { id: AGENT } })).toMatchObject({ daemonId: SOURCE })
    const response = await h.open()
    expect(response.statusCode, response.body).toBe(200)
    expect(response.json()).not.toHaveProperty('sessionId')
    const old = await prisma.sessionMeta.findUniqueOrThrow({ where: { id: SESSION } })
    await report(h.conversationId, SESSION, old.startedAt, SOURCE)
    expect((await h.snapshots()).map((r) => r.currentSessionId)).toEqual([null, null])
    await report(h.conversationId, 'fresh-after-return', new Date(Date.now() + 1000), SOURCE)
    await report(h.conversationId, SESSION, old.startedAt, SOURCE)
    expect((await h.open()).json()).toMatchObject({ sessionId: 'fresh-after-return' })
  }
)

it('keeps a coordinator whose content is still in the target shared store', async () => {
  const h = await fixture()
  await prisma.daemon.updateMany({ where: { id: { in: [SOURCE, TARGET] } }, data: { orgId: null } })
  const setId = await joinPool(prisma, SOURCE, TARGET)
  await prisma.agent.update({
    where: { id: AGENT },
    data: { placementKind: 'set', setId, daemonId: null, placementChangedAt: new Date() }
  })
  await seedDutyGroup(prisma, 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', TARGET, [AGENT], { confirmed: true })
  await prisma.sessionMeta.update({ where: { id: SESSION }, data: { contentSetId: setId } })
  const before = await h.snapshots()
  expect((await h.open()).json()).toMatchObject({ sessionId: SESSION })
  expect(await h.snapshots()).toEqual(before)
})

it('does not infer local retirement from a shared store with no current peer members', async () => {
  const h = await fixture()
  await prisma.sessionMeta.update({
    where: { id: SESSION },
    data: { contentStoreId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee' }
  })
  await prisma.agent.update({ where: { id: AGENT }, data: { placementChangedAt: new Date() } })
  const before = await h.snapshots()
  expect((await h.open()).json()).toMatchObject({ sessionId: SESSION })
  expect(await h.snapshots()).toEqual(before)
})

it.each(['offline', 'unsupported', 'forbidden', 'moving'] as const)('does not reset on %s', async (reason) => {
  const h = await fixture()
  expect((await h.move()).statusCode).toBe(200)
  const before = await h.snapshots()
  let release: (() => void) | null = null
  if (reason === 'offline') h.online.delete(TARGET)
  if (reason === 'unsupported')
    vi.spyOn(running!.deps.daemonConns, 'get').mockReturnValue({
      state: 'READY',
      capabilities: { ...capabilities, features: [] }
    } as never)
  if (reason === 'forbidden') {
    await prisma.membership.update({
      where: { orgId_userId: { orgId: DEFAULT_ORG_ID, userId: DEFAULT_OWNER_ID } },
      data: { role: 'collaborator' }
    })
    await prisma.user.create({ data: { id: 'other-member', email: 'other@example.test' } })
    await prisma.membership.create({ data: { orgId: DEFAULT_ORG_ID, userId: 'other-member', role: 'collaborator' } })
    await prisma.agent.update({
      where: { id: AGENT },
      data: { visibility: 'restricted', sharedWith: ['other-member'] }
    })
  }
  if (reason === 'moving') release = running!.deps.agentMutations.tryBeginMove(AGENT)
  try {
    expect((await h.open()).statusCode).toBe(reason === 'forbidden' ? 404 : 409)
    expect(await h.snapshots()).toEqual(before)
  } finally {
    release?.()
  }
})

it('cannot clear a new binding or a placement that changed after the reset was planned', async () => {
  const h = await fixture()
  expect((await h.move()).statusCode).toBe(200)
  const agent = await running!.deps.repos.agent.get(OrgId(DEFAULT_ORG_ID), AgentId(AGENT))
  const binding = await running!.deps.repos.webchatConversation.resumeBinding(h.conversationId, OrgId(DEFAULT_ORG_ID))
  const input = {
    conversationId: h.conversationId,
    userId: DEFAULT_OWNER_ID,
    orgId: OrgId(DEFAULT_ORG_ID),
    agentId: AgentId(AGENT),
    expectedPlacement: agent!,
    expectedPlacementChangedAt: agent!.placementChangedAt,
    expectedSessionId: SessionId(SESSION),
    currentSessionRev: binding!.currentSessionRev!,
    participantSessionRev: binding!.participantSessionRev
  }
  expect((await h.open()).statusCode).toBe(200)
  await report(h.conversationId, 'winner', new Date(Date.now() + 1000))
  expect(await running!.deps.repos.webchatConversation.resetCoordinatorSession(input)).toBe(false)
  expect((await h.snapshots()).map((r) => r.currentSessionId)).toEqual(['winner', 'winner'])
  expect((await h.move(SOURCE)).statusCode).toBe(200)
  expect(await running!.deps.repos.webchatConversation.resetCoordinatorSession(input)).toBe(false)
})

it('fences a late old source milestone while the reset binding is empty', async () => {
  const h = await fixture()
  const old = await prisma.sessionMeta.findUniqueOrThrow({ where: { id: SESSION } })
  expect((await h.move()).statusCode).toBe(200)
  expect((await h.open()).statusCode).toBe(200)
  await report(h.conversationId, SESSION, old.startedAt, SOURCE)
  await report(h.conversationId, 'previously-unreported-old-session', new Date(old.startedAt.getTime() - 1000), SOURCE)
  expect((await h.snapshots()).map((r) => r.currentSessionId)).toEqual([null, null])
})

it('opens the winning destination session when its first milestone races recovery', async () => {
  const h = await fixture()
  expect((await h.move()).statusCode).toBe(200)
  const before = await h.snapshots()
  const repo = running!.deps.repos.webchatConversation
  const reset = repo.resetCoordinatorSession.bind(repo)
  vi.spyOn(repo, 'resetCoordinatorSession').mockImplementationOnce(async (input) => {
    await report(h.conversationId, 'target-won-the-race', new Date(Date.now() + 1000))
    return reset(input)
  })
  expect((await h.open()).json()).toMatchObject({ sessionId: 'target-won-the-race' })
  expect((await h.snapshots()).map((r) => r.currentSessionId)).toEqual(['target-won-the-race', 'target-won-the-race'])
  expect((await h.snapshots())[0].coordinatorResetBefore).toEqual(before[0].coordinatorResetBefore)
})

it('recovers a pre-roster coordinator without recreating its historical session', async () => {
  const h = await fixture()
  await prisma.webchatConversationAgent.deleteMany({ where: { conversationId: h.conversationId } })
  expect((await h.move()).statusCode).toBe(200)
  const response = await h.open()
  expect(response.statusCode, response.body).toBe(200)
  expect(response.json()).not.toHaveProperty('sessionId')
  expect(await prisma.webchatConversation.findUnique({ where: { id: h.conversationId } })).toMatchObject({
    currentSessionId: null
  })
})
