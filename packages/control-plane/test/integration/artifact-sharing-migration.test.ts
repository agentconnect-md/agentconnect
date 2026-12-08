// The sharing backfill (artifacts.md §16.1) against `migratedSharing`: every audience with every live latest link.
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { prisma } from '../setup.db.js'
import { DEFAULT_ORG_ID } from '../../prisma/seed.js'
import { toArtifact, WITH_ACCESS } from '../../src/persistence/repositories/artifact.repo.js'
import { migratedSharing, type LegacyArtifactAudience } from '../../src/authorization/artifact-roles.js'

const MIGRATION = fileURLToPath(
  new URL('../../prisma/migrations/20270308000000_artifact_sharing_backfill/migration.sql', import.meta.url)
)
const AGENT = 'a1a1a1a1-1111-4111-8111-111111111111'
const SCOPE = '51515151-1111-4111-8111-111111111111'

const audiences: Record<string, LegacyArtifactAudience> = {
  private: { visibility: 'private', externalProvider: null, externalScopeId: null, editorsAgentId: null },
  org: { visibility: 'org', externalProvider: null, externalScopeId: null, editorsAgentId: null },
  external: { visibility: 'external', externalProvider: 'slack', externalScopeId: SCOPE, editorsAgentId: null },
  editors: { visibility: 'editors', externalProvider: null, externalScopeId: null, editorsAgentId: AGENT }
}
const links = [null, 'public', 'org'] as const

async function seed(audience: LegacyArtifactAudience, link: 'public' | 'org' | null, revoked: boolean) {
  const id = randomUUID()
  await prisma.artifact.create({
    data: { id, orgId: DEFAULT_ORG_ID, title: 'Report', ownerIdentity: 'user:alice', ...audience }
  })
  if (link) {
    await prisma.artifactShare.create({
      data: {
        id: randomUUID(),
        orgId: DEFAULT_ORG_ID,
        artifactId: id,
        kind: 'latest',
        tokenHash: randomUUID(),
        sealedToken: 'sealed',
        displayTail: 'abcd',
        audience: link,
        createdByIdentity: 'user:alice',
        enabledByIdentity: 'user:alice',
        ...(revoked ? { revokedAt: new Date() } : {})
      }
    })
  }
  return id
}

describe('artifact sharing backfill', () => {
  it('gives every artifact what migratedSharing gives it, and ignores a link that is off', async () => {
    const cases: Array<{ id: string; audience: LegacyArtifactAudience; link: 'public' | 'org' | null }> = []
    for (const audience of Object.values(audiences)) {
      for (const link of links) {
        cases.push({ id: await seed(audience, link, false), audience, link })
        if (link) cases.push({ id: await seed(audience, link, true), audience, link: null })
      }
    }
    const sql = await readFile(MIGRATION, 'utf8')
    // Each statement runs again on the migrated test database; the backfill is idempotent.
    for (const statement of sql.split(/;\s*\n/).filter((part) => part.replace(/--.*$/gm, '').trim())) {
      await prisma.$executeRawUnsafe(statement)
    }
    for (const { id, audience, link } of cases) {
      const row = await prisma.artifact.findUniqueOrThrow({ where: { id }, include: WITH_ACCESS })
      const { generalAccess, generalAccessRole, listed, editorsCanShare, accessEntries } = toArtifact(row)
      const expected = migratedSharing(audience, link)
      expect({
        audience: audience.visibility,
        link,
        generalAccess,
        generalAccessRole,
        listed,
        editorsCanShare
      }).toEqual({
        audience: audience.visibility,
        link,
        generalAccess: expected.generalAccess,
        generalAccessRole: expected.generalAccessRole,
        listed: expected.listed,
        editorsCanShare: expected.editorsCanShare
      })
      expect(accessEntries).toEqual(expected.entries)
      expect(row.ownerIdentity).toBe('user:alice')
    }
  })
})
