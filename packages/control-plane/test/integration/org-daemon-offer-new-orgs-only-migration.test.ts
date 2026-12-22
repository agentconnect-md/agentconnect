// The `org_daemon_offer_new_orgs_only` migration: organizations that predate the daemon offer never see it.
import { expect, it } from 'vitest'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { prisma } from '../setup.db.js'

const MIGRATION = fileURLToPath(
  new URL('../../prisma/migrations/20270331000000_org_daemon_offer_new_orgs_only/migration.sql', import.meta.url)
)

async function org(): Promise<string> {
  const id = `org-${randomUUID()}`
  await prisma.org.create({ data: { id, slug: id } })
  return id
}

it('marks existing organizations as shown and leaves later ones due for the offer', async () => {
  const existing = await org()
  await prisma.$executeRawUnsafe(await readFile(MIGRATION, 'utf8'))
  const later = await org()

  const shown = async (id: string) => (await prisma.org.findUniqueOrThrow({ where: { id } })).daemonOfferShown
  expect(await shown(existing)).toBe(true)
  expect(await shown(later)).toBe(false)
})
