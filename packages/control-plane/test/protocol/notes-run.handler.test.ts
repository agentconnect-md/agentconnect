// A notes run reported over the real daemon WS edge (notes.md §4.5, §5): owners only, its source kept only for the agent's own integration.
import { randomUUID } from 'node:crypto'
import { describe, it, expect } from 'vitest'
import { isFrame } from '@agentconnect.md/protocol'
import { prisma } from '../setup.db.js'
import { buildWsHarness, type WsHarness } from '../fakes/build-ws.js'
import { InMemoryDaemonStub } from '../fakes/daemon-stub.js'
import { DEF_ORG, seedAgent, seedDaemon } from '../fixtures/seed.js'

const DAEMON = 'dddddddd-dddd-4ddd-8ddd-dddddddddd11'
const AGENT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa11'
const OTHER_AGENT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa12'

async function ready(h: WsHarness) {
  const token = await h.mintToken(DAEMON, { approved: true })
  const stub = new InMemoryDaemonStub()
  h.connect(stub)
  stub.inject('auth', { apiKey: token, daemonId: DAEMON, agentVersion: '1.4.0' })
  await stub.expectFrame('auth/ok')
  stub.inject('register', {
    host: 'daemon-1',
    capabilities: { platforms: ['webchat'], runtimes: ['claude'], acp: true, features: [] },
    maxAgents: 4,
    localState: { assignments: [], crons: [], leases: [], agents: [], integrations: [], stagedAgents: [] }
  })
  const ok = await stub.expectFrame('register/ok')
  if (!isFrame('register/ok')(ok)) throw new Error('expected register/ok')
  return stub
}

async function seedIntegration(agentId: string): Promise<string> {
  const botId = randomUUID()
  await prisma.bot.create({ data: { id: botId, orgId: DEF_ORG, platform: 'slack', name: `bot-${botId}` } })
  const id = randomUUID()
  await prisma.integration.create({ data: { id, orgId: DEF_ORG, agentId, botId, platform: 'slack', name: 'b' } })
  return id
}

describe('a notes run over the daemon WS edge', () => {
  it('lands owners-only, recording the source only when its integration is the agent’s own', async () => {
    await seedDaemon(prisma, DAEMON)
    await seedAgent(prisma, AGENT, { daemonId: DAEMON })
    await seedAgent(prisma, OTHER_AGENT, { daemonId: DAEMON })
    const own = await seedIntegration(AGENT)
    const foreign = await seedIntegration(OTHER_AGENT)
    const stub = await ready(buildWsHarness(prisma))
    const report = (sessionId: string, integrationId: string) =>
      stub.inject('event/session-sync', {
        sessionId,
        agentId: AGENT,
        phase: 'start',
        platform: 'slack',
        channel: 'C1',
        conversationKind: 'channel',
        transportScope: 'T1',
        triggeredBy: 'U1',
        notesSource: { integrationId, conversationId: 'chat-example-group', kind: 'group' },
        ts: new Date().toISOString()
      })
    report('s-notes-own', own)
    report('s-notes-foreign', foreign)
    await stub.settled()

    const row = (id: string) => prisma.sessionMeta.findUniqueOrThrow({ where: { id } })
    expect(await row('s-notes-own')).toMatchObject({
      visibility: 'schedule',
      cronId: null,
      ownerIdentity: null,
      externalProvider: null,
      notesSource: { integrationId: own, conversationId: 'chat-example-group', kind: 'group' }
    })
    // Another agent's integration names no source here, and the run still stays with organization owners.
    expect(await row('s-notes-foreign')).toMatchObject({
      visibility: 'schedule',
      ownerIdentity: null,
      notesSource: null
    })
  })
})

describe('a meeting’s notes run of an older daemon', () => {
  it('records no meeting source and stays with organization owners', async () => {
    await seedDaemon(prisma, DAEMON)
    await seedAgent(prisma, AGENT, { daemonId: DAEMON })
    const stub = await ready(buildWsHarness(prisma))
    stub.inject('event/session-sync', {
      sessionId: 's-old-meeting',
      agentId: AGENT,
      phase: 'start',
      notesSource: {
        kind: 'meeting',
        meetingId: randomUUID(),
        requester: { kind: 'console', userId: 'user-alice' },
        attendees: ['alice@corp.example.test']
      },
      ts: new Date().toISOString()
    })
    await stub.settled()
    expect(await prisma.sessionMeta.findUniqueOrThrow({ where: { id: 's-old-meeting' } })).toMatchObject({
      visibility: 'schedule',
      ownerIdentity: null,
      notesSource: null
    })
  })
})
