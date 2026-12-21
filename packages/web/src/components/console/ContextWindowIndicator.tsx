import { useId } from 'react'
import { useTranslations } from 'next-intl'
import { fmtCountCompact } from '@/lib/api'
import { useHoverCard } from '@/components/ui/HoverCard'

export function ContextWindowIndicator({ used, size }: { used?: number; size?: number }) {
  const t = useTranslations('Common.contextWindow')
  const descriptionId = useId()
  const tip = useHoverCard({ width: 190, focus: true, side: 'top' })
  const percentage =
    used != null && size != null && size > 0 ? Math.min(100, Math.max(0, Math.round((used / size) * 100))) : null
  const usedText = used != null ? fmtCountCompact(used) : null
  const sizeText = size != null ? fmtCountCompact(size) : null
  const usage = (
    <span className="block text-center">
      <span className="block font-sans text-[10.5px] font-medium leading-normal text-(--text-tertiary)">
        {t('label')}:
      </span>
      <span className="mt-[3px] block font-sans text-[12px] font-medium leading-normal text-(--text-primary)">
        {percentage == null ? t('usageUnavailable') : t('percentage', { percentage, left: 100 - percentage })}
      </span>
      {usedText && (
        <span className="mt-[3px] block font-sans text-[12px] font-medium leading-normal text-(--text-primary)">
          {sizeText ? t('tokensWithSize', { used: usedText, size: sizeText }) : t('tokens', { used: usedText })}
        </span>
      )}
    </span>
  )

  return (
    <span className="inline-flex flex-none">
      <button
        type="button"
        {...tip.triggerProps}
        aria-label={t('label')}
        // Always described, not only while the card is up, so a screen reader reads the usage as focus arrives.
        aria-describedby={descriptionId}
        className="inline-flex size-[30px] items-center justify-center rounded-full transition-colors hover:bg-(--surface-hover) focus-visible:outline-none focus-visible:shadow-(--focus-ring)"
      >
        <span
          aria-hidden="true"
          className="flex h-[18px] w-[18px] items-center justify-center rounded-full"
          style={{
            background:
              percentage == null
                ? 'var(--border-default)'
                : `conic-gradient(var(--text-secondary) ${percentage}%, var(--border-default) 0)`
          }}
        >
          <span className="h-3 w-3 rounded-full bg-(--surface-card)" />
        </span>
      </button>
      <span id={descriptionId} className="sr-only">
        {usage}
      </span>
      {tip.card(usage)}
    </span>
  )
}
