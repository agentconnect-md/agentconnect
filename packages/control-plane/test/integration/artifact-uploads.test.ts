// Files a person uploads from the Artifacts page (artifacts.md §5.3, D56): owner, folder access, limits, retries and clean-up, against real Postgres.
import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import { ARTIFACT_MAX_BYTES } from '@agentconnect.md/protocol'
import { prisma } from '../setup.db.js'
import { buildHttpApp, type HttpApp } from '../fakes/build-http.js'
import { harness, hex, makeUser, manifestOf, newSession, T0 } from '../fixtures/artifacts.js'
import { seedAgent, seedDaemon } from '../fixtures/seed.js'
import { DEFAULT_ORG_ID } from '../../prisma/seed.js'

const ORG = `/api/v1/orgs/${DEFAULT_ORG_ID}`
// The harness signs 900 s PUTs; the reaper waits that plus the 300 s grace.
const DELAY = (900 + 300) * 1000

const opened: HttpApp[] = []
afterEach(async () => {
  await Promise.all(opened.splice(0).map((a) => a.close()))
})

const member = () => makeUser(`uploads-${randomUUID()}`, 'collaborator')

async function fixtures(h = harness()) {
  const [dana, erin, vic] = await Promise.all([member(), member(), member()])
  const apps = new Map<string, HttpApp['app']>()
  const call = (userId: string, method: 'GET' | 'POST' | 'PUT', url: string, payload?: object) => {
    let app = apps.get(userId)
    if (!app) {
      const built = buildHttpApp(prisma, { DEFAULT_OWNER_ID: userId }, undefined, undefined, { artifacts: h.service })
      opened.push(built)
      app = built.app
      apps.set(userId, app)
    }
    return app.inject({ method, url: `${ORG}${url}`, ...(payload ? { payload } : {}) })
  }
  const begin = (userId: string, over: Record<string, unknown> = {}) =>
    call(userId, 'POST', '/artifacts/uploads', {
      fileName: 'Q3 plan.pdf',
      mediaType: 'application/pdf',
      bytes: 5,
      sha256: hex('hello'),
      idempotencyKey: `key-${randomUUID()}`,
      ...over
    })
  /** What the browser's PUT leaves in the bucket. */
  const put = (upload: { url: string; headers: Record<string, string> }) =>
    h.objects.set(decodeURIComponent(new URL(upload.url).pathname).slice('/ac-cache/'.length), {
      exists: true,
      contentLength: Number(upload.headers['content-length']),
      checksumSha256: upload.headers['x-amz-checksum-sha256']!
    })
  const complete = (userId: string, id: string) => call(userId, 'POST', `/artifacts/uploads/${id}/complete`)
  const upload = async (userId: string, over: Record<string, unknown> = {}) => {
    const begun = await begin(userId, over)
    expect(begun.statusCode).toBe(201)
    put(begun.json().upload)
    const done = await complete(userId, begun.json().artifactId)
    expect(done.statusCode).toBe(200)
    return done.json()
  }
  const folderOf = async (userId: string, name: string, parentId?: string) =>
    (await call(userId, 'POST', '/artifact-folders', { name, ...(parentId ? { parentId } : {}) })).json().id as string
  const listed = async (userId: string, query: string) =>
    (await call(userId, 'GET', `/artifacts?${query}`)).json().artifacts.map((a: { id: string }) => a.id) as string[]
  return { h, dana, erin, vic, call, begin, put, complete, upload, folderOf, listed }
}

describe('uploading a file as an artifact', () => {
  it('at the top level belongs to the uploader alone, with no agent and no session', async () => {
    const { h, dana, erin, call, begin, put, complete, listed } = await fixtures()
    const begun = await begin(dana)
    expect(begun.statusCode).toBe(201)
    const { artifactId, upload } = begun.json()
    expect(upload.url).toMatch(/^https:\/\/store\.example\.test\//)
    expect(await listed(dana, 'place=mine')).toEqual([])
    expect((await call(dana, 'GET', `/artifacts/${artifactId}`)).statusCode).toBe(404)
    // Nothing is stored yet, and nobody else can finish it.
    expect(await complete(dana, artifactId).then((r) => [r.statusCode, r.json().code])).toEqual([
      409,
      'ARTIFACT_UPLOAD_INCOMPLETE'
    ])
    put(upload)
    expect((await complete(erin, artifactId)).statusCode).toBe(404)
    const done = await complete(dana, artifactId)
    expect(done.statusCode).toBe(200)
    expect(done.json()).toMatchObject({
      id: artifactId,
      title: 'Q3 plan.pdf',
      owner: { userId: dana },
      viewerIsOwner: true,
      folder: null,
      originSessionId: null,
      sharing: { generalAccess: { tier: 'restricted', inherited: false }, conversation: null },
      revisions: [
        {
          number: 1,
          entry: 'Q3 plan.pdf',
          entryMediaType: 'application/pdf',
          totalBytes: 5,
          producedBy: { agentId: null },
          producedInSessionId: null
        }
      ],
      edit: { action: 'edit', reason: 'no-agent', agentId: null, session: null }
    })
    expect(await listed(dana, 'place=mine')).toEqual([artifactId])
    expect(await listed(erin, 'place=shared')).toEqual([])
    expect((await call(erin, 'GET', `/artifacts/${artifactId}`)).statusCode).toBe(404)
    // A repeated completion answers the same.
    expect((await complete(dana, artifactId)).json().latestRevision).toBe(1)
    expect(h.objects.size).toBe(1)
  })

  it('in a folder follows the folder’s General access, and only its owner can override that', async () => {
    const { dana, erin, vic, call, upload, folderOf } = await fixtures()
    const team = await folderOf(dana, 'Team')
    const nested = await folderOf(dana, 'Drafts', team)
    await call(dana, 'PUT', `/artifact-folders/${team}/general-access`, { tier: 'organization', role: 'viewer' })
    await call(dana, 'PUT', `/artifact-folders/${nested}/access`, {
      principal: { kind: 'identity', identity: `user:${erin}` },
      role: 'editor'
    })
    // Erin edits Dana's folder, so Erin's file goes in and stays Erin's.
    const file = await upload(erin, { folderId: nested })
    expect(file).toMatchObject({
      owner: { userId: erin },
      viewerIsOwner: true,
      folder: { id: nested },
      sharing: { generalAccess: { tier: 'organization', role: 'viewer', inherited: true, sourceFolderId: team } }
    })
    expect(await prisma.artifact.findUniqueOrThrow({ where: { id: file.id } })).toMatchObject({
      folderId: nested,
      generalAccessOverride: false
    })
    expect((await call(vic, 'GET', `/artifacts/${file.id}`)).json().role).toBe('viewer')
    const restrict = (userId: string) =>
      call(userId, 'PUT', `/artifacts/${file.id}/general-access`, { tier: 'restricted' })
    expect((await restrict(vic)).statusCode).toBe(403)
    expect((await restrict(erin)).statusCode).toBe(200)
    expect((await call(vic, 'GET', `/artifacts/${file.id}`)).statusCode).toBe(404)
  })

  it('says at the start who will be able to open the file, a public folder above included', async () => {
    const { dana, call, begin, folderOf } = await fixtures()
    const top = await folderOf(dana, 'Public')
    const nested = await folderOf(dana, 'Nested', top)
    const idempotencyKey = `key-${randomUUID()}`
    const access = async () => (await begin(dana, { folderId: nested, idempotencyKey })).json().generalAccess
    expect(await access()).toMatchObject({ tier: 'restricted', inherited: true })
    await call(dana, 'PUT', `/artifact-folders/${top}/general-access`, { tier: 'link', role: 'viewer' })
    // The same upload, asked again, tells what the folder gives now.
    expect(await access()).toEqual({ tier: 'link', role: 'viewer', listed: false, inherited: true })
  })

  it('refuses a folder the person can only view, or cannot see, and records nothing', async () => {
    const { dana, erin, call, begin, folderOf } = await fixtures()
    const folder = await folderOf(dana, 'Team')
    const refusal = async () => {
      const res = await begin(erin, { folderId: folder })
      return [res.statusCode, res.json().code]
    }
    expect(await refusal()).toEqual([404, 'ARTIFACT_FOLDER_NOT_FOUND'])
    await call(dana, 'PUT', `/artifact-folders/${folder}/general-access`, { tier: 'organization', role: 'viewer' })
    expect(await refusal()).toEqual([403, 'ARTIFACT_FOLDER_ADD_FORBIDDEN'])
    expect(await prisma.artifact.count()).toBe(0)
  })

  it('refuses an empty file, one over the limit, and one past the organization’s total before signing anything', async () => {
    const { dana, begin } = await fixtures(harness([], undefined, { orgBytesLimit: async () => 8 }))
    expect((await begin(dana, { bytes: 0 })).statusCode).toBe(400)
    const large = await begin(dana, { bytes: ARTIFACT_MAX_BYTES + 1 })
    expect(large.statusCode).toBe(400)
    expect(large.json()).toMatchObject({ code: 'ARTIFACT_TOO_LARGE', details: { limit: ARTIFACT_MAX_BYTES } })
    expect((await begin(dana)).statusCode).toBe(201)
    const full = await begin(dana)
    expect([full.statusCode, full.json().code]).toEqual([409, 'ARTIFACT_ORG_LIMIT'])
    expect(await prisma.artifact.count()).toBe(1)
  })

  it('continues one upload for a repeated key, and never another person’s or another file’s', async () => {
    const { dana, erin, begin, put, complete } = await fixtures()
    const idempotencyKey = `key-${randomUUID()}`
    const first = (await begin(dana, { idempotencyKey })).json()
    const again = (await begin(dana, { idempotencyKey })).json()
    const restricted = { tier: 'restricted', role: 'viewer', listed: false, inherited: false }
    expect(again).toMatchObject({ state: 'pending', artifactId: first.artifactId, generalAccess: restricted })
    const other = await begin(dana, { idempotencyKey, sha256: hex('other') })
    expect([other.statusCode, other.json().code]).toEqual([409, 'ARTIFACT_IDEMPOTENCY_CONFLICT'])
    expect((await begin(erin, { idempotencyKey })).json().artifactId).not.toBe(first.artifactId)
    put(again.upload)
    await complete(dana, first.artifactId)
    const ready = await begin(dana, { idempotencyKey })
    expect([ready.statusCode, ready.json()]).toEqual([
      200,
      { state: 'ready', artifactId: first.artifactId, generalAccess: restricted }
    ])
    expect(await prisma.artifact.count()).toBe(2)
  })

  it('never continues a pending upload in another place than the one asked for', async () => {
    const { dana, begin, folderOf } = await fixtures()
    const idempotencyKey = `key-${randomUUID()}`
    const folderId = await folderOf(dana, 'Team')
    expect((await begin(dana, { idempotencyKey, folderId })).statusCode).toBe(201)
    const moved = await begin(dana, { idempotencyKey, folderId: null })
    expect([moved.statusCode, moved.json().code]).toEqual([409, 'ARTIFACT_IDEMPOTENCY_CONFLICT'])
    expect((await begin(dana, { idempotencyKey, folderId })).statusCode).toBe(201)
  })

  it('removes an upload never completed, and its late completion finds nothing', async () => {
    const { h, dana, begin, put, complete } = await fixtures()
    const { artifactId, upload } = (await begin(dana)).json()
    put(upload)
    h.clock.now = T0 + DELAY + 1
    expect(await h.service.removeUnfinished()).toBe(1)
    expect(await prisma.artifact.count()).toBe(0)
    expect(h.objects.size).toBe(0)
    expect((await complete(dana, artifactId)).statusCode).toBe(404)
  })
})

describe('an uploaded file and agents', () => {
  it('is updated by an agent its owner starts, and forked by a viewer who picks an agent', async () => {
    const { h, dana, erin, call, upload, listed } = await fixtures()
    const file = await upload(dana, { fileName: 'page.html', mediaType: 'text/html' })
    await call(dana, 'PUT', `/artifacts/${file.id}/general-access`, { tier: 'organization', role: 'viewer' })
    const agentId = await seedAgent(prisma, randomUUID(), { daemonId: await seedDaemon(prisma, randomUUID()) })
    expect((await call(erin, 'GET', `/artifacts/${file.id}`)).json().edit).toEqual({
      action: 'fork',
      reason: 'no-agent',
      agentId: null,
      session: null
    })
    const fork = (body: object) =>
      call(erin, 'POST', `/artifacts/${file.id}/forks`, {
        revision: 1,
        idempotencyKey: `fork-${randomUUID()}`,
        ...body
      })
    const bare = await fork({})
    expect(bare.json()).toMatchObject({ code: 'ARTIFACT_FORK_AGENT_REQUIRED', details: { reason: 'no-agent' } })
    const forked = await fork({ agentId })
    expect(forked.statusCode).toBe(201)
    expect((await call(erin, 'GET', `/artifacts/${forked.json().id}`)).json()).toMatchObject({
      owner: { userId: erin },
      sharing: { generalAccess: { tier: 'restricted' } }
    })

    const sessionId = await newSession(agentId, { visibility: 'private', ownerIdentity: `user:${dana}` })
    const agent = (await prisma.agent.findUniqueOrThrow({ where: { id: agentId } })) as unknown as Parameters<
      typeof h.service.begin
    >[1]
    const begun = await h.service.begin(DEFAULT_ORG_ID, agent, {
      agentId,
      sessionId,
      artifactId: file.id,
      baseRevision: 1,
      manifest: manifestOf(['page.html', '<p>v2</p>']),
      idempotencyKey: `key-${randomUUID()}`,
      network: 'cluster',
      initiator: { kind: 'console', userId: dana }
    })
    h.upload(begun)
    await h.service.complete(DEFAULT_ORG_ID, { agentId, artifactId: file.id, revision: 2 })
    const updated = (await call(dana, 'GET', `/artifacts/${file.id}`)).json()
    expect(updated).toMatchObject({ latestRevision: 2, owner: { userId: dana } })
    expect(updated.revisions.map((r: { producedBy: { agentId: string | null } }) => r.producedBy.agentId)).toEqual(
      expect.arrayContaining([null, agentId])
    )
    expect(await listed(dana, `place=mine&agentId=${agentId}`)).toEqual([file.id])
  })
})
