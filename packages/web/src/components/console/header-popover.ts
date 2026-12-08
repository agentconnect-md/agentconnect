'use client'

// A page header's hover-or-tap popover (the session and artifact pages' Details): hover or focus shows it, a tap pins it.
import { useCallback, useEffect, useRef, useState } from 'react'

export function useHeaderPopover() {
  const ref = useRef<HTMLDivElement>(null)
  const [state, setState] = useState({ hovered: false, focused: false, tapped: false, dismissed: false })
  const open = (state.hovered || state.focused || state.tapped) && !state.dismissed
  const setPresence = (key: 'hovered' | 'focused', value: boolean) =>
    setState((current) => {
      const next = { ...current, [key]: value }
      return { ...next, dismissed: next.hovered || next.focused || next.tapped ? current.dismissed : false }
    })
  const toggleTap = () => setState((current) => ({ ...current, tapped: !current.tapped, dismissed: current.tapped }))
  // Stable (setState identity), so session-switch reset effects can depend on it.
  const reset = useCallback(() => setState({ hovered: false, focused: false, tapped: false, dismissed: false }), [])
  // Escape and an outside press dismiss even when a touch did not move focus.
  useEffect(() => {
    if (!open) return
    const dismiss = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      setState((current) => ({ ...current, tapped: false, dismissed: true }))
    }
    const outside = (event: PointerEvent) => {
      if (!ref.current?.contains(event.target as Node)) reset()
    }
    document.addEventListener('keydown', dismiss, true)
    document.addEventListener('pointerdown', outside)
    return () => {
      document.removeEventListener('keydown', dismiss, true)
      document.removeEventListener('pointerdown', outside)
    }
  }, [open, reset])
  return { ref, open, setPresence, toggleTap, reset }
}
