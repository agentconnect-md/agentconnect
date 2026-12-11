import { randomUUID } from 'node:crypto'
import { afterEach, expect, it } from 'vitest'
import { prisma } from '../setup.db.js'
import { buildHttpApp, type HttpApp } from '../fakes/build-http.js'
import { agentAndSession, channelSession, harness, manifestOf, publish } from '../fixtures/artifacts.js'
import { DEFAULT_ORG_ID } from '../../prisma/seed.js'

const ORG = `/api/v1/orgs/${DEFAULT_ORG_ID}`
const opened: HttpApp[] = []
afterEach(async () => {
  await Promise.all(opened.splice(0).map((app) => app.close()))
})

it.each(['organizationConversation', 'publicConversation'] as const)(
  'treats the %s verdict as Organization Viewer, preserving owner choices and folder inheritance',
  async (field) => {
    const h = harness()
    const { agent, sessionId: privateSession } = await agentAndSession({ visibility: 'private' })
    const { sessionId } = await channelSession(agent.id)
    const built = buildHttpApp(prisma, {}, undefined, undefined, { artifacts: h.service })
    opened.push(built)
    const call = (method: 'GET' | 'PUT' | 'POST', path: string, payload?: object) =>
      built.app.inject({ method, url: `${ORG}${path}`, ...(payload ? { payload } : {}) })
    const publicRead = (route: string, payload: object) =>
      built.app.inject({ method: 'POST', url: `/api/v1/artifact-shares/${route}`, payload })
    const create = async (origin: string, folderId?: string) => {
      const begin = await h.service.begin(DEFAULT_ORG_ID, agent, {
        agentId: agent.id,
        sessionId: origin,
        title: 'Channel report',
        manifest: manifestOf(['index.html', '<p>report</p>']),
        idempotencyKey: `key-${randomUUID()}`,
        network: 'cluster',
        [field]: true,
        ...(folderId ? { folderId } : {})
      })
      h.upload(begin)
      return h.service.complete(DEFAULT_ORG_ID, {
        agentId: agent.id,
        artifactId: begin.artifactId,
        revision: begin.revision
      })
    }
    const item = await create(sessionId)
    const id = item.artifactId
    expect((await call('GET', `/artifacts/${id}`)).json().sharing.generalAccess).toMatchObject({
      tier: 'organization',
      role: 'viewer',
      inherited: false,
      listed: true
    })
    expect(item.publicLink).toBeUndefined()
    expect((await call('GET', `/artifacts/${id}/shares`)).json().shares).toEqual([])
    expect(await prisma.artifactShare.count()).toBe(0)
    // Deliberate owner sharing keeps its token through completion and replay.
    expect((await call('PUT', `/artifacts/${id}/general-access`, { tier: 'link', role: 'viewer' })).statusCode).toBe(
      200
    )
    const { token } = (await call('GET', `/artifacts/${id}/shares`)).json().shares[0]
    expect((await publicRead('read', { token })).statusCode).toBe(200)
    expect((await publicRead('file', { token, path: 'index.html' })).statusCode).toBe(200)
    await publish(h, agent, sessionId, { artifactId: id })
    const replay = await h.service.complete(DEFAULT_ORG_ID, { agentId: agent.id, artifactId: id, revision: 2 })
    expect(replay.publicLink?.linkPath).toBe(`/share/${token}`)
    expect(await prisma.artifactShare.count({ where: { artifactId: id } })).toBe(1)
    await call('PUT', `/artifacts/${id}/general-access`, { tier: 'restricted' })
    await h.service.complete(DEFAULT_ORG_ID, { agentId: agent.id, artifactId: id, revision: 2 })
    expect((await call('GET', `/artifacts/${id}`)).json().sharing.generalAccess.tier).toBe('restricted')
    expect((await publicRead('file', { token, path: 'index.html' })).statusCode).toBe(410)
    // Absent evidence and private sessions retain their previous defaults.
    const scoped = await publish(h, agent, sessionId)
    expect((await call('GET', `/artifacts/${scoped.artifactId}`)).json().sharing.generalAccess.tier).toBe(
      'conversation'
    )
    const privateItem = await create(privateSession)
    expect((await call('GET', `/artifacts/${privateItem.artifactId}`)).json().sharing.generalAccess.tier).toBe(
      'restricted'
    )
    const folder = (await call('POST', '/artifact-folders', { name: 'Private folder' })).json().id as string
    const nested = await create(sessionId, folder)
    expect((await call('GET', `/artifacts/${nested.artifactId}`)).json().sharing.generalAccess).toMatchObject({
      tier: 'restricted',
      inherited: true
    })
    const organizationFolder = await h.service.createFolder(DEFAULT_ORG_ID, {
      agentId: agent.id,
      sessionId,
      name: 'Channel folder',
      [field]: true
    })
    const fid = organizationFolder.folderId
    expect(organizationFolder.publicLink).toBeUndefined()
    expect((await call('GET', `/artifact-folders/${fid}`)).json().sharing.generalAccess).toMatchObject({
      tier: 'organization',
      role: 'viewer',
      listed: true
    })
    expect(await prisma.artifactShare.count({ where: { folderId: fid } })).toBe(0)
    const childFolder = await h.service.createFolder(DEFAULT_ORG_ID, {
      agentId: agent.id,
      sessionId,
      name: 'Nested channel folder',
      parentId: fid,
      [field]: true
    })
    const child = await create(sessionId, childFolder.folderId)
    expect(child.publicLink).toBeUndefined()
    const move = (folderId: string | null) => call('POST', `/artifacts/${nested.artifactId}/move`, { folderId })
    await move(fid)
    expect((await call('GET', `/artifacts/${nested.artifactId}`)).json().sharing.generalAccess).toMatchObject({
      tier: 'organization',
      inherited: true
    })
    await call('PUT', `/artifact-folders/${fid}/general-access`, { tier: 'link', role: 'viewer' })
    const folderToken = (await call('GET', `/artifact-folders/${fid}/shares`)).json().shares[0].token
    const folderRead = (artifactId: string) =>
      built.app.inject({
        method: 'POST',
        url: '/api/v1/artifact-folder-shares/file',
        payload: { token: folderToken, artifactId, path: 'index.html' }
      })
    expect((await folderRead(nested.artifactId)).statusCode).toBe(200)
    expect((await folderRead(child.artifactId)).statusCode).toBe(200)
    await call('PUT', `/artifacts/${nested.artifactId}/general-access`, { tier: 'restricted' })
    await move(fid)
    expect((await folderRead(nested.artifactId)).statusCode).toBe(404)
    await call('PUT', `/artifact-folders/${fid}/general-access`, { tier: 'organization', role: 'viewer' })
    expect((await call('GET', `/artifacts/${child.artifactId}`)).json().sharing.generalAccess).toMatchObject({
      tier: 'organization',
      inherited: true
    })
    expect((await folderRead(child.artifactId)).statusCode).toBe(410)
    await move(null)
    expect((await call('GET', `/artifacts/${nested.artifactId}`)).json().sharing.generalAccess.tier).toBe('restricted')
  }
)
