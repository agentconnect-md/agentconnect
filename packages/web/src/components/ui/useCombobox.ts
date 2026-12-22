'use client'

import { useEffect, useId, useState, type KeyboardEvent, type MouseEvent } from 'react'
import { isImeKey } from '@/lib/ime'

/** A text field with a suggestion list: focus stays in the field and `aria-activedescendant` names the highlighted row. The caller keeps the query, filters and draws. */
export function useCombobox<O>({
  options,
  keyOf,
  onPick,
  disabled = false,
  keepOpenEmpty = false
}: {
  /** What the list offers now, already filtered by the caller. */
  options: readonly O[]
  /** A stable key per option, for its element id. */
  keyOf: (option: O) => string
  /** The list has closed by the time this runs; the caller clears its query. */
  onPick: (option: O) => void
  /** Keeps the list shut, such as while a pick is being saved. */
  disabled?: boolean
  /** The caller draws a "no matches" row, so the list stays open with nothing to offer. */
  keepOpenEmpty?: boolean
}) {
  const listId = useId()
  const [wanted, setWanted] = useState(false)
  const [activeIndex, setActiveIndex] = useState(0)
  const open = wanted && !disabled && (options.length > 0 || keepOpenEmpty)
  const active = open ? options[Math.min(activeIndex, options.length - 1)] : undefined
  const optionId = (option: O) => `${listId}-${keyOf(option).replace(/[^A-Za-z0-9_-]/g, '_')}`
  const activeId = active === undefined ? undefined : optionId(active)

  useEffect(() => {
    if (activeId) document.getElementById(activeId)?.scrollIntoView?.({ block: 'nearest' })
  }, [activeId])

  const show = () => setWanted(true)
  const pick = (option: O) => {
    setWanted(false)
    setActiveIndex(0)
    onPick(option)
  }
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (isImeKey(event)) return
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      // Prevented even with nothing to move to, so the caret stays put.
      event.preventDefault()
      if (!open) {
        setWanted(true)
        setActiveIndex(0)
      } else if (options.length > 0) {
        const at = Math.min(activeIndex, options.length - 1)
        setActiveIndex((at + (event.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length)
      }
    } else if (event.key === 'Enter' && active !== undefined) {
      event.preventDefault()
      pick(active)
    } else if (event.key === 'Escape' && open) {
      // Prevented, which is how a layer around the field knows the key is taken.
      event.preventDefault()
      setWanted(false)
    }
  }

  return {
    open,
    active,
    /** Call from the field's `onChange`: a new query reopens the list on its first row. */
    queryChanged: () => {
      setWanted(true)
      setActiveIndex(0)
    },
    inputProps: {
      role: 'combobox' as const,
      'aria-autocomplete': 'list' as const,
      'aria-expanded': open,
      'aria-controls': open ? listId : undefined,
      'aria-activedescendant': activeId,
      autoComplete: 'off',
      onFocus: show,
      onClick: show,
      onBlur: () => setWanted(false),
      onKeyDown
    },
    listProps: { id: listId, role: 'listbox' as const },
    optionProps: (option: O) => ({
      id: optionId(option),
      role: 'option' as const,
      'aria-selected': option === active,
      // Keeps focus in the field, so the pick lands before blur closes the list.
      onMouseDown: (event: MouseEvent) => event.preventDefault(),
      onMouseEnter: () => setActiveIndex(options.indexOf(option)),
      onClick: () => pick(option)
    })
  }
}
