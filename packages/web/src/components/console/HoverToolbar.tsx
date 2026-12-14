'use client'

// A message's hover menu, as Slack draws one: a small floating row of actions shown while its message is hovered or focused.

import type { ReactNode } from 'react'

/** One action in a hover menu. */
export const HOVER_TOOL_BUTTON =
  'flex h-6 w-6 cursor-pointer items-center justify-center rounded-[5px] border-0 bg-transparent p-0 text-(--text-secondary) hover:bg-(--surface-hover) hover:text-(--text-primary)'

/** The icon size of a hover menu's actions. */
export const HOVER_TOOL_ICON = 13

// Keep desktop buttons in the tab order as focus moves from the message into its menu.
const SHOW = {
  turn: 'group-hover/turn:pointer-events-auto group-hover/turn:opacity-100 group-has-[:focus-visible]/turn:pointer-events-auto group-has-[:focus-visible]/turn:opacity-100',
  card: 'group-hover/card:pointer-events-auto group-hover/card:opacity-100 group-has-[:focus-visible]/card:pointer-events-auto group-has-[:focus-visible]/card:opacity-100'
} as const

// A nested card with its own actions takes precedence over the message menu.
const CARD_ACTIVE =
  'group-has-[[data-task-card-hover]:hover_[data-task-card-toolbar],[data-task-card-hover]_:focus-visible]/turn:invisible'

export function HoverToolbar({
  group,
  label,
  className,
  children,
  ...attrs
}: {
  /** The hovered element whose `group/<name>` reveals the menu. */
  group: keyof typeof SHOW
  label: string
  /** Where the menu floats, relative to its positioned container. */
  className: string
  children: ReactNode
} & Record<`data-${string}`, string>) {
  return (
    <div
      role="toolbar"
      aria-label={label}
      className={`pointer-events-none absolute z-[5] hidden items-center gap-px rounded-[7px] border border-(--border-default) bg-(--surface-card) p-px opacity-0 shadow-(--shadow-md) desktop:flex ${SHOW[group]} ${group === 'turn' ? CARD_ACTIVE : ''} ${className}`}
      {...attrs}
    >
      {children}
    </div>
  )
}
