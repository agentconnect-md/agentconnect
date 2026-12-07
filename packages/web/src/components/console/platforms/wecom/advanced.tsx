// No 'use client' here: rendered only inside the console's client tree.

import type { ReactNode } from 'react'
import { useTranslations } from 'next-intl'
import { Icon } from '@/components/ui'
import { CompactFieldLabel } from '@/components/console/CompactFieldLabel'
import { saveWeComApp, saveWeComArchive } from './api'

/** A WeCom bot's Advanced section: collapsed by default, its header naming what is already set. */
export function AdvancedDisclosure({
  open,
  onToggle,
  summary,
  children
}: {
  open: boolean
  onToggle(): void
  summary: string[]
  children: ReactNode
}) {
  const t = useTranslations('Platforms.wecom.advanced')
  return (
    <div className="mb-3 flex flex-col gap-3" data-wecom-advanced>
      <button
        type="button"
        aria-expanded={open}
        onClick={onToggle}
        className="flex min-h-10 w-full items-center justify-between gap-3 rounded-md border border-(--border-default) bg-(--surface-card) px-3 py-[9px] text-left font-sans text-[12.5px] font-semibold leading-normal text-(--text-primary)"
      >
        <span>{t('title')}</span>
        <span className="flex min-w-0 items-center gap-2">
          {summary.length > 0 && (
            <span className="truncate font-sans text-[12px] font-normal leading-normal text-(--text-tertiary)">
              {summary.join(' · ')}
            </span>
          )}
          <Icon name={open ? 'chevron-up' : 'chevron-down'} size={15} className="flex-none" />
        </span>
      </button>
      {open && children}
    </div>
  )
}

/** A part's heading with its "i" explanation. */
export function AdvancedHeading({ part }: { part: 'archive' | 'app' }) {
  const t = useTranslations('Platforms.wecom')
  return <CompactFieldLabel label={t(`${part}.title`)} detail={t(`advanced.info.${part}`)} />
}

export interface AdvancedValues {
  archive: { serverUrl: string; token: string } | null
  app: { corpId: string; secret: string } | null
}

/** Save what a create form filled, through the routes the settings use; rejects with the first failure. */
export async function saveAdvanced(botId: string, values: AdvancedValues): Promise<void> {
  if (values.archive) await saveWeComArchive(botId, values.archive)
  if (values.app) await saveWeComApp(botId, values.app)
}
