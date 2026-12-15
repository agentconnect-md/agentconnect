import type { ReactNode } from 'react'
import { RadioGroup, RadioItem } from './RadioGroup'

type Option<T> = {
  value: T
  label: ReactNode
  disabled?: boolean
  title?: string
  ariaLabel?: string
  className?: string
  data?: Record<`data-${string}`, string>
}

export function Segmented<T extends string | boolean>({
  ariaLabel,
  value,
  onChange,
  options,
  size,
  className,
  itemClassName,
  disabled,
  title,
  busy
}: {
  ariaLabel: string
  value: T | null | undefined
  onChange: (value: T) => void
  options: readonly Option<T>[]
  size?: 'sm'
  className?: string
  itemClassName?: string
  disabled?: boolean
  title?: string
  busy?: boolean
}) {
  return (
    <RadioGroup
      aria-label={ariaLabel}
      aria-busy={busy}
      title={title}
      className={className ? `pillbar ${className}` : 'pillbar'}
      orientation="horizontal"
      disabled={disabled}
      value={value == null ? null : String(value)}
      onValueChange={(next) => {
        const option = options.find((item) => String(item.value) === next)
        if (option) onChange(option.value)
      }}
    >
      {options.map((option) => (
        <RadioItem
          key={String(option.value)}
          value={String(option.value)}
          disabled={option.disabled}
          aria-label={option.ariaLabel}
          title={option.title}
          {...option.data}
          className={[
            value === option.value ? 'pill on' : 'pill',
            size === 'sm' && 'px-[10px] py-1 text-[12px]',
            itemClassName,
            option.className
          ]
            .filter(Boolean)
            .join(' ')}
        >
          {option.label}
        </RadioItem>
      ))}
    </RadioGroup>
  )
}
