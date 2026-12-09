// The agent and folders (artifacts.md §7.2, §15): publishing into a folder, creating and listing folders as the turn's person, against real Postgres.
import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import type { AgentReadAccessOk, ArtifactInitiator, ArtifactPublishBeginOk } from '@agentconnect.md/protocol'
import { prisma } from '../setup.db.js'
import { agentAndSession, channelSession, harness, makeUser, manifestOf } from '../fixtures/artifacts.js'
import { ArtifactRefusal, type ArtifactServiceDeps } from '../../src/artifacts/service.js'
import { artifactRoleOf } from '../../src/authorization/artifact-roles.js'
import { sharingOf } from '../../src/artifacts/sharing.js'
import { PgArtifactFolderRepo, PgArtifactRepo } from '../../src/persistence/index.js'
import { DEFAULT_ORG_ID } from '../../prisma/seed.js'

const INTEGRATION = randomUUID()
const console_ = (userId: string): ArtifactInitiator => ({ kind: 'console', userId })
const chat = (memberId: string): ArtifactInitiator => ({ kind: 'chat', integrationId: INTEGRATION, memberId })
const folders = new PgArtifactFolderRepo(prisma)
const artifacts = new PgArtifactRepo(prisma)

const refusal = async (p: Promise<unknown>) => {
  const err = await p.catch((e: unknown) => e)
  expect(err).toBeInstanceOf(ArtifactRefusal)
  return err as ArtifactRefusal
}

async function world() {
  const member = (name: string) => makeUser(`agent-folders-${name}-${randomUUID()}`, 'collaborator')
  const [dana, erin, vic] = await Promise.all([member('dana'), member('erin'), member('vic')])
  const extra: Partial<ArtifactServiceDeps> = {
    // Every chat sender is unlinked.
    readAccess: async (): Promise<AgentReadAccessOk> => ({ asker: 'unlinked', visibleSessionIds: [] }),
    chatIdentity: async (_agentId, _integrationId, memberId) => `slack:T-EXAMPLE:${memberId}`
  }
  const h = harness([], undefined, extra)
  const { agent, sessionId } = await agentAndSession({ visibility: 'private', ownerIdentity: `user:${dana}` })
  /** Dana's folder, with Erin an editor and Vic a viewer. */
  const shared = await folders.create({
    orgId: DEFAULT_ORG_ID,
    name: 'Launch',
    ownerIdentity: `user:${dana}`,
    parentId: null,
    externalProvider: null,
    externalScopeId: null,
    sharing: {
      generalAccess: 'restricted',
      generalAccessRole: 'viewer',
      listed: false,
      editorsCanShare: true,
      entries: [
        { principal: { kind: 'identity', identity: `user:${erin}` }, role: 'editor' },
        { principal: { kind: 'identity', identity: `user:${vic}` }, role: 'viewer' }
      ]
    }
  })
  if (typeof shared === 'string') throw new Error('folder not created')
  /** Begin, upload and complete a new artifact into `folderId` as `initiator`. */
  const publishInto = async (folderId: string, initiator: ArtifactInitiator, session = sessionId) => {
    const begun: ArtifactPublishBeginOk = await h.service.begin(DEFAULT_ORG_ID, agent, {
      agentId: agent.id,
      sessionId: session,
      title: 'Plan',
      manifest: manifestOf(['index.html', '<p>plan</p>']),
      idempotencyKey: `key-${randomUUID()}`,
      network: 'cluster',
      folderId,
      initiator
    })
    h.upload(begun)
    if (begun.state !== 'pending') throw new Error('expected a pending revision')
    const published = await h.service.complete(DEFAULT_ORG_ID, {
      agentId: agent.id,
      artifactId: begun.artifactId,
      revision: begun.revision
    })
    const row = await prisma.artifact.findUniqueOrThrow({ where: { id: begun.artifactId } })
    return { begun, published, row }
  }
  return { h, dana, erin, vic, agent, sessionId, shared, publishInto }
}

describe('publishing into a folder (§15)', () => {
  it('puts a new artifact in a folder the person edits; it is theirs and gets what the folder grants', async () => {
    const { dana, erin, vic, shared, publishInto } = await world()
    const { begun, published, row } = await publishInto(shared.id, console_(erin))
    expect(begun).toMatchObject({ folder: { placed: true, folderId: shared.id, name: 'Launch' } })
    expect(row).toMatchObject({ folderId: shared.id, ownerIdentity: `user:${erin}`, generalAccess: 'restricted' })
    expect(published.access).toMatchObject({ owner: 'member', public: false })
    // Vic views the folder, so views what is published into it; Dana owns the folder, so edits it (rule 10).
    const artifact = await artifacts.get(DEFAULT_ORG_ID, row.id)
    const roleOf = (userId: string) =>
      artifactRoleOf(sharingOf(artifact!), {
        orgId: DEFAULT_ORG_ID,
        principal: { userId, role: 'collaborator' },
        identitySet: new Set([`user:${userId}`])
      })
    expect([roleOf(vic), roleOf(dana), roleOf(erin)]).toEqual(['viewer', 'editor', 'owner'])
  })

  it('publishes at the top level, saying why, when the person can only view the folder or cannot see it', async () => {
    const { dana, vic, shared, publishInto } = await world()
    const viewer = await publishInto(shared.id, console_(vic))
    expect(viewer.begun).toMatchObject({ folder: { placed: false, folderId: shared.id, reason: 'cannot-add' } })
    expect(
      viewer.begun.state === 'pending' && viewer.begun.folder?.placed === false && viewer.begun.folder.message
    ).toMatch(/can only view the folder "Launch"/)
    expect(viewer.row).toMatchObject({ folderId: null, ownerIdentity: `user:${vic}` })
    const stranger = await makeUser(`agent-folders-olga-${randomUUID()}`, 'collaborator')
    const unseen = await publishInto(shared.id, console_(stranger))
    expect(unseen.begun).toMatchObject({ folder: { placed: false, reason: 'not-found' } })
    expect(unseen.row.folderId).toBeNull()
    const missing = await publishInto(randomUUID(), console_(dana))
    expect(missing.begun).toMatchObject({ folder: { placed: false, reason: 'not-found' } })
    // A chat account not yet linked creates, but reaches no existing folder.
    const unlinked = await publishInto(shared.id, chat('U-guest'))
    expect(unlinked.begun).toMatchObject({ folder: { placed: false, reason: 'no-member-authority' } })
    expect(unlinked.row).toMatchObject({ folderId: null, ownerIdentity: 'slack:T-EXAMPLE:U-guest' })
  })

  it('reports an artifact public through the folder it was published into', async () => {
    const { dana, shared, publishInto } = await world()
    await folders.changeSharing(DEFAULT_ORG_ID, shared.id, (state) => ({ ...state, generalAccess: 'link' }))
    const { published } = await publishInto(shared.id, console_(dana))
    expect(published.access).toMatchObject({ generalAccess: { tier: 'restricted' }, public: true })
  })
})

describe('creating and listing folders as the person (§15)', () => {
  it('gives a folder made in a channel Anyone in the conversation · Viewer, and one made elsewhere Restricted', async () => {
    const { h, dana, agent, sessionId } = await world()
    const { sessionId: channel, scopeId } = await channelSession(agent.id, { ownerIdentity: `user:${dana}` })
    const inChannel = await h.service.createFolder(DEFAULT_ORG_ID, {
      agentId: agent.id,
      sessionId: channel,
      name: 'Launch notes',
      initiator: console_(dana)
    })
    expect(inChannel).toMatchObject({
      name: 'Launch notes',
      role: 'owner',
      path: [],
      access: {
        owner: 'member',
        generalAccess: { tier: 'conversation', role: 'viewer', listed: false },
        conversationProvider: 'slack',
        public: false
      },
      linkPath: expect.stringMatching(new RegExp(`/artifacts\\?folder=${inChannel.folderId}$`)),
      link: expect.stringMatching(/^https:\/\/console\.example\.test\//)
    })
    expect(await prisma.artifactFolder.findUniqueOrThrow({ where: { id: inChannel.folderId } })).toMatchObject({
      ownerIdentity: `user:${dana}`,
      externalProvider: 'slack',
      externalScopeId: scopeId
    })
    const inPrivate = await h.service.createFolder(DEFAULT_ORG_ID, {
      agentId: agent.id,
      sessionId,
      name: 'Drafts',
      parentId: inChannel.folderId,
      initiator: console_(dana)
    })
    expect(inPrivate).toMatchObject({
      parentId: inChannel.folderId,
      path: ['Launch notes'],
      access: { generalAccess: { tier: 'restricted' } }
    })
    expect(await prisma.artifactFolder.findUniqueOrThrow({ where: { id: inPrivate.folderId } })).toMatchObject({
      externalProvider: null,
      externalScopeId: null
    })
  })

  it('creates in a folder only with edit on it, and refuses a turn with no person', async () => {
    const { h, erin, vic, agent, sessionId, shared } = await world()
    const create = (initiator: ArtifactInitiator, parentId?: string) =>
      h.service.createFolder(DEFAULT_ORG_ID, {
        agentId: agent.id,
        sessionId,
        name: 'Week 1',
        ...(parentId ? { parentId } : {}),
        initiator
      })
    expect(await create(console_(erin), shared.id)).toMatchObject({ role: 'owner', parentId: shared.id })
    expect((await refusal(create(console_(vic), shared.id))).reason).toBe('folder-add-forbidden')
    expect((await refusal(create(console_(randomUUID()), shared.id))).reason).toBe('no-member-authority')
    // An unlinked chat account owns a folder at its own top level, and reaches none that exists.
    const own = await create(chat('U-guest'))
    expect(own).toMatchObject({ role: 'owner', access: { owner: 'unlinked' } })
    expect((await refusal(create(chat('U-guest'), shared.id))).reason).toBe('no-member-authority')
  })

  it('lists the folders the person can view, at the top level or in one folder', async () => {
    const { h, dana, erin, vic, agent, sessionId, shared } = await world()
    const list = (initiator: ArtifactInitiator, parentId?: string | 'root') =>
      h.service.listFolders(DEFAULT_ORG_ID, {
        agentId: agent.id,
        sessionId,
        ...(parentId ? { parentId } : {}),
        initiator
      })
    const nested = await h.service.createFolder(DEFAULT_ORG_ID, {
      agentId: agent.id,
      sessionId,
      name: 'Week 1',
      parentId: shared.id,
      initiator: console_(erin)
    })
    const names = async (initiator: ArtifactInitiator, parentId?: string | 'root') =>
      (await list(initiator, parentId)).folders.map((f) => f.name)
    expect(await names(console_(vic))).toEqual(['Launch', 'Week 1'])
    expect(await names(console_(vic), 'root')).toEqual(['Launch'])
    expect(await names(console_(dana), shared.id)).toEqual(['Week 1'])
    const asVic = (await list(console_(vic), shared.id)).folders[0]
    expect(asVic).toMatchObject({ folderId: nested.folderId, role: 'viewer', path: ['Launch'] })
    const stranger = await makeUser(`agent-folders-olga-${randomUUID()}`, 'collaborator')
    expect(await names(console_(stranger))).toEqual([])
    expect((await refusal(list(console_(stranger), shared.id))).reason).toBe('not-found')
    expect(await names(chat('U-guest'))).toEqual([])
  })
})
