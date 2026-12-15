// No 'use client' here: rendered only by ModalProvider (the client boundary).

import { useState } from 'react'
import { useTranslations } from 'next-intl'
import type { MemberSetRow } from '@/lib/data'
import { useConsoleData } from '@/lib/data-context'
import { Button, Icon } from '@/components/ui'
import { DialogHeader } from '@/components/ui/Dialog'

/**
 * Delete a daemon group. The CP refuses (409) while the group still has daemons or placed agents —
 * dropping it would silently unplace them — so the dialog says what has to go first rather than
 * offering a button that fails.
 */
export default function DeleteGroupModal({ group, onClose }: { group: MemberSetRow; onClose: () => void }) {
  const t = useTranslations('Daemons.deleteGroupModal')
  const { deleteGroup } = useConsoleData()
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const members = group.memberDaemonIds.length
  const blocked = members > 0 || group.agentCount > 0

  const remove = async () => {
    if (busy || blocked) return
    setBusy(true)
    setErr(null)
    try {
      await deleteGroup(group.setId)
      onClose()
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
      setBusy(false)
    }
  }

  return (
    <>
      <DialogHeader icon="trash" tone="danger" onClose={onClose}>
        {t('title')}
      </DialogHeader>
      <div className="modalbody">
        <p className="font-sans text-[13px] font-normal leading-[1.6] text-(--text-secondary)">
          {blocked ? (
            <>{t('blocked', { group: group.name, daemons: members, agents: group.agentCount })}</>
          ) : (
            <>{t('empty', { group: group.name })}</>
          )}
        </p>
        {err && (
          <div className="mt-[14px] flex items-start gap-2 rounded-md border border-(--status-error) bg-(--status-error-soft) px-3 py-[11px] font-sans text-[12.5px] font-normal leading-[1.5] text-(--status-error)">
            <Icon name="triangle-exclamation-point" size={15} />
            {err}
          </div>
        )}
      </div>
      <div className="modalfoot">
        <div className="flex-1" />
        <Button variant="ghost" onClick={onClose}>
          {t('cancel')}
        </Button>
        <Button
          variant="danger"
          onClick={() => void remove()}
          className={!busy && !blocked ? undefined : 'cursor-default opacity-50'}
        >
          {busy ? t('deleting') : t('delete')}
        </Button>
      </div>
    </>
  )
}
