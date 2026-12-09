'use client'

// The Artifacts page's dialogs (artifacts.md §6.3, §11.5): rename, delete, and revoking or resetting a moderated link.
import { useId, useState, type ReactNode } from 'react'
import { useTranslations } from 'next-intl'
import { Button, Icon } from '@/components/ui'
import { Dialog } from '@/components/ui/Dialog'
import { ConfirmationDialog } from '@/components/console/ConfirmationDialog'
import {
  ApiError,
  deleteArtifact,
  resetArtifactFolderShare,
  resetArtifactShare,
  revokeArtifactFolderShare,
  revokeArtifactShare,
  updateArtifact
} from '@/lib/api'
import { type OrgArtifactDto, type OrgArtifactFolderShareDto, type OrgArtifactShareDto } from '@/lib/artifact'
import {
  ARTIFACT_TITLE_MAX,
  ARTIFACT_AUDIENCE_FIXED,
  ARTIFACT_CHANGED,
  ARTIFACT_DELETE_FORBIDDEN,
  ARTIFACT_UPDATE_FORBIDDEN
} from '@/lib/artifacts-page'
import { ARTIFACT_SHARE_LEGACY } from '@/lib/artifact-share'

/** The refusal a dialog shows for a failed management call. */
function useRefusal(): (error: unknown) => string {
  const t = useTranslations('Artifacts.manage.errors')
  return (error) => {
    if (!(error instanceof ApiError)) return t('failed')
    if (error.code === ARTIFACT_UPDATE_FORBIDDEN || error.code === ARTIFACT_DELETE_FORBIDDEN || error.status === 403)
      return t('forbidden')
    if (error.code === ARTIFACT_AUDIENCE_FIXED) return t('audienceFixed')
    if (error.code === ARTIFACT_CHANGED) return t('changed')
    if (error.status === 404) return t('gone')
    return t('failed')
  }
}

export function DialogFrame({
  title,
  busy,
  onClose,
  children,
  footer,
  testId
}: {
  title: string
  busy?: boolean
  onClose: () => void
  children: ReactNode
  footer?: ReactNode
  testId: string
}) {
  const t = useTranslations('Artifacts.manage')
  const titleId = useId()
  return (
    <Dialog
      onClose={onClose}
      busy={busy}
      className="max-w-[480px]"
      aria-labelledby={titleId}
      data-artifact-dialog={testId}
    >
      <div className="modalhead">
        <span id={titleId} className="min-w-0 flex-1 truncate font-sans text-[16px] font-semibold leading-normal">
          {title}
        </span>
        <button type="button" className="iconbtn" aria-label={t('close')} disabled={busy} onClick={onClose}>
          <Icon name="x" size={16} />
        </button>
      </div>
      <div className="modalbody">{children}</div>
      {footer ? <div className="modalfoot">{footer}</div> : null}
    </Dialog>
  )
}

export function DialogError({ message }: { message: string | null }) {
  if (!message) return null
  return (
    <div role="alert" className="mt-[10px] font-sans text-[12px] font-normal leading-[1.5] text-(--status-error)">
      {message}
    </div>
  )
}

export function RenameArtifactDialog({
  artifact,
  onDone,
  onClose
}: {
  artifact: Pick<OrgArtifactDto, 'id' | 'title'>
  onDone: () => void
  onClose: () => void
}) {
  const t = useTranslations('Artifacts.manage')
  const refusal = useRefusal()
  const [title, setTitle] = useState(artifact.title)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const next = title.trim()
  const unchanged = next === artifact.title
  const save = async () => {
    if (busy || !next || unchanged) return
    setBusy(true)
    setError(null)
    try {
      await updateArtifact(artifact.id, { title: next })
      onDone()
      onClose()
    } catch (e) {
      setError(refusal(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <DialogFrame
      title={t('rename.title')}
      busy={busy}
      onClose={onClose}
      testId="rename"
      footer={
        <>
          <div className="flex-1" />
          <Button variant="ghost" disabled={busy} onClick={onClose}>
            {t('actions.cancel')}
          </Button>
          <Button disabled={busy || !next || unchanged} onClick={() => void save()}>
            {busy ? t('saving') : t('save')}
          </Button>
        </>
      }
    >
      <form
        onSubmit={(e) => {
          e.preventDefault()
          void save()
        }}
      >
        <label className="fld">
          <span className="fldlbl">{t('rename.label')}</span>
          <input
            className="inp"
            value={title}
            maxLength={ARTIFACT_TITLE_MAX}
            autoFocus
            disabled={busy}
            onChange={(e) => setTitle(e.target.value)}
          />
        </label>
      </form>
      <DialogError message={error} />
    </DialogFrame>
  )
}

export function DeleteArtifactDialog({
  artifact,
  onDone,
  onClose
}: {
  artifact: { id: string; title: string }
  onDone: () => void
  onClose: () => void
}) {
  const t = useTranslations('Artifacts.manage')
  const refusal = useRefusal()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const confirm = async () => {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      await deleteArtifact(artifact.id)
      onDone()
      onClose()
    } catch (e) {
      // Already gone is the outcome asked for.
      if (e instanceof ApiError && e.status === 404) {
        onDone()
        onClose()
        return
      }
      setError(refusal(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <ConfirmationDialog
      title={t('delete.title', { title: artifact.title })}
      confirmLabel={t('delete.confirm')}
      busy={busy}
      busyLabel={t('delete.deleting')}
      error={error}
      destructive
      onConfirm={() => void confirm()}
      onClose={onClose}
    >
      <span data-artifact-dialog="delete">{t('delete.body')}</span>
    </ConfirmationDialog>
  )
}

export function RevokePublicShareDialog({
  share,
  onDone,
  onClose
}: {
  share: Pick<OrgArtifactShareDto, 'id' | 'kind' | 'revision' | 'artifact'>
  onDone: () => void
  onClose: () => void
}) {
  const t = useTranslations('Artifacts.manage')
  const refusal = useRefusal()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const confirm = async () => {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      await revokeArtifactShare(share.artifact.id, share.id)
      onDone()
      onClose()
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) {
        onDone()
        onClose()
        return
      }
      setError(refusal(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <ConfirmationDialog
      title={t('public.revokeTitle')}
      confirmLabel={t('public.revoke')}
      busy={busy}
      busyLabel={t('public.revoking')}
      error={error}
      destructive
      onConfirm={() => void confirm()}
      onClose={onClose}
    >
      <span data-artifact-dialog="revoke">
        {share.kind === 'latest' || share.revision === null
          ? t('public.revokeLatestBody', { title: share.artifact.title })
          : t('public.revokeBody', { number: share.revision, title: share.artifact.title })}
      </span>
    </ConfirmationDialog>
  )
}

/** A new address for a moderated link (P7); organization owners reset without being able to open the artifact. */
export function ResetPublicShareDialog({
  share,
  onDone,
  onClose
}: {
  share: Pick<OrgArtifactShareDto, 'id' | 'artifact'>
  onDone: () => void
  onClose: () => void
}) {
  const t = useTranslations('Artifacts.manage')
  const refusal = useRefusal()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const confirm = async () => {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      await resetArtifactShare(share.artifact.id, share.id)
      onDone()
      onClose()
    } catch (e) {
      setError(e instanceof ApiError && e.code === ARTIFACT_SHARE_LEGACY ? t('public.resetLegacy') : refusal(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <ConfirmationDialog
      title={t('public.resetTitle')}
      confirmLabel={t('public.reset')}
      busy={busy}
      busyLabel={t('public.resetting')}
      error={error}
      destructive
      onConfirm={() => void confirm()}
      onClose={onClose}
    >
      <span data-artifact-dialog="reset">{t('public.resetBody', { title: share.artifact.title })}</span>
    </ConfirmationDialog>
  )
}

/** Turns a public folder's address off from the review page (§6.3, §15); the folder becomes Restricted. */
export function RevokePublicFolderDialog({
  share,
  onDone,
  onClose
}: {
  share: Pick<OrgArtifactFolderShareDto, 'id' | 'folder'>
  onDone: () => void
  onClose: () => void
}) {
  const t = useTranslations('Artifacts.manage')
  const refusal = useRefusal()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const confirm = async () => {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      await revokeArtifactFolderShare(share.folder.id, share.id)
      onDone()
      onClose()
    } catch (e) {
      // Gone already: the list only needs reading again.
      if (e instanceof ApiError && e.status === 404) {
        onDone()
        onClose()
        return
      }
      setError(refusal(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <ConfirmationDialog
      title={t('public.revokeFolderTitle')}
      confirmLabel={t('public.revoke')}
      busy={busy}
      busyLabel={t('public.revoking')}
      error={error}
      destructive
      onConfirm={() => void confirm()}
      onClose={onClose}
    >
      <span data-artifact-dialog="revoke-folder">{t('public.revokeFolderBody', { name: share.folder.name })}</span>
    </ConfirmationDialog>
  )
}

/** A new address for a public folder (P7), without opening it. */
export function ResetPublicFolderDialog({
  share,
  onDone,
  onClose
}: {
  share: Pick<OrgArtifactFolderShareDto, 'id' | 'folder'>
  onDone: () => void
  onClose: () => void
}) {
  const t = useTranslations('Artifacts.manage')
  const refusal = useRefusal()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const confirm = async () => {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      await resetArtifactFolderShare(share.folder.id, share.id)
      onDone()
      onClose()
    } catch (e) {
      setError(refusal(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <ConfirmationDialog
      title={t('public.resetTitle')}
      confirmLabel={t('public.reset')}
      busy={busy}
      busyLabel={t('public.resetting')}
      error={error}
      destructive
      onConfirm={() => void confirm()}
      onClose={onClose}
    >
      <span data-artifact-dialog="reset-folder">{t('public.resetFolderBody', { name: share.folder.name })}</span>
    </ConfirmationDialog>
  )
}
