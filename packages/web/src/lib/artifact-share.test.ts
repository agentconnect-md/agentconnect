import { describe, expect, it } from 'vitest'
import { ApiError } from '@/lib/api'
import type { ArtifactShareDto } from '@/lib/artifact'
import {
  canResetShare,
  canSharePublicly,
  canTurnOffShare,
  defaultShareTarget,
  groupShares,
  liveShares,
  shareLink,
  sharePageProblem,
  shareRequest,
  shareTokenOf,
  turnedOffShare,
  upsertShare
} from './artifact-share'

const none = { rename: false, changeAudience: false, sharePublic: false, revokeShares: false }
const all = { rename: true, changeAudience: true, sharePublic: true, revokeShares: true }
const member = { artifact: { permissions: none }, userId: 'user-2' }
const manager = { ...member, artifact: { permissions: all } }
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

describe('who may act in the Share dialog (artifacts.md §6.3)', () => {
  it('leaves public links and audience switches to the CP’s `sharePublic`', () => {
    expect(canSharePublicly(manager)).toBe(true)
    expect(canSharePublicly({ ...member, artifact: { permissions: { ...none, sharePublic: true } } })).toBe(true)
    expect(canSharePublicly({ ...member, artifact: { permissions: { ...all, sharePublic: false } } })).toBe(false)
    expect(canSharePublicly(member)).toBe(false)
  })

  it('lets the member who last turned a link on turn it off, and only that one', () => {
    expect(canTurnOffShare(member, { enabledBy: person('user-2') })).toBe(true)
    expect(canTurnOffShare(member, { enabledBy: person('user-3') })).toBe(false)
    expect(canTurnOffShare({ ...member, userId: null }, { enabledBy: person(null) })).toBe(false)
    expect(canTurnOffShare(manager, { enabledBy: person('user-3') })).toBe(true)
  })

  it('resets only with the CP’s `revokeShares`, and never a legacy link', () => {
    expect(canResetShare(member, { legacy: false })).toBe(false)
    expect(canResetShare(manager, { legacy: false })).toBe(true)
    expect(
      canResetShare({ ...member, artifact: { permissions: { ...none, revokeShares: true } } }, { legacy: false })
    ).toBe(true)
    expect(canResetShare(manager, { legacy: true })).toBe(false)
  })
})

describe('which link the dialog gives (artifacts.md §8.3)', () => {
  it('gives the latest link on the newest revision and the shown revision’s link otherwise', () => {
    expect(defaultShareTarget(4, true)).toEqual({ kind: 'latest' })
    expect(defaultShareTarget(2, false)).toEqual({ kind: 'revision', revision: 2 })
    expect(shareRequest({ kind: 'latest' }, 'public')).toEqual({ audience: 'public' })
    expect(shareRequest({ kind: 'revision', revision: 2 }, 'org')).toEqual({ revision: 2, audience: 'org' })
  })

  it('groups the target, the other live links and the live legacy ones', () => {
    const latest = link('latest', { kind: 'latest', revision: null })
    const r2 = link('r2')
    const r3off = link('r3', { revision: 3, live: false })
    const old = link('old', { legacy: true, token: null, linkPath: null })
    const shares = [latest, r2, r3off, old]
    expect(groupShares(shares, { kind: 'latest' })).toEqual({ target: latest, others: [r2], legacy: [old] })
    expect(groupShares(shares, { kind: 'revision', revision: 2 })).toEqual({
      target: r2,
      others: [latest],
      legacy: [old]
    })
    // An off link is still the target, so sharing again says the same address comes back.
    expect(groupShares(shares, { kind: 'revision', revision: 3 }).target).toBe(r3off)
    // A legacy link is never the target, even on its own revision.
    expect(groupShares([old], { kind: 'revision', revision: 2 }).target).toBeNull()
  })

  it('keeps a turned-off link listed as off, but drops a legacy one', () => {
    const r2 = link('r2')
    const old = link('old', { legacy: true })
    const after = turnedOffShare([r2, old], r2, '2026-11-30T00:00:00.000Z')
    expect(after.find((s) => s.id === 'r2')).toMatchObject({ live: false, revokedAt: '2026-11-30T00:00:00.000Z' })
    expect(turnedOffShare([r2, old], old, '2026-11-30T00:00:00.000Z').map((s) => s.id)).toEqual(['r2'])
  })

  it('replaces a changed link in place and puts a new one first', () => {
    const r2 = link('r2')
    expect(upsertShare([r2], { ...r2, audience: 'public' })).toEqual([{ ...r2, audience: 'public' }])
    expect(upsertShare([r2], link('latest')).map((s) => s.id)).toEqual(['latest', 'r2'])
    expect(upsertShare(undefined, r2)).toEqual([r2])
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
