'use client'

// Restore this revision (artifacts.md §11.4, D46): an older revision's content published again as the new latest.
import { useState } from 'react'
import { useSWRConfig } from 'swr'
import { useTranslations } from 'next-intl'
import { Spinner } from '@/components/marks'
import { ApiError, restoreArtifactRevision } from '@/lib/api'
import type { ArtifactDto } from '@/lib/artifact'
import { useOrgs } from '@/lib/org-context'
import { consoleKeys } from '@/lib/swr-keys'

/** The button on an older revision for those who may restore; a restore keeps every revision, so it applies at once and `onRestored` shows the new latest. */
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
  // One key per restore until it lands, so a retry after a lost answer returns the same revision.
  const [attempt, setAttempt] = useState<{ key: string; revision: number; baseRevision: number } | null>(null)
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

  const restore = async () => {
    if (busy) return
    // A failed copy may still have landed and moved the latest, so a retry repeats the same request.
    const current =
      attempt && attempt.revision === revision
        ? attempt
        : { key: `restore-${crypto.randomUUID()}`, revision, baseRevision: artifact.latestRevision }
    setAttempt(current)
    setBusy(true)
    setError(null)
    try {
      const restored = await restoreArtifactRevision(artifact.id, current.revision, {
        baseRevision: current.baseRevision,
        idempotencyKey: current.key
      })
      const { restoredRevision, ...body } = restored
      await mutate(consoleKeys.artifact(activeOrg?.id, artifact.id), body, { revalidate: false })
      setAttempt(null)
      onRestored(restoredRevision)
    } catch (e) {
      setError(refusal(e))
      // A newer revision or a lost view is read again, so the notice and the menu match the artifact.
      if (e instanceof ApiError && (e.status === 404 || e.code === 'ARTIFACT_STALE_BASE')) {
        setAttempt(null)
        void mutate(consoleKeys.artifact(activeOrg?.id, artifact.id))
      }
    } finally {
      setBusy(false)
    }
  }

  return (
    <span className="inline-flex items-center gap-3">
      <button
        type="button"
        className="lnk inline-flex items-center gap-[6px] text-[12.5px] disabled:opacity-60"
        data-artifact-restore=""
        disabled={busy}
        onClick={() => void restore()}
      >
        {busy ? <Spinner size={12} /> : null}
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
