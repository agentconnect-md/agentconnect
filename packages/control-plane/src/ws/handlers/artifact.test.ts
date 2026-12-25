import { buildEnvelope, decodeEnvelope, encode } from '@agentconnect.md/protocol'
import { describe, expect, it, vi } from 'vitest'
import type { DaemonConnection } from '../connection.js'
import type { DaemonWsDeps } from '../deps.js'
import { ArtifactRefusal } from '../../artifacts/service.js'
import {
  handleArtifactFetch,
  handleArtifactList,
  handleArtifactPublishBegin,
  handleArtifactPublishComplete,
  handleArtifactShare,
  handleArtifactUnshare,
  handleArtifactDelete
} from './artifact.js'

const agentId = '11111111-1111-4111-8111-111111111111'
const daemonId = '22222222-2222-4222-8222-222222222222'
const artifactId = '33333333-3333-4333-8333-333333333333'
const orgId = 'example-org'

function frameOf(type: Parameters<typeof buildEnvelope>[0], payload: unknown) {
  const decoded = decodeEnvelope(encode(buildEnvelope(type, payload as never, { orgId })))
  if (!decoded.ok) throw new Error(`invalid request fixture: ${decoded.msg}`)
  return decoded.frame
}

const manifest = {
  entry: 'index.html',
  files: [{ path: 'index.html', sha256: 'a'.repeat(64), bytes: 5, mediaType: 'text/html' }]
}
const begin = frameOf('artifact/publish/begin', {
  agentId,
  sessionId: 'webchat:s-1',
  title: 'Report',
  manifest,
  idempotencyKey: 'publish-0001',
  network: 'cluster'
})
const complete = frameOf('artifact/publish/complete', { agentId, artifactId, revision: 1 })
const fetch = frameOf('artifact/fetch', { agentId, sessionId: 'webchat:s-1', artifactId, network: 'public' })
const list = frameOf('artifact/list', { agentId, sessionId: 'webchat:s-1' })
const shareId = '44444444-4444-4444-8444-444444444444'
const initiator = { kind: 'console', userId: 'u-1' }
const share = frameOf('artifact/share', { agentId, sessionId: 'webchat:s-1', artifactId, audience: 'org', initiator })
const unshare = frameOf('artifact/unshare', { agentId, sessionId: 'webchat:s-1', artifactId, shareId, initiator })
const del = frameOf('artifact/delete', { agentId, sessionId: 'webchat:s-1', artifactId, initiator })

function setup() {
  const agent = vi.fn(async () => ({ id: agentId, orgId, daemonId }) as unknown)
  const artifacts = {
    begin: vi.fn(async () => ({ state: 'pending', artifactId, revision: 1, uploads: [], expiresAt: 1 })),
    complete: vi.fn(async () => ({})),
    fetch: vi.fn(async () => ({})),
    list: vi.fn(async () => ({ artifacts: [] })),
    share: vi.fn(async () => ({ shareId })),
    setGeneralAccess: vi.fn(async () => ({ artifactId })),
    unshare: vi.fn(async () => ({ shareId })),
    delete: vi.fn(async () => ({ artifactId })),
    fileDownload: vi.fn(),
    meetingNotesSessionId: vi.fn(async (): Promise<string | null> => null)
  }
  const events = { publish: vi.fn() }
  const session = { get: vi.fn(async (_org: string, id: string) => ({ id, agentId, phase: 'plan' })) }
  const clock = { now: () => 0 }
  const conn = { daemonId, orgId, replyTo: vi.fn(), sendError: vi.fn() }
  const log = { error: vi.fn() }
  const connReg = { get: () => ({ capabilities: { features: ['meeting-session-v1'] } }) }
  const deps = { agent: { get: agent }, artifacts, connReg, log, events, session, clock } as unknown as DaemonWsDeps
  return { agent, artifacts, conn, deps, log, events, c: conn as unknown as DaemonConnection }
}

describe('artifact/* handlers', () => {
  it('answers each frame for a daemon placed on the agent', async () => {
    const { artifacts, conn, deps, c } = setup()
    await handleArtifactPublishBegin(begin, c, deps)
    expect(artifacts.begin).toHaveBeenCalledWith(
      orgId,
      expect.objectContaining({ id: agentId }),
      begin.payload,
      daemonId,
      ['meeting-session-v1']
    )
    expect(conn.replyTo).toHaveBeenLastCalledWith(begin, 'artifact/publish/begin/ok', expect.anything())
    await handleArtifactPublishComplete(complete, c, deps)
    expect(conn.replyTo).toHaveBeenLastCalledWith(complete, 'artifact/publish/complete/ok', expect.anything())
    await handleArtifactFetch(fetch, c, deps)
    expect(conn.replyTo).toHaveBeenLastCalledWith(fetch, 'artifact/fetch/ok', expect.anything())
    await handleArtifactList(list, c, deps)
    expect(conn.replyTo).toHaveBeenLastCalledWith(list, 'artifact/list/ok', { artifacts: [] })
    await handleArtifactShare(share, c, deps)
    expect(artifacts.share).toHaveBeenCalledWith(orgId, share.payload)
    expect(conn.replyTo).toHaveBeenLastCalledWith(share, 'artifact/share/ok', { shareId })
    await handleArtifactUnshare(unshare, c, deps)
    expect(artifacts.unshare).toHaveBeenCalledWith(orgId, unshare.payload)
    expect(conn.replyTo).toHaveBeenLastCalledWith(unshare, 'artifact/unshare/ok', { shareId })
    // A D27 latest link and a reset ride the same frames (artifact-links-v2).
    const latest = frameOf('artifact/share', { ...share.payload, kind: 'latest' })
    await handleArtifactShare(latest, c, deps)
    expect(artifacts.share).toHaveBeenLastCalledWith(orgId, latest.payload)
    // General access rides the share frame too (artifact-sharing-v1), to its own method.
    const { audience: _audience, ...bare } = share.payload as Record<string, unknown>
    const general = frameOf('artifact/share', {
      ...bare,
      generalAccess: { tier: 'link', role: 'viewer', listed: false }
    })
    await handleArtifactShare(general, c, deps)
    expect(artifacts.setGeneralAccess).toHaveBeenCalledWith(orgId, general.payload)
    expect(artifacts.share).not.toHaveBeenCalledWith(orgId, general.payload)
    expect(conn.replyTo).toHaveBeenLastCalledWith(general, 'artifact/share/ok', { artifactId })
    const reset = frameOf('artifact/unshare', { ...unshare.payload, reset: true })
    await handleArtifactUnshare(reset, c, deps)
    expect(artifacts.unshare).toHaveBeenLastCalledWith(orgId, reset.payload)
    await handleArtifactDelete(del, c, deps)
    expect(artifacts.delete).toHaveBeenCalledWith(orgId, del.payload)
    expect(conn.replyTo).toHaveBeenLastCalledWith(del, 'artifact/delete/ok', { artifactId })
  })

  it('has open lists read a meeting’s session again once its notes are published, and no other session', async () => {
    const { artifacts, deps, events, c } = setup()
    await handleArtifactPublishComplete(complete, c, deps)
    await vi.waitFor(() => expect(artifacts.meetingNotesSessionId).toHaveBeenCalledWith(orgId, artifactId))
    expect(events.publish).not.toHaveBeenCalled()
    artifacts.meetingNotesSessionId.mockResolvedValue('session-1')
    await handleArtifactPublishComplete(complete, c, deps)
    await vi.waitFor(() =>
      expect(events.publish).toHaveBeenCalledWith(
        daemonId,
        expect.objectContaining({ sessionId: 'session-1', agentId, phase: 'plan' })
      )
    )
  })

  it('refuses a daemon that does not serve the agent, before the service sees the frame', async () => {
    const { agent, artifacts, conn, deps, c } = setup()
    agent.mockResolvedValue({ id: agentId, orgId, daemonId: 'another-daemon' })
    for (const [frame, handler] of [
      [begin, handleArtifactPublishBegin],
      [complete, handleArtifactPublishComplete],
      [fetch, handleArtifactFetch],
      [list, handleArtifactList],
      [share, handleArtifactShare],
      [unshare, handleArtifactUnshare],
      [del, handleArtifactDelete]
    ] as const) {
      await handler(frame, c, deps)
      expect(conn.sendError).toHaveBeenLastCalledWith(frame.id, 'SCOPE_DENIED', expect.any(String), false)
    }
    agent.mockResolvedValueOnce(null)
    await handleArtifactPublishBegin(begin, c, deps)
    expect(conn.sendError).toHaveBeenLastCalledWith(begin.id, 'SCOPE_DENIED', expect.any(String), false)
    expect(artifacts.begin).not.toHaveBeenCalled()
    expect(artifacts.list).not.toHaveBeenCalled()
    expect(artifacts.share).not.toHaveBeenCalled()
    expect(artifacts.delete).not.toHaveBeenCalled()
  })

  it('refuses every frame on a deployment where artifacts are not enabled, naming the reason', async () => {
    const { conn, c } = setup()
    const off = { agent: { get: vi.fn() } } as unknown as DaemonWsDeps
    for (const [frame, handler] of [
      [begin, handleArtifactPublishBegin],
      [complete, handleArtifactPublishComplete],
      [fetch, handleArtifactFetch],
      [list, handleArtifactList],
      [share, handleArtifactShare],
      [unshare, handleArtifactUnshare],
      [del, handleArtifactDelete]
    ] as const) {
      await handler(frame, c, off)
      expect(conn.sendError).toHaveBeenLastCalledWith(frame.id, 'SCOPE_DENIED', expect.any(String), false, {
        reason: 'not-enabled'
      })
    }
  })

  it('passes a refusal’s code, retryability, reason and details through', async () => {
    const { artifacts, conn, deps, c } = setup()
    artifacts.begin.mockRejectedValueOnce(new ArtifactRefusal('not-producer', 'SCOPE_DENIED', 'not yours'))
    await handleArtifactPublishBegin(begin, c, deps)
    expect(conn.sendError).toHaveBeenLastCalledWith(begin.id, 'SCOPE_DENIED', 'not yours', false, {
      reason: 'not-producer'
    })
    artifacts.complete.mockRejectedValueOnce(
      new ArtifactRefusal('incomplete', 'CONFLICT', '1 file(s) are missing', false, { paths: ['index.html'] })
    )
    await handleArtifactPublishComplete(complete, c, deps)
    expect(conn.sendError).toHaveBeenLastCalledWith(complete.id, 'CONFLICT', '1 file(s) are missing', false, {
      reason: 'incomplete',
      paths: ['index.html']
    })
    artifacts.share.mockRejectedValueOnce(new ArtifactRefusal('no-member-authority', 'SCOPE_DENIED', 'no member'))
    await handleArtifactShare(share, c, deps)
    expect(conn.sendError).toHaveBeenLastCalledWith(share.id, 'SCOPE_DENIED', 'no member', false, {
      reason: 'no-member-authority'
    })
    artifacts.delete.mockRejectedValueOnce(new ArtifactRefusal('delete-forbidden', 'SCOPE_DENIED', 'not the owner'))
    await handleArtifactDelete(del, c, deps)
    expect(conn.sendError).toHaveBeenLastCalledWith(del.id, 'SCOPE_DENIED', 'not the owner', false, {
      reason: 'delete-forbidden'
    })
  })

  it('lets a manifest over the revision limits decode, so the service refuses it by name', () => {
    const files = Array.from({ length: 201 }, (_, i) => ({ ...manifest.files[0]!, path: `f${i}.html` }))
    const over = frameOf('artifact/publish/begin', {
      agentId,
      sessionId: 'webchat:s-1',
      title: 'Report',
      manifest: { entry: 'f0.html', files },
      idempotencyKey: 'publish-0002',
      network: 'cluster'
    })
    expect(over.type).toBe('artifact/publish/begin')
  })

  it('answers an unexpected failure as a retryable INTERNAL and logs it', async () => {
    const { artifacts, conn, deps, log, c } = setup()
    artifacts.fetch.mockRejectedValueOnce(new Error('database down'))
    await handleArtifactFetch(fetch, c, deps)
    expect(conn.sendError).toHaveBeenLastCalledWith(fetch.id, 'INTERNAL', expect.any(String), true)
    expect(log.error).toHaveBeenCalled()
  })
})
