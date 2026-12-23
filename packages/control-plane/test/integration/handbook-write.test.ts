// The Handbook's write side on real Postgres (organization-handbook.md §6.3–§6.5, §7, §8): evidence, the rule of independent observations, promotion in one transaction, correction, the limits, the pool's reader rule and the outcome feed.
import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { HandbookObserveReq, HandbookOutcomesReq, HandbookPoolReq } from '@agentconnect.md/protocol'
import { prisma } from '../setup.db.js'
import { seedAgent, seedDaemon } from '../fixtures/seed.js'
import { FakeClock } from '../fakes/fake-clock.js'
import { OrgId } from '../../src/domain/ids.js'
import type { Prisma } from '../../src/generated/prisma/client.js'
import { DEFAULT_ORG_ID, DEFAULT_OWNER_ID } from '../../prisma/seed.js'
import { TOPIC_PAGE_MAX_BYTES } from '../../src/organization-knowledge/handbook-facts.js'
import { HandbookPoolSweeper } from '../../src/organization-knowledge/handbook-pool-sweeper.js'
import {
  HANDBOOK_DAILY_FACT_LIMIT,
  HANDBOOK_POOL_MAX_PENDING_PER_AGENT
} from '../../src/organization-knowledge/handbook-rule.js'
import { HandbookWrites } from '../../src/organization-knowledge/handbook-writes.js'
import { PgHandbookPoolRepo } from '../../src/persistence/repositories/handbook-pool.repo.js'
import { PgHandbookRepo } from '../../src/persistence/repositories/handbook.repo.js'

const DEF_ORG = OrgId(DEFAULT_ORG_ID)
const DAEMON = 'd0d0d0d0-dddd-4ddd-8ddd-dddddddd7d03'
const NOW = new Date('2026-12-20T10:00:00.000Z')
const TUESDAY = 'Production releases are cut on Tuesdays'
const WEDNESDAY = 'Production releases are cut on Wednesdays'
const THURSDAY = 'Production releases are cut on Thursdays'
const SOURCE = '#release-train'

const pool = new PgHandbookPoolRepo(prisma)
const pages = new PgHandbookRepo(prisma)
const writes = new HandbookWrites(pool)

let refs = 0
/** A message reference no other test message has. */
const ref = () => `mr1_${String(++refs).padStart(22, '0')}`

async function agent(data: { knowledgeScope?: 'all' | 'selected'; knowledgeEntryIds?: string[] } = {}) {
  if (!(await prisma.daemon.findUnique({ where: { id: DAEMON } }))) await seedDaemon(prisma, DAEMON)
  const id = randomUUID()
  await seedAgent(prisma, id, { daemonId: DAEMON })
  if (data.knowledgeScope) await prisma.agent.update({ where: { id }, data })
  return id
}

/** A session row as the Control Plane holds it; every one is a conversation of its own unless a thread is given. */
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

const witness = (sessionId: string, messageRef = ref()) => ({ sessionId, messageRef, class: 'witness' as const })
const share = (sessionId: string, messageRef = ref()) => ({ sessionId, messageRef, class: 'private-share' as const })
const observed = (sessionId: string) => ({ sessionId, class: 'observed' as const })

type Item = Record<string, unknown>
const tuesday = (evidence: object[], over: Item = {}): Item => ({
  kind: 'observe',
  key: 'a',
  text: TUESDAY,
  topic: 'releases',
  topicDescription: 'How releases go out',
  source: SOURCE,
  date: '2026-12-10',
  evidence,
  ...over
})

async function observe(agentId: string, items: Item[], turn?: Item, now = NOW) {
  const req = HandbookObserveReq.parse({ agentId, items, ...(turn ? { turn } : {}) })
  return writes.observe(DEF_ORG, reader(agentId, await scope(agentId)), req, now)
}

async function scope(agentId: string) {
  const row = await prisma.agent.findUniqueOrThrow({ where: { id: agentId } })
  return row.knowledgeScope === 'selected' ? row.knowledgeEntryIds : undefined
}
const reader = (agentId: string, entryIds?: readonly string[]) => ({ agentId, ...(entryIds ? { entryIds } : {}) })

/** A statement on a person's turn in a members-only public channel. */
async function state(agentId: string, text: string, over: Item = {}, now = NOW) {
  const sessionId = await session(agentId)
  const reply = await observe(
    agentId,
    [tuesday([], { text, ...over })],
    { sessionId, starter: 'person', place: 'members', messageRef: ref() },
    now
  )
  return reply.items[0]!
}

const topic = () => pages.getTopic(DEF_ORG, { slug: 'releases' })
const facts = async () => {
  const page = await topic()
  return page ? pages.listFacts(DEF_ORG, page.id, page.currentRevision) : []
}
/** The feed lists a change once no transaction still open in the cluster can precede it, so a busy run is asked again until `atLeast` items show. */
async function outcomes(agentId: string, over: Item = {}, atLeast = 0) {
  for (let attempt = 0; ; attempt++) {
    const reply = (await writes.outcomes(DEF_ORG, agentId, HandbookOutcomesReq.parse({ agentId, ...over })))!
    if (reply.items.length >= atLeast || attempt >= 1000) return reply
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}
const served = async (agentId: string, over: Item = {}) =>
  (
    await writes.served(
      DEF_ORG,
      reader(agentId, await scope(agentId)),
      HandbookPoolReq.parse({ agentId, ...over }),
      NOW
    )
  ).observations

describe('a person states a fact (§6.3)', () => {
  it('takes effect at once in a members-only public channel, as a promotion nobody reviewed and nobody protects', async () => {
    const a = await agent()
    const sessionId = await session(a)
    const messageRef = ref()
    const reply = await observe(a, [tuesday([])], { sessionId, starter: 'person', place: 'members', messageRef })
    expect(reply.learning).toBe(true)
    const [item] = reply.items
    expect(item).toMatchObject({ key: 'a', outcome: 'effective', counted: 1 })

    const page = (await topic())!
    expect(page).toMatchObject({
      kind: 'topic',
      slug: 'releases',
      title: 'Releases',
      description: 'How releases go out',
      visibility: 'all',
      currentRevision: 1,
      source: 'promotion',
      publication: 'automatic',
      sourceAgentId: a,
      sourceSessionIds: [sessionId],
      createdByUserId: null
    })
    expect(page.content).toBe(`# Releases\n\n- ${TUESDAY} (${SOURCE}, 2026-12-10)\n`)
    const [fact] = await facts()
    expect(fact).toMatchObject({ id: item!.factId, text: TUESDAY, status: 'active', protectedBy: null, line: 3 })
    expect(fact!.lastConfirmedAt).toEqual(NOW)

    const observation = await prisma.handbookObservation.findUniqueOrThrow({ where: { id: item!.observationId! } })
    expect(observation).toMatchObject({ status: 'effective', origin: 'stated', factId: fact!.id, effectiveAt: NOW })
    // The message that started the turn is the statement's witness, and stands behind the fact.
    expect(await prisma.handbookEvidence.findMany()).toMatchObject([
      {
        observationId: observation.id,
        factId: fact!.id,
        side: 'for',
        class: 'stated',
        agentId: a,
        sessionId,
        messageRef
      }
    ])
  })

  it('enters the pool as a private share from a private place, and as a lead from a scheduled run', async () => {
    const a = await agent()
    const dm = await session(a, { platform: 'webchat', visibility: 'private' })
    const shared = await observe(a, [tuesday([])], {
      sessionId: dm,
      starter: 'person',
      place: 'private',
      messageRef: ref()
    })
    expect(shared.items[0]).toMatchObject({ outcome: 'pending', reason: 'needs_evidence', counted: 1 })
    const run = await session(a, { triggeredBy: 'cron:1' })
    const lead = await observe(a, [tuesday([], { text: WEDNESDAY })], {
      sessionId: run,
      starter: 'schedule-person',
      place: 'none'
    })
    expect(lead.items[0]).toMatchObject({ outcome: 'pending', reason: 'needs_evidence', counted: 1 })

    expect(await topic()).toBeNull()
    const rows = await prisma.handbookObservation.findMany({
      orderBy: { createdAt: 'asc' },
      include: { evidence: true }
    })
    expect(rows.map((row) => [row.origin, row.status, row.evidence.map((piece) => piece.class)])).toEqual(
      expect.arrayContaining([
        ['private_share', 'pending', ['private_share']],
        ['lead', 'pending', ['lead']]
      ])
    )
    // Thirty days from the day it was submitted.
    expect(rows[0]!.expiresAt.toISOString()).toBe('2027-01-19T10:00:00.000Z')
  })

  it('refuses the turns that may not submit, by the daemon\u2019s report or by the Control Plane\u2019s own session row', async () => {
    const a = await agent()
    const other = await agent()
    const ok = await session(a)
    const refusal = async (turn: Item) => (await observe(a, [tuesday([])], turn)).items[0]
    const person = { starter: 'person', messageRef: ref() }
    expect(await refusal({ ...person, sessionId: ok, place: 'external' })).toMatchObject({
      outcome: 'refused',
      reason: 'turn_outsiders'
    })
    expect(await refusal({ ...person, sessionId: ok, place: 'code-host' })).toMatchObject({ reason: 'turn_code_host' })
    expect(await refusal({ sessionId: ok, starter: 'hook', place: 'members' })).toMatchObject({
      reason: 'turn_no_person'
    })
    expect(await refusal({ sessionId: ok, starter: 'follow-up', place: 'members' })).toMatchObject({
      reason: 'turn_follow_up'
    })
    // The daemon says a person in a members-only channel; the session row says otherwise.
    const dream = await session(a, { platform: 'dream', channel: 'handbook', triggeredBy: 'manual' })
    expect(await refusal({ ...person, sessionId: dream, place: 'members' })).toMatchObject({
      reason: 'turn_no_person'
    })
    const codeHost = await session(a, { platform: 'hook', hookKind: 'github' })
    expect(await refusal({ ...person, sessionId: codeHost, place: 'members' })).toMatchObject({
      reason: 'turn_code_host'
    })
    const hook = await session(a, { platform: 'hook', hookKind: 'webhook' })
    expect(await refusal({ ...person, sessionId: hook, place: 'members' })).toMatchObject({ reason: 'turn_no_person' })
    expect(await refusal({ ...person, sessionId: 'session-nobody-holds', place: 'members' })).toMatchObject({
      reason: 'unknown_session'
    })
    const theirs = await session(other)
    expect(await refusal({ ...person, sessionId: theirs, place: 'members' })).toMatchObject({
      reason: 'unknown_session'
    })
    expect(await prisma.handbookObservation.count()).toBe(0)
    expect(await prisma.handbookEvidence.count()).toBe(0)
  })
})

describe('the rule of two independent observations (§6.4)', () => {
  it('counts one agent in one conversation once, and promotes on a second agent there', async () => {
    const a = await agent()
    const b = await agent()
    const thread = { channel: 'C-release-train', thread: 'thread-1' }
    const first = await observe(a, [tuesday([observed(await session(a, thread)), observed(await session(a, thread))])])
    expect(first.items[0]).toMatchObject({ outcome: 'pending', reason: 'needs_evidence', counted: 1 })
    const observationId = first.items[0]!.observationId!
    const again = await observe(a, [
      { kind: 'confirm', key: 'c', observationId, evidence: [witness(await session(a, thread))] }
    ])
    expect(again.items[0]).toMatchObject({ outcome: 'pending', reason: 'needs_evidence', counted: 0 })
    expect(await topic()).toBeNull()

    const other = await observe(b, [
      { kind: 'confirm', key: 'c', observationId, evidence: [observed(await session(b, thread))] }
    ])
    expect(other.items[0]).toMatchObject({ outcome: 'effective', observationId, counted: 1 })
    const [fact] = await facts()
    expect(fact).toMatchObject({ id: other.items[0]!.factId, text: TUESDAY, protectedBy: null })
    // Every piece now stands behind the fact, and the revision names the sessions it rests on.
    const evidence = await prisma.handbookEvidence.findMany()
    expect(evidence.map((piece) => piece.class).sort()).toEqual(['observed', 'observed'])
    expect(evidence.every((piece) => piece.factId === fact!.id && piece.side === 'for')).toBe(true)
    expect(new Set(evidence.map((piece) => piece.conversation)).size).toBe(1)
    expect((await topic())!.sourceSessionIds).toHaveLength(2)
    const change = await prisma.handbookChange.findFirstOrThrow({ where: { kind: 'fact_added' } })
    expect([change.evidenceObserved, change.evidenceWitness]).toEqual([2, 0])
  })

  it('promotes on one agent observing it in two conversations', async () => {
    const a = await agent()
    const first = await observe(a, [tuesday([observed(await session(a))])])
    expect(first.items[0]).toMatchObject({ outcome: 'pending', counted: 1 })
    const second = await observe(a, [tuesday([observed(await session(a))])])
    expect(second.items[0]).toMatchObject({ outcome: 'effective', observationId: first.items[0]!.observationId })
    expect((await facts()).map((fact) => fact.text)).toEqual([TUESDAY])
  })

  it('counts a person\u2019s private share as one observation, so shares in two places make a fact', async () => {
    const a = await agent()
    const b = await agent()
    const dm = await session(a, { platform: 'webchat', visibility: 'private' })
    const first = await observe(a, [tuesday([])], {
      sessionId: dm,
      starter: 'person',
      place: 'private',
      messageRef: ref()
    })
    expect(first.items[0]).toMatchObject({ outcome: 'pending', reason: 'needs_evidence', counted: 1 })
    const dm2 = await session(a, { platform: 'webchat', visibility: 'private' })
    const second = await observe(a, [tuesday([])], {
      sessionId: dm2,
      starter: 'person',
      place: 'unconfirmed',
      messageRef: ref()
    })
    expect(second.items[0]).toMatchObject({ outcome: 'effective', counted: 1 })

    // Another agent's Dream saying the same sentence confirms the fact.
    const seen = await observe(b, [tuesday([observed(await session(b))])])
    expect(seen.items[0]).toMatchObject({ outcome: 'effective', counted: 1 })
    expect(await prisma.handbookObservation.count()).toBe(1)
    expect((await facts()).map((fact) => fact.text)).toEqual([TUESDAY])
  })

  it('counts a retry once, and one message cited by two agents twice (§6.4)', async () => {
    const a = await agent()
    const b = await agent()
    const message = ref()
    const sa = await session(a)
    const batch = [tuesday([witness(sa, message)])]
    const first = await observe(a, batch)
    const observationId = first.items[0]!.observationId!
    // The retry reaches the same observation and adds nothing, nor does another message of the same conversation.
    expect((await observe(a, batch)).items[0]).toMatchObject({ outcome: 'pending', observationId, counted: 0 })
    expect((await observe(a, [tuesday([witness(sa)])])).items[0]).toMatchObject({ counted: 0 })
    // The same platform message through another agent's session is that agent's own observation.
    const cited = await observe(b, [
      { kind: 'confirm', key: 'c', observationId, evidence: [witness(await session(b), message)] }
    ])
    expect(cited.items[0]).toMatchObject({ outcome: 'effective', counted: 1 })
    expect(await prisma.handbookEvidence.count()).toBe(2)
    expect(await prisma.handbookObservation.count()).toBe(1)

    // A promoted observation sent again answers with the fact and writes no second line.
    const after = await observe(a, batch)
    expect(after.items[0]).toMatchObject({ outcome: 'effective', observationId, counted: 0 })
    expect((await topic())!.currentRevision).toBe(1)
  })

  it('lets a person\u2019s later statement in a conversation already observed take over its one piece, and take effect', async () => {
    const a = await agent()
    const thread = { channel: 'C-release-train', thread: 'thread-said' }
    const seen = await observe(a, [tuesday([observed(await session(a, thread))])])
    expect(seen.items[0]).toMatchObject({ outcome: 'pending', counted: 1 })
    const message = ref()
    const sessionId = await session(a, thread)
    const said = await observe(a, [tuesday([])], {
      sessionId,
      starter: 'person',
      place: 'members',
      messageRef: message
    })
    expect(said.items[0]).toMatchObject({
      outcome: 'effective',
      observationId: seen.items[0]!.observationId,
      counted: 0
    })
    expect((await facts()).map((fact) => fact.text)).toEqual([TUESDAY])
    const pieces = await prisma.handbookEvidence.findMany()
    expect(pieces.map((piece) => [piece.class, piece.sessionId, piece.messageRef])).toEqual([
      ['stated', sessionId, message]
    ])
    // Nothing weaker takes the row back.
    await observe(a, [tuesday([observed(await session(a, thread))])])
    expect((await prisma.handbookEvidence.findMany()).map((piece) => piece.class)).toEqual(['stated'])
  })

  it('counts a hook\u2019s or a code host\u2019s session as observed, and nothing for a Dream\u2019s, another agent\u2019s or an unknown one', async () => {
    const a = await agent()
    const b = await agent()
    const bad = [
      await session(a, { platform: 'dream', channel: 'handbook', triggeredBy: 'schedule' }),
      await session(b),
      'session-nobody-holds'
    ]
    const refusedAll = await observe(a, [tuesday(bad.map((sessionId) => observed(sessionId)))])
    expect(refusedAll.items[0]).toEqual({ key: 'a', outcome: 'refused', reason: 'unknown_session', counted: 0 })
    const hook = await session(a, { platform: 'hook', hookKind: 'webhook' })
    const codeHost = await session(a, { platform: 'hook', hookKind: 'gitlab' })
    // A message is evidence only in a conversation.
    const messages = await observe(a, [tuesday([witness(hook), witness(codeHost)])])
    expect(messages.items[0]).toMatchObject({ outcome: 'refused', reason: 'unknown_session' })
    expect(await prisma.handbookObservation.count()).toBe(0)

    // Two runs, each a conversation of its own, are two observations.
    const mined = await observe(a, [
      tuesday([...bad.map((sessionId) => observed(sessionId)), observed(hook), observed(codeHost)])
    ])
    expect(mined.items[0]).toMatchObject({ outcome: 'effective', counted: 2 })
  })

  it('holds one observation and one line when two agents submit the same sentence at once', async () => {
    const a = await agent()
    const b = await agent()
    const [sa, sb] = [await session(a), await session(b)]
    const [ra, rb] = await Promise.all([observe(a, [tuesday([witness(sa)])]), observe(b, [tuesday([witness(sb)])])])
    const outcomesOf = [ra.items[0]!.outcome, rb.items[0]!.outcome].sort()
    expect(outcomesOf).toEqual(['effective', 'pending'])
    expect(await prisma.handbookObservation.count()).toBe(1)
    expect(await prisma.organizationKnowledge.count({ where: { kind: 'topic' } })).toBe(1)
    expect((await facts()).map((fact) => fact.text)).toEqual([TUESDAY])
  })

  it('appends every sentence stated at once on a new topic to one page', async () => {
    const a = await agent()
    const sentences = Array.from({ length: 6 }, (_, i) => `Release step ${i + 1} is checked by its owner`)
    const replies = await Promise.all(sentences.map((text) => state(a, text)))
    expect(replies.map((reply) => reply.outcome)).toEqual(Array(6).fill('effective'))
    const page = (await topic())!
    expect(page.currentRevision).toBe(6)
    expect((await facts()).map((fact) => fact.text).sort()).toEqual([...sentences].sort())
    expect(new Set(replies.map((reply) => reply.factId)).size).toBe(6)
  })
})

describe('promotion is one transaction (§6.4)', () => {
  it('leaves no page, fact, observation or evidence behind when the fact index fails', async () => {
    const a = await agent()
    await prisma.$executeRawUnsafe(`
      CREATE FUNCTION "test_handbook_location_fails"() RETURNS trigger AS $$
      BEGIN RAISE EXCEPTION 'the index is down'; END $$ LANGUAGE plpgsql`)
    await prisma.$executeRawUnsafe(`
      CREATE TRIGGER "test_handbook_location_fails" BEFORE INSERT ON "handbook_fact_location"
        FOR EACH ROW EXECUTE FUNCTION "test_handbook_location_fails"()`)
    try {
      await expect(state(a, TUESDAY)).rejects.toThrow()
    } finally {
      await prisma.$executeRawUnsafe(`DROP TRIGGER "test_handbook_location_fails" ON "handbook_fact_location"`)
      await prisma.$executeRawUnsafe(`DROP FUNCTION "test_handbook_location_fails"()`)
    }
    expect(await prisma.organizationKnowledge.count({ where: { kind: 'topic' } })).toBe(0)
    expect(await prisma.organizationKnowledgeRevision.count({ where: { source: 'promotion' } })).toBe(0)
    expect(await prisma.handbookFact.count({ where: { takesEvidence: true } })).toBe(0)
    expect(await prisma.handbookObservation.count()).toBe(0)
    expect(await prisma.handbookEvidence.count()).toBe(0)
    // The same statement goes through once the index answers.
    expect(await state(a, TUESDAY)).toMatchObject({ outcome: 'effective' })
  })

  it('keeps a fact\u2019s id, evidence and a person\u2019s protection when the locations are rebuilt after an automatic append (§7)', async () => {
    const a = await agent()
    const page = await pages.putTopicPage(
      DEF_ORG,
      { slug: 'releases', title: 'Releases', content: `# Releases\n\n- ${WEDNESDAY} (${SOURCE}, 2026-12-01)\n` },
      { source: 'manual', createdByUserId: DEFAULT_OWNER_ID },
      NOW
    )
    const stated = await state(a, TUESDAY)
    const before = await facts()
    expect(before.map((fact) => [fact.text, fact.protectedBy])).toEqual([
      [WEDNESDAY, DEFAULT_OWNER_ID],
      [TUESDAY, null]
    ])
    await pages.rebuild(DEF_ORG, page!.id, NOW)
    const after = await facts()
    expect(after.map((fact) => [fact.id, fact.protectedBy, fact.line])).toEqual(
      before.map((fact) => [fact.id, fact.protectedBy, fact.line])
    )
    expect(await prisma.handbookEvidence.count({ where: { factId: stated.factId! } })).toBe(1)
  })
})

describe('correction (§6.5)', () => {
  it('marks a fact disputed on one witness, retires it on two from different conversations, and counts each replacement on its own', async () => {
    const a = await agent()
    const b = await agent()
    const c = await agent()
    const stated = await state(a, TUESDAY)
    const factId = stated.factId!

    const first = await observe(b, [
      {
        kind: 'contradict',
        key: 'w',
        factId,
        evidence: [witness(await session(b))],
        correction: { text: WEDNESDAY, source: SOURCE, date: '2026-12-18' }
      }
    ])
    expect(first.items[0]).toMatchObject({
      outcome: 'pending',
      reason: 'needs_evidence',
      target: { factId, status: 'disputed' },
      counted: 1
    })
    expect((await topic())!.content).toContain(`- ${TUESDAY} (${SOURCE}, 2026-12-10) (disputed)`)
    expect((await facts())[0]).toMatchObject({ id: factId, status: 'disputed' })
    // A marker change keeps the fact's id, and its statement's evidence still points at it.
    expect(await prisma.handbookEvidence.count({ where: { factId, side: 'for', class: 'stated' } })).toBe(1)

    const second = await observe(c, [
      {
        kind: 'contradict',
        key: 't',
        factId,
        evidence: [witness(await session(c))],
        correction: { text: THURSDAY, source: SOURCE, date: '2026-12-19' }
      }
    ])
    expect(second.items[0]).toMatchObject({
      outcome: 'pending',
      reason: 'needs_evidence',
      target: { factId, status: 'retired' }
    })
    // Tuesday is gone from the page, and each replacement waits with its own one witness.
    const page = (await topic())!
    expect(page.content).toBe('# Releases\n\n')
    expect(page.source).toBe('promotion')
    const retired = await prisma.handbookFact.findUniqueOrThrow({ where: { id: factId } })
    expect(retired).toMatchObject({ status: 'retired', retiredBy: 'evidence' })
    const waiting = await prisma.handbookObservation.findMany({
      where: { status: 'pending' },
      include: { evidence: true },
      orderBy: { createdAt: 'asc' }
    })
    expect(waiting.map((row) => [row.text, row.replaces, row.evidence.length]).sort()).toEqual(
      [
        [WEDNESDAY, factId, 1],
        [THURSDAY, factId, 1]
      ].sort()
    )
    // The evidence against is spent, and the observation the fact came from is refuted.
    expect(await prisma.handbookEvidence.count({ where: { factId, side: 'against', settledAt: null } })).toBe(0)
    expect(await prisma.handbookObservation.findUniqueOrThrow({ where: { id: stated.observationId! } })).toMatchObject({
      status: 'refuted',
      factId
    })
    // A fact that is retired takes no more evidence.
    const late = await observe(b, [{ kind: 'contradict', key: 'x', factId, evidence: [witness(await session(b))] }])
    expect(late.items[0]).toMatchObject({ outcome: 'refused', reason: 'gone' })
  })

  it('counts a private share against a fact but marks nothing on it alone', async () => {
    const a = await agent()
    const b = await agent()
    const factId = (await state(a, TUESDAY)).factId!
    const dm = await session(b, { platform: 'webchat', visibility: 'private' })
    const shared = await observe(b, [tuesday([], { text: WEDNESDAY, replaces: factId })], {
      sessionId: dm,
      starter: 'person',
      place: 'private',
      messageRef: ref()
    })
    expect(shared.items[0]).toMatchObject({ outcome: 'pending', target: { factId, status: 'active' } })
    expect((await facts())[0]).toMatchObject({ status: 'active' })
    expect(await prisma.handbookEvidence.count({ where: { side: 'against' } })).toBe(1)
    // The same agent's conversation adds nothing on a second count.
    const dream = await observe(b, [{ kind: 'contradict', key: 'p', factId, evidence: [share(dm)] }])
    expect(dream.items[0]).toMatchObject({ outcome: 'recorded', target: { factId, status: 'active' }, counted: 0 })

    // A second conversation makes two observations, and the line no person protects is retired.
    const thread = { thread: 'thread-9' }
    const twice = await observe(b, [
      {
        kind: 'contradict',
        key: 'c',
        factId,
        evidence: [observed(await session(b, thread)), observed(await session(b, thread))]
      }
    ])
    expect(twice.items[0]).toMatchObject({ outcome: 'recorded', target: { factId, status: 'retired' }, counted: 1 })
  })

  it('replaces an unprotected line at once when a person states the correction in a members-only public channel', async () => {
    const a = await agent()
    const factId = (await state(a, TUESDAY)).factId!
    const corrected = await state(a, WEDNESDAY, { replaces: factId })
    expect(corrected).toMatchObject({ outcome: 'effective', target: { factId, status: 'retired' } })
    expect((await topic())!.content).toBe(`# Releases\n\n- ${WEDNESDAY} (${SOURCE}, 2026-12-10)\n`)
    expect((await facts()).map((fact) => [fact.text, fact.status])).toEqual([[WEDNESDAY, 'active']])
  })

  it('retires a line when a person states the correction in a conversation where it was only observed against', async () => {
    const a = await agent()
    const b = await agent()
    const factId = (await state(b, TUESDAY)).factId!
    const thread = { channel: 'C-release-train', thread: 'thread-corrected' }
    const seen = await observe(a, [
      {
        kind: 'contradict',
        key: 'w',
        factId,
        evidence: [observed(await session(a, thread))],
        correction: { text: WEDNESDAY, source: SOURCE, date: '2026-12-10' }
      }
    ])
    expect(seen.items[0]).toMatchObject({ outcome: 'pending', target: { factId, status: 'disputed' } })
    const sessionId = await session(a, thread)
    const said = await observe(a, [tuesday([], { text: WEDNESDAY, replaces: factId })], {
      sessionId,
      starter: 'person',
      place: 'members',
      messageRef: ref()
    })
    expect(said.items[0]).toMatchObject({ outcome: 'effective', target: { factId, status: 'retired' } })
    expect((await facts()).map((fact) => [fact.text, fact.status])).toEqual([[WEDNESDAY, 'active']])
    const against = await prisma.handbookEvidence.findMany({ where: { factId, side: 'against' } })
    expect(against.map((piece) => [piece.class, piece.sessionId])).toEqual([['stated', sessionId]])
  })

  it('never retires a line a person made theirs: evidence marks it, and a stated correction stands beside it', async () => {
    const a = await agent()
    const b = await agent()
    await pages.putTopicPage(
      DEF_ORG,
      { slug: 'releases', title: 'Releases', content: `# Releases\n\n- ${TUESDAY} (${SOURCE}, 2026-12-10)\n` },
      { source: 'manual', createdByUserId: DEFAULT_OWNER_ID },
      NOW
    )
    const theirs = (await facts())[0]!
    expect(theirs.protectedBy).toBe(DEFAULT_OWNER_ID)
    for (const who of [a, b, a]) {
      const reply = await observe(who, [
        { kind: 'contradict', key: 'c', factId: theirs.id, evidence: [witness(await session(who))] }
      ])
      expect(reply.items[0]).toMatchObject({ outcome: 'recorded', target: { factId: theirs.id, status: 'disputed' } })
    }
    expect((await facts())[0]).toMatchObject({ id: theirs.id, status: 'disputed', protectedBy: DEFAULT_OWNER_ID })

    const corrected = await state(a, WEDNESDAY, { replaces: theirs.id })
    expect(corrected).toMatchObject({ outcome: 'effective', target: { factId: theirs.id, status: 'disputed' } })
    expect((await facts()).map((fact) => [fact.text, fact.status, fact.protectedBy])).toEqual([
      [TUESDAY, 'disputed', DEFAULT_OWNER_ID],
      [WEDNESDAY, 'active', null]
    ])
  })

  it('does not add back a fact a person retired: the matching observation waits', async () => {
    const a = await agent()
    const factId = (await state(a, TUESDAY)).factId!
    await pages.putTopicPage(
      DEF_ORG,
      { slug: 'releases', title: 'Releases', content: '# Releases\n' },
      { source: 'manual', createdByUserId: DEFAULT_OWNER_ID },
      NOW
    )
    expect(await prisma.handbookFact.findUniqueOrThrow({ where: { id: factId } })).toMatchObject({
      status: 'retired',
      retiredBy: `user:${DEFAULT_OWNER_ID}`
    })
    const again = await state(a, TUESDAY)
    expect(again).toMatchObject({ outcome: 'pending', reason: 'needs_person' })
    expect((await topic())!.currentRevision).toBe(2)
    expect(await facts()).toEqual([])
  })

  it('takes no evidence on a core entry', async () => {
    const a = await agent()
    const about = await prisma.organizationKnowledge.create({
      data: {
        orgId: DEFAULT_ORG_ID,
        title: 'About',
        kind: 'organization',
        revisions: {
          create: { revision: 1, content: '# About\n', digest: `sha256:${'0'.repeat(64)}`, source: 'manual' }
        }
      }
    })
    const core = await prisma.handbookFact.create({
      data: {
        pageId: about.id,
        key: 'k',
        text: 'Example builds release tooling',
        source: 'self',
        date: new Date('2026-10-01T00:00:00Z'),
        takesEvidence: false
      }
    })
    const evidence = [witness(await session(a))]
    for (const item of [
      { kind: 'contradict', key: 'x', factId: core.id, evidence },
      { kind: 'confirm', key: 'y', factId: core.id, evidence }
    ]) {
      const reply = await observe(a, [item])
      expect(reply.items[0]).toEqual({ key: item.key, outcome: 'refused', reason: 'core_entry', counted: 0 })
    }
    expect(await prisma.handbookEvidence.count()).toBe(0)
  })

  it('records a witness that confirms a fact, and lets no confirmation lift a dispute', async () => {
    const a = await agent()
    const b = await agent()
    const factId = (await state(a, TUESDAY)).factId!
    await observe(b, [{ kind: 'contradict', key: 'c', factId, evidence: [witness(await session(b))] }])
    const later = new Date(NOW.getTime() + 60_000)
    const confirmed = await observe(
      a,
      [{ kind: 'confirm', key: 'k', factId, evidence: [witness(await session(a))] }],
      undefined,
      later
    )
    expect(confirmed.items[0]).toMatchObject({
      outcome: 'recorded',
      target: { factId, status: 'disputed' },
      counted: 1
    })
    expect(await prisma.handbookFact.findUniqueOrThrow({ where: { id: factId } })).toMatchObject({
      status: 'disputed',
      lastConfirmedAt: later
    })
  })
})

describe('the limits (§6.4)', () => {
  it('accepts nothing and promotes nothing while learning is off, and says so', async () => {
    const a = await agent()
    const pending = await observe(a, [tuesday([witness(await session(a))])])
    await pool.setLearning(DEF_ORG, false, DEFAULT_OWNER_ID, NOW)
    const off = await observe(a, [tuesday([witness(await session(a))])])
    expect(off).toEqual({
      learning: false,
      items: [{ key: 'a', outcome: 'refused', reason: 'learning_off', counted: 0 }]
    })
    expect(await prisma.handbookEvidence.count()).toBe(1)
    expect(await writes.served(DEF_ORG, reader(a), HandbookPoolReq.parse({ agentId: a }), NOW)).toEqual({
      learning: false,
      observations: []
    })
    // The sweep promotes nothing either, though the evidence would now meet the rule.
    await prisma.handbookEvidence.create({
      data: {
        orgId: DEFAULT_ORG_ID,
        observationId: pending.items[0]!.observationId!,
        side: 'for',
        class: 'witness',
        agentId: a,
        sessionId: 's',
        messageRef: ref(),
        conversation: 'c1:other'
      }
    })
    expect(await pool.reconsiderDue(NOW)).toEqual({ considered: 0, promoted: 0 })
    expect(await topic()).toBeNull()
    // Turned on again, what waited takes effect on the next sweep.
    await pool.setLearning(DEF_ORG, true, DEFAULT_OWNER_ID, NOW)
    expect(await pool.reconsiderDue(NOW)).toEqual({ considered: 1, promoted: 1 })
    expect((await facts()).map((fact) => fact.text)).toEqual([TUESDAY])
  })

  it('makes at most fifty facts a day from one agent\u2019s observations, and the rest when the day has passed', async () => {
    const a = await agent()
    const b = await agent()
    await prisma.handbookObservation.createMany({
      data: Array.from({ length: HANDBOOK_DAILY_FACT_LIMIT }, (_, i) => ({
        orgId: DEFAULT_ORG_ID,
        sourceAgentId: a,
        text: `Fact ${i}`,
        key: `key-${i}`,
        topic: 'other',
        source: SOURCE,
        date: new Date('2026-12-10T00:00:00Z'),
        status: 'effective' as const,
        origin: 'stated' as const,
        expiresAt: NOW,
        effectiveAt: new Date(NOW.getTime() - 60 * 60 * 1000)
      }))
    })
    expect(await state(a, TUESDAY)).toMatchObject({ outcome: 'pending', reason: 'daily_limit', counted: 1 })
    expect(await topic()).toBeNull()
    // The limit is the agent's own: another agent's statement goes through.
    expect(await state(b, WEDNESDAY)).toMatchObject({ outcome: 'effective' })

    const clock = new FakeClock(NOW.getTime() + 60 * 1000)
    const sweeper = new HandbookPoolSweeper(pool, clock)
    await sweeper.tick()
    expect((await facts()).map((fact) => fact.text)).toEqual([WEDNESDAY])
    clock.advance(24 * 60 * 60 * 1000)
    await sweeper.tick()
    sweeper.stop()
    expect((await facts()).map((fact) => fact.text).sort()).toEqual([WEDNESDAY, TUESDAY].sort())
  })

  it('writes no line a page has no room for: the observation waits until the page is tidied', async () => {
    const a = await agent()
    const filler = Array.from({ length: 136 }, (_, i) => `- Step ${i} ${'x'.repeat(80)} (${SOURCE}, 2026-12-01)`)
    const full = `# Releases\n\n${filler.join('\n')}\n`
    expect(Buffer.byteLength(full)).toBeGreaterThan(TOPIC_PAGE_MAX_BYTES - 60)
    expect(Buffer.byteLength(full)).toBeLessThanOrEqual(TOPIC_PAGE_MAX_BYTES)
    await pages.putTopicPage(
      DEF_ORG,
      { slug: 'releases', title: 'Releases', content: full },
      { source: 'promotion' },
      NOW
    )
    const held = await state(a, TUESDAY)
    expect(held).toMatchObject({ outcome: 'pending', reason: 'topic_full', counted: 1 })
    expect((await topic())!.currentRevision).toBe(1)

    // Once a person makes room, the next sweep writes it.
    await pages.putTopicPage(
      DEF_ORG,
      { slug: 'releases', title: 'Releases', content: `# Releases\n\n${filler.slice(0, 10).join('\n')}\n` },
      { source: 'manual', createdByUserId: DEFAULT_OWNER_ID },
      NOW
    )
    expect(await pool.reconsiderDue(NOW)).toEqual({ considered: 1, promoted: 1 })
    expect((await facts()).map((fact) => fact.text)).toContain(TUESDAY)
    expect((await outcomes(a, {}, 1)).items).toEqual([
      { observationId: held.observationId, factId: expect.any(String), topic: 'releases', status: 'effective' }
    ])
  })

  it('deletes an observation that has not taken effect in thirty days, text and evidence included', async () => {
    const a = await agent()
    const reply = await observe(a, [tuesday([witness(await session(a))])])
    const id = reply.items[0]!.observationId!
    const day29 = new Date(NOW.getTime() + 29 * 24 * 60 * 60 * 1000)
    expect(await pool.expireDue(day29)).toBe(0)
    const day30 = new Date(NOW.getTime() + 30 * 24 * 60 * 60 * 1000)
    expect(await pool.expireDue(day30)).toBe(1)
    expect(await prisma.handbookObservation.findUniqueOrThrow({ where: { id } })).toMatchObject({
      status: 'expired',
      text: '',
      key: '',
      source: '',
      topicDescription: null
    })
    expect(await prisma.handbookEvidence.count()).toBe(0)
    expect((await outcomes(a, {}, 1)).items).toEqual([
      { observationId: id, factId: null, topic: 'releases', status: 'expired' }
    ])
    // The same sentence can be observed again as a new observation.
    const again = await observe(a, [tuesday([witness(await session(a))])], undefined, day30)
    expect(again.items[0]!.observationId).not.toBe(id)
  })

  it('takes a sentence only in a shape the fact line carries, and bounds what one agent may leave waiting', async () => {
    const a = await agent()
    const evidence = [witness(await session(a))]
    // A date that is no day cannot stand on a fact line.
    const shaped = await observe(a, [tuesday(evidence, { date: '2026-02-30' })])
    expect(shaped.items[0]).toMatchObject({ outcome: 'refused', reason: 'bad_shape' })
    const unnamed = await observe(a, [tuesday(evidence, { topic: 'release notes' })])
    expect(unnamed.items[0]).toMatchObject({ outcome: 'refused', reason: 'bad_shape' })
    const { topicDescription: _none, ...bare } = tuesday(evidence)
    expect((await observe(a, [bare])).items[0]).toMatchObject({
      outcome: 'refused',
      reason: 'topic_description_required'
    })
    await prisma.handbookObservation.createMany({
      data: Array.from({ length: HANDBOOK_POOL_MAX_PENDING_PER_AGENT }, (_, i) => ({
        orgId: DEFAULT_ORG_ID,
        sourceAgentId: a,
        text: `Waiting ${i}`,
        key: `key-${i}`,
        topic: 'other',
        source: SOURCE,
        date: new Date('2026-12-10T00:00:00Z'),
        origin: 'dream' as const,
        expiresAt: new Date(NOW.getTime() + 1000)
      }))
    })
    expect((await observe(a, [tuesday(evidence)])).items[0]).toMatchObject({ outcome: 'refused', reason: 'pool_full' })
    // Rows past their expiry that the sweep has not reached hold no place.
    const later = new Date(NOW.getTime() + 2000)
    expect((await observe(a, [tuesday(evidence)], undefined, later)).items[0]).toMatchObject({ outcome: 'pending' })
  })
})

describe('who is served a pool entry (§8)', () => {
  it('serves an agent its own entries, and another\u2019s only once a witness stands behind it', async () => {
    const a = await agent()
    const b = await agent()
    const dm = await session(a, { platform: 'webchat', visibility: 'private' })
    await observe(a, [tuesday([])], { sessionId: dm, starter: 'person', place: 'private', messageRef: ref() })
    await observe(a, [tuesday([], { text: THURSDAY })], {
      sessionId: await session(a, { triggeredBy: 'cron:1' }),
      starter: 'schedule-person',
      place: 'none'
    })
    await observe(a, [tuesday([witness(await session(a))], { text: WEDNESDAY })])

    const own = await served(a)
    expect(own.map((entry) => [entry.text, entry.own, entry.origin, entry.witnesses, entry.newTopic]).sort()).toEqual(
      [
        [TUESDAY, true, 'private-share', 0, true],
        [THURSDAY, true, 'lead', 0, true],
        [WEDNESDAY, true, 'dream', 1, true]
      ].sort()
    )
    // Another agent's private share or lead is served to nobody but that agent.
    const others = await served(b)
    expect(others.map((entry) => [entry.text, entry.own, entry.witnesses])).toEqual([[WEDNESDAY, false, 1]])
    expect(Object.keys(others[0]!).sort()).toEqual(
      [
        'createdAt',
        'date',
        'expiresAt',
        'id',
        'newTopic',
        'origin',
        'own',
        'replaces',
        'source',
        'text',
        'topic',
        'topicDescription',
        'witnesses'
      ].sort()
    )
    // And it cannot be confirmed by an agent it is not served to.
    const hidden = own.find((entry) => entry.origin === 'private-share')!.id
    const guess = await observe(b, [
      { kind: 'confirm', key: 'g', observationId: hidden, evidence: [witness(await session(b))] }
    ])
    expect(guess.items[0]).toEqual({ key: 'g', outcome: 'refused', reason: 'not_found', counted: 0 })
    expect(await served(b, { topics: ['on-call'] })).toEqual([])
    expect((await served(b, { query: 'wednesdays' })).map((entry) => entry.text)).toEqual([WEDNESDAY])
    expect(await served(b, { query: 'tuesdays' })).toEqual([])
  })

  it('serves a topic only to an agent that reads it, and a new topic only to one whose scope is all', async () => {
    const a = await agent()
    await pages.putTopicPage(
      DEF_ORG,
      { slug: 'on-call', title: 'On call', content: '# On call\n' },
      { source: 'manual', createdByUserId: DEFAULT_OWNER_ID },
      NOW
    )
    const onCall = (await pages.getTopic(DEF_ORG, { slug: 'on-call' }))!
    const narrowed = await agent({ knowledgeScope: 'selected', knowledgeEntryIds: [onCall.id] })
    const elsewhere = await agent({ knowledgeScope: 'selected', knowledgeEntryIds: [] })
    await observe(a, [tuesday([witness(await session(a))])])
    await observe(a, [
      tuesday([witness(await session(a))], { key: 'p', text: 'The primary is paged first', topic: 'on-call' })
    ])

    expect((await served(a)).map((entry) => [entry.topic, entry.newTopic]).sort()).toEqual([
      ['on-call', false],
      ['releases', true]
    ])
    // An agent narrowed to chosen entries is served nothing for a topic it does not read, and no new topic.
    expect((await served(narrowed)).map((entry) => entry.topic)).toEqual(['on-call'])
    expect(await served(elsewhere)).toEqual([])
    // Nor may it start a topic, or write to one it does not read.
    const evidence = [witness(await session(elsewhere))]
    expect((await observe(elsewhere, [tuesday(evidence, { text: WEDNESDAY })])).items[0]).toMatchObject({
      outcome: 'refused',
      reason: 'topic_not_readable'
    })
    expect(
      (await observe(elsewhere, [tuesday(evidence, { text: 'The secondary is paged next', topic: 'on-call' })]))
        .items[0]
    ).toMatchObject({ outcome: 'refused', reason: 'topic_not_readable' })

    // A page for chosen readers serves its pool entries to those readers only.
    await prisma.organizationKnowledge.update({
      where: { id: onCall.id },
      data: { visibility: 'selected', readers: [narrowed] }
    })
    expect((await served(a)).map((entry) => entry.topic)).toEqual(['releases'])
    expect((await served(narrowed)).map((entry) => entry.topic)).toEqual(['on-call'])
  })
})

describe('state read under the topic\u2019s lock (review of the pool)', () => {
  it('serves nothing waiting on an archived topic, to its former readers or to anyone else', async () => {
    const insider = await agent()
    const outsider = await agent()
    await pages.putTopicPage(
      DEF_ORG,
      {
        slug: 'on-call',
        title: 'On call',
        content: '# On call\n',
        visibility: { visibility: 'selected', readers: [insider] }
      },
      { source: 'manual', createdByUserId: DEFAULT_OWNER_ID },
      NOW
    )
    const waiting = await observe(insider, [
      tuesday([witness(await session(insider))], { text: 'The primary is paged first', topic: 'on-call' })
    ])
    expect(waiting.items[0]).toMatchObject({ outcome: 'pending' })
    expect((await served(insider)).map((entry) => entry.topic)).toEqual(['on-call'])
    expect(await served(outsider)).toEqual([])

    // Archived, the page is no new topic: its sentences stay with nobody.
    await prisma.organizationKnowledge.updateMany({ where: { slug: 'on-call' }, data: { archivedAt: NOW } })
    expect(await served(outsider)).toEqual([])
    expect(await served(outsider, { topics: ['on-call'] })).toEqual([])
    expect(await served(outsider, { query: 'primary' })).toEqual([])
    expect(await served(insider)).toEqual([])
  })

  it('refuses a confirmation by an observation id the agent kept, once it no longer reads the fact\u2019s page', async () => {
    const a = await agent()
    const b = await agent()
    const first = await observe(a, [tuesday([witness(await session(a))])])
    const observationId = first.items[0]!.observationId!
    expect((await served(b)).map((entry) => entry.id)).toEqual([observationId])
    const promoted = await observe(b, [
      { kind: 'confirm', key: 'c', observationId, evidence: [witness(await session(b))] }
    ])
    const factId = promoted.items[0]!.factId!
    const before = await prisma.handbookFact.findUniqueOrThrow({ where: { id: factId } })

    // The page is given to chosen readers, and `b` is not one of them.
    await prisma.organizationKnowledge.updateMany({
      where: { slug: 'releases' },
      data: { visibility: 'selected', readers: [a] }
    })
    const later = new Date(NOW.getTime() + 60_000)
    const kept = { kind: 'confirm', key: 'k', observationId, evidence: [witness(await session(b))] }
    expect((await observe(b, [kept], undefined, later)).items[0]).toEqual({
      key: 'k',
      outcome: 'refused',
      reason: 'not_found',
      counted: 0
    })
    // The same holds for an agent narrowed to chosen entries that do not include the page.
    await prisma.organizationKnowledge.updateMany({
      where: { slug: 'releases' },
      data: { visibility: 'all', readers: [] }
    })
    await prisma.agent.update({ where: { id: b }, data: { knowledgeScope: 'selected', knowledgeEntryIds: [] } })
    expect((await observe(b, [kept], undefined, later)).items[0]).toMatchObject({
      outcome: 'refused',
      reason: 'not_found'
    })
    expect(await prisma.handbookEvidence.count({ where: { factId } })).toBe(2)
    expect((await prisma.handbookFact.findUniqueOrThrow({ where: { id: factId } })).lastConfirmedAt).toEqual(
      before.lastConfirmedAt
    )
    // An agent that still reads the page confirms through the id as before.
    expect(
      (await observe(a, [{ ...kept, evidence: [witness(await session(a))] }], undefined, later)).items[0]
    ).toMatchObject({ outcome: 'effective', observationId, factId, counted: 1 })
  })

  it('promotes nothing on evidence past its expiry that the sweep has not reached yet', async () => {
    const a = await agent()
    const b = await agent()
    const first = await observe(a, [tuesday([witness(await session(a))])])
    const stale = first.items[0]!.observationId!
    const day31 = new Date(NOW.getTime() + 31 * 24 * 60 * 60 * 1000)

    // The same sentence from a second conversation starts again from one witness.
    const again = await observe(b, [tuesday([witness(await session(b))])], undefined, day31)
    expect(again.items[0]).toMatchObject({ outcome: 'pending', reason: 'needs_evidence', counted: 1 })
    expect(again.items[0]!.observationId).not.toBe(stale)
    expect(await topic()).toBeNull()
    expect(await prisma.handbookObservation.findUniqueOrThrow({ where: { id: stale } })).toMatchObject({
      status: 'expired',
      text: '',
      key: '',
      source: ''
    })
    expect(await prisma.handbookEvidence.count()).toBe(1)
    expect((await outcomes(a, {}, 1)).items).toEqual([
      { observationId: stale, factId: null, topic: 'releases', status: 'expired' }
    ])
    // The sweep finds nothing left to do, and the fresh observation is still served.
    expect(await pool.expireDue(day31)).toBe(0)
    expect(
      (await writes.served(DEF_ORG, reader(a), HandbookPoolReq.parse({ agentId: a }), day31)).observations
    ).toHaveLength(1)
  })

  it('refuses a confirmation of an observation id past its expiry, and deletes what it held', async () => {
    const a = await agent()
    const b = await agent()
    const first = await observe(a, [tuesday([witness(await session(a))])])
    const stale = first.items[0]!.observationId!
    const day31 = new Date(NOW.getTime() + 31 * 24 * 60 * 60 * 1000)
    const kept = await observe(
      b,
      [{ kind: 'confirm', key: 'c', observationId: stale, evidence: [witness(await session(b))] }],
      undefined,
      day31
    )
    expect(kept.items[0]).toEqual({ key: 'c', outcome: 'refused', reason: 'gone', counted: 0 })
    expect(await topic()).toBeNull()
    expect(await prisma.handbookObservation.findUniqueOrThrow({ where: { id: stale } })).toMatchObject({
      status: 'expired',
      text: ''
    })
    expect(await prisma.handbookEvidence.count()).toBe(0)
    // The sweep does not promote it either, whatever order it runs in.
    expect(await pool.reconsiderDue(day31)).toEqual({ considered: 0, promoted: 0 })
  })
})

describe('outcomes (§8)', () => {
  it('reports a promotion through another agent\u2019s witness, then a correction and a retirement, to an agent that was away', async () => {
    const a = await agent()
    const b = await agent()
    const c = await agent()
    const first = await observe(a, [tuesday([witness(await session(a))])])
    const observationId = first.items[0]!.observationId!
    const start = await outcomes(a, {}, 1)
    expect(start.items).toEqual([{ observationId, factId: null, topic: 'releases', status: 'pending' }])
    expect(start.more).toBe(false)
    // Nothing new: the same cursor comes back.
    expect(await outcomes(a, { cursor: start.cursor })).toEqual({ items: [], cursor: start.cursor, more: false })

    // While `a` is offline another agent's witness promotes it, a third disputes it, and two retire it.
    const promoted = await observe(b, [
      { kind: 'confirm', key: 'c', observationId, evidence: [witness(await session(b))] }
    ])
    const factId = promoted.items[0]!.factId!
    await observe(c, [{ kind: 'contradict', key: 'x', factId, evidence: [witness(await session(c))] }])
    expect((await outcomes(a, { cursor: start.cursor }, 1)).items).toEqual([
      { observationId, factId, topic: 'releases', status: 'disputed' }
    ])
    await observe(b, [{ kind: 'contradict', key: 'y', factId, evidence: [witness(await session(b))] }])

    const back = await outcomes(a, { cursor: start.cursor }, 1)
    expect(back.items).toEqual([{ observationId, factId, topic: 'releases', status: 'retired' }])
    // A retry with the cursor it held returns the same items, and never a sentence.
    expect(await outcomes(a, { cursor: start.cursor })).toEqual(back)
    expect(JSON.stringify(back)).not.toContain('Tuesdays')
    expect(await outcomes(a, { cursor: back.cursor })).toEqual({ items: [], cursor: back.cursor, more: false })
    // Outcomes are the agent's own: the others see none of it.
    expect((await outcomes(c)).items).toEqual([])
  })

  it('pages by cursor in the order of change, and follows a person\u2019s edit of the page', async () => {
    const a = await agent()
    const replies = []
    for (const text of [TUESDAY, WEDNESDAY, THURSDAY]) replies.push(await state(a, text))
    const ids = replies.map((reply) => reply.observationId!)
    await outcomes(a, {}, 3)
    const one = await outcomes(a, { limit: 2 })
    expect(one.items.map((item) => [item.observationId, item.status])).toEqual([
      [ids[0], 'effective'],
      [ids[1], 'effective']
    ])
    expect(one.more).toBe(true)
    const two = await outcomes(a, { cursor: one.cursor, limit: 2 })
    expect(two.items.map((item) => item.observationId)).toEqual([ids[2]])
    expect(two.more).toBe(false)

    // A person removes the first line in the console; the fact's change moves its observation to the feed's head.
    const page = (await topic())!
    await pages.putTopicPage(
      DEF_ORG,
      {
        slug: 'releases',
        title: 'Releases',
        content: page.content.replace(`- ${TUESDAY} (${SOURCE}, 2026-12-10)\n`, '')
      },
      { source: 'manual', createdByUserId: DEFAULT_OWNER_ID },
      NOW
    )
    expect((await outcomes(a, { cursor: two.cursor }, 1)).items).toEqual([
      { observationId: ids[0], factId: replies[0]!.factId, topic: 'releases', status: 'retired' }
    ])
    expect(
      await writes.outcomes(DEF_ORG, a, HandbookOutcomesReq.parse({ agentId: a, cursor: 'not-a-cursor' }))
    ).toBeNull()
  })
})

describe('tenant isolation', () => {
  it('finds no session, observation or fact of another organization', async () => {
    const a = await agent()
    const stated = await state(a, TUESDAY)
    const waiting = await observe(a, [tuesday([witness(await session(a))], { text: WEDNESDAY })])
    const other = OrgId(`org-${randomUUID()}`)
    await prisma.org.create({ data: { id: other, slug: `other-${randomUUID().slice(0, 8)}` } })
    const base = { agentId: a, reader: reader(a), now: NOW, evidence: [] }
    expect(await pool.sessions(other, [await session(a)])).toEqual([])
    expect(
      await pool.submit(other, { ...base, target: { kind: 'observation', id: waiting.items[0]!.observationId! } })
    ).toMatchObject({ outcome: 'refused', reason: 'not_found' })
    expect(await pool.submit(other, { ...base, target: { kind: 'fact', id: stated.factId! } })).toMatchObject({
      outcome: 'refused',
      reason: 'not_found'
    })
    expect(await pool.pending(other, { agentId: a, limit: 10, now: NOW })).toEqual([])
    expect(await pool.outcomes(other, { agentId: a, limit: 10 })).toEqual([])
  })
})
