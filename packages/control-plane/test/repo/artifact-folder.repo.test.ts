// The folder tree's closure stays the transitive closure of its parent links through creates, moves and deletes (artifacts.md §15).
import { describe, expect, it } from 'vitest'
import { prisma } from '../setup.db.js'
import { PgArtifactFolderRepo } from '../../src/persistence/repositories/artifact-folder.repo.js'

const ORG = 'org_folder_tree'
const repo = new PgArtifactFolderRepo(prisma)

/** Every (ancestor, descendant, depth) the parent links imply, the folder itself at depth 0. */
async function expectedClosure(): Promise<string[]> {
  const rows = await prisma.artifactFolder.findMany({ where: { orgId: ORG }, select: { id: true, parentId: true } })
  const parent = new Map(rows.map((row) => [row.id, row.parentId]))
  return rows
    .flatMap((row) => {
      const paths: string[] = []
      for (let at: string | null = row.id, depth = 0; at !== null; at = parent.get(at) ?? null, depth += 1) {
        paths.push(`${at}>${row.id}@${depth}`)
      }
      return paths
    })
    .sort()
}

async function storedClosure(): Promise<string[]> {
  const rows = await prisma.artifactFolderPath.findMany({ where: { descendant: { orgId: ORG } } })
  return rows.map((row) => `${row.ancestorId}>${row.descendantId}@${row.depth}`).sort()
}

async function create(name: string, parentId: string | null = null): Promise<string> {
  const created = await repo.create({
    orgId: ORG,
    name,
    ownerIdentity: 'user:alice',
    parentId,
    externalProvider: null,
    externalScopeId: null
  })
  if (typeof created === 'string') throw new Error(created)
  return created.id
}

describe('PgArtifactFolderRepo closure (real Postgres)', () => {
  it('matches the parent links after creates, moves, refused moves and deletes', async () => {
    const a = await create('a')
    const b = await create('b', a)
    const c = await create('c', b)
    const d = await create('d', c)
    const e = await create('e')
    const f = await create('f', e)
    expect(await storedClosure()).toEqual(await expectedClosure())

    // A subtree moves under another tree, to the top level, and under a sibling.
    expect(await repo.move(ORG, b, f)).toMatchObject({ parentId: f })
    expect(await storedClosure()).toEqual(await expectedClosure())
    expect(await repo.move(ORG, c, null)).toMatchObject({ parentId: null })
    expect(await storedClosure()).toEqual(await expectedClosure())
    expect(await repo.move(ORG, e, a)).toMatchObject({ parentId: a })
    expect(await storedClosure()).toEqual(await expectedClosure())

    // Into itself or below itself, and a dry run, change nothing.
    expect(await repo.move(ORG, a, b)).toBe('cycle')
    expect(await repo.move(ORG, c, d)).toBe('cycle')
    expect(await repo.move(ORG, c, c)).toBe('cycle')
    expect(await repo.move(ORG, d, b, true)).toMatchObject({ parentId: c })
    expect(await storedClosure()).toEqual(await expectedClosure())

    // Deleting a folder in the middle puts its children at the top level with their own subtrees whole.
    expect(await repo.delete(ORG, e)).toEqual({ artifacts: 0, folders: 1 })
    expect((await repo.get(ORG, f))?.parentId).toBeNull()
    expect((await repo.get(ORG, b))?.folders.map((folder) => folder.name)).toEqual(['f'])
    expect(await storedClosure()).toEqual(await expectedClosure())
    expect(await repo.delete(ORG, e)).toBeNull()
  })

  it('refuses a move that would nest past the cap, counting the moved folder’s own depth', async () => {
    let parent: string | null = null
    for (let level = 1; level <= 19; level += 1) parent = await create(`level ${level}`, parent)
    const top = await create('two levels')
    await create('below', top)
    expect(await repo.move(ORG, top, parent)).toBe('too-deep')
    const single = await create('one level')
    expect(await repo.move(ORG, single, parent)).toMatchObject({ parentId: parent })
    expect(await storedClosure()).toEqual(await expectedClosure())
  })
})
