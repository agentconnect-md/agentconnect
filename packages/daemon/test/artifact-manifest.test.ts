// The publish side's manifest building (artifacts.md §5.3–§5.4, §10.2): walk, path rules, limits, entry, hashing.
import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { ARTIFACT_MAX_BYTES, ARTIFACT_MAX_FILES } from '@agentconnect.md/protocol'
import {
  artifactDirName,
  artifactAudioType,
  artifactIdempotencyKey,
  artifactMediaType,
  ArtifactToolError,
  buildArtifactManifest
} from '../src/artifacts/manifest.js'
import { fakeTree, type FakeNode as Node } from './artifact-tree-support.js'

const sha = (text: string): string => createHash('sha256').update(text).digest('hex')
const build = (root: Node, opts: { label?: string; entry?: string; maxFileBytes?: number } = {}) =>
  buildArtifactManifest(fakeTree(root), {
    label: opts.label ?? 'files:outputs/site',
    ...(opts.entry !== undefined ? { entry: opts.entry } : {}),
    maxFileBytes: opts.maxFileBytes ?? ARTIFACT_MAX_BYTES
  })

describe('buildArtifactManifest', () => {
  it('makes a single file a one-file manifest named by its base name', async () => {
    const built = await build('<h1>hi</h1>', { label: 'files:outputs/report.html' })
    expect(built.manifest).toEqual({
      entry: 'report.html',
      files: [{ path: 'report.html', sha256: sha('<h1>hi</h1>'), bytes: 11, mediaType: 'text/html' }]
    })
    expect(built.files[0]!.rel).toBe('')
  })

  it('walks a directory in sorted order, leaves out .git, and checks the entry', async () => {
    const built = await build(
      { 'index.html': 'x', assets: { 'app.js': 'y', 'logo.svg': 'z' }, '.git': { HEAD: 'ref' } },
      { entry: './index.html' }
    )
    expect(built.manifest.entry).toBe('index.html')
    expect(built.manifest.files.map((f) => [f.path, f.mediaType])).toEqual([
      ['assets/app.js', 'text/javascript'],
      ['assets/logo.svg', 'image/svg+xml'],
      ['index.html', 'text/html']
    ])
    expect(built.skipped).toEqual(['.git'])
  })

  it('requires an entry for a directory of several files, suggesting index.html', async () => {
    await expect(build({ 'index.html': 'x', 'a.css': 'y' })).rejects.toThrow(
      /name the one that opens first as `entry` \(for example "index.html"\)/
    )
    await expect(build({ 'index.html': 'x', 'a.css': 'y' }, { entry: 'main.html' })).rejects.toThrow(
      /the entry "main.html" is not one of the files/
    )
    // One file needs no entry.
    expect((await build({ 'only.md': '# hi' })).manifest.entry).toBe('only.md')
  })

  it('refuses links and special files, and an empty file, by name before any upload', async () => {
    await expect(build({ 'index.html': 'x', secret: { link: true } }, { entry: 'index.html' })).rejects.toThrow(
      /"files:outputs\/site\/secret" is a symbolic link or special file/
    )
    await expect(build({ link: true })).rejects.toThrow(/is a symbolic link or special file/)
    await expect(build({ 'index.html': 'x', 'empty.txt': '' }, { entry: 'index.html' })).rejects.toThrow(
      /"empty.txt" is empty/
    )
    await expect(build({})).rejects.toThrow(/holds no files/)
  })

  it('refuses paths that collide after case folding or Unicode normalization', async () => {
    await expect(build({ 'A.html': 'x', 'a.html': 'y' }, { entry: 'a.html' })).rejects.toThrow(
      /differ only in letter case or Unicode form/
    )
    await expect(build({ 'café.md': 'x', 'café.md': 'y' }, { entry: 'café.md' })).rejects.toThrow(
      /differ only in letter case/
    )
  })

  it('refuses a path the protocol rules reject', async () => {
    await expect(build({ 'a\\b.txt': 'x' })).rejects.toThrow(/contains a backslash/)
    await expect(build({ __ac: { 'sw.js': 'x' } })).rejects.toThrow(/reserved/)
  })

  it('stops at the file-count limit while walking', async () => {
    const many = Object.fromEntries(Array.from({ length: ARTIFACT_MAX_FILES + 1 }, (_, i) => [`f${i}.txt`, 'x']))
    const tree = fakeTree(many)
    await expect(buildArtifactManifest(tree, { label: 'out', entry: 'f0.txt', maxFileBytes: 1000 })).rejects.toThrow(
      /more than 200 files/
    )
    expect(tree.reads).toEqual([])
  })

  it('refuses a file over the per-file limit, and files that add up past the revision limit', async () => {
    await expect(
      build({ 'a.bin': 'x'.repeat(20), 'b.bin': 'y' }, { entry: 'a.bin', maxFileBytes: 10 })
    ).rejects.toThrow(/"a.bin" is 20 bytes, over this deployment's 10-byte limit per file/)
    const tree = fakeTree({ 'a.bin': 'x', 'b.bin': 'y' })
    // The second read gets what remains of the 200 MB budget; a file past it reads as too large.
    const budgets: number[] = []
    tree.read = async (rel, max) => {
      budgets.push(max)
      return rel === 'a.bin' ? { bytes: Buffer.from('x') } : { tooLarge: ARTIFACT_MAX_BYTES }
    }
    await expect(
      buildArtifactManifest(tree, { label: 'out', entry: 'a.bin', maxFileBytes: ARTIFACT_MAX_BYTES })
    ).rejects.toThrow(
      /add up to more than 200 MB \(209715201 bytes at "b.bin"\); an artifact revision holds at most 200 MB/
    )
    expect(budgets).toEqual([ARTIFACT_MAX_BYTES, ARTIFACT_MAX_BYTES - 1])
  })

  it('reports refusals as ArtifactToolError', async () => {
    await expect(build({ 'a.txt': '' })).rejects.toBeInstanceOf(ArtifactToolError)
  })
})

describe('buildArtifactManifest with recordings (google-meeting-service.md §7.3)', () => {
  const doc = '# Meeting\n\n[Part 1](audio-1.ogg)\n'
  const withRecordings = (
    root: Node,
    recordings: string[],
    extra: { entry?: string; maxRecordingBytes?: number } = {}
  ) =>
    buildArtifactManifest(fakeTree(root), {
      label: 'files:outputs/meeting',
      entry: extra.entry ?? 'notes.md',
      maxFileBytes: 100,
      recordings,
      ...(extra.maxRecordingBytes !== undefined ? { maxRecordingBytes: extra.maxRecordingBytes } : {})
    })

  it('marks each named audio file as a recording with its audio type, outside the revision budget', async () => {
    const tree = fakeTree({ 'notes.md': doc, 'audio-1.ogg': 'o'.repeat(500), 'part-2.webm': 'w', 'cover.png': 'p' })
    const budgets: Record<string, number> = {}
    const read = tree.read.bind(tree)
    tree.read = async (rel, max) => {
      budgets[rel] = max
      return read(rel, max)
    }
    const built = await buildArtifactManifest(tree, {
      label: 'files:outputs/meeting',
      entry: 'notes.md',
      maxFileBytes: 100,
      recordings: ['./audio-1.ogg', 'part-2.webm'],
      maxRecordingBytes: 1000
    })
    expect(built.manifest.files.map((f) => [f.path, f.mediaType, f.role])).toEqual([
      ['audio-1.ogg', 'audio/ogg', 'recording'],
      ['cover.png', 'image/png', undefined],
      ['notes.md', 'text/markdown', undefined],
      ['part-2.webm', 'audio/webm', 'recording']
    ])
    // A recording reads against the transfer cap, and leaves the other files' 200 MB budget untouched.
    expect(budgets).toEqual({ 'audio-1.ogg': 1000, 'cover.png': 100, 'notes.md': 100, 'part-2.webm': 1000 })
  })

  it('leaves recordings out of the 200 MB sum the way the control plane does, but still counts them as files', async () => {
    const page = '<a href="a.ogg">a</a>'
    const tree = fakeTree({ 'index.html': page, 'a.ogg': 'x' })
    // A recording as large as a whole revision, which only the role lets through.
    const audio = Buffer.alloc(ARTIFACT_MAX_BYTES, 1)
    tree.read = async (rel) => ({ bytes: rel === 'a.ogg' ? audio : Buffer.from(page) })
    const opts = { label: 'out', entry: 'index.html', maxFileBytes: ARTIFACT_MAX_BYTES, maxRecordingBytes: 2 ** 31 }
    const built = await buildArtifactManifest(tree, { ...opts, recordings: ['a.ogg'] })
    expect(built.manifest.files.find((f) => f.path === 'a.ogg')).toMatchObject({ role: 'recording' })
    // Unmarked, the same audio counts and the revision is over.
    await expect(buildArtifactManifest(tree, opts)).rejects.toThrow(/at most 200 MB/)
    const many = Object.fromEntries([
      ['notes.md', doc],
      ...Array.from({ length: ARTIFACT_MAX_FILES }, (_, i) => [`audio-${i}.ogg`, 'x'])
    ])
    await expect(withRecordings(many, ['audio-1.ogg'])).rejects.toThrow(/more than 200 files/)
  })

  it('keeps a base revision’s recordings that are still audio beside a document, and quietly drops the rest', async () => {
    const root = { 'notes.md': doc, 'audio-1.ogg': 'a', 'clip.mp4': 'v', 'cover.png': 'p' }
    const kept = ['audio-1.ogg', 'clip.mp4', 'gone.ogg', 'notes.md']
    const roles = async (entry: string) =>
      (
        await buildArtifactManifest(fakeTree(root), { label: 'out', entry, maxFileBytes: 100, keptRecordings: kept })
      ).manifest.files.map((f) => [f.path, f.role])
    expect(await roles('notes.md')).toEqual([
      ['audio-1.ogg', 'recording'],
      ['clip.mp4', undefined],
      ['cover.png', undefined],
      ['notes.md', undefined]
    ])
    // An entry that cannot link to them keeps none, and refuses nothing.
    expect((await roles('cover.png')).every(([, role]) => role === undefined)).toBe(true)
  })

  it('holds a recording to the per-file transfer cap', async () => {
    await expect(
      withRecordings({ 'notes.md': doc, 'audio-1.ogg': 'x'.repeat(50) }, ['audio-1.ogg'], { maxRecordingBytes: 10 })
    ).rejects.toThrow(/the recording "audio-1.ogg" is 50 bytes, over this deployment's 10-byte limit per file/)
  })

  it('refuses recordings that are not audio files of a directory beside a Markdown or HTML entry, before reading', async () => {
    const cases: [Node, string[], RegExp, string?][] = [
      [doc, ['audio-1.ogg'], /go in a directory beside the document/],
      [{ 'notes.md': doc, 'audio-1.ogg': 'x' }, ['missing.ogg'], /"missing.ogg" is not one of the files/],
      [{ 'notes.md': doc, 'audio-1.ogg': 'x' }, ['notes.md'], /the entry "notes.md" is the document/],
      [{ 'notes.md': doc, 'clip.mp4': 'x' }, ['clip.mp4'], /"clip.mp4" is not an audio file/],
      [{ 'minutes.pdf': 'x', 'audio-1.ogg': 'x' }, ['audio-1.ogg'], /"minutes.pdf" is neither/, 'minutes.pdf']
    ]
    for (const [root, recordings, pattern, entry] of cases) {
      const tree = fakeTree(root)
      const call = buildArtifactManifest(tree, {
        label: 'files:outputs/meeting',
        entry: entry ?? 'notes.md',
        maxFileBytes: 100,
        recordings
      })
      await expect(call).rejects.toThrow(pattern)
      await expect(call).rejects.toThrow(/getRecording.*never embed the audio/)
      expect(tree.reads).toEqual([])
    }
  })
})

describe('artifact helpers', () => {
  it('types files by extension through an allowlist', () => {
    expect(artifactMediaType('index.HTML')).toBe('text/html')
    expect(artifactMediaType('notes.md')).toBe('text/markdown')
    expect(artifactMediaType('report.pdf')).toBe('application/pdf')
    expect(artifactMediaType('main.ts')).toBe('text/plain')
    expect(artifactMediaType('blob.xyz')).toBe('application/octet-stream')
    expect(artifactMediaType('Makefile')).toBe('application/octet-stream')
  })

  it('types a recording by its audio extension, and nothing else', () => {
    expect(artifactAudioType('audio-1.ogg')).toBe('audio/ogg')
    expect(artifactAudioType('part.WEBM')).toBe('audio/webm')
    expect(artifactAudioType('call.mp3')).toBe('audio/mpeg')
    expect(artifactAudioType('clip.mp4')).toBeUndefined()
    expect(artifactAudioType('notes.md')).toBeUndefined()
  })

  it('keys a recording apart from the same bytes without the role, and leaves a plain key unchanged', () => {
    const file = { path: 'a.ogg', sha256: sha('x'), bytes: 1, mediaType: 'audio/ogg' }
    const base = { agentId: 'agent-1', sessionId: 'session-1', turn: 'msg-1', title: 'A' }
    const plain = artifactIdempotencyKey({ ...base, manifest: { entry: 'a.ogg', files: [file] } })
    const marked = artifactIdempotencyKey({
      ...base,
      manifest: { entry: 'a.ogg', files: [{ ...file, role: 'recording' as const }] }
    })
    expect(marked).not.toBe(plain)
  })

  it('keys a publication by turn, content and base, so a retry in the same turn reuses it', () => {
    const manifest = {
      entry: 'a.md',
      files: [{ path: 'a.md', sha256: sha('x'), bytes: 1, mediaType: 'text/markdown' }]
    }
    const base = { agentId: 'agent-1', sessionId: 'session-1', turn: 'msg-1', title: 'A', manifest }
    const key = artifactIdempotencyKey(base)
    expect(key).toMatch(/^pub-[0-9a-f]{48}$/)
    expect(artifactIdempotencyKey({ ...base })).toBe(key)
    expect(artifactIdempotencyKey({ ...base, turn: 'msg-2' })).not.toBe(key)
    expect(
      artifactIdempotencyKey({
        ...base,
        manifest: { ...manifest, files: [{ ...manifest.files[0]!, sha256: sha('y') }] }
      })
    ).not.toBe(key)
    const update = { ...base, artifactId: '0f8fad5b-d9cb-469f-a165-70867728950e' }
    expect(artifactIdempotencyKey({ ...update, base: 3 })).toBe(artifactIdempotencyKey({ ...update, base: 3 }))
    expect(artifactIdempotencyKey({ ...update, base: 3 })).not.toBe(artifactIdempotencyKey({ ...update, base: 4 }))
    expect(artifactIdempotencyKey({ ...update, base: 'replace' })).not.toBe(artifactIdempotencyKey(update))
  })

  it('names a fetch directory from the title, the id and the revision, safely', () => {
    const id = '0f8fad5b-d9cb-469f-a165-70867728950e'
    expect(artifactDirName('Q3 revenue report', id, 3)).toBe('Q3-revenue-report-0f8fad5b-r3')
    expect(artifactDirName('Q3 revenue report', id, 12)).toBe('Q3-revenue-report-0f8fad5b-r12')
    expect(artifactDirName('../../etc/passwd', id, 1)).toBe('etc-passwd-0f8fad5b-r1')
    expect(artifactDirName('...', id, 1)).toBe('artifact-0f8fad5b-r1')
    expect(artifactDirName('季度报告', id, 1)).toBe('季度报告-0f8fad5b-r1')
    expect(artifactDirName('x'.repeat(300), id, 1)).toHaveLength(60 + 12)
  })
})
