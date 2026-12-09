// Artifacts over the wire and the read routes (artifacts.md §5.3, §6.1, §7.2, §8.1), against real Postgres and a signing bucket.
import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import { prisma } from '../setup.db.js'
import { buildHttpApp, type HttpApp } from '../fakes/build-http.js'
import type { ArtifactInitiator } from '@agentconnect.md/protocol'
import {
  agentAndSession,
  channelSession,
  harness,
  ORG_OWNER,
  makeUser,
  manifestOf,
  newSession,
  publish,
  T0
} from '../fixtures/artifacts.js'
import { ArtifactRefusal } from '../../src/artifacts/service.js'
import { attachmentDisposition } from '../../src/file-transfer/transfer.js'
import { PgArtifactRepo, PgUserRepo } from '../../src/persistence/index.js'
import type { CronRecord } from '../../src/persistence/ports.js'
import { DEFAULT_ORG_ID, DEFAULT_OWNER_ID } from '../../prisma/seed.js'

const ORG = `/api/v1/orgs/${DEFAULT_ORG_ID}`
const opened: HttpApp[] = []
afterEach(async () => {
  await Promise.all(opened.splice(0).map((a) => a.close()))
})

/** A member's name as a refusal words it. */
const ownerName = async (userId: string) => {
  const member = await new PgUserRepo(prisma).activeMember(DEFAULT_ORG_ID, userId)
  return member?.displayName ?? member?.email
}

const refusal = async (p: Promise<unknown>) => {
  const err = await p.catch((e: unknown) => e)
  expect(err).toBeInstanceOf(ArtifactRefusal)
  return err as ArtifactRefusal
}

describe('artifact publishing', () => {
  it('signs one live-tagged PUT per file, refuses complete until every object holds its bytes, then reports the link', async () => {
    const h = harness()
    const { agent, sessionId } = await agentAndSession()
    const manifest = manifestOf(
      ['report.pdf', '%PDF', 'application/pdf'],
      ['report.docx', 'docx', 'application/octet-stream']
    )
    const begun = await h.service.begin(DEFAULT_ORG_ID, agent, {
      agentId: agent.id,
      sessionId,
      title: 'Q3 report',
      manifest,
      idempotencyKey: 'publish-q3-0001',
      network: 'cluster'
    })
    if (begun.state !== 'pending') throw new Error('expected pending')
    expect(begun.revision).toBe(1)
    expect(begun.uploads.map((u) => u.path)).toEqual(['report.pdf', 'report.docx'])
    const [pdf] = begun.uploads
    expect(new URL(pdf!.url).pathname).toBe(`/ac-cache/src/${DEFAULT_ORG_ID}/artifact/${begun.artifactId}/1/report.pdf`)
    expect(pdf!.headers).toMatchObject({ 'x-amz-tagging': 'ac-cache=live', 'content-length': '4' })

    const early = await refusal(
      h.service.complete(DEFAULT_ORG_ID, { agentId: agent.id, artifactId: begun.artifactId, revision: 1 })
    )
    expect(early.reason).toBe('incomplete')
    expect(early.details).toEqual({ paths: ['report.pdf', 'report.docx'] })

    h.upload(begun)
    // A store copy whose length differs from the manifest is not the declared file.
    const docxKey = `src/${DEFAULT_ORG_ID}/artifact/${begun.artifactId}/1/report.docx`
    h.objects.set(docxKey, { exists: true, contentLength: 99 })
    expect(
      (
        await refusal(
          h.service.complete(DEFAULT_ORG_ID, { agentId: agent.id, artifactId: begun.artifactId, revision: 1 })
        )
      ).details
    ).toEqual({ paths: ['report.docx'] })
    h.upload(begun)

    const done = await h.service.complete(DEFAULT_ORG_ID, {
      agentId: agent.id,
      artifactId: begun.artifactId,
      revision: 1
    })
    expect(done).toMatchObject({
      artifactId: begun.artifactId,
      revision: 1,
      title: 'Q3 report',
      linkPath: expect.stringMatching(new RegExp(`/artifacts/${begun.artifactId}\\?revision=1$`)),
      link: expect.stringMatching(/^https:\/\/console\.example\.test\//),
      audience: { visibility: 'org', owned: true }
    })
    // A repeated complete answers the same, and only the producing agent may complete.
    expect(
      await h.service.complete(DEFAULT_ORG_ID, { agentId: agent.id, artifactId: begun.artifactId, revision: 1 })
    ).toEqual(done)
    const other = await agentAndSession()
    expect(
      (
        await refusal(
          h.service.complete(DEFAULT_ORG_ID, { agentId: other.agentId, artifactId: begun.artifactId, revision: 1 })
        )
      ).reason
    ).toBe('not-found')
  })

  it('replays a retried begin: the same revision re-signed while pending, the ready result once complete, a conflict for another manifest', async () => {
    const h = harness()
    const { agent, sessionId } = await agentAndSession()
    const req = {
      agentId: agent.id,
      sessionId,
      title: 'Report',
      manifest: manifestOf(['index.html', '<p>v1</p>']),
      idempotencyKey: 'retry-key-0001',
      network: 'cluster' as const
    }
    const first = await h.service.begin(DEFAULT_ORG_ID, agent, req)
    const again = await h.service.begin(DEFAULT_ORG_ID, agent, req)
    expect(again).toMatchObject({ state: 'pending', artifactId: first.artifactId, revision: 1 })
    h.upload(first)
    await h.service.complete(DEFAULT_ORG_ID, { agentId: agent.id, artifactId: first.artifactId, revision: 1 })
    expect(await h.service.begin(DEFAULT_ORG_ID, agent, req)).toMatchObject({
      state: 'ready',
      artifactId: first.artifactId,
      revision: 1
    })
    const changed = { ...req, manifest: manifestOf(['index.html', '<p>v2</p>']) }
    expect((await refusal(h.service.begin(DEFAULT_ORG_ID, agent, changed))).reason).toBe('idempotency-conflict')
    expect(await prisma.artifactRevision.count({ where: { artifactId: first.artifactId } })).toBe(1)
  })

  it('makes a new artifact the turn’s person’s, with §6.2’s defaults for each kind of session', async () => {
    const h = harness()
    const repo = new PgArtifactRepo(prisma)
    const dana = await makeUser(`art-dana-${randomUUID()}`, 'collaborator')
    const asDana = { initiator: { kind: 'console', userId: dana } } as const
    const sharing = async (artifactId: string) => {
      const row = await repo.get(DEFAULT_ORG_ID, artifactId)
      return {
        ownerIdentity: row?.ownerIdentity,
        generalAccess: row?.generalAccess,
        generalAccessRole: row?.generalAccessRole,
        listed: row?.listed,
        editorsCanShare: row?.editorsCanShare,
        entries: row?.accessEntries
      }
    }
    const restricted = {
      ownerIdentity: `user:${dana}`,
      generalAccess: 'restricted',
      generalAccessRole: 'viewer',
      listed: false,
      editorsCanShare: false,
      entries: []
    }

    // A private session: the walk from its initiator finds Dana, and only she has access.
    const priv = await agentAndSession({ visibility: 'private', ownerIdentity: `user:${dana}` })
    const mine = await publish(h, priv.agent, priv.sessionId)
    expect(mine.audience).toEqual({ visibility: 'private', owned: true })
    expect(await sharing(mine.artifactId)).toEqual(restricted)
    const rev = await repo.getRevision(DEFAULT_ORG_ID, mine.artifactId, 1)
    expect(rev?.initiatedBy).toBe(`user:${dana}`)

    // An organization session: the organization · Viewer, listed, whoever started the session.
    const org = await agentAndSession()
    const inOrg = await publish(h, org.agent, org.sessionId, asDana)
    expect(inOrg.audience).toEqual({ visibility: 'org', owned: true })
    expect(await sharing(inOrg.artifactId)).toEqual({ ...restricted, generalAccess: 'organization', listed: true })

    // A channel session with a settled scope: Anyone in the conversation · Viewer, that conversation recorded.
    const { sessionId: channel, scopeId } = await channelSession(org.agentId)
    const inChannel = await publish(h, org.agent, channel, asDana)
    expect(inChannel.audience).toEqual({ visibility: 'external', externalProvider: 'slack', owned: true })
    expect(await sharing(inChannel.artifactId)).toEqual({ ...restricted, generalAccess: 'conversation' })
    expect(await repo.get(DEFAULT_ORG_ID, inChannel.artifactId)).toMatchObject({
      externalProvider: 'slack',
      externalScopeId: scopeId
    })

    // A schedule's session is Restricted, as a headless run is.
    const schedule = await newSession(org.agentId)
    await prisma.sessionMeta.update({ where: { id: schedule }, data: { visibility: 'schedule' } })
    expect(await sharing((await publish(h, org.agent, schedule, asDana)).artifactId)).toEqual(restricted)

    // An `editors` session: owned by the identity found from its initiator, Restricted, the agent's editors at Editor.
    const editors = await agentAndSession({ visibility: 'editors', ownerIdentity: 'email:example.test:guest' })
    const byGuest = await publish(h, editors.agent, editors.sessionId)
    expect(byGuest.audience).toEqual({ visibility: 'editors', owned: true })
    expect(await sharing(byGuest.artifactId)).toEqual({
      ...restricted,
      ownerIdentity: 'email:example.test:guest',
      entries: [{ principal: { kind: 'agentEditors', agentId: editors.agentId }, role: 'editor' }]
    })
  })

  it('makes a headless cron’s artifact Restricted to its creator, whatever the session', async () => {
    const creator = await makeUser(`art-cron-${randomUUID()}`, 'collaborator')
    const cronId = randomUUID()
    const h = harness([
      { id: cronId, orgId: DEFAULT_ORG_ID, targetChannel: null, createdByUserId: creator } as unknown as CronRecord
    ])
    const { agent, sessionId } = await agentAndSession()
    const headless = await publish(h, agent, sessionId, { initiator: { kind: 'cron', cronId } })
    expect(headless.audience).toEqual({ visibility: 'private', owned: true })
    expect(await new PgArtifactRepo(prisma).get(DEFAULT_ORG_ID, headless.artifactId)).toMatchObject({
      ownerIdentity: `user:${creator}`,
      generalAccess: 'restricted',
      accessEntries: []
    })
  })

  it('publishes nothing, a new artifact included, for a turn the walk ties to no person (D41)', async () => {
    const departedCron = randomUUID()
    const h = harness([
      { id: departedCron, orgId: DEFAULT_ORG_ID, targetChannel: null, createdByUserId: null } as unknown as CronRecord
    ])
    const dana = await makeUser(`art-d41-${randomUUID()}`, 'collaborator')
    const { agent, agentId } = await agentAndSession()
    const begin = (sessionId: string, initiator?: ArtifactInitiator) =>
      h.service.begin(DEFAULT_ORG_ID, agent, {
        agentId,
        sessionId,
        title: 'Nobody’s report',
        manifest: manifestOf(['index.html', 'x']),
        idempotencyKey: `d41-${randomUUID()}`,
        network: 'cluster',
        ...(initiator ? { initiator } : {})
      })
    const session = async (data: Record<string, unknown>, ownerIdentity: string | null = null) => {
      const id = await newSession(agentId, { ownerIdentity })
      await prisma.sessionMeta.update({ where: { id }, data })
      return id
    }
    const purgedParent = await newSession(agentId, { ownerIdentity: `user:${dana}` })
    await prisma.sessionMeta.update({ where: { id: purgedParent }, data: { contentPurgedAt: new Date(T0) } })
    const cases: Array<[string, () => Promise<unknown>, string]> = [
      ['a session with no owner and no initiator', async () => begin(await session({})), 'nobody'],
      [
        'a cron whose creator was removed',
        async () => begin(await session({}), { kind: 'cron', cronId: departedCron }),
        'trigger-creator'
      ],
      [
        'the run of a deleted schedule',
        async () => begin(await session({ triggeredBy: `cron:${randomUUID()}` })),
        'trigger-creator'
      ],
      [
        'a task whose parent is gone',
        async () => begin(await session({ taskParentSessionId: `webchat:${randomUUID()}` })),
        'nobody'
      ],
      [
        'a task whose parent was purged',
        async () => begin(await session({ taskParentSessionId: purgedParent })),
        'nobody'
      ],
      [
        'an automation no person stands behind',
        async () => begin(await session({ triggeredBy: 'dream:nightly' }, `user:${dana}`)),
        'nobody'
      ]
    ]
    for (const [label, attempt, who] of cases) {
      const err = (await attempt().catch((e: unknown) => e)) as ArtifactRefusal
      expect(err, label).toBeInstanceOf(ArtifactRefusal)
      expect([err.reason, err.code, err.retryable, err.details], label).toEqual([
        'cannot-change',
        'SCOPE_DENIED',
        false,
        { who }
      ])
    }
    expect(await prisma.artifact.count({ where: { producedByAgentId: agentId } })).toBe(0)

    // The same task under a live parent walks up to the parent's initiator.
    const parent = await newSession(agentId, { ownerIdentity: `user:${dana}` })
    const task = await session({ taskParentSessionId: parent })
    const begun = await begin(task)
    if (begun.state !== 'pending') throw new Error('expected pending')
    expect((await new PgArtifactRepo(prisma).get(DEFAULT_ORG_ID, begun.artifactId))?.ownerIdentity).toBe(`user:${dana}`)
  })

  it('appends for whoever may edit it, through any agent and session, and tells a viewer whom to ask', async () => {
    const h = harness()
    const dana = await makeUser(`art-own-${randomUUID()}`, 'collaborator')
    const erin = await makeUser(`art-other-${randomUUID()}`, 'collaborator')
    const { agent, agentId, sessionId } = await agentAndSession()
    // The organization owner's, at the organization · Viewer.
    const first = await publish(h, agent, sessionId)

    // Its owner revises it from a later session of the same agent, and through another agent (D30).
    const later = await newSession(agentId)
    expect((await publish(h, agent, later, { artifactId: first.artifactId })).revision).toBe(2)
    const other = await agentAndSession()
    expect(
      await publish(h, other.agent, other.sessionId, { artifactId: first.artifactId, initiator: ORG_OWNER })
    ).toMatchObject({ artifactId: first.artifactId, revision: 3 })
    expect(
      (await prisma.artifactRevision.findFirstOrThrow({ where: { artifactId: first.artifactId, number: 3 } }))
        .producedByAgentId
    ).toBe(other.agentId)

    // Dana can only view it, from any session: refused with the owner named, and nothing forks.
    const danaPrivate = await newSession(agentId, { visibility: 'private', ownerIdentity: `user:${dana}` })
    const asViewer = await refusal(
      h.service.begin(DEFAULT_ORG_ID, agent, {
        agentId,
        sessionId: danaPrivate,
        artifactId: first.artifactId,
        baseRevision: 3,
        manifest: manifestOf(['index.html', 'x']),
        idempotencyKey: 'viewer-0001',
        network: 'cluster'
      })
    )
    expect([asViewer.reason, asViewer.details]).toEqual([
      'cannot-change',
      { who: 'viewer', ownerName: await ownerName(DEFAULT_OWNER_ID) }
    ])
    expect(asViewer.message).toMatch(/can only view this artifact/)
    expect(asViewer.message).toContain(`its owner, ${await ownerName(DEFAULT_OWNER_ID)},`)
    expect(await prisma.artifact.count({ where: { forkedFromArtifactId: first.artifactId } })).toBe(0)
    expect(await prisma.artifactRevision.count({ where: { artifactId: first.artifactId } })).toBe(3)

    // Dana's private artifact is absent for Erin whatever session asks, and reachable for Dana from Erin's (D37).
    const mine = await publish(h, agent, danaPrivate)
    const erinPrivate = await newSession(agentId, { visibility: 'private', ownerIdentity: `user:${erin}` })
    const unreachable = await refusal(
      h.service.begin(DEFAULT_ORG_ID, agent, {
        agentId,
        sessionId: erinPrivate,
        artifactId: mine.artifactId,
        baseRevision: 1,
        manifest: manifestOf(['index.html', 'x']),
        idempotencyKey: 'erin-private-0001',
        network: 'cluster'
      })
    )
    expect(unreachable.reason).toBe('not-found')
    const fetchFrom = (initiator?: ArtifactInitiator) =>
      h.service.fetch(DEFAULT_ORG_ID, {
        agentId,
        sessionId: erinPrivate,
        artifactId: mine.artifactId,
        network: 'public',
        ...(initiator ? { initiator } : {})
      })
    expect((await refusal(fetchFrom())).reason).toBe('not-found')
    expect((await fetchFrom({ kind: 'console', userId: dana })).revision).toBe(1)
  })

  it('refuses a session of another agent, an unknown session as retryable, and a create without a title', async () => {
    const h = harness()
    const { agent, sessionId } = await agentAndSession()
    const other = await agentAndSession()
    const base = {
      agentId: agent.id,
      title: 'x',
      manifest: manifestOf(['a.md', '# a', 'text/markdown']),
      network: 'cluster' as const
    }
    const foreign = await refusal(
      h.service.begin(DEFAULT_ORG_ID, agent, { ...base, sessionId: other.sessionId, idempotencyKey: 'foreign-0001' })
    )
    expect(foreign.reason).toBe('session-denied')
    const unknown = await refusal(
      h.service.begin(DEFAULT_ORG_ID, agent, { ...base, sessionId: 'webchat:nope', idempotencyKey: 'unknown-0001' })
    )
    expect([unknown.reason, unknown.retryable]).toEqual(['session-unknown', true])
    const { title: _title, ...untitled } = base
    const noTitle = await refusal(
      h.service.begin(DEFAULT_ORG_ID, agent, { ...untitled, sessionId, idempotencyKey: 'untitled-0001' })
    )
    expect(noTitle.reason).toBe('title-required')
  })

  it('fetches a ready revision as GETs and lists what the session reaches with paging', async () => {
    const h = harness()
    const { agent, agentId, sessionId } = await agentAndSession()
    const first = await publish(h, agent, sessionId, {
      manifest: manifestOf(['index.html', '<p>1</p>'], ['app.js', 'x', 'text/javascript'])
    })
    await publish(h, agent, sessionId, { artifactId: first.artifactId })

    const latest = await h.service.fetch(DEFAULT_ORG_ID, {
      agentId,
      sessionId,
      artifactId: first.artifactId,
      network: 'public'
    })
    expect(latest.revision).toBe(2)
    const older = await h.service.fetch(DEFAULT_ORG_ID, {
      agentId,
      sessionId,
      artifactId: first.artifactId,
      revision: 1,
      network: 'public'
    })
    expect(older.downloads.map((d) => d.path)).toEqual(['index.html', 'app.js'])
    expect(new URL(older.downloads[0]!.url).host).toBe('store.example.test')
    expect(
      (
        await refusal(
          h.service.fetch(DEFAULT_ORG_ID, {
            agentId,
            sessionId,
            artifactId: first.artifactId,
            revision: 9,
            network: 'public'
          })
        )
      ).reason
    ).toBe('not-found')

    for (let i = 0; i < 25; i += 1) await publish(h, agent, sessionId)
    const page1 = await h.service.list(DEFAULT_ORG_ID, { agentId, sessionId })
    expect(page1.artifacts).toHaveLength(25)
    expect(page1.nextCursor).toBeDefined()
    const page2 = await h.service.list(DEFAULT_ORG_ID, { agentId, sessionId, cursor: page1.nextCursor! })
    const all = [...page1.artifacts, ...page2.artifacts]
    expect(page2.nextCursor).toBeUndefined()
    const listed = all.find((a) => a.artifactId === first.artifactId)
    expect(listed).toMatchObject({
      producedByAgent: true,
      latest: { revision: 2, entry: 'index.html', entryMediaType: 'text/html' }
    })
    expect(new Set(all.map((a) => a.artifactId)).size).toBe(all.length)
  })
})

describe('artifact read routes', () => {
  function appAs(userId: string, service: ReturnType<typeof harness>['service']): HttpApp {
    const app = buildHttpApp(prisma, { DEFAULT_OWNER_ID: userId }, undefined, undefined, { artifacts: service })
    opened.push(app)
    return app
  }

  it('answers metadata, the manifest and an attachment-only signed GET to a member in the audience', async () => {
    const h = harness()
    const { agent, sessionId } = await agentAndSession()
    const done = await publish(h, agent, sessionId, {
      initiator: { kind: 'console', userId: DEFAULT_OWNER_ID },
      manifest: manifestOf(['report.md', '# Q3', 'text/markdown'], ['img/chart.png', 'png', 'image/png'])
    })
    const app = appAs(DEFAULT_OWNER_ID, h.service).app
    const meta = await app.inject({ method: 'GET', url: `${ORG}/artifacts/${done.artifactId}` })
    expect(meta.statusCode).toBe(200)
    expect(meta.json()).toMatchObject({
      id: done.artifactId,
      title: 'Weekly report',
      audience: { visibility: 'org', externalProvider: null, editorsAgentId: null },
      owner: { userId: DEFAULT_OWNER_ID, platform: null },
      viewerIsOwner: true,
      originSessionId: sessionId,
      latestRevision: 1,
      revisions: [
        {
          number: 1,
          entry: 'report.md',
          entryMediaType: 'text/markdown',
          fileCount: 2,
          producedBy: { agentId: agent.id }
        }
      ]
    })

    const rev = await app.inject({ method: 'GET', url: `${ORG}/artifacts/${done.artifactId}/revisions/1` })
    expect(rev.statusCode).toBe(200)
    expect(rev.json().manifest.files.map((f: { path: string }) => f.path)).toEqual(['report.md', 'img/chart.png'])

    const file = await app.inject({
      method: 'GET',
      url: `${ORG}/artifacts/${done.artifactId}/revisions/1/file?path=${encodeURIComponent('img/chart.png')}`
    })
    expect(file.statusCode).toBe(200)
    expect(file.json()).toMatchObject({ path: 'img/chart.png', mediaType: 'image/png', bytes: 3 })
    const url = new URL(file.json().url)
    expect(url.host).toBe('store.example.test')
    expect(url.pathname).toBe(`/ac-cache/src/${DEFAULT_ORG_ID}/artifact/${done.artifactId}/1/img/chart.png`)
    expect(url.searchParams.get('response-content-disposition')).toBe(attachmentDisposition('chart.png'))
    expect(url.searchParams.get('response-content-type')).toBe('application/octet-stream')

    for (const missing of [
      `${ORG}/artifacts/${done.artifactId}/revisions/2`,
      `${ORG}/artifacts/${done.artifactId}/revisions/1/file?path=other.md`,
      `${ORG}/artifacts/${randomUUID()}`
    ]) {
      expect((await app.inject({ method: 'GET', url: missing })).statusCode).toBe(404)
    }
  })

  it('signs several files in one request, in order, exactly as the single route, and refuses the whole batch for an unknown path', async () => {
    const h = harness()
    const dana = await makeUser(`batch-dana-${randomUUID()}`, 'collaborator')
    const erin = await makeUser(`batch-erin-${randomUUID()}`, 'collaborator')
    const priv = await agentAndSession({ visibility: 'private', ownerIdentity: `user:${dana}` })
    const done = await publish(h, priv.agent, priv.sessionId, {
      manifest: manifestOf(
        ['index.html', '<p>x</p>'],
        ['app.js', 'js', 'text/javascript'],
        ['img/chart.png', 'png', 'image/png']
      )
    })
    const sign = (userId: string, payload: { paths: string[] }, revision = 1) =>
      appAs(userId, h.service).app.inject({
        method: 'POST',
        url: `${ORG}/artifacts/${done.artifactId}/revisions/${revision}/files/sign`,
        payload
      })

    const batch = await sign(dana, { paths: ['img/chart.png', 'index.html'] })
    expect(batch.statusCode, batch.body).toBe(200)
    const files = batch.json().files as Array<{ path: string; url: string; expiresAt: string; mediaType: string }>
    expect(files.map((f) => [f.path, f.mediaType])).toEqual([
      ['img/chart.png', 'image/png'],
      ['index.html', 'text/html']
    ])
    const single = (
      await appAs(dana, h.service).app.inject({
        method: 'GET',
        url: `${ORG}/artifacts/${done.artifactId}/revisions/1/file?path=${encodeURIComponent('img/chart.png')}`
      })
    ).json()
    expect(Object.keys(files[0]!).sort()).toEqual(Object.keys(single).sort())
    const url = new URL(files[0]!.url)
    expect(url.pathname).toBe(`/ac-cache/src/${DEFAULT_ORG_ID}/artifact/${done.artifactId}/1/img/chart.png`)
    expect(url.searchParams.get('response-content-disposition')).toBe(attachmentDisposition('chart.png'))
    expect(url.searchParams.get('response-content-type')).toBe('application/octet-stream')
    expect(files[0]!.expiresAt).toBe(single.expiresAt)

    // One path outside the manifest refuses the whole batch, like the single route; so does anyone outside the audience.
    expect((await sign(dana, { paths: ['index.html', 'other.html'] })).statusCode).toBe(404)
    expect((await sign(dana, { paths: ['index.html'] }, 2)).statusCode).toBe(404)
    expect((await sign(erin, { paths: ['index.html'] })).statusCode).toBe(404)
    for (const paths of [[], ['index.html', 'index.html'], Array.from({ length: 201 }, (_, i) => `f${i}`)]) {
      expect((await sign(dana, { paths })).statusCode, JSON.stringify(paths.slice(0, 2))).toBe(400)
    }
  })

  it('lets a read-only (mcp:read) token batch-sign, while it still cannot write', async () => {
    const h = harness()
    const { agent, sessionId } = await agentAndSession()
    const done = await publish(h, agent, sessionId)
    const minter = appAs(DEFAULT_OWNER_ID, h.service).app
    const minted = await minter.inject({ method: 'POST', url: '/api/v1/me/keys', payload: { orgId: DEFAULT_ORG_ID } })
    expect(minted.statusCode).toBe(201)
    const { apiKey, apiKeyId } = minted.json() as { apiKey: string; apiKeyId: string }
    await prisma.apiKey.update({ where: { id: apiKeyId }, data: { scopes: ['mcp:read'] } })
    const headers = { authorization: `Bearer ${apiKey}` }

    const signed = await minter.inject({
      method: 'POST',
      url: `${ORG}/artifacts/${done.artifactId}/revisions/1/files/sign`,
      headers,
      payload: { paths: ['index.html'] }
    })
    expect(signed.statusCode, signed.body).toBe(200)
    expect(signed.json().files).toHaveLength(1)
    const fork = await minter.inject({
      method: 'POST',
      url: `${ORG}/artifacts/${done.artifactId}/forks`,
      headers,
      payload: { revision: 1, idempotencyKey: 'read-only-fork-0001' }
    })
    expect(fork.statusCode).toBe(403)
  })

  it('answers 404 to everyone outside the audience, and while no revision is ready', async () => {
    const h = harness()
    const dana = await makeUser(`route-dana-${randomUUID()}`, 'collaborator')
    const erin = await makeUser(`route-erin-${randomUUID()}`, 'collaborator')
    const viewer = await makeUser(`route-viewer-${randomUUID()}`, 'viewer')
    const priv = await agentAndSession({ visibility: 'private', ownerIdentity: `user:${dana}` })
    const danas = await publish(h, priv.agent, priv.sessionId)
    const editors = await agentAndSession({ visibility: 'editors', ownerIdentity: 'slack:T1:U1' })
    const editorsArtifact = await publish(h, editors.agent, editors.sessionId)
    // Its owner left the organization, which clears the owner (D21).
    const orphan = await agentAndSession({ visibility: 'private', ownerIdentity: `user:${erin}` })
    const ownerless = await publish(h, orphan.agent, orphan.sessionId)
    await prisma.artifact.update({ where: { id: ownerless.artifactId }, data: { ownerIdentity: null } })
    const pending = await h.service.begin(DEFAULT_ORG_ID, priv.agent, {
      agentId: priv.agent.id,
      sessionId: priv.sessionId,
      title: 'Draft',
      manifest: manifestOf(['index.html', 'x']),
      idempotencyKey: 'pending-only-0001',
      network: 'cluster'
    })

    const status = async (userId: string, artifactId: string) =>
      (await appAs(userId, h.service).app.inject({ method: 'GET', url: `${ORG}/artifacts/${artifactId}` })).statusCode
    // A private artifact: its owner only; an organization owner gets no view of it.
    expect(await status(dana, danas.artifactId)).toBe(200)
    expect(await status(erin, danas.artifactId)).toBe(404)
    expect(await status(DEFAULT_OWNER_ID, danas.artifactId)).toBe(404)
    // `editors`: whoever can edit the agent now, which a viewer-role member cannot.
    expect(await status(erin, editorsArtifact.artifactId)).toBe(200)
    expect(await status(viewer, editorsArtifact.artifactId)).toBe(404)
    // No owner: organization owners only.
    expect(await status(DEFAULT_OWNER_ID, ownerless.artifactId)).toBe(200)
    expect(await status(erin, ownerless.artifactId)).toBe(404)
    // Nothing ready yet reads as absent even to its owner.
    expect(await status(dana, pending.artifactId)).toBe(404)
    const file = await appAs(erin, h.service).app.inject({
      method: 'GET',
      url: `${ORG}/artifacts/${danas.artifactId}/revisions/1/file?path=index.html`
    })
    expect(file.statusCode).toBe(404)
  })

  const sessionArtifacts = (sessionId: string, query = '') =>
    `${ORG}/sessions/${encodeURIComponent(sessionId)}/artifacts${query}`

  it('lists a session’s artifacts to whoever can view the session, leaving out those outside their audience', async () => {
    const h = harness()
    const repo = new PgArtifactRepo(prisma)
    const dana = await makeUser(`list-dana-${randomUUID()}`, 'collaborator')
    const erin = await makeUser(`list-erin-${randomUUID()}`, 'collaborator')
    const { agent, agentId, sessionId } = await agentAndSession()
    const elsewhere = await newSession(agentId)

    // Published here, then revised elsewhere: listed, with the newer revision as its latest.
    const here = await publish(h, agent, sessionId)
    await publish(h, agent, elsewhere, {
      artifactId: here.artifactId,
      manifest: manifestOf(['report.md', '# Q3', 'text/markdown'], ['chart.png', 'png', 'image/png'])
    })
    // Published elsewhere, then revised here: listed.
    const revisedHere = await publish(h, agent, elsewhere)
    await publish(h, agent, sessionId, { artifactId: revisedHere.artifactId })
    // Published elsewhere only, with a revision here that never became ready: not listed.
    const notHere = await publish(h, agent, elsewhere)
    await h.service.begin(DEFAULT_ORG_ID, agent, {
      agentId,
      sessionId,
      artifactId: notHere.artifactId,
      initiator: ORG_OWNER,
      manifest: manifestOf(['index.html', 'draft']),
      idempotencyKey: `pending-${randomUUID()}`,
      network: 'cluster'
    })
    // Dana's, narrowed to private after publication: listed for Dana alone.
    const danas = await publish(h, agent, sessionId, { initiator: { kind: 'console', userId: dana } })
    await repo.setVisibility(DEFAULT_ORG_ID, danas.artifactId, 'private')

    const list = async (userId: string, sid = sessionId) =>
      await appAs(userId, h.service).app.inject({ method: 'GET', url: sessionArtifacts(sid) })
    const ids = async (userId: string) =>
      ((await list(userId)).json().artifacts as Array<{ id: string }>).map((a) => a.id)

    expect(new Set(await ids(erin))).toEqual(new Set([here.artifactId, revisedHere.artifactId]))
    expect(new Set(await ids(dana))).toEqual(new Set([here.artifactId, revisedHere.artifactId, danas.artifactId]))
    // An organization owner sees no other member's private artifact.
    expect(await ids(DEFAULT_OWNER_ID)).not.toContain(danas.artifactId)

    const body = (await list(erin)).json()
    expect(body.nextCursor).toBeNull()
    expect(body.artifacts.find((a: { id: string }) => a.id === here.artifactId)).toMatchObject({
      id: here.artifactId,
      title: 'Weekly report',
      audience: { visibility: 'org', externalProvider: null, editorsAgentId: null },
      owner: { userId: DEFAULT_OWNER_ID },
      viewerIsOwner: false,
      originSessionId: sessionId,
      latestRevision: 2,
      latest: {
        number: 2,
        entry: 'report.md',
        entryMediaType: 'text/markdown',
        fileCount: 2,
        totalBytes: Buffer.byteLength('# Q3') + Buffer.byteLength('png'),
        producedBy: { agentId, name: agent.name },
        producedInSessionId: elsewhere
      }
    })
    expect(body.artifacts[0]).not.toHaveProperty('revisions')
    const danaView = (await list(dana)).json().artifacts.find((a: { id: string }) => a.id === danas.artifactId)
    expect(danaView).toMatchObject({
      viewerIsOwner: true,
      owner: { userId: dana },
      latest: { producedInSessionId: sessionId }
    })

    // A session the caller cannot view, or none at all, is not found, whatever its artifacts' audience.
    const danaPrivate = await newSession(agentId, { visibility: 'private', ownerIdentity: `user:${dana}` })
    await publish(h, agent, danaPrivate)
    expect((await list(dana, danaPrivate)).statusCode).toBe(200)
    expect((await list(erin, danaPrivate)).statusCode).toBe(404)
    expect((await list(erin, `webchat:${randomUUID()}`)).statusCode).toBe(404)
  })

  it('orders a session’s artifacts by latest activity and pages them with a cursor', async () => {
    const h = harness()
    const { agent, sessionId } = await agentAndSession()
    const published: string[] = []
    for (let i = 0; i < 5; i += 1) published.push((await publish(h, agent, sessionId)).artifactId)
    // Pin activity times so the expected order does not hang on clock resolution; the first one is the most recent.
    for (const [i, id] of published.entries()) {
      await prisma.artifact.update({ where: { id }, data: { updatedAt: new Date(T0 + (i === 0 ? 99 : i) * 1000) } })
    }
    const expected = [published[0], published[4], published[3], published[2], published[1]]
    const app = appAs(DEFAULT_OWNER_ID, h.service).app

    const paged: string[] = []
    let cursor: string | null = null
    let pages = 0
    do {
      const res = await app.inject({
        method: 'GET',
        url: sessionArtifacts(sessionId, `?limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`)
      })
      expect(res.statusCode).toBe(200)
      const page = res.json() as { artifacts: Array<{ id: string }>; nextCursor: string | null }
      expect(page.artifacts.length).toBeLessThanOrEqual(2)
      paged.push(...page.artifacts.map((a) => a.id))
      cursor = page.nextCursor
      pages += 1
    } while (cursor)
    expect(paged).toEqual(expected)
    expect(pages).toBe(3)

    expect(
      (await app.inject({ method: 'GET', url: sessionArtifacts(sessionId, '?cursor=not-a-cursor') })).statusCode
    ).toBe(400)
    expect((await app.inject({ method: 'GET', url: sessionArtifacts(sessionId, '?limit=51') })).statusCode).toBe(400)
  })

  it('refuses every route as not enabled, whatever the artifact, on a deployment without the feature', async () => {
    const h = harness()
    const { agent, sessionId } = await agentAndSession()
    const done = await publish(h, agent, sessionId)
    const off = buildHttpApp(prisma, { DEFAULT_OWNER_ID })
    opened.push(off)
    for (const url of [
      `${ORG}/artifacts/${done.artifactId}`,
      `${ORG}/artifacts/${done.artifactId}/revisions/1`,
      `${ORG}/artifacts/${done.artifactId}/revisions/1/file?path=index.html`,
      `${ORG}/artifacts/${randomUUID()}`,
      `${ORG}/sessions/${encodeURIComponent(sessionId)}/artifacts`
    ]) {
      const res = await off.app.inject({ method: 'GET', url })
      expect(res.statusCode).toBe(409)
      expect(res.json()).toMatchObject({ code: 'ARTIFACTS_NOT_ENABLED' })
    }
    const batch = await off.app.inject({
      method: 'POST',
      url: `${ORG}/artifacts/${done.artifactId}/revisions/1/files/sign`,
      payload: { paths: ['index.html'] }
    })
    expect(batch.statusCode).toBe(409)
    expect(batch.json()).toMatchObject({ code: 'ARTIFACTS_NOT_ENABLED' })
  })
})
