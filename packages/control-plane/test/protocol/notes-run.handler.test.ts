// A notes run reported over the real daemon WS edge (notes.md §4.5, §5): owners only, its source kept only for the agent's own integration.
import { randomUUID } from 'node:crypto'
import { describe, it, expect } from 'vitest'
import { isFrame, type AgentReadAccess, type AgentReadAccessOk } from '@agentconnect.md/protocol'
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

describe('a meeting’s notes run over the daemon WS edge (meeting-notetaker.md §6)', () => {
  const MEETING = '00000000-0000-4000-8000-0000000000aa'
  const INTEGRATION = '00000000-0000-4000-8000-0000000000bb'

  /** Who the stub resolver says each asker is: console users `user-*` are members, and Slack member U1 linked user-linked. */
  const readAccess = async (req: AgentReadAccess): Promise<AgentReadAccessOk> => {
    const asker = req.asker
    if ('consoleUserId' in asker) {
      return asker.consoleUserId.startsWith('user-')
        ? { asker: 'linked', visibleSessionIds: [], consoleUserId: asker.consoleUserId }
        : { asker: 'unidentifiable', visibleSessionIds: [] }
    }
    return asker.memberId === 'U1'
      ? { asker: 'linked', visibleSessionIds: [], consoleUserId: 'user-linked' }
      : { asker: 'unlinked', visibleSessionIds: [] }
  }

  async function reportMeetings(enabled: boolean, requesters: Record<string, object | undefined>) {
    await seedDaemon(prisma, DAEMON)
    await seedAgent(prisma, AGENT, { daemonId: DAEMON })
    const h = buildWsHarness(prisma)
    h.deps.meetingsEnabled = enabled
    h.deps.readAccess = readAccess
    const stub = await ready(h)
    for (const [sessionId, requester] of Object.entries(requesters)) {
      stub.inject('event/session-sync', {
        sessionId,
        agentId: AGENT,
        phase: 'start',
        notesSource: { kind: 'meeting', meetingId: MEETING, ...(requester ? { requester } : {}) },
        ts: new Date().toISOString()
      })
    }
    await stub.settled()
    return (id: string) => prisma.sessionMeta.findUniqueOrThrow({ where: { id } })
  }

  it('records the meeting with the requester resolved to at most one member, owners only', async () => {
    const row = await reportMeetings(true, {
      's-console': { kind: 'console', userId: 'user-alice' },
      's-stranger': { kind: 'console', userId: 'not-a-member' },
      's-linked': { kind: 'member', platform: 'slack', integrationId: INTEGRATION, userId: 'U1' },
      's-unlinked': { kind: 'member', platform: 'slack', integrationId: INTEGRATION, userId: 'U2' },
      's-nobody': undefined
    })
    const meeting = (memberUserIds: string[]) => ({ kind: 'meeting', meetingId: MEETING, memberUserIds })
    expect(await row('s-console')).toMatchObject({
      visibility: 'schedule',
      cronId: null,
      ownerIdentity: null,
      notesSource: meeting(['user-alice'])
    })
    expect((await row('s-stranger')).notesSource).toEqual(meeting([]))
    expect((await row('s-linked')).notesSource).toEqual(meeting(['user-linked']))
    expect((await row('s-unlinked')).notesSource).toEqual(meeting([]))
    expect((await row('s-nobody')).notesSource).toEqual(meeting([]))
  })

  it('files no meeting source with the switch off, and still keeps the run with organization owners', async () => {
    const row = await reportMeetings(false, { 's-off': { kind: 'console', userId: 'user-alice' } })
    expect(await row('s-off')).toMatchObject({ visibility: 'schedule', ownerIdentity: null, notesSource: null })
  })
})
