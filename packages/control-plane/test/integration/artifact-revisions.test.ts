// Revisions are viewed and restored, never linked on their own (artifacts.md D45, D46), against real Postgres.
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { prisma } from '../setup.db.js'
import { buildHttpApp, TEST_API_KEY_PEPPER, TEST_SEALING_CIPHER, type HttpApp } from '../fakes/build-http.js'
import { seedSessionMeta } from '../fixtures/seed.js'
import { agentAndSession, harness, makeUser, manifestOf, publish } from '../fixtures/artifacts.js'
import { ArtifactRefusal } from '../../src/artifacts/service.js'
import { ArtifactShareCodec } from '../../src/artifacts/shares.js'
import { withEntry } from '../../src/authorization/artifact-roles.js'
import { artifactRevisionPrefix } from '../../src/file-transfer/transfer.js'
import { PgArtifactRepo } from '../../src/persistence/index.js'
import { orgScope } from '../../src/secrets/cipher.js'
import { OrgId } from '../../src/domain/ids.js'
import { PgOrgSessionPolicyRepo } from '../../src/persistence/repositories/org-session-policy.repo.js'
import { DEFAULT_ORG_ID, DEFAULT_OWNER_ID } from '../../prisma/seed.js'

const ORG = `/api/v1/orgs/${DEFAULT_ORG_ID}`
const READ = '/api/v1/artifact-shares/read'
const MIGRATION = new URL(
  '../../prisma/migrations/20270312000000_artifact_revision_links_off/migration.sql',
  import.meta.url
)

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

/** Dana's artifact with two revisions, made in a session the organization sees, so every member views it (§6.2). */
async function danasArtifact(h: Harness = harness()) {
  const dana = await makeUser(`rev-dana-${randomUUID()}`, 'collaborator')
  const erin = await makeUser(`rev-erin-${randomUUID()}`, 'collaborator')
  const { agent, daemonId } = await agentAndSession()
  const sessionId = await seedSessionMeta(prisma, `webchat:${randomUUID()}`, agent.id, {
    visibility: 'org',
    ownerIdentity: `user:${dana}`
  })
  const initiator = { kind: 'console', userId: dana } as const
  const first = await publish(h, agent, sessionId, {
    initiator,
    daemonId,
    manifest: manifestOf(['index.html', '<p>v1</p>'], ['app.js', 'v1()', 'text/javascript'])
  })
  const id = first.artifactId
  await publish(h, agent, sessionId, { artifactId: id, initiator, manifest: manifestOf(['index.html', 'v2']) })
  return { h, dana, erin, agent, sessionId, daemonId, id }
}

const restoreAs = (
  userId: string,
  h: Harness,
  artifactId: string,
  revision: number,
  body: { baseRevision: number; idempotencyKey?: string }
) =>
  appAs(userId, h).inject({
    method: 'POST',
    url: `${ORG}/artifacts/${artifactId}/revisions/${revision}/restore`,
    payload: { idempotencyKey: `click-${randomUUID()}`, ...body }
  })

const revisions = (artifactId: string) =>
  prisma.artifactRevision.findMany({ where: { artifactId }, orderBy: { number: 'asc' } })

/** A link row as an older control plane left it; `legacy` is one made before D27, whose token was never stored. */
async function linkRow(artifactId: string, kind: 'latest' | 'revision', opts: { legacy?: boolean } = {}) {
  const minted = new ArtifactShareCodec(TEST_API_KEY_PEPPER).mint()
  const row = await prisma.artifactShare.create({
    data: {
      id: randomUUID(),
      orgId: DEFAULT_ORG_ID,
      artifactId,
      kind,
      revisionNumber: kind === 'revision' ? 1 : null,
      tokenHash: minted.hash,
      sealedToken: opts.legacy ? null : await TEST_SEALING_CIPHER.seal(minted.token, orgScope(OrgId(DEFAULT_ORG_ID))),
      displayTail: minted.displayTail,
      audience: 'public',
      legacy: opts.legacy ?? false,
      createdByIdentity: `user:${DEFAULT_OWNER_ID}`,
      enabledByIdentity: `user:${DEFAULT_OWNER_ID}`
    }
  })
  return { id: row.id, token: minted.token }
}

describe('no link fixed to one revision (D45)', () => {
  it('refuses a revision link over REST and from the agent, and turns nothing on', async () => {
    const { h, dana, erin, agent, sessionId, id } = await danasArtifact()
    const create = (userId: string, payload: object) =>
      appAs(userId, h).inject({ method: 'POST', url: `${ORG}/artifacts/${id}/shares`, payload })
    for (const userId of [dana, erin]) {
      const res = await create(userId, { revision: 1, audience: 'public' })
      expect(res.statusCode).toBe(410)
      expect(res.json()).toMatchObject({ code: 'ARTIFACT_REVISION_LINKS_REMOVED' })
    }
    // Someone who cannot view the artifact learns nothing about it.
    const outsider = await makeUser(`rev-out-${randomUUID()}`, 'collaborator')
    await prisma.artifact.update({ where: { id }, data: { generalAccess: 'restricted' } })
    expect((await create(outsider, { revision: 1, audience: 'org' })).statusCode).toBe(404)

    const base = { agentId: agent.id, sessionId, artifactId: id, audience: 'org' as const }
    const initiator = { kind: 'console', userId: dana } as const
    // The current daemon's revision link, and an older daemon's request without a kind.
    for (const req of [
      { ...base, kind: 'revision' as const, revision: 1, initiator },
      { ...base, revision: 2, initiator },
      { ...base, initiator }
    ]) {
      const err = await h.service.share(DEFAULT_ORG_ID, req).catch((e: unknown) => e)
      expect(err).toBeInstanceOf(ArtifactRefusal)
      expect([(err as ArtifactRefusal).reason, (err as ArtifactRefusal).code]).toEqual([
        'revision-links-removed',
        'CONFLICT'
      ])
    }
    expect(await prisma.artifactShare.count({ where: { artifactId: id } })).toBe(0)
  })

  it('turns every live revision link off in the migration, and every one answers 410 on the share page', async () => {
    const { h, dana, id } = await danasArtifact()
    const pinned = await linkRow(id, 'revision')
    const legacy = await linkRow(id, 'revision', { legacy: true })
    const latest = await linkRow(id, 'latest')
    await prisma.artifact.update({ where: { id }, data: { generalAccess: 'link' } })
    const read = async (token: string) => await appAs(dana, h).inject({ method: 'POST', url: READ, payload: { token } })
    // Before the migration the share page already refuses them, as one an older control plane made afterwards.
    expect((await read(pinned.token)).statusCode).toBe(410)

    await prisma.$executeRawUnsafe(await readFile(MIGRATION, 'utf8'))
    const rows = await prisma.artifactShare.findMany({ where: { artifactId: id } })
    const byId = new Map(rows.map((row) => [row.id, row]))
    expect(byId.get(pinned.id)?.revokedAt).not.toBeNull()
    expect(byId.get(legacy.id)?.revokedAt).not.toBeNull()
    expect(byId.get(latest.id)?.revokedAt).toBeNull()
    for (const token of [pinned.token, legacy.token]) {
      const res = await read(token)
      expect(res.statusCode).toBe(410)
      expect(res.json()).toMatchObject({ code: 'ARTIFACT_SHARE_REVOKED' })
    }
    expect((await read(latest.token)).json()).toMatchObject({ kind: 'latest', revision: { number: 2 } })
    // The dialog lists only the latest link.
    const listed = await appAs(dana, h).inject({ method: 'GET', url: `${ORG}/artifacts/${id}/shares` })
    expect(listed.json().shares.map((s: { id: string }) => s.id)).toEqual([latest.id])
  })

  it('cannot reset or change the audience of an old revision link, even before migration', async () => {
    const { h, dana, agent, sessionId, id } = await danasArtifact()
    const pinned = await linkRow(id, 'revision')
    const app = appAs(dana, h)
    const path = `${ORG}/artifacts/${id}/shares/${pinned.id}`
    expect((await app.inject({ method: 'PATCH', url: path, payload: { audience: 'org' } })).statusCode).toBe(404)
    expect((await app.inject({ method: 'POST', url: `${path}/reset` })).statusCode).toBe(404)
    const err = await h.service
      .unshare(DEFAULT_ORG_ID, {
        agentId: agent.id,
        sessionId,
        artifactId: id,
        shareId: pinned.id,
        reset: true,
        initiator: { kind: 'console', userId: dana }
      })
      .catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ArtifactRefusal)
    expect((err as ArtifactRefusal).reason).toBe('share-not-found')
    expect((await prisma.artifactShare.findUniqueOrThrow({ where: { id: pinned.id } })).audience).toBe('public')
    expect(await prisma.artifactShareRetiredToken.count({ where: { shareId: pinned.id } })).toBe(0)
  })

  it('lists only latest links on the organization owners’ public-links review', async () => {
    const { h, id } = await danasArtifact()
    await linkRow(id, 'revision')
    const latest = await linkRow(id, 'latest')
    const res = await appAs(DEFAULT_OWNER_ID, h).inject({ method: 'GET', url: `${ORG}/artifact-shares` })
    expect(res.statusCode).toBe(200)
    const mine = res.json().shares.filter((s: { artifactId: string }) => s.artifactId === id)
    expect(mine.map((s: { id: string; kind: string }) => [s.id, s.kind])).toEqual([[latest.id, 'latest']])
  })
})

describe('restoring a revision (D46)', () => {
  it('lets the owner restore an older revision as a new latest, copied inside the bucket', async () => {
    const { h, dana, agent, id } = await danasArtifact()
    const copies = h.copies.length
    const res = await restoreAs(dana, h, id, 1, { baseRevision: 2 })
    expect(res.statusCode, res.body).toBe(201)
    expect(res.json()).toMatchObject({ id, latestRevision: 3, restoredRevision: 3 })
    expect(res.json().revisions.map((r: { number: number }) => r.number)).toEqual([3, 2, 1])

    const [first, , third] = await revisions(id)
    expect(third).toMatchObject({
      number: 3,
      state: 'ready',
      baseRevision: 2,
      producedByAgentId: agent.id,
      producedByAgentName: first!.producedByAgentName,
      producedInSessionId: null,
      initiatedBy: `user:${dana}`,
      publishedByDaemonId: first!.publishedByDaemonId,
      totalBytes: first!.totalBytes,
      fileCount: 2,
      storagePrefix: artifactRevisionPrefix(DEFAULT_ORG_ID, id, 3)
    })
    expect(third!.manifest).toEqual(first!.manifest)
    // Every file of revision 1 was copied under revision 3's prefix, and nothing else.
    expect(h.copies.slice(copies).map((c) => [c.from, c.to])).toEqual(
      ['index.html', 'app.js'].map((path) => [`${first!.storagePrefix}/${path}`, `${third!.storagePrefix}/${path}`])
    )
    expect(h.objects.get(`${third!.storagePrefix}/app.js`)).toEqual(h.objects.get(`${first!.storagePrefix}/app.js`))
  })

  it('lets an editor restore, refuses a viewer and hides the artifact from anyone who cannot view it', async () => {
    const { h, dana, erin, id } = await danasArtifact()
    // Erin views it through the organization tier.
    const read = async (userId: string) =>
      (await appAs(userId, h).inject({ method: 'GET', url: `${ORG}/artifacts/${id}` })).json().permissions.restore
    expect([await read(erin), await read(dana)]).toEqual([false, true])
    const viewer = await restoreAs(erin, h, id, 1, { baseRevision: 2 })
    expect(viewer.statusCode).toBe(403)
    expect(viewer.json()).toMatchObject({ code: 'ARTIFACT_RESTORE_FORBIDDEN' })

    await new PgArtifactRepo(prisma).changeSharing(DEFAULT_ORG_ID, id, (state) => ({
      ...state,
      entries: withEntry(state.entries, { principal: { kind: 'identity', identity: `user:${erin}` }, role: 'editor' })
    }))
    expect(await read(erin)).toBe(true)
    const editor = await restoreAs(erin, h, id, 1, { baseRevision: 2 })
    expect(editor.statusCode, editor.body).toBe(201)
    expect((await revisions(id)).at(-1)).toMatchObject({ number: 3, initiatedBy: `user:${erin}` })

    const outsider = await makeUser(`rev-out-${randomUUID()}`, 'collaborator')
    await prisma.artifact.update({ where: { id }, data: { generalAccess: 'restricted' } })
    expect((await restoreAs(outsider, h, id, 1, { baseRevision: 3 })).statusCode).toBe(404)
    expect((await restoreAs(erin, h, id, 9, { baseRevision: 3 })).statusCode).toBe(404)
    expect(await prisma.artifactRevision.count({ where: { artifactId: id } })).toBe(3)
  })

  it('refuses a restore on a stale base, at the start and when a publish completes first during the copy', async () => {
    const { h, dana, agent, sessionId, id } = await danasArtifact()
    const stale = await restoreAs(dana, h, id, 1, { baseRevision: 1 })
    expect(stale.statusCode).toBe(409)
    expect(stale.json()).toMatchObject({ code: 'ARTIFACT_STALE_BASE', details: { latest: { revision: 2 } } })
    expect(await prisma.artifactRevision.count({ where: { artifactId: id } })).toBe(2)

    // The agent's publish completes while the files copy: it becomes the latest and the restore is closed.
    h.bucket.beforeCopy = async () => {
      h.bucket.beforeCopy = undefined
      await publish(h, agent, sessionId, { artifactId: id, initiator: { kind: 'console', userId: dana } })
    }
    const idempotencyKey = `click-${randomUUID()}`
    const raced = await restoreAs(dana, h, id, 1, { baseRevision: 2, idempotencyKey })
    expect(raced.statusCode).toBe(409)
    expect(raced.json()).toMatchObject({ code: 'ARTIFACT_STALE_BASE', details: { latest: { revision: 4 } } })
    const rows = await revisions(id)
    expect(rows.map((r) => [r.number, r.state])).toEqual([
      [1, 'ready'],
      [2, 'ready'],
      [3, 'closed'],
      [4, 'ready']
    ])
    expect((await prisma.artifact.findUniqueOrThrow({ where: { id } })).latestRevision).toBe(4)
    const retry = await restoreAs(dana, h, id, 1, { baseRevision: 2, idempotencyKey })
    expect(retry.statusCode).toBe(409)
    expect(retry.json()).toMatchObject({ code: 'ARTIFACT_STALE_BASE', details: { latest: { revision: 4 } } })
  })

  it('does not report a closed restore as successful when another request settles it during replay', async () => {
    const repo = new PgArtifactRepo(prisma)
    const h = harness([], repo)
    const { dana, agent, sessionId, id } = await danasArtifact(h)
    const idempotencyKey = `click-${randomUUID()}`
    h.bucket.failCopies = true
    expect((await restoreAs(dana, h, id, 1, { baseRevision: 2, idempotencyKey })).statusCode).toBe(503)
    h.bucket.failCopies = false
    const touch = repo.touchUploads.bind(repo)
    const spy = vi.spyOn(repo, 'touchUploads').mockImplementationOnce(async (...args) => {
      await publish(h, agent, sessionId, { artifactId: id, initiator: { kind: 'console', userId: dana } })
      await repo.markReady(DEFAULT_ORG_ID, id, 3)
      return touch(...args)
    })
    try {
      const retry = await restoreAs(dana, h, id, 1, { baseRevision: 2, idempotencyKey })
      expect(retry.statusCode).toBe(409)
      expect(retry.json()).toMatchObject({ code: 'ARTIFACT_STALE_BASE', details: { latest: { revision: 4 } } })
    } finally {
      spy.mockRestore()
    }
  })

  it('answers a repeated click with the same revision and refuses its key for another restore', async () => {
    const { h, dana, id } = await danasArtifact()
    const idempotencyKey = `click-${randomUUID()}`
    const first = await restoreAs(dana, h, id, 1, { baseRevision: 2, idempotencyKey })
    expect(first.statusCode).toBe(201)
    const copies = h.copies.length
    const again = await restoreAs(dana, h, id, 1, { baseRevision: 2, idempotencyKey })
    expect(again.statusCode).toBe(200)
    expect(again.json()).toMatchObject({ restoredRevision: 3, latestRevision: 3 })
    expect(h.copies).toHaveLength(copies)
    const other = await restoreAs(dana, h, id, 2, { baseRevision: 3, idempotencyKey })
    expect(other.statusCode).toBe(409)
    expect(other.json()).toMatchObject({ code: 'ARTIFACT_IDEMPOTENCY_CONFLICT' })
    expect(await prisma.artifactRevision.count({ where: { artifactId: id } })).toBe(3)
  })

  it('finishes a copy that failed when the same click is repeated', async () => {
    const { h, dana, id } = await danasArtifact()
    const idempotencyKey = `click-${randomUUID()}`
    h.bucket.failCopies = true
    const failed = await restoreAs(dana, h, id, 1, { baseRevision: 2, idempotencyKey })
    expect(failed.statusCode).toBe(503)
    expect(failed.json()).toMatchObject({ code: 'ARTIFACT_RESTORE_COPY_FAILED' })
    expect((await prisma.artifact.findUniqueOrThrow({ where: { id } })).latestRevision).toBe(2)
    h.bucket.failCopies = false
    const done = await restoreAs(dana, h, id, 1, { baseRevision: 2, idempotencyKey })
    expect(done.statusCode, done.body).toBe(200)
    expect(done.json()).toMatchObject({ restoredRevision: 3, latestRevision: 3 })
  })

  it('refuses the latest revision itself, and a restore past the organization total', async () => {
    const policies = new PgOrgSessionPolicyRepo(prisma)
    const h = harness([], undefined, { orgBytesLimit: (orgId) => policies.artifactBytesLimit(orgId) })
    const { dana, id } = await danasArtifact(h)
    const latest = await restoreAs(dana, h, id, 2, { baseRevision: 2 })
    expect(latest.statusCode).toBe(409)
    expect(latest.json()).toMatchObject({ code: 'ARTIFACT_RESTORE_LATEST' })

    await policies.apply(DEFAULT_ORG_ID, {
      revision: 1,
      monthlySessionLimit: null,
      historyRetentionDays: null,
      enforce: false,
      artifactBytesLimit: 20
    })
    const copies = h.copies.length
    const full = await restoreAs(dana, h, id, 1, { baseRevision: 2 })
    expect(full.statusCode).toBe(409)
    expect(full.json()).toMatchObject({ code: 'ARTIFACT_ORG_LIMIT', details: { limit: 20 } })
    expect(h.copies).toHaveLength(copies)
    expect(await prisma.artifactRevision.count({ where: { artifactId: id } })).toBe(2)
  })

  it('refuses notes, which only their notes run revises', async () => {
    const { h, dana, id } = await danasArtifact()
    await prisma.artifact.update({
      where: { id },
      data: {
        notesAgentId: randomUUID(),
        notesIntegrationId: randomUUID(),
        notesConversationId: 'C-example',
        notesKind: 'group'
      }
    })
    const res = await restoreAs(dana, h, id, 1, { baseRevision: 2 })
    expect(res.statusCode).toBe(403)
    expect(res.json()).toMatchObject({ code: 'ARTIFACT_RESTORE_FORBIDDEN' })
    const read = await appAs(dana, h).inject({ method: 'GET', url: `${ORG}/artifacts/${id}` })
    expect(read.json().permissions.restore).toBe(false)
  })
})
