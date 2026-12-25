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

// alice links a Slack identity; bob is in channel S1 and edits agent A1; vera has a folder; olga owns the organization.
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
    principal: { userId: 'vera', role: 'collaborator' },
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
  editorsCanShare: false,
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

  it('gives the owner everything but the retired editors-can-share switch (D42)', () => {
    expect(allowed(bobEditor(false), 'alice')).toEqual(
      Object.values(ArtifactPermission).filter((p) => p !== ArtifactPermission.SetEditorsCanShare)
    )
  })

  it('lets an editor change, rename and move but never share, whatever a stored switch says (D42)', () => {
    const editor = ['view', 'fork', 'update', 'rename', 'add-to', 'move']
    expect(allowed(bobEditor(false), 'bob')).toEqual(editor)
    expect(allowed(bobEditor(true), 'bob')).toEqual(editor)
  })

  it('lets nobody switch editors-can-share on, the owner and organization owners included (D42)', () => {
    for (const viewer of VIEWERS) {
      expect(artifactCan(ArtifactPermission.SetEditorsCanShare, bobEditor(true), viewers[viewer])).toBe(false)
    }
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

  it('leaves an organization Viewer reading and having an agent revise, on what they own too', () => {
    const readOnly = { ...viewers.alice, principal: { userId: 'alice', role: 'viewer' } } satisfies ArtifactViewer
    const kept = (artifact: ArtifactSharing) =>
      Object.values(ArtifactPermission).filter((p: Permission) => artifactCan(p, artifact, readOnly))
    expect(kept(sharing({}))).toEqual(['view', 'update'])
    expect(kept(sharing({ ownerIdentity: 'user:bob', generalAccess: 'organization' }))).toEqual(['view'])
    expect(kept(sharing({ ownerIdentity: 'user:bob' }))).toEqual([])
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

  it('inherits named ownership but never reapplies ancestor General access', () => {
    const top = sharing({
      ownerIdentity: 'user:vera',
      generalAccess: 'conversation',
      externalProvider: 'slack',
      externalScopeId: S1
    })
    const middle = sharing({ ownerIdentity: 'user:alice' })
    expect(roles(sharing({ ownerIdentity: 'user:alice', folders: [middle, top] }))).toEqual({
      alice: 'owner',
      vera: 'editor'
    })
  })

  it('lets organization owners stand in for a missing folder owner as Editor on its content (D21)', () => {
    expect(roles(sharing({ folders: [sharing({ ownerIdentity: null })] }))).toEqual({ alice: 'owner', olga: 'editor' })
  })

  it('does not let an ancestor tier bypass an ownerless item’s explicit link tier', () => {
    const folder = sharing({ ownerIdentity: 'user:vera', generalAccess: 'organization' })
    const item = sharing({ ownerIdentity: null, generalAccess: 'link', folders: [folder] })
    expect(roles(item)).toEqual({ vera: 'editor' })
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

  it('lists in All my top level and what is shared with me, not what is in my folders (D59)', () => {
    const own = { ownerIdentity: 'user:alice' }
    const inOwnFolder = { ...own, folders: [sharing(own)] }
    expect(artifactInPlace('all', sharing(own), viewers.alice)).toBe(true)
    expect(artifactInPlace('mine', sharing(inOwnFolder), viewers.alice)).toBe(true)
    expect(artifactInPlace('all', sharing(inOwnFolder), viewers.alice)).toBe(false)
    expect(artifactInPlace('all', veraFolder, viewers.bob)).toBe(true)
    expect(artifactInPlace('all', inVeraFolder(), viewers.bob)).toBe(false)
    expect(artifactInPlace('all', sharing(own), viewers.bob)).toBe(false)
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
    // Any editor moves, the folder's owner included, though no editor shares (D42).
    expect(moveRefusal(inVeraFolder(), null, viewers.vera)).toBeNull()
    expect(artifactCan(ArtifactPermission.Share, inVeraFolder(), viewers.bob)).toBe(false)
    expect(artifactCan(ArtifactPermission.Share, inVeraFolder(), viewers.vera)).toBe(false)
    expect(moveRefusal(inVeraFolder(), bobsFolder, viewers.alice)).toBe('destination')
    expect(moveRefusal(sharing({ generalAccess: 'organization' }), null, viewers.bob)).toBe('item')
  })

  it('lists every organization-tier item under Organization, whatever its stored listed says (D43)', () => {
    for (const listed of [true, false]) {
      expect(artifactInPlace('org', sharing({ generalAccess: 'organization', listed }), viewers.bob)).toBe(true)
      expect(artifactInPlace('org', sharing({ generalAccess: 'link', listed }), viewers.bob)).toBe(false)
    }
    expect(artifactInPlace('org', sharing({ generalAccess: 'organization' }), viewers.mallory)).toBe(false)
  })

  it('lists the organization tier in Shared with me too, unless it is the viewer’s own (D47)', () => {
    const veraOrg = sharing({ ownerIdentity: 'user:vera', generalAccess: 'organization' })
    expect(artifactInPlace('shared', veraOrg, viewers.bob)).toBe(true)
    expect(artifactInPlace('shared', veraOrg, viewers.vera)).toBe(false)
    expect(artifactInPlace('shared', veraOrg, viewers.mallory)).toBe(false)
    // An item gets there by its own general access, not an organization-wide folder above it (§15).
    const inOrgFolder = sharing({ ownerIdentity: 'user:vera', folders: [veraOrg] })
    expect(artifactInPlace('shared', inOrgFolder, viewers.bob)).toBe(false)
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
  const off = { listed: false, editorsCanShare: false }

  it('maps each audience, with both switches off (D42, D43)', () => {
    expect(migratedSharing(legacy({}), null)).toEqual({
      generalAccess: 'restricted',
      generalAccessRole: 'viewer',
      ...off,
      entries: []
    })
    expect(migratedSharing(org, null)).toEqual({
      generalAccess: 'organization',
      generalAccessRole: 'editor',
      ...off,
      entries: []
    })
    expect(migratedSharing(external, null)).toEqual({
      generalAccess: 'conversation',
      generalAccessRole: 'editor',
      ...off,
      entries: []
    })
    expect(migratedSharing(legacy({ visibility: 'external' }), null)).toMatchObject({ generalAccess: 'restricted' })
    expect(migratedSharing(legacy({ visibility: 'editors', editorsAgentId: A1 }), null)).toEqual({
      generalAccess: 'restricted',
      generalAccessRole: 'viewer',
      ...off,
      entries: [{ principal: { kind: 'agentEditors', agentId: A1 }, role: 'editor' }]
    })
  })

  it('makes a live public latest link Anyone with the link · Viewer, adding no group to the list (D44)', () => {
    const link = { generalAccess: 'link', generalAccessRole: 'viewer', ...off, entries: [] }
    expect(migratedSharing(legacy({}), 'public')).toEqual(link)
    expect(migratedSharing(org, 'public')).toEqual(link)
    expect(migratedSharing(external, 'public')).toEqual(link)
    expect(migratedSharing(legacy({ visibility: 'editors', editorsAgentId: A1 }), 'public').entries).toEqual([
      { principal: { kind: 'agentEditors', agentId: A1 }, role: 'editor' }
    ])
  })

  it('makes a live org latest link the organization tier, adding no group to the list (D44)', () => {
    const orgTier = { generalAccess: 'organization', generalAccessRole: 'viewer', ...off, entries: [] }
    expect(migratedSharing(legacy({}), 'org')).toEqual(orgTier)
    expect(migratedSharing(org, 'org')).toEqual(migratedSharing(org, null))
    expect(migratedSharing(external, 'org')).toEqual(orgTier)
  })
})

describe('older clients’ writes (artifacts.md §4.1 Compatibility)', () => {
  const state = (patch: Partial<SharingState> = {}): SharingState => ({
    generalAccess: 'restricted',
    generalAccessRole: 'viewer',
    listed: false,
    editorsCanShare: false,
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

  it('makes a public latest link Anyone with the link · Viewer, putting no group on the list (D44)', () => {
    expect(sharingAfterLatestLink(orgEditors, 'public')).toEqual({
      ...orgEditors,
      generalAccess: 'link',
      generalAccessRole: 'viewer'
    })
    expect(sharingAfterLatestLink(channelEditors, 'public')).toMatchObject({ generalAccess: 'link', entries: [] })
    expect(sharingAfterLatestLink(state(), 'public')).toMatchObject({ generalAccess: 'link', entries: [] })
    const linked = state({ generalAccess: 'link', generalAccessRole: 'editor' })
    expect(sharingAfterLatestLink(linked, 'public')).toBe(linked)
  })

  it('makes an org latest link the organization tier, and turning a link off narrows only Anyone with the link', () => {
    const viaOrgLink = sharingAfterLatestLink(state(), 'org')
    expect(viaOrgLink).toMatchObject({ generalAccess: 'organization', generalAccessRole: 'viewer', entries: [] })
    expect(sharingAfterLatestLink(orgEditors, 'org')).toBe(orgEditors)
    // The organization tier stays when the link goes: it is General access, not the link (D44).
    expect(sharingAfterLatestLink(viaOrgLink, null)).toEqual(viaOrgLink)
    expect(sharingAfterLatestLink(sharingAfterLatestLink(orgEditors, 'public'), null)).toMatchObject({
      generalAccess: 'restricted',
      generalAccessRole: 'viewer',
      entries: []
    })
    expect(sharingAfterLatestLink(orgEditors, null)).toEqual(orgEditors)
    expect(sharingAfterLatestLink(channelEditors, null)).toEqual(channelEditors)
  })

  it('maps an audience write as one choice: org is the organization · Editor, private is Restricted (D44)', () => {
    expect(sharingAfterAudienceWrite(state(), 'org')).toMatchObject({
      generalAccess: 'organization',
      generalAccessRole: 'editor',
      entries: []
    })
    expect(sharingAfterAudienceWrite(orgEditors, 'private')).toMatchObject({
      generalAccess: 'restricted',
      generalAccessRole: 'viewer'
    })
    const linked = sharingAfterLatestLink(state(), 'public')
    expect(sharingAfterAudienceWrite(linked, 'org')).toMatchObject({
      generalAccess: 'organization',
      generalAccessRole: 'editor',
      entries: []
    })
    expect(sharingAfterAudienceWrite(linked, 'private')).toMatchObject({ generalAccess: 'restricted', entries: [] })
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
    editorsCanShare: false,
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

  it('sets general access as asked: no role for Restricted, the organization always listed (D43)', () => {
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
      listed: true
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

describe('a meeting’s notes members (meeting-notetaker.md §6)', () => {
  const notes = sharing({ ownerIdentity: null, ownerIsMember: false, readers: ['user:bob'] })

  it('gives a listed member the viewer role, beside organization owners', () => {
    expect(Object.fromEntries(VIEWERS.map((name) => [name, artifactRoleOf(notes, viewers[name])]))).toEqual({
      alice: null,
      bob: 'viewer',
      vera: null,
      olga: 'owner',
      mallory: null
    })
  })

  it('lets them view and nothing an editor or owner may do, and is not inherited from a folder', () => {
    const bob = viewers.bob
    expect(artifactCan(ArtifactPermission.View, notes, bob)).toBe(true)
    for (const permission of [
      ArtifactPermission.Update,
      ArtifactPermission.Rename,
      ArtifactPermission.Share,
      ArtifactPermission.Move,
      ArtifactPermission.Delete,
      ArtifactPermission.TransferOwnership,
      ArtifactPermission.ModerateLink
    ]) {
      expect([permission, artifactCan(permission, notes, bob)]).toEqual([permission, false])
    }
    const inside = sharing({
      ownerIdentity: null,
      ownerIsMember: false,
      folders: [{ ...notes, readers: ['user:bob'] }]
    })
    expect(artifactRoleOf(inside, bob)).toBeNull()
  })

  it('opens unlisted notes to every member as a viewer, in nobody’s place but organization owners’, and lets nobody share them', () => {
    const open = sharing({ ...notes, folders: [], generalAccess: 'organization', unlisted: true })
    expect(Object.fromEntries(VIEWERS.map((name) => [name, artifactRoleOf(open, viewers[name])]))).toEqual({
      alice: 'viewer',
      bob: 'viewer',
      vera: 'viewer',
      olga: 'owner',
      mallory: null
    })
    const places = (name: ViewerName) =>
      (['mine', 'shared', 'org'] as const).filter((place) => artifactInPlace(place, open, viewers[name]))
    expect(Object.fromEntries(VIEWERS.map((name) => [name, places(name)]))).toEqual({
      alice: [],
      bob: [],
      vera: [],
      olga: ['mine'],
      mallory: []
    })
    for (const permission of [ArtifactPermission.Share, ArtifactPermission.TransferOwnership])
      expect(artifactCan(permission, open, viewers.olga)).toBe(false)
    expect(artifactCan(ArtifactPermission.Delete, open, viewers.olga)).toBe(true)
  })
})
