// Batch signing of a ready revision's files (mobile-artifacts.md S2): the many-path form of one `fileDownload`.
import type { ArtifactManifestFile, ArtifactRevisionRecord } from '../persistence/ports.js'
import type { ArtifactService } from './service.js'

export type SignedArtifactFile = ArtifactManifestFile & { url: string; expiresAt: string }

/** One signed download per path, in order; null when any path is not in the manifest or cannot be signed. */
export async function signFiles(
  artifacts: Pick<ArtifactService, 'fileDownload'>,
  revision: ArtifactRevisionRecord,
  paths: readonly string[]
): Promise<SignedArtifactFile[] | null> {
  const byPath = new Map(revision.manifest.files.map((f) => [f.path, f]))
  const files = paths.flatMap((path) => byPath.get(path) ?? [])
  if (files.length !== paths.length) return null
  const signed = await Promise.all(files.map((file) => artifacts.fileDownload(revision, file.path)))
  const out: SignedArtifactFile[] = []
  for (const [i, file] of files.entries()) {
    const get = signed[i]
    if (!get) return null
    out.push({ ...file, url: get.url, expiresAt: new Date(get.expiresAt).toISOString() })
  }
  return out
}
