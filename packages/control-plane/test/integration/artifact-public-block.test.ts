// The operator's block on one public share and the installation switch (artifacts.md §8.5), against real Postgres.
import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import { prisma } from '../setup.db.js'
import { buildHttpApp, TEST_API_KEY_PEPPER, TEST_SEALING_CIPHER, type HttpApp } from '../fakes/build-http.js'
import { agentAndSession, harness, makeUser, publish } from '../fixtures/artifacts.js'
import { ArtifactShareCodec, ArtifactShareService, parseShareLink } from '../../src/artifacts/shares.js'
import { systemClock } from '../../src/domain/clock.js'
import { PgArtifactShareRepo } from '../../src/persistence/index.js'
import type { HttpDeps } from '../../src/http/deps.js'
import { DEFAULT_ORG_ID } from '../../prisma/seed.js'

const ORG = `/api/v1/orgs/${DEFAULT_ORG_ID}`
const TOKEN = 'artifact-moderation-token-0123456789abcdef'
const CONSOLE = 'https://console.example.test'

const opened: HttpApp[] = []
afterEach(async () => {
  await Promise.all(opened.splice(0).map((a) => a.close()))
})

async function fixtures(deps: Partial<HttpDeps> = {}, config: Partial<HttpDeps['config']> = {}) {
  const h = harness()
  const dana = await makeUser(`block-${randomUUID()}`, 'collaborator')
  const built = buildHttpApp(
    prisma,
    { DEFAULT_OWNER_ID: dana, ARTIFACTS_MODERATION_TOKEN: TOKEN, ...config },
    undefined,
    undefined,
    { artifacts: h.service, ...deps }
  )
  opened.push(built)
  const call = (method: 'GET' | 'POST' | 'PUT' | 'PATCH', url: string, payload?: object) =>
    built.app.inject({ method, url: `${ORG}${url}`, ...(payload ? { payload } : {}) })
  const moderate = (target: object, blocked: boolean, credential: string | null = TOKEN) =>
    built.app.inject({
      method: 'PUT',
      url: '/api/v1/internal/artifact-public-access',
      headers: credential === null ? {} : { authorization: `Bearer ${credential}` },
      payload: { target, blocked }
    })
  const read = async (route: string, payload: object) =>
    (await built.app.inject({ method: 'POST', url: `/api/v1/${route}`, payload })).statusCode
  const artifact = async (folderId?: string) => {
    const { agent, sessionId } = await agentAndSession({ visibility: 'private', ownerIdentity: `user:${dana}` })
    const { artifactId } = await publish(h, agent, sessionId, { initiator: { kind: 'console', userId: dana } })
    if (folderId) expect((await call('POST', `/artifacts/${artifactId}/move`, { folderId })).statusCode).toBe(200)
    return { artifactId, agent, sessionId }
  }
  const folder = async (name: string, parentId?: string) =>
    (await call('POST', '/artifact-folders', { name, ...(parentId ? { parentId } : {}) })).json().id as string
  const open = (url: string) => call('PUT', `${url}/general-access`, { tier: 'link', role: 'viewer' })
  const link = async (url: string) => (await call('GET', `${url}/shares`)).json().shares[0]
  return { h, dana, call, moderate, read, artifact, folder, open, link }
}

describe('blocking a public artifact', () => {
  it('closes the link at once, makes it Restricted, and refuses every way to open it again', async () => {
    const { h, dana, call, moderate, read, artifact, open, link } = await fixtures()
    const { artifactId, agent, sessionId } = await artifact()
    const url = `/artifacts/${artifactId}`
    expect((await open(url)).statusCode).toBe(200)
    const share = await link(url)
    expect(await read('artifact-shares/read', { token: share.token })).toBe(200)

    const blocked = await moderate({ link: `${CONSOLE}${share.linkPath}` }, true)
    expect(blocked.statusCode).toBe(200)
    expect(blocked.json()).toEqual({
      object: 'artifact',
      id: artifactId,
      orgId: DEFAULT_ORG_ID,
      name: 'Weekly report',
      blockedAt: expect.any(String)
    })
    expect(await read('artifact-shares/read', { token: share.token })).toBe(410)
    expect(await read('artifact-shares/file', { token: share.token, path: 'index.html' })).toBe(410)
    expect((await call('GET', url)).json().sharing.generalAccess.tier).toBe('restricted')
    // A repeat keeps the first time.
    expect((await moderate({ orgId: DEFAULT_ORG_ID, artifactId }, true)).json().blockedAt).toBe(
      blocked.json().blockedAt
    )

    const refused = await open(url)
    expect([refused.statusCode, refused.json().code]).toEqual([403, 'ARTIFACT_PUBLIC_BLOCKED'])
    expect((await call('POST', `${url}/shares`, { audience: 'public' })).json().code).toBe('ARTIFACT_PUBLIC_BLOCKED')
    const asAgent = { agentId: agent.id, sessionId, artifactId, initiator: { kind: 'console' as const, userId: dana } }
    await expect(
      h.service.share(DEFAULT_ORG_ID, { ...asAgent, kind: 'latest', audience: 'public' })
    ).rejects.toMatchObject({ code: 'SCOPE_DENIED' })
    await expect(
      h.service.setGeneralAccess(DEFAULT_ORG_ID, {
        ...asAgent,
        generalAccess: { tier: 'link', role: 'viewer', listed: false }
      })
    ).rejects.toMatchObject({ code: 'SCOPE_DENIED' })

    // The organization still gets it, and that link cannot be switched to public.
    expect((await call('POST', `${url}/shares`, { audience: 'org' })).statusCode).toBe(201)
    expect((await call('PATCH', `${url}/shares/${share.id}`, { audience: 'public' })).json().code).toBe(
      'ARTIFACT_PUBLIC_BLOCKED'
    )
    // Even a row that says public stays closed.
    await prisma.artifact.update({ where: { id: artifactId }, data: { generalAccess: 'link' } })
    await prisma.artifactShare.update({ where: { id: share.id }, data: { audience: 'public', revokedAt: null } })
    expect(await read('artifact-shares/read', { token: share.token })).toBe(410)
  })

  it('finds a share by an address a reset replaced, and lifting the block turns nothing on by itself', async () => {
    const { call, moderate, read, artifact, open, link } = await fixtures()
    const { artifactId } = await artifact()
    const url = `/artifacts/${artifactId}`
    await open(url)
    const old = await link(url)
    const fresh = (await call('POST', `${url}/shares/${old.id}/reset`)).json()
    expect((await moderate({ link: `${CONSOLE}${old.linkPath}` }, true)).json().id).toBe(artifactId)
    expect(await read('artifact-shares/read', { token: fresh.token })).toBe(410)

    expect((await moderate({ link: `${CONSOLE}${fresh.linkPath}` }, false)).json().blockedAt).toBeNull()
    expect(await read('artifact-shares/read', { token: fresh.token })).toBe(410)
    expect((await open(url)).statusCode).toBe(200)
    expect(await read('artifact-shares/read', { token: fresh.token })).toBe(200)
  })

  it('answers the block when it lands after general access was already set, and leaves nothing public', async () => {
    const { artifact, dana } = await fixtures()
    const { artifactId } = await artifact()
    const shares = harness().shares
    const repo = new PgArtifactShareRepo(prisma)
    await repo.setPublicBlock({ orgId: DEFAULT_ORG_ID, artifactId }, new Date())
    await prisma.artifact.update({ where: { id: artifactId }, data: { generalAccess: 'link' } })
    expect(await shares.latestPublic(DEFAULT_ORG_ID, artifactId, `user:${dana}`)).toEqual({ state: 'public-blocked' })
    expect(await prisma.artifact.findUniqueOrThrow({ where: { id: artifactId } })).toMatchObject({
      generalAccess: 'restricted'
    })
    expect(await prisma.artifactShare.count({ where: { artifactId, revokedAt: null } })).toBe(0)
  })
})

describe('blocking in a public folder', () => {
  it('blocks the one artifact a folder address opened, or the whole folder', async () => {
    const { moderate, read, artifact, folder, open, link } = await fixtures()
    const root = await folder('Launch')
    const bad = (await artifact(root)).artifactId
    const good = (await artifact(root)).artifactId
    const sub = await folder('Week 1', root)
    const deep = (await artifact(sub)).artifactId
    await open(`/artifact-folders/${root}`)
    const { token, linkPath } = await link(`/artifact-folders/${root}`)
    const opens = (artifactId: string) => read('artifact-folder-shares/artifact', { token, artifactId })
    expect([await opens(bad), await opens(good), await opens(deep)]).toEqual([200, 200, 200])

    const one = await moderate({ link: `${CONSOLE}${linkPath}?artifact=${bad}` }, true)
    expect(one.json()).toMatchObject({ object: 'artifact', id: bad })
    expect([await opens(bad), await opens(good), await opens(deep)]).toEqual([404, 200, 200])
    // An artifact that is not in the folder, and an id nobody can read, block nothing.
    const outside = (await artifact()).artifactId
    expect((await moderate({ link: `${CONSOLE}${linkPath}?artifact=${outside}` }, true)).statusCode).toBe(404)
    expect((await moderate({ link: `${CONSOLE}${linkPath}?artifact=nope` }, true)).statusCode).toBe(404)
    expect(await opens(good)).toBe(200)

    // A blocked subfolder closes what is under it; the shared folder stays open.
    expect((await moderate({ orgId: DEFAULT_ORG_ID, folderId: sub }, true)).json()).toMatchObject({ object: 'folder' })
    expect([await opens(good), await opens(deep)]).toEqual([200, 404])

    expect((await moderate({ link: `${CONSOLE}${linkPath}` }, true)).json()).toMatchObject({
      object: 'folder',
      id: root
    })
    expect(await read('artifact-folder-shares/read', { token })).toBe(410)
    expect((await open(`/artifact-folders/${root}`)).json().code).toBe('ARTIFACT_PUBLIC_BLOCKED')
  })

  it('makes what was public through its folder Restricted, so lifting the block opens nothing', async () => {
    const { call, moderate, read, artifact, folder, open, link } = await fixtures()
    const root = await folder('Launch')
    const bad = (await artifact(root)).artifactId
    const sub = await folder('Week 1', root)
    const deeper = await folder('Monday', sub)
    const deep = (await artifact(deeper)).artifactId
    await open(`/artifact-folders/${root}`)
    const { token, linkPath } = await link(`/artifact-folders/${root}`)
    const opens = (artifactId: string) => read('artifact-folder-shares/artifact', { token, artifactId })
    const tier = async (url: string) => (await call('GET', url)).json().sharing.generalAccess.tier
    expect([await opens(bad), await opens(deep)]).toEqual([200, 200])

    for (const query of [`artifact=${bad}`, `folder=${sub}`]) {
      const target = { link: `${CONSOLE}${linkPath}?${query}` }
      expect((await moderate(target, true)).statusCode).toBe(200)
      expect((await moderate(target, false)).json().blockedAt).toBeNull()
    }
    expect([await opens(bad), await opens(deep)]).toEqual([404, 404])
    expect([await tier(`/artifacts/${bad}`), await tier(`/artifacts/${deep}`)]).toEqual(['restricted', 'restricted'])
    // The owner chooses again.
    expect((await open(`/artifacts/${bad}`)).statusCode).toBe(200)
    expect(await opens(bad)).toBe(200)
  })

  it('keeps a blocked artifact and a blocked folder Restricted when they move into a public folder', async () => {
    const { call, moderate, read, artifact, folder, open, link } = await fixtures()
    const root = await folder('Launch')
    await open(`/artifact-folders/${root}`)
    const { token } = await link(`/artifact-folders/${root}`)
    const bad = (await artifact()).artifactId
    const other = await folder('Week 1')
    const inside = (await artifact(other)).artifactId
    await moderate({ orgId: DEFAULT_ORG_ID, artifactId: bad }, true)
    await moderate({ orgId: DEFAULT_ORG_ID, folderId: other }, true)
    expect((await call('POST', `/artifacts/${bad}/move`, { folderId: root })).statusCode).toBe(200)
    expect((await call('POST', `/artifact-folders/${other}/move`, { parentId: root })).statusCode).toBe(200)
    await moderate({ orgId: DEFAULT_ORG_ID, artifactId: bad }, false)
    await moderate({ orgId: DEFAULT_ORG_ID, folderId: other }, false)
    for (const artifactId of [bad, inside]) {
      expect(await read('artifact-folder-shares/artifact', { token, artifactId })).toBe(404)
      expect((await call('GET', `/artifacts/${artifactId}`)).json().sharing.generalAccess.tier).toBe('restricted')
    }
  })

  it('blocks only the subfolder a reported address showed, with its own public link', async () => {
    const { moderate, read, artifact, folder, open, link } = await fixtures()
    const root = await folder('Launch')
    const good = (await artifact(root)).artifactId
    const sub = await folder('Week 1', root)
    await open(`/artifact-folders/${root}`)
    await open(`/artifact-folders/${sub}`)
    const all = await link(`/artifact-folders/${root}`)
    const own = await link(`/artifact-folders/${sub}`)
    const at = (query: string) => ({ link: `${CONSOLE}${all.linkPath}?${query}` })
    expect((await moderate(at(`folder=${sub}`), true)).json()).toMatchObject({ object: 'folder', id: sub })
    expect(await read('artifact-folder-shares/read', { token: own.token })).toBe(410)
    expect(await read('artifact-folder-shares/artifact', { token: all.token, artifactId: good })).toBe(200)
    // A folder that is not in the shared one, and an id nobody can read, block nothing.
    expect((await moderate(at(`folder=${await folder('Elsewhere')}`), true)).statusCode).toBe(404)
    expect((await moderate(at('folder=nope'), true)).statusCode).toBe(404)
    expect(await read('artifact-folder-shares/read', { token: all.token })).toBe(200)
  })
})

describe('the moderation route', () => {
  it('needs its own credential, and does not exist without one configured', async () => {
    const { moderate } = await fixtures()
    const target = { orgId: DEFAULT_ORG_ID, artifactId: randomUUID() }
    expect((await moderate(target, true, null)).statusCode).toBe(401)
    expect((await moderate(target, true, `${TOKEN}x`)).statusCode).toBe(401)
    expect((await moderate(target, true)).statusCode).toBe(404)
    const { artifactId } = await (await fixtures()).artifact()
    expect((await moderate({ orgId: 'other-org', artifactId }, true)).statusCode).toBe(404)
    const off = await fixtures({}, { ARTIFACTS_MODERATION_TOKEN: undefined })
    expect((await off.moderate(target, true)).statusCode).toBe(404)
  })

  it('reads an address as a person pastes it', () => {
    const token = 'a'.repeat(43)
    const id = randomUUID()
    expect(parseShareLink(` ${CONSOLE}/share/${token}/?path=x `)).toEqual({ token })
    expect(parseShareLink(`/share/folders/${token}?folder=${randomUUID()}&artifact=${id}`)).toEqual({
      token,
      artifactId: id
    })
    expect(parseShareLink(`/share/folders/${token}?folder=${id}`)).toEqual({ token, folderId: id })
    for (const bad of ['', token, `${CONSOLE}/share/short`, `${CONSOLE}/other/${token}`, 'https://[bad'])
      expect(parseShareLink(bad)).toBeNull()
  })
})

describe('ARTIFACTS_PUBLIC_LINKS=off', () => {
  it('opens no public link and turns none on, and leaves members and stored choices alone', async () => {
    const on = await fixtures()
    const { artifactId } = await on.artifact()
    const root = await on.folder('Launch')
    await on.open(`/artifacts/${artifactId}`)
    await on.open(`/artifact-folders/${root}`)
    const [one, all] = [await on.link(`/artifacts/${artifactId}`), await on.link(`/artifact-folders/${root}`)]

    const artifactShares = new ArtifactShareService({
      shares: new PgArtifactShareRepo(prisma),
      codec: new ArtifactShareCodec(TEST_API_KEY_PEPPER),
      cipher: TEST_SEALING_CIPHER,
      clock: systemClock,
      publicLinksOff: true
    })
    const off = await fixtures({ artifactShares })
    expect(await off.read('artifact-shares/read', { token: one.token })).toBe(410)
    expect(await off.read('artifact-folder-shares/read', { token: all.token })).toBe(410)
    const mine = `/artifacts/${(await off.artifact()).artifactId}`
    expect((await off.open(mine)).json().code).toBe('ARTIFACT_PUBLIC_DISABLED')
    expect((await off.call('POST', `${mine}/shares`, { audience: 'public' })).json().code).toBe(
      'ARTIFACT_PUBLIC_DISABLED'
    )
    expect((await off.call('POST', `${mine}/shares`, { audience: 'org' })).statusCode).toBe(201)
    // Turned on again, the links open as they were.
    expect(await on.read('artifact-shares/read', { token: one.token })).toBe(200)
  })
})
