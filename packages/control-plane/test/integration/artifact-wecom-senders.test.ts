// A WeCom sender's reach on artifacts: the organization's general access and what they own (artifacts.md D62), against real Postgres.
import { randomUUID } from 'node:crypto'
import { beforeEach, describe, expect, it } from 'vitest'
import type { ArtifactGeneralAccess, ArtifactInitiator, ArtifactPublishBeginReq } from '@agentconnect.md/protocol'
import { prisma } from '../setup.db.js'
import { agentAndSession, harness, makeUser, manifestOf, publish } from '../fixtures/artifacts.js'
import { seedAgent, seedDaemon } from '../fixtures/seed.js'
import { ArtifactRefusal } from '../../src/artifacts/service.js'
import { withEntryRole } from '../../src/authorization/artifact-roles.js'
import { chatMemberIdentity, organizationSenderIdentity } from '../../src/orchestrator/readAccess.js'
import { PgArtifactFolderRepo, PgArtifactRepo, PgBotRepo, PgIntegrationRepo } from '../../src/persistence/index.js'
import { buildCpPlatformRegistry } from '../../src/platforms/registry.js'
import { createWeComCpProvider } from '../../src/platforms/wecom/provider.js'
import { createTelegramCpProvider } from '../../src/platforms/telegram/provider.js'
import { DEFAULT_ORG_ID } from '../../prisma/seed.js'

const BOT_ID = 'aibot-example'
const SENDER = 'wo-encrypted-member-1'
const OUTSIDER = 'wmExampleContact01'

const refusal = async (p: Promise<unknown>) => {
  const err = await p.catch((e: unknown) => e)
  expect(err).toBeInstanceOf(ArtifactRefusal)
  return err as ArtifactRefusal
}

async function install(agentId: string, platform: 'wecom' | 'telegram', externalAppId: string, orgId = DEFAULT_ORG_ID) {
  const botId = randomUUID()
  const integrationId = randomUUID()
  await prisma.bot.create({ data: { id: botId, orgId, platform, name: 'example-bot', externalAppId } })
  await prisma.integration.create({
    data: { id: integrationId, orgId, agentId, botId, platform, name: 'example-bot', status: 'active' }
  })
  return { botId, integrationId }
}

async function world() {
  const dana = await makeUser(`wecom-dana-${randomUUID()}`, 'collaborator')
  const lookups = {
    integration: new PgIntegrationRepo(prisma),
    bot: new PgBotRepo(prisma),
    platforms: buildCpPlatformRegistry([createWeComCpProvider(), createTelegramCpProvider({} as never)])
  }
  const h = harness([], undefined, {
    readAccess: async () => ({ asker: 'unlinked', visibleSessionIds: [] }),
    chatIdentity: (agentId, integrationId, memberId) => chatMemberIdentity(agentId, integrationId, memberId, lookups),
    organizationSender: (orgId, agentId, integrationId, memberId) =>
      organizationSenderIdentity(orgId, agentId, integrationId, memberId, lookups)
  })
  const { agent, sessionId } = await agentAndSession({ ownerIdentity: null })
  const wecom = await install(agent.id, 'wecom', BOT_ID)
  const from = (memberId: string, integrationId = wecom.integrationId): ArtifactInitiator => ({
    kind: 'chat',
    integrationId,
    memberId
  })
  const owner: ArtifactInitiator = { kind: 'console', userId: dana }
  /** One of Dana's artifacts with this general access. */
  const shared = async (access: ArtifactGeneralAccess, folderId?: string) => {
    const made = await publish(h, agent, sessionId, { initiator: owner, ...(folderId ? { folderId } : {}) })
    if (!folderId) await h.chooseAccess(made.artifactId, dana, access)
    return made.artifactId
  }
  const base = { agentId: agent.id, sessionId }
  const fetch = (artifactId: string, initiator: ArtifactInitiator) =>
    h.service.fetch(DEFAULT_ORG_ID, { ...base, artifactId, network: 'cluster', initiator })
  const update = (artifactId: string, initiator: ArtifactInitiator) =>
    publish(h, agent, sessionId, {
      artifactId,
      baseRevision: 1,
      initiator,
      title: null,
      manifest: manifestOf(['index.html', '<p>changed</p>'])
    })
  const begin = (initiator: ArtifactInitiator, extra: Partial<ArtifactPublishBeginReq> = {}) =>
    h.service.begin(DEFAULT_ORG_ID, agent, {
      ...base,
      title: 'From WeCom',
      manifest: manifestOf(['index.html', '<p>new</p>']),
      idempotencyKey: `key-${randomUUID()}`,
      network: 'cluster',
      initiator,
      ...extra
    })
  const list = async (initiator: ArtifactInitiator) =>
    (await h.service.list(DEFAULT_ORG_ID, { ...base, initiator })).artifacts
  const share = (
    artifactId: string,
    initiator: ArtifactInitiator,
    generalAccess: ArtifactGeneralAccess,
    approvedFrom?: ArtifactGeneralAccess
  ) =>
    h.service.setGeneralAccess(DEFAULT_ORG_ID, {
      ...base,
      artifactId,
      initiator,
      generalAccess,
      ...(approvedFrom ? { approvedFrom } : {})
    })
  /** Records the sender as the artifact's owner, as publishing through the bot does. */
  const own = (id: string) =>
    prisma.artifact.update({ where: { id }, data: { ownerIdentity: `wecom:${BOT_ID}:${SENDER}` } })
  return { h, dana, agent, base, wecom, from, owner, shared, fetch, update, begin, list, share, own }
}

const VIEWER: ArtifactGeneralAccess = { tier: 'organization', role: 'viewer', listed: true }
const EDITOR: ArtifactGeneralAccess = { tier: 'organization', role: 'editor', listed: true }
const RESTRICTED: ArtifactGeneralAccess = { tier: 'restricted', role: 'viewer', listed: false }

describe('a WeCom sender and artifacts (artifacts.md D62)', () => {
  let w: Awaited<ReturnType<typeof world>>
  beforeEach(async () => {
    w = await world()
  })

  it('reads an Organization · Viewer artifact and cannot revise it', async () => {
    const id = await w.shared(VIEWER)
    expect((await w.fetch(id, w.from(SENDER))).downloads).toHaveLength(1)
    expect(await w.list(w.from(SENDER))).toMatchObject([{ artifactId: id, role: 'viewer' }])
    const refused = await refusal(w.update(id, w.from(SENDER)))
    expect(refused).toMatchObject({ reason: 'cannot-change', details: { who: 'viewer', byGeneralAccess: true } })
  })

  it('reads and revises an Organization · Editor artifact, recorded under their WeCom id', async () => {
    const id = await w.shared(EDITOR)
    expect(await w.list(w.from(SENDER))).toMatchObject([{ artifactId: id, role: 'editor' }])
    expect((await w.update(id, w.from(SENDER))).revision).toBe(2)
    const revision = await prisma.artifactRevision.findFirstOrThrow({ where: { artifactId: id, number: 2 } })
    expect(revision.initiatedBy).toBe(`wecom:${BOT_ID}:${SENDER}`)
  })

  it('follows Anyone with the link as it follows the organization', async () => {
    const id = await w.shared({ tier: 'link', role: 'viewer', listed: false })
    expect((await w.fetch(id, w.from(SENDER))).revision).toBe(1)
    expect((await refusal(w.update(id, w.from(SENDER)))).reason).toBe('cannot-change')
  })

  it('finds a Restricted artifact absent, also when the list names them', async () => {
    const id = await w.shared(RESTRICTED)
    const identity = `wecom:${BOT_ID}:${SENDER}`
    const absent = async () => {
      expect((await refusal(w.fetch(id, w.from(SENDER)))).reason).toBe('not-found')
      expect((await refusal(w.update(id, w.from(SENDER)))).reason).toBe('not-found')
      expect(await w.list(w.from(SENDER))).toEqual([])
    }
    await absent()
    await new PgArtifactRepo(prisma).changeSharing(DEFAULT_ORG_ID, id, (state) => ({
      ...state,
      entries: withEntryRole(state.entries, { principal: { kind: 'identity', identity }, role: 'editor' })
    }))
    await absent()
  })

  it('lets the owner read, revise and share their own Restricted artifact', async () => {
    const id = await w.shared(RESTRICTED)
    await w.own(id)
    const me = w.from(SENDER)
    expect(await w.list(me)).toMatchObject([{ artifactId: id, role: 'owner' }])
    expect((await w.fetch(id, me)).revision).toBe(1)
    expect((await w.update(id, me)).revision).toBe(2)
    expect((await w.share(id, me, EDITOR, RESTRICTED)).access).toMatchObject({ generalAccess: EDITOR, public: false })
    expect((await w.fetch(id, w.from('another-sender'))).revision).toBe(2)
    expect((await w.share(id, me, RESTRICTED, EDITOR)).access.generalAccess.tier).toBe('restricted')
    expect((await refusal(w.fetch(id, w.from('another-sender')))).reason).toBe('not-found')
  })

  it('changes nothing until the owner approved exactly this change', async () => {
    const id = await w.shared(RESTRICTED)
    await w.own(id)
    const me = w.from(SENDER)
    const tier = async () => (await prisma.artifact.findUniqueOrThrow({ where: { id } })).generalAccess
    const title = (await prisma.artifact.findUniqueOrThrow({ where: { id } })).title
    const asked = await refusal(w.share(id, me, EDITOR))
    expect(asked).toMatchObject({ reason: 'needs-approval', details: { title, from: { tier: 'restricted' } } })
    // An approval given away from another general access does not cover this change.
    expect((await refusal(w.share(id, me, EDITOR, VIEWER))).reason).toBe('needs-approval')
    expect(await tier()).toBe('restricted')
    // Asking for what it already is changes nothing, so it needs no approval; a member never does.
    expect((await w.share(id, me, RESTRICTED)).access.generalAccess.tier).toBe('restricted')
    const members = await w.shared(RESTRICTED)
    expect((await w.share(members, w.owner, EDITOR)).access.generalAccess).toEqual(EDITOR)
    // What cannot be done is refused before anyone is asked.
    await prisma.artifact.update({ where: { id }, data: { externalProvider: null, externalScopeId: null } })
    const conversation = w.share(id, me, { tier: 'conversation', role: 'viewer', listed: false })
    expect((await refusal(conversation)).reason).toBe('no-conversation')
  })

  it('makes only one of two changes approved from the same general access', async () => {
    const id = await w.shared(RESTRICTED)
    await w.own(id)
    const me = w.from(SENDER)
    const both = await Promise.allSettled([w.share(id, me, VIEWER, RESTRICTED), w.share(id, me, EDITOR, RESTRICTED)])
    const lost = both.filter((r) => r.status === 'rejected')
    expect(lost).toHaveLength(1)
    expect(lost[0]).toMatchObject({ reason: { reason: 'needs-approval', details: { from: { tier: 'organization' } } } })
  })

  it('leaves share links to general access, for the owner too', async () => {
    const id = await w.shared(RESTRICTED)
    await w.own(id)
    const req = { ...w.base, artifactId: id, initiator: w.from(SENDER) }
    const on = w.h.service.share(DEFAULT_ORG_ID, { ...req, kind: 'latest', audience: 'org' })
    expect((await refusal(on)).reason).toBe('share-forbidden')
    const off = w.h.service.unshare(DEFAULT_ORG_ID, { ...req, shareId: randomUUID() })
    expect((await refusal(off)).reason).toBe('share-forbidden')
    expect((await prisma.artifact.findUniqueOrThrow({ where: { id } })).generalAccess).toBe('restricted')
  })

  it('owns what they had the agent make', async () => {
    const made = await publish(w.h, w.agent, w.base.sessionId, { initiator: w.from(SENDER) })
    expect((await w.update(made.artifactId, w.from(SENDER))).revision).toBe(2)
    expect((await refusal(w.share(made.artifactId, w.from(SENDER), EDITOR))).reason).toBe('needs-approval')
  })

  it('gives an owned artifact to neither another sender nor the same id under another bot', async () => {
    const id = await w.shared(RESTRICTED)
    await w.own(id)
    const second = await install(w.agent.id, 'wecom', 'aibot-second')
    for (const other of [w.from('another-sender'), w.from(SENDER, second.integrationId)]) {
      expect(await w.list(other)).toEqual([])
      expect((await refusal(w.fetch(id, other))).reason).toBe('not-found')
      expect((await refusal(w.update(id, other))).reason).toBe('not-found')
      const refused = await refusal(w.share(id, other, EDITOR, RESTRICTED))
      const absent = await refusal(w.share(randomUUID(), other, EDITOR))
      expect(refused).toMatchObject({ reason: 'share-forbidden', message: absent.message })
    }
    expect((await prisma.artifact.findUniqueOrThrow({ where: { id } })).generalAccess).toBe('restricted')
  })

  it('refuses the owner Anyone with the link without naming the Share dialog, and deleting', async () => {
    const id = await w.shared(RESTRICTED)
    await w.own(id)
    const req = { ...w.base, artifactId: id, initiator: w.from(SENDER) }
    const refused = await refusal(
      w.share(id, w.from(SENDER), { tier: 'link', role: 'viewer', listed: false }, RESTRICTED)
    )
    expect(refused.reason).toBe('public-needs-person')
    expect(refused.message).toMatch(/cannot be done from this conversation/)
    expect(refused.message).not.toMatch(/Share dialog/)
    expect((await refusal(w.h.service.delete(DEFAULT_ORG_ID, req))).reason).toBe('delete-forbidden')
    expect(await prisma.artifact.findUniqueOrThrow({ where: { id } })).toMatchObject({ generalAccess: 'restricted' })
  })

  it('gives the owner of a folder nothing on what is in it', async () => {
    const folder = await new PgArtifactFolderRepo(prisma).create({
      orgId: DEFAULT_ORG_ID,
      name: 'Theirs',
      ownerIdentity: `user:${w.dana}`,
      parentId: null,
      externalProvider: null,
      externalScopeId: null,
      sharing: {
        generalAccess: 'restricted',
        generalAccessRole: 'viewer',
        listed: false,
        editorsCanShare: false,
        entries: []
      }
    })
    if (typeof folder === 'string') throw new Error(folder)
    const id = await w.shared(RESTRICTED, folder.id)
    await prisma.artifactFolder.update({
      where: { id: folder.id },
      data: { ownerIdentity: `wecom:${BOT_ID}:${SENDER}` }
    })
    expect((await refusal(w.fetch(id, w.from(SENDER)))).reason).toBe('not-found')
  })

  it("opens a meeting's unlisted notes by id, lists them nowhere and never revises them", async () => {
    const id = await w.shared(EDITOR)
    const notes = { notesKind: 'meeting', notesAgentId: w.agent.id, notesConversationId: randomUUID() }
    await prisma.artifact.update({ where: { id }, data: notes })
    expect((await w.fetch(id, w.from(SENDER))).revision).toBe(1)
    expect(await w.list(w.from(SENDER))).toEqual([])
    expect((await refusal(w.update(id, w.from(SENDER)))).reason).toBe('not-producer')
  })

  it('takes the general access an artifact inherits from its folder', async () => {
    const folder = await new PgArtifactFolderRepo(prisma).create({
      orgId: DEFAULT_ORG_ID,
      name: 'Shared',
      ownerIdentity: `user:${w.dana}`,
      parentId: null,
      externalProvider: null,
      externalScopeId: null,
      sharing: {
        generalAccess: 'organization',
        generalAccessRole: 'editor',
        listed: true,
        editorsCanShare: false,
        entries: []
      }
    })
    if (typeof folder === 'string') throw new Error(folder)
    const id = await w.shared(EDITOR, folder.id)
    expect((await w.fetch(id, w.from(SENDER))).revision).toBe(1)
    expect((await w.update(id, w.from(SENDER))).revision).toBe(2)
    // The folder itself stays out of reach: nothing is added to it and it is not listed.
    expect(await w.begin(w.from(SENDER), { folderId: folder.id })).toMatchObject({ folder: { placed: false } })
    expect((await w.h.service.listFolders(DEFAULT_ORG_ID, { ...w.base, initiator: w.from(SENDER) })).folders).toEqual(
      []
    )
    const nested = w.h.service.createFolder(DEFAULT_ORG_ID, {
      ...w.base,
      name: 'Nested',
      parentId: folder.id,
      initiator: w.from(SENDER)
    })
    expect((await refusal(nested)).reason).toBe('folder-add-forbidden')
  })

  it('publishes a new artifact and is told apart as someone without an account', async () => {
    expect(await w.begin(w.from(SENDER))).toMatchObject({ state: 'pending', personHasNoAccount: true })
    expect(await w.begin(w.owner)).not.toHaveProperty('personHasNoAccount')
  })

  it("never shares, turns a link off or deletes another's artifact, even with Editor", async () => {
    const id = await w.shared(EDITOR)
    const req = { ...w.base, artifactId: id, initiator: w.from(SENDER) }
    const share = w.h.service.setGeneralAccess(DEFAULT_ORG_ID, { ...req, generalAccess: VIEWER })
    expect((await refusal(share)).reason).toBe('share-forbidden')
    const link = w.h.service.share(DEFAULT_ORG_ID, { ...req, kind: 'latest', audience: 'org' })
    expect((await refusal(link)).reason).toBe('share-forbidden')
    const off = w.h.service.unshare(DEFAULT_ORG_ID, { ...req, shareId: randomUUID() })
    expect((await refusal(off)).reason).toBe('share-forbidden')
    expect((await refusal(w.h.service.delete(DEFAULT_ORG_ID, req))).reason).toBe('delete-forbidden')
    expect(await prisma.artifact.count({ where: { id } })).toBe(1)
  })

  it('gives a recognizable outside contact nothing, a new artifact included', async () => {
    const id = await w.shared(EDITOR)
    expect((await refusal(w.fetch(id, w.from(OUTSIDER)))).reason).toBe('no-member-authority')
    expect((await refusal(w.update(id, w.from(OUTSIDER)))).reason).toBe('cannot-change')
    expect((await refusal(w.begin(w.from(OUTSIDER)))).reason).toBe('cannot-change')
    expect(await w.list(w.from(OUTSIDER))).toEqual([])
  })

  it('leaves an unlinked sender on another platform with creating alone', async () => {
    const id = await w.shared(EDITOR)
    const telegram = await install(w.agent.id, 'telegram', 'telegram-example')
    const sender = w.from('4242', telegram.integrationId)
    expect((await refusal(w.fetch(id, sender))).reason).toBe('no-member-authority')
    expect((await refusal(w.update(id, sender))).reason).toBe('cannot-change')
    expect(await w.list(sender)).toEqual([])
    expect((await w.begin(sender)).state).toBe('pending')
  })

  it('counts only an active WeCom bot of that very agent', async () => {
    const id = await w.shared(EDITOR)
    const daemonId = await seedDaemon(prisma, randomUUID())
    const other = await install(await seedAgent(prisma, randomUUID(), { daemonId }), 'wecom', 'aibot-other')
    expect((await refusal(w.fetch(id, w.from(SENDER, other.integrationId)))).reason).toBe('no-member-authority')
    await prisma.bot.update({ where: { id: w.wecom.botId }, data: { revokedAt: new Date() } })
    expect((await refusal(w.fetch(id, w.from(SENDER)))).reason).toBe('no-member-authority')
  })

  it("finds another organization's artifact absent", async () => {
    const id = await w.shared(EDITOR)
    const orgId = randomUUID()
    await prisma.org.create({ data: { id: orgId, name: 'Other', slug: `other-${orgId.slice(0, 8)}` } })
    await prisma.artifact.update({ where: { id }, data: { orgId } })
    expect((await refusal(w.fetch(id, w.from(SENDER)))).reason).toBe('not-found')
    expect((await refusal(w.update(id, w.from(SENDER)))).reason).toBe('not-found')
    expect(await w.list(w.from(SENDER))).toEqual([])
  })
})
