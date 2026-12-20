'use client'

// The organization's Handbook learning switch (organization-handbook.md §6.4): an owner's control, every other member's state.

import { useState } from 'react'
import useSWR from 'swr'
import { useTranslations } from 'next-intl'
import { getHandbookLearning, setHandbookLearning } from '@/lib/api'
import { consoleKeys } from '@/lib/swr-keys'
import { useOrgs } from '@/lib/org-context'
import { ConfirmationDialog } from '@/components/console/ConfirmationDialog'
import { Toggle } from '@/components/ui'

/** One row: the switch's name, one sentence on what turning it on does, and the switch or its state. Not drawn until the state is known. */
export function HandbookLearning() {
  const t = useTranslations('Knowledge.handbook.learning')
  const { activeOrg, myRole } = useOrgs()
  const learning = useSWR(consoleKeys.handbookLearning(activeOrg?.id), () => getHandbookLearning())
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  if (!learning.data) return null
  const on = learning.data.enabled

  const save = async (next: boolean) => {
    setBusy(true)
    setError(null)
    try {
      await learning.mutate(await setHandbookLearning(next), { revalidate: false })
      setConfirming(false)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="card mt-3" data-handbook-learning>
      <div className="flex items-start justify-between gap-4 px-4 py-3">
        <div className="min-w-0">
          <div className="font-sans text-[13px] font-semibold leading-normal text-(--text-primary)">{t('title')}</div>
          <div className="mt-[2px] font-sans text-[12px] font-normal leading-[1.5] text-(--text-tertiary)">
            {t('description')}
          </div>
        </div>
        {myRole === 'owner' ? (
          <span className="mt-[2px] flex-none">
            <Toggle
              checked={on}
              disabled={busy}
              ariaLabel={t('title')}
              onChange={(next) => (next ? setConfirming(true) : void save(false))}
            />
          </span>
        ) : (
          <span
            data-learning-state
            className={
              on
                ? 'badge flex-none bg-(--brand-soft) text-(--brand-soft-text)'
                : 'badge flex-none bg-(--surface-active) text-(--text-tertiary)'
            }
          >
            {on ? t('on') : t('off')}
          </span>
        )}
      </div>
      {error && !confirming && (
        <div
          role="alert"
          className="border-t border-(--border-subtle) px-4 py-2 font-sans text-[12px] font-normal leading-normal text-(--status-error)"
        >
          {error}
        </div>
      )}
      {confirming && (
        <ConfirmationDialog
          title={t('confirmTitle')}
          confirmLabel={t('confirm')}
          busy={busy}
          busyLabel={t('saving')}
          error={error}
          onConfirm={() => void save(true)}
          onClose={() => {
            if (busy) return
            setConfirming(false)
            setError(null)
          }}
        >
          {t('confirmBody')}
        </ConfirmationDialog>
      )}
    </div>
  )
}
