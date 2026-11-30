// The preset `agentconnect` skill source retirement (skill-over-mcp.md §7.2): only unmodified rows go, with a fenced bump.
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { beforeAll, describe, expect, it } from 'vitest'
import { prisma } from '../setup.db.js'
import { seedAgent } from '../fixtures/seed.js'
import { PRESET_SKILL_SOURCE } from '../../src/persistence/index.js'

const MIGRATION = fileURLToPath(
  new URL(
    '../../prisma/migrations/20270213000000_retire_preset_agentconnect_skill_source/migration.sql',
    import.meta.url
  )
)

let statements: string[]
beforeAll(async () => {
  const sql = (await readFile(MIGRATION, 'utf8')).replace(/--[^\n]*/g, '')
  // Prisma runs one statement per call; the test transaction stands in for the file's BEGIN/COMMIT.
  statements = sql
    .split(';')
    .map((s) => s.trim())
    .filter((s) => s && !/^(BEGIN|COMMIT)$/.test(s))
  expect(statements).toHaveLength(1)
})

async function runMigration(): Promise<void> {
  await prisma.$transaction(async (tx) => {
    for (const statement of statements) await tx.$executeRawUnsafe(statement)
  })
}

type SourceOverrides = Partial<{
  name: string
  source: string
  githubRepoId: bigint | null
  ref: string | null
  subDir: string | null
  skills: string[]
  private: boolean
  credentialProvider: string | null
  credentialRepoId: bigint | null
}>

async function org(): Promise<string> {
  const id = `org-${randomUUID()}`
  await prisma.org.create({ data: { id, slug: id } })
  return id
}

async function presetSource(orgId: string, over: SourceOverrides = {}): Promise<string> {
  const row = await prisma.skillSource.create({
    data: {
      orgId,
      name: PRESET_SKILL_SOURCE.name,
      source: PRESET_SKILL_SOURCE.source,
      githubRepoId: PRESET_SKILL_SOURCE.githubRepoId,
      ref: PRESET_SKILL_SOURCE.ref,
      subDir: PRESET_SKILL_SOURCE.subDir,
      skills: [...PRESET_SKILL_SOURCE.skills],
      ...over
    }
  })
  return row.id
}

async function agent(orgId: string, runtimeOverrides?: Record<string, unknown>): Promise<string> {
  const id = randomUUID()
  await seedAgent(prisma, id, { orgId, name: `a-${id.slice(0, 8)}`, ...(runtimeOverrides ? { runtimeOverrides } : {}) })
  return id
}

async function agentRow(id: string) {
  const row = await prisma.agent.findUniqueOrThrow({
    where: { id },
    select: { runtimeOverrides: true, configRevision: true }
  })
  return { overrides: row.runtimeOverrides as Record<string, unknown> | null, revision: row.configRevision }
}

const sourceExists = async (id: string) => (await prisma.skillSource.findUnique({ where: { id } })) !== null

describe('retire_preset_agentconnect_skill_source', () => {
  it('drops the unmodified preset row, strips every agentconnect binding in its org, and bumps only those agents', async () => {
    const orgId = await org()
    const source = await presetSource(orgId)
    const other = await prisma.skillSource.create({
      data: { orgId, name: 'team', source: 'example-org/example-skills', githubRepoId: 42n }
    })
    const preset = await agent(orgId, { skills: ['agentconnect/*'], memory: { home: 'daemon' } })
    const mixed = await agent(orgId, {
      skills: ['team/review', 'agentconnect', 'agentconnect/agentconnect-platform', 'team/*'],
      mcpServers: ['docs']
    })
    const unrelated = await agent(orgId, { skills: ['team/*'] })
    const bare = await agent(orgId)
    const before = await Promise.all([preset, mixed, unrelated, bare].map(agentRow))

    await runMigration()

    expect(await sourceExists(source)).toBe(false)
    expect(await sourceExists(other.id)).toBe(true)
    const [p, m, u, b] = await Promise.all([preset, mixed, unrelated, bare].map(agentRow))
    expect(p).toEqual({ overrides: { skills: [], memory: { home: 'daemon' } }, revision: before[0]!.revision + 1n })
    expect(m).toEqual({
      overrides: { skills: ['team/review', 'team/*'], mcpServers: ['docs'] },
      revision: before[1]!.revision + 1n
    })
    expect(u).toEqual(before[2])
    expect(b).toEqual(before[3])
  })

  it('treats a row narrowed to the three upstream skills, or with null ref and subDir, as unmodified', async () => {
    const narrowedOrg = await org()
    const narrowed = await presetSource(narrowedOrg, { skills: ['agentconnect-platform', 'agentconnect-create-team'] })
    const nullsOrg = await org()
    const nulls = await presetSource(nullsOrg, { ref: null, subDir: null })

    await runMigration()

    expect(await sourceExists(narrowed)).toBe(false)
    expect(await sourceExists(nulls)).toBe(false)
  })

  it.each<[string, SourceOverrides]>([
    ['a fork', { source: 'example-org/agentconnect-skill', githubRepoId: 7n }],
    ['a repointed source under the stale repo id', { source: 'example-org/agentconnect-skill' }],
    ['another branch', { ref: 'next' }],
    ['another subdirectory', { subDir: 'custom' }],
    ['a skill the preset never shipped', { skills: ['agentconnect-platform', 'house-style'] }],
    ['a GitHub credential', { private: true, credentialProvider: 'github', credentialRepoId: 1322557433n }],
    ['a GitLab credential', { credentialProvider: 'gitlab', credentialRepoId: 9n }],
    ['a different name', { name: 'platform-skills' }]
  ])('keeps a user-modified source (%s) and its bindings untouched', async (_label, over) => {
    const orgId = await org()
    const source = await presetSource(orgId, over)
    const bound = await agent(orgId, { skills: [`${over.name ?? 'agentconnect'}/*`] })
    const before = await agentRow(bound)

    await runMigration()

    expect(await sourceExists(source)).toBe(true)
    expect(await agentRow(bound)).toEqual(before)
  })

  it('leaves agentconnect bindings alone in an org whose own source is modified, even beside a migrated org', async () => {
    const migratedOrg = await org()
    await presetSource(migratedOrg)
    const migrated = await agent(migratedOrg, { skills: ['agentconnect/*'] })
    const keptOrg = await org()
    const kept = await presetSource(keptOrg, { ref: 'next' })
    const keptAgent = await agent(keptOrg, { skills: ['agentconnect/*'] })
    const keptBefore = await agentRow(keptAgent)

    await runMigration()

    expect((await agentRow(migrated)).overrides).toEqual({ skills: [] })
    expect(await sourceExists(kept)).toBe(true)
    expect(await agentRow(keptAgent)).toEqual(keptBefore)
  })

  it('is idempotent: a second run changes nothing and bumps no revision again', async () => {
    const orgId = await org()
    await presetSource(orgId)
    const preset = await agent(orgId, { skills: ['agentconnect/*'] })

    await runMigration()
    const once = await agentRow(preset)
    await runMigration()

    expect(await agentRow(preset)).toEqual(once)
    expect(await prisma.skillSource.count({ where: { orgId } })).toBe(0)
  })
})
