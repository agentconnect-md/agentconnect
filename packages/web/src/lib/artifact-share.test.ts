import { describe, expect, it } from 'vitest'
import { ApiError } from '@/lib/api'
import type { ArtifactAccessEntry, ArtifactShareDto, ArtifactSharing } from '@/lib/artifact'
import {
  chatIdentityOf,
  copyLinkAddress,
  generalAccessHeldByFolder,
  folderCopyLinkAddress,
  generalAccessTiers,
  inheritedFrom,
  lowersInherited,
  shareRows,
  liveShares,
  narrowsAccess,
  openedBy,
  principalKey,
  principalOf,
  shareLink,
  sharePageProblem,
  shareTokenOf,
  transferTargetOf
} from './artifact-share'

const person = (userId: string | null) => ({ userId, displayName: null, email: null, platform: null })
const link = (id: string, over: Partial<ArtifactShareDto> = {}): ArtifactShareDto => ({
  id,
  artifactId: 'a',
  kind: 'revision',
  revision: 2,
  audience: 'org',
  live: true,
  legacy: false,
  displayTail: '…abcdef',
  enabledBy: person('user-9'),
  createdBy: person('user-9'),
  createdAt: '2026-11-20T10:00:00.000Z',
  updatedAt: '2026-11-20T10:00:00.000Z',
  revokedAt: null,
  token: 'tok',
  linkPath: '/share/tok',
  link: null,
  ...over
})

describe('People with access and general access (artifacts.md §6.2, §6.4)', () => {
  it('names entries as the CP keys them, and sends a principal without what the CP added to show it', () => {
    expect(principalKey({ kind: 'identity', identity: 'user:u1' })).toBe('identity:user:u1')
    expect(principalKey({ kind: 'organization' })).toBe('organization')
    expect(principalKey({ kind: 'conversation', provider: 'slack', scopeId: 's1' })).toBe('conversation:slack:s1')
    expect(principalKey({ kind: 'agentEditors', agentId: 'a1' })).toBe('agent-editors:a1')
    expect(
      principalOf({
        key: 'agent-editors:a1',
        role: 'editor',
        principal: { kind: 'agentEditors', agentId: 'a1', agentName: 'Helper' }
      })
    ).toEqual({ kind: 'agentEditors', agentId: 'a1' })
  })

  it('takes a typed chat identity of the CP’s shape, and nothing else', () => {
    expect(chatIdentityOf('  slack:T01:U04ABCD ')).toBe('slack:T01:U04ABCD')
    expect(chatIdentityOf('slack:U04ABCD')).toBeNull()
    expect(chatIdentityOf('user:u1:x')).toBeNull()
    expect(chatIdentityOf('Slack:T01:U1')).toBeNull()
    expect(chatIdentityOf('ada@example.test')).toBeNull()
  })

  it('offers Anyone in the conversation only on an artifact created in one', () => {
    expect(generalAccessTiers({ conversation: null })).toEqual(['restricted', 'organization', 'link'])
    expect(generalAccessTiers({ conversation: { provider: 'slack', scopeId: 's1' } })).toEqual([
      'restricted',
      'conversation',
      'organization',
      'link'
    ])
  })

  it('confirms only a change that takes access away', () => {
    expect(narrowsAccess('link', 'organization')).toBe(true)
    expect(narrowsAccess('organization', 'conversation')).toBe(true)
    expect(narrowsAccess('conversation', 'restricted')).toBe(true)
    expect(narrowsAccess('restricted', 'organization')).toBe(false)
    expect(narrowsAccess('organization', 'link')).toBe(false)
  })

  it('offers ownership only to a member’s own entry', () => {
    const members = new Set(['u1'])
    const entry = (identity: string, userId: string | null) => ({
      key: `identity:${identity}`,
      role: 'viewer' as const,
      principal: { kind: 'identity' as const, identity, person: person(userId) }
    })
    expect(transferTargetOf(entry('user:u1', 'u1'), members)).toBe('u1')
    expect(transferTargetOf(entry('user:u9', 'u9'), members)).toBeNull()
    expect(transferTargetOf(entry('slack:T1:U1', null), members)).toBeNull()
    expect(
      transferTargetOf({ key: 'organization', role: 'viewer', principal: { kind: 'organization' } }, members)
    ).toBeNull()
  })
})

describe('links (artifacts.md §6.4, §8.3)', () => {
  const origin = 'https://console.example.test'
  const consoleAddress = `${origin}/acme/artifacts/a`
  const latest = link('latest', { kind: 'latest', revision: null, audience: 'public', link: `${origin}/share/pub` })

  it('copies the console address, or the public share page under Anyone with the link', () => {
    expect(copyLinkAddress('restricted', [latest], consoleAddress, origin)).toBe(consoleAddress)
    expect(copyLinkAddress('organization', undefined, consoleAddress, origin)).toBe(consoleAddress)
    expect(copyLinkAddress('link', [latest], consoleAddress, origin)).toBe(`${origin}/share/pub`)
    expect(copyLinkAddress('link', undefined, consoleAddress, origin)).toBeNull()
    expect(copyLinkAddress('link', [{ ...latest, live: false }], consoleAddress, origin)).toBeNull()
  })

  it('names live links with the latest one first', () => {
    const shares = [link('r2'), link('off', { live: false }), link('latest', { kind: 'latest', revision: null })]
    expect(liveShares(shares).map((s) => s.id)).toEqual(['latest', 'r2'])
  })
})

describe('shareLink', () => {
  it('takes the link the server built, or builds it on this origin, or has none to show', () => {
    const origin = 'https://console.example.test'
    expect(shareLink({ link: 'https://web.example.test/share/tok', linkPath: '/share/tok' }, origin)).toBe(
      'https://web.example.test/share/tok'
    )
    expect(shareLink({ link: null, linkPath: '/share/tok' }, origin)).toBe('https://console.example.test/share/tok')
    expect(shareLink({ link: null, linkPath: null }, origin)).toBeNull()
  })
})

describe('sharePageProblem', () => {
  it.each([
    [new ApiError('gone', 410, 'ARTIFACT_SHARE_REVOKED'), 'revoked'],
    [new ApiError('no', 404, 'ARTIFACT_SHARE_NOT_FOUND'), 'notFound'],
    [new ApiError('members', 404, 'ARTIFACT_SHARE_MEMBERS_ONLY'), 'membersOnly'],
    [new ApiError('sign in', 401), 'signIn'],
    [new ApiError('off', 409, 'ARTIFACTS_NOT_ENABLED'), 'notEnabled'],
    [new ApiError('boom', 500), 'failed'],
    [new TypeError('network'), 'failed']
  ])('reads %o as %s', (error, problem) => {
    expect(sharePageProblem(error)).toBe(problem)
  })
})

describe('shareTokenOf', () => {
  it('accepts what the server mints and refuses anything else', () => {
    expect(shareTokenOf('abcDEF0123456789_-xyz')).toBe('abcDEF0123456789_-xyz')
    expect(shareTokenOf(undefined)).toBeNull()
    expect(shareTokenOf('a%2Fb')).toBeNull()
    expect(shareTokenOf('%E0%A4%A')).toBeNull()
  })
})

describe('what folders above give an item (rule 9)', () => {
  const person = (userId: string, name: string) => ({ userId, displayName: name, email: null, platform: null })
  const entry = (userId: string, name: string, role: 'viewer' | 'editor'): ArtifactAccessEntry => ({
    key: `identity:user:${userId}`,
    role,
    principal: { kind: 'identity', identity: `user:${userId}`, person: person(userId, name) }
  })
  const sharing = (over: Partial<ArtifactSharing> = {}): ArtifactSharing => ({
    owner: null,
    generalAccess: { tier: 'restricted', role: 'viewer', listed: false },
    editorsCanShare: true,
    conversation: null,
    entries: [],
    ...over
  })
  const near = {
    id: 'near',
    name: 'Launch',
    sharing: sharing({ owner: person('u-dan', 'Dan'), entries: [entry('u-ben', 'Ben', 'viewer')] })
  }
  const far = {
    id: 'far',
    name: 'Team',
    sharing: sharing({
      entries: [entry('u-ben', 'Ben', 'editor'), entry('u-cleo', 'Cleo', 'viewer')],
      generalAccess: { tier: 'organization', role: 'viewer', listed: true }
    })
  }

  it('keeps each principal’s highest role, the folder owner as an editor, and the widest general access', () => {
    const inherited = inheritedFrom([near, far])
    expect([...inherited.entries.values()].map((e) => [e.key, e.role, e.folder.name])).toEqual([
      ['identity:user:u-dan', 'editor', 'Launch'],
      ['identity:user:u-ben', 'editor', 'Team'],
      ['identity:user:u-cleo', 'viewer', 'Team']
    ])
    expect(inherited.generalAccess).toMatchObject({ tier: 'organization', role: 'viewer', folder: { name: 'Team' } })
  })

  it('merges an own entry a folder matches into the folder’s row, and adds what only folders give', () => {
    const inherited = inheritedFrom([near, far])
    const own = [entry('u-ben', 'Ben', 'viewer'), entry('u-cleo', 'Cleo', 'editor')]
    const rows = shareRows(own, inherited, 'identity:user:u-dan')
    expect(rows.map((r) => (r.kind === 'own' ? ['own', r.entry.key] : ['inherited', r.inherited.key]))).toEqual([
      ['inherited', 'identity:user:u-ben'],
      ['own', 'identity:user:u-cleo']
    ])
    // The item's owner is not listed again for owning a folder above.
    expect(shareRows([], inherited, null).map((r) => r.kind === 'inherited' && r.inherited.key)).toEqual([
      'identity:user:u-dan',
      'identity:user:u-ben',
      'identity:user:u-cleo'
    ])
  })

  it('says a lower role or general access only changes on the folder', () => {
    expect(lowersInherited('viewer', { role: 'editor' })).toBe(true)
    expect(lowersInherited('editor', { role: 'viewer' })).toBe(false)
    const from = inheritedFrom([far]).generalAccess
    const org = { tier: 'organization' as const, role: 'viewer' as const }
    expect(generalAccessHeldByFolder(org, { tier: 'restricted', role: 'viewer' }, from)).toBe(true)
    // An item that gives more than the folder can come down to it.
    expect(
      generalAccessHeldByFolder({ tier: 'link', role: 'viewer' }, { tier: 'restricted', role: 'viewer' }, from)
    ).toBe(false)
    expect(generalAccessHeldByFolder({ tier: 'restricted', role: 'viewer' }, org, from)).toBe(false)
    expect(generalAccessHeldByFolder(org, { tier: 'restricted', role: 'viewer' }, null)).toBe(false)
  })

  it('says who can open an item: its own general access, or a wider tier a folder gives', () => {
    const from = inheritedFrom([far]).generalAccess
    expect(openedBy(sharing(), from)).toEqual({ tier: 'organization', conversation: null })
    expect(openedBy(sharing(), null)).toEqual({ tier: 'restricted', conversation: null })
    // The item's own tier holds when it is as wide or wider, with its own conversation.
    const slack = { provider: 'slack', scopeId: 'C1' }
    const own = sharing({ generalAccess: { tier: 'link', role: 'viewer', listed: false }, conversation: slack })
    expect(openedBy(own, from)).toEqual({ tier: 'link', conversation: slack })
    const inConversation = { tier: 'conversation' as const, role: 'editor' as const, folder: { id: 'f', name: 'F' } }
    expect(openedBy(sharing(), { ...inConversation, conversation: slack })).toEqual({
      tier: 'conversation',
      conversation: slack
    })
  })

  it('copies a folder’s public page under Anyone with the link, and its console address otherwise', () => {
    const console_ = 'https://console.example.test/example/artifacts?folder=f1'
    const address = { live: true, link: null, linkPath: '/share/folders/tok' }
    expect(folderCopyLinkAddress('link', [address], console_, 'https://console.example.test')).toBe(
      'https://console.example.test/share/folders/tok'
    )
    expect(folderCopyLinkAddress('organization', [address], console_, 'https://console.example.test')).toBe(console_)
    // Not read yet, or off: nothing to copy until the address is live.
    expect(folderCopyLinkAddress('link', undefined, console_, 'https://console.example.test')).toBeNull()
    expect(
      folderCopyLinkAddress('link', [{ ...address, live: false }], console_, 'https://console.example.test')
    ).toBeNull()
  })
})
