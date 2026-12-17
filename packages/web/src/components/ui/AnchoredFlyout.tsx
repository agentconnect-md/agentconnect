'use client'

import * as Popover from '@radix-ui/react-popover'
import { useCallback, useId, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { isImeKey } from '@/lib/ime'
import { enterMenu, roveMenuFocus } from '@/lib/menu-keys'
import { useOverlayRoot } from './Dialog'

export type AnchoredFlyoutStyle = Pick<CSSProperties, 'top' | 'bottom' | 'left' | 'width' | 'maxHeight'>

export interface AnchoredFlyoutControls {
  open: boolean
  menuId: string
  toggle: () => void
  /** Close after choosing an item; pass true to hand focus back to the trigger, as Escape and a click outside do. */
  close: (restoreFocus?: boolean) => void
}

interface AnchoredFlyoutProps {
  trigger: (controls: AnchoredFlyoutControls) => ReactNode
  children: (controls: Pick<AnchoredFlyoutControls, 'close'>) => ReactNode
  ariaLabel: string
  /** `group` is a passive surface whose children own the popup role and the keys, as a listbox does. */
  role?: 'menu' | 'dialog' | 'group'
  width?: number
  /** Grow to the trigger's width when it is wider than `width` — a full-width mobile control. */
  matchTriggerWidth?: boolean
  /** Caps the height below the room the viewport leaves. */
  maxHeight?: number
  align?: 'start' | 'end'
  gap?: number
  viewportMargin?: number
  className?: string
  triggerClassName?: string
}

/** Place a fixed flyout inside the viewport, below its trigger unless above has meaningfully more room. */
export function placeAnchoredFlyout(
  trigger: { left: number; right: number; top: number; bottom: number },
  viewport: { width: number; height: number },
  options: {
    width: number
    matchTriggerWidth?: boolean
    estimatedHeight: number
    maxHeight?: number
    align: 'start' | 'end'
    gap: number
    margin: number
  }
): AnchoredFlyoutStyle {
  const wanted = options.matchTriggerWidth ? Math.max(options.width, trigger.right - trigger.left) : options.width
  const width = Math.min(wanted, Math.max(0, viewport.width - options.margin * 2))
  const maxLeft = Math.max(options.margin, viewport.width - width - options.margin)
  const alignedLeft = options.align === 'end' ? trigger.right - width : trigger.left
  const left = Math.min(Math.max(options.margin, alignedLeft), maxLeft)
  const roomBelow = Math.max(0, viewport.height - trigger.bottom - options.gap - options.margin)
  const roomAbove = Math.max(0, trigger.top - options.gap - options.margin)
  const cap = options.maxHeight ?? Infinity

  if (roomBelow >= options.estimatedHeight || roomBelow >= roomAbove) {
    return { left, top: trigger.bottom + options.gap, width, maxHeight: Math.min(roomBelow, cap) }
  }
  return { left, bottom: viewport.height - trigger.top + options.gap, width, maxHeight: Math.min(roomAbove, cap) }
}

/** A popover anchored to a caller-drawn trigger, on Radix Popover: it owns placement, collisions, layering, Escape, outside dismissal and focus. */
export function AnchoredFlyout({
  trigger,
  children,
  ariaLabel,
  role = 'menu',
  width = 280,
  matchTriggerWidth = false,
  maxHeight,
  align = 'end',
  gap = 5,
  viewportMargin = 8,
  className = '',
  triggerClassName = ''
}: AnchoredFlyoutProps) {
  const anchorRef = useRef<HTMLSpanElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  const menuId = useId()
  const overlayRoot = useOverlayRoot()

  const close = useCallback((restoreFocus = false) => {
    const focusTrigger = () => anchorRef.current?.querySelector<HTMLElement>('button, [href]')?.focus()
    // Focus still inside the closing flyout would be dropped with it, so it goes back to the trigger at once.
    if (menuRef.current?.contains(document.activeElement)) focusTrigger()
    else if (restoreFocus) requestAnimationFrame(focusTrigger)
    setOpen(false)
  }, [])
  const toggle = () => (open ? close(true) : setOpen(true))

  const controls = { open, menuId, toggle, close }
  const available = 'var(--radix-popover-content-available-height)'
  return (
    // Not modal: no focus trap, as before; the backdrop below takes the click that closes it, so nothing under it fires.
    <Popover.Root open={open} modal={false} onOpenChange={(next) => (next ? setOpen(true) : close(true))}>
      <Popover.Anchor asChild>
        <span ref={anchorRef} className={triggerClassName}>
          {trigger(controls)}
        </span>
      </Popover.Anchor>
      <Popover.Portal container={overlayRoot}>
        {/* The portal takes one child; `contents` keeps this wrapper out of the layout. */}
        <div className="contents">
          <span
            data-anchored-flyout-backdrop=""
            aria-hidden="true"
            className="fixed inset-0 z-[1090]"
            onClick={() => close(true)}
          />
          <Popover.Content
            ref={menuRef}
            data-anchored-flyout=""
            id={menuId}
            role={role}
            aria-label={ariaLabel}
            side="bottom"
            align={align}
            sideOffset={gap}
            collisionPadding={viewportMargin}
            className={`z-[1100] overflow-y-auto rounded-lg border border-(--border-default) bg-(--surface-card) p-[5px] shadow-(--shadow-lg) outline-none ${className}`}
            style={{
              width: matchTriggerWidth ? `max(${width}px, var(--radix-popover-trigger-width))` : width,
              maxWidth: `calc(100vw - ${viewportMargin * 2}px)`,
              maxHeight: maxHeight === undefined ? available : `min(${maxHeight}px, ${available})`
            }}
            // A menu enters at its checked or first item; a dialog at its first control; a group's own list has already focused itself.
            onOpenAutoFocus={(event) => {
              if (role === 'dialog') return
              event.preventDefault()
              if (role === 'menu' && menuRef.current) enterMenu(menuRef.current)
            }}
            hideWhenDetached
            // The trigger itself toggles the flyout, so a press on it is not a press outside.
            onInteractOutside={(event) => {
              if (anchorRef.current?.contains(event.target as Node)) event.preventDefault()
            }}
            // Only Escape and a press outside close it, as before; focus that moves on, as to another flyout, leaves it open.
            onFocusOutside={(event) => event.preventDefault()}
            // Stopped as well as handled: a key from a passive listener cannot be prevented, and the dialog under it must not see it.
            onEscapeKeyDown={(event) => {
              if (isImeKey(event)) return event.preventDefault()
              event.stopPropagation()
            }}
            // `close` has already put focus where it belongs.
            onCloseAutoFocus={(event) => event.preventDefault()}
            onKeyDown={(event) => {
              if (role === 'menu' && menuRef.current) roveMenuFocus(menuRef.current, event.nativeEvent)
            }}
          >
            {children({ close })}
          </Popover.Content>
        </div>
      </Popover.Portal>
    </Popover.Root>
  )
}
