'use client'

import { useTranslations } from 'next-intl'
import { Icon } from '@/components/ui'
import type { QueuedTurn } from '@/components/console/PlaygroundProvider'

/** Messages accepted while a turn was still running: they wait here in order, go out as turns finish, and each can be cancelled before it does. */
export function QueuedTurns({
  queue,
  onCancel,
  className = ''
}: {
  queue: readonly QueuedTurn[]
  onCancel: (queueId: string) => void
  className?: string
}) {
  const t = useTranslations('Sessions.detail')
  if (queue.length === 0) return null
  return (
    <div data-queued-turns="" className={`flex flex-col items-end gap-1 ${className}`}>
      {queue.map((q) => (
        <div
          key={q.queueId}
          data-queued-turn={q.queueId}
          className="group flex max-w-full items-center gap-2 rounded-[9px] border border-dashed border-(--border-default) bg-(--surface-card) py-[5px] pr-[5px] pl-3"
        >
          <Icon name="clock" size={13} color="var(--text-tertiary)" />
          <span className="min-w-0 truncate font-sans text-[13px] leading-normal text-(--text-tertiary)" title={q.text}>
            {q.text || q.image?.name || 'Image'}
          </span>
          <button
            type="button"
            className="flex h-6 w-6 flex-none cursor-pointer items-center justify-center rounded-md border-0 bg-transparent text-(--text-tertiary) opacity-0 group-hover:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100 hover:bg-(--surface-hover) hover:text-(--text-secondary)"
            aria-label={t('cancelQueued')}
            title={t('cancelQueued')}
            onClick={() => onCancel(q.queueId)}
          >
            <Icon name="x" size={13} />
          </button>
        </div>
      ))}
    </div>
  )
}
