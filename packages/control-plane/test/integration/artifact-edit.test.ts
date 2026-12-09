// Editing with the agent (artifacts.md §11.7, D29, D49): the button state on the reads, and the fork made at the click.
import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import { prisma } from '../setup.db.js'
import { buildHttpApp, type HttpApp } from '../fakes/build-http.js'
import { seedAgent, seedSessionMeta } from '../fixtures/seed.js'
import { agentAndSession, harness, hex, makeUser, manifestOf, publish, T0 } from '../fixtures/artifacts.js'
import { artifactRevisionPrefix } from '../../src/file-transfer/transfer.js'
import { withEntry } from '../../src/authorization/artifact-roles.js'
import { PgAgentRepo, PgArtifactRepo } from '../../src/persistence/index.js'
import { PgOrgSessionPolicyRepo } from '../../src/persistence/repositories/org-session-policy.repo.js'
import type { AgentRecord } from '../../src/persistence/ports.js'
import { AgentId, OrgId } from '../../src/domain/ids.js'
import { DEFAULT_ORG_ID, DEFAULT_OWNER_ID } from '../../prisma/seed.js'

const ORG = `/api/v1/orgs/${DEFAULT_ORG_ID}`
const DAY = 24 * 60 * 60_000
// The harness signs 900 s PUTs; unfinished revisions go after that plus the 300 s grace.
const DELAY = (900 + 300) * 1000

type Harness = ReturnType<typeof harness>

const opened: HttpApp[] = []
afterEach(async () => {
  await Promise.all(opened.splice(0).map((a) => a.close()))
})

function appAs(userId: string, h: Harness) {
  const built = buildHttpApp(prisma, { DEFAULT_OWNER_ID: userId }, undefined, undefined, { artifacts: h.service })
  opened.push(built)
  return built.app
}

interface Edit {
  action: 'edit' | 'fork' | 'none'
  reason: string | null
  agentId: string | null
  session: { id: string; conversationId: string } | null
}

const getAs = (userId: string, h: Harness, artifactId: string) =>
  appAs(userId, h).inject({ method: 'GET', url: `${ORG}/artifacts/${artifactId}` })

async function editOf(userId: string, h: Harness, artifactId: string): Promise<Edit> {
  const res = await getAs(userId, h, artifactId)
  expect(res.statusCode, res.body).toBe(200)
  return res.json().edit as Edit
}

const forkAs = (
  userId: string,
  h: Harness,
  artifactId: string,
  body: { revision: number; agentId?: string; idempotencyKey?: string }
) =>
  appAs(userId, h).inject({
    method: 'POST',
    url: `${ORG}/artifacts/${artifactId}/forks`,
    payload: { idempotencyKey: `click-${randomUUID()}`, ...body }
  })

const agentRecord = async (agentId: string) =>
  (await new PgAgentRepo(prisma).get(OrgId(DEFAULT_ORG_ID), AgentId(agentId))) as AgentRecord

/** A web conversation session of `agentId`, or another platform's; the conversation id is its channel. */
async function webSession(agentId: string, opts: { owner: string; visibility?: 'org' | 'private'; platform?: string }) {
  const conversationId = randomUUID()
  const sessionId = await seedSessionMeta(prisma, `${opts.platform ?? 'webchat'}:${randomUUID()}`, agentId, {
    visibility: opts.visibility ?? 'org',
    ownerIdentity: opts.owner,
    platform: opts.platform ?? 'webchat',
    channel: conversationId
  })
  return { sessionId, conversationId }
}

/** Dana's organization-wide artifact, published twice from her own web conversation. */
async function danasArtifact(h: Harness = harness()) {
  const dana = await makeUser(`edit-dana-${randomUUID()}`, 'collaborator')
  const erin = await makeUser(`edit-erin-${randomUUID()}`, 'collaborator')
  const { agent, agentId, daemonId } = await agentAndSession()
  const web = await webSession(agentId, { owner: `user:${dana}` })
  const initiator = { kind: 'console', userId: dana } as const
  const first = await publish(h, agent, web.sessionId, {
    initiator,
    manifest: manifestOf(['index.html', '<p>v1</p>'], ['app.js', 'v1()', 'text/javascript'])
  })
  const id = first.artifactId
  await publish(h, agent, web.sessionId, { artifactId: id, initiator, manifest: manifestOf(['index.html', 'v2']) })
  return { h, dana, erin, agent, agentId, daemonId, web, id }
}

describe('the Open session button', () => {
  it('returns the owner and an editor to their own web conversations, and offers a viewer Fork', async () => {
    const { h, dana, erin, agent, agentId, web, id } = await danasArtifact()
    const danas = {
      action: 'edit',
      reason: null,
      agentId,
      session: { id: web.sessionId, conversationId: web.conversationId }
    }
    expect(await editOf(dana, h, id)).toEqual(danas)
    // Erin views it through the organization tier, so she may only make a copy (§7.4).
    expect((await editOf(erin, h, id)).action).toBe('fork')
    await new PgArtifactRepo(prisma).changeSharing(DEFAULT_ORG_ID, id, (state) => ({
      ...state,
      entries: withEntry(state.entries, { principal: { kind: 'identity', identity: `user:${erin}` }, role: 'editor' })
    }))
    // She started no revision, so she gets a new session: someone else's conversation is never returned to.
    const fresh = { action: 'edit', reason: null, agentId, session: null }
    expect(await editOf(erin, h, id)).toEqual(fresh)

    // The Artifacts page row and the session's own list carry the same field.
    const list = await appAs(dana, h).inject({ method: 'GET', url: `${ORG}/artifacts` })
    const row = (list.json().artifacts as Array<{ id: string; edit: Edit }>).find((a) => a.id === id)
    expect(row?.edit).toEqual(danas)
    const sessionList = `${ORG}/sessions/${web.sessionId}/artifacts`
    expect((await appAs(dana, h).inject({ method: 'GET', url: sessionList })).json().artifacts[0].edit).toEqual(danas)
    expect((await appAs(erin, h).inject({ method: 'GET', url: sessionList })).json().artifacts[0].edit).toEqual(fresh)

    // Once Erin publishes from her own conversation she returns there, and Dana still to hers.
    const erins = await webSession(agentId, { owner: `user:${erin}` })
    await publish(h, agent, erins.sessionId, { artifactId: id, initiator: { kind: 'console', userId: erin } })
    expect((await editOf(erin, h, id)).session).toEqual({ id: erins.sessionId, conversationId: erins.conversationId })
    expect(await editOf(dana, h, id)).toEqual(danas)
  })

  it('starts a new session from a chat-platform, purged or deleted conversation', async () => {
    const h = harness()
    const dana = await makeUser(`edit-chat-${randomUUID()}`, 'collaborator')
    const { agent, agentId } = await agentAndSession()
    const initiator = { kind: 'console', userId: dana } as const
    const sessions = [
      // Open session never posts through the bot into a channel or thread, whoever started it.
      await webSession(agentId, { owner: `user:${dana}`, platform: 'slack' }),
      await webSession(agentId, { owner: `user:${dana}` }),
      await webSession(agentId, { owner: `user:${dana}` })
    ]
    const published = []
    for (const { sessionId } of sessions) published.push((await publish(h, agent, sessionId, { initiator })).artifactId)
    await prisma.sessionMeta.update({
      where: { id: sessions[1]!.sessionId },
      data: { contentPurgedAt: new Date(), contentPurgedReason: 'retention' }
    })
    await prisma.sessionMeta.delete({ where: { id: sessions[2]!.sessionId } })
    for (const artifactId of published) {
      expect(await editOf(dana, h, artifactId)).toEqual({ action: 'edit', reason: null, agentId, session: null })
    }
  })

  it('returns from a task thread to the conversation it was started from', async () => {
    const h = harness()
    const dana = await makeUser(`edit-task-${randomUUID()}`, 'collaborator')
    const { agent, agentId } = await agentAndSession()
    const web = await webSession(agentId, { owner: `user:${dana}` })
    const task = await webSession(agentId, { owner: `user:${dana}` })
    await prisma.sessionMeta.update({ where: { id: task.sessionId }, data: { taskParentSessionId: web.sessionId } })
    const { artifactId } = await publish(h, agent, task.sessionId, { initiator: { kind: 'console', userId: dana } })
    expect((await editOf(dana, h, artifactId)).session).toEqual({
      id: web.sessionId,
      conversationId: web.conversationId
    })
  })

  it('says on the read whether the originating session exists and the caller can view it', async () => {
    const h = harness()
    const dana = await makeUser(`edit-origin-${randomUUID()}`, 'collaborator')
    const erin = await makeUser(`edit-origin-erin-${randomUUID()}`, 'collaborator')
    const { agent, agentId } = await agentAndSession()
    // Dana's private web conversation: Erin may view the artifact once it is organization-wide, never the session.
    const web = await webSession(agentId, { owner: `user:${dana}`, visibility: 'private' })
    const { artifactId } = await publish(h, agent, web.sessionId, { initiator: { kind: 'console', userId: dana } })
    await prisma.artifact.update({
      where: { id: artifactId },
      data: { visibility: 'org', generalAccess: 'organization', generalAccessRole: 'viewer', listed: true }
    })
    const originVisible = async (userId: string) => {
      const res = await getAs(userId, h, artifactId)
      expect(res.statusCode, res.body).toBe(200)
      return res.json().originSessionVisible as boolean
    }
    expect(await originVisible(dana)).toBe(true)
    expect(await originVisible(erin)).toBe(false)
    await prisma.sessionMeta.delete({ where: { id: web.sessionId } })
    expect(await originVisible(dana)).toBe(false)
  })

  it('stays Edit for an editor with no default agent when the producing agent is gone or not theirs, and Fork for a viewer', async () => {
    const { h, dana, erin, agentId, id } = await danasArtifact()
    const frank = await makeUser(`edit-frank-${randomUUID()}`, 'collaborator')
    await new PgArtifactRepo(prisma).changeSharing(DEFAULT_ORG_ID, id, (state) => ({
      ...state,
      entries: withEntry(state.entries, { principal: { kind: 'identity', identity: `user:${erin}` }, role: 'editor' })
    }))
    await prisma.agent.update({ where: { id: agentId }, data: { visibility: 'restricted', sharedWith: [dana] } })
    expect((await editOf(dana, h, id)).action).toBe('edit')
    // Erin may change it but not use its agent, so she picks one (§11.7).
    expect(await editOf(erin, h, id)).toEqual({
      action: 'edit',
      reason: 'agent-unavailable',
      agentId: null,
      session: null
    })
    // Frank only views it: Fork, whose agent he picks too.
    expect(await editOf(frank, h, id)).toEqual({
      action: 'fork',
      reason: 'agent-unavailable',
      agentId: null,
      session: null
    })
    await prisma.agent.delete({ where: { id: agentId } })
    expect(await editOf(dana, h, id)).toEqual({ action: 'edit', reason: 'agent-deleted', agentId: null, session: null })
    expect(await editOf(frank, h, id)).toEqual({
      action: 'fork',
      reason: 'agent-deleted',
      agentId: null,
      session: null
    })
  })

  it('shows nothing to an organization owner who cannot view the artifact', async () => {
    const h = harness()
    const dana = await makeUser(`edit-private-${randomUUID()}`, 'collaborator')
    const { agent, agentId } = await agentAndSession()
    const web = await webSession(agentId, { owner: `user:${dana}`, visibility: 'private' })
    const { artifactId } = await publish(h, agent, web.sessionId)
    expect((await editOf(dana, h, artifactId)).action).toBe('edit')
    expect((await getAs(DEFAULT_OWNER_ID, h, artifactId)).statusCode).toBe(404)
    const list = await appAs(DEFAULT_OWNER_ID, h).inject({ method: 'GET', url: `${ORG}/artifacts` })
    expect((list.json().artifacts as Array<{ id: string }>).map((a) => a.id)).not.toContain(artifactId)
    // An organization owner cannot view it, so cannot make a copy of it either (§6.3, §7.4).
    expect((await forkAs(DEFAULT_OWNER_ID, h, artifactId, { revision: 1 })).statusCode).toBe(404)
  })
})

describe('the fork made at the click', () => {
  it('copies the revision shown into a private artifact of the caller’s, produced by the producing agent', async () => {
    const { h, dana, erin, agentId, id } = await danasArtifact()
    const res = await forkAs(erin, h, id, { revision: 1 })
    expect(res.statusCode, res.body).toBe(201)
    const fork = res.json()
    expect(fork).toMatchObject({
      title: 'Weekly report',
      audience: { visibility: 'private' },
      owner: { userId: erin },
      viewerIsOwner: true,
      originSessionId: null,
      latestRevision: 1,
      forkedFrom: { artifactId: id, revision: 1, title: 'Weekly report' },
      agentId,
      linkPath: expect.stringMatching(new RegExp(`/artifacts/${fork.id}\\?revision=1$`)),
      edit: { action: 'edit', reason: null, agentId, session: null },
      role: 'owner',
      // Google's Make a copy: the clicker's, Restricted, with nobody else on its list (§7.4).
      sharing: { owner: { userId: erin }, generalAccess: { tier: 'restricted' }, entries: [] },
      permissions: { rename: true, changeAudience: true, sharePublic: true, revokeShares: true },
      revisions: [{ number: 1, producedBy: { agentId }, producedInSessionId: null, fileCount: 2 }]
    })
    // Every file was copied inside the bucket under the live tag, from revision 1 of the source.
    const from = artifactRevisionPrefix(DEFAULT_ORG_ID, id, 1)
    const to = artifactRevisionPrefix(DEFAULT_ORG_ID, fork.id, 1)
    expect(h.copies.map((c) => [c.from, c.to, c.tagging]).sort()).toEqual(
      [
        [`${from}/app.js`, `${to}/app.js`, 'ac-cache=live'],
        [`${from}/index.html`, `${to}/index.html`, 'ac-cache=live']
      ].sort()
    )
    const row = await prisma.artifactRevision.findFirstOrThrow({ where: { artifactId: fork.id } })
    expect(row).toMatchObject({ state: 'ready', publishedByDaemonId: null, initiatedBy: `user:${erin}` })
    // Only Erin sees it, until she widens it (P16); the source is untouched.
    expect((await getAs(dana, h, fork.id)).statusCode).toBe(404)
    expect((await getAs(erin, h, id)).json().latestRevision).toBe(2)
  })

  it('needs a view of the source, not D28’s change right', async () => {
    const h = harness()
    const dana = await makeUser(`fork-gate-${randomUUID()}`, 'collaborator')
    const erin = await makeUser(`fork-gate-erin-${randomUUID()}`, 'collaborator')
    const { agent, agentId } = await agentAndSession()
    const web = await webSession(agentId, { owner: `user:${dana}`, visibility: 'private' })
    const { artifactId } = await publish(h, agent, web.sessionId)
    expect((await forkAs(erin, h, artifactId, { revision: 1 })).statusCode).toBe(404)
    expect((await forkAs(dana, h, artifactId, { revision: 2 })).statusCode).toBe(404)
    expect((await forkAs(dana, h, artifactId, { revision: 1 })).statusCode).toBe(201)
  })

  it('returns the same fork for a repeated click, per person, and refuses the key for another revision', async () => {
    const { h, dana, erin, id } = await danasArtifact()
    const idempotencyKey = `click-${randomUUID()}`
    const first = await forkAs(erin, h, id, { revision: 1, idempotencyKey })
    expect(first.statusCode).toBe(201)
    const copies = h.copies.length
    const again = await forkAs(erin, h, id, { revision: 1, idempotencyKey })
    expect(again.statusCode).toBe(200)
    expect(again.json().id).toBe(first.json().id)
    expect(h.copies).toHaveLength(copies)
    // Another member's click with the same key is their own fork.
    const danas = await forkAs(dana, h, id, { revision: 1, idempotencyKey })
    expect(danas.statusCode).toBe(201)
    expect(danas.json().id).not.toBe(first.json().id)
    const other = await forkAs(erin, h, id, { revision: 2, idempotencyKey })
    expect(other.statusCode).toBe(409)
    expect(other.json().code).toBe('ARTIFACT_IDEMPOTENCY_CONFLICT')
  })

  it('takes a picked agent only when the producing agent is unavailable, and checks it', async () => {
    const { h, dana, erin, agentId, daemonId, id } = await danasArtifact()
    const other = await seedAgent(prisma, randomUUID(), { daemonId })
    const fixed = await forkAs(erin, h, id, { revision: 2, agentId: other })
    expect(fixed.statusCode).toBe(400)
    expect(fixed.json().code).toBe('ARTIFACT_FORK_AGENT_FIXED')
    expect((await forkAs(erin, h, id, { revision: 2, agentId })).statusCode).toBe(201)

    await prisma.agent.update({ where: { id: agentId }, data: { visibility: 'restricted', sharedWith: [dana] } })
    const unavailable = await forkAs(erin, h, id, { revision: 2 })
    expect(unavailable.statusCode).toBe(409)
    expect(unavailable.json()).toMatchObject({
      code: 'ARTIFACT_FORK_AGENT_REQUIRED',
      details: { reason: 'agent-unavailable' }
    })
    await prisma.agent.delete({ where: { id: agentId } })
    const deleted = await forkAs(erin, h, id, { revision: 2 })
    expect(deleted.json()).toMatchObject({ code: 'ARTIFACT_FORK_AGENT_REQUIRED', details: { reason: 'agent-deleted' } })

    const hidden = await seedAgent(prisma, randomUUID(), { daemonId, visibility: 'restricted', sharedWith: [dana] })
    const invalid = await forkAs(erin, h, id, { revision: 2, agentId: hidden })
    expect(invalid.statusCode).toBe(400)
    expect(invalid.json().code).toBe('ARTIFACT_FORK_AGENT_INVALID')
    expect((await forkAs(erin, h, id, { revision: 2, agentId: randomUUID() })).json().code).toBe(
      'ARTIFACT_FORK_AGENT_INVALID'
    )

    const idempotencyKey = `click-${randomUUID()}`
    const picked = await forkAs(erin, h, id, { revision: 2, agentId: other, idempotencyKey })
    expect(picked.statusCode, picked.body).toBe(201)
    // The key names one fork whichever agent a repeated click picks.
    const third = await seedAgent(prisma, randomUUID(), { daemonId })
    const repeated = await forkAs(erin, h, id, { revision: 2, agentId: third, idempotencyKey })
    expect(repeated.statusCode).toBe(200)
    expect(repeated.json()).toMatchObject({ id: picked.json().id, agentId: other })
    const changed = await forkAs(erin, h, id, { revision: 1, agentId: third, idempotencyKey })
    expect(changed.statusCode).toBe(409)
    expect(changed.json().code).toBe('ARTIFACT_IDEMPOTENCY_CONFLICT')
    expect(picked.json()).toMatchObject({
      agentId: other,
      edit: { action: 'edit', agentId: other },
      revisions: [{ producedBy: { agentId: other } }]
    })
    // The picked agent is the fork's producer, so it may publish to it.
    const row = await prisma.artifact.findUniqueOrThrow({ where: { id: picked.json().id } })
    expect(row.producedByAgentId).toBe(other)
    const otherSession = await webSession(other, { owner: `user:${erin}`, visibility: 'private' })
    const updated = await publish(h, await agentRecord(other), otherSession.sessionId, {
      artifactId: row.id,
      initiator: { kind: 'console', userId: erin },
      manifest: manifestOf(['index.html', 'v3'])
    })
    expect(updated).toMatchObject({ artifactId: row.id, revision: 2 })
  })

  it('checks the copies against the manifest, and finishes on a retry with the same key', async () => {
    const { h, erin, id } = await danasArtifact()
    const source = `${artifactRevisionPrefix(DEFAULT_ORG_ID, id, 1)}/app.js`
    const held = h.objects.get(source)!
    h.objects.set(source, {
      exists: true,
      contentLength: 4,
      checksumSha256: Buffer.from(hex('x'), 'hex').toString('base64')
    })
    const idempotencyKey = `click-${randomUUID()}`
    const failed = await forkAs(erin, h, id, { revision: 1, idempotencyKey })
    expect(failed.statusCode).toBe(503)
    expect(failed.json().code).toBe('ARTIFACT_FORK_COPY_FAILED')
    const pending = await prisma.artifact.findFirstOrThrow({ where: { forkedFromArtifactId: id } })
    expect(pending.latestRevision).toBe(0)

    h.objects.set(source, held)
    h.bucket.failCopies = true
    expect((await forkAs(erin, h, id, { revision: 1, idempotencyKey })).statusCode).toBe(503)
    h.bucket.failCopies = false
    const done = await forkAs(erin, h, id, { revision: 1, idempotencyKey })
    expect(done.statusCode, done.body).toBe(200)
    expect(done.json()).toMatchObject({ id: pending.id, latestRevision: 1 })
  })

  it('removes a copy that never finished, as an unfinished publish', async () => {
    const { h, erin, id } = await danasArtifact()
    h.bucket.failCopies = true
    expect((await forkAs(erin, h, id, { revision: 1 })).statusCode).toBe(503)
    const pending = await prisma.artifact.findFirstOrThrow({ where: { forkedFromArtifactId: id } })
    h.clock.now = T0 + DELAY + 1
    expect(await h.service.removeUnfinished()).toBe(1)
    expect(await prisma.artifact.findUnique({ where: { id: pending.id } })).toBeNull()
  })

  it('checks the organization total first', async () => {
    const policies = new PgOrgSessionPolicyRepo(prisma)
    const h = harness([], undefined, { orgBytesLimit: (orgId) => policies.artifactBytesLimit(orgId) })
    const { erin, id } = await danasArtifact(h)
    await policies.apply(DEFAULT_ORG_ID, {
      revision: 1,
      monthlySessionLimit: null,
      historyRetentionDays: null,
      enforce: false,
      artifactBytesLimit: 20
    })
    const copies = h.copies.length
    const res = await forkAs(erin, h, id, { revision: 1 })
    expect(res.statusCode).toBe(409)
    expect(res.json()).toMatchObject({ code: 'ARTIFACT_ORG_LIMIT', details: { limit: 20 } })
    expect(h.copies).toHaveLength(copies)
    expect(await prisma.artifact.count({ where: { forkedFromArtifactId: id } })).toBe(0)
  })

  it('fails when the source is deleted while it copies, and removes the fork', async () => {
    const { h, erin, id } = await danasArtifact()
    // Deleted with its objects before the first copy: the copies find nothing.
    h.bucket.beforeCopy = async () => {
      h.bucket.beforeCopy = undefined
      await h.service.deleteArtifact(DEFAULT_ORG_ID, id)
    }
    const gone = await forkAs(erin, h, id, { revision: 1 })
    expect(gone.statusCode).toBe(404)
    expect(gone.json().code).toBe('ARTIFACT_FORK_SOURCE_GONE')
    expect(await prisma.artifact.count({ where: { forkedFromArtifactId: id } })).toBe(0)

    // Deleted after the copies landed: completion finds no source, and the fork's copies are recorded for the reaper.
    const second = await danasArtifact(h)
    h.bucket.beforeCopy = async () => {
      h.bucket.beforeCopy = undefined
      await prisma.artifact.delete({ where: { id: second.id } })
    }
    const late = await forkAs(second.erin, h, second.id, { revision: 1 })
    expect(late.json().code).toBe('ARTIFACT_FORK_SOURCE_GONE')
    expect(await prisma.artifact.count({ where: { forkedFromArtifactId: second.id } })).toBe(0)
    const fork = h.copies.at(-1)!.to.split('/')[3]!
    expect(await prisma.artifactDeletion.findUnique({ where: { id: fork } })).not.toBeNull()
  })

  it('holds the source revision against retention while it copies', async () => {
    const { h, erin, daemonId, id } = await danasArtifact()
    await prisma.daemon.update({ where: { id: daemonId }, data: { sessionRetention: '90d' } })
    await prisma.artifactRevision.updateMany({
      where: { artifactId: id, number: 1 },
      data: { createdAt: new Date(T0 - 120 * DAY), publishedByDaemonId: daemonId }
    })
    let prunedDuringCopy: number | undefined
    h.bucket.beforeCopy = async () => {
      h.bucket.beforeCopy = undefined
      prunedDuringCopy = await h.service.prune()
    }
    const res = await forkAs(erin, h, id, { revision: 1 })
    expect(res.statusCode, res.body).toBe(201)
    expect(prunedDuringCopy).toBe(0)
    // Once the fork is ready the hold ends, and the fork keeps its own copy.
    expect(await h.service.prune()).toBe(1)
    expect(await prisma.artifactRevision.count({ where: { artifactId: id, number: 1 } })).toBe(0)
    expect((await getAs(erin, h, res.json().id)).json().latestRevision).toBe(1)
  })

  it('answers 409 on a deployment without artifacts', async () => {
    const built = buildHttpApp(prisma, { DEFAULT_OWNER_ID })
    opened.push(built)
    const res = await built.app.inject({
      method: 'POST',
      url: `${ORG}/artifacts/${randomUUID()}/forks`,
      payload: { revision: 1, idempotencyKey: 'click-12345678' }
    })
    expect(res.statusCode).toBe(409)
    expect(res.json().code).toBe('ARTIFACTS_NOT_ENABLED')
  })
})
