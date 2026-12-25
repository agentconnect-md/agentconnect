// Folder interfaces (artifacts.md §6.1 rules 8 to 12, §15, D40): create, inherit, move at both ends, delete and list, against real Postgres.
import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import { prisma } from '../setup.db.js'
import { buildHttpApp, type HttpApp } from '../fakes/build-http.js'
import { agentAndSession, harness, makeUser, publish } from '../fixtures/artifacts.js'
import { DEFAULT_ORG_ID, DEFAULT_OWNER_ID } from '../../prisma/seed.js'

const ORG = `/api/v1/orgs/${DEFAULT_ORG_ID}`

const opened: HttpApp[] = []
afterEach(async () => {
  await Promise.all(opened.splice(0).map((a) => a.close()))
})

type Service = ReturnType<typeof harness>['service']

const member = () => makeUser(`folders-${randomUUID()}`, 'collaborator')

/** Dana, Erin, Vic and Olga, members; each acts through `as(userId)`. */
async function fixtures() {
  const h = harness()
  const [dana, erin, vic, olga] = await Promise.all([member(), member(), member(), member()])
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
  const call = (userId: string, method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: object) =>
    as(userId).inject({ method, url: `${ORG}${url}`, ...(payload ? { payload } : {}) })
  /** A Restricted artifact `userId` owns at their top level. */
  const artifactOf = async (userId: string) => {
    const { agent, sessionId } = await agentAndSession({ visibility: 'private', ownerIdentity: `user:${userId}` })
    return (await publish(h, agent, sessionId)).artifactId
  }
  const folderOf = async (userId: string, name: string, parentId?: string) => {
    const res = await call(userId, 'POST', '/artifact-folders', { name, ...(parentId ? { parentId } : {}) })
    expect(res.statusCode).toBe(201)
    return res.json().id as string
  }
  const share = (userId: string, path: string, identity: string, role: 'viewer' | 'editor') =>
    call(userId, 'PUT', `${path}/access`, { principal: { kind: 'identity', identity: `user:${identity}` }, role })
  const moveArtifact = (userId: string, artifactId: string, folderId: string | null, dryRun = false) =>
    call(userId, 'POST', `/artifacts/${artifactId}/move`, { folderId, dryRun })
  const moveFolder = (userId: string, folderId: string, parentId: string | null, dryRun = false) =>
    call(userId, 'POST', `/artifact-folders/${folderId}/move`, { parentId, dryRun })
  const role = async (userId: string, artifactId: string) => {
    const res = await call(userId, 'GET', `/artifacts/${artifactId}`)
    return res.statusCode === 200 ? (res.json().role as string) : res.statusCode
  }
  return { h, dana, erin, vic, olga, as, call, artifactOf, folderOf, share, moveArtifact, moveFolder, role }
}

const folderIdOf = async (artifactId: string) =>
  (await prisma.artifact.findUniqueOrThrow({ where: { id: artifactId } })).folderId

describe('one effective General access with owner overrides', () => {
  it('inherits through ancestors, permits a Private override, and preserves named grants and owner-only sharing', async () => {
    const { dana, erin, vic, call, folderOf, artifactOf, share, moveArtifact, role } = await fixtures()
    const top = await folderOf(dana, 'Team')
    const nested = await folderOf(dana, 'Drafts', top)
    const id = await artifactOf(dana)
    const tier = (path: string, value: string, role = 'viewer') =>
      call(dana, 'PUT', `${path}/general-access`, { tier: value, role })
    await tier(`/artifact-folders/${top}`, 'organization')
    await moveArtifact(dana, id, nested)
    const read = () => call(dana, 'GET', `/artifacts/${id}`)
    expect((await read()).json().sharing.generalAccess).toMatchObject({
      tier: 'organization',
      role: 'viewer',
      inherited: true,
      sourceFolderId: top
    })
    expect(await role(erin, id)).toBe('viewer')
    expect(JSON.stringify((await call(erin, 'GET', '/artifacts?place=shared')).json())).not.toContain(id)
    await tier(`/artifact-folders/${top}`, 'organization', 'editor')
    expect(await role(erin, id)).toBe('editor')
    await share(dana, `/artifacts/${id}`, vic, 'editor')
    expect((await call(vic, 'PUT', `/artifacts/${id}/general-access`, { tier: 'restricted' })).statusCode).toBe(403)
    await tier(`/artifacts/${id}`, 'restricted')
    expect((await read()).json()).toMatchObject({
      viewerIsOwner: true,
      permissions: { share: true },
      sharing: { generalAccess: { tier: 'restricted', inherited: false, sourceFolderId: null } }
    })
    expect(await role(erin, id)).toBe(404)
    expect(await role(vic, id)).toBe('editor')
    await tier(`/artifact-folders/${top}`, 'organization')
    expect(await role(erin, id)).toBe(404)
    await tier(`/artifacts/${id}`, 'organization')
    await tier(`/artifact-folders/${top}`, 'organization', 'editor')
    expect(await role(erin, id)).toBe('viewer')
    expect(await role(vic, id)).toBe('editor')
    const list = await call(erin, 'GET', '/artifacts')
    expect(list.statusCode).toBe(200)
    expect(JSON.stringify(list.json())).toContain(id)
  })

  it('clears an override only on a real move, inherits the destination, and becomes Private at root', async () => {
    const { dana, erin, vic, call, folderOf, artifactOf, share, moveArtifact, role } = await fixtures()
    const a = await folderOf(dana, 'A')
    const b = await folderOf(dana, 'B')
    await call(dana, 'PUT', `/artifact-folders/${a}/general-access`, { tier: 'organization', role: 'editor' })
    const id = await artifactOf(dana)
    await share(dana, `/artifacts/${id}`, vic, 'viewer')
    await moveArtifact(dana, id, a)
    await call(dana, 'PUT', `/artifacts/${id}/general-access`, { tier: 'organization', role: 'viewer' })
    const same = await moveArtifact(dana, id, a)
    expect(same.json()).toMatchObject({
      losesAccess: [],
      artifact: { sharing: { generalAccess: { role: 'viewer', inherited: false } } }
    })
    await moveArtifact(dana, id, b)
    expect(await role(erin, id)).toBe(404)
    expect(await role(vic, id)).toBe('viewer')
    expect((await call(dana, 'GET', `/artifacts/${id}`)).json().sharing.generalAccess).toMatchObject({
      tier: 'restricted',
      inherited: true
    })
    await call(dana, 'PUT', `/artifact-folders/${b}/general-access`, { tier: 'organization' })
    expect(await role(erin, id)).toBe('viewer')
    await moveArtifact(dana, id, null)
    expect(await role(erin, id)).toBe(404)
    expect(await role(vic, id)).toBe('viewer')
    const atRoot = (await call(dana, 'GET', `/artifacts/${id}`)).json()
    expect(atRoot).toMatchObject({
      folder: null,
      viewerIsOwner: true,
      sharing: { generalAccess: { tier: 'restricted', sourceFolderId: null } }
    })
    await moveArtifact(dana, id, a)
    expect(await role(erin, id)).toBe('editor')
  })

  it('keeps an explicit same-value choice and resets a moved folder without resetting its descendants overrides', async () => {
    const { dana, erin, call, folderOf, artifactOf, moveArtifact, moveFolder, role } = await fixtures()
    const a = await folderOf(dana, 'A')
    const b = await folderOf(dana, 'B')
    await call(dana, 'PUT', `/artifact-folders/${a}/general-access`, { tier: 'organization' })
    const nested = await folderOf(dana, 'Nested', a)
    const inherited = await artifactOf(dana)
    const overridden = await artifactOf(dana)
    await moveArtifact(dana, inherited, nested)
    await moveArtifact(dana, overridden, nested)
    await call(dana, 'PUT', `/artifacts/${overridden}/general-access`, { tier: 'organization', role: 'viewer' })
    await call(dana, 'PUT', `/artifact-folders/${a}/general-access`, { tier: 'restricted' })
    expect(await role(erin, inherited)).toBe(404)
    expect(await role(erin, overridden)).toBe('viewer')
    await call(dana, 'PUT', `/artifact-folders/${nested}/general-access`, { tier: 'organization', role: 'editor' })
    await moveFolder(dana, nested, a)
    expect((await call(dana, 'GET', `/artifact-folders/${nested}`)).json().sharing.generalAccess.inherited).toBe(false)
    expect(await role(erin, inherited)).toBe('editor')
    await moveFolder(dana, nested, b)
    expect(await role(erin, inherited)).toBe(404)
    expect(await role(erin, overridden)).toBe('viewer')
    expect((await call(dana, 'GET', `/artifact-folders/${nested}`)).json().sharing.generalAccess).toMatchObject({
      tier: 'restricted',
      inherited: true
    })
  })
})

describe('folders: creating and what a folder gives (rules 8 to 10)', () => {
  it('lets any member create at their top level, and only editors create in a folder; the creator owns it', async () => {
    const { dana, erin, vic, olga, call, folderOf, share } = await fixtures()
    const top = await folderOf(dana, 'Launch')
    expect((await share(dana, `/artifact-folders/${top}`, erin, 'editor')).statusCode).toBe(200)
    expect((await share(dana, `/artifact-folders/${top}`, vic, 'viewer')).statusCode).toBe(200)
    // Erin edits it, so creates in it and owns what she creates; Dana, the folder's owner, edits it (rule 10).
    const inside = await call(erin, 'POST', '/artifact-folders', { name: 'Drafts', parentId: top })
    expect(inside.statusCode).toBe(201)
    expect(inside.json()).toMatchObject({ role: 'owner', path: [{ id: top, name: 'Launch' }] })
    const asDana = (await call(dana, 'GET', `/artifact-folders/${inside.json().id}`)).json()
    expect(asDana).toMatchObject({ role: 'editor', permissions: { addTo: true, delete: false } })
    // Once Erin cannot view the folder above, her answer names none, but still says hers is inside one.
    const drafts = `/artifact-folders/${inside.json().id}`
    expect((await call(erin, 'GET', `/artifact-folders/${top}`)).json()).toMatchObject({ path: [], nested: false })
    const key = encodeURIComponent(`identity:user:${erin}`)
    const removed = await call(dana, 'DELETE', `/artifact-folders/${top}/access?key=${key}`)
    expect(removed.statusCode).toBe(200)
    expect((await call(erin, 'GET', drafts)).json()).toMatchObject({ role: 'owner', path: [], nested: true })
    expect((await call(dana, 'GET', drafts)).statusCode).toBe(200)
    // Vic only views it; Olga does not see it at all.
    expect((await call(vic, 'POST', '/artifact-folders', { name: 'x', parentId: top })).json()).toMatchObject({
      code: 'ARTIFACT_FOLDER_ADD_FORBIDDEN'
    })
    expect((await call(olga, 'POST', '/artifact-folders', { name: 'x', parentId: top })).statusCode).toBe(404)
    expect((await call(olga, 'GET', `/artifact-folders/${top}`)).statusCode).toBe(404)
    // A folder made in the console belongs to no conversation (§15).
    const tier = (body: object) => call(dana, 'PUT', `/artifact-folders/${top}/general-access`, body)
    expect((await tier({ tier: 'conversation' })).json()).toMatchObject({ code: 'ARTIFACT_NO_CONVERSATION' })
  })

  it('gives what is in a folder, and in the folders in it, the folder’s grants, and lets an item give more', async () => {
    const { dana, erin, vic, olga, call, artifactOf, folderOf, share, moveArtifact, role } = await fixtures()
    const top = await folderOf(dana, 'Launch')
    const nested = await folderOf(dana, 'Week 1', top)
    const vics = await artifactOf(vic)
    // Vic puts his artifact in a folder he edits; nobody else could open it before.
    expect((await share(dana, `/artifact-folders/${nested}`, vic, 'editor')).statusCode).toBe(200)
    expect((await moveArtifact(vic, vics, nested)).statusCode).toBe(200)
    expect(await role(erin, vics)).toBe(404)
    expect((await share(dana, `/artifact-folders/${top}`, erin, 'viewer')).statusCode).toBe(200)
    // Erin views it through the folder above its folder, live; Dana owns the folder, so edits what Vic created in it.
    expect(await role(erin, vics)).toBe('viewer')
    expect(await role(dana, vics)).toBe('editor')
    expect(await role(vic, vics)).toBe('owner')
    // A lower role on the item itself does not lower what the folder gives (rule 9).
    expect((await share(dana, `/artifact-folders/${top}`, erin, 'editor')).statusCode).toBe(200)
    expect((await share(vic, `/artifacts/${vics}`, erin, 'viewer')).statusCode).toBe(200)
    expect(await role(erin, vics)).toBe('editor')
    // The item can give more than its folders: the whole organization.
    expect(await role(olga, vics)).toBe(404)
    const general = await call(vic, 'PUT', `/artifacts/${vics}/general-access`, { tier: 'organization' })
    expect(general.statusCode).toBe(200)
    expect(await role(olga, vics)).toBe('viewer')
    // Olga sees the artifact but not its folder: no name and no breadcrumbs (§15).
    const asOlga = (await call(olga, 'GET', `/artifacts/${vics}`)).json()
    expect(asOlga.folder).toBeNull()
    expect((await call(erin, 'GET', `/artifacts/${vics}`)).json().folder).toEqual({ id: nested, name: 'Week 1' })
    // Removing the folder's entry takes away what it gave, leaving what the item gives itself.
    const key = encodeURIComponent(`identity:user:${erin}`)
    expect((await call(dana, 'DELETE', `/artifact-folders/${top}/access?key=${key}`)).statusCode).toBe(200)
    expect(await role(erin, vics)).toBe('viewer')
  })

  it('renames for editors, transfers only the folder, and never lets editors share (D42)', async () => {
    const { dana, erin, vic, call, artifactOf, folderOf, share, moveArtifact } = await fixtures()
    const top = await folderOf(dana, 'Launch')
    expect((await share(dana, `/artifact-folders/${top}`, erin, 'editor')).statusCode).toBe(200)
    expect((await share(dana, `/artifact-folders/${top}`, vic, 'viewer')).statusCode).toBe(200)
    expect((await call(erin, 'PATCH', `/artifact-folders/${top}`, { name: 'Launch plan' })).json().name).toBe(
      'Launch plan'
    )
    expect((await call(vic, 'PATCH', `/artifact-folders/${top}`, { name: 'x' })).json()).toMatchObject({
      code: 'ARTIFACT_FOLDER_UPDATE_FORBIDDEN'
    })
    expect((await share(erin, `/artifact-folders/${top}`, erin, 'viewer')).json()).toMatchObject({
      code: 'ARTIFACT_SHARE_FORBIDDEN'
    })
    const switchOn = await call(dana, 'PUT', `/artifact-folders/${top}/editors-can-share`, { enabled: true })
    expect(switchOn.json()).toMatchObject({ statusCode: 409, code: 'ARTIFACT_EDITORS_CANNOT_SHARE' })
    expect(
      (await call(erin, 'PUT', `/artifact-folders/${top}/general-access`, { tier: 'organization' })).json()
    ).toMatchObject({ code: 'ARTIFACT_SHARE_FORBIDDEN' })
    const danas = await artifactOf(dana)
    expect((await moveArtifact(dana, danas, top)).statusCode).toBe(200)
    const transfer = await call(dana, 'POST', `/artifact-folders/${top}/transfer`, { userId: erin })
    expect(transfer.statusCode).toBe(200)
    expect(transfer.json()).toMatchObject({ role: 'editor', owner: { userId: erin } })
    // What is in it keeps its own owner (§15).
    expect((await prisma.artifact.findUniqueOrThrow({ where: { id: danas } })).ownerIdentity).toBe(`user:${dana}`)
  })
})

describe('folders: moves need rights at both ends (rule 11)', () => {
  it('moves when the caller may move the item and edit the destination, and says which end refused', async () => {
    const { dana, erin, vic, call, artifactOf, folderOf, share, moveArtifact } = await fixtures()
    const danasFolder = await folderOf(dana, 'Launch')
    const erinsFolder = await folderOf(erin, 'Mine')
    const vics = await artifactOf(vic)
    expect((await share(dana, `/artifact-folders/${danasFolder}`, vic, 'viewer')).statusCode).toBe(200)
    // Vic may move his own artifact but only views Dana's folder; Erin cannot see his artifact.
    expect((await moveArtifact(vic, vics, danasFolder)).json()).toMatchObject({
      code: 'ARTIFACT_MOVE_FORBIDDEN',
      details: { reason: 'destination' }
    })
    expect((await moveArtifact(erin, vics, erinsFolder)).statusCode).toBe(404)
    expect((await moveArtifact(vic, vics, erinsFolder)).statusCode).toBe(404)
    expect(await folderIdOf(vics)).toBeNull()
    // Once Vic edits it, the move goes through.
    expect((await share(dana, `/artifact-folders/${danasFolder}`, vic, 'editor')).statusCode).toBe(200)
    const moved = await moveArtifact(vic, vics, danasFolder)
    expect(moved.statusCode).toBe(200)
    expect(moved.json()).toMatchObject({ dryRun: false, artifact: { folder: { id: danasFolder } } })
    expect(await folderIdOf(vics)).toBe(danasFolder)
    // Erin, an editor of the folder, may move Vic's artifact on into her own folder, or out to his top level (rule 12).
    expect((await share(dana, `/artifact-folders/${danasFolder}`, erin, 'editor')).statusCode).toBe(200)
    expect((await moveArtifact(erin, vics, erinsFolder)).statusCode).toBe(200)
    expect(await folderIdOf(vics)).toBe(erinsFolder)
    expect((await moveArtifact(erin, vics, null)).statusCode).toBe(200)
    expect(await folderIdOf(vics)).toBeNull()
    // The folder's editors and its owner move the item though they never share it (D42).
    expect((await moveArtifact(vic, vics, danasFolder)).statusCode).toBe(200)
    for (const userId of [erin, dana]) {
      expect((await call(userId, 'GET', `/artifacts/${vics}`)).json()).toMatchObject({
        role: 'editor',
        permissions: { move: true, share: false }
      })
      const shared = await call(userId, 'PUT', `/artifacts/${vics}/general-access`, { tier: 'organization' })
      expect(shared.json()).toMatchObject({ code: 'ARTIFACT_SHARE_FORBIDDEN' })
      expect((await moveArtifact(userId, vics, null)).statusCode).toBe(200)
      expect(await folderIdOf(vics)).toBeNull()
      expect((await moveArtifact(vic, vics, danasFolder)).statusCode).toBe(200)
    }
    expect(await folderIdOf(vics)).toBe(danasFolder)
    // A viewer of the item still cannot move it.
    expect((await moveArtifact(vic, vics, null)).statusCode).toBe(200)
    expect((await share(vic, `/artifacts/${vics}`, erin, 'viewer')).statusCode).toBe(200)
    expect((await moveArtifact(erin, vics, erinsFolder)).json()).toMatchObject({
      code: 'ARTIFACT_MOVE_FORBIDDEN',
      details: { reason: 'item' }
    })
  })

  it('answers who loses access, with a dry run that moves nothing, and takes away what the old folder gave', async () => {
    const { dana, erin, vic, olga, call, artifactOf, folderOf, share, moveArtifact, role } = await fixtures()
    const from = await folderOf(dana, 'From')
    const to = await folderOf(dana, 'To')
    expect((await share(dana, `/artifact-folders/${from}`, erin, 'editor')).statusCode).toBe(200)
    expect((await share(dana, `/artifact-folders/${from}`, vic, 'viewer')).statusCode).toBe(200)
    expect((await share(dana, `/artifact-folders/${to}`, vic, 'viewer')).statusCode).toBe(200)
    const general = await call(dana, 'PUT', `/artifact-folders/${from}/general-access`, { tier: 'organization' })
    expect(general.statusCode).toBe(200)
    const danas = await artifactOf(dana)
    expect((await moveArtifact(dana, danas, from)).statusCode).toBe(200)
    expect(await role(olga, danas)).toBe('viewer')
    const dry = await moveArtifact(dana, danas, to, true)
    expect(dry.statusCode).toBe(200)
    const lost = dry.json()
    expect(lost).toMatchObject({ dryRun: true, artifact: null })
    // Erin's entry and the organization tier go; Vic keeps a view through the destination; Dana owns the artifact.
    expect(
      lost.losesAccess.map(
        (grant: { source: string; principal: { identity?: string } | null; tier: string | null }) => [
          grant.source,
          grant.principal?.identity ?? grant.tier
        ]
      )
    ).toEqual([
      ['entry', `user:${erin}`],
      ['generalAccess', 'organization']
    ])
    expect(lost.losesAccess[0]).toMatchObject({ folder: { id: from, name: 'From' }, role: 'editor' })
    expect(await folderIdOf(danas)).toBe(from)
    expect((await moveArtifact(dana, danas, to)).json().losesAccess).toEqual(lost.losesAccess)
    expect(await role(erin, danas)).toBe(404)
    expect(await role(olga, danas)).toBe(404)
    expect(await role(vic, danas)).toBe('viewer')
  })

  it('moves a folder with what is in it, never into itself, and refuses notes', async () => {
    const { h, dana, erin, call, artifactOf, folderOf, share, moveFolder, role } = await fixtures()
    const outer = await folderOf(dana, 'Outer')
    const inner = await folderOf(dana, 'Inner', outer)
    const deepest = await folderOf(dana, 'Deepest', inner)
    const danas = await artifactOf(dana)
    expect((await call(dana, 'POST', `/artifacts/${danas}/move`, { folderId: deepest })).statusCode).toBe(200)
    for (const target of [inner, deepest, outer]) {
      const res = await moveFolder(dana, outer, target)
      expect(res.json()).toMatchObject({ code: 'ARTIFACT_FOLDER_CYCLE' })
    }
    // Shared, the new parent gives everything in the moved folder its grant; moved out again, it is gone.
    const shared = await folderOf(dana, 'Shared')
    expect((await share(dana, `/artifact-folders/${shared}`, erin, 'viewer')).statusCode).toBe(200)
    expect(await role(erin, danas)).toBe(404)
    const moved = await moveFolder(dana, inner, shared)
    expect(moved.statusCode).toBe(200)
    expect(moved.json().folder).toMatchObject({ path: [{ id: shared, name: 'Shared' }] })
    expect(await role(erin, danas)).toBe('viewer')
    const out = await moveFolder(dana, inner, null, true)
    expect(out.json().losesAccess).toMatchObject([{ source: 'entry', folder: { id: shared }, role: 'viewer' }])
    expect((await moveFolder(dana, inner, null)).statusCode).toBe(200)
    expect(await role(erin, danas)).toBe(404)
    const deepestRow = await call(dana, 'GET', `/artifact-folders/${deepest}`)
    expect(deepestRow.json().path).toEqual([{ id: inner, name: 'Inner' }])
    // Notes are never in folders.
    const { agent, sessionId } = await agentAndSession({ visibility: 'private', ownerIdentity: `user:${dana}` })
    const notes = (await publish(h, agent, sessionId)).artifactId
    await prisma.artifact.update({
      where: { id: notes },
      data: {
        notesAgentId: agent.id,
        notesIntegrationId: randomUUID(),
        notesConversationId: 'C-EXAMPLE',
        notesKind: 'group'
      }
    })
    const noteMove = await call(dana, 'POST', `/artifacts/${notes}/move`, { folderId: outer })
    expect(noteMove.json()).toMatchObject({ code: 'ARTIFACT_NOTES_NOT_MOVABLE' })
  })
})

describe('folders: deleting (rule 12, D40, §15)', () => {
  it('lets the owner or an organization owner delete only the folder, putting what was in it at its owners’ top level', async () => {
    const { dana, erin, vic, call, artifactOf, folderOf, share, moveArtifact, role } = await fixtures()
    const top = await folderOf(dana, 'Launch')
    expect((await share(dana, `/artifact-folders/${top}`, erin, 'editor')).statusCode).toBe(200)
    expect((await share(dana, `/artifact-folders/${top}`, vic, 'viewer')).statusCode).toBe(200)
    const erinsSub = await folderOf(erin, 'Erin’s', top)
    const below = await folderOf(erin, 'Below', erinsSub)
    const erins = await artifactOf(erin)
    expect((await moveArtifact(erin, erins, top)).statusCode).toBe(200)
    const deeper = await artifactOf(erin)
    expect((await moveArtifact(erin, deeper, below)).statusCode).toBe(200)
    // An editor and a viewer cannot delete it; an organization owner can, as moderation, even without viewing it.
    for (const userId of [erin, vic]) {
      const res = await call(userId, 'DELETE', `/artifact-folders/${top}`)
      expect(res.json()).toMatchObject({ code: 'ARTIFACT_FOLDER_DELETE_FORBIDDEN' })
    }
    expect((await call(DEFAULT_OWNER_ID, 'GET', `/artifact-folders/${top}`)).statusCode).toBe(404)
    expect((await call(DEFAULT_OWNER_ID, 'DELETE', `/artifact-folders/${top}`)).statusCode).toBe(204)
    expect(await prisma.artifactFolder.count({ where: { id: top } })).toBe(0)
    // Nothing in it was deleted: what was directly in it is at the top level, and deeper content stays where it was.
    expect(await folderIdOf(erins)).toBeNull()
    expect(await folderIdOf(deeper)).toBe(below)
    expect((await prisma.artifactFolder.findUniqueOrThrow({ where: { id: erinsSub } })).parentId).toBeNull()
    expect((await prisma.artifactFolder.findUniqueOrThrow({ where: { id: below } })).parentId).toBe(erinsSub)
    // What the deleted folder gave is gone with it: Vic viewed Erin's artifacts through it, and Dana edited them.
    expect(await role(vic, erins)).toBe(404)
    expect(await role(vic, deeper)).toBe(404)
    expect(await role(dana, deeper)).toBe(404)
    expect(await role(erin, deeper)).toBe('owner')
    expect((await call(erin, 'GET', `/artifact-folders/${below}`)).json().path).toEqual([
      { id: erinsSub, name: 'Erin’s' }
    ])
    // The owner deletes their own.
    const own = await folderOf(dana, 'Own')
    expect((await call(dana, 'DELETE', `/artifact-folders/${own}`)).statusCode).toBe(204)
  })
})

describe('folders: the Artifacts page’s places (§11.5, §15)', () => {
  it('shows My artifacts at the top level, a folder’s content, and Shared with me without what is in shared folders', async () => {
    const { dana, erin, olga, call, artifactOf, folderOf, share, moveArtifact } = await fixtures()
    const top = await folderOf(dana, 'Launch')
    const sub = await folderOf(dana, 'Week 1', top)
    const loose = await artifactOf(dana)
    const filed = await artifactOf(dana)
    expect((await moveArtifact(dana, filed, top)).statusCode).toBe(200)
    expect((await share(dana, `/artifact-folders/${top}`, erin, 'viewer')).statusCode).toBe(200)
    const artifacts = async (userId: string, query: string) =>
      ((await call(userId, 'GET', `/artifacts?${query}`)).json().artifacts as Array<{ id: string }>).map((a) => a.id)
    const folders = async (userId: string, query: string) =>
      ((await call(userId, 'GET', `/artifact-folders?${query}`)).json().folders as Array<{ id: string }>).map(
        (f) => f.id
      )
    // My artifacts at the top level: Dana's own top-level folder and artifact.
    expect(await artifacts(dana, 'place=mine&folderId=root')).toEqual([loose])
    expect(await folders(dana, 'place=mine&parentId=root')).toEqual([top])
    // All artifacts is the top level too: what is filed is found by opening its folder (D59).
    expect(await artifacts(dana, 'place=all')).toEqual([loose])
    expect(await folders(dana, 'place=all')).toEqual([top])
    // Without `folderId` the flat list is unchanged for older clients.
    expect((await artifacts(dana, 'place=mine')).sort()).toEqual([filed, loose].sort())
    // A folder's content, for anyone who can view the folder.
    for (const userId of [dana, erin]) {
      expect(await artifacts(userId, `folderId=${top}`)).toEqual([filed])
      expect(await folders(userId, `parentId=${top}`)).toEqual([sub])
    }
    expect((await call(olga, 'GET', `/artifacts?folderId=${top}`)).statusCode).toBe(404)
    expect((await call(olga, 'GET', `/artifact-folders?parentId=${top}`)).statusCode).toBe(404)
    // Shared with me holds the folder shared with Erin, not what is in it; Organization holds organization-tier folders (D43).
    expect(await folders(erin, 'place=shared')).toEqual([top])
    expect(await artifacts(erin, 'place=shared')).toEqual([])
    // Erin's own artifact joins it in All artifacts.
    const erins = await artifactOf(erin)
    expect(await folders(erin, 'place=all')).toEqual([top])
    expect(await artifacts(erin, 'place=all')).toEqual([erins])
    const listed = await call(dana, 'PUT', `/artifact-folders/${sub}/general-access`, {
      tier: 'organization',
      listed: false
    })
    expect(listed.statusCode).toBe(200)
    expect(listed.json().sharing.generalAccess).toMatchObject({ tier: 'organization', listed: true })
    expect(await folders(olga, 'place=org')).toEqual([sub])
    // A row stored unlisted before D43 is listed all the same.
    await prisma.artifactFolder.update({ where: { id: sub }, data: { listed: false } })
    expect(await folders(olga, 'place=org')).toEqual([sub])
    expect(await artifacts(olga, `folderId=${sub}`)).toEqual([])
  })

  it('pages folders by name', async () => {
    const { dana, call, folderOf } = await fixtures()
    for (const name of ['b', 'a', 'c']) await folderOf(dana, name)
    const first = (await call(dana, 'GET', '/artifact-folders?place=mine&limit=2')).json()
    expect(first.folders.map((f: { name: string }) => f.name)).toEqual(['a', 'b'])
    const next = await call(dana, 'GET', `/artifact-folders?place=mine&limit=2&cursor=${first.nextCursor}`)
    expect(next.json()).toMatchObject({ folders: [{ name: 'c' }], nextCursor: null })
  })
})
