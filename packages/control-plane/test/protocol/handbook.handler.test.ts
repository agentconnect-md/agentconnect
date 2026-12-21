// The Handbook's read frames (organization-handbook.md §5, §8): the feature, the map, a topic page with its read counted, line search, and what an audience or a reader's scope withholds.
import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { HANDBOOK_FEATURE, isFrame, ORGANIZATION_KNOWLEDGE_FEATURE } from '@agentconnect.md/protocol'
import { prisma } from '../setup.db.js'
import { seedDaemon } from '../fixtures/seed.js'
import { buildWsHarness } from '../fakes/build-ws.js'
import type { InMemoryDaemonStub } from '../fakes/daemon-stub.js'
import { OrgId } from '../../src/domain/ids.js'
import { DEFAULT_ORG_ID } from '../../prisma/seed.js'
import { PgHandbookRepo } from '../../src/persistence/repositories/handbook.repo.js'

const DAEMON = 'd6666666-6666-4666-8666-666666666666'
const OTHER_DAEMON = 'd7777777-7777-4777-8777-777777777777'
const AUTH_ID = '99999999-9999-4999-8999-999999999992'
const REG_ID = '88888888-8888-4888-8888-888888888882'
const DEF_ORG = OrgId(DEFAULT_ORG_ID)

const RELEASES =
  '# Releases\n\n- Production releases are cut on Tuesdays (#release-train, 2026-12-10)\n\n## Environments\n- The staging database is reset every night (example-org/example-service runbook, 2026-11-30) (disputed)\n'
const ON_CALL = '# On call\n- The primary is paged first (#ops, 2026-12-01)\n'

const repo = new PgHandbookRepo(prisma)

async function seedAgent(
  data: { daemonId?: string; knowledgeScope?: 'selected'; knowledgeEntryIds?: string[] } = {}
): Promise<string> {
  const id = randomUUID()
  await prisma.agent.create({
    data: {
      id,
      orgId: DEFAULT_ORG_ID,
      name: `agent-${id.slice(0, 8)}`,
      runtime: 'claude',
      daemonId: DAEMON,
      ...data
    }
  })
  return id
}

async function topic(slug: string, content: string, description: string) {
  const page = await repo.putTopicPage(DEF_ORG, { slug, title: slug, description, content }, { source: 'promotion' })
  return page!
}

async function ready(h: ReturnType<typeof buildWsHarness>, features: string[]) {
  const { stub } = h.connect()
  const saToken = await h.mintPoolMember(DAEMON)
  stub.inject('auth', { serviceAccountToken: saToken, daemonId: DAEMON, agentVersion: '1.4.0' }, { id: AUTH_ID })
  await stub.expectFrame('auth/ok')
  stub.inject(
    'register',
    {
      host: 'member-1',
      capabilities: { platforms: [], runtimes: ['claude'], acp: true, features },
      maxAgents: 8,
      localState: { assignments: [], crons: [], leases: [], agents: [], integrations: [], stagedAgents: [] }
    },
    { id: REG_ID }
  )
  const ok = await stub.expectFrame('register/ok')
  return { stub, serverFeatures: (ok.payload as { serverFeatures: string[] }).serverFeatures }
}

async function settle(stub: InMemoryDaemonStub, id: string) {
  for (let attempt = 0; attempt < 200; attempt++) {
    const reply = stub.sent.find((f) => f.corr === id)
    if (reply) return reply
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error(`no reply correlated to ${id}`)
}

type Read = 'handbook/map' | 'handbook/topic' | 'handbook/search'
const asker = (stub: InMemoryDaemonStub) => (type: Read, payload: object) =>
  settle(stub, stub.inject(type, payload, { orgId: DEFAULT_ORG_ID }))

const FEATURES = [ORGANIZATION_KNOWLEDGE_FEATURE, HANDBOOK_FEATURE]

describe('the Handbook over the daemon connection', () => {
  it('advertises the feature and renders the map for the asking agent', async () => {
    const h = buildWsHarness(prisma)
    const { stub, serverFeatures } = await ready(h, FEATURES)
    expect(serverFeatures).toContain(HANDBOOK_FEATURE)
    const ask = asker(stub)
    const agentId = await seedAgent()

    const empty = await ask('handbook/map', { agentId, audience: 'members' })
    expect(empty.type).toBe('handbook/map/ok')
    expect(empty.payload).toEqual({ withheld: false, text: '', shown: 0, total: 0, learning: true })

    await topic('releases', RELEASES, 'How releases go out')
    await topic('on-call', ON_CALL, 'Who is paged')
    const first = await ask('handbook/map', { agentId, audience: 'members' })
    expect(first.payload).toMatchObject({ withheld: false, shown: 2, total: 2 })
    expect((first.payload as { text: string }).text.split('\n').sort()).toEqual([
      '- on-call: Who is paged (1 fact)',
      '- releases: How releases go out (2 facts)'
    ])

    // A page the agent read comes first in its own map.
    await ask('handbook/topic', { agentId, audience: 'members', slug: 'on-call' })
    const second = await ask('handbook/map', { agentId, audience: 'members' })
    expect((second.payload as { text: string }).text).toBe(
      '- on-call: Who is paged (1 fact)\n- releases: How releases go out (2 facts)'
    )
  })

  it('returns a topic page whole by name and counts the read by day', async () => {
    const h = buildWsHarness(prisma)
    const { stub } = await ready(h, FEATURES)
    const ask = asker(stub)
    const agentId = await seedAgent()
    const page = await topic('releases', RELEASES, 'How releases go out')

    const read = await ask('handbook/topic', { agentId, audience: 'members', slug: 'releases' })
    expect(read.type).toBe('handbook/topic/ok')
    if (!isFrame('handbook/topic/ok')(read)) throw new Error('expected the page')
    expect(read.payload).toEqual({
      status: 'ok',
      page: {
        id: page.id,
        slug: 'releases',
        title: 'releases',
        description: 'How releases go out',
        revision: 1,
        updatedAt: page.revisionCreatedAt.toISOString(),
        content: RELEASES
      }
    })
    await ask('handbook/topic', { agentId, audience: 'members', slug: 'releases' })
    const day = new Date(h.clock.now()).toISOString().slice(0, 10)
    const uses = await prisma.handbookUse.findMany()
    expect(uses.map((row) => [row.pageId, row.agentId, row.day.toISOString().slice(0, 10), row.reads])).toEqual([
      [page.id, agentId, day, 2]
    ])

    const missing = await ask('handbook/topic', { agentId, audience: 'members', slug: 'payroll' })
    expect(missing.payload).toEqual({ status: 'not_found' })
    expect(await prisma.handbookUse.count()).toBe(1)
  })

  it('finds fact lines with their page, section, source, date and status', async () => {
    const h = buildWsHarness(prisma)
    const { stub } = await ready(h, FEATURES)
    const ask = asker(stub)
    const agentId = await seedAgent()
    const page = await topic('releases', RELEASES, 'How releases go out')
    await topic('fabu', '# 发布\n- 生产环境的发布在每周二进行 (#release-train, 2026-12-10)\n', '发布流程')

    const found = await ask('handbook/search', { agentId, audience: 'members', query: 'when is staging reset' })
    expect(found.type).toBe('handbook/search/ok')
    const [fact] = await prisma.handbookFact.findMany({ where: { pageId: page.id, subject: 'Environments' } })
    expect((found.payload as { lines: unknown[] }).lines).toEqual([
      {
        factId: fact!.id,
        pageId: page.id,
        kind: 'topic',
        title: 'releases',
        slug: 'releases',
        section: 'Environments',
        text: 'The staging database is reset every night',
        source: 'example-org/example-service runbook',
        date: '2026-11-30',
        status: 'disputed'
      }
    ])
    const chinese = await ask('handbook/search', { agentId, audience: 'members', query: '发布' })
    expect((chinese.payload as { lines: { text: string }[] }).lines.map((line) => line.text)).toEqual([
      '生产环境的发布在每周二进行'
    ])
    // A search hit is no read of the page.
    expect(await prisma.handbookUse.count()).toBe(0)

    const none = await ask('handbook/search', { agentId, audience: 'members', query: 'parental leave' })
    expect(none.payload).toEqual({ lines: [] })
    const blank = await ask('handbook/search', { agentId, audience: 'members', query: '   ' })
    expect(blank.type).toBe('error')
  })

  it('withholds the map, topic pages and their lines with people from outside or an unknown audience', async () => {
    const h = buildWsHarness(prisma)
    const { stub } = await ready(h, FEATURES)
    const ask = asker(stub)
    const agentId = await seedAgent()
    await topic('releases', RELEASES, 'How releases go out')

    for (const audience of ['outsiders', 'unknown']) {
      expect((await ask('handbook/map', { agentId, audience })).payload).toEqual({
        withheld: true,
        text: '',
        shown: 0,
        total: 0,
        learning: true
      })
      expect((await ask('handbook/topic', { agentId, audience, slug: 'releases' })).payload).toEqual({
        status: 'withheld'
      })
      expect((await ask('handbook/search', { agentId, audience, query: 'staging database' })).payload).toEqual({
        lines: []
      })
    }
    expect(await prisma.handbookUse.count()).toBe(0)
    // The audience is the daemon's to state: a frame without one is refused, never read as members.
    expect((await ask('handbook/map', { agentId })).type).toBe('error')
  })

  it("applies each page's readers and the agent's own knowledge scope", async () => {
    const h = buildWsHarness(prisma)
    const { stub } = await ready(h, FEATURES)
    const ask = asker(stub)
    const releases = await topic('releases', RELEASES, 'How releases go out')
    const onCall = await topic('on-call', ON_CALL, 'Who is paged')
    const named = await seedAgent()
    const narrowed = await seedAgent({ knowledgeScope: 'selected', knowledgeEntryIds: [releases.id] })
    await prisma.organizationKnowledge.update({
      where: { id: onCall.id },
      data: { visibility: 'selected', readers: [named] }
    })

    expect((await ask('handbook/map', { agentId: named, audience: 'members' })).payload).toMatchObject({ total: 2 })
    expect((await ask('handbook/map', { agentId: narrowed, audience: 'members' })).payload).toMatchObject({
      text: '- releases: How releases go out (2 facts)',
      shown: 1,
      total: 1
    })
    expect((await ask('handbook/topic', { agentId: narrowed, audience: 'members', slug: 'on-call' })).payload).toEqual({
      status: 'not_found'
    })
    expect(
      (await ask('handbook/search', { agentId: narrowed, audience: 'members', query: 'primary paged' })).payload
    ).toEqual({ lines: [] })
    expect(
      (await ask('handbook/topic', { agentId: named, audience: 'members', slug: 'on-call' })).payload
    ).toMatchObject({ status: 'ok' })

    // A scope in the frame is no scope: the row decides.
    const smuggled = await ask('handbook/map', { agentId: narrowed, audience: 'members', entryIds: [onCall.id] })
    expect(smuggled.type).toBe('error')
  })

  it.each([
    ['a daemon older than the Handbook', [ORGANIZATION_KNOWLEDGE_FEATURE]],
    ['a daemon that reads the Handbook', FEATURES]
  ])('leaves topic pages out of the document search and list for %s, whatever the audience', async (_who, features) => {
    const h = buildWsHarness(prisma)
    const { stub } = await ready(h, features)
    await prisma.organizationKnowledge.create({
      data: {
        orgId: DEFAULT_ORG_ID,
        title: 'Staging runbook',
        revisions: {
          create: {
            revision: 1,
            content: 'the staging database',
            digest: `sha256:${'e'.repeat(64)}`,
            source: 'manual'
          }
        }
      }
    })
    // Written last and named by the query, so each would lead the rows where a topic still counted toward the limit.
    const open = await topic('staging-database', RELEASES, 'How releases go out')
    const named = await topic('staging-nightly', RELEASES, 'Who resets staging')
    const reader = await seedAgent()
    const narrowed = await seedAgent({ knowledgeScope: 'selected', knowledgeEntryIds: [open.id] })
    await prisma.organizationKnowledge.update({
      where: { id: named.id },
      data: { visibility: 'selected', readers: [reader, narrowed] }
    })

    const titles = async (requesterAgentId: string, audience: { withOutsiders?: boolean }) => {
      const asked = { requesterAgentId, limit: 1, maxBytes: 32768, ...audience }
      const search = { ...asked, query: 'staging database' }
      const replies = [
        await settle(stub, stub.inject('knowledge/search', search, { orgId: DEFAULT_ORG_ID })),
        await settle(stub, stub.inject('knowledge/list', asked, { orgId: DEFAULT_ORG_ID }))
      ]
      expect(replies.map((reply) => reply.type)).toEqual(['knowledge/search/ok', 'knowledge/list/ok'])
      return replies.map((reply) => (reply.payload as { items: { title: string }[] }).items.map((item) => item.title))
    }
    // A daemon older than `withOutsiders` sends no flag, with people from outside as without.
    for (const audience of [{}, { withOutsiders: false }, { withOutsiders: true }]) {
      expect(await titles(reader, audience)).toEqual([['Staging runbook'], ['Staging runbook']])
      expect(await titles(narrowed, audience)).toEqual([[], []])
    }
  })

  it('refuses a daemon that did not advertise the feature and an agent the connection does not serve', async () => {
    const quiet = buildWsHarness(prisma)
    const { stub: old } = await ready(quiet, [ORGANIZATION_KNOWLEDGE_FEATURE])
    const agentId = await seedAgent()
    await topic('releases', RELEASES, 'How releases go out')
    const refused = await asker(old)('handbook/topic', { agentId, audience: 'members', slug: 'releases' })
    if (!isFrame('error')(refused)) throw new Error('expected a refusal')
    expect(refused.payload).toMatchObject({ code: 'SCOPE_DENIED' })

    await prisma.daemon.update({
      where: { id: DAEMON },
      data: { capabilities: { platforms: [], runtimes: ['claude'], acp: true, features: FEATURES } }
    })
    await seedDaemon(prisma, OTHER_DAEMON)
    const elsewhere = await seedAgent({ daemonId: OTHER_DAEMON })
    for (const [type, payload] of [
      ['handbook/map', { agentId: elsewhere, audience: 'members' }],
      ['handbook/topic', { agentId: elsewhere, audience: 'members', slug: 'releases' }],
      ['handbook/search', { agentId: elsewhere, audience: 'members', query: 'staging' }],
      ['handbook/map', { agentId: randomUUID(), audience: 'members' }]
    ] as const) {
      const reply = await asker(old)(type, payload)
      if (!isFrame('error')(reply)) throw new Error(`expected a refusal of ${type}`)
      expect(reply.payload).toMatchObject({ code: 'SCOPE_DENIED' })
    }
    expect(await prisma.handbookUse.count()).toBe(0)
  })
})
