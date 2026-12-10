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

it('publishes a confirmed public conversation as an anonymous Viewer link, with owner overrides and destination inheritance taking precedence', async () => {
  const h = harness()
  const { agent, sessionId: privateSession } = await agentAndSession({ visibility: 'private' })
  const { sessionId } = await channelSession(agent.id)
  const built = buildHttpApp(prisma, {}, undefined, undefined, { artifacts: h.service })
  opened.push(built)
  const call = (method: 'GET' | 'PUT' | 'POST', path: string, payload?: object) =>
    built.app.inject({ method, url: `${ORG}${path}`, ...(payload ? { payload } : {}) })
  const publicRead = (route: string, payload: object) =>
    built.app.inject({
      method: 'POST',
      url: `/api/v1/artifact-shares/${route}`,
      payload,
      headers: { authorization: '' }
    })
  const create = async (origin: string, folderId?: string) => {
    const begin = await h.service.begin(DEFAULT_ORG_ID, agent, {
      agentId: agent.id,
      sessionId: origin,
      title: 'Channel report',
      manifest: manifestOf(['index.html', '<p>report</p>']),
      idempotencyKey: `key-${randomUUID()}`,
      network: 'cluster',
      publicConversation: true,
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
  const dto = (await call('GET', `/artifacts/${id}`)).json()
  expect(dto.sharing).toMatchObject({
    generalAccess: { tier: 'link', role: 'viewer', inherited: false },
    conversation: null
  })
  const { token } = (await call('GET', `/artifacts/${id}/shares`)).json().shares[0]
  expect(typeof token).toBe('string')
  expect(item.publicLink?.linkPath).toBe(`/share/${token}`)
  expect((await publicRead('read', { token })).statusCode).toBe(200)
  expect((await publicRead('file', { token, path: 'index.html' })).statusCode).toBe(200)
  expect((await publicRead('read', { token })).body).not.toContain('displayName')
  // Choosing Private persists through a new revision, a replay and later changes to channel metadata.
  expect((await call('PUT', `/artifacts/${id}/general-access`, { tier: 'restricted' })).statusCode).toBe(200)
  await publish(h, agent, sessionId, { artifactId: id })
  await h.service.complete(DEFAULT_ORG_ID, { agentId: agent.id, artifactId: id, revision: 2 })
  expect((await call('GET', `/artifacts/${id}`)).json().sharing.generalAccess.tier).toBe('restricted')
  expect((await publicRead('read', { token })).statusCode).toBe(410)
  expect((await publicRead('file', { token, path: 'index.html' })).statusCode).toBe(410)
  // New items without trusted metadata keep the old scoped default; nothing backfills them to public.
  const old = await publish(h, agent, sessionId)
  expect((await call('GET', `/artifacts/${old.artifactId}`)).json().sharing.generalAccess.tier).toBe('conversation')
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
  // A public folder supplies its own link and scope; root always becomes Private on a real move.
  const shared = await h.service.createFolder(DEFAULT_ORG_ID, {
    agentId: agent.id,
    sessionId,
    name: 'Public folder',
    publicConversation: true
  })
  expect(shared.publicLink?.linkPath).toMatch(/^\/share\/folders\//)
  const folderToken = (await call('GET', `/artifact-folders/${shared.folderId}/shares`)).json().shares[0].token
  const move = (folderId: string | null) => call('POST', `/artifacts/${nested.artifactId}/move`, { folderId })
  await move(shared.folderId)
  const folderRead = () =>
    built.app.inject({
      method: 'POST',
      url: '/api/v1/artifact-folder-shares/file',
      payload: { token: folderToken, artifactId: nested.artifactId, path: 'index.html' },
      headers: { authorization: '' }
    })
  expect((await folderRead()).statusCode).toBe(200)
  await move(null)
  expect((await folderRead()).statusCode).toBe(404)
  expect((await call('GET', `/artifacts/${nested.artifactId}`)).json().sharing.generalAccess.tier).toBe('restricted')
})
