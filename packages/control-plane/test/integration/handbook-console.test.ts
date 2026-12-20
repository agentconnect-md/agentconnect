// What the console manages in the Handbook, on real Postgres (organization-handbook.md §6.5, §7, §9): Recent changes, undo and restore, a person's edit and archive, pins, waiting observations and the markers that need a person.
import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import { HandbookObserveReq } from '@agentconnect.md/protocol'
import { prisma } from '../setup.db.js'
import { seedAgent, seedDaemon } from '../fixtures/seed.js'
import { buildHttpApp, type HttpApp } from '../fakes/build-http.js'
import { OrgId } from '../../src/domain/ids.js'
import type { Prisma } from '../../src/generated/prisma/client.js'
import { DEFAULT_ORG_ID, DEFAULT_OWNER_ID } from '../../prisma/seed.js'
import { TOPIC_PAGE_MAX_BYTES } from '../../src/organization-knowledge/handbook-facts.js'
import { TOPIC_MAP_BUDGET_BYTES } from '../../src/organization-knowledge/handbook-map.js'
import { HandbookWrites } from '../../src/organization-knowledge/handbook-writes.js'
import { PgHandbookActsRepo } from '../../src/persistence/repositories/handbook-acts.repo.js'
import { lockTopic, PgHandbookPoolRepo } from '../../src/persistence/repositories/handbook-pool.repo.js'
import { PgHandbookRepo } from '../../src/persistence/repositories/handbook.repo.js'
import { PgUserRepo } from '../../src/persistence/repositories/user.repo.js'

const ORG = `/api/v1/orgs/${DEFAULT_ORG_ID}`
const DEF_ORG = OrgId(DEFAULT_ORG_ID)
const DAEMON = 'd0d0d0d0-dddd-4ddd-8ddd-dddddddd7e04'
// The routes read the system clock, so what waits is submitted at the real time and expires thirty days after it.
const NOW = new Date()
const TUESDAY = 'Production releases are cut on Tuesdays'
const WEDNESDAY = 'Production releases are cut on Wednesdays'
const FREEZE = 'The release branch freezes on Mondays'
const SOURCE = '#release-train'
const line = (text: string, date = '2026-12-10') => `- ${text} (${SOURCE}, ${date})`

const pool = new PgHandbookPoolRepo(prisma)
const pages = new PgHandbookRepo(prisma)
const acts = new PgHandbookActsRepo(prisma)
const writes = new HandbookWrites(pool)

const opened: HttpApp[] = []
afterEach(async () => {
  for (const a of opened.splice(0)) await a.close()
})
/** The console as one member sees it; the owner unless a user is named. */
function as(userId?: string): HttpApp {
  const a = buildHttpApp(prisma, userId ? { DEFAULT_OWNER_ID: userId } : undefined)
  opened.push(a)
  return a
}

async function member(role: 'collaborator' | 'viewer' = 'collaborator'): Promise<string> {
  const users = new PgUserRepo(prisma)
  const sub = `console-${randomUUID().slice(0, 8)}`
  const { userId } = await users.provisionOidcUser({
    oidcSubject: sub,
    email: `${sub}@example.test`,
    emailVerified: true
  })
  await users.addMemberByEmail(DEFAULT_ORG_ID, `${sub}@example.test`, role)
  return userId
}

let refs = 0
const ref = () => `mr1_${String(++refs).padStart(22, '0')}`

async function agent(over: { visibility?: 'org' | 'restricted'; sharedWith?: string[] } = {}) {
  if (!(await prisma.daemon.findUnique({ where: { id: DAEMON } }))) await seedDaemon(prisma, DAEMON)
  const id = randomUUID()
  await seedAgent(prisma, id, { daemonId: DAEMON, ...over })
  return id
}

async function session(agentId: string, over: Partial<Prisma.SessionMetaUncheckedCreateInput> = {}) {
  const id = `session-${randomUUID()}`
  await prisma.sessionMeta.create({
    data: {
      id,
      agentId,
      orgId: DEFAULT_ORG_ID,
      platform: 'slack',
      tenantScope: 'T1',
      channel: 'C-release-train',
      thread: randomUUID(),
      phase: 'start',
      lastActivityAt: NOW,
      ...over
    }
  })
  return id
}

type Item = Record<string, unknown>
const witness = (sessionId: string, messageRef = ref()) => ({ sessionId, messageRef, class: 'witness' as const })
const share = (sessionId: string, messageRef = ref()) => ({ sessionId, messageRef, class: 'private-share' as const })
const sentence = (text: string, evidence: object[], over: Item = {}): Item => ({
  kind: 'observe',
  key: 'a',
  text,
  topic: 'releases',
  topicDescription: 'How releases go out',
  source: SOURCE,
  date: '2026-12-10',
  evidence,
  ...over
})

async function observe(agentId: string, items: Item[], turn?: Item, now = NOW) {
  const req = HandbookObserveReq.parse({ agentId, items, ...(turn ? { turn } : {}) })
  return (await writes.observe(DEF_ORG, { agentId }, req, now)).items
}

/** A statement on a person's turn in a members-only public channel: it takes effect at once. */
async function state(agentId: string, text: string, over: Item = {}) {
  const sessionId = await session(agentId)
  const [item] = await observe(agentId, [sentence(text, [], over)], {
    sessionId,
    starter: 'person',
    place: 'members',
    messageRef: ref()
  })
  return item!
}

/** Two witnesses from different conversations: the rule's ordinary way to a fact; the references are returned so the same evidence can arrive again. */
async function corroborate(agentId: string, text: string, over: Item = {}) {
  const evidence = [witness(await session(agentId)), witness(await session(agentId))]
  const [item] = await observe(agentId, [sentence(text, evidence, over)])
  return { item: item!, evidence }
}

const topic = (slug = 'releases') => pages.getTopic(DEF_ORG, { slug }, { includeArchived: true })
const content = async (slug = 'releases') => (await topic(slug))!.content
const fact = (id: string) => prisma.handbookFact.findUniqueOrThrow({ where: { id } })

/** Hold a topic's lock, as a promotion in flight does, until `release` is called. */
async function holdTopic(slug = 'releases') {
  let release!: () => void
  let locked!: () => void
  const gate = new Promise<void>((resolve) => (release = resolve))
  const held = new Promise<void>((resolve) => (locked = resolve))
  const done = prisma.$transaction(
    async (tx) => {
      await lockTopic(tx, DEF_ORG, slug)
      locked()
      await gate
    },
    { timeout: 30_000, maxWait: 10_000 }
  )
  await held
  return async () => {
    release()
    await done
  }
}

/** Wait until `count` sessions of this database queue for an advisory lock, so the order they were started in is the order they are served in. */
async function queued(count: number) {
  for (let attempt = 0; attempt < 500; attempt++) {
    const [row] = await prisma.$queryRaw<[{ waiting: number }]>`
      SELECT count(*)::int AS "waiting" FROM pg_locks
      WHERE locktype = 'advisory' AND NOT granted
        AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`
    if (row.waiting >= count) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error(`${count} writers never queued for the topic's lock`)
}

interface Change {
  id: string
  kind: string
  at: string
  topic: { id: string; slug: string; title: string; archived: boolean }
  fact: { id: string | null; text: string; source: string; date: string; status: string | null } | null
  revision: number | null
  publication: string
  actor:
    | { kind: 'person'; userId: string }
    | {
        kind: 'automatic'
        agentId: string | null
        evidence: { stated: number; witnesses: number; privateShares: number }
      }
  undoes: string | null
  undone: { at: string; byUserId: string } | null
  undoable: boolean
}
async function changes(a: HttpApp, query = ''): Promise<{ items: Change[]; cursor: string | null; more: boolean }> {
  const reply = await a.app.inject({ method: 'GET', url: `${ORG}/handbook/changes${query}` })
  expect(reply.statusCode, reply.body).toBe(200)
  return reply.json()
}
const post = (a: HttpApp, url: string, payload: object = {}) =>
  a.app.inject({ method: 'POST', url: `${ORG}${url}`, payload })
const undo = (a: HttpApp, changeId: string) => post(a, `/handbook/changes/${changeId}/undo`)

interface TopicRow {
  id: string
  slug: string
  archivedAt: string | null
  pinned: boolean
  waiting: number
  factCount: number
  disputedCount: number
  needsPerson: { disputedProtected: number; waitingOnRetired: number; full: boolean }
}
async function topics(a: HttpApp, query = ''): Promise<TopicRow[]> {
  const reply = await a.app.inject({ method: 'GET', url: `${ORG}/handbook/topics${query}` })
  expect(reply.statusCode, reply.body).toBe(200)
  return reply.json()
}
const read = (a: HttpApp, id: string) => a.app.inject({ method: 'GET', url: `${ORG}/handbook/topics/${id}` })

describe('Recent changes (§9.1)', () => {
  it('lists what the Handbook did, newest first, with the topic, the line, the publication class and whose act it was', async () => {
    const a = await agent()
    const made = await corroborate(a, TUESDAY)
    const page = (await topic())!
    const stated = await state(a, WEDNESDAY, { replaces: made.item.factId })
    const owner = as()

    const feed = await changes(owner)
    expect(feed.items.map((c) => [c.kind, c.fact?.text ?? null])).toEqual([
      ['fact_added', WEDNESDAY],
      ['fact_retired', TUESDAY],
      ['fact_added', TUESDAY],
      ['topic_created', null]
    ])
    const [addedWednesday, retiredTuesday, addedTuesday, created] = feed.items
    expect(addedTuesday).toMatchObject({
      topic: { id: page.id, slug: 'releases', title: 'Releases', archived: false },
      fact: { id: made.item.factId, text: TUESDAY, source: SOURCE, date: '2026-12-10', status: 'retired' },
      revision: 1,
      publication: 'automatic',
      actor: { kind: 'automatic', agentId: a, evidence: { stated: 0, witnesses: 2, privateShares: 0 } },
      undone: null,
      undoes: null
    })
    expect(created).toMatchObject({ kind: 'topic_created', revision: 1, publication: 'automatic', undoable: false })
    // A person's statement in a channel is still the automation's change: nobody reviewed it.
    expect(retiredTuesday).toMatchObject({
      publication: 'automatic',
      actor: { kind: 'automatic', agentId: a, evidence: { stated: 1, witnesses: 0, privateShares: 0 } }
    })
    expect(addedWednesday).toMatchObject({
      fact: { id: stated.factId, status: 'active' },
      actor: { kind: 'automatic', evidence: { stated: 1, witnesses: 0, privateShares: 0 } },
      undoable: true
    })
    // A line that is gone again has nothing left to undo; its retirement has.
    expect(addedTuesday!.undoable).toBe(false)
    expect(retiredTuesday!.undoable).toBe(true)
    expect(feed).toMatchObject({ more: false })
  })

  it('counts a private share beside the witness it accompanied, and never shows a sentence that is still waiting', async () => {
    const a = await agent()
    const waiting = 'The on-call handover is on Fridays'
    await observe(a, [sentence(waiting, [witness(await session(a))], { key: 'w' })])
    await observe(a, [sentence(TUESDAY, [witness(await session(a)), share(await session(a))])])
    const feed = await changes(as())
    expect(feed.items.map((c) => c.kind)).toEqual(['fact_added', 'topic_created'])
    expect(feed.items[0]!.actor).toMatchObject({ evidence: { stated: 0, witnesses: 1, privateShares: 1 } })
    expect(JSON.stringify(feed)).not.toContain(waiting)
  })

  it('pages by a cursor, newest first, and can be narrowed to one topic', async () => {
    const a = await agent()
    for (const [i, day] of ['Mondays', 'Tuesdays', 'Wednesdays', 'Thursdays'].entries())
      await state(a, `Standup ${i} is on ${day}`, { topic: i % 2 ? 'standups' : 'releases', key: `k${i}` })
    const owner = as()
    const all = (await changes(owner)).items
    expect(all).toHaveLength(6)

    const first = await changes(owner, '?limit=4')
    expect(first.items.map((c) => c.id)).toEqual(all.slice(0, 4).map((c) => c.id))
    expect(first.more).toBe(true)
    const second = await changes(owner, `?limit=4&cursor=${first.cursor}`)
    expect(second.items.map((c) => c.id)).toEqual(all.slice(4).map((c) => c.id))
    expect(second).toMatchObject({ more: false })

    const standups = (await topic('standups'))!
    const narrowed = await changes(owner, `?topicId=${standups.id}`)
    expect(narrowed.items).toHaveLength(3)
    expect(new Set(narrowed.items.map((c) => c.topic.slug))).toEqual(new Set(['standups']))
    for (const bad of ['?cursor=abc', '?limit=0', '?limit=101', '?topicId=nope'])
      expect((await owner.app.inject({ method: 'GET', url: `${ORG}/handbook/changes${bad}` })).statusCode).toBe(400)
  })

  it("lists a person's edit, retire, restore and archive as theirs, with publication manual", async () => {
    const a = await agent()
    const made = await state(a, TUESDAY)
    const page = (await topic())!
    const owner = as()
    expect((await post(owner, `/handbook/facts/${made.factId}/retire`)).statusCode).toBe(200)
    expect((await post(owner, `/handbook/facts/${made.factId}/restore`)).statusCode).toBe(200)
    const edited = await owner.app.inject({
      method: 'PATCH',
      url: `${ORG}/knowledge/${page.id}`,
      payload: { title: 'Release train', content: await content(), expectedRevision: 3 }
    })
    expect(edited.statusCode, edited.body).toBe(200)
    expect((await post(owner, `/knowledge/${page.id}/archive`, { archived: true })).statusCode).toBe(200)

    const feed = (await changes(owner)).items
    expect(feed.map((c) => c.kind)).toEqual([
      'topic_archived',
      'topic_edited',
      'fact_restored',
      'fact_retired',
      'fact_added',
      'topic_created'
    ])
    for (const change of feed.slice(0, 4)) {
      expect(change).toMatchObject({
        publication: 'manual',
        actor: { kind: 'person', userId: DEFAULT_OWNER_ID },
        undoable: false
      })
    }
    expect(feed[0]).toMatchObject({ revision: null, fact: null, topic: { archived: true, title: 'Release train' } })
    expect(feed[1]).toMatchObject({ revision: 4, fact: null })
    // An archived topic's line is not undone; the topic is restored first.
    expect(feed[4]!.undoable).toBe(false)
  })
})

describe('a page the caller cannot read', () => {
  /** A topic narrowed to one agent that only the owner can see, with a line, a waiting sentence and a disputed protected line. */
  async function hidden() {
    const secret = await agent({ visibility: 'restricted', sharedWith: [DEFAULT_OWNER_ID] })
    const made = await state(secret, 'The acquisition closes in March', {
      topic: 'board',
      topicDescription: 'Board matters'
    })
    const page = (await topic('board'))!
    await prisma.organizationKnowledge.update({
      where: { id: page.id },
      data: { visibility: 'selected', readers: [secret] }
    })
    await observe(secret, [
      sentence('The acquisition price is confidential', [witness(await session(secret))], { topic: 'board', key: 'w' })
    ])
    return { secret, page, factId: made.factId! }
  }

  it('is left out of the feed, the topic list, the topic read and the knowledge routes, with its counts and markers', async () => {
    const { page, factId } = await hidden()
    const open = await agent()
    await state(open, TUESDAY)
    const outsider = as(await member())

    const feed = await changes(outsider)
    expect(feed.items.map((c) => c.topic.slug)).toEqual(['releases', 'releases'])
    expect(JSON.stringify(feed)).not.toMatch(/acquisition|board/i)
    expect((await changes(outsider, `?topicId=${page.id}`)).items).toEqual([])

    const listed = await topics(outsider, '?includeArchived=true')
    expect(listed.map((t) => t.slug)).toEqual(['releases'])
    expect(JSON.stringify(listed)).not.toMatch(/acquisition|board/i)
    expect((await read(outsider, page.id)).statusCode).toBe(404)
    for (const url of [`/knowledge/${page.id}`, `/knowledge/${page.id}/revisions`, `/knowledge/${page.id}/visibility`])
      expect((await outsider.app.inject({ method: 'GET', url: `${ORG}${url}` })).statusCode, url).toBe(404)
    const knowledge = (await outsider.app.inject({ method: 'GET', url: `${ORG}/knowledge` })).json() as { id: string }[]
    expect(knowledge.map((row) => row.id)).not.toContain(page.id)

    // The same reads answer an owner, who sees every page.
    const owner = as()
    expect((await topics(owner)).find((t) => t.slug === 'board')).toMatchObject({ waiting: 1, factCount: 1 })
    expect((await changes(owner, `?topicId=${page.id}`)).items).toHaveLength(2)
    expect((await read(owner, page.id)).statusCode).toBe(200)
    expect(factId).toBeTruthy()
  })

  it('does not name an agent the member cannot see as the one whose submission changed a page they read', async () => {
    const secret = await agent({ visibility: 'restricted', sharedWith: [DEFAULT_OWNER_ID] })
    await state(secret, TUESDAY)
    const automatic = (c: Change) => (c.actor.kind === 'automatic' ? c.actor.agentId : 'person')

    const seen = await changes(as(await member()))
    expect(seen.items.map((c) => c.kind)).toEqual(['fact_added', 'topic_created'])
    expect(seen.items.map(automatic)).toEqual([null, null])
    expect(JSON.stringify(seen)).not.toContain(secret)
    expect((await changes(as())).items.map(automatic)).toEqual([secret, secret])
  })

  it('refuses every write to it as a missing page, and changes nothing', async () => {
    const { page, factId } = await hidden()
    const outsider = as(await member())
    const added = (await changes(as())).items.find((c) => c.kind === 'fact_added')!
    const before = await content('board')
    for (const [method, url, payload] of [
      ['POST', `/handbook/facts/${factId}/retire`, {}],
      ['POST', `/handbook/facts/${factId}/restore`, {}],
      ['POST', `/handbook/changes/${added.id}/undo`, {}],
      ['PUT', `/handbook/topics/${page.id}/pin`, { pinned: true }],
      ['POST', `/knowledge/${page.id}/archive`, { archived: true }],
      ['PATCH', `/knowledge/${page.id}`, { title: 'x', content: before, expectedRevision: 1 }]
    ] as const) {
      const reply = await outsider.app.inject({ method, url: `${ORG}${url}`, payload })
      expect(reply.statusCode, url).toBe(403)
      expect(reply.body).not.toMatch(/acquisition/i)
    }
    expect(await content('board')).toBe(before)
    expect((await topic('board'))!.archivedAt).toBeNull()
  })

  it('is read by a member who can see one of the agents it is narrowed to, and by nobody of another organization', async () => {
    const insider = await member('viewer')
    const shared = await agent({ visibility: 'restricted', sharedWith: [insider] })
    await state(shared, 'The offsite is in Lisbon', { topic: 'offsite', topicDescription: 'The team offsite' })
    const page = (await topic('offsite'))!
    await prisma.organizationKnowledge.update({
      where: { id: page.id },
      data: { visibility: 'selected', readers: [shared] }
    })

    const inside = as(insider)
    expect((await changes(inside)).items.map((c) => c.topic.slug)).toEqual(['offsite', 'offsite'])
    expect((await topics(inside)).map((t) => t.slug)).toEqual(['offsite'])
    expect((await read(inside, page.id)).statusCode).toBe(200)
    const outside = as(await member())
    expect((await changes(outside)).items).toEqual([])
    expect((await topics(outside)).map((t) => t.slug)).toEqual([])

    // Another organization's ids open nothing here, and its feed holds none of these changes.
    const other = await prisma.org.create({ data: { slug: `other-${randomUUID().slice(0, 8)}` } })
    expect(await acts.listChanges(OrgId(other.id), { viewer: { all: true }, limit: 50 })).toEqual([])
    const change = (await changes(as())).items[0]!
    expect(await acts.undoChange(OrgId(other.id), change.id, DEFAULT_OWNER_ID, NOW)).toMatchObject({
      refusal: 'not_found'
    })
    expect(await acts.retireFact(OrgId(other.id), change.fact!.id!, DEFAULT_OWNER_ID, NOW)).toMatchObject({
      refusal: 'not_found'
    })
    expect(await acts.setArchived(OrgId(other.id), page.id, true, DEFAULT_OWNER_ID, NOW)).toMatchObject({
      refusal: 'not_found'
    })
  })

  it('renders the map only for an agent the member can see', async () => {
    const secret = await agent({ visibility: 'restricted', sharedWith: [DEFAULT_OWNER_ID] })
    await state(secret, TUESDAY)
    const url = `${ORG}/handbook/map?agentId=${secret}`
    expect((await as(await member()).app.inject({ method: 'GET', url })).statusCode).toBe(404)
    expect((await as().app.inject({ method: 'GET', url })).statusCode).toBe(200)
  })
})

describe("undo, as a person's act (§7)", () => {
  it('takes back an added line, and the same evidence arriving again does not add it back', async () => {
    const a = await agent()
    const { item, evidence } = await corroborate(a, TUESDAY)
    const owner = as()
    const added = (await changes(owner)).items.find((c) => c.kind === 'fact_added')!
    const reply = await undo(owner, added.id)
    expect(reply.statusCode, reply.body).toBe(200)
    expect(reply.json()).toMatchObject({ id: added.id, undoable: false, undone: { byUserId: DEFAULT_OWNER_ID } })

    expect(await content()).not.toContain(TUESDAY)
    expect(await fact(item.factId!)).toMatchObject({ status: 'retired', retiredBy: `user:${DEFAULT_OWNER_ID}` })
    const page = (await topic())!
    const revision = await prisma.organizationKnowledgeRevision.findUniqueOrThrow({
      where: { knowledgeId_revision: { knowledgeId: page.id, revision: page.currentRevision } }
    })
    expect(revision).toMatchObject({ source: 'manual', publication: 'manual', createdByUserId: DEFAULT_OWNER_ID })
    const [undone] = (await changes(owner)).items
    expect(undone).toMatchObject({
      kind: 'fact_retired',
      undoes: added.id,
      publication: 'manual',
      actor: { kind: 'person', userId: DEFAULT_OWNER_ID }
    })

    // The very same messages, and then two new ones: neither brings the line back.
    const [again] = await observe(a, [sentence(TUESDAY, evidence)])
    expect(again).toMatchObject({ outcome: 'pending', reason: 'needs_person' })
    const [fresh] = await observe(a, [sentence(TUESDAY, [witness(await session(a)), witness(await session(a))])])
    expect(fresh).toMatchObject({ outcome: 'pending', reason: 'needs_person' })
    expect(await content()).not.toContain(TUESDAY)
    expect((await topics(owner))[0]).toMatchObject({ waiting: 1, needsPerson: { waitingOnRetired: 1 } })
    // An undo is done once.
    expect((await undo(owner, added.id)).statusCode).toBe(409)
  })

  it("clears an automatic dispute and makes the line the person's: the same witness marks nothing, a new one marks it and no evidence retires it", async () => {
    const a = await agent()
    const made = await state(a, TUESDAY)
    const against = witness(await session(a))
    const contradict = (evidence: object[]) =>
      observe(a, [{ kind: 'contradict', key: 'c', factId: made.factId, evidence }])
    expect((await contradict([against]))[0]!.target).toMatchObject({ status: 'disputed' })
    expect(await content()).toContain(`${line(TUESDAY)} (disputed)`)

    const owner = as()
    const disputed = (await changes(owner)).items[0]!
    expect(disputed).toMatchObject({
      kind: 'fact_disputed',
      undoable: true,
      actor: { kind: 'automatic', evidence: { witnesses: 1 } }
    })
    expect((await undo(owner, disputed.id)).statusCode).toBe(200)
    expect(await content()).toContain(line(TUESDAY))
    expect(await content()).not.toContain('(disputed)')
    expect(await fact(made.factId!)).toMatchObject({ status: 'active', protectedBy: DEFAULT_OWNER_ID })
    expect((await changes(owner)).items[0]).toMatchObject({ kind: 'fact_changed', undoes: disputed.id })

    expect((await contradict([against]))[0]).toMatchObject({ counted: 0, target: { status: 'active' } })
    expect(await content()).not.toContain('(disputed)')
    expect((await contradict([witness(await session(a))]))[0]!.target).toMatchObject({ status: 'disputed' })
    expect((await contradict([witness(await session(a))]))[0]!.target).toMatchObject({ status: 'disputed' })
    expect(await content()).toContain(`${line(TUESDAY)} (disputed)`)
    expect((await topics(owner))[0]).toMatchObject({ disputedCount: 1, needsPerson: { disputedProtected: 1 } })

    // The change that was undone is spent; the new dispute is its own change, undone on its own.
    expect((await undo(owner, disputed.id)).statusCode).toBe(409)
    expect(await content()).toContain('(disputed)')
    const again = (await changes(owner)).items[0]!
    expect(again).toMatchObject({ kind: 'fact_disputed', undoable: true, undone: null })
    expect((await undo(owner, again.id)).statusCode).toBe(200)
    expect(await content()).not.toContain('(disputed)')
  })

  it('brings back a line evidence retired, where it stood, protected; the same evidence does not retire it again', async () => {
    const a = await agent()
    await pages.putTopicPage(
      DEF_ORG,
      {
        slug: 'releases',
        title: 'Releases',
        description: 'How releases go out',
        content: `# Releases\n\n## Schedule\n${line(TUESDAY)} (inferred)\n\n## Branches\n${line(FREEZE)}\n`
      },
      { source: 'promotion', sourceAgentId: a }
    )
    const tuesday = await prisma.handbookFact.findFirstOrThrow({ where: { text: TUESDAY } })
    const against = [witness(await session(a)), witness(await session(a))]
    const contradict = (evidence: object[]) =>
      observe(a, [{ kind: 'contradict', key: 'c', factId: tuesday.id, evidence }])
    expect((await contradict(against))[0]!.target).toMatchObject({ status: 'retired' })

    const owner = as()
    const retired = (await changes(owner)).items[0]!
    expect(retired).toMatchObject({
      kind: 'fact_retired',
      undoable: true,
      actor: { kind: 'automatic', evidence: { witnesses: 2 } }
    })
    expect((await undo(owner, retired.id)).statusCode).toBe(200)
    expect(await content()).toBe(
      `# Releases\n\n## Schedule\n\n${line(TUESDAY)} (inferred)\n\n## Branches\n${line(FREEZE)}\n`
    )
    expect(await fact(tuesday.id)).toMatchObject({ status: 'active', protectedBy: DEFAULT_OWNER_ID, retiredBy: null })
    expect((await changes(owner)).items[0]).toMatchObject({
      kind: 'fact_restored',
      undoes: retired.id,
      publication: 'manual',
      fact: { id: tuesday.id }
    })

    // The settled evidence is history: sent again it is refused as a retired fact's was, then counts for nothing.
    expect((await contradict(against))[0]).toMatchObject({ counted: 0, target: { status: 'active' } })
    expect(await content()).toContain(line(TUESDAY))

    // Only the last thing that happened to a line is undone: the line is the person's now, not as its first write left it.
    const added = (await changes(owner)).items.find((c) => c.kind === 'fact_added' && c.fact?.id === tuesday.id)!
    expect(added).toMatchObject({ undoable: false, undone: null })
    expect((await undo(owner, added.id)).statusCode).toBe(409)
    expect(await content()).toContain(line(TUESDAY))
  })

  it('takes back a line that evidence retired and a later promotion brought back, and the same evidence does not return it', async () => {
    const a = await agent()
    await pages.putTopicPage(
      DEF_ORG,
      {
        slug: 'releases',
        title: 'Releases',
        description: 'How releases go out',
        content: `# Releases\n\n${line(TUESDAY)} (inferred)\n`
      },
      { source: 'promotion', sourceAgentId: a }
    )
    const tuesday = await prisma.handbookFact.findFirstOrThrow({ where: { text: TUESDAY } })
    const against = [witness(await session(a)), witness(await session(a))]
    const [gone] = await observe(a, [{ kind: 'contradict', key: 'c', factId: tuesday.id, evidence: against }])
    expect(gone!.target).toMatchObject({ status: 'retired' })

    const again = await corroborate(a, TUESDAY)
    expect(again.item).toMatchObject({ outcome: 'effective', factId: tuesday.id })
    expect(await fact(tuesday.id)).toMatchObject({ status: 'active', protectedBy: null })

    const owner = as()
    const returned = (await changes(owner)).items[0]!
    expect(returned).toMatchObject({
      kind: 'fact_restored',
      fact: { id: tuesday.id },
      actor: { kind: 'automatic', evidence: { witnesses: 2 } },
      undoable: true
    })
    expect((await undo(owner, returned.id)).statusCode).toBe(200)
    expect(await content()).not.toContain(TUESDAY)
    expect(await fact(tuesday.id)).toMatchObject({ status: 'retired', retiredBy: `user:${DEFAULT_OWNER_ID}` })
    expect((await changes(owner)).items[0]).toMatchObject({
      kind: 'fact_retired',
      undoes: returned.id,
      actor: { kind: 'person' },
      publication: 'manual'
    })

    // The person's retirement holds: the evidence that brought the line back, sent again, adds nothing.
    const [resent] = await observe(a, [sentence(TUESDAY, again.evidence)])
    expect(resent).toMatchObject({ outcome: 'pending' })
    expect(await content()).not.toContain(TUESDAY)
    expect((await topics(owner))[0]).toMatchObject({ needsPerson: { waitingOnRetired: 1 } })
  })

  it("refuses what is not an automatic change still in place: a person's act, a line that moved on, an unknown id", async () => {
    const a = await agent()
    const made = await state(a, TUESDAY)
    const owner = as()
    const added = (await changes(owner)).items.find((c) => c.kind === 'fact_added')!
    expect((await post(owner, `/handbook/facts/${made.factId}/retire`)).statusCode).toBe(200)
    const mine = (await changes(owner)).items[0]!
    expect(mine.kind).toBe('fact_retired')
    expect((await undo(owner, mine.id)).statusCode).toBe(409)
    expect((await undo(owner, added.id)).statusCode).toBe(409)
    expect((await undo(owner, randomUUID())).statusCode).toBe(404)
    expect((await undo(owner, 'nope')).statusCode).toBe(400)
    expect((await undo(as(await member()), added.id)).statusCode).toBe(403)
  })
})

describe('retire and restore one fact (§7)', () => {
  it("retires a line as the person's, and restores it protected where it stood", async () => {
    const a = await agent()
    const tuesday = await state(a, TUESDAY)
    await state(a, FREEZE, { key: 'f' })
    const owner = as()

    const retired = await post(owner, `/handbook/facts/${tuesday.factId}/retire`)
    expect(retired.statusCode, retired.body).toBe(200)
    expect(retired.json()).toMatchObject({
      slug: 'releases',
      currentRevision: 3,
      factCount: 1,
      retiredFacts: [{ id: tuesday.factId, text: TUESDAY, retiredBy: { kind: 'person', userId: DEFAULT_OWNER_ID } }]
    })
    expect(await content()).toBe(`# Releases\n\n${line(FREEZE)}\n`)
    expect((await post(owner, `/handbook/facts/${tuesday.factId}/retire`)).statusCode).toBe(409)

    // After a person's retire the automation leaves the line out; the person brings it back.
    const [waits] = await observe(a, [sentence(TUESDAY, [witness(await session(a)), witness(await session(a))])])
    expect(waits).toMatchObject({ outcome: 'pending', reason: 'needs_person' })
    const restored = await post(owner, `/handbook/facts/${tuesday.factId}/restore`)
    expect(restored.statusCode, restored.body).toBe(200)
    expect(restored.json()).toMatchObject({ currentRevision: 4, factCount: 2, retiredFacts: [] })
    expect(await content()).toBe(`# Releases\n\n${line(FREEZE)}\n${line(TUESDAY)}\n`)
    expect(await fact(tuesday.factId!)).toMatchObject({
      status: 'active',
      protectedBy: DEFAULT_OWNER_ID,
      retiredAt: null,
      retiredBy: null
    })
    const revision = await prisma.organizationKnowledgeRevision.findUniqueOrThrow({
      where: { knowledgeId_revision: { knowledgeId: (await topic())!.id, revision: 4 } }
    })
    expect(revision).toMatchObject({ source: 'manual', publication: 'manual', createdByUserId: DEFAULT_OWNER_ID })
    expect((await topics(owner))[0]).toMatchObject({ needsPerson: { waitingOnRetired: 0 } })
    expect((await post(owner, `/handbook/facts/${tuesday.factId}/restore`)).statusCode).toBe(409)

    // The restored line is the person's: evidence against it marks it and never retires it.
    const against = [witness(await session(a)), witness(await session(a))]
    const [contradicted] = await observe(a, [
      { kind: 'contradict', key: 'c', factId: tuesday.factId, evidence: against }
    ])
    expect(contradicted!.target).toMatchObject({ status: 'disputed' })
    expect(await content()).toContain(`${line(TUESDAY)} (disputed)`)
  })

  it("answers 404 for a fact that is not a topic page's or not there, 403 for anyone but an owner", async () => {
    const a = await agent()
    const made = await state(a, TUESDAY)
    const owner = as()
    expect((await post(owner, `/handbook/facts/${randomUUID()}/retire`)).statusCode).toBe(404)
    expect((await post(owner, `/handbook/facts/${randomUUID()}/restore`)).statusCode).toBe(404)
    expect((await post(owner, '/handbook/facts/nope/retire')).statusCode).toBe(400)
    const viewer = as(await member('viewer'))
    expect((await post(viewer, `/handbook/facts/${made.factId}/retire`)).statusCode).toBe(403)
    expect(await content()).toContain(TUESDAY)
  })
})

describe("a person's edit of a topic page (§6.5, §7)", () => {
  const patch = (a: HttpApp, id: string, payload: object) =>
    a.app.inject({ method: 'PATCH', url: `${ORG}/knowledge/${id}`, payload })

  it('writes a manual revision, keeps the identity of the lines left alone and protects the ones the person changed', async () => {
    const a = await agent()
    const tuesday = await state(a, TUESDAY)
    const freeze = await state(a, FREEZE, { key: 'f' })
    const page = (await topic())!
    const owner = as()
    const next = `# Release train\n\n${line(FREEZE)}\n\n## Schedule\n${line(WEDNESDAY, '2026-12-19')}\n`
    const reply = await patch(owner, page.id, {
      title: 'Release train',
      description: 'When releases go out',
      content: next,
      expectedRevision: 2
    })
    expect(reply.statusCode, reply.body).toBe(200)
    expect(reply.json()).toMatchObject({
      id: page.id,
      kind: 'topic',
      title: 'Release train',
      currentRevision: 3,
      content: next
    })

    const row = await prisma.organizationKnowledge.findUniqueOrThrow({ where: { id: page.id } })
    expect(row).toMatchObject({ title: 'Release train', description: 'When releases go out', slug: 'releases' })
    const revision = await prisma.organizationKnowledgeRevision.findUniqueOrThrow({
      where: { knowledgeId_revision: { knowledgeId: page.id, revision: 3 } }
    })
    expect(revision).toMatchObject({ source: 'manual', publication: 'manual', createdByUserId: DEFAULT_OWNER_ID })

    const kept = await fact(freeze.factId!)
    expect(kept).toMatchObject({ status: 'active', protectedBy: null, text: FREEZE })
    expect(await fact(tuesday.factId!)).toMatchObject({ status: 'retired', retiredBy: `user:${DEFAULT_OWNER_ID}` })
    const wednesday = await prisma.handbookFact.findFirstOrThrow({ where: { pageId: page.id, text: WEDNESDAY } })
    expect(wednesday).toMatchObject({ status: 'active', protectedBy: DEFAULT_OWNER_ID, subject: 'Schedule' })

    const feed = (await changes(owner)).items.slice(0, 2)
    expect(feed.map((c) => [c.kind, c.fact?.text, c.actor.kind, c.publication])).toEqual([
      ['fact_retired', TUESDAY, 'person', 'manual'],
      ['fact_added', WEDNESDAY, 'person', 'manual']
    ])
  })

  it("makes a line the person's when they changed only its marker: its first write is no longer undone and no evidence retires it", async () => {
    const a = await agent()
    const { item } = await corroborate(a, TUESDAY)
    const page = (await topic())!
    const owner = as()
    const added = (await changes(owner)).items.find((c) => c.kind === 'fact_added')!
    expect(added).toMatchObject({ undoable: true, fact: { id: item.factId } })

    const marked = (await content()).replace(line(TUESDAY), `${line(TUESDAY)} (inferred)`)
    const reply = await patch(owner, page.id, { title: page.title, content: marked, expectedRevision: 1 })
    expect(reply.statusCode, reply.body).toBe(200)
    expect(await fact(item.factId!)).toMatchObject({ status: 'active', protectedBy: DEFAULT_OWNER_ID })

    const feed = (await changes(owner)).items
    expect(feed[0]).toMatchObject({
      kind: 'fact_changed',
      fact: { id: item.factId },
      actor: { kind: 'person', userId: DEFAULT_OWNER_ID },
      publication: 'manual'
    })
    expect(feed.find((c) => c.id === added.id)).toMatchObject({ undoable: false })
    expect((await undo(owner, added.id)).statusCode).toBe(409)
    expect(await content()).toBe(marked)

    const against = [witness(await session(a)), witness(await session(a))]
    const [contradicted] = await observe(a, [{ kind: 'contradict', key: 'c', factId: item.factId, evidence: against }])
    expect(contradicted!.target).toMatchObject({ status: 'disputed' })
    expect(await content()).toContain(`${line(TUESDAY)} (inferred) (disputed)`)
  })

  it('refuses text that is no topic page, a page over its cap, a stale revision, an archived page and anyone but an owner', async () => {
    const a = await agent()
    await state(a, TUESDAY)
    const page = (await topic())!
    const owner = as()
    const good = await content()
    const prose = await patch(owner, page.id, {
      title: 'Releases',
      content: `${good}\nReleases are weekly.\n`,
      expectedRevision: 1
    })
    expect(prose.statusCode).toBe(400)
    expect((prose.json() as { message: string }).message).toMatch(/^line 5:/)
    const big = `${good}${Array.from({ length: 300 }, (_, i) => line(`Filler statement number ${i} ${'x'.repeat(40)}`)).join('\n')}\n`
    expect(Buffer.byteLength(big)).toBeGreaterThan(TOPIC_PAGE_MAX_BYTES)
    expect((await patch(owner, page.id, { title: 'Releases', content: big, expectedRevision: 1 })).statusCode).toBe(400)
    expect((await patch(owner, page.id, { title: 'Releases', content: good, expectedRevision: 7 })).statusCode).toBe(
      409
    )
    expect(
      (await patch(owner, page.id, { title: 'Releases', content: good, description: 'a\nb', expectedRevision: 1 }))
        .statusCode
    ).toBe(400)
    expect(
      (await patch(as(await member()), page.id, { title: 'Releases', content: good, expectedRevision: 1 })).statusCode
    ).toBe(403)
    expect((await topic())!.currentRevision).toBe(1)

    expect((await post(owner, `/knowledge/${page.id}/archive`, { archived: true })).statusCode).toBe(200)
    expect((await patch(owner, page.id, { title: 'Releases', content: good, expectedRevision: 1 })).statusCode).toBe(
      409
    )
    // An ordinary entry takes no description.
    const entry = await owner.app.inject({
      method: 'POST',
      url: `${ORG}/knowledge`,
      payload: { title: 'Runbook', content: 'Steps.' }
    })
    const id = (entry.json() as { id: string }).id
    expect(
      (await patch(owner, id, { title: 'Runbook', content: 'Steps.', description: 'x', expectedRevision: 1 }))
        .statusCode
    ).toBe(400)
  })

  it('waits for a promotion on the same topic and is then refused as stale, the promoted line kept', async () => {
    const a = await agent()
    await state(a, TUESDAY)
    const page = (await topic())!
    const owner = as()
    const release = await holdTopic()
    const promoting = state(a, FREEZE, { key: 'f' })
    await queued(1)
    const editing = patch(owner, page.id, {
      title: 'Releases',
      content: `${page.content}${line(WEDNESDAY)}\n`,
      expectedRevision: 1
    }).then((reply) => reply)
    await queued(2)
    // Neither is decided while the topic's lock is held.
    expect((await topic())!.currentRevision).toBe(1)
    await release()
    const [promoted, reply] = await Promise.all([promoting, editing])

    expect(promoted).toMatchObject({ outcome: 'effective' })
    expect(reply.statusCode).toBe(409)
    const after = (await topic())!
    expect(after.currentRevision).toBe(2)
    expect(after.content).toBe(`# Releases\n\n${line(TUESDAY)}\n${line(FREEZE)}\n`)
    expect((await pages.listFacts(DEF_ORG, page.id)).map((f) => f.text)).toEqual([TUESDAY, FREEZE])
    expect(await fact(promoted.factId!)).toMatchObject({ status: 'active', protectedBy: null })
  })

  it('is written first when it reaches the topic first, and a promotion queued behind it lands on the edited page', async () => {
    const a = await agent()
    const tuesday = await state(a, TUESDAY)
    const page = (await topic())!
    const owner = as()
    const release = await holdTopic()
    const editing = patch(owner, page.id, {
      title: 'Releases',
      content: `# Releases\n\n## Schedule\n${line(WEDNESDAY)}\n`,
      expectedRevision: 1
    }).then((reply) => reply)
    await queued(1)
    const promoting = state(a, FREEZE, { key: 'f' })
    await queued(2)
    expect((await topic())!.currentRevision).toBe(1)
    await release()
    const [reply, promoted] = await Promise.all([editing, promoting])

    expect(reply.statusCode, reply.body).toBe(200)
    expect(promoted).toMatchObject({ outcome: 'effective' })
    const after = (await topic())!
    expect(after.currentRevision).toBe(3)
    expect(after.content).toBe(`# Releases\n\n## Schedule\n${line(WEDNESDAY)}\n${line(FREEZE)}\n`)
    // The person's line is theirs, the promoted one nobody's, and the line the edit removed stays retired as theirs.
    const indexed = await pages.listFacts(DEF_ORG, page.id)
    expect(indexed.map((f) => [f.text, f.protectedBy])).toEqual([
      [WEDNESDAY, DEFAULT_OWNER_ID],
      [FREEZE, null]
    ])
    expect(await fact(tuesday.factId!)).toMatchObject({ status: 'retired', retiredBy: `user:${DEFAULT_OWNER_ID}` })
    expect((await changes(owner, '?limit=3')).items.map((c) => [c.kind, c.fact?.text, c.actor.kind])).toEqual([
      ['fact_added', FREEZE, 'automatic'],
      ['fact_retired', TUESDAY, 'person'],
      ['fact_added', WEDNESDAY, 'person']
    ])
  })
})

describe("a person's archive of a topic page", () => {
  const archive = (a: HttpApp, id: string, archived: boolean) => post(a, `/knowledge/${id}/archive`, { archived })

  it('takes the topic out of the list and the map, holds what waits on it, and restores it', async () => {
    const a = await agent()
    await state(a, TUESDAY)
    const page = (await topic())!
    const owner = as()
    const reply = await archive(owner, page.id, true)
    expect(reply.statusCode, reply.body).toBe(200)
    expect((reply.json() as { archivedAt: string | null }).archivedAt).not.toBeNull()
    expect(await prisma.organizationKnowledge.findUniqueOrThrow({ where: { id: page.id } })).toMatchObject({
      archivedByUserId: DEFAULT_OWNER_ID
    })
    expect(await topics(owner)).toEqual([])
    expect((await topics(owner, '?includeArchived=true')).map((t) => [t.slug, t.archivedAt !== null])).toEqual([
      ['releases', true]
    ])
    expect((await read(owner, page.id)).json()).toMatchObject({ slug: 'releases', archivedAt: expect.any(String) })

    // A statement for an archived topic is not taken, and one already waiting is held for a person.
    expect(await state(a, FREEZE, { key: 'f' })).toMatchObject({ outcome: 'refused', reason: 'topic_not_readable' })
    expect((await archive(owner, page.id, true)).statusCode).toBe(200)
    expect((await changes(owner)).items.filter((c) => c.kind === 'topic_archived')).toHaveLength(1)

    expect((await archive(owner, page.id, false)).statusCode).toBe(200)
    expect((await topics(owner)).map((t) => t.slug)).toEqual(['releases'])
    expect((await changes(owner)).items[0]).toMatchObject({ kind: 'topic_unarchived', actor: { kind: 'person' } })
    expect(await state(a, FREEZE, { key: 'f' })).toMatchObject({ outcome: 'effective' })
    expect((await archive(as(await member()), page.id, true)).statusCode).toBe(403)
  })

  /** A sentence one witness short of a fact, and the second witness that would make it one. */
  async function oneShort(a: string) {
    const [waiting] = await observe(a, [sentence(FREEZE, [witness(await session(a))], { key: 'f' })])
    expect(waiting).toMatchObject({ outcome: 'pending', reason: 'needs_evidence' })
    const second = witness(await session(a))
    const confirm = () =>
      observe(a, [{ kind: 'confirm', key: 'c', observationId: waiting!.observationId, evidence: [second] }])
    const status = async () =>
      (await prisma.handbookObservation.findUniqueOrThrow({ where: { id: waiting!.observationId! } })).status
    return { confirm, status }
  }

  it('waits for a promotion on the topic, which then stands on the page it archives', async () => {
    const a = await agent()
    await state(a, TUESDAY)
    const page = (await topic())!
    const owner = as()
    const { confirm, status } = await oneShort(a)
    const release = await holdTopic()
    const promoting = confirm()
    await queued(1)
    const archiving = archive(owner, page.id, true).then((reply) => reply)
    await queued(2)
    // The archive is not decided while a write to the topic is in flight.
    expect((await topic())!.archivedAt).toBeNull()
    await release()
    const [[confirmed], reply] = await Promise.all([promoting, archiving])

    expect(reply.statusCode).toBe(200)
    expect(confirmed).toMatchObject({ outcome: 'effective' })
    expect(await status()).toBe('effective')
    const after = (await topic())!
    expect(after.archivedAt).not.toBeNull()
    expect(after.content).toContain(FREEZE)
    expect((await changes(owner, '?limit=2')).items.map((c) => c.kind)).toEqual(['topic_archived', 'fact_added'])
    expect((await topics(owner, '?includeArchived=true'))[0]).toMatchObject({ waiting: 0, factCount: 2 })
  })

  it('goes first when it reaches the topic first: the observation queued behind it adds no line and still waits', async () => {
    const a = await agent()
    await state(a, TUESDAY)
    const page = (await topic())!
    const owner = as()
    const { confirm, status } = await oneShort(a)
    const release = await holdTopic()
    const archiving = archive(owner, page.id, true).then((reply) => reply)
    await queued(1)
    const promoting = confirm()
    await queued(2)
    expect((await topic())!.archivedAt).toBeNull()
    await release()
    const [reply, [confirmed]] = await Promise.all([archiving, promoting])

    expect(reply.statusCode).toBe(200)
    // The submission read the archive under the lock the archive was written under: nothing is taken for the page.
    expect(confirmed).toMatchObject({ outcome: 'refused', counted: 0 })
    expect(await status()).toBe('pending')
    const after = (await topic())!
    expect(after.archivedAt).not.toBeNull()
    expect(after.currentRevision).toBe(1)
    expect(after.content).not.toContain(FREEZE)
    expect((await changes(owner, '?limit=1')).items.map((c) => c.kind)).toEqual(['topic_archived'])
    expect((await topics(owner, '?includeArchived=true'))[0]).toMatchObject({ waiting: 1, factCount: 1 })

    // Restored, the same evidence makes the fact.
    expect((await archive(owner, page.id, false)).statusCode).toBe(200)
    expect((await confirm())[0]).toMatchObject({ outcome: 'effective' })
    expect(await content()).toContain(FREEZE)
  })
})

describe('a pinned topic (§9.2)', () => {
  const pin = (a: HttpApp, id: string, pinned: boolean) =>
    a.app.inject({ method: 'PUT', url: `${ORG}/handbook/topics/${id}/pin`, payload: { pinned } })
  const map = async (a: HttpApp, agentId: string) =>
    (await a.app.inject({ method: 'GET', url: `${ORG}/handbook/map?agentId=${agentId}` })).json() as {
      text: string
      bytes: number
      shown: number
      topics: { slug: string; pinned: boolean; inMap: boolean }[]
    }
  async function page(slug: string, description = `About ${slug}`) {
    const made = await pages.putTopicPage(
      DEF_ORG,
      { slug, title: slug, description, content: `# ${slug}\n\n${line(`${slug} has one fact`)}\n` },
      { source: 'promotion' }
    )
    return made!.id
  }

  it("stands first in every reader's map, above the topics read most, until it is unpinned", async () => {
    const a = await agent()
    const popular = await page('popular')
    const rare = await page('rarely-needed')
    await pages.recordRead(DEF_ORG, popular, a, new Date())
    const owner = as()
    expect((await map(owner, a)).topics.map((t) => t.slug)).toEqual(['popular', 'rarely-needed'])

    const reply = await pin(owner, rare, true)
    expect(reply.statusCode, reply.body).toBe(200)
    expect(reply.json()).toMatchObject({ slug: 'rarely-needed', pinned: true, pinnedAt: expect.any(String) })
    const pinned = await map(owner, a)
    expect(pinned.topics.map((t) => [t.slug, t.pinned, t.inMap])).toEqual([
      ['rarely-needed', true, true],
      ['popular', false, true]
    ])
    expect(pinned.text.split('\n')[0]).toContain('rarely-needed')
    expect((await topics(owner)).find((t) => t.slug === 'rarely-needed')).toMatchObject({ pinned: true })
    // Pinning writes no revision and is no change to what the Handbook says.
    expect((await topic('rarely-needed'))!.currentRevision).toBe(1)

    expect((await pin(owner, rare, true)).json()).toMatchObject({
      pinnedAt: (reply.json() as { pinnedAt: string }).pinnedAt
    })
    expect((await pin(owner, rare, false)).json()).toMatchObject({ pinned: false, pinnedAt: null })
    expect((await map(owner, a)).topics.map((t) => t.slug)).toEqual(['popular', 'rarely-needed'])
    expect((await pin(as(await member()), rare, true)).statusCode).toBe(403)
    expect((await pin(owner, randomUUID(), true)).statusCode).toBe(404)
  })

  it('is refused when the pins would no longer fit the map, and a pin that stopped fitting is shown outside it', async () => {
    const a = await agent()
    const owner = as()
    const wide = 'x'.repeat(180)
    const ids: string[] = []
    for (let i = 0; i < 24; i++) ids.push(await page(`pin-${String(i).padStart(2, '0')}`, wide))
    let refusedAt = -1
    for (const [i, id] of ids.entries()) {
      const reply = await pin(owner, id, true)
      if (reply.statusCode === 409) {
        refusedAt = i
        expect((reply.json() as { message: string }).message).toMatch(/fit/)
        break
      }
      expect(reply.statusCode).toBe(200)
    }
    expect(refusedAt).toBeGreaterThan(10)
    const fits = await map(owner, a)
    expect(fits.bytes).toBeLessThanOrEqual(TOPIC_MAP_BUDGET_BYTES)
    expect(fits.topics.filter((t) => t.pinned).every((t) => t.inMap)).toBe(true)
    expect(fits.topics.filter((t) => t.pinned)).toHaveLength(refusedAt)

    // Descriptions grow after the pins were made: the earliest pins keep their lines, the later ones are folded with the rest.
    await prisma.organizationKnowledge.updateMany({
      where: { orgId: DEFAULT_ORG_ID, kind: 'topic' },
      data: { description: `${wide}${wide}` }
    })
    const over = await map(owner, a)
    expect(over.bytes).toBeLessThanOrEqual(TOPIC_MAP_BUDGET_BYTES)
    const outside = over.topics.filter((t) => t.pinned && !t.inMap)
    expect(outside.length).toBeGreaterThan(0)
    expect(over.topics.slice(0, over.shown).every((t) => t.pinned)).toBe(true)
    expect(over.topics.slice(0, over.shown).map((t) => t.slug)).toEqual(
      ids.slice(0, over.shown).map((_, i) => `pin-${String(i).padStart(2, '0')}`)
    )
    expect(over.text.split('\n').at(-1)).toMatch(/^and \d+ more topics/)
  })
})

describe('what waits, and what needs a person (§9.1)', () => {
  it('counts the observations waiting on each topic, held by a limit or not, and none that expired or took effect', async () => {
    const a = await agent()
    await state(a, TUESDAY)
    const owner = as()
    expect((await topics(owner))[0]).toMatchObject({ waiting: 0 })
    await observe(a, [sentence('Hotfixes need two approvals', [witness(await session(a))], { key: 'one' })])
    await observe(a, [sentence('Hotfixes skip the freeze', [], { key: 'two' })], {
      sessionId: await session(a),
      starter: 'person',
      place: 'private',
      messageRef: ref()
    })
    const old = await observe(a, [sentence('Hotfixes were once manual', [witness(await session(a))], { key: 'old' })])
    await prisma.handbookObservation.update({
      where: { id: old[0]!.observationId! },
      data: { expiresAt: new Date(Date.now() - 1000) }
    })
    await observe(a, [
      sentence('Standups are at ten', [witness(await session(a))], { key: 'other', topic: 'standups' })
    ])

    const page = (await topic())!
    expect((await topics(owner))[0]).toMatchObject({ slug: 'releases', waiting: 2 })
    const body = (await read(owner, page.id)).json() as TopicRow & { content: string }
    expect(body).toMatchObject({ waiting: 2 })
    // Counts only: no waiting sentence is in either answer.
    expect(JSON.stringify([body, await topics(owner)])).not.toMatch(/Hotfixes|Standups/)
  })

  it('marks a topic at its size limit, where a rule-meeting observation is held until a person makes room', async () => {
    const a = await agent()
    const filler = Array.from({ length: 200 }, (_, i) => line(`Filler statement number ${i} ${'x'.repeat(40)}`))
    let text = '# Releases\n\n'
    for (const row of filler) {
      if (Buffer.byteLength(`${text}${row}\n`) > TOPIC_PAGE_MAX_BYTES - 100) break
      text += `${row}\n`
    }
    await pages.putTopicPage(
      DEF_ORG,
      { slug: 'releases', title: 'Releases', description: 'How releases go out', content: text },
      { source: 'promotion', sourceAgentId: a }
    )
    const owner = as()
    expect((await topics(owner))[0]).toMatchObject({ waiting: 0, needsPerson: { full: true } })
    const held = await state(a, `${TUESDAY} ${'y'.repeat(120)}`)
    expect(held).toMatchObject({ outcome: 'pending', reason: 'topic_full' })
    expect((await topics(owner))[0]).toMatchObject({ waiting: 1, needsPerson: { full: true } })
    expect((await read(owner, (await topic())!.id)).json()).toMatchObject({ waiting: 1, needsPerson: { full: true } })

    await state(a, 'Standups are at ten', { topic: 'standups', topicDescription: 'Standups', key: 's' })
    expect((await topics(owner)).find((t) => t.slug === 'standups')).toMatchObject({
      waiting: 0,
      needsPerson: { disputedProtected: 0, waitingOnRetired: 0, full: false }
    })
  })

  it('marks a disputed line only when a person protects it, since evidence retires any other', async () => {
    const a = await agent()
    const made = await state(a, TUESDAY)
    const owner = as()
    await observe(a, [{ kind: 'contradict', key: 'c', factId: made.factId, evidence: [witness(await session(a))] }])
    expect((await topics(owner))[0]).toMatchObject({ disputedCount: 1, needsPerson: { disputedProtected: 0 } })

    const page = (await topic())!
    // The person rewrites the line's date and keeps the marker: the line is theirs and still disputed.
    const edited = (await content()).replace('2026-12-10) (disputed)', '2026-12-19) (disputed)')
    const reply = await owner.app.inject({
      method: 'PATCH',
      url: `${ORG}/knowledge/${page.id}`,
      payload: { title: 'Releases', content: edited, expectedRevision: page.currentRevision }
    })
    expect(reply.statusCode, reply.body).toBe(200)
    expect(await fact(made.factId!)).toMatchObject({ status: 'disputed', protectedBy: DEFAULT_OWNER_ID })
    expect((await topics(owner))[0]).toMatchObject({ disputedCount: 1, needsPerson: { disputedProtected: 1 } })
    const body = (await read(owner, page.id)).json() as {
      facts: { id: string; status: string; protectedBy: string | null }[]
    }
    expect(body.facts).toEqual([
      expect.objectContaining({ id: made.factId, status: 'disputed', protectedBy: DEFAULT_OWNER_ID })
    ])
  })
})

describe('the console routes', () => {
  it('are documented with a tag, a summary, a description and their own operation ids', async () => {
    const reply = await as().app.inject({ method: 'GET', url: '/api/v1/openapi.json' })
    const doc = reply.json() as {
      paths: Record<
        string,
        Record<string, { operationId?: string; tags?: string[]; summary?: string; description?: string }>
      >
    }
    const ops = Object.values(doc.paths).flatMap((methods) => Object.values(methods))
    for (const id of [
      'listHandbookChanges',
      'undoHandbookChange',
      'retireHandbookFact',
      'restoreHandbookFact',
      'pinHandbookTopic'
    ]) {
      const found = ops.filter((op) => op.operationId === id)
      expect(found, id).toHaveLength(1)
      expect(found[0]).toMatchObject({ tags: ['Organization knowledge'] })
      expect(found[0]!.summary).toBeTruthy()
      expect(found[0]!.description).toBeTruthy()
    }
  })
})
