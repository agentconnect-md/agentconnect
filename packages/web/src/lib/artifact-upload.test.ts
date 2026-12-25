// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ARTIFACT_MAX_BYTES } from '@agentconnect.md/protocol'
import { ApiError } from './api'
import {
  ARTIFACT_UPLOAD_MAX_BYTES,
  artifactFileProblem,
  artifactUploadFailure,
  artifactUploadLimit,
  looksSecret,
  PublicFolderError,
  uploadArtifactFile,
  uploadReachOf
} from './artifact-upload'

afterEach(() => {
  delete window.__AC_ENV
})

describe('the upload limit', () => {
  it('mirrors the protocol, and is lower where one PUT carries less', () => {
    expect(ARTIFACT_UPLOAD_MAX_BYTES).toBe(ARTIFACT_MAX_BYTES)
    window.__AC_ENV = { FILE_TRANSFER_MAX_BYTES: String(10 * ARTIFACT_MAX_BYTES) }
    expect(artifactUploadLimit()).toBe(ARTIFACT_MAX_BYTES)
    window.__AC_ENV = { FILE_TRANSFER_MAX_BYTES: String(10 * ARTIFACT_MAX_BYTES), FILE_TRANSFER_PART_BYTES: '1000' }
    expect(artifactUploadLimit()).toBe(1000)
  })

  it('takes a file of exactly the limit', () => {
    expect(artifactFileProblem(10, 10)).toBeNull()
    expect(artifactFileProblem(11, 10)?.problem).toBe('tooLarge')
    expect(artifactFileProblem(0, 10)?.problem).toBe('empty')
  })
})

describe('who an upload reaches', () => {
  const folder = (tier: 'restricted' | 'organization' | 'link', over: object = {}) =>
    ({
      sharing: { generalAccess: { tier }, entries: [] },
      viewerIsOwner: true,
      nested: false,
      ...over
    }) as unknown as Parameters<typeof uploadReachOf>[0]

  it('is private only at the top level or in the person’s own unshared top-level folder', () => {
    expect(uploadReachOf(null)).toBe('private')
    expect(uploadReachOf(folder('restricted'))).toBe('private')
    expect(uploadReachOf(folder('organization'))).toBe('shared')
    expect(uploadReachOf(folder('restricted', { viewerIsOwner: false }))).toBe('shared')
    expect(uploadReachOf(folder('restricted', { nested: true }))).toBe('shared')
    expect(uploadReachOf(folder('restricted', { nested: undefined }))).toBe('shared')
    expect(uploadReachOf(folder('link', { nested: true }))).toBe('public')
  })

  it('spots names keys and passwords are kept under, not their examples or public halves', () => {
    const names = ['.env', '.ENV.production', 'server.pem', 'tls.key', 'cert.p12', 'id_rsa', 'credentials-prod.json']
    expect(names.filter((name) => !looksSecret(name))).toEqual([])
    const plain = ['.env.example', 'id_rsa.pub', 'keynote.pdf', 'environment.md', 'credentials.md', 'monkey']
    expect(plain.filter(looksSecret)).toEqual([])
  })
})

describe('artifactUploadFailure', () => {
  const of = (status: number, code?: string) => artifactUploadFailure(new ApiError('x', status, code))

  it('offers a retry only where one can help, with a fresh key once the old record is gone', () => {
    expect(of(403, 'ARTIFACT_FOLDER_ADD_FORBIDDEN')).toEqual({ problem: 'addForbidden', retry: false, newKey: false })
    expect(of(404, 'ARTIFACT_FOLDER_NOT_FOUND')).toEqual({ problem: 'folderGone', retry: false, newKey: false })
    expect(of(400, 'ARTIFACT_TOO_LARGE')).toMatchObject({ problem: 'tooLarge', retry: false })
    expect(of(409, 'ARTIFACT_UPLOAD_INCOMPLETE')).toEqual({ problem: 'failed', retry: true, newKey: false })
    expect(of(404)).toEqual({ problem: 'failed', retry: true, newKey: true })
    expect(of(409, 'ARTIFACT_IDEMPOTENCY_CONFLICT')).toEqual({ problem: 'failed', retry: true, newKey: true })
    expect(artifactUploadFailure(new PublicFolderError())).toEqual({
      problem: 'folderPublic',
      retry: true,
      newKey: false
    })
    expect(artifactUploadFailure(new TypeError('offline'))).toEqual({ problem: 'failed', retry: true, newKey: false })
  })
})

describe('an upload the control plane slows down', () => {
  const json = (status: number, body: object) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
  const limited = () =>
    json(429, { code: 'ARTIFACT_RATE_LIMITED', message: 'slow down', details: { retryAfterSec: 7 } })
  const begun = () =>
    json(201, { state: 'pending', artifactId: 'a1', upload: { url: 'https://s.example.test', headers: {} } })
  const start = (signal = new AbortController().signal) =>
    uploadArtifactFile(
      { orgId: 'org-1', folderId: null, file: new File(['hello'], 'a.txt'), key: 'k', publicConfirmed: false },
      { signal, onProgress: () => {}, put: async () => {} }
    )
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('waits as long as it is told at both calls, then goes on', async () => {
    vi.useFakeTimers()
    const answers = [limited(), begun(), limited(), json(200, { sharing: { generalAccess: { tier: 'restricted' } } })]
    const fetch = vi.fn(async () => answers.shift()!)
    vi.stubGlobal('fetch', fetch)
    const done = start()
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1))
    await vi.advanceTimersByTimeAsync(6_900)
    expect(fetch).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(200)
    expect(fetch).toHaveBeenCalledTimes(3)
    await vi.advanceTimersByTimeAsync(7_000)
    await expect(done).resolves.toEqual({ artifactId: 'a1', isPublic: false })
  })

  it('stops waiting when the upload is cancelled, and gives up after a few tries', async () => {
    vi.useFakeTimers()
    const fetch = vi.fn(async () => limited())
    vi.stubGlobal('fetch', fetch)
    const abort = new AbortController()
    const cancelled = start(abort.signal).catch((error: unknown) => error)
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1))
    abort.abort(new Error('cancelled'))
    expect(await cancelled).toMatchObject({ message: 'cancelled' })
    const refused = start().catch((error: unknown) => error)
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2))
    await vi.advanceTimersByTimeAsync(60_000)
    expect(artifactUploadFailure(await refused)).toEqual({ problem: 'tooFast', retry: true, newKey: false })
    expect(fetch).toHaveBeenCalledTimes(6)
  })
})
