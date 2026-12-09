// Who may update an artifact, the refusals that replaced automatic forks, and forks in the reads (artifacts.md §7.2, §7.4), against real Postgres.
import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import type { AgentReadAccessOk, ArtifactInitiator } from '@agentconnect.md/protocol'
import { prisma } from '../setup.db.js'
import { buildHttpApp, type HttpApp } from '../fakes/build-http.js'
import {
  agentAndSession,
  channelSession,
  harness,
  makeUser,
  manifestOf,
  newSession,
  ORG_OWNER,
  publish
} from '../fixtures/artifacts.js'
import { ArtifactRefusal, type ArtifactServiceDeps } from '../../src/artifacts/service.js'
import { withEntry } from '../../src/authorization/artifact-roles.js'
import { PgArtifactRepo, PgUserRepo } from '../../src/persistence/index.js'
import type { CronRecord, HookRecord } from '../../src/persistence/ports.js'
import { DEFAULT_ORG_ID, DEFAULT_OWNER_ID } from '../../prisma/seed.js'

const ORG = `/api/v1/orgs/${DEFAULT_ORG_ID}`
const INTEGRATION = randomUUID()

const opened: HttpApp[] = []
afterEach(async () => {
  await Promise.all(opened.splice(0).map((a) => a.close()))
})

const console_ = (userId: string): ArtifactInitiator => ({ kind: 'console', userId })
const chat = (memberId: string): ArtifactInitiator => ({ kind: 'chat', integrationId: INTEGRATION, memberId })

const refusal = async (p: Promise<unknown>, label?: string) => {
  const err = await p.catch((e: unknown) => e)
  expect(err, label).toBeInstanceOf(ArtifactRefusal)
  return err as ArtifactRefusal
}

/** Members, chat links, a channel's members and triggers, wired into one service. */
async function world(opts: { crons?: (ids: People) => CronRecord[] } = {}) {
  const dana = await makeUser(`fork-dana-${randomUUID()}`, 'collaborator')
  const bob = await makeUser(`fork-bob-${randomUUID()}`, 'collaborator')
  const people = { dana, bob }
  // Chat members linked to console members; `U-bot` is a bot the CP cannot place, anyone else is unlinked.
  const links = new Map([
    ['U-dana', dana],
    ['U-bob', bob]
  ])
  // Members the channel's provider lets view what it holds.
  const inChannel = new Set([dana])
  const hooks = new Map<string, HookRecord>()
  const extra: Partial<ArtifactServiceDeps> = {
    readAccess: async (req): Promise<AgentReadAccessOk> => {
      const memberId = 'memberId' in req.asker ? req.asker.memberId : ''
      const userId = links.get(memberId)
      if (userId) return { asker: 'linked', consoleUserId: userId, visibleSessionIds: [] }
      return { asker: memberId === 'U-bot' ? 'unidentifiable' : 'unlinked', visibleSessionIds: [] }
    },
    // The bot's workspace names a sender `slack:T-EXAMPLE:<member>`; a bot it cannot place has no identity.
    chatIdentity: async (_agentId, _integrationId, memberId) =>
      memberId === 'U-bot' ? null : `slack:T-EXAMPLE:${memberId}`,
    memberAccess: async (_orgId, principal, subjects) => {
      const scopes = subjects.flatMap((subject) => (subject.visibility === 'external' ? [subject.externalScopeId] : []))
      return {
        identitySet: new Set([`user:${principal.userId}`]),
        ...(inChannel.has(principal.userId) && scopes.length > 0
          ? {
              externalAccess: {
                policies: [{ provider: 'slack', readFenceRev: null }],
                allowedScopes: scopes.map((id) => ({ id, aclRevision: 0n })),
                decisionAt: new Date()
              }
            }
          : {})
      }
    },
    hooks: { get: async (_orgId, hookId) => hooks.get(hookId) ?? null }
  }
  const h = harness(opts.crons?.(people) ?? [], undefined, extra)
  return { h, ...people, inChannel, hooks }
}
type People = { dana: string; bob: string }

const repo = new PgArtifactRepo(prisma)
const artifactRow = (id: string) => prisma.artifact.findUniqueOrThrow({ where: { id } })
const revisionCount = (artifactId: string) => prisma.artifactRevision.count({ where: { artifactId } })
const makeEditor = (artifactId: string, userId: string) =>
  repo.changeSharing(DEFAULT_ORG_ID, artifactId, (state) => ({
    ...state,
    entries: withEntry(state.entries, { principal: { kind: 'identity', identity: `user:${userId}` }, role: 'editor' })
  }))
const displayName = async (userId: string) => {
  const member = await new PgUserRepo(prisma).activeMember(DEFAULT_ORG_ID, userId)
  return member?.displayName ?? member?.email
}

/** An update of `artifactId` that replaces the latest revision, as the daemon begins it. */
const update = (
  agentId: string,
  sessionId: string,
  artifactId: string,
  initiator: ArtifactInitiator | undefined,
  idempotencyKey = `key-${randomUUID()}`
) => ({
  agentId,
  sessionId,
  artifactId,
  replace: true as const,
  manifest: manifestOf(['index.html', '<p>update</p>']),
  idempotencyKey,
  network: 'cluster' as const,
  ...(initiator ? { initiator } : {})
})

describe('who may update an artifact (artifacts.md §7.2)', () => {
  it('lands an editor’s and the owner’s update through any agent, and refuses a viewer until made an editor', async () => {
    const { h, dana, bob } = await world()
    const { agent, sessionId } = await agentAndSession()
    const first = await publish(h, agent, sessionId, { initiator: console_(dana) })
    // The owner, from another agent's session (D30).
    const other = await agentAndSession()
    expect(
      await publish(h, other.agent, other.sessionId, { artifactId: first.artifactId, initiator: chat('U-dana') })
    ).toMatchObject({ artifactId: first.artifactId, revision: 2 })

    // Bob views it through the organization tier, so his update is refused.
    const viewer = await refusal(
      h.service.begin(DEFAULT_ORG_ID, agent, update(agent.id, sessionId, first.artifactId, console_(bob)))
    )
    expect([viewer.reason, viewer.details.who]).toEqual(['cannot-change', 'viewer'])

    // Once Dana makes him an editor, his update lands, through any agent and his chat identity too.
    await makeEditor(first.artifactId, bob)
    expect(
      await publish(h, agent, sessionId, { artifactId: first.artifactId, initiator: console_(bob) })
    ).toMatchObject({ artifactId: first.artifactId, revision: 3 })
    expect(
      await publish(h, other.agent, other.sessionId, { artifactId: first.artifactId, initiator: chat('U-bob') })
    ).toMatchObject({ artifactId: first.artifactId, revision: 4 })
    const producers = await prisma.artifactRevision.findMany({
      where: { artifactId: first.artifactId },
      orderBy: { number: 'asc' },
      select: { producedByAgentId: true, initiatedBy: true }
    })
    expect(producers).toEqual([
      { producedByAgentId: agent.id, initiatedBy: `user:${dana}` },
      { producedByAgentId: other.agentId, initiatedBy: `user:${dana}` },
      { producedByAgentId: agent.id, initiatedBy: `user:${bob}` },
      { producedByAgentId: other.agentId, initiatedBy: `user:${bob}` }
    ])
    expect(await prisma.artifact.count({ where: { forkedFromArtifactId: first.artifactId } })).toBe(0)
  })

  it('gives an organization owner no update of a member’s Restricted artifact, which they cannot view', async () => {
    const { h, dana } = await world()
    const { agent } = await agentAndSession()
    const danaPrivate = await newSession(agent.id, { visibility: 'private', ownerIdentity: `user:${dana}` })
    const mine = await publish(h, agent, danaPrivate)
    const err = await refusal(
      h.service.begin(DEFAULT_ORG_ID, agent, update(agent.id, danaPrivate, mine.artifactId, ORG_OWNER))
    )
    expect(err.reason).toBe('not-found')
    expect(await revisionCount(mine.artifactId)).toBe(1)
  })

  it('lets a channel’s members view a new artifact but change it only once the owner makes the tier Editor', async () => {
    const { h, dana, bob, inChannel } = await world()
    const { agent } = await agentAndSession()
    const { sessionId, scopeId } = await channelSession(agent.id)
    const first = await publish(h, agent, sessionId, { initiator: chat('U-dana') })
    expect(await artifactRow(first.artifactId)).toMatchObject({
      ownerIdentity: `user:${dana}`,
      generalAccess: 'conversation',
      generalAccessRole: 'viewer',
      externalScopeId: scopeId
    })
    inChannel.add(bob)
    // Bob can fetch it (D37), but not change it.
    expect(
      (
        await h.service.fetch(DEFAULT_ORG_ID, {
          agentId: agent.id,
          sessionId,
          artifactId: first.artifactId,
          network: 'cluster',
          initiator: chat('U-bob')
        })
      ).revision
    ).toBe(1)
    const err = await refusal(
      h.service.begin(DEFAULT_ORG_ID, agent, update(agent.id, sessionId, first.artifactId, chat('U-bob')))
    )
    expect([err.reason, err.details.who]).toEqual(['cannot-change', 'viewer'])

    await prisma.artifact.update({ where: { id: first.artifactId }, data: { generalAccessRole: 'editor' } })
    expect(
      await publish(h, agent, sessionId, { artifactId: first.artifactId, initiator: chat('U-bob') })
    ).toMatchObject({ artifactId: first.artifactId, revision: 2 })
    // A member who left the channel loses what the tier gave them.
    inChannel.delete(bob)
    expect(
      (
        await refusal(
          h.service.begin(DEFAULT_ORG_ID, agent, update(agent.id, sessionId, first.artifactId, chat('U-bob')))
        )
      ).reason
    ).toBe('not-found')
    expect(await revisionCount(first.artifactId)).toBe(2)
  })

  it('refuses a viewer’s update with the owner named, and saves nothing as a fork (§7.4)', async () => {
    const { h, dana, bob, inChannel } = await world()
    const { agent } = await agentAndSession()
    const { sessionId } = await channelSession(agent.id)
    inChannel.add(bob)
    const source = await publish(h, agent, sessionId, { initiator: chat('U-dana') })
    const link = await h.service.share(DEFAULT_ORG_ID, {
      agentId: agent.id,
      sessionId,
      artifactId: source.artifactId,
      kind: 'latest',
      audience: 'org',
      initiator: console_(dana)
    })
    await publish(h, agent, sessionId, { artifactId: source.artifactId, initiator: console_(dana) })
    const req = { ...update(agent.id, sessionId, source.artifactId, chat('U-bob')), baseRevision: 1 }
    const { replace: _replace, ...onBase } = req
    const err = await refusal(h.service.begin(DEFAULT_ORG_ID, agent, onBase))
    expect([err.reason, err.code, err.retryable, err.details]).toEqual([
      'cannot-change',
      'SCOPE_DENIED',
      false,
      { who: 'viewer', ownerName: await displayName(dana) }
    ])
    expect(err.message).toContain('can only view this artifact; nothing was published')
    expect(err.message).toContain(`its owner, ${await displayName(dana)}, has to give them edit access`)
    // A retry of the same key is refused the same way.
    expect((await refusal(h.service.begin(DEFAULT_ORG_ID, agent, onBase))).details).toEqual({
      who: 'viewer',
      ownerName: await displayName(dana)
    })

    // Nothing new exists, and the original kept its revisions, its latest and its link.
    expect(await prisma.artifact.count({ where: { originSessionId: sessionId } })).toBe(1)
    expect(await prisma.artifact.count({ where: { forkedFromArtifactId: source.artifactId } })).toBe(0)
    expect(await artifactRow(source.artifactId)).toMatchObject({ latestRevision: 2, revisionCounter: 2 })
    expect(await prisma.artifactShare.findUniqueOrThrow({ where: { id: link.shareId } })).toMatchObject({
      artifactId: source.artifactId,
      kind: 'latest',
      revokedAt: null
    })
  })

  it('refuses a non-member’s, an unlinked sender’s, a bot’s and an ownerless session’s update', async () => {
    const { h, dana } = await world()
    const { agent, sessionId } = await agentAndSession()
    const first = await publish(h, agent, sessionId, { initiator: console_(dana) })
    const ownerless = await newSession(agent.id, { ownerIdentity: null })
    const cases: Array<[string, string, ArtifactInitiator | undefined, string]> = [
      ['a console id that is no member', sessionId, console_(randomUUID()), 'non-member'],
      ['an unlinked sender', sessionId, chat('U-stranger'), 'unlinked'],
      ['a bot the CP cannot place', sessionId, chat('U-bot'), 'non-member'],
      ['no initiator in a session tied to no person', ownerless, undefined, 'nobody']
    ]
    for (const [label, sid, initiator, who] of cases) {
      const err = await refusal(
        h.service.begin(DEFAULT_ORG_ID, agent, update(agent.id, sid, first.artifactId, initiator)),
        label
      )
      expect([err.reason, err.code, err.retryable, err.details], label).toEqual([
        'cannot-change',
        'SCOPE_DENIED',
        false,
        { who }
      ])
    }
    expect(await prisma.artifact.count({ where: { producedByAgentId: agent.id } })).toBe(1)
    expect(await revisionCount(first.artifactId)).toBe(1)
  })

  it('makes an unlinked sender’s new artifact theirs under their chat identity, and gives them nothing that exists', async () => {
    const { h } = await world()
    const { agent } = await agentAndSession()
    const { sessionId } = await channelSession(agent.id)
    const created = await publish(h, agent, sessionId, { initiator: chat('U-guest') })
    expect(created).toMatchObject({ revision: 1, audience: { visibility: 'external', owned: true } })
    expect(await artifactRow(created.artifactId)).toMatchObject({
      ownerIdentity: 'slack:T-EXAMPLE:U-guest',
      generalAccess: 'conversation',
      generalAccessRole: 'viewer',
      forkedFromArtifactId: null
    })
    const revision = await prisma.artifactRevision.findFirstOrThrow({ where: { artifactId: created.artifactId } })
    expect(revision.initiatedBy).toBe('slack:T-EXAMPLE:U-guest')

    // Until they link, even their own artifact is out of reach (§7.2).
    const asGuest = { agentId: agent.id, sessionId, artifactId: created.artifactId, initiator: chat('U-guest') }
    const fetched = await refusal(h.service.fetch(DEFAULT_ORG_ID, { ...asGuest, network: 'cluster' }))
    expect([fetched.reason, fetched.message]).toEqual([
      'no-member-authority',
      expect.stringContaining('has not linked their chat account')
    ])
    const changed = await refusal(
      h.service.begin(DEFAULT_ORG_ID, agent, update(agent.id, sessionId, created.artifactId, chat('U-guest')))
    )
    expect([changed.reason, changed.details.who]).toEqual(['cannot-change', 'unlinked'])
    expect(
      (await h.service.list(DEFAULT_ORG_ID, { agentId: agent.id, sessionId, initiator: chat('U-guest') })).artifacts
    ).toEqual([])
    expect(await revisionCount(created.artifactId)).toBe(1)
  })

  it('acts as a cron or hook’s creator, and refuses one whose creator only views it, was removed or has left', async () => {
    const ids = { editor: randomUUID(), viewer: randomUUID(), orphaned: randomUUID(), departed: randomUUID() }
    const departed = await makeUser(`fork-departed-${randomUUID()}`, 'collaborator')
    const { h, dana, hooks } = await world({
      crons: ({ dana, bob }) =>
        [
          { id: ids.editor, createdByUserId: dana },
          { id: ids.viewer, createdByUserId: bob },
          { id: ids.orphaned, createdByUserId: null },
          { id: ids.departed, createdByUserId: departed }
        ].map((c) => ({ ...c, orgId: DEFAULT_ORG_ID, targetChannel: '#reports' }) as unknown as CronRecord)
    })
    const { agent, sessionId } = await agentAndSession()
    const first = await publish(h, agent, sessionId, { initiator: console_(dana) })
    await makeEditor(first.artifactId, departed)
    await prisma.membership.deleteMany({ where: { userId: departed } })
    const hookId = randomUUID()
    hooks.set(hookId, {
      id: hookId,
      orgId: DEFAULT_ORG_ID,
      agentId: agent.id,
      createdByUserId: dana,
      targetChannel: null
    } as unknown as HookRecord)

    expect(
      await publish(h, agent, sessionId, {
        artifactId: first.artifactId,
        initiator: { kind: 'cron', cronId: ids.editor }
      })
    ).toMatchObject({ artifactId: first.artifactId, revision: 2 })
    expect(
      await publish(h, agent, sessionId, { artifactId: first.artifactId, initiator: { kind: 'hook', hookId } })
    ).toMatchObject({ artifactId: first.artifactId, revision: 3 })
    const cases: Array<[string, string, string]> = [
      ['a creator who only views it', ids.viewer, 'viewer'],
      ['a creator who was removed', ids.orphaned, 'trigger-creator'],
      ['a creator who left the organization', ids.departed, 'trigger-creator'],
      ['a cron that no longer exists', randomUUID(), 'trigger-creator']
    ]
    for (const [label, cronId, who] of cases) {
      const err = await refusal(
        h.service.begin(DEFAULT_ORG_ID, agent, update(agent.id, sessionId, first.artifactId, { kind: 'cron', cronId })),
        label
      )
      expect([err.reason, err.details.who], label).toEqual(['cannot-change', who])
    }
    expect(await prisma.artifact.count({ where: { forkedFromArtifactId: first.artifactId } })).toBe(0)
    expect(await revisionCount(first.artifactId)).toBe(3)
  })
})

describe('forks in the artifact reads (artifacts.md §7.4, §11.5)', () => {
  function appAs(userId: string, service: ReturnType<typeof harness>['service']): HttpApp {
    const app = buildHttpApp(prisma, { DEFAULT_OWNER_ID: userId }, undefined, undefined, { artifacts: service })
    opened.push(app)
    return app
  }

  it('names the source of a fork, with its title only for a caller who can view it', async () => {
    const h = harness()
    const dana = await makeUser(`fork-read-dana-${randomUUID()}`, 'collaborator')
    const { agent, sessionId } = await agentAndSession()
    const danaPrivate = await newSession(agent.id, { visibility: 'private', ownerIdentity: `user:${dana}` })
    const open = await publish(h, agent, sessionId, { initiator: ORG_OWNER })
    const hidden = await publish(h, agent, danaPrivate, { initiator: console_(dana) })
    const gone = await publish(h, agent, sessionId, { initiator: ORG_OWNER })
    // Three org artifacts published in the session, recorded as forks of each source.
    const forks = await Promise.all(
      [open, hidden, gone].map(() => publish(h, agent, sessionId, { initiator: ORG_OWNER }))
    )
    await Promise.all(
      [open, hidden, gone].map((source, i) =>
        prisma.artifact.update({
          where: { id: forks[i]!.artifactId },
          data: { forkedFromArtifactId: source.artifactId, forkedFromRevision: 1, title: `Fork ${i}` }
        })
      )
    )
    await h.service.deleteArtifact(DEFAULT_ORG_ID, gone.artifactId)
    const expected = [
      { artifactId: open.artifactId, revision: 1, title: 'Weekly report' },
      { artifactId: hidden.artifactId, revision: 1, title: null },
      { artifactId: gone.artifactId, revision: 1, title: null }
    ]

    const app = appAs(DEFAULT_OWNER_ID, h.service).app
    for (const [i, fork] of forks.entries()) {
      const got = await app.inject({ method: 'GET', url: `${ORG}/artifacts/${fork.artifactId}` })
      expect(got.json().forkedFrom).toEqual(expected[i])
    }
    const byTitle = (rows: Array<{ title: string; forkedFrom: unknown }>) =>
      Object.fromEntries(rows.map((row) => [row.title, row.forkedFrom]))
    const session = await app.inject({ method: 'GET', url: `${ORG}/sessions/${sessionId}/artifacts` })
    const listed = await app.inject({ method: 'GET', url: `${ORG}/artifacts` })
    for (const rows of [session.json().artifacts, listed.json().artifacts]) {
      expect(byTitle(rows)).toMatchObject({ 'Fork 0': expected[0], 'Fork 1': expected[1], 'Fork 2': expected[2] })
      expect(byTitle(rows)['Weekly report']).toBeNull()
    }
    // Dana can view her own artifact, so her read of the same fork carries its title.
    const asDana = await appAs(dana, h.service).app.inject({
      method: 'GET',
      url: `${ORG}/artifacts/${forks[1]!.artifactId}`
    })
    expect(asDana.json().forkedFrom).toEqual({ artifactId: hidden.artifactId, revision: 1, title: 'Weekly report' })
  })
})
