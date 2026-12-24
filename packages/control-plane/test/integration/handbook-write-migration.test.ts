// The Handbook's write-side migrations (organization-handbook.md §6.4, §7): the learning switch as existing and new organizations get it, the observation and evidence tables, and the triggers that move outcomes.
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { prisma } from '../setup.db.js'
import { seedAgent, seedDaemon } from '../fixtures/seed.js'
import { DEFAULT_ORG_ID } from '../../prisma/seed.js'

const SWITCH = fileURLToPath(
  new URL('../../prisma/migrations/20270327000000_handbook_learning_switch/migration.sql', import.meta.url)
)
const DAEMON = 'd0d0d0d0-dddd-4ddd-8ddd-dddddddd7d01'
const DIGEST = `sha256:${'a'.repeat(64)}`
const DAY = new Date('2026-12-10T00:00:00Z')
const LATER = new Date('2027-01-19T00:00:00Z')

class Rollback extends Error {}

const columns = async (table: string) =>
  (
    await prisma.$queryRaw<{ column_name: string }[]>`
      SELECT column_name FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name = ${table} ORDER BY column_name`
  ).map((row) => row.column_name)

async function agent(): Promise<string> {
  if (!(await prisma.daemon.findUnique({ where: { id: DAEMON } }))) await seedDaemon(prisma, DAEMON)
  const id = randomUUID()
  await seedAgent(prisma, id, { daemonId: DAEMON })
  return id
}

async function fact(): Promise<string> {
  const page = await prisma.organizationKnowledge.create({
    data: {
      orgId: DEFAULT_ORG_ID,
      title: 'Releases',
      kind: 'topic',
      slug: `releases-${randomUUID().slice(0, 8)}`,
      revisions: { create: { revision: 1, content: '# Releases', digest: DIGEST, source: 'promotion' } }
    }
  })
  const row = await prisma.handbookFact.create({
    data: {
      pageId: page.id,
      key: randomUUID(),
      text: 'Production releases are cut on Tuesdays',
      source: '#release-train',
      date: DAY,
      takesEvidence: true
    }
  })
  return row.id
}

const observation = (sourceAgentId: string, over: { key?: string; factId?: string; status?: 'effective' } = {}) =>
  prisma.handbookObservation.create({
    data: {
      orgId: DEFAULT_ORG_ID,
      sourceAgentId,
      text: 'Production releases are cut on Tuesdays',
      key: over.key ?? 'key-1',
      topic: 'releases',
      source: '#release-train',
      date: DAY,
      origin: 'dream',
      expiresAt: LATER,
      ...(over.factId ? { factId: over.factId } : {}),
      ...(over.status ? { status: over.status } : {})
    }
  })

const changeTx = async (id: string) => (await prisma.handbookObservation.findUniqueOrThrow({ where: { id } })).changeTx

describe('the Handbook learning switch migration', () => {
  it('leaves every organization that exists off, and starts one created afterwards on', async () => {
    const sql = await readFile(SWITCH, 'utf8')
    const statements = sql
      .split('\n')
      .filter((line) => !line.startsWith('--'))
      .join('\n')
      .split(';')
      .map((statement) => statement.trim())
      .filter(Boolean)
    const existing = `org-${randomUUID()}`
    const created = `org-${randomUUID()}`
    const insert = (id: string) => `INSERT INTO "org" ("id", "slug", "updatedAt") VALUES ('${id}', '${id}', now())`
    let seen: { id: string; handbookLearning: boolean; handbookLearningChangedAt: Date | null }[] = []
    // The schema is put back as it was before the migration, and the whole of it is undone afterwards.
    await prisma
      .$transaction(async (tx) => {
        for (const column of ['handbookLearning', 'handbookLearningChangedAt', 'handbookLearningChangedByUserId'])
          await tx.$executeRawUnsafe(`ALTER TABLE "org" DROP COLUMN "${column}"`)
        await tx.$executeRawUnsafe(insert(existing))
        for (const statement of statements) await tx.$executeRawUnsafe(statement)
        // An older replica names no such column when it creates an organization.
        await tx.$executeRawUnsafe(insert(created))
        seen = await tx.$queryRawUnsafe(
          `SELECT "id", "handbookLearning", "handbookLearningChangedAt" FROM "org" ORDER BY "id"`
        )
        throw new Rollback()
      })
      .catch((err: unknown) => {
        if (!(err instanceof Rollback)) throw err
      })
    const learning = new Map(seen.map((row) => [row.id, row.handbookLearning]))
    expect(learning.get(existing)).toBe(false)
    expect(learning.get(DEFAULT_ORG_ID)).toBe(false)
    expect(learning.get(created)).toBe(true)
    expect(seen.every((row) => row.handbookLearningChangedAt === null)).toBe(true)
    expect(await prisma.org.count({ where: { id: { in: [existing, created] } } })).toBe(0)
  })

  it('starts an organization created through the client on, with nobody having turned it', async () => {
    const org = await prisma.org.create({ data: { slug: `new-${randomUUID().slice(0, 8)}` } })
    expect(org).toMatchObject({
      handbookLearning: true,
      handbookLearningChangedAt: null,
      handbookLearningChangedByUserId: null
    })
  })
})

describe('the Handbook observation and evidence tables', () => {
  it('carry the columns the data model names, and the import has no table yet', async () => {
    expect(await columns('handbook_observation')).toEqual(
      [
        'id',
        'orgId',
        'sourceAgentId',
        'text',
        'key',
        'topic',
        'topicDescription',
        'source',
        'date',
        'status',
        'origin',
        'factId',
        'replaces',
        'expiresAt',
        'createdAt',
        'effectiveAt',
        'consideredAt',
        'changeTx'
      ].sort()
    )
    expect(await columns('handbook_evidence')).toEqual(
      [
        'id',
        'orgId',
        'observationId',
        'factId',
        'side',
        'class',
        'agentId',
        'at',
        'sessionId',
        'messageRef',
        'conversation',
        'documentId',
        'revision',
        'settledAt'
      ].sort()
    )
    expect(await columns('handbook_import_item')).toEqual([])
  })

  it('hold one pending observation per organization, topic and sentence, and free the key once it is no longer pending', async () => {
    const a = await agent()
    const first = await observation(a)
    expect(first).toMatchObject({ status: 'pending', factId: null, replaces: null, effectiveAt: null })
    await expect(observation(a)).rejects.toThrow()
    await prisma.handbookObservation.update({ where: { id: first.id }, data: { status: 'expired' } })
    await observation(a)
  })

  it('hold one piece of evidence per target, side, agent and conversation, and none without a target', async () => {
    const a = await agent()
    const b = await agent()
    const pending = await observation(a)
    const factId = await fact()
    const piece = { orgId: DEFAULT_ORG_ID, side: 'for' as const, class: 'witness' as const, sessionId: 's-1' }
    const message = 'mr1_0000000000000000000001'
    const conversation = 'c1:one'
    await prisma.handbookEvidence.create({
      data: { ...piece, agentId: a, observationId: pending.id, messageRef: message, conversation }
    })
    // The same agent in the same conversation is one observation, whatever it cites.
    await expect(
      prisma.handbookEvidence.create({
        data: { ...piece, class: 'observed', agentId: a, observationId: pending.id, conversation }
      })
    ).rejects.toThrow()
    // The same message cited by another agent is that agent's own piece.
    await prisma.handbookEvidence.create({
      data: { ...piece, agentId: b, observationId: pending.id, messageRef: message, conversation }
    })
    await prisma.handbookEvidence.create({ data: { ...piece, agentId: b, factId, conversation } })
    await prisma.handbookEvidence.create({ data: { ...piece, agentId: b, factId, side: 'against', conversation } })
    await expect(
      prisma.handbookEvidence.create({ data: { ...piece, agentId: b, factId, conversation } })
    ).rejects.toThrow()
    await expect(prisma.handbookEvidence.create({ data: { ...piece, agentId: a, conversation } })).rejects.toThrow()
  })

  it('go with their agent, and an observation outlives its fact', async () => {
    const a = await agent()
    const factId = await fact()
    const effective = await observation(a, { factId, status: 'effective' })
    await prisma.handbookEvidence.create({
      data: { orgId: DEFAULT_ORG_ID, side: 'for', class: 'witness', agentId: a, observationId: effective.id, factId }
    })
    await prisma.handbookFact.delete({ where: { id: factId } })
    expect(await prisma.handbookObservation.findUniqueOrThrow({ where: { id: effective.id } })).toMatchObject({
      factId: null,
      status: 'effective'
    })
    expect(await prisma.handbookEvidence.count()).toBe(0)
    await prisma.agent.delete({ where: { id: a } })
    expect(await prisma.handbookObservation.count()).toBe(0)
  })
})

describe('the triggers that move an observation\u2019s outcome', () => {
  it('move it when any writer changes its fact\u2019s status or deletes the fact, and not otherwise', async () => {
    const a = await agent()
    const factId = await fact()
    const linked = await observation(a, { factId, status: 'effective' })
    const other = await observation(a, { key: 'key-2' })
    const start = await changeTx(linked.id)
    const untouched = await changeTx(other.id)

    // A change that is not the status moves nothing.
    await prisma.handbookFact.update({ where: { id: factId }, data: { lastConfirmedAt: LATER } })
    expect(await changeTx(linked.id)).toBe(start)
    // An older replica that knows no observation table changes the status with a plain update.
    await prisma.$executeRaw`UPDATE "handbook_fact" SET "status" = 'disputed' WHERE "id" = ${factId}::uuid`
    const disputed = await changeTx(linked.id)
    expect(disputed).toBeGreaterThan(start)
    await prisma.$executeRaw`UPDATE "handbook_fact" SET "status" = 'disputed' WHERE "id" = ${factId}::uuid`
    expect(await changeTx(linked.id)).toBe(disputed)

    await prisma.$executeRaw`DELETE FROM "handbook_fact" WHERE "id" = ${factId}::uuid`
    expect(await changeTx(linked.id)).toBeGreaterThan(disputed)
    expect(await changeTx(other.id)).toBe(untouched)
  })
})
