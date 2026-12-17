'use client'

import * as Primitive from '@radix-ui/react-switch'

/** An on/off switch: Radix owns `role="switch"`, `aria-checked` and the form value; `.dstoggle` draws it. */
export function Toggle({
  checked,
  disabled,
  onChange,
  ariaLabel,
  size = 'md'
}: {
  checked: boolean
  disabled?: boolean
  onChange: (next: boolean) => void
  ariaLabel?: string
  size?: 'sm' | 'md'
}) {
  const sizeCls = size === 'sm' ? ' sm' : ''
  return (
    <Primitive.Root
      checked={checked}
      disabled={disabled}
      onCheckedChange={onChange}
      aria-label={ariaLabel}
      className={`dstoggle${sizeCls}${checked ? ' on' : ''}`}
    >
      <Primitive.Thumb className="dstoggle-knob" />
    </Primitive.Root>
  )
}
