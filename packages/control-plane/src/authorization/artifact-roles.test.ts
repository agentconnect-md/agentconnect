import { describe, expect, it } from 'vitest'
import {
  ArtifactPermission,
  MAX_FOLDER_DEPTH,
  artifactCan,
  artifactInPlace,
  artifactRoleOf,
  higherRole,
  migratedSharing,
  moveRefusal,
  principalKey,
  sharingAfterAudienceWrite,
  sharingAfterLatestLink,
  entriesAfterTransfer,
  sameSharing,
  withEntry,
  withEntryRole,
  withGeneralAccess,
  withoutEntry,
  type ArtifactPermission as Permission,
  type ArtifactRole,
  type ArtifactSharing,
  type LegacyArtifactAudience,
  type SharingState
} from './artifact-roles.js'
import type { ArtifactViewer } from './artifact-policy.js'
import { isChatIdentity } from '../artifacts/sharing.js'
import type { SessionExternalAccessSnapshot } from '../persistence/ports.js'

const ORG = 'org_1'
const A1 = 'a1a1a1a1-1111-4111-8111-111111111111'
const S1 = '51515151-1111-4111-8111-111111111111'
const S2 = '52525252-2222-4222-8222-222222222222'

const slackAccess = (allowed: string[]): SessionExternalAccessSnapshot => ({
  policies: [{ provider: 'slack', readFenceRev: null }],
  allowedScopes: allowed.map((id) => ({ id, aclRevision: 0n })),
  decisionAt: new Date(0)
})

// alice links a Slack identity; bob is in channel S1 and edits agent A1; vera has the viewer role; olga owns the organization.
const viewers = {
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
  vera: {
    orgId: ORG,
    principal: { userId: 'vera', role: 'viewer' },
    identitySet: new Set(['user:vera']),
    editableAgentIds: new Set()
  },
  olga: {
    orgId: ORG,
    principal: { userId: 'olga', role: 'owner' },
    identitySet: new Set(['user:olga']),
    externalAccess: slackAccess([]),
    editableAgentIds: new Set()
  },
  // Another organization's owner carrying alice's identity: the organization boundary still holds.
  mallory: {
    orgId: 'org_2',
    principal: { userId: 'alice', role: 'owner' },
    identitySet: new Set(['user:alice']),
    externalAccess: slackAccess([S1]),
    editableAgentIds: new Set([A1])
  }
} satisfies Record<string, ArtifactViewer>
type ViewerName = keyof typeof viewers
const VIEWERS = Object.keys(viewers) as ViewerName[]

const sharing = (patch: Partial<ArtifactSharing>): ArtifactSharing => ({
  orgId: ORG,
  ownerIdentity: 'user:alice',
  ownerIsMember: true,
  generalAccess: 'restricted',
  generalAccessRole: 'viewer',
  listed: false,
  editorsCanShare: true,
  externalProvider: null,
  externalScopeId: null,
  entries: [],
  folders: [],
  ...patch
})

const cases: Array<[string, ArtifactSharing, Partial<Record<ViewerName, ArtifactRole>>]> = [
  ['restricted, owned by alice', sharing({}), { alice: 'owner' }],
  ['restricted, owned by alice’s linked Slack identity', sharing({ ownerIdentity: 'slack:T1:UA' }), { alice: 'owner' }],
  // An unlinked owner holds nothing yet, and organization owners do not view it (D39).
  ['restricted, owned by an unlinked identity', sharing({ ownerIdentity: 'slack:T1:UZ', ownerIsMember: false }), {}],
  ['restricted with no owner', sharing({ ownerIdentity: null }), { olga: 'owner' }],
  // Organization owners stand in for a missing owner only where they can view it, as before (D21).
  [
    'no owner, Anyone in a conversation olga is not in',
    sharing({ ownerIdentity: null, generalAccess: 'conversation', externalProvider: 'slack', externalScopeId: S1 }),
    { bob: 'viewer' }
  ],
  [
    'no owner, the organization · Viewer',
    sharing({ ownerIdentity: null, generalAccess: 'organization' }),
    {
      alice: 'viewer',
      bob: 'viewer',
      vera: 'viewer',
      olga: 'owner'
    }
  ],
  [
    'restricted, bob on the list as editor',
    sharing({ entries: [{ principal: { kind: 'identity', identity: 'user:bob' }, role: 'editor' }] }),
    { alice: 'owner', bob: 'editor' }
  ],
  [
    'Anyone in the conversation · Viewer',
    sharing({ generalAccess: 'conversation', externalProvider: 'slack', externalScopeId: S1 }),
    { alice: 'owner', bob: 'viewer' }
  ],
  [
    'Anyone in the conversation · Editor of another channel',
    sharing({
      generalAccess: 'conversation',
      generalAccessRole: 'editor',
      externalProvider: 'slack',
      externalScopeId: S2
    }),
    { alice: 'owner' }
  ],
  [
    'the organization · Viewer',
    sharing({ generalAccess: 'organization' }),
    { alice: 'owner', bob: 'viewer', vera: 'viewer', olga: 'viewer' }
  ],
  [
    'the organization · Editor',
    sharing({ generalAccess: 'organization', generalAccessRole: 'editor' }),
    { alice: 'owner', bob: 'editor', vera: 'editor', olga: 'editor' }
  ],
  // The link is the token, which a member presents on the share page; the artifact id alone is not the link.
  [
    'Anyone with the link · Editor',
    sharing({ generalAccess: 'link', generalAccessRole: 'editor' }),
    { alice: 'owner' }
  ],
  [
    'Anyone with the link · Viewer, the organization as editor on the list',
    sharing({ generalAccess: 'link', entries: [{ principal: { kind: 'organization' }, role: 'editor' }] }),
    { alice: 'owner', bob: 'editor', vera: 'editor', olga: 'editor' }
  ],
  [
    'restricted, the channel as editor on the list',
    sharing({
      entries: [{ principal: { kind: 'conversation', provider: 'slack', scopeId: S1 }, role: 'editor' }]
    }),
    { alice: 'owner', bob: 'editor' }
  ],
  [
    'no owner, agent A1’s editors as editor',
    sharing({ ownerIdentity: null, entries: [{ principal: { kind: 'agentEditors', agentId: A1 }, role: 'editor' }] }),
    { bob: 'editor', olga: 'owner' }
  ],
  [
    'a viewer entry under an editor tier keeps the higher role',
    sharing({
      generalAccess: 'organization',
      generalAccessRole: 'editor',
      entries: [{ principal: { kind: 'identity', identity: 'user:bob' }, role: 'viewer' }]
    }),
    { alice: 'owner', bob: 'editor', vera: 'editor', olga: 'editor' }
  ]
]

describe('artifactRoleOf (artifacts.md §6.1)', () => {
  for (const [name, artifact, roles] of cases) {
    it(name, () => {
      const got = Object.fromEntries(
        VIEWERS.map((viewer) => [viewer, artifactRoleOf(artifact, viewers[viewer])]).filter(([, role]) => role)
      )
      expect(got).toEqual(roles)
    })
  }

  it('orders roles owner over editor over viewer', () => {
    expect(higherRole('viewer', 'editor')).toBe('editor')
    expect(higherRole('owner', 'editor')).toBe('owner')
    expect(higherRole(null, 'viewer')).toBe('viewer')
    expect(higherRole(null, null)).toBeNull()
  })

  it('keys each principal uniquely', () => {
    expect(principalKey({ kind: 'identity', identity: 'user:bob' })).toBe('identity:user:bob')
    expect(principalKey({ kind: 'organization' })).toBe('organization')
    expect(principalKey({ kind: 'conversation', provider: 'slack', scopeId: S1 })).toBe(`conversation:slack:${S1}`)
    expect(principalKey({ kind: 'agentEditors', agentId: A1 })).toBe(`agent-editors:${A1}`)
  })
})

describe('artifactCan (artifacts.md §6.1, D39, D40)', () => {
  const bobEditor = (editorsCanShare: boolean) =>
    sharing({ editorsCanShare, entries: [{ principal: { kind: 'identity', identity: 'user:bob' }, role: 'editor' }] })
  const allowed = (artifact: ArtifactSharing, viewer: ViewerName) =>
    Object.values(ArtifactPermission).filter((p: Permission) => artifactCan(p, artifact, viewers[viewer]))

  it('gives the owner everything', () => {
    expect(allowed(bobEditor(true), 'alice')).toEqual(Object.values(ArtifactPermission))
  })

  it('lets an editor change, rename, share and move while editors can share', () => {
    expect(allowed(bobEditor(true), 'bob')).toEqual([
      'view',
      'fork',
      'update',
      'rename',
      'add-to',
      'share',
      'move',
      'moderate-link'
    ])
    expect(allowed(bobEditor(false), 'bob')).toEqual(['view', 'fork', 'update', 'rename', 'add-to'])
  })

  it('lets a viewer view and fork only', () => {
    const artifact = sharing({ generalAccess: 'organization' })
    expect(allowed(artifact, 'bob')).toEqual(['view', 'fork'])
  })

  it('lets an organization owner delete and moderate links without a role, as moderation (D40)', () => {
    expect(allowed(sharing({}), 'olga')).toEqual(['delete', 'moderate-link'])
  })

  it('lets an organization owner manage an ownerless artifact they cannot view without viewing it (D21)', () => {
    const artifact = sharing({
      ownerIdentity: null,
      generalAccess: 'conversation',
      externalProvider: 'slack',
      externalScopeId: S1
    })
    expect(allowed(artifact, 'olga')).toEqual(['delete', 'transfer', 'moderate-link'])
  })

  it('lets an organization owner transfer an unlinked owner’s artifact without viewing it (D39)', () => {
    const artifact = sharing({ ownerIdentity: 'slack:T1:UZ', ownerIsMember: false })
    expect(allowed(artifact, 'olga')).toEqual(['delete', 'transfer', 'moderate-link'])
  })

  it('holds the organization boundary', () => {
    expect(allowed(sharing({ generalAccess: 'organization' }), 'mallory')).toEqual([])
  })
})

describe('folders (artifacts.md §6.1 rules 8 to 12, §15)', () => {
  const bob = { kind: 'identity', identity: 'user:bob' } as const
  const roles = (item: ArtifactSharing) =>
    Object.fromEntries(
      VIEWERS.map((viewer) => [viewer, artifactRoleOf(item, viewers[viewer])]).filter(([, role]) => role)
    )
  // vera's folder shared with bob as editor; alice's Restricted artifact inside it.
  const veraFolder = sharing({ ownerIdentity: 'user:vera', entries: [{ principal: bob, role: 'editor' }] })
  const inVeraFolder = (patch: Partial<ArtifactSharing> = {}) => sharing({ folders: [veraFolder], ...patch })

  it('gives what is in a folder what the folder gives, and the folder’s owner Editor (rules 9, 10)', () => {
    expect(roles(inVeraFolder())).toEqual({ alice: 'owner', bob: 'editor', vera: 'editor' })
  })

  it('never gives less than the folder: a viewer entry on the item keeps the folder’s Editor (rule 9)', () => {
    expect(roles(inVeraFolder({ entries: [{ principal: bob, role: 'viewer' }] })).bob).toBe('editor')
  })

  it('lets an item give more than its folder', () => {
    const item = inVeraFolder({ generalAccess: 'organization' })
    expect(roles(item)).toEqual({ alice: 'owner', bob: 'editor', vera: 'editor', olga: 'viewer' })
  })

  it('works each folder above out the same way, to the top', () => {
    const top = sharing({
      ownerIdentity: 'user:vera',
      generalAccess: 'conversation',
      externalProvider: 'slack',
      externalScopeId: S1
    })
    const middle = sharing({ ownerIdentity: 'user:alice' })
    expect(roles(sharing({ ownerIdentity: 'user:alice', folders: [middle, top] }))).toEqual({
      alice: 'owner',
      bob: 'viewer',
      vera: 'editor'
    })
  })

  it('lets organization owners stand in for a missing folder owner as Editor on its content (D21)', () => {
    expect(roles(sharing({ folders: [sharing({ ownerIdentity: null })] }))).toEqual({ alice: 'owner', olga: 'editor' })
  })

  it('makes an organization owner the stand-in for an ownerless item a folder lets them view (D21)', () => {
    const folder = sharing({ ownerIdentity: 'user:vera', generalAccess: 'organization' })
    const item = sharing({ ownerIdentity: null, generalAccess: 'link', folders: [folder] })
    expect(roles(item)).toEqual({ alice: 'viewer', bob: 'viewer', vera: 'editor', olga: 'owner' })
  })

  it('reads no folder past the protective cap', () => {
    const deep = (n: number) =>
      sharing({
        folders: [
          ...Array.from({ length: n - 1 }, () => sharing({ ownerIdentity: 'user:alice' })),
          sharing({ ownerIdentity: 'user:alice', entries: [{ principal: bob, role: 'viewer' }] })
        ]
      })
    expect(roles(deep(MAX_FOLDER_DEPTH)).bob).toBe('viewer')
    expect(roles(deep(MAX_FOLDER_DEPTH + 1)).bob).toBeUndefined()
  })

  it('lists in Shared with me only what names the viewer itself, not what a folder above gives', () => {
    expect(artifactInPlace('shared', inVeraFolder(), viewers.bob)).toBe(false)
    expect(artifactInPlace('shared', veraFolder, viewers.bob)).toBe(true)
    expect(artifactInPlace('mine', inVeraFolder(), viewers.vera)).toBe(false)
  })

  it('lets editors create and put things in a folder, and viewers not (rule 10)', () => {
    const folder = sharing({ ownerIdentity: 'user:vera', generalAccess: 'organization' })
    expect(artifactCan(ArtifactPermission.AddTo, folder, viewers.bob)).toBe(false)
    expect(artifactCan(ArtifactPermission.AddTo, veraFolder, viewers.bob)).toBe(true)
    expect(artifactCan(ArtifactPermission.AddTo, veraFolder, viewers.vera)).toBe(true)
  })

  it('lets only the owner, or organization owners as moderation, delete a folder (rule 12, D40)', () => {
    const deleters = VIEWERS.filter((viewer) => artifactCan(ArtifactPermission.Delete, veraFolder, viewers[viewer]))
    expect(deleters).toEqual(['vera', 'olga'])
    expect(artifactCan(ArtifactPermission.Delete, inVeraFolder(), viewers.vera)).toBe(false)
  })

  it('needs Move on the item and AddTo on the destination (rule 11)', () => {
    const bobsFolder = sharing({ ownerIdentity: 'user:bob' })
    const viewOnly = sharing({ ownerIdentity: 'user:vera', generalAccess: 'organization' })
    // A folder's editor may move another person's item out, to its owner's top level, or into a folder they edit.
    expect(moveRefusal(inVeraFolder(), null, viewers.bob)).toBeNull()
    expect(moveRefusal(inVeraFolder(), bobsFolder, viewers.bob)).toBeNull()
    expect(moveRefusal(inVeraFolder(), viewOnly, viewers.bob)).toBe('destination')
    // "Editors can share" off on the item stops editors, the folder's owner included, from moving it.
    expect(moveRefusal(inVeraFolder({ editorsCanShare: false }), null, viewers.bob)).toBe('item')
    expect(moveRefusal(inVeraFolder({ editorsCanShare: false }), null, viewers.vera)).toBe('item')
    expect(moveRefusal(inVeraFolder({ editorsCanShare: false }), bobsFolder, viewers.alice)).toBe('destination')
    expect(moveRefusal(sharing({ generalAccess: 'organization' }), null, viewers.bob)).toBe('item')
  })
})

describe('migratedSharing (artifacts.md §16.1)', () => {
  const legacy = (patch: Partial<LegacyArtifactAudience>): LegacyArtifactAudience => ({
    visibility: 'private',
    externalProvider: null,
    externalScopeId: null,
    editorsAgentId: null,
    ...patch
  })
  const org = legacy({ visibility: 'org' })
  const external = legacy({ visibility: 'external', externalProvider: 'slack', externalScopeId: S1 })
  const channel = { principal: { kind: 'conversation', provider: 'slack', scopeId: S1 }, role: 'editor' } as const
  const wholeOrg = { principal: { kind: 'organization' }, role: 'editor' } as const

  it('maps each audience', () => {
    expect(migratedSharing(legacy({}), null)).toEqual({
      generalAccess: 'restricted',
      generalAccessRole: 'viewer',
      listed: false,
      editorsCanShare: true,
      entries: []
    })
    expect(migratedSharing(org, null)).toEqual({
      generalAccess: 'organization',
      generalAccessRole: 'editor',
      listed: true,
      editorsCanShare: false,
      entries: []
    })
    expect(migratedSharing(external, null)).toEqual({
      generalAccess: 'conversation',
      generalAccessRole: 'editor',
      listed: false,
      editorsCanShare: false,
      entries: []
    })
    expect(migratedSharing(legacy({ visibility: 'editors', editorsAgentId: A1 }), null)).toEqual({
      generalAccess: 'restricted',
      generalAccessRole: 'viewer',
      listed: false,
      editorsCanShare: true,
      entries: [{ principal: { kind: 'agentEditors', agentId: A1 }, role: 'editor' }]
    })
  })

  it('makes a live public latest link Anyone with the link · Viewer, moving a wider audience onto the list', () => {
    expect(migratedSharing(legacy({}), 'public')).toMatchObject({ generalAccess: 'link', entries: [] })
    expect(migratedSharing(org, 'public')).toEqual({
      generalAccess: 'link',
      generalAccessRole: 'viewer',
      listed: false,
      editorsCanShare: false,
      entries: [wholeOrg]
    })
    expect(migratedSharing(external, 'public')).toMatchObject({ generalAccess: 'link', entries: [channel] })
  })

  it('merges a live org latest link by the rules below §16.1’s table', () => {
    expect(migratedSharing(legacy({}), 'org')).toEqual({
      generalAccess: 'organization',
      generalAccessRole: 'viewer',
      listed: false,
      editorsCanShare: true,
      entries: []
    })
    expect(migratedSharing(org, 'org')).toEqual(migratedSharing(org, null))
    expect(migratedSharing(external, 'org')).toEqual({
      generalAccess: 'organization',
      generalAccessRole: 'viewer',
      listed: false,
      editorsCanShare: false,
      entries: [channel]
    })
  })
})

describe('older clients’ writes (artifacts.md §4.1 Compatibility)', () => {
  const state = (patch: Partial<SharingState> = {}): SharingState => ({
    generalAccess: 'restricted',
    generalAccessRole: 'viewer',
    listed: false,
    editorsCanShare: true,
    entries: [],
    externalProvider: null,
    externalScopeId: null,
    ...patch
  })
  const orgEditors = state({ generalAccess: 'organization', generalAccessRole: 'editor', listed: true })
  const channelEditors = state({
    generalAccess: 'conversation',
    generalAccessRole: 'editor',
    externalProvider: 'slack',
    externalScopeId: S1
  })

  it('makes a public latest link Anyone with the link · Viewer and keeps the editors it widens past', () => {
    expect(sharingAfterLatestLink(orgEditors, 'public')).toMatchObject({
      generalAccess: 'link',
      generalAccessRole: 'viewer',
      entries: [{ principal: { kind: 'organization' }, role: 'editor' }]
    })
    expect(sharingAfterLatestLink(channelEditors, 'public').entries).toEqual([
      { principal: { kind: 'conversation', provider: 'slack', scopeId: S1 }, role: 'editor' }
    ])
    expect(sharingAfterLatestLink(state(), 'public')).toMatchObject({ generalAccess: 'link', entries: [] })
    // A viewer tier is kept too: the link gives a member nothing by the artifact's id (artifactRoleOf).
    expect(sharingAfterLatestLink(state({ generalAccess: 'organization' }), 'public').entries).toEqual([
      { principal: { kind: 'organization' }, role: 'viewer' }
    ])
  })

  it('makes an org latest link the unlisted organization tier, and turning a link off narrows only what it gave', () => {
    const viaOrgLink = sharingAfterLatestLink(state(), 'org')
    expect(viaOrgLink).toMatchObject({ generalAccess: 'organization', generalAccessRole: 'viewer', listed: false })
    expect(sharingAfterLatestLink(viaOrgLink, null).generalAccess).toBe('restricted')
    expect(sharingAfterLatestLink(sharingAfterLatestLink(orgEditors, 'public'), null)).toMatchObject({
      generalAccess: 'restricted',
      entries: [{ principal: { kind: 'organization' }, role: 'editor' }]
    })
    expect(sharingAfterLatestLink(orgEditors, null)).toEqual(orgEditors)
  })

  it('maps an audience write: org is members as editors, private is Restricted', () => {
    expect(sharingAfterAudienceWrite(state(), 'org')).toMatchObject({
      generalAccess: 'organization',
      generalAccessRole: 'editor',
      listed: true,
      editorsCanShare: false
    })
    expect(sharingAfterAudienceWrite(orgEditors, 'private').generalAccess).toBe('restricted')
    const linked = sharingAfterLatestLink(state(), 'public')
    expect(sharingAfterAudienceWrite(linked, 'org').entries).toEqual([
      { principal: { kind: 'organization' }, role: 'editor' }
    ])
    expect(sharingAfterAudienceWrite(sharingAfterAudienceWrite(linked, 'org'), 'private').entries).toEqual([])
  })

  it('never lowers an entry’s role when adding it again', () => {
    const editor = { principal: { kind: 'organization' }, role: 'editor' } as const
    expect(withEntry([editor], { principal: { kind: 'organization' }, role: 'viewer' })).toEqual([editor])
  })
})

describe('the share dialog’s writes (artifacts.md §6.2, §6.4)', () => {
  const base: SharingState = {
    generalAccess: 'organization',
    generalAccessRole: 'editor',
    listed: true,
    editorsCanShare: true,
    entries: [],
    externalProvider: null,
    externalScopeId: null
  }
  const ana = { principal: { kind: 'identity', identity: 'user:ana' }, role: 'editor' } as const
  const ben = { principal: { kind: 'identity', identity: 'user:ben' }, role: 'viewer' } as const

  it('sets an entry’s role up or down, and removes it by key', () => {
    expect(withEntryRole([ana], { ...ana, role: 'viewer' })).toEqual([{ ...ana, role: 'viewer' }])
    expect(withEntryRole([ana], ben)).toEqual([ana, ben])
    expect(withoutEntry([ana, ben], principalKey(ana.principal))).toEqual([ben])
    expect(withoutEntry([ana], 'organization')).toEqual([ana])
  })

  it('sets general access as asked: no role for Restricted, listed only for the organization', () => {
    expect(withGeneralAccess(base, { tier: 'restricted', role: 'editor', listed: true })).toMatchObject({
      generalAccess: 'restricted',
      generalAccessRole: 'viewer',
      listed: false
    })
    expect(withGeneralAccess(base, { tier: 'link', role: 'editor', listed: true })).toMatchObject({
      generalAccess: 'link',
      generalAccessRole: 'editor',
      listed: false
    })
    expect(withGeneralAccess(base, { tier: 'organization', role: 'viewer', listed: false })).toMatchObject({
      generalAccess: 'organization',
      generalAccessRole: 'viewer',
      listed: false
    })
  })

  it('takes the new owner off the list and keeps the old one as an editor', () => {
    expect(entriesAfterTransfer([{ ...ben, role: 'editor' }], 'user:ana', 'user:ben')).toEqual([
      { principal: { kind: 'identity', identity: 'user:ana' }, role: 'editor' }
    ])
    expect(entriesAfterTransfer([ben], null, 'user:ben')).toEqual([])
    expect(entriesAfterTransfer([{ ...ana, role: 'viewer' }, ben], 'user:ana', 'user:ben')).toEqual([ana])
  })

  it('tells a write that changes nothing, whatever the entries’ order', () => {
    expect(sameSharing({ ...base, entries: [ana, ben] }, { ...base, entries: [ben, ana] })).toBe(true)
    expect(sameSharing({ ...base, entries: [ana] }, { ...base, entries: [{ ...ana, role: 'viewer' }] })).toBe(false)
    expect(sameSharing(base, { ...base, listed: false })).toBe(false)
    expect(
      sameSharing(sharingAfterLatestLink({ ...base, generalAccess: 'link' }, 'public'), {
        ...base,
        generalAccess: 'link'
      })
    ).toBe(true)
  })

  it('accepts a chat identity by shape only', () => {
    expect(isChatIdentity('slack:T0EXAMPLE:U0EXAMPLE')).toBe(true)
    expect(isChatIdentity('feishu:cn:cli_example:on_example')).toBe(true)
    expect(isChatIdentity('googlechat:global:users/123')).toBe(true)
    expect(isChatIdentity('slack:U0EXAMPLE')).toBe(false)
    expect(isChatIdentity('user:abc:def')).toBe(false)
    expect(isChatIdentity('slack:T0EXAMPLE: U0')).toBe(false)
    expect(isChatIdentity('Slack:T0EXAMPLE:U0')).toBe(false)
    expect(isChatIdentity(`slack:T:${'u'.repeat(600)}`)).toBe(false)
  })
})
