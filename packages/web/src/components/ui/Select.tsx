'use client'

import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { isImeKey } from '@/lib/ime'
import { AnchoredFlyout } from './AnchoredFlyout'

export interface SelectOption<T extends string = string> {
  value: T
  /** The text the search box matches. */
  label: string
  title?: string
  /** Shown but not choosable. */
  disabled?: boolean
  /** Neighbouring options of one group sit under one `groupHeader`. */
  group?: string
}

/** Spread onto the caller's own trigger `<button>`. */
export interface SelectTriggerProps {
  type: 'button'
  disabled: boolean
  'aria-haspopup': 'listbox'
  'aria-expanded': boolean
  'aria-controls': string | undefined
  onClick: () => void
  onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => void
}

interface ListProps<T extends string, O extends SelectOption<T>> {
  ariaLabel: string
  value: string
  options: readonly O[]
  /** The row's content; the row itself, its highlight and its keys belong to `Select`. */
  renderOption: (option: O, selected: boolean) => ReactNode
  /** Drawn above a group's first visible option; `first` is true when nothing sits above it. */
  groupHeader?: (group: string, first: boolean) => ReactNode
  /** Extra classes for a row, fixed or chosen per option. */
  optionClassName?: string | ((option: O, selected: boolean) => string)
  searchable?: boolean
  searchPlaceholder?: string
  /** Shown when the search leaves no option. */
  emptyText?: string
}

/** A single-choice dropdown: the caller draws the trigger and each row, this owns the list, its keys, the optional search box and where it opens. */
export function Select<T extends string, O extends SelectOption<T> = SelectOption<T>>({
  onChange,
  trigger,
  disabled = false,
  width = 240,
  align = 'start',
  matchTriggerWidth = false,
  triggerClassName,
  menuClassName,
  ...list
}: ListProps<T, O> & {
  onChange: (value: T) => void
  trigger: (props: SelectTriggerProps, open: boolean) => ReactNode
  disabled?: boolean
  width?: number
  align?: 'start' | 'end'
  /** Grow to the trigger's width when it is wider than `width`. */
  matchTriggerWidth?: boolean
  triggerClassName?: string
  menuClassName?: string
}) {
  const listId = useId()
  return (
    <AnchoredFlyout
      ariaLabel={list.ariaLabel}
      role="group"
      align={align}
      width={width}
      matchTriggerWidth={matchTriggerWidth}
      maxHeight={340}
      estimatedHeight={Math.min(340, 12 + list.options.length * 36 + (list.searchable ? 36 : 0))}
      triggerClassName={triggerClassName}
      className={menuClassName}
      trigger={({ open, toggle }) =>
        trigger(
          {
            type: 'button',
            disabled,
            'aria-haspopup': 'listbox',
            'aria-expanded': open,
            'aria-controls': open ? listId : undefined,
            onClick: toggle,
            onKeyDown: (event) => {
              if (open || (event.key !== 'ArrowDown' && event.key !== 'ArrowUp')) return
              event.preventDefault()
              toggle()
            }
          },
          open
        )
      }
    >
      {({ close }) => (
        <SelectList<T, O>
          {...list}
          listId={listId}
          onPick={(next) => {
            close(true)
            onChange(next)
          }}
          onDismiss={() => close(true)}
        />
      )}
    </AnchoredFlyout>
  )
}

function SelectList<T extends string, O extends SelectOption<T>>({
  listId,
  ariaLabel,
  value,
  options,
  renderOption,
  groupHeader,
  optionClassName = '',
  searchable = false,
  searchPlaceholder,
  emptyText,
  onPick,
  onDismiss
}: ListProps<T, O> & { listId: string; onPick: (value: T) => void; onDismiss: () => void }) {
  const [query, setQuery] = useState('')
  const [wanted, setWanted] = useState<string>(value)
  const focusRef = useRef<HTMLInputElement & HTMLDivElement>(null)
  const q = query.trim().toLowerCase()
  const shown = q ? options.filter((option) => option.label.toLowerCase().includes(q)) : options
  const pickable = shown.filter((option) => !option.disabled)
  // The highlight follows the arrows and the pointer, and falls to the first choice when a search hides it.
  const active = pickable.find((option) => option.value === wanted) ?? pickable[0]
  const activeId = active ? `${listId}-${shown.indexOf(active)}` : undefined

  useEffect(() => focusRef.current?.focus(), [])
  useEffect(() => {
    if (activeId) document.getElementById(activeId)?.scrollIntoView?.({ block: 'nearest' })
  }, [activeId])

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (isImeKey(event)) return
    const { key } = event
    if (key === 'Tab') {
      // Portaled, so a natural Tab would leave from the end of the page; stopped so a dialog's focus loop does not move it again.
      event.preventDefault()
      event.stopPropagation()
      onDismiss()
      return
    }
    if (key === 'Enter' || (key === ' ' && !searchable)) {
      event.preventDefault()
      if (active) onPick(active.value)
      return
    }
    const last = pickable.length - 1
    if (last < 0) return
    const at = active ? pickable.indexOf(active) : -1
    // Home and End stay with the caret while a search box holds focus.
    const next =
      key === 'ArrowDown'
        ? at === last
          ? 0
          : at + 1
        : key === 'ArrowUp'
          ? at <= 0
            ? last
            : at - 1
          : searchable
            ? -1
            : key === 'Home'
              ? 0
              : key === 'End'
                ? last
                : -1
    if (next < 0) return
    event.preventDefault()
    setWanted(pickable[next]!.value)
  }

  const row = (option: O, index: number) => {
    const selected = option.value === value
    return (
      <button
        key={option.value}
        id={`${listId}-${index}`}
        type="button"
        role="option"
        tabIndex={-1}
        aria-selected={selected}
        aria-disabled={option.disabled || undefined}
        disabled={option.disabled}
        title={option.title}
        data-option={option.value}
        className={`fopt ${typeof optionClassName === 'string' ? optionClassName : optionClassName(option, selected)} ${option === active ? 'bg-(--surface-hover)' : ''} ${option.disabled ? 'cursor-default opacity-55 hover:bg-transparent' : ''}`}
        onMouseEnter={() => option.disabled || setWanted(option.value)}
        onClick={() => option.disabled || onPick(option.value)}
      >
        {renderOption(option, selected)}
      </button>
    )
  }
  // Neighbouring options of one group share a wrapper, so the header and its options read as one block.
  const blocks: ReactNode[] = []
  for (let start = 0; start < shown.length;) {
    const group = shown[start]!.group
    let end = start + 1
    while (group !== undefined && shown[end]?.group === group) end++
    const items = shown.slice(start, end).map((option, offset) => row(option, start + offset))
    blocks.push(
      group === undefined ? (
        items
      ) : (
        <div key={`group-${group}`} role="group">
          {groupHeader?.(group, start === 0)}
          {items}
        </div>
      )
    )
    start = end
  }

  return (
    <div onKeyDown={onKeyDown}>
      {searchable && (
        <input
          ref={focusRef}
          className="fsearch"
          role="combobox"
          aria-label={ariaLabel}
          aria-expanded="true"
          aria-controls={listId}
          aria-activedescendant={activeId}
          aria-autocomplete="list"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder={searchPlaceholder}
        />
      )}
      <div
        ref={searchable ? undefined : focusRef}
        id={listId}
        role="listbox"
        aria-label={ariaLabel}
        tabIndex={searchable ? undefined : -1}
        aria-activedescendant={searchable ? undefined : activeId}
        className="outline-none"
      >
        {blocks}
      </div>
      {shown.length === 0 && emptyText && <div className="fnohit">{emptyText}</div>}
    </div>
  )
}
