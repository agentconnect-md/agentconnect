// The desktop filter bar's single-select dropdown, with type-to-filter, shared by Sessions and Artifacts.
import { useEffect, useState, type ReactNode } from 'react'
import { useTranslations } from 'next-intl'
import { Icon } from '@/components/ui'

export type FilterOption = {
  v: string
  label: string
  face?: ReactNode
  /** A trailing mark before the check, such as a channel's or person's source platform. */
  rightFace?: ReactNode
  /** The mobile pill's one mark, when it differs from `face`. */
  pillFace?: ReactNode
}
export type FilterGroup = { label: string; options: FilterOption[] }

/** One option row: leading face, label, an optional trailing mark, and a check on the selected one. */
export function FilterOpt({
  option,
  selected,
  mono,
  locked,
  onPick
}: {
  option: FilterOption
  selected: boolean
  mono?: boolean
  /** Ticked and the only one left, so a multi-select cannot drop it. */
  locked?: boolean
  onPick: () => void
}) {
  return (
    <button
      type="button"
      role="option"
      aria-selected={selected}
      aria-disabled={locked || undefined}
      className="fopt"
      data-option={option.v}
      onClick={onPick}
    >
      <span className="flex h-5 w-5 flex-none items-center justify-center">{option.face}</span>
      <span className={`min-w-0 flex-1 truncate ${mono ? 'font-mono' : ''}`}>{option.label}</span>
      {option.rightFace && (
        <span className="flex h-4 w-4 flex-none items-center justify-center opacity-85">{option.rightFace}</span>
      )}
      {selected && <Icon name="check" size={14} color="var(--brand)" className="flex-none" />}
    </button>
  )
}

/** A button showing the selection's face and label, and a menu of options (optionally grouped), searchable by default. */
export function FilterSelect({
  value,
  onChange,
  options,
  groups,
  mono,
  placeholder,
  ariaLabel,
  testId,
  searchable = true
}: {
  value: string
  onChange: (v: string) => void
  options: FilterOption[]
  /** A group without a label sits under a divider instead of a header. */
  groups?: FilterGroup[]
  mono?: boolean
  placeholder?: string
  ariaLabel: string
  testId?: string
  /** A short list leaves the search box out. */
  searchable?: boolean
}) {
  const t = useTranslations('Common.filterMenu')
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const all = groups ? [...options, ...groups.flatMap((g) => g.options)] : options
  const selected = all.find((o) => o.v === value) ?? all[0]
  const pick = (v: string) => {
    onChange(v)
    setOpen(false)
  }
  // Case-insensitive substring over labels; a group with no matches drops its header too.
  const q = query.trim().toLowerCase()
  const matches = (o: FilterOption) => o.label.toLowerCase().includes(q)
  const shownOptions = options.filter(matches)
  const shownGroups = (groups ?? [])
    .map((g) => ({ label: g.label, options: g.options.filter(matches) }))
    .filter((g) => g.options.length > 0)
  const noHit = shownOptions.length === 0 && shownGroups.length === 0
  // Escape closes; outside clicks land on the .fscrim below.
  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open])
  // The menu reopens with an empty search.
  useEffect(() => {
    if (!open) setQuery('')
  }, [open])
  return (
    <div className="relative">
      <button
        type="button"
        className={open ? 'selbtn on' : 'selbtn'}
        aria-expanded={open}
        data-filter={testId}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="flex h-[18px] w-[18px] flex-none items-center justify-center">{selected?.face}</span>
        <span className={`lbl ${mono ? 'font-mono' : ''}`}>{selected?.label}</span>
      </button>
      {open && (
        <>
          <div className="fscrim" onClick={() => setOpen(false)} />
          <div className="fmenu" role="listbox" aria-label={searchable ? undefined : ariaLabel}>
            {searchable && (
              <input
                className="fsearch"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={placeholder}
                autoFocus
                aria-label={ariaLabel}
              />
            )}
            {shownOptions.map((o) => (
              <FilterOpt key={o.v} option={o} selected={o.v === value} mono={mono} onPick={() => pick(o.v)} />
            ))}
            {shownGroups.map((g, i) => (
              <div key={g.label || `group-${i}`}>
                {g.label ? (
                  <div className="fhdr">{g.label}</div>
                ) : (
                  <div className="my-1 border-t border-(--border-subtle)" />
                )}
                {g.options.map((o) => (
                  <FilterOpt key={o.v} option={o} selected={o.v === value} mono={mono} onPick={() => pick(o.v)} />
                ))}
              </div>
            ))}
            {noHit && <div className="fnohit">{t('noMatches')}</div>}
          </div>
        </>
      )}
    </div>
  )
}
