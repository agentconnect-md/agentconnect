// Uploading a file from the Artifacts page (artifacts.md §5.3, §11.5): hash it, PUT it straight to storage, then make it an artifact.
import { ApiError, completeArtifactUpload, createArtifactUpload } from './api'
import type { ArtifactFolderDto } from './artifact'
import { deploymentFileTransfer } from './shared-file'
import { browserHeaders, transferMimeType } from './webchat-file'

/** The protocol's ARTIFACT_MAX_BYTES, mirrored because its root entry is not bundler-safe; a test pins it. */
export const ARTIFACT_UPLOAD_MAX_BYTES = 200 * 1024 * 1024

/** The largest file an upload takes: an artifact's own limit, or the most one PUT carries on this deployment. */
export function artifactUploadLimit(): number {
  const transfer = deploymentFileTransfer()
  return Math.min(
    ARTIFACT_UPLOAD_MAX_BYTES,
    transfer?.maxBytes ?? Number.POSITIVE_INFINITY,
    transfer?.partBytes ?? Number.POSITIVE_INFINITY
  )
}

export type ArtifactUploadProblem =
  | 'empty'
  | 'tooLarge'
  | 'unreadable'
  | 'orgLimit'
  | 'tooManyPending'
  | 'tooFast'
  | 'addForbidden'
  | 'folderGone'
  | 'folderPublic'
  | 'unavailable'
  | 'notEnabled'
  | 'failed'

/** What a failed upload shows, whether trying the same file again can help, and whether that needs a fresh key. */
export interface ArtifactUploadFailure {
  problem: ArtifactUploadProblem
  retry: boolean
  newKey: boolean
}

const failure = (problem: ArtifactUploadProblem, retry = false, newKey = false): ArtifactUploadFailure => ({
  problem,
  retry,
  newKey
})

class UnreadableFileError extends Error {}

/** The folder is public and nobody confirmed that, as when it was opened to everyone after the page read it. */
export class PublicFolderError extends Error {}

/** Who can open what goes into a place: anyone with the link, other people, or the person alone. */
export type UploadReach = 'public' | 'shared' | 'private'

/** A folder's reach; one inside another counts as shared, since the people the folders above name can open it too. */
export function uploadReachOf(
  folder: Pick<ArtifactFolderDto, 'sharing' | 'viewerIsOwner' | 'nested'> | null
): UploadReach {
  if (!folder) return 'private'
  const { generalAccess, entries } = folder.sharing
  if (generalAccess.tier === 'link') return 'public'
  const alone =
    generalAccess.tier === 'restricted' && entries.length === 0 && folder.viewerIsOwner && folder.nested === false
  return alone ? 'private' : 'shared'
}

const SECRET_NAMES = [
  /^\.env(?!\.(?:example|sample|template)$)(?:\..+)?$/i,
  /\.(?:pem|key|p12)$/i,
  /^id_(?:rsa|dsa|ecdsa|ed25519)$/i,
  /^credentials.*\.json$/i
]

/** Whether a file's name is one keys and passwords are usually kept under. */
export function looksSecret(name: string): boolean {
  return SECRET_NAMES.some((pattern) => pattern.test(name))
}

/** A file refused before anything is sent, or null. */
export function artifactFileProblem(size: number, limit: number): ArtifactUploadFailure | null {
  if (size === 0) return failure('empty')
  return size > limit ? failure('tooLarge') : null
}

/** A failed step's failure; the key is kept while the record it names can still finish. */
export function artifactUploadFailure(error: unknown): ArtifactUploadFailure {
  if (error instanceof UnreadableFileError) return failure('unreadable')
  if (error instanceof PublicFolderError) return failure('folderPublic', true)
  if (!(error instanceof ApiError)) return failure('failed', true)
  switch (error.code) {
    case 'ARTIFACT_TOO_LARGE':
      return failure('tooLarge')
    case 'ARTIFACT_ORG_LIMIT':
      return failure('orgLimit', true)
    case 'ARTIFACT_UPLOADS_PENDING':
      return failure('tooManyPending', true)
    case 'ARTIFACT_RATE_LIMITED':
      return failure('tooFast', true)
    case 'ARTIFACT_FOLDER_ADD_FORBIDDEN':
      return failure('addForbidden')
    case 'ARTIFACT_FOLDER_NOT_FOUND':
      return failure('folderGone')
    case 'ARTIFACT_UPLOAD_UNAVAILABLE':
      return failure('unavailable', true)
    case 'ARTIFACTS_NOT_ENABLED':
      return failure('notEnabled')
    case 'ARTIFACT_IDEMPOTENCY_CONFLICT':
      return failure('failed', true, true)
  }
  return failure('failed', true, error.status === 404)
}

/** One idempotency key per chosen file, reused by its retries so a lost answer never makes two artifacts. */
export function newUploadKey(): string {
  return crypto.randomUUID()
}

async function hexSha256(file: Blob): Promise<string> {
  let bytes: ArrayBuffer
  try {
    bytes = await file.arrayBuffer()
  } catch {
    // A folder, or a file moved or changed since it was chosen.
    throw new UnreadableFileError()
  }
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), (byte) =>
    byte.toString(16).padStart(2, '0')
  ).join('')
}

/** One signed PUT with its progress, which `fetch` cannot report. */
export function putFile(
  request: { url: string; headers: Record<string, string> },
  file: Blob,
  opts: { signal: AbortSignal; onProgress: (sent: number) => void }
): Promise<void> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    const abort = () => xhr.abort()
    const done = (settle: () => void) => () => {
      opts.signal.removeEventListener('abort', abort)
      settle()
    }
    xhr.open('PUT', request.url)
    for (const [name, value] of Object.entries(browserHeaders(request.headers))) xhr.setRequestHeader(name, value)
    xhr.upload.onprogress = (event) => opts.onProgress(event.loaded)
    xhr.onload = done(() =>
      xhr.status >= 200 && xhr.status < 300
        ? resolve()
        : reject(new Error(`the object store refused the upload (HTTP ${xhr.status})`))
    )
    xhr.onerror = done(() => reject(new Error('the object store could not be reached')))
    xhr.onabort = done(() => reject(opts.signal.reason as Error))
    opts.signal.addEventListener('abort', abort)
    if (opts.signal.aborted) abort()
    xhr.send(file)
  })
}

const RATE_LIMIT_TRIES = 5

/** Runs one CP call, waiting as long as a rate limit says before the next try, so many small files go on by themselves. */
async function atAllowedRate<T>(call: () => Promise<T>, signal: AbortSignal): Promise<T> {
  for (let left = RATE_LIMIT_TRIES; ; left -= 1) {
    try {
      return await call()
    } catch (error) {
      if (!(error instanceof ApiError) || error.code !== 'ARTIFACT_RATE_LIMITED' || left <= 1) throw error
      const { retryAfterSec } = (error.details?.details ?? {}) as { retryAfterSec?: unknown }
      const seconds = typeof retryAfterSec === 'number' ? Math.min(60, Math.max(1, retryAfterSec)) : 5
      await new Promise<void>((resolve, reject) => {
        const stop = () => {
          clearTimeout(timer)
          reject(signal.reason as Error)
        }
        const timer = setTimeout(() => {
          signal.removeEventListener('abort', stop)
          resolve()
        }, seconds * 1000)
        signal.addEventListener('abort', stop, { once: true })
        if (signal.aborted) stop()
      })
    }
  }
}

/** Upload one file as a new artifact in `folderId`, or at the person's top level; resolves once it is ready, with whether anyone with the link can open it. */
export async function uploadArtifactFile(
  input: { orgId: string | undefined; folderId: string | null; file: File; key: string; publicConfirmed: boolean },
  opts: { signal: AbortSignal; onProgress: (sent: number) => void; put?: typeof putFile }
): Promise<{ artifactId: string; isPublic: boolean }> {
  const { orgId, folderId, file, key, publicConfirmed } = input
  const sha256 = await hexSha256(file)
  opts.signal.throwIfAborted()
  const request = {
    fileName: file.name,
    mediaType: transferMimeType(file.type),
    bytes: file.size,
    sha256,
    folderId,
    idempotencyKey: key
  }
  const begun = await atAllowedRate(() => createArtifactUpload(orgId, request), opts.signal)
  const isPublic = begun.generalAccess?.tier === 'link'
  if (begun.state === 'ready') return { artifactId: begun.artifactId, isPublic }
  if (isPublic && !publicConfirmed) throw new PublicFolderError()
  opts.signal.throwIfAborted()
  await (opts.put ?? putFile)(begun.upload, file, opts)
  // Past here a cancel is too late: the file is stored and one short call makes it an artifact.
  const done = await atAllowedRate(() => completeArtifactUpload(orgId, begun.artifactId), new AbortController().signal)
  return { artifactId: begun.artifactId, isPublic: done.sharing.generalAccess.tier === 'link' }
}
