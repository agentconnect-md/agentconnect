import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  ARTIFACT_MAX_BYTES,
  ARTIFACT_MAX_FILES,
  artifactRevisionLimitProblem,
  formatArtifactBytes,
  ArtifactManifest,
  ArtifactManifestFile,
  ArtifactPublishBeginOk,
  ArtifactListEntry,
  ArtifactPublishBeginReq,
  ArtifactRefusalReason,
  ArtifactShareOk,
  ArtifactShareReq,
  ArtifactTitle,
  ArtifactUnshareOk,
  ArtifactUnshareReq,
  ArtifactPublished,
  ARTIFACT_LINKS_FEATURE,
  ArtifactDeleteOk,
  ArtifactDeleteReq,
  ArtifactStaleBase,
  ArtifactCannotChange,
  ArtifactShareResult,
  ARTIFACT_SHARING_FEATURE,
  ARTIFACT_FOLDERS_FEATURE,
  ArtifactFolderCreateReq,
  ArtifactFolderListReq,
  ArtifactFolderSummary,
  ARTIFACT_STALE_PATHS_MAX,
  artifactPathProblem,
  buildEnvelope,
  decodeEnvelope,
  encode,
  formatArtifactMarker,
  isFrameType,
  parseArtifactMarker
} from '../index.js'

const AGENT = '11111111-1111-4111-8111-111111111111'
const ARTIFACT = '22222222-2222-4222-8222-222222222222'
const SHA = 'a'.repeat(64)
const file = (path: string, bytes = 10) => ({ path, sha256: SHA, bytes, mediaType: 'text/html' })

describe('artifact path rules (artifacts.md §5.4)', () => {
  it.each([
    'index.html',
    'assets/app.js',
    'a b/ü.md',
    '.well-known/x',
    'dir.git/x',
    '..hidden',
    'sub/__ac/x',
    '__ac',
    '__acx/y'
  ])('accepts %s', (p) => {
    expect(artifactPathProblem(p)).toBeUndefined()
  })

  it.each([
    ['', /empty/],
    ['/etc/passwd', /absolute/],
    ['a\\b', /backslash/],
    ['a\u0000b', /control/],
    ['a\nb', /control/],
    ['a//b', /empty segment/],
    ['a/', /empty segment/],
    ['./a', /`\.`/],
    ['a/../b', /`\.`/],
    ['.git/config', /\.git/],
    ['sub/.GIT/HEAD', /\.git/],
    ['__ac/shim', /reserved/],
    ['__AC/sw.js', /reserved/],
    [`${'x'.repeat(256)}`, /segment/],
    [`${'a/'.repeat(400)}b`, /longer than/]
  ])('refuses %j', (p, why) => {
    expect(artifactPathProblem(p)).toMatch(why)
  })
})

describe('ArtifactManifest', () => {
  it('accepts a multi-file revision whose entry is one of its files', () => {
    expect(
      ArtifactManifest.safeParse({ entry: 'report.pdf', files: [file('report.pdf'), file('report.docx')] }).success
    ).toBe(true)
  })

  it('refuses an entry that is not a file', () => {
    expect(ArtifactManifest.safeParse({ entry: 'index.html', files: [file('app.js')] }).success).toBe(false)
  })

  it('refuses paths that collide after case folding or Unicode normalization', () => {
    expect(ArtifactManifest.safeParse({ entry: 'A.md', files: [file('A.md'), file('a.md')] }).success).toBe(false)
    const composed = 'café.md'
    const decomposed = 'café.md'
    expect(ArtifactManifest.safeParse({ entry: composed, files: [file(composed), file(decomposed)] }).success).toBe(
      false
    )
    expect(ArtifactManifest.safeParse({ entry: 'straße', files: [file('straße'), file('STRASSE')] }).success).toBe(
      false
    )
  })

  it('refuses a file inside another file', () => {
    expect(ArtifactManifest.safeParse({ entry: 'a', files: [file('a'), file('A/b')] }).success).toBe(false)
  })

  it('leaves the file count and the total size to the named limit check', () => {
    const many = Array.from({ length: ARTIFACT_MAX_FILES + 1 }, (_, i) => file(`f${i}.txt`))
    expect(ArtifactManifest.safeParse({ entry: 'f0.txt', files: many }).success).toBe(true)
    expect(artifactRevisionLimitProblem({ files: many })).toMatchObject({
      rule: 'files',
      limit: ARTIFACT_MAX_FILES,
      actual: ARTIFACT_MAX_FILES + 1,
      message: `a revision holds at most 200 files, and this one has 201`
    })
    const atLimit = Array.from({ length: ARTIFACT_MAX_FILES }, (_, i) => file(`f${i}.txt`))
    expect(artifactRevisionLimitProblem({ files: atLimit })).toBeUndefined()
  })

  it('holds a revision to 200 MB in total', () => {
    expect(ARTIFACT_MAX_BYTES).toBe(200 * 1024 * 1024)
    const half = Math.ceil(ARTIFACT_MAX_BYTES / 2) + 1
    const over = [file('a', half), file('b', half)]
    expect(ArtifactManifest.safeParse({ entry: 'a', files: over }).success).toBe(true)
    expect(artifactRevisionLimitProblem({ files: over })).toMatchObject({
      rule: 'bytes',
      limit: ARTIFACT_MAX_BYTES,
      actual: 2 * half,
      message: `a revision holds at most 200 MB, and this one has ${2 * half} bytes`
    })
    expect(artifactRevisionLimitProblem({ files: [file('a', ARTIFACT_MAX_BYTES)] })).toBeUndefined()
  })

  it('leaves a recording out of the revision bytes but counts it as a file', () => {
    const notes = file('notes.md', 1024)
    const recording = { ...file('recording.webm', ARTIFACT_MAX_BYTES), mediaType: 'audio/webm', role: 'recording' }
    expect(ArtifactManifest.parse({ entry: 'notes.md', files: [notes, recording] }).files[1]?.role).toBe('recording')
    expect(artifactRevisionLimitProblem({ files: [notes, ArtifactManifestFile.parse(recording)] })).toBeUndefined()
    expect(artifactRevisionLimitProblem({ files: [notes, { ...recording, role: undefined }] })).toMatchObject({
      rule: 'bytes',
      actual: ARTIFACT_MAX_BYTES + 1024
    })
    const many = Array.from({ length: ARTIFACT_MAX_FILES }, (_, i) => file(`f${i}.txt`))
    expect(artifactRevisionLimitProblem({ files: [...many, ArtifactManifestFile.parse(recording)] })).toMatchObject({
      rule: 'files',
      actual: ARTIFACT_MAX_FILES + 1
    })
  })

  it('parses a file with no role, as older manifests have, and refuses a role it does not know', () => {
    expect(ArtifactManifestFile.parse(file('a.md')).role).toBeUndefined()
    expect(ArtifactManifestFile.safeParse({ ...file('a.md'), role: 'video' }).success).toBe(false)
  })

  it('formats whole megabytes and leaves other sizes in bytes', () => {
    expect(formatArtifactBytes(ARTIFACT_MAX_BYTES)).toBe('200 MB')
    expect(formatArtifactBytes(1024 * 1024 + 1)).toBe('1048577 bytes')
  })

  it('refuses an empty file, an upper-case digest and a media type with parameters', () => {
    expect(ArtifactManifest.safeParse({ entry: 'a', files: [file('a', 0)] }).success).toBe(false)
    expect(ArtifactManifest.safeParse({ entry: 'a', files: [{ ...file('a'), sha256: 'A'.repeat(64) }] }).success).toBe(
      false
    )
    const typed = { ...file('a'), mediaType: 'text/html; charset=utf-8' }
    expect(ArtifactManifest.safeParse({ entry: 'a', files: [typed] }).success).toBe(false)
  })
})

describe('artifact frames', () => {
  const begin = {
    agentId: AGENT,
    sessionId: 'webchat:s-1',
    title: 'Q3 report',
    manifest: { entry: 'index.html', files: [file('index.html')] },
    idempotencyKey: 'publish-0001',
    network: 'cluster',
    initiator: { kind: 'console', userId: 'u-1' }
  }

  it('registers the seven request/reply pairs', () => {
    for (const type of [
      'artifact/publish/begin',
      'artifact/publish/complete',
      'artifact/fetch',
      'artifact/list',
      'artifact/share',
      'artifact/unshare',
      'artifact/delete'
    ]) {
      expect(isFrameType(type)).toBe(true)
      expect(isFrameType(`${type}/ok`)).toBe(true)
    }
  })

  it.each(['organizationConversation', 'publicConversation'] as const)(
    'accepts the %s organization default only for new artifacts',
    (field) => {
      expect(ArtifactPublishBeginReq.parse({ ...begin, [field]: true })[field]).toBe(true)
      expect(ArtifactPublishBeginReq.safeParse({ ...begin, [field]: false }).success).toBe(false)
      expect(ArtifactPublishBeginReq.safeParse({ ...begin, artifactId: ARTIFACT, [field]: true }).success).toBe(false)
    }
  )

  it('round-trips a publish begin through the envelope codec', () => {
    const decoded = decodeEnvelope(encode(buildEnvelope('artifact/publish/begin', begin)))
    expect(decoded.ok && decoded.frame.payload).toEqual(begin)
  })

  it('lets pre-correction CP object schemas strip the new default without seeing the old anonymous-default flag', () => {
    const legacyBegin = z.object(ArtifactPublishBeginReq.shape).omit({ organizationConversation: true })
    const legacyFolder = ArtifactFolderCreateReq.omit({ organizationConversation: true })
    const publish = legacyBegin.parse({ ...begin, organizationConversation: true })
    const folder = legacyFolder.parse({
      agentId: AGENT,
      sessionId: begin.sessionId,
      name: 'Channel reports',
      organizationConversation: true
    })
    for (const decoded of [publish, folder]) {
      expect(decoded).not.toHaveProperty('organizationConversation')
      expect(decoded.publicConversation).toBeUndefined()
    }
  })

  it('refuses a begin with a bad path, a blank title or a short idempotency key', () => {
    expect(ArtifactPublishBeginReq.safeParse(begin).success).toBe(true)
    const badPath = { ...begin, manifest: { entry: '../x', files: [file('../x')] } }
    expect(ArtifactPublishBeginReq.safeParse(badPath).success).toBe(false)
    expect(ArtifactPublishBeginReq.safeParse({ ...begin, title: '   ' }).success).toBe(false)
    expect(ArtifactTitle.safeParse('line one\nline two').success).toBe(false)
    expect(ArtifactPublishBeginReq.safeParse({ ...begin, idempotencyKey: 'short' }).success).toBe(false)
  })

  it('carries a base revision or a replace mark on an update, never both and never on a create', () => {
    const update = { ...begin, title: undefined, artifactId: ARTIFACT }
    expect(ArtifactPublishBeginReq.safeParse({ ...update, baseRevision: 3 }).success).toBe(true)
    expect(ArtifactPublishBeginReq.safeParse({ ...update, replace: true }).success).toBe(true)
    // Neither is what an older daemon sends; the CP treats it as a replacement.
    expect(ArtifactPublishBeginReq.safeParse(update).success).toBe(true)
    expect(ArtifactPublishBeginReq.safeParse({ ...update, baseRevision: 3, replace: true }).success).toBe(false)
    expect(ArtifactPublishBeginReq.safeParse({ ...update, baseRevision: 0 }).success).toBe(false)
    expect(ArtifactPublishBeginReq.safeParse({ ...update, replace: false }).success).toBe(false)
    expect(ArtifactPublishBeginReq.safeParse({ ...begin, baseRevision: 1 }).success).toBe(false)
    expect(ArtifactPublishBeginReq.safeParse({ ...begin, replace: true }).success).toBe(false)
  })

  it('describes a stale base with the latest revision and a capped list of changed paths', () => {
    const latest = {
      revision: 4,
      producedByAgentId: AGENT,
      producedByAgentName: 'Reporter',
      createdAt: '2026-11-28T10:00:00.000Z'
    }
    const changes = { added: ['b.css'], changed: ['index.html'], removed: [], omitted: 0 }
    expect(ArtifactStaleBase.safeParse({ baseRevision: 3, latest, changes }).success).toBe(true)
    // A replacement, or a base no longer kept, describes only the latest.
    expect(ArtifactStaleBase.safeParse({ latest }).success).toBe(true)
    const tooMany = Array.from({ length: ARTIFACT_STALE_PATHS_MAX + 1 }, (_, i) => `f${i}.txt`)
    expect(ArtifactStaleBase.safeParse({ latest, changes: { ...changes, added: tooMany } }).success).toBe(false)
    expect(ArtifactRefusalReason.safeParse('stale-base').success).toBe(true)
  })

  it('answers either PUTs for a pending revision or a replayed ready result', () => {
    const pending = { state: 'pending', artifactId: ARTIFACT, revision: 1, uploads: [], expiresAt: 1 }
    expect(ArtifactPublishBeginOk.safeParse(pending).success).toBe(true)
    const ready = {
      state: 'ready',
      artifactId: ARTIFACT,
      revision: 2,
      title: 'Q3 report',
      linkPath: `/acme/artifacts/${ARTIFACT}?revision=2`,
      audience: { visibility: 'org', owned: true }
    }
    expect(ArtifactPublishBeginOk.safeParse(ready).success).toBe(true)
  })
})

describe('artifact share frames', () => {
  const SHARE = '33333333-3333-4333-8333-333333333333'
  const share = {
    agentId: AGENT,
    sessionId: 'webchat:s-1',
    artifactId: ARTIFACT,
    audience: 'public',
    initiator: { kind: 'chat', integrationId: '44444444-4444-4444-8444-444444444444', memberId: 'U1' }
  }

  it('round-trips a share with or without a revision, and only for a public or org audience', () => {
    const decoded = decodeEnvelope(encode(buildEnvelope('artifact/share', share)))
    expect(decoded.ok && decoded.frame.payload).toEqual(share)
    expect(ArtifactShareReq.safeParse({ ...share, revision: 2 }).success).toBe(true)
    expect(ArtifactShareReq.safeParse({ ...share, revision: 0 }).success).toBe(false)
    expect(ArtifactShareReq.safeParse({ ...share, audience: 'private' }).success).toBe(false)
  })

  it('asks for the latest link with no revision, or for one revision’s link', () => {
    expect(ARTIFACT_LINKS_FEATURE).toBe('artifact-links-v2')
    const latest = { ...share, kind: 'latest' }
    const decoded = decodeEnvelope(encode(buildEnvelope('artifact/share', latest)))
    expect(decoded.ok && decoded.frame.payload).toEqual(latest)
    expect(ArtifactShareReq.safeParse({ ...share, kind: 'revision', revision: 2 }).success).toBe(true)
    expect(ArtifactShareReq.safeParse({ ...latest, revision: 2 }).success).toBe(false)
    expect(ArtifactShareReq.safeParse({ ...share, kind: 'pinned' }).success).toBe(false)
  })

  it('sets general access with no link, or asks for a link with an audience', () => {
    expect(ARTIFACT_SHARING_FEATURE).toBe('artifact-sharing-v1')
    const { audience: _audience, ...bare } = share
    const general = { ...bare, generalAccess: { tier: 'link', role: 'viewer', listed: false } }
    const decoded = decodeEnvelope(encode(buildEnvelope('artifact/share', general)))
    expect(decoded.ok && decoded.frame.payload).toEqual(general)
    expect(ArtifactShareReq.safeParse({ ...general, audience: 'public' }).success).toBe(false)
    expect(ArtifactShareReq.safeParse({ ...general, revision: 2 }).success).toBe(false)
    expect(ArtifactShareReq.safeParse({ ...general, kind: 'latest' }).success).toBe(false)
    expect(ArtifactShareReq.safeParse(bare).success).toBe(false)
    expect(
      ArtifactShareReq.safeParse({ ...bare, generalAccess: { tier: 'everyone', role: 'viewer', listed: false } })
        .success
    ).toBe(false)
    const access = {
      owner: 'member',
      generalAccess: { tier: 'link', role: 'viewer', listed: false },
      entries: 0,
      public: true
    }
    const answered = { artifactId: ARTIFACT, title: 'Q3 report', access, linkPath: `/acme/artifacts/${ARTIFACT}` }
    expect(ArtifactShareResult.safeParse(answered).success).toBe(true)
    expect(ArtifactShareResult.safeParse({ ...answered, access: { ...access, owner: 'someone' } }).success).toBe(false)
  })

  it('names a viewer’s owner and a turn tied to no person', () => {
    expect(ArtifactCannotChange.safeParse({ who: 'viewer', ownerName: 'Ana Example' }).success).toBe(true)
    expect(ArtifactCannotChange.safeParse({ who: 'nobody' }).success).toBe(true)
    expect(ArtifactRefusalReason.safeParse('no-conversation').success).toBe(true)
  })

  it('resets a link by id and answers the new address, or answers a link turned off', () => {
    const unshare = { agentId: AGENT, sessionId: 'webchat:s-1', artifactId: ARTIFACT, shareId: SHARE }
    expect(ArtifactUnshareReq.safeParse({ ...unshare, reset: true }).success).toBe(true)
    expect(ArtifactUnshareReq.safeParse({ ...unshare, reset: false }).success).toBe(false)
    const base = { shareId: SHARE, artifactId: ARTIFACT, kind: 'latest', revision: 3, audience: 'public' }
    expect(ArtifactUnshareOk.safeParse({ ...base, revokedAt: '2026-11-27T10:00:00.000Z' }).success).toBe(true)
    expect(
      ArtifactUnshareOk.safeParse({
        ...base,
        reset: { displayTail: '…abcdef', live: true, linkPath: '/share/token' }
      }).success
    ).toBe(true)
    // An organization owner who cannot view the artifact resets without receiving the address.
    expect(ArtifactUnshareOk.safeParse({ ...base, reset: { displayTail: '…abcdef', live: false } }).success).toBe(true)
  })

  it('reports every live link with the publish result', () => {
    const published = {
      artifactId: ARTIFACT,
      revision: 2,
      title: 'Q3 report',
      linkPath: `/acme/artifacts/${ARTIFACT}?revision=2`,
      audience: { visibility: 'org', owned: true },
      links: [
        {
          shareId: SHARE,
          kind: 'latest',
          revision: 2,
          audience: 'public',
          displayTail: '…abcdef',
          createdAt: '2026-11-27T10:00:00.000Z'
        }
      ]
    }
    expect(ArtifactPublished.safeParse(published).success).toBe(true)
    const { links: _links, ...older } = published
    expect(ArtifactPublished.safeParse(older).success).toBe(true)
  })

  it('answers a share with its link and unshares by share id', () => {
    const ok = {
      shareId: SHARE,
      artifactId: ARTIFACT,
      revision: 1,
      audience: 'org',
      displayTail: '…abcdef',
      createdAt: '2026-11-27T10:00:00.000Z',
      linkPath: '/share/token',
      link: 'https://console.example.test/share/token'
    }
    expect(ArtifactShareOk.safeParse(ok).success).toBe(true)
    const unshare = { agentId: AGENT, sessionId: 'webchat:s-1', artifactId: ARTIFACT, shareId: SHARE }
    expect(ArtifactUnshareReq.safeParse(unshare).success).toBe(true)
    expect(ArtifactUnshareReq.safeParse({ ...unshare, shareId: 'https://console.example.test/share/x' }).success).toBe(
      false
    )
  })

  it('parses a list entry with or without shares, and names the share refusals', () => {
    const entry = {
      artifactId: ARTIFACT,
      title: 'Q3 report',
      audience: { visibility: 'org', owned: true },
      producedByAgent: true,
      updatedAt: '2026-11-27T10:00:00.000Z',
      latest: {
        revision: 1,
        entry: 'index.html',
        entryMediaType: 'text/html',
        fileCount: 1,
        totalBytes: 10,
        producedByAgentName: 'Analyst',
        createdAt: '2026-11-27T10:00:00.000Z'
      }
    }
    expect(ArtifactListEntry.safeParse(entry).success).toBe(true)
    const shares = [
      { shareId: SHARE, revision: 1, audience: 'public', displayTail: '…abcdef', createdAt: entry.updatedAt }
    ]
    expect(ArtifactListEntry.safeParse({ ...entry, shares }).success).toBe(true)
    for (const reason of [
      'no-member-authority',
      'share-forbidden',
      'revision-not-ready',
      'share-not-found',
      'revision-limit',
      'org-limit',
      'share-legacy'
    ]) {
      expect(ArtifactRefusalReason.safeParse(reason).success).toBe(true)
    }
  })
})

describe('artifact fork results (artifacts.md §7.4)', () => {
  const SOURCE = '33333333-3333-4333-8333-333333333333'

  it('names a fork’s source on a pending or ready revision 1, and the title only while the source exists', () => {
    const forkedFrom = { artifactId: SOURCE, revision: 2, title: 'Q3 report' }
    const pending = { state: 'pending', artifactId: ARTIFACT, revision: 1, uploads: [], expiresAt: 1, forkedFrom }
    expect(ArtifactPublishBeginOk.safeParse(pending).success).toBe(true)
    const ready = {
      state: 'ready',
      artifactId: ARTIFACT,
      revision: 1,
      title: 'Q3 report',
      linkPath: `/acme/artifacts/${ARTIFACT}?revision=1`,
      audience: { visibility: 'org', owned: true },
      forkedFrom: { artifactId: SOURCE, revision: 2 }
    }
    expect(ArtifactPublishBeginOk.safeParse(ready).success).toBe(true)
    expect(ArtifactPublishBeginOk.safeParse({ ...pending, forkedFrom: { artifactId: SOURCE } }).success).toBe(false)
  })

  it('names who a cannot-change refusal turned away', () => {
    expect(ArtifactRefusalReason.safeParse('cannot-change').success).toBe(true)
    for (const who of ['non-member', 'unlinked', 'trigger-creator']) {
      expect(ArtifactCannotChange.safeParse({ who }).success).toBe(true)
    }
    expect(ArtifactCannotChange.safeParse({ who: 'member' }).success).toBe(false)
  })
})

describe('artifact delete frames', () => {
  const del = { agentId: AGENT, sessionId: 'webchat:s-1', artifactId: ARTIFACT }

  it('round-trips a delete by artifact id, with or without an initiator, and names its refusal', () => {
    const withInitiator = { ...del, initiator: { kind: 'console', userId: 'u-1' } }
    const decoded = decodeEnvelope(encode(buildEnvelope('artifact/delete', withInitiator)))
    expect(decoded.ok && decoded.frame.payload).toEqual(withInitiator)
    expect(ArtifactDeleteReq.safeParse(del).success).toBe(true)
    expect(ArtifactDeleteReq.safeParse({ ...del, artifactId: 'not-a-uuid' }).success).toBe(false)
    const ok = { artifactId: ARTIFACT, title: 'Q3 report', deletedAt: '2026-11-27T10:00:00.000Z' }
    expect(ArtifactDeleteOk.safeParse(ok).success).toBe(true)
    expect(ArtifactDeleteOk.safeParse({ ...ok, deletedAt: 'yesterday' }).success).toBe(false)
    expect(ArtifactRefusalReason.safeParse('delete-forbidden').success).toBe(true)
  })
})

describe('artifact folder frames (artifacts.md §15)', () => {
  const FOLDER = '33333333-3333-4333-8333-333333333333'
  const base = { agentId: AGENT, sessionId: 'webchat:s1', initiator: { kind: 'console', userId: 'u-1' } } as const

  it('registers create and list, and names its feature', () => {
    expect(ARTIFACT_FOLDERS_FEATURE).toBe('artifact-folders-v1')
    for (const type of ['artifact/folder/create', 'artifact/folder/list']) {
      expect(isFrameType(type)).toBe(true)
      expect(isFrameType(`${type}/ok`)).toBe(true)
    }
    const create = { ...base, name: 'Launch', parentId: FOLDER }
    const decoded = decodeEnvelope(encode(buildEnvelope('artifact/folder/create', create)))
    expect(decoded.ok && decoded.frame.payload).toEqual(create)
    expect(ArtifactFolderCreateReq.safeParse({ ...base, name: ' ' }).success).toBe(false)
    expect(ArtifactFolderListReq.safeParse({ ...base, parentId: 'root' }).success).toBe(true)
    expect(ArtifactFolderListReq.safeParse({ ...base, parentId: 'top' }).success).toBe(false)
  })

  it('takes a folder only for a new artifact, and reports where the publish went', () => {
    const begin = {
      agentId: AGENT,
      sessionId: 'webchat:s1',
      title: 'Report',
      manifest: { entry: 'index.html', files: [file('index.html')] },
      idempotencyKey: 'publish-0001',
      network: 'cluster',
      folderId: FOLDER
    }
    expect(ArtifactPublishBeginReq.safeParse(begin).success).toBe(true)
    expect(ArtifactPublishBeginReq.safeParse({ ...begin, artifactId: ARTIFACT, replace: true }).success).toBe(false)
    const pending = {
      state: 'pending',
      artifactId: ARTIFACT,
      revision: 1,
      uploads: [],
      expiresAt: 1,
      folder: { placed: false, folderId: FOLDER, reason: 'cannot-add', message: 'you can only view it' }
    }
    expect(ArtifactPublishBeginOk.safeParse(pending).success).toBe(true)
    const placed = { ...pending, folder: { placed: true, folderId: FOLDER, name: 'Launch' } }
    expect(ArtifactPublishBeginOk.safeParse(placed).success).toBe(true)
  })

  it('summarizes a folder with its access and console address', () => {
    const summary = {
      folderId: FOLDER,
      name: 'Launch',
      path: [],
      role: 'owner',
      access: {
        owner: 'member',
        generalAccess: { tier: 'conversation', role: 'viewer', listed: false },
        conversationProvider: 'slack',
        entries: 0,
        public: false
      },
      linkPath: `/acme/artifacts?folder=${FOLDER}`,
      updatedAt: '2026-12-08T10:00:00.000Z'
    }
    expect(ArtifactFolderSummary.safeParse(summary).success).toBe(true)
  })
})

describe('artifact transcript marker', () => {
  it('round-trips titles with quotes, brackets, backslashes and newlines on one line', () => {
    for (const title of ['Q3 report', 'say "hi" ] [artifact: x]', 'back\\slash', 'two\nlines', '日本語']) {
      const marker = formatArtifactMarker({ artifactId: ARTIFACT, revision: 3, title })
      expect(marker.includes('\n')).toBe(false)
      expect(parseArtifactMarker(`Here it is.\n${marker}`)).toEqual({
        caption: 'Here it is.',
        artifact: { artifactId: ARTIFACT, revision: 3, title }
      })
    }
  })

  it('parses a marker alone and ignores one that is not on the last line', () => {
    const marker = formatArtifactMarker({ artifactId: ARTIFACT, revision: 1, title: 'x' })
    expect(parseArtifactMarker(marker)?.caption).toBe('')
    expect(parseArtifactMarker(`${marker}\nmore`)).toBeNull()
  })

  it('refuses malformed markers', () => {
    expect(parseArtifactMarker(`[artifact: ${ARTIFACT} r0 "x"]`)).toBeNull()
    expect(parseArtifactMarker(`[artifact: not-a-uuid-not-a-uuid-not-a-uuid-xxxx r1 "x"]`)).toBeNull()
    expect(parseArtifactMarker(`[artifact: ${ARTIFACT} r1 "unterminated]`)).toBeNull()
    expect(parseArtifactMarker(`[artifact: ${ARTIFACT} r1 "bad \\q escape"]`)).toBeNull()
    expect(() => formatArtifactMarker({ artifactId: 'X', revision: 1, title: 'x' })).toThrow()
  })
})
