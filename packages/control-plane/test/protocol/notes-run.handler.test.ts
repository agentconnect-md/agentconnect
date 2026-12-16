// A notes run reported over the real daemon WS edge (notes.md §4.5, §5): owners only, its source kept only for the agent's own integration.
import { randomUUID } from 'node:crypto'
import { describe, it, expect } from 'vitest'
import { isFrame, type AgentReadAccess, type AgentReadAccessOk } from '@agentconnect.md/protocol'
import { prisma } from '../setup.db.js'
import { buildWsHarness, type WsHarness } from '../fakes/build-ws.js'
import { InMemoryDaemonStub } from '../fakes/daemon-stub.js'
import { DEF_ORG, seedAgent, seedDaemon } from '../fixtures/seed.js'
import { PgUserRepo } from '../../src/persistence/index.js'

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

  /** Report each run in order, settled one by one; a source is a requester, or `{ requester?, attendees }`. */
  async function reportMeetings(
    enabled: boolean,
    requesters: Record<string, object | undefined> | Array<[string, object | undefined]>
  ) {
    await seedDaemon(prisma, DAEMON)
    await seedAgent(prisma, AGENT, { daemonId: DAEMON })
    const h = buildWsHarness(prisma)
    h.deps.meetingsEnabled = enabled
    h.deps.readAccess = readAccess
    h.deps.user = new PgUserRepo(prisma)
    const stub = await ready(h)
    for (const [sessionId, source] of Array.isArray(requesters) ? requesters : Object.entries(requesters)) {
      const fields = source && 'attendees' in source ? source : source ? { requester: source } : {}
      stub.inject('event/session-sync', {
        sessionId,
        agentId: AGENT,
        phase: 'start',
        notesSource: { kind: 'meeting', meetingId: MEETING, ...fields },
        ts: new Date().toISOString()
      })
      await stub.settled()
    }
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

  describe('an invite’s attendees', () => {
    const AT = new Date('2026-12-01T00:00:00.000Z')

    /** A human member of `orgId` whose sign-in stands behind `email` when `verified`, or who merely linked `linked`. */
    async function person(
      orgId: string,
      data: { email?: string; verified?: boolean; linked?: string[]; createdAt?: Date }
    ) {
      const user = await prisma.user.create({
        data: {
          email: data.email ?? `login-${randomUUID()}@example.test`,
          ...(data.verified ? { emailVerifiedAt: AT } : {}),
          ...(data.linked ? { linkedEmails: data.linked } : {}),
          ...(data.createdAt ? { createdAt: data.createdAt } : {})
        }
      })
      await prisma.membership.create({ data: { orgId, userId: user.id, role: 'collaborator' } })
      return user.id
    }

    it('adds the member each address of the organization names, beside the requester, and nobody else', async () => {
      const other = await prisma.org.create({ data: { name: 'Other', slug: 'other-org' } })
      const alice = await person(DEF_ORG, { email: 'alice@corp.example.test', verified: true })
      const bob = await person(DEF_ORG, { linked: ['bob@corp.example.test'] })
      // Two holders of one address name the one active most recently; with no session read by either, the newer account.
      await person(DEF_ORG, { linked: ['shared@corp.example.test'], createdAt: new Date('2026-01-01T00:00:00Z') })
      const sharer = await person(DEF_ORG, {
        linked: ['shared@corp.example.test'],
        createdAt: new Date('2026-02-01T00:00:00Z')
      })
      await person(DEF_ORG, { email: 'pending@corp.example.test' })
      await person(other.id, { email: 'outside@other.example.test', verified: true })
      const attendees = [
        'alice@corp.example.test',
        'bob@corp.example.test',
        'shared@corp.example.test',
        'pending@corp.example.test',
        'outside@other.example.test',
        'stranger@other.example.test'
      ]
      const row = await reportMeetings(true, {
        's-invite': { requester: { kind: 'console', userId: 'user-alice' }, attendees },
        's-requester-attends': {
          requester: { kind: 'console', userId: alice },
          attendees: ['alice@corp.example.test']
        },
        's-off-list': { attendees: ['stranger@other.example.test'] }
      })
      const meeting = (memberUserIds: string[]) => ({ kind: 'meeting', meetingId: MEETING, memberUserIds })
      expect(await row('s-invite')).toMatchObject({
        visibility: 'schedule',
        ownerIdentity: null,
        notesSource: meeting(['user-alice', alice, bob, sharer])
      })
      expect((await row('s-requester-attends')).notesSource).toEqual(meeting([alice]))
      expect((await row('s-off-list')).notesSource).toEqual(meeting([]))
    })

    it('reads them on the run’s first report only', async () => {
      const alice = await person(DEF_ORG, { email: 'alice@corp.example.test', verified: true })
      await person(DEF_ORG, { email: 'bob@corp.example.test', verified: true })
      const row = await reportMeetings(true, [
        ['s-once', { attendees: ['alice@corp.example.test'] }],
        ['s-once', { attendees: ['bob@corp.example.test'] }]
      ])
      expect((await row('s-once')).notesSource).toEqual({ kind: 'meeting', meetingId: MEETING, memberUserIds: [alice] })
    })

    it('files nothing with the switch off', async () => {
      await person(DEF_ORG, { email: 'alice@corp.example.test', verified: true })
      const row = await reportMeetings(false, { 's-invite-off': { attendees: ['alice@corp.example.test'] } })
      expect(await row('s-invite-off')).toMatchObject({ visibility: 'schedule', notesSource: null })
    })
  })

  it('files no meeting source with the switch off, and still keeps the run with organization owners', async () => {
    const row = await reportMeetings(false, { 's-off': { kind: 'console', userId: 'user-alice' } })
    expect(await row('s-off')).toMatchObject({ visibility: 'schedule', ownerIdentity: null, notesSource: null })
  })
})
