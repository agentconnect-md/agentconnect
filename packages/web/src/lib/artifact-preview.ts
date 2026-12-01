// The console's side of the artifact viewers (artifact-file-preview.md §5, §7.2): which entries preview, their limits, and the viewer files it ships.
import { VIEWER_PREFIX } from '@/lib/artifact-content/protocol'
import { servedPath, type PortServerViewer } from '@/lib/artifact-content/port-server'
import { artifactKind, officeFormat } from '@/lib/artifact'

/** The entry types a viewer page draws. */
export type PreviewKind = 'pdf' | 'docx' | 'pptx'

/** Past its limit an entry is not parsed; the body offers Download instead (§5.2). */
export const PREVIEW_MAX_BYTES: Record<PreviewKind, number> = {
  // What the port's byte cache holds, so the viewer's reads never refetch the file.
  pdf: 50 * 1024 * 1024,
  docx: 20 * 1024 * 1024,
  pptx: 30 * 1024 * 1024
}

/** The viewer an entry opens in, or null for one the console draws itself or cannot draw. */
export function previewKind(mediaType: string, path: string): PreviewKind | null {
  return officeFormat(mediaType, path) ?? (artifactKind(mediaType, path) === 'pdf' ? 'pdf' : null)
}

/** Whether a viewer's rendering only approximates the file, which the body says above it (§5.1). */
export function previewIsApproximate(kind: PreviewKind): boolean {
  return kind !== 'pdf'
}

/** How long a viewer page has to say it drew the entry before the body falls back (§5.3). */
export const PREVIEW_ANSWER_MS = 15_000

/** Where the viewer build lives on the console's origin. */
export const VIEWER_ASSETS = '/artifact-viewer'

/** Whether the phone layout is showing, read once so a viewer is not swapped under the reader. */
export function onPhoneLayout(win: Pick<Window, 'matchMedia'> | undefined = globalThis.window): boolean {
  return win?.matchMedia?.('(max-width: 768px)').matches === true
}

/** Whether the browser embeds PDFs itself; a browser that does not say is taken to. */
export function browserShowsPdf(nav: { pdfViewerEnabled?: boolean } | undefined = globalThis.navigator): boolean {
  return nav?.pdfViewerEnabled !== false
}

/** PDF opens in the browser's viewer on a desktop that has one, and in pdf.js everywhere else (F6). */
export function pdfOpensInBrowserViewer(phone: boolean, browserViewer: boolean): boolean {
  return !phone && browserViewer
}

/** The viewer page's address on a revision origin for one entry. */
export function viewerEntryPath(build: string, kind: PreviewKind, entry: string): string {
  const query = new URLSearchParams({ kind, file: servedPath(entry) })
  return `${VIEWER_PREFIX}${build}/index.html?${query.toString()}`
}

/** The viewer manifest the build wrote, or null for anything else. */
export function readViewerManifest(data: unknown): { build: string; files: Map<string, string> } | null {
  if (!data || typeof data !== 'object') return null
  const { build, files } = data as { build?: unknown; files?: unknown }
  if (typeof build !== 'string' || !/^[0-9a-f]{8,64}$/.test(build)) return null
  if (!files || typeof files !== 'object') return null
  const table = new Map<string, string>()
  for (const [path, type] of Object.entries(files as Record<string, unknown>)) {
    if (typeof type !== 'string' || !/^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/.test(path)) return null
    if (path.split('/').some((segment) => segment === '.' || segment === '..')) return null
    table.set(`${build}/${path}`, type)
  }
  return table.has(`${build}/index.html`) ? { build, files: table } : null
}

/** How often a path outside every known build makes the console read the manifest again. */
export const VIEWER_REFRESH_MS = 30_000

interface ViewerState {
  /** The build this console opens viewers at. */
  build: Promise<string> | undefined
  /** Every file of every build this console has read a manifest for. */
  types: Map<string, string>
  bytes: Map<string, Promise<ArrayBuffer>>
  refreshedAt: number
}

const state: ViewerState = { build: undefined, types: new Map(), bytes: new Map(), refreshedAt: -Infinity }

async function readManifest(fetcher: typeof fetch): Promise<string> {
  const response = await fetcher(`${VIEWER_ASSETS}/manifest.json`, { credentials: 'omit', cache: 'no-cache' })
  if (!response.ok) throw new Error(`the viewer manifest could not be read (${response.status})`)
  const manifest = readViewerManifest(await response.json())
  if (!manifest) throw new Error('the viewer manifest is malformed')
  for (const [path, type] of manifest.files) state.types.set(path, type)
  return manifest.build
}

/** The viewer build this console ships, read once from its own origin. */
export function loadViewerBuild(fetcher: typeof fetch = fetch): Promise<string> {
  if (!state.build) {
    const build = readManifest(fetcher)
    build.catch(() => {
      if (state.build === build) state.build = undefined
    })
    state.build = build
  }
  return state.build
}

/** One viewer file from the console's own origin, kept once read; null when no build this console knows has it. */
async function readViewerFile(
  path: string,
  fetcher: typeof fetch = fetch,
  now: () => number = Date.now
): Promise<{ mediaType: string; bytes: ArrayBuffer } | null> {
  await loadViewerBuild(fetcher).catch(() => undefined)
  // Another tab may run a newer build than this one read, since the worker asks any tab's port: look again, but not on every miss.
  if (!state.types.has(path) && now() - state.refreshedAt >= VIEWER_REFRESH_MS) {
    state.refreshedAt = now()
    await readManifest(fetcher).catch(() => undefined)
  }
  const mediaType = state.types.get(path)
  if (mediaType === undefined) return null
  let held = state.bytes.get(path)
  if (!held) {
    held = fetcher(`${VIEWER_ASSETS}/${path}`, { credentials: 'omit' }).then((file) => {
      if (!file.ok) throw new Error(`viewer file ${path} could not be read (${file.status})`)
      return file.arrayBuffer()
    })
    held.catch(() => state.bytes.delete(path))
    state.bytes.set(path, held)
  }
  return { mediaType, bytes: await held }
}

/** The console's viewer files as a port server answers them. */
export function consoleViewer(fetcher: typeof fetch = fetch, now: () => number = Date.now): PortServerViewer {
  return { read: (path) => readViewerFile(path, fetcher, now) }
}

/** Forget every build and its bytes; tests use it between cases. */
export function resetViewerFiles(): void {
  state.build = undefined
  state.types.clear()
  state.bytes.clear()
  state.refreshedAt = -Infinity
}
