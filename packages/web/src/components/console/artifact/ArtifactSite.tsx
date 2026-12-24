'use client'

// An HTML entry on its revision's own content-domain origin (artifacts.md §5.5), or as `srcdoc` where the browser cannot route a site.
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useTranslations } from 'next-intl'
import { Icon } from '@/components/ui'
import { Spinner } from '@/components/marks'
import { ARTIFACT_FRAME_SANDBOX } from '@/lib/mcp-app-frame'
import { fetchArtifactFile, type ArtifactFileUrl } from '@/lib/artifact-download'
import { artifactContentOrigin, SHIM_PATH } from '@/lib/artifact-content/protocol'
import {
  createPortServer,
  entryPagePath,
  manifestPathOf,
  servedPath,
  type PortServer
} from '@/lib/artifact-content/port-server'
import { createPathSync, readViewerPath } from '@/lib/artifact-content/viewer-path'
import { consoleViewer } from '@/lib/artifact-preview'
import { useShimFrame } from './shim-frame'
import { ArtifactReport, type ArtifactBodyReport } from './artifact-report'
import { ArtifactBodyLoading } from './ArtifactBodyNotice'
import { LoadProblemNotice } from './LoadProblemNotice'
import { useLoaded } from './useLoadRetry'
import { usePageBytes } from './usePageBytes'
import type { ArtifactRevisionDto } from '@/lib/artifact'

const RENDERED: ArtifactBodyReport[] = [{ t: 'rendered' }]
const LOAD_FAILED: ArtifactBodyReport[] = [{ t: 'failed', message: 'the entry could not be loaded' }]

/** The content-domain frame's sandbox: same-origin so the shim can register its worker; no top navigation, popups or forms. */
export const ARTIFACT_SITE_SANDBOX = 'allow-scripts allow-same-origin'

/** A page in a sandboxed `srcdoc` frame: opaque origin, no forms, popups or top navigation (artifacts.md §5.5). */
export function SrcdocPage({ html, title }: { html: string; title: string }) {
  return (
    <iframe
      title={title}
      sandbox={ARTIFACT_FRAME_SANDBOX}
      srcDoc={html}
      referrerPolicy="no-referrer"
      className="block min-h-0 w-full flex-1 border-0 bg-white"
    />
  )
}

/** One revision's site; mount it keyed by revision, since `path` is read once, as the page to open first. */
export function ArtifactSite(props: SiteProps) {
  const { revision, path, fileUrl } = props
  const { entry, files } = revision.manifest
  const server = useMemo(
    () =>
      createPortServer({
        files,
        entry,
        // Another tab may show a viewer on this origin, and the worker asks whichever tab's port it holds.
        viewer: consoleViewer(),
        load: async (file) => (await fetchArtifactFile(fileUrl, file)).arrayBuffer()
      }),
    [fileUrl, entry, files]
  )
  useEffect(() => () => server.close(), [server])
  const [opened] = useState(() => readViewerPath(path)?.split(/[?#]/)[0] ?? entryPagePath(entry))
  const page = useMemo(() => {
    const byPath = new Map(files.map((file) => [file.path, file]))
    return byPath.get(manifestPathOf(opened, (p) => byPath.has(p)) ?? entry)
  }, [files, entry, opened])
  const bytes = usePageBytes(server, page)
  if (bytes.problem)
    return (
      <LoadProblemNotice problem={bytes.problem}>
        <ArtifactReport reports={LOAD_FAILED} />
      </LoadProblemNotice>
    )
  if (bytes.error !== undefined) return <ArtifactBodyLoading />
  return <SiteFrame {...props} server={server} />
}

interface SiteProps {
  artifactId: string
  revision: Pick<ArtifactRevisionDto, 'number' | 'manifest'>
  title: string
  domain: string
  /** The page to open, from the viewer's URL; the entry when absent. */
  path?: string | null
  /** The page the frame shows, coalesced; null when it is the entry. */
  onPath?: (path: string | null) => void
  download: ReactNode
  /** Where the port server reads the bytes: a member's organization routes, or a share link's (artifacts.md §8.3). */
  fileUrl: ArtifactFileUrl
  /** Whether a fallback says the other pages cannot load; the mobile host turns it off, since the app says so itself. */
  siteNotice?: boolean
}

/** The site's frame, mounted again after a failed read so its time to answer starts over. */
function SiteFrame({
  artifactId,
  revision,
  title,
  domain,
  path,
  onPath,
  download,
  siteNotice = true,
  server
}: SiteProps & { server: PortServer }) {
  const t = useTranslations('Artifacts.viewer')
  const number = revision.number
  const { entry, files } = revision.manifest
  const origin = artifactContentOrigin(artifactId, number, domain)
  const entryPath = entryPagePath(entry)
  const entryFile = servedPath(entry)
  const [fallback, setFallback] = useState<false | 'timeout' | 'no-service-worker' | 'registration-failed'>(false)
  const [opened] = useState(() => readViewerPath(path) ?? entryPath)
  const onPathRef = useRef(onPath)
  useEffect(() => {
    onPathRef.current = onPath
  })
  // The entry's own file path names the same page, so either one drops the viewer's path param.
  const pageParam = (page: string) => (page === entryPath || page === entryFile ? null : page)
  const current = useRef(opened)
  const [sync] = useState(() => createPathSync((next) => onPathRef.current?.(next), pageParam(opened)))
  // A site that fell back shows one page as `srcdoc`, so no path is written after that.
  useEffect(() => {
    if (fallback !== false) sync.cancel()
    return () => sync.cancel()
  }, [sync, fallback])
  const { frame, ready } = useShimFrame({
    origin,
    server,
    disabled: fallback !== false,
    entry: () => current.current,
    onTimeout: () => setFallback('timeout'),
    onMessage: (message) => {
      if (message.t === 'unsupported') return setFallback(message.reason)
      if (message.t !== 'path') return
      const next = readViewerPath(message.path)
      if (next === null) return
      current.current = next
      sync.push(pageParam(next))
    }
  })

  if (fallback !== false)
    return (
      <>
        <ArtifactReport reports={[{ t: 'fallback', reason: fallback }]} />
        <SiteFallback
          server={server}
          entry={entry}
          title={title}
          download={download}
          // A single page loses nothing as `srcdoc`, so only a site with other files says they are missing.
          notice={siteNotice && files.length > 1 ? t('siteFallback') : null}
        />
      </>
    )
  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <iframe
        ref={frame}
        title={title}
        sandbox={ARTIFACT_SITE_SANDBOX}
        src={`${origin}${SHIM_PATH}`}
        referrerPolicy="no-referrer"
        className="block min-h-0 w-full flex-1 border-0 bg-white"
      />
      {ready ? (
        <ArtifactReport reports={RENDERED} />
      ) : (
        <div className="absolute inset-0 flex items-center justify-center bg-(--surface-card)" aria-busy="true">
          <Spinner size={30} />
        </div>
      )}
    </div>
  )
}

/** The entry alone as `srcdoc`, read through the revision's cache, with the notice that the rest of the site cannot load. */
function SiteFallback({
  server,
  entry,
  title,
  download,
  notice
}: {
  server: PortServer
  entry: string
  title: string
  download: ReactNode
  notice: string | null
}) {
  const load = useCallback(async () => new TextDecoder().decode(await server.file(entry)), [server, entry])
  const { data: html, problem } = useLoaded(load)
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {notice || download ? (
        <div
          role="status"
          data-testid="artifact-site-fallback"
          className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-(--border-subtle) bg-(--surface-sunken) px-3 py-2 font-sans text-[12.5px] font-normal leading-normal text-(--text-secondary)"
        >
          <span className="inline-flex min-w-0 flex-1 items-center gap-2">
            {notice ? (
              <>
                <Icon name="info" size={14} color="var(--text-tertiary)" />
                {notice}
              </>
            ) : null}
          </span>
          {download}
        </div>
      ) : null}
      {problem ? (
        <LoadProblemNotice problem={problem}>
          <ArtifactReport reports={LOAD_FAILED} />
        </LoadProblemNotice>
      ) : html === undefined ? (
        <ArtifactBodyLoading />
      ) : (
        <>
          <SrcdocPage html={html} title={title} />
          <ArtifactReport reports={RENDERED} />
        </>
      )}
    </div>
  )
}
