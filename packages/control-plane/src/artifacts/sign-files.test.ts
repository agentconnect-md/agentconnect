import { describe, expect, it, vi } from 'vitest'
import type { ArtifactRevisionRecord } from '../persistence/ports.js'
import { signFiles } from './sign-files.js'

const file = (path: string, mediaType = 'text/html') => ({ path, sha256: 'a'.repeat(64), bytes: 3, mediaType })

const revision = {
  number: 1,
  manifest: { entry: 'index.html', files: [file('index.html'), file('app.js', 'text/javascript'), file('img/a.png')] }
} as ArtifactRevisionRecord

const signer = () => ({
  fileDownload: vi.fn(async (_revision: ArtifactRevisionRecord, path: string) => ({
    url: `https://store.example.test/${path}`,
    headers: {},
    expiresAt: Date.UTC(2026, 0, 1)
  }))
})

describe('signFiles', () => {
  it('signs each path once, in request order, with its manifest fields', async () => {
    const artifacts = signer()
    const files = await signFiles(artifacts, revision, ['img/a.png', 'index.html'])
    expect(files).toEqual([
      { ...file('img/a.png'), url: 'https://store.example.test/img/a.png', expiresAt: '2026-01-01T00:00:00.000Z' },
      { ...file('index.html'), url: 'https://store.example.test/index.html', expiresAt: '2026-01-01T00:00:00.000Z' }
    ])
    expect(artifacts.fileDownload).toHaveBeenCalledTimes(2)
  })

  it('signs nothing when any path is outside the manifest', async () => {
    const artifacts = signer()
    expect(await signFiles(artifacts, revision, ['index.html', 'other.html'])).toBeNull()
    expect(artifacts.fileDownload).not.toHaveBeenCalled()
  })

  it('answers null when a file cannot be signed', async () => {
    const artifacts = { fileDownload: vi.fn(async () => undefined) }
    expect(await signFiles(artifacts, revision, ['index.html'])).toBeNull()
  })
})
