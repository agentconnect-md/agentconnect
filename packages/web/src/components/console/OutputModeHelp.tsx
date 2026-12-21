import { useId } from 'react'
import { useTranslations } from 'next-intl'
import { OUTPUT_MODE_OPTIONS } from '@/lib/output-mode'
import { Icon } from '@/components/ui'
import { useHoverCard } from '@/components/ui/HoverCard'

/** Hover/focus comparison shared by every console surface that displays output mode. */
export function OutputModeHelp({ activeMode }: { activeMode?: string | null }) {
  const descriptionId = useId()
  const t = useTranslations('Common.outputModeHelp')
  // Interactive, so a short viewport scrolls the card instead of cutting off its last rows.
  const tip = useHoverCard({ width: 320, focus: true, side: 'top', interactive: true })
  const comparison = (
    <>
      <span className="block font-sans text-[11px] font-semibold leading-normal tracking-[0.06em] text-(--text-tertiary) uppercase">
        {t('channelHeading')}
      </span>
      <span className="mt-2 flex flex-col gap-1">
        {OUTPUT_MODE_OPTIONS.map((mode) => (
          <span
            key={mode.key}
            className={
              activeMode === mode.key
                ? 'grid grid-cols-[62px_1fr] gap-3 rounded-sm bg-(--brand-soft) px-[9px] py-2'
                : 'grid grid-cols-[62px_1fr] gap-3 rounded-sm px-[9px] py-2'
            }
          >
            <span className="font-sans text-[12px] font-semibold leading-normal text-(--text-primary)">
              {mode.label}
            </span>
            <span className="font-sans text-[11.5px] font-normal leading-[1.4] text-(--text-secondary)">
              {mode.description}
            </span>
          </span>
        ))}
      </span>
      <span className="mt-2 block border-t border-(--border-subtle) pt-2 font-sans text-[11px] font-normal leading-[1.4] text-(--text-tertiary)">
        {t('historyNote')}
      </span>
    </>
  )

  return (
    <span className="inline-flex align-middle">
      <button
        type="button"
        {...tip.triggerProps}
        className="inline-flex h-4 w-4 items-center justify-center rounded-full text-(--text-tertiary) transition-colors hover:text-(--text-primary) focus-visible:outline-none focus-visible:shadow-(--focus-ring)"
        aria-label={t('compare')}
        // Always described, not only while the card is up, so a screen reader reads the comparison as focus arrives.
        aria-describedby={descriptionId}
      >
        <Icon name="info" size={13} />
      </button>
      <span id={descriptionId} className="sr-only">
        {comparison}
      </span>
      {tip.card(comparison)}
    </span>
  )
}
