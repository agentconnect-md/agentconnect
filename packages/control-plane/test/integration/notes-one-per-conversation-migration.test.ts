// The one-notes-per-conversation migration (notes.md D8): the most recently updated stays the notes, the others become ordinary artifacts.
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { prisma } from '../setup.db.js'
import { DEFAULT_ORG_ID } from '../../prisma/seed.js'

const MIGRATION = fileURLToPath(
  new URL('../../prisma/migrations/20270304000000_notes_one_per_conversation/migration.sql', import.meta.url)
)
const AGENT = randomUUID()
const INTEGRATION = randomUUID()

async function notes(conversationId: string, updatedAt: string): Promise<string> {
  const id = randomUUID()
  await prisma.artifact.create({
    data: {
      id,
      orgId: DEFAULT_ORG_ID,
      title: 'Notes',
      visibility: 'private',
      notesAgentId: AGENT,
      notesIntegrationId: INTEGRATION,
      notesConversationId: conversationId,
      notesKind: 'group',
      updatedAt: new Date(updatedAt)
    }
  })
  return id
}

describe('one notes artifact per conversation', () => {
  it('keeps the most recently updated as the notes and clears the source of the others', async () => {
    const sql = await readFile(MIGRATION, 'utf8')
    const update = sql.slice(sql.indexOf('UPDATE "artifact"'), sql.indexOf(';', sql.indexOf('UPDATE "artifact"')) + 1)
    // The migrated database already holds the new index, so the test sets it aside to seed what the old one allowed.
    await prisma.$executeRawUnsafe('DROP INDEX "artifact_notes_source_key"')
    try {
      const older = await notes('chat-example-group', '2026-11-30T10:00:00Z')
      const newest = await notes('chat-example-group', '2026-12-07T10:00:00Z')
      const other = await notes('chat-example-other', '2026-11-30T10:00:00Z')
      await prisma.$executeRawUnsafe(update)
      const source = async (id: string) =>
        (await prisma.artifact.findUniqueOrThrow({ where: { id } })).notesConversationId
      expect(await source(newest)).toBe('chat-example-group')
      expect(await source(other)).toBe('chat-example-other')
      const cleared = await prisma.artifact.findUniqueOrThrow({ where: { id: older } })
      expect([
        cleared.notesAgentId,
        cleared.notesIntegrationId,
        cleared.notesConversationId,
        cleared.notesKind
      ]).toEqual([null, null, null, null])
    } finally {
      await prisma.$executeRawUnsafe('DELETE FROM "artifact"')
      await prisma.$executeRawUnsafe(
        'CREATE UNIQUE INDEX "artifact_notes_source_key" ON "artifact"("orgId", "notesAgentId", "notesIntegrationId", "notesConversationId")'
      )
    }
  })
})
