import { describe, expect, it } from 'vitest'
import {
  ArtifactAction,
  agentCanReachArtifact,
  artifactAudienceFromSession,
  canActOnArtifact,
  canRevokeArtifactShare,
  canViewArtifact,
  isArtifactOwner,
  isNotesFolderKind,
  isNotesOfRun,
  notesFolderKindOf,
  type ArtifactAudience,
  type ArtifactInitiator,
  type ArtifactOriginSession,
  type ArtifactReachSession,
  type ArtifactViewer
} from './artifact-policy.js'
import type { SessionExternalAccessSnapshot } from '../persistence/ports.js'

const ORG = 'org_1'
const OTHER_ORG = 'org_2'
const A1 = 'a1a1a1a1-1111-4111-8111-111111111111'
const A2 = 'a2a2a2a2-2222-4222-8222-222222222222'
const GONE = 'a9a9a9a9-9999-4999-8999-999999999999'
const S1 = '51515151-1111-4111-8111-111111111111'

const slackAccess = (allowed: string[]): SessionExternalAccessSnapshot => ({
  policies: [{ provider: 'slack', readFenceRev: null }],
  allowedScopes: allowed.map((id) => ({ id, aclRevision: 0n })),
  decisionAt: new Date(0)
})

// alice links a Slack identity; bob is in the channel and edits A1; vera has the viewer role; olga owns the organization.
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
    editableAgentIds: new Set([A1, A2])
  },
  // Another organization's owner carrying alice's identity: the organization boundary still holds.
  mallory: {
    orgId: OTHER_ORG,
    principal: { userId: 'alice', role: 'owner' },
    identitySet: new Set(['user:alice']),
    externalAccess: slackAccess([S1]),
    editableAgentIds: new Set([A1])
  }
} satisfies Record<string, ArtifactViewer>
type ViewerName = keyof typeof viewers
const VIEWERS = Object.keys(viewers) as ViewerName[]

const audience = (patch: Partial<ArtifactAudience>): ArtifactAudience => ({
  orgId: ORG,
  visibility: 'org',
  ownerIdentity: null,
  externalProvider: null,
  externalScopeId: null,
  editorsAgentId: null,
  ...patch
})

const artifacts = {
  privateAlice: audience({ visibility: 'private', ownerIdentity: 'user:alice' }),
  privateTuple: audience({ visibility: 'private', ownerIdentity: 'slack:T1:UA' }),
  privateOwnerless: audience({ visibility: 'private' }),
  orgAlice: audience({ visibility: 'org', ownerIdentity: 'user:alice' }),
  orgVera: audience({ visibility: 'org', ownerIdentity: 'user:vera' }),
  orgOwnerless: audience({ visibility: 'org' }),
  externalAlice: audience({
    visibility: 'external',
    ownerIdentity: 'user:alice',
    externalProvider: 'slack',
    externalScopeId: S1
  }),
  externalNoPolicy: audience({ visibility: 'external', externalProvider: 'github', externalScopeId: S1 }),
  editorsA1: audience({ visibility: 'editors', editorsAgentId: A1 }),
  editorsGone: audience({ visibility: 'editors', editorsAgentId: GONE })
}
type ArtifactName = keyof typeof artifacts

describe('canViewArtifact (artifacts.md §6)', () => {
  // Each row lists exactly the viewers who see the artifact.
  const table: Record<ArtifactName, ViewerName[]> = {
    privateAlice: ['alice'],
    privateTuple: ['alice'],
    privateOwnerless: ['olga'],
    orgAlice: ['alice', 'bob', 'vera', 'olga'],
    orgVera: ['alice', 'bob', 'vera', 'olga'],
    orgOwnerless: ['alice', 'bob', 'vera', 'olga'],
    externalAlice: ['bob'],
    externalNoPolicy: [],
    editorsA1: ['bob', 'olga'],
    editorsGone: ['olga']
  }
  for (const [name, seen] of Object.entries(table) as Array<[ArtifactName, ViewerName[]]>) {
    it(`${name} is visible to ${seen.join(', ') || 'no one'}`, () => {
      for (const viewer of VIEWERS) {
        expect(canViewArtifact(artifacts[name], viewers[viewer]), viewer).toBe(seen.includes(viewer))
      }
    })
  }

  it('denies external and editors artifacts when the decision inputs were not read', () => {
    const bare: ArtifactViewer = {
      orgId: ORG,
      principal: { userId: 'bob', role: 'collaborator' },
      identitySet: new Set()
    }
    expect(canViewArtifact(artifacts.externalAlice, bare)).toBe(false)
    expect(canViewArtifact(artifacts.editorsA1, bare)).toBe(false)
    expect(canViewArtifact(artifacts.orgOwnerless, bare)).toBe(true)
  })
})

describe('canActOnArtifact (artifacts.md §6.3)', () => {
  const ACTIONS = [
    ArtifactAction.View,
    ArtifactAction.ShareOrg,
    ArtifactAction.SharePublic,
    ArtifactAction.Rename,
    ArtifactAction.ChangeAudience,
    ArtifactAction.RevokeShare,
    ArtifactAction.Delete,
    ArtifactAction.Update
  ] as const
  // One letter per action in ACTIONS order: view, org share, public share, rename, audience, revoke, delete, update.
  const table: Array<[ArtifactName, ViewerName, string]> = [
    ['privateAlice', 'alice', 'TTTTTTTT'],
    ['privateTuple', 'alice', 'TTTTTTTT'],
    // An organization owner who cannot view keeps moderation, and may update without gaining a view.
    ['privateAlice', 'olga', 'FFFFFTTT'],
    ['privateAlice', 'bob', 'FFFFFFFF'],
    ['privateOwnerless', 'olga', 'TTTTTTTT'],
    ['privateOwnerless', 'alice', 'FFFFFFFF'],
    ['orgAlice', 'bob', 'TTFFFFFT'],
    ['orgAlice', 'vera', 'TTFFFFFT'],
    ['orgAlice', 'olga', 'TTTTTTTT'],
    // Ownership, not role: a viewer-role owner keeps owner rights.
    ['orgVera', 'vera', 'TTTTTTTT'],
    ['orgOwnerless', 'alice', 'TTFFFFFT'],
    ['orgOwnerless', 'olga', 'TTTTTTTT'],
    // The owner keeps owner rights without channel access, except updating (§7.4); only private and org audiences change.
    ['externalAlice', 'alice', 'FFTTFTTF'],
    ['externalAlice', 'bob', 'TTFFFFFT'],
    ['externalAlice', 'olga', 'FFFFFTTT'],
    ['editorsA1', 'olga', 'TTTTFTTT'],
    ['editorsA1', 'bob', 'TTFFFFFT'],
    ['editorsGone', 'olga', 'TTTTFTTT'],
    ['editorsGone', 'bob', 'FFFFFFFF'],
    ['privateAlice', 'mallory', 'FFFFFFFF'],
    ['orgOwnerless', 'mallory', 'FFFFFFFF']
  ]
  it.each(table)('%s as %s is %s', (name, viewer, expected) => {
    const actual = ACTIONS.map((action) => (canActOnArtifact(action, artifacts[name], viewers[viewer]) ? 'T' : 'F'))
    expect(actual.join('')).toBe(expected)
  })

  it.each(table)('%s as %s may reset a link exactly when they may turn links off', (name, viewer) => {
    expect(canActOnArtifact(ArtifactAction.ResetShare, artifacts[name], viewers[viewer])).toBe(
      canActOnArtifact(ArtifactAction.RevokeShare, artifacts[name], viewers[viewer])
    )
  })

  it('names the owner by identity-set membership only', () => {
    expect(isArtifactOwner(artifacts.privateTuple, viewers.alice.identitySet)).toBe(true)
    expect(isArtifactOwner(artifacts.privateOwnerless, viewers.olga.identitySet)).toBe(false)
  })
})

describe('canRevokeArtifactShare (artifacts.md §6.3)', () => {
  const byBob = { enabledByIdentity: 'user:bob' }
  const byVera = { enabledByIdentity: 'user:vera' }

  it('lets the member who last turned the link on turn it off beside the owner and organization owners, even without viewing', () => {
    expect(canRevokeArtifactShare(artifacts.orgAlice, byBob, viewers.bob)).toBe(true)
    expect(canRevokeArtifactShare(artifacts.orgAlice, byVera, viewers.bob)).toBe(false)
    expect(canRevokeArtifactShare(artifacts.orgAlice, byBob, viewers.alice)).toBe(true)
    expect(canRevokeArtifactShare(artifacts.orgAlice, byBob, viewers.olga)).toBe(true)
    // Narrowed away from Bob after he shared it: revoking only narrows access, so it stays his to revoke.
    expect(canViewArtifact(artifacts.privateAlice, viewers.bob)).toBe(false)
    expect(canRevokeArtifactShare(artifacts.privateAlice, byBob, viewers.bob)).toBe(true)
    expect(canRevokeArtifactShare(artifacts.privateAlice, byBob, viewers.vera)).toBe(false)
  })

  it('holds the organization boundary for a creator identity too', () => {
    expect(canRevokeArtifactShare(artifacts.orgOwnerless, { enabledByIdentity: 'user:alice' }, viewers.mallory)).toBe(
      false
    )
  })
})

describe('agentCanReachArtifact (artifacts.md §7.2)', () => {
  const session = (patch: Partial<ArtifactReachSession>): ArtifactReachSession => ({
    orgId: ORG,
    agentId: A1,
    visibility: 'org',
    externalProvider: null,
    externalScopeId: null,
    externalResolution: null,
    ...patch
  })
  const settledS1 = { visibility: 'external', externalProvider: 'slack', externalScopeId: S1 } as const
  const table: Array<[string, ArtifactReachSession, ArtifactViewer | undefined, ArtifactName[]]> = [
    [
      'a private session reaches what its owner can view',
      session({ visibility: 'private' }),
      viewers.alice,
      ['privateAlice', 'privateTuple', 'orgAlice', 'orgVera', 'orgOwnerless']
    ],
    [
      "an organization owner's private session reaches what they can view",
      session({ visibility: 'private' }),
      viewers.olga,
      ['privateOwnerless', 'orgAlice', 'orgVera', 'orgOwnerless', 'editorsA1', 'editorsGone']
    ],
    ['a private session with no member owner reaches nothing', session({ visibility: 'private' }), undefined, []],
    [
      "a private session never borrows another organization's owner",
      session({ visibility: 'private' }),
      viewers.mallory,
      []
    ],
    ['an org session reaches org artifacts', session({}), undefined, ['orgAlice', 'orgVera', 'orgOwnerless']],
    [
      'a schedule session reaches org artifacts only, whatever its schedule’s setting',
      session({ visibility: 'schedule' }),
      undefined,
      ['orgAlice', 'orgVera', 'orgOwnerless']
    ],
    [
      'an editors session reaches org artifacts and its own agent’s editors artifacts',
      session({ visibility: 'editors' }),
      undefined,
      ['orgAlice', 'orgVera', 'orgOwnerless', 'editorsA1']
    ],
    [
      'an editors session of another agent reaches only org artifacts',
      session({ visibility: 'editors', agentId: A2 }),
      undefined,
      ['orgAlice', 'orgVera', 'orgOwnerless']
    ],
    [
      'an external session reaches only its own scope',
      session({ ...settledS1, externalResolution: 'settled' }),
      undefined,
      ['externalAlice']
    ],
    [
      'an unresolved external session reaches nothing',
      session({ ...settledS1, externalResolution: 'pending' }),
      undefined,
      []
    ],
    ["another organization's session reaches nothing", session({ orgId: OTHER_ORG }), undefined, []]
  ]
  it.each(table)('%s', (_label, reach, owner, expected) => {
    const reached = (Object.keys(artifacts) as ArtifactName[]).filter((name) =>
      agentCanReachArtifact(artifacts[name], reach, owner)
    )
    expect(reached).toEqual(expected)
  })
})

describe('artifactAudienceFromSession (artifacts.md §6.1)', () => {
  const origin = (patch: Partial<ArtifactOriginSession>): ArtifactOriginSession => ({
    orgId: ORG,
    agentId: A1,
    visibility: 'org',
    ownerIdentity: null,
    externalProvider: null,
    externalScopeId: null,
    externalResolution: null,
    ...patch
  })
  const member: ArtifactInitiator = { kind: 'member', userId: 'alice' }
  const nonMember: ArtifactInitiator = { kind: 'nonMember' }
  const targeted = (createdByUserId: string | null): ArtifactInitiator => ({
    kind: 'trigger',
    createdByUserId,
    headless: false
  })
  const headless = (createdByUserId: string | null): ArtifactInitiator => ({
    kind: 'trigger',
    createdByUserId,
    headless: true
  })
  const external = (resolution: 'settled' | 'pending') =>
    origin({ visibility: 'external', externalProvider: 'slack', externalScopeId: S1, externalResolution: resolution })
  const slackScope = { externalProvider: 'slack', externalScopeId: S1 }
  const table: Array<[string, ArtifactOriginSession, ArtifactInitiator, Partial<ArtifactAudience>]> = [
    [
      'a private session keeps its owner, linked or not',
      origin({ visibility: 'private', ownerIdentity: 'slack:T1:UA' }),
      nonMember,
      { visibility: 'private', ownerIdentity: 'slack:T1:UA' }
    ],
    [
      'a private session with no owner leaves organization owners',
      origin({ visibility: 'private' }),
      member,
      { visibility: 'private' }
    ],
    ['an org session started by a member', origin({}), member, { visibility: 'org', ownerIdentity: 'user:alice' }],
    ['an org session started by a non-member has no owner', origin({}), nonMember, { visibility: 'org' }],
    [
      'an external session copies its scope',
      external('settled'),
      member,
      { visibility: 'external', ownerIdentity: 'user:alice', ...slackScope }
    ],
    [
      'an external session started by a guest has no owner',
      external('settled'),
      nonMember,
      { visibility: 'external', ...slackScope }
    ],
    [
      'an unresolved external session narrows to the owner',
      external('pending'),
      member,
      { visibility: 'private', ownerIdentity: 'user:alice' }
    ],
    [
      'an unresolved external session with no owner leaves organization owners',
      external('pending'),
      nonMember,
      { visibility: 'private' }
    ],
    [
      'an editors session records its agent and no owner',
      origin({ visibility: 'editors', ownerIdentity: 'email:outside@example.test' }),
      member,
      { visibility: 'editors', editorsAgentId: A1 }
    ],
    [
      'a targeted trigger is owned by its creator',
      origin({}),
      targeted('u1'),
      { visibility: 'org', ownerIdentity: 'user:u1' }
    ],
    ['a targeted trigger whose creator is gone has no owner', origin({}), targeted(null), { visibility: 'org' }],
    [
      'a targeted trigger into an external conversation copies the scope',
      external('settled'),
      targeted('u1'),
      { visibility: 'external', ownerIdentity: 'user:u1', ...slackScope }
    ],
    [
      'a trigger delivered into a private conversation follows that session',
      origin({ visibility: 'private', ownerIdentity: 'user:dm-owner' }),
      targeted('u1'),
      { visibility: 'private', ownerIdentity: 'user:dm-owner' }
    ],
    [
      'a headless trigger is private to its creator',
      origin({}),
      headless('u1'),
      { visibility: 'private', ownerIdentity: 'user:u1' }
    ],
    [
      'a headless trigger whose creator is gone leaves organization owners',
      origin({}),
      headless(null),
      { visibility: 'private' }
    ],
    [
      'a schedule session set to Everyone publishes as an org session does',
      origin({ visibility: 'schedule', scheduleEveryone: true }),
      targeted('u1'),
      { visibility: 'org', ownerIdentity: 'user:u1' }
    ],
    [
      'a schedule session set to Selected publishes to its owner only, as a headless trigger does',
      origin({ visibility: 'schedule', scheduleEveryone: false }),
      targeted('u1'),
      { visibility: 'private', ownerIdentity: 'user:u1' }
    ],
    [
      'a schedule session whose setting is unread publishes as Selected',
      origin({ visibility: 'schedule' }),
      member,
      { visibility: 'private', ownerIdentity: 'user:alice' }
    ],
    [
      'a schedule session with no owner to name leaves organization owners',
      origin({ visibility: 'schedule' }),
      targeted(null),
      { visibility: 'private' }
    ]
  ]
  it.each(table)('%s', (_label, session, initiator, expected) => {
    expect(artifactAudienceFromSession(session, initiator)).toEqual(audience(expected))
  })

  it('leaves an artifact with no owner and no copyable audience to organization owners only', () => {
    const derived = artifactAudienceFromSession(origin({}), headless(null))
    expect(VIEWERS.filter((viewer) => canViewArtifact(derived, viewers[viewer]))).toEqual(['olga'])
  })
})

describe('notes (notes.md §5)', () => {
  const INTEGRATION = 'b1b1b1b1-1111-4111-8111-111111111111'
  const source = {
    integrationId: INTEGRATION,
    conversationId: 'chat-example-group',
    kind: 'group'
  } as const
  const run = (patch: Partial<ArtifactReachSession> = {}): ArtifactOriginSession => ({
    orgId: ORG,
    agentId: A1,
    visibility: 'schedule',
    ownerIdentity: null,
    externalProvider: null,
    externalScopeId: null,
    externalResolution: null,
    notesSource: source,
    ...patch
  })
  const notes = audience({ visibility: 'private', notesSource: { agentId: A1, ...source } })

  it('gives a notes run’s artifact no owner, organization owners as its audience, and its source', () => {
    const derived = artifactAudienceFromSession(run(), { kind: 'notes' })
    expect(derived).toEqual(notes)
    expect(VIEWERS.filter((viewer) => canViewArtifact(derived, viewers[viewer]))).toEqual(['olga'])
  })

  it('lets a notes run reach its own notes and nothing else', () => {
    expect(agentCanReachArtifact(notes, run())).toBe(true)
    expect(isNotesOfRun(notes, run())).toBe(true)
    expect(agentCanReachArtifact(notes, run({ agentId: A2 }))).toBe(false)
    expect(agentCanReachArtifact(notes, run({ notesSource: { ...source, conversationId: 'other' } }))).toBe(false)
    expect(agentCanReachArtifact(audience({}), run())).toBe(false)
    expect(isNotesOfRun(notes, run({ notesSource: null }))).toBe(false)
  })
})

describe('notes folders (notes.md D12, meeting-notetaker.md §6)', () => {
  it('files meeting notes in Meeting Notes and archive notes in Notes, and keeps exactly those two kinds', () => {
    expect(notesFolderKindOf({ agentId: A1, kind: 'meeting', meetingId: 'm-1' })).toBe('meeting-notes')
    expect(notesFolderKindOf({ agentId: A1, integrationId: A2, conversationId: 'c-1', kind: 'group' })).toBe('notes')
    expect(notesFolderKindOf({ agentId: A1, integrationId: A2, conversationId: 'c-1', kind: 'direct' })).toBe('notes')
    expect(['notes', 'meeting-notes'].every(isNotesFolderKind)).toBe(true)
    expect([null, undefined, '', 'meeting', 'Notes'].some(isNotesFolderKind)).toBe(false)
  })
})

describe('meeting notes (meeting-notetaker.md §6)', () => {
  const MEETING = '00000000-0000-4000-8000-0000000000aa'
  const run = (patch: Partial<ArtifactReachSession> = {}): ArtifactOriginSession => ({
    orgId: ORG,
    agentId: A1,
    visibility: 'schedule',
    ownerIdentity: null,
    externalProvider: null,
    externalScopeId: null,
    externalResolution: null,
    notesSource: { kind: 'meeting', meetingId: MEETING, memberUserIds: ['alice'] },
    ...patch
  })

  it('gives a meeting’s notes no owner, its source without the session’s members, and those members to read them', () => {
    const derived = artifactAudienceFromSession(run(), { kind: 'notes' })
    expect(derived).toEqual(
      audience({
        visibility: 'private',
        notesSource: { agentId: A1, kind: 'meeting', meetingId: MEETING },
        notesMembers: ['alice']
      })
    )
    expect(VIEWERS.filter((viewer) => canViewArtifact(derived, viewers[viewer]))).toEqual(['alice', 'olga'])
  })

  it('lets a member read and do nothing else', () => {
    const notes = artifactAudienceFromSession(run(), { kind: 'notes' })
    const alice = viewers.alice
    expect(canActOnArtifact(ArtifactAction.View, notes, alice)).toBe(true)
    for (const action of Object.values(ArtifactAction).filter((a) => a !== ArtifactAction.View)) {
      expect([action, canActOnArtifact(action, notes, alice)]).toEqual([action, false])
    }
    // An organization owner keeps every right they had.
    expect(canActOnArtifact(ArtifactAction.ShareOrg, notes, viewers.olga)).toBe(true)
    expect(canActOnArtifact(ArtifactAction.Delete, notes, viewers.olga)).toBe(true)
  })

  it('lets a meeting’s run reach its own notes, never an archive’s or another meeting’s', () => {
    const notes = artifactAudienceFromSession(run(), { kind: 'notes' })
    expect(isNotesOfRun(notes, run())).toBe(true)
    // Members are the session's, not part of the source.
    expect(isNotesOfRun(notes, run({ notesSource: { kind: 'meeting', meetingId: MEETING, memberUserIds: [] } }))).toBe(
      true
    )
    const other = '00000000-0000-4000-8000-0000000000bb'
    expect(
      agentCanReachArtifact(notes, run({ notesSource: { kind: 'meeting', meetingId: other, memberUserIds: [] } }))
    ).toBe(false)
    expect(agentCanReachArtifact(notes, run({ agentId: A2 }))).toBe(false)
    const archive = { integrationId: MEETING, conversationId: MEETING, kind: 'group' } as const
    expect(agentCanReachArtifact(notes, run({ notesSource: archive }))).toBe(false)
    expect(isNotesOfRun(audience({ visibility: 'private', notesSource: { agentId: A1, ...archive } }), run())).toBe(
      false
    )
  })

  it('lets a member’s own private session reach the notes they read', () => {
    const notes = artifactAudienceFromSession(run(), { kind: 'notes' })
    const own = run({ visibility: 'private', notesSource: null })
    expect(agentCanReachArtifact(notes, own, viewers.alice)).toBe(true)
    expect(agentCanReachArtifact(notes, own, viewers.bob)).toBe(false)
  })
})
