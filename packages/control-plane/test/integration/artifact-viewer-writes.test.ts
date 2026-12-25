// The organization's read-only Viewer role on artifacts (artifacts.md §6.1): every write refused, whatever the artifact's own sharing gives.
import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import type { OrgMemberRole } from '../../src/persistence/ports.js'
import { ArtifactRefusal } from '../../src/artifacts/service.js'
import { prisma } from '../setup.db.js'
import { buildHttpApp, type HttpApp } from '../fakes/build-http.js'
import { agentAndSession, harness, hex, makeUser, publish } from '../fixtures/artifacts.js'
import { DEFAULT_ORG_ID, DEFAULT_OWNER_ID } from '../../prisma/seed.js'

const ORG = `/api/v1/orgs/${DEFAULT_ORG_ID}`
const opened: HttpApp[] = []
afterEach(async () => {
  await Promise.all(opened.splice(0).map((a) => a.close()))
})

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'

/** An artifact and a folder `role` owns, published while they could write, with the artifact's public link on. */
async function owned(role: OrgMemberRole) {
  const h = harness()
  const userId = role === 'owner' ? DEFAULT_OWNER_ID : await makeUser(`viewer-writes-${randomUUID()}`, 'collaborator')
  const { agent, sessionId } = await agentAndSession({ visibility: 'private', ownerIdentity: `user:${userId}` })
  const initiator = { kind: 'console', userId } as const
  const { artifactId } = await publish(h, agent, sessionId, { initiator })
  const built = buildHttpApp(prisma, { DEFAULT_OWNER_ID: userId }, undefined, undefined, { artifacts: h.service })
  opened.push(built)
  const call = (method: Method, url: string, payload?: object) =>
    built.app.inject({ method, url: `${ORG}${url}`, ...(payload ? { payload } : {}) })
  const folderId = (await call('POST', '/artifact-folders', { name: 'Reports' })).json().id as string
  const share = await call('POST', `/artifacts/${artifactId}/shares`, { audience: 'public' })
  expect(share.statusCode).toBe(201)
  expect(
    (await call('PUT', `/artifact-folders/${folderId}/general-access`, { tier: 'link', role: 'viewer' })).statusCode
  ).toBe(200)
  const folderShareId = (await call('GET', `/artifact-folders/${folderId}/shares`)).json().shares[0].id as string
  await prisma.membership.updateMany({ where: { orgId: DEFAULT_ORG_ID, userId }, data: { role } })
  return {
    h,
    userId,
    agent,
    sessionId,
    initiator,
    artifactId,
    folderId,
    shareId: share.json().id as string,
    folderShareId,
    call
  }
}

const upload = () => ({
  fileName: 'plan.pdf',
  bytes: 5,
  sha256: hex('hello'),
  idempotencyKey: `key-${randomUUID()}`
})

/** Every write the artifact routes take, ordered so that each still finds what it needs. */
const writes = (o: Awaited<ReturnType<typeof owned>>, erin: string): Array<[Method, string, object?]> => {
  const artifact = `/artifacts/${o.artifactId}`
  const folder = `/artifact-folders/${o.folderId}`
  const entry = { principal: { kind: 'identity', identity: `user:${erin}` }, role: 'viewer' }
  const key = encodeURIComponent(`identity:user:${erin}`)
  return [
    ['POST', '/artifacts/uploads', upload()],
    ['POST', '/artifact-folders', { name: 'More' }],
    ['PATCH', artifact, { title: 'Renamed' }],
    ['PATCH', folder, { name: 'Renamed' }],
    ['POST', `${artifact}/forks`, { revision: 1, idempotencyKey: `key-${randomUUID()}` }],
    ['PUT', `${artifact}/access`, entry],
    ['DELETE', `${artifact}/access?key=${key}`],
    ['PUT', `${folder}/access`, entry],
    ['DELETE', `${folder}/access?key=${key}`],
    ['PUT', `${artifact}/editors-can-share`, { enabled: false }],
    ['PUT', `${folder}/editors-can-share`, { enabled: false }],
    ['PATCH', `${artifact}/shares/${o.shareId}`, { audience: 'public' }],
    ['POST', `${artifact}/shares/${o.shareId}/reset`],
    ['DELETE', `${artifact}/shares/${o.shareId}`],
    ['POST', `${folder}/shares/${o.folderShareId}/reset`],
    ['DELETE', `${folder}/shares/${o.folderShareId}`],
    ['PUT', `${artifact}/general-access`, { tier: 'organization', role: 'viewer', listed: true }],
    ['PUT', `${folder}/general-access`, { tier: 'restricted' }],
    ['POST', `${artifact}/move`, { folderId: o.folderId }],
    ['POST', `${folder}/move`, { parentId: null }],
    ['DELETE', artifact],
    ['DELETE', folder]
  ]
}

describe('artifact writes by organization role', () => {
  it('refuses an organization Viewer every write, on what they own too, and leaves everything as it was', async () => {
    const o = await owned('viewer')
    const erin = await makeUser(`viewer-writes-${randomUUID()}`, 'collaborator')
    const refused: Array<[Method, string, object?]> = [
      ...writes(o, erin),
      ['POST', `/artifacts/uploads/${o.artifactId}/complete`],
      [
        'POST',
        `/artifacts/${o.artifactId}/revisions/1/restore`,
        { baseRevision: 1, idempotencyKey: `key-${randomUUID()}` }
      ],
      ['POST', `/artifacts/${o.artifactId}/transfer`, { userId: erin }],
      ['POST', `/artifact-folders/${o.folderId}/transfer`, { userId: erin }]
    ]
    for (const [method, url, payload] of refused) {
      const res = await o.call(method, url, payload)
      expect([method, url, res.statusCode, res.json().message]).toEqual([method, url, 403, 'viewers are read-only'])
    }
    expect(await prisma.artifact.count()).toBe(1)
    expect(await prisma.artifactFolder.count()).toBe(1)

    // Reading, and copying a link that is already on, stay; no button offers what would be refused.
    const read = await o.call('GET', `/artifacts/${o.artifactId}`)
    expect(read.statusCode).toBe(200)
    expect(Object.entries(read.json().permissions).filter(([, allowed]) => allowed)).toEqual([])
    expect((await o.call('POST', `/artifacts/${o.artifactId}/shares`, { audience: 'public' })).statusCode).toBe(200)
  })

  it('does not let an organization Viewer turn a link on again', async () => {
    const o = await owned('viewer')
    await prisma.artifactShare.updateMany({ where: { artifactId: o.artifactId }, data: { revokedAt: new Date() } })
    const res = await o.call('POST', `/artifacts/${o.artifactId}/shares`, { audience: 'public' })
    expect([res.statusCode, res.json().code]).toEqual([403, 'ARTIFACT_SHARE_FORBIDDEN'])
  })

  it.each(['collaborator', 'owner'] as const)('leaves the %s role able to make each of them', async (role) => {
    const o = await owned(role)
    const erin = await makeUser(`viewer-writes-${randomUUID()}`, 'collaborator')
    for (const [method, url, payload] of writes(o, erin)) {
      const res = await o.call(method, url, payload)
      expect([method, url, res.statusCode]).toEqual([method, url, expect.toSatisfy((code: number) => code < 300)])
    }
  })

  it('refuses the same through an agent acting for a Viewer, who may still have it publish and revise', async () => {
    const o = await owned('viewer')
    const req = { agentId: o.agent.id, sessionId: o.sessionId, initiator: o.initiator }
    const target = { ...req, artifactId: o.artifactId }
    const reasonOf = async (run: Promise<unknown>) =>
      run.then(
        () => 'allowed',
        (err: unknown) => (err instanceof ArtifactRefusal ? err.reason : Promise.reject(err))
      )
    const { service } = o.h
    expect(
      await reasonOf(
        service.setGeneralAccess(DEFAULT_ORG_ID, {
          ...target,
          generalAccess: { tier: 'link', role: 'viewer', listed: false }
        })
      )
    ).toBe('share-forbidden')
    expect(await reasonOf(service.unshare(DEFAULT_ORG_ID, { ...target, shareId: o.shareId }))).toBe('share-forbidden')
    expect(await reasonOf(service.delete(DEFAULT_ORG_ID, target))).toBe('delete-forbidden')
    expect(await reasonOf(service.createFolder(DEFAULT_ORG_ID, { ...req, name: 'More' }))).toBe('folder-add-forbidden')

    const made = await publish(o.h, o.agent, o.sessionId, { initiator: o.initiator, folderId: o.folderId })
    expect((await prisma.artifact.findUniqueOrThrow({ where: { id: made.artifactId } })).folderId).toBeNull()
    const revised = await publish(o.h, o.agent, o.sessionId, {
      initiator: o.initiator,
      artifactId: made.artifactId,
      baseRevision: 1
    })
    expect(revised.revision).toBe(2)
  })
})
