// Artifact bytes in the browser (artifacts.md §5.5, §8.1): fetched through a signed GET, typed by the manifest, saved or zipped here.
import {
  ApiError,
  getArtifactFileUrl,
  getArtifactRevision,
  getSharedArtifactFileUrl,
  getSharedFolderArtifactFileUrl,
  signArtifactFileUrls,
  signSharedArtifactFileUrls,
  signSharedFolderArtifactFileUrls
} from '@/lib/api'
import { artifactFileName, artifactZipName, type ArtifactManifestFile } from '@/lib/artifact'
import { saveBlob } from '@/lib/shared-file'
import { READ_TIMEOUT_MS, within } from '@/lib/load-failure'

/** The store refused or dropped a signed read; the route's own refusals stay `ApiError`s. */
export class ArtifactFetchError extends Error {
  constructor(
    readonly path: string,
    readonly status: number
  ) {
    super(`artifact file ${path} could not be read (${status})`)
    this.name = 'ArtifactFetchError'
  }
}

/** A signed GET for a manifest path; `cached` marks one reused from a batch, which `fresh` skips. */
export type ArtifactFileUrl = (
  path: string,
  opts?: { fresh?: boolean }
) => Promise<{ url: string; expiresAt?: string; cached?: boolean }>

type SignBatch = (paths: readonly string[]) => Promise<readonly { path: string; url: string; expiresAt: string }[]>

/** The CP's batch signing limit (mobile-artifacts.md S2). */
export const SIGN_BATCH_MAX = 200
/** A cached URL is not handed out this close to its expiry. */
const EXPIRY_MARGIN_MS = 60_000
/** Half a read's time, so a batch nobody answers leaves the rest for signing singly. */
const BATCH_TIMEOUT_MS = READ_TIMEOUT_MS / 2

/** Signs the manifest in batches of 200 on first use and reuses each URL until shortly before expiry; expired, `fresh` or batch-less reads sign singly. */
export function batchSignedFileUrl(
  single: ArtifactFileUrl,
  batch: SignBatch,
  paths: readonly string[],
  now: () => number = Date.now
): ArtifactFileUrl {
  const chunkOf = new Map(paths.map((path, i) => [path, Math.floor(i / SIGN_BATCH_MAX)]))
  const signed = new Map<string, { url: string; expiresAt: number }>()
  const chunks = new Map<number, Promise<void>>()
  // An older CP has no batch route, so every read signs singly from then on.
  let batching = paths.length > 0
  const remember = (path: string, url: string, expiresAt: string | undefined) => {
    const at = expiresAt === undefined ? NaN : Date.parse(expiresAt)
    if (Number.isFinite(at)) signed.set(path, { url, expiresAt: at })
  }
  const usable = (path: string) => {
    const hit = signed.get(path)
    return hit && hit.expiresAt - EXPIRY_MARGIN_MS > now() ? hit : undefined
  }
  const signChunk = (index: number): Promise<void> => {
    let pending = chunks.get(index)
    if (!pending) {
      const chunk = paths.slice(index * SIGN_BATCH_MAX, (index + 1) * SIGN_BATCH_MAX)
      pending = Promise.resolve()
        .then(() => within(batch(chunk), BATCH_TIMEOUT_MS))
        .then(
          (files) => {
            for (const file of files) remember(file.path, file.url, file.expiresAt)
          },
          (error: unknown) => {
            if (error instanceof ApiError && (error.status === 404 || error.status === 405)) batching = false
          }
        )
      chunks.set(index, pending)
    }
    return pending
  }
  return async (path, opts) => {
    if (!opts?.fresh) {
      const index = chunkOf.get(path)
      // Each chunk is batch-signed once; a URL that expires after that re-signs singly below.
      if (index !== undefined) await (batching ? signChunk(index) : chunks.get(index))
      const hit = usable(path)
      if (hit) return { url: hit.url, expiresAt: new Date(hit.expiresAt).toISOString(), cached: true }
    }
    const fresh = await single(path)
    remember(path, fresh.url, fresh.expiresAt)
    return fresh
  }
}

/** A member's reads through the organization's artifact routes, batch-signed over the manifest's `paths` when it has several. */
export function memberFileUrl(artifactId: string, revision: number, paths?: readonly string[]): ArtifactFileUrl {
  const single: ArtifactFileUrl = (path) => getArtifactFileUrl(artifactId, revision, path)
  if (!paths || paths.length < 2) return single
  return batchSignedFileUrl(single, (chunk) => signArtifactFileUrls(artifactId, revision, chunk), paths)
}

/** A share link's reads of the revision the page read, admitted by the link instead of membership (artifacts.md §8.3); batched as above. */
export function sharedFileUrl(token: string, revision?: number, paths?: readonly string[]): ArtifactFileUrl {
  const single: ArtifactFileUrl = (path) => getSharedArtifactFileUrl(token, path, revision)
  if (!paths || paths.length < 2) return single
  return batchSignedFileUrl(single, (chunk) => signSharedArtifactFileUrls(token, chunk, revision), paths)
}

/** An artifact's reads through a public folder's address (artifacts.md §15); batched as above. */
export function sharedFolderFileUrl(
  token: string,
  artifactId: string,
  revision?: number,
  paths?: readonly string[]
): ArtifactFileUrl {
  const single: ArtifactFileUrl = (path) => getSharedFolderArtifactFileUrl(token, artifactId, path, revision)
  if (!paths || paths.length < 2) return single
  return batchSignedFileUrl(
    single,
    (chunk) => signSharedFolderArtifactFileUrls(token, artifactId, chunk, revision),
    paths
  )
}

/** One manifest file's bytes as a blob typed by its manifest media type, never by the store's attachment headers. */
export async function fetchArtifactFile(
  fileUrl: ArtifactFileUrl,
  file: Pick<ArtifactManifestFile, 'path' | 'mediaType'>,
  signal?: AbortSignal
): Promise<Blob> {
  // Only the wait for an answer is bounded, since a large file may take long to arrive.
  const read = (url: string) =>
    within(fetch(url, { credentials: 'omit', cache: 'no-store', ...(signal ? { signal } : {}) }))
  const signed = await within(fileUrl(file.path))
  let response = await read(signed.url)
  // A reused URL the store refuses (expired, or a skewed clock) is signed again once.
  if (response.status === 403 && signed.cached)
    response = await read((await within(fileUrl(file.path, { fresh: true }))).url)
  if (!response.ok) throw new ArtifactFetchError(file.path, response.status)
  return new Blob([await response.arrayBuffer()], { type: file.mediaType })
}

/** Every manifest file under its manifest path, zipped; stored without compression when the type is already compressed. */
export async function zipArtifactFiles(
  entries: { path: string; mediaType: string; bytes: Uint8Array }[]
): Promise<Blob> {
  const { zip } = await import('fflate')
  const input: Record<string, [Uint8Array, { level: 0 | 6 }]> = {}
  for (const entry of entries) input[entry.path] = [entry.bytes, { level: compressed(entry.mediaType) ? 0 : 6 }]
  const data = await new Promise<Uint8Array>((resolve, reject) =>
    zip(input, (error, out) => (error ? reject(error) : resolve(out)))
  )
  return new Blob([data as Uint8Array<ArrayBuffer>], { type: 'application/zip' })
}

const COMPRESSED_RE =
  /^(image\/(png|jpeg|gif|webp|avif)|video\/|audio\/|application\/(zip|gzip|pdf|x-7z-compressed|vnd\.openxmlformats))/

function compressed(mediaType: string): boolean {
  return COMPRESSED_RE.test(mediaType.toLowerCase())
}

/** Download one revision a member can read, reading its manifest first when not given. */
export async function downloadArtifactRevision(
  artifactId: string,
  revision: number,
  title: string,
  files?: ArtifactManifestFile[]
): Promise<void> {
  const manifest = files ?? (await getArtifactRevision(artifactId, revision)).manifest.files
  await downloadArtifactFiles(
    memberFileUrl(
      artifactId,
      revision,
      manifest.map((f) => f.path)
    ),
    title,
    manifest
  )
}

/** A single file downloads as itself under its manifest name, several as one zip named after the title. */
export async function downloadArtifactFiles(
  fileUrl: ArtifactFileUrl,
  title: string,
  files: readonly ArtifactManifestFile[]
): Promise<void> {
  if (files.length === 1) {
    const only = files[0]!
    saveBlob(await fetchArtifactFile(fileUrl, only), artifactFileName(only.path))
    return
  }
  const entries = await mapLimited(files, FETCH_CONCURRENCY, async (file) => ({
    path: file.path,
    mediaType: file.mediaType,
    bytes: new Uint8Array(await (await fetchArtifactFile(fileUrl, file)).arrayBuffer())
  }))
  saveBlob(await zipArtifactFiles(entries), artifactZipName(title))
}

const FETCH_CONCURRENCY = 6

/** `Promise.all` over `items` with at most `limit` in flight, results in input order. */
async function mapLimited<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const index = next++
      results[index] = await fn(items[index]!)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  return results
}
