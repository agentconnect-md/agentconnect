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

/** The switch, or its state, beside its name in the Topics page's head; not drawn until the state is known. */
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
    <div className="flex min-w-0 flex-col gap-1 desktop:items-end" data-handbook-learning>
      <div className="flex items-center gap-2 max-desktop:justify-between">
        <span className="font-sans text-[13px] font-medium leading-normal text-(--text-secondary)">{t('title')}</span>
        {myRole === 'owner' ? (
          <Toggle
            checked={on}
            disabled={busy}
            ariaLabel={t('title')}
            onChange={(next) => (next ? setConfirming(true) : void save(false))}
          />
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
        <div role="alert" className="font-sans text-[12px] font-normal leading-normal text-(--status-error)">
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
