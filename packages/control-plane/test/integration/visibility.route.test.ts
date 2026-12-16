/**
 * Per-resource visibility enforcement (docs/designs/resource-visibility.md).
 *
 * Under devAuth the principal is fixed to `DEFAULT_OWNER_ID`, so we act "as" a
 * given user by building a second app with `{ DEFAULT_OWNER_ID: userId }`. Users
 * are provisioned + added to the default org with a role; agents are seeded with
 * a visibility + share set. Every request runs through the real HTTP stack.
 */
import { describe, it, expect, afterEach } from 'vitest'
import { randomUUID } from 'node:crypto'
import { prisma } from '../setup.db.js'
import { seedAgent, seedDaemon } from '../fixtures/seed.js'
import { buildHttpApp, type HttpApp } from '../fakes/build-http.js'
import { PgUserRepo } from '../../src/persistence/repositories/user.repo.js'
import { PgAgentRepo } from '../../src/persistence/repositories/agent.repo.js'
import { AgentId, OrgId } from '../../src/domain/ids.js'
import { DEFAULT_ORG_ID, DEFAULT_OWNER_ID } from '../../prisma/seed.js'
import { SYNTHETIC_EMAIL_SUFFIX, type OrgMemberRole } from '../../src/persistence/ports.js'
import { CHAT_ACCESS_V1_FEATURE, type AgentUpsert } from '@agentconnect.md/protocol'
import type { ControlSender } from '../../src/orchestrator/outbound.js'

const ORG = `/api/v1/orgs/${DEFAULT_ORG_ID}`
const users = () => new PgUserRepo(prisma)
const opened: HttpApp[] = []

afterEach(async () => {
  await Promise.all(opened.splice(0).map((a) => a.close()))
})

/** Provision a user + add them to the default org with a role; returns their id. */
async function makeUser(sub: string, role: OrgMemberRole): Promise<string> {
  const email = `${sub}@acme.dev`
  const { userId } = await users().provisionOidcUser({ oidcSubject: sub, email, emailVerified: true })
  await users().addMemberByEmail(DEFAULT_ORG_ID, email, role)
  return userId
}

/** An app whose devAuth principal is `userId` — i.e. "act as this user". */
function appAs(userId: string): HttpApp {
  const app = buildHttpApp(prisma, { DEFAULT_OWNER_ID: userId })
  opened.push(app)
  return app
}

const agentIds = (body: unknown): string[] => (body as Array<{ id: string }>).map((a) => a.id)

describe('agent visibility — list & get', () => {
  it('a restricted agent is visible to its Selected audience and to organization owners, never by creation attribution', async () => {
    const creator = await makeUser('vis-creator', 'collaborator')
    const grantee = await makeUser('vis-grantee', 'collaborator')
    const other = await makeUser('vis-other', 'collaborator')
    const owner = await makeUser('vis-owner', 'owner')

    const R = randomUUID()
    await seedAgent(prisma, R, { visibility: 'restricted', sharedWith: [grantee], createdByUserId: creator })

    // Non-granted collaborator: absent from list, 404 on get.
    const otherApp = appAs(other)
    expect(agentIds((await otherApp.app.inject({ method: 'GET', url: `${ORG}/agents` })).json())).not.toContain(R)
    expect((await otherApp.app.inject({ method: 'GET', url: `${ORG}/agents/${R}` })).statusCode).toBe(404)

    expect((await appAs(grantee).app.inject({ method: 'GET', url: `${ORG}/agents/${R}` })).statusCode).toBe(200)
    expect(agentIds((await appAs(grantee).app.inject({ method: 'GET', url: `${ORG}/agents` })).json())).toContain(R)
    // Creation attribution is not a visibility bypass; organization ownership is (the owner exception).
    expect((await appAs(creator).app.inject({ method: 'GET', url: `${ORG}/agents/${R}` })).statusCode).toBe(404)
    expect((await appAs(owner).app.inject({ method: 'GET', url: `${ORG}/agents/${R}` })).statusCode).toBe(200)
    expect(agentIds((await appAs(owner).app.inject({ method: 'GET', url: `${ORG}/agents` })).json())).toContain(R)
  })

  it('the list SQL filter and the canView predicate agree (no leak, no false hide)', async () => {
    const grantee = await makeUser('agree-grantee', 'collaborator')
    const other = await makeUser('agree-other', 'collaborator')
    await seedAgent(prisma, randomUUID(), { visibility: 'org' }) // everyone
    await seedAgent(prisma, randomUUID(), { visibility: 'restricted', sharedWith: [grantee] }) // grantee only
    await seedAgent(prisma, randomUUID(), { visibility: 'restricted', sharedWith: [DEFAULT_OWNER_ID] }) // neither

    const granteeList = agentIds((await appAs(grantee).app.inject({ method: 'GET', url: `${ORG}/agents` })).json())
    const otherList = agentIds((await appAs(other).app.inject({ method: 'GET', url: `${ORG}/agents` })).json())
    expect(granteeList.length).toBe(2) // org + shared
    expect(otherList.length).toBe(1) // org only
  })

  it('projects a visible agent’s daemon name even when that daemon is outside the viewer’s audience', async () => {
    const viewer = await makeUser('agent-daemon-name-viewer', 'collaborator')
    const daemonId = randomUUID()
    const agentId = randomUUID()
    await seedDaemon(prisma, daemonId, { visibility: 'restricted', sharedWith: [DEFAULT_OWNER_ID] })
    await prisma.daemon.update({ where: { id: daemonId }, data: { name: 'Daemon A' } })
    await seedAgent(prisma, agentId, { daemonId, visibility: 'org' })

    const app = appAs(viewer).app
    const daemons = await app.inject({ method: 'GET', url: `${ORG}/daemons` })
    expect((daemons.json() as Array<{ daemonId: string }>).some((daemon) => daemon.daemonId === daemonId)).toBe(false)

    const list = await app.inject({ method: 'GET', url: `${ORG}/agents` })
    expect(list.statusCode).toBe(200)
    expect((list.json() as Array<Record<string, unknown>>).find((agent) => agent.id === agentId)).toMatchObject({
      daemonId,
      daemonName: 'Daemon A'
    })

    const detail = await app.inject({ method: 'GET', url: `${ORG}/agents/${agentId}` })
    expect(detail.statusCode).toBe(200)
    expect(detail.json()).toMatchObject({ daemonId, daemonName: 'Daemon A' })
  })
})

describe('agent visibility — write gates', () => {
  it('a granted viewer can GET but not PATCH; a granted collaborator can PATCH; a non-granted collaborator 404s', async () => {
    const grantee = await makeUser('w-grantee', 'collaborator')
    const viewer = await makeUser('w-viewer', 'viewer')
    const other = await makeUser('w-other', 'collaborator')
    const R = randomUUID()
    await seedAgent(prisma, R, {
      visibility: 'restricted',
      sharedWith: [grantee, viewer],
      createdByUserId: DEFAULT_OWNER_ID
    })

    const patch = (u: string) =>
      appAs(u).app.inject({ method: 'PATCH', url: `${ORG}/agents/${R}`, payload: { description: 'x' } })

    expect((await appAs(viewer).app.inject({ method: 'GET', url: `${ORG}/agents/${R}` })).statusCode).toBe(200)
    expect((await patch(viewer)).statusCode).toBe(403) // visible but read-only
    expect((await patch(grantee)).statusCode).toBe(200) // shared collaborator can edit
    expect((await patch(other)).statusCode).toBe(404) // can't even see it
  })

  it('the tightened workspace routes 404 for a user who can’t see the agent', async () => {
    const other = await makeUser('ws-other', 'collaborator')
    const daemon = randomUUID()
    await seedDaemon(prisma, daemon)
    const R = randomUUID()
    await seedAgent(prisma, R, { daemonId: daemon, visibility: 'restricted', sharedWith: [DEFAULT_OWNER_ID] })
    // getOrgAgent (org + canView) 404s BEFORE any daemon call — no live daemon needed.
    const res = await appAs(other).app.inject({ method: 'GET', url: `${ORG}/agents/${R}/workspace/gitstatus` })
    expect(res.statusCode).toBe(404)
  })
})

describe('agent sharing endpoint (canManageSharing === canEdit)', () => {
  it('a shared collaborator can re-share, a shared viewer cannot, an unshared collaborator 404s, an unshared owner may re-share', async () => {
    const grantee = await makeUser('sh-grantee', 'collaborator')
    const viewer = await makeUser('sh-viewer', 'viewer')
    const other = await makeUser('sh-other', 'collaborator')
    const owner = await makeUser('sh-owner', 'owner')
    const R = randomUUID()
    await seedAgent(prisma, R, {
      visibility: 'restricted',
      sharedWith: [grantee, viewer],
      createdByUserId: DEFAULT_OWNER_ID
    })

    const share = (u: string, sharedWith: string[]) =>
      appAs(u).app.inject({
        method: 'PUT',
        url: `${ORG}/agents/${R}/sharing`,
        payload: { visibility: 'restricted', sharedWith }
      })

    expect((await share(grantee, [grantee, other])).statusCode).toBe(200) // relaxed: edit ⇒ manage sharing
    // The grantee's re-share added `other`, who can now see it (widening took effect).
    expect((await appAs(other).app.inject({ method: 'GET', url: `${ORG}/agents/${R}` })).statusCode).toBe(200)
    expect((await share(viewer, [grantee])).statusCode).toBe(403) // viewer read-only, set unchanged
    expect((await share(owner, [grantee, other])).statusCode).toBe(200) // owner exception: sees, so edits, so re-shares
  })

  it('sharedWith is intersected with current org members (foreign ids dropped)', async () => {
    const owner = await makeUser('int-owner', 'owner')
    const member = await makeUser('int-member', 'collaborator')
    const R = randomUUID()
    await seedAgent(prisma, R, { visibility: 'org', createdByUserId: owner })
    const res = await appAs(owner).app.inject({
      method: 'PUT',
      url: `${ORG}/agents/${R}/sharing`,
      payload: { visibility: 'restricted', sharedWith: [member, 'ghost-not-a-member'] }
    })
    expect(res.statusCode).toBe(200)
    expect((res.json() as { sharedWith: string[] }).sharedWith).toEqual([member])
  })

  it('rejects Selected when membership filtering would leave no current viewer', async () => {
    const editor = await makeUser('empty-audience-editor', 'collaborator')
    const R = randomUUID()
    await seedAgent(prisma, R, {
      visibility: 'restricted',
      sharedWith: [editor]
    })

    const res = await appAs(editor).app.inject({
      method: 'PUT',
      url: `${ORG}/agents/${R}/sharing`,
      payload: { visibility: 'restricted', sharedWith: ['ghost-not-a-member'] }
    })

    expect(res.statusCode).toBe(409)
    expect(res.json()).toMatchObject({
      message: 'Selected access requires at least one current organization member'
    })
    expect(await prisma.agent.findUniqueOrThrow({ where: { id: R } })).toMatchObject({
      visibility: 'restricted',
      sharedWith: [editor]
    })
  })
})

describe('agent sharing — who the agent answers in chat (§14.11)', () => {
  const CAPS = { platforms: ['slack'], runtimes: ['claude'], acp: true, features: [] as string[] }
  const share = (app: HttpApp, id: string, chatAccess?: 'conversation' | 'restricted') =>
    app.app.inject({
      method: 'PUT',
      url: `${ORG}/agents/${id}/sharing`,
      payload: { visibility: 'org', ...(chatAccess ? { chatAccess } : {}) }
    })

  it('defaults to conversation, sets and reads back restricted, and an omitted value leaves it unchanged', async () => {
    const owner = await makeUser('ca-owner', 'owner')
    const R = randomUUID()
    await seedAgent(prisma, R, { createdByUserId: owner })
    const app = appAs(owner)

    const initial = await app.app.inject({ method: 'GET', url: `${ORG}/agents/${R}` })
    expect(initial.json()).toMatchObject({ chatAccess: 'conversation' })

    const set = await share(app, R, 'restricted') // unplaced: no serving daemon to refuse it
    expect(set.statusCode).toBe(200)
    expect(set.json()).toMatchObject({ chatAccess: 'restricted' })
    expect((await app.app.inject({ method: 'GET', url: `${ORG}/agents/${R}` })).json()).toMatchObject({
      chatAccess: 'restricted'
    })

    const omitted = await share(app, R)
    expect(omitted.statusCode).toBe(200)
    expect(omitted.json()).toMatchObject({ chatAccess: 'restricted' })

    expect((await share(app, R, 'conversation')).json()).toMatchObject({ chatAccess: 'conversation' })
  })

  it('refuses a viewer', async () => {
    const viewer = await makeUser('ca-viewer', 'viewer')
    const R = randomUUID()
    await seedAgent(prisma, R, { visibility: 'restricted', sharedWith: [viewer], createdByUserId: DEFAULT_OWNER_ID })
    const res = await appAs(viewer).app.inject({
      method: 'PUT',
      url: `${ORG}/agents/${R}/sharing`,
      payload: { visibility: 'restricted', sharedWith: [viewer], chatAccess: 'restricted' }
    })
    expect(res.statusCode).toBe(403)
    expect(await prisma.agent.findUniqueOrThrow({ where: { id: R } })).toMatchObject({ chatAccess: 'conversation' })
  })

  it('refuses restricted while the serving daemon does not enforce it, and always accepts conversation', async () => {
    const owner = await makeUser('ca-old-owner', 'owner')
    const daemon = randomUUID()
    await seedDaemon(prisma, daemon, { capabilities: CAPS })
    const R = randomUUID()
    await seedAgent(prisma, R, { daemonId: daemon, createdByUserId: owner })
    const app = appAs(owner)

    const refused = await share(app, R, 'restricted')
    expect(refused.statusCode).toBe(409)
    expect(refused.json()).toMatchObject({ code: 'CHAT_ACCESS_UNSUPPORTED' })
    expect(await prisma.agent.findUniqueOrThrow({ where: { id: R } })).toMatchObject({ chatAccess: 'conversation' })

    expect((await share(app, R, 'conversation')).statusCode).toBe(200)
  })

  it('accepts restricted where the serving daemon advertises chat-access-v1', async () => {
    const owner = await makeUser('ca-new-owner', 'owner')
    const daemon = randomUUID()
    await seedDaemon(prisma, daemon, { capabilities: { ...CAPS, features: [CHAT_ACCESS_V1_FEATURE] } })
    const R = randomUUID()
    await seedAgent(prisma, R, { daemonId: daemon, createdByUserId: owner })

    const res = await share(appAs(owner), R, 'restricted')
    expect(res.statusCode).toBe(200)
    expect(await prisma.agent.findUniqueOrThrow({ where: { id: R } })).toMatchObject({ chatAccess: 'restricted' })
  })

  it('advances the config revision and pushes the spec only when the value changes', async () => {
    const daemon = randomUUID()
    await seedDaemon(prisma, daemon, { capabilities: CAPS })
    const R = randomUUID()
    await seedAgent(prisma, R, { daemonId: daemon })
    await prisma.agent.update({ where: { id: R }, data: { chatAccess: 'restricted' } })
    const upserts: AgentUpsert[] = []
    const control = { agentUpsert: async (_daemonId: string, u: AgentUpsert) => void upserts.push(u) }
    const app = buildHttpApp(prisma, undefined, undefined, control as unknown as ControlSender)
    opened.push(app)
    const revision = async () => (await prisma.agent.findUniqueOrThrow({ where: { id: R } })).configRevision
    const before = await revision()

    expect((await share(app, R)).statusCode).toBe(200) // omitted
    const audienceOnly = await app.app.inject({
      method: 'PUT',
      url: `${ORG}/agents/${R}/sharing`,
      payload: { visibility: 'restricted', sharedWith: [DEFAULT_OWNER_ID] }
    })
    expect(audienceOnly.statusCode).toBe(200)
    expect(upserts).toHaveLength(0)
    expect(await revision()).toBe(before)

    expect((await share(app, R, 'conversation')).statusCode).toBe(200)
    expect(await revision()).toBe(before + 1n)
    expect(upserts.map((u) => [u.agentId, u.spec.chatAccess, u.spec.configRevision])).toEqual([
      [R, 'conversation', String(before + 1n)]
    ])
    expect(BigInt(upserts[0]!.spec.configRevision!)).toBeGreaterThan(before)

    expect((await share(app, R, 'conversation')).statusCode).toBe(200) // the same value
    expect(upserts).toHaveLength(1)
    expect(await revision()).toBe(before + 1n)
  })

  it('creates an agent restricted on a daemon that enforces it, and ships the value in its first spec', async () => {
    const daemon = randomUUID()
    const features = [CHAT_ACCESS_V1_FEATURE]
    await seedDaemon(prisma, daemon, { capabilities: { ...CAPS, features } })
    const upserts: AgentUpsert[] = []
    const control = { agentUpsert: async (_daemonId: string, u: AgentUpsert) => void upserts.push(u) }
    const app = buildHttpApp(prisma, undefined, undefined, control as unknown as ControlSender, {
      daemonFeatures: () => features
    })
    opened.push(app)

    const res = await app.app.inject({
      method: 'POST',
      url: `${ORG}/agents`,
      payload: { name: 'ca-create-restricted', runtime: 'claude', daemonId: daemon, chatAccess: 'restricted' }
    })
    expect(res.statusCode).toBe(201)
    const { id, chatAccess } = res.json() as { id: string; chatAccess: string }
    expect(chatAccess).toBe('restricted')
    expect(await prisma.agent.findUniqueOrThrow({ where: { id } })).toMatchObject({ chatAccess: 'restricted' })
    expect(upserts[0]).toMatchObject({ agentId: id, spec: { chatAccess: 'restricted' } })
  })

  it('refuses to create an agent restricted on a daemon that does not enforce it, and creates nothing', async () => {
    const daemon = randomUUID()
    await seedDaemon(prisma, daemon, { capabilities: CAPS })
    const res = await appAs(DEFAULT_OWNER_ID).app.inject({
      method: 'POST',
      url: `${ORG}/agents`,
      payload: { name: 'ca-create-refused', runtime: 'claude', daemonId: daemon, chatAccess: 'restricted' }
    })
    expect(res.statusCode).toBe(409)
    expect(res.json()).toMatchObject({ code: 'CHAT_ACCESS_UNSUPPORTED' })
    expect(await prisma.agent.findFirst({ where: { name: 'ca-create-refused' } })).toBeNull()
  })

  it('creates an agent that answers the whole conversation when the field is omitted', async () => {
    const res = await appAs(DEFAULT_OWNER_ID).app.inject({
      method: 'POST',
      url: `${ORG}/agents`,
      payload: { name: 'ca-create-default', runtime: 'claude' }
    })
    expect(res.statusCode).toBe(201)
    const { id } = res.json() as { id: string }
    expect(await prisma.agent.findUniqueOrThrow({ where: { id } })).toMatchObject({ chatAccess: 'conversation' })
  })

  it('reports a chat access change only when the stored value changes, judged inside the write', async () => {
    const R = randomUUID()
    await seedAgent(prisma, R)
    const repo = new PgAgentRepo(prisma)
    const write = (chatAccess?: 'conversation' | 'restricted') =>
      repo.setSharing(OrgId(DEFAULT_ORG_ID), AgentId(R), {
        visibility: 'org',
        sharedWith: [],
        ...(chatAccess ? { chatAccess } : {})
      })
    const before = (await prisma.agent.findUniqueOrThrow({ where: { id: R } })).configRevision

    expect((await write()).chatAccessChanged).toBe(false)
    expect((await write('conversation')).chatAccessChanged).toBe(false)
    const changed = await write('restricted')
    expect(changed.chatAccessChanged).toBe(true)
    expect(changed.agent).toMatchObject({ chatAccess: 'restricted', configRevision: before + 1n })
    expect((await write('restricted')).chatAccessChanged).toBe(false)
    expect((await prisma.agent.findUniqueOrThrow({ where: { id: R } })).configRevision).toBe(before + 1n)
  })

  it('reports a visibility change and the replaced audience from the row the write locked', async () => {
    const member = await makeUser('ca-repo-member', 'collaborator')
    const R = randomUUID()
    await seedAgent(prisma, R)
    const repo = new PgAgentRepo(prisma)
    const write = (visibility: 'org' | 'restricted', sharedWith: string[]) =>
      repo.setSharing(OrgId(DEFAULT_ORG_ID), AgentId(R), { visibility, sharedWith })

    expect(await write('org', [])).toMatchObject({ visibilityChanged: false, previousSharedWith: [] })
    expect(await write('restricted', [member])).toMatchObject({ visibilityChanged: true, previousSharedWith: [] })
    expect(await write('restricted', [member, DEFAULT_OWNER_ID])).toMatchObject({
      visibilityChanged: false,
      previousSharedWith: [member]
    })
    expect(await write('org', [])).toMatchObject({
      visibilityChanged: true,
      previousSharedWith: [member, DEFAULT_OWNER_ID]
    })
  })

  it('pushes a save whose value matches the route snapshot but not the row an overlapping save left', async () => {
    const daemon = randomUUID()
    const features = [CHAT_ACCESS_V1_FEATURE]
    await seedDaemon(prisma, daemon, { capabilities: { ...CAPS, features } })
    const R = randomUUID()
    await seedAgent(prisma, R, { daemonId: daemon })
    await prisma.agent.update({ where: { id: R }, data: { chatAccess: 'restricted' } })
    const upserts: AgentUpsert[] = []
    const control = { agentUpsert: async (_daemonId: string, u: AgentUpsert) => void upserts.push(u) }
    const app = buildHttpApp(prisma, undefined, undefined, control as unknown as ControlSender, {
      daemonFeatures: () => features
    })
    opened.push(app)
    // Another save lands between this route's snapshot and its write: the daemon lookup sits exactly there.
    const registry = app.deps.registry
    const getAvailable = registry.getAvailable.bind(registry)
    let overlapped = false
    registry.getAvailable = async (orgId, daemonId) => {
      if (!overlapped) {
        overlapped = true
        await app.deps.repos.agent.setSharing(OrgId(DEFAULT_ORG_ID), AgentId(R), {
          visibility: 'org',
          sharedWith: [],
          chatAccess: 'conversation'
        })
      }
      return getAvailable(orgId, daemonId)
    }
    const overlapping = (await prisma.agent.findUniqueOrThrow({ where: { id: R } })).configRevision + 1n

    expect((await share(app, R, 'restricted')).statusCode).toBe(200)
    expect(overlapped).toBe(true)
    const stored = await prisma.agent.findUniqueOrThrow({ where: { id: R } })
    expect(stored).toMatchObject({ chatAccess: 'restricted', configRevision: overlapping + 1n })
    expect(upserts.map((u) => [u.spec.chatAccess, u.spec.configRevision])).toEqual([
      ['restricted', String(overlapping + 1n)]
    ])
  })
})

describe('agent access roles (§14.12)', () => {
  type Roles = { chatOnly: string[]; orgAccess: string; canEdit: boolean; canManageSharing: boolean }
  const sharing = (app: HttpApp, id: string, payload: Record<string, unknown>) =>
    app.app.inject({ method: 'PUT', url: `${ORG}/agents/${id}/sharing`, payload })
  const read = async (app: HttpApp, id: string) => {
    const res = await app.app.inject({ method: 'GET', url: `${ORG}/agents/${id}` })
    expect(res.statusCode).toBe(200)
    return res.json() as Roles
  }

  it('defaults to edit for everyone, saves and reads both fields, and drops roles outside the audience', async () => {
    const owner = await makeUser('ar-owner', 'owner')
    const a = await makeUser('ar-a', 'collaborator')
    const b = await makeUser('ar-b', 'collaborator')
    const outside = await makeUser('ar-outside', 'collaborator')
    const R = randomUUID()
    await seedAgent(prisma, R, { createdByUserId: owner })
    const app = appAs(owner)
    expect(await read(app, R)).toMatchObject({ chatOnly: [], orgAccess: 'edit' })

    const saved = await sharing(app, R, {
      visibility: 'restricted',
      sharedWith: [a, b],
      chatOnly: [b, outside, 'ghost-not-a-member'],
      orgAccess: 'chat'
    })
    expect(saved.statusCode).toBe(200)
    expect(saved.json()).toMatchObject({ sharedWith: [a, b], chatOnly: [b], orgAccess: 'chat' })
    expect(await read(app, R)).toMatchObject({ chatOnly: [b], orgAccess: 'chat' })
  })

  it('keeps the stored role of people who stay when chatOnly is omitted, lets new people edit, and leaves orgAccess alone', async () => {
    const owner = await makeUser('ar-om-owner', 'owner')
    const a = await makeUser('ar-om-a', 'collaborator')
    const b = await makeUser('ar-om-b', 'collaborator')
    const c = await makeUser('ar-om-c', 'collaborator')
    const R = randomUUID()
    await seedAgent(prisma, R, { createdByUserId: owner })
    const app = appAs(owner)
    expect(
      (await sharing(app, R, { visibility: 'restricted', sharedWith: [a, b], chatOnly: [a, b], orgAccess: 'chat' }))
        .statusCode
    ).toBe(200)

    const res = await sharing(app, R, { visibility: 'restricted', sharedWith: [a, c] })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toMatchObject({ sharedWith: [a, c], chatOnly: [a], orgAccess: 'chat' })
    expect((await sharing(app, R, { visibility: 'org', sharedWith: [a, c], chatOnly: [] })).json()).toMatchObject({
      chatOnly: [],
      orgAccess: 'chat'
    })
  })

  it('lets a person who can only chat see and use the agent but not change it or its sharing', async () => {
    const editor = await makeUser('ar-ch-editor', 'collaborator')
    const chatter = await makeUser('ar-ch-chat', 'collaborator')
    const R = randomUUID()
    await seedAgent(prisma, R, { visibility: 'restricted', sharedWith: [editor, chatter], createdByUserId: editor })
    await prisma.agent.update({ where: { id: R }, data: { chatOnly: [chatter] } })
    const app = appAs(chatter)

    expect(await read(app, R)).toMatchObject({ chatOnly: [chatter], canEdit: false, canManageSharing: false })
    expect(await read(appAs(editor), R)).toMatchObject({ canEdit: true, canManageSharing: true })
    const patch = await app.app.inject({ method: 'PATCH', url: `${ORG}/agents/${R}`, payload: { description: 'x' } })
    expect(patch.statusCode).toBe(403)
    expect((await sharing(app, R, { visibility: 'restricted', sharedWith: [chatter], chatOnly: [] })).statusCode).toBe(
      403
    )
    const api = await app.app.inject({ method: 'PUT', url: `${ORG}/agents/${R}/api/ai-sdk-ui` })
    expect(api.statusCode).toBe(403)
    // A read gated on seeing the agent admits them, as it admits an organization viewer.
    expect((await app.app.inject({ method: 'GET', url: `${ORG}/agents/${R}/repos` })).statusCode).toBe(200)
    expect(await prisma.agent.findUniqueOrThrow({ where: { id: R } })).toMatchObject({
      description: null,
      sharedWith: [editor, chatter],
      chatOnly: [chatter]
    })
  })

  it('lets a named editor edit an agent everyone else may only chat with', async () => {
    const editor = await makeUser('ar-org-editor', 'collaborator')
    const member = await makeUser('ar-org-member', 'collaborator')
    const R = randomUUID()
    await seedAgent(prisma, R, { visibility: 'org', sharedWith: [editor] })
    await prisma.agent.update({ where: { id: R }, data: { orgAccess: 'chat' } })

    expect(await read(appAs(editor), R)).toMatchObject({ canEdit: true })
    expect(await read(appAs(member), R)).toMatchObject({ canEdit: false, orgAccess: 'chat' })
    const patch = (u: string) =>
      appAs(u).app.inject({ method: 'PATCH', url: `${ORG}/agents/${R}`, payload: { description: 'x' } })
    expect((await patch(member)).statusCode).toBe(403)
    expect((await patch(editor)).statusCode).toBe(200)
  })

  it('needs edit rights on the agent to schedule it, and keeps reading and deleting as before', async () => {
    const editor = await makeUser('ar-cron-editor', 'collaborator')
    const chatter = await makeUser('ar-cron-chat', 'collaborator')
    const R = randomUUID()
    const other = randomUUID()
    await seedAgent(prisma, R, { visibility: 'restricted', sharedWith: [editor, chatter] })
    await seedAgent(prisma, other, { visibility: 'restricted', sharedWith: [editor, chatter] })
    await prisma.agent.update({ where: { id: R }, data: { chatOnly: [chatter] } })
    const cron = (agentId: string) => ({
      agentId,
      schedule: '0 9 * * 1-5',
      timezone: 'UTC',
      trigger: 'post the standup summary',
      enabled: true
    })
    const put = (u: string, id: string, agentId: string) =>
      appAs(u).app.inject({ method: 'PUT', url: `${ORG}/crons/${id}`, payload: cron(agentId) })

    const created = randomUUID()
    expect((await put(chatter, created, R)).statusCode).toBe(403)
    expect(await prisma.cronDef.findUnique({ where: { id: created } })).toBeNull()
    expect((await put(editor, created, R)).statusCode).toBe(200)
    // The task is shared with everyone, so the person who can only chat sees it and may still delete it.
    expect((await appAs(chatter).app.inject({ method: 'GET', url: `${ORG}/crons/${created}` })).statusCode).toBe(200)
    expect((await put(chatter, created, R)).json()).toMatchObject({ message: 'cannot edit this agent' })
    // Nor can they move a task they could edit elsewhere onto the agent, or off it.
    const theirs = randomUUID()
    expect((await put(chatter, theirs, other)).statusCode).toBe(200)
    expect((await put(chatter, theirs, R)).statusCode).toBe(403)
    expect((await put(editor, theirs, R)).statusCode).toBe(200)
    expect((await put(chatter, theirs, other)).statusCode).toBe(403)
    expect((await put(editor, created, R)).statusCode).toBe(200)
    const removed = await appAs(chatter).app.inject({ method: 'DELETE', url: `${ORG}/crons/${created}` })
    expect(removed.statusCode).toBe(204)
  })

  it('needs edit rights on the agent to create, change or resume a hook, and keeps reading and deleting as before', async () => {
    const editor = await makeUser('ar-hook-editor', 'collaborator')
    const chatter = await makeUser('ar-hook-chat', 'collaborator')
    const R = randomUUID()
    await seedAgent(prisma, R, { visibility: 'restricted', sharedWith: [editor, chatter] })
    await prisma.agent.update({ where: { id: R }, data: { chatOnly: [chatter] } })
    await prisma.relay.create({
      data: {
        id: randomUUID(),
        name: `relay-${randomUUID().slice(0, 8)}`,
        daemonUrl: 'wss://relay-0',
        lastSeenAt: new Date()
      }
    })
    const as = (u: string) => {
      const app = buildHttpApp(prisma, { DEFAULT_OWNER_ID: u, PUBLIC_RELAY_URL: 'https://relay.example.test' })
      opened.push(app)
      return app.app
    }
    const hook = { agentId: R, kind: 'webhook', name: 'ci-webhook', hmac: true }

    const refused = await as(chatter).inject({ method: 'POST', url: `${ORG}/hooks`, payload: hook })
    expect(refused.statusCode).toBe(403)
    expect(refused.json()).toMatchObject({ message: 'cannot edit this agent' })
    const created = await as(editor).inject({ method: 'POST', url: `${ORG}/hooks`, payload: hook })
    expect(created.statusCode).toBe(200)
    const { id } = created.json() as { id: string }
    expect((await as(chatter).inject({ method: 'GET', url: `${ORG}/agents/${R}/hooks` })).statusCode).toBe(200)
    const changed = (u: string) =>
      as(u).inject({ method: 'PUT', url: `${ORG}/hooks/${id}`, payload: { ...hook, name: 'renamed' } })
    expect((await changed(chatter)).statusCode).toBe(403)
    expect((await as(chatter).inject({ method: 'POST', url: `${ORG}/hooks/${id}/resume` })).statusCode).toBe(403)
    expect((await changed(editor)).statusCode).toBe(200)
    expect((await as(chatter).inject({ method: 'DELETE', url: `${ORG}/hooks/${id}` })).statusCode).toBe(204)
  })

  it('creates an agent with both fields, and with today’s defaults when they are absent', async () => {
    const owner = await makeUser('ar-create-owner', 'owner')
    const chatter = await makeUser('ar-create-chat', 'collaborator')
    const app = appAs(owner)
    const created = await app.app.inject({
      method: 'POST',
      url: `${ORG}/agents`,
      payload: {
        name: 'ar-create-roles',
        runtime: 'claude',
        visibility: 'restricted',
        sharedWith: [owner, chatter],
        chatOnly: [chatter],
        orgAccess: 'chat'
      }
    })
    expect(created.statusCode).toBe(201)
    expect(created.json()).toMatchObject({ chatOnly: [chatter], orgAccess: 'chat' })
    const plain = await app.app.inject({
      method: 'POST',
      url: `${ORG}/agents`,
      payload: { name: 'ar-create-plain', runtime: 'claude' }
    })
    expect(plain.json()).toMatchObject({ chatOnly: [], orgAccess: 'edit' })
  })
})

describe('mcp provider visibility — list, get, sharing, enable-gate', () => {
  const MCP = `${ORG}/mcp-providers`
  const ids = (body: unknown): string[] => (body as Array<{ id: string }>).map((p) => p.id)

  /** Seed an mcp_provider row directly (bypasses the relay push in POST). */
  async function seedProvider(
    id: string,
    opts: {
      name: string
      visibility?: 'org' | 'restricted'
      sharedWith?: string[]
      createdByUserId?: string
    }
  ): Promise<void> {
    await prisma.mcpProvider.create({
      data: {
        id,
        orgId: DEFAULT_ORG_ID,
        name: opts.name,
        url: 'https://mcp.example.com/sse',
        ...(opts.visibility ? { visibility: opts.visibility } : {}),
        ...(opts.sharedWith ? { sharedWith: opts.sharedWith } : {}),
        ...(opts.createdByUserId ? { createdByUserId: opts.createdByUserId } : {})
      }
    })
  }

  it('a restricted provider is visible to its Selected audience and to organization owners, never by creation attribution', async () => {
    const creator = await makeUser('mcp-creator', 'collaborator')
    const grantee = await makeUser('mcp-grantee', 'collaborator')
    const other = await makeUser('mcp-other', 'collaborator')
    const owner = await makeUser('mcp-owner', 'owner')
    const P = randomUUID()
    await seedProvider(P, {
      name: 'mcp-vis-linear',
      visibility: 'restricted',
      sharedWith: [grantee],
      createdByUserId: creator
    })

    expect(ids((await appAs(other).app.inject({ method: 'GET', url: MCP })).json())).not.toContain(P)
    expect((await appAs(other).app.inject({ method: 'GET', url: `${MCP}/${P}` })).statusCode).toBe(404)
    expect((await appAs(grantee).app.inject({ method: 'GET', url: `${MCP}/${P}` })).statusCode).toBe(200)
    expect((await appAs(creator).app.inject({ method: 'GET', url: `${MCP}/${P}` })).statusCode).toBe(404)
    expect((await appAs(owner).app.inject({ method: 'GET', url: `${MCP}/${P}` })).statusCode).toBe(200)
  })

  it('PUT /mcp-providers/:id/sharing lets a selected collaborator replace the audience', async () => {
    const owner = await makeUser('mcp-sh-owner', 'owner')
    const member = await makeUser('mcp-sh-member', 'collaborator')
    const other = await makeUser('mcp-sh-other', 'collaborator')
    const P = randomUUID()
    await seedProvider(P, {
      name: 'mcp-sh',
      visibility: 'restricted',
      sharedWith: [owner],
      createdByUserId: owner
    })

    const share = (u: string, sharedWith: string[]) =>
      appAs(u).app.inject({
        method: 'PUT',
        url: `${MCP}/${P}/sharing`,
        payload: { visibility: 'restricted', sharedWith }
      })

    expect((await share(other, [member])).statusCode).toBe(404) // can't even see it
    const ok = await share(owner, [member, 'ghost-not-a-member']) // ghost dropped by member intersect
    expect(ok.statusCode).toBe(200)
    expect((ok.json() as { sharedWith: string[] }).sharedWith).toEqual([member])
    expect((await appAs(member).app.inject({ method: 'GET', url: `${MCP}/${P}` })).statusCode).toBe(200)
  })

  it('the enable-list gate lets a user disable an unseen provider but only a selected member can add it back', async () => {
    const owner = await makeUser('mcp-en-owner', 'owner')
    const other = await makeUser('mcp-en-other', 'collaborator')
    const daemon = randomUUID()
    await seedDaemon(prisma, daemon)
    await seedProvider(randomUUID(), {
      name: 'mcp-hidden',
      visibility: 'restricted',
      sharedWith: [owner],
      createdByUserId: owner
    })
    const A = randomUUID()
    await seedAgent(prisma, A, { daemonId: daemon, visibility: 'org' })
    // Pre-enable the hidden provider on the agent (the enable-list lives in runtimeOverrides).
    await prisma.agent.update({ where: { id: A }, data: { runtimeOverrides: { mcpServers: ['mcp-hidden'] } } })

    const patchMcp = (u: string, mcpServers: string[]) =>
      appAs(u).app.inject({ method: 'PATCH', url: `${ORG}/agents/${A}`, payload: { mcpServers } })

    expect((await patchMcp(other, [])).statusCode).toBe(200) // disable: removal-only, allowed
    expect((await patchMcp(other, ['mcp-hidden'])).statusCode).toBe(403) // add back an unseen provider: denied
    expect((await patchMcp(owner, ['mcp-hidden'])).statusCode).toBe(200) // selected audience grants access
  })
})

describe('skill source visibility — the agent that enables it resolves it anyway', () => {
  /** Seed a skill_source row directly (no GitHub scan, no fan-out). `source`
   *  bypasses `SkillSourceArg`, which is how a pre-guard row is simulated. */
  async function seedSource(
    id: string,
    opts: {
      name: string
      source?: string
      visibility?: 'org' | 'restricted'
      sharedWith?: string[]
      createdByUserId?: string
    }
  ): Promise<void> {
    await prisma.skillSource.create({
      data: {
        id,
        orgId: DEFAULT_ORG_ID,
        name: opts.name,
        source: opts.source ?? 'example-org/example-ai-kit',
        ...(opts.visibility ? { visibility: opts.visibility } : {}),
        ...(opts.sharedWith ? { sharedWith: opts.sharedWith } : {}),
        ...(opts.createdByUserId ? { createdByUserId: opts.createdByUserId } : {})
      }
    })
  }

  it('a source hidden from the registry list still resolves through an agent the caller can see', async () => {
    const other = await makeUser('sk-other', 'collaborator')
    const S = randomUUID()
    await seedSource(S, { name: 'sk-hidden-kit', visibility: 'restricted', sharedWith: [DEFAULT_OWNER_ID] })
    const A = randomUUID()
    await seedAgent(prisma, A, { visibility: 'org' })
    await prisma.agent.update({ where: { id: A }, data: { runtimeOverrides: { skills: ['sk-hidden-kit/*'] } } })

    const app = appAs(other).app
    // Hidden from the org registry — sharing still applies there.
    const list = (await app.inject({ method: 'GET', url: `${ORG}/skill-sources` })).json() as Array<{ id: string }>
    expect(list.map((s) => s.id)).not.toContain(S)
    expect((await app.inject({ method: 'GET', url: `${ORG}/skill-sources/${S}` })).statusCode).toBe(404)

    // But the agent's own enable-list resolves it, so the console can name the repo
    // instead of rendering a bare, unexplained row.
    const res = await app.inject({ method: 'GET', url: `${ORG}/agents/${A}/skill-sources` })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual([
      {
        id: S,
        name: 'sk-hidden-kit',
        source: 'example-org/example-ai-kit',
        ref: null,
        subDir: null,
        skills: [],
        private: false,
        credential: null
      }
    ])
    // Reading it there does NOT loosen the write gate: the ref can be dropped but
    // not re-added, so the console renders that tile off-only.
    const patch = (skills: string[]) => app.inject({ method: 'PATCH', url: `${ORG}/agents/${A}`, payload: { skills } })
    expect((await patch([])).statusCode).toBe(200)
    expect((await patch(['sk-hidden-kit/*'])).statusCode).toBe(403)
  })

  it('an enable-list ref to a source that no longer exists resolves to nothing', async () => {
    const other = await makeUser('sk-gone', 'collaborator')
    const A = randomUUID()
    await seedAgent(prisma, A, { visibility: 'org' })
    await prisma.agent.update({ where: { id: A }, data: { runtimeOverrides: { skills: ['sk-deleted/*'] } } })

    const res = await appAs(other).app.inject({ method: 'GET', url: `${ORG}/agents/${A}/skill-sources` })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual([])
  })

  it('a secret in a pre-guard source never crosses the boundary, in any of its hiding places', async () => {
    const other = await makeUser('sk-cred', 'collaborator')
    // Rows from before SkillSourceArg rejected secrets, each restricted away from
    // `other` but reachable through an agent they can see. The last two are the
    // bypasses a hand-rolled userinfo regex misses: a password containing `@`
    // (minimal matching stops at the first one) and a token in the query/fragment.
    const cases = [
      { name: 'sk-cred-user', stored: 'https://ghp_notarealtoken@git.example.test/ops/skills.git' },
      { name: 'sk-cred-pw', stored: 'https://user:p@ss-notarealtoken@git.example.test/ops/skills.git' },
      { name: 'sk-cred-query', stored: 'https://git.example.test/ops/skills.git?access_token=notarealtoken#frag' }
    ]
    for (const c of cases) {
      await seedSource(randomUUID(), {
        name: c.name,
        source: c.stored,
        visibility: 'restricted',
        sharedWith: [DEFAULT_OWNER_ID]
      })
    }
    const A = randomUUID()
    await seedAgent(prisma, A, { visibility: 'org' })
    await prisma.agent.update({
      where: { id: A },
      data: { runtimeOverrides: { skills: cases.map((c) => `${c.name}/*`) } }
    })

    const res = await appAs(other).app.inject({ method: 'GET', url: `${ORG}/agents/${A}/skill-sources` })
    expect(res.statusCode).toBe(200)
    const rows = res.json() as Array<{ name: string; source: string }>
    expect(rows.map((r) => r.source)).toEqual([
      'https://git.example.test/ops/skills.git',
      'https://git.example.test/ops/skills.git',
      'https://git.example.test/ops/skills.git'
    ])
    expect(res.payload).not.toContain('notarealtoken')
  })

  it('the write path refuses every secret-bearing source form, even from an owner', async () => {
    const owner = await makeUser('sk-cred-owner', 'owner')
    const create = (source: string) =>
      appAs(owner).app.inject({ method: 'POST', url: `${ORG}/skill-sources`, payload: { name: 'sk-cred-new', source } })

    for (const bad of [
      'https://user:pw@git.example.test/ops/skills.git',
      'https://ghp_notarealtoken@github.com/example-org/kit',
      'https://user:p@ss@git.example.test/ops/skills.git', // password containing `@`
      'https://git.example.test/ops/skills.git?access_token=notarealtoken', // query
      'https://git.example.test/ops/skills.git#notarealtoken' // fragment
    ]) {
      expect((await create(bad)).statusCode).toBe(400)
    }
    expect((await create('git@github.com:example-org/example-kit.git')).statusCode).toBe(201) // scp-like form still fine
  })

  it('an invisible agent is not a back door onto its sources', async () => {
    const other = await makeUser('sk-noagent', 'collaborator')
    const S = randomUUID()
    await seedSource(S, { name: 'sk-unreferenced', visibility: 'restricted', sharedWith: [DEFAULT_OWNER_ID] })
    const A = randomUUID()
    await seedAgent(prisma, A, { visibility: 'restricted', sharedWith: [DEFAULT_OWNER_ID] })
    await prisma.agent.update({ where: { id: A }, data: { runtimeOverrides: { skills: ['sk-unreferenced/*'] } } })

    const app = appAs(other).app
    expect((await app.inject({ method: 'GET', url: `${ORG}/agents/${A}/skill-sources` })).statusCode).toBe(404)
    expect((await app.inject({ method: 'GET', url: `${ORG}/skill-sources/${S}/skills` })).statusCode).toBe(404)
  })
})

describe('agent call policy endpoint', () => {
  it('uses the existing agent edit gate: collaborator can edit, viewer cannot, invisible target 404s', async () => {
    const collaborator = await makeUser('call-policy-collaborator', 'collaborator')
    const viewer = await makeUser('call-policy-viewer', 'viewer')
    const other = await makeUser('call-policy-other', 'collaborator')
    const targetId = randomUUID()
    const callerId = randomUUID()
    await seedAgent(prisma, targetId, {
      visibility: 'restricted',
      sharedWith: [collaborator, viewer]
    })
    await seedAgent(prisma, callerId, { visibility: 'org' })

    const setPolicy = (userId: string) =>
      appAs(userId).app.inject({
        method: 'PUT',
        url: `${ORG}/agents/${targetId}/call-policy`,
        payload: { callPolicy: 'selected', allowedCallerAgentIds: [callerId] }
      })

    expect((await setPolicy(viewer)).statusCode).toBe(403)
    expect((await setPolicy(other)).statusCode).toBe(404)
    const edited = await setPolicy(collaborator)
    expect(edited.statusCode).toBe(200)
    expect(edited.json()).toMatchObject({
      callPolicy: 'selected',
      allowedCallerAgentIds: [callerId]
    })
  })

  it('preserves a valid hidden caller grant when a collaborator edits visible callers', async () => {
    const owner = await makeUser('call-policy-owner', 'owner')
    const collaborator = await makeUser('call-policy-editor', 'collaborator')
    const targetId = randomUUID()
    const hiddenCallerId = randomUUID()
    const visibleCallerId = randomUUID()
    await seedAgent(prisma, targetId, {
      visibility: 'restricted',
      sharedWith: [collaborator, owner],
      createdByUserId: owner
    })
    await seedAgent(prisma, hiddenCallerId, {
      visibility: 'restricted',
      sharedWith: [owner],
      createdByUserId: owner
    })
    await seedAgent(prisma, visibleCallerId, { visibility: 'org' })

    const setPolicy = (userId: string, allowedCallerAgentIds: string[]) =>
      appAs(userId).app.inject({
        method: 'PUT',
        url: `${ORG}/agents/${targetId}/call-policy`,
        payload: { callPolicy: 'selected', allowedCallerAgentIds }
      })

    expect((await setPolicy(owner, [hiddenCallerId])).statusCode).toBe(200)
    const edited = await setPolicy(collaborator, [visibleCallerId])
    expect(edited.statusCode).toBe(200)
    expect((edited.json() as { allowedCallerAgentIds: string[] }).allowedCallerAgentIds).toEqual([
      hiddenCallerId,
      visibleCallerId
    ])
  })
})

describe('Selected audience invariants across resource kinds', () => {
  it('rejects an empty post-membership Selected audience for all five resource types', async () => {
    const daemonId = randomUUID()
    await seedDaemon(prisma, daemonId)
    const agentId = randomUUID()
    await seedAgent(prisma, agentId, { daemonId })
    const cronId = randomUUID()
    const providerId = randomUUID()
    const sourceId = randomUUID()
    await prisma.cronDef.create({
      data: {
        id: cronId,
        orgId: DEFAULT_ORG_ID,
        agentId,
        schedule: '0 * * * *',
        timezone: 'UTC',
        trigger: 'empty audience guard'
      }
    })
    await prisma.mcpProvider.create({
      data: {
        id: providerId,
        orgId: DEFAULT_ORG_ID,
        name: `audience-${providerId.slice(0, 8)}`,
        url: 'https://mcp.example.com/sse'
      }
    })
    await prisma.skillSource.create({
      data: {
        id: sourceId,
        orgId: DEFAULT_ORG_ID,
        name: `audience-${sourceId.slice(0, 8)}`,
        source: 'example-org/example-kit'
      }
    })

    const app = appAs(DEFAULT_OWNER_ID).app
    for (const url of [
      `${ORG}/agents/${agentId}/sharing`,
      `${ORG}/daemons/${daemonId}/sharing`,
      `${ORG}/crons/${cronId}/sharing`,
      `${ORG}/mcp-providers/${providerId}/sharing`,
      `${ORG}/skill-sources/${sourceId}/sharing`
    ]) {
      const response = await app.inject({
        method: 'PUT',
        url,
        payload: { visibility: 'restricted', sharedWith: ['ghost-not-a-member'] }
      })
      expect(response.statusCode).toBe(409)
      expect(response.json()).toMatchObject({
        message: 'Selected access requires at least one current organization member'
      })
    }
  })

  it('repairs emptied audiences for all five resource types and preserves creator audit', async () => {
    const departingEmail = 'ownership-departing@acme.dev'
    const departing = await makeUser('ownership-departing', 'collaborator')
    const { userId: stale } = await users().provisionOidcUser({
      oidcSubject: 'audience-stale',
      email: 'audience-stale@acme.dev',
      emailVerified: true
    })
    const agentId = randomUUID()
    const daemonId = randomUUID()
    const cronId = randomUUID()
    const providerId = randomUUID()
    const sourceId = randomUUID()
    const audience = {
      visibility: 'restricted' as const,
      sharedWith: [departing, stale],
      createdByUserId: departing
    }

    await seedDaemon(prisma, daemonId, audience)
    await seedAgent(prisma, agentId, { ...audience, daemonId })
    await prisma.cronDef.create({
      data: {
        id: cronId,
        orgId: DEFAULT_ORG_ID,
        agentId,
        schedule: '0 * * * *',
        timezone: 'UTC',
        trigger: 'audience repair',
        ...audience
      }
    })
    await prisma.mcpProvider.create({
      data: {
        id: providerId,
        orgId: DEFAULT_ORG_ID,
        name: `audience-${providerId.slice(0, 8)}`,
        url: 'https://mcp.example.com/sse',
        ...audience
      }
    })
    await prisma.skillSource.create({
      data: {
        id: sourceId,
        orgId: DEFAULT_ORG_ID,
        name: `audience-${sourceId.slice(0, 8)}`,
        source: 'example-org/example-kit',
        ...audience
      }
    })

    const removed = await appAs(DEFAULT_OWNER_ID).app.inject({
      method: 'DELETE',
      url: `${ORG}/members/${departing}`
    })
    expect(removed.statusCode).toBe(204)

    const select = { createdByUserId: true, sharedWith: true } as const
    const rows = await Promise.all([
      prisma.agent.findUniqueOrThrow({ where: { id: agentId }, select }),
      prisma.daemon.findUniqueOrThrow({ where: { id: daemonId }, select }),
      prisma.cronDef.findUniqueOrThrow({ where: { id: cronId }, select }),
      prisma.mcpProvider.findUniqueOrThrow({ where: { id: providerId }, select }),
      prisma.skillSource.findUniqueOrThrow({ where: { id: sourceId }, select })
    ])
    for (const row of rows) {
      expect(row.createdByUserId).toBe(departing)
      expect(row.sharedWith).toEqual([DEFAULT_OWNER_ID])
    }

    const app = appAs(DEFAULT_OWNER_ID).app
    const readModels = await Promise.all([
      app.inject({ method: 'GET', url: `${ORG}/agents/${agentId}` }),
      app.inject({ method: 'GET', url: `${ORG}/crons/${cronId}` }),
      app.inject({ method: 'GET', url: `${ORG}/mcp-providers/${providerId}` }),
      app.inject({ method: 'GET', url: `${ORG}/skill-sources/${sourceId}` })
    ])
    for (const response of readModels) {
      expect(response.statusCode).toBe(200)
    }
    const daemonList = await app.inject({ method: 'GET', url: `${ORG}/daemons` })
    expect(daemonList.statusCode).toBe(200)
    expect((daemonList.json() as Array<{ daemonId: string }>).some((daemon) => daemon.daemonId === daemonId)).toBe(true)

    // Re-inviting reuses the same app_user id, but the old grant does not come back.
    await users().addMemberByEmail(DEFAULT_ORG_ID, departingEmail, 'collaborator')
    expect((await appAs(departing).app.inject({ method: 'GET', url: `${ORG}/agents/${agentId}` })).statusCode).toBe(404)
    expect(
      (await appAs(DEFAULT_OWNER_ID).app.inject({ method: 'GET', url: `${ORG}/agents/${agentId}` })).statusCode
    ).toBe(200)
  })
})

describe('derived visibility — daemon keys inherit the daemon visibility', () => {
  it('admits the owner and an editable creator, but not other editors or viewers', async () => {
    const creator = await makeUser('key-creator', 'collaborator')
    const editor = await makeUser('key-editor', 'collaborator')
    const viewer = await makeUser('key-viewer', 'viewer')
    const creatorApp = appAs(creator).app
    const provisioned = await creatorApp.inject({ method: 'POST', url: `${ORG}/daemons/token` })
    expect(provisioned.statusCode).toBe(201)
    const { daemonId } = provisioned.json() as { daemonId: string }
    const path = `${ORG}/daemons/${daemonId}/keys`
    const originalKeys = await prisma.apiKey.findMany({ where: { daemonId } })
    expect(originalKeys).toHaveLength(1)

    for (const user of [editor, viewer]) {
      const app = appAs(user).app
      expect((await app.inject({ method: 'GET', url: path })).statusCode).toBe(200)
      expect((await app.inject({ method: 'POST', url: path })).statusCode).toBe(403)
      expect((await app.inject({ method: 'GET', url: `${ORG}/daemons/${daemonId}` })).json().canIssueKey).toBe(false)
    }
    expect(await prisma.apiKey.findMany({ where: { daemonId } })).toEqual(originalKeys)

    await prisma.user.update({ where: { id: creator }, data: { email: `creator${SYNTHETIC_EMAIL_SUFFIX}` } })
    for (const user of [creator, DEFAULT_OWNER_ID]) {
      const app = appAs(user).app
      const issued = await app.inject({ method: 'POST', url: path })
      expect(issued.statusCode).toBe(201)
      const { apiKeyId } = issued.json() as { apiKeyId: string }
      expect(await prisma.apiKey.findUnique({ where: { id: apiKeyId }, select: { createdByUserId: true } })).toEqual({
        createdByUserId: user
      })
      expect((await app.inject({ method: 'GET', url: `${ORG}/daemons/${daemonId}` })).json()).toMatchObject({
        createdBy: null,
        canIssueKey: true
      })
      const fleet = (await app.inject({ method: 'GET', url: `${ORG}/daemons` })).json() as Array<{
        daemonId: string
        canIssueKey: boolean
      }>
      expect(fleet.find((daemon) => daemon.daemonId === daemonId)?.canIssueKey).toBe(true)
      expect(await prisma.apiKey.count({ where: { daemonId, revokedAt: null } })).toBe(2)
      expect((await app.inject({ method: 'DELETE', url: `${path}/${apiKeyId}` })).statusCode).toBe(200)
      expect(await prisma.apiKey.count({ where: { daemonId, revokedAt: null } })).toBe(1)
    }
  })

  it('denies creator recovery after sharing access, writing role, or membership is removed', async () => {
    const creator = await makeUser('key-recovery-creator', 'collaborator')
    const daemonId = randomUUID()
    await seedDaemon(prisma, daemonId, { createdByUserId: creator })
    const app = appAs(creator).app
    const owner = appAs(DEFAULT_OWNER_ID).app
    const path = `${ORG}/daemons/${daemonId}`
    expect((await app.inject({ method: 'POST', url: `${path}/keys` })).statusCode).toBe(201)

    const share = (sharedWith: string[]) =>
      owner.inject({ method: 'PUT', url: `${path}/sharing`, payload: { visibility: 'restricted', sharedWith } })
    expect((await share([DEFAULT_OWNER_ID])).statusCode).toBe(200)
    expect((await app.inject({ method: 'POST', url: `${path}/keys` })).statusCode).toBe(404)
    expect((await share([creator])).statusCode).toBe(200)
    await prisma.membership.update({
      where: { orgId_userId: { orgId: DEFAULT_ORG_ID, userId: creator } },
      data: { role: 'viewer' }
    })
    expect((await app.inject({ method: 'GET', url: path })).json().canIssueKey).toBe(false)
    expect((await app.inject({ method: 'POST', url: `${path}/keys` })).statusCode).toBe(403)
    expect((await owner.inject({ method: 'DELETE', url: `${ORG}/members/${creator}` })).statusCode).toBe(204)
    expect((await app.inject({ method: 'POST', url: `${path}/keys` })).statusCode).toBe(404)
    expect(await prisma.apiKey.count({ where: { daemonId } })).toBe(1)
  })

  it('requires an organization owner when no daemon creator is recorded', async () => {
    const editor = await makeUser('key-no-creator-editor', 'collaborator')
    const daemonId = randomUUID()
    await seedDaemon(prisma, daemonId)
    const path = `${ORG}/daemons/${daemonId}`
    const app = appAs(editor).app
    expect((await app.inject({ method: 'GET', url: path })).json().canIssueKey).toBe(false)
    expect((await app.inject({ method: 'POST', url: `${path}/keys` })).statusCode).toBe(403)
    expect((await appAs(DEFAULT_OWNER_ID).app.inject({ method: 'POST', url: `${path}/keys` })).statusCode).toBe(201)
  })

  it('a restricted daemon’s keys are hidden from unshared members, but not from organization owners', async () => {
    const other = await makeUser('k-other', 'collaborator')
    const resourceOwner = await makeUser('k-resource-owner', 'owner')
    const otherOwner = await makeUser('k-other-owner', 'owner')
    const D = randomUUID()
    await seedDaemon(prisma, D, {
      visibility: 'restricted',
      sharedWith: [resourceOwner],
      createdByUserId: resourceOwner
    })

    const otherApp = appAs(other).app
    expect((await otherApp.inject({ method: 'GET', url: `${ORG}/daemons/${D}/keys` })).statusCode).toBe(404)
    expect((await otherApp.inject({ method: 'POST', url: `${ORG}/daemons/${D}/keys` })).statusCode).toBe(404)
    expect(
      (await otherApp.inject({ method: 'DELETE', url: `${ORG}/daemons/${D}/keys/${randomUUID()}` })).statusCode
    ).toBe(404)

    // The owner exception is inherited by the derived resource: an unshared owner sees the daemon, so its keys.
    const otherOwnerApp = appAs(otherOwner).app
    expect((await otherOwnerApp.inject({ method: 'GET', url: `${ORG}/daemons/${D}/keys` })).statusCode).toBe(200)
    expect((await otherOwnerApp.inject({ method: 'POST', url: `${ORG}/daemons/${D}/keys` })).statusCode).toBe(201)

    const resourceOwnerApp = appAs(resourceOwner).app
    expect((await resourceOwnerApp.inject({ method: 'GET', url: `${ORG}/daemons/${D}/keys` })).statusCode).toBe(200)
    expect((await resourceOwnerApp.inject({ method: 'POST', url: `${ORG}/daemons/${D}/keys` })).statusCode).toBe(201)
  })
})

describe('reference-write cannot target an invisible agent', () => {
  it('a cron cannot be bound to a restricted agent the caller can’t see (rejected as unknown agentId)', async () => {
    const other = await makeUser('cr-other', 'collaborator')
    const R = randomUUID()
    await seedAgent(prisma, R, { visibility: 'restricted', sharedWith: [DEFAULT_OWNER_ID] })
    const res = await appAs(other).app.inject({
      method: 'PUT',
      url: `${ORG}/crons/${randomUUID()}`,
      payload: { agentId: R, schedule: '0 0 * * *', trigger: 'daily report', enabled: true }
    })
    expect(res.statusCode).toBe(400) // same verdict as a nonexistent id — no existence oracle
  })
})

describe('reference-write cannot target an invisible daemon', () => {
  it('an agent cannot be placed onto a restricted daemon the caller can’t see (404, same as a nonexistent daemon)', async () => {
    const grantee = await makeUser('da-grantee', 'collaborator')
    const other = await makeUser('da-other', 'collaborator')
    const owner = await makeUser('da-owner', 'owner')
    const D = randomUUID()
    await seedDaemon(prisma, D, { visibility: 'restricted', sharedWith: [grantee] })

    const create = (u: string, name: string) =>
      appAs(u).app.inject({
        method: 'POST',
        url: `${ORG}/agents`,
        payload: { name, runtime: 'claude', daemonId: D }
      })

    // Non-granted collaborator: the restricted daemon reads as absent — same 404 as a
    // nonexistent id, so the endpoint is no existence oracle for restricted daemons.
    expect((await create(other, 'da-agent-other')).statusCode).toBe(404)
    // The explicitly shared collaborator can place onto it, and so can an organization owner.
    expect((await create(grantee, 'da-agent-grantee')).statusCode).toBe(201)
    expect((await create(owner, 'da-agent-owner')).statusCode).toBe(201)
  })

  it('an existing agent cannot be moved onto a restricted daemon the caller cannot see', async () => {
    const grantee = await makeUser('move-da-grantee', 'collaborator')
    const other = await makeUser('move-da-other', 'collaborator')
    const D = randomUUID()
    const A = randomUUID()
    await seedDaemon(prisma, D, { visibility: 'restricted', sharedWith: [grantee] })
    await seedAgent(prisma, A, { visibility: 'org' })

    const res = await appAs(other).app.inject({
      method: 'PUT',
      url: `${ORG}/agents/${A}/daemon`,
      payload: { daemonId: D }
    })
    expect(res.statusCode).toBe(404)
    expect(res.json()).toMatchObject({ message: 'daemon not found' })
  })
})

describe('derived visibility — session bodies', () => {
  it('Session body access follows the Session audience even when its Agent is hidden', async () => {
    const other = await makeUser('session-body-other', 'collaborator')
    const daemon = randomUUID()
    await seedDaemon(prisma, daemon)
    const R = randomUUID()
    const session = randomUUID()
    await seedAgent(prisma, R, { daemonId: daemon, visibility: 'restricted', sharedWith: [DEFAULT_OWNER_ID] })
    await prisma.sessionMeta.create({
      data: {
        id: session,
        agentId: R,
        orgId: DEFAULT_ORG_ID,
        platform: 'slack',
        channel: 'C-HR',
        phase: 'start',
        lastActivityAt: new Date()
      }
    })

    const app = appAs(other).app
    expect((await app.inject({ method: 'GET', url: `${ORG}/agents/${R}` })).statusCode).toBe(404)
    for (const path of [`/sessions/${session}/messages`, `/sessions/${session}/tool-body?toolCallId=t1`]) {
      const response = await app.inject({ method: 'GET', url: `${ORG}${path}` })
      expect(response.statusCode).toBe(503)
      expect(response.json()).toMatchObject({ message: 'session has no recorded daemon' })
    }
  })
})

describe('atomic restricted-create (visibility + sharedWith in the create body)', () => {
  it('POST /agents creates restricted in one call; sharedWith is intersected with members', async () => {
    const owner = await makeUser('ac-owner', 'owner')
    const member = await makeUser('ac-member', 'collaborator')
    const other = await makeUser('ac-other', 'collaborator')
    const daemon = randomUUID()
    await seedDaemon(prisma, daemon)

    const res = await appAs(owner).app.inject({
      method: 'POST',
      url: `${ORG}/agents`,
      payload: {
        name: 'restricted-at-birth',
        runtime: 'claude',
        daemonId: daemon,
        visibility: 'restricted',
        sharedWith: [member, 'ghost-not-a-member'] // ghost dropped by the member intersect
      }
    })
    expect(res.statusCode).toBe(201)
    const created = res.json() as { id: string; visibility: string; sharedWith: string[] }
    expect(created.visibility).toBe('restricted')
    expect(created.sharedWith).toEqual([member])

    // Hidden from a non-granted collaborator, visible to the granted member.
    expect((await appAs(other).app.inject({ method: 'GET', url: `${ORG}/agents/${created.id}` })).statusCode).toBe(404)
    expect((await appAs(member).app.inject({ method: 'GET', url: `${ORG}/agents/${created.id}` })).statusCode).toBe(200)
  })

  it('PUT /crons creates restricted in one call; a later content edit never flips sharing', async () => {
    const owner = await makeUser('acc-owner', 'owner')
    const member = await makeUser('acc-member', 'collaborator')
    const daemon = randomUUID()
    await seedDaemon(prisma, daemon)
    const agent = randomUUID()
    await seedAgent(prisma, agent, { daemonId: daemon })
    const cronId = randomUUID()

    const create = await appAs(owner).app.inject({
      method: 'PUT',
      url: `${ORG}/crons/${cronId}`,
      payload: {
        agentId: agent,
        schedule: '0 9 * * *',
        trigger: 'daily',
        enabled: true,
        visibility: 'restricted',
        sharedWith: [member]
      }
    })
    expect(create.statusCode).toBe(200)
    expect((create.json() as { visibility: string; sharedWith: string[] }).visibility).toBe('restricted')
    expect((create.json() as { sharedWith: string[] }).sharedWith).toEqual([member])

    // An EDIT carrying visibility:'org' in the CONTENT body must NOT change sharing —
    // that only moves through PUT /crons/:id/sharing.
    const edit = await appAs(member).app.inject({
      method: 'PUT',
      url: `${ORG}/crons/${cronId}`,
      payload: {
        agentId: agent,
        schedule: '0 10 * * *',
        trigger: 'daily',
        enabled: true,
        visibility: 'org',
        sharedWith: []
      }
    })
    expect(edit.statusCode).toBe(200)
    expect((edit.json() as { visibility: string }).visibility).toBe('restricted')
  })
})
