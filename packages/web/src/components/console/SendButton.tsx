'use client'

// A composer's send / stop control: an 18px brand square with an arrow or brand disc with a white square (the context ring's size) on a 30px quiet button.

import type { ButtonHTMLAttributes } from 'react'
import { Icon } from '@/components/ui'

export function SendButton({
  stop = false,
  label,
  className = '',
  ...rest
}: {
  /** The turn is running and nothing is drafted, so the control stops it instead. */
  stop?: boolean
  label: string
} & Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'aria-label' | 'children'>) {
  return (
    <button
      type="button"
      aria-label={label}
      data-send-button={stop ? 'stop' : 'send'}
      // `sendbtn` names the control for tests and callers; its look is the utilities here.
      className={`sendbtn group/send flex size-[30px] flex-none cursor-pointer items-center justify-center rounded-[8px] border-0 bg-transparent text-(--text-primary) transition-colors hover:enabled:bg-(--surface-hover) disabled:cursor-not-allowed ${className}`}
      {...rest}
    >
      {stop ? (
        <span className="flex size-[18px] items-center justify-center rounded-full bg-(--brand) group-disabled/send:bg-(--border-strong)">
          <span className="h-2 w-2 rounded-[2px] bg-white" />
        </span>
      ) : (
        <span className="flex size-[18px] items-center justify-center rounded-[5px] bg-(--brand) text-white group-disabled/send:bg-(--border-strong)">
          <Icon name="arrow-up" size={12} strokeWidth={3} />
        </span>
      )}
    </button>
  )
}
