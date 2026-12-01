import { describe, expect, it } from 'vitest'
import { OrgInviteLinkCodec } from '../registry/orgInviteLink.js'
import type { ArtifactShareRecord, ArtifactShareRepo } from '../persistence/ports.js'
import type { SecretCipher } from '../secrets/cipher.js'
import { systemClock } from '../domain/clock.js'
import { ArtifactShareCodec, ArtifactShareService, artifactShareLinkPath } from './shares.js'

const PEPPER = 'artifact-share-unit-pepper-0123456789abcdef'

describe('ArtifactShareCodec', () => {
  it('mints a 256-bit base64url token whose hash it can recompute, and shows only its tail', () => {
    const codec = new ArtifactShareCodec(PEPPER)
    const minted = codec.mint()
    expect(minted.token).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(minted.hash).toMatch(/^[0-9a-f]{64}$/)
    expect(minted.hash).not.toContain(minted.token)
    expect(codec.hash(minted.token)).toBe(minted.hash)
    expect(minted.displayTail).toBe(`…${minted.token.slice(-6)}`)
    expect(codec.mint().token).not.toBe(minted.token)
    expect(artifactShareLinkPath(minted.token)).toBe(`/share/${minted.token}`)
  })

  it('refuses a malformed token and never hashes like another token kind or pepper', () => {
    const codec = new ArtifactShareCodec(PEPPER)
    for (const bad of ['', 'short', `${'A'.repeat(43)}=`, `${'A'.repeat(42)}.`]) expect(codec.hash(bad)).toBeNull()
    const token = codec.mint().token
    expect(new OrgInviteLinkCodec(PEPPER).hash(token)).not.toBe(codec.hash(token))
    expect(new ArtifactShareCodec(`${PEPPER}-other`).hash(token)).not.toBe(codec.hash(token))
  })
})

describe('ArtifactShareService', () => {
  const cipher: SecretCipher = {
    seal: async (plaintext, scope) => `sealed:${JSON.stringify(scope)}:${plaintext}`,
    open: async (stored) => stored.slice(stored.lastIndexOf(':') + 1)
  }
  const share = (patch: Partial<ArtifactShareRecord>): ArtifactShareRecord => ({
    id: 's-1',
    orgId: 'org-1',
    artifactId: 'a-1',
    kind: 'latest',
    revisionNumber: null,
    displayTail: '…abcdef',
    audience: 'org',
    legacy: false,
    sealedToken: null,
    createdByIdentity: 'user:u-1',
    enabledByIdentity: 'user:u-1',
    createdAt: new Date(0),
    updatedAt: new Date(0),
    revokedAt: null,
    ...patch
  })

  it('seals a new token under the organization’s scope and opens it again as the link', async () => {
    const codec = new ArtifactShareCodec(PEPPER)
    let sealed: string | undefined
    const shares = {
      find: async () => null,
      turnOn: async (input: { fresh?: { sealedToken: string } }) => {
        sealed = input.fresh?.sealedToken
        return { state: 'live', share: share({ sealedToken: sealed ?? null }), turnedOn: true }
      }
    } as unknown as ArtifactShareRepo
    const service = new ArtifactShareService({
      shares,
      codec,
      cipher,
      clock: systemClock,
      webAppUrl: 'https://console.example.test/'
    })
    const result = await service.turnOn({
      orgId: 'org-1',
      artifactId: 'a-1',
      target: { kind: 'latest' },
      audience: 'org',
      enabledByIdentity: 'user:u-1',
      mayTurnOn: true
    })
    expect(sealed).toMatch(/^sealed:\{"kind":"org","orgId":"org-1"\}:/)
    if (result.state !== 'live') throw new Error('expected a live link')
    expect(result.link.linkPath).toBe(`/share/${result.link.token}`)
    expect(result.link.link).toBe(`https://console.example.test/share/${result.link.token}`)
    expect(codec.hash(result.link.token)).toMatch(/^[0-9a-f]{64}$/)
  })

  it('has no address for a legacy link, whose token was never stored', async () => {
    const service = new ArtifactShareService({
      shares: {} as ArtifactShareRepo,
      codec: new ArtifactShareCodec(PEPPER),
      cipher,
      clock: systemClock
    })
    expect(await service.linkOf(share({ legacy: true, kind: 'revision', revisionNumber: 1 }))).toBeNull()
  })

  it('tells an address a reset replaced from one that never existed', async () => {
    const codec = new ArtifactShareCodec(PEPPER)
    const retired = codec.mint()
    const shares = {
      findByTokenHash: async () => null,
      isRetiredToken: async (hash: string) => hash === retired.hash
    } as unknown as ArtifactShareRepo
    const service = new ArtifactShareService({ shares, codec, cipher, clock: systemClock })
    expect(await service.resolve(retired.token)).toEqual({ state: 'replaced' })
    expect(await service.resolve(codec.mint().token)).toBeNull()
    expect(await service.resolve('short')).toBeNull()
  })
})
