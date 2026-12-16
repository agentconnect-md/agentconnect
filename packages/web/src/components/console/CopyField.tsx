// No 'use client' here: rendered only inside ModalProvider's tree and the console views, both client trees.

import { useTranslations } from 'next-intl'
import { CopyButton } from '@/components/ui/CopyButton'

/** A read-only value to paste somewhere else, with its copy button. */
export function CopyField({ label, value, ariaLabel }: { label: string; value: string; ariaLabel?: string }) {
  const t = useTranslations('Common.actions')
  return (
    <div className="fld">
      <span className="fldlbl">{label}</span>
      <div className="flex items-center gap-2 rounded-[9px] border border-(--border-default) bg-(--surface-card) py-[5px] pr-[5px] pl-3">
        <span className="mono min-w-0 flex-1 truncate text-[12.5px]">{value}</span>
        <CopyButton text={value} ariaLabel={ariaLabel ?? `${t('copy')} ${label}`} />
      </div>
    </div>
  )
}
