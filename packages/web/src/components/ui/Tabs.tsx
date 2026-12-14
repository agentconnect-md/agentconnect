'use client'

import * as Primitive from '@radix-ui/react-tabs'
import type { ComponentProps } from 'react'

export const Tabs = Primitive.Root
export const TabList = Primitive.List

// A shared panel keeps its children mounted while every trigger still has an aria-controls target.
export function TabPanel({
  values,
  ...props
}: ComponentProps<typeof Primitive.Content> & { values?: readonly string[] }) {
  if (!values) return <Primitive.Content {...props} />
  if (!values.length) return <>{props.children}</>
  return (
    <>
      <Primitive.Content {...props} />
      {values
        .filter((value) => value !== props.value)
        .map((value) => (
          <Primitive.Content key={value} value={value} />
        ))}
    </>
  )
}

export function TabTrigger(props: ComponentProps<typeof Primitive.Trigger>) {
  // Click-only activation skips Radix's mousedown handler.
  return (
    <Primitive.Trigger
      {...props}
      onClick={(event) => {
        props.onClick?.(event)
        if (!event.defaultPrevented && event.detail === 0) event.currentTarget.focus()
      }}
    />
  )
}
