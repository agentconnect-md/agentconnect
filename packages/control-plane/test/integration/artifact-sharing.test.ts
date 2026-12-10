// Artifact sharing interfaces (artifacts.md §6.1–§6.4, §8.3, D39, D42–D44): the list, general access, the retired editors switch and transfer, against real Postgres.
import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import { prisma } from '../setup.db.js'
import { buildHttpApp, type HttpApp } from '../fakes/build-http.js'
import { agentAndSession, harness, makeUser, publish } from '../fixtures/artifacts.js'
import { DEFAULT_ORG_ID, DEFAULT_OWNER_ID } from '../../prisma/seed.js'
import { TEST_API_KEY_PEPPER, TEST_SEALING_CIPHER } from '../fakes/build-http.js'
import { ArtifactShareCodec, ArtifactShareService, generalAccessFollowsLatestLink } from '../../src/artifacts/shares.js'
import { PgArtifactRepo } from '../../src/persistence/repositories/artifact.repo.js'
import { PgArtifactShareRepo } from '../../src/persistence/repositories/artifact-share.repo.js'
import type { SharingState } from '../../src/authorization/artifact-roles.js'
import { systemClock } from '../../src/domain/clock.js'

const ORG = `/api/v1/orgs/${DEFAULT_ORG_ID}`

const opened: HttpApp[] = []
afterEach(async () => {
  await Promise.all(opened.splice(0).map((a) => a.close()))
})

type Service = ReturnType<typeof harness>['service']

function appAs(userId: string, service: Service) {
  const built = buildHttpApp(prisma, { DEFAULT_OWNER_ID: userId }, undefined, undefined, { artifacts: service })
  opened.push(built)
  return built.app
}

const member = (role: 'owner' | 'collaborator' | 'viewer') => makeUser(`sharing-${role}-${randomUUID()}`, role)

/** A Restricted artifact Dana owns, with Erin as an editor and Vic as a viewer on its list, and Olga a member with no access. */
async function fixtures() {
  const h = harness()
  const [dana, erin, vic, olga] = await Promise.all([
    member('collaborator'),
    member('collaborator'),
    member('collaborator'),
    member('collaborator')
  ])
  const { agent, sessionId } = await agentAndSession({ visibility: 'private', ownerIdentity: `user:${dana}` })
  const { artifactId } = await publish(h, agent, sessionId)
  const as = (userId: string) => appAs(userId, h.service)
  const put = async (userId: string, path: string, payload: Record<string, unknown>) =>
    as(userId).inject({ method: 'PUT', url: `${ORG}/artifacts/${artifactId}/${path}`, payload })
  for (const [userId, role] of [
    [erin, 'editor'],
    [vic, 'viewer']
  ] as const) {
    const added = await put(dana, 'access', { principal: { kind: 'identity', identity: `user:${userId}` }, role })
    expect(added.statusCode).toBe(200)
  }
  return { h, dana, erin, vic, olga, artifactId, agent, as, put }
}

const row = (id: string) =>
  prisma.artifact.findUniqueOrThrow({ where: { id }, include: { access: { orderBy: { createdAt: 'asc' } } } })
const latestShares = (artifactId: string) =>
  prisma.artifactShare.findMany({ where: { artifactId, kind: 'latest' }, orderBy: { createdAt: 'asc' } })

describe('sharing interfaces: who may do what (artifacts.md §6.1)', () => {
  it('follows §6.1’s table for the list, general access and transfer: only the owner shares (D42)', async () => {
    const { dana, erin, vic, olga, artifactId, as, put } = await fixtures()
    const entry = (identity: string) => ({ principal: { kind: 'identity', identity }, role: 'viewer' })
    const access = (userId: string) => put(userId, 'access', entry('slack:T0EXAMPLE:U0EXAMPLE'))
    const remove = (userId: string) =>
      as(userId).inject({
        method: 'DELETE',
        url: `${ORG}/artifacts/${artifactId}/access?key=${encodeURIComponent('identity:slack:T0EXAMPLE:U0EXAMPLE')}`
      })
    const general = (userId: string) => put(userId, 'general-access', { tier: 'restricted' })
    const transfer = (userId: string, to: string) =>
      as(userId).inject({ method: 'POST', url: `${ORG}/artifacts/${artifactId}/transfer`, payload: { userId: to } })
    const codes = async (userId: string) => [
      (await access(userId)).statusCode,
      (await remove(userId)).statusCode,
      (await general(userId)).statusCode
    ]

    // The owner does everything.
    expect(await codes(dana)).toEqual([200, 200, 200])
    // An editor never shares, even where an old row still says editors could.
    expect(await codes(erin)).toEqual([403, 403, 403])
    expect((await access(erin)).json()).toMatchObject({ code: 'ARTIFACT_SHARE_FORBIDDEN' })
    await prisma.artifact.update({ where: { id: artifactId }, data: { editorsCanShare: true } })
    expect(await codes(erin)).toEqual([403, 403, 403])
    // A viewer only views.
    expect(await codes(vic)).toEqual([403, 403, 403])
    expect((await transfer(vic, erin)).statusCode).toBe(403)
    expect((await transfer(erin, erin)).statusCode).toBe(403)
    expect((await transfer(erin, erin)).json()).toMatchObject({ code: 'ARTIFACT_TRANSFER_FORBIDDEN' })
    // A member with no access, and an organization owner who cannot view a member's Restricted artifact: it does not exist.
    for (const userId of [olga, DEFAULT_OWNER_ID]) {
      expect(await codes(userId)).toEqual([404, 404, 404])
      expect((await transfer(userId, erin)).statusCode).toBe(404)
    }
    // An organization owner who can view it is a viewer there: no sharing and no transfer while the owner is a member.
    expect((await put(dana, 'general-access', { tier: 'organization', role: 'viewer' })).statusCode).toBe(200)
    expect(await codes(DEFAULT_OWNER_ID)).toEqual([403, 403, 403])
    expect((await transfer(DEFAULT_OWNER_ID, erin)).statusCode).toBe(403)

    // `getArtifact` says the same through the caller's role and permissions.
    const permissions = async (userId: string) => {
      const body = (await as(userId).inject({ method: 'GET', url: `${ORG}/artifacts/${artifactId}` })).json()
      return { role: body.role, ...body.permissions }
    }
    expect(await permissions(dana)).toMatchObject({
      role: 'owner',
      share: true,
      transferOwnership: true,
      setEditorsCanShare: false,
      delete: true,
      moderateLinks: true,
      sharePublic: true
    })
    expect(await permissions(erin)).toMatchObject({
      role: 'editor',
      rename: true,
      move: true,
      restore: true,
      share: false,
      transferOwnership: false,
      setEditorsCanShare: false,
      delete: false,
      moderateLinks: false
    })
    expect(await permissions(vic)).toMatchObject({
      role: 'viewer',
      rename: false,
      move: false,
      share: false,
      delete: false
    })
    expect(await permissions(DEFAULT_OWNER_ID)).toMatchObject({
      role: 'viewer',
      share: false,
      transferOwnership: false,
      delete: true,
      moderateLinks: true
    })
  })

  it('reads the owner, general access, the retired switch and every kind of entry', async () => {
    const { dana, erin, vic, artifactId, agent, put, as } = await fixtures()
    // A row written before D42 still reads as editors not sharing.
    await prisma.artifact.update({ where: { id: artifactId }, data: { editorsCanShare: true } })
    const chat = { kind: 'identity', identity: 'slack:T0EXAMPLE:U0EXAMPLE' }
    expect((await put(dana, 'access', { principal: chat, role: 'viewer' })).statusCode).toBe(200)
    // An agent's editors come only from migration; an existing entry's role can still change.
    const editors = { kind: 'agentEditors', agentId: agent.id }
    const refused = await put(dana, 'access', { principal: editors, role: 'editor' })
    expect(refused.statusCode).toBe(400)
    expect(refused.json()).toMatchObject({ details: { reason: 'agent-editors-fixed' } })
    await prisma.artifactAccess.create({
      data: {
        id: randomUUID(),
        orgId: DEFAULT_ORG_ID,
        artifactId,
        principal: 'agent_editors',
        agentId: agent.id,
        principalKey: `agent-editors:${agent.id}`,
        role: 'editor'
      }
    })
    const lowered = await put(dana, 'access', { principal: editors, role: 'viewer' })
    expect(lowered.statusCode).toBe(200)

    const body = (await as(erin).inject({ method: 'GET', url: `${ORG}/artifacts/${artifactId}` })).json()
    expect(body.role).toBe('editor')
    expect(body.sharing).toMatchObject({
      owner: { userId: dana, platform: null },
      generalAccess: { tier: 'restricted', role: 'viewer', listed: false },
      editorsCanShare: false,
      conversation: null
    })
    const byKey = new Map(body.sharing.entries.map((e: { key: string }) => [e.key, e]))
    expect(byKey.get(`identity:user:${erin}`)).toMatchObject({
      role: 'editor',
      principal: {
        kind: 'identity',
        identity: `user:${erin}`,
        person: { userId: erin, email: expect.stringContaining('@example.test') }
      }
    })
    // Only people and an agent's editors are on the list; the organization and a conversation never are (D44).
    expect([...byKey.keys()].sort()).toEqual(
      [
        `identity:user:${erin}`,
        `identity:user:${vic}`,
        'identity:slack:T0EXAMPLE:U0EXAMPLE',
        `agent-editors:${agent.id}`
      ].sort()
    )
    expect(byKey.get('identity:slack:T0EXAMPLE:U0EXAMPLE')).toMatchObject({
      role: 'viewer',
      principal: { ...chat, person: { userId: null, platform: 'slack' } }
    })
    expect(byKey.get(`agent-editors:${agent.id}`)).toMatchObject({
      role: 'viewer',
      principal: { kind: 'agentEditors', agentId: agent.id, agentName: agent.name }
    })
    // List rows carry the same sharing.
    const listed = (await as(erin).inject({ method: 'GET', url: `${ORG}/artifacts` })).json()
    expect(listed.artifacts.find((a: { id: string }) => a.id === artifactId)?.sharing).toEqual(body.sharing)
  })

  it('checks who can go on the list', async () => {
    const { dana, put } = await fixtures()
    const outsider = await prisma.user.create({
      data: { id: randomUUID(), email: `outsider-${randomUUID()}@example.test` }
    })
    const reasonFor = async (principal: Record<string, unknown>) => {
      const res = await put(dana, 'access', { principal, role: 'viewer' })
      return res.statusCode === 400 ? res.json().details.reason : res.statusCode
    }
    expect(await reasonFor({ kind: 'identity', identity: `user:${dana}` })).toBe('owner')
    expect(await reasonFor({ kind: 'identity', identity: `user:${outsider.id}` })).toBe('not-a-member')
    expect(await reasonFor({ kind: 'identity', identity: 'slack:U0EXAMPLE' })).toBe('identity-shape')
    expect(await reasonFor({ kind: 'identity', identity: 'slack:T0EXAMPLE: U0' })).toBe('identity-shape')
    expect(await reasonFor({ kind: 'identity', identity: 'feishu:cn:cli_example:on_example' })).toBe(200)
  })

  it('refuses the organization and a conversation on the list: they are General access choices (D44)', async () => {
    const { dana, artifactId, put } = await fixtures()
    const scope = await prisma.externalScope.create({
      data: {
        orgId: DEFAULT_ORG_ID,
        provider: 'slack',
        realmKey: 'T-EXAMPLE',
        resourceKind: 'channel',
        resourceKey: `C-${randomUUID()}`
      }
    })
    await prisma.artifact.update({
      where: { id: artifactId },
      data: { visibility: 'external', externalProvider: 'slack', externalScopeId: scope.id }
    })
    for (const principal of [
      { kind: 'organization' },
      { kind: 'conversation', provider: 'slack', scopeId: scope.id },
      { kind: 'conversation', provider: 'slack', scopeId: randomUUID() }
    ]) {
      const res = await put(dana, 'access', { principal, role: 'editor' })
      expect(res.statusCode).toBe(400)
      expect(res.json()).toMatchObject({
        code: 'ARTIFACT_ACCESS_PRINCIPAL_INVALID',
        details: { reason: 'general-access-only' }
      })
    }
    const after = await row(artifactId)
    expect(after.access.map((entry) => entry.principal)).toEqual(['identity', 'identity'])
    expect(after.generalAccess).toBe('restricted')
  })

  it('sets Anyone in the conversation only on an artifact created in one, and keeps listed for the organization', async () => {
    const { dana, artifactId, put } = await fixtures()
    const refused = await put(dana, 'general-access', { tier: 'conversation', role: 'editor' })
    expect(refused.statusCode).toBe(409)
    expect(refused.json()).toMatchObject({ code: 'ARTIFACT_NO_CONVERSATION' })
    const scope = await prisma.externalScope.create({
      data: {
        orgId: DEFAULT_ORG_ID,
        provider: 'slack',
        realmKey: 'T-EXAMPLE',
        resourceKind: 'channel',
        resourceKey: `C-${randomUUID()}`
      }
    })
    await prisma.artifact.update({
      where: { id: artifactId },
      data: { visibility: 'external', externalProvider: 'slack', externalScopeId: scope.id }
    })
    const set = await put(dana, 'general-access', { tier: 'conversation', role: 'editor', listed: true })
    expect(set.statusCode).toBe(200)
    expect(set.json().sharing).toMatchObject({
      generalAccess: { tier: 'conversation', role: 'editor', listed: false },
      conversation: { provider: 'slack', scopeId: scope.id }
    })
    const org = await put(dana, 'general-access', { tier: 'organization', role: 'editor', listed: true })
    expect(org.json().sharing.generalAccess).toMatchObject({ tier: 'organization', role: 'editor', listed: true })
    // Nothing is unlisted (D43): asking for it still lists the organization tier.
    const unlisted = await put(dana, 'general-access', { tier: 'organization', role: 'viewer', listed: false })
    expect(unlisted.json().sharing.generalAccess).toMatchObject({ tier: 'organization', role: 'viewer', listed: true })
    expect((await row(artifactId)).listed).toBe(true)
    const restricted = await put(dana, 'general-access', { tier: 'restricted', role: 'editor' })
    expect(restricted.json().sharing.generalAccess).toMatchObject({ tier: 'restricted', role: 'viewer', listed: false })
  })

  it('refuses an editor who removes their own access: editors never change the list (D42)', async () => {
    const { erin, artifactId, as } = await fixtures()
    const res = await as(erin).inject({
      method: 'DELETE',
      url: `${ORG}/artifacts/${artifactId}/access?key=${encodeURIComponent(`identity:user:${erin}`)}`
    })
    expect(res.statusCode).toBe(403)
    expect((await as(erin).inject({ method: 'GET', url: `${ORG}/artifacts/${artifactId}` })).json().role).toBe('editor')
  })
})

describe('the retired editors-can-share switch (artifacts.md D42)', () => {
  it('answers the body and changes nothing for false, refuses true, and hides the artifact from non-viewers', async () => {
    const { dana, erin, vic, olga, artifactId, put } = await fixtures()
    const before = await row(artifactId)
    for (const userId of [dana, erin, vic]) {
      const off = await put(userId, 'editors-can-share', { enabled: false })
      expect(off.statusCode).toBe(200)
      expect(off.json()).toMatchObject({ id: artifactId, sharing: { editorsCanShare: false } })
      const on = await put(userId, 'editors-can-share', { enabled: true })
      expect(on.statusCode).toBe(409)
      expect(on.json()).toMatchObject({ code: 'ARTIFACT_EDITORS_CANNOT_SHARE' })
    }
    for (const userId of [olga, DEFAULT_OWNER_ID]) {
      expect((await put(userId, 'editors-can-share', { enabled: false })).statusCode).toBe(404)
      expect((await put(userId, 'editors-can-share', { enabled: true })).statusCode).toBe(404)
    }
    const after = await row(artifactId)
    expect({ editorsCanShare: after.editorsCanShare, updatedAt: after.updatedAt }).toEqual({
      editorsCanShare: false,
      updatedAt: before.updatedAt
    })
  })

  it('does the same for a folder', async () => {
    const { dana, erin, olga, as } = await fixtures()
    const created = await as(dana).inject({
      method: 'POST',
      url: `${ORG}/artifact-folders`,
      payload: { name: 'Plans' }
    })
    expect(created.statusCode).toBe(201)
    const folderId = created.json().id as string
    const shared = await as(dana).inject({
      method: 'PUT',
      url: `${ORG}/artifact-folders/${folderId}/access`,
      payload: { principal: { kind: 'identity', identity: `user:${erin}` }, role: 'editor' }
    })
    expect(shared.statusCode).toBe(200)
    const set = (userId: string, enabled: boolean) =>
      as(userId).inject({
        method: 'PUT',
        url: `${ORG}/artifact-folders/${folderId}/editors-can-share`,
        payload: { enabled }
      })
    for (const userId of [dana, erin]) {
      const off = await set(userId, false)
      expect(off.statusCode).toBe(200)
      expect(off.json()).toMatchObject({ id: folderId, sharing: { editorsCanShare: false } })
      expect((await set(userId, true)).json()).toMatchObject({ statusCode: 409, code: 'ARTIFACT_EDITORS_CANNOT_SHARE' })
    }
    expect((await set(olga, false)).statusCode).toBe(404)
    expect((await set(olga, true)).statusCode).toBe(404)
    expect((await prisma.artifactFolder.findUniqueOrThrow({ where: { id: folderId } })).editorsCanShare).toBe(false)
  })
})

describe('transferring ownership (artifacts.md §6.4, D39)', () => {
  it('moves ownership to a member on the list, keeping the old owner as an editor', async () => {
    const { dana, erin, olga, artifactId, as } = await fixtures()
    const transfer = (userId: string, to: string) =>
      as(userId).inject({ method: 'POST', url: `${ORG}/artifacts/${artifactId}/transfer`, payload: { userId: to } })
    const notOnList = await transfer(dana, olga)
    expect(notOnList.statusCode).toBe(409)
    expect(notOnList.json()).toMatchObject({
      code: 'ARTIFACT_TRANSFER_TARGET_INVALID',
      details: { reason: 'not-on-list' }
    })
    expect((await transfer(dana, dana)).json()).toMatchObject({ details: { reason: 'already-owner' } })

    const done = await transfer(dana, erin)
    expect(done.statusCode).toBe(200)
    expect(done.json()).toMatchObject({ role: 'editor', sharing: { owner: { userId: erin } } })
    const after = await row(artifactId)
    expect(after.ownerIdentity).toBe(`user:${erin}`)
    expect(after.access.map((entry) => [entry.principalKey, entry.role])).toEqual(
      expect.arrayContaining([[`identity:user:${dana}`, 'editor']])
    )
    expect(after.access.some((entry) => entry.principalKey === `identity:user:${erin}`)).toBe(false)
    // The old owner is now an editor and may not transfer it back.
    expect((await transfer(dana, dana)).statusCode).toBe(403)
    expect((await as(erin).inject({ method: 'GET', url: `${ORG}/artifacts/${artifactId}` })).json().role).toBe('owner')
  })

  it('lets an organization owner transfer a not-yet-linked owner’s artifact without viewing it', async () => {
    const { erin, artifactId, as } = await fixtures()
    await prisma.artifact.update({ where: { id: artifactId }, data: { ownerIdentity: 'slack:T0EXAMPLE:U0OWNER' } })
    // They cannot share it, so they cannot add anyone: the transfer goes to someone already on the list.
    const add = await as(DEFAULT_OWNER_ID).inject({
      method: 'PUT',
      url: `${ORG}/artifacts/${artifactId}/access`,
      payload: { principal: { kind: 'organization' }, role: 'viewer' }
    })
    expect(add.statusCode).toBe(404)
    const done = await as(DEFAULT_OWNER_ID).inject({
      method: 'POST',
      url: `${ORG}/artifacts/${artifactId}/transfer`,
      payload: { userId: erin }
    })
    expect(done.statusCode).toBe(204)
    const after = await row(artifactId)
    expect(after.ownerIdentity).toBe(`user:${erin}`)
    expect(after.access.find((entry) => entry.principalKey === 'identity:slack:T0EXAMPLE:U0OWNER')?.role).toBe('editor')
  })
})

describe('Anyone with the link and the latest link (artifacts.md §8.3)', () => {
  it('turns the latest link on and off with the tier, without moving general access back', async () => {
    const { dana, artifactId, put, as } = await fixtures()
    const link = await put(dana, 'general-access', { tier: 'link', role: 'viewer' })
    expect(link.statusCode).toBe(200)
    expect(link.json().sharing.generalAccess.tier).toBe('link')
    const [first] = await latestShares(artifactId)
    expect(first).toMatchObject({ audience: 'public', revokedAt: null })

    // Organization owners' review lists it.
    const review = await as(DEFAULT_OWNER_ID).inject({ method: 'GET', url: `${ORG}/artifact-shares` })
    expect(review.statusCode).toBe(200)
    expect(review.json().shares).toEqual([
      expect.objectContaining({ id: first!.id, kind: 'latest', artifact: expect.objectContaining({ id: artifactId }) })
    ])

    // Choosing it again changes nothing.
    const again = await put(dana, 'general-access', { tier: 'link', role: 'viewer' })
    expect(again.json().updatedAt).toBe(link.json().updatedAt)
    expect(await latestShares(artifactId)).toHaveLength(1)

    // Leaving it turns the link off; the organization tier is always listed (D43).
    const org = await put(dana, 'general-access', { tier: 'organization', role: 'viewer', listed: false })
    expect(org.json().sharing.generalAccess).toMatchObject({ tier: 'organization', role: 'viewer', listed: true })
    expect((await row(artifactId)).generalAccess).toBe('organization')
    expect((await latestShares(artifactId))[0]!.revokedAt).not.toBeNull()
    expect((await as(DEFAULT_OWNER_ID).inject({ method: 'GET', url: `${ORG}/artifact-shares` })).json().shares).toEqual(
      []
    )

    // Choosing it again brings back the same link.
    await put(dana, 'general-access', { tier: 'link', role: 'editor' })
    const [back] = await latestShares(artifactId)
    expect(back).toMatchObject({ id: first!.id, tokenHash: first!.tokenHash, audience: 'public', revokedAt: null })
    expect((await row(artifactId)).generalAccessRole).toBe('editor')
  })

  it('switches an older client’s org latest link to public, and turns it off for a narrower tier', async () => {
    const { dana, artifactId, put, as } = await fixtures()
    const shares = `${ORG}/artifacts/${artifactId}/shares`
    const created = await as(dana).inject({ method: 'POST', url: shares, payload: { audience: 'org' } })
    expect(created.statusCode).toBe(201)
    expect((await row(artifactId)).generalAccess).toBe('organization')

    // The organization tier keeps an org latest link.
    await put(dana, 'general-access', { tier: 'organization', role: 'editor', listed: true })
    expect((await latestShares(artifactId))[0]).toMatchObject({ audience: 'org', revokedAt: null })

    await put(dana, 'general-access', { tier: 'link', role: 'viewer' })
    const [switched] = await latestShares(artifactId)
    expect(switched).toMatchObject({ id: created.json().id, audience: 'public', revokedAt: null })
    expect((await row(artifactId)).generalAccess).toBe('link')

    // An older client turning the link off still narrows general access (§8.3), as before.
    expect((await as(dana).inject({ method: 'DELETE', url: `${shares}/${switched!.id}` })).statusCode).toBe(204)
    expect((await row(artifactId)).generalAccess).toBe('restricted')

    // A tier narrower than the organization turns an org latest link off.
    await as(dana).inject({ method: 'POST', url: shares, payload: { audience: 'org' } })
    const restricted = await put(dana, 'general-access', { tier: 'restricted' })
    expect(restricted.json().sharing.generalAccess.tier).toBe('restricted')
    expect((await latestShares(artifactId))[0]!.revokedAt).not.toBeNull()
  })
})

describe('general access and its link under racing changes (artifacts.md §8.3)', () => {
  const shares = () =>
    new ArtifactShareService({
      shares: new PgArtifactShareRepo(prisma),
      codec: new ArtifactShareCodec(TEST_API_KEY_PEPPER),
      cipher: TEST_SEALING_CIPHER,
      clock: systemClock,
      latestLinkChanged: generalAccessFollowsLatestLink(new PgArtifactRepo(prisma))
    })
  const tier = (generalAccess: 'restricted' | 'link') => (state: SharingState) => ({ ...state, generalAccess })
  const latest = (artifactId: string) =>
    prisma.artifactShare.findFirst({ where: { artifactId, kind: 'latest' }, select: { revokedAt: true } })

  it('keeps the link of a later Anyone with the link when an earlier Restricted turns links off late', async () => {
    const h = harness()
    const { agent, sessionId } = await agentAndSession()
    const { artifactId } = await publish(h, agent, sessionId)
    const repo = new PgArtifactRepo(prisma)
    const service = shares()
    // A writes Restricted and pauses; B writes the link tier and turns the link on; A's turn-off then lands.
    await repo.changeSharing(DEFAULT_ORG_ID, artifactId, tier('restricted'))
    await repo.changeSharing(DEFAULT_ORG_ID, artifactId, tier('link'))
    expect((await service.latestPublic(DEFAULT_ORG_ID, artifactId, `user:${DEFAULT_OWNER_ID}`)).state).toBe('live')
    expect(await service.turnOffLatest(DEFAULT_ORG_ID, artifactId)).toBe(0)
    expect((await prisma.artifact.findUniqueOrThrow({ where: { id: artifactId } })).generalAccess).toBe('link')
    expect((await latest(artifactId))?.revokedAt).toBeNull()
  })

  it('turns no link on for an earlier Anyone with the link once a later Restricted has landed', async () => {
    const h = harness()
    const { agent, sessionId } = await agentAndSession()
    const { artifactId } = await publish(h, agent, sessionId)
    const repo = new PgArtifactRepo(prisma)
    const service = shares()
    // B writes the link tier and pauses; A writes Restricted and turns links off; B's turn-on then lands.
    await repo.changeSharing(DEFAULT_ORG_ID, artifactId, tier('link'))
    await repo.changeSharing(DEFAULT_ORG_ID, artifactId, tier('restricted'))
    await service.turnOffLatest(DEFAULT_ORG_ID, artifactId)
    expect((await service.latestPublic(DEFAULT_ORG_ID, artifactId, `user:${DEFAULT_OWNER_ID}`)).state).toBe('forbidden')
    expect((await prisma.artifact.findUniqueOrThrow({ where: { id: artifactId } })).generalAccess).toBe('restricted')
    expect(await latest(artifactId)).toBeNull()
  })
})
