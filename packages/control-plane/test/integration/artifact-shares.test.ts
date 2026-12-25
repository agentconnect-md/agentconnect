// Artifact links (artifacts.md §6.3, §7.1, §8.3, D27, D45): the `latest` link managed under the organization, read outside it, against real Postgres.
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { randomUUID } from 'node:crypto'
import { exportJWK, generateKeyPair, SignJWT } from 'jose'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { prisma } from '../setup.db.js'
import { buildHttpApp, TEST_API_KEY_PEPPER, type HttpApp } from '../fakes/build-http.js'
import type { ArtifactInitiator } from '@agentconnect.md/protocol'
import {
  agentAndSession,
  channelSession,
  harness,
  ORG_OWNER,
  makeUser,
  manifestOf,
  newSession,
  publish
} from '../fixtures/artifacts.js'
import { ArtifactRefusal } from '../../src/artifacts/service.js'
import { ArtifactShareCodec, generalAccessFollowsLatestLink } from '../../src/artifacts/shares.js'
import { PgArtifactRepo } from '../../src/persistence/repositories/artifact.repo.js'
import { attachmentDisposition } from '../../src/file-transfer/transfer.js'
import { PgUserRepo } from '../../src/persistence/index.js'
import type { CronRecord } from '../../src/persistence/ports.js'
import { DEFAULT_ORG_ID, DEFAULT_OWNER_ID } from '../../prisma/seed.js'

const ORG = `/api/v1/orgs/${DEFAULT_ORG_ID}`
const READ = '/api/v1/artifact-shares/read'
const FILE = '/api/v1/artifact-shares/file'
const FILES = '/api/v1/artifact-shares/files'
const OIDC_AUDIENCE = 'artifact-share-test'

const opened: HttpApp[] = []
afterEach(async () => {
  await Promise.all(opened.splice(0).map((a) => a.close()))
})

let oidcServer: Server
let oidcIssuer = ''
let mintBearer: (subject: string) => Promise<string>

beforeAll(async () => {
  const { privateKey, publicKey } = await generateKeyPair('RS256')
  const jwk = { ...(await exportJWK(publicKey)), alg: 'RS256', kid: 'share-test', use: 'sig' }
  oidcServer = createServer((req, res) => {
    res.setHeader('content-type', 'application/json')
    if (req.url === '/.well-known/openid-configuration') {
      res.end(JSON.stringify({ issuer: oidcIssuer, jwks_uri: `${oidcIssuer}/jwks` }))
      return
    }
    if (req.url === '/jwks') {
      res.end(JSON.stringify({ keys: [jwk] }))
      return
    }
    res.statusCode = 404
    res.end('{}')
  })
  await new Promise<void>((resolve, reject) => {
    oidcServer.once('error', reject)
    oidcServer.listen(0, '127.0.0.1', resolve)
  })
  oidcIssuer = `http://127.0.0.1:${(oidcServer.address() as AddressInfo).port}`
  mintBearer = (subject) =>
    new SignJWT({ email: `${subject}@example.test` })
      .setProtectedHeader({ alg: 'RS256', kid: 'share-test' })
      .setIssuer(oidcIssuer)
      .setAudience(OIDC_AUDIENCE)
      .setSubject(subject)
      .setIssuedAt()
      .setExpirationTime('10m')
      .sign(privateKey)
})

afterAll(
  () =>
    new Promise<void>((resolve, reject) => {
      oidcServer.close((err) => (err ? reject(err) : resolve()))
    })
)

type Service = ReturnType<typeof harness>['service']

/** devAuth as `userId`: every request is that member, with or without a bearer. */
function appAs(userId: string, service: Service | undefined) {
  const built = buildHttpApp(prisma, { DEFAULT_OWNER_ID: userId }, undefined, undefined, {
    ...(service ? { artifacts: service } : {})
  })
  opened.push(built)
  return built.app
}

/** Real OIDC, so a request without a bearer is anonymous. */
function oidcApp(service: Service) {
  const built = buildHttpApp(prisma, { OIDC_ISSUER: oidcIssuer, OIDC_AUDIENCE }, undefined, undefined, {
    artifacts: service
  })
  opened.push(built)
  return built.app
}

async function member(role: 'owner' | 'collaborator' | 'viewer') {
  const sub = `share-${role}-${randomUUID()}`
  return { sub, userId: await makeUser(sub, role) }
}

const bearer = async (sub: string) => ({ authorization: `Bearer ${await mintBearer(sub)}` })

it.each(['organizationConversation', 'publicConversation'] as const)(
  'requires organization membership to read and sign the %s default, without minting a share',
  async (field) => {
    const h = harness()
    const owner = await member('collaborator')
    const reader = await member('viewer')
    const outsider = `outside-${randomUUID()}`
    await new PgUserRepo(prisma).provisionOidcUser({
      oidcSubject: outsider,
      email: `${outsider}@example.test`,
      emailVerified: true
    })
    const { agent } = await agentAndSession({ ownerIdentity: `user:${owner.userId}` })
    const { sessionId } = await channelSession(agent.id, { ownerIdentity: `user:${owner.userId}` })
    const folder = await h.service.createFolder(DEFAULT_ORG_ID, {
      agentId: agent.id,
      sessionId,
      name: 'Organization channel',
      [field]: true
    })
    const app = oidcApp(h.service)
    for (const folderId of [undefined, folder.folderId]) {
      const begin = await h.service.begin(DEFAULT_ORG_ID, agent, {
        agentId: agent.id,
        sessionId,
        title: 'Organization report',
        [field]: true,
        ...(folderId ? { folderId } : {}),
        manifest: manifestOf(['index.html', '<p>report</p>']),
        network: 'cluster',
        idempotencyKey: `organization-${randomUUID()}`
      })
      h.upload(begin)
      const result = await h.service.complete(DEFAULT_ORG_ID, {
        agentId: agent.id,
        artifactId: begin.artifactId,
        revision: begin.revision
      })
      expect(result.publicLink).toBeUndefined()
      const path = `${ORG}/artifacts/${result.artifactId}`
      for (const url of [
        path,
        `${path}/revisions/1/file?path=index.html`,
        `${ORG}/artifact-folders/${folder.folderId}`
      ]) {
        expect((await app.inject({ method: 'GET', url, headers: await bearer(reader.sub) })).statusCode).toBe(200)
        expect((await app.inject({ method: 'GET', url })).statusCode).toBe(401)
        const denied = await app.inject({ method: 'GET', url, headers: await bearer(outsider) })
        expect(denied.statusCode).toBe(404)
        expect(denied.body).not.toContain('X-Amz-Signature')
      }
      const read = await app.inject({ method: 'GET', url: path, headers: await bearer(reader.sub) })
      expect(read.json()).toMatchObject({
        role: 'viewer',
        permissions: { share: false, restore: false },
        sharing: { generalAccess: { tier: 'organization', role: 'viewer' } }
      })
      const list = await app.inject({ method: 'GET', url: `${ORG}/artifacts`, headers: await bearer(reader.sub) })
      expect(list.body).toContain(result.artifactId)
      const req = { agentId: agent.id, sessionId, initiator: { kind: 'console' as const, userId: reader.userId } }
      expect(
        (await h.service.fetch(DEFAULT_ORG_ID, { ...req, artifactId: result.artifactId, network: 'cluster' })).downloads
      ).toHaveLength(1)
      expect(
        (await h.service.list(DEFAULT_ORG_ID, req)).artifacts.some((a) => a.artifactId === result.artifactId)
      ).toBe(true)
      expect(
        (
          await app.inject({
            method: 'PUT',
            url: `${path}/general-access`,
            payload: { tier: 'link' },
            headers: await bearer(reader.sub)
          })
        ).statusCode
      ).toBe(403)
    }
    expect(folder.publicLink).toBeUndefined()
    expect(await prisma.artifactShare.count()).toBe(0)
    for (const [url, payload] of [
      [READ, { token: 'no-default-token' }],
      [FILE, { token: 'no-default-token', path: 'index.html' }],
      ['/api/v1/artifact-folder-shares/read', { token: 'no-default-token' }],
      [
        '/api/v1/artifact-folder-shares/file',
        { token: 'no-default-token', artifactId: randomUUID(), path: 'index.html' }
      ]
    ] as const) {
      const denied = await app.inject({ method: 'POST', url, payload })
      expect(denied.statusCode).toBe(404)
      expect(denied.body).not.toContain('X-Amz-Signature')
    }
  }
)

/** A private artifact owned by Dana and an organization-visible one she also owns, each with a ready revision 1. */
async function fixtures() {
  const h = harness()
  const dana = await member('collaborator')
  const erin = await member('collaborator')
  const priv = await agentAndSession({ visibility: 'private', ownerIdentity: `user:${dana.userId}` })
  const privateArtifact = await publish(h, priv.agent, priv.sessionId)
  const org = await agentAndSession()
  const orgArtifact = await publish(h, org.agent, org.sessionId, {
    initiator: { kind: 'console', userId: dana.userId },
    manifest: manifestOf(['index.html', '<p>v1</p>'], ['img/chart.png', 'png', 'image/png'])
  })
  // As §16.1 migrates an organization-visible artifact: the organization · Editor, and editors never share (D42).
  await prisma.artifact.update({ where: { id: orgArtifact.artifactId }, data: { generalAccessRole: 'editor' } })
  return { h, dana, erin, privateArtifact, orgArtifact, org }
}

/** Puts `userId` on the artifact's list as an editor, so they keep it once a public latest link makes it Anyone with the link (D44). */
const listEditor = (artifactId: string, userId: string) =>
  prisma.artifactAccess.create({
    data: {
      id: randomUUID(),
      orgId: DEFAULT_ORG_ID,
      artifactId,
      principal: 'identity',
      identity: `user:${userId}`,
      principalKey: `identity:user:${userId}`,
      role: 'editor'
    }
  })

const shares = (artifactId: string) => `${ORG}/artifacts/${artifactId}/shares`

/** Turns every link of the artifact off, so the next request turns one on rather than getting a live one. */
const allOff = (artifactId: string) =>
  prisma.artifactShare.updateMany({ where: { artifactId, revokedAt: null }, data: { revokedAt: new Date() } })

/** A link made before D27: a revision link whose token was never stored. */
async function legacyLink(artifactId: string, audience: 'public' | 'org', enabledBy: string) {
  const minted = new ArtifactShareCodec(TEST_API_KEY_PEPPER).mint()
  const row = await prisma.artifactShare.create({
    data: {
      id: randomUUID(),
      orgId: DEFAULT_ORG_ID,
      artifactId,
      kind: 'revision',
      revisionNumber: 1,
      tokenHash: minted.hash,
      displayTail: minted.displayTail,
      audience,
      legacy: true,
      createdByIdentity: enabledBy,
      enabledByIdentity: enabledBy
    }
  })
  return { id: row.id, token: minted.token }
}

describe('artifact link management', () => {
  it('lets each role turn on, list, switch and turn off exactly as §6.3 says', async () => {
    const { h, dana, erin, privateArtifact, orgArtifact } = await fixtures()
    const as = (userId: string) => appAs(userId, h.service)
    const own = new Map([
      [privateArtifact.artifactId, { generalAccess: 'restricted' as const, generalAccessRole: 'viewer' as const }],
      [orgArtifact.artifactId, { generalAccess: 'organization' as const, generalAccessRole: 'editor' as const }]
    ])
    // The latest link moves general access with it (§8.3), so each check starts from the artifact's own general access.
    const keep = (artifactId: string) =>
      prisma.artifact.update({ where: { id: artifactId }, data: own.get(artifactId)! })
    // Each check starts from an off link, so it exercises turning one on.
    const create = async (userId: string, artifactId: string, audience: 'public' | 'org') => {
      await allOff(artifactId)
      await keep(artifactId)
      return (await as(userId).inject({ method: 'POST', url: shares(artifactId), payload: { audience } })).statusCode
    }
    const list = async (userId: string, artifactId: string) =>
      (await as(userId).inject({ method: 'GET', url: shares(artifactId) })).statusCode
    const fresh = async (artifactId: string) => {
      await keep(artifactId)
      const { id } = (
        await as(dana.userId).inject({ method: 'POST', url: shares(artifactId), payload: { audience: 'org' } })
      ).json()
      await keep(artifactId)
      return id as string
    }
    const patch = async (userId: string, artifactId: string, audience: 'public' | 'org') =>
      (
        await as(userId).inject({
          method: 'PATCH',
          url: `${shares(artifactId)}/${await fresh(artifactId)}`,
          payload: { audience }
        })
      ).statusCode
    const revoke = async (userId: string, artifactId: string) =>
      (await as(userId).inject({ method: 'DELETE', url: `${shares(artifactId)}/${await fresh(artifactId)}` }))
        .statusCode

    // A private artifact: its owner does everything.
    const p = privateArtifact.artifactId
    expect(await create(dana.userId, p, 'org')).toBe(201)
    expect(await create(dana.userId, p, 'public')).toBe(201)
    expect(await list(dana.userId, p)).toBe(200)
    expect(await patch(dana.userId, p, 'public')).toBe(200)
    expect(await revoke(dana.userId, p)).toBe(204)
    // An organization owner cannot view it: no sharing or audience change, but listing and turning off for moderation.
    expect(await create(DEFAULT_OWNER_ID, p, 'org')).toBe(404)
    expect(await create(DEFAULT_OWNER_ID, p, 'public')).toBe(404)
    expect(await patch(DEFAULT_OWNER_ID, p, 'public')).toBe(404)
    expect(await patch(DEFAULT_OWNER_ID, p, 'org')).toBe(404)
    expect(await list(DEFAULT_OWNER_ID, p)).toBe(200)
    expect(await revoke(DEFAULT_OWNER_ID, p)).toBe(204)
    // Another member: it does not exist.
    expect(await create(erin.userId, p, 'org')).toBe(404)
    expect(await list(erin.userId, p)).toBe(404)
    expect(await patch(erin.userId, p, 'org')).toBe(404)
    expect(await revoke(erin.userId, p)).toBe(404)

    // An `org` artifact migrates to the organization as editors (§16.1): members edit, never share (D42).
    const o = orgArtifact.artifactId
    expect(await create(erin.userId, o, 'org')).toBe(403)
    expect(await list(erin.userId, o)).toBe(200)
    expect(await create(erin.userId, o, 'public')).toBe(403)
    expect(await patch(erin.userId, o, 'public')).toBe(403)
    expect(await patch(erin.userId, o, 'org')).toBe(403)
    expect(await revoke(erin.userId, o)).toBe(403)
    await allOff(o)
    await keep(o)
    const forbidden = await as(erin.userId).inject({ method: 'POST', url: shares(o), payload: { audience: 'public' } })
    expect(forbidden.json()).toMatchObject({ code: 'ARTIFACT_SHARE_FORBIDDEN' })
    // An organization owner is a member there too: no sharing, but they turn any link off as moderation (§6.3).
    expect(await create(DEFAULT_OWNER_ID, o, 'public')).toBe(403)
    expect(await patch(DEFAULT_OWNER_ID, o, 'public')).toBe(403)
    expect(await revoke(DEFAULT_OWNER_ID, o)).toBe(204)
    // Its owner shares it; a viewer-role member is an editor there and may not.
    expect(await create(dana.userId, o, 'public')).toBe(201)
    expect(await patch(dana.userId, o, 'org')).toBe(200)
    const viewer = await member('viewer')
    expect(await create(viewer.userId, o, 'org')).toBe(403)
    // A row stored with editors sharing before D42 still lets no editor turn links on or off.
    await prisma.artifact.update({ where: { id: o }, data: { editorsCanShare: true } })
    expect(await create(erin.userId, o, 'public')).toBe(403)
    expect(await revoke(erin.userId, o)).toBe(403)
  })

  it('returns the same link every time with its own audience, and stores the token only sealed', async () => {
    const { h, dana, erin, orgArtifact } = await fixtures()
    await listEditor(orgArtifact.artifactId, erin.userId)
    const app = appAs(dana.userId, h.service)
    const created = await app.inject({
      method: 'POST',
      url: shares(orgArtifact.artifactId),
      payload: { audience: 'public' }
    })
    expect(created.statusCode).toBe(201)
    const body = created.json()
    expect(body.token).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(body).toMatchObject({
      artifactId: orgArtifact.artifactId,
      kind: 'latest',
      revision: null,
      audience: 'public',
      live: true,
      legacy: false,
      turnedOn: true,
      displayTail: `…${body.token.slice(-6)}`,
      enabledBy: { userId: dana.userId, platform: null },
      createdBy: { userId: dana.userId, platform: null },
      revokedAt: null,
      linkPath: `/share/${body.token}`,
      link: `https://console.example.test/share/${body.token}`
    })

    // Sharing again, by anyone who can view, returns the same link and never changes its audience.
    for (const [userId, audience] of [
      [dana.userId, 'org'],
      [erin.userId, 'org'],
      [erin.userId, 'public']
    ] as const) {
      const again = await appAs(userId, h.service).inject({
        method: 'POST',
        url: shares(orgArtifact.artifactId),
        payload: { audience }
      })
      expect(again.statusCode).toBe(200)
      expect(again.json()).toMatchObject({ id: body.id, token: body.token, audience: 'public', turnedOn: false })
    }

    const row = await prisma.artifactShare.findUniqueOrThrow({ where: { id: body.id } })
    expect(row.tokenHash).toMatch(/^[0-9a-f]{64}$/)
    expect(row.sealedToken).toMatch(/^test-sealed:/)
    expect(JSON.stringify(row)).not.toContain(body.token)
    expect(row).toMatchObject({ createdByIdentity: `user:${dana.userId}`, enabledByIdentity: `user:${dana.userId}` })
    expect(await prisma.artifactShare.count({ where: { artifactId: orgArtifact.artifactId } })).toBe(1)

    // It is the artifact's only link, with its address for a viewer.
    const listed = await appAs(erin.userId, h.service).inject({ method: 'GET', url: shares(orgArtifact.artifactId) })
    expect(listed.statusCode).toBe(200)
    expect(listed.json().shares).toEqual([
      expect.objectContaining({ id: body.id, kind: 'latest', token: body.token, linkPath: body.linkPath })
    ])
  })

  it('gives an organization owner who moderates without viewing no address', async () => {
    const { h, dana, privateArtifact } = await fixtures()
    const p = privateArtifact.artifactId
    const { id, token } = (
      await appAs(dana.userId, h.service).inject({ method: 'POST', url: shares(p), payload: { audience: 'public' } })
    ).json()
    const owner = appAs(DEFAULT_OWNER_ID, h.service)
    const listed = await owner.inject({ method: 'GET', url: shares(p) })
    expect(listed.json().shares).toEqual([expect.objectContaining({ id, token: null, linkPath: null, link: null })])
    expect(listed.body).not.toContain(token)
    const reset = await owner.inject({ method: 'POST', url: `${shares(p)}/${id}/reset` })
    expect(reset.statusCode).toBe(200)
    expect(reset.json()).toMatchObject({ id, live: true, token: null, linkPath: null, link: null })
    // The owner sees the new address.
    const own = (await appAs(dana.userId, h.service).inject({ method: 'GET', url: shares(p) })).json().shares[0]
    expect(own.token).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(own.token).not.toBe(token)
    expect(own.displayTail).toBe(reset.json().displayTail)
  })

  it('refuses a link fixed to one revision, ready, pending or missing alike (D45)', async () => {
    const { h, dana, orgArtifact, org } = await fixtures()
    await h.service.begin(DEFAULT_ORG_ID, org.agent, {
      agentId: org.agent.id,
      sessionId: org.sessionId,
      artifactId: orgArtifact.artifactId,
      initiator: ORG_OWNER,
      manifest: manifestOf(['index.html', '<p>v2</p>']),
      idempotencyKey: `pending-${randomUUID()}`,
      network: 'cluster'
    })
    const app = appAs(dana.userId, h.service)
    for (const revision of [1, 2, 9]) {
      const res = await app.inject({
        method: 'POST',
        url: shares(orgArtifact.artifactId),
        payload: { revision, audience: 'org' }
      })
      expect(res.statusCode).toBe(410)
      expect(res.json()).toMatchObject({ code: 'ARTIFACT_REVISION_LINKS_REMOVED' })
    }
    expect(await prisma.artifactShare.count({ where: { artifactId: orgArtifact.artifactId } })).toBe(0)
  })

  it('turns a link off at once and back on with the same address and the audience asked for', async () => {
    const { h, dana, orgArtifact } = await fixtures()
    const app = appAs(dana.userId, h.service)
    const anyone = oidcApp(h.service)
    const first = (
      await app.inject({ method: 'POST', url: shares(orgArtifact.artifactId), payload: { audience: 'public' } })
    ).json()
    expect((await anyone.inject({ method: 'POST', url: READ, payload: { token: first.token } })).statusCode).toBe(200)

    expect(
      (await app.inject({ method: 'DELETE', url: `${shares(orgArtifact.artifactId)}/${first.id}` })).statusCode
    ).toBe(204)
    const off = await anyone.inject({ method: 'POST', url: READ, payload: { token: first.token } })
    expect(off.statusCode).toBe(410)
    expect(off.json()).toMatchObject({ code: 'ARTIFACT_SHARE_REVOKED' })
    const listedOff = (await app.inject({ method: 'GET', url: shares(orgArtifact.artifactId) })).json().shares
    expect(listedOff).toEqual([expect.objectContaining({ id: first.id, live: false, token: first.token })])

    // Turned on again, as `org`: the same row and address.
    const again = await app.inject({
      method: 'POST',
      url: shares(orgArtifact.artifactId),
      payload: { audience: 'org' }
    })
    expect(again.statusCode).toBe(201)
    expect(again.json()).toMatchObject({
      id: first.id,
      token: first.token,
      audience: 'org',
      live: true,
      turnedOn: true,
      enabledBy: { userId: dana.userId },
      createdBy: { userId: dana.userId }
    })
    expect((await anyone.inject({ method: 'POST', url: READ, payload: { token: first.token } })).statusCode).toBe(401)
  })

  it('answers 404 for a link of another artifact and when switching an off link', async () => {
    const { h, dana, privateArtifact, orgArtifact } = await fixtures()
    const app = appAs(dana.userId, h.service)
    const { id } = (
      await app.inject({ method: 'POST', url: shares(orgArtifact.artifactId), payload: { audience: 'org' } })
    ).json()
    const elsewhere = `${shares(privateArtifact.artifactId)}/${id}`
    expect((await app.inject({ method: 'PATCH', url: elsewhere, payload: { audience: 'public' } })).statusCode).toBe(
      404
    )
    expect((await app.inject({ method: 'DELETE', url: elsewhere })).statusCode).toBe(404)
    expect((await app.inject({ method: 'POST', url: `${elsewhere}/reset` })).statusCode).toBe(404)
    const own = `${shares(orgArtifact.artifactId)}/${id}`
    expect((await app.inject({ method: 'DELETE', url: own })).statusCode).toBe(204)
    expect((await app.inject({ method: 'DELETE', url: own })).statusCode).toBe(204)
    expect((await app.inject({ method: 'PATCH', url: own, payload: { audience: 'public' } })).statusCode).toBe(404)
    expect((await app.inject({ method: 'GET', url: shares(orgArtifact.artifactId) })).json().shares).toEqual([
      expect.objectContaining({ id, live: false })
    ])
  })

  it('leaves turning a link off to those who may share and to organization owners, not to whoever turned it on', async () => {
    const { h, dana, erin, orgArtifact } = await fixtures()
    const o = orgArtifact.artifactId
    const as = (userId: string) => appAs(userId, h.service)
    const turnOff = async (userId: string, id: string) =>
      (await as(userId).inject({ method: 'DELETE', url: `${shares(o)}/${id}` })).statusCode
    const { id } = (
      await as(dana.userId).inject({ method: 'POST', url: shares(o), payload: { audience: 'org' } })
    ).json()
    // A link an editor turned on while editors could share is not hers to turn off now that only the owner shares (D42).
    await prisma.artifactShare.update({ where: { id }, data: { enabledByIdentity: `user:${erin.userId}` } })
    expect(await turnOff(erin.userId, id)).toBe(403)
    expect(await turnOff(DEFAULT_OWNER_ID, id)).toBe(204)
    expect(await turnOff(dana.userId, id)).toBe(204)
    expect(await turnOff(dana.userId, randomUUID())).toBe(404)
  })

  it('resets a link to a new address at once; the old one answers 410 and the link keeps its kind and audience', async () => {
    const { h, dana, erin, orgArtifact } = await fixtures()
    const o = orgArtifact.artifactId
    await listEditor(o, erin.userId)
    const app = appAs(dana.userId, h.service)
    const anyone = oidcApp(h.service)
    const read = async (token: string) =>
      (await anyone.inject({ method: 'POST', url: READ, payload: { token } })).statusCode
    const first = (await app.inject({ method: 'POST', url: shares(o), payload: { audience: 'public' } })).json()

    const refused = await appAs(erin.userId, h.service).inject({
      method: 'POST',
      url: `${shares(o)}/${first.id}/reset`
    })
    expect(refused.statusCode).toBe(403)
    expect(refused.json()).toMatchObject({ code: 'ARTIFACT_SHARE_FORBIDDEN' })

    const reset = await app.inject({ method: 'POST', url: `${shares(o)}/${first.id}/reset` })
    expect(reset.statusCode).toBe(200)
    const second = reset.json()
    expect(second).toMatchObject({ id: first.id, kind: 'latest', revision: null, audience: 'public', live: true })
    expect(second.token).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(second.token).not.toBe(first.token)
    expect(second.displayTail).toBe(`…${second.token.slice(-6)}`)
    expect(await read(first.token)).toBe(410)
    expect(
      (await anyone.inject({ method: 'POST', url: FILE, payload: { token: first.token, path: 'index.html' } }))
        .statusCode
    ).toBe(410)
    expect(await read(second.token)).toBe(200)
    // Sharing again returns the new address.
    expect((await app.inject({ method: 'POST', url: shares(o), payload: { audience: 'org' } })).json().token).toBe(
      second.token
    )

    // Resetting an off link replaces its address and leaves it off; turning it on brings the new one.
    await app.inject({ method: 'DELETE', url: `${shares(o)}/${first.id}` })
    const third = (await app.inject({ method: 'POST', url: `${shares(o)}/${first.id}/reset` })).json()
    expect(third).toMatchObject({ live: false })
    expect(await read(second.token)).toBe(410)
    expect(await read(third.token)).toBe(410)
    const back = (await app.inject({ method: 'POST', url: shares(o), payload: { audience: 'org' } })).json()
    expect(back).toMatchObject({ id: first.id, token: third.token, turnedOn: true })
  })

  it('answers 410 for a link fixed to one revision, one made before D27 included, and lists neither (D45)', async () => {
    const { h, dana, orgArtifact } = await fixtures()
    const o = orgArtifact.artifactId
    const legacy = await legacyLink(o, 'public', `user:${dana.userId}`)
    const app = appAs(dana.userId, h.service)
    const anyone = oidcApp(h.service)
    const read = await anyone.inject({ method: 'POST', url: READ, payload: { token: legacy.token } })
    expect(read.statusCode).toBe(410)
    expect(read.json()).toMatchObject({ code: 'ARTIFACT_SHARE_REVOKED' })
    expect((await app.inject({ method: 'GET', url: shares(o) })).json().shares).toEqual([])
    // It can still be turned off, never reset.
    const reset = await app.inject({ method: 'POST', url: `${shares(o)}/${legacy.id}/reset` })
    expect(reset.statusCode).toBe(404)
    expect((await app.inject({ method: 'DELETE', url: `${shares(o)}/${legacy.id}` })).statusCode).toBe(204)
  })

  it('settles concurrent turn-ons on one row and one address', async () => {
    const { h, dana, orgArtifact, org } = await fixtures()
    const o = orgArtifact.artifactId
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        appAs(dana.userId, h.service).inject({
          method: 'POST',
          url: shares(o),
          payload: { audience: 'org' }
        })
      )
    )
    expect(results.map((r) => r.statusCode).filter((code) => code === 201)).toHaveLength(1)
    expect(results.every((r) => r.statusCode === 200 || r.statusCode === 201)).toBe(true)
    expect(new Set(results.map((r) => r.json().token)).size).toBe(1)

    await allOff(o)
    const base = { agentId: org.agent.id, sessionId: org.sessionId, artifactId: o, audience: 'org' as const }
    const initiator = { kind: 'console' as const, userId: dana.userId }
    const agentResults = await Promise.all(
      Array.from({ length: 6 }, () => h.service.share(DEFAULT_ORG_ID, { ...base, kind: 'latest', initiator }))
    )
    expect(agentResults.filter((r) => r.turnedOn)).toHaveLength(1)
    expect(new Set(agentResults.map((r) => r.linkPath)).size).toBe(1)
    expect(await prisma.artifactShare.count({ where: { artifactId: o } })).toBe(1)
  })

  it('removes the links and their replaced addresses with their artifact', async () => {
    const { h, dana, orgArtifact } = await fixtures()
    const app = appAs(dana.userId, h.service)
    const { id, token } = (
      await app.inject({ method: 'POST', url: shares(orgArtifact.artifactId), payload: { audience: 'public' } })
    ).json()
    const { token: replacement } = (
      await app.inject({ method: 'POST', url: `${shares(orgArtifact.artifactId)}/${id}/reset` })
    ).json()
    await h.service.deleteArtifact(DEFAULT_ORG_ID, orgArtifact.artifactId)
    expect(await prisma.artifactShare.count({ where: { artifactId: orgArtifact.artifactId } })).toBe(0)
    expect(await prisma.artifactShareRetiredToken.count({ where: { shareId: id } })).toBe(0)
    for (const gone of [token, replacement]) {
      const read = await app.inject({ method: 'POST', url: READ, payload: { token: gone } })
      expect(read.statusCode).toBe(404)
      expect(read.json()).toMatchObject({ code: 'ARTIFACT_SHARE_NOT_FOUND' })
    }
  })
})

describe('artifact share reads', () => {
  it('serves a public link to anyone, without credentials or with a bad one, and never lets it be indexed', async () => {
    const { h, dana, orgArtifact } = await fixtures()
    const { token } = (
      await appAs(dana.userId, h.service).inject({
        method: 'POST',
        url: shares(orgArtifact.artifactId),
        payload: { audience: 'public' }
      })
    ).json()
    const app = oidcApp(h.service)
    for (const headers of [{}, { authorization: 'Bearer not.a.jwt' }]) {
      const read = await app.inject({ method: 'POST', url: READ, payload: { token }, headers })
      expect(read.statusCode).toBe(200)
      expect(read.headers['x-robots-tag']).toBe('noindex')
      expect(read.headers['cache-control']).toBe('no-store')
      const body = read.json()
      expect(Object.keys(body).sort()).toEqual([
        'artifactId',
        'audience',
        'kind',
        'notes',
        'organization',
        'revision',
        'sharedAt',
        'title'
      ])
      expect(body).toMatchObject({
        artifactId: orgArtifact.artifactId,
        title: 'Weekly report',
        kind: 'latest',
        audience: 'public',
        organization: { name: expect.any(String) },
        revision: {
          number: 1,
          entry: 'index.html',
          entryMediaType: 'text/html',
          fileCount: 2,
          manifest: { entry: 'index.html' }
        }
      })
      expect(Object.keys(body.revision)).not.toContain('producedInSessionId')
    }

    const file = await app.inject({ method: 'POST', url: FILE, payload: { token, path: 'img/chart.png' } })
    expect(file.statusCode).toBe(200)
    expect(file.headers['x-robots-tag']).toBe('noindex')
    const url = new URL(file.json().url)
    expect(url.pathname).toBe(`/ac-cache/src/${DEFAULT_ORG_ID}/artifact/${orgArtifact.artifactId}/1/img/chart.png`)
    expect(url.searchParams.get('response-content-disposition')).toBe(attachmentDisposition('chart.png'))
    expect(url.searchParams.get('response-content-type')).toBe('application/octet-stream')
    const outside = await app.inject({ method: 'POST', url: FILE, payload: { token, path: 'other.html' } })
    expect(outside.statusCode).toBe(404)

    // The batch form needs no credentials either and signs the same URLs, in request order.
    const batch = await app.inject({
      method: 'POST',
      url: FILES,
      payload: { token, paths: ['img/chart.png', 'index.html'] }
    })
    expect(batch.statusCode, batch.body).toBe(200)
    expect(batch.headers['x-robots-tag']).toBe('noindex')
    expect(batch.headers['cache-control']).toBe('no-store')
    const signed = batch.json().files as Array<{ path: string; url: string; mediaType: string }>
    expect(signed.map((f) => [f.path, f.mediaType])).toEqual([
      ['img/chart.png', 'image/png'],
      ['index.html', 'text/html']
    ])
    expect(new URL(signed[0]!.url).pathname).toBe(url.pathname)
    const batchOutside = await app.inject({
      method: 'POST',
      url: FILES,
      payload: { token, paths: ['index.html', 'other.html'] }
    })
    expect(batchOutside.statusCode).toBe(404)
    expect(batchOutside.json()).toMatchObject({ code: 'ARTIFACT_SHARE_NOT_FOUND' })
    expect((await app.inject({ method: 'POST', url: FILES, payload: { token, paths: [] } })).statusCode).toBe(400)

    for (const unknown of ['A'.repeat(43), 'short']) {
      const res = await app.inject({ method: 'POST', url: READ, payload: { token: unknown } })
      expect(res.statusCode).toBe(404)
      expect(res.headers['x-robots-tag']).toBe('noindex')
      expect(res.json()).toMatchObject({ code: 'ARTIFACT_SHARE_NOT_FOUND' })
    }
  })

  it('admits only signed-in members to an org link, keeping the link across an audience change', async () => {
    const { h, dana, orgArtifact } = await fixtures()
    const app = oidcApp(h.service)
    const created = await app.inject({
      method: 'POST',
      url: shares(orgArtifact.artifactId),
      headers: await bearer(dana.sub),
      payload: { audience: 'org' }
    })
    expect(created.statusCode).toBe(201)
    const { id, token } = created.json()
    const outsider = `share-outsider-${randomUUID()}`
    await new PgUserRepo(prisma).provisionOidcUser({
      oidcSubject: outsider,
      email: `${outsider}@example.test`,
      emailVerified: true
    })
    const erin = await member('collaborator')

    const anonymous = await app.inject({ method: 'POST', url: READ, payload: { token } })
    expect(anonymous.statusCode).toBe(401)
    expect(anonymous.headers['x-robots-tag']).toBe('noindex')
    const stranger = await app.inject({
      method: 'POST',
      url: READ,
      payload: { token },
      headers: await bearer(outsider)
    })
    expect(stranger.statusCode).toBe(404)
    expect(stranger.json()).toMatchObject({ code: 'ARTIFACT_SHARE_MEMBERS_ONLY' })
    const strangerFile = await app.inject({
      method: 'POST',
      url: FILE,
      payload: { token, path: 'index.html' },
      headers: await bearer(outsider)
    })
    expect(strangerFile.statusCode).toBe(404)
    const strangerFiles = await app.inject({
      method: 'POST',
      url: FILES,
      payload: { token, paths: ['index.html'] },
      headers: await bearer(outsider)
    })
    expect(strangerFiles.statusCode).toBe(404)
    expect(strangerFiles.json()).toMatchObject({ code: 'ARTIFACT_SHARE_MEMBERS_ONLY' })
    expect(
      (await app.inject({ method: 'POST', url: FILES, payload: { token, paths: ['index.html'] } })).statusCode
    ).toBe(401)
    const memberFiles = await app.inject({
      method: 'POST',
      url: FILES,
      payload: { token, paths: ['index.html', 'img/chart.png'] },
      headers: await bearer(erin.sub)
    })
    expect(memberFiles.statusCode).toBe(200)
    expect(memberFiles.json().files).toHaveLength(2)
    const read = await app.inject({ method: 'POST', url: READ, payload: { token }, headers: await bearer(erin.sub) })
    expect(read.statusCode).toBe(200)
    expect(read.json()).toMatchObject({ audience: 'org', revision: { number: 1 } })

    // Widening keeps the link: the same token now opens without sign-in, and narrowing closes it again.
    const widened = await app.inject({
      method: 'PATCH',
      url: `${shares(orgArtifact.artifactId)}/${id}`,
      headers: await bearer(dana.sub),
      payload: { audience: 'public' }
    })
    expect(widened.statusCode).toBe(200)
    expect(widened.json()).toMatchObject({
      id,
      audience: 'public',
      displayTail: created.json().displayTail,
      token
    })
    expect((await app.inject({ method: 'POST', url: READ, payload: { token } })).statusCode).toBe(200)
    await app.inject({
      method: 'PATCH',
      url: `${shares(orgArtifact.artifactId)}/${id}`,
      headers: await bearer(dana.sub),
      payload: { audience: 'org' }
    })
    expect((await app.inject({ method: 'POST', url: READ, payload: { token } })).statusCode).toBe(401)
  })

  it('opens the newest revision through the latest link, and answers 410 everywhere once it is off', async () => {
    const { h, dana, orgArtifact, org } = await fixtures()
    const app = appAs(dana.userId, h.service)
    const make = async (payload: object) =>
      (await app.inject({ method: 'POST', url: shares(orgArtifact.artifactId), payload })).json() as {
        id: string
        token: string
      }
    const latest = await make({ audience: 'public' })
    const readOf = async (token: string) => (await app.inject({ method: 'POST', url: READ, payload: { token } })).json()
    expect(await readOf(latest.token)).toMatchObject({ kind: 'latest', revision: { number: 1, entry: 'index.html' } })

    // The public latest link makes it Anyone with the link (D44), so its owner publishes the next revision.
    await publish(h, org.agent, org.sessionId, {
      artifactId: orgArtifact.artifactId,
      initiator: { kind: 'console', userId: dana.userId },
      manifest: manifestOf(['report.md', '# v2', 'text/markdown'])
    })
    // The same latest address now opens revision 2.
    expect(await readOf(latest.token)).toMatchObject({ kind: 'latest', revision: { number: 2, entry: 'report.md' } })
    const fileOf = async (token: string, path: string, revision?: number) =>
      await app.inject({ method: 'POST', url: FILE, payload: { token, path, ...(revision ? { revision } : {}) } })
    expect((await fileOf(latest.token, 'report.md')).statusCode).toBe(200)
    expect((await fileOf(latest.token, 'report.md', 2)).statusCode).toBe(200)
    // A page that read revision 1 reloads rather than mixing revisions.
    const moved = await fileOf(latest.token, 'index.html', 1)
    expect(moved.statusCode).toBe(409)
    expect(moved.json()).toMatchObject({ code: 'ARTIFACT_SHARE_REVISION_CHANGED' })
    const filesOf = async (token: string, paths: string[], revision?: number) =>
      await app.inject({ method: 'POST', url: FILES, payload: { token, paths, ...(revision ? { revision } : {}) } })
    expect((await filesOf(latest.token, ['report.md'], 2)).statusCode).toBe(200)
    const movedBatch = await filesOf(latest.token, ['index.html'], 1)
    expect(movedBatch.statusCode).toBe(409)
    expect(movedBatch.json()).toMatchObject({ code: 'ARTIFACT_SHARE_REVISION_CHANGED' })

    expect(
      (await app.inject({ method: 'DELETE', url: `${shares(orgArtifact.artifactId)}/${latest.id}` })).statusCode
    ).toBe(204)
    for (const [url, payload] of [
      [READ, { token: latest.token }],
      [FILE, { token: latest.token, path: 'report.md' }],
      [FILES, { token: latest.token, paths: ['report.md'] }]
    ] as const) {
      const res = await app.inject({ method: 'POST', url, payload })
      expect(res.statusCode).toBe(410)
      expect(res.json()).toMatchObject({ code: 'ARTIFACT_SHARE_REVOKED' })
    }
  })

  it('answers every share route as not enabled on a deployment without artifacts', async () => {
    const { h, dana, orgArtifact } = await fixtures()
    const { id, token } = (
      await appAs(dana.userId, h.service).inject({
        method: 'POST',
        url: shares(orgArtifact.artifactId),
        payload: { audience: 'public' }
      })
    ).json()
    const off = appAs(dana.userId, undefined)
    for (const request of [
      { method: 'POST' as const, url: READ, payload: { token } },
      { method: 'POST' as const, url: FILE, payload: { token, path: 'index.html' } },
      { method: 'POST' as const, url: FILES, payload: { token, paths: ['index.html'] } },
      { method: 'POST' as const, url: shares(orgArtifact.artifactId), payload: { audience: 'org' } },
      { method: 'GET' as const, url: shares(orgArtifact.artifactId) },
      { method: 'PATCH' as const, url: `${shares(orgArtifact.artifactId)}/${id}`, payload: { audience: 'org' } },
      { method: 'POST' as const, url: `${shares(orgArtifact.artifactId)}/${id}/reset` },
      { method: 'DELETE' as const, url: `${shares(orgArtifact.artifactId)}/${id}` }
    ]) {
      const res = await off.inject(request)
      expect(res.statusCode).toBe(409)
      expect(res.json()).toMatchObject({ code: 'ARTIFACTS_NOT_ENABLED' })
    }
  })
})

describe('agent share tools', () => {
  const refusal = async (p: Promise<unknown>) => {
    const err = await p.catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ArtifactRefusal)
    return err as ArtifactRefusal
  }
  const console_ = (userId: string): ArtifactInitiator => ({ kind: 'console', userId })

  it('returns the latest link, the same each time, never changing a live link’s audience, and no revision’s link', async () => {
    const { h, dana, erin, orgArtifact, org } = await fixtures()
    const artifactId = orgArtifact.artifactId
    await listEditor(artifactId, erin.userId)
    const base = { agentId: org.agent.id, sessionId: org.sessionId, artifactId }

    // Even for Dana, who owns it, an agent turns no public link on and leaves nothing behind (D61).
    const askPublic = { ...base, kind: 'latest' as const, audience: 'public' as const }
    const refused = await refusal(h.service.share(DEFAULT_ORG_ID, { ...askPublic, initiator: console_(dana.userId) }))
    expect([refused.reason, refused.details?.link]).toEqual([
      'public-needs-person',
      expect.stringMatching(new RegExp(`^https://console\\.example\\.test/.*${artifactId}$`))
    ])
    expect(await prisma.artifactShare.count({ where: { artifactId } })).toBe(0)
    expect(
      (await refusal(h.service.share(DEFAULT_ORG_ID, { ...askPublic, initiator: console_(erin.userId) }))).reason
    ).toBe('share-forbidden')

    // Dana turns it on in the console; the agent then hands out the live link.
    await h.makePublic(artifactId, dana.userId)
    const latest = await h.service.share(DEFAULT_ORG_ID, { ...askPublic, initiator: console_(dana.userId) })
    expect(latest).toMatchObject({
      artifactId,
      kind: 'latest',
      revision: 1,
      audience: 'public',
      turnedOn: false,
      linkPath: expect.stringMatching(/^\/share\//)
    })
    expect(latest.link).toBe(`https://console.example.test${latest.linkPath}`)
    expect(latest.displayTail).toBe(`…${latest.linkPath.slice(-6)}`)
    const row = await prisma.artifactShare.findUniqueOrThrow({ where: { id: latest.shareId } })
    expect(row).toMatchObject({ kind: 'latest', revisionNumber: null, enabledByIdentity: `user:${dana.userId}` })
    const token = latest.linkPath.slice('/share/'.length)
    const anyone = oidcApp(h.service)
    expect((await anyone.inject({ method: 'POST', url: READ, payload: { token } })).statusCode).toBe(200)

    // Asked again, by Dana or by Erin who can view it, it is the same link with its own audience.
    for (const initiator of [console_(dana.userId), console_(erin.userId)]) {
      const again = await h.service.share(DEFAULT_ORG_ID, { ...base, kind: 'latest', audience: 'org', initiator })
      expect(again).toMatchObject({
        shareId: latest.shareId,
        linkPath: latest.linkPath,
        audience: 'public',
        turnedOn: false
      })
    }

    // No link stays on one revision (D45), whether the daemon names the kind or is older and names none.
    for (const req of [
      { ...base, kind: 'revision' as const, revision: 1, audience: 'org' as const },
      { ...base, audience: 'public' as const }
    ]) {
      for (const initiator of [console_(dana.userId), console_(erin.userId)]) {
        expect((await refusal(h.service.share(DEFAULT_ORG_ID, { ...req, initiator }))).reason).toBe(
          'revision-links-removed'
        )
      }
    }

    // The list carries each live link with its kind; a latest link names the revision it opens now.
    const listed = (
      await h.service.list(DEFAULT_ORG_ID, {
        agentId: org.agent.id,
        sessionId: org.sessionId,
        initiator: console_(dana.userId)
      })
    ).artifacts.find((a) => a.artifactId === artifactId)
    expect(listed?.shares?.map((s) => [s.shareId, s.kind, s.revision])).toEqual([[latest.shareId, 'latest', 1]])
    expect(JSON.stringify(listed)).not.toContain(token)

    // The publish result names every live link and its audience, the latest link on the new revision.
    const next = await publish(h, org.agent, org.sessionId, { artifactId, initiator: console_(dana.userId) })
    expect(next.links?.map((l) => [l.shareId, l.kind, l.revision, l.audience])).toEqual([
      [latest.shareId, 'latest', 2, 'public']
    ])
    expect(JSON.stringify(next.links)).not.toContain(token)
    expect(next.publicLink?.linkPath).toBe(`/share/${token}`)

    // Erin turns no link off; an organization owner does as moderation, and Dana, the owner, may too.
    const unshare = (shareId: string, initiator: ArtifactInitiator) =>
      h.service.unshare(DEFAULT_ORG_ID, { ...base, shareId, initiator })
    expect((await refusal(unshare(latest.shareId, console_(erin.userId)))).reason).toBe('share-forbidden')
    const revoked = await unshare(latest.shareId, ORG_OWNER)
    expect(revoked).toMatchObject({ shareId: latest.shareId, kind: 'latest', revision: 2, audience: 'public' })
    // Repeating it answers the first time; the link answers 410, and sharing again brings the same address.
    expect((await unshare(latest.shareId, console_(dana.userId))).revokedAt).toBe(revoked.revokedAt)
    expect((await anyone.inject({ method: 'POST', url: READ, payload: { token } })).statusCode).toBe(410)
    // Erin cannot turn it back on even where an old row says editors share (D42); Dana does, at the same address.
    await prisma.artifact.update({ where: { id: artifactId }, data: { editorsCanShare: true } })
    const latestAgain = { ...base, kind: 'latest' as const, audience: 'org' as const }
    expect(
      (await refusal(h.service.share(DEFAULT_ORG_ID, { ...latestAgain, initiator: console_(erin.userId) }))).reason
    ).toBe('share-forbidden')
    const back = await h.service.share(DEFAULT_ORG_ID, { ...latestAgain, initiator: console_(dana.userId) })
    expect(back).toMatchObject({ shareId: latest.shareId, linkPath: latest.linkPath, audience: 'org', turnedOn: true })
    expect((await refusal(unshare(randomUUID(), console_(dana.userId)))).reason).toBe('share-not-found')
  })

  it('resets a link for whoever may share, refuses a legacy link’s reset, and leaves turning it off to them too', async () => {
    const { h, dana, erin, orgArtifact, org } = await fixtures()
    await listEditor(orgArtifact.artifactId, erin.userId)
    const base = { agentId: org.agent.id, sessionId: org.sessionId, artifactId: orgArtifact.artifactId }
    const shared = await h.makePublic(orgArtifact.artifactId, dana.userId)
    const reset = (shareId: string, userId: string) =>
      h.service.unshare(DEFAULT_ORG_ID, { ...base, shareId, reset: true, initiator: console_(userId) })
    expect((await refusal(reset(shared.shareId, erin.userId))).reason).toBe('share-forbidden')
    const done = await reset(shared.shareId, dana.userId)
    expect(done).toMatchObject({
      shareId: shared.shareId,
      kind: 'latest',
      revision: 1,
      audience: 'public',
      reset: { live: true, linkPath: expect.stringMatching(/^\/share\//) }
    })
    expect(done.revokedAt).toBeUndefined()
    expect(done.reset?.linkPath).not.toBe(shared.linkPath)
    expect(done.reset?.link).toBe(`https://console.example.test${done.reset?.linkPath}`)
    const anyone = oidcApp(h.service)
    const read = async (linkPath: string) =>
      (await anyone.inject({ method: 'POST', url: READ, payload: { token: linkPath.slice('/share/'.length) } }))
        .statusCode
    expect(await read(shared.linkPath)).toBe(410)
    expect(await read(done.reset!.linkPath!)).toBe(200)

    const legacy = await legacyLink(orgArtifact.artifactId, 'org', `user:${erin.userId}`)
    expect((await refusal(reset(legacy.id, dana.userId))).reason).toBe('share-not-found')
    // A legacy link can still be turned off, by whoever may share and not by the member who turned it on.
    const turnOff = (userId: string) =>
      h.service.unshare(DEFAULT_ORG_ID, { ...base, shareId: legacy.id, initiator: console_(userId) })
    expect((await refusal(turnOff(erin.userId))).reason).toBe('share-forbidden')
    expect(await turnOff(dana.userId)).toMatchObject({
      shareId: legacy.id,
      kind: 'revision',
      revision: 1,
      revokedAt: expect.any(String)
    })
  })

  it('refuses a turn without a member: a stranger, an unlinked sender, a session tied to no person, or a trigger without a member creator', async () => {
    const { h, dana, orgArtifact, org } = await fixtures()
    const base = {
      agentId: org.agent.id,
      sessionId: org.sessionId,
      artifactId: orgArtifact.artifactId,
      audience: 'org' as const
    }
    const { shareId } = await h.service.share(DEFAULT_ORG_ID, {
      ...base,
      kind: 'latest',
      initiator: console_(dana.userId)
    })
    const suspended = await member('collaborator')
    await prisma.membership.updateMany({ where: { userId: suspended.userId }, data: { suspendedAt: new Date() } })
    const ownerless = await newSession(org.agent.id, { ownerIdentity: null })
    for (const extra of [
      { initiator: console_(randomUUID()) },
      { initiator: console_(suspended.userId) },
      { initiator: { kind: 'chat', integrationId: randomUUID(), memberId: 'U-unlinked' } as const },
      { initiator: { kind: 'hook', hookId: randomUUID() } as const },
      { sessionId: ownerless }
    ]) {
      expect((await refusal(h.service.share(DEFAULT_ORG_ID, { ...base, ...extra }))).reason).toBe('no-member-authority')
      const { audience: _audience, ...unshareBase } = base
      expect((await refusal(h.service.unshare(DEFAULT_ORG_ID, { ...unshareBase, shareId, ...extra }))).reason).toBe(
        'no-member-authority'
      )
      expect(
        (await refusal(h.service.unshare(DEFAULT_ORG_ID, { ...unshareBase, shareId, reset: true, ...extra }))).reason
      ).toBe('no-member-authority')
    }
    expect(await prisma.artifactShare.count({ where: { artifactId: orgArtifact.artifactId } })).toBe(1)

    // A cron acts as its creator when that creator is a member, and is refused when it has none.
    const withCreator = randomUUID()
    const orphaned = randomUUID()
    const crons = harness([
      { id: withCreator, orgId: DEFAULT_ORG_ID, targetChannel: null, createdByUserId: dana.userId },
      { id: orphaned, orgId: DEFAULT_ORG_ID, targetChannel: null, createdByUserId: null }
    ] as unknown as CronRecord[])
    const byCron = await crons.service.share(DEFAULT_ORG_ID, {
      ...base,
      kind: 'latest',
      initiator: { kind: 'cron', cronId: withCreator }
    })
    expect((await prisma.artifactShare.findUniqueOrThrow({ where: { id: byCron.shareId } })).enabledByIdentity).toBe(
      `user:${dana.userId}`
    )
    expect(
      (await refusal(crons.service.share(DEFAULT_ORG_ID, { ...base, initiator: { kind: 'cron', cronId: orphaned } })))
        .reason
    ).toBe('no-member-authority')
  })

  it('acts for the person through any agent and session, reaches only what they can view, and never a revision’s own link', async () => {
    const { h, dana, erin, privateArtifact, orgArtifact, org } = await fixtures()
    const as = { initiator: console_(dana.userId), audience: 'org' as const }

    // Another agent, which did not produce it, shares it for its owner (D30).
    const other = await agentAndSession()
    const byOther = await h.service.share(DEFAULT_ORG_ID, {
      agentId: other.agentId,
      sessionId: other.sessionId,
      artifactId: orgArtifact.artifactId,
      kind: 'latest',
      ...as
    })
    expect(byOther).toMatchObject({ artifactId: orgArtifact.artifactId, kind: 'latest', turnedOn: true })
    await allOff(orgArtifact.artifactId)

    // Dana's private artifact is absent for Erin, whose session it is, and reachable for Dana's turn there (D37).
    const priv = await prisma.artifactRevision.findFirstOrThrow({ where: { artifactId: privateArtifact.artifactId } })
    const erinPrivate = await newSession(priv.producedByAgentId!, {
      visibility: 'private',
      ownerIdentity: `user:${erin.userId}`
    })
    const inErins = { agentId: priv.producedByAgentId!, sessionId: erinPrivate, artifactId: privateArtifact.artifactId }
    expect((await refusal(h.service.share(DEFAULT_ORG_ID, { ...inErins, audience: 'org' }))).reason).toBe('not-found')
    expect((await h.service.share(DEFAULT_ORG_ID, { ...inErins, kind: 'latest', ...as })).turnedOn).toBe(true)

    // A revision's own link is refused whether it is pending, missing or ready; the latest link opens the latest ready one.
    await h.service.begin(DEFAULT_ORG_ID, org.agent, {
      agentId: org.agent.id,
      sessionId: org.sessionId,
      artifactId: orgArtifact.artifactId,
      initiator: console_(dana.userId),
      manifest: manifestOf(['index.html', '<p>v2</p>']),
      idempotencyKey: `pending-${randomUUID()}`,
      network: 'cluster'
    })
    const base = { agentId: org.agent.id, sessionId: org.sessionId, artifactId: orgArtifact.artifactId, ...as }
    for (const revision of [1, 2, 9]) {
      expect((await refusal(h.service.share(DEFAULT_ORG_ID, { ...base, kind: 'revision', revision }))).reason).toBe(
        'revision-links-removed'
      )
    }
    expect((await h.service.share(DEFAULT_ORG_ID, { ...base, kind: 'latest' })).revision).toBe(1)
  })
})

describe('general access following the latest link (artifacts.md §8.3)', () => {
  it('converges on the link as it stands, so a delayed follow-up never restores access after a revocation', async () => {
    const { h, dana, privateArtifact } = await fixtures()
    const p = privateArtifact.artifactId
    const app = appAs(dana.userId, h.service)
    const { id } = (await app.inject({ method: 'POST', url: shares(p), payload: { audience: 'public' } })).json()
    expect((await prisma.artifact.findUniqueOrThrow({ where: { id: p } })).generalAccess).toBe('link')
    expect((await app.inject({ method: 'DELETE', url: `${shares(p)}/${id}` })).statusCode).toBe(204)
    // The turn-on request's follow-up arriving late reads the link as it is now: off, so access stays Restricted.
    await generalAccessFollowsLatestLink(new PgArtifactRepo(prisma))(DEFAULT_ORG_ID, p)
    expect((await prisma.artifact.findUniqueOrThrow({ where: { id: p } })).generalAccess).toBe('restricted')
  })

  it('keeps the organization tier an org latest link gave once the link is off: it is General access (D44)', async () => {
    const { h, dana, privateArtifact } = await fixtures()
    const p = privateArtifact.artifactId
    const app = appAs(dana.userId, h.service)
    const { id } = (await app.inject({ method: 'POST', url: shares(p), payload: { audience: 'org' } })).json()
    expect(await prisma.artifact.findUniqueOrThrow({ where: { id: p } })).toMatchObject({
      generalAccess: 'organization',
      generalAccessRole: 'viewer'
    })
    expect(await prisma.artifactAccess.count({ where: { artifactId: p } })).toBe(0)
    expect((await app.inject({ method: 'DELETE', url: `${shares(p)}/${id}` })).statusCode).toBe(204)
    await generalAccessFollowsLatestLink(new PgArtifactRepo(prisma))(DEFAULT_ORG_ID, p)
    expect((await prisma.artifact.findUniqueOrThrow({ where: { id: p } })).generalAccess).toBe('organization')
  })
})

describe('how often one client reads share links (§10.2)', () => {
  it('counts every read by client address, holds signing many files lower, and never reads the token past it', async () => {
    const built = buildHttpApp(prisma, { TRUSTED_PROXY_HOPS: 1 }, undefined, undefined, {
      artifacts: harness().service
    })
    opened.push(built)
    const call = (url: string, address: string, payload: object) =>
      built.app.inject({ method: 'POST', url, headers: { 'x-forwarded-for': address }, payload })
    const token = 'x'.repeat(43)
    const sign = (address: string) => call(FILES, address, { token, paths: ['index.html'] })
    const read = (address: string) => call(READ, address, { token })
    for (let i = 0; i < 120; i += 1) expect((await sign('203.0.113.7')).statusCode).toBe(404)
    const over = await sign('203.0.113.7')
    expect([over.statusCode, over.json().code]).toEqual([429, 'ARTIFACT_RATE_LIMITED'])
    expect(Number(over.headers['retry-after'])).toBeGreaterThan(0)
    expect(over.headers['x-robots-tag']).toBe('noindex')
    // Opening a link still works for that client until its total, and other clients are untouched.
    for (let i = 0; i < 480; i += 1) expect((await read('203.0.113.7')).statusCode).toBe(404)
    expect((await read('203.0.113.7')).statusCode).toBe(429)
    expect((await call('/api/v1/artifact-folder-shares/read', '203.0.113.7', { token })).statusCode).toBe(429)
    expect((await read('203.0.113.8')).statusCode).toBe(404)
  })
})
