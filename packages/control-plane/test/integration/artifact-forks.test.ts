// Who may update an artifact, and forks (artifacts.md §7.4, D28), against real Postgres.
import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import type { AgentReadAccessOk, ArtifactInitiator, ArtifactPublishBeginOk } from '@agentconnect.md/protocol'
import { prisma } from '../setup.db.js'
import { buildHttpApp, type HttpApp } from '../fakes/build-http.js'
import {
  agentAndSession,
  harness,
  makeUser,
  manifestOf,
  newSession,
  ORG_OWNER,
  publish
} from '../fixtures/artifacts.js'
import { ArtifactRefusal, type ArtifactServiceDeps } from '../../src/artifacts/service.js'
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

const refusal = async (p: Promise<unknown>) => {
  const err = await p.catch((e: unknown) => e)
  expect(err).toBeInstanceOf(ArtifactRefusal)
  return err as ArtifactRefusal
}

const pending = (ok: ArtifactPublishBeginOk) => {
  if (ok.state !== 'pending') throw new Error('expected a pending revision')
  return ok
}

/** Members, chat links, a channel's members and triggers, wired into one service. */
async function world(opts: { crons?: (ids: People) => CronRecord[]; orgBytesLimit?: number } = {}) {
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
    memberAccess: async (_orgId, principal, artifact) => ({
      identitySet: new Set([`user:${principal.userId}`]),
      ...(inChannel.has(principal.userId) && artifact.externalScopeId
        ? {
            externalAccess: {
              policies: [{ provider: 'slack', readFenceRev: null }],
              allowedScopes: [{ id: artifact.externalScopeId, aclRevision: 0n }],
              decisionAt: new Date()
            }
          }
        : {})
    }),
    hooks: { get: async (_orgId, hookId) => hooks.get(hookId) ?? null },
    ...(opts.orgBytesLimit !== undefined ? { orgBytesLimit: async () => opts.orgBytesLimit! } : {})
  }
  const h = harness(opts.crons?.(people) ?? [], undefined, extra)
  return { h, ...people, inChannel, hooks }
}
type People = { dana: string; bob: string }

/** A Slack channel conversation shared with outsiders: an `external` session of a settled scope. */
async function channelSession(agentId: string): Promise<{ sessionId: string; scopeId: string }> {
  const scope = await prisma.externalScope.create({
    data: {
      orgId: DEFAULT_ORG_ID,
      provider: 'slack',
      realmKey: 'T-EXAMPLE',
      resourceKind: 'channel',
      resourceKey: `C-${randomUUID()}`
    }
  })
  const sessionId = await newSession(agentId)
  await prisma.sessionMeta.update({
    where: { id: sessionId },
    data: {
      visibility: 'external',
      externalProvider: 'slack',
      externalScopeId: scope.id,
      externalResolution: 'settled',
      classifiedPolicyRev: 1n
    }
  })
  return { sessionId, scopeId: scope.id }
}

const artifactRow = (id: string) => prisma.artifact.findUniqueOrThrow({ where: { id } })
const revisionCount = (artifactId: string) => prisma.artifactRevision.count({ where: { artifactId } })

describe('who may update an artifact (artifacts.md §7.4)', () => {
  it('lands a member’s update who can view it, and an organization owner’s even without a view', async () => {
    const { h, dana, bob } = await world()
    const { agent, sessionId } = await agentAndSession()
    const first = await publish(h, agent, sessionId, { initiator: console_(dana) })
    const byBob = await publish(h, agent, sessionId, { artifactId: first.artifactId, initiator: console_(bob) })
    expect(byBob).toMatchObject({ artifactId: first.artifactId, revision: 2 })
    expect(byBob).not.toHaveProperty('forkedFrom')
    // A linked chat member is that member.
    const byChat = await publish(h, agent, sessionId, { artifactId: first.artifactId, initiator: chat('U-bob') })
    expect(byChat).toMatchObject({ artifactId: first.artifactId, revision: 3 })

    // Dana's private artifact, which an organization owner cannot view, still takes the owner's update.
    const danaPrivate = await newSession(agent.id, { visibility: 'private', ownerIdentity: `user:${dana}` })
    const mine = await publish(h, agent, danaPrivate, { initiator: console_(dana) })
    const byOwner = await publish(h, agent, danaPrivate, { artifactId: mine.artifactId, initiator: ORG_OWNER })
    expect(byOwner).toMatchObject({ artifactId: mine.artifactId, revision: 2 })
    expect(await prisma.artifact.count({ where: { forkedFromArtifactId: { not: null } } })).toBe(0)
  })

  it('lands a channel member’s update in a shared channel conversation, and refuses an unlinked sender there', async () => {
    const { h, dana, bob, inChannel } = await world()
    const { agent } = await agentAndSession()
    const { sessionId, scopeId } = await channelSession(agent.id)
    const first = await publish(h, agent, sessionId, { initiator: chat('U-dana') })
    expect(await artifactRow(first.artifactId)).toMatchObject({
      visibility: 'external',
      externalScopeId: scopeId,
      ownerIdentity: `user:${dana}`
    })
    inChannel.add(bob)
    expect(
      await publish(h, agent, sessionId, { artifactId: first.artifactId, initiator: chat('U-bob') })
    ).toMatchObject({ artifactId: first.artifactId, revision: 2 })

    const err = await refusal(
      h.service.begin(DEFAULT_ORG_ID, agent, {
        agentId: agent.id,
        sessionId,
        artifactId: first.artifactId,
        replace: true,
        manifest: manifestOf(['index.html', '<p>guest</p>']),
        idempotencyKey: `key-${randomUUID()}`,
        network: 'cluster',
        initiator: chat('U-guest')
      })
    )
    expect([err.reason, err.details.who]).toEqual(['cannot-change', 'unlinked'])
    expect(await revisionCount(first.artifactId)).toBe(2)
  })

  it('forks a member’s update who cannot view it, leaving the original, its revisions and links untouched', async () => {
    const { h, dana, bob } = await world()
    const { agent } = await agentAndSession()
    const { sessionId, scopeId } = await channelSession(agent.id)
    const source = await publish(h, agent, sessionId, { initiator: chat('U-dana') })
    const link = await h.service.share(DEFAULT_ORG_ID, {
      agentId: agent.id,
      sessionId,
      artifactId: source.artifactId,
      audience: 'org',
      initiator: console_(dana)
    })
    // Dana moves it on to revision 2, so Bob's base of revision 1 is stale; a fork compares no base.
    await publish(h, agent, sessionId, { artifactId: source.artifactId, initiator: console_(dana) })
    const req = {
      agentId: agent.id,
      sessionId,
      artifactId: source.artifactId,
      baseRevision: 1,
      manifest: manifestOf(['index.html', '<p>bob</p>']),
      idempotencyKey: `key-${randomUUID()}`,
      network: 'cluster' as const,
      initiator: chat('U-bob')
    }
    const begun = pending(await h.service.begin(DEFAULT_ORG_ID, agent, req))
    expect(begun.artifactId).not.toBe(source.artifactId)
    expect(begun.revision).toBe(1)
    expect(begun.forkedFrom).toEqual({ artifactId: source.artifactId, revision: 1, title: 'Weekly report' })
    // A retry answers the same fork.
    expect(pending(await h.service.begin(DEFAULT_ORG_ID, agent, req))).toMatchObject({
      artifactId: begun.artifactId,
      forkedFrom: { artifactId: source.artifactId, revision: 1 }
    })
    h.upload(begun)
    const done = await h.service.complete(DEFAULT_ORG_ID, {
      agentId: agent.id,
      artifactId: begun.artifactId,
      revision: 1
    })
    expect(done).toMatchObject({
      artifactId: begun.artifactId,
      revision: 1,
      title: 'Weekly report',
      audience: { visibility: 'external', externalProvider: 'slack', owned: true },
      forkedFrom: { artifactId: source.artifactId, revision: 1, title: 'Weekly report' }
    })
    // A ready replay answers it too.
    expect(await h.service.begin(DEFAULT_ORG_ID, agent, req)).toMatchObject({
      state: 'ready',
      artifactId: begun.artifactId,
      forkedFrom: { artifactId: source.artifactId }
    })

    // §6.1 for the session and turn that published it: Bob owns it, with the channel's audience.
    expect(await artifactRow(begun.artifactId)).toMatchObject({
      ownerIdentity: `user:${bob}`,
      visibility: 'external',
      externalScopeId: scopeId,
      originSessionId: sessionId,
      producedByAgentId: agent.id,
      latestRevision: 1,
      forkedFromArtifactId: source.artifactId,
      forkedFromRevision: 1
    })
    const forkRevision = await prisma.artifactRevision.findFirstOrThrow({ where: { artifactId: begun.artifactId } })
    expect(forkRevision).toMatchObject({ number: 1, state: 'ready', baseRevision: null, initiatedBy: `user:${bob}` })
    expect(await prisma.artifactShare.count({ where: { artifactId: begun.artifactId } })).toBe(0)

    // The original kept its revisions, its latest and its link.
    expect(await artifactRow(source.artifactId)).toMatchObject({
      latestRevision: 2,
      revisionCounter: 2,
      forkedFromArtifactId: null
    })
    expect(await revisionCount(source.artifactId)).toBe(2)
    expect(await prisma.artifactShare.findUniqueOrThrow({ where: { id: link.shareId } })).toMatchObject({
      artifactId: source.artifactId,
      revisionNumber: 1,
      revokedAt: null
    })

    // A replacement forks from the latest at begin; a later update to Bob's own fork lands on it.
    const replaced = await publish(h, agent, sessionId, { artifactId: source.artifactId, initiator: chat('U-bob') })
    expect(replaced).toMatchObject({ revision: 1, forkedFrom: { artifactId: source.artifactId, revision: 2 } })
    expect(replaced.artifactId).not.toBe(begun.artifactId)
  })

  it('refuses a non-member’s, an unlinked sender’s, a bot’s and an unnamed turn’s update, with no fork', async () => {
    const { h, dana } = await world()
    const { agent, sessionId } = await agentAndSession()
    const first = await publish(h, agent, sessionId, { initiator: console_(dana) })
    const cases: Array<[ArtifactInitiator | undefined, string]> = [
      [console_(randomUUID()), 'non-member'],
      [chat('U-stranger'), 'unlinked'],
      [chat('U-bot'), 'non-member'],
      [undefined, 'non-member']
    ]
    for (const [initiator, who] of cases) {
      const err = await refusal(
        h.service.begin(DEFAULT_ORG_ID, agent, {
          agentId: agent.id,
          sessionId,
          artifactId: first.artifactId,
          baseRevision: 1,
          manifest: manifestOf(['index.html', '<p>no</p>']),
          idempotencyKey: `key-${randomUUID()}`,
          network: 'cluster',
          ...(initiator ? { initiator } : {})
        })
      )
      expect([err.reason, err.code, err.retryable, err.details], who).toEqual([
        'cannot-change',
        'SCOPE_DENIED',
        false,
        { who }
      ])
    }
    expect(await prisma.artifact.count({ where: { originSessionId: sessionId } })).toBe(1)
    expect(await revisionCount(first.artifactId)).toBe(1)
  })

  it('still publishes a non-member’s new artifact, ownerless, as before', async () => {
    const { h } = await world()
    const { agent, sessionId } = await agentAndSession()
    const created = await publish(h, agent, sessionId, { initiator: chat('U-stranger') })
    expect(created).toMatchObject({ revision: 1, audience: { visibility: 'org', owned: false } })
    expect(created).not.toHaveProperty('forkedFrom')
    expect(await artifactRow(created.artifactId)).toMatchObject({ ownerIdentity: null, forkedFromArtifactId: null })
  })

  it('updates as a cron or hook’s creator, and refuses one whose creator cannot view it or has left', async () => {
    const ids = { viewer: randomUUID(), outsider: randomUUID(), orphaned: randomUUID(), departed: randomUUID() }
    const departed = await makeUser(`fork-departed-${randomUUID()}`, 'collaborator')
    const { h, dana, hooks } = await world({
      crons: ({ dana, bob }) =>
        [
          { id: ids.viewer, createdByUserId: dana },
          { id: ids.outsider, createdByUserId: bob },
          { id: ids.orphaned, createdByUserId: null },
          { id: ids.departed, createdByUserId: departed }
        ].map((c) => ({ ...c, orgId: DEFAULT_ORG_ID, targetChannel: '#reports' }) as unknown as CronRecord)
    })
    const { agent } = await agentAndSession()
    const { sessionId } = await channelSession(agent.id)
    const first = await publish(h, agent, sessionId, { initiator: chat('U-dana') })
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
        initiator: { kind: 'cron', cronId: ids.viewer }
      })
    ).toMatchObject({ artifactId: first.artifactId, revision: 2 })
    expect(
      await publish(h, agent, sessionId, { artifactId: first.artifactId, initiator: { kind: 'hook', hookId } })
    ).toMatchObject({ artifactId: first.artifactId, revision: 3 })
    for (const cronId of [ids.outsider, ids.orphaned, ids.departed, randomUUID()]) {
      const err = await refusal(
        h.service.begin(DEFAULT_ORG_ID, agent, {
          agentId: agent.id,
          sessionId,
          artifactId: first.artifactId,
          replace: true,
          manifest: manifestOf(['index.html', '<p>cron</p>']),
          idempotencyKey: `key-${randomUUID()}`,
          network: 'cluster',
          initiator: { kind: 'cron', cronId }
        })
      )
      expect([err.reason, err.details.who]).toEqual(['cannot-change', 'trigger-creator'])
    }
    expect(await prisma.artifact.count({ where: { forkedFromArtifactId: first.artifactId } })).toBe(0)
    expect(await revisionCount(first.artifactId)).toBe(3)
  })

  it('holds a fork to the organization total', async () => {
    const manifest = manifestOf(['index.html', 'x'.repeat(600)])
    const { h } = await world({ orgBytesLimit: 1000 })
    const { agent } = await agentAndSession()
    const { sessionId } = await channelSession(agent.id)
    const source = await publish(h, agent, sessionId, { initiator: chat('U-dana'), manifest })
    const err = await refusal(
      h.service.begin(DEFAULT_ORG_ID, agent, {
        agentId: agent.id,
        sessionId,
        artifactId: source.artifactId,
        baseRevision: 1,
        manifest,
        idempotencyKey: `key-${randomUUID()}`,
        network: 'cluster',
        initiator: chat('U-bob')
      })
    )
    expect(err.reason).toBe('org-limit')
    expect(await prisma.artifact.count({ where: { forkedFromArtifactId: source.artifactId } })).toBe(0)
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
