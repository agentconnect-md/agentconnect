'use client'

import * as Primitive from '@radix-ui/react-dropdown-menu'
import {
  useEffect,
  useRef,
  useState,
  type ComponentProps,
  type KeyboardEvent,
  type ReactElement,
  type ReactNode
} from 'react'
import { isImeKey } from '@/lib/ime'
import { useOverlayRoot } from './Dialog'

type ContentProps = ComponentProps<typeof Primitive.Content>

/** A menu behind a trigger button: Radix owns the keys, Escape, outside dismissal, focus return and placement. */
export function DropdownMenu({
  trigger,
  children,
  open,
  onOpenChange,
  ariaLabel,
  className = 'dmenu',
  align = 'end',
  side = 'bottom',
  sideOffset = 4,
  onCloseAutoFocus,
  onEscapeKeyDown,
  onKeyDown
}: {
  /** One element that takes a ref, usually a `<button>`; Radix adds `aria-haspopup`, `aria-expanded` and `aria-controls`. */
  trigger: ReactElement
  children: ReactNode
  open?: boolean
  onOpenChange?: (open: boolean) => void
  ariaLabel?: string
  className?: string
  align?: ContentProps['align']
  side?: ContentProps['side']
  sideOffset?: number
  onCloseAutoFocus?: ContentProps['onCloseAutoFocus']
  /** Call `event.preventDefault()` to keep the menu open, as a search box with a query does to clear it first. */
  onEscapeKeyDown?: ContentProps['onEscapeKeyDown']
  onKeyDown?: ContentProps['onKeyDown']
}) {
  const container = useOverlayRoot()
  const [inner, setInner] = useState(false)
  const isOpen = open ?? inner
  const setOpen = (next: boolean) => {
    if (open === undefined) setInner(next)
    onOpenChange?.(next)
  }
  // Radix opens on a mouse pointerdown; a touch, a pen, a script or a screen reader only sends a click.
  const pointer = useRef<string | null>(null)
  return (
    // Not modal: a modal menu closes on the touch's pointerdown and lets that touch's click land on what was under it.
    <Primitive.Root open={isOpen} onOpenChange={setOpen} modal={false}>
      <Primitive.Trigger
        asChild
        onPointerDown={(event) => {
          pointer.current = event.pointerType
          // A touch that starts a scroll over the trigger must not open the menu.
          if (event.pointerType !== 'mouse') event.preventDefault()
        }}
        onClick={() => {
          if (pointer.current !== 'mouse') setOpen(!isOpen)
          pointer.current = null
        }}
      >
        {trigger}
      </Primitive.Trigger>
      <Primitive.Portal container={container}>
        {/* The portal takes one child; `contents` keeps this wrapper out of the layout. */}
        <div className="contents">
          <MenuBackdrop onClose={() => setOpen(false)} />
          <Primitive.Content
            aria-label={ariaLabel}
            // Radix names the menu by its trigger; a name of its own replaces that rather than losing to it.
            {...(ariaLabel ? { 'aria-labelledby': undefined } : {})}
            // `static` undoes `.dmenu`'s own absolute placement; Radix's wrapper places the menu.
            className={`${className} static !z-[1100]`}
            align={align}
            side={side}
            sideOffset={sideOffset}
            collisionPadding={8}
            onCloseAutoFocus={(event) => {
              onCloseAutoFocus?.(event)
              // An item that opened a dialog has handed focus on; only a menu that left it on `body` takes it back.
              const held = document.activeElement
              if (held && held !== document.body) event.preventDefault()
            }}
            onEscapeKeyDown={(event) => {
              // An IME uses Escape to cancel a composition, not to close the menu.
              if (isImeKey(event)) return event.preventDefault()
              onEscapeKeyDown?.(event)
            }}
            onKeyDown={onKeyDown}
            // A press on the backdrop closes the menu from its click: closing on the pointerdown would drop the backdrop first.
            onPointerDownOutside={(event) => {
              if ((event.target as Element | null)?.closest?.('[data-menu-backdrop]')) event.preventDefault()
            }}
            // React carries a portal's clicks to the trigger's ancestors, such as a clickable card; a menu keeps its own.
            onClick={(event) => event.stopPropagation()}
          >
            {children}
          </Primitive.Content>
        </div>
      </Primitive.Portal>
    </Primitive.Root>
  )
}

/** Takes the press that closes a menu, so nothing under it fires, as a touch's click otherwise would. */
function MenuBackdrop({ onClose }: { onClose: () => void }) {
  return (
    <span
      data-menu-backdrop=""
      aria-hidden="true"
      className="pointer-events-auto fixed inset-0 z-[1090]"
      onClick={(event) => {
        event.stopPropagation()
        onClose()
      }}
    />
  )
}

// Radix focuses the row under the pointer, so a row shows its highlight as the hover background, not a focus ring.
const HIGHLIGHT = 'outline-none data-[highlighted]:bg-(--surface-hover)'

type ItemProps = Omit<ComponentProps<'button'>, 'onSelect'> & {
  /** Runs on click, Enter or Space; the menu then closes unless the handler calls `event.preventDefault()`. */
  onSelect?: (event: Event) => void
}

/** A `.dmi` row; pass `danger` for a destructive action, or `asChild` with a link as the only child. */
export function MenuItem({
  onSelect,
  disabled,
  className,
  danger,
  asChild,
  ...props
}: ItemProps & { danger?: boolean; asChild?: boolean }) {
  if (asChild) {
    return (
      <Primitive.Item asChild onSelect={onSelect} disabled={disabled} className={HIGHLIGHT}>
        {props.children}
      </Primitive.Item>
    )
  }
  return (
    <Primitive.Item asChild onSelect={onSelect} disabled={disabled}>
      <button
        type="button"
        {...props}
        disabled={disabled}
        className={`${className ?? `dmi${danger ? ' danger' : ''}`} ${
          danger ? 'outline-none data-[highlighted]:bg-(--status-error-soft)' : HIGHLIGHT
        }`}
      />
    </Primitive.Item>
  )
}

export function MenuRadioGroup(props: ComponentProps<typeof Primitive.RadioGroup>) {
  return <Primitive.RadioGroup {...props} />
}

/** A `menuitemradio` row; the caller draws its own check mark from `aria-checked`. */
export function MenuRadioItem({ value, onSelect, disabled, className, ...props }: ItemProps & { value: string }) {
  return (
    <Primitive.RadioItem asChild value={value} onSelect={onSelect} disabled={disabled}>
      <button type="button" {...props} disabled={disabled} className={`${className ?? 'dmi'} ${HIGHLIGHT}`} />
    </Primitive.RadioItem>
  )
}

export function MenuSeparator({ className = 'dmsep' }: { className?: string }) {
  return <Primitive.Separator className={className} />
}

export function MenuLabel(props: ComponentProps<typeof Primitive.Label>) {
  return <Primitive.Label {...props} />
}

/** A row that opens a nested menu beside it, on hover, ArrowRight or Enter. */
export function MenuSub({
  label,
  children,
  disabled,
  className = 'dmi',
  contentClassName = 'dmenu',
  ariaLabel
}: {
  label: ReactNode
  children: ReactNode
  disabled?: boolean
  className?: string
  contentClassName?: string
  ariaLabel?: string
}) {
  const container = useOverlayRoot()
  return (
    <Primitive.Sub>
      <Primitive.SubTrigger asChild disabled={disabled}>
        <button type="button" disabled={disabled} className={`${className} ${HIGHLIGHT}`}>
          {label}
        </button>
      </Primitive.SubTrigger>
      <Primitive.Portal container={container}>
        <Primitive.SubContent
          aria-label={ariaLabel}
          {...(ariaLabel ? { 'aria-labelledby': undefined } : {})}
          className={`${contentClassName} static !z-[1100]`}
          sideOffset={4}
          collisionPadding={8}
          onClick={(event) => event.stopPropagation()}
        >
          {children}
        </Primitive.SubContent>
      </Primitive.Portal>
    </Primitive.Sub>
  )
}

/** A filter box at the top of a menu: it takes focus on open, keeps typed keys from the menu's typeahead, and ArrowDown or ArrowUp steps into the list. */
export function MenuSearch({ onKeyDown, ...props }: ComponentProps<'input'>) {
  const ref = useRef<HTMLInputElement>(null)
  // Radix focuses the menu itself once it mounts; the box takes focus on the next frame.
  useEffect(() => {
    const frame = requestAnimationFrame(() => ref.current?.focus())
    return () => cancelAnimationFrame(frame)
  }, [])
  return (
    <input
      ref={ref}
      {...props}
      onKeyDown={(event: KeyboardEvent<HTMLInputElement>) => {
        onKeyDown?.(event)
        if (event.defaultPrevented) return
        // An IME owns every key while composing, the arrows included: keep them from the menu and leave their default.
        if (isImeKey(event)) return event.stopPropagation()
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          event.preventDefault()
          const items = Array.from(
            event.currentTarget.closest('[role="menu"]')?.querySelectorAll<HTMLElement>('[role^="menuitem"]') ?? []
          ).filter((item) => !item.hasAttribute('data-disabled'))
          ;(event.key === 'ArrowDown' ? items[0] : items.at(-1))?.focus()
          return
        }
        if (event.key !== 'Escape' && event.key !== 'Tab') event.stopPropagation()
      }}
    />
  )
}
