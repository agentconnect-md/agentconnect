'use client'

// The viewer: header with the revision menu, Share and Download, the info line, notices with Restore, and the entry (artifacts.md §11.3–§11.4, §11.6).
import { useMemo, useState, type ReactNode } from 'react'
import Link from 'next/link'
import useSWR from 'swr'
import { useFormatter, useTranslations } from 'next-intl'
import { Button, Icon } from '@/components/ui'
import { Spinner } from '@/components/marks'
import { getArtifactRevision } from '@/lib/api'
import { useOrgs } from '@/lib/org-context'
import { consoleKeys } from '@/lib/swr-keys'
import { within } from '@/lib/load-failure'
import {
  ARTIFACT_KIND_ICON,
  artifactKind,
  artifactsContentDomain,
  type ArtifactDto,
  type ArtifactRevisionSummary
} from '@/lib/artifact'
import { memberFileUrl } from '@/lib/artifact-download'
import { ArtifactBody } from './ArtifactBody'
import { ArtifactBodyLoading } from './ArtifactBodyNotice'
import { LoadProblemNotice } from './LoadProblemNotice'
import { useLoadRetry } from './useLoadRetry'
import { ArtifactForkOf } from './ArtifactForkOf'
import { RestoreRevision } from './ArtifactRestore'
import { ArtifactShareDialog, useAccessLabel } from './ArtifactShareDialog'
import { useArtifactDownload } from './useArtifactDownload'
import { DropdownMenu, MenuRadioGroup, MenuRadioItem } from '@/components/ui/DropdownMenu'

// A framing page's header actions, drawn like the session header's icon buttons.
const HEADER_ICON_BTN =
  'flex h-[26px] w-[26px] flex-none cursor-pointer items-center justify-center rounded-[6px] border-0 bg-transparent text-(--text-tertiary) transition-colors hover:bg-(--surface-hover) hover:text-(--text-primary) disabled:cursor-default disabled:opacity-50'

function RevisionMenu({
  revisions,
  shown,
  onSelect,
  quiet = false
}: {
  revisions: ArtifactRevisionSummary[]
  shown: number
  onSelect: (revision: number) => void
  /** Borderless, for a framing page's header. */
  quiet?: boolean
}) {
  const t = useTranslations('Artifacts.viewer')
  const format = useFormatter()
  return (
    <DropdownMenu
      ariaLabel={t('revisions')}
      align="end"
      className="dmenu max-h-[360px] min-w-[260px] overflow-auto"
      trigger={
        <button
          type="button"
          className={quiet ? HEADER_ICON_BTN : 'iconbtn flex-none'}
          aria-label={t('revisions')}
          title={t('revision', { number: shown })}
        >
          <Icon name="rotate-ccw-clock" size={15} />
        </button>
      }
    >
      <MenuRadioGroup
        value={String(shown)}
        onValueChange={(value) => Number(value) !== shown && onSelect(Number(value))}
      >
        {revisions.map((r) => (
          <MenuRadioItem key={r.number} value={String(r.number)} className="dmi items-start">
            <span className="min-w-0 flex-1 text-left">
              <span className="block">{t('revision', { number: r.number })}</span>
              <span className="block truncate font-sans text-[11.5px] font-normal leading-normal text-(--text-tertiary)">
                {`${format.dateTime(new Date(r.createdAt), { dateStyle: 'medium', timeStyle: 'short' })} · ${r.producedBy.name}`}
              </span>
            </span>
            {r.number === shown && <Icon name="check" size={14} />}
          </MenuRadioItem>
        ))}
      </MenuRadioGroup>
    </DropdownMenu>
  )
}

/** Where the viewer sits: the standalone page, which frames it, or in place on a session page, the dock's Artifacts tab or the left pane (artifacts.md §11.2). */
export type ArtifactViewerVariant = 'page' | 'dock' | 'pane'

/** The viewer's pieces for a page that draws its own header around them (the artifact and notes pages). */
export interface ArtifactViewerParts {
  /** The Edit button, the revision menu, Details when given, Share and Download, drawn as header icon buttons. */
  actions: ReactNode
  /** A failed download, a missing revision, or a newer one. */
  notices: ReactNode
  body: ReactNode
  /** The share dialog while open. */
  dialog: ReactNode
}

/** One artifact at one revision; `missing` is a requested revision that is no longer kept, so the latest is shown instead. */
export function ArtifactViewer({
  artifact,
  revision,
  missing,
  onRevision,
  path,
  onPath,
  variant = 'page',
  onClose,
  fullScreenHref,
  updatedTo,
  onDismissUpdated,
  edit,
  details,
  beside,
  frame
}: {
  artifact: ArtifactDto
  revision: number
  missing?: number
  onRevision: (revision: number) => void
  /** The site page to open first; see `ArtifactSite`. */
  path?: string | null
  onPath?: (path: string | null) => void
  variant?: ArtifactViewerVariant
  /** In place only: back to the dock's list, or back to the conversation from the left pane. */
  onClose?: () => void
  /** In place only: the standalone page showing the same revision and site page. */
  fullScreenHref?: string
  /** The revision the viewer just followed to, for its "Updated to rN" notice (§11.4). */
  updatedTo?: number | null
  onDismissUpdated?: () => void
  /** The standalone page's Edit with agent or Fork button (§11.7); the in-session viewer has none. */
  edit?: ReactNode
  /** The standalone page's Details popover, between the revision menu and Share. */
  details?: ReactNode
  /** In place only: draws the body together with what belongs beside it (a notes' source). */
  beside?: (body: ReactNode) => ReactNode
  /** The standalone page's own header and layout, given the viewer's pieces. */
  frame?: (parts: ArtifactViewerParts) => ReactNode
}) {
  const t = useTranslations('Artifacts.viewer')
  const format = useFormatter()
  const access = useAccessLabel(artifact)
  const { activeOrg } = useOrgs()
  const summary = artifact.revisions.find((r) => r.number === revision)
  const read = useSWR(
    consoleKeys.artifactRevision(activeOrg?.id, artifact.id, revision),
    ([, , , id, number]) => within(getArtifactRevision(id, Number(number))),
    // Notes stay on screen while their next revision loads, so a reader keeps their place.
    { revalidateOnFocus: false, revalidateIfStale: false, shouldRetryOnError: false, keepPreviousData: artifact.notes }
  )
  // The kept revision may be another one than asked for, never another artifact's.
  const loaded = read.data?.artifactId === artifact.id ? read.data : undefined
  const number = loaded?.number ?? revision
  const problem = useLoadRetry({
    error: loaded?.number === revision ? undefined : read.error,
    busy: read.isValidating,
    reload: () => void read.mutate()
  })
  const files = loaded?.manifest.files
  const fileUrl = useMemo(
    () =>
      memberFileUrl(
        artifact.id,
        number,
        files?.map((f) => f.path)
      ),
    [artifact.id, number, files]
  )
  const download = useArtifactDownload(
    files ? { fileUrl, files } : { artifactId: artifact.id, revision },
    artifact.title
  )
  const [sharing, setSharing] = useState(false)
  const inPlace = variant !== 'page'

  const shareButton = (
    <Button
      variant="secondary"
      size="sm"
      ariaHasPopup="dialog"
      ariaLabel={t('share')}
      className="flex-none"
      onClick={() => setSharing(true)}
    >
      <Icon name="share" size={14} />
      <span className={inPlace ? 'hidden @min-[560px]:inline' : 'max-desktop:hidden'}>{t('share')}</span>
    </Button>
  )
  const shareDialog = sharing ? <ArtifactShareDialog artifact={artifact} onClose={() => setSharing(false)} /> : null

  const downloadButton = (
    <Button
      variant="secondary"
      size="sm"
      disabled={download.busy || !files}
      onClick={() => void download.run()}
      ariaLabel={t('download')}
    >
      {download.busy ? <Spinner size={12} /> : <Icon name="download" size={14} />}
      {/* In place the label yields to the title below the container's 560px; the page hides it on a phone. */}
      <span className={download.busy ? '' : inPlace ? 'hidden @min-[560px]:inline' : 'max-desktop:hidden'}>
        {download.zipping ? t('zipping') : t('download')}
      </span>
    </Button>
  )

  const info = summary && (
    <>
      <span className="inline-flex min-w-0 items-center gap-1">
        <Icon name={summary.producedBy.agentId === null ? 'upload' : 'bot'} size={13} />
        <span className="truncate">
          {summary.producedBy.agentId === null
            ? t('uploadedBy', { name: summary.producedBy.name })
            : summary.producedBy.name}
        </span>
      </span>
      <span aria-hidden>·</span>
      <span data-artifact-access="">{access}</span>
      <ArtifactForkOf forkedFrom={artifact.forkedFrom} lead />
      <span aria-hidden>·</span>
      <span title={format.dateTime(new Date(summary.createdAt), { dateStyle: 'medium', timeStyle: 'short' })}>
        {t('updated', { time: format.relativeTime(new Date(summary.createdAt), { now: Date.now() }) })}
      </span>
    </>
  )

  const body = loaded ? (
    <ArtifactBody
      key={artifact.id}
      artifactId={artifact.id}
      revision={loaded}
      title={artifact.title}
      download={downloadButton}
      contentDomain={artifactsContentDomain()}
      path={path ?? null}
      onPath={onPath}
      fileUrl={fileUrl}
      notes={artifact.notes}
    />
  ) : problem ? (
    <LoadProblemNotice problem={problem} />
  ) : (
    <ArtifactBodyLoading />
  )

  const failed = download.failed && t('downloadFailed')
  const gone = missing !== undefined && (
    <>
      <Icon name="info" size={14} color="var(--text-tertiary)" />
      {t('revisionGone', { missing, number: revision })}
    </>
  )
  const newer = missing === undefined && artifact.latestRevision > revision && (
    <>
      <span className="inline-flex items-center gap-2">
        <Icon name="circle-arrow-up" size={14} color="var(--text-tertiary)" />
        {t('newerAvailable', { number: artifact.latestRevision })}
      </span>
      <button type="button" className="lnk text-[12.5px]" onClick={() => onRevision(artifact.latestRevision)}>
        {t('viewLatest')}
      </button>
      <RestoreRevision artifact={artifact} revision={revision} onRestored={onRevision} />
    </>
  )

  const followed = missing === undefined && updatedTo === revision && (
    <>
      <span className="inline-flex min-w-0 flex-1 items-center gap-2">
        <Icon name="refresh-cw" size={14} color="var(--text-tertiary)" />
        {t('updatedTo', { number: revision })}
      </span>
      {onDismissUpdated ? (
        <button
          type="button"
          className="iconbtn flex-none"
          data-artifact-updated-dismiss=""
          aria-label={t('dismiss')}
          title={t('dismiss')}
          onClick={onDismissUpdated}
        >
          <Icon name="x" size={14} />
        </button>
      ) : null}
    </>
  )
  // The revision asked for did not load, so what is on screen is an older text.
  const behind = problem !== null && loaded !== undefined && (
    <>
      <span className="inline-flex items-center gap-2" data-artifact-behind={problem.failure}>
        <Icon name="triangle-exclamation-point" size={14} color="var(--status-error)" />
        {t('revisionBehind', { wanted: revision, number })}
      </span>
      {problem.retry ? (
        <button type="button" className="lnk text-[12.5px]" onClick={problem.retry}>
          {t('tryAgain')}
        </button>
      ) : null}
    </>
  )
  const notice = behind || gone || newer || followed

  if (frame) {
    const notices = [failed, behind, gone, newer || followed].filter(Boolean)
    return frame({
      actions: (
        <>
          {edit}
          <RevisionMenu revisions={artifact.revisions} shown={revision} onSelect={onRevision} quiet />
          {details}
          <button
            type="button"
            className={HEADER_ICON_BTN}
            aria-haspopup="dialog"
            aria-label={t('share')}
            title={t('share')}
            onClick={() => setSharing(true)}
          >
            <Icon name="share" size={15} />
          </button>
          <button
            type="button"
            className={HEADER_ICON_BTN}
            disabled={download.busy || !files}
            aria-label={download.zipping ? t('zipping') : t('download')}
            title={download.zipping ? t('zipping') : t('download')}
            onClick={() => void download.run()}
          >
            {download.busy ? <Spinner size={12} /> : <Icon name="download" size={15} />}
          </button>
        </>
      ),
      notices: notices.length ? (
        <div
          role="status"
          data-artifact-notice=""
          className="flex flex-none flex-wrap items-center gap-x-3 gap-y-1 border-b border-(--border-subtle) bg-(--surface-sunken) px-4 py-2 font-sans text-[12.5px] font-normal leading-normal text-(--text-secondary)"
        >
          {notices.map((n, i) => (
            <span key={i} className="inline-flex flex-wrap items-center gap-x-3 gap-y-1">
              {n}
            </span>
          ))}
        </div>
      ) : null,
      body,
      dialog: shareDialog
    })
  }

  const kind = summary ? artifactKind(summary.entryMediaType, summary.entry) : null
  const close = onClose && (
    <button
      type="button"
      className="iconbtn flex-none"
      data-artifact-viewer-close=""
      aria-label={variant === 'dock' ? t('backToList') : t('backToConversation')}
      title={variant === 'dock' ? t('backToList') : t('backToConversation')}
      onClick={onClose}
    >
      <Icon name={variant === 'dock' ? 'chevron-left' : 'x'} size={15} />
    </button>
  )
  return (
    <section
      data-testid="artifact-viewer"
      data-variant={variant}
      className={
        variant === 'pane'
          ? 'card @container flex min-h-0 flex-1 flex-col overflow-hidden'
          : '@container flex min-h-0 flex-1 flex-col'
      }
    >
      {/* At the dock's 380px the title truncates and Share and Download keep only their icons; the revision menu and Full screen stay. */}
      <div className="flex min-w-0 flex-none items-center gap-2 border-b border-(--border-subtle) px-3 py-2">
        {variant === 'dock' ? close : null}
        <Icon
          name={kind ? ARTIFACT_KIND_ICON[kind] : 'file'}
          size={15}
          color="var(--text-tertiary)"
          className="flex-none"
        />
        <h2
          className="m-0 min-w-0 flex-1 truncate font-sans text-[13.5px] font-semibold leading-normal text-(--text-primary)"
          title={artifact.title}
        >
          {artifact.title}
        </h2>
        <RevisionMenu revisions={artifact.revisions} shown={revision} onSelect={onRevision} />
        {shareButton}
        {downloadButton}
        {fullScreenHref ? (
          <Link
            href={fullScreenHref}
            className="iconbtn flex-none"
            data-artifact-viewer-full-screen=""
            aria-label={t('fullScreen')}
            title={t('fullScreen')}
          >
            <Icon name="maximize-2" size={15} />
          </Link>
        ) : null}
        {variant === 'pane' ? close : null}
      </div>
      {info ? (
        <div className="flex min-w-0 flex-none flex-wrap items-center gap-x-2 gap-y-[2px] border-b border-(--border-subtle) px-3 py-[6px] font-sans text-[12px] font-normal leading-normal text-(--text-tertiary)">
          {info}
        </div>
      ) : null}
      {failed ? (
        <div
          role="alert"
          className="flex-none border-b border-(--border-subtle) px-3 py-2 font-sans text-[12px] font-medium leading-normal text-(--red-600)"
        >
          {failed}
        </div>
      ) : null}
      {notice ? (
        <div
          role="status"
          data-artifact-notice=""
          className="flex flex-none flex-wrap items-center gap-x-3 gap-y-1 border-b border-(--border-subtle) bg-(--surface-sunken) px-3 py-2 font-sans text-[12.5px] font-normal leading-normal text-(--text-secondary)"
        >
          {notice}
        </div>
      ) : null}
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-(--surface-card)">
        {beside ? beside(body) : body}
      </div>
      {shareDialog}
    </section>
  )
}
