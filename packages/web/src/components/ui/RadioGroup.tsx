'use client'

import * as Primitive from '@radix-ui/react-radio-group'
import { useRef, type ComponentProps } from 'react'

export const RadioItem = Primitive.Item

export function RadioGroup(props: ComponentProps<typeof Primitive.Root>) {
  const pending = useRef(false)
  return (
    <Primitive.Root
      {...props}
      onKeyDown={(event) => {
        props.onKeyDown?.(event)
        if (!event.defaultPrevented || !event.key.startsWith('Arrow')) return
        if (!(event.target instanceof HTMLElement) || event.target.getAttribute('role') !== 'radio') return
        pending.current = true
        setTimeout(() => {
          pending.current = false
        })
      }}
      onClickCapture={(event) => {
        pending.current = false
        props.onClickCapture?.(event)
      }}
      onFocus={(event) => {
        props.onFocus?.(event)
        // Radix defers focus and can miss a quick arrow press when keyup precedes focus.
        if (pending.current && event.target.getAttribute('role') === 'radio') {
          pending.current = false
          event.target.click()
        }
      }}
    />
  )
}
