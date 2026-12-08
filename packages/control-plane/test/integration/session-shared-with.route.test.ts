/**
 * A private session shared with named members (session-visibility.md §3, §4.3, §4.5, §5): the
 * route, the read gates, the lineage cascade and the prune when a member leaves.
 */
import { describe, it, expect, afterEach } from 'vitest'
import { randomUUID } from 'node:crypto'
import { prisma } from '../setup.db.js'
import { seedAgent, seedDaemon, seedSessionMeta } from '../fixtures/seed.js'
import { buildHttpApp, type HttpApp } from '../fakes/build-http.js'
import { PgUserRepo } from '../../src/persistence/repositories/user.repo.js'
import { PgSessionRepo } from '../../src/persistence/repositories/session.repo.js'
import { DEFAULT_ORG_ID } from '../../prisma/seed.js'
import { OrgId, SessionId } from '../../src/domain/ids.js'
import type { OrgMemberRole } from '../../src/persistence/ports.js'

const ORG = `/api/v1/orgs/${DEFAULT_ORG_ID}`
const users = () => new PgUserRepo(prisma)
const opened: HttpApp[] = []

afterEach(async () => {
  await Promise.all(opened.splice(0).map((a) => a.close()))
})

async function makeUser(prefix: string, role: OrgMemberRole): Promise<string> {
  const sub = `${prefix}-${randomUUID()}`
  const email = `${sub}@example.test`
  const { userId } = await users().provisionOidcUser({ oidcSubject: sub, email, emailVerified: true })
  await users().addMemberByEmail(DEFAULT_ORG_ID, email, role)
  return userId
}

function appAs(userId: string): HttpApp {
  const app = buildHttpApp(prisma, { DEFAULT_OWNER_ID: userId })
  opened.push(app)
  return app
}

async function setAudience(as: string, sessionId: string, body: Record<string, unknown>) {
  return appAs(as).app.inject({ method: 'PUT', url: `${ORG}/sessions/${sessionId}/visibility`, payload: body })
}

async function canRead(as: string, sessionId: string): Promise<boolean> {
  const app = appAs(as)
  const detail = (await app.app.inject({ method: 'GET', url: `${ORG}/sessions/${sessionId}` })).statusCode
  const listed = (
    (await app.app.inject({ method: 'GET', url: `${ORG}/sessions?view=flat` })).json() as {
      sessions: Array<{ sessionId: string }>
    }
  ).sessions.some((s) => s.sessionId === sessionId)
  // The list's SQL predicate and the detail's policy must agree on every row.
  expect(listed).toBe(detail === 200)
  return detail === 200
}

async function rowOf(sessionId: string) {
  return prisma.sessionMeta.findUniqueOrThrow({
    where: { id: sessionId },
    select: { visibility: true, ownerIdentity: true, sharedWith: true, visibilityRev: true }
  })
}

async function seedPrivate(owner: string, opts: { parentSessionId?: string; sharedWith?: string[] } = {}) {
  const daemonId = await seedDaemon(prisma, randomUUID())
  const agentId = await seedAgent(prisma, randomUUID(), { daemonId })
  const sessionId = await seedSessionMeta(prisma, `s-shared-${randomUUID()}`, agentId, {
    visibility: 'private',
    ownerIdentity: `user:${owner}`,
    ...opts
  })
  return { agentId, sessionId }
}

describe('a private session shared with named members', () => {
  it('lets the owner set, keep and clear the list, and only listed members read it', async () => {
    const owner = await makeUser('sw-owner', 'collaborator')
    const member = await makeUser('sw-member', 'collaborator')
    const reader = await makeUser('sw-reader', 'viewer')
    const outsider = await makeUser('sw-outsider', 'owner')
    const { sessionId } = await seedPrivate(owner)
    const before = await rowOf(sessionId)

    // The owner's own id and an id that is no current member never land in the list.
    const set = await setAudience(owner, sessionId, {
      visibility: 'private',
      sharedWith: [member, reader, owner, `not-a-member-${randomUUID()}`, member]
    })
    expect(set.statusCode).toBe(200)
    expect(set.json()).toMatchObject({ visibility: 'private', sharedWith: [member, reader].sort(), state: 'applied' })
    // A list change moves no capture gate, so no revision.
    expect((await rowOf(sessionId)).visibilityRev).toBe(before.visibilityRev)

    expect(await canRead(member, sessionId)).toBe(true)
    expect(await canRead(reader, sessionId)).toBe(true)
    expect(await canRead(outsider, sessionId)).toBe(false)
    const detail = (await appAs(member).app.inject({ method: 'GET', url: `${ORG}/sessions/${sessionId}` })).json()
    expect(detail).toMatchObject({
      sharedWith: [member, reader].sort(),
      ownerUserId: owner,
      canChangeVisibility: false
    })

    // Omitted, the stored list is kept.
    expect((await setAudience(owner, sessionId, { visibility: 'private' })).json()).toMatchObject({
      sharedWith: [member, reader].sort()
    })
    // Only the recorded owner changes it: a listed member cannot add themselves another reader.
    expect((await setAudience(member, sessionId, { visibility: 'private', sharedWith: [outsider] })).statusCode).toBe(
      403
    )
    expect((await rowOf(sessionId)).sharedWith).toEqual([member, reader].sort())

    // Removal takes effect on the next read.
    expect((await setAudience(owner, sessionId, { visibility: 'private', sharedWith: [] })).json()).toMatchObject({
      sharedWith: []
    })
    expect(await canRead(member, sessionId)).toBe(false)
    expect(await canRead(reader, sessionId)).toBe(false)
  })

  it('keeps the list while the session is org-visible and restores it on the way back to private', async () => {
    const owner = await makeUser('sw-owner', 'collaborator')
    const member = await makeUser('sw-member', 'collaborator')
    const outsider = await makeUser('sw-outsider', 'collaborator')
    const { sessionId } = await seedPrivate(owner, { sharedWith: [member] })

    expect((await setAudience(owner, sessionId, { visibility: 'org' })).json()).toMatchObject({
      visibility: 'org',
      sharedWith: [member]
    })
    expect(await canRead(outsider, sessionId)).toBe(true)

    expect((await setAudience(owner, sessionId, { visibility: 'private' })).json()).toMatchObject({
      visibility: 'private',
      sharedWith: [member]
    })
    expect(await canRead(member, sessionId)).toBe(true)
    expect(await canRead(outsider, sessionId)).toBe(false)
  })

  it('carries the list to the lineage that follows the session, and refuses a provider-bound row', async () => {
    const owner = await makeUser('sw-owner', 'collaborator')
    const member = await makeUser('sw-member', 'collaborator')
    const own = await makeUser('sw-own', 'collaborator')
    const { agentId, sessionId: root } = await seedPrivate(owner)
    const child = await seedSessionMeta(prisma, `s-child-${randomUUID()}`, agentId, {
      visibility: 'private',
      ownerIdentity: `user:${owner}`,
      parentSessionId: root
    })

    expect((await setAudience(owner, root, { visibility: 'private', sharedWith: [member] })).json()).toMatchObject({
      cascadedSessionIds: [child]
    })
    expect(await canRead(member, child)).toBe(true)

    // A child that arrives later takes the list with its parent's private audience.
    const late = `s-late-${randomUUID()}`
    const { session } = await new PgSessionRepo(prisma).recordMilestone({
      sessionId: SessionId(late),
      parentSessionId: SessionId(root),
      agentId,
      phase: 'start',
      platform: 'dream',
      channel: 'a2a',
      at: new Date(),
      classification: { inherit: true }
    })
    expect(session).toMatchObject({ visibility: 'private', ownerIdentity: `user:${owner}`, sharedWith: [member] })

    // A child its owner changed on its own keeps its own list while the root's changes.
    expect((await setAudience(owner, late, { visibility: 'private', sharedWith: [own] })).statusCode).toBe(200)
    expect((await setAudience(owner, root, { visibility: 'private', sharedWith: [] })).statusCode).toBe(200)
    expect((await rowOf(root)).sharedWith).toEqual([])
    expect(await canRead(member, child)).toBe(false)
    expect((await rowOf(late)).sharedWith).toEqual([own])
    expect(await canRead(own, late)).toBe(true)
    expect(await canRead(member, late)).toBe(false)
    expect(await canRead(own, child)).toBe(false)

    const bound = await seedSessionMeta(prisma, `s-bound-${randomUUID()}`, agentId, {
      visibility: 'private',
      ownerIdentity: `user:${owner}`
    })
    await prisma.sessionMeta.update({
      where: { id: bound },
      data: { externalProvider: 'slack', externalResolution: 'pending', classifiedPolicyRev: 1n }
    })
    expect((await setAudience(owner, bound, { visibility: 'private', sharedWith: [member] })).statusCode).toBe(403)
    expect((await rowOf(bound)).sharedWith).toEqual([])
  })

  it("gives descendants the root's list along with its owner when it tightens", async () => {
    const owner = await makeUser('sw-owner', 'collaborator')
    const member = await makeUser('sw-member', 'collaborator')
    const daemonId = await seedDaemon(prisma, randomUUID())
    const agentId = await seedAgent(prisma, randomUUID(), { daemonId })
    const root = await seedSessionMeta(prisma, `s-root-${randomUUID()}`, agentId, {
      visibility: 'org',
      ownerIdentity: `user:${owner}`
    })
    const child = await seedSessionMeta(prisma, `s-child-${randomUUID()}`, agentId, { parentSessionId: root })

    // Stored while org-visible, in effect once private.
    expect((await setAudience(owner, root, { visibility: 'org', sharedWith: [member] })).statusCode).toBe(200)
    expect((await rowOf(child)).sharedWith).toEqual([])
    expect((await setAudience(owner, root, { visibility: 'private' })).json()).toMatchObject({
      cascadedSessionIds: [child]
    })
    expect(await rowOf(child)).toMatchObject({
      visibility: 'private',
      ownerIdentity: `user:${owner}`,
      sharedWith: [member]
    })
    expect(await canRead(member, child)).toBe(true)
  })

  it('removes a departing member from every session list', async () => {
    const owner = await makeUser('sw-owner', 'owner')
    const member = await makeUser('sw-member', 'collaborator')
    const stays = await makeUser('sw-stays', 'collaborator')
    const { sessionId } = await seedPrivate(owner, { sharedWith: [member, stays].sort() })

    await users().removeMember(DEFAULT_ORG_ID, member, owner)

    expect((await rowOf(sessionId)).sharedWith).toEqual([stays])
  })

  it('stores nothing for a member who left before the list write took its locks', async () => {
    const owner = await makeUser('sw-owner', 'owner')
    const member = await makeUser('sw-member', 'collaborator')
    const stays = await makeUser('sw-stays', 'collaborator')
    const { sessionId } = await seedPrivate(owner)

    // The route resolved the list while the member was still here; the removal commits before the write.
    await users().removeMember(DEFAULT_ORG_ID, member, owner)
    await new PgSessionRepo(prisma).setVisibility(OrgId(DEFAULT_ORG_ID), SessionId(sessionId), 'private', undefined, {
      sharedWith: [member, stays],
      actorUserId: owner
    })

    expect((await rowOf(sessionId)).sharedWith).toEqual([stays])
  })
})
