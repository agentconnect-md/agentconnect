import { useCallback, useEffect, useRef, type KeyboardEvent as ReactKeyboardEvent, type RefCallback } from 'react'
import { isImeKey } from './ime'

const ITEMS = 'button, a[href], [role^="menuitem"]'
const DISABLED = ':disabled, [aria-disabled="true"]'
const TYPING = 'input, textarea, select, [contenteditable]'

/** The enabled controls of an open menu a keyboard can land on, in document order. */
export function menuItems(menu: HTMLElement): HTMLElement[] {
  return Array.from(menu.querySelectorAll<HTMLElement>(ITEMS)).filter((item) => !item.matches(DISABLED))
}

/** Moves focus to the menu's checked item, else its first control, unless focus is already inside it or the user is typing in a field. */
export function enterMenu(menu: HTMLElement): void {
  const held = document.activeElement
  if (menu.contains(held) || held?.closest(TYPING)) return
  const items = menuItems(menu)
  ;(items.find((item) => item.getAttribute('aria-checked') === 'true') ?? items[0])?.focus()
}

/** Roves focus on ArrowUp/ArrowDown/Home/End; skips a key a field or an inner handler already owns. Returns whether it moved. */
export function roveMenuFocus(menu: HTMLElement, event: KeyboardEvent): boolean {
  const { key } = event
  if (key !== 'ArrowDown' && key !== 'ArrowUp' && key !== 'Home' && key !== 'End') return false
  if (event.defaultPrevented || isImeKey(event)) return false
  if (event.target instanceof Element && event.target.closest(TYPING)) return false
  // Prevented even with nothing to land on, so an all-disabled menu does not scroll the page shut.
  event.preventDefault()
  const items = menuItems(menu)
  if (items.length === 0) return false
  const at = items.indexOf(document.activeElement as HTMLElement)
  const last = items.length - 1
  const next =
    key === 'Home' ? 0 : key === 'End' ? last : key === 'ArrowDown' ? (at + 1) % items.length : at <= 0 ? last : at - 1
  items[next]!.focus()
  return true
}

/** Ref for a menu rendered only while open: focus enters at its first control, arrows rove, Escape closes, and focus returns to the opener. */
export function useMenuKeys(onClose: () => void): RefCallback<HTMLElement> {
  const close = useRef(onClose)
  useEffect(() => {
    close.current = onClose
  })
  return useCallback((menu: HTMLElement | null) => {
    if (!menu) return
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null
    enterMenu(menu)
    const onEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || isImeKey(event)) return
      // Stopped as well as prevented, so a dialog's Escape layer underneath does not close too.
      event.preventDefault()
      event.stopPropagation()
      close.current()
    }
    const onArrow = (event: KeyboardEvent) => void roveMenuFocus(menu, event)
    document.addEventListener('keydown', onEscape, true)
    document.addEventListener('keydown', onArrow)
    return () => {
      document.removeEventListener('keydown', onEscape, true)
      document.removeEventListener('keydown', onArrow)
      const held = document.activeElement
      if (!held || held === document.body || menu.contains(held)) opener?.focus()
    }
  }, [])
}

/** Makes a `div` that opens a picker a button the keyboard can reach: Enter and Space toggle it. */
export function pickerTrigger(open: boolean, onToggle: () => void) {
  return {
    role: 'button',
    tabIndex: 0,
    'aria-expanded': open,
    onKeyDown: (event: ReactKeyboardEvent<HTMLElement>) => {
      if ((event.key !== 'Enter' && event.key !== ' ') || event.target !== event.currentTarget) return
      event.preventDefault()
      onToggle()
    }
  } as const
}

/** Arrow keys for a search box above a list of `.fopt` rows: Down leaves the box for the rows, Up from the first row returns to it. */
export function roveSearchList(event: ReactKeyboardEvent<HTMLElement>): void {
  if ((event.key !== 'ArrowDown' && event.key !== 'ArrowUp') || isImeKey(event)) return
  const stops = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('input, button.fopt')).filter(
    (stop) => !stop.matches(DISABLED)
  )
  const next = stops[stops.indexOf(document.activeElement as HTMLElement) + (event.key === 'ArrowDown' ? 1 : -1)]
  // Prevented even at either end, so the keys never scroll the dialog behind the list.
  event.preventDefault()
  next?.focus()
}
