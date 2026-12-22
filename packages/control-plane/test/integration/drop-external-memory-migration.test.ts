// The `drop_external_memory` migration: an agent bound to a removed connection lands on managed memory, with a fenced bump.
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { prisma } from '../setup.db.js'
import { seedAgent } from '../fixtures/seed.js'
import { poolSetId, seedPoolMember } from '../fakes/member-set.js'

const MIGRATION = fileURLToPath(
  new URL('../../prisma/migrations/20270401000000_drop_external_memory/migration.sql', import.meta.url)
)
const EXTERNAL = { provider: 'external', connectionId: randomUUID() }

it('moves external bindings to managed memory in the home their placement allows, and leaves the rest alone', async () => {
  await seedPoolMember(prisma, randomUUID())
  const agent = async (memory: object, onSet = false) => {
    const id = randomUUID()
    await seedAgent(prisma, id, { runtimeOverrides: { memory, mcpServers: ['docs'] } })
    if (onSet) {
      const setId = await poolSetId(prisma)
      await prisma.agent.update({ where: { id }, data: { placementKind: 'set', setId, daemonId: null } })
    }
    return id
  }
  const machine = await agent(EXTERNAL)
  const pool = await agent(EXTERNAL, true)
  const native = await agent({ provider: 'native' })
  const row = (id: string) =>
    prisma.agent.findUniqueOrThrow({ where: { id }, select: { runtimeOverrides: true, configRevision: true } })
  const before = { machine: await row(machine), native: await row(native) }

  // The tables are already dropped in this database, so only the row rewrite can run again.
  const update = (await readFile(MIGRATION, 'utf8')).match(/UPDATE "agent"[^;]*;/)
  await prisma.$executeRawUnsafe(update![0])

  expect(await row(machine)).toEqual({
    runtimeOverrides: { memory: { provider: 'managed', home: 'daemon' }, mcpServers: ['docs'] },
    configRevision: before.machine.configRevision + 1n
  })
  expect((await row(pool)).runtimeOverrides).toMatchObject({ memory: { provider: 'managed', home: 'control-plane' } })
  expect(await row(native)).toEqual(before.native)
})
