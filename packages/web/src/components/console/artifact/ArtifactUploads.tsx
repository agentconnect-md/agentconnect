'use client'

// Uploads started on the Artifacts page (artifacts.md §5.3, §11.5): the Upload button, and each file's progress, failure or link.
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import Link from 'next/link'
import { useTranslations } from 'next-intl'
import { useSWRConfig } from 'swr'
import { Button, Icon } from '@/components/ui'
import { Spinner } from '@/components/marks'
import { ConfirmationDialog } from '@/components/console/ConfirmationDialog'
import { formatFileSize } from '@/components/console/FileBrowser'
import { artifactPath } from '@/lib/artifact'
import {
  artifactFileProblem,
  artifactUploadFailure,
  artifactUploadLimit,
  looksSecret,
  newUploadKey,
  uploadArtifactFile,
  type ArtifactUploadFailure,
  type UploadReach
} from '@/lib/artifact-upload'
import { useOrgs } from '@/lib/org-context'
import { consoleKeys } from '@/lib/swr-keys'

/** The folder files go into, or null for the person's top level. */
export type UploadFolder = { id: string; name: string; reach: UploadReach } | null

export interface ArtifactUploadItem {
  id: string
  key: string
  orgId: string | undefined
  file: File
  folder: UploadFolder
  /** The person was told the folder is public and went on. */
  publicConfirmed: boolean
  /** `sending` counts the bytes stored so far; all of them stored is the short step that makes the artifact. */
  state:
    | { kind: 'waiting' }
    | { kind: 'sending'; sent: number }
    | { kind: 'done'; artifactId: string; isPublic: boolean }
    | { kind: 'failed'; failure: ArtifactUploadFailure }
}

export interface ArtifactUploads {
  items: readonly ArtifactUploadItem[]
  add: (files: readonly File[], folder: UploadFolder) => void
  retry: (id: string) => void
  /** Cancel an upload still going, or clear a finished or failed one. */
  dismiss: (id: string) => void
  /** The question before files go where others can open them, or null. */
  dialog: ReactNode
}

/** The page's uploads, sent one at a time and kept while the person moves between folders. */
export function useArtifactUploads(): ArtifactUploads {
  const { activeOrg } = useOrgs()
  const { mutate } = useSWRConfig()
  const [items, setItems] = useState<ArtifactUploadItem[]>([])
  const [asking, setAsking] = useState<{ files: readonly File[]; folder: NonNullable<UploadFolder> } | null>(null)
  const running = useRef<{ id: string; abort: AbortController } | null>(null)

  const setState = useCallback((id: string, state: ArtifactUploadItem['state']) => {
    setItems((all) => all.map((item) => (item.id === id ? { ...item, state } : item)))
  }, [])

  useEffect(() => {
    if (running.current) return
    const next = items.find((item) => item.state.kind === 'waiting')
    if (!next) return
    const abort = new AbortController()
    running.current = { id: next.id, abort }
    const finish = (state: ArtifactUploadItem['state']) => {
      running.current = null
      // A cancelled item is already gone; a new array still starts the next one.
      setState(next.id, state)
    }
    setState(next.id, { kind: 'sending', sent: 0 })
    uploadArtifactFile(
      {
        orgId: next.orgId,
        folderId: next.folder?.id ?? null,
        file: next.file,
        key: next.key,
        publicConfirmed: next.publicConfirmed
      },
      { signal: abort.signal, onProgress: (sent) => setState(next.id, { kind: 'sending', sent }) }
    ).then(
      ({ artifactId, isPublic }) => {
        finish({ kind: 'done', artifactId, isPublic })
        // The file belongs in lists under other filters and folders too, including ones not on screen.
        void mutate<number>(consoleKeys.orgArtifactListVersion(next.orgId), (version = 0) => version + 1, {
          revalidate: false
        })
      },
      (error: unknown) => finish({ kind: 'failed', failure: artifactUploadFailure(error) })
    )
  }, [items, mutate, setState])

  const start = (files: readonly File[], folder: UploadFolder) => {
    const limit = artifactUploadLimit()
    const added = files.map((file): ArtifactUploadItem => {
      const failure = artifactFileProblem(file.size, limit)
      return {
        id: newUploadKey(),
        key: newUploadKey(),
        orgId: activeOrg?.id,
        file,
        folder,
        publicConfirmed: folder?.reach === 'public',
        state: failure ? { kind: 'failed', failure } : { kind: 'waiting' }
      }
    })
    // Finished files clear when the next ones are chosen; failures stay until dismissed.
    setItems((all) => [...all.filter((item) => item.state.kind !== 'done'), ...added])
  }

  return {
    items,
    add: (files, folder) => {
      const ask =
        folder &&
        (folder.reach === 'public' || (folder.reach === 'shared' && files.some((file) => looksSecret(file.name))))
      if (ask) setAsking({ files, folder })
      else start(files, folder)
    },
    retry: (id) =>
      setItems((all) =>
        all.map((item) =>
          item.id === id && item.state.kind === 'failed'
            ? {
                ...item,
                key: item.state.failure.newKey ? newUploadKey() : item.key,
                publicConfirmed: item.publicConfirmed || item.state.failure.problem === 'folderPublic',
                state: { kind: 'waiting' as const }
              }
            : item
        )
      ),
    dismiss: (id) => {
      if (running.current?.id === id) running.current.abort.abort()
      setItems((all) => all.filter((item) => item.id !== id))
    },
    dialog: asking ? (
      <UploadReachDialog
        files={asking.files}
        folder={asking.folder}
        onConfirm={() => {
          start(asking.files, asking.folder)
          setAsking(null)
        }}
        onClose={() => setAsking(null)}
      />
    ) : null
  }
}

/** Asks before files go into a public folder, or files named like secrets go where others can open them (§11.5). */
function UploadReachDialog({
  files,
  folder,
  onConfirm,
  onClose
}: {
  files: readonly File[]
  folder: NonNullable<UploadFolder>
  onConfirm: () => void
  onClose: () => void
}) {
  const t = useTranslations('Artifacts.upload.confirm')
  const isPublic = folder.reach === 'public'
  const secrets = files.filter((file) => looksSecret(file.name))
  return (
    <ConfirmationDialog
      title={isPublic ? t('publicTitle') : t('secretTitle')}
      confirmLabel={t('upload')}
      onConfirm={onConfirm}
      onClose={onClose}
    >
      <p className="m-0" data-artifact-upload-confirm={folder.reach}>
        {isPublic
          ? t('publicBody', { folder: folder.name, count: files.length })
          : t('sharedBody', { folder: folder.name, count: files.length })}
      </p>
      {secrets.length > 0 ? (
        <>
          <p className="mt-3 mb-1">{t('secrets', { count: secrets.length })}</p>
          <ul className="m-0 pl-5" data-artifact-upload-secrets="">
            {secrets.map((file, index) => (
              <li key={index} className="break-all">
                {file.name}
              </li>
            ))}
          </ul>
        </>
      ) : null}
    </ConfirmationDialog>
  )
}

/** Upload, beside New folder: any file type, one or more at a time. */
export function ArtifactUploadButton({ onFiles }: { onFiles: (files: File[]) => void }) {
  const t = useTranslations('Artifacts.upload')
  const input = useRef<HTMLInputElement>(null)
  return (
    <span className="flex flex-none" data-artifact-upload="">
      <input
        ref={input}
        type="file"
        multiple
        hidden
        aria-label={t('choose')}
        onChange={(event) => {
          const files = Array.from(event.target.files ?? [])
          // Cleared so choosing the same file again is a change.
          event.target.value = ''
          if (files.length > 0) onFiles(files)
        }}
      />
      <Button
        variant="secondary"
        size="sm"
        title={t('limit', { limit: formatFileSize(artifactUploadLimit()) })}
        onClick={() => input.current?.click()}
      >
        <Icon name="upload" size={14} />
        {t('action')}
      </Button>
    </span>
  )
}

const ICON_BTN =
  'flex h-[26px] w-[26px] flex-none cursor-pointer items-center justify-center rounded-[6px] border-0 bg-transparent text-(--text-tertiary) transition-colors hover:bg-(--surface-hover) hover:text-(--text-primary) focus-visible:outline-none focus-visible:shadow-(--focus-ring)'

/** Every file chosen on this visit that is still going, failed, or just finished. */
export function ArtifactUploadList({ uploads }: { uploads: ArtifactUploads }) {
  const t = useTranslations('Artifacts.upload')
  if (uploads.items.length === 0) return null
  return (
    <section aria-label={t('title')} className="card mb-4 max-desktop:mx-4" data-artifact-uploads="">
      <ul className="m-0 list-none p-0">
        {uploads.items.map((item) => (
          <UploadRow
            key={item.id}
            item={item}
            onRetry={() => uploads.retry(item.id)}
            onDismiss={() => uploads.dismiss(item.id)}
          />
        ))}
      </ul>
    </section>
  )
}

function UploadRow({
  item,
  onRetry,
  onDismiss
}: {
  item: ArtifactUploadItem
  onRetry: () => void
  onDismiss: () => void
}) {
  const t = useTranslations('Artifacts.upload')
  const tf = useTranslations('Artifacts.folders')
  const { orgPath } = useOrgs()
  const { state, file } = item
  const isPublic = state.kind === 'done' && state.isPublic
  const going = state.kind === 'waiting' || state.kind === 'sending'
  const percent = state.kind === 'sending' ? Math.min(100, Math.floor((state.sent / file.size) * 100)) : 0
  const place = item.folder ? tf('inFolder', { folder: item.folder.name }) : null
  const status =
    state.kind === 'waiting'
      ? t('waiting')
      : state.kind === 'sending'
        ? state.sent === 0
          ? t('preparing')
          : percent === 100
            ? t('finishing')
            : t('percent', { percent })
        : state.kind === 'done'
          ? t('done')
          : null
  const dismiss = going ? t('cancel', { name: file.name }) : t('dismiss', { name: file.name })
  return (
    <li
      data-artifact-upload-item={state.kind}
      className="flex min-w-0 items-center gap-3 border-0 border-b border-solid border-(--border-subtle) px-4 py-[10px] last:border-b-0"
    >
      <span className="flex h-5 w-5 flex-none items-center justify-center">
        {going ? (
          <Spinner size={14} />
        ) : state.kind === 'done' ? (
          <Icon name="check" size={16} color="var(--status-online)" />
        ) : (
          <Icon name="triangle-exclamation-point" size={16} color="var(--status-error)" />
        )}
      </span>
      <div className="min-w-0 flex-1">
        <div
          title={file.name}
          className="truncate font-sans text-[13px] font-medium leading-normal text-(--text-primary)"
        >
          {file.name}
        </div>
        {state.kind === 'failed' ? (
          <div role="alert" className="font-sans text-[12px] font-normal leading-normal text-(--status-error)">
            {t(`errors.${state.failure.problem}`, {
              size: formatFileSize(file.size),
              limit: formatFileSize(artifactUploadLimit())
            })}
          </div>
        ) : (
          <div className="truncate font-sans text-[11.5px] font-normal leading-normal text-(--text-tertiary)">
            {[formatFileSize(file.size), place, status].filter(Boolean).join(' · ')}
            {isPublic ? (
              <span data-artifact-upload-public="" className="font-medium text-(--status-paused)">
                {' · '}
                {t('public')}
              </span>
            ) : null}
          </div>
        )}
        {state.kind === 'sending' ? (
          <div
            role="progressbar"
            aria-label={t('progress', { name: file.name })}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={percent}
            className="mt-[6px] h-1 overflow-hidden rounded-full bg-(--surface-active)"
          >
            <div className="h-full rounded-full bg-(--text-secondary)" style={{ width: `${percent}%` }} />
          </div>
        ) : null}
      </div>
      {state.kind === 'done' ? (
        <Link
          className="flex-none font-sans text-[12.5px] text-(--text-link)"
          href={orgPath(artifactPath(state.artifactId))}
        >
          {t('open')}
        </Link>
      ) : state.kind === 'failed' && state.failure.retry ? (
        <Button variant="secondary" size="xs" onClick={onRetry}>
          {state.failure.problem === 'folderPublic' ? t('confirm.upload') : t('retry')}
        </Button>
      ) : null}
      <button type="button" className={ICON_BTN} aria-label={dismiss} title={dismiss} onClick={onDismiss}>
        <Icon name="x" size={14} />
      </button>
    </li>
  )
}
