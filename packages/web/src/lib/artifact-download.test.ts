import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { unzipSync, strFromU8 } from 'fflate'
import type { ArtifactManifestFile } from './artifact'

const api = vi.hoisted(() => ({
  fileUrl: vi.fn(),
  revision: vi.fn(),
  sharedUrl: vi.fn(),
  sign: vi.fn(),
  signShared: vi.fn(),
  ApiError: class ApiError extends Error {
    constructor(
      message: string,
      readonly status: number
    ) {
      super(message)
    }
  }
}))
const saved = vi.hoisted(() => ({ save: vi.fn() }))

vi.mock('@/lib/api', () => ({
  ApiError: api.ApiError,
  getArtifactFileUrl: api.fileUrl,
  getArtifactRevision: api.revision,
  getSharedArtifactFileUrl: api.sharedUrl,
  signArtifactFileUrls: api.sign,
  signSharedArtifactFileUrls: api.signShared
}))
vi.mock('@/lib/shared-file', () => ({ saveBlob: saved.save }))

import {
  ArtifactFetchError,
  batchSignedFileUrl,
  downloadArtifactFiles,
  downloadArtifactRevision,
  fetchArtifactFile,
  memberFileUrl,
  sharedFileUrl
} from './artifact-download'

const ID = '0b6d1d55-5f43-4c8e-9a51-2f0a8f5b1c3d'
const BODIES: Record<string, string> = {
  'report.pdf': '%PDF-1.7 fake',
  'source/report.docx': 'PK fake docx',
  'notes.md': '# Notes'
}
const LATER = '2030-01-01T00:00:00.000Z'
const signedAll = (paths: readonly string[]) =>
  paths.map((path) => ({ path, url: `https://store.example.test/${encodeURIComponent(path)}`, expiresAt: LATER }))
const file = (path: string, mediaType: string): ArtifactManifestFile => ({
  path,
  sha256: '0'.repeat(64),
  bytes: BODIES[path]!.length,
  mediaType
})

beforeEach(() => {
  api.fileUrl.mockImplementation(async (_id: string, _revision: number, path: string) => ({
    path,
    url: `https://store.example.test/${encodeURIComponent(path)}`
  }))
  api.sharedUrl.mockImplementation(async (_token: string, path: string) => ({
    path,
    url: `https://store.example.test/${encodeURIComponent(path)}`
  }))
  api.sign.mockImplementation(async (_id: string, _revision: number, paths: string[]) => signedAll(paths))
  api.signShared.mockImplementation(async (_token: string, paths: string[]) => signedAll(paths))
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      const path = decodeURIComponent(new URL(url).pathname.slice(1))
      const body = BODIES[path]
      return body === undefined ? new Response('gone', { status: 403 }) : new Response(body, { status: 200 })
    })
  )
})

afterEach(() => {
  vi.unstubAllGlobals()
  api.fileUrl.mockReset()
  api.revision.mockReset()
  api.sharedUrl.mockReset()
  api.sign.mockReset()
  api.signShared.mockReset()
  saved.save.mockReset()
})

describe('fetchArtifactFile', () => {
  it('types the bytes by the manifest, not by the store’s attachment headers, and reads without credentials', async () => {
    const blob = await fetchArtifactFile(memberFileUrl(ID, 2), { path: 'report.pdf', mediaType: 'application/pdf' })
    expect(blob.type).toBe('application/pdf')
    expect(await blob.text()).toBe(BODIES['report.pdf'])
    expect(api.fileUrl).toHaveBeenCalledWith(ID, 2, 'report.pdf')
    expect(vi.mocked(fetch).mock.calls[0]![1]).toMatchObject({ credentials: 'omit' })
  })

  it('reports a refused signed read', async () => {
    await expect(
      fetchArtifactFile(memberFileUrl(ID, 2), { path: 'missing.txt', mediaType: 'text/plain' })
    ).rejects.toBeInstanceOf(ArtifactFetchError)
  })
})

describe('downloadArtifactRevision', () => {
  it('saves a single file as itself under its manifest name', async () => {
    await downloadArtifactRevision(ID, 1, 'Notes', [file('notes.md', 'text/markdown')])
    expect(saved.save).toHaveBeenCalledTimes(1)
    const [blob, name] = saved.save.mock.calls[0]! as [Blob, string]
    expect(name).toBe('notes.md')
    expect(await blob.text()).toBe('# Notes')
  })

  it('zips every file of a multi-file revision under its manifest path, named after the title', async () => {
    api.revision.mockResolvedValue({
      manifest: {
        entry: 'report.pdf',
        files: [file('report.pdf', 'application/pdf'), file('source/report.docx', 'application/vnd.openxmlformats')]
      }
    })
    await downloadArtifactRevision(ID, 4, 'Q3 report: final')
    expect(api.revision).toHaveBeenCalledWith(ID, 4)
    // Both files signed in one request.
    expect(api.sign).toHaveBeenCalledExactlyOnceWith(ID, 4, ['report.pdf', 'source/report.docx'])
    expect(api.fileUrl).not.toHaveBeenCalled()
    const [blob, name] = saved.save.mock.calls[0]! as [Blob, string]
    expect(name).toBe('Q3 report- final.zip')
    expect(blob.type).toBe('application/zip')
    const entries = unzipSync(new Uint8Array(await blob.arrayBuffer()))
    expect(Object.keys(entries).sort()).toEqual(['report.pdf', 'source/report.docx'])
    expect(strFromU8(entries['source/report.docx']!)).toBe(BODIES['source/report.docx'])
  })

  it('saves nothing when one of the files cannot be read', async () => {
    await expect(
      downloadArtifactRevision(ID, 4, 'Broken', [
        file('report.pdf', 'application/pdf'),
        { ...file('notes.md', 'text/markdown'), path: 'gone.md' }
      ])
    ).rejects.toBeInstanceOf(ArtifactFetchError)
    expect(saved.save).not.toHaveBeenCalled()
  })
})

describe('downloadArtifactFiles', () => {
  it('reads every file through the resolver it is given, as a share page does', async () => {
    await downloadArtifactFiles(sharedFileUrl('tok', 4), 'Notes', [file('notes.md', 'text/markdown')])
    expect(api.sharedUrl).toHaveBeenCalledWith('tok', 'notes.md', 4)
    expect(api.fileUrl).not.toHaveBeenCalled()
    expect(saved.save.mock.calls[0]![1]).toBe('notes.md')
  })
})

describe('batch-signed file URLs (mobile-artifacts.md S2)', () => {
  const PATHS = ['report.pdf', 'source/report.docx', 'notes.md']

  it('signs the whole manifest once for concurrent reads and reuses each URL', async () => {
    const read = memberFileUrl(ID, 3, PATHS)
    await Promise.all([
      fetchArtifactFile(read, { path: 'notes.md', mediaType: 'text/markdown' }),
      fetchArtifactFile(read, { path: 'report.pdf', mediaType: 'application/pdf' })
    ])
    await fetchArtifactFile(read, { path: 'source/report.docx', mediaType: 'application/zip' })
    expect(api.sign).toHaveBeenCalledExactlyOnceWith(ID, 3, PATHS)
    expect(api.fileUrl).not.toHaveBeenCalled()
    expect(await read('notes.md')).toMatchObject({ cached: true, expiresAt: LATER })
  })

  it('signs a share link’s files with its token and revision', async () => {
    await fetchArtifactFile(sharedFileUrl('tok', 2, PATHS), { path: 'notes.md', mediaType: 'text/markdown' })
    expect(api.signShared).toHaveBeenCalledExactlyOnceWith('tok', PATHS, 2)
    expect(api.sharedUrl).not.toHaveBeenCalled()
  })

  it('keeps a single-file revision on the single route', async () => {
    await fetchArtifactFile(memberFileUrl(ID, 3, ['notes.md']), { path: 'notes.md', mediaType: 'text/markdown' })
    expect(api.sign).not.toHaveBeenCalled()
    expect(api.fileUrl).toHaveBeenCalledOnce()
  })

  it('signs in chunks of 200, only the chunk a read needs', async () => {
    const many = Array.from({ length: 450 }, (_, i) => `f${i}.txt`)
    const batch = vi.fn(async (paths: readonly string[]) => signedAll(paths))
    const single = vi.fn()
    const read = batchSignedFileUrl(single, batch, many)
    await Promise.all([read('f0.txt'), read('f449.txt'), read('f10.txt')])
    expect(batch.mock.calls.map(([paths]) => [paths[0], paths.length])).toEqual([
      ['f0.txt', 200],
      ['f400.txt', 50]
    ])
    expect(single).not.toHaveBeenCalled()
  })

  it('signs singly once a reused URL is about to expire, and keeps the fresh one', async () => {
    let now = Date.parse(LATER) - 10 * 60_000
    const single = vi.fn(async (path: string) => ({
      url: `https://store.example.test/fresh/${path}`,
      expiresAt: LATER
    }))
    const read = batchSignedFileUrl(
      single,
      async (paths) => signedAll(paths),
      PATHS,
      () => now
    )
    expect(await read('notes.md')).toMatchObject({ cached: true })
    now = Date.parse(LATER) - 30_000
    expect((await read('notes.md')).url).toBe('https://store.example.test/fresh/notes.md')
    expect(single).toHaveBeenCalledOnce()
  })

  it('re-signs a reused URL the store refuses, once', async () => {
    let refused = false
    vi.mocked(fetch).mockImplementation(async (url) => {
      if (!refused && String(url).includes('notes.md')) {
        refused = true
        return new Response('expired', { status: 403 })
      }
      return new Response('# Notes', { status: 200 })
    })
    const blob = await fetchArtifactFile(memberFileUrl(ID, 3, PATHS), { path: 'notes.md', mediaType: 'text/markdown' })
    expect(await blob.text()).toBe('# Notes')
    expect(api.fileUrl).toHaveBeenCalledExactlyOnceWith(ID, 3, 'notes.md')
  })

  describe('signing nobody answers', () => {
    const never = () => new Promise<never>(() => undefined)
    beforeEach(() => void vi.useFakeTimers())
    afterEach(() => void vi.useRealTimers())

    it('signs singly when the batch stalls, and never waits on that batch again', async () => {
      const single = vi.fn(async (path: string) => ({ url: `https://store.example.test/${path}` }))
      single.mockImplementationOnce(never)
      const urls = batchSignedFileUrl(single, never, PATHS)
      const notes = { path: 'notes.md', mediaType: 'text/markdown' }
      const first = fetchArtifactFile(urls, notes).catch((error: Error) => error.name)
      await vi.advanceTimersByTimeAsync(30_000)
      expect(await first).toBe('TimeoutError')
      expect(single).toHaveBeenCalledTimes(1)
      const blob = await fetchArtifactFile(urls, notes)
      expect(await blob.text()).toBe('# Notes')
      expect(single).toHaveBeenCalledTimes(2)
    })

    it('fails when signing a refused URL again stalls', async () => {
      vi.mocked(fetch).mockResolvedValue(new Response('expired', { status: 403 }))
      api.fileUrl.mockImplementation(never)
      const read = fetchArtifactFile(memberFileUrl(ID, 3, PATHS), {
        path: 'notes.md',
        mediaType: 'text/markdown'
      }).catch((error: Error) => error.name)
      await vi.advanceTimersByTimeAsync(30_000)
      expect(await read).toBe('TimeoutError')
    })
  })

  it('falls back to single signing for good on a CP without the batch route', async () => {
    const many = Array.from({ length: 250 }, (_, i) => `f${i}.txt`)
    const batch = vi.fn(async () => {
      throw new api.ApiError('not found', 404)
    })
    const single = vi.fn(async (path: string) => ({ url: `https://store.example.test/${path}` }))
    const read = batchSignedFileUrl(single, batch, many)
    await Promise.all([read('f0.txt'), read('f1.txt')])
    await read('f240.txt')
    expect(batch).toHaveBeenCalledOnce()
    expect(single.mock.calls.map(([path]) => path)).toEqual(['f0.txt', 'f1.txt', 'f240.txt'])
  })

  it('answers a failed batch’s reads singly, which carry the route’s own refusal', async () => {
    const batch = vi.fn(async () => {
      throw new api.ApiError('moved', 409)
    })
    const single = vi.fn(async () => {
      throw new api.ApiError('moved', 409)
    })
    await expect(batchSignedFileUrl(single, batch, PATHS)('notes.md')).rejects.toMatchObject({ status: 409 })
    expect(single).toHaveBeenCalledOnce()
  })
})
