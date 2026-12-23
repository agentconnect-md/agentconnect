// The Handbook's write frames (organization-handbook.md §6, §8): the feature advertised apart, `handbook/observe`, `handbook/pool`, `handbook/outcomes`, and a rolling pair of replicas.
import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  HANDBOOK_FEATURE,
  HANDBOOK_WRITE_FEATURE,
  HANDBOOK_SESSION_EVIDENCE_FEATURE,
  isFrame,
  ORGANIZATION_KNOWLEDGE_FEATURE
} from '@agentconnect.md/protocol'
import { prisma } from '../setup.db.js'
import { buildWsHarness } from '../fakes/build-ws.js'
import type { InMemoryDaemonStub } from '../fakes/daemon-stub.js'
import { OrgId } from '../../src/domain/ids.js'
import { DEFAULT_ORG_ID, DEFAULT_OWNER_ID } from '../../prisma/seed.js'
import { PgHandbookPoolRepo } from '../../src/persistence/repositories/handbook-pool.repo.js'

const DAEMON = 'd6666666-6666-4666-8666-66666666aa01'
const OTHER_DAEMON = 'd7777777-7777-4777-8777-77777777aa02'
const DEF_ORG = OrgId(DEFAULT_ORG_ID)
const TUESDAY = 'Production releases are cut on Tuesdays'
const WEDNESDAY = 'Production releases are cut on Wednesdays'
const LINE = `- ${TUESDAY} (#release-train, 2026-12-10)`
const READS = [ORGANIZATION_KNOWLEDGE_FEATURE, HANDBOOK_FEATURE]
const WRITES = [...READS, HANDBOOK_WRITE_FEATURE]

let refs = 0
const ref = () => `mr1_${String(++refs).padStart(22, '0')}`

async function seedAgent(
  data: { daemonId?: string; knowledgeScope?: 'selected'; knowledgeEntryIds?: string[] } = {}
): Promise<string> {
  const id = randomUUID()
  await prisma.agent.create({
    data: { id, orgId: DEFAULT_ORG_ID, name: `agent-${id.slice(0, 8)}`, runtime: 'claude', daemonId: DAEMON, ...data }
  })
  return id
}

/** A session row of a members-only public channel, or of a private chat. */
async function session(agentId: string, place: 'members' | 'private' = 'members') {
  const id = `session-${randomUUID()}`
  await prisma.sessionMeta.create({
    data: {
      id,
      agentId,
      orgId: DEFAULT_ORG_ID,
      platform: place === 'private' ? 'webchat' : 'slack',
      tenantScope: 'T1',
      channel: 'C-release-train',
      thread: randomUUID(),
      phase: 'start',
      lastActivityAt: new Date('2026-12-20T10:00:00Z'),
      ...(place === 'private' ? { visibility: 'private' as const } : {})
    }
  })
  return id
}

async function ready(h: ReturnType<typeof buildWsHarness>, features: string[], daemonId = DAEMON) {
  const { stub } = h.connect()
  const saToken = (await prisma.daemon.findUnique({ where: { id: daemonId } }))
    ? `fake-sa-token-${daemonId}`
    : await h.mintPoolMember(daemonId)
  stub.inject('auth', { serviceAccountToken: saToken, daemonId, agentVersion: '1.4.0' }, { id: randomUUID() })
  await stub.expectFrame('auth/ok')
  stub.inject(
    'register',
    {
      host: `member-${daemonId.slice(-2)}`,
      capabilities: { platforms: [], runtimes: ['claude'], acp: true, features },
      maxAgents: 8,
      localState: { assignments: [], crons: [], leases: [], agents: [], integrations: [], stagedAgents: [] }
    },
    { id: randomUUID() }
  )
  const ok = await stub.expectFrame('register/ok')
  return { stub, serverFeatures: (ok.payload as { serverFeatures: string[] }).serverFeatures }
}

async function settle(stub: InMemoryDaemonStub, id: string) {
  for (let attempt = 0; attempt < 400; attempt++) {
    const reply = stub.sent.find((f) => f.corr === id)
    if (reply) return reply
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error(`no reply correlated to ${id}`)
}

type Sent =
  'handbook/observe' | 'handbook/pool' | 'handbook/outcomes' | 'handbook/map' | 'handbook/topic' | 'handbook/search'
const asker = (stub: InMemoryDaemonStub) => (type: Sent, payload: object) =>
  settle(stub, stub.inject(type, payload, { orgId: DEFAULT_ORG_ID }))

/** The outcome feed, asked again until a change shows: it lists one once no transaction still open in the cluster can precede it. */
async function feedOf(ask: ReturnType<typeof asker>, payload: object) {
  for (let attempt = 0; ; attempt++) {
    const reply = await ask('handbook/outcomes', payload)
    if ((reply.payload as OutcomesOk).items.length > 0 || attempt >= 1000) return reply
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

const tuesday = (over: object = {}) => ({
  kind: 'observe',
  key: 'a',
  text: TUESDAY,
  topic: 'releases',
  topicDescription: 'How releases go out',
  source: '#release-train',
  date: '2026-12-10',
  evidence: [],
  ...over
})
const witness = (sessionId: string) => ({ sessionId, messageRef: ref(), class: 'witness' })
const observed_ = (sessionId: string) => ({ sessionId, class: 'observed' })
const stated = async (agentId: string) => ({
  sessionId: await session(agentId),
  starter: 'person',
  place: 'members',
  messageRef: ref()
})

interface ObserveOk {
  learning: boolean
  items: { key: string; outcome: string; reason?: string; observationId?: string; factId?: string; counted: number }[]
}
interface PoolOk {
  learning: boolean
  observations: { id: string; text: string; own: boolean; origin: string; witnesses: number }[]
}
interface OutcomesOk {
  items: { observationId: string; factId: string | null; topic: string; status: string }[]
  cursor: string | null
  more: boolean
}

describe('the Handbook write side over the daemon connection', () => {
  it('advertises its own feature beside the read side, and a person\u2019s statement becomes a page every agent reads', async () => {
    const h = buildWsHarness(prisma)
    const { stub, serverFeatures } = await ready(h, WRITES)
    expect(serverFeatures).toEqual(
      expect.arrayContaining([HANDBOOK_FEATURE, HANDBOOK_WRITE_FEATURE, HANDBOOK_SESSION_EVIDENCE_FEATURE])
    )
    const ask = asker(stub)
    const agentId = await seedAgent()
    const reader = await seedAgent()

    const reply = await ask('handbook/observe', { agentId, turn: await stated(agentId), items: [tuesday()] })
    expect(reply.type).toBe('handbook/observe/ok')
    const observed = reply.payload as ObserveOk
    expect(observed).toMatchObject({ learning: true, items: [{ key: 'a', outcome: 'effective', counted: 1 }] })

    // The read side serves the promoted page to another agent at once.
    const page = await ask('handbook/topic', { agentId: reader, audience: 'members', slug: 'releases' })
    if (!isFrame('handbook/topic/ok')(page)) throw new Error('expected the page')
    expect(page.payload).toMatchObject({
      status: 'ok',
      page: { slug: 'releases', title: 'Releases', description: 'How releases go out', revision: 1 }
    })
    expect((page.payload as { page: { content: string } }).page.content).toBe(`# Releases\n\n${LINE}\n`)
    const map = await ask('handbook/map', { agentId: reader, audience: 'members' })
    expect((map.payload as { text: string }).text).toBe('- releases: How releases go out (1 fact)')
    const revision = await prisma.organizationKnowledgeRevision.findFirstOrThrow({ where: { source: 'promotion' } })
    expect(revision).toMatchObject({ publication: 'automatic', sourceAgentId: agentId, createdByUserId: null })
  })

  it('promotes a Dream\u2019s observation on a second agent\u2019s witness, and reports it to the first by cursor without a sentence', async () => {
    const h = buildWsHarness(prisma)
    const { stub } = await ready(h, WRITES)
    const ask = asker(stub)
    const a = await seedAgent()
    const b = await seedAgent()

    const first = await ask('handbook/observe', {
      agentId: a,
      items: [tuesday({ evidence: [witness(await session(a))] })]
    })
    const [pending] = (first.payload as ObserveOk).items
    expect(pending).toMatchObject({ outcome: 'pending', reason: 'needs_evidence', counted: 1 })
    const start = (await feedOf(ask, { agentId: a })).payload as OutcomesOk
    expect(start.items).toEqual([
      { observationId: pending!.observationId, factId: null, topic: 'releases', status: 'pending' }
    ])

    // The second agent's Handbook pass is served the entry, and confirms it from its own sessions.
    const pool = (await ask('handbook/pool', { agentId: b })).payload as PoolOk
    expect(pool).toMatchObject({
      learning: true,
      observations: [{ id: pending!.observationId, text: TUESDAY, own: false, origin: 'dream', witnesses: 1 }]
    })
    const confirmed = await ask('handbook/observe', {
      agentId: b,
      items: [
        { kind: 'confirm', key: 'c', observationId: pending!.observationId, evidence: [witness(await session(b))] }
      ]
    })
    const [promoted] = (confirmed.payload as ObserveOk).items
    expect(promoted).toMatchObject({ outcome: 'effective', observationId: pending!.observationId })
    expect(((await ask('handbook/pool', { agentId: b })).payload as PoolOk).observations).toEqual([])

    const after = await feedOf(ask, { agentId: a, cursor: start.cursor })
    expect(after.type).toBe('handbook/outcomes/ok')
    expect(after.payload).toEqual({
      items: [
        { observationId: pending!.observationId, factId: promoted!.factId, topic: 'releases', status: 'effective' }
      ],
      cursor: expect.any(String),
      more: false
    })
    expect(JSON.stringify(after.payload)).not.toContain('Tuesdays')
    // The feed is the asking agent's own, and a cursor it never gave is refused.
    expect(((await ask('handbook/outcomes', { agentId: b })).payload as OutcomesOk).items).toEqual([])
    const bad = await ask('handbook/outcomes', { agentId: a, cursor: 'not-a-cursor' })
    if (!isFrame('error')(bad)) throw new Error('expected a refusal')
    expect(bad.payload).toMatchObject({ code: 'BAD_PAYLOAD' })
  })

  it('serves another agent\u2019s private share to nobody, and an agent narrowed to chosen entries no new topic', async () => {
    const h = buildWsHarness(prisma)
    const { stub } = await ready(h, WRITES)
    const ask = asker(stub)
    const a = await seedAgent()
    const b = await seedAgent()
    const narrowed = await seedAgent({ knowledgeScope: 'selected', knowledgeEntryIds: [] })

    const shared = await ask('handbook/observe', {
      agentId: a,
      turn: { sessionId: await session(a, 'private'), starter: 'person', place: 'private', messageRef: ref() },
      items: [tuesday()]
    })
    expect((shared.payload as ObserveOk).items[0]).toMatchObject({ outcome: 'pending', reason: 'needs_evidence' })
    await ask('handbook/observe', {
      agentId: a,
      items: [tuesday({ text: WEDNESDAY, evidence: [witness(await session(a))] })]
    })

    const own = ((await ask('handbook/pool', { agentId: a })).payload as PoolOk).observations
    expect(own.map((entry) => [entry.text, entry.origin, entry.witnesses]).sort()).toEqual(
      [
        [TUESDAY, 'private-share', 0],
        [WEDNESDAY, 'dream', 1]
      ].sort()
    )
    const others = ((await ask('handbook/pool', { agentId: b })).payload as PoolOk).observations
    expect(others.map((entry) => entry.text)).toEqual([WEDNESDAY])
    // The scope is the agent row's; one in the frame is no scope.
    expect(((await ask('handbook/pool', { agentId: narrowed })).payload as PoolOk).observations).toEqual([])
    expect((await ask('handbook/pool', { agentId: narrowed, entryIds: [] })).type).toBe('error')
  })

  it('says learning is off, takes nothing, and serves no pool', async () => {
    const h = buildWsHarness(prisma)
    const { stub } = await ready(h, WRITES)
    const ask = asker(stub)
    const agentId = await seedAgent()
    await new PgHandbookPoolRepo(prisma).setLearning(DEF_ORG, false, DEFAULT_OWNER_ID, new Date(h.clock.now()))

    const reply = await ask('handbook/observe', { agentId, turn: await stated(agentId), items: [tuesday()] })
    expect(reply.payload).toEqual({
      learning: false,
      items: [{ key: 'a', outcome: 'refused', reason: 'learning_off', counted: 0 }]
    })
    expect((await ask('handbook/pool', { agentId })).payload).toEqual({ learning: false, observations: [] })
    // A daemon learns the switch from any map, a withheld one included, before it offers the write tool.
    for (const audience of ['members', 'unknown'])
      expect((await ask('handbook/map', { agentId, audience })).payload).toMatchObject({ learning: false })
    expect((await ask('handbook/outcomes', { agentId })).payload).toEqual({ items: [], cursor: null, more: false })
    expect(await prisma.handbookObservation.count()).toBe(0)
    expect(await prisma.handbookEvidence.count()).toBe(0)
    expect(await prisma.organizationKnowledge.count({ where: { kind: 'topic' } })).toBe(0)
  })

  it('refuses a batch the frame does not allow', async () => {
    const h = buildWsHarness(prisma)
    const { stub } = await ready(h, WRITES)
    const ask = asker(stub)
    const agentId = await seedAgent()
    const sessionId = await session(agentId)
    for (const payload of [
      // A live turn cites nothing: its evidence is the message that started it.
      { agentId, turn: await stated(agentId), items: [tuesday({ evidence: [witness(sessionId)] })] },
      // A Dream's observation cites at least one message.
      { agentId, items: [tuesday()] },
      // A person's turn names the message that started it.
      { agentId, turn: { sessionId, starter: 'person', place: 'members' }, items: [tuesday()] },
      { agentId, items: [tuesday({ text: 'Two\nlines', evidence: [witness(sessionId)] })] },
      { agentId, items: [tuesday({ text: 'x'.repeat(401), evidence: [witness(sessionId)] })] },
      { agentId, items: [{ kind: 'confirm', key: 'c', evidence: [witness(sessionId)] }] },
      // The organization is the connection's, never the frame's.
      { agentId, orgId: 'another-organization', items: [tuesday({ evidence: [witness(sessionId)] })] }
    ]) {
      const reply = await ask('handbook/observe', payload)
      expect(reply.type).toBe('error')
    }
    expect(await prisma.handbookObservation.count()).toBe(0)
  })

  it('refuses a daemon that did not advertise the write side, which still reads, and an agent the connection does not serve', async () => {
    const h = buildWsHarness(prisma)
    const { stub: older, serverFeatures } = await ready(h, READS)
    // The Control Plane advertises it either way; an older daemon ignores a name it does not know.
    expect(serverFeatures).toContain(HANDBOOK_WRITE_FEATURE)
    const agentId = await seedAgent()
    const sessionId = await session(agentId)
    const frames = (id: string) =>
      [
        ['handbook/observe', { agentId: id, items: [tuesday({ evidence: [witness(sessionId)] })] }],
        ['handbook/pool', { agentId: id }],
        ['handbook/outcomes', { agentId: id }]
      ] as const
    for (const [type, payload] of frames(agentId)) {
      const reply = await asker(older)(type, payload)
      if (!isFrame('error')(reply)) throw new Error(`expected a refusal of ${type}`)
      expect(reply.payload).toMatchObject({ code: 'SCOPE_DENIED' })
    }
    const map = await asker(older)('handbook/map', { agentId, audience: 'members' })
    expect(map.payload).toEqual({ withheld: false, text: '', shown: 0, total: 0, learning: true })

    const { stub } = await ready(h, WRITES, OTHER_DAEMON)
    for (const id of [agentId, randomUUID()])
      for (const [type, payload] of frames(id)) {
        const reply = await asker(stub)(type, payload)
        if (!isFrame('error')(reply)) throw new Error(`expected a refusal of ${type}`)
        expect(reply.payload).toMatchObject({ code: 'SCOPE_DENIED' })
      }
    expect(await prisma.handbookObservation.count()).toBe(0)
  })
})

describe('evidence from sessions the daemon itself reported (\u00a76.4)', () => {
  const REALM = 'T0EXAMPLE'

  /** An agent's active Slack integration, so a reported channel settles as that bot's own. */
  async function slackIntegration(agentId: string) {
    const bot = await prisma.bot.create({
      data: {
        id: randomUUID(),
        orgId: DEFAULT_ORG_ID,
        platform: 'slack',
        name: `bot-${randomUUID()}`,
        workspaceId: REALM
      }
    })
    const integration = await prisma.integration.create({
      data: {
        id: randomUUID(),
        orgId: DEFAULT_ORG_ID,
        agentId,
        platform: 'slack',
        name: 'slack',
        botId: bot.id,
        status: 'active'
      }
    })
    return integration.id
  }

  async function hook(agentId: string, kind: 'webhook' | 'github' | 'gitea') {
    const { id } = await prisma.hookDef.create({
      data: { orgId: DEFAULT_ORG_ID, agentId, kind, name: `hook-${randomUUID()}`, sessionMode: 'perThread' }
    })
    return id
  }

  /** Reports one session as the daemon does, and answers with its id once the row is stored. */
  async function report(stub: InMemoryDaemonStub, agentId: string, facts: object) {
    const sessionId = randomUUID()
    const at = new Date().toISOString()
    const payload = { sessionId, agentId, phase: 'start', taskParentSessionId: null, lastActivityAt: at, ts: at }
    stub.inject('event/session', { ...payload, ...facts }, { orgId: DEFAULT_ORG_ID })
    await stub.settled()
    expect(await prisma.sessionMeta.count({ where: { id: sessionId } })).toBe(1)
    return sessionId
  }

  /** A turn in a Slack channel: the daemon states the conversation it is bound to for every one, members only or not. */
  const channelTurn = (integrationId: string, over: object = {}) => ({
    platform: 'slack',
    channel: 'C1',
    thread: `${Date.now()}.${String(++refs).padStart(6, '0')}`,
    triggeredBy: 'U1',
    conversationKind: 'channel',
    transportScope: REALM,
    sourceBindingKind: 'external',
    externalOrigin: {
      provider: 'slack',
      realmKey: REALM,
      resourceKind: 'conversation',
      resourceKey: 'C1',
      integrationId
    },
    ...over
  })

  const observed = async (ask: ReturnType<typeof asker>, agentId: string, over: object) =>
    ((await ask('handbook/observe', { agentId, ...over })).payload as ObserveOk).items[0]!

  it.each(['memory', 'handbook'])('counts nothing from a Dream\u2019s own %s pass', async (channel) => {
    const { stub } = await ready(buildWsHarness(prisma), WRITES)
    const ask = asker(stub)
    const agentId = await seedAgent()
    for (const triggeredBy of ['manual', 'schedule', 'auto']) {
      const pass = { platform: 'dream', channel, thread: `drm-${randomUUID()}`, triggeredBy }
      const sessionId = await report(stub, agentId, pass)
      expect(await observed(ask, agentId, { items: [tuesday({ evidence: [observed_(sessionId)] })] })).toMatchObject({
        outcome: 'refused',
        reason: 'unknown_session',
        counted: 0
      })
      const turn = { sessionId, starter: 'person', place: 'members', messageRef: ref() }
      expect(await observed(ask, agentId, { turn, items: [tuesday()] })).toMatchObject({
        outcome: 'refused',
        reason: 'turn_no_person'
      })
    }
    expect(await prisma.handbookObservation.count()).toBe(0)
  })

  it.each(['disabled', 'enabled'] as const)(
    'counts a members-only channel\u2019s messages while session access sync is %s',
    async (state) => {
      const { stub } = await ready(buildWsHarness(prisma), WRITES)
      const ask = asker(stub)
      const agentId = await seedAgent()
      const integrationId = await slackIntegration(agentId)
      await prisma.sessionExternalAccessPolicy.create({ data: { orgId: DEFAULT_ORG_ID, provider: 'slack', state } })
      const one = await report(stub, agentId, channelTurn(integrationId))
      const two = await report(stub, agentId, channelTurn(integrationId))
      // Bound to the channel's own audience, which says who may open the session and not that outsiders are in it.
      expect(await prisma.sessionMeta.findUniqueOrThrow({ where: { id: one } })).toMatchObject({
        visibility: state === 'enabled' ? 'external' : 'org',
        externalProvider: 'slack',
        externalResolution: 'settled'
      })
      const evidence = [witness(one), witness(two)]
      expect(await observed(ask, agentId, { items: [tuesday({ evidence })] })).toMatchObject({
        outcome: 'effective',
        counted: 2
      })
      const turn = { sessionId: one, starter: 'person', place: 'members', messageRef: ref() }
      expect(await observed(ask, agentId, { turn, items: [tuesday({ text: WEDNESDAY })] })).toMatchObject({
        outcome: 'effective'
      })
      // Outsiders are the daemon's to report, and its word refuses the turn.
      expect(await observed(ask, agentId, { turn: { ...turn, place: 'external' }, items: [tuesday()] })).toMatchObject({
        outcome: 'refused',
        reason: 'turn_outsiders'
      })
    }
  )

  it('counts a hook\u2019s or a code host\u2019s run as observed and none of its messages, headless or posted into a channel', async () => {
    const { stub } = await ready(buildWsHarness(prisma), WRITES)
    const ask = asker(stub)
    const agentId = await seedAgent()
    const integrationId = await slackIntegration(agentId)
    const [webhook, github, gitea] = [
      await hook(agentId, 'webhook'),
      await hook(agentId, 'github'),
      await hook(agentId, 'gitea')
    ]
    const headless = (id: string) => ({ platform: 'hook', channel: id, thread: 'k1', triggeredBy: `hook:${id}` })
    const repository = {
      provider: 'github',
      realmKey: 'github.com',
      resourceKind: 'repository',
      resourceKey: '1',
      hookId: github,
      deliveryKey: 'd1',
      sourceInstallationId: '2',
      repoFullName: 'example-org/example-repo'
    }
    const cases = [
      [headless(webhook), 'turn_no_person'],
      [channelTurn(integrationId, { triggeredBy: `hook:${webhook}` }), 'turn_no_person'],
      [{ ...headless(github), externalOrigin: repository }, 'turn_code_host'],
      [channelTurn(integrationId, { triggeredBy: `hook:${github}`, externalOrigin: repository }), 'turn_code_host'],
      // Gitea and Azure DevOps name no origin, so the hook's own kind tells them.
      [headless(gitea), 'turn_code_host'],
      [channelTurn(integrationId, { triggeredBy: `hook:${gitea}` }), 'turn_code_host']
    ] as const
    for (const [facts, reason] of cases) {
      const sessionId = await report(stub, agentId, facts)
      // A message is evidence only in a conversation; the run itself is observed (§6.4).
      expect(await observed(ask, agentId, { items: [tuesday({ evidence: [witness(sessionId)] })] })).toMatchObject({
        outcome: 'refused',
        reason: 'unknown_session'
      })
      const turn = { sessionId, starter: 'person', place: 'members', messageRef: ref() }
      expect(await observed(ask, agentId, { turn, items: [tuesday()] })).toMatchObject({ outcome: 'refused', reason })
    }
    expect(await prisma.handbookObservation.count()).toBe(0)
    const run = await report(stub, agentId, { ...headless(github), externalOrigin: repository })
    expect(await observed(ask, agentId, { items: [tuesday({ evidence: [observed_(run)] })] })).toMatchObject({
      outcome: 'pending',
      counted: 1
    })
  })

  it('counts a person\u2019s reply in a schedule\u2019s session, and takes its own run as a lead', async () => {
    const { stub } = await ready(buildWsHarness(prisma), WRITES)
    const ask = asker(stub)
    const agentId = await seedAgent()
    const run = channelTurn(await slackIntegration(agentId), { triggeredBy: `cron:${randomUUID()}` })
    const sessionId = await report(stub, agentId, run)
    expect(await observed(ask, agentId, { items: [tuesday({ evidence: [witness(sessionId)] })] })).toMatchObject({
      outcome: 'pending',
      counted: 1
    })
    const turn = { sessionId, starter: 'schedule-person', place: 'members' }
    expect(await observed(ask, agentId, { turn, items: [tuesday({ text: WEDNESDAY })] })).toMatchObject({
      outcome: 'pending',
      counted: 1
    })
  })
})

describe('a rolling pair of replicas', () => {
  it('leaves a replica that predates the write side unaffected: it advertises no write feature and serves what the newer one promoted', async () => {
    const newer = buildWsHarness(prisma)
    const older = buildWsHarness(prisma, { handbookWrites: false })
    const onNewer = await ready(newer, WRITES)
    const onOlder = await ready(older, WRITES, OTHER_DAEMON)
    expect(onNewer.serverFeatures).toContain(HANDBOOK_WRITE_FEATURE)
    expect(onOlder.serverFeatures).toContain(HANDBOOK_FEATURE)
    expect(onOlder.serverFeatures).not.toContain(HANDBOOK_WRITE_FEATURE)

    const writer = await seedAgent()
    const reader = await seedAgent({ daemonId: OTHER_DAEMON })
    const reply = await asker(onNewer.stub)('handbook/observe', {
      agentId: writer,
      turn: await stated(writer),
      items: [tuesday()]
    })
    const [item] = (reply.payload as ObserveOk).items
    expect(item).toMatchObject({ outcome: 'effective' })

    // The older replica reads the promoted page and its fact through the read side it already has.
    const askOlder = asker(onOlder.stub)
    const page = await askOlder('handbook/topic', { agentId: reader, audience: 'members', slug: 'releases' })
    expect((page.payload as { page: { content: string } }).page.content).toBe(`# Releases\n\n${LINE}\n`)
    const found = await askOlder('handbook/search', { agentId: reader, audience: 'members', query: 'tuesdays' })
    expect((found.payload as { lines: { text: string }[] }).lines.map((line) => line.text)).toEqual([TUESDAY])
    // A daemon that sent a write frame there anyway is told to try again, and nothing is written.
    const stray = await askOlder('handbook/pool', { agentId: reader })
    if (!isFrame('error')(stray)) throw new Error('expected a refusal')
    expect(stray.payload).toMatchObject({ code: 'INTERNAL', retryable: true })

    // A fact the older replica changes with a plain update still moves the writer's outcomes.
    const feed = (await feedOf(asker(onNewer.stub), { agentId: writer })).payload as OutcomesOk
    await prisma.$executeRaw`UPDATE "handbook_fact" SET "status" = 'stale' WHERE "id" = ${item!.factId}::uuid`
    const moved = (await feedOf(asker(onNewer.stub), { agentId: writer, cursor: feed.cursor })).payload as OutcomesOk
    expect(moved.items).toEqual([
      { observationId: item!.observationId, factId: item!.factId, topic: 'releases', status: 'effective' }
    ])
  })
})
