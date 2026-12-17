'use client'

import * as Primitive from '@radix-ui/react-toggle-group'
import type { RefAttributes } from 'react'

/** A single group is always controlled: Radix clears an uncontrolled choice before `onValueChange` could keep it. */
type SingleProps = Omit<Primitive.ToggleGroupSingleProps, 'value' | 'defaultValue'> & {
  value: string
  defaultValue?: never
}

type ToggleGroupProps = (SingleProps | Primitive.ToggleGroupMultipleProps) & RefAttributes<HTMLDivElement>

/** Buttons that press on and off together: `type="multiple"` for chips, `type="single"` for one choice; arrows move between them. */
export function ToggleGroup(props: ToggleGroupProps) {
  if (props.type === 'single') {
    const { onValueChange, ...rest } = props
    // A single choice stays chosen: pressing the chosen item again does not clear it.
    return <Primitive.Root {...rest} onValueChange={(value: string) => value && onValueChange?.(value)} />
  }
  return <Primitive.Root {...props} />
}

/** A `<button>` of a `ToggleGroup`; Radix sets `aria-pressed`, or `role="radio"` and `aria-checked` in a single group. */
export const ToggleItem = Primitive.Item
