// What the audit log keeps of artifacts and folders (artifacts.md §6.7), against real Postgres.
import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { prisma } from '../setup.db.js'
import { buildHttpApp, type HttpApp } from '../fakes/build-http.js'
import { agentAndSession, harness, hex, makeUser, publish } from '../fixtures/artifacts.js'
import { PgArtifactRepo } from '../../src/persistence/repositories/artifact.repo.js'
import { DEFAULT_ORG_ID } from '../../prisma/seed.js'

const ORG = `/api/v1/orgs/${DEFAULT_ORG_ID}`
const opened: HttpApp[] = []
afterEach(async () => {
  await Promise.all(opened.splice(0).map((a) => a.close()))
})

/** The artifact events since the last call, oldest first, without what every one of them repeats. */
function trail() {
  let after = 0n
  return async () => {
    const rows = await prisma.auditEvent.findMany({ where: { id: { gt: after } }, orderBy: { id: 'asc' } })
    after = rows.at(-1)?.id ?? after
    return rows.filter((row) => row.kind.startsWith('artifact_'))
  }
}
const brief = (rows: Awaited<ReturnType<ReturnType<typeof trail>>>) =>
  rows.map((row) => [row.kind, (row.details as { action?: string }).action, row.changes].filter((v) => v != null))

async function fixtures() {
  const h = harness()
  const dana = await makeUser(`audit-${randomUUID()}`, 'collaborator')
  const erin = await makeUser(`audit-${randomUUID()}`, 'collaborator')
  const built = buildHttpApp(prisma, { DEFAULT_OWNER_ID: dana }, undefined, undefined, { artifacts: h.service })
  opened.push(built)
  const call = async (method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: object) => {
    const res = await built.app.inject({ method, url: `${ORG}${url}`, ...(payload ? { payload } : {}) })
    expect([method, url, res.statusCode]).toEqual([method, url, expect.toSatisfy((code: number) => code < 300)])
    return res.body ? res.json() : null
  }
  const upload = async (folderId: string | null = null) => {
    const { artifactId, upload: put } = await call('POST', '/artifacts/uploads', {
      fileName: 'Q3 plan.pdf',
      bytes: 5,
      sha256: hex('hello'),
      folderId,
      idempotencyKey: `key-${randomUUID()}`
    })
    h.objects.set(decodeURIComponent(new URL(put.url).pathname).slice('/ac-cache/'.length), {
      exists: true,
      contentLength: 5,
      checksumSha256: put.headers['x-amz-checksum-sha256']
    })
    await call('POST', `/artifacts/uploads/${artifactId}/complete`, {})
    return artifactId as string
  }
  return { h, dana, erin, call, upload }
}

const RESTRICTED_TO_LINK = {
  generalAccess: { before: 'restricted', after: 'link' },
  generalAccessRole: { before: null, after: 'viewer' }
}
const LINK_TO_RESTRICTED = {
  generalAccess: { before: 'link', after: 'restricted' },
  generalAccessRole: { before: 'viewer', after: null }
}

describe('artifact audit events', () => {
  it('records an upload once, with who, what and who can open it', async () => {
    const { dana, call, upload } = await fixtures()
    const events = trail()
    await events()
    const id = await upload()
    await call('POST', `/artifacts/uploads/${id}/complete`, {})
    expect(await events()).toMatchObject([
      {
        kind: 'artifact_upload',
        orgId: DEFAULT_ORG_ID,
        actorUserId: dana,
        details: {
          objectType: 'artifact',
          artifactId: id,
          name: 'Q3 plan.pdf',
          bytes: 5,
          mediaType: 'application/pdf',
          source: 'interactive',
          access: 'restricted'
        }
      }
    ])
  })

  it('records general access, the public link, the list and deletion, and nothing for a write that changes nothing', async () => {
    const { dana, erin, call, upload } = await fixtures()
    const id = await upload()
    const events = trail()
    await events()
    const access = (tier: string) => call('PUT', `/artifacts/${id}/general-access`, { tier, role: 'viewer' })
    await access('link')
    expect(brief(await events())).toEqual([
      ['artifact_access_change', 'general_access', RESTRICTED_TO_LINK],
      ['artifact_link_change', 'turned_on']
    ])
    await access('link')
    expect(await events()).toEqual([])

    const [{ id: shareId }] = (await call('GET', `/artifacts/${id}/shares`)).shares
    await call('POST', `/artifacts/${id}/shares/${shareId}/reset`)
    await call('DELETE', `/artifacts/${id}/shares/${shareId}`)
    const link = await events()
    expect(brief(link)).toEqual([
      ['artifact_link_change', 'reset'],
      ['artifact_access_change', 'general_access', LINK_TO_RESTRICTED],
      ['artifact_link_change', 'turned_off']
    ])
    // Neither a link's address nor its tail is in the log.
    const share = await prisma.artifactShare.findFirstOrThrow({ where: { artifactId: id } })
    expect(JSON.stringify(link.map((row) => row.details))).not.toContain(share.displayTail)

    const principal = { kind: 'identity', identity: `user:${erin}` }
    const key = `identity:user:${erin}`
    await call('PUT', `/artifacts/${id}/access`, { principal, role: 'viewer' })
    await call('PUT', `/artifacts/${id}/access`, { principal, role: 'editor' })
    await call('DELETE', `/artifacts/${id}/access?key=${encodeURIComponent(key)}`)
    expect((await events()).map((row) => row.details)).toMatchObject([
      { action: 'share_added', targetId: key, role: 'viewer' },
      { action: 'share_role_changed', targetId: key, role: 'editor', previousRole: 'viewer' },
      { action: 'share_removed', targetId: key, previousRole: 'editor' }
    ])

    await call('DELETE', `/artifacts/${id}`)
    expect(await events()).toMatchObject([
      {
        kind: 'artifact_delete',
        actorUserId: dana,
        details: { artifactId: id, name: 'Q3 plan.pdf', bytes: 5, mediaType: 'application/pdf', access: 'restricted' }
      }
    ])
  })

  it('names a member only for what their own request changed, not for a change that landed after it read the artifact', async () => {
    const { erin, call, upload } = await fixtures()
    const id = await upload()
    const events = trail()
    await events()
    // Someone else opens it to everyone between the route's read and its locked write.
    const write = PgArtifactRepo.prototype.changeSharing
    const spy = vi.spyOn(PgArtifactRepo.prototype, 'changeSharing').mockImplementationOnce(async function (
      this: PgArtifactRepo,
      ...args
    ) {
      await write.call(this, DEFAULT_ORG_ID, id, (state) => ({
        ...state,
        generalAccess: 'link',
        generalAccessRole: 'viewer',
        generalAccessOverride: true
      }))
      return write.apply(this, args)
    })
    try {
      const principal = { kind: 'identity', identity: `user:${erin}` }
      await call('PUT', `/artifacts/${id}/access`, { principal, role: 'viewer' })
    } finally {
      spy.mockRestore()
    }
    expect((await call('GET', `/artifacts/${id}`)).sharing.generalAccess.tier).toBe('link')
    expect(brief(await events())).toEqual([['artifact_access_change', 'share_added']])
  })

  it('records a folder’s changes, a move that opens a file, and a transfer', async () => {
    const { dana, erin, call, upload } = await fixtures()
    const id = await upload()
    const { id: folderId } = await call('POST', '/artifact-folders', { name: 'Public' })
    const events = trail()
    await events()
    await call('PUT', `/artifact-folders/${folderId}/general-access`, { tier: 'link', role: 'viewer' })
    const opened = await events()
    expect(brief(opened)).toEqual([
      ['artifact_access_change', 'general_access', RESTRICTED_TO_LINK],
      ['artifact_link_change', 'turned_on']
    ])
    expect(opened[0]!.details).toMatchObject({ objectType: 'folder', folderId, name: 'Public' })

    // The file takes the folder's access and gets no link of its own.
    await call('POST', `/artifacts/${id}/move`, { folderId, dryRun: true })
    expect(await events()).toEqual([])
    await call('POST', `/artifacts/${id}/move`, { folderId })
    expect(brief(await events())).toEqual([['artifact_access_change', 'general_access', RESTRICTED_TO_LINK]])

    const [{ id: shareId }] = (await call('GET', `/artifact-folders/${folderId}/shares`)).shares
    await call('POST', `/artifact-folders/${folderId}/shares/${shareId}/reset`)
    await call('DELETE', `/artifact-folders/${folderId}/shares/${shareId}`)
    expect(brief(await events())).toEqual([
      ['artifact_link_change', 'reset'],
      ['artifact_access_change', 'general_access', LINK_TO_RESTRICTED],
      ['artifact_link_change', 'turned_off']
    ])
    await call('DELETE', `/artifact-folders/${folderId}`)
    expect((await events()).map((row) => [row.kind, row.details])).toMatchObject([
      ['artifact_delete', { objectType: 'folder', folderId, name: 'Public' }]
    ])

    await call('PUT', `/artifacts/${id}/access`, {
      principal: { kind: 'identity', identity: `user:${erin}` },
      role: 'editor'
    })
    await events()
    await call('POST', `/artifacts/${id}/transfer`, { userId: erin })
    expect(brief(await events())).toEqual([
      ['artifact_access_change', 'transferred', { owner: { before: `user:${dana}`, after: `user:${erin}` } }]
    ])
  })

  it('names the agent and session when an agent makes the change for a person', async () => {
    const { h, dana } = await fixtures()
    const { agent, sessionId } = await agentAndSession({ visibility: 'private', ownerIdentity: `user:${dana}` })
    const initiator = { kind: 'console', userId: dana } as const
    const { artifactId } = await publish(h, agent, sessionId, { initiator })
    const target = { agentId: agent.id, sessionId, initiator, artifactId }
    const events = trail()
    await events()
    await h.service.setGeneralAccess(DEFAULT_ORG_ID, {
      ...target,
      generalAccess: { tier: 'organization', role: 'viewer', listed: true }
    })
    await h.service.delete(DEFAULT_ORG_ID, target)
    const rows = await events()
    expect(rows.map((row) => row.kind)).toEqual(['artifact_access_change', 'artifact_delete'])
    for (const row of rows) {
      expect(row).toMatchObject({
        actorUserId: dana,
        agentId: agent.id,
        details: { source: 'agent', sessionId, artifactId }
      })
    }
  })
})
