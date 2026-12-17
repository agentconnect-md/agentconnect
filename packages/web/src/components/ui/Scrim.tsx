'use client'

import { useEffect, useRef, type MouseEventHandler, type ReactNode } from 'react'
import { isImeKey } from '@/lib/ime'

type Layer = { dismiss: () => void }

// Open dialog layers, bottom to top; Escape dismisses only the topmost one.
const layers: Layer[] = []

function onKeyDown(event: KeyboardEvent) {
  // An open menu inside the dialog claims Escape by preventing it; an IME uses it to cancel composition.
  if (event.key !== 'Escape' || event.defaultPrevented || isImeKey(event)) return
  const top = layers.at(-1)
  if (!top) return
  event.preventDefault()
  top.dismiss()
}

/** Stacks a dialog layer while mounted; Escape calls `onEscape` when this layer is on top, or is swallowed without it (busy). */
export function useEscapeLayer(onEscape: (() => void) | undefined) {
  const handler = useRef(onEscape)
  useEffect(() => {
    handler.current = onEscape
  })
  useEffect(() => {
    const layer: Layer = { dismiss: () => handler.current?.() }
    layers.push(layer)
    if (layers.length === 1) window.addEventListener('keydown', onKeyDown)
    return () => {
      layers.splice(layers.indexOf(layer), 1)
      if (layers.length === 0) window.removeEventListener('keydown', onKeyDown)
    }
  }, [])
}

/** `useEscapeLayer` for an overlay that renders its own backdrop. */
export function EscapeLayer({ onEscape }: { onEscape: (() => void) | undefined }) {
  useEscapeLayer(onEscape)
  return null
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
  useEscapeLayer(onEscape)
  const pressedInside = useRef(false)
  return (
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
  )
}
