'use client'

// Restore this revision (artifacts.md §11.4, D46): an older revision's content published again as the new latest.
import { useState } from 'react'
import { useSWRConfig } from 'swr'
import { useTranslations } from 'next-intl'
import { Button } from '@/components/ui'
import { Spinner } from '@/components/marks'
import { ApiError, restoreArtifactRevision } from '@/lib/api'
import type { ArtifactDto } from '@/lib/artifact'
import { useOrgs } from '@/lib/org-context'
import { consoleKeys } from '@/lib/swr-keys'

const HINT = 'font-sans text-[12.5px] font-normal leading-normal text-(--text-secondary)'

/** The button on an older revision for those who may restore, then its confirmation; `onRestored` shows the new latest. */
export function RestoreRevision({
  artifact,
  revision,
  onRestored
}: {
  artifact: Pick<ArtifactDto, 'id' | 'latestRevision' | 'permissions'>
  revision: number
  onRestored: (revision: number) => void
}) {
  const t = useTranslations('Artifacts.viewer')
  const { activeOrg } = useOrgs()
  const { mutate } = useSWRConfig()
  // One key per confirmation, so a repeated click returns the same revision.
  const [confirming, setConfirming] = useState<{ key: string; revision: number; baseRevision: number } | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  if (!artifact.permissions.restore || revision >= artifact.latestRevision) return null

  const refusal = (e: unknown): string => {
    if (!(e instanceof ApiError)) return t('restoreFailed')
    if (e.code === 'ARTIFACT_STALE_BASE') {
      const latest = (e.details?.details as { latest?: { revision?: number } } | undefined)?.latest?.revision
      return latest ? t('restoreStale', { number: latest }) : t('restoreFailed')
    }
    if (e.code === 'ARTIFACT_ORG_LIMIT') return t('restoreOrgLimit')
    if (e.status === 403) return t('restoreForbidden')
    if (e.status === 404) return t('restoreGone')
    return t('restoreFailed')
  }

  const restore = async (confirmed: NonNullable<typeof confirming>) => {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      const restored = await restoreArtifactRevision(artifact.id, confirmed.revision, {
        baseRevision: confirmed.baseRevision,
        idempotencyKey: confirmed.key
      })
      const { restoredRevision, ...body } = restored
      await mutate(consoleKeys.artifact(activeOrg?.id, artifact.id), body, { revalidate: false })
      setConfirming(null)
      onRestored(restoredRevision)
    } catch (e) {
      setError(refusal(e))
      // A newer revision or a lost view is read again, so the notice and the menu match the artifact.
      if (e instanceof ApiError && (e.status === 404 || e.code === 'ARTIFACT_STALE_BASE')) {
        setConfirming(null)
        void mutate(consoleKeys.artifact(activeOrg?.id, artifact.id))
      }
    } finally {
      setBusy(false)
    }
  }

  if (!confirming) {
    return (
      <span className="inline-flex items-center gap-3">
        <button
          type="button"
          className="lnk text-[12.5px]"
          data-artifact-restore=""
          onClick={() => {
            setError(null)
            setConfirming({ key: `restore-${crypto.randomUUID()}`, revision, baseRevision: artifact.latestRevision })
          }}
        >
          {t('restore')}
        </button>
        {error ? (
          <span role="alert" className="font-sans text-[12px] font-normal leading-normal text-(--status-error)">
            {error}
          </span>
        ) : null}
      </span>
    )
  }
  return (
    <span
      data-artifact-restore-confirm=""
      className="flex w-full flex-col gap-2 rounded-md bg-(--surface-card) px-3 py-2"
    >
      <span className={HINT}>
        {t('restoreConfirm', { number: confirming.revision, latest: confirming.baseRevision })}
      </span>
      {error ? (
        <span role="alert" className="font-sans text-[12px] font-normal leading-normal text-(--status-error)">
          {error}
        </span>
      ) : null}
      <span className="flex justify-end gap-2">
        <Button variant="ghost" size="xs" disabled={busy} onClick={() => setConfirming(null)}>
          {t('restoreCancel')}
        </Button>
        <Button variant="primary" size="xs" disabled={busy} onClick={() => void restore(confirming)}>
          {busy ? <Spinner size={12} /> : null}
          {t('restoreAction')}
        </Button>
      </span>
    </span>
  )
}
