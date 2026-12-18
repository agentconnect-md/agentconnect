'use client'

import * as Popover from '@radix-ui/react-popover'
import { useCallback, useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { useOverlayRoot } from './Dialog'

// The pointer crosses the gap between trigger and panel within this time.
const GRACE_MS = 120

const TABBABLE = 'a[href], button, input, select, textarea, [tabindex]'

/** The controls Tab stops on inside `root`, in document order. */
function tabbables(root: ParentNode): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(TABBABLE)).filter(
    // `checkVisibility` skips the hidden half of a responsive pair; where it is missing, everything counts.
    (el) => el.tabIndex >= 0 && !el.matches(':disabled') && (el.checkVisibility?.() ?? true)
  )
}

/** A page header's hover-or-tap popover state: hover or focus shows it, a tap pins it, Escape dismisses it until both leave. */
export function useHeaderPopover() {
  const [state, setState] = useState({ hovered: false, focused: false, tapped: false, dismissed: false })
  const open = (state.hovered || state.focused || state.tapped) && !state.dismissed
  const setPresence = useCallback(
    (key: 'hovered' | 'focused', value: boolean) =>
      setState((current) => {
        const next = { ...current, [key]: value }
        return { ...next, dismissed: next.hovered || next.focused || next.tapped ? current.dismissed : false }
      }),
    []
  )
  const toggleTap = useCallback(
    () => setState((current) => ({ ...current, tapped: !current.tapped, dismissed: current.tapped })),
    []
  )
  // Stable, so session-switch reset effects can depend on it.
  const reset = useCallback(() => setState({ hovered: false, focused: false, tapped: false, dismissed: false }), [])
  const dismiss = useCallback(() => setState((current) => ({ ...current, tapped: false, dismissed: true })), [])
  return { open, pinned: state.tapped, setPresence, toggleTap, reset, dismiss }
}

export type HeaderPopoverState = ReturnType<typeof useHeaderPopover>

/** Spread onto the trigger `<button>`. */
export interface HeaderPopoverTriggerProps {
  'aria-haspopup': 'dialog'
  'aria-expanded': boolean
  'aria-controls': string | undefined
  onClick: () => void
  onKeyDown: (event: KeyboardEvent<HTMLElement>) => void
}

/** The panel of a `useHeaderPopover`: Radix places it, keeps it in the viewport, and closes it on Escape or a press outside. */
export function HeaderPopover({
  state,
  trigger,
  ariaLabel,
  openOnFocus = true,
  onEnter,
  className = '',
  panelClassName = '',
  panelData,
  children
}: {
  state: HeaderPopoverState
  trigger: (props: HeaderPopoverTriggerProps) => ReactNode
  ariaLabel: string
  /** Keyboard focus shows it too; off where a tap or click is the only way in. */
  openOnFocus?: boolean
  /** Runs as the pointer or focus arrives, so a sibling header popover can close first. */
  onEnter?: () => void
  className?: string
  panelClassName?: string
  /** `data-*` attributes for the panel, which tests and styles find it by. */
  panelData?: { [key: `data-${string}`]: string }
  children: ReactNode
}) {
  const id = useId()
  const wrap = useRef<HTMLDivElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const leave = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const overlayRoot = useOverlayRoot()
  // A touch or a pen pinned it: Radix closes on the click outside without taking it from what is under the tap.
  const [touch, setTouch] = useState(false)
  // The press behind the next click on the trigger; a keyboard's click has none.
  const pointer = useRef<string | null>(null)
  useEffect(() => () => clearTimeout(leave.current), [])
  const within = (node: EventTarget | null) =>
    node instanceof Node && (!!wrap.current?.contains(node) || !!panel.current?.contains(node))
  const { setPresence } = state
  const triggerElement = () => wrap.current?.querySelector<HTMLElement>('[aria-haspopup="dialog"]') ?? null
  // The portal takes the panel out of the page's tab order, so Tab is walked by hand: trigger, panel, then what follows the trigger.
  const tabIntoPanel = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key !== 'Tab' || event.shiftKey || !state.open || !panel.current) return
    const first = tabbables(panel.current)[0]
    if (!first) return
    event.preventDefault()
    first.focus()
  }
  const tabWithinPanel = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key !== 'Tab' || !panel.current) return
    const inside = tabbables(panel.current)
    const at = inside.indexOf(document.activeElement as HTMLElement)
    if (event.shiftKey && at === 0) {
      event.preventDefault()
      triggerElement()?.focus()
    } else if (!event.shiftKey && at === inside.length - 1) {
      event.preventDefault()
      const page = tabbables(document).filter((el) => !panel.current?.contains(el))
      const from = triggerElement()
      const next = from ? page.find((el) => from.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING) : null
      ;(next ?? from)?.focus()
    }
  }

  return (
    // Hover is mouse only: a tap's emulated enter would otherwise hold the panel open past a second tap.
    <div
      ref={wrap}
      className={`flex flex-none items-center ${className}`}
      // React carries the portaled panel's and backdrop's events here too; only those on the trigger say how it was pinned.
      onPointerDownCapture={(event) => {
        if (wrap.current?.contains(event.target as Node)) pointer.current = event.pointerType
      }}
      onClickCapture={(event) => {
        if (!wrap.current?.contains(event.target as Node)) return
        setTouch(pointer.current !== null && pointer.current !== 'mouse')
        pointer.current = null
      }}
      onPointerEnter={(event) => {
        if (event.pointerType !== 'mouse') return
        clearTimeout(leave.current)
        onEnter?.()
        setPresence('hovered', true)
      }}
      onPointerLeave={(event) => {
        if (event.pointerType !== 'mouse') return
        leave.current = setTimeout(() => setPresence('hovered', false), GRACE_MS)
      }}
      {...(openOnFocus
        ? {
            onFocus: () => {
              onEnter?.()
              setPresence('focused', true)
            },
            // Focus moving between the trigger and the portaled panel keeps it.
            onBlur: (event: { relatedTarget: EventTarget | null }) => {
              if (!within(event.relatedTarget)) setPresence('focused', false)
            }
          }
        : {})}
    >
      <Popover.Root open={state.open} onOpenChange={(next) => !next && state.dismiss()} modal={false}>
        <Popover.Anchor asChild>
          {trigger({
            'aria-haspopup': 'dialog',
            'aria-expanded': state.open,
            'aria-controls': state.open ? id : undefined,
            onClick: state.toggleTap,
            onKeyDown: tabIntoPanel
          })}
        </Popover.Anchor>
        <Popover.Portal container={overlayRoot}>
          {/* The portal takes one child; `contents` keeps this wrapper out of the layout. */}
          <div className="contents">
            {state.pinned && touch ? <PanelBackdrop onClose={state.reset} /> : null}
            <Popover.Content
              ref={panel}
              {...panelData}
              id={id}
              role="dialog"
              aria-label={ariaLabel}
              side="bottom"
              align="end"
              sideOffset={5}
              collisionPadding={16}
              hideWhenDetached
              // A hover or a glance never takes focus, and gives none back.
              onOpenAutoFocus={(event) => event.preventDefault()}
              onCloseAutoFocus={(event) => event.preventDefault()}
              // Escape closes this panel alone, not the dialog or page under it.
              onEscapeKeyDown={(event) => event.stopPropagation()}
              // A press outside clears every reason it was open, so the next hover shows it again.
              onPointerDownOutside={(event) => {
                event.preventDefault()
                if (!within(event.target)) state.reset()
              }}
              // Focus leaving is the blur handler's to judge.
              onFocusOutside={(event) => event.preventDefault()}
              onKeyDown={tabWithinPanel}
              className={`z-50 max-h-[min(340px,60vh)] max-w-[calc(100vw-32px)] overflow-auto rounded-[9px] border border-(--border-default) bg-(--surface-card) shadow-(--shadow-lg) outline-none max-desktop:w-[calc(100vw-32px)] ${panelClassName}`}
            >
              {children}
            </Popover.Content>
          </div>
        </Popover.Portal>
      </Popover.Root>
    </div>
  )
}

/** Takes the tap that closes a pinned panel, so nothing under it fires; one layer under the panel's `z-50`. */
function PanelBackdrop({ onClose }: { onClose: () => void }) {
  return (
    <span
      data-header-popover-backdrop=""
      aria-hidden="true"
      className="pointer-events-auto fixed inset-0 z-[49]"
      onClick={(event) => {
        event.stopPropagation()
        onClose()
      }}
    />
  )
}
