'use client'

// An entry drawn by one of the console's viewers on the revision's own origin (artifact-file-preview.md §7.2); `fallback` shows when none can.
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { useLocale } from 'next-intl'
import { Spinner } from '@/components/marks'
import { fetchArtifactFile, type ArtifactFileUrl } from '@/lib/artifact-download'
import { artifactContentOrigin, SHIM_PATH } from '@/lib/artifact-content/protocol'
import { createPortServer } from '@/lib/artifact-content/port-server'
import {
  consoleViewer,
  loadViewerBuild,
  PREVIEW_ANSWER_MS,
  viewerEntryPath,
  type PreviewKind
} from '@/lib/artifact-preview'
import type { ArtifactRevisionDto } from '@/lib/artifact'
import { ARTIFACT_SITE_SANDBOX } from './ArtifactSite'
import { useShimFrame } from './shim-frame'
import { ArtifactReport, useArtifactReports, type ArtifactBodyReport } from './artifact-report'

interface PreviewProps {
  artifactId: string
  revision: Pick<ArtifactRevisionDto, 'number' | 'manifest'>
  title: string
  domain: string
  kind: PreviewKind
  fileUrl: ArtifactFileUrl
  /** A bar above the frame, shown while the viewer has the entry and gone with it when `fallback` takes over. */
  notice?: ReactNode
  /** The body when the viewer cannot draw the entry: its files are missing, the frame cannot be routed, or it did not answer. */
  fallback: ReactNode
}

const NO_VIEWER: ArtifactBodyReport[] = [{ t: 'viewer', state: 'failed' }]

function Loading() {
  return (
    <div className="absolute inset-0 flex items-center justify-center bg-(--surface-card)" aria-busy="true">
      <Spinner size={30} />
    </div>
  )
}

/** One revision's entry in a viewer; mount it keyed by revision. */
export function ArtifactPreview(props: PreviewProps) {
  const [build, setBuild] = useState<string | false | null>(null)
  useEffect(() => {
    let live = true
    loadViewerBuild().then(
      (loaded) => live && setBuild(loaded),
      () => live && setBuild(false)
    )
    return () => {
      live = false
    }
  }, [])
  if (build === false)
    return (
      <>
        <ArtifactReport reports={NO_VIEWER} />
        {props.fallback}
      </>
    )
  if (build === null)
    return (
      <div className="relative flex min-h-0 flex-1 flex-col">
        <Loading />
      </div>
    )
  return <PreviewFrame {...props} build={build} />
}

function PreviewFrame({
  artifactId,
  revision,
  title,
  domain,
  kind,
  fileUrl,
  notice,
  fallback,
  build
}: PreviewProps & { build: string }) {
  const { entry, files } = revision.manifest
  const locale = useLocale()
  const origin = artifactContentOrigin(artifactId, revision.number, domain)
  const server = useMemo(
    () =>
      createPortServer({
        files,
        entry,
        viewer: consoleViewer(),
        load: async (file) => (await fetchArtifactFile(fileUrl, file)).arrayBuffer()
      }),
    [fileUrl, entry, files]
  )
  useEffect(() => () => server.close(), [server])

  const [state, setState] = useState<'loading' | 'ready' | 'failed'>('loading')
  const { frame } = useShimFrame({
    origin,
    server,
    disabled: state === 'failed',
    entry: () => viewerEntryPath(build, kind, entry, locale),
    onTimeout: () => setState('failed'),
    onMessage: (message) => {
      if (message.t === 'unsupported') setState('failed')
      else if (message.t === 'viewer') setState((was) => (was === 'loading' ? message.state : was))
    }
  })
  // The viewer has this long to say it drew the entry; a frame that never answers is a failed preview.
  useEffect(() => {
    if (state !== 'loading') return
    const timer = window.setTimeout(() => setState('failed'), PREVIEW_ANSWER_MS)
    return () => window.clearTimeout(timer)
  }, [state])

  useArtifactReports(
    state === 'ready'
      ? [{ t: 'viewer', state: 'ready' }, { t: 'rendered' }]
      : state === 'failed'
        ? [{ t: 'viewer', state: 'failed' }]
        : []
  )

  if (state === 'failed') return <>{fallback}</>
  return (
    <>
      {notice}
      <div className="relative flex min-h-0 flex-1 flex-col">
        <iframe
          ref={frame}
          title={title}
          sandbox={ARTIFACT_SITE_SANDBOX}
          src={`${origin}${SHIM_PATH}`}
          referrerPolicy="no-referrer"
          data-testid="artifact-preview-frame"
          className="block min-h-0 w-full flex-1 border-0 bg-white"
        />
        {state === 'loading' && <Loading />}
      </div>
    </>
  )
}
