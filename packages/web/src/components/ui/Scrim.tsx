'use client'

import { useCallback, useEffect, useRef, useState, type MouseEventHandler, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { DismissableLayer } from '@radix-ui/react-dismissable-layer'

// The Escape one of our layers took as Radix's topmost layer, settled once it has bubbled past the controls inside.
let pending: { event: KeyboardEvent; dismiss: () => void } | null = null
let mounted = 0

function settle(event: KeyboardEvent) {
  if (pending?.event !== event) return
  const { dismiss } = pending
  pending = null
  // A control inside claims Escape by preventing it: a suggestion list, an inline edit.
  if (event.defaultPrevented) return
  event.preventDefault()
  dismiss()
}

/** A Radix layer's `onEscapeKeyDown` that calls `onEscape` once no control inside claimed the key, or swallows it without one (busy). */
function useEscapeLayer(onEscape: (() => void) | undefined) {
  const handler = useRef(onEscape)
  useEffect(() => {
    handler.current = onEscape
  })
  useEffect(() => {
    if (mounted++ === 0) window.addEventListener('keydown', settle)
    return () => {
      if (--mounted === 0) window.removeEventListener('keydown', settle)
    }
  }, [])
  // Radix calls this on the way down, and only for the topmost layer; left unprevented, Radix itself does nothing more.
  return useCallback((event: KeyboardEvent) => {
    pending = { event, dismiss: () => handler.current?.() }
  }, [])
}

/** Joins Radix's layer stack for an overlay that renders its own backdrop: Escape calls `onEscape` while it is on top. */
export function EscapeLayer({ onEscape }: { onEscape: (() => void) | undefined }) {
  const onEscapeKeyDown = useEscapeLayer(onEscape)
  // A layer needs a node; one in `body` stays out of the overlay's own `:last-child` and `space-y` selectors.
  const [body, setBody] = useState<HTMLElement | null>(null)
  useEffect(() => setBody(document.body), [])
  return body
    ? createPortal(
        <DismissableLayer asChild onEscapeKeyDown={onEscapeKeyDown}>
          <span hidden />
        </DismissableLayer>,
        body
      )
    : null
}

/** The `.scrim` backdrop `Dialog` is built on: Escape closes it, a drag out does not. A call site uses `Dialog`; only a lightbox takes this directly. */
export function Scrim({
  onEscape,
  onClick,
  className,
  children
}: {
  onEscape: (() => void) | undefined
  onClick?: MouseEventHandler<HTMLDivElement>
  className?: string
  children: ReactNode
}) {
  const onEscapeKeyDown = useEscapeLayer(onEscape)
  const pressedInside = useRef(false)
  return (
    <DismissableLayer asChild onEscapeKeyDown={onEscapeKeyDown}>
      <div
        className={className ? `scrim ${className}` : 'scrim'}
        onMouseDown={(event) => {
          pressedInside.current = event.target !== event.currentTarget
        }}
        onClick={(event) => {
          const dragged = pressedInside.current
          pressedInside.current = false
          if (!dragged) onClick?.(event)
        }}
      >
        {children}
      </div>
    </DismissableLayer>
  )
}
