// Exercise the exact migration against pre-change tables without changing the shared test schema.
import { readFile } from 'node:fs/promises'
import { expect, it } from 'vitest'
import { prisma } from '../setup.db.js'

it('keeps each existing stored tier and role as an explicit setting, preserving owner and conversation scope', async () => {
  const sql = await readFile(
    new URL('../../prisma/migrations/20270314000000_artifact_general_access_override/migration.sql', import.meta.url),
    'utf8'
  )
  await prisma.$transaction(async (tx) => {
    for (const table of ['artifact', 'artifact_folder']) {
      await tx.$executeRawUnsafe(
        `CREATE TEMP TABLE "${table}" ("ownerIdentity" text, "generalAccess" text, "generalAccessRole" text, "externalProvider" text, "externalScopeId" uuid) ON COMMIT DROP`
      )
      await tx.$executeRawUnsafe(
        `INSERT INTO "${table}" VALUES ('user:example', 'restricted', 'viewer', NULL, NULL), ('user:example', 'conversation', 'editor', 'slack', '51515151-1111-4111-8111-111111111111')`
      )
    }
    for (const statement of sql.split(/;\s*\n/).filter((part) => part.replace(/--.*$/gm, '').trim()))
      await tx.$executeRawUnsafe(statement)
    for (const table of ['artifact', 'artifact_folder']) {
      expect(await tx.$queryRawUnsafe(`SELECT * FROM "${table}" ORDER BY "generalAccess"`)).toEqual([
        {
          ownerIdentity: 'user:example',
          generalAccess: 'conversation',
          generalAccessRole: 'editor',
          externalProvider: 'slack',
          externalScopeId: '51515151-1111-4111-8111-111111111111',
          generalAccessOverride: true,
          generalAccessProvider: 'slack',
          generalAccessScopeId: '51515151-1111-4111-8111-111111111111',
          generalAccessSourceId: null
        },
        {
          ownerIdentity: 'user:example',
          generalAccess: 'restricted',
          generalAccessRole: 'viewer',
          externalProvider: null,
          externalScopeId: null,
          generalAccessOverride: true,
          generalAccessProvider: null,
          generalAccessScopeId: null,
          generalAccessSourceId: null
        }
      ])
    }
  })
})
