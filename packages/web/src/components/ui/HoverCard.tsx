'use client'

import * as Popover from '@radix-ui/react-popover'
import { Fragment, useCallback, useEffect, useId, useRef, useState, type ReactNode, type RefObject } from 'react'
import { useOverlayRoot } from './Dialog'

const DWELL_MS = 250
// An interactive card waits this long after the pointer leaves, so it can cross the gap onto the card.
const GRACE_MS = 150

// Details for a trigger whose label can truncate: spread `triggerProps`, `hide()` on open, render `card(content)`; Radix places it.
export function useHoverCard({
  width = 250,
  interactive = false,
  focus = false,
  side = 'bottom'
}: { width?: number; interactive?: boolean; focus?: boolean; side?: 'top' | 'bottom' } = {}) {
  const id = useId()
  const anchor = useRef<HTMLElement | null>(null)
  const [open, setOpen] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const overlayRoot = useOverlayRoot()
  const hide = useCallback(() => {
    clearTimeout(timer.current)
    setOpen(false)
  }, [])
  const show = (target: HTMLElement) => {
    anchor.current = target
    clearTimeout(timer.current)
    timer.current = setTimeout(() => setOpen(true), DWELL_MS)
  }
  const leave = () => {
    if (!interactive) return hide()
    clearTimeout(timer.current)
    timer.current = setTimeout(() => setOpen(false), GRACE_MS)
  }
  useEffect(() => () => clearTimeout(timer.current), [])
  return {
    hide,
    open,
    triggerProps: {
      onMouseEnter: (event: { currentTarget: HTMLElement }) => show(event.currentTarget),
      onMouseLeave: leave,
      // Keyboard focus opens the card too where the caller asks for it, and so does a press on a button that already has focus.
      ...(focus
        ? {
            onFocus: (event: { currentTarget: HTMLElement }) => show(event.currentTarget),
            onClick: (event: { currentTarget: HTMLElement }) => show(event.currentTarget),
            onBlur: hide
          }
        : {}),
      'aria-describedby': open ? id : undefined
    },
    card: (content: ReactNode) => (
      <Popover.Root open={open} onOpenChange={(next) => !next && hide()} modal={false}>
        <Popover.Anchor virtualRef={anchor as RefObject<HTMLElement>} />
        <Popover.Portal container={overlayRoot}>
          <Popover.Content
            id={id}
            role="tooltip"
            side={side}
            align="start"
            sideOffset={6}
            collisionPadding={8}
            hideWhenDetached
            // Capped to the room Radix measured; an interactive card scrolls so its links stay reachable.
            style={{
              width,
              maxWidth: 'calc(100vw - 16px)',
              maxHeight: 'var(--radix-popover-content-available-height)'
            }}
            // A hint never takes focus, and gives none back.
            onOpenAutoFocus={(event) => event.preventDefault()}
            onCloseAutoFocus={(event) => event.preventDefault()}
            // Escape closes the card alone, not the dialog it sits in.
            onEscapeKeyDown={(event) => event.stopPropagation()}
            // A focus hint's trigger is not outside it: pressing or focusing the button keeps the card up.
            onInteractOutside={(event) => {
              if (focus && anchor.current?.contains(event.target as Node)) event.preventDefault()
            }}
            {...(interactive ? { onMouseEnter: () => clearTimeout(timer.current), onMouseLeave: leave } : {})}
            className={`${interactive ? 'overflow-y-auto' : 'pointer-events-none overflow-hidden'} z-[1100] block rounded-md border border-(--border-default) bg-(--surface-card) px-[11px] py-[9px] text-left shadow-(--shadow-lg) outline-none`}
          >
            {content}
          </Popover.Content>
        </Popover.Portal>
      </Popover.Root>
    )
  }
}

/** The card's label/value grid; values are monospace and truncate to one line. */
export function HoverCardRows({ rows }: { rows: readonly (readonly [string, ReactNode])[] }) {
  return (
    <span className="grid grid-cols-[72px_minmax(0,1fr)] gap-x-2 gap-y-[5px] font-sans text-[11.5px] leading-normal">
      {rows.map(([label, value]) => (
        <Fragment key={label}>
          <span className="text-(--text-tertiary)">{label}</span>
          <span className="truncate font-mono text-(--text-primary)">{value || '—'}</span>
        </Fragment>
      ))}
    </span>
  )
}
