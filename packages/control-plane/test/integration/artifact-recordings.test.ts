// Recordings beside an artifact's document (google-meeting-service.md §7.3, artifacts.md §10.2) against real Postgres.
import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { prisma } from '../setup.db.js'
import { agentAndSession, harness, manifestOf, publish } from '../fixtures/artifacts.js'
import { DEFAULT_ORG_ID, DEFAULT_OWNER_ID } from '../../prisma/seed.js'
import { ArtifactRefusal, type ArtifactServiceDeps } from '../../src/artifacts/service.js'
import type { AgentRecord } from '../../src/persistence/ports.js'
import { ARTIFACT_MAX_BYTES, type ArtifactManifest, type ArtifactManifestFile } from '@agentconnect.md/protocol'

const doc = manifestOf(['meeting.md', '# Meeting\n\n[Part 1](part-1.webm)', 'text/markdown']).files[0]!
// Larger than a whole revision may be, which only a recording is allowed.
const recording = (path = 'part-1.webm', mediaType = 'audio/webm', bytes = ARTIFACT_MAX_BYTES + 1) =>
  ({ path, sha256: 'a'.repeat(64), bytes, mediaType, role: 'recording' }) satisfies ArtifactManifestFile
const withRecordings = (...files: ArtifactManifestFile[]): ArtifactManifest => ({
  entry: doc.path,
  files: [doc, ...files]
})

const reasonOf = async (p: Promise<unknown>) => {
  const err = await p.catch((e: unknown) => e)
  expect(err).toBeInstanceOf(ArtifactRefusal)
  return (err as ArtifactRefusal).reason
}

function begin(h: ReturnType<typeof harness>, agent: AgentRecord, sessionId: string, manifest: ArtifactManifest) {
  return h.service.begin(DEFAULT_ORG_ID, agent, {
    agentId: agent.id,
    sessionId,
    title: 'Meeting',
    manifest,
    idempotencyKey: `rec-${randomUUID()}`,
    network: 'cluster',
    initiator: { kind: 'console', userId: DEFAULT_OWNER_ID }
  })
}

const asked: string[] = []
const withSwitch = (on: boolean, extra: Partial<ArtifactServiceDeps> = {}) =>
  harness(undefined, undefined, {
    meetingIntegration: async (agentId) => {
      asked.push(agentId)
      return on
    },
    ...extra
  })

describe('recordings beside an artifact document', () => {
  it('takes several outside the revision limit while the agent has Google Meeting, and counts them as files and toward the total', async () => {
    const h = withSwitch(true)
    const { agent, sessionId } = await agentAndSession()
    const manifest = withRecordings(recording(), recording('part-2.ogg', 'audio/ogg'))
    const published = await publish(h, agent, sessionId, { manifest })
    expect(asked.at(-1)).toBe(agent.id)
    const revision = await prisma.artifactRevision.findFirstOrThrow({ where: { artifactId: published.artifactId } })
    expect(revision).toMatchObject({ manifest, fileCount: 3, totalBytes: doc.bytes + 2 * (ARTIFACT_MAX_BYTES + 1) })
    // An HTML page may carry them too.
    const page = manifestOf(['index.html', '<a href="part-1.webm">Part 1</a>', 'text/html']).files[0]!
    expect(
      (await publish(h, agent, sessionId, { manifest: { entry: 'index.html', files: [page, recording()] } })).revision
    ).toBe(1)

    // The organization's total, the transfer cap and the file count still bound them.
    const limited = withSwitch(true, { orgBytesLimit: async () => ARTIFACT_MAX_BYTES })
    expect(await reasonOf(begin(limited, agent, sessionId, withRecordings(recording())))).toBe('org-limit')
    expect(
      await reasonOf(begin(h, agent, sessionId, withRecordings(recording('big.webm', 'audio/webm', 2 ** 31))))
    ).toBe('too-large')
    const many = Array.from({ length: 200 }, (_, i) => recording(`part-${i}.webm`, 'audio/webm', 10))
    expect(await reasonOf(begin(h, agent, sessionId, withRecordings(...many)))).toBe('revision-limit')
    // A file without the role is still held to the byte limit.
    const { role: _role, ...unmarked } = recording()
    expect(await reasonOf(begin(h, agent, sessionId, withRecordings(unmarked)))).toBe('revision-limit')
  })

  it('is refused while the agent does not have Google Meeting, without a meeting service, without a document, and for anything but audio', async () => {
    const { agent, sessionId } = await agentAndSession()
    expect(await reasonOf(begin(withSwitch(false), agent, sessionId, withRecordings(recording())))).toBe('notes-format')
    expect(await reasonOf(begin(harness(), agent, sessionId, withRecordings(recording())))).toBe('notes-format')
    const h = withSwitch(true)
    expect(await reasonOf(begin(h, agent, sessionId, { entry: 'part-1.webm', files: [recording()] }))).toBe(
      'notes-format'
    )
    expect(await reasonOf(begin(h, agent, sessionId, { ...withRecordings(recording()), entry: 'part-1.webm' }))).toBe(
      'notes-format'
    )
    const image = manifestOf(['cover.png', 'png', 'image/png']).files[0]!
    expect(await reasonOf(begin(h, agent, sessionId, { entry: 'cover.png', files: [image, recording()] }))).toBe(
      'notes-format'
    )
    // A Word document is a document too, but only Markdown or HTML may carry recordings.
    for (const mediaType of [
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'application/octet-stream'
    ]) {
      const docx = manifestOf(['minutes.docx', 'docx', mediaType]).files[0]!
      expect(
        await reasonOf(
          begin(h, agent, sessionId, {
            entry: 'minutes.docx',
            files: [docx, recording('part-1.webm', 'audio/webm', 201 * 1024 * 1024)]
          })
        )
      ).toBe('notes-format')
    }
    expect(await reasonOf(begin(h, agent, sessionId, withRecordings(recording('call.webm', 'video/webm'))))).toBe(
      'notes-format'
    )
  })
})
