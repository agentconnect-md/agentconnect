// The agent's share tool setting general access, and the access it reports on publish and list (artifacts.md §6.2, §7.2, §8.3), against real Postgres.
import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import type { AgentReadAccessOk, ArtifactGeneralAccess, ArtifactInitiator } from '@agentconnect.md/protocol'
import { prisma } from '../setup.db.js'
import { agentAndSession, channelSession, harness, makeUser, manifestOf, publish } from '../fixtures/artifacts.js'
import { ArtifactRefusal, type ArtifactServiceDeps } from '../../src/artifacts/service.js'
import { withEntry } from '../../src/authorization/artifact-roles.js'
import { PgArtifactRepo, PgUserRepo } from '../../src/persistence/index.js'
import { DEFAULT_ORG_ID } from '../../prisma/seed.js'

const INTEGRATION = randomUUID()
const console_ = (userId: string): ArtifactInitiator => ({ kind: 'console', userId })
const chat = (memberId: string): ArtifactInitiator => ({ kind: 'chat', integrationId: INTEGRATION, memberId })

const refusal = async (p: Promise<unknown>) => {
  const err = await p.catch((e: unknown) => e)
  expect(err).toBeInstanceOf(ArtifactRefusal)
  return err as ArtifactRefusal
}

async function world() {
  const dana = await makeUser(`share-dana-${randomUUID()}`, 'collaborator')
  const bob = await makeUser(`share-bob-${randomUUID()}`, 'collaborator')
  const extra: Partial<ArtifactServiceDeps> = {
    // Only `U-dana` is linked; anyone else is an unlinked chat sender.
    readAccess: async (req): Promise<AgentReadAccessOk> => {
      const memberId = 'memberId' in req.asker ? req.asker.memberId : ''
      return memberId === 'U-dana'
        ? { asker: 'linked', consoleUserId: dana, visibleSessionIds: [] }
        : { asker: 'unlinked', visibleSessionIds: [] }
    },
    chatIdentity: async (_agentId, _integrationId, memberId) => `slack:T-EXAMPLE:${memberId}`
  }
  return { h: harness([], undefined, extra), dana, bob }
}

const repo = new PgArtifactRepo(prisma)
const artifactRow = (id: string) => prisma.artifact.findUniqueOrThrow({ where: { id } })
const latestLinks = (artifactId: string) =>
  prisma.artifactShare.findMany({ where: { artifactId, revisionNumber: null }, orderBy: { createdAt: 'asc' } })
const displayName = async (userId: string) => {
  const member = await new PgUserRepo(prisma).activeMember(DEFAULT_ORG_ID, userId)
  return member?.displayName ?? member?.email
}

describe('general access from the agent (artifacts.md §7.2)', () => {
  it('uses the confirmed organization channel default for an unlinked sender without granting that sender member authority', async () => {
    const { h, dana, bob } = await world()
    const { agent } = await agentAndSession({ ownerIdentity: `user:${dana}` })
    const { sessionId } = await channelSession(agent.id)
    const initiator = chat('U-unlinked')
    const begin = await h.service.begin(DEFAULT_ORG_ID, agent, {
      agentId: agent.id,
      sessionId,
      initiator,
      organizationConversation: true,
      title: 'Unlinked sender report',
      manifest: manifestOf(['index.html', '<p>report</p>']),
      network: 'cluster',
      idempotencyKey: `unlinked-${randomUUID()}`
    })
    h.upload(begin)
    const result = await h.service.complete(DEFAULT_ORG_ID, {
      agentId: agent.id,
      artifactId: begin.artifactId,
      revision: begin.revision
    })
    expect(result.access).toMatchObject({
      owner: 'unlinked',
      generalAccess: { tier: 'organization', role: 'viewer', listed: true },
      public: false
    })
    expect(result.publicLink).toBeUndefined()
    expect((await artifactRow(result.artifactId)).ownerIdentity).toBe('slack:T-EXAMPLE:U-unlinked')
    expect(await latestLinks(result.artifactId)).toEqual([])
    const req = { agentId: agent.id, sessionId, artifactId: result.artifactId, network: 'cluster' as const }
    expect((await h.service.fetch(DEFAULT_ORG_ID, { ...req, initiator: console_(bob) })).downloads).toHaveLength(1)
    expect((await refusal(h.service.fetch(DEFAULT_ORG_ID, { ...req, initiator }))).reason).toBe('no-member-authority')
    const folder = await h.service.createFolder(DEFAULT_ORG_ID, {
      agentId: agent.id,
      sessionId,
      initiator,
      organizationConversation: true,
      name: 'Unlinked sender folder'
    })
    expect(folder.access).toMatchObject({
      owner: 'unlinked',
      generalAccess: { tier: 'organization', role: 'viewer' },
      public: false
    })
    expect(folder.publicLink).toBeUndefined()
    expect((await h.service.listFolders(DEFAULT_ORG_ID, { agentId: agent.id, sessionId, initiator })).folders).toEqual(
      []
    )
  })

  it('sets each tier as the share dialog does, turning the public latest link on and off with Anyone with the link', async () => {
    const { h, dana } = await world()
    const own = await agentAndSession({ visibility: 'private', ownerIdentity: `user:${dana}` })
    const created = await publish(h, own.agent, own.sessionId, { initiator: console_(dana) })
    // The publish result says who can open it: the owner alone, by name (§7.2).
    expect(created.access).toEqual({
      owner: 'member',
      ownerName: await displayName(dana),
      generalAccess: { tier: 'restricted', role: 'viewer', listed: false },
      entries: 0,
      public: false
    })
    const set = (generalAccess: ArtifactGeneralAccess, initiator: ArtifactInitiator = console_(dana)) =>
      h.service.setGeneralAccess(DEFAULT_ORG_ID, {
        agentId: own.agent.id,
        sessionId: own.sessionId,
        artifactId: created.artifactId,
        generalAccess,
        initiator
      })

    const org = await set({ tier: 'organization', role: 'editor', listed: true })
    expect(org).toMatchObject({
      artifactId: created.artifactId,
      title: 'Weekly report',
      access: { generalAccess: { tier: 'organization', role: 'editor', listed: true }, public: false },
      linkPath: expect.stringMatching(new RegExp(`/artifacts/${created.artifactId}$`)),
      link: expect.stringMatching(/^https:\/\/console\.example\.test\//)
    })
    expect(org).not.toHaveProperty('publicLink')
    expect(await artifactRow(created.artifactId)).toMatchObject({
      generalAccess: 'organization',
      generalAccessRole: 'editor',
      listed: true
    })
    expect(await latestLinks(created.artifactId)).toEqual([])

    // Anyone with the link turns the `latest` link on as public; it is the address to give (§8.3).
    const open = await set({ tier: 'link', role: 'viewer', listed: true })
    expect(open.access).toMatchObject({ generalAccess: { tier: 'link', role: 'viewer', listed: false }, public: true })
    expect(open.publicLink).toMatchObject({
      turnedOn: true,
      linkPath: expect.stringMatching(/^\/share\//),
      link: expect.stringMatching(/^https:\/\/console\.example\.test\/share\//)
    })
    const [latest] = await latestLinks(created.artifactId)
    expect(latest).toMatchObject({ id: open.publicLink!.shareId, kind: 'latest', audience: 'public', revokedAt: null })
    expect(await artifactRow(created.artifactId)).toMatchObject({ generalAccess: 'link', listed: false })
    // Choosing it again keeps the live link as it is.
    expect((await set({ tier: 'link', role: 'viewer', listed: false })).publicLink).toMatchObject({
      shareId: latest!.id,
      turnedOn: false
    })
    // The next publish says it is public, and that the latest link shows the new revision.
    const next = await publish(h, own.agent, own.sessionId, {
      artifactId: created.artifactId,
      initiator: console_(dana)
    })
    expect(next.access).toMatchObject({ public: true, generalAccess: { tier: 'link' } })
    expect(next.links).toEqual([expect.objectContaining({ shareId: latest!.id, kind: 'latest', audience: 'public' })])

    // Leaving the tier turns the link off; coming back brings the same address.
    const closed = await set({ tier: 'restricted', role: 'editor', listed: true })
    expect(closed.access).toMatchObject({ generalAccess: { tier: 'restricted', role: 'viewer', listed: false } })
    expect(closed).not.toHaveProperty('publicLink')
    expect((await latestLinks(created.artifactId))[0]!.revokedAt).not.toBeNull()
    const again = await set({ tier: 'link', role: 'editor', listed: false })
    expect(again.publicLink).toMatchObject({ shareId: latest!.id, turnedOn: true, linkPath: open.publicLink!.linkPath })
    expect(await artifactRow(created.artifactId)).toMatchObject({ generalAccess: 'link', generalAccessRole: 'editor' })
    expect(await latestLinks(created.artifactId)).toHaveLength(1)
  })

  it('refuses an editor and a viewer, since only the owner shares (D42), an unlinked sender and a conversation it lacks', async () => {
    const { h, dana, bob } = await world()
    const own = await agentAndSession({ visibility: 'private', ownerIdentity: `user:${dana}` })
    const created = await publish(h, own.agent, own.sessionId, { initiator: console_(dana) })
    const asBob = (generalAccess: ArtifactGeneralAccess) =>
      h.service.setGeneralAccess(DEFAULT_ORG_ID, {
        agentId: own.agent.id,
        sessionId: own.sessionId,
        artifactId: created.artifactId,
        generalAccess,
        initiator: console_(bob)
      })
    const orgViewer = { tier: 'organization', role: 'viewer', listed: false } as const

    // Restricted: Bob cannot view it, so it does not exist for him.
    expect((await refusal(asBob(orgViewer))).reason).toBe('not-found')
    const role = (r: 'viewer' | 'editor') =>
      repo.changeSharing(DEFAULT_ORG_ID, created.artifactId, (state) => ({
        ...state,
        entries: withEntry(state.entries, { principal: { kind: 'identity', identity: `user:${bob}` }, role: r })
      }))
    await role('viewer')
    expect((await refusal(asBob(orgViewer))).reason).toBe('share-forbidden')
    await role('editor')
    const asEditor = await refusal(asBob(orgViewer))
    expect([asEditor.reason, asEditor.message]).toEqual([
      'share-forbidden',
      'the person who started this turn may not share this artifact: only its owner shares it'
    ])
    // A row stored with editors sharing before D42 changes nothing.
    await repo.changeSharing(DEFAULT_ORG_ID, created.artifactId, (state) => ({ ...state, editorsCanShare: true }))
    expect((await refusal(asBob({ tier: 'link', role: 'viewer', listed: false }))).reason).toBe('share-forbidden')
    expect(await artifactRow(created.artifactId)).toMatchObject({ generalAccess: 'restricted' })
    expect(await latestLinks(created.artifactId)).toEqual([])

    // An unlinked sender reaches nothing that exists, and is told why (§7.2).
    const unlinked = await refusal(
      h.service.setGeneralAccess(DEFAULT_ORG_ID, {
        agentId: own.agent.id,
        sessionId: own.sessionId,
        artifactId: created.artifactId,
        generalAccess: orgViewer,
        initiator: chat('U-stranger')
      })
    )
    expect([unlinked.reason, unlinked.details]).toEqual(['no-member-authority', { who: 'unlinked' }])

    // Anyone in the conversation needs the conversation it was created in (§6.2).
    const noConversation = await refusal(
      h.service.setGeneralAccess(DEFAULT_ORG_ID, {
        agentId: own.agent.id,
        sessionId: own.sessionId,
        artifactId: created.artifactId,
        generalAccess: { tier: 'conversation', role: 'editor', listed: false },
        initiator: console_(dana)
      })
    )
    expect([noConversation.reason, noConversation.code]).toEqual(['no-conversation', 'CONFLICT'])
  })

  it('makes a channel’s artifact editable by the conversation, and lists each person’s role and access', async () => {
    const { h, dana, bob } = await world()
    const { agent } = await agentAndSession()
    const { sessionId } = await channelSession(agent.id)
    const created = await publish(h, agent, sessionId, { initiator: chat('U-dana') })
    expect(created.access).toMatchObject({
      owner: 'member',
      generalAccess: { tier: 'conversation', role: 'viewer' },
      conversationProvider: 'slack',
      public: false
    })
    const changed = await h.service.setGeneralAccess(DEFAULT_ORG_ID, {
      agentId: agent.id,
      sessionId,
      artifactId: created.artifactId,
      generalAccess: { tier: 'conversation', role: 'editor', listed: false },
      initiator: chat('U-dana')
    })
    expect(changed.access.generalAccess).toEqual({ tier: 'conversation', role: 'editor', listed: false })

    // The list carries the role of the person the daemon names, not whether this agent published it.
    const owned = await h.service.list(DEFAULT_ORG_ID, { agentId: agent.id, sessionId, initiator: console_(dana) })
    expect(owned.artifacts.find((a) => a.artifactId === created.artifactId)).toMatchObject({
      role: 'owner',
      access: { generalAccess: { tier: 'conversation', role: 'editor' }, public: false }
    })
    await h.service.setGeneralAccess(DEFAULT_ORG_ID, {
      agentId: agent.id,
      sessionId,
      artifactId: created.artifactId,
      generalAccess: { tier: 'organization', role: 'viewer', listed: true },
      initiator: chat('U-dana')
    })
    const viewed = await h.service.list(DEFAULT_ORG_ID, { agentId: agent.id, sessionId, initiator: console_(bob) })
    expect(viewed.artifacts.find((a) => a.artifactId === created.artifactId)).toMatchObject({ role: 'viewer' })
    // A fetch names the person too: an unlinked sender gets nothing that exists.
    const fetched = await refusal(
      h.service.fetch(DEFAULT_ORG_ID, {
        agentId: agent.id,
        sessionId,
        artifactId: created.artifactId,
        network: 'cluster',
        initiator: chat('U-stranger')
      })
    )
    expect([fetched.reason, fetched.details]).toEqual(['no-member-authority', { who: 'unlinked' }])
  })
})
