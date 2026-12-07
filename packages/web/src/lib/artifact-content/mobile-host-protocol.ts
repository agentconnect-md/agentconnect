// The mobile app's artifact host page contract, version 1 (mobile-artifacts.md §4.2): what the page and native send each other over the bridge.
// Evolution: within v1 a field, event or fallback reason may be added; each side ignores the ones it does not know, and anything else bumps `v`.
import { MOBILE_ARTIFACT_HOST_PATH, MOBILE_ARTIFACT_HOST_VERSION } from '@agentconnect.md/protocol/mobile-artifact-host'
import type { ArtifactManifestFile } from '@/lib/artifact'
import { readViewerPath } from './viewer-path'

/** The bridge contract this page speaks; runtime-config advertises the same constant as `artifacts.mobileHost.version`. */
export const MOBILE_HOST_VERSION = MOBILE_ARTIFACT_HOST_VERSION
/** The page's path on the console origin, which the app loads as its WebView's top level. */
export const MOBILE_HOST_PATH = MOBILE_ARTIFACT_HOST_PATH
/** The channel object native injects into the main frame: `window.acArtifactHost` (Android) or `window.webkit.messageHandlers.acArtifactHost` (Apple). */
export const MOBILE_HOST_CHANNEL = 'acArtifactHost'

/** Files one revision may hold, as the CP enforces (protocol `ARTIFACT_MAX_FILES`). */
export const MOBILE_HOST_MAX_FILES = 200
/** Characters of one manifest path; the CP caps it at 768 UTF-8 bytes (protocol `ARTIFACT_PATH_MAX_BYTES`). */
export const MOBILE_HOST_MAX_PATH = 768
const MAX_TITLE = 512
const MAX_ID = 64
const MAX_MEDIA_TYPE = 255
const MAX_URL = 8192
/** Bytes of the largest revision the CP admits (protocol `ARTIFACT_MAX_BYTES`). */
export const MOBILE_HOST_MAX_BYTES = 200 * 1024 * 1024

/** Page → native, answered with `open` (or an `error`). */
export interface HelloRequest {
  v: 1
  id: string
  t: 'hello'
}

/** Page → native: a signed GET for one manifest path, answered with `signed` or `error`; this is the body's `fileUrl`. */
export interface SignRequest {
  v: 1
  id: string
  t: 'sign'
  path: string
}

export type HostRequest = HelloRequest | SignRequest

/** Why a body shows less than the revision: a site in `srcdoc` (`no-service-worker`, `registration-failed`, `timeout`, `no-content-domain`) or a file without its viewer. */
export type HostFallbackReason =
  | 'no-service-worker'
  | 'registration-failed'
  | 'timeout'
  | 'no-content-domain'
  | 'no-preview'
  | 'too-large'
  | 'preview-failed'

/** Page → native, never answered: the site page shown (null at the entry), a viewer's state, a fallback, done drawing, or the entry failed to load. */
export type HostEventBody =
  | { t: 'path'; path: string | null }
  | { t: 'viewer'; state: 'ready' | 'failed' }
  | { t: 'fallback'; reason: HostFallbackReason }
  | { t: 'rendered' }
  | { t: 'failed'; message: string }

export type HostEvent = { v: 1 } & HostEventBody

/** Native → page, answering `hello`: the one revision to show; `revision` is the CP revision DTO's `number` and `manifest` as read. */
export interface HostOpen {
  v: 1
  id: string
  t: 'open'
  artifactId: string
  title: string
  revision: { number: number; manifest: { entry: string; files: ArtifactManifestFile[] } }
  /** Native decides the layout's viewers, never the page's width (§4.2). */
  formFactor: 'phone' | 'desktop'
  /** A BCP 47 tag; the page shows the nearest console locale. */
  lang: string
  theme: 'light' | 'dark'
  /** The site page to open first, as the page last reported it; null or absent for the entry. */
  path: string | null
  /** The artifact is notes, shown with no remote image; native sends `getArtifact`'s `notes`. */
  notes: boolean
}

/** Native → page, answering `sign`: a short-lived GET for that path. */
export interface HostSigned {
  v: 1
  id: string
  t: 'signed'
  url: string
}

/** Native → page, refusing a request; `code` is the CP's error code or native's own. */
export interface HostError {
  v: 1
  id: string
  t: 'error'
  code: string
}

export type NativeReply = HostOpen | HostSigned | HostError

/** A native message read: a v1 reply, or one from a contract version this page does not speak. */
export type NativeRead = { kind: 'reply'; reply: NativeReply } | { kind: 'version'; id: string | null }

type Fields = Record<string, unknown>

const isObject = (value: unknown): value is Fields =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const boundedString = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= max

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const SHA256_RE = /^[0-9a-f]{64}$/
/** Protocol's `ArtifactMediaType`, which the CP checked at publish. */
export const MOBILE_HOST_MEDIA_TYPE_RE = /^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*$/
const LANG_RE = /^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8}){0,6}$/
const CODE_RE = /^[A-Za-z0-9_.:-]{1,64}$/
const CONTROL_RE = /[\u0000-\u001f\u007f]/

/** A relative manifest path the CP could have written, or undefined. */
function manifestPath(value: unknown): string | undefined {
  if (
    !boundedString(value, MOBILE_HOST_MAX_PATH) ||
    value.startsWith('/') ||
    value.includes('\\') ||
    CONTROL_RE.test(value)
  )
    return undefined
  return value.split('/').some((segment) => segment === '' || segment === '.' || segment === '..') ? undefined : value
}

function manifestFile(value: unknown): ArtifactManifestFile | undefined {
  if (!isObject(value)) return undefined
  const path = manifestPath(value.path)
  const { bytes, mediaType, sha256 } = value
  if (
    path === undefined ||
    !Number.isSafeInteger(bytes) ||
    (bytes as number) < 0 ||
    (bytes as number) > MOBILE_HOST_MAX_BYTES
  )
    return undefined
  if (
    !boundedString(mediaType, MAX_MEDIA_TYPE) ||
    !MOBILE_HOST_MEDIA_TYPE_RE.test(mediaType) ||
    CONTROL_RE.test(mediaType)
  )
    return undefined
  if (typeof sha256 !== 'string' || !SHA256_RE.test(sha256)) return undefined
  return { path, bytes: bytes as number, mediaType, sha256 }
}

function revisionOf(value: unknown): HostOpen['revision'] | undefined {
  if (!isObject(value) || !isObject(value.manifest)) return undefined
  const { number } = value
  if (!Number.isSafeInteger(number) || (number as number) < 1 || (number as number) > 999_999_999) return undefined
  const { entry, files } = value.manifest
  if (!Array.isArray(files) || files.length === 0 || files.length > MOBILE_HOST_MAX_FILES) return undefined
  const read: ArtifactManifestFile[] = []
  const seen = new Set<string>()
  for (const file of files) {
    const parsed = manifestFile(file)
    if (!parsed || seen.has(parsed.path)) return undefined
    seen.add(parsed.path)
    read.push(parsed)
  }
  if (typeof entry !== 'string' || !seen.has(entry)) return undefined
  return { number: number as number, manifest: { entry, files: read } }
}

function openOf(id: string, m: Fields): HostOpen | undefined {
  if (typeof m.artifactId !== 'string' || !UUID_RE.test(m.artifactId)) return undefined
  if (!boundedString(m.title, MAX_TITLE)) return undefined
  const revision = revisionOf(m.revision)
  if (!revision) return undefined
  if (m.formFactor !== 'phone' && m.formFactor !== 'desktop') return undefined
  if (typeof m.lang !== 'string' || !LANG_RE.test(m.lang)) return undefined
  if (m.theme !== 'light' && m.theme !== 'dark') return undefined
  if (m.notes !== undefined && typeof m.notes !== 'boolean') return undefined
  let path: string | null = null
  if (m.path !== undefined && m.path !== null) {
    path = readViewerPath(m.path)
    if (path === null) return undefined
  }
  return {
    v: 1,
    id,
    t: 'open',
    artifactId: m.artifactId.toLowerCase(),
    title: m.title,
    revision,
    formFactor: m.formFactor,
    lang: m.lang,
    theme: m.theme,
    path,
    notes: m.notes === true
  }
}

function signedOf(id: string, m: Fields): HostSigned | undefined {
  if (!boundedString(m.url, MAX_URL)) return undefined
  let url: URL
  try {
    url = new URL(m.url)
  } catch {
    return undefined
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return undefined
  return { v: 1, id, t: 'signed', url: m.url }
}

/** Read one decoded native message; null for anything malformed, which the page ignores. */
export function readNativeMessage(data: unknown): NativeRead | null {
  if (!isObject(data) || !('v' in data)) return null
  const id = boundedString(data.id, MAX_ID) ? data.id : null
  // Another contract version: the page stops and asks for an app update.
  if (data.v !== MOBILE_HOST_VERSION) return { kind: 'version', id }
  if (id === null) return null
  const reply =
    data.t === 'open'
      ? openOf(id, data)
      : data.t === 'signed'
        ? signedOf(id, data)
        : data.t === 'error' && typeof data.code === 'string' && CODE_RE.test(data.code)
          ? ({ v: 1, id, t: 'error', code: data.code } satisfies HostError)
          : undefined
  return reply ? { kind: 'reply', reply } : null
}
