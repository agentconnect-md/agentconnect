// A person's uploaded file as a one-file manifest and a title (artifacts.md §5.3, §5.4).
import {
  ARTIFACT_SEGMENT_MAX_BYTES,
  ARTIFACT_TITLE_MAX,
  artifactMediaType,
  artifactPathProblem
} from '@agentconnect.md/protocol'
import type { ArtifactManifest } from '../persistence/ports.js'

const EXTENSION_RE = /\.[A-Za-z0-9]{1,16}$/

/** The name cut to what `fits`, a character at a time, keeping its extension. */
function shortened(name: string, fits: (name: string) => boolean): string {
  if (fits(name)) return name
  const extension = EXTENSION_RE.exec(name)?.[0] ?? ''
  const stem = Array.from(name.slice(0, name.length - extension.length))
  while (stem.length > 1 && !fits(stem.join('') + extension)) stem.pop()
  return stem.join('') + extension
}

/** The file's own name as a manifest path: one segment §5.4 accepts, or `file` when nothing of it can be kept. */
export function uploadPath(fileName: string): string {
  const cleaned = fileName
    .replace(/\p{Surrogate}/gu, '\ufffd')
    .normalize('NFC')
    .replace(/[\u0000-\u001f\u007f/\\]/g, '_')
    .trim()
  const path = shortened(cleaned, (name) => Buffer.byteLength(name) <= ARTIFACT_SEGMENT_MAX_BYTES)
  return artifactPathProblem(path) === undefined ? path : 'file'
}

/** What an upload records: the file under its own name, typed as an agent's publish is, else by the type the browser gave. */
export function uploadContent(file: { fileName: string; mediaType?: string; bytes: number; sha256: string }): {
  title: string
  manifest: ArtifactManifest
} {
  const path = uploadPath(file.fileName)
  const byName = artifactMediaType(path)
  const mediaType = byName === 'application/octet-stream' ? (file.mediaType ?? byName) : byName
  return {
    title: shortened(path, (name) => name.length <= ARTIFACT_TITLE_MAX),
    manifest: { entry: path, files: [{ path, sha256: file.sha256, bytes: file.bytes, mediaType }] }
  }
}
