// The sharing model's view rule in SQL against the role function (artifacts.md §4.1, §6.1): one truth table, two encodings.
import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { prisma } from '../setup.db.js'
import { artifactRoleViewWhere, toArtifactSharing } from '../../src/persistence/repositories/artifact.repo.js'
import { artifactRoleOf, principalKey, type ArtifactPrincipal } from '../../src/authorization/artifact-roles.js'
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
  entries?: Array<[ArtifactPrincipal, ArtifactRole]>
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
  editorsA2: { owner: 'user:vera', entries: [[{ kind: 'agentEditors', agentId: A2 }, 'editor']] }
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

async function seed(): Promise<Map<string, string>> {
  const ids = new Map<string, string>()
  for (const [name, row] of Object.entries(rows)) {
    const id = randomUUID()
    ids.set(name, id)
    await prisma.artifact.create({
      data: {
        id,
        orgId: ORG,
        title: name,
        visibility: 'private',
        ownerIdentity: row.owner,
        generalAccess: row.access ?? 'restricted',
        generalAccessRole: row.role ?? 'viewer',
        ...(row.scope ? { externalProvider: 'slack', externalScopeId: row.scope, visibility: 'external' } : {}),
        access: {
          create: (row.entries ?? []).map(([principal, role]) => ({
            id: randomUUID(),
            orgId: ORG,
            principalKey: principalKey(principal),
            role,
            ...principalColumns(principal)
          }))
        }
      }
    })
  }
  return ids
}

describe('artifactRoleViewWhere (real Postgres)', () => {
  it('selects exactly the artifacts artifactRoleOf gives the viewer a role on', async () => {
    const ids = await seed()
    const names = new Map([...ids].map(([name, id]) => [id, name]))
    const stored = await prisma.artifact.findMany({ where: { orgId: ORG }, include: { access: true } })
    for (const [viewerName, viewer] of Object.entries(viewers)) {
      const expected = stored
        .filter((row) => artifactRoleOf(toArtifactSharing(row, row.ownerIdentity !== 'slack:T1:UZ'), viewer) !== null)
        .map((row) => names.get(row.id))
        .sort()
      const selected = await prisma.artifact.findMany({ where: artifactRoleViewWhere(viewer), select: { id: true } })
      const got = selected.map((row) => names.get(row.id)).sort()
      expect({ viewer: viewerName, got }).toEqual({ viewer: viewerName, got: expected })
    }
  })

  it('reads entries back as the role function’s principals', async () => {
    const ids = await seed()
    const row = await prisma.artifact.findUniqueOrThrow({
      where: { id: ids.get('editorsA1')! },
      include: { access: true }
    })
    expect(toArtifactSharing(row, true)).toMatchObject({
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
