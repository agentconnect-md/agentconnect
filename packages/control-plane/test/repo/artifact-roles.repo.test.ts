// The sharing model's view rule and the Artifacts page's places in SQL against the role function, folders included (artifacts.md §4.1, §6.1, §11.5, §15).
import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { prisma } from '../setup.db.js'
import {
  PgArtifactRepo,
  WITH_ACCESS,
  artifactPlaceWhere,
  artifactRoleViewWhere,
  folderPlaceWhere,
  folderRoleViewWhere,
  toArtifact
} from '../../src/persistence/repositories/artifact.repo.js'
import { PgArtifactFolderRepo, WITH_FOLDER, toFolder } from '../../src/persistence/repositories/artifact-folder.repo.js'
import { sharingOf } from '../../src/artifacts/sharing.js'
import {
  MAX_FOLDER_DEPTH,
  artifactInLists,
  artifactInPlace,
  artifactRoleOf,
  principalKey,
  type ArtifactPlace,
  type ArtifactPrincipal
} from '../../src/authorization/artifact-roles.js'
import type { ArtifactViewer } from '../../src/authorization/artifact-policy.js'
import type { SessionExternalAccessSnapshot } from '../../src/persistence/ports.js'
import type { ArtifactGeneralAccess, ArtifactRole } from '../../src/generated/prisma/client.js'

const ORG = 'org_roles'
const A1 = 'a1a1a1a1-1111-4111-8111-111111111111'
const A2 = 'a2a2a2a2-2222-4222-8222-222222222222'
const S1 = '51515151-1111-4111-8111-111111111111'
const S2 = '52525252-2222-4222-8222-222222222222'

const slackAccess = (allowed: string[]): SessionExternalAccessSnapshot => ({
  policies: [{ provider: 'slack', readFenceRev: null }],
  allowedScopes: allowed.map((id) => ({ id, aclRevision: 0n })),
  decisionAt: new Date(0)
})

const viewers: Record<string, ArtifactViewer> = {
  alice: {
    orgId: ORG,
    principal: { userId: 'alice', role: 'collaborator' },
    identitySet: new Set(['user:alice', 'slack:T1:UA']),
    externalAccess: slackAccess([]),
    editableAgentIds: new Set()
  },
  bob: {
    orgId: ORG,
    principal: { userId: 'bob', role: 'collaborator' },
    identitySet: new Set(['user:bob']),
    externalAccess: slackAccess([S1]),
    editableAgentIds: new Set([A1])
  },
  vera: { orgId: ORG, principal: { userId: 'vera', role: 'viewer' }, identitySet: new Set(['user:vera']) },
  olga: {
    orgId: ORG,
    principal: { userId: 'olga', role: 'owner' },
    identitySet: new Set(['user:olga']),
    externalAccess: slackAccess([S2]),
    editableAgentIds: new Set()
  },
  stranger: { orgId: 'org_other', principal: { userId: 'alice', role: 'owner' }, identitySet: new Set(['user:alice']) }
}

interface Row {
  owner: string | null
  access?: ArtifactGeneralAccess
  role?: ArtifactRole
  scope?: string
  listed?: boolean
  entries?: Array<[ArtifactPrincipal, ArtifactRole]>
  /** The seeded folder it is in. */
  folder?: string
  /** A meeting's notes members, by user id (meeting-notetaker.md §6). */
  members?: string[]
  /** Whether it is a meeting's notes, which the organization tier leaves unlisted (google-meeting-service.md §8.4). */
  meeting?: true
}

const rows: Record<string, Row> = {
  restrictedAlice: { owner: 'user:alice' },
  restrictedTuple: { owner: 'slack:T1:UA' },
  restrictedUnlinked: { owner: 'slack:T1:UZ' },
  restrictedOwnerless: { owner: null },
  bobListed: { owner: 'user:alice', entries: [[{ kind: 'identity', identity: 'user:bob' }, 'viewer']] },
  conversationS1: { owner: 'user:alice', access: 'conversation', scope: S1 },
  ownerlessConversationS1: { owner: null, access: 'conversation', scope: S1 },
  ownerlessOrganization: { owner: null, access: 'organization' },
  conversationS2: { owner: 'user:vera', access: 'conversation', role: 'editor', scope: S2 },
  organization: { owner: 'user:vera', access: 'organization' },
  link: { owner: 'user:vera', access: 'link' },
  channelGroup: { owner: 'user:vera', entries: [[{ kind: 'conversation', provider: 'slack', scopeId: S1 }, 'editor']] },
  wholeOrgGroup: { owner: 'user:vera', entries: [[{ kind: 'organization' }, 'viewer']] },
  editorsA1: { owner: null, entries: [[{ kind: 'agentEditors', agentId: A1 }, 'editor']] },
  editorsA2: { owner: 'user:vera', entries: [[{ kind: 'agentEditors', agentId: A2 }, 'editor']] },
  listedOrganization: { owner: 'user:vera', access: 'organization', listed: true },
  aliceListed: { owner: 'user:alice', access: 'organization', listed: true },
  linkForBob: { owner: 'user:vera', access: 'link', entries: [[{ kind: 'identity', identity: 'user:bob' }, 'viewer']] },
  meetingForBob: { owner: null, members: ['bob'] },
  meetingForAliceAndVera: { owner: null, members: ['alice', 'vera'] },
  meetingOpenForBob: { owner: null, access: 'organization', members: ['bob'], meeting: true }
}

const principalColumns = (principal: ArtifactPrincipal) => {
  switch (principal.kind) {
    case 'identity':
      return { principal: 'identity' as const, identity: principal.identity }
    case 'organization':
      return { principal: 'organization' as const }
    case 'conversation':
      return {
        principal: 'conversation' as const,
        externalProvider: principal.provider,
        externalScopeId: principal.scopeId
      }
    case 'agentEditors':
      return { principal: 'agent_editors' as const, agentId: principal.agentId }
  }
}

const entryRows = (entries: Row['entries']) =>
  (entries ?? []).map(([principal, role]) => ({
    id: randomUUID(),
    orgId: ORG,
    principalKey: principalKey(principal),
    role,
    ...principalColumns(principal)
  }))

async function seed(
  seeded: Record<string, Row> = rows,
  folderIds: ReadonlyMap<string, string> = new Map()
): Promise<Map<string, string>> {
  const ids = new Map<string, string>()
  for (const [name, row] of Object.entries(seeded)) {
    const id = randomUUID()
    ids.set(name, id)
    await prisma.artifact.create({
      data: {
        id,
        orgId: ORG,
        title: name,
        folderId: row.folder ? folderIds.get(row.folder)! : null,
        visibility: 'private',
        ownerIdentity: row.owner,
        generalAccessOverride: true,
        generalAccess: row.access ?? 'restricted',
        generalAccessRole: row.role ?? 'viewer',
        listed: row.listed ?? false,
        ...(row.scope ? { externalProvider: 'slack', externalScopeId: row.scope, visibility: 'external' } : {}),
        access: { create: entryRows(row.entries) },
        ...(row.meeting ? { notesKind: 'meeting', notesAgentId: A1, notesConversationId: id } : {}),
        ...(row.members ? { notesMembers: { create: row.members.map((userId) => ({ userId })) } } : {})
      }
    })
  }
  return ids
}

const sharingOfRow = (row: Parameters<typeof toArtifact>[0]) =>
  sharingOf(toArtifact(row), row.ownerIdentity !== 'slack:T1:UZ')

describe('artifactRoleViewWhere (real Postgres)', () => {
  it('selects exactly the artifacts artifactRoleOf gives the viewer a role on', async () => {
    const ids = await seed()
    const names = new Map([...ids].map(([name, id]) => [id, name]))
    const stored = await prisma.artifact.findMany({ where: { orgId: ORG }, include: WITH_ACCESS })
    for (const [viewerName, viewer] of Object.entries(viewers)) {
      const expected = stored
        .filter((row) => artifactRoleOf(sharingOfRow(row), viewer) !== null)
        .map((row) => names.get(row.id))
        .sort()
      const selected = await prisma.artifact.findMany({ where: artifactRoleViewWhere(viewer), select: { id: true } })
      const got = selected.map((row) => names.get(row.id)).sort()
      expect({ viewer: viewerName, got }).toEqual({ viewer: viewerName, got: expected })
    }
  })

  it('lists what the viewer can view and artifactInLists admits, so a meeting’s open notes only to their members and owners', async () => {
    const ids = await seed()
    await prisma.artifact.updateMany({ where: { orgId: ORG }, data: { latestRevision: 1 } })
    const names = new Map([...ids].map(([name, id]) => [id, name]))
    const stored = await prisma.artifact.findMany({ where: { orgId: ORG }, include: WITH_ACCESS })
    const found: string[] = []
    for (const [viewerName, viewer] of Object.entries(viewers)) {
      const expected = stored
        .filter((row) => artifactRoleOf(sharingOfRow(row), viewer) && artifactInLists(sharingOfRow(row), viewer))
        .map((row) => names.get(row.id))
        .sort()
      const rows = await new PgArtifactRepo(prisma).listVisible(viewer, { limit: 100 })
      const got = rows.map((row) => names.get(row.id)).sort()
      expect({ viewer: viewerName, got }).toEqual({ viewer: viewerName, got: expected })
      if (got.includes('meetingOpenForBob')) found.push(viewerName)
    }
    expect(found).toEqual(['bob', 'olga'])
    const open = await new PgArtifactRepo(prisma).listForOrganization(ORG, { limit: 100 })
    expect(open.map((row) => names.get(row.id))).not.toContain('meetingOpenForBob')
    expect(open.map((row) => names.get(row.id))).toContain('ownerlessOrganization')
  })

  it('splits what each viewer can view into the places as artifactInPlace does', async () => {
    const ids = await seed()
    const names = new Map([...ids].map(([name, id]) => [id, name]))
    const stored = await prisma.artifact.findMany({ where: { orgId: ORG }, include: WITH_ACCESS })
    const places: ArtifactPlace[] = ['all', 'mine', 'shared', 'org']
    const got: Record<string, Record<ArtifactPlace, string[]>> = {}
    for (const [viewerName, viewer] of Object.entries(viewers)) {
      got[viewerName] = { all: [], mine: [], shared: [], org: [] }
      for (const place of places) {
        const expected = stored
          .filter((row) => artifactInPlace(place, sharingOfRow(row), viewer))
          .map((row) => names.get(row.id)!)
          .sort()
        const selected = await prisma.artifact.findMany({
          where: { AND: [artifactRoleViewWhere(viewer), artifactPlaceWhere(viewer, place)] },
          select: { id: true }
        })
        const inSql = selected.map((row) => names.get(row.id)!).sort()
        expect({ viewer: viewerName, place, got: inSql }).toEqual({ viewer: viewerName, place, got: expected })
        got[viewerName][place] = inSql
      }
    }
    // With no folders, All is My artifacts and Shared with me together (D59).
    for (const { all, mine, shared } of Object.values(got)) expect(all).toEqual([...mine, ...shared].sort())
    // Organization holds every organization-tier artifact, whatever its stored listed says (D43).
    const listed = ['aliceListed', 'listedOrganization', 'organization', 'ownerlessOrganization']
    // The owner: their own and their linked chat identity's wherever shared; the whole-organization entry and others' organization tier are shared (D47).
    expect(got.alice).toMatchObject({
      mine: ['aliceListed', 'bobListed', 'conversationS1', 'restrictedAlice', 'restrictedTuple'],
      shared: ['listedOrganization', 'organization', 'ownerlessOrganization', 'wholeOrgGroup'],
      org: listed
    })
    // An entry and channel member: named entries, groups and Anyone in the conversation, never a bare link.
    expect(got.bob).toMatchObject({
      mine: [],
      shared: [
        'aliceListed',
        'bobListed',
        'channelGroup',
        'conversationS1',
        'editorsA1',
        'linkForBob',
        'listedOrganization',
        'organization',
        'ownerlessConversationS1',
        'ownerlessOrganization',
        'wholeOrgGroup'
      ],
      org: listed
    })
    // A viewer-role member owns what they own and sees the organization tier like anyone else.
    expect(got.vera).toMatchObject({
      mine: [
        'channelGroup',
        'conversationS2',
        'editorsA2',
        'link',
        'linkForBob',
        'listedOrganization',
        'organization',
        'wholeOrgGroup'
      ],
      shared: ['aliceListed', 'ownerlessOrganization'],
      org: listed
    })
    // An organization owner holds what has no owner and they can view (D21), and is in every agent's editors.
    expect(got.olga).toMatchObject({
      mine: [
        'editorsA1',
        'meetingForAliceAndVera',
        'meetingForBob',
        'meetingOpenForBob',
        'ownerlessOrganization',
        'restrictedOwnerless'
      ],
      shared: ['aliceListed', 'conversationS2', 'editorsA2', 'listedOrganization', 'organization', 'wholeOrgGroup'],
      org: listed
    })
    expect(got.stranger).toEqual({ all: [], mine: [], shared: [], org: [] })
  })

  it('reads entries back as the role function’s principals', async () => {
    const ids = await seed()
    const row = await prisma.artifact.findUniqueOrThrow({
      where: { id: ids.get('editorsA1')! },
      include: WITH_ACCESS
    })
    expect(sharingOf(toArtifact(row), true)).toMatchObject({
      ownerIdentity: null,
      generalAccess: 'restricted',
      entries: [{ principal: { kind: 'agentEditors', agentId: A1 }, role: 'editor' }]
    })
  })

  it('refuses an entry whose columns do not match its principal', async () => {
    const [id] = (await seed()).values()
    await expect(
      prisma.artifactAccess.create({
        data: {
          id: randomUUID(),
          orgId: ORG,
          artifactId: id!,
          principal: 'identity',
          principalKey: 'x',
          role: 'viewer'
        }
      })
    ).rejects.toThrow()
  })
})

interface FolderRow extends Row {
  parent?: string
}

// vera's folder, shared with bob as editor, holds alice's folder, which holds vera's folder open to channel S1.
const folders: Record<string, FolderRow> = {
  veraTop: { owner: 'user:vera', entries: [[{ kind: 'identity', identity: 'user:bob' }, 'editor']] },
  aliceMid: { owner: 'user:alice', parent: 'veraTop' },
  veraDeep: { owner: 'user:vera', parent: 'aliceMid', access: 'conversation', scope: S1 },
  orgListed: { owner: 'user:vera', access: 'organization', listed: true },
  orgUnderOwnerless: { owner: 'user:vera', parent: 'ownerless', access: 'organization' },
  ownerless: { owner: null },
  channelS2: { owner: 'user:vera', entries: [[{ kind: 'conversation', provider: 'slack', scopeId: S2 }, 'editor']] },
  aliceA1: { owner: 'user:alice', entries: [[{ kind: 'agentEditors', agentId: A1 }, 'viewer']] },
  sharedWithAlice: { owner: 'user:vera', entries: [[{ kind: 'identity', identity: 'user:alice' }, 'viewer']] }
}

const inFolders: Record<string, Row> = {
  aliceInVeraTop: { owner: 'user:alice', folder: 'veraTop' },
  veraInAliceMid: { owner: 'user:vera', folder: 'aliceMid' },
  ownerlessInDeep: { owner: null, folder: 'veraDeep' },
  linkInOrg: { owner: 'user:alice', access: 'link', folder: 'orgListed' },
  ownerlessS1InOrg: { owner: null, access: 'conversation', scope: S1, folder: 'orgListed' },
  veraInOwnerless: { owner: 'user:vera', folder: 'ownerless' },
  aliceInS2: { owner: 'user:alice', folder: 'channelS2' },
  veraInAliceA1: {
    owner: 'user:vera',
    folder: 'aliceA1',
    entries: [[{ kind: 'identity', identity: 'user:bob' }, 'viewer']]
  },
  veraInShared: { owner: 'user:vera', folder: 'sharedWithAlice' }
}

async function seedFolders(): Promise<Map<string, string>> {
  const repo = new PgArtifactFolderRepo(prisma)
  const ids = new Map<string, string>()
  // Parents first: each folder is created once its parent exists.
  const pending = Object.entries(folders)
  while (pending.length > 0) {
    const at = pending.findIndex(([, row]) => !row.parent || ids.has(row.parent))
    const [name, row] = pending.splice(at, 1)[0]!
    const created = await repo.create({
      orgId: ORG,
      name,
      ownerIdentity: row.owner,
      parentId: row.parent ? ids.get(row.parent)! : null,
      externalProvider: row.scope ? 'slack' : null,
      externalScopeId: row.scope ?? null
    })
    if (typeof created === 'string') throw new Error(created)
    ids.set(name, created.id)
    await prisma.artifactFolder.update({
      where: { id: created.id },
      data: {
        generalAccessOverride: true,
        generalAccess: row.access ?? 'restricted',
        generalAccessRole: row.role ?? 'viewer',
        listed: row.listed ?? false,
        access: { create: entryRows(row.entries) }
      }
    })
  }
  return ids
}

/** A chain of `levels` folders owned by vera with bob a viewer on the top one, and an artifact in the bottom one; past the cap, closure rows are written by hand. */
async function seedChain(levels: number): Promise<{ artifact: string; bottom: string }> {
  const repo = new PgArtifactFolderRepo(prisma)
  let parentId: string | null = null
  for (let level = 1; level <= Math.min(levels, MAX_FOLDER_DEPTH); level += 1) {
    const created = await repo.create({
      orgId: ORG,
      name: `level ${level}`,
      ownerIdentity: 'user:vera',
      parentId,
      externalProvider: null,
      externalScopeId: null,
      ...(level === 1
        ? {
            sharing: {
              generalAccess: 'restricted' as const,
              generalAccessRole: 'viewer' as const,
              listed: false,
              editorsCanShare: true,
              entries: [{ principal: { kind: 'identity' as const, identity: 'user:bob' }, role: 'viewer' as const }]
            }
          }
        : {})
    })
    if (typeof created === 'string') throw new Error(created)
    parentId = created.id
  }
  for (let level = MAX_FOLDER_DEPTH + 1; level <= levels; level += 1) {
    const id = randomUUID()
    await prisma.artifactFolder.create({
      data: { id, orgId: ORG, name: `level ${level}`, ownerIdentity: 'user:vera', parentId }
    })
    await prisma.$executeRaw`
      INSERT INTO "artifact_folder_path" ("ancestorId", "descendantId", "depth")
      SELECT ${id}::uuid, ${id}::uuid, 0
      UNION ALL SELECT "ancestorId", ${id}::uuid, "depth" + 1 FROM "artifact_folder_path" WHERE "descendantId" = ${parentId}::uuid`
    parentId = id
  }
  const artifact = randomUUID()
  await prisma.artifact.create({
    data: {
      id: artifact,
      orgId: ORG,
      title: `in level ${levels}`,
      visibility: 'private',
      ownerIdentity: 'user:vera',
      folderId: parentId
    }
  })
  return { artifact, bottom: parentId! }
}

describe('folders in SQL (real Postgres)', () => {
  const names = async () => {
    const folderIds = await seedFolders()
    const artifactIds = await seed(inFolders, folderIds)
    return new Map([...folderIds, ...artifactIds].map(([name, id]) => [id, name]))
  }

  it('selects exactly the artifacts and folders the role function gives a role on, through every folder above', async () => {
    const byId = await names()
    const artifacts = await prisma.artifact.findMany({ where: { orgId: ORG }, include: WITH_ACCESS })
    const stored = await prisma.artifactFolder.findMany({ where: { orgId: ORG }, include: WITH_FOLDER })
    const got: Record<string, { artifacts: string[]; folders: string[] }> = {}
    for (const [viewerName, viewer] of Object.entries(viewers)) {
      const expected = {
        artifacts: artifacts
          .filter((row) => artifactRoleOf(sharingOfRow(row), viewer) !== null)
          .map((row) => byId.get(row.id)!)
          .sort(),
        folders: stored
          .filter((row) => artifactRoleOf(sharingOf(toFolder(row)), viewer) !== null)
          .map((row) => byId.get(row.id)!)
          .sort()
      }
      const inSql = {
        artifacts: (await prisma.artifact.findMany({ where: artifactRoleViewWhere(viewer), select: { id: true } }))
          .map((row) => byId.get(row.id)!)
          .sort(),
        folders: (await prisma.artifactFolder.findMany({ where: folderRoleViewWhere(viewer), select: { id: true } }))
          .map((row) => byId.get(row.id)!)
          .sort()
      }
      expect({ viewer: viewerName, ...inSql }).toEqual({ viewer: viewerName, ...expected })
      got[viewerName] = inSql
    }
    // bob: editor through veraTop all the way down, channel S1 on veraDeep, agent A1's editors on aliceA1.
    expect(got.bob).toEqual({
      artifacts: ['aliceInVeraTop', 'ownerlessInDeep', 'ownerlessS1InOrg', 'veraInAliceA1', 'veraInAliceMid'],
      folders: ['aliceA1', 'aliceMid', 'orgListed', 'orgUnderOwnerless', 'veraDeep', 'veraTop']
    })
    // olga stands in for the ownerless folder, so edits what is in it, and owns ownerless items she can view (D21).
    expect(got.olga).toEqual({
      artifacts: ['aliceInS2', 'ownerlessInDeep', 'veraInAliceA1', 'veraInOwnerless'],
      folders: ['aliceA1', 'channelS2', 'orgListed', 'orgUnderOwnerless', 'ownerless']
    })
    expect(got.stranger).toEqual({ artifacts: [], folders: [] })
  })

  it('splits artifacts and folders into the places as artifactInPlace does', async () => {
    const byId = await names()
    const artifacts = await prisma.artifact.findMany({ where: { orgId: ORG }, include: WITH_ACCESS })
    const stored = await prisma.artifactFolder.findMany({ where: { orgId: ORG }, include: WITH_FOLDER })
    const places: ArtifactPlace[] = ['all', 'mine', 'shared', 'org']
    for (const [viewerName, viewer] of Object.entries(viewers)) {
      for (const place of places) {
        const expectedArtifacts = artifacts
          .filter((row) => artifactInPlace(place, sharingOfRow(row), viewer))
          .map((row) => byId.get(row.id)!)
          .sort()
        const expectedFolders = stored
          .filter((row) => artifactInPlace(place, sharingOf(toFolder(row)), viewer))
          .map((row) => byId.get(row.id)!)
          .sort()
        const sqlArtifacts = await prisma.artifact.findMany({
          where: { AND: [artifactRoleViewWhere(viewer), artifactPlaceWhere(viewer, place)] },
          select: { id: true }
        })
        const sqlFolders = await prisma.artifactFolder.findMany({
          where: { AND: [folderRoleViewWhere(viewer), folderPlaceWhere(viewer, place)] },
          select: { id: true }
        })
        expect({
          viewer: viewerName,
          place,
          artifacts: sqlArtifacts.map((row) => byId.get(row.id)!).sort(),
          folders: sqlFolders.map((row) => byId.get(row.id)!).sort()
        }).toEqual({ viewer: viewerName, place, artifacts: expectedArtifacts, folders: expectedFolders })
      }
    }
    // Shared with me holds what its own access gives alice: the folder shared with her and others' organization-wide ones, not what is in them (§15, D47).
    const alice = viewers.alice!
    const shared = await prisma.artifactFolder.findMany({
      where: { AND: [folderRoleViewWhere(alice), folderPlaceWhere(alice, 'shared')] },
      select: { id: true }
    })
    expect(shared.map((row) => byId.get(row.id)).sort()).toEqual(['orgListed', 'orgUnderOwnerless', 'sharedWithAlice'])
  })

  it('reads the same folder chain in SQL as the role function, up to the protective cap', async () => {
    for (const levels of [MAX_FOLDER_DEPTH, MAX_FOLDER_DEPTH + 1]) {
      const { artifact, bottom } = await seedChain(levels)
      const row = await prisma.artifact.findUniqueOrThrow({ where: { id: artifact }, include: WITH_ACCESS })
      const folder = await prisma.artifactFolder.findUniqueOrThrow({ where: { id: bottom }, include: WITH_FOLDER })
      const bob = viewers.bob!
      const inherits = levels <= MAX_FOLDER_DEPTH
      expect(artifactRoleOf(sharingOfRow(row), bob)).toBe(inherits ? 'viewer' : null)
      expect(await prisma.artifact.count({ where: { id: artifact, ...artifactRoleViewWhere(bob) } })).toBe(
        inherits ? 1 : 0
      )
      // The bottom folder reads one level less than what is in it, so it still sees the top at the cap plus one.
      const folderInherits = levels <= MAX_FOLDER_DEPTH + 1
      expect(artifactRoleOf(sharingOf(toFolder(folder)), bob)).toBe(folderInherits ? 'viewer' : null)
      expect(await prisma.artifactFolder.count({ where: { id: bottom, ...folderRoleViewWhere(bob) } })).toBe(
        folderInherits ? 1 : 0
      )
    }
  })

  it('refuses a folder below the protective cap and keeps the closure whole', async () => {
    const { bottom } = await seedChain(MAX_FOLDER_DEPTH)
    const repo = new PgArtifactFolderRepo(prisma)
    expect(
      await repo.create({
        orgId: ORG,
        name: 'too deep',
        ownerIdentity: 'user:vera',
        parentId: bottom,
        externalProvider: null,
        externalScopeId: null
      })
    ).toBe('too-deep')
    const chain = await repo.get(ORG, bottom)
    expect(chain?.folders).toHaveLength(MAX_FOLDER_DEPTH - 1)
    expect(chain?.folders.at(-1)?.name).toBe('level 1')
  })

  it('refuses an entry that names both an artifact and a folder, or neither', async () => {
    const folderIds = await seedFolders()
    const [artifactId] = (await seed({ one: { owner: 'user:alice' } })).values()
    const entry = {
      orgId: ORG,
      principal: 'organization' as const,
      principalKey: 'organization',
      role: 'viewer' as const
    }
    await expect(
      prisma.artifactAccess.create({
        data: { id: randomUUID(), ...entry, artifactId: artifactId!, folderId: folderIds.get('veraTop')! }
      })
    ).rejects.toThrow()
    await expect(prisma.artifactAccess.create({ data: { id: randomUUID(), ...entry } })).rejects.toThrow()
  })
})
