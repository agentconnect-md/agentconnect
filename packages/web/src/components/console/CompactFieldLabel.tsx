import { useId } from 'react'
import { Icon } from '@/components/ui'
import { useHoverCard } from '@/components/ui/HoverCard'

export function CompactFieldLabel({ label, detail }: { label: string; detail: string }) {
  const detailId = useId()
  const tip = useHoverCard({ width: 200, focus: true, side: 'top' })

  return (
    <div className="flex items-center gap-[6px]">
      <span className="fldlbl">{label}</span>
      <button
        type="button"
        {...tip.triggerProps}
        aria-label={`About ${label}`}
        // Always described, not only while the card is up, so a screen reader reads the detail as focus arrives.
        aria-describedby={detailId}
        className="inline-flex h-4 w-4 items-center justify-center rounded-full text-(--text-tertiary) transition-colors hover:text-(--text-primary) focus-visible:outline-none focus-visible:shadow-(--focus-ring)"
      >
        <Icon name="info" size={13} />
      </button>
      <span id={detailId} className="sr-only">
        {detail}
      </span>
      {tip.card(
        <span className="block font-sans text-[12px] font-medium leading-[1.45] break-words whitespace-normal text-(--text-primary)">
          {detail}
        </span>
      )}
    </div>
  )
}
