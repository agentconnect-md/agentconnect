// A folder's public address and share page, the review page's public folders (artifacts.md §4.1, §6.3, §8.3, §15), against real Postgres.
import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import { prisma } from '../setup.db.js'
import { buildHttpApp, type HttpApp } from '../fakes/build-http.js'
import { agentAndSession, harness, makeUser, manifestOf, publish } from '../fixtures/artifacts.js'
import { DEFAULT_ORG_ID, DEFAULT_OWNER_ID } from '../../prisma/seed.js'

const ORG = `/api/v1/orgs/${DEFAULT_ORG_ID}`
const PUBLIC = '/api/v1/artifact-folder-shares'

const opened: HttpApp[] = []
afterEach(async () => {
  await Promise.all(opened.splice(0).map((a) => a.close()))
})

type Service = ReturnType<typeof harness>['service']

async function fixtures() {
  const h = harness()
  const [dana, erin] = await Promise.all([
    makeUser(`folder-links-${randomUUID()}`, 'collaborator'),
    makeUser(`folder-links-${randomUUID()}`, 'collaborator')
  ])
  const apps = new Map<string, HttpApp['app']>()
  const as = (userId: string) => {
    let app = apps.get(userId)
    if (!app) {
      const built = buildHttpApp(prisma, { DEFAULT_OWNER_ID: userId }, undefined, undefined, {
        artifacts: h.service as Service
      })
      opened.push(built)
      app = built.app
      apps.set(userId, app)
    }
    return app
  }
  const call = (userId: string, method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: object) =>
    as(userId).inject({ method, url: `${ORG}${url}`, ...(payload ? { payload } : {}) })
  /** A public read, with no credentials of any member. */
  const read = (route: string, payload: object) =>
    as(dana).inject({ method: 'POST', url: `${PUBLIC}/${route}`, payload, headers: { authorization: '' } })
  const folderOf = async (userId: string, name: string, parentId?: string) => {
    const res = await call(userId, 'POST', '/artifact-folders', { name, ...(parentId ? { parentId } : {}) })
    expect(res.statusCode).toBe(201)
    return res.json().id as string
  }
  /** A Restricted artifact `userId` owns, moved into `folderId`. */
  const artifactIn = async (userId: string, folderId: string, title = 'Weekly report') => {
    const { agent, sessionId } = await agentAndSession({ visibility: 'private', ownerIdentity: `user:${userId}` })
    const { artifactId } = await publish(h, agent, sessionId, {
      initiator: { kind: 'console', userId },
      manifest: manifestOf(['index.html', `<p>${title}</p>`], ['app.js', 'console.log(1)', 'text/javascript'])
    })
    await prisma.artifact.update({ where: { id: artifactId }, data: { title } })
    expect((await call(userId, 'POST', `/artifacts/${artifactId}/move`, { folderId })).statusCode).toBe(200)
    return artifactId
  }
  const tier = (userId: string, folderId: string, body: object) =>
    call(userId, 'PUT', `/artifact-folders/${folderId}/general-access`, body)
  const address = async (userId: string, folderId: string) => {
    const res = await call(userId, 'GET', `/artifact-folders/${folderId}/shares`)
    expect(res.statusCode).toBe(200)
    return res.json().shares[0] as { id: string; token: string | null; live: boolean; linkPath: string | null }
  }
  const readArtifact = (token: string) =>
    as(dana).inject({
      method: 'POST',
      url: '/api/v1/artifact-shares/read',
      payload: { token },
      headers: { authorization: '' }
    })
  return { h, dana, erin, call, read, readArtifact, folderOf, artifactIn, tier, address }
}

describe('public General access overrides and moves', () => {
  it('does not expose an overridden item or issue signed files through its ancestor token', async () => {
    const { dana, call, read, folderOf, artifactIn, tier, address } = await fixtures()
    const root = await folderOf(dana, 'Public')
    const nested = await folderOf(dana, 'Nested', root)
    const id = await artifactIn(dana, nested, 'Document')
    await tier(dana, root, { tier: 'link' })
    const { token } = await address(dana, root)
    expect((await read('artifact', { token, artifactId: id })).statusCode).toBe(200)
    const metadata = (await call(dana, 'GET', `/artifacts/${id}`)).json()
    expect(metadata.sharing.generalAccess).toMatchObject({
      inherited: true,
      sourceFolderId: root,
      linkPath: `/share/folders/${token}?artifact=${id}`
    })
    await call(dana, 'PUT', `/artifacts/${id}/general-access`, { tier: 'restricted' })
    expect((await read('artifact', { token, artifactId: id })).statusCode).toBe(404)
    expect((await read('file', { token, artifactId: id, path: 'index.html' })).statusCode).toBe(404)
    expect((await read('files', { token, artifactId: id, paths: ['index.html'] })).statusCode).toBe(404)
    expect((await read('read', { token, folderId: nested })).json().artifacts).toEqual([])
    await tier(dana, nested, { tier: 'restricted' })
    expect((await read('read', { token, folderId: nested })).statusCode).toBe(404)
    expect((await read('read', { token })).json().folders).toEqual([])
  })

  it('closes the old standalone and folder links on a move but leaves a no-op intact', async () => {
    const { dana, call, read, readArtifact, folderOf, artifactIn, tier, address } = await fixtures()
    const a = await folderOf(dana, 'A')
    const b = await folderOf(dana, 'B')
    const id = await artifactIn(dana, a, 'Document')
    await tier(dana, a, { tier: 'link' })
    await tier(dana, b, { tier: 'link' })
    const oldFolder = await address(dana, a)
    const newFolder = await address(dana, b)
    await call(dana, 'PUT', `/artifacts/${id}/general-access`, { tier: 'link' })
    const standalone = (await call(dana, 'GET', `/artifacts/${id}/shares`)).json().shares[0]
    const direct = () => call(dana, 'POST', `/artifacts/${id}/move`, { folderId: a })
    expect((await direct()).json().artifact.sharing.generalAccess.inherited).toBe(false)
    expect((await readArtifact(standalone.token)).statusCode).toBe(200)
    await call(dana, 'POST', `/artifacts/${id}/move`, { folderId: b })
    expect((await readArtifact(standalone.token)).statusCode).toBe(410)
    expect((await read('artifact', { token: oldFolder.token, artifactId: id })).statusCode).toBe(404)
    expect((await read('artifact', { token: newFolder.token, artifactId: id })).statusCode).toBe(200)
    await call(dana, 'POST', `/artifacts/${id}/move`, { folderId: null })
    expect((await read('artifact', { token: newFolder.token, artifactId: id })).statusCode).toBe(404)
    expect((await call(dana, 'GET', `/artifacts/${id}`)).json().sharing.generalAccess.tier).toBe('restricted')
  })
})

describe('a folder’s public address (§4.1, §15)', () => {
  it('turns on with Anyone with the link, off when leaving it, and comes back at the same address', async () => {
    const { dana, call, folderOf, tier, address } = await fixtures()
    const folder = await folderOf(dana, 'Launch')
    expect((await call(dana, 'GET', `/artifact-folders/${folder}/shares`)).json()).toEqual({ shares: [] })
    const on = await tier(dana, folder, { tier: 'link', role: 'viewer' })
    expect(on.statusCode).toBe(200)
    expect(on.json().sharing.generalAccess).toMatchObject({ tier: 'link' })
    const first = await address(dana, folder)
    expect(first).toMatchObject({ live: true, linkPath: `/share/folders/${first.token}` })
    expect((await tier(dana, folder, { tier: 'restricted' })).statusCode).toBe(200)
    expect(await address(dana, folder)).toMatchObject({ id: first.id, live: false })
    expect((await tier(dana, folder, { tier: 'link', role: 'viewer' })).statusCode).toBe(200)
    expect(await address(dana, folder)).toMatchObject({ id: first.id, live: true, token: first.token })
    // One row per folder, of the artifact link's shape.
    const rows = await prisma.artifactShare.findMany({ where: { folderId: folder } })
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ artifactId: null, kind: 'latest', audience: 'public', legacy: false })
  })

  it('resets to a new address, and turning it off leaves the folder Restricted', async () => {
    const { dana, erin, call, read, folderOf, tier, address } = await fixtures()
    const folder = await folderOf(dana, 'Launch')
    expect((await tier(dana, folder, { tier: 'link', role: 'viewer' })).statusCode).toBe(200)
    const before = await address(dana, folder)
    // Someone who cannot view the folder learns nothing about its address.
    expect((await call(erin, 'POST', `/artifact-folders/${folder}/shares/${before.id}/reset`)).statusCode).toBe(404)
    const reset = await call(dana, 'POST', `/artifact-folders/${folder}/shares/${before.id}/reset`)
    expect(reset.statusCode).toBe(200)
    expect(reset.json().token).not.toBe(before.token)
    expect((await read('read', { token: before.token })).statusCode).toBe(410)
    expect((await read('read', { token: reset.json().token })).statusCode).toBe(200)
    expect((await call(dana, 'DELETE', `/artifact-folders/${folder}/shares/${before.id}`)).statusCode).toBe(204)
    expect((await read('read', { token: reset.json().token })).statusCode).toBe(410)
    expect((await call(dana, 'GET', `/artifact-folders/${folder}`)).json().sharing.generalAccess.tier).toBe(
      'restricted'
    )
  })
})

describe('a folder’s share page (§15)', () => {
  it('lists and opens descendants that inherit its public General access', async () => {
    const { dana, read, folderOf, artifactIn, tier, address } = await fixtures()
    const root = await folderOf(dana, 'Launch')
    const nested = await folderOf(dana, 'Week 1', root)
    const outside = await folderOf(dana, 'Private')
    // Moving them into a folder makes them inherit its General access.
    const inRoot = await artifactIn(dana, root, 'Plan')
    const deep = await artifactIn(dana, nested, 'Deep dive')
    const hidden = await artifactIn(dana, outside, 'Secret')
    expect((await tier(dana, root, { tier: 'link', role: 'viewer' })).statusCode).toBe(200)
    const { token } = await address(dana, root)

    const top = await read('read', { token })
    expect(top.statusCode).toBe(200)
    expect(top.headers['x-robots-tag']).toBe('noindex')
    expect(top.json()).toMatchObject({
      root: { id: root, name: 'Launch' },
      folder: { id: root, name: 'Launch' },
      path: [{ id: root, name: 'Launch' }],
      folders: [{ id: nested, name: 'Week 1' }],
      artifacts: [{ id: inRoot, title: 'Plan', kind: 'page', revision: { number: 1, entry: 'index.html' } }],
      nextCursor: null
    })
    expect(top.json()).not.toHaveProperty('owner')
    const below = await read('read', { token, folderId: nested })
    expect(below.json()).toMatchObject({
      folder: { id: nested },
      path: [
        { id: root, name: 'Launch' },
        { id: nested, name: 'Week 1' }
      ],
      folders: [],
      artifacts: [{ id: deep, title: 'Deep dive' }]
    })
    // A folder or artifact outside the shared one does not exist through its address.
    expect((await read('read', { token, folderId: outside })).statusCode).toBe(404)
    expect((await read('artifact', { token, artifactId: hidden })).statusCode).toBe(404)

    const opened = await read('artifact', { token, artifactId: deep })
    expect(opened.statusCode).toBe(200)
    expect(opened.json()).toMatchObject({
      artifactId: deep,
      title: 'Deep dive',
      kind: 'latest',
      audience: 'public',
      folder: { id: nested, name: 'Week 1' },
      revision: { number: 1, entry: 'index.html' }
    })
    const file = await read('file', { token, artifactId: deep, path: 'index.html', revision: 1 })
    expect(file.statusCode).toBe(200)
    expect(file.json().url).toMatch(/^https:\/\/store\.example\.test\//)
    expect((await read('file', { token, artifactId: deep, path: 'nope.html' })).statusCode).toBe(404)
    expect((await read('file', { token, artifactId: deep, path: 'index.html', revision: 2 })).statusCode).toBe(409)
    const files = await read('files', { token, artifactId: deep, paths: ['index.html', 'app.js'] })
    expect(files.json().files.map((f: { path: string }) => f.path)).toEqual(['index.html', 'app.js'])
    expect((await read('file', { token, artifactId: hidden, path: 'index.html' })).statusCode).toBe(404)
  })

  it('keeps folder and artifact addresses apart, and answers 410 once off', async () => {
    const { h, dana, read, folderOf, artifactIn, tier, address } = await fixtures()
    const root = await folderOf(dana, 'Launch')
    const inRoot = await artifactIn(dana, root, 'Plan')
    expect((await tier(dana, root, { tier: 'link', role: 'viewer' })).statusCode).toBe(200)
    const { token } = await address(dana, root)
    // The folder's token is no artifact link, and an artifact's link opens no folder.
    expect((await read('../artifact-shares/read', { token })).statusCode).toBe(404)
    const { agent, sessionId } = await agentAndSession({ visibility: 'private', ownerIdentity: `user:${dana}` })
    const artifactLink = await h.service.share(DEFAULT_ORG_ID, {
      agentId: agent.id,
      sessionId,
      artifactId: inRoot,
      kind: 'latest',
      audience: 'public',
      initiator: { kind: 'console', userId: dana }
    })
    const artifactToken = artifactLink.linkPath.slice('/share/'.length)
    expect((await read('read', { token: artifactToken })).statusCode).toBe(404)
    expect((await read('read', { token: 'x'.repeat(43) })).statusCode).toBe(404)
    expect((await read('read', { token, cursor: 'not-a-cursor' })).statusCode).toBe(400)
    expect((await tier(dana, root, { tier: 'organization', role: 'viewer' })).statusCode).toBe(200)
    expect((await read('read', { token })).json()).toMatchObject({ code: 'ARTIFACT_SHARE_REVOKED' })
    expect((await read('artifact', { token, artifactId: inRoot })).statusCode).toBe(410)
  })

  it('pages subfolders first, then artifacts', async () => {
    const { dana, read, folderOf, artifactIn, tier, address } = await fixtures()
    const root = await folderOf(dana, 'Launch')
    const subfolders = await Promise.all(
      Array.from({ length: 49 }, (_, i) => folderOf(dana, `F${String(i).padStart(2, '0')}`, root))
    )
    const first = await artifactIn(dana, root, 'First')
    const second = await artifactIn(dana, root, 'Second')
    expect((await tier(dana, root, { tier: 'link', role: 'viewer' })).statusCode).toBe(200)
    const { token } = await address(dana, root)
    const one = (await read('read', { token })).json()
    expect(one.folders).toHaveLength(49)
    expect(one.folders[0].id).toBe(subfolders[0])
    expect(one.artifacts.map((a: { id: string }) => a.id)).toEqual([second])
    const two = (await read('read', { token, cursor: one.nextCursor })).json()
    expect(two.folders).toEqual([])
    expect(two.artifacts.map((a: { id: string }) => a.id)).toEqual([first])
    expect(two.nextCursor).toBeNull()
  })
})

describe('the public-links review lists public folders (§6.3)', () => {
  it('lists them for organization owners, who turn them off and reset them without opening them', async () => {
    const { dana, erin, call, read, folderOf, tier, address } = await fixtures()
    const folder = await folderOf(dana, 'Launch')
    expect((await tier(dana, folder, { tier: 'link', role: 'viewer' })).statusCode).toBe(200)
    const { id, token } = await address(dana, folder)
    expect((await call(erin, 'GET', '/artifact-folder-shares')).json()).toMatchObject({
      code: 'ARTIFACT_MODERATION_FORBIDDEN'
    })
    const listed = await call(DEFAULT_OWNER_ID, 'GET', '/artifact-folder-shares')
    expect(listed.statusCode).toBe(200)
    const row = listed.json().shares.find((s: { folderId: string }) => s.folderId === folder)
    expect(row).toMatchObject({
      id,
      live: true,
      token: null,
      linkPath: null,
      folder: { id: folder, name: 'Launch', viewerCanView: false, owner: { userId: dana } }
    })
    // The organization owner cannot open it, yet resets it and turns it off.
    expect((await call(DEFAULT_OWNER_ID, 'GET', `/artifact-folders/${folder}`)).statusCode).toBe(404)
    const reset = await call(DEFAULT_OWNER_ID, 'POST', `/artifact-folders/${folder}/shares/${id}/reset`)
    expect(reset.statusCode).toBe(200)
    expect(reset.json()).toMatchObject({ id, token: null, live: true })
    expect((await read('read', { token })).statusCode).toBe(410)
    expect((await call(DEFAULT_OWNER_ID, 'DELETE', `/artifact-folders/${folder}/shares/${id}`)).statusCode).toBe(204)
    const after = (await call(DEFAULT_OWNER_ID, 'GET', '/artifact-folder-shares')).json()
    expect(after.shares.some((s: { folderId: string }) => s.folderId === folder)).toBe(false)
    expect((await prisma.artifactFolder.findUniqueOrThrow({ where: { id: folder } })).generalAccess).toBe('restricted')
    // An artifact link list never carries a folder's address.
    const artifacts = (await call(DEFAULT_OWNER_ID, 'GET', '/artifact-shares')).json()
    expect(artifacts.shares.every((s: { artifactId: string | null }) => typeof s.artifactId === 'string')).toBe(true)
  })
})
