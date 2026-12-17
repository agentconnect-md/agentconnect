'use client'

import { useEffect, useState, type ReactNode } from 'react'
import { Icon } from '@/components/ui'
import { DropdownMenu, MenuLabel, MenuRadioGroup, MenuRadioItem, MenuSearch } from '@/components/ui/DropdownMenu'
import { useTranslations } from 'next-intl'
import { isImeKey } from '@/lib/ime'

// Default trigger look — the minimal inline chip used by the session composer.
// Callers (e.g. the Home composer's design-pill selectors) can replace it via
// `triggerClassName` and prepend an icon via `leading`.
const DEFAULT_TRIGGER =
  'inline-flex h-6 items-center gap-1 rounded-sm px-1 font-sans text-[11.5px] font-medium leading-normal text-(--text-secondary) hover:bg-(--surface-hover)'

type ComposerMenuChoice = {
  value: string
  label: string
  description?: string
  leading?: ReactNode
  /** Render the option dimmed (still selectable) — e.g. an offline agent. */
  dimmed?: boolean
}

// Case-insensitive substring match on the label (what the user sees) and the value.
const matches = (choice: ComposerMenuChoice, query: string) => {
  const q = query.trim().toLowerCase()
  return q === '' || choice.label.toLowerCase().includes(q) || choice.value.toLowerCase().includes(q)
}

export function ComposerMenu({
  title,
  value,
  options,
  open,
  align = 'right',
  placement = 'up',
  leading,
  trailing,
  className,
  triggerClassName,
  iconOnly = false,
  tooltips = true,
  searchable = false,
  searchPlaceholder = 'Search…',
  onOpenChange,
  onChange
}: {
  title: string
  value: string
  options: ComposerMenuChoice[]
  open: boolean
  align?: 'left' | 'right'
  /** 'up' suits a bottom-docked composer; 'down' a trigger near the top of its scroll container (Home). */
  placement?: 'up' | 'down'
  /** Optional node rendered before the label (e.g. an agent avatar / model mark). */
  leading?: ReactNode
  /** Optional node rendered after the label, before the chevron (e.g. a "fast" badge). */
  trailing?: ReactNode
  className?: string
  /** Overrides the default trigger look (e.g. the Home composer's design pills). */
  triggerClassName?: string
  /** Render only `leading` on the trigger, with no label and no chevron, as the "+ add agents" chip does. */
  iconOnly?: boolean
  /** Hint "<title>: <label>" on the trigger and options; a choice's own `description` shows either way. */
  tooltips?: boolean
  /** A filter above an unbounded list (agents): it takes focus on open, Enter picks the first match, ArrowDown steps in. */
  searchable?: boolean
  searchPlaceholder?: string
  onOpenChange: (open: boolean) => void
  onChange: (value: string) => void
}) {
  const t = useTranslations('Common.composerMenu')
  const [query, setQuery] = useState('')
  // A fresh open always starts unfiltered — a stale query would hide the list.
  useEffect(() => {
    if (!open) setQuery('')
  }, [open])
  const selected = options.find((choice) => choice.value === value) ?? options[0]
  const visible = searchable ? options.filter((choice) => matches(choice, query)) : options
  // `tooltips` governs only the generic "<title>: <label>" fallback, never a choice's own description.
  const tooltipFor = (choice: ComposerMenuChoice | undefined) =>
    choice?.description ?? (tooltips ? (choice ? `${title}: ${choice.label}` : title) : undefined)

  const pick = (next: string) => {
    onChange(next)
    onOpenChange(false)
  }

  return (
    // Let labeled triggers shrink and truncate while icon-only triggers keep their width.
    <div className={`${iconOnly ? 'flex-none' : 'min-w-0'} ${className ?? ''}`}>
      <DropdownMenu
        open={open}
        onOpenChange={onOpenChange}
        side={placement === 'down' ? 'bottom' : 'top'}
        align={align === 'left' ? 'start' : 'end'}
        sideOffset={8}
        ariaLabel={title}
        className={`z-50 rounded-[9px] border border-(--border-default) bg-(--surface-card) p-1 shadow-(--shadow-lg) ${
          searchable ? 'min-w-[220px]' : 'min-w-[148px]'
        }`}
        trigger={
          <button
            type="button"
            className={`${triggerClassName ?? DEFAULT_TRIGGER} min-w-0 max-w-full`}
            aria-label={`${title}: ${selected?.label ?? value}`}
            title={tooltipFor(selected)}
          >
            {leading}
            {!iconOnly && <span className="truncate">{selected?.label ?? value}</span>}
            {trailing}
            {!iconOnly && <Icon name="chevron-down" size={13} color="var(--text-tertiary)" className="flex-none" />}
          </button>
        }
      >
        {/* The search box's placeholder names a searchable list, so only a fixed menu shows its title. */}
        {searchable ? (
          // px-2 matches the options' own inset, so the field lines up with the option icons below.
          <div className="px-2 pt-[3px]">
            <MenuSearch
              type="search"
              role="searchbox"
              aria-label={`Filter ${title.toLowerCase()}`}
              className="fsearch"
              value={query}
              placeholder={searchPlaceholder}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                // An IME candidate window owns Enter while composing.
                if (event.key !== 'Enter' || isImeKey(event)) return
                event.preventDefault()
                if (visible[0]) pick(visible[0].value)
              }}
            />
          </div>
        ) : (
          <MenuLabel className="px-2 pt-[5px] pb-1 font-sans text-[10.5px] font-semibold leading-normal text-(--text-tertiary)">
            {title}
          </MenuLabel>
        )}
        {/* Options scroll within a capped height so a long list never runs off-screen. */}
        <MenuRadioGroup
          value={selected?.value ?? ''}
          onValueChange={onChange}
          className="max-h-[300px] overflow-y-auto overflow-x-hidden"
        >
          {visible.map((choice) => {
            const selectedChoice = choice.value === selected?.value
            return (
              <MenuRadioItem
                key={choice.value}
                value={choice.value}
                title={tooltipFor(choice)}
                className={`fopt min-h-8 gap-2 rounded-md px-2 py-[5px] text-[12px] ${
                  selectedChoice ? 'bg-(--surface-hover) text-(--text-primary)' : ''
                } ${choice.dimmed ? 'opacity-55' : ''}`}
              >
                {choice.leading}
                <span className="min-w-0 flex-1 truncate text-left">{choice.label}</span>
                {selectedChoice && <Icon name="check" size={14} color="var(--brand)" className="flex-none" />}
              </MenuRadioItem>
            )
          })}
          {searchable && visible.length === 0 && <div className="fnohit">{t('noMatches')}</div>}
        </MenuRadioGroup>
      </DropdownMenu>
    </div>
  )
}
