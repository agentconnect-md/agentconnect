import { describe, it, expect } from 'vitest'
import {
  AuthorizationAction,
  can,
  canView,
  canEdit,
  canManageSharing,
  canChangeSessionVisibility,
  canContinueSession,
  canViewSession,
  editableAgentIdsOf,
  identitySetOf,
  viewableCronIdsOf,
  visibilityWhere,
  type SessionViewable,
  type Shareable,
  type ViewCtx
} from './policy.js'
import type { OrgMemberRole } from '../persistence/ports.js'

// ── fixtures ──────────────────────────────────────────────────────────────────
const CREATOR = 'user_creator'
const GRANTEE = 'user_grantee'
const OTHER = 'user_other'

const ctx = (userId: string, role: OrgMemberRole): ViewCtx => ({ userId, role })

const orgVisible: Shareable = { visibility: 'org', sharedWith: [] }
const restricted: Shareable = { visibility: 'restricted', sharedWith: [GRANTEE] }
const emptyRestricted: Shareable = { visibility: 'restricted', sharedWith: [] }

describe('canView', () => {
  it('org-visible resource is visible to every role, granted or not', () => {
    expect(canView(orgVisible, ctx(OTHER, 'viewer'))).toBe(true)
    expect(canView(orgVisible, ctx(OTHER, 'collaborator'))).toBe(true)
    expect(canView(orgVisible, ctx(OTHER, 'owner'))).toBe(true)
  })

  it('restricted resource hides from every non-grantee collaborator and viewer', () => {
    expect(canView(restricted, ctx(OTHER, 'collaborator'))).toBe(false)
    expect(canView(restricted, ctx(OTHER, 'viewer'))).toBe(false)
  })

  it('restricted resource is visible to an unshared organization owner (owner exception)', () => {
    expect(canView(restricted, ctx(OTHER, 'owner'))).toBe(true)
  })

  it('restricted resource is visible to a shared member (any role)', () => {
    expect(canView(restricted, ctx(GRANTEE, 'collaborator'))).toBe(true)
    expect(canView(restricted, ctx(GRANTEE, 'viewer'))).toBe(true)
  })

  it('an invalid empty restricted resource fails closed for every role but owner', () => {
    expect(canView(emptyRestricted, ctx(OTHER, 'collaborator'))).toBe(false)
    expect(canView(emptyRestricted, ctx(GRANTEE, 'collaborator'))).toBe(false)
    expect(canView(emptyRestricted, ctx(OTHER, 'owner'))).toBe(true)
  })
})

describe('canEdit', () => {
  it('viewer never edits — even when the resource is visible to them', () => {
    expect(canEdit(orgVisible, ctx(OTHER, 'viewer'))).toBe(false)
    expect(canEdit(restricted, ctx(GRANTEE, 'viewer'))).toBe(false) // visible but read-only
  })

  it('owner edits every resource, shared with them or not', () => {
    expect(canEdit(orgVisible, ctx(OTHER, 'owner'))).toBe(true)
    expect(canEdit(restricted, ctx(GRANTEE, 'owner'))).toBe(true)
    expect(canEdit(restricted, ctx(OTHER, 'owner'))).toBe(true)
  })

  it('collaborator edits iff they can view', () => {
    expect(canEdit(orgVisible, ctx(OTHER, 'collaborator'))).toBe(true)
    expect(canEdit(restricted, ctx(GRANTEE, 'collaborator'))).toBe(true)
    expect(canEdit(restricted, ctx(OTHER, 'collaborator'))).toBe(false) // can't even see it
  })
})

describe('agent access roles (resource-visibility.md §14.12)', () => {
  const roles: OrgMemberRole[] = ['owner', 'collaborator', 'viewer']
  const namings = ['edit', 'chat', 'none'] as const
  const orgAccesses = ['edit', 'chat'] as const
  const agent = (
    visibility: Shareable['visibility'],
    naming: (typeof namings)[number],
    orgAccess: (typeof orgAccesses)[number]
  ): Shareable => ({
    visibility,
    sharedWith: naming === 'none' ? [OTHER] : [GRANTEE, OTHER],
    chatOnly: naming === 'chat' ? [GRANTEE] : [],
    orgAccess
  })
  const expected = (
    role: OrgMemberRole,
    visibility: Shareable['visibility'],
    naming: (typeof namings)[number],
    orgAccess: (typeof orgAccesses)[number]
  ) => {
    const view = role === 'owner' || visibility === 'org' || naming !== 'none'
    if (role === 'viewer') return { view, edit: false }
    if (role === 'owner') return { view, edit: true }
    return { view, edit: naming === 'edit' || (visibility === 'org' && orgAccess === 'edit') }
  }

  for (const role of roles)
    for (const visibility of ['restricted', 'org'] as const)
      for (const naming of namings)
        for (const orgAccess of orgAccesses) {
          const want = expected(role, visibility, naming, orgAccess)
          it(`${role}, ${visibility}, named ${naming}, everyone ${orgAccess}: view ${want.view}, edit ${want.edit}`, () => {
            const resource = agent(visibility, naming, orgAccess)
            const principal = ctx(GRANTEE, role)
            expect(canView(resource, principal)).toBe(want.view)
            expect(canEdit(resource, principal)).toBe(want.edit)
            expect(canManageSharing(resource, principal)).toBe(want.edit)
            expect(editableAgentIdsOf([{ ...resource, id: 'a' }], principal).has('a')).toBe(want.edit)
          })
        }

  it('a named editor wins over an organization-wide chat, and an organization-wide edit over a named chat', () => {
    const member = ctx(GRANTEE, 'collaborator')
    expect(canEdit({ visibility: 'org', sharedWith: [GRANTEE], chatOnly: [], orgAccess: 'chat' }, member)).toBe(true)
    expect(canEdit({ visibility: 'org', sharedWith: [GRANTEE], chatOnly: [GRANTEE], orgAccess: 'edit' }, member)).toBe(
      true
    )
    expect(canEdit({ visibility: 'org', sharedWith: [GRANTEE], chatOnly: [GRANTEE], orgAccess: 'chat' }, member)).toBe(
      false
    )
  })

  it('decides an org-wide grant without reading the audience, so a partial org-visible resource does not throw', () => {
    const partial = { visibility: 'org' } as unknown as Shareable
    expect(() => canEdit(partial, ctx(GRANTEE, 'collaborator'))).not.toThrow()
    expect(canEdit(partial, ctx(GRANTEE, 'collaborator'))).toBe(true)
    expect(canManageSharing(partial, ctx(GRANTEE, 'collaborator'))).toBe(true)
  })

  it('leaves a resource without roles exactly as before', () => {
    for (const role of roles) {
      const principal = ctx(GRANTEE, role)
      expect(canEdit(orgVisible, principal)).toBe(role !== 'viewer')
      expect(canEdit(restricted, principal)).toBe(role !== 'viewer')
      expect(canEdit(emptyRestricted, principal)).toBe(role === 'owner')
      expect(canView(restricted, principal)).toBe(true)
    }
  })
})

describe('canManageSharing (§13.3)', () => {
  it('is identical to canEdit', () => {
    const resources = [orgVisible, restricted]
    const roles: OrgMemberRole[] = ['owner', 'collaborator', 'viewer']
    const users = [GRANTEE, OTHER]
    for (const r of resources) {
      for (const role of roles) {
        for (const u of users) {
          const c = ctx(u, role)
          expect(canManageSharing(r, c)).toBe(canEdit(r, c))
        }
      }
    }
  })

  it('lets a shared collaborator re-share, but never a viewer', () => {
    expect(canManageSharing(restricted, ctx(GRANTEE, 'collaborator'))).toBe(true)
    expect(canManageSharing(restricted, ctx(GRANTEE, 'viewer'))).toBe(false)
    expect(canManageSharing(orgVisible, ctx(OTHER, 'collaborator'))).toBe(true)
  })

  it('lets a collaborator manage sharing for an org-visible resource', () => {
    const collaborator = ctx(OTHER, 'collaborator')
    expect(canEdit(orgVisible, collaborator)).toBe(true)
    expect(canManageSharing(orgVisible, collaborator)).toBe(true)
  })
})

describe('identitySetOf', () => {
  it('is exactly the console identity today (identity linking grows it later)', () => {
    expect(identitySetOf(ctx(OTHER, 'collaborator'))).toEqual(new Set([`user:${OTHER}`]))
  })
})

describe('can — organization role actions', () => {
  it('keeps ordinary writes available to collaborators and owners but not viewers', () => {
    expect(can(ctx(OTHER, 'viewer'), { action: AuthorizationAction.OrganizationWrite })).toBe(false)
    expect(can(ctx(OTHER, 'collaborator'), { action: AuthorizationAction.OrganizationWrite })).toBe(true)
    expect(can(ctx(OTHER, 'owner'), { action: AuthorizationAction.OrganizationWrite })).toBe(true)
  })

  it.each([AuthorizationAction.OrganizationManage, AuthorizationAction.UsageAttributeAll])(
    'keeps %s owner-only',
    (action) => {
      expect(can(ctx(OTHER, 'viewer'), { action })).toBe(false)
      expect(can(ctx(OTHER, 'collaborator'), { action })).toBe(false)
      expect(can(ctx(OTHER, 'owner'), { action })).toBe(true)
    }
  )

  it('lets every role leave while keeping removal of another member owner-only', () => {
    for (const role of ['viewer', 'collaborator', 'owner'] as const) {
      expect(
        can(ctx(OTHER, role), {
          action: AuthorizationAction.OrganizationMembershipRemove,
          targetUserId: OTHER
        })
      ).toBe(true)
    }
    expect(
      can(ctx(OTHER, 'viewer'), {
        action: AuthorizationAction.OrganizationMembershipRemove,
        targetUserId: CREATOR
      })
    ).toBe(false)
    expect(
      can(ctx(OTHER, 'owner'), {
        action: AuthorizationAction.OrganizationMembershipRemove,
        targetUserId: CREATOR
      })
    ).toBe(true)
  })
})

describe('canViewSession (session-visibility.md §5)', () => {
  const owned = (visibility: SessionViewable['visibility'], ownerIdentity: string | null): SessionViewable => ({
    visibility,
    ownerIdentity
  })
  const idsOf = (c: ViewCtx) => identitySetOf(c)

  it('org session is visible to every role, owner-match or not', () => {
    const s = owned('org', `user:${CREATOR}`)
    expect(canViewSession(s, ctx(OTHER, 'viewer'), idsOf(ctx(OTHER, 'viewer')))).toBe(true)
    expect(canViewSession(s, ctx(OTHER, 'collaborator'), idsOf(ctx(OTHER, 'collaborator')))).toBe(true)
    expect(canViewSession(s, ctx(OTHER, 'owner'), idsOf(ctx(OTHER, 'owner')))).toBe(true)
  })

  it('org session with no recorded owner (automation) stays org-visible', () => {
    expect(canViewSession(owned('org', null), ctx(OTHER, 'viewer'), idsOf(ctx(OTHER, 'viewer')))).toBe(true)
  })

  it('private session is visible to its identity-matched owner, any role', () => {
    const s = owned('private', `user:${CREATOR}`)
    expect(canViewSession(s, ctx(CREATOR, 'collaborator'), idsOf(ctx(CREATOR, 'collaborator')))).toBe(true)
    expect(canViewSession(s, ctx(CREATOR, 'viewer'), idsOf(ctx(CREATOR, 'viewer')))).toBe(true)
  })

  it('private session hides from every non-matching viewer — org owners included', () => {
    // A private session is a DM-grade transcript, and role grants no access.
    const s = owned('private', `user:${CREATOR}`)
    expect(canViewSession(s, ctx(OTHER, 'collaborator'), idsOf(ctx(OTHER, 'collaborator')))).toBe(false)
    expect(canViewSession(s, ctx(OTHER, 'viewer'), idsOf(ctx(OTHER, 'viewer')))).toBe(false)
    expect(canViewSession(s, ctx(OTHER, 'owner'), idsOf(ctx(OTHER, 'owner')))).toBe(false)
  })

  it('matches a linked platform identity once the identity set carries it', () => {
    const s = owned('private', 'slack:T024BE7LD:U0123ABCD')
    const c = ctx(OTHER, 'collaborator')
    // Pre-linking: the platform owner is an owner-orphan for this viewer.
    expect(canViewSession(s, c, idsOf(c))).toBe(false)
    // Post-linking (§7): the set grows; the stored ownerIdentity already matches.
    const linked = new Set([...idsOf(c), 'slack:T024BE7LD:U0123ABCD'])
    expect(canViewSession(s, c, linked)).toBe(true)
  })

  it('a null-owner private session is visible to no one — fail closed', () => {
    // Unlike a §2 owner-orphan (a stored-but-unmatched platform tuple, which
    // identity linking §7 lights up retroactively), a null owner has nothing
    // to match — no role, org owners included, can read it without a
    // repair/backfill first.
    const s = owned('private', null)
    expect(canViewSession(s, ctx(CREATOR, 'collaborator'), idsOf(ctx(CREATOR, 'collaborator')))).toBe(false)
    expect(canViewSession(s, ctx(OTHER, 'viewer'), idsOf(ctx(OTHER, 'viewer')))).toBe(false)
    expect(canViewSession(s, ctx(OTHER, 'owner'), idsOf(ctx(OTHER, 'owner')))).toBe(false)
  })

  it('uses the fixed external scope and current provider decision without an owner bypass', () => {
    const s: SessionViewable = {
      visibility: 'external',
      ownerIdentity: null,
      externalProvider: 'slack',
      externalScopeId: 'scope-1',
      externalResolution: 'settled',
      classifiedPolicyRev: 3n
    }
    const externalAccess = {
      policies: [{ provider: 'slack', readFenceRev: 3n }],
      allowedScopes: [{ id: 'scope-1', aclRevision: 1n }],
      decisionAt: new Date()
    }
    expect(canViewSession(s, ctx(OTHER, 'viewer'), idsOf(ctx(OTHER, 'viewer')), externalAccess)).toBe(true)
    expect(
      canViewSession(s, ctx(OTHER, 'owner'), idsOf(ctx(OTHER, 'owner')), {
        ...externalAccess,
        allowedScopes: []
      })
    ).toBe(false)
  })

  it('keeps a provider-bound p2p session owner-only through exact identity', () => {
    const owner = ctx(CREATOR, 'collaborator')
    const session: SessionViewable = {
      visibility: 'private',
      ownerIdentity: 'feishu:lark:cli_custom:on_owner',
      externalProvider: 'feishu',
      externalScopeId: 'scope-1',
      externalResolution: 'settled'
    }
    expect(canViewSession(session, owner, new Set([...idsOf(owner), session.ownerIdentity!]))).toBe(true)
    expect(canViewSession(session, ctx(OTHER, 'owner'), idsOf(ctx(OTHER, 'owner')))).toBe(false)
  })

  it('fails closed for unresolved external rows and pre-fence candidates', () => {
    const principal = ctx(OTHER, 'collaborator')
    const snapshot = {
      policies: [{ provider: 'slack', readFenceRev: 4n }],
      allowedScopes: [{ id: 'scope-1', aclRevision: 1n }],
      decisionAt: new Date()
    }
    expect(
      canViewSession(
        {
          visibility: 'external',
          ownerIdentity: null,
          externalProvider: 'slack',
          externalScopeId: 'scope-1',
          externalResolution: 'pending',
          classifiedPolicyRev: 4n
        },
        principal,
        idsOf(principal),
        snapshot
      )
    ).toBe(false)
    expect(
      canViewSession(
        {
          visibility: 'org',
          ownerIdentity: null,
          externalProvider: 'slack',
          externalScopeId: null,
          externalResolution: 'pending',
          classifiedPolicyRev: 3n
        },
        principal,
        idsOf(principal),
        snapshot
      )
    ).toBe(false)
  })
})

describe('canChangeSessionVisibility', () => {
  const session = (
    visibility: SessionViewable['visibility'],
    ownerIdentity: string | null,
    thread: string | null = null
  ): SessionViewable => ({
    visibility,
    ownerIdentity,
    thread
  })

  it('denies an organization owner reclassifying a session they do not own, org-visible or not', () => {
    const owner = ctx(OTHER, 'owner')
    expect(canChangeSessionVisibility(session('org', `user:${CREATOR}`), owner, identitySetOf(owner))).toBe(false)
    expect(canChangeSessionVisibility(session('private', `user:${CREATOR}`), owner, identitySetOf(owner))).toBe(false)
  })

  it('follows identity ownership for every role', () => {
    for (const role of ['owner', 'collaborator', 'viewer'] as const) {
      const principal = ctx(CREATOR, role)
      expect(
        canChangeSessionVisibility(session('private', `user:${CREATOR}`), principal, identitySetOf(principal))
      ).toBe(true)
      expect(canChangeSessionVisibility(session('org', `user:${CREATOR}`), principal, identitySetOf(principal))).toBe(
        true
      )
    }
  })

  it('a null-owner session is re-classifiable by no one — fail closed', () => {
    const owner = ctx(OTHER, 'owner')
    expect(canChangeSessionVisibility(session('org', null), owner, identitySetOf(owner))).toBe(false)
    expect(canChangeSessionVisibility(session('private', null), owner, identitySetOf(owner))).toBe(false)
  })

  it('refuses an append session even to its recorded owner (channel-session-mode.md §9)', () => {
    for (const role of ['owner', 'collaborator', 'viewer'] as const) {
      const principal = ctx(CREATOR, role)
      expect(
        canChangeSessionVisibility(
          session('org', `user:${CREATOR}`, 'append:1700000000000'),
          principal,
          identitySetOf(principal)
        )
      ).toBe(false)
    }
    // A platform thread in the same channel stays the first sender's to reclassify.
    const principal = ctx(CREATOR, 'collaborator')
    expect(
      canChangeSessionVisibility(
        session('org', `user:${CREATOR}`, '1700000000.000100'),
        principal,
        identitySetOf(principal)
      )
    ).toBe(true)
  })

  it('lets the recorded owner reclassify a webchat coordinator, and no other append session (auto-session-mode.md §10)', () => {
    const principal = ctx(CREATOR, 'collaborator')
    const coordinator = session('private', `user:${CREATOR}`, 'append:coordinator-1700000000000')
    const allowedOn = (resource: SessionViewable, who = principal) =>
      canChangeSessionVisibility(resource, who, identitySetOf(who))
    expect(allowedOn({ ...coordinator, platform: 'webchat' })).toBe(true)
    expect(allowedOn({ ...coordinator, platform: 'webchat' }, ctx(OTHER, 'owner'))).toBe(false)
    expect(allowedOn({ ...coordinator, platform: 'slack' })).toBe(false)
    expect(allowedOn(coordinator)).toBe(false)
    expect(allowedOn({ ...session('private', `user:${CREATOR}`, 'append:1700000000000'), platform: 'webchat' })).toBe(
      false
    )
  })

  it('lets the recorded owner change a webchat coordinator’s task on its own, and only while that coordinator owns it', () => {
    const principal = ctx(CREATOR, 'collaborator')
    const lineage = { parentSessionId: 'sid-coordinator', parentAgentId: 'agent-a', agentId: 'agent-a' }
    const task = {
      ...session('private', `user:${CREATOR}`, 'subsession:task-1'),
      subsession: lineage,
      taskParentSessionId: 'sid-coordinator'
    }
    const allowedOn = (resource: SessionViewable, who = principal) =>
      canChangeSessionVisibility(resource, who, identitySetOf(who))
    expect(allowedOn({ ...task, webchatCoordinatorTaskOf: 'sid-coordinator' })).toBe(true)
    expect(allowedOn({ ...task, taskParentSessionId: null, webchatCoordinatorTaskOf: 'sid-coordinator' })).toBe(true)
    expect(allowedOn({ ...task, webchatCoordinatorTaskOf: 'sid-coordinator' }, ctx(OTHER, 'owner'))).toBe(false)
    // Re-owned since the read, or never read as a coordinator's: the task keeps its owner's audience.
    expect(allowedOn({ ...task, taskParentSessionId: 'sid-other', webchatCoordinatorTaskOf: 'sid-coordinator' })).toBe(
      false
    )
    expect(allowedOn({ ...task, webchatCoordinatorTaskOf: null })).toBe(false)
    expect(allowedOn(task)).toBe(false)
  })

  it('refuses a threaded task while a session owns it, and its sender once none does (auto-session-mode.md §6.2)', () => {
    const principal = ctx(CREATOR, 'collaborator')
    const task = session('org', `user:${CREATOR}`, '1700000000.000100')
    expect(
      canChangeSessionVisibility(
        { ...task, taskParentSessionId: 'sid-coordinator' },
        principal,
        identitySetOf(principal)
      )
    ).toBe(false)
    expect(
      canChangeSessionVisibility({ ...task, taskParentSessionId: null }, principal, identitySetOf(principal))
    ).toBe(true)
  })

  it('treats an unread thread coordinate as append — fail closed', () => {
    const principal = ctx(CREATOR, 'owner')
    expect(
      canChangeSessionVisibility(
        { visibility: 'org', ownerIdentity: `user:${CREATOR}` },
        principal,
        identitySetOf(principal)
      )
    ).toBe(false)
  })

  it('never lets a human rewrite an externally bound audience', () => {
    const principal = ctx(CREATOR, 'owner')
    expect(
      canChangeSessionVisibility(
        {
          visibility: 'external',
          ownerIdentity: `user:${CREATOR}`,
          externalProvider: 'slack',
          externalScopeId: 'scope-1',
          externalResolution: 'settled'
        },
        principal,
        identitySetOf(principal)
      )
    ).toBe(false)
  })
})

describe('canContinueSession (webchat-cross-integration-continuation.md §5.1)', () => {
  const owned = (visibility: SessionViewable['visibility'], ownerIdentity: string | null): SessionViewable => ({
    visibility,
    ownerIdentity
  })
  const idsOf = (c: ViewCtx) => identitySetOf(c)

  it('org session: collaborators and owners may continue; viewers never', () => {
    const s = owned('org', `user:${CREATOR}`)
    expect(canContinueSession(s, ctx(OTHER, 'viewer'), idsOf(ctx(OTHER, 'viewer')))).toBe(false)
    expect(canContinueSession(s, ctx(OTHER, 'collaborator'), idsOf(ctx(OTHER, 'collaborator')))).toBe(true)
    expect(canContinueSession(s, ctx(OTHER, 'owner'), idsOf(ctx(OTHER, 'owner')))).toBe(true)
  })

  it('private session: owner-identity AND a writing role — viewers refused even for their own', () => {
    const s = owned('private', `user:${CREATOR}`)
    expect(canContinueSession(s, ctx(CREATOR, 'collaborator'), idsOf(ctx(CREATOR, 'collaborator')))).toBe(true)
    // The viewer role is refused uniformly (continuation posts through the org's
    // bot) — matching the verify-time gate so a minted composer can always dial.
    expect(canContinueSession(s, ctx(CREATOR, 'viewer'), idsOf(ctx(CREATOR, 'viewer')))).toBe(false)
    expect(canContinueSession(s, ctx(OTHER, 'owner'), idsOf(ctx(OTHER, 'owner')))).toBe(false)
    expect(canContinueSession(s, ctx(OTHER, 'collaborator'), idsOf(ctx(OTHER, 'collaborator')))).toBe(false)
  })

  it('private session with no recorded owner is continuable by no one', () => {
    const s = owned('private', null)
    expect(canContinueSession(s, ctx(CREATOR, 'owner'), idsOf(ctx(CREATOR, 'owner')))).toBe(false)
  })

  it('external-provider session requires the ordinary session-view policy to admit the caller', () => {
    const s: SessionViewable = {
      visibility: 'external',
      ownerIdentity: null,
      externalProvider: 'slack',
      externalScopeId: 'scope-1',
      externalResolution: 'settled'
    }
    // No external-access snapshot ⇒ not viewable ⇒ not continuable, any role.
    expect(canContinueSession(s, ctx(OTHER, 'owner'), idsOf(ctx(OTHER, 'owner')))).toBe(false)
    const snapshot = {
      policies: [{ provider: 'slack', readFenceRev: null }],
      allowedScopes: [{ id: 'scope-1' }],
      decisionAt: new Date()
    } as never
    expect(canContinueSession(s, ctx(OTHER, 'collaborator'), idsOf(ctx(OTHER, 'collaborator')), snapshot)).toBe(true)
    expect(canContinueSession(s, ctx(OTHER, 'viewer'), idsOf(ctx(OTHER, 'viewer')), snapshot)).toBe(false)
  })
})

describe('a private session shared with named members (session-visibility.md §3)', () => {
  const shared: SessionViewable = { visibility: 'private', ownerIdentity: `user:${CREATOR}`, sharedWith: [GRANTEE] }
  const as = (userId: string, role: OrgMemberRole) => [ctx(userId, role), identitySetOf(ctx(userId, role))] as const

  it('lets the owner and a listed member view and continue', () => {
    for (const [c, ids] of [as(CREATOR, 'collaborator'), as(GRANTEE, 'collaborator')]) {
      expect(canViewSession(shared, c, ids)).toBe(true)
      expect(canContinueSession(shared, c, ids)).toBe(true)
    }
  })

  it('lets a viewer-role listed member read but not continue', () => {
    const [c, ids] = as(GRANTEE, 'viewer')
    expect(canViewSession(shared, c, ids)).toBe(true)
    expect(canContinueSession(shared, c, ids)).toBe(false)
  })

  it('hides it from a member not on the list, organization owners included', () => {
    for (const [c, ids] of [as(OTHER, 'collaborator'), as(OTHER, 'owner')]) {
      expect(canViewSession(shared, c, ids)).toBe(false)
      expect(canContinueSession(shared, c, ids)).toBe(false)
    }
  })

  it('reads an unread list as empty', () => {
    const [c, ids] = as(GRANTEE, 'collaborator')
    const unread: SessionViewable = { visibility: 'private', ownerIdentity: `user:${CREATOR}` }
    expect(canViewSession(unread, c, ids)).toBe(false)
    expect(canContinueSession(unread, c, ids)).toBe(false)
  })

  it('never opens a provider-bound row, and leaves the list out of who may change it', () => {
    const [c, ids] = as(GRANTEE, 'collaborator')
    const bound: SessionViewable = { ...shared, externalProvider: 'slack' }
    expect(canViewSession(bound, c, ids)).toBe(false)
    expect(canContinueSession(bound, c, ids)).toBe(false)
    expect(canChangeSessionVisibility({ ...shared, thread: null }, c, ids)).toBe(false)
    expect(canChangeSessionVisibility({ ...shared, thread: null }, ...as(CREATOR, 'viewer'))).toBe(true)
  })
})

describe('visibilityWhere', () => {
  it('is empty (unfiltered) for an owner — the owner exception, mirroring canView', () => {
    expect(visibilityWhere(ctx(OTHER, 'owner'))).toEqual({})
  })

  it('is empty (unfiltered) for an undefined viewer — internal / daemon-facing callers', () => {
    expect(visibilityWhere(undefined)).toEqual({})
  })

  it('is the canView disjunction for collaborators and viewers', () => {
    expect(visibilityWhere(ctx(GRANTEE, 'collaborator'))).toEqual({
      OR: [{ visibility: 'org' }, { sharedWith: { has: GRANTEE } }]
    })
    // viewers filter identically to collaborators — the row filter is view-based
    expect(visibilityWhere(ctx(GRANTEE, 'viewer'))).toEqual({
      OR: [{ visibility: 'org' }, { sharedWith: { has: GRANTEE } }]
    })
  })
})

// assistant-mode.md §5.6: an agent's own background work takes its owning session's audience, in assistant mode or not.
describe('canChangeSessionVisibility on an agent’s own task', () => {
  const AGENT = 'agent-a'
  const facts = (over: Partial<NonNullable<SessionViewable['subsession']>> = {}) => ({
    parentSessionId: 'sid-parent-1',
    parentAgentId: AGENT,
    agentId: AGENT,
    ...over
  })
  const session = (thread: string | null, subsession?: SessionViewable['subsession']): SessionViewable => ({
    visibility: 'org',
    ownerIdentity: `user:${CREATOR}`,
    thread,
    ...(subsession ? { subsession } : {})
  })
  const allowed = (resource: SessionViewable, role: OrgMemberRole = 'collaborator') =>
    canChangeSessionVisibility(resource, ctx(CREATOR, role), identitySetOf(ctx(CREATOR, role)))

  it('refuses an agent’s own task even to its inherited owner, whatever the role', () => {
    for (const role of ['owner', 'collaborator', 'viewer'] as const) {
      expect(allowed(session('subsession:1700000000000', facts()), role)).toBe(false)
    }
  })

  it('treats a subsession coordinate whose lineage was not read as a task — fail closed', () => {
    expect(allowed(session('subsession:1700000000000'))).toBe(false)
  })

  it.each([
    ['another agent’s parent', facts({ parentAgentId: 'agent-b' })],
    ['no parent', facts({ parentSessionId: null, parentAgentId: null })]
  ])('leaves the owner’s choice in place with %s', (_label, lineage) => {
    expect(allowed(session('subsession:1700000000000', lineage))).toBe(true)
  })

  it('changes nothing for a session on any other coordinate, whatever its lineage', () => {
    expect(allowed(session('1700000000.000100', facts()))).toBe(true)
    expect(allowed(session(null, facts()))).toBe(true)
    expect(allowed(session('append:1700000000000', facts()))).toBe(false)
  })
})

describe('an editors session (session-visibility.md §1)', () => {
  const AGENT = 'agent-1'
  const s: SessionViewable = { visibility: 'editors', ownerIdentity: 'email:mail.example.test:x@other.example.test' }
  const onAgent: SessionViewable = { ...s, agentId: AGENT }
  const editable = (agent: Shareable, c: ViewCtx) => editableAgentIdsOf([{ ...agent, id: AGENT }], c)

  it('is seen by whoever can edit its agent, by the resource.edit predicate, and by no one else', () => {
    const cases: Array<[Shareable, ViewCtx, boolean]> = [
      [orgVisible, ctx(OTHER, 'collaborator'), true],
      [orgVisible, ctx(OTHER, 'owner'), true],
      [orgVisible, ctx(OTHER, 'viewer'), false],
      [restricted, ctx(GRANTEE, 'collaborator'), true],
      [restricted, ctx(OTHER, 'collaborator'), false],
      [restricted, ctx(OTHER, 'owner'), true],
      [restricted, ctx(GRANTEE, 'viewer'), false]
    ]
    for (const [agent, principal, expected] of cases) {
      expect(canEdit(agent, principal)).toBe(expected)
      const editableAgentIds = editable(agent, principal)
      expect(canViewSession(onAgent, principal, identitySetOf(principal), undefined, { editableAgentIds })).toBe(
        expected
      )
    }
  })

  it('fails closed without the agent or the editable set, and owning its identity grants nothing', () => {
    const principal = ctx(OTHER, 'owner')
    const owner = new Set([s.ownerIdentity!])
    expect(canViewSession(onAgent, principal, owner)).toBe(false)
    expect(canViewSession(s, principal, owner, undefined, { editableAgentIds: new Set([AGENT]) })).toBe(false)
    expect(canViewSession(onAgent, principal, owner, undefined, { editableAgentIds: new Set(['agent-2']) })).toBe(false)
  })

  it('is continued by an editor with a writing role, and reclassified by no one', () => {
    const editor = ctx(GRANTEE, 'collaborator')
    const editableAgentIds = editable(restricted, editor)
    expect(canContinueSession(onAgent, editor, identitySetOf(editor), undefined, { editableAgentIds })).toBe(true)
    const other = ctx(OTHER, 'collaborator')
    expect(canContinueSession(onAgent, other, identitySetOf(other), undefined, { editableAgentIds: new Set() })).toBe(
      false
    )
    const owner = new Set([s.ownerIdentity!])
    expect(canChangeSessionVisibility({ ...onAgent, thread: null }, editor, owner)).toBe(false)
  })
})

describe('a schedule session (session-visibility.md §4.6)', () => {
  const CRON = 'cron-1'
  const run: SessionViewable = { visibility: 'schedule', ownerIdentity: null, cronId: CRON }
  const gone: SessionViewable = { ...run, cronId: null }
  const viewable = (cron: Shareable, c: ViewCtx) => viewableCronIdsOf([{ ...cron, id: CRON }], c)

  it('is seen by whoever can see its schedule, every role included, and by no one else', () => {
    const cases: Array<[Shareable, ViewCtx]> = [
      [orgVisible, ctx(OTHER, 'collaborator')],
      [orgVisible, ctx(OTHER, 'viewer')],
      [orgVisible, ctx(OTHER, 'owner')],
      [restricted, ctx(GRANTEE, 'collaborator')],
      [restricted, ctx(GRANTEE, 'viewer')],
      [restricted, ctx(OTHER, 'collaborator')],
      [restricted, ctx(OTHER, 'viewer')],
      [restricted, ctx(OTHER, 'owner')]
    ]
    for (const [cron, principal] of cases) {
      const grants = { viewableCronIds: viewable(cron, principal) }
      expect(canViewSession(run, principal, identitySetOf(principal), undefined, grants)).toBe(canView(cron, principal))
    }
  })

  it('is organization owners’ alone once it has no schedule, and fails closed without the resolved set', () => {
    for (const role of ['collaborator', 'viewer'] as const) {
      const member = ctx(OTHER, role)
      expect(canViewSession(gone, member, identitySetOf(member), undefined, { viewableCronIds: new Set([CRON]) })).toBe(
        false
      )
      expect(canViewSession(run, member, identitySetOf(member))).toBe(false)
      expect(
        canViewSession(run, member, identitySetOf(member), undefined, { viewableCronIds: new Set(['cron-2']) })
      ).toBe(false)
    }
    const owner = ctx(OTHER, 'owner')
    expect(canViewSession(gone, owner, identitySetOf(owner))).toBe(true)
  })

  it('is continued by those who see it with a writing role, and reclassified by no one', () => {
    const grantee = ctx(GRANTEE, 'collaborator')
    const grants = { viewableCronIds: viewable(restricted, grantee) }
    expect(canContinueSession(run, grantee, identitySetOf(grantee), undefined, grants)).toBe(true)
    const viewer = ctx(GRANTEE, 'viewer')
    expect(canContinueSession(run, viewer, identitySetOf(viewer), undefined, grants)).toBe(false)
    const owner = ctx(OTHER, 'owner')
    expect(
      canChangeSessionVisibility({ ...run, ownerIdentity: 'user:x', thread: null }, owner, new Set(['user:x']))
    ).toBe(false)
  })
})
